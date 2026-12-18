import { ANTIGRAVITY_CLI } from "@/lib/manual-usage"
import { useCallback, useEffect, useRef } from "react"
import { invoke, isTauri } from "@tauri-apps/api/core"
import type { PluginMeta } from "@/lib/plugin-types"
import { overviewLines } from "@/lib/overview-lines"
import {
  getEnabledPluginIds,
  type PaceNotificationSettings,
  type PluginSettings,
} from "@/lib/settings"
import type { PluginState } from "@/hooks/app/types"
import {
  commitDeliveredPaceNotifications,
  createPaceNotificationState,
  evaluatePaceNotification,
  quotaObservation,
  type PaceNotificationMilestone,
  type PaceNotificationState,
} from "@/lib/pace-notification-logic"

const LOCAL_EVALUATION_INTERVAL_MS = 5 * 60_000

type UsePaceNotificationsArgs = {
  supported: boolean
  pluginsMeta: PluginMeta[]
  pluginSettings: PluginSettings | null
  pluginStates: Record<string, PluginState>
  settings: PaceNotificationSettings
}

const notificationCopy: Record<
  PaceNotificationMilestone,
  { title: string; body: string }
> = {
  almostOut: { title: "即将用尽", body: "当前周期的额度剩余不足 10%。" },
  unusedBeforeReset: { title: "额度即将重置", body: "当前额度剩余超过 50%，将在 24 小时内重置。" },
  closeToLimit: { title: "接近上限", body: "按当前速度，预计将在重置前接近额度上限。" },
  runningOut: { title: "预计提前用尽", body: "按当前速度，额度预计会在重置前耗尽。" },
}

export function usePaceNotifications({
  supported,
  pluginsMeta,
  pluginSettings,
  pluginStates,
  settings,
}: UsePaceNotificationsArgs) {
  const statesRef = useRef(new Map<string, PaceNotificationState>())
  const inputsRef = useRef<UsePaceNotificationsArgs | null>(null)
  const queueRef = useRef(Promise.resolve())
  const successfulRevisionsRef = useRef(new Map<string, number | null>())

  useEffect(() => {
    inputsRef.current = { supported, pluginsMeta, pluginSettings, pluginStates, settings }
    return () => { inputsRef.current = null }
  }, [supported, pluginSettings, pluginStates, pluginsMeta, settings])

  const evaluate = useCallback(() => {
    if (!supported) return
    queueRef.current = queueRef.current.then(async () => {
      const inputs = inputsRef.current
      if (!inputs?.supported) return
      const names = new Map(inputs.pluginsMeta.map((plugin) => [plugin.id, plugin.name]))
      const enabledIds = new Set(
        inputs.pluginSettings ? getEnabledPluginIds(inputs.pluginSettings) : []
      )
      const seen = new Set<string>()
      const nowMs = Date.now()

      for (const [providerId, pluginState] of Object.entries(inputs.pluginStates)) {
        if (providerId === ANTIGRAVITY_CLI || !enabledIds.has(providerId) || !pluginState.data) continue
        for (const line of overviewLines(providerId, pluginState.data.lines)) {
          if (line.type !== "progress") continue
          const key = `${providerId}:${line.label}`
          seen.add(key)
          // Preserve the previous baseline and deliveries while displaying an older snapshot.
          if (pluginState.loading || pluginState.error || pluginState.lastUpdatedAt === null) continue
          const observation = quotaObservation(line, nowMs)
          if (!observation) continue
          const evaluation = evaluatePaceNotification(
            observation,
            statesRef.current.get(key) ?? createPaceNotificationState(),
            inputs.settings
          )

          const delivered = new Set<PaceNotificationMilestone>()
          for (const milestone of evaluation.candidates) {
            // The previous post may still have been in flight during a disable or account change.
            const current = inputsRef.current
            if (!current?.supported || !current.settings[milestone] ||
              current.pluginStates[providerId] !== pluginState ||
              !current.pluginSettings || !getEnabledPluginIds(current.pluginSettings).includes(providerId) ||
              !isTauri()) continue
            const copy = notificationCopy[milestone]
            try {
              await invoke("post_pace_notification", {
                title: copy.title,
                subtitle: `${names.get(providerId) ?? pluginState.data.displayName} · ${line.label}`,
                body: copy.body,
              })
              delivered.add(milestone)
            } catch (error) {
              console.error(`Failed to post ${milestone} pace notification:`, error)
            }
          }
          statesRef.current.set(
            key,
            commitDeliveredPaceNotifications(evaluation, delivered)
          )
        }
      }

      for (const key of statesRef.current.keys()) {
        if (!seen.has(key)) statesRef.current.delete(key)
      }
    }).catch((error) => {
      console.error("Failed to evaluate pace notifications:", error)
    })
  }, [supported])

  useEffect(() => {
    let snapshotsChanged = false
    const currentIds = new Set(Object.keys(pluginStates))
    for (const [providerId, state] of Object.entries(pluginStates)) {
      const previousRevision = successfulRevisionsRef.current.get(providerId)
      if (state.lastUpdatedAt !== previousRevision) {
        successfulRevisionsRef.current.set(providerId, state.lastUpdatedAt)
        // Clearing an account snapshot must also discard its notification baseline.
        snapshotsChanged = true
      }
    }
    for (const providerId of successfulRevisionsRef.current.keys()) {
      if (!currentIds.has(providerId)) {
        successfulRevisionsRef.current.delete(providerId)
        snapshotsChanged = true
      }
    }
    if (snapshotsChanged) evaluate()
  }, [evaluate, pluginStates])

  useEffect(() => {
    // Re-evaluate when a previously disabled trigger is enabled. Disabled
    // edges are intentionally not consumed by the pure state machine.
    evaluate()
  }, [evaluate, pluginSettings, settings])

  useEffect(() => {
    if (!supported) return
    const timer = window.setInterval(evaluate, LOCAL_EVALUATION_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [evaluate, supported])
}
