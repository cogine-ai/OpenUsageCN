import { describe, expect, it } from "vitest"
import { getPinOptions, getPinReadings, normalizeTrayPins } from "./tray-pins"
import type { PluginMeta, PluginOutput } from "./plugin-types"

const quota = { providerId: "codex", label: "每周" }
const cash = { providerId: "xai", label: "Prepaid Balance" }
const meta: PluginMeta[] = [
  { id: "codex", name: "Codex", iconUrl: "", primaryCandidates: ["5小时"], lines: [
    { type: "progress", label: "5小时", scope: "overview" },
    { type: "progress", label: "每周", scope: "detail" },
  ] },
  { id: "xai", name: "xAI", iconUrl: "", primaryCandidates: [], lines: [
    { type: "text", label: "Prepaid Balance", scope: "overview" },
    { type: "text", label: "Email", scope: "detail" },
  ] },
]
const settings = { order: ["xai", "codex"], disabled: [] }
const data: PluginOutput = { providerId: "codex", displayName: "Codex", iconUrl: "", lines: [
  { type: "progress", label: "每周", used: 100, limit: 100, format: {kind: "percent"} },
  { type: "progress", label: "5小时", used: 60, limit: 100, format: {kind: "percent"} },
] }

describe("pinned menu metrics", () => {
  it("keeps up to four distinct selections without saving extra fields", () => {
    expect(normalizeTrayPins(null)).toEqual([])
    const pins = [cash, quota, {...quota, label: "5小时"}, {...quota, label: "Spark"}]
    expect(normalizeTrayPins([null, {}, {...cash, value: "secret"}, ...pins, { ...cash, label: "extra" }])).toEqual(pins)
  })

  it("offers only enabled declared progress and balance fields", () => {
    expect(getPinOptions(meta, settings).map(p => p.label)).toEqual(["Prepaid Balance", "5小时", "每周"])
    expect(getPinOptions(meta, {...settings, disabled: ["xai"]})).toHaveLength(2)
  })

  it("distinguishes zero from missing, stale and disabled values, with no primary fallback", () => {
    const states = { codex: { data, error: null }, xai: { error: null, data: {
      ...data, providerId: "xai", lines: [{ type: "text" as const, label: cash.label, value: "$0.00" }],
    } } }
    const pins = [quota, cash, {...quota, label: "Spark"}]
    expect(getPinReadings(pins, meta, settings, states, "left").map(p => p.text)).toEqual(["0%", "$0.00", "–"])
    expect(getPinReadings([quota], meta, settings, states, "used")[0].text).toBe("100%")
    expect(getPinReadings([quota], meta, {...settings, disabled: ["codex"]}, states, "used")[0].text).toBe("–")
    expect(getPinReadings([quota], meta, settings, {codex: { data, error: "failed" }}, "used")[0].text).toBe("–")
    expect(getPinReadings([{providerId: "xai", label: "Email"}], meta, settings, {
      xai: { error: null, data: { ...states.xai.data, lines: [{ type: "text", label: "Email", value: "private" }] } },
    }, "used")[0].text).toBe("–")
  })
})
