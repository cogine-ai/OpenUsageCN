import { ANTIGRAVITY_CLI } from "@/lib/manual-usage"
import { useCallback } from "react"
import { useProbeEvents } from "@/hooks/use-probe-events"
import {
  type AutoUpdateIntervalMinutes,
  type PluginSettings,
} from "@/lib/settings"
import { useProbeAutoUpdate } from "@/hooks/app/use-probe-auto-update"
import { useProbeRefreshActions } from "@/hooks/app/use-probe-refresh-actions"
import { useProbeState } from "@/hooks/app/use-probe-state"
import { useOllamaPrimaryProjection } from "@/hooks/app/use-ollama-primary-projection"
import type { PluginOutput } from "@/lib/plugin-types"
import type { ProbeResultContext } from "@/hooks/use-probe-events"

type UseProbeArgs = {
  pluginSettings: PluginSettings | null
  autoUpdateInterval: AutoUpdateIntervalMinutes
  onProbeResult?: () => void
}

/** Combine scheduled refreshes, account transitions, and explicit connection verification. */
export function useProbe({
  pluginSettings,
  autoUpdateInterval,
  onProbeResult,
}: UseProbeArgs) {
  const {
    pluginStates,
    pluginStatesRef,
    setLoadingForPlugins: markLoading,
    setAccountTransitionForPlugins: markAccountTransition,
    clearAccountUsage,
    setErrorForPlugins,
    handleProbeResult,
    syncOllamaProjection,
  } = useProbeState({
    onProbeResult,
    antigravityEnabled: Boolean(pluginSettings?.order.includes(ANTIGRAVITY_CLI) && !pluginSettings.disabled.includes(ANTIGRAVITY_CLI)),
  })

  const isOllamaLoading = useCallback(() => Boolean(pluginStatesRef.current.ollama?.loading), [pluginStatesRef])
  const { reload: syncPrimary, invalidate: invalidatePrimaryRead } = useOllamaPrimaryProjection({
    enabled: Boolean(pluginSettings?.order.includes("ollama") && !pluginSettings.disabled.includes("ollama")),
    isLoading: isOllamaLoading,
    apply: syncOllamaProjection,
  })
  const setLoadingForPlugins = useCallback((ids: string[]) => {
    if (ids.includes("ollama")) invalidatePrimaryRead()
    markLoading(ids)
  }, [invalidatePrimaryRead, markLoading])
  const setAccountTransitionForPlugins = useCallback((ids: string[]) => {
    if (ids.includes("ollama")) invalidatePrimaryRead()
    markAccountTransition(ids)
  }, [invalidatePrimaryRead, markAccountTransition])
  const receiveProbeResult = useCallback((output: PluginOutput, context: ProbeResultContext) => {
    handleProbeResult(output, context)
    if (output.providerId === "ollama") void syncPrimary(true)
  }, [handleProbeResult, syncPrimary])

  /** Keep completion registration stable; individual results own provider state updates. */
  const handleBatchComplete = useCallback(() => {}, [])

  const { startBatch, verifyPlugin } = useProbeEvents({
    onResult: receiveProbeResult,
    onBatchComplete: handleBatchComplete,
    onAccountSwitch: clearAccountUsage,
  })

  /** Read the latest pending state so scheduled checks do not duplicate an in-flight refresh. */
  const isPluginLoading = useCallback(
    (id: string) => Boolean(pluginStatesRef.current[id]?.loading),
    [pluginStatesRef]
  )

  const {
    autoUpdateNextAt,
    setAutoUpdateNextAt,
    resetAutoUpdateSchedule,
  } = useProbeAutoUpdate({
    pluginSettings,
    autoUpdateInterval,
    pluginStates,
    pluginStatesRef,
    setLoadingForPlugins,
    setErrorForPlugins,
    isPluginLoading,
    startBatch,
  })

  const {
    handleRetryPlugin,
    handleAccountChangeRefresh,
    handleRefreshAll,
  } = useProbeRefreshActions({
    pluginSettings,
    pluginStatesRef,
    resetAutoUpdateSchedule,
    setLoadingForPlugins,
    setAccountTransitionForPlugins,
    setErrorForPlugins,
    startBatch,
  })

  return {
    verifyPlugin,
    pluginStates,
    setLoadingForPlugins,
    setErrorForPlugins,
    startBatch,
    autoUpdateNextAt,
    setAutoUpdateNextAt,
    handleRetryPlugin,
    handleAccountChangeRefresh,
    handleRefreshAll,
  }
}
