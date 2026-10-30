import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Check, MoreVertical, RefreshCw, Shirt, Trash2, Upload, X } from "lucide-react";
import type { Account } from "../../types/instance";
import {
  NO_CAPE_ID,
  type CapeEntry,
  type CapeFilePreview,
  type CapeLibrary,
} from "../../features/skins/model";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";

interface CapeLibrarySectionProps {
  activeAccount: Account | null;
  onCapePreviewChange: (cape: CapeEntry | null) => void;
}

const EMPTY_LIBRARY: CapeLibrary = {
  capes: [],
  selectedCapeId: NO_CAPE_ID,
  activeOfficialCapeId: null,
  warning: null,
};

export function CapeLibrarySection({
  activeAccount,
  onCapePreviewChange,
}: CapeLibrarySectionProps) {
  const accountId = activeAccount?.id ?? null;
  const accountType = activeAccount?.accountType ?? null;
  const activeAccountId = useRef(accountId);
  activeAccountId.current = accountId;
  const profileName = activeAccount?.accountType === "microsoft"
    ? activeAccount.minecraftProfile?.name ?? activeAccount.displayName
    : activeAccount?.username ?? "this profile";
  const [library, setLibrary] = useState<CapeLibrary>(EMPTY_LIBRARY);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [importPending, setImportPending] = useState<(CapeFilePreview & { accountId: string }) | null>(null);
  const [importName, setImportName] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [menuCapeId, setMenuCapeId] = useState<string | null>(null);
  const [renameCape, setRenameCape] = useState<CapeEntry | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [removeCape, setRemoveCape] = useState<CapeEntry | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const applyLibrary = (next: CapeLibrary) => {
    setLibrary(next);
    onCapePreviewChange(
      next.capes.find((cape) => cape.id === next.selectedCapeId) ?? null,
    );
  };

  useEffect(() => {
    setSyncing(accountType === "microsoft");
    if (!accountId || !isTauri()) {
      setLibrary(EMPTY_LIBRARY);
      setLoading(false);
      setSyncing(false);
      setLibraryError(accountId ? "Cape libraries are available in the Fable Launcher desktop app." : "Select a profile to manage capes.");
      setSyncError(null);
      onCapePreviewChange(null);
      return;
    }

    let current = true;
    setLibrary(EMPTY_LIBRARY);
    setLoading(true);
    setLibraryError(null);
    setSyncError(null);
    setMenuCapeId(null);
    setActionError(null);
    setRenameCape(null);
    setRemoveCape(null);
    const load = async () => {
      try {
        const stored = await invoke<CapeLibrary>("list_capes", { accountId });
        if (current) applyLibrary(stored);
      } catch (error) {
        if (current) setLibraryError(error instanceof Error ? error.message : String(error));
      } finally {
        if (current) setLoading(false);
      }

      if (accountType !== "microsoft") return;
      try {
        const synchronized = await invoke<CapeLibrary>("sync_minecraft_capes", { accountId, force: false });
        if (current) {
          applyLibrary(synchronized);
          setLibraryError(null);
          setSyncError(null);
        }
      } catch (error) {
        if (current) setSyncError(error instanceof Error ? error.message : String(error));
      } finally {
        if (current) setSyncing(false);
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [accountId, accountType, onCapePreviewChange]);

  useEffect(() => {
    if (!importPending || importPending.accountId === accountId) return;
    const { importToken } = importPending;
    setImportPending(null);
    setImportError(null);
    void invoke("discard_cape_import", { importToken }).catch((error: unknown) => {
      setImportError(error instanceof Error ? error.message : String(error));
    });
  }, [accountId, importPending]);

  const refreshOfficialCapes = async () => {
    if (!accountId || accountType !== "microsoft" || syncing) return;
    setSyncing(true);
    setSyncError(null);
    try {
      const synchronized = await invoke<CapeLibrary>("sync_minecraft_capes", { accountId, force: true });
      if (activeAccountId.current === accountId) applyLibrary(synchronized);
    } catch (error) {
      if (activeAccountId.current === accountId) setSyncError(error instanceof Error ? error.message : String(error));
    } finally {
      if (activeAccountId.current === accountId) setSyncing(false);
    }
  };

  const chooseCape = async (capeId: string) => {
    if (!accountId || !isTauri()) return;
    setActionError(null);
    setMenuCapeId(null);
    try {
      const next = await invoke<CapeLibrary>("select_cape", { accountId, capeId });
      if (activeAccountId.current === accountId) applyLibrary(next);
    } catch (error) {
      if (activeAccountId.current === accountId) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const beginImport = async () => {
    if (!accountId) {
      setImportError("Select a profile before importing a cape.");
      return;
    }
    if (!isTauri()) {
      setImportError("Importing capes requires the Fable Launcher desktop app.");
      return;
    }
    setImportError(null);
    try {
      const preview = await invoke<CapeFilePreview | null>("pick_cape_file");
      if (!preview) return;
      if (activeAccountId.current !== accountId) {
        await invoke("discard_cape_import", { importToken: preview.importToken });
        return;
      }
      setImportPending({ ...preview, accountId });
      setImportName(preview.suggestedName);
    } catch (error) {
      if (activeAccountId.current === accountId) {
        setImportError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const cancelImport = async () => {
    if (!importPending || busy) return;
    try {
      await invoke("discard_cape_import", { importToken: importPending.importToken });
      setImportPending(null);
      setImportError(null);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    }
  };

  const confirmImport = async () => {
    if (!accountId || !importPending || importPending.accountId !== accountId || busy) return;
    setBusy(true);
    setImportError(null);
    try {
      const next = await invoke<CapeLibrary>("import_cape", {
        accountId,
        importToken: importPending.importToken,
        name: importName,
      });
      if (activeAccountId.current === accountId) applyLibrary(next);
      setImportPending(null);
    } catch (error) {
      if (activeAccountId.current === accountId) {
        setImportError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setBusy(false);
    }
  };

  const saveRename = async () => {
    if (!accountId || !renameCape || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = await invoke<CapeLibrary>("rename_cape", {
        accountId,
        capeId: renameCape.id,
        name: renameValue,
      });
      if (activeAccountId.current === accountId) applyLibrary(next);
      setRenameCape(null);
    } catch (error) {
      if (activeAccountId.current === accountId) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmRemove = async () => {
    if (!accountId || !removeCape || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = await invoke<CapeLibrary>("remove_cape", {
        accountId,
        capeId: removeCape.id,
      });
      if (activeAccountId.current === accountId) applyLibrary(next);
      setRemoveCape(null);
    } catch (error) {
      if (activeAccountId.current === accountId) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className="cape-library-panel" aria-label="Cape library">
        <header className="cape-library-header">
          <div>
            <h3>Capes</h3>
            <p>
              {accountType === "microsoft"
                ? `Owned official capes and local previews for ${profileName}.`
                : "Imported capes are saved locally for this profile."}
            </p>
          </div>
          <div className="cape-library-actions">
            <span className="cape-count" aria-live="polite">{library.capes.length} {library.capes.length === 1 ? "cape" : "capes"}</span>
            {accountType === "microsoft" ? (
              <Button type="button" variant="secondary" onClick={() => void refreshOfficialCapes()} disabled={syncing}>
                <RefreshCw size={15} className={syncing ? "cape-refreshing" : ""} />
                {syncing ? "Refreshing..." : "Refresh"}
              </Button>
            ) : null}
          </div>
        </header>

        {loading ? (
          <div className="skin-library-loading" role="status" aria-live="polite">
            <span className="skin-loading-block" />
            <span>Loading this profile's capes...</span>
          </div>
        ) : null}
        {syncing ? (
          <div className="cape-sync-status" role="status" aria-live="polite">
            <span className="skin-loading-block" />
            <span>Checking Minecraft profile for owned capes...</span>
          </div>
        ) : null}
        {libraryError ? <p className="skin-inline-message error" role="alert">{libraryError}</p> : null}
        {library.warning ? <p className="skin-inline-message" role="status">{library.warning}</p> : null}
        {syncError ? (
          <div className="skin-inline-message error" role="alert">
            <span>{syncError} Previously synchronized capes are kept.</span>
            <Button type="button" onClick={() => void refreshOfficialCapes()} disabled={syncing}>Retry</Button>
          </div>
        ) : null}
        {actionError ? <p className="skin-inline-message error" role="alert">{actionError}</p> : null}
        {importError && !importPending ? <p className="skin-inline-message error" role="alert">{importError}</p> : null}

        <div className="cape-card-grid">
          <button
            type="button"
            className={`cape-card cape-system-card${library.selectedCapeId === NO_CAPE_ID ? " selected" : ""}`}
            onClick={() => void chooseCape(NO_CAPE_ID)}
            disabled={accountType === "microsoft" && syncing}
            aria-pressed={library.selectedCapeId === NO_CAPE_ID}
            aria-label="Select No Cape"
          >
            <span className="cape-card-art cape-no-cape-art"><X size={82} strokeWidth={2} aria-hidden="true" /></span>
            <span className="cape-card-footer">
              <span className="cape-card-name">No Cape</span>
              {library.selectedCapeId === NO_CAPE_ID ? <span className="cape-card-selected"><Check size={13} /> Selected</span> : null}
            </span>
          </button>
          <button type="button" className="cape-card cape-system-card cape-import-card" onClick={() => void beginImport()}>
            <span className="cape-card-art"><Upload size={82} strokeWidth={2} aria-hidden="true" /></span>
            <span className="cape-card-footer"><span className="cape-card-name">Import Cape</span></span>
          </button>

          {library.capes.map((cape) => (
            <article key={cape.id} className={`cape-card${library.selectedCapeId === cape.id ? " selected" : ""}`}>
              <button
                type="button"
                className="cape-card-select"
                onClick={() => void chooseCape(cape.id)}
                disabled={cape.source === "official" && syncing}
                aria-pressed={library.selectedCapeId === cape.id}
                aria-label={`Preview ${cape.name}`}
              >
                <span className="cape-card-art">
                  <span className="cape-artwork-crop" aria-hidden="true">
                    <img src={cape.textureDataUrl} alt="" draggable={false} />
                  </span>
                </span>
                <span className="cape-card-footer">
                  <span className="cape-card-name">{cape.name}</span>
                  {library.selectedCapeId === cape.id && !(cape.source === "official" && library.activeOfficialCapeId === cape.id) ? (
                    <span className="cape-card-selected"><Check size={13} /> Selected</span>
                  ) : null}
                  {cape.source === "official" && library.activeOfficialCapeId === cape.id ? (
                    <span className="cape-card-selected"><Check size={13} /> Active on account</span>
                  ) : null}
                  <span className={`cape-source-label ${cape.source}`}>{cape.source === "official" ? "Minecraft account" : "Imported"}</span>
                </span>
              </button>
              {cape.source === "custom" ? (
                <div className="cape-card-menu-wrap">
                  <button
                    type="button"
                    className="cape-card-menu-trigger"
                    aria-label={`Actions for ${cape.name}`}
                    aria-haspopup="menu"
                    aria-expanded={menuCapeId === cape.id}
                    onClick={() => setMenuCapeId(menuCapeId === cape.id ? null : cape.id)}
                  >
                    <MoreVertical size={16} />
                  </button>
                  {menuCapeId === cape.id ? (
                    <div className="cape-card-menu" role="menu">
                      <button type="button" role="menuitem" onClick={() => { setRenameCape(cape); setRenameValue(cape.name); setMenuCapeId(null); }}>Rename</button>
                      <button type="button" role="menuitem" className="danger" onClick={() => { setRemoveCape(cape); setMenuCapeId(null); }}>Remove</button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </article>
          ))}
        </div>

        {!loading && accountType !== "microsoft" && library.capes.length === 0 ? (
          <div className="skin-empty-state cape-empty-state">
            <Shirt size={25} aria-hidden="true" />
            <p>No imported capes for this profile.</p>
            <span>Choose Import Cape to add a cape to an offline profile's local appearance library.</span>
          </div>
        ) : null}
        {!loading && accountType === "microsoft" && !syncing && !syncError && library.capes.length === 0 ? (
          <div className="skin-empty-state cape-empty-state">
            <Shirt size={25} aria-hidden="true" />
            <p>No capes are listed for this Minecraft profile.</p>
            <span>Imported capes remain local launcher previews.</span>
          </div>
        ) : null}
        <p className="skin-runtime-note">
          <Shirt size={14} aria-hidden="true" />
          {accountType === "microsoft"
            ? "Owned official capes are synchronized from your authenticated Minecraft profile; selecting one changes the cape on that account. Imported capes are local previews only and cannot be applied as official capes. Offline profiles use a launch-local provider without a skin mod; exact in-game cape rendering compatibility has not yet been smoke-tested."
            : "Offline profiles use a launch-local provider without a skin mod. Exact in-game cape rendering compatibility has not yet been smoke-tested, and other players are not guaranteed to see local offline capes."}
        </p>
      </section>

      <Modal
        isOpen={importPending !== null}
        title="Import cape"
        titleIcon={<Upload size={17} />}
        onClose={() => void cancelImport()}
        className="skin-dialog"
      >
        {importPending ? (
          <div className="skin-import-form">
            <div className="cape-import-preview">
              <img src={importPending.textureDataUrl} alt="Cape texture preview" />
              <span>Validated Minecraft cape PNG</span>
            </div>
            <label>
              Cape name
              <input autoFocus value={importName} maxLength={40} onChange={(event) => setImportName(event.target.value)} />
            </label>
            {importError ? <p className="skin-inline-message error" role="alert">{importError}</p> : null}
            <div className="modal-actions">
              <Button type="button" variant="ghost" onClick={() => void cancelImport()} disabled={busy}>Cancel</Button>
              <Button type="button" onClick={() => void confirmImport()} disabled={busy || !importName.trim()}>
                {busy ? "Importing..." : "Import Cape"}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        isOpen={renameCape !== null}
        title="Rename cape"
        onClose={() => { if (!busy) setRenameCape(null); }}
        className="skin-dialog"
      >
        <div className="skin-import-form">
          <label>
            Cape name
            <input autoFocus value={renameValue} maxLength={40} onChange={(event) => setRenameValue(event.target.value)} />
          </label>
          {actionError ? <p className="skin-inline-message error" role="alert">{actionError}</p> : null}
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setRenameCape(null)} disabled={busy}>Cancel</Button>
            <Button type="button" onClick={() => void saveRename()} disabled={busy || !renameValue.trim()}>
              {busy ? "Saving..." : "Save name"}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={removeCape !== null}
        title="Remove cape?"
        titleIcon={<Trash2 size={17} />}
        onClose={() => { if (!busy) setRemoveCape(null); }}
        className="skin-dialog"
      >
        <p>This removes the imported cape from this profile's launcher library.</p>
        {actionError ? <p className="skin-inline-message error" role="alert">{actionError}</p> : null}
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setRemoveCape(null)} disabled={busy}>Cancel</Button>
          <Button type="button" variant="danger" onClick={() => void confirmRemove()} disabled={busy}>
            {busy ? "Removing..." : "Remove cape"}
          </Button>
        </div>
      </Modal>
    </>
  );
}
