// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { ArrowLeft, CalendarDays, Check, Download, ExternalLink, FileText, Image, Package, Tag, UserRound } from "lucide-react";
import { AnchoredSelect } from "../ui/AnchoredSelect";
import { Button } from "../ui/Button";
import { PageContainer } from "../layout/PageContainer";
import { contentProviders } from "../../features/content/providers";
import { formatCompactCount } from "../../features/content/format";
import type { ContentCategory, ContentGalleryImage, ContentProject, ContentVersion } from "../../features/content/types";
import type { Instance } from "../../types/instance";

const MarkdownContent = lazy(() => import("./MarkdownContent").then((module) => ({ default: module.MarkdownContent })));

export type ProjectDetailsSection = "Overview" | "Versions" | "Gallery" | "Dependencies" | "Changelog" | "Install";
type ProjectVersionChannel = "Any" | "release" | "beta" | "alpha";

interface ProjectDetailsProps {
  project: ContentProject;
  instanceContext: Instance | null;
  onInstallToInstance: (project: ContentProject, preferredVersionId: string | null) => void;
  onInstallFailed: (instance: Instance | null, project: ContentProject) => void;
  onCreateModpackInstance: (project: ContentProject, versionId: string) => Promise<Instance>;
  onClose: () => void;
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Date unavailable" : date.toLocaleDateString();
}

function versionHasContentFile(version: ContentVersion, type: ContentProject["type"]) {
  if (type === "modpack") return version.files.some((candidate) => candidate.filename.toLowerCase().endsWith(".mrpack"));
  const file = version.files.find((candidate) => candidate.primary) ?? version.files[0];
  if (!file) return false;
  const filename = file.filename.toLowerCase();
  if (type === "mod") return filename.endsWith(".jar");
  return filename.endsWith(".zip");
}

function versionCompatible(version: ContentVersion, project: ContentProject, instance: Instance) {
  if (!version.gameVersions.includes(instance.minecraftVersion)) return false;
  if (project.type === "mod" || project.type === "modpack") {
    const loader = instance.loader === "vanilla" ? "minecraft" : instance.loader.toLowerCase();
    return version.loaders.some((candidate) => candidate.toLowerCase() === loader);
  }
  return true;
}

function latestCompatible(versions: ContentVersion[], project: ContentProject, instance: Instance | null) {
  const compatible = instance ? versions.filter((version) => versionCompatible(version, project, instance)) : versions;
  return compatible.find((version) => version.versionType === "release") ?? compatible[0] ?? null;
}

function compareGameVersions(left: string, right: string) {
  const leftParts = left.split(/[.-]/).map((part) => Number.parseInt(part, 10)).filter(Number.isFinite);
  const rightParts = right.split(/[.-]/).map((part) => Number.parseInt(part, 10)).filter(Number.isFinite);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.localeCompare(right);
}

export function ProjectDetails({ project: initialProject, instanceContext, onInstallToInstance, onInstallFailed, onCreateModpackInstance, onClose }: ProjectDetailsProps) {
  const [section, setSection] = useState<ProjectDetailsSection>("Overview");
  const [project, setProject] = useState(initialProject);
  const [versions, setVersions] = useState<ContentVersion[]>([]);
  const [gallery, setGallery] = useState<ContentGalleryImage[]>([]);
  const [categories, setCategories] = useState<ContentCategory[]>([]);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [versionWasSelected, setVersionWasSelected] = useState(false);
  const [creatingModpackInstance, setCreatingModpackInstance] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [versionLoaderFilter, setVersionLoaderFilter] = useState("Any");
  const [versionGameFilter, setVersionGameFilter] = useState("Any");
  const [versionChannelFilter, setVersionChannelFilter] = useState<ProjectVersionChannel>("Any");

  useEffect(() => {
    const controller = new AbortController();
    const provider = contentProviders[initialProject.provider];
    setLoading(true);
    setError(null);
    void Promise.all([
      provider.getProject(initialProject.id, controller.signal),
      provider.getVersions(initialProject.id, controller.signal),
      provider.getProjectGallery(initialProject.id, controller.signal),
      provider.getProjectCategories(initialProject.type, controller.signal),
    ])
      .then(([details, releases, images, projectCategories]) => {
        const selectedProject = { ...details, type: initialProject.type };
        const typedReleases = releases.filter((version) => versionHasContentFile(version, selectedProject.type));
        setProject(selectedProject);
        setVersions(typedReleases);
        setGallery(images);
        setCategories(projectCategories);
        const compatible = latestCompatible(typedReleases, selectedProject, instanceContext);
        setSelectedVersionId((current) => current && typedReleases.some((version) => version.id === current && (!instanceContext || versionCompatible(version, selectedProject, instanceContext)))
          ? current
          : compatible?.id ?? null);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Unable to load project details.");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [initialProject.id, initialProject.provider, initialProject.type, instanceContext]);

  const selectedVersion = versions.find((version) => version.id === selectedVersionId) ?? null;

  const createAndInstallModpack = async () => {
    if (project.type !== "modpack" || !selectedVersion || creatingModpackInstance) return;
    setCreatingModpackInstance(true);
    try {
      await onCreateModpackInstance(project, selectedVersion.id);
    } catch (reason) {
      console.error("Unable to create and install the Modrinth modpack.", reason);
      onInstallFailed(null, project);
    } finally {
      setCreatingModpackInstance(false);
    }
  };

  const latestVersion = useMemo(() => [...versions].sort((left, right) => Date.parse(right.publishedAt) - Date.parse(left.publishedAt))[0] ?? null, [versions]);
  const availableLoaders = useMemo(() => [...new Set([...project.loaders, ...versions.flatMap((version) => version.loaders)])].sort((left, right) => left.localeCompare(right)), [project.loaders, versions]);
  const availableGameVersions = useMemo(() => [...new Set([...project.gameVersions, ...versions.flatMap((version) => version.gameVersions)])].sort(compareGameVersions), [project.gameVersions, versions]);
  const visibleVersions = versions.filter((version) =>
    (versionLoaderFilter === "Any" || version.loaders.some((loader) => loader.toLowerCase() === versionLoaderFilter.toLowerCase()))
    && (versionGameFilter === "Any" || version.gameVersions.includes(versionGameFilter))
    && (versionChannelFilter === "Any" || version.versionType.toLowerCase() === versionChannelFilter));
  const gameVersionSummary = availableGameVersions.length
    ? `${availableGameVersions[0]} – ${availableGameVersions[availableGameVersions.length - 1]}`
    : "Not specified";

  const projectContent = <>
    {loading ? <div className="project-details-state" role="status">Loading project details…</div> : null}
    {!loading && error ? <div className="project-details-state is-error" role="alert"><strong>Project details unavailable</strong><span>{error}</span></div> : null}

    {!loading && !error && section === "Overview" ? <section className="project-details-content project-overview-content">
      {project.body?.trim()
        ? <Suspense fallback={<div className="project-details-state" role="status">Rendering project description…</div>}><MarkdownContent className="project-overview-body" content={project.body} /></Suspense>
        : <p className="project-overview-body">{project.description || "No project description is available."}</p>}
      {project.categories.length ? <div className="project-overview-tags" aria-label="Project categories">{project.categories.map((tag) => <span key={tag}>{tag}</span>)}</div> : null}
      {gallery[0] ? <figure className="project-overview-featured"><img src={gallery.find((image) => image.featured)?.url ?? gallery[0].url} alt={gallery.find((image) => image.featured)?.title ?? project.title} /><figcaption>{gallery.find((image) => image.featured)?.title ?? project.title}</figcaption></figure> : null}
    </section> : null}

    {!loading && !error && section === "Versions" ? <section className="project-details-content project-versions-content">
      <div className="project-version-filters" aria-label="Version filters">
        <label><span>Loader</span><AnchoredSelect ariaLabel="Loader" value={versionLoaderFilter} onValueChange={setVersionLoaderFilter} options={[{ value: "Any", label: "Any loader" }, ...availableLoaders.map((item) => ({ value: item, label: item }))]} /></label>
        <label><span>Minecraft Version</span><AnchoredSelect ariaLabel="Minecraft version" value={versionGameFilter} onValueChange={setVersionGameFilter} options={[{ value: "Any", label: "Any version" }, ...availableGameVersions.map((item) => ({ value: item, label: item }))]} /></label>
        <label><span>Channel</span><AnchoredSelect ariaLabel="Channel" value={versionChannelFilter} onValueChange={(value) => setVersionChannelFilter(value as ProjectVersionChannel)} options={[{ value: "Any", label: "Any channel" }, { value: "release", label: "Release" }, { value: "beta", label: "Beta" }, { value: "alpha", label: "Alpha" }]} /></label>
        <span className="project-version-count">{visibleVersions.length} of {versions.length} versions</span>
      </div>
      {visibleVersions.length ? <div className="project-version-table-wrap"><table className="project-version-table">
        <thead><tr><th>Version</th><th>Channel</th><th>Published</th><th>Minecraft versions</th><th>Loader</th><th>Action</th></tr></thead>
        <tbody>{visibleVersions.map((version) => <tr key={version.id} className={selectedVersionId === version.id ? "selected" : ""}>
          <td><strong>{version.name || version.versionNumber}</strong><small>{version.versionNumber}</small></td>
          <td><span className={`project-version-channel ${version.versionType.toLowerCase()}`}>{version.versionType}</span></td>
          <td>{formatDate(version.publishedAt)}</td>
          <td>{version.gameVersions.join(", ") || "Not specified"}</td>
          <td>{version.loaders.join(", ") || "Not specified"}</td>
          <td><div className="project-version-actions"><Button type="button" variant="secondary" aria-label={`Select version ${version.versionNumber}`} title="Select version" onClick={() => { setSelectedVersionId(version.id); setVersionWasSelected(true); }}>{selectedVersionId === version.id ? <Check size={17} /> : <Tag size={17} />}</Button><Button type="button" variant="primary" aria-label={`Install version ${version.versionNumber}`} onClick={() => {
            setSelectedVersionId(version.id);
            setVersionWasSelected(true);
            if (project.type === "modpack") setSection("Install");
            else onInstallToInstance(project, version.id);
          }}><Download size={17} /></Button></div></td>
        </tr>)}</tbody>
      </table></div> : <div className="project-details-state">No versions match these filters.</div>}
    </section> : null}

    {!loading && !error && section === "Gallery" ? <section className="project-details-content project-gallery-content">
      {gallery.length ? <div className="project-gallery project-gallery-grid">{gallery.map((image) => <figure key={image.url}>
        <img src={image.url} alt={image.title ?? project.title} loading="lazy" />
        {image.title || image.description ? <figcaption>{image.title}{image.description ? ` · ${image.description}` : ""}</figcaption> : null}
      </figure>)}</div> : <div className="project-details-state"><Image size={24} /><strong>No gallery images available</strong></div>}
    </section> : null}

    {!loading && !error && section === "Changelog" ? <section className="project-details-content">
      <h4>Changelog</h4>
      {selectedVersion?.changelog?.trim() ? <Suspense fallback={<div className="project-details-state" role="status">Rendering changelog…</div>}><MarkdownContent className="project-changelog" content={selectedVersion.changelog} /></Suspense> : <div className="empty-state"><h4>No changelog available.</h4><p>The provider has not supplied a changelog for the selected version.</p></div>}
    </section> : null}

    {!loading && !error && section === "Install" && project.type === "modpack" ? <section className="project-details-content project-install-content">
      <div className="project-install-heading">
        <div><h3>Install {project.title}</h3><p>Fable will create an instance using this pack's required Minecraft version and loader, then install its files.</p></div>
        <Button type="button" disabled={!selectedVersion || creatingModpackInstance} onClick={() => void createAndInstallModpack()}>{creatingModpackInstance ? "Preparing…" : "Create instance and install"}</Button>
      </div>
    </section> : null}
  </>;

  return (
    <PageContainer className="project-details-page">
      <div className="project-detail-layout">
        <main className="project-detail-main">
          <button type="button" className="project-detail-back" onClick={onClose}><ArrowLeft size={19} /> Back to Browse</button>
          <header className="project-detail-hero">
            {project.iconUrl ? <img className="project-detail-icon" src={project.iconUrl} alt="" /> : <div className="project-detail-icon project-detail-icon-fallback">{project.title.slice(0, 1)}</div>}
            <div className="project-detail-heading">
              <div className="project-detail-title-row"><h1>{project.title}</h1><a href={project.pageUrl} target="_blank" rel="noreferrer" aria-label="Open project source"><ExternalLink size={18} /></a></div>
              <p className="project-detail-author">by {project.author} <span>?</span> {contentProviders[project.provider].name}</p>
              <p className="project-detail-description">{project.description || "No short description is available."}</p>
              <div className="project-detail-chips">{project.categories.map((category) => <span key={category}>{category}</span>)}</div>
            </div>
            <Button type="button" className="project-detail-install-button" disabled={loading || !selectedVersion || creatingModpackInstance} onClick={() => {
              if (project.type === "modpack") void createAndInstallModpack();
              else onInstallToInstance(project, versionWasSelected ? selectedVersionId : null);
            }}>{creatingModpackInstance ? "Preparing…" : <><Download size={19} /> Install</>}</Button>
          </header>

          <nav className="project-details-tabs project-detail-page-tabs" aria-label="Project details sections">
            {["Overview", "Gallery", "Versions"].map((tab) => <button key={tab} type="button" className={section === tab ? "active" : ""} onClick={() => setSection(tab as ProjectDetailsSection)} aria-current={section === tab ? "page" : undefined}>{tab}</button>)}
          </nav>
          {projectContent}
        </main>

        <aside className="project-detail-sidebar" aria-label="Project information">
          <section className="project-detail-info-section project-detail-author-info">
            <h2><UserRound size={17} /> Author</h2>
            <strong>{project.author || "Not specified"}</strong>
            <span>Creator</span>
          </section>
          <section className="project-detail-info-section">
            <h2><Package size={17} /> Details</h2>
            <dl><div><dt>Source</dt><dd>{contentProviders[project.provider].name}</dd></div><div><dt>Type</dt><dd>{project.type === "modpack" ? "Modpack" : project.type}</dd></div><div><dt>Downloads</dt><dd>{project.downloads !== null ? formatCompactCount(project.downloads) : "Unavailable"}</dd></div></dl>
          </section>
          <section className="project-detail-info-section">
            <h2><CalendarDays size={17} /> Latest version</h2>
            {latestVersion ? <><strong>{latestVersion.versionNumber}</strong><dl><div><dt>Channel</dt><dd>{latestVersion.versionType}</dd></div><div><dt>Published</dt><dd>{formatDate(latestVersion.publishedAt)}</dd></div></dl></> : <span>Version information unavailable</span>}
          </section>
          <section className="project-detail-info-section">
            <h2><Tag size={17} /> Loaders</h2>
            <p>{availableLoaders.length ? availableLoaders.join(", ") : project.loaders.join(", ") || "Not specified"}</p>
          </section>
          <section className="project-detail-info-section">
            <h2><FileText size={17} /> Game versions</h2>
            <strong>{gameVersionSummary}</strong>
            <span>{availableGameVersions.length} supported {availableGameVersions.length === 1 ? "version" : "versions"}</span>
          </section>
          <section className="project-detail-info-section">
            <h2><Tag size={17} /> Categories</h2>
            <div className="project-detail-sidebar-tags">{(categories.length ? categories.map((category) => category.name) : project.categories).map((category) => <span key={category}>{category}</span>)}</div>
          </section>
        </aside>
      </div>
    </PageContainer>
  );
}
