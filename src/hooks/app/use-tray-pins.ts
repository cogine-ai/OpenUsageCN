import { useEffect, useMemo, useState } from "react"
import { loadTrayPins, saveTrayPins, type DisplayMode, type PluginSettings } from "@/lib/settings"
import { getPinOptions, getPinReadings, normalizeTrayPins, type TrayPin } from "@/lib/tray-pins"
import type { PluginMeta } from "@/lib/plugin-types"
import type { PluginState } from "./types"

export function useTrayPins(
  enabled: boolean, meta: PluginMeta[], settings: PluginSettings | null,
  states: Record<string, PluginState>, mode: DisplayMode,
) {
  const [pins, setPins] = useState<TrayPin[]>([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState("")
  useEffect(() => {
    if (!enabled) return
    let active = true
    loadTrayPins().then((stored) => {
      if (active) setPins(stored)
    }).catch((e) => {
      console.error("Failed to read menu bar pins", e)
      if (active) setError("无法读取固定指标")
    }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [enabled])

  const options = useMemo(() => enabled ? getPinOptions(meta, settings) : [], [enabled, meta, settings])
  const readings = useMemo(() => getPinReadings(pins, meta, settings, states, mode), [pins, meta, settings, states, mode])

  async function change(next: TrayPin[]) {
    if (busy) return
    setBusy(true)
    setError("")
    const normalized = normalizeTrayPins(next)
    try {
      await saveTrayPins(normalized)
      setPins(normalized)
    } catch (e) {
      console.error("Failed to save menu bar pins", e)
      setError("固定指标保存失败，请重试")
    } finally {
      setBusy(false)
    }
  }

  return { pins, options, readings, busy, error, change }
}

export type TrayPinSettings = ReturnType<typeof useTrayPins>
