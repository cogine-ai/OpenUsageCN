import { useCallback, useEffect, useRef, useState } from "react"
import { resolveResource } from "@tauri-apps/api/path"
import { TrayIcon } from "@tauri-apps/api/tray"
import type { PluginMeta } from "@/lib/plugin-types"
import type { DisplayMode, MenubarIconStyle, MenubarMetric, PluginSettings } from "@/lib/settings"
import { getEnabledPluginIds } from "@/lib/settings"
import { getTrayIconSizePx, renderTrayBarsIcon } from "@/lib/tray-bars-icon"
import { getTrayPrimaryBars, type TrayPrimaryBar } from "@/lib/tray-primary-progress"
import { getTrayProviderText } from "@/lib/tray-provider-value"
import { useTrayPins, type TrayPinSettings } from "./use-tray-pins"
import { renderTrayPinsIcon } from "@/lib/tray-pins-icon"
import { formatTrayTooltip } from "@/lib/tray-tooltip"
import type { PluginState } from "@/hooks/app/types"

type TrayUpdateReason = "probe" | "settings" | "init"

type UseTrayIconArgs = {
  dynamicTrayIconSettings: boolean
  nativeTrayTitle: boolean
  pluginsMeta: PluginMeta[]
  pluginSettings: PluginSettings | null
  pluginStates: Record<string, PluginState>
  displayMode: DisplayMode
  menubarIconStyle: MenubarIconStyle
  menubarMetric: MenubarMetric
  activeView: string
}

export type TraySettingsPreview = {
  pinSettings?: TrayPinSettings
  bars: TrayPrimaryBar[]
  providerBars: TrayPrimaryBar[]
  providerIconUrl?: string
  providerText: string
}

const EMPTY_TRAY_SETTINGS_PREVIEW: TraySettingsPreview = {
  bars: [],
  providerBars: [],
  providerText: "",
}

function isSameTraySettingsPreview(a: TraySettingsPreview, b: TraySettingsPreview): boolean {
  if (a.providerIconUrl !== b.providerIconUrl) return false
  if (a.providerText !== b.providerText) return false
  if (a.bars.length !== b.bars.length) return false
  if (a.providerBars.length !== b.providerBars.length) return false
  for (let i = 0; i < a.bars.length; i += 1) {
    if (a.bars[i]?.id !== b.bars[i]?.id) return false
    if (a.bars[i]?.fraction !== b.bars[i]?.fraction) return false
  }
  for (let i = 0; i < a.providerBars.length; i += 1) {
    if (a.providerBars[i]?.id !== b.providerBars[i]?.id) return false
    if (a.providerBars[i]?.fraction !== b.providerBars[i]?.fraction) return false
  }
  return true
}

export function useTrayIcon({
  dynamicTrayIconSettings,
  nativeTrayTitle,
  pluginsMeta,
  pluginSettings,
  pluginStates,
  displayMode,
  menubarIconStyle,
  menubarMetric,
  activeView,
}: UseTrayIconArgs) {
  const pinSettings = useTrayPins(dynamicTrayIconSettings, pluginsMeta, pluginSettings, pluginStates, displayMode)
  const readingsRef = useRef(pinSettings.readings)
  const lastUpdate = useRef<string | null>(null)
  useEffect(() => { readingsRef.current = pinSettings.readings }, [pinSettings.readings])
  const trayRef = useRef<TrayIcon | null>(null)
  const trayAppIconPathRef = useRef<string | null>(null)
  const trayUpdateTimerRef = useRef<number | null>(null)
  const trayUpdatePendingRef = useRef(false)
  const trayUpdateQueuedRef = useRef(false)
  const [trayReady, setTrayReady] = useState(false)
  const [traySettingsPreview, setTraySettingsPreview] = useState<TraySettingsPreview>(
    EMPTY_TRAY_SETTINGS_PREVIEW
  )

  const pluginsMetaRef = useRef(pluginsMeta)
  const pluginSettingsRef = useRef(pluginSettings)
  const pluginStatesRef = useRef(pluginStates)
  const displayModeRef = useRef(displayMode)
  const menubarIconStyleRef = useRef(menubarIconStyle)
  const menubarMetricRef = useRef(menubarMetric)
  const activeViewRef = useRef(activeView)
  const lastTrayProviderIdRef = useRef<string | null>(null)

  useEffect(() => {
    pluginsMetaRef.current = pluginsMeta
  }, [pluginsMeta])

  useEffect(() => {
    pluginSettingsRef.current = pluginSettings
  }, [pluginSettings])

  useEffect(() => {
    pluginStatesRef.current = pluginStates
  }, [pluginStates])

  useEffect(() => {
    displayModeRef.current = displayMode
  }, [displayMode])

  useEffect(() => {
    menubarIconStyleRef.current = menubarIconStyle
  }, [menubarIconStyle])

  useEffect(() => {
    menubarMetricRef.current = menubarMetric
  }, [menubarMetric])

  useEffect(() => {
    activeViewRef.current = activeView
  }, [activeView])

  const scheduleTrayIconUpdate = useCallback((
    _reason: TrayUpdateReason,
    delayMs = 0,
  ) => {
    if (!dynamicTrayIconSettings) return

    if (trayUpdateTimerRef.current !== null) {
      window.clearTimeout(trayUpdateTimerRef.current)
      trayUpdateTimerRef.current = null
    }

    trayUpdateTimerRef.current = window.setTimeout(() => {
      trayUpdateTimerRef.current = null
      if (trayUpdatePendingRef.current) {
        trayUpdateQueuedRef.current = true
        return
      }
      trayUpdatePendingRef.current = true

      const finalizeUpdate = () => {
        trayUpdatePendingRef.current = false
        if (!trayUpdateQueuedRef.current) return
        trayUpdateQueuedRef.current = false
        scheduleTrayIconUpdate("probe", 0)
      }

      const tray = trayRef.current
      if (!tray) {
        finalizeUpdate()
        return
      }

      const maybeSetTitle = (tray as TrayIcon & { setTitle?: (value: string) => Promise<void> }).setTitle
      const setTitleFn =
        typeof maybeSetTitle === "function" ? (value: string) => maybeSetTitle.call(tray, value) : null
      const setTrayTitle = (title: string) => {
        if (!nativeTrayTitle) return Promise.resolve()
        if (setTitleFn) return setTitleFn(title)
        return Promise.reject(new Error("Native tray titles are supported but unavailable"))
      }

      const maybeSetTooltip = (tray as TrayIcon & { setTooltip?: (value: string) => Promise<void> }).setTooltip
      const setTooltipFn =
        typeof maybeSetTooltip === "function" ? (value: string) => maybeSetTooltip.call(tray, value) : null
      const setTrayTooltip = (tooltip: string) => {
        if (setTooltipFn) {
          return setTooltipFn(tooltip)
        }
        return Promise.resolve()
      }

      const restoreAppIcon = () => {
        lastUpdate.current = null
        const appIconPath = trayAppIconPathRef.current
        if (appIconPath) {
          Promise.all([
            tray.setIcon(appIconPath),
            tray.setIconAsTemplate(true),
            setTrayTitle(""),
            setTrayTooltip("OpenUsageCN"),
          ])
            .catch((e) => {
              console.error("Failed to restore tray app icon:", e)
            })
            .finally(() => {
              finalizeUpdate()
            })
        } else {
          finalizeUpdate()
        }
      }

      const currentSettings = pluginSettingsRef.current
      if (!currentSettings) {
        setTraySettingsPreview(EMPTY_TRAY_SETTINGS_PREVIEW)
        restoreAppIcon()
        return
      }

      const enabledPluginIds = getEnabledPluginIds(currentSettings)
      if (enabledPluginIds.length === 0) {
        setTraySettingsPreview(EMPTY_TRAY_SETTINGS_PREVIEW)
        restoreAppIcon()
        return
      }

      const style = menubarIconStyleRef.current
      const preferWeekly = menubarMetricRef.current === "weekly"
      const sizePx = getTrayIconSizePx(window.devicePixelRatio)
      const nextActiveView = activeViewRef.current
      const activeProviderId =
        nextActiveView !== "home" && nextActiveView !== "settings" ? nextActiveView : null

      let trayProviderId: string | null = null
      if (activeProviderId && enabledPluginIds.includes(activeProviderId)) {
        trayProviderId = activeProviderId
      } else if (
        lastTrayProviderIdRef.current &&
        enabledPluginIds.includes(lastTrayProviderIdRef.current)
      ) {
        trayProviderId = lastTrayProviderIdRef.current
      } else {
        trayProviderId = enabledPluginIds[0] ?? null
      }

      const barsForPreview = getTrayPrimaryBars({
        pluginsMeta: pluginsMetaRef.current,
        pluginSettings: currentSettings,
        pluginStates: pluginStatesRef.current,
        maxBars: 4,
        displayMode: displayModeRef.current,
        preferWeekly,
      })

      const providerBars = trayProviderId
        ? getTrayPrimaryBars({
            pluginsMeta: pluginsMetaRef.current,
            pluginSettings: currentSettings,
            pluginStates: pluginStatesRef.current,
            maxBars: 1,
            displayMode: displayModeRef.current,
            pluginId: trayProviderId,
            preferWeekly,
          })
        : []

      const providerIconUrl = trayProviderId
        ? pluginsMetaRef.current.find((plugin) => plugin.id === trayProviderId)?.iconUrl
        : undefined
      const providerText = trayProviderId
        ? getTrayProviderText(
            trayProviderId,
            providerBars[0]?.fraction,
            pluginStatesRef.current[trayProviderId]?.data ?? null,
          )
        : ""

      const nextPreview: TraySettingsPreview = {
        bars: barsForPreview,
        providerBars,
        providerIconUrl,
        providerText,
      }
      setTraySettingsPreview((prev) =>
        isSameTraySettingsPreview(prev, nextPreview) ? prev : nextPreview
      )

      const tooltipBars = getTrayPrimaryBars({
        pluginsMeta: pluginsMetaRef.current,
        pluginSettings: currentSettings,
        pluginStates: pluginStatesRef.current,
        maxBars: 20, // Show more in tooltip
        displayMode: displayModeRef.current,
        preferWeekly,
      })
      let tooltip = formatTrayTooltip(tooltipBars, pluginsMetaRef.current, preferWeekly)
      if (trayProviderId && providerText && providerBars[0]?.fraction === undefined) {
        const providerName = pluginsMetaRef.current.find((plugin) => plugin.id === trayProviderId)?.name
        if (providerName) tooltip += `\n${providerName}: ${providerText}`
      }
      const readings = readingsRef.current
      const pinned = readings.length > 0
      if (pinned) {
        tooltip = ["OpenUsageCN", ...readings.map((r) => r.label + " · " + r.text)].join("\n")
      }

      if (style !== "bars" && trayProviderId) lastTrayProviderIdRef.current = trayProviderId

      const title = !pinned && style === "provider" ? providerText : ""
      const icon = {
        bars: style === "bars" ? barsForPreview : providerBars,
        sizePx,
        style,
        percentText: style === "provider" && !nativeTrayTitle ? providerText : undefined,
        providerIconUrl: style === "bars" ? undefined : providerIconUrl,
      }
      const signature = JSON.stringify([pinned ? readings : icon, sizePx, title, tooltip])
      if (lastUpdate.current === signature) {
        finalizeUpdate()
        return
      }
      const rendering = pinned ? renderTrayPinsIcon(readings, sizePx) : renderTrayBarsIcon(icon)
      rendering.then(async (img) => {
        try {
          await tray.setIcon(img)
          await tray.setIconAsTemplate(true)
          await setTrayTitle(title)
          await setTrayTooltip(tooltip)
          lastUpdate.current = signature
        } finally {
          await img.close?.()
        }
      }).catch((e) => {
        lastUpdate.current = null
        console.error("Failed to update tray icon:", e)
      }).finally(finalizeUpdate)
    }, delayMs)
  }, [dynamicTrayIconSettings, nativeTrayTitle])

  const trayInitializedRef = useRef(false)
  useEffect(() => {
    if (!dynamicTrayIconSettings) return
    if (trayInitializedRef.current) return
    let cancelled = false

    ;(async () => {
      try {
        const tray = await TrayIcon.getById("tray")
        if (cancelled) return
        trayRef.current = tray
        trayInitializedRef.current = true

        try {
          trayAppIconPathRef.current = await resolveResource("icons/tray-icon.png")
        } catch (e) {
          console.error("Failed to resolve tray app icon resource:", e)
        }

        if (cancelled) return
        setTrayReady(true)
      } catch (e) {
        console.error("Failed to load tray icon handle:", e)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [dynamicTrayIconSettings])

  useEffect(() => {
    if (!trayReady) return
    if (!pluginSettings) return
    if (pluginsMeta.length === 0) return
    scheduleTrayIconUpdate("init", 0)
  }, [pluginsMeta.length, pluginSettings, scheduleTrayIconUpdate, trayReady])

  useEffect(() => {
    if (!trayReady) return
    scheduleTrayIconUpdate("settings", 0)
  }, [activeView, displayMode, menubarIconStyle, menubarMetric, pinSettings.pins, scheduleTrayIconUpdate, trayReady])

  useEffect(() => {
    return () => {
      if (trayUpdateTimerRef.current !== null) {
        window.clearTimeout(trayUpdateTimerRef.current)
        trayUpdateTimerRef.current = null
      }
      trayUpdatePendingRef.current = false
      trayUpdateQueuedRef.current = false
    }
  }, [])

  return {
    scheduleTrayIconUpdate,
    traySettingsPreview: { ...traySettingsPreview, pinSettings },
  }
}
