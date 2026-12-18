import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeCtx } from "../test-helpers.js"

async function plugin() {
  await import("./plugin.js")
  return globalThis.__openusage_plugin
}

function configured(ctx, key = "management-key", team = "team-123") {
  ctx.host.config.get.mockImplementation((name) =>
    name === "managementKey" ? key : name === "teamId" ? team : null)
}

function withPreview(preview, cents = "-1000") {
  const ctx = makeCtx()
  configured(ctx)
  ctx.host.http.request.mockImplementation(({ url }) => {
    if (url.endsWith("/prepaid/balance")) return { status: 200, bodyText: JSON.stringify({ total: { val: cents } }) }
    if (url.endsWith("/usage")) return { status: 200, bodyText: '{"timeSeries":[]}' }
    if (preview instanceof Error) throw preview
    return preview
  })
  return ctx
}

describe("xAI provider", () => {
  beforeEach(() => {
    delete globalThis.__openusage_plugin
    vi.resetModules()
  })

  it("declares a distinct Management API credential", () => {
    const manifest = JSON.parse(readFileSync("plugins/xai/plugin.json", "utf8"))
    expect(manifest.id).toBe("xai")
    expect(manifest.config.fields.map((field) => field.id)).toEqual(["managementKey", "teamId"])
    expect(manifest.lines.map((line) => line.label)).toEqual(["Prepaid Balance", "Estimated Live Balance", "30D Spend", "Daily Spend"])
  })

  it("rejects missing or unsafe team IDs before sending the key", async () => {
    const subject = await plugin()
    for (const team of [null, "../outside", "a/b", "team?x=1"]) {
      const ctx = makeCtx()
      configured(ctx, "management-key", team)
      expect(() => subject.probe(ctx)).toThrow("Missing or invalid xAI Team ID.")
      expect(ctx.host.log.error).toHaveBeenCalledWith("xAI Team ID is missing or invalid")
      expect(ctx.host.http.request).not.toHaveBeenCalled()
    }
  })

  it("rejects inference-only or missing management credentials", async () => {
    const subject = await plugin()
    const missing = makeCtx()
    expect(() => subject.probe(missing)).toThrow("No xAI Management API key")
    expect(missing.host.log.error).toHaveBeenCalledWith("xAI Management API key is missing")
    const invalid = makeCtx()
    configured(invalid)
    invalid.host.http.request.mockReturnValue({ status: 403, bodyText: "{}" })
    expect(() => subject.probe(invalid)).toThrow("Inference keys cannot read billing")
  })

  it("reads signed cents balance and 30-day daily spend", async () => {
    const ctx = makeCtx()
    configured(ctx)
    ctx.host.http.request.mockImplementation(({ url }) => {
      if (url.endsWith("/prepaid/balance")) return { status: 200, bodyText: '{"total":{"val":"-12345"}}' }
      if (url.endsWith("/preview")) return { status: 200, bodyText: JSON.stringify({
        coreInvoice: { amountAfterVat: "0", prepaidCreditsUsed: { val: "-7" }, totalWithCorr: { val: "999" } },
      }) }
      return { status: 200, bodyText: JSON.stringify({ timeSeries: [{ dataPoints: [
        { timestamp: "2026-02-01T12:00:00Z", values: [1.2] },
        { timestamp: "2026-02-01T23:00:00Z", values: [0.8] },
        { timestamp: "2026-02-02T00:00:00Z", values: [2] },
      ] }] }) }
    })
    const result = (await plugin()).probe(ctx)
    expect(ctx.host.http.request.mock.calls.map(([opts]) => opts.url)).toEqual([
      "https://management-api.x.ai/v1/billing/teams/team-123/prepaid/balance",
      "https://management-api.x.ai/v1/billing/teams/team-123/usage",
      "https://management-api.x.ai/v1/billing/teams/team-123/postpaid/invoice/preview",
    ])
    expect(ctx.host.http.request.mock.calls[0][0].headers.Authorization).toBe("Bearer management-key")
    expect(JSON.parse(ctx.host.http.request.mock.calls[1][0].bodyText).analyticsRequest.timeUnit).toBe("TIME_UNIT_DAY")
    expect(ctx.host.http.request.mock.calls[2][0]).toMatchObject({
      method: "GET", headers: { Authorization: "Bearer management-key" }, timeoutMs: 5000,
    })
    expect(result.lines[0]).toMatchObject({ label: "Prepaid Balance", value: "$123.45" })
    expect(result.lines[1]).toMatchObject({ label: "Estimated Live Balance", value: "$123.38" })
    expect(result.lines[2]).toMatchObject({ label: "30D Spend", value: "$4.00" })
    expect(result.lines[3].points).toEqual([
      { label: "2026-02-01", value: 2 }, { label: "2026-02-02", value: 2 },
    ])
  })

  it.each([
    [{ amountAfterVat: "350" }, "$6.50"],
    [{ amountAfterVat: "0", prepaidCreditsUsed: null }, "$10.00"],
    [{ amountAfterVat: "-100" }, "$11.00"],
    [{ amountAfterVat: "0", prepaidCreditsUsed: { val: "100" } }, "$11.00"],
    [{ amountAfterVat: "0", prepaidCreditsUsed: { val: "-1000" } }, "$0.00"],
    [{ amountAfterVat: "500", prepaidCreditsUsed: { val: "-1000" } }, "$-5.00"],
  ])("estimates current credit once from %j", async (coreInvoice, expected) => {
    const ctx = withPreview({ status: 200, bodyText: JSON.stringify({ coreInvoice }) })
    const result = (await plugin()).probe(ctx)
    expect(result.lines[0]).toMatchObject({ label: "Prepaid Balance", value: "$10.00" })
    expect(result.lines[1]).toMatchObject({ label: "Estimated Live Balance", value: expected })
  })

  it.each([
    { status: 403, bodyText: '{"message":"private-invoice"}' },
    { status: 404, bodyText: '{"coreInvoice":{"amountAfterVat":"100"}}' },
    { status: 200, bodyText: "private-invoice" },
    { status: 200, bodyText: "{}" },
    { status: 200, bodyText: '{"coreInvoice":{"amountAfterVat":null}}' },
    { status: 200, bodyText: '{"coreInvoice":{"amountAfterVat":"1.5"}}' },
    { status: 200, bodyText: '{"coreInvoice":{"amountAfterVat":"9007199254740993"}}' },
    { status: 200, bodyText: '{"coreInvoice":{"amountAfterVat":"0","prepaidCreditsUsed":{}}}' },
    { status: 200, bodyText: '{"coreInvoice":{"amountAfterVat":"0","prepaidCreditsUsed":{"val":"private-invoice"}}}' },
    { status: 200, bodyText: '{"coreInvoice":{"amountAfterVat":"9007199254740991","prepaidCreditsUsed":{"val":"-1"}}}' },
    new Error("timeout private-invoice team-123 management-key"),
  ])("keeps the posted balance and history without leaking failed invoice data (%#)", async (preview) => {
    const ctx = withPreview(preview)
    const result = (await plugin()).probe(ctx)
    expect(result.lines.map((line) => line.label)).toEqual(["Prepaid Balance", "30D Spend", "Daily Spend"])
    expect(result.lines[0]).toMatchObject({ value: "$10.00", subtitle: "Live Estimate Unavailable" })
    expect(ctx.host.log.warn).toHaveBeenCalledWith("xAI invoice preview unavailable")
    const logs = Object.values(ctx.host.log).flatMap((log) => log.mock.calls)
    expect(JSON.stringify([result, logs])).not.toMatch(/management-key|team-123|private-invoice/)
  })

  it("preserves the existing readings when no time is left to request a preview", async () => {
    const ctx = withPreview({ status: 200, bodyText: '{"coreInvoice":{"amountAfterVat":"10"}}' })
    const subject = await plugin()
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(1000).mockReturnValue(27000)
    try {
      const result = subject.probe(ctx)
      expect(ctx.host.http.request).toHaveBeenCalledTimes(2)
      expect(result.lines.map((line) => line.label)).toEqual(["Prepaid Balance", "30D Spend", "Daily Spend"])
    } finally {
      clock.mockRestore()
    }
  })

  it("rejects an unsafe posted amount even when the computed remainder would fit", async () => {
    const ctx = withPreview({ status: 200, bodyText: '{"coreInvoice":{"amountAfterVat":"9007199254740991"}}' }, "-9007199254740993")
    const result = (await plugin()).probe(ctx)
    expect(result.lines.map((line) => line.label)).not.toContain("Estimated Live Balance")
  })

  it("can still estimate the remaining credit when history fails", async () => {
    const ctx = makeCtx()
    configured(ctx)
    ctx.host.http.request.mockImplementation(({ url }) => {
      if (url.endsWith("/usage")) return { status: 503, bodyText: "{}" }
      if (url.endsWith("/preview")) return { status: 200, bodyText: '{"coreInvoice":{"amountAfterVat":"10"}}' }
      return { status: 200, bodyText: '{"total":{"val":"-250.2"}}' }
    })
    const result = (await plugin()).probe(ctx)
    expect(result.lines).toHaveLength(2)
    expect(result.lines[0]).toMatchObject({ label: "Prepaid Balance", value: "$2.50" })
    expect(result.lines[1]).toMatchObject({ label: "Estimated Live Balance", value: "$2.40" })
    expect(ctx.host.log.warn).toHaveBeenCalledWith(expect.stringContaining("history unavailable"))
  })

  it("keeps balance and logs when optional history is unavailable", async () => {
    const ctx = makeCtx()
    configured(ctx)
    ctx.host.http.request.mockImplementation(({ url }) => ({
      status: url.endsWith("/usage") ? 503 : 200,
      bodyText: JSON.stringify({ total: { val: "-250" } }),
    }))
    const result = (await plugin()).probe(ctx)
    expect(result.lines).toHaveLength(1)
    expect(result.lines[0].value).toBe("$2.50")
    expect(ctx.host.log.warn).toHaveBeenCalled()
  })

  it("does not hide authentication failure on the history request", async () => {
    const ctx = makeCtx()
    configured(ctx)
    ctx.host.http.request.mockImplementation(({ url }) => ({
      status: url.endsWith("/usage") ? 401 : 200,
      bodyText: JSON.stringify({ total: { val: "-250" } }),
    }))
    const subject = await plugin()
    expect(() => subject.probe(ctx)).toThrow("Management API key invalid")
  })

  it("labels a truncated analytics result as partial", async () => {
    const ctx = makeCtx()
    configured(ctx)
    ctx.host.http.request.mockImplementation(({ url }) => ({
      status: 200,
      bodyText: JSON.stringify(url.endsWith("/usage")
        ? { timeSeries: [], limitReached: true }
        : { total: { val: "0" } }),
    }))
    const result = (await plugin()).probe(ctx)
    expect(result.lines[1].subtitle).toBe("Partial history")
    expect(result.lines[2].note).toBe("Partial history")
  })
})
