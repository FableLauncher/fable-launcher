// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { PhysicalPosition, PhysicalSize } from "@tauri-apps/api/dpi";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { save } from "@tauri-apps/plugin-dialog";
import { CreateInstanceDialog, InstanceActionsDialog } from "./components/instances/InstanceDialogs";
import { InstanceImportDialog } from "./components/instances/InstanceImportDialog";
import { ImportSourceDialog } from "./components/instances/ImportSourceDialog";
import { AddAccountView } from "./components/layout/AddAccountView";
import { ApplicationErrorBoundary } from "./components/layout/ApplicationErrorBoundary";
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
import { createVisualPolicy } from "./features/gameplay/visualPolicy";
import { createLogProjection } from "./features/gameplay/logProjection";
import { createGameStateReconciler } from "./features/gameplay/gameState";
import { restoreMainScrollPosition } from "./features/gameplay/scrollRestoration";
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
import { insertNotification, mergeNotifications } from "./features/notifications/store";
import { DEFAULT_LAUNCHER_PREFERENCES, getAccentForeground, shouldShowNotificationToast, type LauncherPreferences } from "./features/settings/preferences";
import { hasLegacyBetaWarningDismissal } from "./features/settings/betaWarning";
import { createStartupState, normalizeStartupFailure, presentStartupSuccess, reduceStartupState, runStartupAttempt, startStartupAttemptAfterCommit, StartupStatusPresenter, type StartupProgressEvent, type StartupReport, type StartupStage } from "./features/startup/model";
import { Browse, type BrowseSessionState } from "./pages/Browse";
import { Downloads } from "./pages/Downloads";
import { Home, type HomeSessionState } from "./pages/Home";
import { Instances, type InstancesSessionState } from "./pages/Instances";
import { Servers } from "./pages/Servers";
import { Settings, type SettingsDraft, type SettingsSessionState } from "./pages/Settings";
import { Skins } from "./pages/Skins";
import { retainSkinsSessionState, type SkinsSessionState } from "./features/skins/session-state";
import { InstanceDetail, type InstanceDetailSessionState } from "./pages/InstanceDetail";
import { InstanceSettingsView } from "./components/instances/InstanceSettingsView";
import type { ContentProject } from "./features/content/types";
import { contentProviders } from "./features/content/providers";
import { compatibleVersionForInstance, type InstallableContentType } from "./features/content/compatibility";
import { InstallationQueueManager, type InstallationQueueJob } from "./features/content/installationQueue";
import type { InstanceAction } from "./components/instances/InstanceActionMenu";
import { isUsableAccount } from "./features/accounts/validation";
import { getImportSelection, type ImportSelection, type ImportSource } from "./features/instances/importFlow";
import { createProfileSwitchRunner, PROFILE_SWITCH_MINIMUM_VISIBLE_MS } from "./features/accounts/profileSwitch";
import { ProfileSwitchOverlay } from "./components/layout/ProfileSwitchOverlay";
import { useMotionPresence } from "./features/motion/useMotionPresence";
import { checkForInnoUpdates, getDevelopmentUpdateCheckOverride, getInnoUpdateState, startInnoUpdate, type InnoUpdateProgress } from "./features/updates/inno";
import { shouldBlockLauncherStartupForInnoUpdate } from "./features/updates/model";
import { changeApplicationLocale, i18n, initializeI18n } from "./i18n";
import { useTranslation } from "react-i18next";
import type { AccountState, BrowseCategory, ContentInstallResult, ContentUpdateCheck, CreateInstanceSettings, Instance, InstanceOrganization, InstanceSettingsUpdate, LauncherConfig, LibraryGroup, MinecraftExited, MinecraftGameStateChange, MinecraftGameStateSnapshot, MinecraftInstallProgress, MinecraftLaunchState, MinecraftOutput, OfflineProfile } from "./types/instance";
import { transitionView } from "./features/motion/viewTransitions.ts";
import "./App.css";
import "./fable-theme.css";
import "./features/motion/foundation.css";

type InstanceActionMode = "settings" | "rename" | "delete" | "duplicate";
type InstanceImportFlow =
  | { kind: "sources" }
  | { kind: "import"; selection: ImportSelection };
type NotificationMutationCommand =
  | "mark_notification_read"
  | "mark_all_notifications_read"
  | "dismiss_notification"
  | "clear_notifications";

type RestorablePage = Exclude<NavKey, "settings">;
type RestorableDetailTab = "Content" | "Files" | "Worlds" | "Logs" | "Share";

interface UiPageState {
  browse?: BrowseSessionState | null;
  browseInstanceId?: string | null;
  home?: HomeSessionState | null;
  instanceDetail?: InstanceDetailSessionState | null;
  instances?: InstancesSessionState | null;
  skins?: SkinsSessionState | null;
  settingsSearch?: string;
}

interface UiSessionSnapshot {
  schemaVersion: 1;
  snapshotId: string;
  sourceGeneration: number;
  ticket: number;
  route: {
    page: RestorablePage;
    selectedInstanceId: string | null;
    instanceDetailId: string | null;
    detailTab: RestorableDetailTab | null;
    settingsOpen: boolean;
    settingsCategory: string | null;
    mainScrollTop: number;
    settingsScrollTop: number;
    pageState?: UiPageState | null;
  };
  window: {
    x: number;
    y: number;
    width: number;
    height: number;
    maximized: boolean;
    fullscreen: boolean;
  };
}

const settingsCategories: SettingsSessionState["category"][] = [
  "Minecraft",
  "Java & Memory",
  "Downloads",
  "Storage",
  "Appearance",
  "Application Behavior",
  "Notifications",
  "Privacy & Security",
  "About",
];

function getSettingsSessionState(snapshot: UiSessionSnapshot | undefined): SettingsSessionState | null {
  if (!snapshot?.route.settingsOpen) return null;
  const category = settingsCategories.find((candidate) => candidate === snapshot.route.settingsCategory);
  if (!category) return null;
  const search = snapshot.route.pageState?.settingsSearch;
  return {
    category,
    search: typeof search === "string" ? search.slice(0, 256) : "",
    scrollTop: snapshot.route.settingsScrollTop,
    canHibernate: false,
  };
}

interface HibernationTransition {
  generation: number;
  ticket: number;
}

interface RestorationBootstrap extends HibernationTransition {
  snapshot: UiSessionSnapshot;
}

interface RestoredApplication {
  bootstrap: StartupReport;
  lifecycle: RestorationBootstrap;
}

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

function readLegacyBetaWarningDismissal(): boolean {
  try {
    return hasLegacyBetaWarningDismissal(window.localStorage);
  } catch (error) {
    console.warn("Unable to read a saved beta warning preference for migration.", error);
    return false;
  }
}

function App() {
  const [restoredApplication, setRestoredApplication] = useState<RestoredApplication | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [startupState, dispatchStartup] = useReducer(reduceStartupState, createStartupState(""));
  const [presentedStage, setPresentedStage] = useState<StartupStage>("checkingUpdates");
  const [innoUpdate, setInnoUpdate] = useState<InnoUpdateProgress>(() => {
    const initial = initialInnoUpdateProgress();
    return import.meta.env.VITE_FABLE_ISOLATED_TEST === "1"
      ? { ...initial, status: "idle" }
      : initial;
  });
  const startupUpdateCheckRef = useRef<Promise<InnoUpdateProgress> | null>(null);
  const splashVisibleAt = useRef<number | null>(null);
  const onSplashVisible = useCallback(() => {
    splashVisibleAt.current ??= performance.now();
  }, []);

  const checkAndStartInnoUpdate = useCallback(async () => {
    if (import.meta.env.VITE_FABLE_ISOLATED_TEST === "1") {
      return { ...initialInnoUpdateProgress(), status: "idle" };
    }
    try {
      const developmentOverride = getDevelopmentUpdateCheckOverride(
        import.meta.env.DEV,
        import.meta.env.VITE_FABLE_UPDATE_CHECK_MODE,
        APP_VERSION.version,
        APP_VERSION.beta ? "beta" : "stable",
      );
      if (developmentOverride) {
        setInnoUpdate(developmentOverride);
        return developmentOverride;
      }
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
        message: null,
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
        message: null,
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
      let restoration: RestorationBootstrap | null = null;
      const legacyBetaWarningDismissal = isTauri()
        ? readLegacyBetaWarningDismissal()
        : false;
      try {
        if (isTauri()) {
          restoration = await invoke<RestorationBootstrap | null>("lifecycle_restoration_bootstrap");
          if (controller.signal.aborted) return;
          if (restoration) {
            const report = await invoke<StartupReport>("restore_startup", {
              legacyBetaWarningDismissal,
            });
            if (controller.signal.aborted) return;
            await initializeI18n(report.preferences.languageLocale);
            if (controller.signal.aborted) return;
            const availableInstances = new Set(report.instances.map((instance) => instance.id));
            const route = restoration.snapshot.route;
            const detailIsAvailable = route.instanceDetailId !== null
              && availableInstances.has(route.instanceDetailId);
            const selectedInstanceId = route.selectedInstanceId !== null
              && availableInstances.has(route.selectedInstanceId)
              ? route.selectedInstanceId
              : report.instances[0]?.id ?? null;
            const browseInstanceId = route.pageState?.browseInstanceId;
            const restoredPageState = route.page === "browse" && route.pageState
              ? {
                  ...route.pageState,
                  browseInstanceId: typeof browseInstanceId === "string"
                    && availableInstances.has(browseInstanceId)
                    ? browseInstanceId
                    : null,
                }
              : route.pageState;
            setRestoredApplication({
              bootstrap: report,
              lifecycle: {
                ...restoration,
                snapshot: {
                  ...restoration.snapshot,
                  route: {
                    ...route,
                    selectedInstanceId,
                    instanceDetailId: detailIsAvailable ? route.instanceDetailId : null,
                    detailTab: detailIsAvailable ? route.detailTab : null,
                    pageState: restoredPageState,
                  },
                },
              },
            });
            return;
          }
        }
        if (isTauri() && import.meta.env.VITE_FABLE_ISOLATED_TEST !== "1") {
          const updateCheck = startupUpdateCheckRef.current
            ?? (startupUpdateCheckRef.current = checkAndStartInnoUpdate());
          const updateResult = await updateCheck;
          if (controller.signal.aborted) return;
          if (shouldBlockLauncherStartupForInnoUpdate(updateResult)) {
            throw {
              code: updateResult.errorCode ?? "updaterUnavailable",
              message: updateResult.message ?? i18n.t("common:appMessages.updateCheckFailed"),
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
            validate: (id) => invoke<StartupReport>("validate_startup", {
              attemptId: id,
              legacyBetaWarningDismissal,
            }),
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
            betaWarningShouldShow: !readLegacyBetaWarningDismissal(),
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
        await initializeI18n(report.preferences.languageLocale);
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
                report.accountStateError ??= "appMessages.savedAccountsCheckFailed";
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
        if (restoration) {
          try {
            await invoke("lifecycle_restoration_failed", {
              generation: restoration.generation,
              ticket: restoration.ticket,
              reason: "restoration-bootstrap-failed",
            });
          } catch (failureError: unknown) {
            console.error("Unable to report failed Fable restoration.", failureError);
          }
          console.error("Fable Launcher restoration bootstrap failed.", error);
          return;
        }
        console.error("Fable Launcher startup validation failed.", error);
        dispatchStartup({ type: "failure", attemptId, failure: normalizeStartupFailure(error) });
      }
    });

    return () => controller.abort();
  }, [attempt]);

  if (restoredApplication) {
    return (
      <LauncherApp
        bootstrap={restoredApplication.bootstrap}
        innoUpdate={innoUpdate}
        onCheckInnoUpdates={checkAndStartInnoUpdate}
        restoration={restoredApplication.lifecycle}
      />
    );
  }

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

const mainVisualPolicy = createVisualPolicy();
const mainLogProjection = createLogProjection(500);

function LauncherApp({
  bootstrap,
  startupEntering = false,
  innoUpdate,
  onCheckInnoUpdates,
  restoration,
}: {
  bootstrap: StartupReport;
  startupEntering?: boolean;
  innoUpdate: InnoUpdateProgress;
  onCheckInnoUpdates: () => Promise<InnoUpdateProgress>;
  restoration?: RestorationBootstrap;
}) {
  const { t, i18n } = useTranslation(["common", "navigation"]);
  const betaRelease = getBetaReleaseInfo();
  const updateAvailable = innoUpdate.status === "updateAvailable";
  const updateBusy = ["checking", "downloading", "verifying", "preparingInstall", "installing", "restarting"].includes(innoUpdate.status);
  const updateStatus = innoUpdate.status;
  const [activePage, setActivePage] = useState<NavKey>(restoration?.snapshot.route.page ?? "home");
  const [pageRecoveryAttempt, setPageRecoveryAttempt] = useState(0);
  const mainContentRef = useRef<HTMLElement | null>(null);
  const [globalSettingsOpen, setGlobalSettingsOpen] = useState(restoration?.snapshot.route.settingsOpen ?? false);
  const restorationScrollAppliedRef = useRef(false);
  const [browseSessionState, setBrowseSessionState] = useState<BrowseSessionState | null>(
    restoration?.snapshot.route.pageState?.browse ?? null,
  );
  const [instancesSessionState, setInstancesSessionState] = useState<InstancesSessionState | null>(
    restoration?.snapshot.route.pageState?.instances ?? null,
  );
  const [instanceDetailSessionState, setInstanceDetailSessionState] = useState<InstanceDetailSessionState | null>(
    restoration?.snapshot.route.pageState?.instanceDetail ?? null,
  );
  const [skinsSessionState, setSkinsSessionState] = useState<SkinsSessionState | null>(
    restoration?.snapshot.route.pageState?.skins ?? null,
  );
  const [homeSessionState, setHomeSessionState] = useState<HomeSessionState | null>(
    restoration?.snapshot.route.pageState?.home ?? null,
  );
  const [settingsSessionState, setSettingsSessionState] = useState<SettingsSessionState | null>(
    () => getSettingsSessionState(restoration?.snapshot),
  );
  const [settingsInitialSessionState, setSettingsInitialSessionState] = useState<SettingsSessionState | null>(
    () => getSettingsSessionState(restoration?.snapshot),
  );
  const [browseInitialCategory, setBrowseInitialCategory] = useState<BrowseCategory>(
    restoration?.snapshot.route.pageState?.browse?.category ?? "Modpacks",
  );
  const [browseInstanceId, setBrowseInstanceId] = useState<string | null>(
    restoration?.snapshot.route.pageState?.browseInstanceId ?? null,
  );
  const [homeBrowseProject, setHomeBrowseProject] = useState<ContentProject | null>(null);
  const updateBrowseSessionState = useCallback((state: BrowseSessionState) => {
    setBrowseSessionState(state);
  }, []);
  const updateInstancesSessionState = useCallback((state: InstancesSessionState) => {
    setInstancesSessionState(state);
  }, []);
  const updateInstanceDetailSessionState = useCallback((state: InstanceDetailSessionState) => {
    setInstanceDetailSessionState(state);
  }, []);
  const updateSkinsSessionState = useCallback((state: SkinsSessionState) => {
    setSkinsSessionState((current) => retainSkinsSessionState(current, state));
  }, []);
  const updateHomeSessionState = useCallback((state: HomeSessionState) => {
    setHomeSessionState(state);
  }, []);
  const updateSettingsSessionState = useCallback((state: SettingsSessionState) => {
    setSettingsSessionState(state);
    setSettingsInitialSessionState(null);
  }, []);
  useLayoutEffect(() => {
    if (!mainContentRef.current) return;
    if (restoration && !restorationScrollAppliedRef.current) {
      restorationScrollAppliedRef.current = true;
      return restoreMainScrollPosition(
        mainContentRef.current,
        restoration.snapshot.route.mainScrollTop,
      );
    }
    mainContentRef.current.scrollTop = 0;
  }, [activePage, restoration]);
  const restorationCompletionRef = useRef<Promise<void> | null>(null);
  useEffect(() => {
    if (!restoration || !isTauri() || restorationCompletionRef.current) return;
    restorationCompletionRef.current = (async () => {
      const appWindow = getCurrentWindow();
      const geometry = restoration.snapshot.window;
      if (geometry.fullscreen) {
        await appWindow.setFullscreen(true);
      } else {
        if (await appWindow.isFullscreen()) await appWindow.setFullscreen(false);
        const currentlyMaximized = await appWindow.isMaximized();
        if (currentlyMaximized !== geometry.maximized) {
          await appWindow.toggleMaximize();
        }
        if (!geometry.maximized) {
          await appWindow.setSize(new PhysicalSize(geometry.width, geometry.height));
          await appWindow.setPosition(new PhysicalPosition(geometry.x, geometry.y));
        }
      }
      await invoke<void>("lifecycle_restoration_complete", {
        generation: restoration.generation,
        ticket: restoration.ticket,
      });
    })().catch(async (error: unknown) => {
      console.error("Unable to complete restored launcher presentation.", error);
      try {
        await invoke("lifecycle_restoration_failed", {
          generation: restoration.generation,
          ticket: restoration.ticket,
          reason: "restored-window-presentation-failed",
        });
      } catch (failureError: unknown) {
        console.error("Unable to report failed launcher presentation.", failureError);
      }
    });
  }, [restoration]);
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [notifications, setNotifications] = useState<LauncherNotification[]>([]);
  const [notificationStoreError, setNotificationStoreError] = useState(false);
  const [launcherPreferences, setLauncherPreferences] = useState<LauncherPreferences>(bootstrap.preferences);
  const launcherPreferencesLoading = false;
  const launcherPreferencesRef = useRef(launcherPreferences);
  const savedLauncherPreferencesRef = useRef(bootstrap.preferences);
  const [modalState, setModalState] = useState<{ titleKey: string; messageKey: string } | null>(null);
  const [instances, setInstances] = useState<Instance[]>(bootstrap.instances);
  const [libraryGroups, setLibraryGroups] = useState<LibraryGroup[]>(bootstrap.libraryGroups);
  const [libraryOrganization, setLibraryOrganization] = useState<Record<string, InstanceOrganization>>(bootstrap.instanceOrganization);
  const libraryOrganizationRef = useRef<Record<string, InstanceOrganization>>(bootstrap.instanceOrganization);
  const organizationSaveVersions = useRef(new Map<string, number>());
  const instancesRef = useRef<Instance[]>([]);
  const fabricApiEnsuresRef = useRef(new Map<string, Promise<ContentInstallResult>>());
  const instancesLoading = false;
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(
    restoration?.snapshot.route.selectedInstanceId ?? bootstrap.instances[0]?.id ?? null,
  );
  const [instanceDetailId, setInstanceDetailId] = useState<string | null>(
    restoration?.snapshot.route.instanceDetailId ?? null,
  );
  const [createInstanceOpen, setCreateInstanceOpen] = useState(false);
  const [instanceSettingsDialog, setInstanceSettingsDialog] = useState<{ instanceId: string; focusIcon: boolean } | null>(null);
  const [importFlow, setImportFlow] = useState<InstanceImportFlow | null>(null);
  const [selectedInstance, setSelectedInstance] = useState<Instance | null>(null);
  const [instanceActionMode, setInstanceActionMode] = useState<InstanceActionMode>("settings");
  const [installationProgress, setInstallationProgress] = useState<Record<string, MinecraftInstallProgress>>({});
  const installationQueueRef = useRef<InstallationQueueManager | null>(null);
  if (!installationQueueRef.current) installationQueueRef.current = new InstallationQueueManager(2);
  const [installationJobs, setInstallationJobs] = useState<InstallationQueueJob[]>([]);
  const [offlineProfileOpen, setOfflineProfileOpen] = useState(false);
  const [offlineProfileEditingId, setOfflineProfileEditingId] = useState<string | null>(null);
  const [accountState, setAccountState] = useState<AccountState>(bootstrap.accountState);
  const profileLimitToastShownRef = useRef(false);
  const [profileSwitchPending, setProfileSwitchPending] = useState(false);
  const profileSwitchPresence = useMotionPresence(profileSwitchPending, "normal");
  const [accountStateError, setAccountStateError] = useState<string | null>(
    bootstrap.accountStateError ?? (!isTauri() ? "appMessages.accountManagementDesktopOnly" : null),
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
  const [microsoftAuthError, setMicrosoftAuthError] = useState(false);
  const [gameState, setGameState] = useState(() => ({
    ready: !isTauri(),
    launchStates: {} as Record<string, MinecraftLaunchState>,
    activeSessionIds: {} as Record<string, string>,
    terminalFailures: {} as Record<string, MinecraftGameStateChange>,
  }));
  const { launchStates, activeSessionIds, ready: gameStateReady } = gameState;
  const updateLaunchStates = (
    update: (current: Record<string, MinecraftLaunchState>) => Record<string, MinecraftLaunchState>,
  ) => {
    setGameState((current) => ({ ...current, launchStates: update(current.launchStates) }));
  };
  const [minecraftLogs, setMinecraftLogs] = useState<Record<string, string[]>>({});
  const accountRefreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let stopListening: (() => void) | null = null;
    const applyNativeVisibility = (payload: {
      generation: number;
      revision: number;
      desired_visible: boolean;
      minimized: boolean;
      phase: string;
    }) => {
      if (!active) return;
      if (payload.desired_visible) {
        setMinecraftLogs((current) => {
          const next = { ...current };
          for (const instanceId of mainLogProjection.instances()) {
            const projected = mainLogProjection.tail(instanceId, 0).entries.map((entry) =>
              `${new Date(entry.timestamp * 1000).toLocaleTimeString()} [${entry.stream}] ${entry.line}`,
            );
            const existing = next[instanceId] ?? [];
            next[instanceId] = [...new Set([...existing, ...projected])].slice(-500);
          }
          return next;
        });
      }
      mainVisualPolicy.apply({
        generation: payload.generation,
        revision: payload.revision,
        shown: payload.desired_visible,
        minimized: payload.minimized,
        teardownMode: "off",
      });
    };
    const unsubscribe = mainVisualPolicy.subscribe((mode) => {
      document.documentElement.dataset.gameplayVisualMode = mode;
    });
    void invoke<{
      generation: number;
      revision: number;
      desired_visible: boolean;
      minimized: boolean;
      phase: string;
    }>("main_visibility").then(applyNativeVisibility).catch((error: unknown) => {
      console.warn("Unable to read native main-window visibility.", error);
    });
    void listen<{
      generation: number;
      revision: number;
      desired_visible: boolean;
      minimized: boolean;
      phase: string;
    }>("main-visibility", (event) => applyNativeVisibility(event.payload)).then((stop) => {
      if (active) stopListening = stop;
      else stop();
    });
    return () => {
      active = false;
      unsubscribe();
      stopListening?.();
      delete document.documentElement.dataset.gameplayVisualMode;
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    if (import.meta.env.VITE_FABLE_NATIVE_QUEUE !== "1") return;
    let active = true;
    void invoke<{ owner: "Legacy" | "Importing" | "Native" | "Exporting" | null; nativeStorePresent: boolean }>(
      "queue_handoff_status",
    ).then((status) => {
      if (active) console.info("[v4] Queue handoff status.", status);
    }).catch((error: unknown) => {
      if (active) console.warn("[v4] Queue handoff status unavailable.", error);
    });
    return () => { active = false; };
  }, []);

  const pushToast = useCallback((
    title: string,
    message: string,
    severity: NotificationSeverity = "info",
    translation?: ToastItem["translation"],
    titleTranslation?: ToastItem["titleTranslation"],
  ) => {
    if (!launcherPreferencesRef.current.toastNotificationsEnabled) return;
    const id = Date.now() + Math.random();
    setToasts((current) => [...current.slice(-2), { id, title, message, severity, translation, titleTranslation, duration: severity === "error" ? 7000 : 4500 }]);
  }, []);

  const showToast = (message: string) => pushToast("Fable Launcher", message);
  const showAppToast = (key: string, values?: Record<string, string | number>, severity: NotificationSeverity = "info") =>
    pushToast("Fable Launcher", "", severity, { namespace: "common", key: `appMessages.${key}`, values });
  useEffect(() => {
    if (accountState.accounts.length < 5) profileLimitToastShownRef.current = false;
  }, [accountState.accounts.length]);
  const notifyProfileLimitReached = useCallback(() => {
    if (profileLimitToastShownRef.current) return;
    profileLimitToastShownRef.current = true;
    pushToast("Fable Launcher", "", "warning", { namespace: "accounts", key: "accountLimit.notification" });
  }, [pushToast]);
  const showNotificationStoreError = useCallback(() => {
    pushToast(
      "",
      "",
      "error",
      { namespace: "notifications", key: "controls.storageError" },
      { namespace: "notifications", key: "controls.title" },
    );
  }, [pushToast]);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    void invoke<LauncherNotification[]>("get_notifications")
      .then((savedNotifications) => {
        if (!active) return;
        setNotifications((current) => mergeNotifications(current, savedNotifications));
        setNotificationStoreError(false);
      })
      .catch((error: unknown) => {
        console.error("Unable to load notification history", error);
        if (!active) return;
        setNotificationStoreError(true);
        showNotificationStoreError();
      });
    return () => { active = false; };
  }, [showNotificationStoreError]);

  const reportedInnoFailureRef = useRef<string | null>(null);
  useEffect(() => {
    if (innoUpdate.status !== "failed" || !innoUpdate.operationId) return;
    if (reportedInnoFailureRef.current === innoUpdate.operationId) return;
    reportedInnoFailureRef.current = innoUpdate.operationId;
    showAppToast("updaterFailed", undefined, "error");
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
      setNotifications((current) => insertNotification(current, created));
      setNotificationStoreError(false);
      if (showUserToast && shouldShowNotificationToast(input, launcherPreferencesRef.current)) {
        pushToast(
          created.title,
          created.message,
          created.severity,
          created.messageTranslation
            ? { namespace: "notifications", key: created.messageTranslation.key, values: created.messageTranslation.params }
            : undefined,
          created.titleTranslation
            ? { namespace: "notifications", key: created.titleTranslation.key, values: created.titleTranslation.params }
            : undefined,
        );
      }
    } catch (error) {
      console.error("Unable to save notification", error);
      setNotificationStoreError(true);
      showNotificationStoreError();
    }
  };

  useEffect(() => {
    if (!gameState.ready) return;
    for (const failure of Object.values(gameState.terminalFailures)) {
      if (failure.success !== false || !failure.processStarted || failure.stoppedByLauncher) continue;
      const instance = instances.find((candidate) => candidate.id === failure.instanceId);
      if (!instance) continue;
      void createNotification(
        launchFailedNotification(
          instance,
          `Minecraft exited unexpectedly with code ${failure.exitCode ?? "unknown"}. Open the instance details to inspect stdout and stderr logs.`,
          failure.sessionId,
        ),
      );
    }
  }, [gameState.ready, gameState.terminalFailures, instances]);

  const mutateNotifications = async (
    command: NotificationMutationCommand,
    args?: Record<string, string>,
  ) => {
    if (!isTauri()) return;
    try {
      const updated = await invoke<LauncherNotification[]>(command, args);
      setNotifications(updated);
      setNotificationStoreError(false);
    } catch (error: unknown) {
      console.error(`Unable to run notification command: ${command}`, error);
      setNotificationStoreError(true);
      showNotificationStoreError();
    }
  };

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let refreshing = false;
    let unlisten: (() => void) | undefined;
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
        setAccountStateError("appMessages.savedAccountsCheckFailed");
      } finally {
        refreshing = false;
      }
    };
    accountRefreshRef.current = () => { void refreshAccounts(); };
    void listen<AccountState>("account-state-updated", (event) => {
      if (!active) return;
      setAccountState(event.payload);
      setAccountStateError(null);
    }).then((stop) => {
      if (!active) {
        stop();
        return;
      }
      unlisten = stop;
    }).catch((error: unknown) => {
      console.warn("Unable to listen for refreshed account state.", error);
    });
    return () => {
      active = false;
      accountRefreshRef.current = null;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    setGameState((current) => ({ ...current, ready: false }));
    let unlisteners: Array<() => void> = [];
    let current = true;
    const gameStateReconciler = createGameStateReconciler((projection) => {
      if (!current) return;
      setGameState((state) => ({
        ...state,
        launchStates: projection.launchStates,
        activeSessionIds: projection.activeSessionIds,
        terminalFailures: projection.terminalFailures,
      }));
    });
    void Promise.all([
      listen<Instance[]>("managed-minecraft-versions-updated", (event) => {
        instancesRef.current = event.payload;
        setInstances(event.payload);
      }),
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
      listen<MinecraftGameStateChange>("minecraft-game-state-change", (event) => {
        gameStateReconciler.accept(event.payload);
      }),
      listen<MinecraftExited>("minecraft-exited", (event) => {
        const { instanceId, sessionId, exitCode, success, stoppedByLauncher } = event.payload;
        if (!success && !stoppedByLauncher) {
          const instance = findInstance(instanceId);
          if (instance) void createNotification(launchFailedNotification(
            instance,
            `Minecraft exited unexpectedly with code ${exitCode ?? "unknown"}. Open the instance details to inspect stdout and stderr logs.`,
            sessionId,
          ));
          void invoke<Instance[]>("get_instances").then(setInstances);
        }
      }),
      listen<{ instanceId: string; message: string }>("minecraft-error", () => {
        void invoke<Instance[]>("get_instances").then(setInstances);
      }),
      listen<{ instanceId: string; message: string }>("minecraft-appearance-warning", (event) => {
        console.warn("Minecraft appearance could not be applied.", event.payload.message);
        showAppToast("appearanceNotApplied", undefined, "warning");
      }),
      listen<{ instanceId: string; sessionId: string; message: string }>("minecraft-console-open-failed", (event) => {
        console.warn("Unable to open the automatic Minecraft console.", event.payload.message);
        setModalState({ titleKey: "appMessages.consoleOpenFailedTitle", messageKey: "appMessages.consoleOpenFailedBody" });
      }),
      listen<MinecraftOutput>("minecraft-output", (event) => {
        const { instanceId, stream, line, timestamp } = event.payload;
        const logStream = stream === "stderr" ? "stderr" : "stdout";
        mainLogProjection.push({ instanceId, stream: logStream, line, timestamp });
        if (document.documentElement.dataset.gameplayVisualMode === "quiet") return;
        const formatted = `${new Date(timestamp * 1000).toLocaleTimeString()} [${logStream}] ${line}`;
        setMinecraftLogs((logs) => ({
          ...logs,
          [instanceId]: [...(logs[instanceId] ?? []), formatted].slice(-500),
        }));
      }),
    ])
      .then(async (stops) => {
        if (current) {
          unlisteners = stops;
        }
        else {
          stops.forEach((stop) => stop());
          return;
        }
        try {
          const snapshot = await invoke<MinecraftGameStateSnapshot>("get_minecraft_game_state");
          if (!current) return;
          gameStateReconciler.hydrate(snapshot);
          setGameState((state) => ({ ...state, ready: true }));
        } catch (error: unknown) {
          if (current) console.error("Unable to synchronize authoritative Minecraft game state.", error);
        }
      })
      .catch((error: unknown) => {
        console.error("Unable to subscribe to launcher events", error);
      });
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
    showAppToast("instanceRenamed");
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
    showAppToast("instanceDeleted");
  };

  const updateInstanceSettings = async (
    id: string,
    settings: Pick<Instance, "javaPath" | "memoryMin" | "memoryMax" | "gameDirectory" | "jvmArgs">,
  ) => {
    const updated = await invoke<Instance>("update_instance_settings", { id, ...settings });
    setInstances((current) => current.map((instance) => instance.id === id ? updated : instance));
    showAppToast("instanceSettingsSaved");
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
    showAppToast("instanceSettingsSaved");
  };

  const removeInstanceContent = async (instanceId: string, contentId: string) => {
    const updated = await invoke<Instance>("remove_instance_content", { instanceId, contentId });
    setInstances((current) => current.map((instance) => instance.id === instanceId ? updated : instance));
    showAppToast("contentRemoved");
  };

  const setInstanceContentEnabled = async (instanceId: string, contentId: string, enabled: boolean) => {
    const updated = await invoke<Instance>("set_instance_content_enabled", { instanceId, contentId, enabled });
    setInstances((current) => current.map((instance) => instance.id === instanceId ? updated : instance));
    showAppToast(enabled ? "modEnabled" : "modDisabled");
  };

  const installLocalMods = async (instanceId: string, filePaths: string[]) => {
    const updated = await invoke<Instance>("install_local_mods", { instanceId, filePaths });
    setInstances((current) => current.map((instance) => instance.id === instanceId ? updated : instance));
    showAppToast("modsAdded", {
      count: filePaths.length,
      formattedCount: new Intl.NumberFormat(i18n.language).format(filePaths.length),
    });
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
    if (added) showAppToast("contentUpdateQueued");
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
      showAppToast("contentAlreadyInstalled");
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
      showAppToast("installationQueued");
      console.info("[install-queue] Job enqueued.", { jobId: job.id, contentType: project.type, instanceId });
    }
    return job.id;
  };

  const enqueueBrowseModpack = (project: ContentProject) => {
    const { job, added } = enqueueModpackJob(project, null, false);
    if (added) {
      showAppToast("installationQueued");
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
    if (added) showAppToast("fabricApiDownloads");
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
      showAppToast("downloadsQueued");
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
          showAppToast("checkingFabricApi");
          try {
            await ensureFabricApiDirect(instance.id);
          } catch (error: unknown) {
            console.error("Compatible Fabric API could not be installed.", error);
            showAppToast("fabricApiInstallFailed", undefined, "error");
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
      showAppToast("downloadsQueued");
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
    showAppToast("instanceDuplicated", { name: duplicate.name });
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
      console.error("Unable to export instance.", error);
      showAppToast("exportFailed", undefined, "error");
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
        showAppToast("instanceUnavailable", undefined, "error");
        return;
      }
      if (!navigator.clipboard?.writeText) {
        showAppToast("clipboardUnavailable", undefined, "error");
        return;
      }
      void navigator.clipboard.writeText(instance.gameDirectory)
        .then(() => showAppToast("instancePathCopied"))
        .catch((error: unknown) => {
          console.error("Unable to copy instance path.", error);
          showAppToast("copyPathFailed", undefined, "error");
        });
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
        .catch((error: unknown) => {
          console.error("Unable to open instance folder.", error);
          showAppToast("openFolderFailed", undefined, "error");
        });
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
    if (!gameState.ready) return;
    updateLaunchStates((states) => ({ ...states, [instanceId]: "launching" }));
    void invoke("launch_minecraft", { instanceId }).catch((error: unknown) => {
      updateLaunchStates((states) => ({ ...states, [instanceId]: "error" }));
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
      showAppToast("consoleDesktopOnly");
      return;
    }
    try {
      await invoke("open_minecraft_console", { instanceId, sessionId: null });
    } catch (error) {
      console.error("Unable to open Minecraft console.", error);
      showAppToast("openConsoleFailed", undefined, "error");
    }
  };

  const stopMinecraft = async (instanceId: string) => {
    const sessionId = activeSessionIds[instanceId];
    if (!gameState.ready || !sessionId) {
      console.error("Unable to stop Minecraft without the current native game session.", { instanceId });
      showAppToast("stopMinecraftFailed", undefined, "error");
      return;
    }
    try {
      await invoke("stop_minecraft", { instanceId, sessionId });
    } catch (error) {
      console.error("Unable to stop Minecraft process.", error);
      showAppToast("stopMinecraftFailed", undefined, "error");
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
    showAppToast(editingProfile ? "offlineAccountUpdated" : "offlineAccountAdded", { username: profile.username });
    return profile;
  };

  const beginMicrosoftSignIn = () => {
    setMicrosoftAuthOpen(true);
    setMicrosoftAuthBusy(true);
    setMicrosoftAuthError(false);
    void invoke<AccountState>("microsoft_sign_in")
      .then((state) => {
        setAccountState(state);
        setAccountStateError(null);
        setMicrosoftAuthOpen(false);
        showAppToast("microsoftAccountConnected", undefined, "success");
      })
      .catch((error: unknown) => {
        console.error("Microsoft sign-in could not be completed.", error);
        setMicrosoftAuthError(true);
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
      showAppToast("accountUnavailable", undefined, "error");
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
        console.error("Unable to select account.", error);
        showAppToast("accountSelectFailed", undefined, "error");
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
      showAppToast("accountRemoved", undefined, "success");
    } catch (error) {
      console.error("Unable to remove account.", error);
      showAppToast("accountRemoveFailed", undefined, "error");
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
      setSettingsSessionState(null);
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

  const recoverPageError = () => {
    handleNavigate("home");
    setPageRecoveryAttempt((attempt) => attempt + 1);
  };
  const pageErrorBoundaryKey = `${activePage}:${activePage === "instances" ? instanceDetailId ?? "" : ""}:${pageRecoveryAttempt}`;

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

  const updateTrayHibernationPreference = async (enabled: boolean) => {
    if (!isTauri()) {
      setLauncherPreferences((current) => ({ ...current, trayHibernationEnabled: enabled }));
      savedLauncherPreferencesRef.current = {
        ...savedLauncherPreferencesRef.current,
        trayHibernationEnabled: enabled,
      };
      return enabled;
    }
    const config = await invoke<LauncherConfig>("set_tray_hibernation_enabled", { enabled });
    const savedValue = config.preferences.trayHibernationEnabled;
    setLauncherPreferences((current) => ({ ...current, trayHibernationEnabled: savedValue }));
    savedLauncherPreferencesRef.current = {
      ...savedLauncherPreferencesRef.current,
      trayHibernationEnabled: savedValue,
    };
    return savedValue;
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
    void changeApplicationLocale(preferences.languageLocale);
  };

  const discardLauncherAppearancePreview = () => {
    setLauncherPreferences(savedLauncherPreferencesRef.current);
    void changeApplicationLocale(savedLauncherPreferencesRef.current.languageLocale);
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
      console.error("Unable to save Library organization.", error);
      showAppToast("libraryOrganizationSaveFailed", undefined, "error");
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

  const pageTitle = activePage === "home" ? t("navigation:items.home")
    : activePage === "instances" ? instanceDetailId ? t("navigation:pageTitles.instanceDetails") : t("navigation:items.library")
      : activePage === "browse" ? t("navigation:items.browse")
        : activePage === "downloads" ? t("navigation:items.downloads")
          : activePage === "servers" ? t("navigation:pageTitles.servers") : t("navigation:items.skins");

  const activeQueueCount = installationJobs.filter((job) =>
    !["Completed", "Failed", "Cancelled"].includes(job.status)).length;
  const supportsHibernationRoute = activePage === "home"
    || activePage === "instances"
    || activePage === "browse"
    || activePage === "servers"
    || activePage === "skins"
    || activePage === "downloads";
  const hibernationPageStateUnavailable = (activePage === "home" && homeSessionState === null)
    || (activePage === "browse" && browseSessionState?.canHibernate !== true)
    || (activePage === "skins" && skinsSessionState?.canHibernate !== true)
    || (activePage === "instances" && !instanceDetailId && instancesSessionState?.canHibernate !== true)
    || (activePage === "instances" && instanceDetailId !== null
      && (instanceDetailSessionState?.instanceId !== instanceDetailId
        || instanceDetailSessionState.canHibernate !== true))
    || (globalSettingsOpen && settingsSessionState?.canHibernate !== true);
  const hibernationDialogOpen = createInstanceOpen
    || instanceSettingsDialog !== null
    || importFlow !== null
    || selectedInstance !== null
    || offlineProfileOpen
    || microsoftAuthOpen
    || microsoftAuthBusy
    || accountRemovalId !== null
    || modalState !== null
    || profileSwitchPending
    || accountRequired;
  const hibernationBlocker = !supportsHibernationRoute
    ? "unsupported-route"
    : hibernationPageStateUnavailable
      ? "page-state-unavailable"
      : activeQueueCount > 0
        ? "frontend-installation"
        : Object.values(launchStates).some((state) => state === "launching")
          ? "launch-preparation"
          : hibernationDialogOpen
            ? microsoftAuthBusy
              ? "authentication-in-progress"
              : "open-dialog"
            : null;
  const previousHibernationBlocker = useRef(hibernationBlocker);
  const hibernationCaptureRef = useRef<(transition: HibernationTransition) => Promise<void>>(
    async () => {},
  );
  hibernationCaptureRef.current = async ({ generation, ticket }) => {
    const hold = async (reason: string) => {
      await invoke<void>("hibernation_hold", { generation, ticket, reason });
    };
    if (activePage === "settings") {
      await hold("unsupported-route");
      return;
    }
    if (hibernationBlocker) {
      await hold(hibernationBlocker);
      return;
    }

    try {
      const appWindow = getCurrentWindow();
      const [position, size, maximized, fullscreen] = await Promise.all([
        appWindow.outerPosition(),
        appWindow.outerSize(),
        appWindow.isMaximized(),
        appWindow.isFullscreen(),
      ]);
      const activeDetailTab = document.querySelector<HTMLButtonElement>(
        ".instance-detail-tabs button.active[data-instance-detail-tab]",
      )?.dataset.instanceDetailTab;
      const currentDetailTab = instanceDetailId !== null
        && instanceDetailSessionState?.instanceId === instanceDetailId
        ? instanceDetailSessionState.section
        : activeDetailTab;
      const detailTab: RestorableDetailTab | null = currentDetailTab === "Content"
        || currentDetailTab === "Files"
        || currentDetailTab === "Worlds"
        || currentDetailTab === "Logs"
        || currentDetailTab === "Share"
        ? currentDetailTab
        : null;
      const pageState: UiPageState = {};
      if (activePage === "home") {
        pageState.home = homeSessionState;
      } else if (activePage === "browse") {
        pageState.browse = browseSessionState;
        pageState.browseInstanceId = browseInstanceId;
      } else if (activePage === "instances") {
        if (instanceDetailId) pageState.instanceDetail = instanceDetailSessionState;
        else pageState.instances = instancesSessionState;
      } else if (activePage === "skins") {
        const browsePanel = document.querySelector<HTMLElement>(".mosaicary-browser-panel");
        pageState.skins = skinsSessionState
          ? {
            ...skinsSessionState,
            browse: skinsSessionState.browse
              ? {
                ...skinsSessionState.browse,
                scrollTop: browsePanel?.scrollTop ?? skinsSessionState.browse.scrollTop,
              }
              : undefined,
          }
          : null;
      }
      if (globalSettingsOpen) {
        pageState.settingsSearch = settingsSessionState?.search ?? "";
      }
      const snapshot: UiSessionSnapshot = {
        schemaVersion: 1,
        snapshotId: crypto.randomUUID(),
        sourceGeneration: generation,
        ticket,
        route: {
          page: activePage,
          selectedInstanceId,
          instanceDetailId,
          detailTab: instanceDetailId ? detailTab ?? "Content" : null,
          settingsOpen: globalSettingsOpen,
          settingsCategory: globalSettingsOpen ? settingsSessionState?.category ?? null : null,
          mainScrollTop: mainContentRef.current?.scrollTop ?? 0,
          settingsScrollTop: globalSettingsOpen ? settingsSessionState?.scrollTop ?? 0 : 0,
          pageState,
        },
        window: {
          x: position.x,
          y: position.y,
          width: size.width,
          height: size.height,
          maximized,
          fullscreen,
        },
      };
      await invoke<void>("hibernation_commit", {
        generation,
        ticket,
        snapshot: JSON.stringify(snapshot),
      });
    } catch (error: unknown) {
      console.error("Unable to capture or commit the hibernation snapshot.", error);
      try {
        await hold("snapshot-unavailable");
      } catch (holdError: unknown) {
        console.error("Unable to retain the hidden launcher after snapshot failure.", holdError);
      }
    }
  };

  useEffect(() => {
    const previous = previousHibernationBlocker.current;
    previousHibernationBlocker.current = hibernationBlocker;
    if (!isTauri() || previous === null || hibernationBlocker !== null) return;
    void invoke<void>("hibernation_eligibility_changed").catch((error: unknown) => {
      console.error("Unable to reevaluate pending Tray Hibernation.", error);
    });
  }, [hibernationBlocker]);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let stopListening: (() => void) | null = null;
    void listen<HibernationTransition>("hibernation-prepare", (event) => {
      if (active) {
        void hibernationCaptureRef.current(event.payload).catch((error: unknown) => {
          console.error("Unable to prepare Fable UI hibernation.", error);
        });
      }
    }).then((stop) => {
      if (active) stopListening = stop;
      else stop();
    }).catch((error: unknown) => {
      console.error("Unable to listen for Fable UI hibernation requests.", error);
    });
    return () => {
      active = false;
      stopListening?.();
    };
  }, []);

  const cancelQueuedJob = (jobId: string) => {
    installationQueueRef.current?.cancel(jobId, (instanceId) =>
      invoke<boolean>("cancel_minecraft_install", { instanceId }).then((cancelled) => {
        if (!cancelled) showAppToast("installationCannotCancel", undefined, "warning");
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
          initialSessionState={homeSessionState ?? undefined}
          onSessionStateChange={updateHomeSessionState}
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
              initialSection={instanceDetailSessionState?.instanceId === detailInstance.id
                ? instanceDetailSessionState.section
                : restoration?.snapshot.route.instanceDetailId === detailInstance.id
                  ? restoration.snapshot.route.detailTab ?? undefined
                  : undefined}
              initialSessionState={instanceDetailSessionState?.instanceId === detailInstance.id
                ? instanceDetailSessionState
                : undefined}
              onSessionStateChange={updateInstanceDetailSessionState}
              launchState={launchState}
                gameStateReady={gameStateReady}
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
          gameStateReady={gameStateReady}
          installationProgress={installationProgress}
          onSelectInstance={setSelectedInstanceId}
          onLaunch={launchMinecraft}
          onStop={stopMinecraft}
          isLoading={instancesLoading}
          onCreate={() => setCreateInstanceOpen(true)}
          onImport={() => setImportFlow({ kind: "sources" })}
          onInstall={startInstallation}
          onMore={openInstanceDetail}
          onInstanceAction={handleInstanceCardAction}
          onGroupMembershipChange={updateInstanceGroupMembership}
          initialSessionState={instancesSessionState ?? undefined}
          onSessionStateChange={updateInstancesSessionState}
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
          initialSessionState={browseSessionState ?? undefined}
          onSessionStateChange={updateBrowseSessionState}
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
          initialSessionState={skinsSessionState ?? undefined}
          onSessionStateChange={updateSkinsSessionState}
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
          initialSessionState={homeSessionState ?? undefined}
          onSessionStateChange={updateHomeSessionState}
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
          notifications={notifications}
          notificationStoreError={notificationStoreError}
          onMarkNotificationRead={(id) => { void mutateNotifications("mark_notification_read", { notificationId: id }); }}
          onMarkAllNotificationsRead={() => { void mutateNotifications("mark_all_notifications_read"); }}
          onDismissNotification={(id) => { void mutateNotifications("dismiss_notification", { notificationId: id }); }}
          onClearNotifications={() => { void mutateNotifications("clear_notifications"); }}
          onActivateNotification={(notification) => {
            if (notification.action?.destination === "downloads") {
              handleNavigate("downloads");
              return;
            }
            const instanceId = notification.action?.instanceId ?? notification.instanceId;
            if (instanceId) openInstanceDetail(instanceId);
            else if (notification.action?.destination === "instance_details") handleNavigate("instances");
          }}
          onProfileLimitReached={notifyProfileLimitReached}
        />
        <div className="app-workspace">
          <Sidebar active={activePage} onNavigate={handleNavigate} installationQueueCount={activeQueueCount} />
          <main ref={mainContentRef} className="main-content">
            <ApplicationErrorBoundary
              key={pageErrorBoundaryKey}
              context="page"
              page={activePage}
              captureRuntimeErrors
              onGoHome={recoverPageError}
            >
              {renderPage()}
            </ApplicationErrorBoundary>
          </main>
        </div>
      </div>

      {!accountRequired && betaRelease ? (
        <BetaWarningDialog
          isReady={!launcherPreferencesLoading && !instancesLoading}
          release={betaRelease}
          shouldShow={bootstrap.betaWarningShouldShow}
        />
      ) : null}

      {!accountRequired ? <Toast toasts={toasts} onDismiss={(id) => setToasts((current) => current.filter((toast) => toast.id !== id))} /> : null}

      <AddAccountView
        isOpen={addAccountOpen || (accountRequired && !offlineProfileOpen && !microsoftAuthOpen)}
        required={accountRequired}
        accountLoadError={accountStateError ? t(accountStateError) : null}
        profileLimitReached={accountState.accounts.length >= 5}
        onProfileLimitReached={notifyProfileLimitReached}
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
        title={modalState ? t(modalState.titleKey) : t("appMessages.information")}
        onClose={() => setModalState(null)}
      >
        <p>{modalState ? t(modalState.messageKey) : null}</p>
        <div className="modal-actions">
          <Button type="button" variant="primary" onClick={() => setModalState(null)}>
            {t("appMessages.close")}
          </Button>
        </div>
      </Modal>

      {!accountRequired ? <CreateInstanceDialog isOpen={createInstanceOpen} instances={instances} onClose={() => setCreateInstanceOpen(false)} onCreate={createInstance} /> : null}
      {!accountRequired && importFlow?.kind === "sources" ? <ImportSourceDialog
        isOpen
        onClose={() => setImportFlow(null)}
        onSelect={(source: ImportSource) => setImportFlow({ kind: "import", selection: getImportSelection(source) })}
      /> : null}
      {!accountRequired && importFlow?.kind === "import" ? <InstanceImportDialog
        mode={importFlow.selection.mode}
        initialLauncher={importFlow.selection.mode === "launcher" ? importFlow.selection.launcher : null}
        instances={instances}
        onClose={() => setImportFlow(null)}
        onBackToSources={() => setImportFlow({ kind: "sources" })}
        onImported={addImportedInstance}
        onOpenImported={(instanceId) => {
          setImportFlow(null);
          openInstanceDetail(instanceId);
        }}
      /> : null}
      <OfflineProfileDialog
        isOpen={offlineProfileOpen}
        profile={offlineProfileForDialog}
        profileLimitReached={offlineProfileForDialog === null && accountState.accounts.length >= 5}
        onProfileLimitReached={notifyProfileLimitReached}
        onClose={() => {
          setOfflineProfileOpen(false);
          setOfflineProfileEditingId(null);
        }}
        onSave={saveOfflineProfile}
      />
      <Modal isOpen={!accountRequired && accountRemovalTarget !== null} title={t("appMessages.removeAccountTitle")} onClose={() => setAccountRemovalId(null)}>
        <p>
          {t("appMessages.removeAccountPrompt", {
            name: accountRemovalTarget?.accountType === "offline"
              ? accountRemovalTarget.username
              : accountRemovalTarget?.displayName ?? "",
          })}
          {accountRemovalTarget?.id === accountState.activeAccountId
            ? <>{accountState.accounts.length === 1
              ? t("appMessages.removeLastAccountNotice")
              : t("appMessages.removeActiveAccountNotice")}</>
            : null}
        </p>
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setAccountRemovalId(null)}>{t("appMessages.cancel")}</Button>
          <Button type="button" variant="danger" onClick={() => { if (accountRemovalId) void removeAccount(accountRemovalId); }}>{t("appMessages.removeAccount")}</Button>
        </div>
      </Modal>
      <Modal isOpen={microsoftAuthOpen} title={t("appMessages.microsoftSignIn")} onClose={cancelMicrosoftSignIn}>
        <div className="instance-form">
          <p>{microsoftAuthBusy ? t("appMessages.microsoftSignInBusy") : t("appMessages.microsoftSignInRetry")}</p>
          {microsoftAuthError ? <p className="instance-form-error" role="alert">{t("appMessages.microsoftSignInFailed")}</p> : null}
          <div className="modal-actions">
            <Button type="button" variant="secondary" onClick={cancelMicrosoftSignIn}>{microsoftAuthBusy ? t("appMessages.cancelSignIn") : t("appMessages.close")}</Button>
            {!microsoftAuthBusy && microsoftAuthError ? <Button type="button" onClick={beginMicrosoftSignIn}>{t("appMessages.tryAgain")}</Button> : null}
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
        onTrayHibernationChange={updateTrayHibernationPreference}
        initialSessionState={settingsInitialSessionState ?? undefined}
        onSessionStateChange={updateSettingsSessionState}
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
