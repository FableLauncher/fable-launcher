import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { Account } from "../../types/instance";
import {
  cacheMicrosoftAvatarSource,
  cacheOfflineSkinSource,
  getAccountAvatarSource,
  readCachedMicrosoftAvatarSource,
  readCachedOfflineSkinSource,
} from "../../features/accounts/avatar";
import { getSelectedSkinThumbnail, type SkinLibrary } from "../../features/skins/model";
import { getDefaultSkin } from "../../features/skins/default-skins";

const pendingOfflineLookups = new Map<string, Promise<string | null>>();
const pendingMicrosoftLookups = new Map<string, Promise<string | null>>();

export interface AccountAvatarSource {
  source: string | null;
  isHeadThumbnail: boolean;
}

function resolveOfflineSkinSource(username: string): Promise<string | null> {
  const key = username.trim().toLowerCase();
  const pending = pendingOfflineLookups.get(key);
  if (pending) return pending;
  const lookup = invoke<string | null>("get_offline_skin_source", { username: username.trim() })
    .finally(() => pendingOfflineLookups.delete(key));
  pendingOfflineLookups.set(key, lookup);
  return lookup;
}

function resolveMicrosoftAvatarSource(accountId: string, profileId: string): Promise<string | null> {
  const key = `${accountId}:${profileId.toLowerCase()}`;
  const pending = pendingMicrosoftLookups.get(key);
  if (pending) return pending;
  const lookup = invoke<string | null>("get_minecraft_profile_avatar", { accountId })
    .finally(() => pendingMicrosoftLookups.delete(key));
  pendingMicrosoftLookups.set(key, lookup);
  return lookup;
}

export function useAccountAvatarSource(account: Account | null, refreshKey = 0): AccountAvatarSource {
  const accountId = account?.id ?? null;
  const username = account?.accountType === "offline" ? account.username : null;
  const microsoftProfileId = account?.accountType === "microsoft" ? account.minecraftProfile?.id ?? null : null;
  const microsoftSource = account?.accountType === "microsoft"
    ? account.minecraftProfile?.avatarUrl?.trim() || null
    : null;
  const previousMicrosoftRefresh = useRef({ accountId, refreshKey });
  const [avatar, setAvatar] = useState<AccountAvatarSource>(() => ({
    source: getAccountAvatarSource(account),
    isHeadThumbnail: account?.accountType === "microsoft"
      && !microsoftSource
      && Boolean(getAccountAvatarSource(account)),
  }));

  useEffect(() => {
    if (account?.accountType === "microsoft") {
      const refreshRequested = previousMicrosoftRefresh.current.accountId === accountId
        && previousMicrosoftRefresh.current.refreshKey !== refreshKey;
      previousMicrosoftRefresh.current = { accountId, refreshKey };
      const cached = accountId && microsoftProfileId
        ? readCachedMicrosoftAvatarSource(accountId, microsoftProfileId)
        : { cached: false, source: null };
      const fallbackSource = microsoftSource ?? cached.source;
      setAvatar({
        source: fallbackSource,
        isHeadThumbnail: !microsoftSource && Boolean(cached.source),
      });
      if (!accountId || !microsoftProfileId || !isTauri()) return;
      if (!refreshRequested && (microsoftSource || cached.cached)) return;

      let active = true;
      void resolveMicrosoftAvatarSource(accountId, microsoftProfileId)
        .then((source) => {
          cacheMicrosoftAvatarSource(accountId, microsoftProfileId, source);
          if (active) {
            setAvatar({
              source: source ?? microsoftSource,
              isHeadThumbnail: Boolean(source),
            });
          }
        })
        .catch((error: unknown) => {
          console.warn(`Unable to resolve the Minecraft skin avatar for ${account.displayName}.`, error);
          if (active) {
            setAvatar({
              source: fallbackSource,
              isHeadThumbnail: !microsoftSource && Boolean(cached.source),
            });
          }
        });
      return () => { active = false; };
    }
    if (!username) {
      setAvatar({ source: null, isHeadThumbnail: false });
      return;
    }

    const cached = readCachedOfflineSkinSource(username);
    setAvatar({ source: cached.source, isHeadThumbnail: false });
    if (!accountId || !isTauri()) return;

    let active = true;
    void (async () => {
      try {
        const library = await invoke<SkinLibrary>("list_skins", { accountId });
        if (!active) return;
        if (library.selectedSkinId) {
          const thumbnail = getSelectedSkinThumbnail(library);
          if (thumbnail && active) {
            setAvatar({ source: thumbnail, isHeadThumbnail: true });
          }
          return;
        }
        const defaultSkin = getDefaultSkin(library.selectedDefaultSkinId);
        if (defaultSkin) {
          setAvatar({ source: defaultSkin.textureUrl, isHeadThumbnail: false });
          return;
        }
        if (cached.cached) return;
        const skinSource = await resolveOfflineSkinSource(username);
        cacheOfflineSkinSource(username, skinSource);
        if (active) setAvatar({ source: skinSource, isHeadThumbnail: false });
      } catch (error) {
        console.warn(`Unable to resolve the selected Minecraft skin for ${username}.`, error);
        if (!active || cached.cached) return;
        try {
          const skinSource = await resolveOfflineSkinSource(username);
          cacheOfflineSkinSource(username, skinSource);
          if (active) setAvatar({ source: skinSource, isHeadThumbnail: false });
        } catch (lookupError) {
          console.warn(`Unable to resolve an offline Minecraft skin for ${username}.`, lookupError);
        }
      }
    })();
    return () => { active = false; };
  }, [account, accountId, microsoftProfileId, refreshKey, username, microsoftSource]);

  return avatar;
}
