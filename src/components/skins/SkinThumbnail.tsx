// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { SkinModel } from "../../features/skins/model";
import { useTranslation } from "react-i18next";
import { getSkinThumbnail, retainSkinThumbnailRenderer, SKIN_CARD_RENDER_SIZE } from "../../features/skins/thumbnail-renderer";

interface SkinThumbnailProps {
  accountId?: string;
  skinId?: string;
  textureDataUrl?: string | null;
  model: SkinModel;
  fallbackDataUrl?: string;
  label: string;
}

export function SkinThumbnail({
  accountId,
  skinId,
  textureDataUrl,
  model,
  fallbackDataUrl,
  label,
}: SkinThumbnailProps) {
  const { t } = useTranslation("accounts");
  const containerRef = useRef<HTMLSpanElement>(null);
  const [thumbnail, setThumbnail] = useState<string | null>(null);

  useEffect(() => retainSkinThumbnailRenderer(), []);

  useEffect(() => {
    let active = true;
    let observer: IntersectionObserver | null = null;
    setThumbnail(null);

    const render = async () => {
      try {
        let source = textureDataUrl ?? null;
        if (!source && accountId && skinId && isTauri()) {
          source = await invoke<string>("get_skin_texture", { accountId, skinId });
        }
        if (!source) {
          throw new Error("Skin texture is unavailable.");
        }
        const rendered = await getSkinThumbnail(`${accountId ?? "profile"}:${skinId ?? "current"}`, source, model);
        if (active) setThumbnail(rendered);
      } catch (error) {
        console.warn(`Unable to render a full-body preview for ${label}.`, error);
        if (active) setThumbnail(fallbackDataUrl ?? null);
      }
    };

    const node = containerRef.current;
    if (node && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer?.disconnect();
          observer = null;
          void render();
        }
      }, { rootMargin: "120px" });
      observer.observe(node);
    } else {
      void render();
    }

    return () => {
      active = false;
      observer?.disconnect();
    };
  }, [accountId, fallbackDataUrl, label, model, skinId, textureDataUrl]);

  return (
    <span ref={containerRef} className="skin-card-thumbnail" role="img" aria-label={t("skins.thumbnail.fullBodyAria", { label })}>
      {thumbnail ? <img src={thumbnail} alt="" width={SKIN_CARD_RENDER_SIZE} height={SKIN_CARD_RENDER_SIZE} draggable={false} /> : <span className="skin-thumbnail-loading" aria-hidden="true" />}
    </span>
  );
}
