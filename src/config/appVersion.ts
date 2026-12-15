// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export const APP_VERSION = {
  version: "0.9.4",
  beta: true,
} as const;

export type AppVersionConfig = {
  version: string;
  beta: boolean;
};

export interface BetaReleaseInfo {
  badgeLabel: "BETA";
  releaseIdentifier: string;
  releaseName: string;
  warningTitle: string;
}

export function getAppReleaseIdentifier(config: AppVersionConfig = APP_VERSION) {
  return `v${config.version}${config.beta ? "-beta" : ""}`;
}

export function getBetaReleaseInfo(config: AppVersionConfig = APP_VERSION): BetaReleaseInfo | null {
  if (!config.beta) return null;

  const releaseName = `Fable Launcher ${getAppReleaseIdentifier(config)}`;
  return {
    badgeLabel: "BETA",
    releaseIdentifier: getAppReleaseIdentifier(config),
    releaseName,
    warningTitle: `${releaseName} may be unstable.`,
  };
}
