import { ArrowLeft, ArrowRight, Box, Compass, Download, ExternalLink, Plus, Shirt, UserRound } from "lucide-react";
import { useEffect, useState } from "react";
import { PageContainer } from "../components/layout/PageContainer";
import { QuickActions } from "../components/home/QuickActions";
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
  onCreate: () => void;
  onProjectOpen: (project: ContentProject) => void;
  reducedMotion: boolean;
}

function compactCount(value: number | null) {
  return value === null ? "Unavailable" : formatCompactCount(value);
}

function greeting() {
  const hour = new Date().getHours();
  return hour < 12 ? "Good Morning" : hour < 17 ? "Good Afternoon" : "Good Evening";
}

export function Home({ profileName, onNavigate, onCreate, onProjectOpen, reducedMotion }: HomeProps) {
  const [topDownloadProjects, setTopDownloadProjects] = useState<TopDownloadProject[]>([]);
  const [topDownloadsLoading, setTopDownloadsLoading] = useState(true);
  const [topDownloadsError, setTopDownloadsError] = useState<string | null>(null);
  const [homeContentReload, setHomeContentReload] = useState(0);
  const [failedArtwork, setFailedArtwork] = useState<string[]>([]);
  const [featuredProjects, setFeaturedProjects] = useState<FeaturedModpack[]>(() => getCachedFeaturedModpacks()?.projects ?? []);
  const [featuredLoading, setFeaturedLoading] = useState(() => getCachedFeaturedModpacks() === null);
  const [featuredError, setFeaturedError] = useState<string | null>(null);
  const [currentSlide, setCurrentSlide] = useState(0);
  const [artworkIndexes, setArtworkIndexes] = useState<Record<string, number>>({});
  const [carouselHovered, setCarouselHovered] = useState(false);
  const [carouselFocused, setCarouselFocused] = useState(false);
  const [systemReducedMotion, setSystemReducedMotion] = useState(false);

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
        if (featured.length === 0) throw new Error("No Modrinth modpacks with usable artwork were found.");
        cacheFeaturedModpacks(featured);
        setFeaturedProjects(featured);
        setCurrentSlide(0);
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : "Unable to load Modrinth modpacks.";
        if (!searchLoaded) setTopDownloadsError(message);
        if (!cached) setFeaturedError(message);
        else setFeaturedError("Showing saved featured modpacks. Refresh failed.");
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

  const actions = [
    { id: "create-instance", title: "Create New Instance", description: "Start a fresh setup", icon: Plus, onClick: onCreate },
    { id: "browse-modpacks", title: "Explore Modpacks", description: "Browse popular packs", icon: Compass, onClick: () => onNavigate("browse") },
    { id: "change-skin", title: "Change Your Skin", description: "Manage your Minecraft skins", icon: Shirt, onClick: () => onNavigate("skins") },
  ];

  return (
    <PageContainer className="home-page">
      <div className="home-layout">
        <div className="home-main-column">
          <header className="home-welcome">
            <h1>{greeting()}, <span>{profileName || "Player"}</span></h1>
            <p>What would you like to do today?</p>
          </header>

          <section className="home-quick-actions" aria-label="Quick actions">
            <QuickActions actions={actions} />
          </section>

          <section className="featured-modpack-section" aria-label="Featured Modrinth modpacks">
            {featuredProjects.length > 0 && activeFeatured ? (
              <div
                className="featured-modpack-carousel"
                role="group"
                aria-roledescription="carousel"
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
                  aria-roledescription="slide"
                  aria-label={`${currentSlide + 1} of ${featuredProjects.length}: ${activeFeatured.project.title}`}
                >
                  <span className="featured-modpack-label">Featured modpack</span>
                  <h2>{activeFeatured.project.title}</h2>
                  <p>{activeFeatured.project.description}</p>
                  <button
                    type="button"
                    className="button button-primary featured-modpack-explore"
                    onClick={() => onProjectOpen(activeFeatured.project)}
                  >
                    Explore <ArrowRight size={16} aria-hidden="true" />
                  </button>
                </div>
                {featuredProjects.length > 1 ? (
                  <div className="featured-modpack-controls" aria-label="Featured modpack navigation">
                    <button
                      type="button"
                      className="featured-modpack-arrow"
                      aria-label="Previous featured modpack"
                      onClick={() => setCurrentSlide((index) => getNextFeaturedIndex(index, -1, featuredProjects.length))}
                    >
                      <ArrowLeft size={17} aria-hidden="true" />
                    </button>
                    <div className="featured-modpack-indicators" aria-label="Select featured modpack">
                      {featuredProjects.map(({ project }, index) => (
                        <button
                          key={project.id}
                          type="button"
                          className={`featured-modpack-indicator${index === currentSlide ? " is-active" : ""}`}
                          aria-label={`Show ${project.title}`}
                          aria-current={index === currentSlide ? "true" : undefined}
                          onClick={() => setCurrentSlide(index)}
                        />
                      ))}
                    </div>
                    <button
                      type="button"
                      className="featured-modpack-arrow"
                      aria-label="Next featured modpack"
                      onClick={() => setCurrentSlide((index) => getNextFeaturedIndex(index, 1, featuredProjects.length))}
                    >
                      <ArrowRight size={17} aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
                {featuredError ? (
                  <div className="featured-modpack-status" role="status">
                    <span>{featuredError}</span>
                    <button type="button" onClick={retryHomeContent}>Retry</button>
                  </div>
                ) : null}
              </div>
            ) : featuredLoading ? (
              <div className="featured-modpack-skeleton" role="status" aria-label="Loading featured modpacks">
                <span>Finding popular Modrinth modpacks…</span>
              </div>
            ) : featuredError ? (
              <div className="featured-modpack-empty" role="alert">
                <div><span className="featured-modpack-label">Featured modpacks</span><p>{featuredError}</p></div>
                <button type="button" className="button button-primary" onClick={retryHomeContent}>Retry</button>
              </div>
            ) : null}
          </section>

          <section className="featured-section" aria-labelledby="home-featured-title">
            <div className="section-heading-row">
              <h2 id="home-featured-title">Top Downloads</h2>
              <button type="button" className="browse-library-link" onClick={() => onNavigate("browse")}>Browse Library <ArrowRight size={15} aria-hidden="true" /></button>
            </div>
            {topDownloadsLoading ? <div className="featured-grid" aria-label="Loading top downloads">{Array.from({ length: 12 }, (_, index) => <div key={index} className="featured-loading" />)}</div>
              : topDownloadsError ? <div className="empty-state" role="alert"><h4>Top downloads are unavailable.</h4><p>{topDownloadsError}</p><button type="button" className="button button-primary" onClick={retryHomeContent}>Retry</button></div>
                : topDownloadProjects.length > 0 ? <div className="featured-grid">
                  {topDownloadProjects.map(({ project, artworkUrl }) => (
                    <article key={project.id} className="featured-card">
                      <button type="button" className="featured-project-open" onClick={() => onProjectOpen(project)} aria-label={`View details for ${project.title}`}>
                        <div className="featured-art">
                          {artworkUrl && !failedArtwork.includes(artworkUrl) ? <img className="featured-art-image" src={artworkUrl} alt="" loading="lazy" decoding="async" onError={() => setFailedArtwork((current) => [...current, artworkUrl])} /> : <div className="featured-art-fallback"><Box size={30} strokeWidth={1.4} aria-hidden="true" /></div>}
                          {project.iconUrl ? <img className="featured-icon" src={project.iconUrl} alt="" loading="lazy" decoding="async" /> : null}
                        </div>
                        <div className="featured-footer"><div className="featured-copy"><h3 title={project.title}>{project.title}</h3><p title={project.description}>{project.description}</p></div></div>
                        <div className="featured-meta"><span className="meta-author"><UserRound size={14} />{project.author}</span><span className="meta-downloads"><Download size={14} />{compactCount(project.downloads)}</span></div>
                      </button>
                      <a className="featured-badge" href={project.pageUrl} target="_blank" rel="noreferrer" aria-label={`Open ${project.title} on ${project.provider}`} title={`Open ${project.title}`}><ExternalLink size={15} aria-hidden="true" /></a>
                    </article>
                  ))}
                </div> : <div className="empty-state"><h4>No top modpacks found.</h4><p>Your local instances remain available in your library.</p><button type="button" className="button button-secondary" onClick={() => onNavigate("browse")}>Browse Modrinth</button></div>}
          </section>
        </div>
      </div>
    </PageContainer>
  );
}
