// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { NotificationInput } from "../notifications/model";
import type { LocalePreference } from "../../i18n/types.ts";

export interface LauncherPreferences {
  languageLocale: LocalePreference;
  defaultMemoryMinMb: number;
  defaultMemoryMaxMb: number;
  defaultMinecraftDirectory: string | null;
  maxParallelDownloads: number;
  toastNotificationsEnabled: boolean;
  showSuccessNotifications: boolean;
  showUpdateNotifications: boolean;
  showDownloadNotifications: boolean;
  showErrorNotifications: boolean;
  reducedMotion: boolean;
  minimizeToTrayOnClose: boolean;
  trayHibernationEnabled: boolean;
  minimizeToTrayOnMinecraftLaunch: boolean;
  restoreLauncherWhenMinecraftCloses: boolean;
  automaticallyOpenInstanceConsole: boolean;
  discordRichPresenceEnabled: boolean;
  automaticUpdatesEnabled: boolean;
  automaticUpdateChecksEnabled: boolean;
  analyticsEnabled: boolean;
  customAccentColor: string;
  interfaceScalePercent: number;
  densityPreset: "compact" | "comfortable" | "spacious";
  libraryCardSize: "small" | "medium" | "large";
  showTooltips: boolean;
  animationIntensity: "full" | "reduced" | "off";
  appearancePreset: "default" | "compact" | "spacious" | "high_contrast";
  highContrast: boolean;
  capePreviewMode: "cape" | "elytra";
  capeFlyingPreview: boolean;
  capeAutoRotate: boolean;
  capeRotationSpeedTenths: number;
}

export const DEFAULT_ACCENT_COLOR = "#808080";

export const DEFAULT_LAUNCHER_PREFERENCES: LauncherPreferences = {
  languageLocale: "en",
  defaultMemoryMinMb: 2048,
  defaultMemoryMaxMb: 4096,
  defaultMinecraftDirectory: null,
  maxParallelDownloads: 6,
  toastNotificationsEnabled: true,
  showSuccessNotifications: true,
  showUpdateNotifications: true,
  showDownloadNotifications: true,
  showErrorNotifications: true,
  reducedMotion: false,
  minimizeToTrayOnClose: true,
  trayHibernationEnabled: true,
  minimizeToTrayOnMinecraftLaunch: true,
  restoreLauncherWhenMinecraftCloses: true,
  automaticallyOpenInstanceConsole: false,
  discordRichPresenceEnabled: true,
  automaticUpdatesEnabled: true,
  automaticUpdateChecksEnabled: true,
  analyticsEnabled: true,
  customAccentColor: DEFAULT_ACCENT_COLOR,
  interfaceScalePercent: 100,
  densityPreset: "comfortable",
  libraryCardSize: "small",
  showTooltips: true,
  animationIntensity: "full",
  appearancePreset: "default",
  highContrast: false,
  capePreviewMode: "cape",
  capeFlyingPreview: false,
  capeAutoRotate: true,
  capeRotationSpeedTenths: 5,
};

export function shouldShowNotificationToast(input: NotificationInput, preferences: LauncherPreferences) {
  if (!preferences.toastNotificationsEnabled) return false;
  if (input.severity === "error" && !preferences.showErrorNotifications) return false;
  if (input.type.startsWith("download_") && !preferences.showDownloadNotifications) return false;
  if (input.type.includes("update") && !preferences.showUpdateNotifications) return false;
  if (input.severity === "success" && !preferences.showSuccessNotifications) return false;
  return true;
}

export function validateMemoryDefaults(minimum: number, maximum: number, recommendedMaximum: number) {
  return Number.isInteger(minimum)
    && Number.isInteger(maximum)
    && minimum >= 512
    && maximum >= minimum
    && maximum <= recommendedMaximum;
}

export function validateAppearancePreferences(preferences: LauncherPreferences) {
  return /^#[\da-f]{6}$/i.test(preferences.customAccentColor)
    && Number.isInteger(preferences.interfaceScalePercent)
    && preferences.interfaceScalePercent >= 80
    && preferences.interfaceScalePercent <= 120
    && ["compact", "comfortable", "spacious"].includes(preferences.densityPreset)
    && ["small", "medium", "large"].includes(preferences.libraryCardSize)
    && ["full", "reduced", "off"].includes(preferences.animationIntensity)
    && ["default", "compact", "spacious", "high_contrast"].includes(preferences.appearancePreset);
}

export function applyAppearancePreset(
  preferences: LauncherPreferences,
  preset: LauncherPreferences["appearancePreset"],
): LauncherPreferences {
  switch (preset) {
    case "compact":
      return {
        ...preferences,
        appearancePreset: preset,
        interfaceScalePercent: 90,
        densityPreset: "compact",
        libraryCardSize: "small",
        animationIntensity: "reduced",
        reducedMotion: true,
        highContrast: false,
      };
    case "spacious":
      return {
        ...preferences,
        appearancePreset: preset,
        interfaceScalePercent: 110,
        densityPreset: "spacious",
        libraryCardSize: "large",
        animationIntensity: "full",
        reducedMotion: false,
        highContrast: false,
      };
    case "high_contrast":
      return {
        ...preferences,
        appearancePreset: preset,
        customAccentColor: "#70c9ff",
        interfaceScalePercent: 100,
        densityPreset: "comfortable",
        libraryCardSize: "medium",
        animationIntensity: "reduced",
        reducedMotion: true,
        highContrast: true,
      };
    default:
      return {
        ...preferences,
        appearancePreset: "default",
        customAccentColor: DEFAULT_ACCENT_COLOR,
        interfaceScalePercent: 100,
        densityPreset: "comfortable",
        libraryCardSize: "small",
        animationIntensity: "full",
        reducedMotion: false,
        highContrast: false,
      };
  }
}

export function getAccentForeground(color: string) {
  if (!/^#[\da-f]{6}$/i.test(color)) return "#071018";
  const channels = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  const contrast = (foregroundLuminance: number) => {
    const lighter = Math.max(luminance, foregroundLuminance);
    const darker = Math.min(luminance, foregroundLuminance);
    return (lighter + 0.05) / (darker + 0.05);
  };
  return contrast(0.005) >= contrast(0.947) ? "#071018" : "#f7f9fb";
}
