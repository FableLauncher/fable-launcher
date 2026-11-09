import { useEffect, useRef, useState } from "react";
import { Check, Download, ExternalLink, Grid3X3, List, Search, UserRound } from "lucide-react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { PageContainer } from "../components/layout/PageContainer";
import { browseCategories } from "../data/browse";
import { formatCompactCount } from "../features/content/format";
import { contentProviders } from "../features/content/providers";
import { compatibleVersionForInstance, type InstallableContentType } from "../features/content/compatibility";
import { browseCategoryToProjectType, ContentProjectSearchController, emptyContentProjectSearchState, getSearchResultsHeading, installedProjectInstances, MIN_CONTENT_SEARCH_LENGTH, type ContentProjectSearchState } from "../features/content/search";
import { sortLatestUpdatedProjects } from "../features/content/latestUpdated";
import { ProjectDetails } from "../components/content/ProjectDetails";
import { InstanceIconImage } from "../components/instances/InstanceIconImage";
import { Modal } from "../components/ui/Modal";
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
}

interface CompatibleInstance {
  instance: Instance;
  version: ContentVersion;
}

function contentInstallKey(instanceId: string, providerId: ContentProviderId, projectId: string) {
  return `${instanceId}:${providerId}:${projectId}`;
}

const BROWSE_LAYOUT_STORAGE_KEY = "fable-browse-layout";

function readBrowseLayoutPreference(): "list" | "grid" {
  try {
    return window.localStorage.getItem(BROWSE_LAYOUT_STORAGE_KEY) === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

function ModrinthMark() {
  return (
    <svg className="modrinth-mark" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="5.5" />
      <circle cx="12" cy="12" r="2" />
      <path d="M12 3v4M21 12h-4" />
    </svg>
  );
}

function compactInstallationStatus(status: InstallationQueueStatus) {
  switch (status) {
    case "Resolving dependencies": return "Resolving…";
    case "Downloading": return "Downloading…";
    case "Installing": return "Installing…";
    case "Completed": return "Installed";
    case "Failed":
    case "Cancelled": return "Retry";
    default: return status;
  }
}

export function Browse({ instances, instanceContext, initialCategory, onCategoryChange, onExitInstanceContext, onInstallFailed, onCreateModpackInstance, onInstallModpack, onInstallContent, installationJobs, initialProject, onInitialProjectClose }: BrowseProps) {
  const [category, setCategory] = useState<(typeof browseCategories)[number]>(initialCategory);

  useEffect(() => setCategory(initialCategory), [initialCategory]);
  useEffect(() => {
    if (initialProject) setActiveProject(initialProject);
  }, [initialProject]);
  const [providerId, setProviderId] = useState<ContentProviderId>("modrinth");
  const [searchValue, setSearchValue] = useState("");
  const [minecraftVersions, setMinecraftVersions] = useState<string[]>([]);
  const [gameVersion, setGameVersion] = useState("");
  const [loader, setLoader] = useState("Any");
  const [projectCategory, setProjectCategory] = useState("");
  const [environment, setEnvironment] = useState<"any" | "client" | "server" | "both">("any");
  const [sort, setSort] = useState<"relevance" | "downloads" | "followers" | "updated" | "created">("downloads");
  const [searchState, setSearchState] = useState<ContentProjectSearchState>(emptyContentProjectSearchState);
  const [latestUpdatedProjects, setLatestUpdatedProjects] = useState<ContentProject[]>([]);
  const [latestUpdatedLoading, setLatestUpdatedLoading] = useState(true);
  const [latestUpdatedError, setLatestUpdatedError] = useState<string | null>(null);
  const [latestUpdatedReload, setLatestUpdatedReload] = useState(0);
  const [categories, setCategories] = useState<ContentCategory[]>([]);
  const [activeProject, setActiveProject] = useState<ContentProject | null>(initialProject);
  const [contentInstallStates, setContentInstallStates] = useState<Record<string, { status: string; message: string | null }>>({});
  const [installProject, setInstallProject] = useState<ContentProject | null>(null);
  const [compatibleInstances, setCompatibleInstances] = useState<CompatibleInstance[]>([]);
  const [selectedInstallInstanceId, setSelectedInstallInstanceId] = useState<string | null>(null);
  const [installVersionsLoading, setInstallVersionsLoading] = useState(false);
  const [installDialogError, setInstallDialogError] = useState<string | null>(null);
  const [showInstallDialogForErrors, setShowInstallDialogForErrors] = useState(false);
  const [instanceWorlds, setInstanceWorlds] = useState<InstanceFileEntry[]>([]);
  const [selectedWorldName, setSelectedWorldName] = useState("");
  const [worldsLoading, setWorldsLoading] = useState(false);
  const [view, setView] = useState<"grid" | "list">(readBrowseLayoutPreference);
  const searchController = useRef<ContentProjectSearchController | null>(null);
  const provider = contentProviders[providerId];
  const projectType = browseCategoryToProjectType[category];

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
    setLatestUpdatedError(null);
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
          setLatestUpdatedError(error instanceof Error ? error.message : "Unable to load recently updated projects.");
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
    setActiveProject(project);
  };

  const closeProject = () => {
    setActiveProject(null);
    onInitialProjectClose();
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
          const message = `${project.title} has no compatible version for ${instanceContext.name}.`;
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
      const message = typeof error === "string" ? error : error instanceof Error ? error.message : "Unable to resolve a compatible content version.";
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
        setInstanceWorlds([]);
        setInstallDialogError(typeof error === "string" && error.includes("does not exist")
          ? "This instance has no worlds yet. Create a world in Minecraft before installing a data pack."
          : typeof error === "string" ? error : "Unable to load worlds for this instance.");
      })
      .finally(() => { if (active) setWorldsLoading(false); });
    return () => { active = false; };
  }, [installProject?.id, installProject?.type, selectedCompatibleTarget?.instance.id]);

  const installSelectedTarget = () => {
    if (!installProject || !selectedCompatibleTarget) return;
    if (installProject.type === "datapack" && !selectedWorldName) {
      setInstallDialogError("Select a world for this data pack.");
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
    const installButtonLabel = project.type === "modpack"
      ? isInstalledModpack ? "Installed" : queuedJob ? compactInstallationStatus(queuedJob.status) : isInstallingModpack ? "Installing…" : "Install"
      : queuedJob ? compactInstallationStatus(queuedJob.status)
        : scopedState?.status === "queued" ? "Queued"
          : scopedState?.status === "installing" ? "Installing…"
            : scopedInstalled || scopedState?.status === "installed" || scopedState?.status === "complete" ? "Installed"
              : scopedState?.status === "failed" || scopedState?.status === "cancelled" ? "Retry"
                : "Install";
    const installButtonAccessibleLabel = queuedJob
      ? `${project.title}: ${queuedJob.status}`
      : installButtonLabel === "Retry"
        ? `Retry installation of ${project.title}`
        : installButtonLabel === "Install"
          ? `Install ${project.title}`
          : `${installButtonLabel} ${project.title}`;
    return (
      <Card key={`${project.provider}:${project.id}`} className={`browse-card browse-card-${view}`} onClick={() => openProject(project)}>
        <div className="browse-card-art">
          {artwork ? <img className="browse-thumb" src={artwork} alt={`${project.title} thumbnail`} loading="lazy" decoding="async" onError={(event) => {
            if (project.iconUrl && event.currentTarget.src !== project.iconUrl) event.currentTarget.src = project.iconUrl;
            else event.currentTarget.style.visibility = "hidden";
          }} /> : <div className="browse-thumb" aria-hidden="true" />}
          {project.iconUrl ? <img className="browse-project-icon" src={project.iconUrl} alt="" loading="lazy" decoding="async" /> : null}
          <a className="browse-card-external" href={project.pageUrl} target="_blank" rel="noreferrer" aria-label={`Open ${project.title} on ${project.provider}`} title={`Open ${project.title}`} onClick={(event) => event.stopPropagation()}><ExternalLink size={16} /></a>
        </div>
        <div className="browse-card-body">
          <div className="browse-card-topline">
            <h4 title={project.title}>{project.title}</h4>
            <span className="browse-download-count" title="Total downloads"><Download size={14} />{project.downloads === null ? "—" : formatCompactCount(project.downloads)}</span>
          </div>
          {view === "list" ? <small className="browse-card-author" title={project.author}>by {project.author}</small> : null}
          <p>{project.description}</p>
          {updateAvailable ? <small className="browse-installed-state">Update available in an instance</small> : installedIn.length ? <small className="browse-installed-state">Installed in {installedIn.length} {installedIn.length === 1 ? "instance" : "instances"}</small> : null}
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
              title={queuedJob ? `${project.title}: ${queuedJob.status}` : installButtonLabel}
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
          {instanceContext && scopedState?.message ? <small className="browse-install-error" role="alert">{scopedState.message}</small> : null}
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
          <p className="page-kicker">Discover</p>
          <h2>Browse</h2>
          <p className="browse-description">Find and install amazing content from Modrinth.</p>
          {instanceContext ? <p className="page-kicker">Installing to: {instanceContext.name} · {instanceContext.minecraftVersion} · {instanceContext.loader}</p> : null}
        </div>
        <div className="browse-header-actions">
          <label className="browse-source">
            <span>Source</span>
            <span className="browse-source-select">
              {providerId === "modrinth" ? <ModrinthMark /> : null}
              <select value={providerId} onChange={(event) => setProviderId(event.target.value as ContentProviderId)} aria-label="Content source">
                <option key="modrinth" value="modrinth">Modrinth</option>
                <option key="curseforge" value="curseforge" disabled>CurseForge · Coming Soon</option>
              </select>
            </span>
          </label>
          {instanceContext ? <button type="button" className="text-button" onClick={onExitInstanceContext}>Back to instance</button> : null}
        </div>
      </div>

      <div className="browse-toolbar">
        <div className="tab-row" role="tablist" aria-label="Browse categories">
          {visibleBrowseCategories.map((tab) => (
            <button
              key={tab}
              type="button"
              className={`tab-button ${category === tab ? "active" : ""}`.trim()}
              onClick={() => { setCategory(tab); setProjectCategory(""); setCategories([]); onCategoryChange(tab); }}
              role="tab"
              aria-selected={category === tab}
            >
              {tab}
            </button>
          ))}
        </div>
        <div className="browse-search-controls">
          <label className="search-bar browse-search">
            <Search size={15} />
            <input type="search" aria-label="Search Modrinth projects" value={searchValue} onChange={(event) => setSearchValue(event.target.value)} placeholder="Search Modrinth projects..." />
          </label>
          <div className="browse-view-toggle" role="group" aria-label="Browse result layout">
            <button type="button" aria-label="List view" title="List view" aria-pressed={view === "list"} className={view === "list" ? "active" : ""} onClick={() => selectBrowseLayout("list")}><List size={16} /></button>
            <button type="button" aria-label="Grid view" title="Grid view" aria-pressed={view === "grid"} className={view === "grid" ? "active" : ""} onClick={() => selectBrowseLayout("grid")}><Grid3X3 size={16} /></button>
          </div>
        </div>
      </div>

      <div className="browse-filters">
        <label><span>Minecraft version</span><input list="browse-minecraft-versions" value={gameVersion} onChange={(event) => setGameVersion(event.target.value)} placeholder="Any version" /><datalist id="browse-minecraft-versions">{minecraftVersions.map((version) => <option key={version} value={version} />)}</datalist></label>
        {projectType === "mod" || projectType === "modpack" ? <label><span>Loader</span><select value={loader} onChange={(event) => setLoader(event.target.value)}>
          <option key="any">Any</option><option key="fabric">Fabric</option><option key="forge">Forge</option><option key="neoforge">NeoForge</option><option key="quilt">Quilt</option><option key="vanilla">Vanilla</option>
        </select></label> : null}
        {categories.length ? <label><span>Category</span><select value={projectCategory} onChange={(event) => setProjectCategory(event.target.value)}>
          <option key="any-category" value="">Any category</option>{categories.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
        </select></label> : null}
        {projectType === "mod" ? <label><span>Environment</span><select value={environment} onChange={(event) => setEnvironment(event.target.value as typeof environment)}>
          <option key="any-environment" value="any">Any environment</option><option key="client" value="client">Client</option><option key="server" value="server">Server</option><option key="both" value="both">Client &amp; Server</option>
        </select></label> : null}
        <label><span>Sort by</span><select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}>
          <option key="relevance" value="relevance">Relevance</option><option key="downloads" value="downloads">Downloads</option><option key="followers" value="followers">Follows</option><option key="updated" value="updated">Recently Updated</option><option key="created" value="created">Newest</option>
        </select></label>
        <span className="browse-provider-status">{provider.name}{provider.available ? " catalog" : " unavailable"}</span>
      </div>

      <div className="browse-results-toolbar">
        <span role="status">{projectTypeAvailable ? searchState.totalHits.toLocaleString() : "0"} results</span>
      </div>

      {!searchValue.trim() ? <section className="browse-latest-updated" aria-labelledby="browse-latest-updated-title">
        <div className="browse-latest-heading">
          <div>
            <h3 id="browse-latest-updated-title">Latest Updated</h3>
            <p>Recently updated projects from {provider.name}</p>
          </div>
          {latestUpdatedProjects.length ? <span>{latestUpdatedProjects.length} projects</span> : null}
        </div>
        {latestUpdatedLoading ? (
          <div className="browse-grid browse-latest-grid" aria-label="Loading recently updated projects" aria-busy="true">
            {Array.from({ length: 5 }, (_, index) => <div key={index} className="browse-latest-skeleton" />)}
          </div>
        ) : latestUpdatedError ? (
          <div className="browse-latest-message" role="alert">
            <span>{latestUpdatedError}</span>
            <Button type="button" variant="secondary" onClick={() => setLatestUpdatedReload((value) => value + 1)}>Retry</Button>
          </div>
        ) : projectType === "world" ? (
          <div className="browse-latest-message">Modrinth does not currently expose searchable world projects.</div>
        ) : instanceContext && projectType === "modpack" ? (
          <div className="browse-latest-message">Modpacks cannot be installed into an existing instance.</div>
        ) : searchValue.trim().length > 0 && searchValue.trim().length < MIN_CONTENT_SEARCH_LENGTH ? (
          <div className="browse-latest-message">Enter at least {MIN_CONTENT_SEARCH_LENGTH} characters to search updated projects.</div>
        ) : latestUpdatedProjects.length ? (
          <div className={`browse-grid browse-latest-grid ${view}`}>
            {renderProjectCards(latestUpdatedProjects)}
          </div>
        ) : (
          <div className="browse-latest-message">No recently updated projects match these filters.</div>
        )}
      </section> : null}

      {projectTypeAvailable ? <h3 className="browse-results-heading">{getSearchResultsHeading(sort)}</h3> : null}
      {searchState.isSearching ? <div className="browse-search-status" role="status">Searching {provider.name}...</div> : null}
      {searchState.error && projectTypeAvailable ? <div className="empty-state" role="alert"><h4>Unable to load Modrinth results.</h4><p>{searchState.error}</p><Button type="button" onClick={() => searchController.current?.retry()}>Retry</Button></div> : null}
      {!searchState.error && !projectTypeAvailable ? <div className="empty-state"><h4>{projectType === "world" ? "World catalog unavailable" : "Provider unavailable"}</h4><p>{projectType === "world" ? "Modrinth does not currently expose searchable world projects." : provider.unavailableReason}</p></div> : null}
      {!searchState.isSearching && !searchState.error && searchState.needsLongerQuery ? <div className="empty-state"><h4>Keep searching</h4><p>Enter at least {MIN_CONTENT_SEARCH_LENGTH} characters to search Modrinth.</p></div> : null}
      {!searchState.isSearching && projectTypeAvailable && !searchState.error && !searchState.needsLongerQuery && searchState.projects.length === 0 ? <div className="empty-state"><h4>No projects found.</h4><p>{gameVersion || loader !== "Any" ? "No compatible projects match these filters." : "Try a different search or adjust your filters."}</p></div> : null}
      {!searchState.isSearching && projectTypeAvailable && !searchState.error && searchState.projects.length > 0 ? (
        <div className={`browse-grid ${view}`}>
          {renderProjectCards(searchState.projects)}
        </div>
      ) : null}
      {projectTypeAvailable && searchState.projects.length > 0 ? <div className="browse-pagination">
        <span role="status">Showing {searchState.projects.length} of {searchState.totalHits} projects</span>
        {searchState.loadMoreError ? <p role="alert">{searchState.loadMoreError}</p> : null}
        {searchState.hasMore ? <Button type="button" variant={searchState.loadMoreError ? "primary" : "secondary"} onClick={() => searchState.loadMoreError ? searchController.current?.retry() : void searchController.current?.loadMore()} disabled={searchState.isLoadingMore}>
          {searchState.isLoadingMore ? "Loading more..." : searchState.loadMoreError ? "Retry" : "Load more"}
        </Button> : null}
      </div> : null}
    </PageContainer>
    )}
    <Modal
        isOpen={Boolean(installProject && (!instanceContext || installProject.type === "datapack" || (showInstallDialogForErrors && installDialogError)))}
        title={instanceContext
          ? `Install ${installProject?.title ?? "data pack"} to ${instanceContext.name}`
          : `Install ${installProject?.title ?? "content"} to instance`}
        onClose={() => setInstallProject(null)}
        className="content-install-instance-modal"
      >
        {installVersionsLoading ? <p role="status">Checking compatible instances…</p> : null}
        {!installVersionsLoading && compatibleInstances.length === 0 && !instanceContext ? <div className="empty-state">
          <h4>No compatible instance available</h4>
          <p>No installed instance supports a compatible {installProject?.type} version. Install or create an instance with a supported Minecraft version and loader, then try again.</p>
        </div> : null}
        {!installVersionsLoading && compatibleInstances.length === 0 && instanceContext ? <div className="empty-state">
          <h4>No compatible version available</h4>
          <p>{installDialogError ?? `No compatible ${installProject?.type} version is available for ${instanceContext.name}.`}</p>
        </div> : null}
        {!installVersionsLoading && selectedCompatibleTarget && (!instanceContext || installProject?.type === "datapack") ? <>
          {!instanceContext ? <div className="content-install-instance-list" role="radiogroup" aria-label="Compatible instances">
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
                  <small>Minecraft {instance.minecraftVersion} · {instance.loader}</small>
                  <small>{version.versionNumber}{installed ? " · Already installed" : ""}</small>
                </span>
                {installed ? <Check size={16} aria-label="Already installed" /> : null}
              </button>;
            })}
          </div> : null}
          {installProject?.type === "datapack" && selectedCompatibleTarget ? <label className="content-install-world-select">
            <span>Install data pack into world</span>
            <select value={selectedWorldName} onChange={(event) => setSelectedWorldName(event.target.value)} disabled={worldsLoading || instanceWorlds.length === 0}>
              <option value="">{worldsLoading ? "Loading worlds…" : instanceWorlds.length ? "Select a world" : "No worlds available"}</option>
              {instanceWorlds.map((world) => <option key={world.name} value={world.name}>{world.name}</option>)}
            </select>
          </label> : null}
        </> : null}
        {installDialogError ? <p className="content-install-dialog-error" role="alert">{installDialogError}</p> : null}
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={() => setInstallProject(null)} disabled={installVersionsLoading}>Cancel</Button>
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
              ? "Already installed"
              : selectedQueuedJob ? selectedQueuedJob.status
                : installProject?.type === "datapack" && worldsLoading ? "Loading worlds…" : "Install"}
          </Button>
        </div>
    </Modal>
    </>
  );
}
