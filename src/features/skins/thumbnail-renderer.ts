// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import type { SkinViewer as SkinViewerType } from "skinview3d";
import type { SkinModel } from "./model";

export const SKIN_CARD_RENDER_SIZE = 256;
const SKIN_CARD_RENDER_VERSION = "three-quarter-walk-square-v4";
const SKIN_CARD_FIELD_OF_VIEW = 38;
const SKIN_CARD_ZOOM = 0.93;
const SKIN_CARD_YAW = 0.95;
const SKIN_CARD_WALK_PROGRESS = 0.05;
const MAX_CACHED_THUMBNAILS = 80;

const thumbnails = new Map<string, string>();
const pendingThumbnails = new Map<string, Promise<string>>();
let renderQueue: Promise<void> = Promise.resolve();
let viewer: SkinViewerType | null = null;
let viewerPromise: Promise<SkinViewerType> | null = null;
let consumers = 0;
let disposeTimer: number | null = null;

function sourceFingerprint(source: string): string {
  let hash = 2166136261;
  for (let index = 0; index < source.length; index += 1) {
    hash = Math.imul(hash ^ source.charCodeAt(index), 16777619);
  }
  return `${source.length}-${(hash >>> 0).toString(16)}`;
}

function rememberThumbnail(key: string, dataUrl: string): void {
  thumbnails.delete(key);
  thumbnails.set(key, dataUrl);
  if (thumbnails.size > MAX_CACHED_THUMBNAILS) {
    const oldest = thumbnails.keys().next().value;
    if (oldest !== undefined) thumbnails.delete(oldest);
  }
}

async function getViewer(): Promise<SkinViewerType> {
  if (viewer) return viewer;
  if (!viewerPromise) {
    viewerPromise = import("skinview3d").then(({ SkinViewer }) => {
      const canvas = document.createElement("canvas");
      const instance = new SkinViewer({
        canvas,
        width: SKIN_CARD_RENDER_SIZE,
        height: SKIN_CARD_RENDER_SIZE,
        pixelRatio: 1,
        preserveDrawingBuffer: true,
        renderPaused: true,
        enableControls: false,
        fov: SKIN_CARD_FIELD_OF_VIEW,
        zoom: SKIN_CARD_ZOOM,
      });
      instance.controls.target.set(0, 3, 0);
      instance.controls.update();
      viewer = instance;
      return instance;
    }).catch((error: unknown) => {
      viewerPromise = null;
      throw error;
    });
  }
  return viewerPromise;
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The skin texture could not be loaded for its thumbnail."));
    image.src = source;
  });
}

async function renderThumbnail(source: string, model: SkinModel): Promise<string> {
  const image = await loadImage(source);
  const { WalkingAnimation } = await import("skinview3d");
  const instance = await getViewer();
  instance.loadSkin(image, {
    model: model === "auto-detect" ? "auto-detect" : model === "slim" ? "slim" : "default",
  });
  const walkingAnimation = new WalkingAnimation();
  walkingAnimation.headBobbing = false;
  instance.animation = walkingAnimation;
  walkingAnimation.progress = SKIN_CARD_WALK_PROGRESS;
  walkingAnimation.update(instance.playerObject, 0);
  walkingAnimation.paused = true;
  instance.playerObject.rotation.y = SKIN_CARD_YAW;
  instance.controls.target.set(0, 3, 0);
  instance.controls.update();
  instance.render();
  return instance.canvas.toDataURL("image/png");
}

export function retainSkinThumbnailRenderer(): () => void {
  consumers += 1;
  if (disposeTimer !== null) {
    window.clearTimeout(disposeTimer);
    disposeTimer = null;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    consumers = Math.max(0, consumers - 1);
    if (consumers !== 0) return;
    disposeTimer = window.setTimeout(() => {
      disposeTimer = null;
      void renderQueue.finally(() => {
        if (consumers !== 0) return;
        viewer?.dispose();
        viewer = null;
        viewerPromise = null;
      });
    }, 1000);
  };
}

export function getSkinThumbnail(
  cacheScope: string,
  source: string,
  model: SkinModel,
): Promise<string> {
  const key = `${SKIN_CARD_RENDER_VERSION}:${cacheScope}:${model}:${sourceFingerprint(source)}`;
  const cached = thumbnails.get(key);
  if (cached) {
    thumbnails.delete(key);
    thumbnails.set(key, cached);
    return Promise.resolve(cached);
  }
  const pending = pendingThumbnails.get(key);
  if (pending) return pending;

  const request = renderQueue.then(() => renderThumbnail(source, model));
  renderQueue = request.then(() => undefined, () => undefined);
  pendingThumbnails.set(key, request);
  void request.then((dataUrl) => {
    rememberThumbnail(key, dataUrl);
    pendingThumbnails.delete(key);
  }, () => {
    pendingThumbnails.delete(key);
  });
  return request;
}
