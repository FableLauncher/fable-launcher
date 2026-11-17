// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Box, Check, ChevronDown, ChevronRight, Plus, RefreshCw, Search, Upload } from "lucide-react";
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

async function prepareIcon(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Unable to process the selected icon.");
    for (const size of [128, 96, 64, 48, 32]) {
      canvas.width = size;
      canvas.height = size;
      context.clearRect(0, 0, size, size);
      const rect = getContainedIconRect(image.naturalWidth, image.naturalHeight, size);
      if (!rect) throw new Error("Unable to read the selected icon dimensions.");
      context.drawImage(image, rect.x, rect.y, rect.width, rect.height);
      const result = canvas.toDataURL("image/jpeg", 0.68);
      if (result.length <= 2048) return result;
    }
    throw new Error("Choose a simpler image that can fit in an instance icon.");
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
  const [javaResolutionStatus, setJavaResolutionStatus] = useState<"idle" | "checking" | "installing" | "ready" | "failed">("idle");
  const [javaResolutionError, setJavaResolutionError] = useState("");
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
  const [error, setError] = useState("");
  const [metadataRefresh, setMetadataRefresh] = useState(0);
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
  const versionQuery = gameVersionSearch.trim().toLowerCase();
  const selectableVersions = versions;
  const filteredVersions = selectableVersions.filter((item) => !versionQuery || item.id.toLowerCase().includes(versionQuery));
  const iconSearchQuery = iconLibrarySearch.trim().toLowerCase();
  const filteredBuiltinIcons = builtinInstanceIcons.filter((asset) => !iconSearchQuery || asset.fileName.toLowerCase().includes(iconSearchQuery) || getInstanceIconLabel(asset.fileName).toLowerCase().includes(iconSearchQuery));
  const selectedVersionLabel = selectableVersions.find((item) => item.id === version)?.id
    ?? (loadingVersions ? "Loading versions..." : "Choose a version");

  useEffect(() => {
    if (!isOpen) {
      nameEditedRef.current = false;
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
      event.stopPropagation();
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
    if (!isTauri()) {
      setLoadingVersions(false);
      setError("Instance management is only available in the Fable desktop app.");
      return;
    }
    let current = true;
    setLoadingVersions(true);
    setVersions([]);
    setVersion("");
    setError("");
    Promise.all([
      invoke<MinecraftVersion[]>("get_loader_minecraft_versions", { loader, includeSnapshots, refresh: metadataRefresh > 0 }),
      invoke<SystemMemory>("get_system_memory"),
      invoke<LauncherConfig>("get_launcher_config"),
    ])
      .then(([availableVersions, memory, config]) => {
        if (!current) return;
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
        if (current) setError(typeof reason === "string" ? reason : "Unable to retrieve Minecraft version information.");
      })
      .finally(() => {
        if (current) setLoadingVersions(false);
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
    setError("");
    invoke<LoaderVersion[]>("get_loader_versions", { minecraftVersion: version, loader, refresh: metadataRefresh > 0 })
      .then((available) => {
        if (!active) return;
        setLoaderVersions(available);
        setLoaderVersion(available[0]?.version ?? "");
        setLoaderVersionMode("latest");
        if (available.length === 0) setError(`No compatible ${loader} versions are available for Minecraft ${version}.`);
      })
      .catch((reason: unknown) => {
        if (active) setError(typeof reason === "string" ? reason : `Unable to retrieve ${loader} versions.`);
      })
      .finally(() => { if (active) setLoaderVersionsLoading(false); });
    return () => { active = false; };
  }, [isOpen, version, loader, metadataRefresh]);

  useEffect(() => {
    if (!isOpen || !version || !isTauri()) return;
    let current = true;
    setRequiredJavaMajor(null);
    setJavaRequirementVersion("");
    setJavaResolutionStatus("idle");
    setJavaResolutionError("");
    invoke<MinecraftVersionDetails>("get_minecraft_version", { versionId: version })
      .then((details) => {
        if (!current) return;
        setRequiredJavaMajor(details.requiredJavaMajor);
        setJavaRequirementVersion(version);
        setJavaResolutionStatus("idle");
        if (details.requiredJavaMajor === null) {
          setJavaResolutionError(`Minecraft ${version} metadata did not specify a Java requirement.`);
          setJavaResolutionStatus("failed");
        }
      })
      .catch((reason: unknown) => {
        if (current) setError(typeof reason === "string" ? reason : "Unable to verify Java compatibility for this version.");
      });
    return () => { current = false; };
  }, [isOpen, version]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nameValidationError = validateInstanceName(name);
    const duplicateName = instances.some((instance) =>
      instance.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase());
    if (nameValidationError || duplicateName) {
      setNameTouched(true);
      setError(duplicateName
        ? "An instance with this name already exists. Choose a different name."
        : nameValidationError ?? "Choose a valid instance name.");
      return;
    }
    setSaving(true);
    setError("");
    setJavaResolutionError("");
    let resolvingJava = false;
    try {
      if (requiredJavaMajor === null || javaRequirementVersion !== version) {
        throw new Error("Minecraft Java compatibility is still being checked. Try again in a moment.");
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
          throw new Error(`Java Manager returned an incompatible runtime for Java ${requiredJavaMajor}.`);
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
      const message = typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "Unable to create the Minecraft instance.";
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
    setError("");
    try {
      setIcon(await prepareIcon(file));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to use this image as an instance icon.");
    } finally {
      setIconUploading(false);
    }
  };

  const browseGameDirectory = async () => {
    if (!isTauri()) {
      setError("Game directory browsing is available in the Fable desktop app.");
      return;
    }
    try {
      const selected = await open({ directory: true, multiple: false, title: "Choose game directory" });
      if (typeof selected === "string") setGameDirectory(selected);
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Unable to choose a game directory.");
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
  const nameValidationError = validateInstanceName(name);
  const duplicateName = instances.some((instance) =>
    instance.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase());
  const visibleNameError = nameValidationError
    ?? (duplicateName ? "An instance with this name already exists. Choose a different name." : null);
  const canCreate = !saving && !loadingVersions && !loaderVersionsLoading && Boolean(version)
    && !visibleNameError && memoryIsValid && requiredJavaMajor !== null && javaRequirementVersion === version
    && (loader === "vanilla" || Boolean(loaderVersion && loaderVersions.length > 0));

  return (
    <>
    <Modal isOpen={isOpen} title="New Instance" onClose={onClose} className="create-instance-modal">
      <form className="instance-form create-instance-form" onSubmit={handleSubmit}>
        <div className="create-instance-main">
          <div className="create-icon-column">
            <button ref={iconPreviewButtonRef} type="button" className="create-icon-preview" aria-label="Choose instance icon" onClick={openIconLibrary}>
              <InstanceIconImage icon={icon} className={icon.startsWith(BUILTIN_INSTANCE_ICON_PREFIX) ? "instance-icon-built-in" : undefined} fallback={<Box size={52} strokeWidth={1.3} aria-hidden="true" />} onImageError={() => { if (icon.startsWith(BUILTIN_INSTANCE_ICON_PREFIX)) setIcon((current) => current === icon ? "" : current); }} />
            </button>
            <div className="create-icon-actions">
              <button type="button" className="create-icon-action" onClick={() => iconInputRef.current?.click()} disabled={iconUploading || saving}>
                <Upload size={15} /> {iconUploading ? "Preparing..." : "Upload Icon"}
              </button>
              <input ref={iconInputRef} className="create-icon-file" type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => void uploadIcon(event)} />
              <button type="button" className="create-icon-action" onClick={randomizeBuiltinIcon} disabled={saving || builtinInstanceIcons.length === 0}><RefreshCw size={15} /> Randomize</button>
            </div>
          </div>
          <div className="create-instance-primary-fields">
            <label className="create-field">
              <span>Instance name</span>
              <input
                type="text"
                value={name}
                onChange={(event) => {
                  nameEditedRef.current = true;
                  setName(event.target.value);
                  setNameTouched(true);
                  setError("");
                }}
                onBlur={() => setNameTouched(true)}
                placeholder={loadingVersions ? "Loading version..." : "Select a Minecraft version"}
                aria-invalid={Boolean(visibleNameError)}
                aria-describedby={nameTouched && visibleNameError ? "create-instance-name-error" : undefined}
                required
              />
              {nameTouched && visibleNameError ? <small id="create-instance-name-error" className="instance-form-error" role="alert">{visibleNameError}</small> : null}
            </label>
            <label className="create-field">
              <span>Minecraft version</span>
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
              <span>Mod loader</span>
              <div className="create-loader-options" role="group" aria-label="Mod loader">
                {loaderOptions.map((option) => (
                  <button key={option} type="button" className={`create-loader-option ${loader === option ? "selected" : ""}`.trim()} aria-pressed={loader === option} onClick={() => { setLoader(option); setVersion(""); setLoaderVersion(""); }} disabled={loadingVersions}>
                    {loader === option ? <Check size={15} aria-hidden="true" /> : null}
                    <span>{option === "neoforge" ? "NeoForge" : option[0].toUpperCase() + option.slice(1)}</span>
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
          ariaLabel="Minecraft versions"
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
                placeholder="Search versions"
                aria-label="Search Minecraft versions"
              />
            </label>
            <div id={gameVersionListboxId} className="create-version-list" role="listbox" aria-label="Minecraft versions">
              {loadingVersions ? <p className="create-version-empty">Loading compatible versions...</p> : filteredVersions.length > 0 ? filteredVersions.map((item) => (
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
                  <span>{item.id}<small>{item.versionType === "release" ? "Release" : "Snapshot"}</small></span>
                  {item.id === version ? <Check size={17} aria-hidden="true" /> : null}
                </button>
              )) : <p className="create-version-empty">No matching versions.</p>}
            </div>
            <button type="button" className="create-version-all" disabled={loadingVersions} onClick={() => setIncludeSnapshots((current) => !current)}>
              {includeSnapshots ? "Show release versions" : "Show all versions"}
            </button>
        </AnchoredPopover>

        {requiredJavaMajor !== null ? <p className={`create-java-status ${javaResolutionStatus}`} role="status">
          Java {requiredJavaMajor} — {javaResolutionStatus === "ready" ? "Ready" : javaResolutionStatus === "installing" ? "Installing..." : javaResolutionStatus === "failed" ? "Installation failed" : javaResolutionStatus === "checking" ? "Checking..." : "Checking when you create"}
        </p> : <p className="create-java-status checking" role="status">Checking Minecraft Java requirement...</p>}
        {javaResolutionError ? <p className="instance-form-error" role="alert">{javaResolutionError}</p> : null}

        <button type="button" className="create-instance-more-options" aria-expanded={moreOptionsOpen} onClick={() => setMoreOptionsOpen((open) => !open)}>
          {moreOptionsOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          More Options
        </button>
        {moreOptionsPresence.isPresent ? <div
          className="create-instance-advanced-options fable-motion-presence fable-motion-expandable"
          data-motion-phase={moreOptionsPresence.phase}
          aria-hidden={moreOptionsPresence.isInert || undefined}
          inert={moreOptionsPresence.isInert}
        >
          {loader !== "vanilla" ? <div className="create-field">
            <span>Loader version</span>
            <div className="create-loader-version-options" role="group" aria-label="Loader version preference">
              <button type="button" className={loaderVersionMode === "stable" ? "selected" : ""} onClick={() => chooseLoaderVersion("stable")} disabled={loaderVersionsLoading || !loaderVersions.some((candidate) => candidate.stable)} aria-pressed={loaderVersionMode === "stable"}>
                {loaderVersionMode === "stable" ? <Check size={15} /> : null} Stable
              </button>
              <button type="button" className={loaderVersionMode === "latest" ? "selected" : ""} onClick={() => chooseLoaderVersion("latest")} disabled={loaderVersionsLoading || loaderVersions.length === 0} aria-pressed={loaderVersionMode === "latest"}>
                {loaderVersionMode === "latest" ? <Check size={15} /> : null} Latest
              </button>
              <button type="button" className={loaderVersionMode === "other" ? "selected" : ""} onClick={() => setLoaderVersionMode("other")} disabled={loaderVersionsLoading || loaderVersions.length === 0} aria-pressed={loaderVersionMode === "other"}>
                {loaderVersionMode === "other" ? <Check size={15} /> : null} Other
              </button>
            </div>
            {loaderVersionMode === "other" ? <AnchoredSelect className="create-other-version" ariaLabel={`${loader} version`} value={loaderVersion} onValueChange={setLoaderVersion} disabled={loaderVersionsLoading || loaderVersions.length === 0} placeholder={loaderVersionsLoading ? "Loading compatible versions…" : "No compatible versions"} options={loaderVersions.map((loaderInfo) => ({ value: loaderInfo.version, label: `${loaderInfo.version}${loaderInfo.stable ? " · Stable" : " · Beta"}` }))} /> : <span className="create-selected-loader-version">{loaderVersionsLoading ? "Loading compatible versions..." : loaderVersion || (loaderVersions.length === 0 ? "No compatible versions" : "")}</span>}
          </div> : null}
          <div className="memory-fields">
            <label><span>Minimum RAM (MB)</span><input type="number" min="512" step="256" value={memoryMin} onChange={(event) => setMemoryMin(Number(event.target.value))} required /></label>
            <label><span>Maximum RAM (MB)</span><input type="number" min="512" step="256" max={systemMemory ? Math.floor(systemMemory.totalBytes / (1024 * 1024)) : undefined} value={memoryMax} onChange={(event) => setMemoryMax(Number(event.target.value))} required /></label>
          </div>
          <p className="instance-form-note">{systemMemory ? `System memory: ${(systemMemory.totalBytes / (1024 ** 3)).toFixed(1)} GB · Recommended maximum: ${(systemMemory.recommendedMaxMb / 1024).toFixed(1)} GB` : "Reading system memory..."}</p>
          <label className="create-field">
            <span>Game directory</span>
            <div className="create-directory-row">
              <input value={gameDirectory} onChange={(event) => setGameDirectory(event.target.value)} placeholder="Fable default (unique folder per instance)" />
              <button type="button" className="create-icon-action" onClick={() => void browseGameDirectory()}>Browse</button>
            </div>
            <small className="create-default-directory">Default: {defaultGameDirectory ?? "Fable-managed instance storage"} · unique folder per instance</small>
          </label>
          <label className="snapshot-option"><input type="checkbox" checked={includeSnapshots} onChange={() => setIncludeSnapshots((current) => !current)} /><span>Include snapshots and historical versions</span></label>
        </div> : null}

        {error ? <p className="instance-form-error" role="alert">{error} <button type="button" onClick={() => { setError(""); setMetadataRefresh((value) => value + 1); }}>Retry</button></p> : null}
        <div className="modal-actions create-instance-footer">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" icon={<Plus size={17} />} disabled={!canCreate}>{saving ? "Creating..." : "Create Instance"}</Button>
        </div>
      </form>
    </Modal>
    {iconLibraryPresence.isPresent ? createPortal(
      <Modal isOpen={isOpen && iconLibraryOpen} title="Choose Instance Icon" onClose={closeIconLibrary} className="instance-icon-library">
        <div className="instance-icon-library-content">
          <label className="instance-icon-search">
            <Search size={16} aria-hidden="true" />
            <input autoFocus value={iconLibrarySearch} onChange={(event) => setIconLibrarySearch(event.target.value)} placeholder="Search icons..." aria-label="Search instance icons" />
          </label>
          <div className="instance-icon-grid" role="group" aria-label="Built-in instance icons">
            {filteredBuiltinIcons.map((asset) => {
              const selected = iconLibrarySelection === asset.fileName;
              const label = getInstanceIconLabel(asset.fileName);
              return <button key={asset.fileName} type="button" className={`instance-icon-tile ${selected ? "selected" : ""}`.trim()} aria-label={label} aria-pressed={selected} title={label} onClick={() => { setIconLibrarySelection(asset.fileName); setIcon(`${BUILTIN_INSTANCE_ICON_PREFIX}${asset.fileName}`); }}>
                <img src={asset.url} alt="" draggable={false} />
                {selected ? <span className="instance-icon-selected-mark"><Check size={14} aria-hidden="true" /></span> : null}
              </button>;
            })}
            {filteredBuiltinIcons.length === 0 ? <p className="instance-icon-empty">No matching icons.</p> : null}
          </div>
          <div className="instance-icon-library-actions">
            <Button type="button" variant="secondary" onClick={closeIconLibrary}>Cancel</Button>
            <Button type="button" icon={<Check size={16} />} onClick={chooseBuiltinIcon} disabled={!iconLibrarySelection}>Choose</Button>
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
  const [error, setError] = useState("");

  useEffect(() => {
    setMode(initialMode);
    setName(instance?.name ?? "");
    setIcon(instance?.icon ?? "");
    setJavaPath(instance?.javaPath ?? "");
    setMemoryMin(instance?.memoryMin ?? 1024);
    setMemoryMax(instance?.memoryMax ?? 4096);
    setGameDirectory(instance?.gameDirectory ?? "");
    setJvmArgs(instance?.jvmArgs.join("\n") ?? "");
    setError("");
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
        if (current) setError(typeof reason === "string" ? reason : "Unable to load Java and memory settings.");
      });
    return () => { current = false; };
  }, [instance, mode]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!instance) return;
    setBusy(true);
    setError("");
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
      setError(typeof reason === "string" ? reason : `Unable to ${mode} the instance.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={instance !== null} title={mode === "rename" ? "Rename Instance" : mode === "delete" ? "Delete Instance" : mode === "duplicate" ? "Duplicate Instance" : "Instance Settings"} onClose={onClose}>
        <form className="instance-form" onSubmit={submit}>
          {mode === "rename" ? (
            <label>
              <span>Instance name</span>
              <input value={name} onChange={(event) => setName(event.target.value)} maxLength={64} required autoFocus />
            </label>
          ) : mode === "duplicate" ? (
            <>
              <label><span>New instance name</span><input value={name} onChange={(event) => setName(event.target.value)} maxLength={64} required autoFocus /></label>
              <label><span>Icon path or URL</span><input value={icon} onChange={(event) => setIcon(event.target.value)} maxLength={2048} placeholder="Keep original icon" /></label>
              <label className="snapshot-option"><input type="checkbox" checked={copyContent} onChange={(event) => setCopyContent(event.target.checked)} /><span>Copy installed content and configuration</span></label>
              <label className="snapshot-option"><input type="checkbox" checked={copyWorlds} onChange={(event) => setCopyWorlds(event.target.checked)} /><span>Copy worlds</span></label>
              <p className="instance-form-note">A new ID and isolated game directory will be created. Runtime caches are not copied.</p>
            </>
          ) : mode === "settings" ? (
            <>
              <p className="instance-form-note">Minecraft {instance?.minecraftVersion} · Vanilla</p>
              <label>
                <span>Java runtime</span>
                <AnchoredSelect ariaLabel="Java runtime" value={javaPath} onValueChange={setJavaPath} options={[
                  { value: "", label: "Automatic selection" },
                  ...(javaPath && !javaRuntimes.some((runtime) => runtime.path === javaPath) ? [{ value: javaPath, label: `Unavailable · ${javaPath}` }] : []),
                  ...javaRuntimes.map((runtime) => ({ value: runtime.path, label: `Java ${runtime.majorVersion} · ${runtime.vendor}` })),
                ]} />
              </label>
              <div className="memory-fields">
                <label><span>Minimum RAM (MB)</span><input type="number" min="512" step="256" value={memoryMin} onChange={(event) => setMemoryMin(Number(event.target.value))} required /></label>
                <label><span>Maximum RAM (MB)</span><input type="number" min="512" step="256" value={memoryMax} onChange={(event) => setMemoryMax(Number(event.target.value))} required /></label>
              </div>
              <p className="instance-form-note">
                {systemMemory ? `System memory: ${(systemMemory.totalBytes / (1024 ** 3)).toFixed(1)} GB · Recommended maximum: ${(systemMemory.recommendedMaxMb / 1024).toFixed(1)} GB` : "Reading system memory..."}
              </p>
              <label><span>Game directory</span><input value={gameDirectory} onChange={(event) => setGameDirectory(event.target.value)} required /></label>
              <label><span>JVM arguments, one per line</span><textarea rows={3} value={jvmArgs} onChange={(event) => setJvmArgs(event.target.value)} /></label>
            </>
          ) : <p>Delete “{instance?.name}”? This will remove the instance and its local files.</p>}
          {error ? <p className="instance-form-error" role="alert">{error}</p> : null}
          <div className="modal-actions">
            <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button type="submit" variant={mode === "delete" ? "danger" : "primary"} disabled={busy}>
              {busy ? "Working..." : mode === "delete" ? "Delete Instance" : mode === "settings" ? "Save Settings" : mode === "duplicate" ? "Duplicate Instance" : "Save Name"}
            </Button>
          </div>
        </form>
    </Modal>
  );
}
