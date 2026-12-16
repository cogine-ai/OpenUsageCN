import { fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MetricLine, PluginDisplayState } from "@/lib/plugin-types"
import { OverviewPage } from "@/pages/overview"
import { useAppUiStore } from "@/stores/app-ui-store"

const now = Date.parse("2026-07-14T02:00:00Z")
const hour = 3_600_000
type Progress = Extract<MetricLine, { type: "progress" }>

function reading(used: number, hoursLeft: number, overrides: Partial<Progress> = {}): Progress {
  return {
    type: "progress", label: "Weekly", used, limit: 100, format: { kind: "percent" },
    resetsAt: new Date(now + hoursLeft * hour).toISOString(), periodDurationMs: 168 * hour,
    ...overrides,
  }
}

function provider(id: string, ...lines: Progress[]): PluginDisplayState {
  return {
    meta: { id, name: id, iconUrl: "", lines: [], primaryCandidates: [] },
    data: { providerId: id, displayName: id, iconUrl: "", lines },
    loading: false, error: null, lastManualRefreshAt: null, lastUpdatedAt: now,
  }
}

function overview(plugins: PluginDisplayState[]) {
  return <OverviewPage plugins={plugins} displayMode="used" resetTimerDisplayMode="relative" />
}

describe("overview quota attention", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(now)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    useAppUiStore.getState().resetState()
  })

  it("keeps one compact summary, ranks each issue once, and opens provider details", () => {
    render(overview([
      provider("spent", reading(101, 3)),
      { ...provider("disconnected", reading(99, 12)), error: "Missing credentials" },
      provider("unused", reading(20, 24)),
      provider("fast", reading(60, 5, { label: "Session", periodDurationMs: 10 * hour })),
      provider("low", reading(95, 1)),
      provider("soon", reading(0, 2, { label: "Monthly", periodDurationMs: undefined })),
    ]))
    const section = within(screen.getByRole("region", { name: "需要关注" }))
    const toggle = section.getByRole("button", { name: "需要关注，6 项" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(section.getAllByRole("button")).toHaveLength(1)
    fireEvent.click(toggle)
    const [, low, fast, soon, unused, failed, spent] = section.getAllByRole("button")
    expect(low).toHaveTextContent("low · 每周")
    expect(low).toHaveTextContent("剩余不足 10%")
    expect(fast).toHaveTextContent("预计 3 小时 20 分钟后用尽")
    expect(soon).toHaveTextContent("soon · 每月")
    expect(soon).toHaveTextContent("2 小时后重置")
    expect(unused).toHaveTextContent("剩余 80%")
    expect(failed).toHaveTextContent("更新失败")
    expect(spent).toHaveTextContent("已用尽")
    fireEvent.click(unused)
    expect(useAppUiStore.getState().activeView).toBe("unused")
    fireEvent.click(toggle)
    expect(section.getAllByRole("button")).toHaveLength(1)
  })

  it("does not promote stale, invalid or inapplicable data, or predict before 5% elapsed", () => {
    render(overview([
      { ...provider("refreshing", reading(99, 10)), loading: true },
      { ...provider("cached", reading(100, 2)), lastUpdatedAt: null },
      provider("quiet",
        reading(20, 1, { format: { kind: "dollars" } }),
        reading(99, 1, { format: { kind: "dollars" } }),
        reading(96, -1), reading(100, 169), reading(50, 24), reading(20, 25),
        reading(10, 1, { periodDurationMs: 24 * hour }),
        reading(20, 167), reading(99, 1, { limit: 0 }),
        reading(99, 1, { resetsAt: "bad" }), reading(-1, 1)),
    ]))
    expect(screen.queryByRole("region", { name: "需要关注" })).not.toBeInTheDocument()
  })

  it("omits Cursor's combined total when independent monthly pools are shown", () => {
    render(overview([provider("cursor", ...["Total usage", "Cursor Models", "Other Models"]
      .map((label) => reading(20, 12, { label, periodDurationMs: 30 * 24 * hour })))]))
    const section = within(screen.getByRole("region", { name: "需要关注" }))
    fireEvent.click(section.getByRole("button", { name: "需要关注，2 项" }))
    expect(section.queryByText(/Total usage/)).not.toBeInTheDocument()
  })
})
