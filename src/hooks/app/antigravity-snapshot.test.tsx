import { act, renderHook, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { useProbeState } from "./use-probe-state"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@tauri-apps/api/core", () => ({ invoke }))

const id = "antigravity-cli"
const data = {
  providerId: id, displayName: "Antigravity", iconUrl: "",
  lines: [{ type: "progress" as const, label: "Gemini 5h", used: 5, limit: 100, format: { kind: "percent" as const }}],
}
const snapshot = { ...data, fetchedAt: "2026-10-01T09:30:00Z" }

it("restores only an enabled Antigravity cache with its real timestamp and never refreshes it", async () => {
  invoke.mockResolvedValue(snapshot)
  const {result, rerender} = renderHook((enabled) => useProbeState({ antigravityEnabled: enabled }), { initialProps: false })
  expect(invoke).not.toHaveBeenCalled()
  rerender(true)
  await waitFor(() => expect(result.current.pluginStates[id]?.lastUpdatedAt).toBe(Date.parse(snapshot.fetchedAt)))
  expect(invoke.mock.calls).toEqual([["get_antigravity_snapshot"]])
  expect(result.current.pluginStates[id]?.lastManualRefreshAt).toBeNull()
  expect(result.current.pluginStates[id]?.data?.lines).toEqual(data.lines)
})

it("does not let a late disk response overwrite an active or completed manual read", async () => {
  let finish!: (snapshot: unknown) => void
  invoke.mockReturnValueOnce(new Promise(resolve => {finish = resolve}))
  const {result} = renderHook(() => useProbeState({ antigravityEnabled: true }))
  act(() => result.current.setLoadingForPlugins([id]))
  act(() => result.current.handleProbeResult(data, {manual: true}))
  const time = result.current.pluginStates[id].lastUpdatedAt
  await act(async () => finish(snapshot))
  expect(result.current.pluginStates[id].lastUpdatedAt).toBe(time)
})
