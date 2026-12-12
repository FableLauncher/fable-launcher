// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { Account } from "../../types/instance";
import { useEffect, useState } from "react";
import { MinecraftSkinHead } from "./MinecraftSkinHead";
import { useAccountAvatarSource } from "./useAccountAvatarSource";
import { useTranslation } from "react-i18next";

const headRows = [
  "HHHHHHHH",
  "HHSSSSHH",
  "SSSSSSSS",
  "SSSSSSSS",
  "SEBSSBES",
  "SSSMMSSS",
  "SSHHHHSS",
  "SSHSSHSS",
];

const headColors: Record<string, string> = {
  H: "#3b2a1a",
  S: "#b98a6a",
  E: "#f2f2f2",
  B: "#3a3fa8",
  M: "#8b5e3c",
};

function SteveHead() {
  return (
    <svg className="profile-avatar-fallback" viewBox="0 0 8 8" aria-hidden="true" shapeRendering="crispEdges">
      {headRows.flatMap((row, y) => Array.from(row, (pixel, x) => (
        <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" fill={headColors[pixel] ?? headColors.S} />
      )))}
    </svg>
  );
}

export function ProfileAvatar({ account, refreshKey }: { account: Account | null; refreshKey?: number }) {
  const { t } = useTranslation("common");
  const { source, isHeadThumbnail } = useAccountAvatarSource(account, refreshKey);
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const label = account?.accountType === "microsoft" ? account.minecraftProfile?.name ?? account.displayName : account?.username ?? t("profile.player");
  useEffect(() => setThumbnailFailed(false), [source]);
  if (source && isHeadThumbnail) {
    return (
      <span className="minecraft-skin-head profile-avatar-image profile-avatar-head-thumbnail" role="img" aria-label={t("profile.skinAvatar", { label })}>
        {thumbnailFailed
          ? <SteveHead />
          : <img src={source} alt="" draggable={false} onError={() => setThumbnailFailed(true)} />}
      </span>
    );
  }
  return <MinecraftSkinHead source={source} label={label} fallback={<SteveHead />} className="profile-avatar-image" />;
}