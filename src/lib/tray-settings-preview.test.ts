import { describe, expect, it } from "vitest"
import { isSameTraySettingsPreview } from "@/lib/tray-settings-preview"

const bar = (id: string, fraction: number | undefined) => ({ id, fraction })

describe("isSameTraySettingsPreview", () => {
  const base = {
    bars: [bar("a", 0.25), bar("b", 0.5)],
    providerBars: [bar("a", 0.25)],
    providerIconUrl: "/icons/a.png",
    providerText: "25%",
  }

  it("treats identical previews as the same", () => {
    expect(isSameTraySettingsPreview(base, { ...base })).toBe(true)
  })

  it("detects provider text, icon, and bar identity changes", () => {
    expect(isSameTraySettingsPreview(base, { ...base, providerText: "50%" })).toBe(false)
    expect(isSameTraySettingsPreview(base, { ...base, providerIconUrl: "/icons/b.png" })).toBe(false)
    expect(isSameTraySettingsPreview(base, { ...base, bars: [bar("a", 0.25), bar("c", 0.5)] })).toBe(false)
    expect(
      isSameTraySettingsPreview(base, {
        ...base,
        bars: [bar("a", 0.3), bar("b", 0.5)],
      }),
    ).toBe(false)
    expect(
      isSameTraySettingsPreview(base, {
        ...base,
        providerBars: [bar("a", 0.3)],
      }),
    ).toBe(false)
  })

  it("ignores bar order when lengths and ids match", () => {
    const swapped = {
      ...base,
      bars: [bar("b", 0.5), bar("a", 0.25)],
    }
    expect(isSameTraySettingsPreview(base, swapped)).toBe(false)
  })
})