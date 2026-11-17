// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { ServerEntry } from "../types/instance";

export const serverCategories = ["All", "Survival", "PvP", "Minigames", "Creative"] as const;

export const serverEntries: ServerEntry[] = [
  {
    id: "ember-keep",
    name: "Ember Keep",
    address: "play.emberkeep.net",
    players: "2,184",
    version: "1.21.8",
    tags: ["Survival", "Economy", "RPG"],
    category: "Survival",
    status: "Popular",
  },
  {
    id: "sunset-smp",
    name: "Sunset SMP",
    address: "mc.sunsetsmp.io",
    players: "1,402",
    version: "1.21.4",
    tags: ["Community", "PvE", "Factions"],
    category: "Survival",
    status: "Online",
  },
  {
    id: "pixel-arena",
    name: "Pixel Arena",
    address: "arena.pixelcraft.gg",
    players: "944",
    version: "1.20.4",
    tags: ["PvP", "Duels", "Ranked"],
    category: "PvP",
    status: "Popular",
  },
  {
    id: "orbit-gamers",
    name: "Orbit Gamers",
    address: "orbit.minigames.rs",
    players: "756",
    version: "1.21.1",
    tags: ["Minigames", "Arcade", "Party"],
    category: "Minigames",
    status: "Online",
  },
  {
    id: "ivory-craft",
    name: "Ivory Craft",
    address: "build.ivorycraft.net",
    players: "530",
    version: "1.21.8",
    tags: ["Creative", "Builders", "Plots"],
    category: "Creative",
    status: "Online",
  },
];
