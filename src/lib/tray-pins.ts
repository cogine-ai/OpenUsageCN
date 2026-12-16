import type { PluginMeta, PluginOutput } from "./plugin-types"
import type { DisplayMode, PluginSettings } from "./settings"
import type { TrayPinReading } from "./tray-pins-icon"
import { BALANCE_LABELS } from "./tray-provider-value"
import { formatTrayPercentText } from "./tray-tooltip"

export const MAX_TRAY_PINS = 4
export type TrayPin = { providerId: string; label: string }
export type PinOption = TrayPin & { title: string }

export function samePin(a: TrayPin, b: TrayPin) {
  return a.providerId === b.providerId && a.label === b.label
}

export function normalizeTrayPins(raw: unknown): TrayPin[] {
  const pins: TrayPin[] = []
  if (!Array.isArray(raw)) return pins
  for (const item of raw) {
    if (typeof item?.providerId !== "string" || !item.providerId || typeof item.label !== "string" || !item.label) continue
    if (pins.some((p) => samePin(p, item))) continue
    pins.push({ providerId: item.providerId, label: item.label })
    if (pins.length === MAX_TRAY_PINS) break
  }
  return pins
}

export function getPinOptions(meta: PluginMeta[], settings: PluginSettings | null): PinOption[] {
  if (!settings) return []
  return settings.order.flatMap((providerId) => {
    const plugin = meta.find((m) => m.id === providerId)
    if (!plugin || settings.disabled.includes(providerId)) return []
    return plugin.lines.flatMap(({type, label}) =>
      type === "progress" || (type === "text" && BALANCE_LABELS[providerId]?.includes(label))
        ? [{ providerId, label, title: plugin.name + " · " + label }]
        : []
    )
  })
}

export function getPinReadings(
  pins: TrayPin[], meta: PluginMeta[], settings: PluginSettings | null,
  states: Record<string, {data: PluginOutput | null; error: string | null}>, mode: DisplayMode,
): TrayPinReading[] {
  if (!pins.length) return []
  const options = getPinOptions(meta, settings)
  return pins.map((pin) => {
    const {providerId, label} = pin
    const plugin = meta.find((m) => m.id === providerId)
    const state = states[providerId]
    const available = options.some((p) => samePin(p, pin)) && !state?.error && state?.data?.providerId === providerId
    const line = available && state.data?.lines.find((l) => l.label === label)
    let text = ""
    if (line && line.type === "progress" && line.limit > 0 && Number.isFinite(line.limit)) {
      text = formatTrayPercentText(mode === "used" ? line.used / line.limit : 1 - line.used / line.limit)
    } else if (line && line.type === "text" && BALANCE_LABELS[providerId]?.includes(label)) {
      text = line.value.trim()
    }
    return { providerId, label: (plugin?.name ?? providerId) + " · " + label, iconUrl: plugin?.iconUrl ?? "", text: text || "–" }
  })
}
