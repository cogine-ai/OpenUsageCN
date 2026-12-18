import { useEffect, useState } from "react"
import { invoke } from "@tauri-apps/api/core"
import type { PluginStatusPage, ProviderStatus } from "@/lib/plugin-types"

const POLL_INTERVAL_MS = 5 * 60 * 1000
const successfulStatus = new Map<string, ProviderStatus>()
const checkedAt = new Map<string, number>()
const pendingStatus = new Map<string, Promise<ProviderStatus>>()

function checkProviderStatus(pluginId: string): Promise<ProviderStatus> {
  const pending = pendingStatus.get(pluginId)
  if (pending) return pending

  const request = invoke<ProviderStatus>("get_provider_status", { pluginId })
    .then((status) => {
      checkedAt.set(pluginId, Date.now())
      successfulStatus.set(pluginId, status)
      return status
    })
    .finally(() => {
      pendingStatus.delete(pluginId)
    })
  pendingStatus.set(pluginId, request)
  return request
}

export function useProviderStatus(
  pluginId: string,
  statusPage?: PluginStatusPage
): ProviderStatus | null {
  const [statusState, setStatusState] = useState<{
    pluginId: string
    status: ProviderStatus | null
  }>(() => ({
    pluginId,
    status: statusPage ? successfulStatus.get(pluginId) ?? null : null,
  }))

  useEffect(() => {
    if (!statusPage) {
      setStatusState({ pluginId, status: null })
      return
    }

    setStatusState({
      pluginId,
      status: successfulStatus.get(pluginId) ?? null,
    })
    let active = true
    const refresh = () => {
      void checkProviderStatus(pluginId)
        .then((nextStatus) => {
          if (active) setStatusState({ pluginId, status: nextStatus })
        })
        .catch((error) => {
          console.error(`[provider-status] ${pluginId} check failed`, error)
        })
    }

    let timer: number | undefined
    const schedule = () => {
      window.clearTimeout(timer)
      if (document.hidden) return
      const last = checkedAt.get(pluginId)
      const age = last === undefined ? Infinity : Date.now() - last
      if (age >= 0 && age < POLL_INTERVAL_MS) {
        setStatusState({ pluginId, status: successfulStatus.get(pluginId) ?? null })
        timer = window.setTimeout(schedule, POLL_INTERVAL_MS - age)
        return
      }
      refresh()
      timer = window.setTimeout(schedule, POLL_INTERVAL_MS)
    }
    schedule()
    document.addEventListener("visibilitychange", schedule)
    return () => {
      active = false
      document.removeEventListener("visibilitychange", schedule)
      window.clearTimeout(timer)
    }
  }, [pluginId, statusPage])

  if (!statusPage) return null
  return statusState.pluginId === pluginId
    ? statusState.status
    : successfulStatus.get(pluginId) ?? null
}
