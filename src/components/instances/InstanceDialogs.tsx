// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Box, Check, ChevronDown, ChevronRight, Plus, RefreshCw, Search, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { BUILTIN_INSTANCE_ICON_PREFIX, builtinInstanceIcons, getBuiltinInstanceIconUrl, getInstanceIconLabel } from "../../features/instanceIcons";
import { getContainedIconRect } from "../../features/iconGeometry";
import { generateInstanceName, validateInstanceName } from "../../features/instanceName";
import { getNextEnabledOptionIndex } from "../ui/optionNavigation";
import { useMotionPresence } from "../../features/motion/useMotionPresence";
import type { CreateInstanceSettings, Instance, JavaRuntime, JavaRuntimeInstallResult, JavaSource, LauncherConfig, Loader, LoaderVersion, MinecraftVersion, MinecraftVersionDetails, SystemMemory } from "../../types/instance";
import { AnchoredPopover } from "../ui/AnchoredPopover";
import { InstanceIconImage } from "./InstanceIconImage";
import { Button } from "../ui/Button";
import { AnchoredSelect } from "../ui/AnchoredSelect";
import { Modal } from "../ui/Modal";
import { claimEscapeKeydown } from "../ui/escape";

interface LocalizedDialogMessage {
  key: string;
  values?: Record<string, string | number>;
}

class InstanceDialogError extends Error {
  constructor(readonly messageKey: string, readonly values?: Record<string, string | number>) {
    super(messageKey);
  }
}

function isLoader(value: string): value is Loader {
  return value === "vanilla" || value === "fabric" || value === "neoforge" || value === "forge" || value === "quilt";
}

async function prepareIcon(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new InstanceDialogError("createDialog.errors.iconProcess");
    for (const size of [128, 96, 64, 48, 32]) {
      canvas.width = size;
      canvas.height = size;
      context.clearRect(0, 0, size, size);
      const rect = getContainedIconRect(image.naturalWidth, image.naturalHeight, size);
      if (!rect) throw new InstanceDialogError("createDialog.errors.iconRead");
      context.drawImage(image, rect.x, rect.y, rect.width, rect.height);
      const result = canvas.toDataURL("image/jpeg", 0.68);
      if (result.length <= 2048) return result;
    }
    throw new InstanceDialogError("createDialog.errors.iconTooLarge");
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

interface CreateInstanceDialogProps {
  isOpen: boolean;
  instances: Instance[];
  onClose: () => void;
  onCreate: (name: string, minecraftVersion: string, settings: CreateInstanceSettings) => Promise<Instance>;
}

export function CreateInstanceDialog({ isOpen, instances, onClose, onCreate }: CreateInstanceDialogProps) {
  const { t, i18n } = useTranslation("instances");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [versions, setVersions] = useState<MinecraftVersion[]>([]);
  const [loader, setLoader] = useState<Loader>("vanilla");
  const [loaderVersions, setLoaderVersions] = useState<LoaderVersion[]>([]);
  const [loaderVersion, setLoaderVersion] = useState("");
  const [loaderVersionsLoading, setLoaderVersionsLoading] = useState(false);
  const [systemMemory, setSystemMemory] = useState<SystemMemory | null>(null);
  const [version, setVersion] = useState("");
  const [requiredJavaMajor, setRequiredJavaMajor] = useState<number | null>(null);
  const [javaSource, setJavaSource] = useState<JavaSource>("mojang");
  const [javaRequirementStatus, setJavaRequirementStatus] = useState<"idle" | "checking" | "resolved" | "failed">("idle");
  const [javaResolutionStatus, setJavaResolutionStatus] = useState<"idle" | "checking" | "installing" | "ready" | "failed">("idle");
  const [javaResolutionError, setJavaResolutionError] = useState<LocalizedDialogMessage | null>(null);
  const [javaRequirementVersion, setJavaRequirementVersion] = useState("");
  const [memoryMin, setMemoryMin] = useState(2048);
  const [memoryMax, setMemoryMax] = useState(4096);
  const [gameDirectory, setGameDirectory] = useState("");
  const [defaultGameDirectory, setDefaultGameDirectory] = useState<string | null>(null);
  const [icon, setIcon] = useState("");
  const [iconLibraryOpen, setIconLibraryOpen] = useState(false);
  const [iconLibrarySelection, setIconLibrarySelection] = useState<string | null>(null);
  const [iconLibrarySearch, setIconLibrarySearch] = useState("");
  const [includeSnapshots, setIncludeSnapshots] = useState(false);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<LocalizedDialogMessage | null>(null);
  const [metadataRefresh, setMetadataRefresh] = useState(0);
  const [isRetryingMetadata, setIsRetryingMetadata] = useState(false);
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(false);
  const [gameVersionOpen, setGameVersionOpen] = useState(false);
  const [gameVersionSearch, setGameVersionSearch] = useState("");
  const [activeGameVersionIndex, setActiveGameVersionIndex] = useState(-1);
  const [loaderVersionMode, setLoaderVersionMode] = useState<"stable" | "latest" | "other">("latest");
  const [iconUploading, setIconUploading] = useState(false);
  const moreOptionsPresence = useMotionPresence(moreOptionsOpen, "fast");
  const iconLibraryPresence = useMotionPresence(isOpen && iconLibraryOpen, "fast");
  const gameVersionButtonRef = useRef<HTMLButtonElement>(null);
  const gameVersionSearchRef = useRef<HTMLInputElement>(null);
  const gameVersionOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const gameVersionListboxId = useId();
  const iconInputRef = useRef<HTMLInputElement>(null);
  const iconPreviewButtonRef = useRef<HTMLButtonElement>(null);
  const nameEditedRef = useRef(false);
  const forceRefreshNextRef = useRef(false);
  const metadataRetryInFlightRef = useRef(false);
  const versionQuery = gameVersionSearch.trim().toLowerCase();
  const selectableVersions = versions;
  const filteredVersions = selectableVersions.filter((item) => !versionQuery || item.id.toLowerCase().includes(versionQuery));
  const iconSearchQuery = iconLibrarySearch.trim().toLowerCase();
  const filteredBuiltinIcons = builtinInstanceIcons.filter((asset) => !iconSearchQuery || asset.fileName.toLowerCase().includes(iconSearchQuery) || getInstanceIconLabel(asset.fileName).toLowerCase().includes(iconSearchQuery));
  const formatMemory = (value: number) => new Intl.NumberFormat(i18n.language, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value);
  const getLoaderName = (value: Loader) => {
    switch (value) {
      case "vanilla": return t("createDialog.loaderNames.vanilla");
      case "fabric": return "Fabric";
      case "neoforge": return "NeoForge";
      case "forge": return "Forge";
      case "quilt": return "Quilt";
      default: return value;
    }
  };
  const renderMessage = (message: LocalizedDialogMessage) => {
    const loader = message.values?.loader;
    return t(message.key, typeof loader === "string" && isLoader(loader)
      ? { ...message.values, loader: getLoaderName(loader) }
      : message.values ?? {});
  };
  const selectedVersionLabel = selectableVersions.find((item) => item.id === version)?.id
    ?? (loadingVersions ? t("createDialog.loadingVersions") : t("createDialog.chooseVersion"));

  useEffect(() => {
    if (!isOpen) {
      nameEditedRef.current = false;
      forceRefreshNextRef.current = false;
      metadataRetryInFlightRef.current = false;
      setIsRetryingMetadata(false);
      setMetadataRefresh(0);
      setNameTouched(false);
      setMoreOptionsOpen(false);
      setGameVersionOpen(false);
      setGameVersionSearch("");
      setIconLibraryOpen(false);
      setIconLibrarySelection(null);
      setIconLibrarySearch("");
    }
  }, [isOpen]);

  useLayoutEffect(() => {
    if (!isOpen || builtinInstanceIcons.length === 0) return;
    const selected = builtinInstanceIcons[Math.floor(Math.random() * builtinInstanceIcons.length)];
    setIcon(`${BUILTIN_INSTANCE_ICON_PREFIX}${selected.fileName}`);
  }, [isOpen]);

  useEffect(() => {
    if (!iconLibraryOpen) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!claimEscapeKeydown(event)) return;
      setIconLibraryOpen(false);
      setIconLibrarySelection(null);
      setIconLibrarySearch("");
      iconPreviewButtonRef.current?.focus();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [iconLibraryOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const forceRefresh = forceRefreshNextRef.current;
    forceRefreshNextRef.current = false;
    if (!isTauri()) {
      setLoadingVersions(false);
      setError({ key: "createDialog.errors.desktopOnly" });
      if (forceRefresh) {
        metadataRetryInFlightRef.current = false;
        setIsRetryingMetadata(false);
      }
      return;
    }
    let current = true;
    setLoadingVersions(true);
    setVersions([]);
    setVersion("");
    if (!forceRefresh) setError(null);
    Promise.all([
      invoke<MinecraftVersion[]>("get_loader_minecraft_versions", { loader, includeSnapshots, refresh: forceRefresh }),
      invoke<SystemMemory>("get_system_memory"),
      invoke<LauncherConfig>("get_launcher_config"),
    ])
      .then(([availableVersions, memory, config]) => {
        if (!current) return;
        if (forceRefresh) setError(null);
        setVersions(availableVersions);
        setVersion((selected) => availableVersions.some((item) => item.id === selected) ? selected : availableVersions.find((item) => item.id === config.preferredMinecraftVersion)?.id ?? availableVersions[0]?.id ?? "");
        setJavaSource(config.preferredJavaSource ?? "mojang");
        setSystemMemory(memory);
        const availableMemoryMb = Math.floor(memory.totalBytes / (1024 * 1024));
        const safeMaximum = Math.min(memory.recommendedMaxMb, availableMemoryMb);
        const defaultMaximum = Math.min(config.preferences.defaultMemoryMaxMb, safeMaximum);
        setMemoryMax(defaultMaximum);
        setMemoryMin(Math.min(config.preferences.defaultMemoryMinMb, defaultMaximum));
        setDefaultGameDirectory(config.preferences.defaultMinecraftDirectory);
      })
      .catch((reason: unknown) => {
        if (current) {
          console.error("Unable to retrieve Minecraft version information.", reason);
          setError({ key: "createDialog.errors.retrieveVersions" });
        }
      })
      .finally(() => {
        if (current) setLoadingVersions(false);
        if (forceRefresh) {
          metadataRetryInFlightRef.current = false;
          setIsRetryingMetadata(false);
        }
      });
    return () => { current = false; };
  }, [includeSnapshots, isOpen, loader, metadataRefresh]);

  useEffect(() => {
    if (isOpen && version && !nameEditedRef.current) {
      setName(generateInstanceName(version, instances.map((instance) => instance.name)));
    }
  }, [instances, isOpen, version]);

  useEffect(() => {
    if (!isOpen || !version || loader === "vanilla" || !isTauri()) {
      setLoaderVersions([]);
      setLoaderVersion("");
      setLoaderVersionsLoading(false);
      return;
    }
    let active = true;
    setLoaderVersionsLoading(true);
    setError(null);
    invoke<LoaderVersion[]>("get_loader_versions", { minecraftVersion: version, loader, refresh: false })
      .then((available) => {
        if (!active) return;
        setLoaderVersions(available);
        setLoaderVersion(available[0]?.version ?? "");
        setLoaderVersionMode("latest");
        if (available.length === 0) {
          setError({
            key: "createDialog.errors.noLoaderVersions",
            values: { loader, version },
          });
        }
      })
      .catch((reason: unknown) => {
        if (active) {
          console.error("Unable to retrieve loader versions.", reason);
          setError({
            key: "createDialog.errors.retrieveLoaderVersions",
            values: { loader },
          });
        }
      })
      .finally(() => { if (active) setLoaderVersionsLoading(false); });
    return () => { active = false; };
  }, [isOpen, version, loader, metadataRefresh]);

  useEffect(() => {
    if (!isOpen || !version || !isTauri()) {
      setJavaRequirementStatus("idle");
      setRequiredJavaMajor(null);
      setJavaRequirementVersion("");
      return;
    }
    let current = true;
    setRequiredJavaMajor(null);
    setJavaRequirementVersion("");
    setJavaRequirementStatus("checking");
    setJavaResolutionStatus("idle");
    setJavaResolutionError(null);
    invoke<MinecraftVersionDetails>("get_minecraft_version", { versionId: version })
      .then((details) => {
        if (!current) return;
        setRequiredJavaMajor(details.requiredJavaMajor);
        setJavaRequirementVersion(version);
        if (details.requiredJavaMajor === null) {
          setJavaRequirementStatus("failed");
          setError({ key: "createDialog.errors.javaRequirementMissing", values: { version } });
        } else {
          setJavaRequirementStatus("resolved");
        }
      })
      .catch((reason: unknown) => {
        if (current) {
          console.error("Unable to verify Java compatibility.", reason);
          setJavaRequirementStatus("failed");
          setError({ key: "createDialog.errors.verifyJava" });
        }
      });
    return () => { current = false; };
  }, [isOpen, version]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nameValidationError = validateInstanceName(name) ? { key: "createDialog.errors.invalidName" } : null;
    const duplicateName = instances.some((instance) =>
      instance.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase());
    if (nameValidationError || duplicateName) {
      setNameTouched(true);
      setError(duplicateName ? { key: "createDialog.errors.duplicateName" } : nameValidationError);
      return;
    }
    setSaving(true);
    setError(null);
    setJavaResolutionError(null);
    let resolvingJava = false;
    try {
      if (requiredJavaMajor === null || javaRequirementVersion !== version) {
        throw new InstanceDialogError("createDialog.errors.javaStillChecking");
      }
      resolvingJava = true;
      setJavaResolutionStatus("checking");
      const availableRuntimes = await invoke<JavaRuntime[]>("get_java_runtimes");
      let resolvedRuntime = availableRuntimes.find((candidate) => candidate.managed && candidate.majorVersion === requiredJavaMajor)
        ?? availableRuntimes.find((candidate) => !candidate.managed && candidate.majorVersion === requiredJavaMajor);
      if (!resolvedRuntime) {
        setJavaResolutionStatus("installing");
        const operationId = `new-instance-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
        const result = await invoke<JavaRuntimeInstallResult>("install_java_runtime", {
          operationId,
          major: requiredJavaMajor,
          source: javaSource,
        });
        const installedRuntime = result.runtime;
        if (installedRuntime.majorVersion !== requiredJavaMajor || !installedRuntime.managed) {
          throw new InstanceDialogError("createDialog.errors.incompatibleJava", { major: requiredJavaMajor });
        }
        resolvedRuntime = installedRuntime;
      }
      resolvingJava = false;
      setJavaResolutionStatus("ready");
      await onCreate(name, version, {
        loader,
        loaderVersion: loader === "vanilla" ? null : loaderVersion || null,
        javaPath: resolvedRuntime.path,
        memoryMin,
        memoryMax,
        gameDirectory: gameDirectory.trim() || null,
        icon: icon.trim() || null,
      });
      setName("");
      setLoader("vanilla");
      setLoaderVersion("");
      onClose();
    } catch (reason) {
      const message = reason instanceof InstanceDialogError
        ? { key: reason.messageKey, values: reason.values }
        : { key: "createDialog.errors.createInstance" };
      if (!(reason instanceof InstanceDialogError)) console.error("Unable to create the Minecraft instance.", reason);
      if (resolvingJava) {
        setJavaResolutionError(message);
        setJavaResolutionStatus("failed");
      } else {
        setError(message);
      }
    } finally {
      setSaving(false);
    }
  };

  const selectGameVersion = (nextVersion: string) => {
    setVersion(nextVersion);
    setGameVersionOpen(false);
    setGameVersionSearch("");
    setActiveGameVersionIndex(-1);
    gameVersionButtonRef.current?.focus();
  };

  const retryMinecraftMetadata = () => {
    if (metadataRetryInFlightRef.current) return;
    metadataRetryInFlightRef.current = true;
    forceRefreshNextRef.current = true;
    setIsRetryingMetadata(true);
    setMetadataRefresh((current) => current + 1);
  };

  const focusGameVersionOption = (index: number) => {
    if (index < 0) return;
    setActiveGameVersionIndex(index);
    window.requestAnimationFrame(() => gameVersionOptionRefs.current[index]?.focus());
  };

  const handleGameVersionSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (filteredVersions.length === 0) return;
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const selectedIndex = filteredVersions.findIndex((item) => item.id === version);
        setActiveGameVersionIndex(selectedIndex >= 0
        ? selectedIndex
        : direction > 0 ? 0 : filteredVersions.length - 1);
      return;
    }
    if (event.key === "Enter" && activeGameVersionIndex >= 0) {
      event.preventDefault();
      selectGameVersion(filteredVersions[activeGameVersionIndex].id);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setGameVersionOpen(false);
      setActiveGameVersionIndex(-1);
      gameVersionButtonRef.current?.focus();
    }
  };

  const handleGameVersionOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setGameVersionOpen(false);
      setActiveGameVersionIndex(-1);
      gameVersionButtonRef.current?.focus();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusGameVersionOption(getNextEnabledOptionIndex(filteredVersions, index, event.key === "ArrowDown" ? 1 : -1));
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      focusGameVersionOption(getNextEnabledOptionIndex(filteredVersions, event.key === "Home" ? -1 : 0, event.key === "Home" ? 1 : -1));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectGameVersion(filteredVersions[index].id);
    }
  };

  const openIconLibrary = () => {
    const currentBuiltin = icon.startsWith(BUILTIN_INSTANCE_ICON_PREFIX) ? icon.slice(BUILTIN_INSTANCE_ICON_PREFIX.length) : null;
    setIconLibrarySelection(currentBuiltin && getBuiltinInstanceIconUrl(icon) ? currentBuiltin : null);
    setIconLibrarySearch("");
    setIconLibraryOpen(true);
  };

  const closeIconLibrary = () => {
    setIconLibraryOpen(false);
    setIconLibrarySelection(null);
    setIconLibrarySearch("");
    iconPreviewButtonRef.current?.focus();
  };

  const chooseBuiltinIcon = () => {
    if (!iconLibrarySelection) return;
    const reference = `${BUILTIN_INSTANCE_ICON_PREFIX}${iconLibrarySelection}`;
    if (!getBuiltinInstanceIconUrl(reference)) return;
    setIcon(reference);
    closeIconLibrary();
  };

  const randomizeBuiltinIcon = () => {
    const options = builtinInstanceIcons.length > 1
      ? builtinInstanceIcons.filter((asset) => `${BUILTIN_INSTANCE_ICON_PREFIX}${asset.fileName}` !== icon)
      : builtinInstanceIcons;
    const selected = options[Math.floor(Math.random() * options.length)];
    if (selected) setIcon(`${BUILTIN_INSTANCE_ICON_PREFIX}${selected.fileName}`);
  };

  const uploadIcon = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setIconUploading(true);
    setError(null);
    try {
      setIcon(await prepareIcon(file));
    } catch (reason) {
      console.error("Unable to prepare the selected instance icon.", reason);
      setError(reason instanceof InstanceDialogError
        ? { key: reason.messageKey, values: reason.values }
        : { key: "createDialog.errors.useIcon" });
    } finally {
      setIconUploading(false);
    }
  };

  const browseGameDirectory = async () => {
    if (!isTauri()) {
      setError({ key: "createDialog.errors.browseDesktopOnly" });
      return;
    }
    try {
      const selected = await open({ directory: true, multiple: false, title: t("createDialog.fields.chooseGameDirectory") });
      if (typeof selected === "string") setGameDirectory(selected);
    } catch (reason) {
      console.error("Unable to choose a game directory.", reason);
      setError({ key: "createDialog.errors.chooseGameDirectory" });
    }
  };

  const chooseLoaderVersion = (mode: "stable" | "latest") => {
    const selected = mode === "stable"
      ? loaderVersions.find((candidate) => candidate.stable)
      : loaderVersions[0];
    if (!selected) return;
    setLoaderVersionMode(mode);
    setLoaderVersion(selected.version);
  };

  const loaderOptions: Loader[] = ["vanilla", "fabric", "neoforge", "forge", "quilt"];
  const availableMemoryMb = systemMemory ? Math.floor(systemMemory.totalBytes / (1024 * 1024)) : Number.POSITIVE_INFINITY;
  const memoryIsValid = memoryMin >= 512 && memoryMax >= memoryMin && memoryMax <= availableMemoryMb;
  const nameValidationError = validateInstanceName(name) ? { key: "createDialog.errors.invalidName" } : null;
  const duplicateName = instances.some((instance) =>
    instance.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase());
  const visibleNameError = nameValidationError
    ?? (duplicateName ? { key: "createDialog.errors.duplicateName" } : null);
  const canCreate = !saving && !loadingVersions && !loaderVersionsLoading && Boolean(version)
    && !visibleNameError && memoryIsValid && javaRequirementStatus === "resolved"
    && requiredJavaMajor !== null && javaRequirementVersion === version
    && (loader === "vanilla" || Boolean(loaderVersion && loaderVersions.length > 0));

  return (
    <>
    <Modal isOpen={isOpen} title={t("createDialog.title")} onClose={onClose} className="create-instance-modal">
      <form className="instance-form create-instance-form" onSubmit={handleSubmit}>
        <div className="create-instance-main">
          <div className="create-icon-column">
            <button ref={iconPreviewButtonRef} type="button" className="create-icon-preview" aria-label={t("createDialog.actions.chooseIcon")} onClick={openIconLibrary}>
              <InstanceIconImage icon={icon} className={icon.startsWith(BUILTIN_INSTANCE_ICON_PREFIX) ? "instance-icon-built-in" : undefined} fallback={<Box size={52} strokeWidth={1.3} aria-hidden="true" />} onImageError={() => { if (icon.startsWith(BUILTIN_INSTANCE_ICON_PREFIX)) setIcon((current) => current === icon ? "" : current); }} />
            </button>
            <div className="create-icon-actions">
              <button type="button" className="create-icon-action" onClick={() => iconInputRef.current?.click()} disabled={iconUploading || saving}>
                <Upload size={15} /> {iconUploading ? t("createDialog.actions.preparing") : t("createDialog.actions.uploadIcon")}
              </button>
              <input ref={iconInputRef} className="create-icon-file" type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => void uploadIcon(event)} />
              <button type="button" className="create-icon-action" onClick={randomizeBuiltinIcon} disabled={saving || builtinInstanceIcons.length === 0}><RefreshCw size={15} /> {t("createDialog.actions.randomize")}</button>
            </div>
          </div>
          <div className="create-instance-primary-fields">
            <label className="create-field">
              <span>{t("createDialog.fields.instanceName")}</span>
              <input
                type="text"
                value={name}
                onChange={(event) => {
                  nameEditedRef.current = true;
                  setName(event.target.value);
                  setNameTouched(true);
                  setError(null);
                }}
                onBlur={() => setNameTouched(true)}
                placeholder={loadingVersions ? t("createDialog.loadingVersions") : t("createDialog.chooseVersion")}
                aria-invalid={Boolean(visibleNameError)}
                aria-describedby={nameTouched && visibleNameError ? "create-instance-name-error" : undefined}
                required
              />
              {nameTouched && visibleNameError ? <small id="create-instance-name-error" className="instance-form-error" role="alert">{renderMessage(visibleNameError)}</small> : null}
            </label>
            <label className="create-field">
              <span>{t("createDialog.fields.minecraftVersion")}</span>
              <button
                ref={gameVersionButtonRef}
                type="button"
                className="create-version-trigger"
                aria-haspopup="dialog"
                aria-expanded={gameVersionOpen}
                disabled={loadingVersions || selectableVersions.length === 0}
                onClick={() => setGameVersionOpen((open) => !open)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setGameVersionOpen(true);
                    window.requestAnimationFrame(() => gameVersionSearchRef.current?.focus());
                  }
                }}
              >
                <span>{selectedVersionLabel}</span>
                <ChevronDown size={17} aria-hidden="true" />
              </button>
            </label>
            <div className="create-field">
              <span>{t("createDialog.fields.modLoader")}</span>
              <div className="create-loader-options" role="group" aria-label={t("createDialog.fields.modLoader")}>
                {loaderOptions.map((option) => (
                  <button key={option} type="button" className={`create-loader-option ${loader === option ? "selected" : ""}`.trim()} aria-pressed={loader === option} onClick={() => { setLoader(option); setVersion(""); setLoaderVersion(""); }} disabled={loadingVersions}>
                    {loader === option ? <Check size={15} aria-hidden="true" /> : null}
                    <span>{getLoaderName(option)}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <AnchoredPopover
          anchorRef={gameVersionButtonRef}
          open={isOpen && gameVersionOpen}
          onClose={() => setGameVersionOpen(false)}
          onEscape={() => { setGameVersionOpen(false); gameVersionButtonRef.current?.focus(); }}
          matchAnchorWidth
          role="dialog"
          ariaLabel={t("createDialog.fields.minecraftVersions")}
          className="create-version-popover"
        >
            <label className="create-version-search">
              <Search size={16} aria-hidden="true" />
              <input
                ref={gameVersionSearchRef}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={gameVersionOpen && filteredVersions.length > 0}
                aria-controls={gameVersionListboxId}
                aria-activedescendant={activeGameVersionIndex >= 0 ? `${gameVersionListboxId}-option-${activeGameVersionIndex}` : undefined}
                value={gameVersionSearch}
                onChange={(event) => { setGameVersionSearch(event.target.value); setActiveGameVersionIndex(-1); }}
                onKeyDown={handleGameVersionSearchKeyDown}
                placeholder={t("createDialog.fields.searchVersions")}
                aria-label={t("createDialog.fields.searchMinecraftVersions")}
              />
            </label>
            <div id={gameVersionListboxId} className="create-version-list" role="listbox" aria-label={t("createDialog.fields.minecraftVersions")}>
              {loadingVersions ? <p className="create-version-empty">{t("createDialog.loadingCompatibleVersions")}</p> : filteredVersions.length > 0 ? filteredVersions.map((item) => (
                <button
                  key={item.id}
                  ref={(element) => { gameVersionOptionRefs.current[filteredVersions.indexOf(item)] = element; }}
                  id={`${gameVersionListboxId}-option-${filteredVersions.indexOf(item)}`}
                  type="button"
                  className={`create-version-option ${item.id === version ? "selected" : ""} ${activeGameVersionIndex === filteredVersions.indexOf(item) ? "active" : ""}`.trim()}
                  role="option"
                  aria-selected={item.id === version}
                  onFocus={() => setActiveGameVersionIndex(filteredVersions.indexOf(item))}
                  onKeyDown={(event) => handleGameVersionOptionKeyDown(event, filteredVersions.indexOf(item))}
                  onClick={() => selectGameVersion(item.id)}
                >
                  <span>{item.id}<small>{t(`createDialog.versionTypes.${item.versionType === "release" ? "release" : "snapshot"}`)}</small></span>
                  {item.id === version ? <Check size={17} aria-hidden="true" /> : null}
                </button>
              )) : <p className="create-version-empty">{t("createDialog.noMatchingVersions")}</p>}
            </div>
            <button type="button" className="create-version-all" disabled={loadingVersions} onClick={() => setIncludeSnapshots((current) => !current)}>
              {includeSnapshots ? t("createDialog.actions.showReleaseVersions") : t("createDialog.actions.showAllVersions")}
            </button>
        </AnchoredPopover>

        {javaRequirementStatus === "checking" ? <p className="create-java-status checking" role="status">
          {t("createDialog.javaStatus.checkingRequirement")}
        </p> : null}
        {requiredJavaMajor !== null && javaRequirementStatus === "resolved" ? <p className={`create-java-status ${javaResolutionStatus}`} role="status">
          {t(`createDialog.javaStatus.${javaResolutionStatus === "idle" ? "idle" : javaResolutionStatus}`, { major: requiredJavaMajor })}
        </p> : null}
        {javaResolutionError ? <p className="instance-form-error" role="alert">{renderMessage(javaResolutionError)}</p> : null}

        <button type="button" className="create-instance-more-options" aria-expanded={moreOptionsOpen} onClick={() => setMoreOptionsOpen((open) => !open)}>
          {moreOptionsOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          {t("createDialog.actions.moreOptions")}
        </button>
        {moreOptionsPresence.isPresent ? <div
          className="create-instance-advanced-options fable-motion-presence fable-motion-expandable"
          data-motion-phase={moreOptionsPresence.phase}
          aria-hidden={moreOptionsPresence.isInert || undefined}
          inert={moreOptionsPresence.isInert}
        >
          {loader !== "vanilla" ? <div className="create-field">
            <span>{t("createDialog.fields.loaderVersion")}</span>
            <div className="create-loader-version-options" role="group" aria-label={t("createDialog.fields.loaderVersionPreference")}>
              <button type="button" className={loaderVersionMode === "stable" ? "selected" : ""} onClick={() => chooseLoaderVersion("stable")} disabled={loaderVersionsLoading || !loaderVersions.some((candidate) => candidate.stable)} aria-pressed={loaderVersionMode === "stable"}>
                {loaderVersionMode === "stable" ? <Check size={15} /> : null} {t("createDialog.versionPreferences.stable")}
              </button>
              <button type="button" className={loaderVersionMode === "latest" ? "selected" : ""} onClick={() => chooseLoaderVersion("latest")} disabled={loaderVersionsLoading || loaderVersions.length === 0} aria-pressed={loaderVersionMode === "latest"}>
                {loaderVersionMode === "latest" ? <Check size={15} /> : null} {t("createDialog.versionPreferences.latest")}
              </button>
              <button type="button" className={loaderVersionMode === "other" ? "selected" : ""} onClick={() => setLoaderVersionMode("other")} disabled={loaderVersionsLoading || loaderVersions.length === 0} aria-pressed={loaderVersionMode === "other"}>
                {loaderVersionMode === "other" ? <Check size={15} /> : null} {t("createDialog.versionPreferences.other")}
              </button>
            </div>
            {loaderVersionMode === "other" ? <AnchoredSelect className="create-other-version" ariaLabel={t("createDialog.fields.loaderVersionFor", { loader: getLoaderName(loader) })} value={loaderVersion} onValueChange={setLoaderVersion} disabled={loaderVersionsLoading || loaderVersions.length === 0} placeholder={loaderVersionsLoading ? t("createDialog.loadingCompatibleVersions") : t("createDialog.noCompatibleVersions")} options={loaderVersions.map((loaderInfo) => ({ value: loaderInfo.version, label: `${loaderInfo.version}${loaderInfo.stable ? ` · ${t("createDialog.versionPreferences.stable")}` : ` · ${t("createDialog.versionPreferences.beta")}`}` }))} /> : <span className="create-selected-loader-version">{loaderVersionsLoading ? t("createDialog.loadingCompatibleVersions") : loaderVersion || (loaderVersions.length === 0 ? t("createDialog.noCompatibleVersions") : "")}</span>}
          </div> : null}
          <div className="memory-fields">
            <label><span>{t("createDialog.fields.minimumRam")}</span><input type="number" min="512" step="256" value={memoryMin} onChange={(event) => setMemoryMin(Number(event.target.value))} required /></label>
            <label><span>{t("createDialog.fields.maximumRam")}</span><input type="number" min="512" step="256" max={systemMemory ? Math.floor(systemMemory.totalBytes / (1024 * 1024)) : undefined} value={memoryMax} onChange={(event) => setMemoryMax(Number(event.target.value))} required /></label>
          </div>
          <p className="instance-form-note">{systemMemory ? t("createDialog.systemMemory", { total: formatMemory(systemMemory.totalBytes / (1024 ** 3)), recommended: formatMemory(systemMemory.recommendedMaxMb / 1024) }) : t("createDialog.readingSystemMemory")}</p>
          <label className="create-field">
            <span>{t("createDialog.fields.gameDirectory")}</span>
            <div className="create-directory-row">
              <input value={gameDirectory} onChange={(event) => setGameDirectory(event.target.value)} placeholder={t("createDialog.fields.gameDirectoryPlaceholder")} />
              <button type="button" className="create-icon-action" onClick={() => void browseGameDirectory()}>{t("createDialog.actions.browse")}</button>
            </div>
            <small className="create-default-directory">{t("createDialog.defaultDirectory", { directory: defaultGameDirectory ?? t("createDialog.fableManagedStorage") })}</small>
          </label>
          <label className="snapshot-option"><input type="checkbox" checked={includeSnapshots} onChange={() => setIncludeSnapshots((current) => !current)} /><span>{t("createDialog.actions.includeSnapshots")}</span></label>
        </div> : null}

        {error ? <div className="instance-form-error create-instance-retry-row" role="alert">
          <span>{renderMessage(error)}</span>
          {error.key === "createDialog.errors.retrieveVersions" ? <Button type="button" className="create-instance-retry" variant="secondary" icon={<RefreshCw size={14} />} onClick={retryMinecraftMetadata} disabled={isRetryingMetadata}>
            {t("createDialog.actions.retry")}
          </Button> : null}
        </div> : null}
        <div className="modal-actions create-instance-footer">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>{t("createDialog.actions.cancel")}</Button>
          <Button type="submit" icon={<Plus size={17} />} disabled={!canCreate}>{saving ? t("createDialog.actions.creating") : t("createDialog.actions.createInstance")}</Button>
        </div>
      </form>
    </Modal>
    {iconLibraryPresence.isPresent ? createPortal(
      <Modal isOpen={isOpen && iconLibraryOpen} title={t("createDialog.iconLibrary.title")} onClose={closeIconLibrary} className="instance-icon-library">
        <div className="instance-icon-library-content">
          <label className="instance-icon-search">
            <Search size={16} aria-hidden="true" />
            <input autoFocus value={iconLibrarySearch} onChange={(event) => setIconLibrarySearch(event.target.value)} placeholder={t("createDialog.iconLibrary.search")} aria-label={t("createDialog.iconLibrary.search")} />
          </label>
          <div className="instance-icon-grid" role="group" aria-label={t("createDialog.iconLibrary.builtInIcons")}>
            {filteredBuiltinIcons.map((asset) => {
              const selected = iconLibrarySelection === asset.fileName;
              const label = getInstanceIconLabel(asset.fileName);
              return <button key={asset.fileName} type="button" className={`instance-icon-tile ${selected ? "selected" : ""}`.trim()} aria-label={label} aria-pressed={selected} title={label} onClick={() => { setIconLibrarySelection(asset.fileName); setIcon(`${BUILTIN_INSTANCE_ICON_PREFIX}${asset.fileName}`); }}>
                <img src={asset.url} alt="" draggable={false} />
                {selected ? <span className="instance-icon-selected-mark"><Check size={14} aria-hidden="true" /></span> : null}
              </button>;
            })}
            {filteredBuiltinIcons.length === 0 ? <p className="instance-icon-empty">{t("createDialog.iconLibrary.noMatchingIcons")}</p> : null}
          </div>
          <div className="instance-icon-library-actions">
            <Button type="button" variant="secondary" onClick={closeIconLibrary}>{t("createDialog.actions.cancel")}</Button>
            <Button type="button" icon={<Check size={16} />} onClick={chooseBuiltinIcon} disabled={!iconLibrarySelection}>{t("createDialog.actions.choose")}</Button>
          </div>
        </div>
      </Modal>,
      document.body,
    ) : null}
    </>
  );
}

interface InstanceActionsDialogProps {
  instance: Instance | null;
  initialMode: "settings" | "rename" | "delete" | "duplicate";
  onClose: () => void;
  onRename: (id: string, name: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onDuplicate: (id: string, name: string, icon: string | null, copyContent: boolean, copyWorlds: boolean) => Promise<void>;
  onUpdate: (id: string, settings: Pick<Instance, "javaPath" | "memoryMin" | "memoryMax" | "gameDirectory" | "jvmArgs">) => Promise<void>;
}

export function InstanceActionsDialog({ instance, initialMode, onClose, onRename, onDelete, onDuplicate, onUpdate }: InstanceActionsDialogProps) {
  const { t, i18n } = useTranslation("instances");
  const [mode, setMode] = useState<"rename" | "delete" | "settings" | "duplicate">(initialMode);
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("");
  const [copyContent, setCopyContent] = useState(true);
  const [copyWorlds, setCopyWorlds] = useState(true);
  const [javaRuntimes, setJavaRuntimes] = useState<JavaRuntime[]>([]);
  const [systemMemory, setSystemMemory] = useState<SystemMemory | null>(null);
  const [javaPath, setJavaPath] = useState("");
  const [memoryMin, setMemoryMin] = useState(1024);
  const [memoryMax, setMemoryMax] = useState(4096);
  const [gameDirectory, setGameDirectory] = useState("");
  const [jvmArgs, setJvmArgs] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<LocalizedDialogMessage | null>(null);
  const formatMemory = (value: number) => new Intl.NumberFormat(i18n.language, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value);

  useEffect(() => {
    setMode(initialMode);
    setName(instance?.name ?? "");
    setIcon(instance?.icon ?? "");
    setJavaPath(instance?.javaPath ?? "");
    setMemoryMin(instance?.memoryMin ?? 1024);
    setMemoryMax(instance?.memoryMax ?? 4096);
    setGameDirectory(instance?.gameDirectory ?? "");
    setJvmArgs(instance?.jvmArgs.join("\n") ?? "");
    setError(null);
  }, [instance, initialMode]);

  useEffect(() => {
    if (!instance || mode !== "settings" || !isTauri()) return;
    let current = true;
    Promise.all([invoke<JavaRuntime[]>("get_java_runtimes"), invoke<SystemMemory>("get_system_memory")])
      .then(([runtimes, memory]) => {
        if (!current) return;
        setJavaRuntimes(runtimes);
        setSystemMemory(memory);
      })
      .catch((reason: unknown) => {
        if (current) {
          console.error("Unable to load instance Java and memory settings.", reason);
          setError({ key: "actionsDialog.errors.loadSettings" });
        }
      });
    return () => { current = false; };
  }, [instance, mode]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!instance) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "rename") await onRename(instance.id, name);
      if (mode === "delete") await onDelete(instance.id);
      if (mode === "duplicate") await onDuplicate(instance.id, name, icon || null, copyContent, copyWorlds);
      if (mode === "settings") {
        await onUpdate(instance.id, {
          javaPath: javaPath || null,
          memoryMin,
          memoryMax,
          gameDirectory,
          jvmArgs: jvmArgs.split(/\r?\n/).map((argument) => argument.trim()).filter(Boolean),
        });
      }
      onClose();
    } catch (reason) {
      console.error(`Unable to ${mode} the instance.`, reason);
      setError({ key: `actionsDialog.errors.${mode}Failed` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={instance !== null} title={t(`actionsDialog.title.${mode}`)} onClose={onClose}>
        <form className="instance-form" onSubmit={submit}>
          {mode === "rename" ? (
            <label>
              <span>{t("actionsDialog.fields.instanceName")}</span>
              <input value={name} onChange={(event) => setName(event.target.value)} maxLength={64} required autoFocus />
            </label>
          ) : mode === "duplicate" ? (
            <>
              <label><span>{t("actionsDialog.fields.newInstanceName")}</span><input value={name} onChange={(event) => setName(event.target.value)} maxLength={64} required autoFocus /></label>
              <label><span>{t("actionsDialog.fields.iconPathOrUrl")}</span><input value={icon} onChange={(event) => setIcon(event.target.value)} maxLength={2048} placeholder={t("actionsDialog.fields.keepOriginalIcon")} /></label>
              <label className="snapshot-option"><input type="checkbox" checked={copyContent} onChange={(event) => setCopyContent(event.target.checked)} /><span>{t("actionsDialog.fields.copyContent")}</span></label>
              <label className="snapshot-option"><input type="checkbox" checked={copyWorlds} onChange={(event) => setCopyWorlds(event.target.checked)} /><span>{t("actionsDialog.fields.copyWorlds")}</span></label>
              <p className="instance-form-note">{t("actionsDialog.duplicateNote")}</p>
            </>
          ) : mode === "settings" ? (
            <>
              <p className="instance-form-note">{t("actionsDialog.instanceVersion", { version: instance?.minecraftVersion, loader: t("createDialog.loaderNames.vanilla") })}</p>
              <label>
                <span>{t("actionsDialog.fields.javaRuntime")}</span>
                <AnchoredSelect ariaLabel={t("actionsDialog.fields.javaRuntime")} value={javaPath} onValueChange={setJavaPath} options={[
                  { value: "", label: t("actionsDialog.javaRuntime.automatic") },
                  ...(javaPath && !javaRuntimes.some((runtime) => runtime.path === javaPath) ? [{ value: javaPath, label: t("actionsDialog.javaRuntime.unavailable", { path: javaPath }) }] : []),
                  ...javaRuntimes.map((runtime) => ({ value: runtime.path, label: t("actionsDialog.javaRuntime.version", { major: runtime.majorVersion, vendor: runtime.vendor }) })),
                ]} />
              </label>
              <div className="memory-fields">
                <label><span>{t("createDialog.fields.minimumRam")}</span><input type="number" min="512" step="256" value={memoryMin} onChange={(event) => setMemoryMin(Number(event.target.value))} required /></label>
                <label><span>{t("createDialog.fields.maximumRam")}</span><input type="number" min="512" step="256" value={memoryMax} onChange={(event) => setMemoryMax(Number(event.target.value))} required /></label>
              </div>
              <p className="instance-form-note">
                {systemMemory ? t("createDialog.systemMemory", { total: formatMemory(systemMemory.totalBytes / (1024 ** 3)), recommended: formatMemory(systemMemory.recommendedMaxMb / 1024) }) : t("createDialog.readingSystemMemory")}
              </p>
              <label><span>{t("actionsDialog.fields.gameDirectory")}</span><input value={gameDirectory} onChange={(event) => setGameDirectory(event.target.value)} required /></label>
              <label><span>{t("actionsDialog.fields.jvmArguments")}</span><textarea rows={3} value={jvmArgs} onChange={(event) => setJvmArgs(event.target.value)} /></label>
            </>
          ) : <p>{t("actionsDialog.deleteConfirmation", { name: instance?.name })}</p>}
          {error ? <p className="instance-form-error" role="alert">{t(error.key, error.values ?? {})}</p> : null}
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>{t("createDialog.actions.cancel")}</Button>
            <Button type="submit" variant={mode === "delete" ? "danger" : "primary"} disabled={busy}>
              {busy ? t("actionsDialog.actions.working") : t(`actionsDialog.actions.${mode}`)}
            </Button>
          </div>
        </form>
    </Modal>
  );
}
