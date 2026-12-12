// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { Box } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LauncherProfile } from "../../features/instances/importFlow";

interface LauncherProfileRowProps {
  profile: LauncherProfile;
  selected: boolean;
  disabled: boolean;
  disabledReason: string | null;
  destinationName: string | null;
  sharedDirectory: boolean;
  onSelectionChange: (profileId: string, selected: boolean) => void;
}

export function LauncherProfileRow({
  profile,
  selected,
  disabled,
  disabledReason,
  destinationName,
  sharedDirectory,
  onSelectionChange,
}: LauncherProfileRowProps) {
  const { t } = useTranslation("instances");
  const profileName = profile.name.trim() || t("import.profiles.unnamed");
  const loader = profile.loader
    ? `${profile.loader}${profile.loaderVersion ? ` ${profile.loaderVersion}` : ""}`
    : t("import.profiles.unknownLoader");

  return (
    <label className={`library-import-profile-row${disabled ? " is-disabled" : ""}${selected ? " is-selected" : ""}`}>
      <input
        type="checkbox"
        checked={selected}
        disabled={disabled}
        onChange={(event) => onSelectionChange(profile.profileId, event.target.checked)}
      />
      <span className="library-import-profile-icon" aria-hidden="true">
        {profile.icon ? <img src={profile.icon} alt="" /> : <Box size={18} />}
      </span>
      <span className="library-import-profile-info">
        <strong>{profileName}</strong>
        <small>{profile.minecraftVersion
          ? t("import.file.minecraftVersion", { version: profile.minecraftVersion })
          : t("import.profiles.unknownVersion")} · {loader}</small>
        {destinationName ? <small className="library-import-profile-destination">
          {t("import.profiles.fableInstanceName")}: {destinationName}
        </small> : null}
        {disabledReason || sharedDirectory ? <span className="library-import-profile-warnings">
          {disabledReason ? <small className="library-import-profile-warning">{disabledReason}</small> : null}
          {sharedDirectory ? <small className="library-import-profile-warning">{t("import.profiles.sharedDirectory")}</small> : null}
        </span> : null}
      </span>
    </label>
  );
}
