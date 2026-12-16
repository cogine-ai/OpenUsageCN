import { ANTIGRAVITY_CLI } from "@/lib/manual-usage"
import { useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { useNowTicker } from "@/hooks/use-now-ticker"
import { overviewLines } from "@/lib/overview-lines"
import { quotaObservation, unusedBeforeReset, type PaceNotificationObservation } from "@/lib/pace-notification-logic"
import { formatCompactDuration } from "@/lib/pace-tooltip"
import type { PluginDisplayState } from "@/lib/plugin-types"
import { quotaForecast } from "@/lib/quota-forecast"
import { useAppUiStore } from "@/stores/app-ui-store"

const reasons = {
  low: { priority: 0, title: "即将用尽", color: "text-amber-600 dark:text-amber-400" },
  predicted: { priority: 0, title: "预计提前用尽", color: "text-amber-600 dark:text-amber-400" },
  unused: { priority: 1, title: "即将重置", color: "text-sky-700 dark:text-sky-400" },
  failed: { priority: 2, title: "更新失败", color: "text-destructive" },
  spent: { priority: 3, title: "已用尽", color: "text-muted-foreground" },
}

type Issue = { kind: keyof typeof reasons; inMs: number; detail: string }
type Item = Issue & { providerId: string; name: string; metric?: string }

function quotaIssue(reading: PaceNotificationObservation): Issue | null {
  const { used, limit, nowMs, resetsAtMs, periodDurationMs } = reading
  const inMs = resetsAtMs === null ? Infinity : resetsAtMs - nowMs
  const reset = formatCompactDuration(inMs)
  if (used >= limit) {
    return { kind: "spent", inMs, detail: reset ? `已用尽 · ${reset}后重置` : "已用尽" }
  }
  const forecast = quotaForecast({
    used, limit, resetsAtMs: resetsAtMs ?? NaN, periodDurationMs: periodDurationMs ?? undefined, now: nowMs,
  })
  if (used > limit * 0.9) {
    return { kind: "low", inMs: forecast.depletionInMs ?? inMs, detail: "剩余不足 10%" }
  }
  if (forecast.depletionInMs !== undefined) {
    const eta = formatCompactDuration(forecast.depletionInMs)
    if (eta) return { kind: "predicted", inMs: forecast.depletionInMs, detail: `预计 ${eta}后用尽` }
  }
  if (reset && unusedBeforeReset(reading)) {
    const percent = Math.round((1 - used / limit) * 100)
    const remaining = percent === 50 ? "过半" : ` ${percent}%`
    return { kind: "unused", inMs, detail: `剩余${remaining} · ${reset}后重置` }
  }
  return null
}

function attentionItems(plugins: PluginDisplayState[], nowMs: number) {
  const items: Item[] = []
  for (const { meta, data, loading, error, lastUpdatedAt } of plugins) {
    if (loading) continue
    const providerId = meta.id
    const name = providerId === "ollama" ? `${meta.name} 主账号` : meta.name
    if (error) {
      // Ollama can have working named connections without a configured primary.
      if (providerId !== "ollama" || data) {
        items.push({ providerId, name, kind: "failed", inMs: 0, detail: "更新失败" })
      }
      continue
    }
    if (!data || lastUpdatedAt === null || providerId === ANTIGRAVITY_CLI) continue
    for (const line of overviewLines(providerId, data.lines)) {
      if (line.type !== "progress" || line.format.kind === "dollars") continue
      const observation = quotaObservation(line, nowMs)
      if (!observation) continue
      const issue = quotaIssue(observation)
      if (issue) items.push({ providerId, name, metric: line.label, ...issue })
    }
  }
  return items.sort((a, b) => reasons[a.kind].priority - reasons[b.kind].priority || a.inMs - b.inMs)
}

const labels: Record<string, string> = { Session: "会话", Weekly: "每周", Monthly: "每月" }

/** Keep the overview compact, with direct links to each affected provider. */
export function QuotaAttention({ plugins }: { plugins: PluginDisplayState[] }) {
  const [expanded, setExpanded] = useState(false)
  const setActiveView = useAppUiStore((state) => state.setActiveView)
  const now = useNowTicker({
    intervalMs: 60_000,
    resetKey: plugins,
    enabled: plugins.some(({ data }) => data?.lines.some((line) => line.type === "progress" && line.resetsAt)),
  })
  const items = attentionItems(plugins, now)
  const first = items[0]
  if (!first) return null
  const reason = reasons[first.kind]
  return (
    <section aria-label="需要关注" className="mt-1 rounded-lg bg-muted/60 text-xs">
      <button type="button" aria-expanded={expanded} aria-label={`需要关注，${items.length} 项`}
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-1.5 rounded-lg px-2 py-2 text-left hover:bg-accent">
        <span className="shrink-0 font-medium">需要关注</span>
        <span className="rounded bg-background px-1 text-[10px] tabular-nums">{items.length}</span>
        <span className={`min-w-0 flex-1 truncate text-right text-[11px] ${reason.color}`}>
          {expanded ? "" : `${first.name} ${reason.title}`}
        </span>
        <ChevronDown aria-hidden className={`size-3 shrink-0 text-muted-foreground ${expanded ? "rotate-180" : ""}`} />
      </button>
      {expanded && items.map(({ providerId, name, metric, kind, detail }) => (
        <button key={`${providerId}:${metric}`} type="button" onClick={() => setActiveView(providerId)}
          className="flex w-full items-center gap-1 rounded-md px-2 py-1.5 text-left hover:bg-accent">
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{metric ? `${name} · ${labels[metric] ?? metric}` : name}</span>
            <span className={`block text-[11px] ${reasons[kind].color}`}>{detail}</span>
          </span>
          <ChevronRight aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        </button>
      ))}
    </section>
  )
}
