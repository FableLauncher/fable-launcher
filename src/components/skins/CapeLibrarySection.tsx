// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useReducer, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Check, RefreshCw, Shirt, X } from "lucide-react";
import type { Account } from "../../types/instance";
import { NO_CAPE_ID, type CapeEntry, type CapeLibrary } from "../../features/skins/model";
import { initialSkinApplicationState, reduceSkinApplicationState } from "../../features/skins/application-state";
import { parseMinecraftRateLimitError, type MicrosoftApplicationCooldownSnapshot, type ObserveMicrosoftRateLimit, type RunMicrosoftApplication } from "../../features/skins/application-cooldown";
import { Button } from "../ui/Button";

interface CapeLibrarySectionProps {
  activeAccount: Account | null;
  applicationCooldown: MicrosoftApplicationCooldownSnapshot;
  onMicrosoftRateLimit: ObserveMicrosoftRateLimit;
  runMicrosoftApplication: RunMicrosoftApplication;
  onCapePreviewChange: (cape: CapeEntry | null) => void;
  onSignIn: () => void;
}

const EMPTY_LIBRARY: CapeLibrary = {
  capes: [],
  selectedCapeId: NO_CAPE_ID,
  activeOfficialCapeId: null,
  warning: null,
};

export function CapeLibrarySection({ activeAccount, applicationCooldown, onMicrosoftRateLimit, runMicrosoftApplication, onCapePreviewChange, onSignIn }: CapeLibrarySectionProps) {
  const accountId = activeAccount?.id ?? null;
  const accountType = activeAccount?.accountType ?? null;
  const profileName = activeAccount?.accountType === "microsoft"
    ? activeAccount.minecraftProfile?.name ?? activeAccount.displayName
    : "your Microsoft account";
  const canLoadCapes = activeAccount?.accountType === "microsoft"
    && Boolean(activeAccount.minecraftProfile)
    && !activeAccount.requiresReauthentication;
  const activeAccountId = useRef(accountId);
  activeAccountId.current = accountId;
  const [libraryState, setLibraryState] = useState<{ accountId: string; library: CapeLibrary } | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [applicationState, dispatchApplication] = useReducer(reduceSkinApplicationState, initialSkinApplicationState);
  const applyInFlightRef = useRef(false);
  const library = libraryState?.accountId === accountId ? libraryState.library : EMPTY_LIBRARY;
  const ownedCapes = library.capes.filter((cape) => cape.source === "official");
  const selectedCapeKey = libraryState?.accountId === accountId ? `${accountId}:${library.selectedCapeId}` : null;
  const applicationStateMatches = applicationState.selectionKey === selectedCapeKey;
  const applicationPhase = applicationStateMatches ? applicationState.phase : "idle";
  const selectedCapeIsActive = library.selectedCapeId === NO_CAPE_ID
    ? library.activeOfficialCapeId === null
    : library.activeOfficialCapeId === library.selectedCapeId;

  useEffect(() => {
    dispatchApplication({ type: "select", selectionKey: selectedCapeKey });
  }, [selectedCapeKey]);

  const applyLibrary = (forAccountId: string, next: CapeLibrary) => {
    if (activeAccountId.current !== forAccountId) return;
    const officialCapes = next.capes.filter((cape) => cape.source === "official");
    setLibraryState({ accountId: forAccountId, library: { ...next, capes: officialCapes } });
    onCapePreviewChange(officialCapes.find((cape) => cape.id === next.selectedCapeId) ?? null);
  };

  useEffect(() => {
    if (!accountId || !canLoadCapes || !isTauri()) {
      setLibraryState(null);
      setLoading(false);
      setSyncing(false);
      setLibraryError(accountType === "microsoft" && canLoadCapes ? "Capes are available in the Fable Launcher desktop app." : null);
      setSyncError(null);
      setActionError(null);
      onCapePreviewChange(null);
      return;
    }

    let current = true;
    setLibraryState(null);
    setLoading(true);
    setSyncing(true);
    setLibraryError(null);
    setSyncError(null);
    setActionError(null);
    onCapePreviewChange(null);

    const load = async () => {
      try {
        const stored = await invoke<CapeLibrary>("list_capes", { accountId });
        if (current) applyLibrary(accountId, stored);
      } catch (error) {
        if (current) setLibraryError(error instanceof Error ? error.message : String(error));
      } finally {
        if (current) setLoading(false);
      }

      try {
        const synchronized = await invoke<CapeLibrary>("sync_minecraft_capes", { accountId, force: false });
        if (current) {
          applyLibrary(accountId, synchronized);
          setLibraryError(null);
          setSyncError(null);
        }
      } catch (error) {
        const rateLimit = parseMinecraftRateLimitError(error);
        if (rateLimit) onMicrosoftRateLimit(accountId, rateLimit.retryAfterMs);
        if (current) setSyncError(rateLimit?.message ?? (error instanceof Error ? error.message : String(error)));
      } finally {
        if (current) setSyncing(false);
      }
    };
    void load();
    return () => { current = false; };
  }, [accountId, accountType, canLoadCapes, onCapePreviewChange, onMicrosoftRateLimit]);

  const refreshOfficialCapes = async () => {
    if (!accountId || !canLoadCapes || syncing) return;
    setSyncing(true);
    setSyncError(null);
    try {
      const synchronized = await invoke<CapeLibrary>("sync_minecraft_capes", { accountId, force: true });
      if (activeAccountId.current === accountId) {
        applyLibrary(accountId, synchronized);
        setLibraryError(null);
      }
    } catch (error) {
      const rateLimit = parseMinecraftRateLimitError(error);
      if (rateLimit) onMicrosoftRateLimit(accountId, rateLimit.retryAfterMs);
      if (activeAccountId.current === accountId) {
        setSyncError(rateLimit?.message ?? (error instanceof Error ? error.message : String(error)));
      }
    } finally {
      if (activeAccountId.current === accountId) setSyncing(false);
    }
  };

  const chooseCape = async (capeId: string) => {
    if (!accountId || !canLoadCapes || !isTauri() || syncing || applicationPhase === "applying") return;
    setActionError(null);
    try {
      const next = await invoke<CapeLibrary>("select_cape", { accountId, capeId });
      applyLibrary(accountId, next);
    } catch (error) {
      if (activeAccountId.current === accountId) setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const applyCape = async () => {
    if (!accountId || !canLoadCapes || !isTauri() || syncing || loading || selectedCapeIsActive || applyInFlightRef.current) return;
    const targetAccountId = accountId;
    const selectionKey = selectedCapeKey;
    if (!selectionKey) return;
    applyInFlightRef.current = true;
    dispatchApplication({ type: "start", selectionKey });
    setActionError(null);
    try {
      const applied = await runMicrosoftApplication(targetAccountId, () => invoke<CapeLibrary>("apply_cape", {
        accountId: targetAccountId,
        capeId: library.selectedCapeId,
      }));
      if (activeAccountId.current !== targetAccountId) return;
      applyLibrary(targetAccountId, applied);
      dispatchApplication({ type: "success", selectionKey, skinId: library.selectedCapeId });
    } catch (error) {
      if (activeAccountId.current === targetAccountId) {
        dispatchApplication({
          type: "failure",
          selectionKey,
          error: error instanceof Error ? error.message : "Unable to apply this cape.",
        });
      }
    } finally {
      applyInFlightRef.current = false;
    }
  };

  if (!canLoadCapes) {
    return (
      <section className="cape-library-panel" aria-label="Minecraft account capes">
        <header className="cape-library-header"><div><h3>Capes</h3></div></header>
        <div className="skin-empty-state cape-empty-state">
          <Shirt size={25} aria-hidden="true" />
          <p>Sign in to view your capes</p>
          <span>Your Minecraft capes are linked to your Microsoft account. Sign in to view capes owned by your account.</span>
          <Button type="button" onClick={onSignIn}>Sign in with Microsoft</Button>
        </div>
      </section>
    );
  }

  return (
    <section className="cape-library-panel" aria-label="Minecraft account capes">
      <header className="cape-library-header">
        <div>
          <h3>Capes</h3>
          <p>Owned Minecraft capes for {profileName}.</p>
        </div>
        <div className="cape-library-actions">
          <span className="cape-count" aria-live="polite">{ownedCapes.length} {ownedCapes.length === 1 ? "cape" : "capes"}</span>
          {ownedCapes.length ? (
            <Button
              type="button"
              variant={selectedCapeIsActive || applicationPhase === "applied" ? "secondary" : "primary"}
              onClick={() => void applyCape()}
              disabled={loading || syncing || applicationPhase === "applying" || applicationPhase === "applied" || selectedCapeIsActive || !selectedCapeKey || applicationCooldown.blocked}
            >
              {applicationCooldown.message ?? (applicationCooldown.blocked ? "Applying..." : applicationPhase === "applying" ? "Applying..." : selectedCapeIsActive || applicationPhase === "applied" ? "Applied" : applicationPhase === "failed" ? "Retry Apply" : "Apply Cape")}
            </Button>
          ) : null}
          <Button type="button" variant="secondary" onClick={() => void refreshOfficialCapes()} disabled={syncing || loading}>
            <RefreshCw size={15} className={syncing ? "cape-refreshing" : ""} />
            {syncing ? "Refreshing..." : "Refresh"}
          </Button>
        </div>
      </header>

      {applicationCooldown.message && !ownedCapes.length ? (
        <p className="skin-inline-message" role="status" aria-live="polite">{applicationCooldown.message}</p>
      ) : null}

      {loading ? (
        <div className="skin-library-loading" role="status" aria-live="polite">
          <span className="skin-loading-block" />
          <span>Loading your Minecraft capes...</span>
        </div>
      ) : null}
      {syncing ? <div className="cape-sync-status" role="status" aria-live="polite">Checking the authenticated Minecraft profile...</div> : null}
      {libraryError ? <p className="skin-inline-message error" role="alert">{libraryError}</p> : null}
      {library.warning ? <p className="skin-inline-message" role="status">{library.warning}</p> : null}
      {syncError ? (
        <div className="skin-inline-message error" role="alert">
          <span>{syncError} Previously synchronized capes for this account are kept.</span>
          <Button type="button" variant="secondary" onClick={() => void refreshOfficialCapes()} disabled={syncing}>Retry</Button>
          {/sign in again|requires sign-in|expired|authentication/i.test(syncError) ? <Button type="button" onClick={onSignIn}>Sign in with Microsoft</Button> : null}
        </div>
      ) : null}
      {actionError ? <p className="skin-inline-message error" role="alert">{actionError}</p> : null}
      {applicationState.error && applicationStateMatches ? <p className="skin-inline-message error" role="alert">{applicationState.error}</p> : null}

      {!loading && ownedCapes.length ? (
        <div className="cape-card-grid">
          <button
            type="button"
            className={`cape-card cape-system-card${library.selectedCapeId === NO_CAPE_ID ? " selected" : ""}`}
            onClick={() => void chooseCape(NO_CAPE_ID)}
            aria-pressed={library.selectedCapeId === NO_CAPE_ID}
            aria-label="Preview without a Minecraft cape"
            disabled={syncing || applicationPhase === "applying"}
          >
            <span className="cape-card-art cape-no-cape-art"><X size={82} strokeWidth={2} aria-hidden="true" /></span>
            <span className="cape-card-footer">
              <span className="cape-card-name">No Cape</span>
              {library.selectedCapeId === NO_CAPE_ID && library.activeOfficialCapeId === null ? <span className="cape-card-selected"><Check size={13} /> Applied</span> : library.selectedCapeId === NO_CAPE_ID ? <span className="cape-card-selected">Selected</span> : null}
            </span>
          </button>
          {ownedCapes.map((cape) => (
            <article key={cape.id} className={`cape-card${library.selectedCapeId === cape.id ? " selected" : ""}`}>
              <button
                type="button"
                className="cape-card-select"
                onClick={() => void chooseCape(cape.id)}
                disabled={syncing || applicationPhase === "applying"}
                aria-pressed={library.selectedCapeId === cape.id}
                aria-label={`Preview ${cape.name} on the player`}
              >
                <span className="cape-card-art">
                  <span className="cape-artwork-crop" aria-hidden="true"><img src={cape.textureDataUrl} alt="" draggable={false} /></span>
                </span>
                <span className="cape-card-footer">
                  <span className="cape-card-name">{cape.name}</span>
                  {library.selectedCapeId === cape.id && library.activeOfficialCapeId !== cape.id ? <span className="cape-card-selected"><Check size={13} /> Selected</span> : null}
                  {library.activeOfficialCapeId === cape.id ? <span className="cape-card-selected"><Check size={13} /> Active on account</span> : null}
                  <span className="cape-source-label official">Minecraft account</span>
                </span>
              </button>
            </article>
          ))}
        </div>
      ) : null}

      {!loading && !syncing && !syncError && !libraryError && ownedCapes.length === 0 ? (
        <div className="skin-empty-state cape-empty-state">
          <Shirt size={25} aria-hidden="true" />
          <p>No capes found</p>
          <span>Your Minecraft account does not currently have any owned capes.</span>
        </div>
      ) : null}
      <p className="skin-runtime-note"><Shirt size={14} aria-hidden="true" />Only capes returned by the authenticated Minecraft profile are shown. Selection changes the preview; apply to change the active account cape.</p>
    </section>
  );
}