import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeCtx } from "../test-helpers.js"

const FIVE_HOURS = 5 * 3600000
const WEEK = 7 * 24 * 3600000
const invalid = "Antigravity CLI response invalid."
const valid = { id: "gemini-5h", window: "5h", remaining_fraction: 0.75 }
const labels = ["Gemini 5h", "Gemini Weekly", "Argon Weekly", "Other 5h", "Other Weekly"]
const keys = ["gemini5h", "geminiWeekly", "argonWeekly", "other5h", "otherWeekly"]

function usage(...groups) {
  return { status: "SUCCESS", command: { name: "usage", data: { groups: groups.map(buckets => ({ buckets })) } } }
}

function fixture(output) {
  const ctx = makeCtx()
  ctx.host.antigravity = { usage: vi.fn(() => typeof output === "string" ? output : JSON.stringify(output)) }
  return ctx
}

let plugin
beforeEach(async () => {
  vi.resetModules()
  delete globalThis.__openusage_plugin
  await import("./plugin.js")
  plugin = globalThis.__openusage_plugin
})

describe("Antigravity CLI quota", () => {
  it("declares CLI-only resources in deterministic order and uses the original themeable logo", () => {
    const config = JSON.parse(readFileSync("plugins/antigravity-cli/plugin.json", "utf8"))
    const svg = readFileSync("plugins/antigravity-cli/icon.svg", "utf8")
    expect(config).toMatchObject({ id: "antigravity-cli", name: "Antigravity", brandColor: "#4285F4" })
    expect(config.config).toBeUndefined()
    expect(config.lines.map(line => line.label)).toEqual(labels)
    expect(config.lines.map(line => line.limitResource.key)).toEqual(keys)
    expect(config.lines.map(line => line.primaryOrder)).toEqual([1, 2, 3, 4, 5])
    expect(config.lines.filter(line => line.period === "weekly").map(line => line.label)).toEqual(["Gemini Weekly"])
    expect(svg).toContain('fill="currentColor"')
    expect(plugin.id).toBe(config.id)
  })

  it("only calls the usage bridge once and keeps valid zero values distinct from missing limits", () => {
    const ctx = fixture(usage([
      { id: "3p-weekly", window: "weekly", remaining_fraction: 0.25 },
      { id: "3p-5h", window: "5h", remaining_fraction: 0.5, reset_time: "2027-01-01T02:03:04.123Z" },
    ], [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0 },
      { ...valid, remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    ], [
      { id: "gemini-argon-wtu-weekly", window: "weekly", remaining_fraction: 0.75 },
    ]))
    const { antigravity, log } = ctx.host
    ctx.host = { antigravity, log }
    const output = plugin.probe(ctx)
    expect(antigravity.usage).toHaveBeenCalledExactlyOnceWith()
    expect(output.lines).toEqual(labels.map((label, i) => ({
      type: "progress", label, format: { kind: "percent" }, used: [0, 100, 25, 50, 75][i], limit: 100,
      periodDurationMs: [FIVE_HOURS, WEEK, WEEK, FIVE_HOURS, WEEK][i],
      ...(i === 3 ? { resetsAt: "2027-01-01T02:03:04.123Z" } : {}),
    })))
    expect(output.plan).toBeUndefined()
  })

  it("skips unknown and disabled limits without synthesizing other windows", () => {
    const ctx = fixture(usage([
      { id: "future", disabled: "unknown", window: {} },
      { id: "3p-weekly", disabled: true, remaining_fraction: "unavailable" },
      { ...valid, reset_time: "2028-02-29T03:02:03.123456+02:00" },
    ]))
    expect(plugin.probe(ctx).lines).toMatchObject([
      { label: "Gemini 5h", used: 25, resetsAt: "2028-02-29T01:02:03.123Z" },
    ])
  })

  it.each([
    { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.875 },
    { bucket_id: "gemini-5h", window: "5h", remaining: { remaining_fraction: 0.875 } },
    { id: "gemini-5h", window: "5h", remaining: { remainingFraction: 0.875 } },
    { id: "gemini-5h", window: "5h", remaining: { case: "remainingFraction", value: 0.875 } },
  ])("reads equivalent CLI quota fields without changing scale (%j)", bucket => {
    const output = plugin.probe(fixture(usage([bucket])))
    expect(output.lines).toMatchObject([{ label: "Gemini 5h", used: 12.5, periodDurationMs: FIVE_HOURS }])
    expect(output.lines[0].resetsAt).toBeUndefined()
  })

  it("accepts the CLI's direct usage data when there is no command envelope", () => {
    const direct = usage([{ ...valid, resetTime: "2027-01-01T02:03:04Z" }]).command.data
    expect(plugin.probe(fixture(direct)).lines).toMatchObject([{ used: 25, resetsAt: "2027-01-01T02:03:04.000Z" }])
  })

  it.each([
    "not-json", null, [], {}, usage(), usage([]), usage([{ id: "future" }]), usage([{ ...valid, disabled: true }]),
    { status: "ERROR", command: usage([valid]).command, groups: usage([valid]).command.data.groups },
    { status: "SUCCESS", groups: usage([valid]).command.data.groups },
    { command: usage([valid]).command },
    { status: "SUCCESS", command: { name: "other", data: usage([valid]).command.data } },
    { code: 401, groups: usage([valid]).command.data.groups },
    { groups: [{ buckets: [valid] }, {}] },
    usage([valid, valid]), usage([valid], [valid]), usage([valid, null]),
  ])("rejects malformed, unavailable or ambiguous reports (%j)", value => {
    const ctx = fixture(value)
    expect(() => plugin.probe(ctx)).toThrow(invalid)
    expect(ctx.host.log.error).toHaveBeenCalled()
  })

  it.each([
    { remaining_fraction: undefined }, { remaining_fraction: null }, { remaining_fraction: true },
    { remaining_fraction: "0" }, { remaining_fraction: 1.01 }, { remaining_fraction: -0.1 },
    { remaining_fraction: undefined, remaining: { case: "count", value: 9 } },
    { disabled: "false" }, { window: undefined }, { window: "weekly" }, { window: "5H" },
    { bucketId: "3p-5h" }, { remainingFraction: 0.4 },
  ])("never infers missing percentages or periods or accepts contradictory values (%j)", fields => {
    const ctx = fixture(usage([{ ...valid, ...fields }]))
    expect(() => plugin.probe(ctx)).toThrow(invalid)
  })

  it.each(["bad", 0, "2026-02-31T10:30:00Z", "2026-02-29T00:00:00Z", "2026-12-06T10:30:00Zgarbage",
    "2026-12-06T24:15:00Z", "2026-12-06T01:02:03", "2026-12-06T01:02:03+25:00"])(
    "rejects invalid calendar dates and unspecified time zones (%j)", reset_time => {
      const ctx = fixture(usage([valid, { id: "3p-5h", window: "5h", remaining_fraction: 0, reset_time }]))
      expect(() => plugin.probe(ctx)).toThrow(invalid)
    })

  it.each([
    ["missing", "Antigravity CLI not found."],
    ["outdated", "Antigravity CLI upgrade required."],
    ["timeout", "Antigravity CLI timed out."],
    ["failed", "Antigravity CLI usage failed."],
    ["invalid", invalid],
    ["unknown", invalid],
  ])("shows only a safe error for %s", (error, message) => {
    const ctx = fixture({ error, stderr: "private@example.invalid" })
    expect(() => plugin.probe(ctx)).toThrow(message)
    expect(ctx.host.log.error).toHaveBeenCalled()
    expect(JSON.stringify(ctx.host.log.error.mock.calls)).not.toContain("private")
    expect(ctx.host.http.request).not.toHaveBeenCalled()
    expect(ctx.host.env.get).not.toHaveBeenCalled()
    expect(ctx.host.config.get).not.toHaveBeenCalled()
    expect(ctx.host.keychain.readGenericPassword).not.toHaveBeenCalled()
  })

  it("does not return CLI output on transport exceptions", () => {
    const ctx = fixture()
    ctx.host.antigravity.usage.mockImplementation(() => { throw new Error("private@example.invalid") })
    expect(() => plugin.probe(ctx)).toThrow("Antigravity CLI usage failed.")
    expect(JSON.stringify(ctx.host.log.error.mock.calls)).not.toContain("private")
  })
})
