import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PluginState } from "@/hooks/app/types"
import type { PluginMeta } from "@/lib/plugin-types"

const { invokeMock, isTauriMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  isTauriMock: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  isTauri: isTauriMock,
}))

import { usePaceNotifications } from "@/hooks/app/use-pace-notifications"

const now = Date.parse("2026-07-14T02:00:00Z")
const plugin: PluginMeta = {
  id: "codex",
  name: "Codex",
  iconUrl: "",
  lines: [],
  primaryCandidates: [],
}
const settings = { almostOut: true, closeToLimit: true, runningOut: true }

function state(used: number, revision: number): PluginState {
  return {
    data: {
      providerId: "codex",
      displayName: "Codex",
      iconUrl: "",
      lines: [
        {
          type: "progress",
          label: "Session",
          used,
          limit: 100,
          format: { kind: "percent" },
          resetsAt: new Date(now + 5 * 3_600_000).toISOString(),
          periodDurationMs: 10 * 3_600_000,
        },
      ],
    },
    loading: false,
    error: null,
    lastManualRefreshAt: null,
    lastUpdatedAt: revision,
  }
}

describe("usePaceNotifications", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    invokeMock.mockReset()
    isTauriMock.mockReset()
    invokeMock.mockResolvedValue(undefined)
    isTauriMock.mockReturnValue(true)
    vi.spyOn(Date, "now").mockReturnValue(now)
  })

  it("uses the local timer once per weekly quota and stays quiet on restart", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const snapshot = state(20, now)
    const line = snapshot.data!.lines[0]
    if (line.type !== "progress") throw new Error("Expected a progress metric")
    line.label = "每周"
    line.periodDurationMs = 7 * 86_400_000
    line.resetsAt = new Date(now + 86_400_000 + 60_000).toISOString()
    const inputs = {
      supported: true, pluginsMeta: [plugin], pluginSettings: { order: ["codex"], disabled: [] },
      pluginStates: { codex: snapshot }, settings: { ...settings, unusedBeforeReset: true },
    }
    const first = renderHook(() => usePaceNotifications(inputs))
    await act(async () => {})
    expect(invokeMock).not.toHaveBeenCalled()
    vi.mocked(Date.now).mockReturnValue(now + 300_000)
    await act(async () => vi.advanceTimersByTimeAsync(600_000))
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith("post_pace_notification", expect.objectContaining({
      title: "额度即将重置", subtitle: "Codex · 每周",
    }))
    first.unmount()
    renderHook(() => usePaceNotifications(inputs))
    await act(async () => vi.advanceTimersByTimeAsync(300_000))
    expect(invokeMock).toHaveBeenCalledTimes(1)
  })

  it("ignores refreshes and failed caches without losing pending reminders", async () => {
    const hour = 3_600_000
    const snapshot = state(20, now)
    const line = snapshot.data!.lines[0]
    if (line.type !== "progress") throw new Error("Expected a progress metric")
    line.label = "Monthly"
    line.periodDurationMs = undefined
    line.resetsAt = new Date(now + 24 * hour + 1).toISOString()
    const warn = vi.spyOn(console, "error").mockImplementation(() => {})
    const { rerender } = renderHook(({ status, revision, enabled }) => usePaceNotifications({
      supported: true, pluginsMeta: [plugin], pluginSettings: { order: ["codex"], disabled: [] },
      pluginStates: { codex: {
        ...snapshot, loading: status === "loading", error: status === "error" ? "cached" : null,
        lastUpdatedAt: revision,
      } }, settings: { ...settings, unusedBeforeReset: enabled },
    }), { initialProps: { status: "ok", revision: now, enabled: true } })
    await act(async () => {})
    vi.mocked(Date.now).mockReturnValue(now + 60_000)
    for (const status of ["loading", "error"]) {
      rerender({ status, revision: now, enabled: true })
      await act(async () => {})
    }
    rerender({ status: "ok", revision: now + 1, enabled: false })
    await act(async () => {})
    expect(invokeMock).not.toHaveBeenCalled()
    invokeMock.mockRejectedValueOnce(new Error("macOS failed"))
    rerender({ status: "ok", revision: now + 1, enabled: true })
    await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("unusedBeforeReset"), expect.any(Error)))
    rerender({ status: "ok", revision: now + 2, enabled: true })
    await waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(2))
    rerender({ status: "ok", revision: now + 3, enabled: true })
    await act(async () => {})
    expect(invokeMock).toHaveBeenCalledTimes(2)
  })

  it("takes a new baseline when an account change clears a provider snapshot", async () => {
    const pluginSettings = { order: ["codex"], disabled: [] }
    const preferences = { ...settings, unusedBeforeReset: true }
    const snapshot = state(20, now)
    const line = snapshot.data!.lines[0]
    if (line.type !== "progress") throw new Error("Expected a progress metric")
    line.periodDurationMs = 7 * 86_400_000
    line.resetsAt = new Date(now + 86_400_001).toISOString()
    const { rerender } = renderHook((codex: PluginState) => usePaceNotifications({
      supported: true, pluginsMeta: [plugin], pluginSettings, pluginStates: { codex }, settings: preferences,
    }), { initialProps: snapshot })
    await act(async () => {})
    rerender({ ...snapshot, data: null, loading: true, lastUpdatedAt: null })
    await act(async () => {})
    vi.mocked(Date.now).mockReturnValue(now + 2)
    rerender({ ...snapshot, lastUpdatedAt: now + 2 })
    await act(async () => {})
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("primes on first data, posts a worsening edge, and skips disabled providers", async () => {
    const { rerender } = renderHook(
      ({ used, revision, disabled }) =>
        usePaceNotifications({
          supported: true,
          pluginsMeta: [plugin],
          pluginSettings: { order: ["codex"], disabled: disabled ? ["codex"] : [] },
          pluginStates: { codex: state(used, revision) },
          settings,
        }),
      { initialProps: { used: 30, revision: 1, disabled: false } }
    )

    await waitFor(() => expect(invokeMock).not.toHaveBeenCalled())
    rerender({ used: 45, revision: 2, disabled: false })
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("post_pace_notification", {
        title: "接近上限",
        subtitle: "Codex · Session",
        body: "按当前速度，预计将在重置前接近额度上限。",
      })
    })

    rerender({ used: 60, revision: 3, disabled: true })
    await waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1))
  })

  it("does not evaluate or post notifications when the platform does not support them", async () => {
    const { rerender } = renderHook(
      ({ used, revision }) =>
        usePaceNotifications({
          supported: false,
          pluginsMeta: [plugin],
          pluginSettings: { order: ["codex"], disabled: [] },
          pluginStates: { codex: state(used, revision) },
          settings,
        }),
      { initialProps: { used: 30, revision: 1 } }
    )

    rerender({ used: 60, revision: 2 })
    await waitFor(() => expect(invokeMock).not.toHaveBeenCalled())
  })
})
