// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pencil, RotateCw } from "lucide-react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getMotionDurationMs } from "../../features/motion/tokens";
import type { SkinModel } from "../../features/skins/model";
import { getSkinPreviewZoom, PREVIEW_FIELD_OF_VIEW } from "../../features/skins/preview-layout";
import type { FunctionAnimation, SkinViewer as SkinViewerType } from "skinview3d";
import { AnchoredPopover } from "../ui/AnchoredPopover";

interface SkinPreviewProps {
  textureDataUrl: string | null;
  capeTextureDataUrl: string | null;
  model: SkinModel;
  reducedMotion: boolean;
  modelEditName?: string | null;
  onModelChange?: (model: "classic" | "slim") => Promise<boolean>;
  showCapeControls: boolean;
  browsePreview?: boolean;
  browseDetails?: ReactNode;
  onPreviewPending?: () => void;
  onPreviewReady?: () => void;
}

type CapePreviewState = "normal" | "elytra" | "flying";

const CAPE_PREVIEW_STATES: readonly CapePreviewState[] = ["normal", "elytra", "flying"];
const CAPE_PREVIEW_LABELS: Record<CapePreviewState, string> = {
  normal: "normal",
  elytra: "elytra",
  flying: "flying",
};

function createNeutralPreviewSkin(): HTMLCanvasElement {
  const skin = document.createElement("canvas");
  skin.width = 64;
  skin.height = 64;
  const context = skin.getContext("2d");
  if (!context) throw new Error("Unable to create the default player preview texture.");
  context.fillStyle = "#85898d";
  context.fillRect(0, 0, 64, 64);
  context.fillStyle = "#74797e";
  context.fillRect(8, 8, 8, 8);
  context.fillRect(20, 20, 8, 12);
  context.fillRect(4, 20, 4, 12);
  context.fillRect(4, 16, 4, 4);
  context.fillRect(20, 32, 4, 12);
  context.fillRect(4, 32, 4, 12);
  context.fillStyle = "#a2a6aa";
  context.fillRect(8, 8, 8, 2);
  return skin;
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("A preview texture could not be loaded."));
    image.src = source;
  });
}

function createCapeMappedElytraTexture(
  capeAtlas: HTMLCanvasElement,
  textureReference: HTMLCanvasElement,
): HTMLCanvasElement {
  const texture = document.createElement("canvas");
  texture.width = textureReference.width;
  texture.height = textureReference.height;
  const context = texture.getContext("2d");
  if (!context) throw new Error("Unable to create the selected cape's Elytra texture.");
  context.imageSmoothingEnabled = false;
  context.clearRect(0, 0, texture.width, texture.height);
  const sourceScale = capeAtlas.width / 64;
  const targetScale = textureReference.width / 64;
  const panel = [12 * sourceScale, sourceScale, 10 * sourceScale, 16 * sourceScale] as const;
  for (const targetX of [24, 36]) {
    context.drawImage(
      capeAtlas,
      ...panel,
      targetX * targetScale,
      2 * targetScale,
      10 * targetScale,
      20 * targetScale,
    );
  }
  context.globalCompositeOperation = "destination-in";
  context.drawImage(textureReference, 0, 0);
  return texture;
}

export function SkinPreview({
  textureDataUrl,
  capeTextureDataUrl,
  model,
  reducedMotion,
  modelEditName = null,
  onModelChange,
  showCapeControls,
  browsePreview = false,
  browseDetails,
  onPreviewPending,
  onPreviewReady,
}: SkinPreviewProps) {
  const { t } = useTranslation("accounts");
  const translationRef = useRef(t);
  translationRef.current = t;
  const panelRef = useRef<HTMLElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const modelEditButtonRef = useRef<HTMLButtonElement>(null);
  const viewerRef = useRef<SkinViewerType | null>(null);
  const rendererModuleRef = useRef<typeof import("skinview3d") | null>(null);
  const loadSequenceRef = useRef(0);
  const previewAnimationRef = useRef<Animation | null>(null);
  const elytraTextureRef = useRef<{ dispose: () => void } | null>(null);
  const capePreviewStateRef = useRef<CapePreviewState>("normal");
  const previewInput = useMemo(() => ({ textureDataUrl, model }), [model, textureDataUrl]);
  const previewInputRef = useRef(previewInput);
  previewInputRef.current = previewInput;
  const capePreviewInput = useMemo(() => ({ showCapeControls, capeTextureDataUrl }), [capeTextureDataUrl, showCapeControls]);
  const capePreviewInputRef = useRef(capePreviewInput);
  capePreviewInputRef.current = capePreviewInput;
  const [viewerReady, setViewerReady] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [readyPreviewInput, setReadyPreviewInput] = useState<typeof previewInput | null>(null);
  const [readyCapePreviewInput, setReadyCapePreviewInput] = useState<typeof capePreviewInput | null>(null);
  const [defaultElytraTexture, setDefaultElytraTexture] = useState<string | null>(null);
  const [capePreviewState, setCapePreviewState] = useState<CapePreviewState>("normal");
  const [modelEditorOpen, setModelEditorOpen] = useState(false);
  const [modelUpdateBusy, setModelUpdateBusy] = useState(false);
  capePreviewStateRef.current = showCapeControls ? capePreviewState : "normal";

  const animateSkinTextureChange = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    previewAnimationRef.current?.cancel();
    previewAnimationRef.current = null;
    const duration = getMotionDurationMs("fast");
    if (duration === 0) return;
    const easing = window.getComputedStyle(document.documentElement)
      .getPropertyValue("--fable-motion-easing-standard").trim() || "ease-out";
    const animation = canvas.animate([{ opacity: 0.72 }, { opacity: 1 }], { duration, easing });
    previewAnimationRef.current = animation;
    void animation.finished.then(() => {
      if (previewAnimationRef.current === animation) previewAnimationRef.current = null;
    }, () => {
      if (previewAnimationRef.current === animation) previewAnimationRef.current = null;
    });
  };

  useEffect(() => {
    onPreviewPending?.();
  }, [capePreviewInput, onPreviewPending, previewInput]);

  useEffect(() => {
    if (readyPreviewInput === previewInput && readyCapePreviewInput === capePreviewInput) onPreviewReady?.();
  }, [capePreviewInput, onPreviewReady, previewInput, readyCapePreviewInput, readyPreviewInput]);

  useEffect(() => {
    const panel = panelRef.current;
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!panel || !container || !canvas) return;
    setViewerReady(false);
    setReadyPreviewInput(null);
    setReadyCapePreviewInput(null);
    let cancelled = false;
    let resizeObserver: ResizeObserver | null = null;
    void import("skinview3d")
      .then((rendererModule) => {
        if (cancelled) return;
        rendererModuleRef.current = rendererModule;
        const { SkinViewer } = rendererModule;
        const previewZoom = getSkinPreviewZoom(
          Math.max(1, panel.clientHeight),
          Math.max(1, container.clientHeight),
        );
        const viewer = new SkinViewer({
          canvas,
          width: Math.max(1, container.clientWidth),
          height: Math.max(1, container.clientHeight),
          pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
          background: 0x171717,
          enableControls: true,
          zoom: previewZoom,
          fov: PREVIEW_FIELD_OF_VIEW,
        });
        viewer.playerObject.rotation.y = 0.16;
        viewer.controls.enabled = true;
        viewer.controls.enableRotate = true;
        viewer.controls.enableZoom = true;
        viewer.controls.enablePan = false;
        viewer.controls.target.set(0, 3, 0);
        viewer.controls.enableDamping = true;
        viewer.controls.dampingFactor = 0.08;
        const initialCameraDistance = viewer.camera.position.distanceTo(viewer.controls.target);
        viewer.controls.minDistance = Math.max(2, initialCameraDistance * 0.55);
        viewer.controls.maxDistance = initialCameraDistance * 2.2;
        viewer.controls.minPolarAngle = 0.01;
        viewer.controls.maxPolarAngle = Math.PI - 0.01;
        viewer.controls.update();
        viewerRef.current = viewer;
        let previousCanvasHeight = Math.max(1, container.clientHeight);
        let defaultCameraDistance = viewer.camera.position.distanceTo(viewer.controls.target);
        resizeObserver = new ResizeObserver(() => {
          if (!viewer.disposed) {
            const width = Math.max(1, container.clientWidth);
            const height = Math.max(1, container.clientHeight);
            if (height !== previousCanvasHeight) {
              const nextZoom = getSkinPreviewZoom(Math.max(1, panel.clientHeight), height);
              const currentCameraDistance = viewer.camera.position.distanceTo(viewer.controls.target);
              if (Math.abs(currentCameraDistance - defaultCameraDistance) < 0.01) {
                viewer.zoom = nextZoom;
                viewer.controls.minDistance = Math.max(2, viewer.camera.position.distanceTo(viewer.controls.target) * 0.55);
                viewer.controls.maxDistance = viewer.camera.position.distanceTo(viewer.controls.target) * 2.2;
                viewer.controls.update();
                defaultCameraDistance = viewer.camera.position.distanceTo(viewer.controls.target);
              }
              previousCanvasHeight = height;
            }
            viewer.setSize(width, height);
          }
        });
        resizeObserver.observe(container);
        setViewerReady(true);
      })
      .catch(() => {
        if (!cancelled) {
          setRenderError(translationRef.current("skins.preview.renderStartError"));
          setReadyPreviewInput(previewInputRef.current);
          setReadyCapePreviewInput(capePreviewInputRef.current);
        }
      });
    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      viewerRef.current?.dispose();
      viewerRef.current = null;
      rendererModuleRef.current = null;
      previewAnimationRef.current?.cancel();
      previewAnimationRef.current = null;
    };
  }, []);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !viewerReady) return;
    const sequence = ++loadSequenceRef.current;
    setReadyPreviewInput(null);
    setRenderError(null);
    if (!textureDataUrl) {
      try {
        viewer.loadSkin(createNeutralPreviewSkin(), { model: "default" });
        animateSkinTextureChange();
      } catch (error) {
        setRenderError(t("skins.preview.defaultLoadError"));
      } finally {
        setReadyPreviewInput(previewInput);
      }
      return;
    }
    const image = new Image();
    image.onload = () => {
      if (loadSequenceRef.current !== sequence || viewer.disposed) return;
      try {
        void Promise.resolve(viewer.loadSkin(image, {
          model: model === "auto-detect" ? "auto-detect" : model === "slim" ? "slim" : "default",
        })).then(() => {
          if (loadSequenceRef.current === sequence && !viewer.disposed) {
            animateSkinTextureChange();
            setReadyPreviewInput(previewInput);
          }
        }).catch(() => {
          if (loadSequenceRef.current === sequence) {
            setRenderError(t("skins.preview.skinRenderError"));
            setReadyPreviewInput(previewInput);
          }
        });
      } catch {
        setRenderError(t("skins.preview.skinRenderError"));
        setReadyPreviewInput(previewInput);
      }
    };
    image.onerror = () => {
      if (loadSequenceRef.current === sequence) {
        setRenderError(t("skins.preview.skinImageError"));
        setReadyPreviewInput(previewInput);
      }
    };
    image.src = textureDataUrl;
    return () => {
      if (loadSequenceRef.current === sequence) loadSequenceRef.current += 1;
      image.onload = null;
      image.onerror = null;
    };
  }, [previewInput, textureDataUrl, model, viewerReady]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const interactionSurface = containerRef.current;
    if (!viewer || !interactionSurface || !viewerReady) return;

    const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const activePointers = new Set<number>();
    let interactionPaused = false;
    let resumeTimeout: number | null = null;

    const updateRotation = () => {
      viewer.autoRotate = !reducedMotion && !motionPreference.matches && !interactionPaused;
      viewer.autoRotateSpeed = 0.5;
    };
    const pauseRotation = () => {
      interactionPaused = true;
      if (resumeTimeout !== null) window.clearTimeout(resumeTimeout);
      resumeTimeout = null;
      updateRotation();
    };
    const resumeRotation = () => {
      if (activePointers.size > 0) return;
      if (resumeTimeout !== null) window.clearTimeout(resumeTimeout);
      resumeTimeout = window.setTimeout(() => {
        interactionPaused = false;
        resumeTimeout = null;
        updateRotation();
      }, 350);
    };
    const handlePointerDown = (event: PointerEvent) => {
      activePointers.add(event.pointerId);
      pauseRotation();
    };
    const handlePointerEnd = (event: PointerEvent) => {
      activePointers.delete(event.pointerId);
      resumeRotation();
    };
    const handleWheel = () => {
      pauseRotation();
      resumeRotation();
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
      pauseRotation();
      resumeRotation();
    };

    updateRotation();
    const syncVisualMode = () => {
      const mode = document.documentElement.dataset.gameplayVisualMode;
      if (mode === "quiet" || mode === "minimized") pauseRotation();
      else resumeRotation();
    };
    const visualModeObserver = new MutationObserver(syncVisualMode);
    visualModeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-gameplay-visual-mode"],
    });
    syncVisualMode();
    motionPreference.addEventListener("change", updateRotation);
    interactionSurface.addEventListener("pointerdown", handlePointerDown);
    interactionSurface.addEventListener("pointerup", handlePointerEnd);
    interactionSurface.addEventListener("pointercancel", handlePointerEnd);
    interactionSurface.addEventListener("lostpointercapture", handlePointerEnd);
    interactionSurface.addEventListener("wheel", handleWheel, { passive: true });
    interactionSurface.addEventListener("keydown", handleKeyDown);

    return () => {
      if (resumeTimeout !== null) window.clearTimeout(resumeTimeout);
      visualModeObserver.disconnect();
      motionPreference.removeEventListener("change", updateRotation);
      interactionSurface.removeEventListener("pointerdown", handlePointerDown);
      interactionSurface.removeEventListener("pointerup", handlePointerEnd);
      interactionSurface.removeEventListener("pointercancel", handlePointerEnd);
      interactionSurface.removeEventListener("lostpointercapture", handlePointerEnd);
      interactionSurface.removeEventListener("wheel", handleWheel);
      interactionSurface.removeEventListener("keydown", handleKeyDown);
    };
  }, [reducedMotion, viewerReady]);

  useEffect(() => {
    if (!showCapeControls || !viewerReady || !isTauri()) {
      setDefaultElytraTexture(null);
      return;
    }
    let current = true;
    setDefaultElytraTexture(null);
    void invoke<string>("get_default_elytra_texture")
      .then((texture) => {
        if (current) setDefaultElytraTexture(texture);
      })
      .catch((error: unknown) => {
        if (current) {
          setRenderError(error instanceof Error ? error.message : String(error));
          setReadyCapePreviewInput(capePreviewInputRef.current);
        }
      });
    return () => {
      current = false;
    };
  }, [showCapeControls, viewerReady]);

  useEffect(() => {
    if (!showCapeControls || !isTauri()) setReadyCapePreviewInput(capePreviewInput);
  }, [capePreviewInput, showCapeControls]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !viewerReady) return;
    const rendererModule = rendererModuleRef.current;
    const state = showCapeControls ? capePreviewState : "normal";
    const currentAnimation = viewer.animation;
    if (state === "flying" && rendererModule) {
      viewer.animation = new rendererModule.FlyingAnimation();
    } else if (currentAnimation && rendererModule) {
      const player = viewer.playerObject;
      const startPose = {
        rotationX: player.rotation.x,
        headX: player.skin.head.rotation.x,
        leftArmZ: player.skin.leftArm.rotation.z,
        rightArmZ: player.skin.rightArm.rotation.z,
        leftWingX: player.elytra.leftWing.rotation.x,
        leftWingZ: player.elytra.leftWing.rotation.z,
      };
      const rotationY = player.rotation.y;
      const duration = 0.35;
      let transition: FunctionAnimation;
      transition = new rendererModule.FunctionAnimation((animatedPlayer, progress) => {
        const t = Math.min(progress / duration, 1);
        const eased = t * t * (3 - 2 * t);
        animatedPlayer.rotation.x = startPose.rotationX * (1 - eased);
        animatedPlayer.skin.head.rotation.x = startPose.headX * (1 - eased);
        animatedPlayer.skin.leftArm.rotation.z = startPose.leftArmZ * (1 - eased);
        animatedPlayer.skin.rightArm.rotation.z = startPose.rightArmZ * (1 - eased);
        animatedPlayer.elytra.leftWing.rotation.x = startPose.leftWingX * (1 - eased);
        animatedPlayer.elytra.leftWing.rotation.z = startPose.leftWingZ * (1 - eased);
        animatedPlayer.elytra.updateRightWing();
        if (t >= 1 && viewer.animation === transition) viewer.animation = null;
      });
      viewer.animation = transition;
      player.rotation.x = startPose.rotationX;
      player.skin.head.rotation.x = startPose.headX;
      player.skin.leftArm.rotation.z = startPose.leftArmZ;
      player.skin.rightArm.rotation.z = startPose.rightArmZ;
      player.elytra.leftWing.rotation.x = startPose.leftWingX;
      player.elytra.leftWing.rotation.z = startPose.leftWingZ;
      player.elytra.updateRightWing();
      player.rotation.y = rotationY;
    } else if (currentAnimation !== null) {
      const rotationY = viewer.playerObject.rotation.y;
      viewer.animation = null;
      viewer.playerObject.rotation.y = rotationY;
    }
  }, [capePreviewState, showCapeControls, viewerReady]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !viewerReady) return;
    setRenderError(null);
    let current = true;
    elytraTextureRef.current?.dispose();
    elytraTextureRef.current = null;
    viewer.resetCape();
    if (!showCapeControls || !defaultElytraTexture) {
      if (!showCapeControls) setReadyCapePreviewInput(capePreviewInput);
      return;
    }
    const loadTextures = async () => {
      try {
        const defaultImage = await loadImage(defaultElytraTexture);
        if (!current || viewer.disposed) return;
        viewer.loadCape(defaultImage, { makeVisible: false });
        const defaultTexture = viewer.playerObject.elytra.map;
        if (!defaultTexture) throw new Error("The default Elytra texture could not be prepared.");
        const defaultMap = defaultTexture.clone();
        const defaultCanvas = document.createElement("canvas");
        defaultCanvas.width = viewer.capeCanvas.width;
        defaultCanvas.height = viewer.capeCanvas.height;
        const context = defaultCanvas.getContext("2d");
        if (!context) {
          defaultMap.dispose();
          throw new Error("The default Elytra texture could not be copied.");
        }
        context.drawImage(viewer.capeCanvas, 0, 0);
        defaultMap.image = defaultCanvas;
        defaultMap.needsUpdate = true;
        elytraTextureRef.current = defaultMap;

        if (capeTextureDataUrl) {
          const capeImage = await loadImage(capeTextureDataUrl);
          if (!current || viewer.disposed) return;
          viewer.loadCape(capeImage, { makeVisible: false });
          defaultMap.image = createCapeMappedElytraTexture(viewer.capeCanvas, defaultCanvas);
          defaultMap.needsUpdate = true;
        }

        if (!current || viewer.disposed) return;
        viewer.playerObject.elytra.map = defaultMap;
        const state = capePreviewStateRef.current;
        viewer.playerObject.cape.visible = Boolean(capeTextureDataUrl) && state === "normal";
        viewer.playerObject.elytra.visible = state !== "normal";
        setReadyCapePreviewInput(capePreviewInput);
      } catch (error) {
        if (current) {
          setRenderError(t("skins.preview.capeRenderError"));
          setReadyCapePreviewInput(capePreviewInput);
        }
      }
    };
    void loadTextures();
    return () => {
      current = false;
      elytraTextureRef.current?.dispose();
      elytraTextureRef.current = null;
      if (!viewer.disposed) viewer.resetCape();
    };
  }, [capePreviewInput, capeTextureDataUrl, defaultElytraTexture, showCapeControls, viewerReady]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !viewerReady) return;
    const state = showCapeControls ? capePreviewState : "normal";
    const hasCape = Boolean(capeTextureDataUrl);
    viewer.playerObject.cape.visible = hasCape && state === "normal";
    viewer.playerObject.elytra.visible = state !== "normal";
  }, [capePreviewState, capeTextureDataUrl, showCapeControls, viewerReady]);

  useEffect(() => {
    if (!showCapeControls) setCapePreviewState("normal");
  }, [showCapeControls]);

  const cycleCapePreviewState = () => {
    const currentIndex = CAPE_PREVIEW_STATES.indexOf(capePreviewState);
    setCapePreviewState(CAPE_PREVIEW_STATES[(currentIndex + 1) % CAPE_PREVIEW_STATES.length]);
  };

  const toggleModelEditor = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setModelEditorOpen((open) => !open);
  };

  const changeModel = async (nextModel: "classic" | "slim") => {
    if (!onModelChange || modelUpdateBusy) return;
    if (model === nextModel) {
      setModelEditorOpen(false);
      return;
    }
    setModelUpdateBusy(true);
    try {
      if (await onModelChange(nextModel)) setModelEditorOpen(false);
    } finally {
      setModelUpdateBusy(false);
    }
  };

  const rotateWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const viewer = viewerRef.current;
    if (!viewer || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "ArrowLeft") viewer.playerObject.rotation.y -= 0.14;
    if (event.key === "ArrowRight") viewer.playerObject.rotation.y += 0.14;
    if (event.key === "ArrowUp") viewer.playerObject.rotation.x = Math.max(-0.5, viewer.playerObject.rotation.x - 0.08);
    if (event.key === "ArrowDown") viewer.playerObject.rotation.x = Math.min(0.5, viewer.playerObject.rotation.x + 0.08);
  };

  return (
    <section ref={panelRef} className={`skin-preview-panel${browsePreview ? " skin-preview-panel-browse" : ""}`} aria-label={t("skins.preview.sectionAria")}>
      {showCapeControls ? (
        <button
          type="button"
          className="skin-preview-state-toggle"
          onClick={cycleCapePreviewState}
          aria-label={t("skins.preview.previewStateAria", { state: t(`skins.preview.states.${CAPE_PREVIEW_LABELS[capePreviewState]}`) })}
          title={t("skins.preview.previewStateTitle")}
        >
          <RotateCw size={14} aria-hidden="true" />
          <span>{t(`skins.preview.states.${CAPE_PREVIEW_LABELS[capePreviewState]}`)}</span>
        </button>
      ) : null}
      {modelEditName && onModelChange ? (
        <button
          ref={modelEditButtonRef}
          type="button"
          className="skin-preview-model-edit-trigger"
          aria-label={t("skins.preview.editModelAria", { name: modelEditName })}
          aria-expanded={modelEditorOpen}
          title={t("skins.preview.editModel")}
          onClick={toggleModelEditor}
        >
          <Pencil size={14} aria-hidden="true" />
        </button>
      ) : null}
      <div
        ref={containerRef}
        className="skin-preview-canvas-wrap"
        tabIndex={0}
        onKeyDown={rotateWithKeyboard}
        aria-label={t("skins.preview.interactiveAria")}
      >
        <canvas ref={canvasRef} className="skin-preview-canvas" aria-hidden="true" />
        {renderError ? <p className="skin-preview-error" role="status">{renderError}</p> : null}
      </div>
      {modelEditName && onModelChange ? <AnchoredPopover
        anchorRef={modelEditButtonRef}
        open={modelEditorOpen}
        onClose={() => setModelEditorOpen(false)}
        onEscape={() => { setModelEditorOpen(false); modelEditButtonRef.current?.focus(); }}
        align="end"
        className="skin-model-edit-popover"
        role="group"
        ariaLabel={t("skins.preview.modelAria", { name: modelEditName })}
      >
          <span className="skin-model-edit-title">{t("skins.preview.modelType")}</span>
          <button type="button" className={model === "classic" ? "active" : ""} aria-pressed={model === "classic"} disabled={modelUpdateBusy} onClick={() => void changeModel("classic")}>
            {t("skins.preview.wideClassic")}
          </button>
          <button type="button" className={model === "slim" ? "active" : ""} aria-pressed={model === "slim"} disabled={modelUpdateBusy} onClick={() => void changeModel("slim")}>
            {t("skins.preview.slimAlex")}
          </button>
      </AnchoredPopover> : null}
      {browseDetails}
    </section>
  );
}
