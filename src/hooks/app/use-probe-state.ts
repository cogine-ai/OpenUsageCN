import { invoke } from "@tauri-apps/api/core"
import { ANTIGRAVITY_CLI } from "@/lib/manual-usage"
import { useCallback, useEffect, useRef, useState } from "react"
import type { PluginOutput } from "@/lib/plugin-types"
import type { PluginState } from "@/hooks/app/types"
import type { ProbeResultContext } from "@/hooks/use-probe-events"
import { ISOLATED_CONFIG_PROVIDERS, PROVIDER_CONFIG_CHANGED } from "@/lib/provider-config"
import { probeFailure } from "@/lib/probe-failure"

type UseProbeStateArgs = {
  antigravityEnabled?: boolean
  onProbeResult?: () => void
}

/** Track current checks while retaining the last successful quota and its actual freshness. */
export function useProbeState({ onProbeResult, antigravityEnabled }: UseProbeStateArgs) {
  const [pluginStates, setPluginStates] = useState<Record<string, PluginState>>({})

  const pluginStatesRef = useRef(pluginStates)
  useEffect(() => {
    pluginStatesRef.current = pluginStates
  }, [pluginStates])

  /** Update the shared ref synchronously so queued events observe the same state as the next render. */
  const updatePluginStates = useCallback(
    (
      updater: (
        previousStates: Record<string, PluginState>
      ) => Record<string, PluginState>
    ) => {
      const nextStates = updater(pluginStatesRef.current)
      pluginStatesRef.current = nextStates
      setPluginStates(nextStates)
    },
    []
  )

  // Reopen the last manual result without querying the CLI or giving it a new timestamp.
  useEffect(() => {
    if (!antigravityEnabled) return
    let active = true
    type Snapshot = Omit<PluginOutput, "iconUrl"> & { fetchedAt: string }
    invoke<Snapshot | null>("get_antigravity_snapshot").then((snapshot) => {
      if (!active || !snapshot || pluginStatesRef.current[ANTIGRAVITY_CLI]) return
      const { fetchedAt, ...row } = snapshot
      const lastUpdatedAt = Date.parse(fetchedAt)
      if (row.providerId !== ANTIGRAVITY_CLI || !Number.isFinite(lastUpdatedAt)) {
        throw new Error("Invalid Antigravity snapshot")
      }
      updatePluginStates((prev) => ({
        ...prev,
        [ANTIGRAVITY_CLI]: {
          data: { ...row, iconUrl: "" }, loading: false, error: null, lastUpdatedAt, lastManualRefreshAt: null,
        },
      }))
      onProbeResult?.()
    }).catch((error) => {
      console.error("Failed to restore Antigravity usage", error)
    })
    return () => { active = false }
  }, [antigravityEnabled, onProbeResult, updatePluginStates])

  // A saved replacement credential must never inherit another account's quota.
  useEffect(() => {
    const changed = (event: Event) => {
      const detail: unknown = (event as CustomEvent).detail
      const targeted = typeof detail === "object" && detail !== null && "providerId" in detail && detail.providerId === "muse" && "preserveLoading" in detail && typeof detail.preserveLoading === "boolean" ? detail : null
      if (targeted && "clearData" in targeted && targeted.clearData === false) return
      const id = targeted ? "muse" : detail
      if (typeof id !== "string" || !ISOLATED_CONFIG_PROVIDERS.has(id)) return
      updatePluginStates((previous) => {
        const existing = previous[id]
        if (!existing) return previous
        return { ...previous, [id]: { ...existing, data: null, loading: targeted?.preserveLoading ? existing.loading : false, lastUpdatedAt: null, lastManualRefreshAt: null } }
      })
      onProbeResult?.()
    }
    window.addEventListener(PROVIDER_CONFIG_CHANGED, changed)
    return () => window.removeEventListener(PROVIDER_CONFIG_CHANGED, changed)
  }, [onProbeResult, updatePluginStates])

  /** Drop the previous account's data when the backend commits a selection. */
  const clearAccountUsage = useCallback((id: string) => {
    updatePluginStates((previous) => {
      const existing = previous[id]
      if (!existing) return previous
      return { ...previous, [id]: { ...existing, data: null, lastUpdatedAt: null, lastManualRefreshAt: null } }
    })
    onProbeResult?.()
  }, [onProbeResult, updatePluginStates])

  /** Mark refreshes pending without discarding the existing quota or its success timestamp. */
  const setLoadingForPlugins = useCallback((ids: string[]) => {
    updatePluginStates((prev) => {
      const next = { ...prev }
      for (const id of ids) {
        const existing = prev[id]
        next[id] = {
          data: existing?.data ?? null,
          loading: true,
          error: null,
          lastErrorAt: null,
          lastManualRefreshAt: existing?.lastManualRefreshAt ?? null,
          lastUpdatedAt: existing?.lastUpdatedAt ?? null,
        }
      }
      return next
    })
  }, [updatePluginStates])

  /** Clear the previous account's quota before a replacement account is checked. */
  const setAccountTransitionForPlugins = useCallback((ids: string[]) => {
    updatePluginStates((prev) => {
      const next = { ...prev }
      for (const id of ids) {
        const existing = prev[id]
        next[id] = {
          data: null,
          loading: true,
          error: null,
          lastErrorAt: null,
          lastManualRefreshAt: existing?.lastManualRefreshAt ?? null,
          lastUpdatedAt: null,
        }
      }
      return next
    })
    onProbeResult?.()
  }, [onProbeResult, updatePluginStates])

  /** Record a failed check while preserving previously retrieved data and successful refresh times. */
  const setErrorForPlugins = useCallback((ids: string[], error: string) => {
    const now = Date.now()
    updatePluginStates((prev) => {
      const next = { ...prev }
      for (const id of ids) {
        const existing = prev[id]
        next[id] = {
          data: existing?.data ?? null,
          loading: false,
          error,
          lastErrorAt: now,
          lastManualRefreshAt: existing?.lastManualRefreshAt ?? null,
          lastUpdatedAt: existing?.lastUpdatedAt ?? null,
        }
      }
      return next
    })
    // A batch that failed to start will not send a result to redraw the tray.
    onProbeResult?.()
  }, [onProbeResult, updatePluginStates])

  /** Distinguish real success from errors and cached Claude rate-limit data when recording freshness. */
  const handleProbeResult = useCallback(
    (output: PluginOutput, { manual, invalidateCachedData }: ProbeResultContext) => {
      const errorMessage = probeFailure(output)

      const now = Date.now()
      updatePluginStates((prev) => {
        const existing = invalidateCachedData ? undefined : prev[output.providerId]
        return {
          ...prev,
          [output.providerId]: {
            data: errorMessage ? (existing?.data ?? (output.providerId === "claude" && output.lines.some((line) => line.type === "progress") ? output : null)) : output,
            loading: false,
            error: errorMessage,
            lastErrorAt: errorMessage ? now : null,
            lastManualRefreshAt: !errorMessage && manual
              ? now
              : existing?.lastManualRefreshAt ?? null,
            lastUpdatedAt: errorMessage ? (existing?.lastUpdatedAt ?? null) : now,
          },
        }
      })

      onProbeResult?.()
    },
    [onProbeResult, updatePluginStates]
  )

  /** Copy the selected account's stored quota without another request or a new success time. */
  const syncOllamaProjection = useCallback((
    projection: { data?: PluginOutput | null; error: string | null; lastUpdatedAt?: number | null },
    preserveProbeError = false,
  ) => {
    updatePluginStates((previous) => {
      const current = previous.ollama
      const error = projection.error ?? (preserveProbeError ? current?.error ?? null : null)
      return {
        ...previous,
        ollama: {
          data: current?.data ?? null,
          loading: current?.loading ?? false,
          lastManualRefreshAt: current?.lastManualRefreshAt ?? null,
          lastUpdatedAt: current?.lastUpdatedAt ?? null,
          ...projection,
          error,
          lastErrorAt: error ? Date.now() : null,
        },
      }
    })
    onProbeResult?.()
  }, [onProbeResult, updatePluginStates])

  return {
    pluginStates,
    pluginStatesRef,
    setLoadingForPlugins,
    setAccountTransitionForPlugins,
    clearAccountUsage,
    setErrorForPlugins,
    handleProbeResult,
    syncOllamaProjection,
  }
}
