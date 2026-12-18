import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useProviderStatus } from "@/hooks/use-provider-status"

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}))

const statusPage = { url: "https://status.example.com/" }

async function flushPromises() {
  await Promise.resolve()
  await Promise.resolve()
}

describe("useProviderStatus", () => {
  beforeEach(() => {
    invokeMock.mockReset()
    vi.useRealTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("does not check plugins without status metadata", () => {
    const { result } = renderHook(() => useProviderStatus("no-status"))

    expect(result.current).toBeNull()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("loads status by plugin id without sending a URL", async () => {
    invokeMock.mockResolvedValue({
      level: "degraded",
      description: "Partial outage",
      updatedAt: "2026-07-14T00:00:00Z",
    })

    const { result } = renderHook(() => useProviderStatus("status-load", statusPage))
    await act(flushPromises)

    expect(result.current?.level).toBe("degraded")
    expect(invokeMock).toHaveBeenCalledWith("get_provider_status", {
      pluginId: "status-load",
    })
  })

  it("deduplicates an in-flight check for the same plugin", async () => {
    let resolveStatus: ((status: {
      level: "degraded"
      description: string
      updatedAt: null
    }) => void) | undefined
    invokeMock.mockImplementation(
      () => new Promise((resolve) => {
        resolveStatus = resolve
      })
    )

    const first = renderHook(() => useProviderStatus("status-pending", statusPage))
    const second = renderHook(() => useProviderStatus("status-pending", statusPage))
    expect(invokeMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveStatus?.({ level: "degraded", description: "Partial outage", updatedAt: null })
      await flushPromises()
    })

    expect(first.result.current?.level).toBe("degraded")
    expect(second.result.current?.level).toBe("degraded")
  })

  it("shows a check completed while the replacement panel was hidden without polling again", async () => {
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, "hidden", "get").mockReturnValue(false)
    const incident = { level: "outage", description: "Major outage", updatedAt: null }
    let complete!: () => void
    const pending = new Promise((resolve) => {
      complete = () => resolve(incident)
    })
    invokeMock.mockReturnValueOnce(pending).mockResolvedValue(incident)

    const first = renderHook(() => useProviderStatus("status-hidden", statusPage))
    first.unmount()
    visibility.mockReturnValue(true)
    const { result } = renderHook(() => useProviderStatus("status-hidden", statusPage))
    complete()
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(result.current).toBeNull()

    visibility.mockReturnValue(false)
    act(() => { document.dispatchEvent(new Event("visibilitychange")) })
    expect(result.current).toEqual(incident)
    expect(invokeMock).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(240_000))
    expect(invokeMock).toHaveBeenCalledTimes(2)
  })

  it("keeps the last successful status when a later check fails", async () => {
    vi.useFakeTimers()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    invokeMock
      .mockResolvedValueOnce({ level: "degraded", description: "Partial outage", updatedAt: null })
      .mockRejectedValueOnce(new Error("network unavailable"))

    const { result } = renderHook(() => useProviderStatus("status-retain", statusPage))
    await act(flushPromises)
    expect(result.current?.level).toBe("degraded")

    await act(async () => {
      vi.advanceTimersByTime(5 * 60 * 1000)
      await flushPromises()
    })

    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(result.current?.level).toBe("degraded")
    expect(consoleError).toHaveBeenCalledWith(
      "[provider-status] status-retain check failed",
      expect.any(Error)
    )
  })

  it("updates a previous incident back to operational", async () => {
    vi.useFakeTimers()
    invokeMock
      .mockResolvedValueOnce({ level: "outage", description: "Major outage", updatedAt: null })
      .mockResolvedValueOnce({
        level: "operational",
        description: "All Systems Operational",
        updatedAt: null,
      })

    const { result } = renderHook(() => useProviderStatus("status-recovery", statusPage))
    await act(flushPromises)
    expect(result.current?.level).toBe("outage")

    await act(async () => {
      vi.advanceTimersByTime(5 * 60 * 1000)
      await flushPromises()
    })

    expect(result.current?.level).toBe("operational")
  })

  it("does not show the previous provider status while switching providers", async () => {
    let resolveNext: ((status: {
      level: "operational"
      description: string
      updatedAt: null
    }) => void) | undefined
    invokeMock
      .mockResolvedValueOnce({
        level: "degraded",
        description: "Partial outage",
        updatedAt: null,
      })
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveNext = resolve
        })
      )

    const { result, rerender } = renderHook(
      ({ pluginId }) => useProviderStatus(pluginId, statusPage),
      { initialProps: { pluginId: "status-switch-a" } }
    )
    await act(flushPromises)
    expect(result.current?.level).toBe("degraded")

    rerender({ pluginId: "status-switch-b" })
    expect(result.current).toBeNull()

    await act(async () => {
      resolveNext?.({
        level: "operational",
        description: "All Systems Operational",
        updatedAt: null,
      })
      await flushPromises()
    })
    expect(result.current?.level).toBe("operational")
  })
})

it("suspends service status checks in the background and shares a fresh result across panels", async () => {
  vi.useFakeTimers()
  let hidden = true
  const visibility = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden)
  try {
    invokeMock.mockReset().mockResolvedValue({ level: "operational", description: "OK", updatedAt: null })
    const first = renderHook(() => useProviderStatus("idle-check", statusPage))
    await act(() => vi.advanceTimersByTimeAsync(600000))
    expect(invokeMock).not.toHaveBeenCalled()
    hidden = false
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await flushPromises() })
    expect(invokeMock).toHaveBeenCalledTimes(1)
    first.unmount()
    renderHook(() => useProviderStatus("idle-check", statusPage))
    await act(flushPromises)
    expect(invokeMock).toHaveBeenCalledTimes(1)
    hidden = true
    act(() => { document.dispatchEvent(new Event("visibilitychange")) })
    await act(() => vi.advanceTimersByTimeAsync(600000))
    expect(invokeMock).toHaveBeenCalledTimes(1)
    hidden = false
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await flushPromises() })
    expect(invokeMock).toHaveBeenCalledTimes(2)
  } finally {
    visibility.mockRestore()
    vi.useRealTimers()
  }
})
