const compactCountFormatter = new Intl.NumberFormat("en-US", {
  notation: "compact",
  compactDisplay: "short",
  maximumFractionDigits: 1,
});

export function formatCompactCount(value: number) {
  return compactCountFormatter.format(value);
}
