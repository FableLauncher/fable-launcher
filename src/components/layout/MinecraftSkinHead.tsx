// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState, type ReactNode } from "react";
import { getSkinImageErrorFallback, type SkinImageSource } from "../../features/skins/image";

const SKIN_CACHE = "fable-minecraft-skins-v1";
const pendingSkinLoads = new Map<string, Promise<Blob>>();

async function loadSkin(source: string): Promise<Blob> {
  const cachedLoad = pendingSkinLoads.get(source);
  if (cachedLoad) return cachedLoad;

  const load = (async () => {
    if (source.startsWith("data:image/")) {
      const response = await fetch(source);
      if (!response.ok) throw new Error("The selected skin avatar could not be decoded.");
      return response.blob();
    }
    if (typeof caches !== "undefined") {
      const cache = await caches.open(SKIN_CACHE);
      const cached = await cache.match(source);
      if (cached) return cached.blob();
      const response = await fetch(source, { mode: "cors", credentials: "omit" });
      if (!response.ok) throw new Error(`Skin request failed with status ${response.status}.`);
      const blob = await response.blob();
      try {
        await cache.put(source, new Response(blob, { headers: { "Content-Type": blob.type } }));
      } catch (error) {
        console.warn("Unable to persist Minecraft skin in the local cache.", error);
      }
      return blob;
    }
    const response = await fetch(source, { mode: "cors", credentials: "omit" });
    if (!response.ok) throw new Error(`Skin request failed with status ${response.status}.`);
    return response.blob();
  })();
  pendingSkinLoads.set(source, load);
  try {
    return await load;
  } finally {
    pendingSkinLoads.delete(source);
  }
}

interface MinecraftSkinHeadProps {
  source: string | null;
  label: string;
  fallback: ReactNode;
  className?: string;
}

export function MinecraftSkinHead({ source, label, fallback, className = "" }: MinecraftSkinHeadProps) {
  const [displaySource, setDisplaySource] = useState<SkinImageSource | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    setDisplaySource(null);
    setFailed(false);
    if (!source) return () => { active = false; };

    void loadSkin(source)
      .then((blob) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setDisplaySource({ url: objectUrl, cached: true });
      })
      .catch((error: unknown) => {
        console.warn(`Unable to cache the Minecraft skin for ${label}; trying its saved URL.`, error);
        if (active) setDisplaySource({ url: source, cached: false });
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [source, label]);

  const handleImageError = () => {
    const next = getSkinImageErrorFallback(source, displaySource);
    setDisplaySource(next.displaySource);
    setFailed(next.failed);
  };

  if (!source || failed || !displaySource) {
    return <span className={`minecraft-skin-head ${className}`.trim()} role="img" aria-label={label}>{fallback}</span>;
  }

  return (
    <span className={`minecraft-skin-head ${className}`.trim()} role="img" aria-label={label}>
      <img className="minecraft-skin-head-base" src={displaySource.url} alt="" draggable={false} onError={handleImageError} />
      <img className="minecraft-skin-head-overlay" src={displaySource.url} alt="" draggable={false} onError={handleImageError} />
    </span>
  );
}
