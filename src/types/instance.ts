// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { LauncherPreferences } from "../features/settings/preferences";

export type Loader = "vanilla" | "fabric" | "forge" | "neoforge" | "quilt";
export const loaderLabels: Record<Loader, string> = {
  vanilla: "Vanilla",
  fabric: "Fabric",
  forge: "Forge",
  neoforge: "NeoForge",
  quilt: "Quilt",
};
export interface LoaderVersion {
  loader: Loader;
  minecraftVersion: string;
  version: string;
  stable: boolean;
}
export type InstanceStatus = "not_installed" | "ready" | "installing" | "failed";
export type MinecraftVersionPolicy = "latest_release" | "latest_snapshot" | "pinned";
export type ManagedInstanceKind = "latest_release" | "latest_snapshot";
export type ManagedVersionWarning =
  | "check_failed"
  | "latest_release_unavailable"
  | "latest_snapshot_unavailable"
  | "candidate_unverified"
  | "update_waiting"
  | "target_older"
  | "comparison_unavailable"
  | "installation_unverified"
  | "automatic_update_failed"
  | "cached_metadata_stale";

export interface WindowSettings {
  fullscreen: boolean;
  resolution: "auto" | "854x480" | "1280x720" | "1366x768" | "1920x1080" | "2560x1440" | "custom";
  width: number;
  height: number;
  launcherVisibility: "keep_open" | "minimize" | "restore_after_exit";
  discordRichPresence: boolean;
}

export interface LaunchHooks {
  enabled: boolean;
  preLaunch: string;
  wrapper: string;
  postExit: string;
}

export interface EnvironmentVariable {
  key: string;
  value: string;
}

export interface InstanceSettings {
  window: WindowSettings;
  launchHooks: LaunchHooks;
  environmentVariables: EnvironmentVariable[];
}

export interface InstalledContent {
  id: string;
  contentType: string;
  provider: string;
  projectId: string;
  name: string;
  version: string;
  versionName: string;
  versionId: string;
  minecraftVersion: string;
  loader: string;
  author: string | null;
  iconUrl: string | null;
  iconData?: string | null;
  fileName: string;
  installedFiles: string[];
  worldName: string | null;
  installedAt: number;
  enabled: boolean | null;
  updateAvailable: boolean;
}

export type ContentUpdateStatus = "upToDate" | "updateAvailable" | "unableToCheck" | "incompatible";

export interface ContentUpdateCheck {
  contentId: string;
  projectId: string;
  contentType: string;
  currentVersion: string;
  latestVersionId: string | null;
  latestVersion: string | null;
  status: ContentUpdateStatus;
  error: string | null;
}

export interface CompatibleContentVersion {
  versionId: string;
  version: string;
  gameVersions: string[];
  loaders: string[];
  versionType: string;
  publishedAt: string;
}

export interface ContentInstallResult {
  instance: Instance;
  alreadyInstalled: boolean;
}

export interface InstanceSettingsUpdate {
  name: string;
  icon: string;
  minecraftVersion?: string;
  loader: Loader;
  loaderVersion: string | null;
  javaPath: string | null;
  memoryMin: number;
  memoryMax: number;
  gameDirectory: string;
  jvmArgs: string[];
  settings: InstanceSettings;
  versionPolicy?: MinecraftVersionPolicy;
}

export interface Instance {
  id: string;
  name: string;
  minecraftVersion: string;
  versionPolicy: MinecraftVersionPolicy;
  managedInstance?: ManagedInstanceKind | null;
  versionResolved: boolean;
  versionUpdateErrorCode?: ManagedVersionWarning | null;
  managedTargetVersion?: string | null;
  managedTargetUsedSnapshotFallback?: boolean;
  verifiedMinecraftVersion?: string | null;
  snapshotWorldsBackedUpFor?: string | null;
  versionUpdateError: string | null;
  loader: Loader;
  loaderVersion: string | null;
  javaPath: string | null;
  javaVersion: number | null;
  memoryMin: number;
  memoryMax: number;
  gameDirectory: string;
  createdAt: number;
  lastPlayed: number | null;
  icon: string | null;
  status: InstanceStatus;
  jvmArgs: string[];
  installedContent: InstalledContent[];
  fabricApiCheckedAt?: number | null;
  modpackInstall: { projectId: string; versionId: string; projectTitle?: string | null } | null;
  settings: InstanceSettings;
}

export interface StorageVolume {
  id: string;
  mountPoint: string;
  totalBytes: number | null;
  usedBytes: number | null;
  availableBytes: number | null;
  error: string | null;
}

export interface StorageInstance {
  id: string;
  name: string;
  minecraftVersion: string;
  loader: string;
  gameDirectory: string;
  icon: string | null;
  sizeBytes: number | null;
  sizeError: string | null;
  volumeId: string | null;
}

export interface StorageReport {
  volumes: StorageVolume[];
  instances: StorageInstance[];
}

export interface InstanceFileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number | null;
  modifiedAt: number | null;
}

export interface MinecraftVersion {
  id: string;
  versionType: "release" | "snapshot" | string;
  url: string;
  time: string;
  releaseTime: string;
}

export interface MinecraftVersionDetails {
  id: string;
  versionType: string;
  requiredJavaMajor: number | null;
}

export interface JavaRuntime {
  path: string;
  majorVersion: number;
  runtimeVersion: string;
  architecture: string;
  vendor: string;
  provider: string;
  managed: boolean;
}

export type JavaSource = "mojang" | "temurin" | "zulu";

export interface JavaRuntimeInstallResult {
  runtime: JavaRuntime;
  requestedSource: JavaSource;
  source: JavaSource;
  fallbackReason: string | null;
}

export interface SystemMemory {
  totalBytes: number;
  recommendedMaxMb: number;
}

export interface LauncherConfig {
  preferredJavaPath: string | null;
  preferredJavaSource?: JavaSource;
  preferredMinecraftVersion: string | null;
  betaWarningPermanentlyDismissed: boolean;
  preferences: LauncherPreferences;
  libraryGroups: LibraryGroup[];
  instanceOrganization: Record<string, InstanceOrganization>;
}

export interface LibraryGroup {
  id: string;
  name: string;
}

export interface InstanceOrganization {
  groupIds: string[];
  groupId?: string | null;
  pinned: boolean;
  favorite: boolean;
}

export interface OfflineProfile {
  id: string;
  username: string;
  uuid: string;
  accountType: "offline";
}

export interface MicrosoftAccountSummary {
  id: string;
  accountType: "microsoft";
  displayName: string;
  minecraftProfile: { id: string; name: string; avatarUrl: string | null } | null;
  requiresReauthentication: boolean;
  microsoftExpiresAt: number;
  minecraftExpiresAt: number;
}

export type Account = OfflineProfile | MicrosoftAccountSummary;

export interface AccountState {
  accounts: Account[];
  activeAccountId: string | null;
}

export type MinecraftLaunchState = "ready" | "launching" | "running" | "stopping" | "exited" | "error";

export interface MinecraftGameStateChange {
  revision: number;
  instanceId: string;
  sessionId: string;
  state: string;
  exitCode?: number | null;
  success?: boolean | null;
  processStarted?: boolean;
  stoppedByLauncher?: boolean;
}

export interface MinecraftGameStateSnapshot {
  revision: number;
  instances: MinecraftGameStateChange[];
}

export interface MinecraftOutput {
  instanceId: string;
  sessionId: string;
  sequence: number;
  stream: "stdout" | "stderr" | "launcher" | string;
  line: string;
  timestamp: number;
}

export interface MinecraftExited {
  instanceId: string;
  sessionId: string;
  exitCode: number | null;
  success: boolean;
  stoppedByLauncher: boolean;
}

export interface MinecraftConsoleSession {
  sessionId: string;
  instanceId: string;
  instanceName: string;
  minecraftVersion: string;
  loader: string;
  loaderVersion: string | null;
  state: "starting" | "running" | "stopping" | "exited" | "failed" | string;
  logs: MinecraftOutput[];
  capturedLineCount: number;
  exitCode: number | null;
  success: boolean | null;
  processStarted?: boolean;
  stoppedByLauncher: boolean;
}

export interface CreateInstanceSettings {
  loader: Loader;
  loaderVersion: string | null;
  javaPath: string | null;
  memoryMin: number;
  memoryMax: number;
  gameDirectory: string | null;
  icon: string | null;
}

export interface MinecraftInstallProgress {
  instanceId: string;
  phase: string;
  currentFile: string;
  downloaded: number;
  total: number;
  speed: number;
  percentage: number;
}

export type BrowseCategory = "Modpacks" | "Mods" | "Resource Packs" | "Shaders" | "Data Packs" | "Worlds";
export type ContentSource = "Modrinth" | "CurseForge" | "Local";
export type ContentLoader = "Any" | "Vanilla" | "Fabric" | "Forge" | "NeoForge" | "Quilt";

export interface BrowseItem {
  id: string;
  name: string;
  author: string;
  description: string;
  downloads: string;
  version: string;
  category: BrowseCategory;
  source: ContentSource;
  loader: ContentLoader;
  image: string;
}

export interface ServerEntry {
  id: string;
  name: string;
  address: string;
  players: string;
  version: string;
  tags: string[];
  category: string;
  status: "Online" | "Moderate" | "Popular";
}

export interface AccountSummary {
  id: string;
  type: "Offline" | "Microsoft" | "Demo";
  name: string;
  subtitle: string;
  active: boolean;
}

export interface UpdateEntry {
  id: string;
  title: string;
  summary: string;
  date: string;
  image?: string;
}

export interface DownloadItem {
  id: string;
  name: string;
  type: string;
  progress: number;
  speed: string;
  status: "Downloading" | "Queued" | "Complete" | "Paused";
}
