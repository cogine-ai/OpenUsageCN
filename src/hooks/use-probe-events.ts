import { ANTIGRAVITY_CLI } from "@/lib/manual-usage"
import { useCallback, useEffect, useRef } from "react"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { invoke } from "@tauri-apps/api/core"
import { ISOLATED_CONFIG_PROVIDERS, PROVIDER_CONFIG_CHANGED } from "@/lib/provider-config"
import { probeFailure } from "@/lib/probe-failure"
import type { PluginOutput } from "@/lib/plugin-types"

type ProbeResult = {
  batchId: string
  output: PluginOutput
  invalidateCachedData?: boolean
}

type ProbeBatchComplete = {
  batchId: string
}

type ProbeBatchStarted = {
  batchId: string
  pluginIds: string[]
}

type ConnectionCommit =
  | { providerId: "muse"; previousBatchId: string | null }
  | { providerId: "cursor"; batchId: string }

function batchOrdinal(batchId: string | null, prefix: string | null, latest: number) {
  const suffix = prefix && batchId?.startsWith(prefix + ":") ? batchId.slice(prefix.length + 1) : ""
  const ordinal = /^\d+$/.test(suffix) ? Number(suffix) : 0
  return Number.isSafeInteger(ordinal) && ordinal <= latest ? ordinal : 0
}

type ProbeBatchMeta = {
  batchId: string
  ordinal: number
  manual: boolean
  previous: ProbeBatchMeta | undefined
  failed: boolean
  resultReceived: boolean
  onResult?: (output: PluginOutput) => void
  onInterrupted?: (error: Error) => void
}

export type ProbeResultContext = {
  manual: boolean
  invalidateCachedData?: boolean
}

export type StartBatchOptions = {
  manual?: boolean
  authorizeCursorDesktop?: boolean
  invalidatePreviousOnFailure?: boolean
  onResult?: (output: PluginOutput) => void
  onInterrupted?: (error: Error) => void
}

export type StartBatch = (
  pluginIds: string[],
  options?: StartBatchOptions
) => Promise<string[]>

export class ProbeVerificationCancelled extends Error {}

export class ProbeBatchStartError extends Error {
  readonly cause: unknown
  readonly pluginIds: string[]

  /** Retain the native failure and only the providers whose current check could not start. */
  constructor(cause: unknown, pluginIds: string[]) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = "ProbeBatchStartError"
    this.cause = cause
    this.pluginIds = pluginIds
  }
}

/** Limit error state updates to affected providers when the start failure carries ownership details. */
export function getProbeBatchStartFailedPluginIds(
  error: unknown,
  fallback: string[]
): string[] {
  return error instanceof ProbeBatchStartError ? error.pluginIds : fallback
}

type UseProbeEventsOptions = {
  onResult: (output: PluginOutput, context: ProbeResultContext) => void
  onBatchComplete: () => void
  onAccountSwitch?: (providerId: string) => void
}

/** Deliver only each provider's latest check and cancel verification when its ownership changes. */
export function useProbeEvents({ onResult, onBatchComplete, onAccountSwitch }: UseProbeEventsOptions) {
  const accountSwitchHandler = useRef(onAccountSwitch)
  accountSwitchHandler.current = onAccountSwitch
  const batchPrefix = useRef<string | null>(null)
  const nextOrdinal = useRef(0)
  const lastSuccessfulOrdinal = useRef(new Map<string, number>())
  const invalidatedThroughOrdinal = useRef(new Map<string, number>())
  const connectionListenerReady = useRef<Promise<void> | null>(null)
  const activeBatchIds = useRef<Set<string>>(new Set())
  const latestBatchByProvider = useRef<Map<string, ProbeBatchMeta>>(new Map())
  const startRequestTailByProvider = useRef<Map<string, Promise<void>>>(
    new Map()
  )
  const unlisteners = useRef<UnlistenFn[]>([])
  const listenersReadyRef = useRef<Promise<void> | null>(null)
  const listenersReadyResolveRef = useRef<(() => void) | null>(null)
  const listenersReadyRejectRef = useRef<((error: unknown) => void) | null>(null)

  useEffect(() => {
    const changed = (event: Event) => {
      const id: unknown = (event as CustomEvent).detail
      if (typeof id !== "string" || !ISOLATED_CONFIG_PROVIDERS.has(id)) return
      const previous = latestBatchByProvider.current.get(id)
      lastSuccessfulOrdinal.current.delete(id)
      latestBatchByProvider.current.delete(id)
      previous?.onInterrupted?.(new ProbeVerificationCancelled("连接配置已更新，请重新检查。"))
    }
    window.addEventListener(PROVIDER_CONFIG_CHANGED, changed)
    return () => window.removeEventListener(PROVIDER_CONFIG_CHANGED, changed)
  }, [])

  // This listener outlives the connection sheet and result-callback replacements.
  useEffect(() => {
    let cancelled = false
    let unlisten: UnlistenFn | undefined
    connectionListenerReady.current = listen<ConnectionCommit>(
      "provider:connection-committed", ({ payload }) => {
        const prefix = batchPrefix.current
        const latest = nextOrdinal.current
        if (payload.providerId === "cursor") {
          // The switch batch can publish new account data. Invalidate checks
          // and snapshots that precede its selection even if it was superseded.
          const ordinal = batchOrdinal(payload.batchId, prefix, latest)
          const cutoff = Math.max(invalidatedThroughOrdinal.current.get("cursor") ?? 0, ordinal - 1)
          invalidatedThroughOrdinal.current.set("cursor", cutoff)
          if ((lastSuccessfulOrdinal.current.get("cursor") ?? 0) <= cutoff) {
            lastSuccessfulOrdinal.current.delete("cursor")
            accountSwitchHandler.current?.("cursor")
          }
          return
        }
        if (payload.providerId !== "muse") return
        const boundary = batchOrdinal(payload.previousBatchId, prefix, latest)
        const cutoff = Math.max(invalidatedThroughOrdinal.current.get("muse") ?? 0, boundary)
        invalidatedThroughOrdinal.current.set("muse", cutoff)
        const current = latestBatchByProvider.current.get("muse")
        if (current && current.ordinal <= cutoff) {
          latestBatchByProvider.current.delete("muse")
          current.onInterrupted?.(new ProbeVerificationCancelled("连接配置已更新，请重新检查。"))
        }
        // A newer successful result remains valid even if a still-newer check is pending or failed.
        const clearData = (lastSuccessfulOrdinal.current.get("muse") ?? 0) <= cutoff
        if (clearData) lastSuccessfulOrdinal.current.delete("muse")
        window.dispatchEvent(new CustomEvent(PROVIDER_CONFIG_CHANGED, { detail: {
          providerId: "muse", clearData, preserveLoading: Boolean(current && current.ordinal > cutoff && activeBatchIds.current.has(current.batchId)),
        } }))
      },
    ).then((release) => { if (cancelled) release(); else unlisten = release })
    void connectionListenerReady.current.catch(() => console.error("Failed to initialize connection commit listener"))
    return () => { cancelled = true; unlisten?.() }
  }, [])

  useEffect(() => {
    let cancelled = false

    // Create the promise that will resolve when listeners are ready
    listenersReadyRef.current = new Promise<void>((resolve, reject) => {
      listenersReadyRejectRef.current = reject
      listenersReadyResolveRef.current = resolve
    })

    // Keep setup failures observable even if no probe has yet awaited readiness.
    void listenersReadyRef.current.catch(() => {})
    /** Install result and completion listeners before allowing a native batch to start. */
    const setup = async () => {
      await connectionListenerReady.current
      if (cancelled) return
      const resultUnlisten = await listen<ProbeResult>("probe:result", (event) => {
        const latestBatch = latestBatchByProvider.current.get(
          event.payload.output.providerId
        )
        let eventBatch = latestBatch
        while (eventBatch && eventBatch.batchId !== event.payload.batchId) {
          eventBatch = eventBatch.previous
        }
        if (eventBatch) {
          eventBatch.resultReceived = true
        }
        if (
          activeBatchIds.current.has(event.payload.batchId) &&
          eventBatch !== undefined &&
          eventBatch === latestBatch &&
          eventBatch.ordinal > (invalidatedThroughOrdinal.current.get(event.payload.output.providerId) ?? 0)
        ) {
          if (probeFailure(event.payload.output) === null) lastSuccessfulOrdinal.current.set(event.payload.output.providerId, eventBatch.ordinal)
          else if (event.payload.invalidateCachedData) lastSuccessfulOrdinal.current.delete(event.payload.output.providerId)
          onResult(event.payload.output, {
            manual: latestBatch.manual,
            ...(event.payload.invalidateCachedData ? { invalidateCachedData: true } : {}),
          })
          latestBatch.onResult?.(event.payload.output)
        }
      })

      if (cancelled) {
        resultUnlisten()
        return
      }

      unlisteners.current.push(resultUnlisten)
      const completeUnlisten = await listen<ProbeBatchComplete>(
        "probe:batch-complete",
        (event) => {
          if (activeBatchIds.current.delete(event.payload.batchId)) {
            for (const batch of latestBatchByProvider.current.values()) {
              if (batch.batchId === event.payload.batchId && !batch.resultReceived) {
                batch.onInterrupted?.(new Error("检查未返回结果，请重新检查。"))
              }
            }
            onBatchComplete()
          }
        }
      )

      if (cancelled) {
        resultUnlisten()
        completeUnlisten()
        return
      }

      unlisteners.current.push(completeUnlisten)

      // Signal that listeners are ready
      listenersReadyResolveRef.current?.()
    }

    void setup().catch((error) => {
      console.error("Failed to initialize probe event listeners:", error)
      unlisteners.current.forEach((unlisten) => unlisten())
      unlisteners.current = []
      listenersReadyRejectRef.current?.(error)
    })

    return () => {
      cancelled = true
      for (const batch of latestBatchByProvider.current.values()) {
        batch.onInterrupted?.(new ProbeVerificationCancelled("连接检查已取消。"))
      }
      unlisteners.current.forEach((unlisten) => unlisten())
      unlisteners.current = []
      listenersReadyRef.current = null
      listenersReadyResolveRef.current = null
      listenersReadyRejectRef.current = null
    }
  }, [onBatchComplete, onResult])

  /** Claim ownership immediately, then serialize native starts for overlapping providers. */
  const startBatch = useCallback(async (
    pluginIds: string[],
    options: StartBatchOptions = {}
  ) => {
    if (!batchPrefix.current) batchPrefix.current = typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID() : `batch-${Date.now()}-${Math.random().toString(16).slice(2)}`
    const ordinal = ++nextOrdinal.current
    const batchId = `${batchPrefix.current}:${ordinal}`

    activeBatchIds.current.add(batchId)
    const batchMetaByProvider = new Map<string, ProbeBatchMeta>()
    for (const pluginId of new Set(pluginIds)) {
      latestBatchByProvider.current.get(pluginId)?.onInterrupted?.(new ProbeVerificationCancelled("已开始新的检查，请等待新结果。"))
      const batchMeta: ProbeBatchMeta = {
        batchId,
        ordinal,
        manual: options.manual === true,
        previous: latestBatchByProvider.current.get(pluginId),
        failed: false,
        resultReceived: false,
        onResult: options.onResult,
        onInterrupted: options.onInterrupted,
      }
      batchMetaByProvider.set(pluginId, batchMeta)
      latestBatchByProvider.current.set(pluginId, batchMeta)
    }

    const previousStartRequests = new Set<Promise<void>>()
    for (const pluginId of batchMetaByProvider.keys()) {
      const previousStartRequest = startRequestTailByProvider.current.get(pluginId)
      if (previousStartRequest) previousStartRequests.add(previousStartRequest)
    }
    let releaseStartRequest = () => {}
    const startRequest = new Promise<void>((resolve) => {
      releaseStartRequest = resolve
    })
    for (const pluginId of batchMetaByProvider.keys()) {
      startRequestTailByProvider.current.set(pluginId, startRequest)
    }

    // Claim ownership before yielding so queued results from an older batch
    // cannot arrive between the user's refresh action and listener readiness.
    try {
      if (listenersReadyRef.current) {
        await listenersReadyRef.current
      }
      // Tauri commands can execute concurrently. Register batches in the same
      // order that ownership was claimed so Rust and the UI agree on latest.
      await Promise.all(previousStartRequests)
      const result = await invoke<ProbeBatchStarted>("start_probe_batch", {
        batchId,
        pluginIds,
        ...(options.manual && pluginIds.length === 1 && pluginIds[0] === ANTIGRAVITY_CLI
          ? { manualAntigravity: true } : {}),
        ...(options.authorizeCursorDesktop ? { authorizeCursorDesktop: true } : {}),
      })
      if (options.onInterrupted && pluginIds.some((id) => !result.pluginIds.includes(id))) {
        options.onInterrupted(new Error("服务商不可用，无法检查连接。"))
      }
      for (const batchMeta of batchMetaByProvider.values()) {
        batchMeta.previous = undefined
      }
      return result.pluginIds
    } catch (error) {
      activeBatchIds.current.delete(batchId)
      const failedPluginIds: string[] = []
      for (const [pluginId, batchMeta] of batchMetaByProvider) {
        batchMeta.failed = true
        if (options.invalidatePreviousOnFailure) {
          batchMeta.previous = undefined
        }
        if (latestBatchByProvider.current.get(pluginId) !== batchMeta) continue

        if (options.invalidatePreviousOnFailure) {
          latestBatchByProvider.current.delete(pluginId)
          failedPluginIds.push(pluginId)
          continue
        }

        let previousBatch = batchMeta.previous
        while (previousBatch && (previousBatch.failed || previousBatch.ordinal <= (invalidatedThroughOrdinal.current.get(pluginId) ?? 0))) {
          previousBatch = previousBatch.previous
        }
        if (
          previousBatch &&
          !previousBatch.resultReceived &&
          activeBatchIds.current.has(previousBatch.batchId)
        ) {
          latestBatchByProvider.current.set(pluginId, previousBatch)
        } else {
          latestBatchByProvider.current.delete(pluginId)
          failedPluginIds.push(pluginId)
        }
      }
      throw new ProbeBatchStartError(error, failedPluginIds)
    } finally {
      releaseStartRequest()
      for (const pluginId of batchMetaByProvider.keys()) {
        if (startRequestTailByProvider.current.get(pluginId) === startRequest) {
          startRequestTailByProvider.current.delete(pluginId)
        }
      }
    }
  }, [])

  /** Await one manual connection check, rejecting interruption, start failure, or an overall timeout. */
  const verifyPlugin = useCallback((pluginId: string, authorizeCursorDesktop = false) => new Promise<PluginOutput>((resolve, reject) => {
    // The macOS consent sheet is user-paced. Probe deadlines begin after the
    // user responds, so the UI should keep waiting for that explicit request.
    const timer = authorizeCursorDesktop ? undefined : setTimeout(() => {
      console.error("Provider connection check timed out:", pluginId)
      reject(new Error("连接检查超时，请重试。"))
    }, 120_000)
    /** Release the verification timer before returning the current provider's result. */
    const finish = (output: PluginOutput) => { clearTimeout(timer); resolve(output) }
    /** Release the verification timer before propagating cancellation or native failure. */
    const interrupt = (error: Error) => { clearTimeout(timer); reject(error) }
    void startBatch([pluginId], { manual: true, authorizeCursorDesktop, onResult: finish, onInterrupted: interrupt }).catch(interrupt)
  }), [startBatch])

  return { startBatch, verifyPlugin }
}
