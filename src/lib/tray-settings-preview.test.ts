import { describe, expect, it } from "vitest"
import {
  EMPTY_TRAY_SETTINGS_PREVIEW,
  isSameTraySettingsPreview,
  type TraySettingsPreview,
} from "@/lib/tray-settings-preview"
import type { TrayPrimaryBar } from "@/lib/tray-primary-progress"

function bar(id: string, fraction?: number): TrayPrimaryBar {
  return { id, fraction, label: id }
}

function preview(overrides: Partial<TraySettingsPreview> = {}): TraySettingsPreview {
  return { ...EMPTY_TRAY_SETTINGS_PREVIEW, ...overrides }
}

describe("isSameTraySettingsPreview", () => {
  it("treats empty previews as equal", () => {
    expect(isSameTraySettingsPreview(EMPTY_TRAY_SETTINGS_PREVIEW, preview())).toBe(true)
  })

  it("detects provider text and icon changes", () => {
    const base = preview({ providerText: "12%", providerIconUrl: "/cursor.svg" })
    expect(isSameTraySettingsPreview(base, preview({ providerText: "13%" }))).toBe(false)
    expect(isSameTraySettingsPreview(base, preview({ providerIconUrl: "/codex.svg" }))).toBe(false)
  })

  it("compares bar ids and fractions in order", () => {
    const left = preview({ bars: [bar("a", 0.5), bar("b", 0.25)] })
    expect(isSameTraySettingsPreview(left, preview({ bars: [bar("a", 0.5), bar("b", 0.25)] }))).toBe(
      true,
    )
    expect(isSameTraySettingsPreview(left, preview({ bars: [bar("a", 0.5)] }))).toBe(false)
    expect(isSameTraySettingsPreview(left, preview({ bars: [bar("a", 0.6), bar("b", 0.25)] }))).toBe(
      false,
    )
    expect(isSameTraySettingsPreview(left, preview({ bars: [bar("b", 0.25), bar("a", 0.5)] }))).toBe(
      false,
    )
  })

  it("compares provider bars independently from overview bars", () => {
    const left = preview({
      bars: [bar("home", 0.1)],
      providerBars: [bar("cursor", 0.8)],
    })
    expect(
      isSameTraySettingsPreview(left, preview({
        bars: [bar("home", 0.1)],
        providerBars: [bar("cursor", 0.9)],
      })),
    ).toBe(false)
    expect(
      isSameTraySettingsPreview(left, preview({
        bars: [bar("home", 0.2)],
        providerBars: [bar("cursor", 0.8)],
      })),
    ).toBe(false)
  })
})