// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { ArrowLeft, ArrowRight, Box, Download, ExternalLink, UserRound } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { PageContainer } from "../components/layout/PageContainer";
import type { NavKey } from "../components/layout/Sidebar";
import { contentProviders } from "../features/content/providers";
import { formatCompactCount } from "../features/content/format";
import {
  cacheFeaturedModpacks,
  getCachedFeaturedModpacks,
  getNextFeaturedIndex,
  invalidateFeaturedModpacksCache,
  randomizeFeaturedCandidates,
  resolveFeaturedModpacks,
  type FeaturedModpack,
} from "../features/content/featured";
import type { ContentProject } from "../features/content/types";

interface TopDownloadProject {
  project: ContentProject;
  artworkUrl: string | null;
}

interface HomeProps {
  profileName: string | null;
  onNavigate: (page: NavKey) => void;
  onProjectOpen: (project: ContentProject) => void;
  reducedMotion: boolean;
  initialSessionState?: HomeSessionState;
  onSessionStateChange?: (state: HomeSessionState) => void;
}

export interface HomeSessionState {
  currentSlide: number;
}

export function Home({ profileName, onNavigate, onProjectOpen, reducedMotion, initialSessionState, onSessionStateChange }: HomeProps) {
  const { t, i18n } = useTranslation("navigation");
  const [topDownloadProjects, setTopDownloadProjects] = useState<TopDownloadProject[]>([]);
  const [topDownloadsLoading, setTopDownloadsLoading] = useState(true);
  const [topDownloadsError, setTopDownloadsError] = useState<string | null>(null);
  const [homeContentReload, setHomeContentReload] = useState(0);
  const [failedArtwork, setFailedArtwork] = useState<string[]>([]);
  const [featuredProjects, setFeaturedProjects] = useState<FeaturedModpack[]>(() => getCachedFeaturedModpacks()?.projects ?? []);
  const [featuredLoading, setFeaturedLoading] = useState(() => getCachedFeaturedModpacks() === null);
  const [featuredError, setFeaturedError] = useState<string | null>(null);
  const [currentSlide, setCurrentSlide] = useState(initialSessionState?.currentSlide ?? 0);
  const [artworkIndexes, setArtworkIndexes] = useState<Record<string, number>>({});
  const [carouselHovered, setCarouselHovered] = useState(false);
  const [carouselFocused, setCarouselFocused] = useState(false);
  const [systemReducedMotion, setSystemReducedMotion] = useState(false);

  useEffect(() => {
    onSessionStateChange?.({ currentSlide });
  }, [currentSlide, onSessionStateChange]);

  useEffect(() => {
    const controller = new AbortController();
    setTopDownloadsLoading(true);
    setTopDownloadsError(null);
    const cached = getCachedFeaturedModpacks();
    if (cached) setFeaturedProjects(cached.projects);
    setFeaturedLoading(!cached);
    setFeaturedError(null);

    const loadHomeContent = async () => {
      let searchLoaded = false;
      try {
        const { projects } = await contentProviders.modrinth.searchProjects({
          query: "",
          projectType: "modpack",
          sort: "downloads",
          limit: 100,
          offset: 0,
        }, controller.signal);
        if (controller.signal.aborted) return;
        searchLoaded = true;
        const distinctProjects = [...new Map(projects.map((project) => [project.id, project])).values()];
        setTopDownloadProjects(distinctProjects.slice(0, 12).map((project) => ({
          project,
          artworkUrl: project.gallery?.find((image) => image.featured)?.url
            ?? project.gallery?.[0]?.url
            ?? project.iconUrl,
        })));
        setFailedArtwork([]);
        setTopDownloadsError(null);
        setTopDownloadsLoading(false);

        if (cached) return;
        const shuffledCandidates = randomizeFeaturedCandidates(distinctProjects);
        const featured = await resolveFeaturedModpacks(contentProviders.modrinth, shuffledCandidates, controller.signal);
        if (controller.signal.aborted) return;
        if (featured.length === 0) throw new Error("No featured projects with usable artwork were found.");
        cacheFeaturedModpacks(featured);
        setFeaturedProjects(featured);
        setCurrentSlide(0);
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        console.warn("Unable to load Home content.", error);
        if (!searchLoaded) setTopDownloadsError("home.topDownloadsLoadFailed");
        if (!cached) setFeaturedError("home.featuredLoadFailed");
        else setFeaturedError("home.cachedFeaturedRefreshFailed");
      } finally {
        if (!controller.signal.aborted) {
          setFeaturedLoading(false);
          setTopDownloadsLoading(false);
        }
      }
    };
    void loadHomeContent();
    const refreshInterval = window.setInterval(() => setHomeContentReload((value) => value + 1), 30 * 60 * 1000);
    return () => {
      controller.abort();
      window.clearInterval(refreshInterval);
    };
  }, [homeContentReload]);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const updatePreference = () => setSystemReducedMotion(mediaQuery.matches);
    updatePreference();
    mediaQuery.addEventListener("change", updatePreference);
    return () => mediaQuery.removeEventListener("change", updatePreference);
  }, []);

  useEffect(() => {
    if (currentSlide >= featuredProjects.length) setCurrentSlide(0);
  }, [currentSlide, featuredProjects.length]);

  useEffect(() => {
    if (featuredProjects.length < 2 || carouselHovered || carouselFocused || reducedMotion || systemReducedMotion) return;
    const timeout = window.setTimeout(() => {
      setCurrentSlide((index) => getNextFeaturedIndex(index, 1, featuredProjects.length));
    }, 7000);
    return () => window.clearTimeout(timeout);
  }, [carouselFocused, carouselHovered, currentSlide, featuredProjects.length, reducedMotion, systemReducedMotion]);

  const activeFeatured = featuredProjects[currentSlide] ?? null;
  const activeArtworkIndex = activeFeatured ? artworkIndexes[activeFeatured.project.id] ?? 0 : 0;
  const activeArtworkUrl = activeFeatured?.artworkUrls[activeArtworkIndex] ?? null;

  const advanceArtwork = (projectId: string) => {
    setArtworkIndexes((indexes) => ({ ...indexes, [projectId]: (indexes[projectId] ?? 0) + 1 }));
  };

  const retryHomeContent = () => {
    invalidateFeaturedModpacksCache();
    setHomeContentReload((value) => value + 1);
  };

  return (
    <PageContainer className="home-page">
      <div className="home-layout">
        <div className="home-main-column">
          <header className="home-welcome">
            <h1>{t("home.greetingPrefix", { greeting: t(`home.${new Date().getHours() < 12 ? "morning" : new Date().getHours() < 17 ? "afternoon" : "evening"}`) })}<span>{profileName || t("home.defaultPlayer")}</span></h1>
            <p>{t("home.welcomePrompt")}</p>
          </header>

            <section className="featured-modpack-section" aria-label={t("home.featuredProjectsLabel", { provider: "Modrinth" })}>
            {featuredProjects.length > 0 && activeFeatured ? (
              <div
                className={`featured-modpack-carousel${activeArtworkUrl ? "" : " is-artwork-unavailable"}`}
                role="group"
                aria-roledescription={t("home.carousel")}
                onMouseEnter={() => setCarouselHovered(true)}
                onMouseLeave={() => setCarouselHovered(false)}
                onFocusCapture={() => setCarouselFocused(true)}
                onBlurCapture={(event) => {
                  if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                    setCarouselFocused(false);
                  }
                }}
              >
                {activeArtworkUrl ? (
                  <img
                    key={`${activeFeatured.project.id}:${activeArtworkUrl}`}
                    className="featured-modpack-artwork"
                    src={activeArtworkUrl}
                    alt=""
                    fetchPriority="high"
                    decoding="async"
                    onError={() => advanceArtwork(activeFeatured.project.id)}
                    onLoad={(event) => {
                      const image = event.currentTarget;
                      if (activeArtworkIndex < activeFeatured.artworkUrls.length - 1
                        && image.naturalWidth < image.naturalHeight * 1.15
                        && activeArtworkUrl !== activeFeatured.project.iconUrl) {
                        advanceArtwork(activeFeatured.project.id);
                      }
                    }}
                  />
                ) : null}
                <div className="featured-modpack-overlay" />
                <div
                  className="featured-modpack-content"
                  key={activeFeatured.project.id}
                  role="group"
                  aria-roledescription={t("home.slide")}
                  aria-label={t("home.slidePosition", { position: new Intl.NumberFormat(i18n.language).format(currentSlide + 1), count: new Intl.NumberFormat(i18n.language).format(featuredProjects.length), title: activeFeatured.project.title })}
                >
                  <span className="featured-modpack-label">{t("home.featuredModpack")}</span>
                  <h2>{activeFeatured.project.title}</h2>
                  <p>{activeFeatured.project.description}</p>
                  <button
                    type="button"
                    className="button button-primary featured-modpack-explore"
                    onClick={() => onProjectOpen(activeFeatured.project)}
                  >
                    {t("home.explore")} <ArrowRight size={16} aria-hidden="true" />
                  </button>
                </div>
                {featuredProjects.length > 1 ? (
                  <div className="featured-modpack-controls" aria-label={t("home.featuredNavigation")}>
                    <button
                      type="button"
                      className="featured-modpack-arrow"
                      aria-label={t("home.previousFeaturedModpack")}
                      onClick={() => setCurrentSlide((index) => getNextFeaturedIndex(index, -1, featuredProjects.length))}
                    >
                      <ArrowLeft size={17} aria-hidden="true" />
                    </button>
                    <div className="featured-modpack-indicators" aria-label={t("home.selectFeaturedModpack")}>
                      {featuredProjects.map(({ project }, index) => (
                        <button
                          key={project.id}
                          type="button"
                          className={`featured-modpack-indicator${index === currentSlide ? " is-active" : ""}`}
                          aria-label={t("home.showProject", { title: project.title })}
                          aria-current={index === currentSlide ? "true" : undefined}
                          onClick={() => setCurrentSlide(index)}
                        />
                      ))}
                    </div>
                    <button
                      type="button"
                      className="featured-modpack-arrow"
                      aria-label={t("home.nextFeaturedModpack")}
                      onClick={() => setCurrentSlide((index) => getNextFeaturedIndex(index, 1, featuredProjects.length))}
                    >
                      <ArrowRight size={17} aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
                {featuredError ? (
                  <div className="featured-modpack-status" role="status">
                    <span>{t(featuredError)}</span>
                    <button type="button" onClick={retryHomeContent}>{t("home.retry")}</button>
                  </div>
                ) : null}
              </div>
            ) : featuredLoading ? (
              <div className="featured-modpack-skeleton" role="status" aria-label={t("home.loadingFeaturedModpacks")}>
                <span>{t("home.findingPopularModrinthModpacks")}</span>
              </div>
            ) : featuredError ? (
              <div className="featured-modpack-empty" role="alert">
                <div><span className="featured-modpack-label">{t("home.featuredModpacks")}</span><p>{t(featuredError)}</p></div>
                <button type="button" className="button button-primary" onClick={retryHomeContent}>{t("home.retry")}</button>
              </div>
            ) : null}
          </section>

          <section className="featured-section" aria-labelledby="home-featured-title">
            <div className="section-heading-row">
              <h2 id="home-featured-title">{t("home.topDownloads")}</h2>
              <button type="button" className="browse-library-link" onClick={() => onNavigate("browse")}>{t("home.browseLibrary")} <ArrowRight size={15} aria-hidden="true" /></button>
            </div>
            {topDownloadsLoading ? <div className="featured-grid" aria-label={t("home.loadingTopDownloads")}>{Array.from({ length: 12 }, (_, index) => <div key={index} className="featured-loading" />)}</div>
              : topDownloadsError ? <div className="empty-state" role="alert"><h4>{t("home.topDownloadsUnavailable")}</h4><p>{t(topDownloadsError)}</p><button type="button" className="button button-primary" onClick={retryHomeContent}>{t("home.retry")}</button></div>
                : topDownloadProjects.length > 0 ? <div className="featured-grid">
                  {topDownloadProjects.map(({ project, artworkUrl }) => (
                    <article key={project.id} className="featured-card">
                      <button type="button" className="featured-project-open" onClick={() => onProjectOpen(project)} aria-label={t("home.viewProjectDetails", { title: project.title })}>
                        <div className="featured-art">
                          {artworkUrl && !failedArtwork.includes(artworkUrl) ? <img className="featured-art-image" src={artworkUrl} alt="" loading="lazy" decoding="async" onError={() => setFailedArtwork((current) => [...current, artworkUrl])} /> : <div className="featured-art-fallback"><Box size={30} strokeWidth={1.4} aria-hidden="true" /></div>}
                          {project.iconUrl ? <img className="featured-icon" src={project.iconUrl} alt="" loading="lazy" decoding="async" /> : null}
                        </div>
                        <div className="featured-footer"><div className="featured-copy"><h3 title={project.title}>{project.title}</h3><p title={project.description}>{project.description}</p></div></div>
                        <div className="featured-meta"><span className="meta-author"><UserRound size={14} />{project.author}</span><span className="meta-downloads"><Download size={14} />{project.downloads === null ? t("home.unavailable") : formatCompactCount(project.downloads, i18n.language)}</span></div>
                      </button>
                      <a className="featured-badge" href={project.pageUrl} target="_blank" rel="noreferrer" aria-label={t("home.openProjectOnProvider", { title: project.title, provider: project.provider })} title={t("home.openProject", { title: project.title })}><ExternalLink size={15} aria-hidden="true" /></a>
                    </article>
                  ))}
                </div>                 : <div className="empty-state"><h4>{t("home.noTopModpacks")}</h4><p>{t("home.localInstancesAvailable")}</p><button type="button" className="button button-secondary" onClick={() => onNavigate("browse")}>{t("home.browseModrinth")}</button></div>}
          </section>
        </div>
      </div>
    </PageContainer>
  );
}
