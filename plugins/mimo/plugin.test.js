import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { makeCtx } from "../test-helpers.js"
import { loadTestPlugin } from "../load-test-plugin.js"

const plan = {
  object: "token_plan",
  plan_code: "pro",
  period: { start_at: "2026-02-01 15:59:59", end_at: "2026-03-01 15:59:59" },
  quota: { total_credits: 10_000_000, used_credits: 1_500_000, remaining_credits: 8_500_000 },
}
const account = {
  currency: "CNY", cash_balance: "100.50", gift_balance: "20.00", frozen_balance: "15.00",
  credit_limit: "500.00", credit_available: "380.00", total_available: "500.50",
}
const balance = { object: "balance", is_available: true, balance_infos: [account] }

function setup(config, data = plan, status = 200) {
  const ctx = makeCtx()
  ctx.host.config.get.mockImplementation((id) => config[id] ?? null)
  ctx.host.http.request.mockReturnValue({ status, bodyText: JSON.stringify(data) })
  const plugin = loadTestPlugin("mimo")
  return { ctx, probe: () => plugin.probe(ctx) }
}

describe("Xiaomi MiMo", () => {
  it("exposes separate keys and an exact Token Plan count to local clients", () => {
    const manifest = JSON.parse(readFileSync("plugins/mimo/plugin.json", "utf8"))
    expect(manifest).toMatchObject({ id: "mimo", brandColor: "#FF6900" })
    expect(readFileSync("plugins/mimo/icon.svg", "utf8")).toContain('fill="currentColor"')
    const [source, ...keys] = manifest.config.fields
    expect(source).toMatchObject({ id: "source", default: "china" })
    expect(keys).toMatchObject(["china", "singapore", "balance"].map((value) => ({
      type: "secret", required: true, visibleWhen: { field: "source", values: [value] },
    })))
    expect(manifest.lines.filter((line) => line.limitResource)).toMatchObject([{
      label: "Token Plan", limitResource: { key: "credits", countUnit: "credits" },
    }])
  })

  it.each([
    ["china", "cn", "tp-china"],
    ["singapore", "sgp", "tp-singapore"],
  ])("reads only the selected %s plan and uses UTC for the period", (source, suffix, key) => {
    const { ctx, probe } = setup({ source, apiKeyCn: "tp-china", apiKeySgp: "tp-singapore", apiKey: "sk-balance" })
    const result = probe()
    expect(ctx.host.http.request).toHaveBeenCalledOnce()
    expect(ctx.host.http.request).toHaveBeenCalledWith({
      method: "GET", url: "https://token-plan-" + suffix + ".xiaomimimo.com/v1/platform/token_plan",
      headers: { Authorization: "Bearer " + key, Accept: "application/json" }, timeoutMs: 15000,
    })
    expect(ctx.host.env.get).not.toHaveBeenCalled()
    expect(result.plan).toBe("Pro")
    expect(result.lines).toContainEqual({
      type: "progress", label: "Token Plan", used: 1500000, limit: 10000000,
      format: { kind: "count", suffix: "credits" },
      resetsAt: "2026-03-01T15:59:59.000Z", periodDurationMs: 2419200000,
    })
    expect(result.lines).toEqual(expect.arrayContaining([
      { type: "text", label: "Used", value: "1,500,000 credits" },
      { type: "text", label: "Total", value: "10,000,000 credits" },
      { type: "text", label: "Remaining", value: "8,500,000 credits" },
    ]))
    expect(JSON.stringify(result)).not.toMatch(/Balance|tp-|sk-/)
  })

  it("keeps the ordinary API balance separate from both token-plan regions", () => {
    const { ctx, probe } = setup({ source: "balance", apiKey: "sk-test", apiKeyCn: "tp-hidden" }, balance)
    const result = probe()
    expect(ctx.host.http.request).toHaveBeenCalledOnce()
    expect(ctx.host.http.request).toHaveBeenCalledWith({
      method: "GET", url: "https://api.xiaomimimo.com/v1/platform/balance",
      headers: { Authorization: "Bearer sk-test", Accept: "application/json" }, timeoutMs: 15000,
    })
    expect(result.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Balance", value: "CN¥500.50", subtitle: "其中冻结 CN¥15.00" }),
      { type: "text", label: "Cash", value: "CN¥100.50" },
      { type: "text", label: "Gift", value: "CN¥20.00" },
      { type: "text", label: "Available Credit", value: "CN¥380.00" },
    ]))
    expect(result.lines.every((line) => line.type === "text")).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/credits|tp-|sk-/)
  })

  it("preserves zero and negative dollar amounts without inferring account availability", () => {
    const { probe } = setup({ source: "balance", apiKey: "sk-test" }, {
      object: "balance", is_available: false, balance_infos: [{ currency: "USD", total_available: "-1.50", cash_balance: "0.00" }],
    })
    expect(probe().lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Balance", value: "-$1.50", subtitle: "API 暂不可用" }),
      { type: "text", label: "Cash", value: "$0.00" },
    ]))
  })

  it("omits an unknown reset and preserves overage with no fabricated negative balance", () => {
    const { probe } = setup({ apiKeyCn: "tp-plan" }, {
      ...plan, period: {}, quota: { total_credits: 200, used_credits: 220, remaining_credits: 0 },
    })
    const { lines } = probe()
    expect(lines[0]).toMatchObject({ type: "progress", used: 220, limit: 200 })
    expect(lines[0]).not.toHaveProperty("resetsAt")
    expect(lines[0]).not.toHaveProperty("periodDurationMs")
    expect(lines).toContainEqual({ type: "text", label: "Remaining", value: "0 credits" })
  })

  it.each([
    [{ ...plan, quota: { total_credits: 0, used_credits: 0, remaining_credits: 0 } }, "暂无额度"],
    [{ ...plan, period: { end_at: "2026-02-01 12:00:00" } }, "已到期"],
    [{ ...plan, period: { start_at: "2026-02-12 00:00:00" } }, "尚未生效"],
  ])("keeps counts but publishes no live meter for an inactive plan (%j)", (data, text) => {
    const { probe } = setup({ apiKeyCn: "tp-plan" }, data)
    const { lines } = probe()
    expect(lines[0]).toMatchObject({ type: "badge", label: "Token Plan", text })
    expect(lines.some((l) => l.type === "progress")).toBe(false)
    expect(lines.some((l) => l.label === "Remaining")).toBe(true)
  })

  it.each([
    [{ source: "china", apiKeySgp: "tp-x" }, "No MiMo API key found"],
    [{ source: "singapore", apiKeyCn: "tp-x" }, "No MiMo API key found"],
    [{ source: "balance", apiKey: "tp-private" }, "API key invalid"],
    [{ source: "china", apiKeyCn: "sk-private" }, "API key invalid"],
    [{ source: "china", apiKeyCn: "tp-secret\r\nInjected: x" }, "API key invalid"],
    [{ source: "constructor", apiKey: "sk-private" }, "Choose a MiMo source"],
  ])("refuses absent, unsafe or mismatched credentials before contacting MiMo (%j)", (config, expected) => {
    const { ctx, probe } = setup(config)
    expect(probe).toThrow(expected)
    expect(ctx.host.http.request).not.toHaveBeenCalled()
    expect(ctx.host.env.get).not.toHaveBeenCalled()
  })

  it.each([
    [301, "request failed"], [401, "API key invalid"], [403, "access denied"],
    [429, "limiting requests"], [503, "request failed"],
  ])("stays on one endpoint and hides the body on HTTP %d", (status, expected) => {
    const { probe, ctx } = setup({ apiKeyCn: "tp-private", apiKeySgp: "tp-alternate" }, { error: "private" }, status)
    expect(probe).toThrow(expected)
    expect(ctx.host.http.request).toHaveBeenCalledOnce()
    expect(ctx.host.log.error).toHaveBeenCalled()
    expect(JSON.stringify(ctx.host.log.error.mock.calls)).not.toContain("private")
  })

  it("does not expose keys, identity fields or transport messages", () => {
    const { probe, ctx } = setup({ apiKeyCn: "tp-private" }, { ...plan, plan_code: "tp-private", email: "private" })
    expect(JSON.stringify(probe())).not.toContain("private")
    ctx.host.http.request.mockImplementation(() => { throw new Error("private") })
    expect(probe).toThrow("Check your connection")
    expect(JSON.stringify(ctx.host.log.error.mock.calls)).not.toContain("private")
    expect(ctx.host.fs.writeText).not.toHaveBeenCalled()
  })

  it.each([
    null, [], balance, { ...plan, period: null },
    { ...plan, period: { start_at: "2026-02-31 18:00:00" } },
    { ...plan, period: { start_at: "2026-03-01 00:00:00", end_at: "2026-02-03 00:00:00" } },
    { ...plan, quota: { ...plan.quota, used_credits: -1 } },
    { ...plan, quota: { ...plan.quota, used_credits: 1.5 } },
    { ...plan, quota: { ...plan.quota, remaining_credits: 0 } },
    { ...plan, quota: { ...plan.quota, total_credits: Number.MAX_SAFE_INTEGER + 1 } },
  ])("rejects malformed or inconsistent plan data (%j)", (body) => {
    const { probe, ctx } = setup({ apiKeyCn: "tp-test" }, body)
    expect(probe).toThrow("response invalid")
    expect(ctx.host.log.error).toHaveBeenCalled()
  })

  it.each([
    plan, { ...balance, balance_infos: [] }, { ...balance, balance_infos: [account, account] },
    { ...balance, balance_infos: [{ ...account, currency: "private" }] },
    { ...balance, balance_infos: [{ ...account, total_available: null }] },
    { ...balance, balance_infos: [{ ...account, frozen_balance: "NaN" }] },
  ])("never invents a balance from an invalid response (%j)", (body) => {
    const { probe, ctx } = setup({ source: "balance", apiKey: "sk-test" }, body)
    expect(probe).toThrow("response invalid")
    expect(ctx.host.log.error).toHaveBeenCalled()
  })
})
