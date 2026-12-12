// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { SupportedLocale } from "./types.ts";
import enCommon from "./locales/en/common.json" with { type: "json" };
import enNavigation from "./locales/en/navigation.json" with { type: "json" };
import enSettings from "./locales/en/settings.json" with { type: "json" };
import enInstances from "./locales/en/instances.json" with { type: "json" };
import enContent from "./locales/en/content.json" with { type: "json" };
import enAccounts from "./locales/en/accounts.json" with { type: "json" };
import enDownloads from "./locales/en/downloads.json" with { type: "json" };
import enErrors from "./locales/en/errors.json" with { type: "json" };
import enNotifications from "./locales/en/notifications.json" with { type: "json" };
import esCommon from "./locales/es/common.json" with { type: "json" };
import esNavigation from "./locales/es/navigation.json" with { type: "json" };
import esSettings from "./locales/es/settings.json" with { type: "json" };
import esInstances from "./locales/es/instances.json" with { type: "json" };
import esContent from "./locales/es/content.json" with { type: "json" };
import esAccounts from "./locales/es/accounts.json" with { type: "json" };
import esDownloads from "./locales/es/downloads.json" with { type: "json" };
import esErrors from "./locales/es/errors.json" with { type: "json" };
import esNotifications from "./locales/es/notifications.json" with { type: "json" };
import deCommon from "./locales/de/common.json" with { type: "json" };
import deNavigation from "./locales/de/navigation.json" with { type: "json" };
import deSettings from "./locales/de/settings.json" with { type: "json" };
import deInstances from "./locales/de/instances.json" with { type: "json" };
import deContent from "./locales/de/content.json" with { type: "json" };
import deAccounts from "./locales/de/accounts.json" with { type: "json" };
import deDownloads from "./locales/de/downloads.json" with { type: "json" };
import deErrors from "./locales/de/errors.json" with { type: "json" };
import deNotifications from "./locales/de/notifications.json" with { type: "json" };
import ruCommon from "./locales/ru/common.json" with { type: "json" };
import ruNavigation from "./locales/ru/navigation.json" with { type: "json" };
import ruSettings from "./locales/ru/settings.json" with { type: "json" };
import ruInstances from "./locales/ru/instances.json" with { type: "json" };
import ruContent from "./locales/ru/content.json" with { type: "json" };
import ruAccounts from "./locales/ru/accounts.json" with { type: "json" };
import ruDownloads from "./locales/ru/downloads.json" with { type: "json" };
import ruErrors from "./locales/ru/errors.json" with { type: "json" };
import ruNotifications from "./locales/ru/notifications.json" with { type: "json" };
import ptBrCommon from "./locales/pt-BR/common.json" with { type: "json" };
import ptBrNavigation from "./locales/pt-BR/navigation.json" with { type: "json" };
import ptBrSettings from "./locales/pt-BR/settings.json" with { type: "json" };
import ptBrInstances from "./locales/pt-BR/instances.json" with { type: "json" };
import ptBrContent from "./locales/pt-BR/content.json" with { type: "json" };
import ptBrAccounts from "./locales/pt-BR/accounts.json" with { type: "json" };
import ptBrDownloads from "./locales/pt-BR/downloads.json" with { type: "json" };
import ptBrErrors from "./locales/pt-BR/errors.json" with { type: "json" };
import ptBrNotifications from "./locales/pt-BR/notifications.json" with { type: "json" };

export const NAMESPACES = [
  "common",
  "navigation",
  "settings",
  "instances",
  "content",
  "accounts",
  "downloads",
  "errors",
  "notifications",
] as const;

export type TranslationNamespace = (typeof NAMESPACES)[number];
export type LocaleCatalogue = Record<TranslationNamespace, Record<string, unknown>>;

export const localeResources = {
  en: {
    common: enCommon,
    navigation: enNavigation,
    settings: enSettings,
    instances: enInstances,
    content: enContent,
    accounts: enAccounts,
    downloads: enDownloads,
    errors: enErrors,
    notifications: enNotifications,
  },
  es: {
    common: esCommon,
    navigation: esNavigation,
    settings: esSettings,
    instances: esInstances,
    content: esContent,
    accounts: esAccounts,
    downloads: esDownloads,
    errors: esErrors,
    notifications: esNotifications,
  },
  de: {
    common: deCommon,
    navigation: deNavigation,
    settings: deSettings,
    instances: deInstances,
    content: deContent,
    accounts: deAccounts,
    downloads: deDownloads,
    errors: deErrors,
    notifications: deNotifications,
  },
  ru: {
    common: ruCommon,
    navigation: ruNavigation,
    settings: ruSettings,
    instances: ruInstances,
    content: ruContent,
    accounts: ruAccounts,
    downloads: ruDownloads,
    errors: ruErrors,
    notifications: ruNotifications,
  },
  "pt-BR": {
    common: ptBrCommon,
    navigation: ptBrNavigation,
    settings: ptBrSettings,
    instances: ptBrInstances,
    content: ptBrContent,
    accounts: ptBrAccounts,
    downloads: ptBrDownloads,
    errors: ptBrErrors,
    notifications: ptBrNotifications,
  },
} satisfies Record<SupportedLocale, LocaleCatalogue>;
