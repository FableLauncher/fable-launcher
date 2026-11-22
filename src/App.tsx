// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { CreateInstanceDialog, InstanceActionsDialog } from "./components/instances/InstanceDialogs";
import { InstanceImportDialog } from "./components/instances/InstanceImportDialog";
import { AddAccountView } from "./components/layout/AddAccountView";
import { OfflineProfileDialog } from "./components/layout/OfflineProfileDialog";
import { Sidebar, type NavKey } from "./components/layout/Sidebar";
import { BetaWarningDialog } from "./components/layout/BetaWarningDialog";
import { StartupFailureScreen, StartupScreen, verifyStartupLogo } from "./components/layout/StartupScreen";
import { APP_VERSION, getBetaReleaseInfo } from "./config/appVersion.ts";
import { TopBar } from "./components/layout/TopBar";
import { Button } from "./components/ui/Button";
import { Modal } from "./components/ui/Modal";
import { Toast, type ToastItem } from "./components/ui/Toast";
import { BUILTIN_INSTANCE_ICON_PREFIX, builtinInstanceIcons } from "./features/instanceIcons";
import { preserveNewerInstanceOrganization, withoutInstance, withoutInstanceOrganization } from "./features/instances/library";
import {
  contentInstallFailedNotification,
  contentInstalledNotification,
  contentUpdatedNotification,
  instanceCreatedNotification,
  instanceExportedNotification,
  instanceImportedNotification,
  instanceRepairedNotification,
  installationCompletedNotification,
  installationFailedNotification,
  launchFailedNotification,
  updateAvailableNotification,
  updateFailedNotification,
  updatesCompletedNotification,
  type LauncherNotification,
  type NotificationInput,
  type NotificationSeverity,
} from "./features/notifications/model";
import { DEFAULT_LAUNCHER_PREFERENCES, getAccentForeground, shouldShowNotificationToast, type LauncherPreferences } from "./features/settings/preferences";
import { createStartupState, normalizeStartupFailure, presentStartupSuccess, reduceStartupState, runStartupAttempt, startStartupAttemptAfterCommit, StartupStatusPresenter, type StartupProgressEvent, type StartupReport, type StartupStage } from "./features/startup/model";
import { Browse } from "./pages/Browse";
import { Downloads } from "./pages/Downloads";
import { Home } from "./pages/Home";
import { Instances } from "./pages/Instances";
import { Servers } from "./pages/Servers";
import { Settings, type SettingsDraft } from "./pages/Settings";
import { Skins } from "./pages/Skins";
import { InstanceDetail } from "./pages/InstanceDetail";
import { InstanceSettingsView } from "./components/instances/InstanceSettingsView";
import type { ContentProject } from "./features/content/types";
import { contentProviders } from "./features/content/providers";
import { compatibleVersionForInstance, type InstallableContentType } from "./features/content/compatibility";
import { InstallationQueueManager, type InstallationQueueJob } from "./features/content/installationQueue";
import type { InstanceAction } from "./components/instances/InstanceActionMenu";
import { isUsableAccount } from "./features/accounts/validation";
import { createProfileSwitchRunner, PROFILE_SWITCH_MINIMUM_VISIBLE_MS } from "./features/accounts/profileSwitch";
import { ProfileSwitchOverlay } from "./components/layout/ProfileSwitchOverlay";
import { useMotionPresence } from "./features/motion/useMotionPresence";
import { checkForInnoUpdates, getInnoUpdateState, startInnoUpdate, type InnoUpdateProgress } from "./features/updates/inno";
import { shouldBlockLauncherStartupForInnoUpdate } from "./features/updates/model";
import type { AccountState, BrowseCategory, ContentInstallResult, ContentUpdateCheck, CreateInstanceSettings, Instance, InstanceOrganization, InstanceSettingsUpdate, LauncherConfig, LibraryGroup, MinecraftExited, MinecraftInstallProgress, MinecraftLaunchState, MinecraftOutput, OfflineProfile } from "./types/instance";
import { transitionView } from "./features/motion/viewTransitions.ts";
import "./App.css";
import "./fable-theme.css";
import "./features/motion/foundation.css";

type InstanceActionMode = "settings" | "rename" | "delete" | "duplicate";

function initialInnoUpdateProgress(): InnoUpdateProgress {
  return {
    operationId: null,
    status: "checking",
    channel: APP_VERSION.beta ? "beta" : "stable",
    installedVersion: APP_VERSION.version,
    availableVersion: null,
    downloadedBytes: 0,
    totalBytes: null,
    percentage: null,
    bytesPerSecond: null,
    message: null,
    errorCode: null,
  };
}

function App() {
  const [attempt, setAttempt] = useState(0);
  const [startupState, dispatchStartup] = useReducer(reduceStartupState, createStartupState(""));
  const [presentedStage, setPresentedStage] = useState<StartupStage>("checkingUpdates");
  const [innoUpdate, setInnoUpdate] = useState<InnoUpdateProgress>(initialInnoUpdateProgress);
  const startupUpdateCheckRef = useRef<Promise<InnoUpdateProgress> | null>(null);
  const splashVisibleAt = useRef<number | null>(null);
  const onSplashVisible = useCallback(() => {
    splashVisibleAt.current ??= performance.now();
  }, []);

  const checkAndStartInnoUpdate = useCallback(async () => {
    try {
      const checked = await checkForInnoUpdates();
      setInnoUpdate(checked);
      if (checked.status !== "updateAvailable") return checked;
      const started = await startInnoUpdate();
      setInnoUpdate(started);
      return started;
    } catch (error: unknown) {
      const failed: InnoUpdateProgress = {
        operationId: crypto.randomUUID(),
        status: "failed",
        channel: APP_VERSION.beta ? "beta" : "stable",
        installedVersion: APP_VERSION.version,
        availableVersion: null,
        downloadedBytes: 0,
        totalBytes: null,
        percentage: null,
        bytesPerSecond: null,
        message: typeof error === "string" ? error : "Unable to check for updates. Check your connection and try again.",
        errorCode: "updaterUnavailable",
      };
      setInnoUpdate(failed);
      return failed;
    }
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    const initializeUpdater = async () => {
      const stop = await listen<InnoUpdateProgress>("inno-update-progress", (event) => {
        if (active) setInnoUpdate(event.payload);
      });
      if (!active) {
        stop();
        return;
      }
      unlisten = stop;
      const snapshot = await getInnoUpdateState();
      if (active && snapshot.status !== "idle") setInnoUpdate(snapshot);
    };
    void initializeUpdater().catch((error: unknown) => {
      console.warn("Launcher updater state is unavailable; startup will continue.", error);
      if (!active) return;
      setInnoUpdate((current) => ({
        ...current,
        operationId: current.operationId ?? crypto.randomUUID(),
        status: "failed",
        message: "The Fable Launcher update check could not be completed. You can continue using the launcher.",
        errorCode: "updaterUnavailable",
      }));
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const attemptId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `startup-${Date.now()}-${attempt}`;
    const controller = new AbortController();
    const initialStage: StartupStage = "checkingUpdates";
    setPresentedStage(initialStage);
    const statusPresenter = new StartupStatusPresenter(
      initialStage,
      setPresentedStage,
      controller.signal,
    );
    dispatchStartup({ type: "retry", attemptId });

    void startStartupAttemptAfterCommit(controller.signal, async () => {
      try {
        if (isTauri()) {
          const updateCheck = startupUpdateCheckRef.current
            ?? (startupUpdateCheckRef.current = checkAndStartInnoUpdate());
          const updateResult = await updateCheck;
          if (controller.signal.aborted) return;
          if (shouldBlockLauncherStartupForInnoUpdate(updateResult)) {
            throw {
              code: updateResult.errorCode ?? "updaterUnavailable",
              message: updateResult.message ?? "The update check could not be completed. Retry launching Fable Launcher.",
              retryable: true,
            };
          }
          if (updateResult.status !== "upToDate" && updateResult.status !== "manualInstallationRequired") return;
        }
        if (controller.signal.aborted) return;
        setPresentedStage("initializing");
        statusPresenter.push("initializing");

        let showStartupProgress = false;
        let latestStartupStage: StartupStage | null = null;
        const reportPromise = isTauri()
          ? runStartupAttempt(attemptId, {
            listen: async (onProgress) => {
              return listen<StartupProgressEvent>("startup-progress", (event) => onProgress(event.payload));
            },
            checkResources: verifyStartupLogo,
            validate: (id) => invoke<StartupReport>("validate_startup", { attemptId: id }),
          }, controller.signal, (event) => {
            if (event.stage !== "initializing") {
              if (showStartupProgress) statusPresenter.push(event.stage);
              else latestStartupStage = event.stage;
            }
            dispatchStartup({ type: "progress", event });
          },
          )
          : Promise.resolve({
            preferences: DEFAULT_LAUNCHER_PREFERENCES,
            libraryGroups: [],
            instanceOrganization: {},
            instances: [],
            accountState: { accounts: [], activeAccountId: null },
            accountStateError: null,
          });
        if (controller.signal.aborted) return;
        showStartupProgress = true;
        statusPresenter.push(latestStartupStage ?? "checkingDirectories");
        const report = await reportPromise;
        if (controller.signal.aborted) return;
        if (isTauri()) {
          const current = report.accountState.accounts.find((account) => account.id === report.accountState.activeAccountId) ?? null;
          if (!isUsableAccount(current)) {
            const replacement = report.accountState.accounts.find(isUsableAccount);
            if (replacement && replacement.id !== report.accountState.activeAccountId) {
              try {
                report.accountState = await invoke<AccountState>("select_account", { accountId: replacement.id });
              } catch (error: unknown) {
                console.warn("Unable to select a saved account during startup.", error);
                report.accountStateError ??= "Saved accounts couldn't be checked. You can still add an account or try again.";
              }
            }
          }
        }
        dispatchStartup({
          type: "progress",
          event: { attemptId, stage: "finalizing", progress: 95 },
        });
        statusPresenter.push("finalizing");
        dispatchStartup({ type: "success", attemptId, report });
        const statusPresentation = statusPresenter.finish();
        await presentStartupSuccess(
          splashVisibleAt.current ?? performance.now(),
          controller.signal,
          () => dispatchStartup({ type: "exit", attemptId }),
          () => dispatchStartup({ type: "ready", attemptId }),
          window.matchMedia("(prefers-reduced-motion: reduce)").matches,
          undefined,
          statusPresentation,
        );
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        controller.abort();
        console.error("Fable Launcher startup validation failed.", error);
        dispatchStartup({ type: "failure", attemptId, failure: normalizeStartupFailure(error) });
      }
    });

    return () => controller.abort();
  }, [attempt]);

  if (startupState.status === "ready" || startupState.status === "exiting") {
    return (
      <>
        <LauncherApp
          bootstrap={startupState.report}
          startupEntering={startupState.status === "exiting"}
          innoUpdate={innoUpdate}
          onCheckInnoUpdates={checkAndStartInnoUpdate}
        />
        {startupState.status === "exiting" ? (
          <StartupScreen
            stage="finalizing"
            progress={100}
            exiting
            onVisible={onSplashVisible}
          />
        ) : null}
      </>
    );
  }
  if (startupState.status === "error") {
    return (
      <StartupFailureScreen
        failure={startupState.failure}
        onRetry={() => {
          splashVisibleAt.current = null;
          startupUpdateCheckRef.current = null;
          setInnoUpdate(initialInnoUpdateProgress());
          setAttempt((current) => current + 1);
        }}
      />
    );
  }
  return (
    <StartupScreen
      stage={startupState.status === "loading" || startupState.status === "completing" ? presentedStage : "finalizing"}
      progress={startupState.status === "loading" ? startupState.progress : 100}
      updateProgress={innoUpdate}
      onVisible={onSplashVisible}
    />
  );
}

function LauncherApp({
  bootstrap,
  startupEntering = false,
  innoUpdate,
  onCheckInnoUpdates,
}: {
  bootstrap: StartupReport;
  startupEntering?: boolean;
  innoUpdate: InnoUpdateProgress;
  onCheckInnoUpdates: () => Promise<InnoUpdateProgress>;
}) {
  const betaRelease = getBetaReleaseInfo();
  const updateAvailable = innoUpdate.status === "updateAvailable";
  const updateBusy = ["checking", "downloading", "verifying", "preparingInstall", "installing", "restarting"].includes(innoUpdate.status);
  const updateStatus = innoUpdate.status;
  const [activePage, setActivePage] = useState<NavKey>("home");
  const [globalSettingsOpen, setGlobalSettingsOpen] = useState(false);
  const [browseInitialCategory, setBrowseInitialCategory] = useState<BrowseCategory>("Modpacks");
  const [browseInstanceId, setBrowseInstanceId] = useState<string | null>(null);
  const [homeBrowseProject, setHomeBrowseProject] = useState<ContentProject | null>(null);
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [launcherPreferences, setLauncherPreferences] = useState<LauncherPreferences>(bootstrap.preferences);
  const launcherPreferencesLoading = false;
  const launcherPreferencesRef = useRef(launcherPreferences);
  const savedLauncherPreferencesRef = useRef(bootstrap.preferences);
  useEffect(() => {
    if (!isTauri() || !launcherPreferences.automaticUpdateChecksEnabled) return;
    let active = true;
    const checkAutomatically = () => {
      void onCheckInnoUpdates().catch((error: unknown) => {
        if (active) console.warn("Automatic launcher update check failed.", error);
      });
    };
    checkAutomatically();
    const timer = window.setInterval(checkAutomatically, 6 * 60 * 60 * 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [launcherPreferences.automaticUpdateChecksEnabled, onCheckInnoUpdates]);
  const [modalState, setModalState] = useState<{ title: string; message: string } | null>(null);
  const [instances, setInstances] = useState<Instance[]>(bootstrap.instances);
  const [libraryGroups, setLibraryGroups] = useState<LibraryGroup[]>(bootstrap.libraryGroups);
  const [libraryOrganization, setLibraryOrganization] = useState<Record<string, InstanceOrganization>>(bootstrap.instanceOrganization);
  const libraryOrganizationRef = useRef<Record<string, InstanceOrganization>>(bootstrap.instanceOrganization);
  const organizationSaveVersions = useRef(new Map<string, number>());
  const instancesRef = useRef<Instance[]>([]);
  const fabricApiEnsuresRef = useRef(new Map<string, Promise<ContentInstallResult>>());
  const instancesLoading = false;
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(bootstrap.instances[0]?.id ?? null);
  const [instanceDetailId, setInstanceDetailId] = useState<string | null>(null);
  const [createInstanceOpen, setCreateInstanceOpen] = useState(false);
  const [instanceSettingsDialog, setInstanceSettingsDialog] = useState<{ instanceId: string; focusIcon: boolean } | null>(null);
  const [importMode, setImportMode] = useState<"modpack" | "launcher" | null>(null);
  const [selectedInstance, setSelectedInstance] = useState<Instance | null>(null);
  const [instanceActionMode, setInstanceActionMode] = useState<InstanceActionMode>("settings");
  const [installationProgress, setInstallationProgress] = useState<Record<string, MinecraftInstallProgress>>({});
  const installationQueueRef = useRef<InstallationQueueManager | null>(null);
  if (!installationQueueRef.current) installationQueueRef.current = new InstallationQueueManager(2);
  const [installationJobs, setInstallationJobs] = useState<InstallationQueueJob[]>([]);
  const [offlineProfileOpen, setOfflineProfileOpen] = useState(false);
  const [offlineProfileEditingId, setOfflineProfileEditingId] = useState<string | null>(null);
  const [accountState, setAccountState] = useState<AccountState>(bootstrap.accountState);
  const [profileSwitchPending, setProfileSwitchPending] = useState(false);
  const profileSwitchPresence = useMotionPresence(profileSwitchPending, "normal");
  const [accountStateError, setAccountStateError] = useState<string | null>(
    bootstrap.accountStateError ?? (!isTauri() ? "Account management is only available in the Fable Launcher desktop app." : null),
  );
  const profileSwitchRunnerRef = useRef<ReturnType<typeof createProfileSwitchRunner> | null>(null);
  if (!profileSwitchRunnerRef.current) {
    profileSwitchRunnerRef.current = createProfileSwitchRunner({
      minimumVisibleMs: PROFILE_SWITCH_MINIMUM_VISIBLE_MS,
    });
  }
  const profileSwitchAbortControllerRef = useRef<AbortController | null>(null);
  useEffect(() => () => profileSwitchAbortControllerRef.current?.abort(), []);
  const [accountRemovalId, setAccountRemovalId] = useState<string | null>(null);
  const [avatarRefreshKey, setAvatarRefreshKey] = useState(0);
  const [microsoftAuthOpen, setMicrosoftAuthOpen] = useState(false);
  const [microsoftAuthBusy, setMicrosoftAuthBusy] = useState(false);
  const [microsoftAuthError, setMicrosoftAuthError] = useState<string | null>(null);
  const [launchStates, setLaunchStates] = useState<Record<string, MinecraftLaunchState>>({});
  const [minecraftLogs, setMinecraftLogs] = useState<Record<string, string[]>>({});
  const accountRefreshRef = useRef<(() => void) | null>(null);

  const pushToast = (title: string, message: string, severity: NotificationSeverity = "info") => {
    if (!launcherPreferencesRef.current.toastNotificationsEnabled) return;
    const id = Date.now() + Math.random();
    setToasts((current) => [...current.slice(-2), { id, title, message, severity, duration: severity === "error" ? 7000 : 4500 }]);
  };

  const showToast = (message: string) => pushToast("Fable Launcher", message);

  const reportedInnoFailureRef = useRef<string | null>(null);
  useEffect(() => {
    if (innoUpdate.status !== "failed" || !innoUpdate.operationId) return;
    if (reportedInnoFailureRef.current === innoUpdate.operationId) return;
    reportedInnoFailureRef.current = innoUpdate.operationId;
    showToast(innoUpdate.message ?? "The Fable Launcher update could not be completed.");
  }, [innoUpdate.operationId, innoUpdate.status, innoUpdate.message]);

  useEffect(() => { instancesRef.current = instances; }, [instances]);
  useEffect(() => installationQueueRef.current?.subscribe(setInstallationJobs), []);
  useEffect(() => { launcherPreferencesRef.current = launcherPreferences; }, [launcherPreferences]);
  useEffect(() => {
    const root = document.documentElement;
    const appShell = document.querySelector<HTMLElement>(".app-shell");
    root.dataset.theme = "dark";
    root.dataset.reducedMotion = String(launcherPreferences.reducedMotion);
    root.dataset.density = launcherPreferences.densityPreset;
    root.dataset.libraryCardSize = launcherPreferences.libraryCardSize;
    root.dataset.showTooltips = String(launcherPreferences.showTooltips);
    root.dataset.highContrast = String(launcherPreferences.highContrast);
    root.dataset.animationIntensity = launcherPreferences.animationIntensity;
    root.style.colorScheme = "dark";
    root.style.fontSize = `${launcherPreferences.interfaceScalePercent / 100 * 16}px`;
    const accent = launcherPreferences.customAccentColor;
    const hover = `color-mix(in srgb, ${accent} 84%, white)`;
    const active = `color-mix(in srgb, ${accent} 78%, black)`;
    const muted = `color-mix(in srgb, ${accent} 14%, transparent)`;
    const border = `color-mix(in srgb, ${accent} 48%, transparent)`;
    const applyAccent = (element: HTMLElement) => {
      const style = element.style;
      style.setProperty("--accent", accent);
      style.setProperty("--accent-foreground", getAccentForeground(accent));
      style.setProperty("--accent-hover", hover);
      style.setProperty("--accent-active", active);
      style.setProperty("--accent-blue", accent);
      style.setProperty("--accent-blue-hover", hover);
      style.setProperty("--accent-blue-soft", muted);
      style.setProperty("--accent-blue-border", border);
      style.setProperty("--accent-hover", hover);
      style.setProperty("--accent-active", active);
      style.setProperty("--accent-muted", muted);
      style.setProperty("--border-active", border);
      style.setProperty("--info", accent);
      style.setProperty("--acc", accent);
      style.setProperty("--acc2", active);
      style.setProperty("--amber", accent);
      style.setProperty("--amber-bright", hover);
      style.setProperty("--amber-soft", muted);
      style.setProperty("--fable-amber", accent);
      style.setProperty("--fable-amber-strong", active);
      style.setProperty("--home-accent", accent);
      style.setProperty("--home-accent-hover", hover);
      style.setProperty("--home-accent-pressed", active);
    };
    applyAccent(root);
    if (appShell) applyAccent(appShell);
    return () => {
      delete root.dataset.theme;
      delete root.dataset.reducedMotion;
      delete root.dataset.density;
      delete root.dataset.libraryCardSize;
      delete root.dataset.showTooltips;
      delete root.dataset.highContrast;
      delete root.dataset.animationIntensity;
      root.style.removeProperty("color-scheme");
      root.style.removeProperty("font-size");
      if (appShell) {
        for (const property of [
          "--accent", "--accent-foreground", "--accent-blue", "--accent-blue-hover",
          "--accent-hover", "--accent-active",
          "--accent-blue-soft", "--accent-blue-border",
          "--accent-muted", "--border-active", "--info", "--acc", "--acc2", "--amber",
          "--amber-bright", "--amber-soft", "--fable-amber", "--fable-amber-strong",
          "--home-accent", "--home-accent-hover", "--home-accent-pressed",
        ]) appShell.style.removeProperty(property);
      }
      for (const property of [
        "--accent", "--accent-foreground", "--accent-blue", "--accent-blue-hover",
        "--accent-hover", "--accent-active",
        "--accent-blue-soft", "--accent-blue-border",
        "--accent-muted", "--border-active", "--info", "--acc", "--acc2", "--amber",
        "--amber-bright", "--amber-soft", "--fable-amber", "--fable-amber-strong",
        "--home-accent", "--home-accent-hover", "--home-accent-pressed",
      ]) root.style.removeProperty(property);
    };
  }, [
    launcherPreferences.customAccentColor,
    launcherPreferences.interfaceScalePercent,
    launcherPreferences.densityPreset,
    launcherPreferences.libraryCardSize,
    launcherPreferences.highContrast,
    launcherPreferences.animationIntensity,
    launcherPreferences.reducedMotion,
    launcherPreferences.showTooltips,
  ]);
  const findInstance = (instanceId: string) => instancesRef.current.find((instance) => instance.id === instanceId) ?? null;
  const activeProfile = accountState.accounts.find((account) => account.id === accountState.activeAccountId) ?? null;
  const accountRequired = !isUsableAccount(activeProfile);
  const offlineProfile = activeProfile?.accountType === "offline" ? activeProfile : null;
  const offlineProfileForDialog = accountState.accounts.find((account) => account.id === offlineProfileEditingId && account.accountType === "offline") as OfflineProfile | undefined ?? null;
  const accountRemovalTarget = accountState.accounts.find((account) => account.id === accountRemovalId) ?? null;

  const createNotification = async (input: NotificationInput, showUserToast = true) => {
    if (!isTauri()) return;
    try {
      const created = await invoke<LauncherNotification | null>("create_notification", { input });
      if (!created) return;
      if (showUserToast && shouldShowNotificationToast(input, launcherPreferencesRef.current)) pushToast(created.title, created.message, created.severity);
    } catch (error) {
      console.error("Unable to save notification", error);
    }
  };

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let refreshing = false;
    const refreshAccounts = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        let state = await invoke<AccountState>("get_account_state");
        if (!active) return;
        const current = state.accounts.find((account) => account.id === state.activeAccountId) ?? null;
        if (!isUsableAccount(current)) {
          const replacement = state.accounts.find(isUsableAccount);
          if (replacement && replacement.id !== state.activeAccountId) {
            state = await invoke<AccountState>("select_account", { accountId: replacement.id });
          }
        }
        if (!active) return;
        setAccountState(state);
        setAccountStateError(null);
      } catch (error: unknown) {
        if (!active) return;
        console.warn("Unable to verify saved account state", error);
        setAccountStateError("Saved accounts couldn't be checked. You can still add an account or try again.");
      } finally {
        refreshing = false;
      }
    };
    accountRefreshRef.current = () => { void refreshAccounts(); };
    const timer = window.setInterval(refreshAccounts, 120_000);
    return () => {
      active = false;
      accountRefreshRef.current = null;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const refreshManagedVersions = () => {
      void invoke<Instance[]>("refresh_managed_minecraft_versions")
        .then((refreshed) => {
          if (!active) return;
          instancesRef.current = refreshed;
          setInstances(refreshed);
        })
        .catch((error: unknown) => console.warn("Unable to refresh managed Minecraft versions", error));
    };
    const timer = window.setInterval(refreshManagedVersions, 6 * 60 * 60 * 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let unlisteners: Array<() => void> = [];
    let current = true;
    void Promise.all([
      listen<MinecraftInstallProgress>("minecraft-install-progress", (event) => {
        setInstallationProgress((progress) => ({ ...progress, [event.payload.instanceId]: event.payload }));
        const phase = event.payload.phase.toLowerCase();
        const status = event.payload.total > 0
          ? "Downloading"
          : phase.includes("install") || phase.includes("commit") || phase.includes("verif")
            ? "Installing"
            : "Resolving dependencies";
        installationQueueRef.current?.reportProgress(event.payload.instanceId, event.payload.phase, {
          percentage: event.payload.total > 0 ? event.payload.percentage : null,
          downloaded: event.payload.total > 0 ? event.payload.downloaded : null,
          total: event.payload.total > 0 ? event.payload.total : null,
        }, status);
      }),
      listen<{ instanceId: string }>("minecraft-launching", (event) => setLaunchStates((states) => ({ ...states, [event.payload.instanceId]: "launching" }))),
      listen<{ instanceId: string }>("minecraft-started", (event) => setLaunchStates((states) => ({ ...states, [event.payload.instanceId]: "running" }))),
      listen<{ instanceId: string }>("minecraft-stopping", (event) => setLaunchStates((states) => ({ ...states, [event.payload.instanceId]: "stopping" }))),
      listen<MinecraftExited>("minecraft-exited", (event) => {
        const { instanceId, exitCode, success, stoppedByLauncher } = event.payload;
        setLaunchStates((states) => ({ ...states, [instanceId]: success || stoppedByLauncher ? "exited" : "error" }));
        if (!success && !stoppedByLauncher) {
          const instance = findInstance(instanceId);
          if (instance) void createNotification(launchFailedNotification(
            instance,
            `Minecraft exited unexpectedly with code ${exitCode ?? "unknown"}. Open the instance details to inspect stdout and stderr logs.`,
          ));
          void invoke<Instance[]>("get_instances").then(setInstances);
        }
      }),
      listen<{ instanceId: string; message: string }>("minecraft-error", (event) => {
        setLaunchStates((states) => ({ ...states, [event.payload.instanceId]: "error" }));
        void invoke<Instance[]>("get_instances").then(setInstances);
      }),
      listen<{ instanceId: string; message: string }>("minecraft-appearance-warning", (event) => {
        pushToast("Appearance not applied", event.payload.message, "warning");
      }),
      listen<{ instanceId: string; sessionId: string; message: string }>("minecraft-console-open-failed", (event) => {
        console.warn("Unable to open the automatic Minecraft console.", event.payload.message);
        setModalState({
          title: "Console could not open",
          message: "Minecraft is still running and its output is retained. Open the instance overview and select Console to retry.",
        });
      }),
      listen<MinecraftOutput>("minecraft-output", (event) => {
        const { instanceId, stream, line, timestamp } = event.payload;
        const formatted = `${new Date(timestamp * 1000).toLocaleTimeString()} [${stream}] ${line}`;
        setMinecraftLogs((logs) => ({ ...logs, [instanceId]: [...(logs[instanceId] ?? []), formatted].slice(-500) }));
      }),
    ])
      .then((stops) => {
        if (current) unlisteners = stops;
        else stops.forEach((stop) => stop());
      })
      .catch((error: unknown) => console.error("Unable to subscribe to launcher events", error));
    void invoke<Array<{ instanceId: string; state: string }>>("get_running_minecraft_instances")
      .then((running) => setLaunchStates((states) => ({
        ...states,
        ...Object.fromEntries(running.map((item) => [item.instanceId, item.state as MinecraftLaunchState])),
      })))
      .catch((error: unknown) => console.error("Unable to load running Minecraft processes", error));
    return () => {
      current = false;
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, []);

  const createInstance = async (name: string, minecraftVersion: string, settings: CreateInstanceSettings) => {
    const instance = await invoke<Instance>("create_instance", { name, minecraftVersion, ...settings });
    instancesRef.current = [instance, ...instancesRef.current];
    setInstances((current) => [instance, ...current]);
    setSelectedInstanceId(instance.id);
    void createNotification(instanceCreatedNotification(instance));
    void startInstallation(instance.id).catch((error: unknown) => {
      console.error("Minecraft installation failed.", error);
    });
    return instance;
  };

  const renameInstance = async (id: string, name: string) => {
    const updated = await invoke<Instance>("rename_instance", { id, name });
    setInstances((current) => current.map((instance) => instance.id === id ? updated : instance));
    showToast("Instance renamed.");
  };

  const deleteInstance = async (id: string) => {
    await invoke("delete_instance", { id });
    const remainingOrganization = withoutInstanceOrganization(libraryOrganizationRef.current, id);
    libraryOrganizationRef.current = remainingOrganization;
    setLibraryOrganization(remainingOrganization);
    setInstances((current) => {
      const remaining = withoutInstance(current, id);
      setSelectedInstanceId((selected) => selected === id ? remaining[0]?.id ?? null : selected);
      return remaining;
    });
    setInstanceDetailId((current) => current === id ? null : current);
    organizationSaveVersions.current.set(id, (organizationSaveVersions.current.get(id) ?? 0) + 1);
    showToast("Instance deleted.");
  };

  const updateInstanceSettings = async (
    id: string,
    settings: Pick<Instance, "javaPath" | "memoryMin" | "memoryMax" | "gameDirectory" | "jvmArgs">,
  ) => {
    const updated = await invoke<Instance>("update_instance_settings", { id, ...settings });
    setInstances((current) => current.map((instance) => instance.id === id ? updated : instance));
    showToast("Instance settings saved.");
  };

  const saveInstanceSettings = async (id: string, settings: InstanceSettingsUpdate) => {
    const updated = await invoke<Instance>("update_instance_settings", { id, ...settings });
    instancesRef.current = instancesRef.current.map((instance) => instance.id === id ? updated : instance);
    setInstances((current) => current.map((instance) => instance.id === id ? updated : instance));
    if (updated.versionPolicy !== "pinned") {
      void invoke<Instance[]>("refresh_managed_minecraft_versions")
        .then((refreshed) => {
          instancesRef.current = refreshed;
          setInstances(refreshed);
        })
        .catch((error: unknown) => console.warn("Unable to refresh the selected managed Minecraft version", error));
    }
    showToast("Instance settings saved.");
  };

  const removeInstanceContent = async (instanceId: string, contentId: string) => {
    const updated = await invoke<Instance>("remove_instance_content", { instanceId, contentId });
    setInstances((current) => current.map((instance) => instance.id === instanceId ? updated : instance));
    showToast("Content removed from this instance.");
  };

  const setInstanceContentEnabled = async (instanceId: string, contentId: string, enabled: boolean) => {
    const updated = await invoke<Instance>("set_instance_content_enabled", { instanceId, contentId, enabled });
    setInstances((current) => current.map((instance) => instance.id === instanceId ? updated : instance));
    showToast(enabled ? "Mod enabled." : "Mod disabled.");
  };

  const installLocalMods = async (instanceId: string, filePaths: string[]) => {
    const updated = await invoke<Instance>("install_local_mods", { instanceId, filePaths });
    setInstances((current) => current.map((instance) => instance.id === instanceId ? updated : instance));
    showToast(`${filePaths.length} local mod${filePaths.length === 1 ? "" : "s"} added.`);
    return updated;
  };

  const refreshMinecraftLogs = async (instanceId: string) => {
    const lines = await invoke<string[]>("get_minecraft_logs", { instanceId });
    setMinecraftLogs((current) => ({ ...current, [instanceId]: lines.slice(-500) }));
  };

  const checkInstanceContentUpdates = async (instanceId: string, notifyAvailable = true) => {
    const checks = await invoke<ContentUpdateCheck[]>("check_instance_content_updates", { instanceId });
    const instance = findInstance(instanceId);
    if (notifyAvailable && instance) {
      for (const check of checks) {
        if (check.status !== "updateAvailable" || !check.latestVersionId) continue;
        const content = instance.installedContent.find((item) => item.id === check.contentId);
        await createNotification(updateAvailableNotification(
          instance,
          check.projectId,
          check.contentId,
          content?.name ?? "Content",
          check.latestVersion ?? "new version",
        ), false);
      }
    }
    return checks;
  };

  const updateInstanceContent = async (instanceId: string, contentId: string, versionId?: string) => {
    const instance = findInstance(instanceId);
    const content = instance?.installedContent.find((candidate) => candidate.id === contentId);
    if (!instance || !content) throw new Error("The installed content or target instance could not be found.");
    const supportedTypes: ContentProject["type"][] = ["mod", "modpack", "resourcepack", "shader", "datapack", "world"];
    const contentType = supportedTypes.find((candidate) => candidate === content.contentType);
    const provider = content.provider === "modrinth" || content.provider === "curseforge" ? content.provider : null;
    if (!contentType || !provider) throw new Error("This installed content type cannot be updated through Downloads.");
    const project: ContentProject = {
      id: content.projectId,
      provider,
      slug: content.projectId,
      type: contentType,
      title: content.name,
      description: "",
      author: content.author ?? "",
      downloads: null,
      followers: null,
      iconUrl: content.iconUrl,
      body: null,
      categories: [],
      gameVersions: [content.minecraftVersion],
      loaders: [content.loader],
      clientSide: null,
      serverSide: null,
      pageUrl: "",
      publishedAt: "",
      updatedAt: "",
    };
    const { job, added } = installationQueueRef.current!.enqueue({
      dedupeKey: `content-update:${instanceId}:${contentId}`,
      project,
      instanceId,
      versionId: versionId ?? null,
      worldName: content.worldName,
      contentId,
      kind: "content-update",
    });
    if (added) showToast("Added content update to Downloads.");
    const result = await installationQueueRef.current!.waitFor(job.id);
    if (
      !result
      || typeof result !== "object"
      || !("instance" in result)
      || !("alreadyInstalled" in result)
    ) throw new Error("The content update completed without an installation result.");
    return result as ContentInstallResult;
  };

  const contentUpdated = (instanceId: string, name: string, contentId: string, version: string) => {
    const instance = findInstance(instanceId);
    if (instance) void createNotification(contentUpdatedNotification(instance, name, contentId, version));
  };

  const contentUpdateFailed = (instanceId: string, name: string, contentId: string) => {
    const instance = findInstance(instanceId);
    if (instance) void createNotification(updateFailedNotification(instance, name, contentId));
  };

  const contentUpdatesCompleted = (instanceId: string, updated: number, failed: number) => {
    const instance = findInstance(instanceId);
    if (instance && updated + failed > 0) void createNotification(updatesCompletedNotification(instance, updated, failed));
  };

  const navigateToPage = (page: NavKey, prepare?: () => void) => {
    transitionView(() => {
      prepare?.();
      setActivePage(page);
    });
  };

  const browseInstanceContent = (instanceId: string, category: BrowseCategory) => {
    navigateToPage("browse", () => {
      setBrowseInitialCategory(category);
      setBrowseInstanceId(instanceId);
      setInstanceDetailId(null);
    });
  };

  const contentInstalled = (updated: Instance, alreadyInstalled: boolean) => {
    instancesRef.current = instancesRef.current.map((instance) => instance.id === updated.id ? updated : instance);
    setInstances((current) => current.map((instance) => instance.id === updated.id ? updated : instance));
    if (alreadyInstalled) {
      showToast("This content is already installed.");
      return;
    }
    const content = [...updated.installedContent].sort((left, right) => right.installedAt - left.installedAt)[0];
    if (content) void createNotification(contentInstalledNotification(updated, content.name, content.projectId));
  };

  const enqueueBrowseContent = (instanceId: string, project: ContentProject, versionId: string | null, worldName: string | null) => {
    const { job, added } = installationQueueRef.current!.enqueue({
      dedupeKey: `content:${instanceId}:${project.provider}:${project.id}`,
      project,
      instanceId,
      versionId,
      worldName,
      kind: "content",
    });
    if (added) {
      showToast("Added to installation queue.");
      console.info("[install-queue] Job enqueued.", { jobId: job.id, contentType: project.type, instanceId });
    }
    return job.id;
  };

  const enqueueBrowseModpack = (project: ContentProject) => {
    const { job, added } = enqueueModpackJob(project, null, false);
    if (added) {
      showToast("Added to installation queue.");
      console.info("[install-queue] Modpack job enqueued.", { jobId: job.id, projectId: project.id });
    }
    return job.id;
  };

  const enqueueModpackJob = (
    project: ContentProject,
    versionId: string | null,
    navigateToTarget: boolean,
  ) => installationQueueRef.current!.enqueue({
      dedupeKey: `modpack:${project.provider}:${project.id}`,
      project,
      instanceId: null,
      versionId,
      worldName: null,
      kind: "modpack",
      navigateToTarget,
    });

  const ensureFabricApiDirect = (instanceId: string): Promise<ContentInstallResult> => {
    const running = fabricApiEnsuresRef.current.get(instanceId);
    if (running) return running;
    const task = invoke<ContentInstallResult>("ensure_fabric_api", { instanceId })
      .then((result) => {
        if (result.alreadyInstalled) {
          instancesRef.current = instancesRef.current.map((instance) => instance.id === result.instance.id ? result.instance : instance);
          setInstances((current) => current.map((instance) => instance.id === result.instance.id ? result.instance : instance));
        } else {
          contentInstalled(result.instance, false);
        }
        return result;
      });
    fabricApiEnsuresRef.current.set(instanceId, task);
    void task.then(
      () => { if (fabricApiEnsuresRef.current.get(instanceId) === task) fabricApiEnsuresRef.current.delete(instanceId); },
      () => { if (fabricApiEnsuresRef.current.get(instanceId) === task) fabricApiEnsuresRef.current.delete(instanceId); },
    );
    return task;
  };

  const ensureFabricApiForInstance = async (instanceId: string): Promise<ContentInstallResult> => {
    const instance = findInstance(instanceId);
    if (!instance) throw new Error("The target instance no longer exists.");
    const project: ContentProject = {
      id: "fabric-api",
      provider: "modrinth",
      slug: "fabric-api",
      type: "mod",
      title: "Fabric API",
      description: "",
      author: "Fabric",
      downloads: null,
      followers: null,
      iconUrl: null,
      body: null,
      categories: [],
      gameVersions: [instance.minecraftVersion],
      loaders: ["fabric"],
      clientSide: null,
      serverSide: null,
      pageUrl: "",
      publishedAt: "",
      updatedAt: "",
    };
    const { job, added } = installationQueueRef.current!.enqueue({
      dedupeKey: `fabric-api:${instanceId}`,
      project,
      instanceId,
      versionId: null,
      worldName: null,
      kind: "fabric-api",
    });
    if (added) showToast("Added Fabric API to Downloads.");
    const result = await installationQueueRef.current!.waitFor(job.id);
    if (
      !result
      || typeof result !== "object"
      || !("instance" in result)
      || !("alreadyInstalled" in result)
    ) throw new Error("Fabric API installation completed without a result.");
    return result as ContentInstallResult;
  };

  const refreshInstances = async () => {
    try {
      const refreshed = await invoke<Instance[]>("get_instances");
      instancesRef.current = refreshed;
      setInstances(refreshed);
    } catch (error) {
      console.error("Unable to refresh launcher instances", error);
    }
  };

  const syncInstanceContentIcons = async (instanceId: string) => {
    try {
      const updated = await invoke<Instance | null>("sync_instance_content_icons", { instanceId });
      if (!updated) return;
      instancesRef.current = instancesRef.current.map((instance) => instance.id === updated.id ? updated : instance);
      setInstances((current) => current.map((instance) => instance.id === updated.id ? updated : instance));
    } catch (error) {
      console.warn("Unable to synchronize cached Modrinth content icons", error);
    }
  };

  const startInstallation = (instanceId: string, operation: "install" | "repair" = "install"): Promise<void> => {
    const instance = findInstance(instanceId);
    if (!instance) return Promise.reject(new Error("The target instance no longer exists."));
    const kind = operation === "repair" ? "repair" : instance.modpackInstall ? "modpack-instance" : "minecraft";
    const { job, added } = installationQueueRef.current!.enqueue({
      dedupeKey: `instance-install:${instanceId}`,
      project: {
        id: `launcher:${instanceId}`,
        provider: "modrinth",
        slug: instanceId,
        type: "modpack",
        title: instance.name,
        description: "",
        author: "Fable Launcher",
        downloads: null,
        followers: null,
        iconUrl: null,
        body: null,
        categories: [],
        gameVersions: [instance.minecraftVersion],
        loaders: [instance.loader],
        clientSide: null,
        serverSide: null,
        pageUrl: "",
        publishedAt: "",
        updatedAt: "",
      },
      instanceId,
      versionId: instance.modpackInstall?.versionId ?? null,
      worldName: null,
      kind,
    });
    if (added) {
      showToast("Added to Downloads.");
      console.info("[install-queue] Minecraft installation enqueued.", {
        jobId: job.id,
        instanceId,
        operation: kind,
      });
    }
    return installationQueueRef.current!.waitFor(job.id).then(() => undefined);
  };

  const processInstallationJob = async (
    job: InstallationQueueJob,
    execution: { setTarget(instanceId: string): void; setVersion(versionId: string): void; setMilestone(percentage: number): void; setStatus(status: "Resolving dependencies" | "Downloading" | "Installing"): void; isCancelled(): boolean },
  ) => {
    const startedAt = performance.now();
    try {
      if (job.kind === "fabric-api") {
        if (!job.instanceId) throw new Error("The Fabric API installation is missing its target instance.");
        execution.setStatus("Installing");
        return await ensureFabricApiDirect(job.instanceId);
      }
      if (job.kind === "content-update") {
        if (!job.instanceId || !job.contentId) throw new Error("The content update is missing its target.");
        execution.setStatus("Installing");
        const result = await invoke<ContentInstallResult>("update_instance_content", {
          instanceId: job.instanceId,
          contentId: job.contentId,
          versionId: job.versionId,
        });
        instancesRef.current = instancesRef.current.map((candidate) => candidate.id === result.instance.id ? result.instance : candidate);
        setInstances((current) => current.map((candidate) => candidate.id === result.instance.id ? result.instance : candidate));
        return result;
      }
      if (job.kind === "minecraft" || job.kind === "repair" || job.kind === "modpack-instance") {
        const instance = findInstance(job.instanceId ?? "");
        if (!instance) throw new Error("The target instance no longer exists.");
        if (execution.isCancelled()) throw new Error("Installation cancelled.");
        instancesRef.current = instancesRef.current.map((candidate) => candidate.id === instance.id ? { ...candidate, status: "installing" } : candidate);
        setInstances((current) => current.map((candidate) => candidate.id === instance.id ? { ...candidate, status: "installing" } : candidate));
        setInstallationProgress((current) => ({
          ...current,
          [instance.id]: { instanceId: instance.id, phase: "Preparing", currentFile: "", downloaded: 0, total: 0, speed: 0, percentage: 0 },
        }));
        execution.setStatus("Installing");
        if (job.kind === "modpack-instance" && instance.modpackInstall) {
          await invoke<ContentInstallResult>("install_modpack_into_instance", {
            instanceId: instance.id,
            projectId: instance.modpackInstall.projectId,
            versionId: instance.modpackInstall.versionId,
          });
        } else {
          await invoke("install_minecraft", { instanceId: instance.id });
        }
        await refreshInstances();
        const latestInstance = findInstance(instance.id) ?? instance;
        if (job.kind === "minecraft" && latestInstance.status === "ready" && latestInstance.loader === "fabric") {
          showToast("Checking for a compatible Fabric API release.");
          try {
            await ensureFabricApiDirect(instance.id);
          } catch (error: unknown) {
            const message = typeof error === "string" ? error : error instanceof Error ? error.message : "Check your connection and retry.";
            showToast(`Fabric API could not be installed: ${message}`);
          }
        }
        if (job.kind === "repair") void createNotification(instanceRepairedNotification(latestInstance));
        else void createNotification(installationCompletedNotification(latestInstance));
        return;
      }

      const provider = contentProviders[job.project.provider];
      if (!provider?.available) throw new Error(provider?.unavailableReason ?? `${job.project.provider} is unavailable.`);
      if (job.kind === "modpack") {
        let versionId = job.versionId;
        if (job.instanceId && versionId) {
          execution.setStatus("Installing");
          const result = await invoke<ContentInstallResult>("install_modpack_into_instance", {
            instanceId: job.instanceId,
            projectId: job.project.id,
            versionId,
          });
          instancesRef.current = instancesRef.current.map((candidate) => candidate.id === result.instance.id ? result.instance : candidate);
          setInstances((current) => current.map((candidate) => candidate.id === result.instance.id ? result.instance : candidate));
          void createNotification(installationCompletedNotification(result.instance));
          return;
        }
        if (!versionId) {
          const lookupStartedAt = performance.now();
          const versions = await provider.getVersions(job.project.id);
          console.info("[install-queue] Modpack versions resolved.", {
            projectId: job.project.id,
            durationMs: Math.round(performance.now() - lookupStartedAt),
          });
          const packVersions = versions.filter((version) =>
            version.files.some((file) => file.filename.toLowerCase().endsWith(".mrpack")));
          const selectedVersion = packVersions.find((version) => version.versionType === "release") ?? packVersions[0];
          if (!selectedVersion) throw new Error("No installable Modrinth modpack version was found.");
          versionId = selectedVersion.id;
          execution.setVersion(versionId);
        }
        execution.setMilestone(3);
        if (execution.isCancelled()) throw new Error("Installation cancelled.");

        const fallback = builtinInstanceIcons[Math.floor(Math.random() * builtinInstanceIcons.length)];
        const fallbackIcon = fallback ? `${BUILTIN_INSTANCE_ICON_PREFIX}${fallback.fileName}` : null;
        const instance = await invoke<Instance>("create_modpack_instance", {
          projectId: job.project.id,
          versionId,
          fallbackIcon,
        });
        if (execution.isCancelled()) {
          try {
            await invoke("delete_instance", { id: instance.id });
          } catch (cleanupError: unknown) {
            const detail = typeof cleanupError === "string" ? cleanupError : cleanupError instanceof Error ? cleanupError.message : "unknown cleanup error";
            throw new Error(`Installation cancelled. The unused instance could not be removed: ${detail}`);
          }
          throw new Error("Installation cancelled.");
        }
        execution.setTarget(instance.id);
        execution.setMilestone(8);
        instancesRef.current = [instance, ...instancesRef.current.filter((candidate) => candidate.id !== instance.id)];
        setInstances((current) => [instance, ...current.filter((candidate) => candidate.id !== instance.id)]);
        if (job.navigateToTarget) {
          navigateToPage("instances", () => {
            setSelectedInstanceId(instance.id);
            setInstanceDetailId(null);
            setBrowseInstanceId(null);
          });
        }
        void createNotification(instanceCreatedNotification(instance));
        instancesRef.current = instancesRef.current.map((candidate) => candidate.id === instance.id ? { ...candidate, status: "installing" } : candidate);
        setInstances((current) => current.map((candidate) => candidate.id === instance.id ? { ...candidate, status: "installing" } : candidate));
        setInstallationProgress((current) => ({
          ...current,
          [instance.id]: { instanceId: instance.id, phase: "Preparing modpack", currentFile: "", downloaded: 0, total: 0, speed: 0, percentage: 0 },
        }));
        execution.setStatus("Installing");
        console.info("[install-queue] Modpack installation started.", {
          jobId: job.id,
          instanceId: instance.id,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
        const result = await invoke<ContentInstallResult>("install_modpack_into_instance", {
          instanceId: instance.id,
          projectId: job.project.id,
          versionId,
        });
        instancesRef.current = instancesRef.current.map((candidate) => candidate.id === result.instance.id ? result.instance : candidate);
        setInstances((current) => current.map((candidate) => candidate.id === result.instance.id ? result.instance : candidate));
        void createNotification(installationCompletedNotification(result.instance));
        return result.instance;
      }

      if (!job.instanceId) throw new Error("Select a target instance before installing this content.");
      const instance = findInstance(job.instanceId);
      if (!instance) throw new Error("The target instance no longer exists.");
      let versionId = job.versionId;
      if (!versionId) {
        const lookupStartedAt = performance.now();
        const versions = await provider.getVersions(job.project.id);
        if (job.project.type === "modpack" || job.project.type === "world") {
          throw new Error(`Installing ${job.project.type} content to an existing instance is not supported.`);
        }
        const version = compatibleVersionForInstance(versions, job.project.type as InstallableContentType, instance);
        console.info("[install-queue] Compatible version resolution completed.", {
          jobId: job.id,
          durationMs: Math.round(performance.now() - lookupStartedAt),
        });
        if (!version) throw new Error(`${job.project.title} has no compatible version for ${instance.name}.`);
        versionId = version.id;
      }
      execution.setStatus("Resolving dependencies");
      console.info("[install-queue] Content installation started.", {
        jobId: job.id,
        instanceId: instance.id,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      const result = await invoke<ContentInstallResult>("install_content", {
        instanceId: instance.id,
        projectId: job.project.id,
        versionId,
        contentType: job.project.type,
        worldName: job.worldName,
        optionalDependencyIds: [],
        replaceProjectIds: [],
      });
      contentInstalled(result.instance, result.alreadyInstalled);
    } catch (error: unknown) {
      await refreshInstances();
      if (job.kind !== "content-update" && job.kind !== "fabric-api") {
        if (job.kind === "minecraft" || job.kind === "repair" || job.kind === "modpack-instance") {
          void createNotification(installationFailedNotification(findInstance(job.instanceId ?? "")));
        } else {
          void createNotification(contentInstallFailedNotification(findInstance(job.instanceId ?? "") ?? null, job.project.title, job.project.id));
        }
      }
      throw error;
    }
  };

  useEffect(() => {
    installationQueueRef.current?.setProcessor(processInstallationJob);
  }, [installationJobs, instances]);

  const createModpackInstance = async (project: ContentProject, versionId: string) => {
    const { job, added } = enqueueModpackJob(project, versionId, true);
    if (added) {
      showToast("Added to Downloads.");
      console.info("[install-queue] Selected modpack version enqueued.", {
        jobId: job.id,
        projectId: project.id,
        versionId,
      });
    }
    const result = await installationQueueRef.current!.waitFor(job.id);
    if (
      !result
      || typeof result !== "object"
      || !("id" in result)
      || !("minecraftVersion" in result)
      || !("modpackInstall" in result)
      || !("name" in result)
      || !("gameDirectory" in result)
    ) {
      throw new Error("The modpack installation completed without returning its created instance.");
    }
    return result as Instance;
  };

  const duplicateInstance = async (id: string, name: string, icon: string | null, copyContent: boolean, copyWorlds: boolean) => {
    const duplicate = await invoke<Instance>("duplicate_instance", { instanceId: id, name, icon, copyContent, copyWorlds });
    setInstances((current) => [duplicate, ...current]);
    navigateToPage("instances", () => {
      setSelectedInstanceId(duplicate.id);
      setInstanceDetailId(duplicate.id);
    });
    showToast(`${duplicate.name} duplicated.`);
    return duplicate;
  };

  const exportInstance = async (id: string) => {
    const instance = instances.find((item) => item.id === id);
    if (!instance) return;
    try {
      const destination = await save({
        defaultPath: `${instance.name.replace(/[<>:"/\\|?*]/g, "_")}.fablepack`,
        filters: [{ name: "Fable Instance Archive", extensions: ["fablepack"] }],
      });
      if (!destination) return;
      await invoke("export_instance", { instanceId: id, destination });
      void createNotification(instanceExportedNotification(instance));
    } catch (error) {
      showToast(typeof error === "string" ? error : "Unable to export this instance.");
    }
  };

  const handleInstanceCardAction = (id: string, action: InstanceAction) => {
    if (action === "edit-icon") {
      openInstanceIconSettings(id);
      return;
    }
    if (action === "copy-path") {
      const instance = findInstance(id);
      if (!instance) {
        showToast("This instance is no longer available.");
        return;
      }
      if (!navigator.clipboard?.writeText) {
        showToast("Clipboard access is unavailable.");
        return;
      }
      void navigator.clipboard.writeText(instance.gameDirectory)
        .then(() => showToast("Instance path copied to clipboard."))
        .catch((error: unknown) => showToast(typeof error === "string" ? error : "Unable to copy the instance path."));
      return;
    }
    if (action === "export") void exportInstance(id);
    if (action === "duplicate") openInstanceActions(id, "duplicate");
    if (action === "rename") openInstanceActions(id, "rename");
    if (action === "repair") startInstallation(id, "repair");
    if (action === "delete") openInstanceActions(id, "delete");
    if (action === "settings") openInstanceSettings(id);
    if (action === "open-folder") {
      void invoke("open_instance_folder", { instanceId: id })
        .catch((error: unknown) => showToast(typeof error === "string" ? error : "Unable to open the instance folder."));
    }
  };

  const addImportedInstance = (instance: Instance) => {
    setInstances((current) => [instance, ...current]);
    navigateToPage("instances", () => {
      setSelectedInstanceId(instance.id);
      setInstanceDetailId(null);
    });
    void createNotification(instanceImportedNotification(instance));
  };

  const launchMinecraft = (instanceId: string) => {
    setLaunchStates((states) => ({ ...states, [instanceId]: "launching" }));
    void invoke("launch_minecraft", { instanceId }).catch((error: unknown) => {
      setLaunchStates((states) => ({ ...states, [instanceId]: "error" }));
      const instance = findInstance(instanceId);
      const diagnostic = typeof error === "string"
        ? error
        : "Unable to prepare Minecraft launch. Open the instance details to inspect the launcher logs.";
      if (instance) void createNotification(launchFailedNotification(instance, diagnostic));
      console.error("Unable to launch Minecraft", error);
    });
  };

  const openMinecraftConsole = async (instanceId: string) => {
    if (!isTauri()) {
      showToast("The Minecraft console is available in the Fable desktop app.");
      return;
    }
    try {
      await invoke("open_minecraft_console", { instanceId, sessionId: null });
    } catch (error) {
      showToast(typeof error === "string" ? error : "Unable to open the Minecraft console. Retry from the instance overview.");
    }
  };

  const stopMinecraft = async (instanceId: string) => {
    setLaunchStates((states) => ({ ...states, [instanceId]: "stopping" }));
    try {
      await invoke("stop_minecraft", { instanceId });
    } catch (error) {
      setLaunchStates((states) => ({ ...states, [instanceId]: "running" }));
      showToast(typeof error === "string" ? error : "Unable to stop this Minecraft process.");
    }
  };

  const saveOfflineProfile = async (username: string, editingProfile: OfflineProfile | null) => {
    const profile = editingProfile
      ? await invoke<OfflineProfile>("update_offline_profile", { accountId: editingProfile.id, username })
      : await invoke<OfflineProfile>("save_offline_profile", { username });
    const state = await invoke<AccountState>("select_account", { accountId: profile.id });
    setAccountState(state);
    setAccountStateError(null);
    setOfflineProfileEditingId(null);
    showToast(`${editingProfile ? "Offline account updated" : "Offline account added"}: ${profile.username}.`);
    return profile;
  };

  const beginMicrosoftSignIn = () => {
    setMicrosoftAuthOpen(true);
    setMicrosoftAuthBusy(true);
    setMicrosoftAuthError(null);
    void invoke<AccountState>("microsoft_sign_in")
      .then((state) => {
        setAccountState(state);
        setAccountStateError(null);
        setMicrosoftAuthOpen(false);
        showToast("Microsoft account connected and Minecraft Java ownership verified.");
      })
      .catch((error: unknown) => {
        setMicrosoftAuthError(typeof error === "string" ? error : "Microsoft sign-in could not be completed.");
      })
      .finally(() => setMicrosoftAuthBusy(false));
  };

  const cancelMicrosoftSignIn = () => {
    void invoke("cancel_microsoft_sign_in").catch(() => undefined);
    setMicrosoftAuthOpen(false);
    setMicrosoftAuthBusy(false);
  };

  const selectAccount = async (accountId: string) => {
    const profileSwitchRunner = profileSwitchRunnerRef.current;
    if (profileSwitchRunner?.isPending()) return;
    if (accountId === accountState.activeAccountId) return;
    const requestedAccount = accountState.accounts.find((account) => account.id === accountId);
    if (!isUsableAccount(requestedAccount)) {
      pushToast("Account unavailable", "Add a valid profile or sign in again.", "error");
      return;
    }
    const controller = new AbortController();
    profileSwitchAbortControllerRef.current = controller;
    try {
      if (!profileSwitchRunner) return;
      const result = await profileSwitchRunner.run(async () => {
        const state = await invoke<AccountState>("select_account", { accountId });
        if (controller.signal.aborted) return state;
        setAccountState(state);
        setAccountStateError(null);
        return state;
      }, (pending) => {
        if (!controller.signal.aborted) setProfileSwitchPending(pending);
      }, controller.signal);
      if (result.status === "busy" || result.status === "aborted") return;
    } catch (error) {
      if (!controller.signal.aborted) {
        showToast(typeof error === "string" ? error : "Unable to select this account.");
      }
    } finally {
      if (profileSwitchAbortControllerRef.current === controller) {
        profileSwitchAbortControllerRef.current = null;
      }
    }
  };

  const requestAccountRemoval = (accountId: string) => setAccountRemovalId(accountId);

  const removeAccount = async (accountId: string) => {
    try {
      const state = await invoke<AccountState>("remove_account", { accountId });
      setAccountState(state);
      setAccountStateError(null);
      setAccountRemovalId(null);
      showToast("Account removed.");
    } catch (error) {
      showToast(typeof error === "string" ? error : "Unable to remove this account.");
    }
  };

  const openInstanceActions = (id: string, mode: InstanceActionMode) => {
    setSelectedInstance(instances.find((instance) => instance.id === id) ?? null);
    setInstanceActionMode(mode);
  };

  const openInstanceDetail = (id: string) => {
    navigateToPage("instances", () => {
      setInstanceSettingsDialog(null);
      setSelectedInstanceId(id);
      setSelectedInstance(null);
      setInstanceDetailId(id);
    });
  };

  const openInstanceIconSettings = (id: string) => {
    setSelectedInstance(null);
    setInstanceSettingsDialog({ instanceId: id, focusIcon: true });
  };

  const openInstanceSettings = (id: string) => {
    setSelectedInstance(null);
    setInstanceSettingsDialog({ instanceId: id, focusIcon: false });
  };

  const handleNavigate = (page: NavKey) => {
    if (page === "settings") {
      setGlobalSettingsOpen(true);
      return;
    }
    navigateToPage(page, () => {
      if (page !== "browse") setHomeBrowseProject(null);
      setInstanceDetailId(null);
      setInstanceSettingsDialog(null);
      setBrowseInstanceId(null);
    });
  };

  const saveLauncherSettings = async (draft: SettingsDraft) => {
    if (!isTauri()) {
      setLauncherPreferences(draft.preferences);
      savedLauncherPreferencesRef.current = draft.preferences;
      return draft.preferences;
    }
    const config = await invoke<LauncherConfig>("save_launcher_settings", {
      preferences: draft.preferences,
      preferredJavaPath: draft.preferredJavaPath || null,
      preferredJavaSource: draft.preferredJavaSource,
      preferredMinecraftVersion: draft.preferredMinecraftVersion || null,
    });
    setLauncherPreferences(config.preferences);
    savedLauncherPreferencesRef.current = config.preferences;
    return config.preferences;
  };

  const previewLauncherAppearance = (preferences: LauncherPreferences) => {
    setLauncherPreferences((current) => ({
      ...current,
      customAccentColor: preferences.customAccentColor,
      interfaceScalePercent: preferences.interfaceScalePercent,
      densityPreset: preferences.densityPreset,
      libraryCardSize: preferences.libraryCardSize,
      showTooltips: preferences.showTooltips,
      animationIntensity: preferences.animationIntensity,
      reducedMotion: preferences.reducedMotion,
      highContrast: preferences.highContrast,
      appearancePreset: preferences.appearancePreset,
    }));
  };

  const discardLauncherAppearancePreview = () => {
    setLauncherPreferences(savedLauncherPreferencesRef.current);
  };

  const saveLibraryGroups = async (groups: LibraryGroup[]) => {
    if (!isTauri()) {
      const validIds = new Set(groups.map((group) => group.id));
      setLibraryGroups(groups);
      setLibraryOrganization((current) => Object.fromEntries(Object.entries(current).map(([id, organization]) => [
        id,
        {
          ...organization,
          groupIds: (organization.groupIds ?? (organization.groupId ? [organization.groupId] : [])).filter((groupId) => validIds.has(groupId)),
          groupId: (organization.groupIds ?? (organization.groupId ? [organization.groupId] : [])).find((groupId) => validIds.has(groupId)) ?? null,
        },
      ])));
      libraryOrganizationRef.current = Object.fromEntries(Object.entries(libraryOrganizationRef.current).map(([id, organization]) => {
        const groupIds = (organization.groupIds ?? (organization.groupId ? [organization.groupId] : [])).filter((groupId) => validIds.has(groupId));
        return [id, { ...organization, groupIds, groupId: groupIds[0] ?? null }];
      }));
      return;
    }
    const organizationVersions = new Map(organizationSaveVersions.current);
    const config = await invoke<LauncherConfig>("save_library_groups", { groups });
    const nextOrganization = preserveNewerInstanceOrganization(
      config.instanceOrganization,
      libraryOrganizationRef.current,
      organizationVersions,
      organizationSaveVersions.current,
    );
    setLibraryGroups(config.libraryGroups);
    setLibraryOrganization(nextOrganization);
    libraryOrganizationRef.current = nextOrganization;
  };

  const persistInstanceOrganization = async (instanceId: string, groupIds: string[], pinned: boolean, favorite = libraryOrganizationRef.current[instanceId]?.favorite ?? false) => {
    const previous = libraryOrganizationRef.current[instanceId] ?? libraryOrganization[instanceId];
    const nextOrganization: InstanceOrganization = { groupIds, groupId: groupIds[0] ?? null, pinned, favorite };
    const nextLocal = { ...libraryOrganizationRef.current, [instanceId]: nextOrganization };
    libraryOrganizationRef.current = nextLocal;
    setLibraryOrganization(nextLocal);
    if (!isTauri()) {
      return;
    }
    const version = (organizationSaveVersions.current.get(instanceId) ?? 0) + 1;
    organizationSaveVersions.current.set(instanceId, version);
    try {
      const config = await invoke<LauncherConfig>("set_instance_organization", { instanceId, groupIds, pinned, favorite });
      if (organizationSaveVersions.current.get(instanceId) === version) {
        const savedOrganization = config.instanceOrganization[instanceId] ?? nextOrganization;
        const updated = { ...libraryOrganizationRef.current, [instanceId]: savedOrganization };
        libraryOrganizationRef.current = updated;
        setLibraryOrganization(updated);
      }
    } catch (error) {
      if (organizationSaveVersions.current.get(instanceId) === version) {
        const rolledBack = { ...libraryOrganizationRef.current };
        if (previous) rolledBack[instanceId] = previous;
        else delete rolledBack[instanceId];
        libraryOrganizationRef.current = rolledBack;
        setLibraryOrganization(rolledBack);
      }
      showToast(typeof error === "string" ? error : "Unable to save Library organization.");
    }
  };

  const updateInstanceGroupMembership = (instanceId: string, groupId: string, included: boolean) => {
    const current = libraryOrganizationRef.current[instanceId] ?? libraryOrganization[instanceId];
    const groupIds = current?.groupIds ?? (current?.groupId ? [current.groupId] : []);
    const nextGroupIds = included
      ? [...new Set([...groupIds, groupId])]
      : groupIds.filter((id) => id !== groupId);
    void persistInstanceOrganization(instanceId, nextGroupIds, current?.pinned ?? false, current?.favorite ?? false);
  };

  const handleAccountSelect = (value: string) => {
    if (value === "offline-profile") {
      setOfflineProfileEditingId(offlineProfile?.id ?? null);
      setOfflineProfileOpen(true);
      return;
    }
    if (value === "add-account") {
      handleAddAccount();
      return;
    }
    if (value === "microsoft-sign-in") {
      beginMicrosoftSignIn();
      return;
    }
    if (value.startsWith("account-select:")) {
      void selectAccount(value.slice("account-select:".length));
      return;
    }
    if (value.startsWith("account-remove:")) {
      requestAccountRemoval(value.slice("account-remove:".length));
      return;
    }
    if (value.startsWith("offline-edit:")) {
      setOfflineProfileEditingId(value.slice("offline-edit:".length));
      setOfflineProfileOpen(true);
      return;
    }
    if (value.startsWith("microsoft-select:")) {
      void selectAccount(value.slice("microsoft-select:".length));
      return;
    }
    if (value.startsWith("microsoft-remove:")) {
      requestAccountRemoval(value.slice("microsoft-remove:".length));
      return;
    }
    if (value.startsWith("offline-select:")) {
      void selectAccount(value.slice("offline-select:".length));
    }
  };

  const handleAddAccount = () => {
    setAddAccountOpen(true);
  };

  const pageTitle = activePage === "home" ? "Home"
    : activePage === "instances" ? instanceDetailId ? "Instance Details" : "Instances"
      : activePage === "browse" ? "Browse"
        : activePage === "downloads" ? "Downloads"
            : activePage === "servers" ? "Servers" : "Skins";

  const activeQueueCount = installationJobs.filter((job) =>
    !["Completed", "Failed", "Cancelled"].includes(job.status)).length;
  const cancelQueuedJob = (jobId: string) => {
    installationQueueRef.current?.cancel(jobId, (instanceId) =>
      invoke<boolean>("cancel_minecraft_install", { instanceId }).then((cancelled) => {
        if (!cancelled) showToast("This installation can no longer be cancelled.");
        return cancelled;
      }));
  };

  const renderPage = () => {
    switch (activePage) {
      case "home":
        return <Home
          profileName={activeProfile?.accountType === "microsoft" ? activeProfile.minecraftProfile?.name ?? activeProfile.displayName : activeProfile?.username ?? null}
          onNavigate={handleNavigate}
          reducedMotion={launcherPreferences.reducedMotion}
          onProjectOpen={(project) => {
            navigateToPage("browse", () => {
              setHomeBrowseProject(project);
              setInstanceDetailId(null);
              setBrowseInstanceId(null);
            });
          }}
        />;
      case "instances":
        if (instanceDetailId) {
          const detailInstance = instances.find((instance) => instance.id === instanceDetailId);
          if (detailInstance) {
            const launchState = launchStates[detailInstance.id] ?? "ready";
            return <InstanceDetail
              instance={detailInstance}
              launchState={launchState}
              onOpenSettings={() => openInstanceSettings(detailInstance.id)}
              onDuplicate={(name, icon, copyContent, copyWorlds) => duplicateInstance(detailInstance.id, name, icon, copyContent, copyWorlds)}
              onRepair={() => startInstallation(detailInstance.id, "repair")}
              onRemoveContent={removeInstanceContent}
              onSyncContentIcons={syncInstanceContentIcons}
              onSetContentEnabled={setInstanceContentEnabled}
              onUploadMods={(filePaths) => installLocalMods(detailInstance.id, filePaths)}
              onCheckContentUpdates={checkInstanceContentUpdates}
              onEnsureFabricApi={ensureFabricApiForInstance}
              onUpdateContent={updateInstanceContent}
              onContentUpdated={contentUpdated}
              onContentUpdateFailed={contentUpdateFailed}
              onUpdatesCompleted={contentUpdatesCompleted}
              onBrowseContent={(category) => browseInstanceContent(detailInstance.id, category)}
              onBack={() => transitionView(() => { setInstanceDetailId(null); setInstanceSettingsDialog(null); })}
              onLaunch={() => launchMinecraft(detailInstance.id)}
              onOpenConsole={() => void openMinecraftConsole(detailInstance.id)}
              onStop={() => void stopMinecraft(detailInstance.id)}
              onRename={() => openInstanceActions(detailInstance.id, "rename")}
              onDelete={() => openInstanceActions(detailInstance.id, "delete")}
              onShowToast={showToast}
              logs={minecraftLogs[detailInstance.id] ?? []}
              onRefreshLogs={() => refreshMinecraftLogs(detailInstance.id)}
            />;
          }
        }
        return <Instances
          instances={instances}
          groups={libraryGroups}
          organization={libraryOrganization}
          onSaveGroups={saveLibraryGroups}
          selectedInstanceId={selectedInstanceId}
          launchStates={launchStates}
          installationProgress={installationProgress}
          onSelectInstance={setSelectedInstanceId}
          onLaunch={launchMinecraft}
          onStop={stopMinecraft}
          isLoading={instancesLoading}
          onCreate={() => setCreateInstanceOpen(true)}
          onImport={setImportMode}
          onInstall={startInstallation}
          onMore={openInstanceDetail}
          onInstanceAction={handleInstanceCardAction}
          onGroupMembershipChange={updateInstanceGroupMembership}
        />;
      case "browse":
        return <Browse
          key={browseInstanceId ?? "global"}
          instances={instances}
          instanceContext={instances.find((instance) => instance.id === browseInstanceId) ?? null}
          initialCategory={browseInitialCategory}
          initialProject={homeBrowseProject}
          onInitialProjectClose={() => setHomeBrowseProject(null)}
          onCategoryChange={setBrowseInitialCategory}
          onExitInstanceContext={() => {
            if (browseInstanceId) {
              navigateToPage("instances", () => {
                setInstanceDetailId(browseInstanceId);
                setBrowseInstanceId(null);
              });
              return;
            }
            setBrowseInstanceId(null);
          }}
          onInstallFailed={(instance, project) => void createNotification(contentInstallFailedNotification(instance, project.title, project.id))}
          onCreateInstance={() => setCreateInstanceOpen(true)}
          onCreateModpackInstance={createModpackInstance}
          onInstallModpack={enqueueBrowseModpack}
          onInstallContent={enqueueBrowseContent}
          installationJobs={installationJobs}
        />;
      case "servers":
        return <Servers />;
      case "skins":
        return <Skins
          activeAccount={activeProfile}
          onShowToast={showToast}
          onSkinSelectionChange={() => setAvatarRefreshKey((value) => value + 1)}
          onSignIn={beginMicrosoftSignIn}
          reducedMotion={launcherPreferences.reducedMotion}
        />;
      case "downloads":
        return <Downloads
          jobs={installationJobs}
          instances={instances}
          onCancel={cancelQueuedJob}
          onRetry={(jobId) => installationQueueRef.current?.retry(jobId)}
          onRemove={(jobId) => installationQueueRef.current?.remove(jobId)}
        />;
      default:
        return <Home
          profileName={activeProfile?.accountType === "microsoft" ? activeProfile.minecraftProfile?.name ?? activeProfile.displayName : activeProfile?.username ?? null}
          onNavigate={handleNavigate}
          reducedMotion={launcherPreferences.reducedMotion}
          onProjectOpen={(project) => navigateToPage("browse", () => setHomeBrowseProject(project))}
        />;
    }
  };

  const settingsInstance = instanceSettingsDialog
    ? instances.find((instance) => instance.id === instanceSettingsDialog.instanceId) ?? null
    : null;

  return (
    <>
    <div
      className={`app-shell${startupEntering ? " startup-launcher-enter" : ""}`}
      inert={profileSwitchPresence.isPresent || undefined}
      aria-hidden={profileSwitchPresence.isPresent || undefined}
      data-page={activePage}
      data-reduced-motion={launcherPreferences.reducedMotion}
      data-density={launcherPreferences.densityPreset}
      data-library-card-size={launcherPreferences.libraryCardSize}
      data-show-tooltips={launcherPreferences.showTooltips}
      data-high-contrast={launcherPreferences.highContrast}
      data-animation-intensity={launcherPreferences.animationIntensity}
      data-theme="dark"
    >
      {["checking", "downloading", "verifying", "preparingInstall", "installing", "restarting"].includes(innoUpdate.status)
        ? <StartupScreen stage="initializing" progress={0} updateProgress={innoUpdate} />
        : null}
      <div className="launcher-background" inert={accountRequired} aria-hidden={accountRequired || undefined}>
        <TopBar
          pageTitle={pageTitle}
          updateAvailable={updateAvailable}
          updateBusy={updateBusy}
          updateStatus={updateStatus}
          onInstallUpdate={() => void onCheckInnoUpdates()}
          activeProfile={activeProfile}
          avatarRefreshKey={avatarRefreshKey}
          accounts={accountState.accounts}
          activeAccountId={accountState.activeAccountId}
          onSelectAccount={handleAccountSelect}
          onRemoveAccount={requestAccountRemoval}
          onAddAccount={handleAddAccount}
        />
        <div className="app-workspace">
          <Sidebar active={activePage} onNavigate={handleNavigate} installationQueueCount={activeQueueCount} />
          <main className="main-content">{renderPage()}</main>
        </div>
      </div>

      {!accountRequired && betaRelease ? <BetaWarningDialog isReady={!launcherPreferencesLoading && !instancesLoading} release={betaRelease} /> : null}

      {!accountRequired ? <Toast toasts={toasts} onDismiss={(id) => setToasts((current) => current.filter((toast) => toast.id !== id))} /> : null}

      <AddAccountView
        isOpen={addAccountOpen || (accountRequired && !offlineProfileOpen && !microsoftAuthOpen)}
        required={accountRequired}
        accountLoadError={accountStateError}
        onClose={() => setAddAccountOpen(false)}
        onMicrosoft={() => { setAddAccountOpen(false); beginMicrosoftSignIn(); }}
        onOffline={() => {
          setAddAccountOpen(false);
          setOfflineProfileOpen(true);
        }}
        onRetryAccounts={isTauri() ? () => accountRefreshRef.current?.() : undefined}
      />

      <Modal
        isOpen={modalState !== null}
        title={modalState?.title ?? "Information"}
        onClose={() => setModalState(null)}
      >
        <p>{modalState?.message}</p>
        <div className="modal-actions">
          <Button type="button" variant="primary" onClick={() => setModalState(null)}>
            Close
          </Button>
        </div>
      </Modal>

      {!accountRequired ? <CreateInstanceDialog isOpen={createInstanceOpen} instances={instances} onClose={() => setCreateInstanceOpen(false)} onCreate={createInstance} /> : null}
      {!accountRequired ? <InstanceImportDialog mode={importMode} instances={instances} onClose={() => setImportMode(null)} onImported={addImportedInstance} /> : null}
      <OfflineProfileDialog
        isOpen={offlineProfileOpen}
        profile={offlineProfileForDialog}
        onClose={() => {
          setOfflineProfileOpen(false);
          setOfflineProfileEditingId(null);
        }}
        onSave={saveOfflineProfile}
      />
      <Modal isOpen={!accountRequired && accountRemovalTarget !== null} title="Remove account?" onClose={() => setAccountRemovalId(null)}>
        <p>
          Remove {accountRemovalTarget?.accountType === "offline" ? accountRemovalTarget.username : accountRemovalTarget?.displayName} from this launcher?
          {accountRemovalTarget?.id === accountState.activeAccountId
            ? accountState.accounts.length === 1
              ? " This is the last account, so the Welcome screen will return."
              : " This is the active account. Select another account to continue."
            : ""}
        </p>
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setAccountRemovalId(null)}>Cancel</Button>
          <Button type="button" variant="danger" onClick={() => { if (accountRemovalId) void removeAccount(accountRemovalId); }}>Remove account</Button>
        </div>
      </Modal>
      <Modal isOpen={microsoftAuthOpen} title="Microsoft Sign-in" onClose={cancelMicrosoftSignIn}>
        <div className="instance-form">
          <p>{microsoftAuthBusy ? "Complete sign-in in your system browser. Fable will verify Minecraft Java ownership before adding the account." : "Microsoft sign-in is ready to retry."}</p>
          {microsoftAuthError ? <p className="instance-form-error" role="alert">{microsoftAuthError}</p> : null}
          <div className="modal-actions">
            <Button type="button" variant="secondary" onClick={cancelMicrosoftSignIn}>{microsoftAuthBusy ? "Cancel sign-in" : "Close"}</Button>
            {!microsoftAuthBusy && microsoftAuthError ? <Button type="button" onClick={beginMicrosoftSignIn}>Try again</Button> : null}
          </div>
        </div>
      </Modal>
      <InstanceActionsDialog
        instance={selectedInstance}
        onClose={() => setSelectedInstance(null)}
        onRename={renameInstance}
        onDelete={deleteInstance}
        onDuplicate={async (id, name, icon, copyContent, copyWorlds) => { await duplicateInstance(id, name, icon, copyContent, copyWorlds); }}
        onUpdate={updateInstanceSettings}
        initialMode={instanceActionMode}
      />
      {settingsInstance && instanceSettingsDialog ? <InstanceSettingsView
        key={settingsInstance.id}
        instance={settingsInstance}
        focusIcon={instanceSettingsDialog.focusIcon}
        onBack={() => setInstanceSettingsDialog(null)}
        onSave={saveInstanceSettings}
        onDelete={() => {
          setInstanceSettingsDialog(null);
          openInstanceActions(settingsInstance.id, "delete");
        }}
        onShowToast={showToast}
      /> : null}
      <Settings
        isOpen={globalSettingsOpen}
        preferences={launcherPreferences}
        innoUpdate={innoUpdate}
        onCheckInnoUpdates={onCheckInnoUpdates}
        onPreviewAppearance={previewLauncherAppearance}
        onDiscardAppearancePreview={discardLauncherAppearancePreview}
        onClose={() => setGlobalSettingsOpen(false)}
        onSave={saveLauncherSettings}
        onShowToast={showToast}
        onDeleteInstance={deleteInstance}
      />
    </div>
    <ProfileSwitchOverlay
      presence={profileSwitchPresence}
      reducedMotion={launcherPreferences.reducedMotion}
      animationIntensity={launcherPreferences.animationIntensity}
    />
    </>
  );
}

export default App;
