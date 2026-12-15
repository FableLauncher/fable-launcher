// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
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
  onInitialLoadSettled?: () => void;
  transitionLoading: boolean;
}

const EMPTY_LIBRARY: CapeLibrary = {
  capes: [],
  selectedCapeId: NO_CAPE_ID,
  activeOfficialCapeId: null,
  warning: null,
};

export function CapeLibrarySection({ activeAccount, applicationCooldown, onMicrosoftRateLimit, runMicrosoftApplication, onCapePreviewChange, onSignIn, onInitialLoadSettled, transitionLoading }: CapeLibrarySectionProps) {
  const { t } = useTranslation("accounts");
  const applicationCooldownMessage = applicationCooldown.message === "SKIN_COOLDOWN_WAIT"
    ? t("capes.cooldownWait", { seconds: Math.ceil(applicationCooldown.remainingMs / 1000) })
    : applicationCooldown.message;
  const accountId = activeAccount?.id ?? null;
  const accountType = activeAccount?.accountType ?? null;
  const profileName = activeAccount?.accountType === "microsoft"
    ? activeAccount.minecraftProfile?.name ?? activeAccount.displayName
    : t("capes.yourAccount");
  const canLoadCapes = activeAccount?.accountType === "microsoft"
    && Boolean(activeAccount.minecraftProfile)
    && !activeAccount.requiresReauthentication;
  const activeAccountId = useRef(accountId);
  activeAccountId.current = accountId;
  const onInitialLoadSettledRef = useRef(onInitialLoadSettled);
  onInitialLoadSettledRef.current = onInitialLoadSettled;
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
      setLibraryError(accountType === "microsoft" && canLoadCapes ? t("capes.desktopOnly") : null);
      setSyncError(null);
      setActionError(null);
      onCapePreviewChange(null);
      onInitialLoadSettledRef.current?.();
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
        if (current) {
          setLoading(false);
          onInitialLoadSettledRef.current?.();
        }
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
        if (current) setSyncError(rateLimit ? t("capes.rateLimit") : t("capes.syncFailed"));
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
        setSyncError(rateLimit ? t("capes.rateLimit") : t("capes.syncFailed"));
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
          error: error instanceof Error ? error.message : t("capes.applyFailed"),
        });
      }
    } finally {
      applyInFlightRef.current = false;
    }
  };

  if (!canLoadCapes) {
    return (
      <section className={`cape-library-panel${transitionLoading ? "" : " skins-panel-reveal"}`} aria-label={t("capes.sectionAria")}>
        {transitionLoading ? (
          <div className="skin-library-loading" role="status" aria-live="polite">
            <span className="skin-loading-block" aria-hidden="true" />
            <span>{t("capes.loading")}</span>
          </div>
        ) : (
          <>
            <header className="cape-library-header"><div><h3>{t("capes.title")}</h3></div></header>
            <div className="skin-empty-state cape-empty-state">
              <Shirt size={25} aria-hidden="true" />
              <p>{t("capes.signInPrompt")}</p>
              <span>{t("capes.signInHelp")}</span>
              <Button type="button" onClick={onSignIn}>{t("capes.signIn")}</Button>
            </div>
          </>
        )}
      </section>
    );
  }

  return (
    <section className={`cape-library-panel${transitionLoading ? "" : " skins-panel-reveal"}`} aria-label={t("capes.sectionAria")}>
      {transitionLoading ? (
        <div className="skin-library-loading" role="status" aria-live="polite">
          <span className="skin-loading-block" aria-hidden="true" />
          <span>{t("capes.loading")}</span>
        </div>
      ) : (
        <>
      <header className="cape-library-header">
        <div>
          <h3>{t("capes.title")}</h3>
          <p>{t("capes.ownedFor", { profileName })}</p>
        </div>
        <div className="cape-library-actions">
          <span className="cape-count" aria-live="polite">{t("capes.count", { count: ownedCapes.length })}</span>
          {ownedCapes.length ? (
            <Button
              type="button"
              variant={selectedCapeIsActive || applicationPhase === "applied" ? "secondary" : "primary"}
              onClick={() => void applyCape()}
              disabled={loading || syncing || applicationPhase === "applying" || applicationPhase === "applied" || selectedCapeIsActive || !selectedCapeKey || applicationCooldown.blocked}
            >
              {applicationCooldownMessage ?? (applicationCooldown.blocked ? t("capes.applying") : applicationPhase === "applying" ? t("capes.applying") : selectedCapeIsActive || applicationPhase === "applied" ? t("capes.applied") : applicationPhase === "failed" ? t("capes.retry") : t("capes.apply"))}
            </Button>
          ) : null}
          <Button type="button" variant="secondary" onClick={() => void refreshOfficialCapes()} disabled={syncing || loading}>
            <RefreshCw size={15} className={syncing ? "cape-refreshing" : ""} />
            {syncing ? t("capes.refreshing") : t("capes.refresh")}
          </Button>
        </div>
      </header>

      {applicationCooldownMessage && !ownedCapes.length ? (
        <p className="skin-inline-message" role="status" aria-live="polite">{applicationCooldownMessage}</p>
      ) : null}

      {loading ? (
        <div className="skin-library-loading" role="status" aria-live="polite">
          <span className="skin-loading-block" />
          <span>{t("capes.loading")}</span>
        </div>
      ) : null}
      {syncing ? <div className="cape-sync-status" role="status" aria-live="polite">{t("capes.checking")}</div> : null}
      {libraryError ? <p className="skin-inline-message error" role="alert">{libraryError}</p> : null}
      {library.warning ? <p className="skin-inline-message" role="status">{library.warning}</p> : null}
      {syncError ? (
        <div className="skin-inline-message error" role="alert">
          <span>{syncError} {t("capes.keepSynchronized")}</span>
          <Button type="button" variant="secondary" onClick={() => void refreshOfficialCapes()} disabled={syncing}>{t("capes.retry")}</Button>
          {/sign in again|requires sign-in|expired|authentication/i.test(syncError) ? <Button type="button" onClick={onSignIn}>{t("capes.signIn")}</Button> : null}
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
            aria-label={t("capes.previewNoCape")}
            disabled={syncing || applicationPhase === "applying"}
          >
            <span className="cape-card-art cape-no-cape-art"><X size={82} strokeWidth={2} aria-hidden="true" /></span>
            <span className="cape-card-footer">
              <span className="cape-card-name">{t("capes.noCape")}</span>
              {library.selectedCapeId === NO_CAPE_ID && library.activeOfficialCapeId === null ? <span className="cape-card-selected"><Check size={13} /> {t("capes.applied")}</span> : library.selectedCapeId === NO_CAPE_ID ? <span className="cape-card-selected">{t("capes.selected")}</span> : null}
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
                aria-label={t("capes.previewCapeAria", { name: cape.name })}
              >
                <span className="cape-card-art">
                  <span className="cape-artwork-crop" aria-hidden="true"><img src={cape.textureDataUrl} alt="" draggable={false} /></span>
                </span>
                <span className="cape-card-footer">
                  <span className="cape-card-name">{cape.name}</span>
                  {library.selectedCapeId === cape.id && library.activeOfficialCapeId !== cape.id ? <span className="cape-card-selected"><Check size={13} /> {t("capes.selected")}</span> : null}
                  {library.activeOfficialCapeId === cape.id ? <span className="cape-card-selected"><Check size={13} /> {t("capes.activeOnAccount")}</span> : null}
                  <span className="cape-source-label official">{t("capes.minecraftAccount")}</span>
                </span>
              </button>
            </article>
          ))}
        </div>
      ) : null}

      {!loading && !syncing && !syncError && !libraryError && ownedCapes.length === 0 ? (
        <div className="skin-empty-state cape-empty-state">
          <Shirt size={25} aria-hidden="true" />
          <p>{t("capes.noCapes")}</p>
          <span>{t("capes.noCapesHelp")}</span>
        </div>
      ) : null}
      <p className="skin-runtime-note"><Shirt size={14} aria-hidden="true" />{t("capes.runtimeNote")}</p>
        </>
      )}
    </section>
  );
}