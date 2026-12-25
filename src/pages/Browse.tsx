// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Check, Download, ExternalLink, Grid3X3, List, Search, UserRound } from "lucide-react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { PageContainer } from "../components/layout/PageContainer";
import { browseCategories } from "../data/browse";
import { formatCompactCount } from "../features/content/format";
import { contentProviders } from "../features/content/providers";
import { compatibleVersionForInstance, type InstallableContentType } from "../features/content/compatibility";
import { browseCategoryToProjectType, ContentProjectSearchController, emptyContentProjectSearchState, getSearchResultsHeadingKey, installedProjectInstances, MIN_CONTENT_SEARCH_LENGTH, type ContentProjectSearchState } from "../features/content/search";
import { sortLatestUpdatedProjects } from "../features/content/latestUpdated";
import { transitionView } from "../features/motion/viewTransitions.ts";
import { ProjectDetails } from "../components/content/ProjectDetails";
import { ContentProviderSelect } from "../components/content/ContentProviderSelect";
import { InstanceIconImage } from "../components/instances/InstanceIconImage";
import { Modal } from "../components/ui/Modal";
import { AnchoredCombobox } from "../components/ui/AnchoredCombobox";
import { AnchoredSelect } from "../components/ui/AnchoredSelect";
import type { InstallationQueueJob, InstallationQueueStatus } from "../features/content/installationQueue";
import type { ContentCategory, ContentProject, ContentProviderId, ContentVersion } from "../features/content/types";
import type { Instance, InstanceFileEntry, MinecraftVersion } from "../types/instance";

interface BrowseProps {
  instances: Instance[];
  instanceContext: Instance | null;
  initialCategory: (typeof browseCategories)[number];
  onCategoryChange: (category: (typeof browseCategories)[number]) => void;
  onExitInstanceContext: () => void;
  onInstallFailed: (instance: Instance | null, project: ContentProject) => void;
  onCreateInstance: () => void;
  initialProject: ContentProject | null;
  onInitialProjectClose: () => void;
  onCreateModpackInstance: (project: ContentProject, versionId: string) => Promise<Instance>;
  onInstallModpack: (project: ContentProject) => void;
  onInstallContent: (instanceId: string, project: ContentProject, versionId: string | null, worldName: string | null) => string;
  installationJobs: InstallationQueueJob[];
  initialSessionState?: BrowseSessionState;
  onSessionStateChange?: (state: BrowseSessionState) => void;
}

export interface BrowseSessionState {
  category: (typeof browseCategories)[number];
  providerId: ContentProviderId;
  searchValue: string;
  gameVersion: string;
  loader: string;
  projectCategory: string;
  environment: "any" | "client" | "server" | "both";
  sort: "relevance" | "downloads" | "followers" | "updated" | "created";
  activeProject: ContentProject | null;
  view: "grid" | "list";
  canHibernate: boolean;
}

interface CompatibleInstance {
  instance: Instance;
  version: ContentVersion;
}

interface BrowseLocalizedMessage {
  key: string;
  values?: Record<string, string | number>;
}

function contentInstallKey(instanceId: string, providerId: ContentProviderId, projectId: string) {
  return `${instanceId}:${providerId}:${projectId}`;
}

const browseCategoryKeys: Record<(typeof browseCategories)[number], string> = {
  Modpacks: "modpacks",
  Mods: "mods",
  "Resource Packs": "resourcePacks",
  Shaders: "shaders",
  "Data Packs": "dataPacks",
  Worlds: "worlds",
};

const BROWSE_LAYOUT_STORAGE_KEY = "fable-browse-layout";

function readBrowseLayoutPreference(): "list" | "grid" {
  try {
    return window.localStorage.getItem(BROWSE_LAYOUT_STORAGE_KEY) === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

function installationStatusKey(status: InstallationQueueStatus) {
  switch (status) {
    case "Queued": return "queued";
    case "Resolving dependencies": return "resolving";
    case "Downloading": return "downloading";
    case "Installing": return "installing";
    case "Completed": return "installed";
    case "Failed":
    case "Cancelled": return "retry";
  }
}

export function Browse({ instances, instanceContext, initialCategory, onCategoryChange, onExitInstanceContext, onInstallFailed, onCreateModpackInstance, onInstallModpack, onInstallContent, installationJobs, initialProject, onInitialProjectClose, initialSessionState, onSessionStateChange }: BrowseProps) {
  const { t, i18n } = useTranslation("content");
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const startingCategory = initialSessionState?.category ?? initialCategory;
  const initialVisibleCategory = instanceContext && startingCategory === "Modpacks" ? "Mods" : startingCategory;
  const [category, setCategory] = useState<(typeof browseCategories)[number]>(initialVisibleCategory);

  useEffect(() => {
    setCategory(instanceContext && initialCategory === "Modpacks" ? "Mods" : initialCategory);
  }, [initialCategory, instanceContext?.id]);
  useEffect(() => {
    if (initialProject) setActiveProject(initialProject);
  }, [initialProject]);
  const [providerId, setProviderId] = useState<ContentProviderId>(initialSessionState?.providerId ?? "modrinth");
  const [searchValue, setSearchValue] = useState(initialSessionState?.searchValue ?? "");
  const [minecraftVersions, setMinecraftVersions] = useState<string[]>([]);
  const [gameVersion, setGameVersion] = useState(initialSessionState?.gameVersion ?? "");
  const [loader, setLoader] = useState(initialSessionState?.loader ?? "Any");
  const [projectCategory, setProjectCategory] = useState(initialSessionState?.projectCategory ?? "");
  const [environment, setEnvironment] = useState<"any" | "client" | "server" | "both">(initialSessionState?.environment ?? "any");
  const [sort, setSort] = useState<"relevance" | "downloads" | "followers" | "updated" | "created">(initialSessionState?.sort ?? "downloads");
  const [searchState, setSearchState] = useState<ContentProjectSearchState>(emptyContentProjectSearchState);
  const [latestUpdatedProjects, setLatestUpdatedProjects] = useState<ContentProject[]>([]);
  const [latestUpdatedLoading, setLatestUpdatedLoading] = useState(true);
  const [latestUpdatedError, setLatestUpdatedError] = useState(false);
  const [latestUpdatedReload, setLatestUpdatedReload] = useState(0);
  const [categories, setCategories] = useState<ContentCategory[]>([]);
  const [activeProject, setActiveProject] = useState<ContentProject | null>(
    initialSessionState ? initialSessionState.activeProject : initialProject,
  );
  const [contentInstallStates, setContentInstallStates] = useState<Record<string, { status: string; message: BrowseLocalizedMessage | null }>>({});
  const [installProject, setInstallProject] = useState<ContentProject | null>(null);
  const [compatibleInstances, setCompatibleInstances] = useState<CompatibleInstance[]>([]);
  const [selectedInstallInstanceId, setSelectedInstallInstanceId] = useState<string | null>(null);
  const [installVersionsLoading, setInstallVersionsLoading] = useState(false);
  const [installDialogError, setInstallDialogError] = useState<BrowseLocalizedMessage | null>(null);
  const [showInstallDialogForErrors, setShowInstallDialogForErrors] = useState(false);
  const [instanceWorlds, setInstanceWorlds] = useState<InstanceFileEntry[]>([]);
  const [selectedWorldName, setSelectedWorldName] = useState("");
  const [worldsLoading, setWorldsLoading] = useState(false);
  const [view, setView] = useState<"grid" | "list">(initialSessionState?.view ?? readBrowseLayoutPreference());
  const searchController = useRef<ContentProjectSearchController | null>(null);
  const categoryTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const provider = contentProviders[providerId];
  const projectType = browseCategoryToProjectType[category];
  const translateCategory = (value: (typeof browseCategories)[number]) => t(`browse.categories.${browseCategoryKeys[value]}`);
  const translateProjectType = (value: ContentProject["type"]) => t(`projectDetails.projectTypes.${value}`);
  const translateInstallationStatus = (status: InstallationQueueStatus) => t(`browse.installationStatus.${installationStatusKey(status)}`);

  useEffect(() => {
    onSessionStateChange?.({
      category,
      providerId,
      searchValue,
      gameVersion,
      loader,
      projectCategory,
      environment,
      sort,
      activeProject,
      view,
      canHibernate: installProject === null
        && !installVersionsLoading
        && !worldsLoading
        && instanceWorlds.length === 0
        && !selectedWorldName
        && !showInstallDialogForErrors,
    });
  }, [
    activeProject,
    category,
    environment,
    gameVersion,
    installProject,
    installVersionsLoading,
    instanceWorlds.length,
    loader,
    onSessionStateChange,
    projectCategory,
    providerId,
    searchValue,
    selectedWorldName,
    showInstallDialogForErrors,
    sort,
    view,
    worldsLoading,
  ]);

  const selectBrowseLayout = (nextView: "list" | "grid") => {
    setView(nextView);
    try {
      window.localStorage.setItem(BROWSE_LAYOUT_STORAGE_KEY, nextView);
    } catch {
      // Keep the in-memory selection usable when storage is unavailable.
    }
  };

  useEffect(() => {
    setGameVersion(instanceContext?.minecraftVersion ?? "");
    setLoader(instanceContext ? instanceContext.loader[0].toUpperCase() + instanceContext.loader.slice(1) : "Any");
  }, [instanceContext?.id]);

  useEffect(() => {
    if (instanceContext && category === "Modpacks") {
      setCategory("Mods");
      onCategoryChange("Mods");
    }
  }, [category, instanceContext, onCategoryChange]);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    void invoke<MinecraftVersion[]>("get_minecraft_versions", { includeSnapshots: false })
      .then((versions) => { if (active) setMinecraftVersions(versions.map((version) => version.id)); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const controller = new ContentProjectSearchController(
      (filters, signal) => provider.searchProjects(filters, signal),
      setSearchState,
    );
    searchController.current = controller;
    return () => {
      controller.dispose();
      if (searchController.current === controller) searchController.current = null;
    };
  }, [provider]);

  useEffect(() => {
    if (searchState.error) console.warn("Modrinth project search failed.", searchState.error);
  }, [searchState.error]);

  useEffect(() => {
    if (!provider.available) {
      searchController.current?.clear();
      return;
    }
    searchController.current?.schedule({
      query: searchValue,
      projectType,
      gameVersion: gameVersion.trim() || undefined,
      loader,
      category: projectCategory || undefined,
      environment,
      sort,
      limit: 24,
      offset: 0,
    });
  }, [provider, projectType, searchValue, gameVersion, loader, projectCategory, environment, sort]);

  useEffect(() => {
    const controller = new AbortController();
    setLatestUpdatedProjects([]);
    setLatestUpdatedError(false);
    setLatestUpdatedLoading(true);
    if (!provider.available || searchValue.trim().length > 0 || projectType === "world"
      || (instanceContext && projectType === "modpack")) {
      setLatestUpdatedLoading(false);
      return () => controller.abort();
    }

    void provider.searchProjects({
      query: "",
      projectType,
      gameVersion: gameVersion.trim() || undefined,
      loader,
      category: projectCategory || undefined,
      environment,
      sort: "updated",
      limit: 32,
      offset: 0,
    }, controller.signal)
      .then(({ projects }) => {
        if (!controller.signal.aborted) setLatestUpdatedProjects(sortLatestUpdatedProjects(projects));
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          console.error("Unable to load recently updated projects.", error);
          setLatestUpdatedError(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLatestUpdatedLoading(false);
      });
    return () => controller.abort();
  }, [provider, projectType, searchValue, gameVersion, loader, projectCategory, environment, instanceContext, latestUpdatedReload]);

  useEffect(() => {
    const controller = new AbortController();
    setCategories([]);
    setProjectCategory("");
    if (!provider.available || projectType === "world") return () => controller.abort();
    void provider.getProjectCategories(projectType, controller.signal)
      .then(setCategories)
      .catch((requestError: unknown) => {
        if (!controller.signal.aborted) console.warn("Unable to load project categories", requestError);
      });
    return () => controller.abort();
  }, [provider, projectType]);

  const openProject = (project: ContentProject) => {
    transitionView(() => setActiveProject(project));
  };

  const closeProject = () => {
    transitionView(() => {
      setActiveProject(null);
      onInitialProjectClose();
    });
  };

  const installModpack = async (project: ContentProject) => {
    const existingInstall = instances.some((instance) =>
      instance.modpackInstall?.projectId === project.id
      && (instance.status === "installing" || instance.status === "ready"));
    if (existingInstall) return;

    onInstallModpack(project);
  };

  const compatibleTargets = async (project: ContentProject, preferredVersionId?: string | null) => {
    if (project.type === "modpack" || project.type === "world") return [];
    const startedAt = performance.now();
    const versions = await provider.getVersions(project.id);
    console.info("[install-queue] Browse compatibility lookup completed.", {
      provider: project.provider,
      projectId: project.id,
      durationMs: Math.round(performance.now() - startedAt),
    });
    return instances
      .filter((instance) => instance.status === "ready")
      .flatMap((instance) => {
        const version = compatibleVersionForInstance(versions, project.type as InstallableContentType, instance, preferredVersionId);
        return version ? [{ instance, version }] : [];
      });
  };

  const beginContentInstall = (project: ContentProject, instanceId: string, version: ContentVersion | null, worldName: string | null) => {
    const existing = installationJobs.find((job) =>
      job.project.provider === project.provider
      && job.project.id === project.id
      && job.instanceId === instanceId
      && !["Completed", "Failed", "Cancelled"].includes(job.status));
    if (existing) return;
    const stateKey = `${instanceId}:${project.id}`;
    const startedAt = performance.now();
    onInstallContent(instanceId, project, version?.id ?? null, worldName);
    console.info("[install-queue] Content enqueued.", {
      provider: project.provider,
      projectId: project.id,
      instanceId,
      enqueueMs: Math.round(performance.now() - startedAt),
    });
    setContentInstallStates((current) => ({ ...current, [stateKey]: { status: "queued", message: null } }));
    setInstallProject(null);
  };

  const openContentInstall = async (project: ContentProject, preferredVersionId?: string | null, showDialogForErrors = false) => {
    if (project.type === "modpack" || project.type === "world") return;
    if (instanceContext && project.type !== "datapack") {
      beginContentInstall(project, instanceContext.id, null, null);
      return;
    }
    if (instanceContext) {
      setContentInstallStates((current) => ({
        ...current,
        [contentInstallKey(instanceContext.id, project.provider, project.id)]: { status: "installing", message: null },
      }));
    }
    setInstallProject(project);
    setShowInstallDialogForErrors(showDialogForErrors);
    setCompatibleInstances([]);
    setSelectedInstallInstanceId(instanceContext?.id ?? null);
    setInstanceWorlds([]);
    setSelectedWorldName("");
    setInstallDialogError(null);
    setInstallVersionsLoading(true);
    try {
      const targets = await compatibleTargets(project, preferredVersionId);
      setCompatibleInstances(targets);
      if (instanceContext) {
        const target = targets.find((candidate) => candidate.instance.id === instanceContext.id);
        if (!target) {
          const message: BrowseLocalizedMessage = {
            key: "browse.installDialog.noCompatibleVersion",
            values: { projectTitle: project.title, instanceName: instanceContext.name },
          };
          setInstallDialogError(message);
          setContentInstallStates((current) => ({
            ...current,
            [contentInstallKey(instanceContext.id, project.provider, project.id)]: { status: "failed", message },
          }));
          return;
        }
        if (project.type === "datapack") return;
        beginContentInstall(project, instanceContext.id, target.version, null);
      } else {
        setSelectedInstallInstanceId((current) => current && targets.some((target) => target.instance.id === current)
          ? current
          : targets[0]?.instance.id ?? null);
      }
    } catch (error) {
      console.error("Unable to resolve a compatible content version.", error);
      const message: BrowseLocalizedMessage = { key: "browse.errors.resolveVersion" };
      setInstallDialogError(message);
      if (instanceContext) {
        setContentInstallStates((current) => ({
          ...current,
          [contentInstallKey(instanceContext.id, project.provider, project.id)]: { status: "failed", message },
        }));
        onInstallFailed(instanceContext, project);
      }
    } finally {
      setInstallVersionsLoading(false);
    }
  };

  const selectedCompatibleTarget = compatibleInstances.find((target) => target.instance.id === selectedInstallInstanceId) ?? null;

  useEffect(() => {
    if (installProject?.type !== "datapack" || !selectedCompatibleTarget || !isTauri()) {
      setInstanceWorlds([]);
      setSelectedWorldName("");
      return;
    }
    let active = true;
    setWorldsLoading(true);
    void invoke<InstanceFileEntry[]>("list_instance_files", {
      instanceId: selectedCompatibleTarget.instance.id,
      relativePath: "saves",
    })
      .then((entries) => {
        if (!active) return;
        const worlds = entries.filter((entry) => entry.isDirectory);
        setInstanceWorlds(worlds);
        setSelectedWorldName((current) => worlds.some((world) => world.name === current) ? current : worlds[0]?.name ?? "");
      })
      .catch((error: unknown) => {
        if (!active) return;
        console.error("Unable to load worlds for this instance.", error);
        setInstanceWorlds([]);
        setInstallDialogError(typeof error === "string" && error.includes("does not exist")
          ? { key: "browse.installDialog.noWorldsYet" }
          : { key: "browse.errors.loadWorlds" });
      })
      .finally(() => { if (active) setWorldsLoading(false); });
    return () => { active = false; };
  }, [installProject?.id, installProject?.type, selectedCompatibleTarget?.instance.id]);

  const installSelectedTarget = () => {
    if (!installProject || !selectedCompatibleTarget) return;
    if (installProject.type === "datapack" && !selectedWorldName) {
      setInstallDialogError({ key: "browse.installDialog.selectWorldRequired" });
      return;
    }
    beginContentInstall(
      installProject,
      selectedCompatibleTarget.instance.id,
      selectedCompatibleTarget.version,
      installProject.type === "datapack" ? selectedWorldName : null,
    );
  };

  const projectTypeAvailable = provider.available && projectType !== "world" && !(instanceContext && projectType === "modpack");
  const visibleBrowseCategories = instanceContext
    ? browseCategories.filter((item) => item !== "Modpacks")
    : browseCategories;
  const selectCategory = (nextCategory: (typeof browseCategories)[number]) => {
    setCategory(nextCategory);
    setProjectCategory("");
    setCategories([]);
    onCategoryChange(nextCategory);
  };
  const handleCategoryTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % visibleBrowseCategories.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + visibleBrowseCategories.length) % visibleBrowseCategories.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = visibleBrowseCategories.length - 1;
    if (nextIndex === null) return;

    event.preventDefault();
    categoryTabRefs.current[nextIndex]?.focus();
    selectCategory(visibleBrowseCategories[nextIndex]);
  };
  const selectedQueuedJob = installProject && selectedCompatibleTarget
    ? installationJobs.find((job) =>
      job.project.provider === installProject.provider
      && job.project.id === installProject.id
      && job.instanceId === selectedCompatibleTarget.instance.id
      && !["Completed", "Failed", "Cancelled"].includes(job.status))
    : null;

  const renderProjectCards = (projects: ContentProject[]) => projects.map((project) => {
    const installedIn = installedProjectInstances(project, instances);
    const scopedInstalled = instanceContext?.installedContent.some((content) =>
      content.provider === project.provider
      && content.projectId === project.id
      && content.contentType === project.type) ?? false;
    const scopedState = instanceContext ? contentInstallStates[`${instanceContext.id}:${project.id}`] : null;
    const queuedJob = installationJobs.find((job) =>
      job.project.provider === project.provider
      && job.project.id === project.id
      && (project.type === "modpack" || !instanceContext || job.instanceId === instanceContext.id)
      && !["Completed", "Failed", "Cancelled"].includes(job.status));
    const isInstalledModpack = project.type === "modpack" && (
      installedIn.some((instance) => instance.status === "ready")
      || instances.some((instance) => instance.modpackInstall?.projectId === project.id && instance.status === "ready")
    );
    const isInstallingModpack = project.type === "modpack" && (
      instances.some((instance) => instance.modpackInstall?.projectId === project.id && instance.status === "installing")
    );
    const isInstalledInContext = project.type === "modpack"
      ? isInstalledModpack
      : Boolean(scopedInstalled || scopedState?.status === "installed" || scopedState?.status === "complete");
    const artwork = project.gallery?.find((image) => image.featured)?.url ?? project.gallery?.[0]?.url ?? project.iconUrl;
    const metadataTags = project.loaders.slice(0, 3);
    const updateAvailable = installedIn.some((instance) => instance.installedContent.some((content) =>
      content.provider === project.provider && content.projectId === project.id && content.contentType === project.type && content.updateAvailable));
    const queueIsWorking = Boolean(queuedJob && ["Resolving dependencies", "Downloading", "Installing"].includes(queuedJob.status));
    const installButtonBusy = project.type === "modpack"
      ? queueIsWorking || isInstallingModpack
      : Boolean(instanceContext && (scopedState?.status === "installing" || queueIsWorking));
    const installButtonStatusKey = project.type === "modpack"
      ? isInstalledModpack ? "installed" : queuedJob ? installationStatusKey(queuedJob.status) : isInstallingModpack ? "installing" : "install"
      : queuedJob ? installationStatusKey(queuedJob.status)
        : scopedState?.status === "queued" ? "queued"
          : scopedState?.status === "installing" ? "installing"
            : scopedInstalled || scopedState?.status === "installed" || scopedState?.status === "complete" ? "installed"
              : scopedState?.status === "failed" || scopedState?.status === "cancelled" ? "retry"
                : "install";
    const installButtonLabel = t(`browse.installationStatus.${installButtonStatusKey}`);
    const installButtonAccessibleLabel = queuedJob
      ? t("browse.project.installStatusAria", { title: project.title, status: translateInstallationStatus(queuedJob.status) })
      : installButtonStatusKey === "retry"
        ? t("browse.project.retryInstallAria", { title: project.title })
        : t("browse.project.installActionAria", { action: installButtonLabel, title: project.title });
    return (
      <Card key={`${project.provider}:${project.id}`} className={`browse-card browse-card-${view}`} onClick={() => openProject(project)}>
        <div className="browse-card-art">
          {artwork ? <img className="browse-thumb" src={artwork} alt={t("browse.project.thumbnailAlt", { title: project.title })} loading="lazy" decoding="async" onError={(event) => {
            if (project.iconUrl && event.currentTarget.src !== project.iconUrl) event.currentTarget.src = project.iconUrl;
            else event.currentTarget.style.visibility = "hidden";
          }} /> : <div className="browse-thumb" aria-hidden="true" />}
          {project.iconUrl ? <img className="browse-project-icon" src={project.iconUrl} alt="" loading="lazy" decoding="async" /> : null}
          <a className="browse-card-external" href={project.pageUrl} target="_blank" rel="noreferrer" aria-label={t("browse.project.openOnProviderAria", { title: project.title, provider: contentProviders[project.provider].name })} title={t("browse.project.openTitle", { title: project.title })} onClick={(event) => event.stopPropagation()}><ExternalLink size={16} /></a>
        </div>
        <div className="browse-card-body">
          <div className="browse-card-topline">
            <h4 title={project.title}>
              <button type="button" className="browse-project-open" onClick={(event) => {
                event.stopPropagation();
                openProject(project);
              }}>{project.title}</button>
            </h4>
            <span className="browse-download-count" title={t("browse.project.totalDownloads")}><Download size={14} />{project.downloads === null ? "—" : formatCompactCount(project.downloads, locale)}</span>
          </div>
          {view === "list" ? <small className="browse-card-author" title={project.author}>{t("browse.project.authorLine", { author: project.author })}</small> : null}
          <p>{project.description.startsWith("content.") ? t(project.description) : project.description}</p>
          {updateAvailable ? <small className="browse-installed-state">{t("browse.project.updateAvailable")}</small> : installedIn.length ? <small className="browse-installed-state">{t("browse.project.installedIn", { count: installedIn.length })}</small> : null}
          <div className="browse-card-actions">
            {view === "list"
              ? <div className="browse-card-tags">{metadataTags.map((tag) => <span key={tag} title={tag}>{tag}</span>)}</div>
              : <small className="browse-card-grid-author" title={project.author}><UserRound size={14} aria-hidden="true" />{project.author}</small>}
            <Button
              type="button"
              variant="primary"
              className={`browse-install-button${isInstalledInContext ? " is-installed" : ""}`}
              icon={<Download size={15} />}
              isLoading={installButtonBusy}
              aria-label={installButtonAccessibleLabel}
              title={queuedJob ? t("browse.project.installStatusAria", { title: project.title, status: translateInstallationStatus(queuedJob.status) }) : installButtonLabel}
              disabled={project.type === "modpack"
                ? isInstalledModpack || isInstallingModpack || Boolean(queuedJob)
                : Boolean(instanceContext && (scopedInstalled || scopedState?.status === "installed" || scopedState?.status === "complete" || scopedState?.status === "installing" || queuedJob))}
              onKeyDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                if (project.type === "modpack") void installModpack(project);
                else void openContentInstall(project);
              }}
            >{installButtonLabel}</Button>
          </div>
          {instanceContext && scopedState?.message ? <small className="browse-install-error" role="alert">{t(scopedState.message.key, scopedState.message.values ?? {})}</small> : null}
        </div>
      </Card>
    );
  });

  return (
    <>
    {activeProject ? (
      <ProjectDetails
        key={`${activeProject.provider}:${activeProject.id}`}
        project={activeProject}
        instanceContext={instanceContext}
        onInstallToInstance={(project, versionId) => void openContentInstall(project, versionId, true)}
        onInstallFailed={onInstallFailed}
        onCreateModpackInstance={onCreateModpackInstance}
        onClose={closeProject}
      />
    ) : (
    <PageContainer className="browse-page">
      <div className="page-header browse-header">
        <div className="browse-heading">
          {instanceContext ? <Button type="button" className="browse-back-button" variant="secondary" icon={<ArrowLeft size={15} />} onClick={onExitInstanceContext}>{t("browse.page.backToInstance")}</Button> : null}
          <p className="page-kicker">{t("browse.page.kicker")}</p>
          <h2>{t("browse.page.title")}</h2>
          <p className="browse-description">{t("browse.page.description", { provider: provider.name })}</p>
          {instanceContext ? <p className="page-kicker">{t("browse.page.installingTo", { name: instanceContext.name, minecraftVersion: instanceContext.minecraftVersion, loader: instanceContext.loader })}</p> : null}
        </div>
        <div className="browse-header-actions">
          <ContentProviderSelect value={providerId} onValueChange={setProviderId} />
        </div>
      </div>

      <div className="browse-toolbar">
        <div className="tab-row" role="tablist" aria-label={t("browse.page.categoriesAria")}>
          {visibleBrowseCategories.map((tab, index) => (
            <button
              key={tab}
              ref={(element) => { categoryTabRefs.current[index] = element; }}
              type="button"
              id={`browse-category-tab-${browseCategoryKeys[tab]}`}
              className={`tab-button ${category === tab ? "active" : ""}`.trim()}
              onClick={() => selectCategory(tab)}
              onKeyDown={(event) => handleCategoryTabKeyDown(event, index)}
              role="tab"
              aria-controls="browse-category-results"
              aria-selected={category === tab}
              tabIndex={category === tab ? 0 : -1}
            >
              {translateCategory(tab)}
            </button>
          ))}
        </div>
        <div className="browse-search-controls">
          <label className="search-bar browse-search">
            <Search size={15} />
            <input type="search" aria-label={t("browse.page.searchAria", { provider: provider.name })} value={searchValue} onChange={(event) => setSearchValue(event.target.value)} placeholder={t("browse.page.searchPlaceholder", { provider: provider.name })} />
          </label>
          <div className="browse-view-toggle" role="group" aria-label={t("browse.page.layoutAria")}>
            <button type="button" aria-label={t("browse.page.listView")} title={t("browse.page.listView")} aria-pressed={view === "list"} className={view === "list" ? "active" : ""} onClick={() => selectBrowseLayout("list")}><List size={16} /></button>
            <button type="button" aria-label={t("browse.page.gridView")} title={t("browse.page.gridView")} aria-pressed={view === "grid"} className={view === "grid" ? "active" : ""} onClick={() => selectBrowseLayout("grid")}><Grid3X3 size={16} /></button>
          </div>
        </div>
      </div>

      <div
        id="browse-category-results"
        className="browse-category-results"
        role="tabpanel"
        aria-labelledby={`browse-category-tab-${browseCategoryKeys[category]}`}
        tabIndex={0}
      >
      <div className="browse-filters">
        <label><span>{t("browse.filters.minecraftVersion")}</span><AnchoredCombobox ariaLabel={t("browse.filters.minecraftVersion")} value={gameVersion} options={minecraftVersions} onValueChange={setGameVersion} placeholder={t("browse.filters.anyVersion")} matchAnchorWidth popoverClassName="browse-version-popover" /></label>
        {projectType === "mod" || projectType === "modpack" ? <label><span>{t("browse.filters.loader")}</span><AnchoredSelect ariaLabel={t("browse.filters.loader")} value={loader} onValueChange={setLoader} options={[
          { value: "Any", label: t("browse.filters.any") }, { value: "Fabric", label: "Fabric" }, { value: "Forge", label: "Forge" }, { value: "NeoForge", label: "NeoForge" }, { value: "Quilt", label: "Quilt" }, { value: "Vanilla", label: t("browse.filters.vanilla") },
        ]} matchAnchorWidth /></label> : null}
        {categories.length ? <label><span>{t("browse.filters.category")}</span><AnchoredSelect ariaLabel={t("browse.filters.category")} value={projectCategory} onValueChange={setProjectCategory} options={[
          { value: "", label: t("browse.filters.anyCategory") }, ...categories.map((item) => ({ value: item.name, label: item.name })),
        ]} matchAnchorWidth /></label> : null}
        {projectType === "mod" ? <label><span>{t("browse.filters.environment")}</span><AnchoredSelect ariaLabel={t("browse.filters.environment")} value={environment} onValueChange={(value) => setEnvironment(value as typeof environment)} options={[
          { value: "any", label: t("browse.filters.anyEnvironment") }, { value: "client", label: t("browse.filters.client") }, { value: "server", label: t("browse.filters.server") }, { value: "both", label: t("browse.filters.clientAndServer") },
        ]} matchAnchorWidth /></label> : null}
        <label><span>{t("browse.filters.sortBy")}</span><AnchoredSelect ariaLabel={t("browse.filters.sortBy")} value={sort} onValueChange={(value) => setSort(value as typeof sort)} options={[
          { value: "relevance", label: t("browse.filters.relevance") }, { value: "downloads", label: t("browse.filters.downloads") }, { value: "followers", label: t("browse.filters.followers") }, { value: "updated", label: t("browse.filters.recentlyUpdated") }, { value: "created", label: t("browse.filters.newest") },
        ]} matchAnchorWidth /></label>
        <span className="browse-provider-status">{t(provider.available ? "browse.providerStatus.catalog" : "browse.providerStatus.unavailable", { provider: provider.name })}</span>
      </div>

      <div className="browse-results-toolbar">
        <span role="status">{t("browse.results.count", { count: projectTypeAvailable ? searchState.totalHits : 0, formattedCount: new Intl.NumberFormat(locale).format(projectTypeAvailable ? searchState.totalHits : 0) })}</span>
      </div>

      {!searchValue.trim() ? <section className="browse-latest-updated" aria-labelledby="browse-latest-updated-title">
        <div className="browse-latest-heading">
          <div>
            <h3 id="browse-latest-updated-title">{t("browse.results.latestUpdated")}</h3>
            <p>{t("browse.results.recentlyUpdatedFrom", { provider: provider.name })}</p>
          </div>
          {latestUpdatedProjects.length ? <span>{t("browse.results.projectCount", { count: latestUpdatedProjects.length, formattedCount: new Intl.NumberFormat(locale).format(latestUpdatedProjects.length) })}</span> : null}
        </div>
        {latestUpdatedLoading ? (
          <div className="browse-grid browse-latest-grid" aria-label={t("browse.results.loadingRecentlyUpdated")} aria-busy="true">
            {Array.from({ length: 5 }, (_, index) => <div key={index} className="browse-latest-skeleton" />)}
          </div>
        ) : latestUpdatedError ? (
          <div className="browse-latest-message" role="alert">
            <span>{t("browse.errors.latestUpdated")}</span>
            <Button type="button" variant="secondary" onClick={() => setLatestUpdatedReload((value) => value + 1)}>{t("browse.actions.retry")}</Button>
          </div>
        ) : projectType === "world" ? (
          <div className="browse-latest-message">{t("browse.states.worldCatalogUnavailable")}</div>
        ) : instanceContext && projectType === "modpack" ? (
          <div className="browse-latest-message">{t("browse.states.modpacksNotInstallableHere")}</div>
        ) : searchValue.trim().length > 0 && searchValue.trim().length < MIN_CONTENT_SEARCH_LENGTH ? (
          <div className="browse-latest-message">{t("browse.results.minimumUpdatedQuery", { count: MIN_CONTENT_SEARCH_LENGTH })}</div>
        ) : latestUpdatedProjects.length ? (
          <div className={`browse-grid browse-latest-grid ${view}`}>
            {renderProjectCards(latestUpdatedProjects)}
          </div>
        ) : (
          <div className="browse-latest-message">{t("browse.results.noRecentlyUpdated")}</div>
        )}
      </section> : null}

      {projectTypeAvailable ? <h3 className="browse-results-heading">{t(`browse.results.heading.${getSearchResultsHeadingKey(sort)}`)}</h3> : null}
      {searchState.isSearching ? <div className="browse-search-status" role="status">{t("browse.results.searching", { provider: provider.name })}</div> : null}
      {searchState.error && projectTypeAvailable ? <div className="empty-state" role="alert"><h4>{t("browse.errors.loadResultsTitle", { provider: provider.name })}</h4><p>{t("browse.errors.loadResults")}</p><Button type="button" onClick={() => searchController.current?.retry()}>{t("browse.actions.retry")}</Button></div> : null}
      {!searchState.error && !projectTypeAvailable ? <div className="empty-state"><h4>{projectType === "world" ? t("browse.states.worldCatalogTitle") : t("browse.states.providerUnavailableTitle")}</h4><p>{projectType === "world" ? t("browse.states.worldCatalogUnavailable") : t("browse.states.providerUnavailable", { provider: provider.name })}</p></div> : null}
      {!searchState.isSearching && !searchState.error && searchState.needsLongerQuery ? <div className="empty-state"><h4>{t("browse.results.keepSearching")}</h4><p>{t("browse.results.minimumSearchQuery", { count: MIN_CONTENT_SEARCH_LENGTH, provider: provider.name })}</p></div> : null}
      {!searchState.isSearching && projectTypeAvailable && !searchState.error && !searchState.needsLongerQuery && searchState.projects.length === 0 ? <div className="empty-state"><h4>{t("browse.results.noProjects")}</h4><p>{gameVersion || loader !== "Any" ? t("browse.results.noCompatibleProjects") : t("browse.results.adjustSearch")}</p></div> : null}
      {!searchState.isSearching && projectTypeAvailable && !searchState.error && searchState.projects.length > 0 ? (
        <div className={`browse-grid ${view}`}>
          {renderProjectCards(searchState.projects)}
        </div>
      ) : null}
      {projectTypeAvailable && searchState.projects.length > 0 ? <div className="browse-pagination">
        <span role="status">{t("browse.results.paginationSummary", {
          visible: new Intl.NumberFormat(locale).format(searchState.projects.length),
          count: searchState.totalHits,
          formattedCount: new Intl.NumberFormat(locale).format(searchState.totalHits),
        })}</span>
        {searchState.loadMoreError ? <p role="alert">{t("browse.errors.loadMore")}</p> : null}
        {searchState.hasMore ? <Button type="button" variant={searchState.loadMoreError ? "primary" : "secondary"} onClick={() => searchState.loadMoreError ? searchController.current?.retry() : void searchController.current?.loadMore()} disabled={searchState.isLoadingMore}>
          {searchState.isLoadingMore ? t("browse.actions.loadingMore") : searchState.loadMoreError ? t("browse.actions.retry") : t("browse.actions.loadMore")}
        </Button> : null}
      </div> : null}
      </div>
    </PageContainer>
    )}
    <Modal
        isOpen={Boolean(installProject && (!instanceContext || installProject.type === "datapack" || (showInstallDialogForErrors && installDialogError)))}
        title={instanceContext
          ? t("browse.installDialog.titleToNamedInstance", {
            projectTitle: installProject?.title ?? t("projectDetails.projectTypes.datapack"),
            instanceName: instanceContext.name,
          })
          : t("browse.installDialog.titleToInstance", { projectTitle: installProject?.title ?? t("browse.installDialog.content") })}
        onClose={() => setInstallProject(null)}
        className="content-install-instance-modal"
      >
        {installVersionsLoading ? <p role="status">{t("browse.installDialog.checkingCompatible")}</p> : null}
        {!installVersionsLoading && compatibleInstances.length === 0 && !instanceContext ? <div className="empty-state">
          <h4>{t("browse.installDialog.noCompatibleInstanceTitle")}</h4>
          <p>{t("browse.installDialog.noCompatibleInstanceDescription", {
            type: installProject ? translateProjectType(installProject.type) : t("browse.installDialog.content"),
          })}</p>
        </div> : null}
        {!installVersionsLoading && compatibleInstances.length === 0 && instanceContext ? <div className="empty-state">
          <h4>{t("browse.installDialog.noCompatibleVersionTitle")}</h4>
          <p>{installDialogError
            ? t(installDialogError.key, installDialogError.values ?? {})
            : t("browse.installDialog.noCompatibleVersion", {
              projectTitle: installProject?.title ?? t("browse.installDialog.content"),
              instanceName: instanceContext.name,
            })}</p>
        </div> : null}
        {!installVersionsLoading && selectedCompatibleTarget && (!instanceContext || installProject?.type === "datapack") ? <>
          {!instanceContext ? <div className="content-install-instance-list" role="radiogroup" aria-label={t("browse.installDialog.compatibleInstances")}>
            {compatibleInstances.map(({ instance, version }) => {
              const installed = instance.installedContent.some((content) =>
                content.provider === installProject?.provider
                && content.projectId === installProject?.id
                && content.contentType === installProject?.type);
              const selected = instance.id === selectedInstallInstanceId;
              return <button
                key={instance.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`content-install-instance-option ${selected ? "selected" : ""}`.trim()}
                onClick={() => { setSelectedInstallInstanceId(instance.id); setInstallDialogError(null); }}
              >
                <InstanceIconImage icon={instance.icon} fallback={<span>{instance.name.slice(0, 1).toUpperCase()}</span>} />
                <span className="content-install-instance-copy">
                  <strong>{instance.name}</strong>
                  <small>{t("browse.installDialog.instanceVersion", { version: instance.minecraftVersion, loader: instance.loader })}</small>
                  <small>{installed
                    ? t("browse.installDialog.versionAlreadyInstalled", { versionNumber: version.versionNumber })
                    : version.versionNumber}</small>
                </span>
                {installed ? <Check size={16} aria-label={t("browse.installDialog.alreadyInstalled")} /> : null}
              </button>;
            })}
          </div> : null}
          {installProject?.type === "datapack" && selectedCompatibleTarget ? <label className="content-install-world-select">
            <span>{t("browse.installDialog.installDataPackIntoWorld")}</span>
            <AnchoredSelect ariaLabel={t("browse.installDialog.installDataPackIntoWorld")} value={selectedWorldName} onValueChange={setSelectedWorldName} disabled={worldsLoading || instanceWorlds.length === 0} placeholder={worldsLoading ? t("browse.installDialog.loadingWorlds") : instanceWorlds.length ? t("browse.installDialog.selectWorld") : t("browse.installDialog.noWorldsAvailable")} options={instanceWorlds.map((world) => ({ value: world.name, label: world.name }))} />
          </label> : null}
        </> : null}
        {installDialogError ? <p className="content-install-dialog-error" role="alert">{t(installDialogError.key, installDialogError.values ?? {})}</p> : null}
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setInstallProject(null)} disabled={installVersionsLoading}>{t("browse.actions.cancel")}</Button>
          <Button
            type="button"
            disabled={!selectedCompatibleTarget
              || installVersionsLoading
              || worldsLoading
              || (installProject?.type === "datapack" && !selectedWorldName)
              || Boolean(selectedCompatibleTarget?.instance.installedContent.some((content) =>
                content.provider === installProject?.provider
                && content.projectId === installProject?.id
                && content.contentType === installProject?.type))
              || Boolean(selectedQueuedJob)}
            isLoading={false}
            onClick={installSelectedTarget}
          >
            {selectedCompatibleTarget?.instance.installedContent.some((content) =>
              content.provider === installProject?.provider
              && content.projectId === installProject?.id
              && content.contentType === installProject?.type)
              ? t("browse.installDialog.alreadyInstalled")
              : selectedQueuedJob ? translateInstallationStatus(selectedQueuedJob.status)
                : installProject?.type === "datapack" && worldsLoading ? t("browse.installDialog.loadingWorlds") : t("browse.installationStatus.install")}
          </Button>
        </div>
    </Modal>
    </>
  );
}
