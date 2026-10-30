export interface SkinImageSource {
  url: string;
  cached: boolean;
}

export function getSkinImageErrorFallback(
  source: string | null,
  displayedSource: SkinImageSource | null,
): { displaySource: SkinImageSource | null; failed: boolean } {
  if (source && displayedSource?.cached) {
    return { displaySource: { url: source, cached: false }, failed: false };
  }
  return { displaySource: null, failed: true };
}
