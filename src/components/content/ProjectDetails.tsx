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
import { useTranslation } from "react-i18next";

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

function formatDate(value: string, locale: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : new Intl.DateTimeFormat(locale).format(date);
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
  const { t, i18n } = useTranslation("content");
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [section, setSection] = useState<ProjectDetailsSection>("Overview");
  const [project, setProject] = useState(initialProject);
  const [versions, setVersions] = useState<ContentVersion[]>([]);
  const [gallery, setGallery] = useState<ContentGalleryImage[]>([]);
  const [categories, setCategories] = useState<ContentCategory[]>([]);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [versionWasSelected, setVersionWasSelected] = useState(false);
  const [creatingModpackInstance, setCreatingModpackInstance] = useState(false);
  const [loading, setLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [versionLoaderFilter, setVersionLoaderFilter] = useState("Any");
  const [versionGameFilter, setVersionGameFilter] = useState("Any");
  const [versionChannelFilter, setVersionChannelFilter] = useState<ProjectVersionChannel>("Any");

  useEffect(() => {
    const controller = new AbortController();
    const provider = contentProviders[initialProject.provider];
    setLoading(true);
    setHasError(false);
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
        if (!controller.signal.aborted) {
          console.error("Unable to load project details.", reason);
          setHasError(true);
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [initialProject.id, initialProject.provider, initialProject.type, instanceContext]);

  const selectedVersion = versions.find((version) => version.id === selectedVersionId) ?? null;
  const projectTypeLabels: Record<ContentProject["type"], string> = {
    modpack: t("projectDetails.projectTypes.modpack"),
    mod: t("projectDetails.projectTypes.mod"),
    resourcepack: t("projectDetails.projectTypes.resourcepack"),
    shader: t("projectDetails.projectTypes.shader"),
    datapack: t("projectDetails.projectTypes.datapack"),
    world: t("projectDetails.projectTypes.world"),
  };
  const versionChannelLabel = (channel: string) => {
    switch (channel.toLowerCase()) {
      case "release": return t("projectDetails.filters.release");
      case "beta": return t("projectDetails.filters.beta");
      case "alpha": return t("projectDetails.filters.alpha");
      default: return channel;
    }
  };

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
    ? t("projectDetails.versions.range", { start: availableGameVersions[0], end: availableGameVersions[availableGameVersions.length - 1] })
    : t("projectDetails.values.notSpecified");

  const projectContent = <>
    {loading ? <div className="project-details-state" role="status">{t("projectDetails.states.loading")}</div> : null}
    {!loading && hasError ? <div className="project-details-state is-error" role="alert"><strong>{t("projectDetails.states.unavailable")}</strong><span>{t("projectDetails.errors.loadFailed")}</span></div> : null}

    {!loading && !hasError && section === "Overview" ? <section className="project-details-content project-overview-content">
      {project.body?.trim()
        ? <Suspense fallback={<div className="project-details-state" role="status">{t("projectDetails.states.renderingDescription")}</div>}><MarkdownContent className="project-overview-body" content={project.body} /></Suspense>
        : <p className="project-overview-body">{project.description || t("projectDetails.values.noProjectDescription")}</p>}
      {project.categories.length ? <div className="project-overview-tags" aria-label={t("projectDetails.labels.projectCategories")}>{project.categories.map((tag) => <span key={tag}>{tag}</span>)}</div> : null}
      {gallery[0] ? <figure className="project-overview-featured"><img src={gallery.find((image) => image.featured)?.url ?? gallery[0].url} alt={gallery.find((image) => image.featured)?.title ?? project.title} /><figcaption>{gallery.find((image) => image.featured)?.title ?? project.title}</figcaption></figure> : null}
    </section> : null}

    {!loading && !hasError && section === "Versions" ? <section className="project-details-content project-versions-content">
      <div className="project-version-filters" aria-label={t("projectDetails.labels.versionFilters")}>
        <label><span>{t("projectDetails.filters.loader")}</span><AnchoredSelect ariaLabel={t("projectDetails.filters.loader")} value={versionLoaderFilter} onValueChange={setVersionLoaderFilter} options={[{ value: "Any", label: t("projectDetails.filters.anyLoader") }, ...availableLoaders.map((item) => ({ value: item, label: item }))]} /></label>
        <label><span>{t("projectDetails.filters.minecraftVersion")}</span><AnchoredSelect ariaLabel={t("projectDetails.filters.minecraftVersion")} value={versionGameFilter} onValueChange={setVersionGameFilter} options={[{ value: "Any", label: t("projectDetails.filters.anyVersion") }, ...availableGameVersions.map((item) => ({ value: item, label: item }))]} /></label>
        <label><span>{t("projectDetails.filters.channel")}</span><AnchoredSelect ariaLabel={t("projectDetails.filters.channel")} value={versionChannelFilter} onValueChange={(value) => setVersionChannelFilter(value as ProjectVersionChannel)} options={[
          { value: "Any", label: t("projectDetails.filters.anyChannel") },
          { value: "release", label: t("projectDetails.filters.release") },
          { value: "beta", label: t("projectDetails.filters.beta") },
          { value: "alpha", label: t("projectDetails.filters.alpha") },
        ]} /></label>
        <span className="project-version-count">{t("projectDetails.versions.summary", { visible: visibleVersions.length, count: versions.length })}</span>
      </div>
      {visibleVersions.length ? <div className="project-version-table-wrap"><table className="project-version-table">
        <thead><tr><th>{t("projectDetails.versions.version")}</th><th>{t("projectDetails.versions.channel")}</th><th>{t("projectDetails.versions.published")}</th><th>{t("projectDetails.versions.minecraftVersions")}</th><th>{t("projectDetails.filters.loader")}</th><th>{t("projectDetails.versions.action")}</th></tr></thead>
        <tbody>{visibleVersions.map((version) => <tr key={version.id} className={selectedVersionId === version.id ? "selected" : ""}>
          <td><strong>{version.name || version.versionNumber}</strong><small>{version.versionNumber}</small></td>
          <td><span className={`project-version-channel ${version.versionType.toLowerCase()}`}>{versionChannelLabel(version.versionType)}</span></td>
          <td>{formatDate(version.publishedAt, locale) ?? t("projectDetails.values.dateUnavailable")}</td>
          <td>{version.gameVersions.join(", ") || t("projectDetails.values.notSpecified")}</td>
          <td>{version.loaders.join(", ") || t("projectDetails.values.notSpecified")}</td>
          <td><div className="project-version-actions"><Button type="button" variant="secondary" aria-label={t("projectDetails.versions.selectVersionAria", { versionNumber: version.versionNumber })} title={t("projectDetails.versions.selectVersion")} onClick={() => { setSelectedVersionId(version.id); setVersionWasSelected(true); }}>{selectedVersionId === version.id ? <Check size={17} /> : <Tag size={17} />}</Button><Button type="button" variant="primary" aria-label={t("projectDetails.versions.installVersionAria", { versionNumber: version.versionNumber })} onClick={() => {
            setSelectedVersionId(version.id);
            setVersionWasSelected(true);
            if (project.type === "modpack") setSection("Install");
            else onInstallToInstance(project, version.id);
          }}><Download size={17} /></Button></div></td>
        </tr>)}</tbody>
      </table></div> : <div className="project-details-state">{t("projectDetails.versions.noMatches")}</div>}
    </section> : null}

    {!loading && !hasError && section === "Gallery" ? <section className="project-details-content project-gallery-content">
      {gallery.length ? <div className="project-gallery project-gallery-grid">{gallery.map((image) => <figure key={image.url}>
        <img src={image.url} alt={image.title ?? project.title} loading="lazy" />
        {image.title || image.description ? <figcaption>{image.title}{image.description ? ` · ${image.description}` : ""}</figcaption> : null}
      </figure>)}</div> : <div className="project-details-state"><Image size={24} /><strong>{t("projectDetails.gallery.empty")}</strong></div>}
    </section> : null}

    {!loading && !hasError && section === "Changelog" ? <section className="project-details-content">
      <h4>{t("projectDetails.changelog.title")}</h4>
      {selectedVersion?.changelog?.trim() ? <Suspense fallback={<div className="project-details-state" role="status">{t("projectDetails.states.renderingChangelog")}</div>}><MarkdownContent className="project-changelog" content={selectedVersion.changelog} /></Suspense> : <div className="empty-state"><h4>{t("projectDetails.changelog.emptyTitle")}</h4><p>{t("projectDetails.changelog.emptyDescription")}</p></div>}
    </section> : null}

    {!loading && !hasError && section === "Install" && project.type === "modpack" ? <section className="project-details-content project-install-content">
      <div className="project-install-heading">
        <div><h3>{t("projectDetails.install.title", { projectTitle: project.title })}</h3><p>{t("projectDetails.install.description")}</p></div>
        <Button type="button" disabled={!selectedVersion || creatingModpackInstance} onClick={() => void createAndInstallModpack()}>{creatingModpackInstance ? t("projectDetails.install.preparing") : t("projectDetails.install.createAndInstall")}</Button>
      </div>
    </section> : null}
  </>;

  return (
    <PageContainer className="project-details-page">
      <div className="project-detail-layout">
        <main className="project-detail-main">
          <button type="button" className="project-detail-back" onClick={onClose}><ArrowLeft size={19} /> {t("projectDetails.navigation.backToBrowse")}</button>
          <header className="project-detail-hero">
            {project.iconUrl ? <img className="project-detail-icon" src={project.iconUrl} alt="" /> : <div className="project-detail-icon project-detail-icon-fallback">{project.title.slice(0, 1)}</div>}
            <div className="project-detail-heading">
              <div className="project-detail-title-row"><h1>{project.title}</h1><a href={project.pageUrl} target="_blank" rel="noreferrer" aria-label={t("projectDetails.navigation.openSource")}><ExternalLink size={18} /></a></div>
              <p className="project-detail-author">{t("projectDetails.authorLine", { author: project.author || t("projectDetails.values.notSpecified"), provider: contentProviders[project.provider].name })}</p>
              <p className="project-detail-description">{project.description || t("projectDetails.values.noShortDescription")}</p>
              <div className="project-detail-chips">{project.categories.map((category) => <span key={category}>{category}</span>)}</div>
            </div>
            <Button type="button" className="project-detail-install-button" disabled={loading || !selectedVersion || creatingModpackInstance} onClick={() => {
              if (project.type === "modpack") void createAndInstallModpack();
              else onInstallToInstance(project, versionWasSelected ? selectedVersionId : null);
            }}>{creatingModpackInstance ? t("projectDetails.install.preparing") : <><Download size={19} /> {t("projectDetails.install.button")}</>}</Button>
          </header>

          <nav className="project-details-tabs project-detail-page-tabs" aria-label={t("projectDetails.labels.sections")}>
            {([
              ["Overview", "overview"],
              ["Gallery", "gallery"],
              ["Versions", "versions"],
            ] as const).map(([tab, label]) => <button key={tab} type="button" className={section === tab ? "active" : ""} onClick={() => setSection(tab)} aria-current={section === tab ? "page" : undefined}>{t(`projectDetails.sections.${label}`)}</button>)}
          </nav>
          {projectContent}
        </main>

        <aside className="project-detail-sidebar" aria-label={t("projectDetails.labels.information")}>
          <section className="project-detail-info-section project-detail-author-info">
            <h2><UserRound size={17} /> {t("projectDetails.labels.author")}</h2>
            <strong>{project.author || t("projectDetails.values.notSpecified")}</strong>
            <span>{t("projectDetails.labels.creator")}</span>
          </section>
          <section className="project-detail-info-section">
            <h2><Package size={17} /> {t("projectDetails.labels.details")}</h2>
            <dl><div><dt>{t("projectDetails.labels.source")}</dt><dd>{contentProviders[project.provider].name}</dd></div><div><dt>{t("projectDetails.labels.type")}</dt><dd>{projectTypeLabels[project.type]}</dd></div><div><dt>{t("projectDetails.labels.downloads")}</dt><dd>{project.downloads !== null ? formatCompactCount(project.downloads, locale) : t("projectDetails.values.unavailable")}</dd></div></dl>
          </section>
          <section className="project-detail-info-section">
            <h2><CalendarDays size={17} /> {t("projectDetails.labels.latestVersion")}</h2>
            {latestVersion ? <><strong>{latestVersion.versionNumber}</strong><dl><div><dt>{t("projectDetails.versions.channel")}</dt><dd>{versionChannelLabel(latestVersion.versionType)}</dd></div><div><dt>{t("projectDetails.versions.published")}</dt><dd>{formatDate(latestVersion.publishedAt, locale) ?? t("projectDetails.values.dateUnavailable")}</dd></div></dl></> : <span>{t("projectDetails.values.versionInfoUnavailable")}</span>}
          </section>
          <section className="project-detail-info-section">
            <h2><Tag size={17} /> {t("projectDetails.labels.loaders")}</h2>
            <p>{availableLoaders.length ? availableLoaders.join(", ") : project.loaders.join(", ") || t("projectDetails.values.notSpecified")}</p>
          </section>
          <section className="project-detail-info-section">
            <h2><FileText size={17} /> {t("projectDetails.labels.gameVersions")}</h2>
            <strong>{gameVersionSummary}</strong>
            <span>{t("projectDetails.project.supportedVersions", { count: availableGameVersions.length })}</span>
          </section>
          <section className="project-detail-info-section">
            <h2><Tag size={17} /> {t("projectDetails.labels.categories")}</h2>
            <div className="project-detail-sidebar-tags">{(categories.length ? categories.map((category) => category.name) : project.categories).map((category) => <span key={category}>{category}</span>)}</div>
          </section>
        </aside>
      </div>
    </PageContainer>
  );
}
