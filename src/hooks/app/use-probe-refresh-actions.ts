import { allowsBatchRefresh } from "@/lib/manual-usage"
import { useCallback } from "react"
import type { MutableRefObject } from "react"
import { REFRESH_COOLDOWN_MS, getEnabledPluginIds, type PluginSettings } from "@/lib/settings"
import type { PluginState } from "@/hooks/app/types"
import {
  getProbeBatchStartFailedPluginIds,
  type StartBatch,
} from "@/hooks/use-probe-events"

type UseProbeRefreshActionsArgs = {
  pluginSettings: PluginSettings | null
  pluginStatesRef: MutableRefObject<Record<string, PluginState>>
  resetAutoUpdateSchedule: () => void
  setLoadingForPlugins: (ids: string[]) => void
  setAccountTransitionForPlugins: (ids: string[]) => void
  setErrorForPlugins: (ids: string[], error: string) => void
  startBatch: StartBatch
}

export function useProbeRefreshActions({
  pluginSettings,
  pluginStatesRef,
  resetAutoUpdateSchedule,
  setLoadingForPlugins,
  setAccountTransitionForPlugins,
  setErrorForPlugins,
  startBatch,
}: UseProbeRefreshActionsArgs) {
  const startManualRefresh = useCallback(
    (ids: string[], errorMessage: string) => {
      setLoadingForPlugins(ids)
      startBatch(ids, { manual: true }).catch((error) => {
        console.error(errorMessage, error)
        const failedPluginIds = getProbeBatchStartFailedPluginIds(error, ids)
        if (failedPluginIds.length > 0) {
          setErrorForPlugins(failedPluginIds, "无法开始刷新")
        }
      })
    },
    [setLoadingForPlugins, setErrorForPlugins, startBatch]
  )

  const handleRetryPlugin = useCallback(
    (id: string) => {
      if (!allowsBatchRefresh(id) && (!pluginSettings?.order.includes(id) || pluginSettings.disabled.includes(id))) return
      const currentState = pluginStatesRef.current[id]
      if (currentState?.loading) return
      const lastManualRefreshAt = currentState?.lastManualRefreshAt
      if (!currentState?.error && lastManualRefreshAt && Date.now() - lastManualRefreshAt < REFRESH_COOLDOWN_MS) return

      resetAutoUpdateSchedule()
      startManualRefresh([id], "Failed to retry plugin:")
    },
    [pluginSettings, pluginStatesRef, resetAutoUpdateSchedule, startManualRefresh]
  )

  const handleAccountChangeRefresh = useCallback(
    (id: string) => {
      resetAutoUpdateSchedule()
      setAccountTransitionForPlugins([id])
      startBatch([id], { invalidatePreviousOnFailure: true }).catch((error) => {
        console.error("Failed to refresh plugin after account change:", error)
        const failedPluginIds = getProbeBatchStartFailedPluginIds(error, [id])
        if (failedPluginIds.length > 0) {
          setErrorForPlugins(failedPluginIds, "无法开始刷新")
        }
      })
    },
    [resetAutoUpdateSchedule, setAccountTransitionForPlugins, setErrorForPlugins, startBatch]
  )

  const handleRefreshAll = useCallback(() => {
    if (!pluginSettings) return
    const enabledIds = getEnabledPluginIds(pluginSettings).filter(allowsBatchRefresh)
    if (enabledIds.length === 0) return

    const now = Date.now()
    const eligibleIds = enabledIds.filter((id) => {
      const currentState = pluginStatesRef.current[id]
      if (currentState?.loading) return false
      const lastManualRefreshAt = currentState?.lastManualRefreshAt
      if (currentState?.error || !lastManualRefreshAt) return true
      return now - lastManualRefreshAt >= REFRESH_COOLDOWN_MS
    })
    if (eligibleIds.length === 0) return

    resetAutoUpdateSchedule()
    startManualRefresh(eligibleIds, "Failed to start refresh batch:")
  }, [pluginSettings, pluginStatesRef, resetAutoUpdateSchedule, startManualRefresh])

  return {
    handleRetryPlugin,
    handleAccountChangeRefresh,
    handleRefreshAll,
  }
}
