import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  Grid2X2,
  Info,
  List,
  Search,
  Shirt,
  Trash2,
  Upload,
} from "lucide-react";
import { Button } from "../components/ui/Button";
import { Modal } from "../components/ui/Modal";
import { SkinLibraryCard } from "../components/skins/SkinLibraryCard";
import { SkinPreview } from "../components/skins/SkinPreview";
import { CapeLibrarySection } from "../components/skins/CapeLibrarySection";
import { filterDefaultSkins, filterSkinEntries, getSkinModelLabel, SKIN_COLLECTIONS, SKIN_TABS, validateMinecraftUsername, type CapeEntry, type CapePreviewSettings, type MinecraftSkinLookup, type MinecraftSkinPreview, type SkinCollection, type SkinFilePreview, type SkinLibrary, type SkinModel, type SkinTab, type SkinView } from "../features/skins/model";
import { DEFAULT_SKINS, getDefaultSkin } from "../features/skins/default-skins";
import type { Account } from "../types/instance";

interface SkinsProps {
  activeAccount: Account | null;
  onShowToast: (message: string) => void;
  onSkinSelectionChange: () => void;
  capePreviewSettings: CapePreviewSettings;
}

type PendingImport = SkinFilePreview;

const EMPTY_LIBRARY: SkinLibrary = { skins: [], selectedSkinId: null };

export function Skins({
  activeAccount,
  onShowToast,
  onSkinSelectionChange,
  capePreviewSettings: savedCapePreviewSettings,
}: SkinsProps) {
  const accountId = activeAccount?.id ?? null;
  const accountType = activeAccount?.accountType ?? null;
  const [tab, setTab] = useState<SkinTab>("my-skins");
  const [browseUsername, setBrowseUsername] = useState("");
  const [browseResult, setBrowseResult] = useState<MinecraftSkinLookup | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseSaving, setBrowseSaving] = useState(false);
  const [collection, setCollection] = useState<SkinCollection>("saved");
  const [view, setView] = useState<SkinView>("grid");
  const [query, setQuery] = useState("");
  const [library, setLibrary] = useState<SkinLibrary>(EMPTY_LIBRARY);
  const [libraryAccountId, setLibraryAccountId] = useState<string | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [profileSkin, setProfileSkin] = useState<{ accountId: string; skin: MinecraftSkinPreview | null } | null>(null);
  const [profileSkinError, setProfileSkinError] = useState<string | null>(null);
  const [selectedCape, setSelectedCape] = useState<CapeEntry | null>(null);
  const [localTexture, setLocalTexture] = useState<{ accountId: string; skinId: string; texture: string } | null>(null);
  const [textureError, setTextureError] = useState<string | null>(null);
  const [importPending, setImportPending] = useState<PendingImport | null>(null);
  const [importName, setImportName] = useState("");
  const [importModel, setImportModel] = useState<SkinModel>("auto-detect");
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [menuSkinId, setMenuSkinId] = useState<string | null>(null);
  const [menuPosition, setMenuPosition] = useState<{ top: number; left: number } | null>(null);
  const [renameSkinId, setRenameSkinId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [removeSkinId, setRemoveSkinId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [applySkinTarget, setApplySkinTarget] = useState<{ accountId: string; skinId: string } | null>(null);
  const [applySkinModel, setApplySkinModel] = useState<SkinModel | "">("");
  const [applySkinError, setApplySkinError] = useState<string | null>(null);
  const [applySkinBusy, setApplySkinBusy] = useState(false);
  const importSequence = useRef(0);
  const browseSequence = useRef(0);
  const handleCapePreviewChange = useCallback((cape: CapeEntry | null) => {
    setSelectedCape(cape);
  }, []);
  const accountLabel = activeAccount?.accountType === "offline"
    ? activeAccount.username
    : activeAccount?.accountType === "microsoft"
      ? activeAccount.minecraftProfile?.name ?? activeAccount.displayName
      : "No active profile";

  useEffect(() => {
    if (!accountId || !isTauri()) {
      setLibrary(EMPTY_LIBRARY);
      setLibraryAccountId(accountId);
      setLibraryError(accountId ? "Skin libraries are available in the Fable Launcher desktop app." : "Select a profile to manage skins.");
      setLibraryLoading(false);
      setLocalTexture(null);
      return;
    }
    let current = true;
    setLibrary(EMPTY_LIBRARY);
    setLibraryAccountId(null);
    setLibraryError(null);
    setLibraryLoading(true);
    setLocalTexture(null);
    setProfileSkin(null);
    setProfileSkinError(null);
    setSelectedCape(null);
    setTextureError(null);
    setMenuSkinId(null);
    setRenameSkinId(null);
    setRemoveSkinId(null);
    setApplySkinTarget(null);
    setApplySkinError(null);
    void invoke<SkinLibrary>("list_skins", { accountId })
      .then((result) => {
        if (current) {
          setLibrary(result);
          setLibraryAccountId(accountId);
        }
      })
      .catch((error: unknown) => {
        if (current) setLibraryError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (current) setLibraryLoading(false);
      });

    if (accountType === "microsoft") {
      void invoke<MinecraftSkinPreview | null>("get_minecraft_profile_skin", { accountId })
        .then((skin) => {
          if (!current) return;
          setProfileSkin({ accountId, skin });
          if (skin) {
            void invoke<SkinLibrary>("list_skins", { accountId })
              .then((updated) => {
                if (current) {
                  setLibrary(updated);
                  setLibraryAccountId(accountId);
                }
              })
              .catch((error: unknown) => {
                if (current) setLibraryError(error instanceof Error ? error.message : String(error));
              });
          }
        })
        .catch((error: unknown) => {
          if (current) setProfileSkinError(error instanceof Error ? error.message : String(error));
        });
    }
    return () => {
      current = false;
    };
  }, [accountId, accountType]);

  const profileLibrary = libraryAccountId === accountId ? library : EMPTY_LIBRARY;
  const selectedSkin = useMemo(
    () => profileLibrary.skins.find((skin) => skin.id === profileLibrary.selectedSkinId) ?? null,
    [profileLibrary.skins, profileLibrary.selectedSkinId],
  );
  const selectedDefaultSkin = getDefaultSkin(profileLibrary.selectedDefaultSkinId);

  useEffect(() => {
    if (!accountId || !profileLibrary.selectedSkinId || !isTauri()) {
      setLocalTexture(null);
      setTextureError(null);
      return;
    }
    let current = true;
    const selectedId = profileLibrary.selectedSkinId;
    setLocalTexture(null);
    setTextureError(null);
    void invoke<string>("get_skin_texture", { accountId, skinId: selectedId })
      .then((texture) => {
        if (current) setLocalTexture({ accountId, skinId: selectedId, texture });
      })
      .catch((error: unknown) => {
        if (current) setTextureError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      current = false;
    };
  }, [accountId, profileLibrary.selectedSkinId]);

  useEffect(() => {
    const closeOverlays = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (importPending) setImportPending(null);
      else if (renameSkinId) setRenameSkinId(null);
      else if (removeSkinId) setRemoveSkinId(null);
      else setMenuSkinId(null);
    };
    window.addEventListener("keydown", closeOverlays);
    return () => window.removeEventListener("keydown", closeOverlays);
  }, [importPending, renameSkinId, removeSkinId]);

  useEffect(() => {
    if (!menuSkinId) return;
    const closeMenuOutside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest(".skin-card-menu, .skin-card-menu-trigger")) {
        setMenuSkinId(null);
      }
    };
    const closeMenuOnResize = () => setMenuSkinId(null);
    document.addEventListener("pointerdown", closeMenuOutside);
    window.addEventListener("resize", closeMenuOnResize);
    return () => {
      document.removeEventListener("pointerdown", closeMenuOutside);
      window.removeEventListener("resize", closeMenuOnResize);
    };
  }, [menuSkinId]);

  const filteredSkins = useMemo(() => filterSkinEntries(profileLibrary.skins, query), [profileLibrary.skins, query]);
  const filteredDefaultSkins = useMemo(() => filterDefaultSkins([...DEFAULT_SKINS], query), [query]);
  const currentProfileSkin = profileSkin?.accountId === accountId ? profileSkin.skin : null;
  const currentTexture = tab === "browse" && browseResult
    ? browseResult.textureDataUrl
    : selectedSkin && localTexture?.accountId === accountId && localTexture.skinId === selectedSkin.id
      ? localTexture.texture
      : selectedDefaultSkin?.textureUrl ?? (!selectedSkin && currentProfileSkin
        ? currentProfileSkin.textureDataUrl
        : null);
  const currentModel = tab === "browse" && browseResult
    ? browseResult.model
    : selectedSkin?.model ?? selectedDefaultSkin?.model ?? currentProfileSkin?.model ?? "classic";
  const previewLabel = tab === "browse" && browseResult
    ? browseResult.modelKnown ? `Minecraft skin for ${browseResult.username}` : `Minecraft skin for ${browseResult.username}, classic fallback`
    : selectedDefaultSkin
    ? "Default skin preview"
    : selectedSkin
      ? activeAccount?.accountType === "offline" ? "Launcher preview only" : "Local preview only"
    : currentProfileSkin ? "Minecraft account skin" : "Default preview model";

  const searchMinecraftSkin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (browseSaving) return;
    const validationError = validateMinecraftUsername(browseUsername);
    setBrowseError(validationError);
    const sequence = ++browseSequence.current;
    const previousResult = browseResult;
    setBrowseResult(null);
    if (previousResult) {
    try {
      await invoke("discard_skin_import", { importToken: previousResult.importToken });
    } catch (error) {
      setBrowseError(error instanceof Error ? error.message : String(error));
      return;
    }
    }
    if (validationError) return;
    setBrowseLoading(true);
    try {
    const result = await invoke<MinecraftSkinLookup>("lookup_minecraft_skin", {
      username: browseUsername.trim(),
    });
    if (browseSequence.current === sequence) setBrowseResult(result);
    else {
      await invoke("discard_skin_import", { importToken: result.importToken });
    }
    } catch (error) {
    if (browseSequence.current === sequence) {
      setBrowseError(error instanceof Error ? error.message : String(error));
    }
    } finally {
    if (browseSequence.current === sequence) setBrowseLoading(false);
    }
  };

  const clearMinecraftSkinSearch = async () => {
    if (browseSaving) return;
    browseSequence.current += 1;
    const previousResult = browseResult;
    setBrowseUsername("");
    setBrowseResult(null);
    setBrowseError(null);
    setBrowseLoading(false);
    if (previousResult) {
      try {
        await invoke("discard_skin_import", { importToken: previousResult.importToken });
      } catch (error) {
        setBrowseError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const useBrowseSkin = async () => {
    if (!accountId || !browseResult || !isTauri()) {
    setBrowseError(accountId
      ? "Saving skins requires the Fable Launcher desktop app."
      : "Select a launcher profile before saving this skin.");
    return;
    }
    setBrowseSaving(true);
    setBrowseError(null);
    try {
    const result = await invoke<SkinLibrary>("import_skin", {
      accountId,
      importToken: browseResult.importToken,
      name: browseResult.suggestedName,
      model: browseResult.model,
    });
    setLibrary(result);
    setLibraryAccountId(accountId);
    setCollection("saved");
    setQuery("");
    setTab("my-skins");
    onSkinSelectionChange();
    onShowToast(`${browseResult.username}'s skin was added to Saved Skins and selected for preview.`);
    } catch (error) {
    setBrowseError(error instanceof Error ? error.message : String(error));
    } finally {
    setBrowseSaving(false);
    }
  };

  const beginImport = async () => {
    if (!accountId) {
      setLibraryError("Select a profile before importing a skin.");
      return;
    }
    if (!isTauri()) {
      setLibraryError("Importing skins requires the Fable Launcher desktop app.");
      return;
    }
    setImportError(null);
    setImportPending(null);
    try {
      const selected = await invoke<SkinFilePreview | null>("pick_skin_file");
      if (!selected) return;
      const sequence = ++importSequence.current;
      setImportName(selected.suggestedName || "Imported skin");
      setImportModel("auto-detect");
      setImporting(true);
      if (importSequence.current !== sequence) return;
      setImportPending(selected);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  };

  const confirmImport = async () => {
    if (!accountId || !importPending) return;
    setImporting(true);
    setImportError(null);
    try {
      const result = await invoke<SkinLibrary>("import_skin", {
        accountId,
        importToken: importPending.importToken,
        name: importName,
        model: importModel,
      });
      setLibrary(result);
      setLibraryAccountId(accountId);
      setImportPending(null);
      setQuery("");
      onSkinSelectionChange();
      onShowToast("Skin imported and selected for preview.");
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  };

  const selectSkin = async (skinId: string | null) => {
    if (!accountId || !isTauri()) return;
    setMenuSkinId(null);
    setActionError(null);
    try {
      const result = await invoke<SkinLibrary>("select_skin", { accountId, skinId });
      setLibrary(result);
      setLibraryAccountId(accountId);
      onSkinSelectionChange();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const confirmApplySkin = async () => {
    if (!applySkinTarget || !applySkinModel || !isTauri()) return;
    if (activeAccount?.accountType !== "microsoft" || activeAccount.id !== applySkinTarget.accountId) {
      setApplySkinError("The selected Minecraft account changed. Close this dialog and try again.");
      return;
    }
    setApplySkinBusy(true);
    setApplySkinError(null);
    try {
      const skin = await invoke<MinecraftSkinPreview>("apply_minecraft_skin", {
        accountId: applySkinTarget.accountId,
        skinId: applySkinTarget.skinId,
        model: applySkinModel,
      });
      if (activeAccount.id === applySkinTarget.accountId) {
        setProfileSkin({ accountId: applySkinTarget.accountId, skin });
        setProfileSkinError(null);
        setApplySkinTarget(null);
        onShowToast("Minecraft confirmed the active account skin.");
        try {
          const updatedLibrary = await invoke<SkinLibrary>("list_skins", {
            accountId: applySkinTarget.accountId,
          });
          setLibrary(updatedLibrary);
          setLibraryAccountId(applySkinTarget.accountId);
        } catch (error) {
          setLibraryError(error instanceof Error ? error.message : String(error));
        }
      }
    } catch (error) {
      setApplySkinError(error instanceof Error ? error.message : String(error));
    } finally {
      setApplySkinBusy(false);
    }
  };

  const selectDefaultSkin = async (skinId: string) => {
    if (!accountId) {
      setActionError("Select a profile before choosing a default skin.");
      return;
    }
    if (!isTauri()) {
      setActionError("Saving a default skin choice requires the Fable Launcher desktop app.");
      return;
    }
    setActionError(null);
    try {
      const result = await invoke<SkinLibrary>("select_default_skin", { accountId, skinId });
      setLibrary(result);
      setLibraryAccountId(accountId);
      onSkinSelectionChange();
      onShowToast("Default skin selected for this profile.");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const saveRename = async () => {
    if (!accountId || !renameSkinId || !isTauri()) return;
    setActionBusy(true);
    setRenameError(null);
    try {
      const result = await invoke<SkinLibrary>("rename_skin", {
        accountId,
        skinId: renameSkinId,
        name: renameValue,
      });
      setLibrary(result);
      setLibraryAccountId(accountId);
      setRenameSkinId(null);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      setActionBusy(false);
    }
  };

  const confirmRemove = async () => {
    if (!accountId || !removeSkinId || !isTauri()) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const result = await invoke<SkinLibrary>("remove_skin", { accountId, skinId: removeSkinId });
      setLibrary(result);
      setLibraryAccountId(accountId);
      setRemoveSkinId(null);
      setMenuSkinId(null);
      onSkinSelectionChange();
      onShowToast("Skin removed from this profile's library.");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setActionBusy(false);
    }
  };

  const startRename = (skinId: string) => {
    const skin = profileLibrary.skins.find((entry) => entry.id === skinId);
    if (!skin) return;
    setRenameSkinId(skin.id);
    setRenameValue(skin.name);
    setRenameError(null);
    setMenuSkinId(null);
  };

  const currentSkinSavedInLibrary = Boolean(
    currentProfileSkin?.savedSkinId
    && profileLibrary.skins.some((skin) => skin.id === currentProfileSkin.savedSkinId),
  );
  const showUnlistedCurrentSkin = currentProfileSkin && !currentSkinSavedInLibrary
    && (!query.trim() || `current ${accountLabel}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const toggleSkinMenu = (event: ReactMouseEvent<HTMLButtonElement>, skinId: string) => {
    if (menuSkinId === skinId) {
      setMenuSkinId(null);
      return;
    }
    const trigger = event.currentTarget.getBoundingClientRect();
    const menuWidth = 160;
    const menuHeight = 86;
    const left = Math.max(8, Math.min(trigger.right - menuWidth, window.innerWidth - menuWidth - 8));
    const below = trigger.bottom + 4;
    const top = below + menuHeight <= window.innerHeight - 8
      ? below
      : Math.max(8, trigger.top - menuHeight - 4);
    setMenuPosition({ top, left });
    setMenuSkinId(skinId);
  };

  return (
    <div className="page-container skins-page">
      <header className="skins-heading">
        <div>
          <h2>Skins</h2>
          <p>Manage your Minecraft appearance</p>
        </div>
      </header>

      <nav className="skins-tabs" role="tablist" aria-label="Skin and cape sections">
        {SKIN_TABS.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            className={`skins-tab${tab === id ? " active" : ""}`}
            aria-current={tab === id ? "page" : undefined}
            aria-selected={tab === id}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      <div className={`skins-workspace${tab !== "my-skins" ? " skins-workspace-placeholder" : ""}`}>
        <SkinPreview
          textureDataUrl={currentTexture}
          capeTextureDataUrl={tab === "capes" ? selectedCape?.textureDataUrl ?? null : null}
          model={currentModel}
          label={previewLabel}
          capeRotationSpeed={savedCapePreviewSettings.rotationSpeed}
          showCapeControls={tab === "capes"}
        />

        {tab === "my-skins" ? (
          <div className="skins-library-column">
            <section className="skin-library-panel" aria-label="My skins library">
              <nav className="skin-collection-tabs" role="tablist" aria-label="Skin collections">
                {SKIN_COLLECTIONS.map(({ id, label }) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    className={`skin-collection-tab${collection === id ? " active" : ""}`}
                    aria-selected={collection === id}
                    onClick={() => { setCollection(id); setQuery(""); setMenuSkinId(null); }}
                  >
                    {label}
                  </button>
                ))}
              </nav>
              <div className="skin-library-header">
                <div className="skin-library-title">
                  <h3>{collection === "saved" ? "Saved Skins" : "Default Skins"}</h3>
                  <p>
                    {collection === "saved"
                      ? `Imported and account skins saved for ${accountLabel}.`
                      : "Bundled Minecraft skins, available offline and read-only."}
                  </p>
                </div>
                <label className="skin-search">
                  <Search size={17} aria-hidden="true" />
                  <input
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={`Search ${collection === "saved" ? "saved" : "default"} skins...`}
                    aria-label="Search skins"
                  />
                </label>
                <div className="skin-view-switch" role="group" aria-label="Skin library view">
                  <button type="button" className={view === "grid" ? "active" : ""} onClick={() => setView("grid")} aria-label="Grid view" aria-pressed={view === "grid"} title="Grid view">
                    <Grid2X2 size={18} />
                  </button>
                  <button type="button" className={view === "list" ? "active" : ""} onClick={() => setView("list")} aria-label="List view" aria-pressed={view === "list"} title="List view">
                    <List size={18} />
                  </button>
                </div>
                {collection === "saved" ? (
                  <Button type="button" variant="secondary" onClick={() => void beginImport()} disabled={importing || libraryLoading}>
                    {importing ? "Checking..." : "Import"}
                  </Button>
                ) : null}
                {collection === "saved" && activeAccount?.accountType === "microsoft" && selectedSkin ? (
                  <Button
                    type="button"
                    onClick={() => {
                      setApplySkinTarget({ accountId: activeAccount.id, skinId: selectedSkin.id });
                      setApplySkinModel(selectedSkin.model === "auto-detect" ? "" : selectedSkin.model);
                      setApplySkinError(null);
                    }}
                    disabled={applySkinBusy || libraryLoading}
                  >
                    Apply to Minecraft Account
                  </Button>
                ) : null}
              </div>

              {libraryError ? <p className="skin-inline-message error" role="alert">{libraryError}</p> : null}
              {importError && !importPending ? <p className="skin-inline-message error" role="alert">{importError}</p> : null}
              {actionError ? <p className="skin-inline-message error" role="alert">{actionError}</p> : null}
              {profileSkinError ? <p className="skin-inline-message" role="status">Account skin unavailable: {profileSkinError}</p> : null}
              {textureError ? <p className="skin-inline-message" role="alert">{textureError}</p> : null}

              {libraryLoading ? (
                <div className="skin-library-loading" role="status" aria-live="polite">
                  <span className="skin-loading-block" />
                  <span>Loading this profile's skins...</span>
                </div>
              ) : (
                <div className={`skin-card-grid ${view === "list" ? "list-view" : ""}`} onScroll={() => setMenuSkinId(null)}>
                  {collection === "saved" && showUnlistedCurrentSkin ? (
                    <SkinLibraryCard
                      name="Current Skin"
                      model={currentProfileSkin.model}
                      label="Current Minecraft skin"
                      selectLabel="Preview current Minecraft account skin"
                      active
                      selected={!profileLibrary.selectedSkinId && !profileLibrary.selectedDefaultSkinId}
                      onSelect={() => void selectSkin(null)}
                      textureDataUrl={currentProfileSkin.textureDataUrl}
                      fallbackDataUrl={currentProfileSkin.thumbnailDataUrl}
                    />
                  ) : null}
                  {collection === "saved" ? filteredSkins.map((skin) => (
                    <SkinLibraryCard
                      key={skin.id}
                      name={skin.name}
                      model={skin.model}
                      label={skin.name}
                      selectLabel={`Preview ${skin.name}, ${getSkinModelLabel(skin.model)} arms`}
                      selected={profileLibrary.selectedSkinId === skin.id}
                      active={currentProfileSkin?.savedSkinId === skin.id}
                      onSelect={() => void selectSkin(skin.id)}
                      accountId={accountId ?? undefined}
                      skinId={skin.id}
                      fallbackDataUrl={skin.thumbnailDataUrl}
                      menuExpanded={menuSkinId === skin.id}
                      onMenuToggle={(event) => toggleSkinMenu(event, skin.id)}
                    />
                  )) : null}
                  {collection === "defaults" ? filteredDefaultSkins.map((skin) => (
                    <SkinLibraryCard
                      key={skin.id}
                      name={skin.name}
                      model={skin.model}
                      label={skin.name}
                      selectLabel={`Use ${skin.name} as this profile's default skin`}
                      selected={profileLibrary.selectedDefaultSkinId === skin.id}
                      onSelect={() => void selectDefaultSkin(skin.id)}
                      textureDataUrl={skin.textureUrl}
                    />
                  )) : null}
                  {collection === "saved" && !profileLibrary.skins.length && !showUnlistedCurrentSkin ? (
                    <div className="skin-empty-state">
                      <Shirt size={25} aria-hidden="true" />
                      <p>No saved skins for this profile yet.</p>
                      <span>Import a 64 × 64 or legacy 64 × 32 PNG, or connect a Microsoft account to save its current skin.</span>
                    </div>
                  ) : collection === "saved" && filteredSkins.length === 0 && !showUnlistedCurrentSkin && query.trim() ? (
                    <p className="skin-search-empty">No saved skins match “{query.trim()}”.</p>
                  ) : null}
                  {collection === "defaults" && filteredDefaultSkins.length === 0 ? (
                    <p className="skin-search-empty">No default skins match “{query.trim()}”.</p>
                  ) : null}
                </div>
              )}

              <p className="skin-runtime-note">
                <Info size={14} aria-hidden="true" />
                Saved skins stay in this account's library. Apply a saved skin explicitly to change a Microsoft Minecraft profile; the change can affect other launchers too. Offline skins and capes use a launch-local provider without a skin mod; exact Minecraft and loader rendering compatibility has not yet been smoke-tested.
              </p>
            </section>
          </div>
        ) : tab === "browse" ? (
          <section className="skin-browse-panel" aria-labelledby="skin-browse-heading">
            <header className="skin-browse-heading">
              <h3 id="skin-browse-heading">Browse Minecraft skins</h3>
              <p>Look up a Java player's current public skin by username.</p>
            </header>
            <form className="skin-browse-form" onSubmit={(event) => void searchMinecraftSkin(event)}>
              <label className="skin-browse-label" htmlFor="minecraft-skin-username">Minecraft username</label>
              <div className="skin-browse-search-row">
                <input
                  id="minecraft-skin-username"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={16}
                  disabled={browseSaving}
                  placeholder="Enter Minecraft username"
                  value={browseUsername}
                  onChange={(event) => {
                    setBrowseUsername(event.target.value);
                    if (browseError) setBrowseError(null);
                  }}
                  aria-invalid={Boolean(browseError)}
                  aria-describedby={browseError ? "skin-browse-error" : undefined}
                />
                <Button type="submit" disabled={browseLoading || browseSaving}>
                  {browseLoading ? "Searching..." : "Search"}
                </Button>
              </div>
            </form>
            {browseLoading ? (
              <div className="skin-browse-status" role="status" aria-live="polite">
                <span className="skin-loading-block" />
                <span>Looking up the public Minecraft profile and skin...</span>
              </div>
            ) : null}
            {browseError ? (
              <div className="skin-browse-error" id="skin-browse-error" role="alert">
                <p>{browseError}</p>
                {browseResult ? <Button type="button" onClick={() => void useBrowseSkin()} disabled={browseSaving}>Retry Use Skin</Button> : null}
              </div>
            ) : null}
            {browseResult ? (
              <div className="skin-browse-result">
                <div className="skin-browse-result-heading">
                  <div>
                    <h4>{browseResult.username}</h4>
                    <p>Minecraft Java profile skin</p>
                  </div>
                  <button type="button" className="skin-browse-clear" onClick={() => void clearMinecraftSkinSearch()} disabled={browseSaving}>Search another</button>
                </div>
                <div className="skin-browse-result-card">
                  <SkinLibraryCard
                    name={browseResult.username}
                    model={browseResult.model}
                    label={`Minecraft skin for ${browseResult.username}`}
                    selectLabel={`Preview ${browseResult.username}'s Minecraft skin`}
                    selected
                    onSelect={() => undefined}
                    textureDataUrl={browseResult.textureDataUrl}
                  />
                </div>
                {!browseResult.modelKnown ? (
                  <p className="skin-browse-note">Arm model metadata was not provided. Preview uses the classic-arm fallback.</p>
                ) : null}
                <p className="skin-browse-note">Use Skin saves this appearance for compatible modded instances launched with an offline profile. It does not change an official Minecraft account skin.</p>
                <Button type="button" onClick={() => void useBrowseSkin()} disabled={browseSaving}>
                  {browseSaving ? "Saving..." : "Use Skin"}
                </Button>
              </div>
            ) : !browseLoading && !browseError ? (
              <div className="skin-browse-empty">
                <Search size={23} aria-hidden="true" />
                <p>Search by Minecraft Java username to preview a public skin.</p>
              </div>
            ) : null}
          </section>
        ) : (
          <CapeLibrarySection
            activeAccount={activeAccount}
            onCapePreviewChange={handleCapePreviewChange}
          />
        )}
      </div>

      {menuSkinId && menuPosition ? createPortal(
        <div
          className="skin-card-menu skin-card-menu-portal"
          role="menu"
          aria-label={`${profileLibrary.skins.find((skin) => skin.id === menuSkinId)?.name ?? "Skin"} actions`}
          style={{ top: menuPosition.top, left: menuPosition.left }}
        >
          <button autoFocus type="button" role="menuitem" onClick={() => startRename(menuSkinId)}>Rename</button>
          <button type="button" role="menuitem" className="danger" onClick={() => { setRemoveSkinId(menuSkinId); setActionError(null); setMenuSkinId(null); }}>Remove</button>
        </div>,
        document.body,
      ) : null}

      <Modal
        isOpen={applySkinTarget !== null}
        title="Apply skin to Minecraft account?"
        titleIcon={<Shirt size={17} />}
        onClose={() => { if (!applySkinBusy) { setApplySkinTarget(null); setApplySkinError(null); } }}
        className="skin-dialog"
      >
        {applySkinTarget ? (
          <div className="skin-import-form">
            <p>
              This uploads the selected skin and changes the skin on your official Minecraft Java profile.
              The change may also appear in other Minecraft launchers and clients using this account.
            </p>
            <label>
              Player model
              <select
                value={applySkinModel}
                onChange={(event) => setApplySkinModel(event.target.value as SkinModel | "")}
                disabled={applySkinBusy}
              >
                <option value="">Choose a model</option>
                <option value="classic">Classic arms</option>
                <option value="slim">Slim arms</option>
              </select>
            </label>
            {applySkinError ? <p className="skin-inline-message error" role="alert">{applySkinError}</p> : null}
            <div className="modal-actions">
              <Button type="button" variant="ghost" onClick={() => setApplySkinTarget(null)} disabled={applySkinBusy}>Cancel</Button>
              <Button type="button" onClick={() => void confirmApplySkin()} disabled={applySkinBusy || !applySkinModel}>
                {applySkinBusy ? "Applying..." : "Confirm and apply"}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        isOpen={importPending !== null}
        title="Import skin"
        titleIcon={<Upload size={17} />}
        onClose={() => { if (!importing) { setImportPending(null); setImportError(null); } }}
        className="skin-dialog"
      >
        {importPending ? (
          <div className="skin-import-form">
            <div className="skin-import-preview">
              <img src={importPending.thumbnailDataUrl} alt="Skin head preview" />
              <span>Skin PNG validated</span>
            </div>
            <label>
              Skin name
              <input autoFocus value={importName} maxLength={40} onChange={(event) => setImportName(event.target.value)} />
            </label>
            <label>
              Arm model
              <select value={importModel} onChange={(event) => setImportModel(event.target.value as SkinModel)}>
                <option value="classic">Classic arms</option>
                <option value="slim">Slim arms</option>
                <option value="auto-detect">Auto-detect arm model</option>
              </select>
            </label>
            {importError ? <p className="skin-inline-message error" role="alert">{importError}</p> : null}
            <div className="modal-actions">
              <Button type="button" variant="ghost" onClick={() => { setImportPending(null); setImportError(null); }} disabled={importing}>Cancel</Button>
              <Button type="button" onClick={() => void confirmImport()} disabled={importing || !importName.trim()}>
                {importing ? "Importing..." : "Import skin"}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        isOpen={renameSkinId !== null}
        title="Rename skin"
        onClose={() => { if (!actionBusy) setRenameSkinId(null); }}
        className="skin-dialog"
      >
        <div className="skin-import-form">
          <label>
            Skin name
            <input autoFocus value={renameValue} maxLength={40} onChange={(event) => setRenameValue(event.target.value)} />
          </label>
          {renameError ? <p className="skin-inline-message error" role="alert">{renameError}</p> : null}
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={() => setRenameSkinId(null)} disabled={actionBusy}>Cancel</Button>
            <Button type="button" onClick={() => void saveRename()} disabled={actionBusy || !renameValue.trim()}>
              {actionBusy ? "Saving..." : "Save name"}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={removeSkinId !== null}
        title="Remove skin?"
        titleIcon={<Trash2 size={17} />}
        onClose={() => { if (!actionBusy) setRemoveSkinId(null); }}
        className="skin-dialog"
      >
        <p>This removes the skin from this profile's launcher library. It does not delete the original PNG.</p>
        {actionError ? <p className="skin-inline-message error" role="alert">{actionError}</p> : null}
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setRemoveSkinId(null)} disabled={actionBusy}>Cancel</Button>
          <Button type="button" variant="danger" onClick={() => void confirmRemove()} disabled={actionBusy}>
            {actionBusy ? "Removing..." : "Remove skin"}
          </Button>
        </div>
      </Modal>

    </div>
  );
}
