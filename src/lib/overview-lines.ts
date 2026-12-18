import type { ManifestLine, MetricLine } from "@/lib/plugin-types"

/** Omits Cursor's percentage total only when both independent monthly pools are available. */
export function overviewLines<T extends MetricLine | ManifestLine>(
  providerId: string, lines: T[], available: (MetricLine | ManifestLine)[] = lines
): T[] {
  if (providerId !== "cursor") return lines
  const hasMonthlyPools = ["Cursor Models", "Other Models"].every((label) =>
    available.some((line) => line.type === "progress" && line.label === label)
  )
  const hasDollarTotal = available.some((line) =>
    line.type === "progress" && line.label === "Total usage" &&
    "format" in line && line.format.kind === "dollars"
  )
  return hasMonthlyPools && !hasDollarTotal ? lines.filter((line) => line.label !== "Total usage") : lines
}
