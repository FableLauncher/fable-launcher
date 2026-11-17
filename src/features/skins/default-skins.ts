// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import alexTexture from "../../assets/Skins/Alex_(classic_texture)_JE2.png";
import ariTexture from "../../assets/Skins/Ari_(classic_texture)_JE1.png";
import efeTexture from "../../assets/Skins/Efe_(classic_texture)_JE1.png";
import kaiTexture from "../../assets/Skins/Kai_(classic_texture)_JE1.png";
import makenaTexture from "../../assets/Skins/Makena_(classic_texture)_JE1.png";
import noorTexture from "../../assets/Skins/Noor_(classic_texture)_JE1.png";
import steveTexture from "../../assets/Skins/Steve_(classic_texture)_JE6.png";
import sunnyTexture from "../../assets/Skins/Sunny_(classic_texture)_JE1.png";
import zuriTexture from "../../assets/Skins/Zuri_(classic_texture)_JE1.png";
import type { DefaultSkinEntry } from "./model";

export const DEFAULT_SKINS: readonly DefaultSkinEntry[] = [
  { id: "default-steve", name: "Steve", model: "auto-detect", textureUrl: steveTexture },
  { id: "default-alex", name: "Alex", model: "auto-detect", textureUrl: alexTexture },
  { id: "default-ari", name: "Ari", model: "auto-detect", textureUrl: ariTexture },
  { id: "default-efe", name: "Efe", model: "auto-detect", textureUrl: efeTexture },
  { id: "default-kai", name: "Kai", model: "auto-detect", textureUrl: kaiTexture },
  { id: "default-makena", name: "Makena", model: "auto-detect", textureUrl: makenaTexture },
  { id: "default-noor", name: "Noor", model: "auto-detect", textureUrl: noorTexture },
  { id: "default-sunny", name: "Sunny", model: "auto-detect", textureUrl: sunnyTexture },
  { id: "default-zuri", name: "Zuri", model: "auto-detect", textureUrl: zuriTexture },
];

export const DEFAULT_SKIN_IDS = DEFAULT_SKINS.map(({ id }) => id);

export function getDefaultSkin(id: string | null | undefined): DefaultSkinEntry | null {
  return DEFAULT_SKINS.find((skin) => skin.id === id) ?? null;
}
