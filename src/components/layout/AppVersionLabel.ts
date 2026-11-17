// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { createElement, Fragment } from "react";
import { APP_VERSION, getBetaReleaseInfo, type AppVersionConfig } from "../../config/appVersion.ts";

interface AppVersionLabelProps {
  className?: string;
  prefix?: string;
  config?: AppVersionConfig;
}

export function AppVersionLabel({ className, prefix = "", config = APP_VERSION }: AppVersionLabelProps) {
  const betaRelease = getBetaReleaseInfo(config);

  return createElement(
    Fragment,
    null,
    createElement("span", { className }, `${prefix}${config.version}`),
    betaRelease
      ? createElement("span", { className: "topbar-beta", "aria-label": "Beta release" }, betaRelease.badgeLabel)
      : null,
  );
}
