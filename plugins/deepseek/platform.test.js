import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeCtx } from "../test-helpers.js"

const TOKEN = "synthetic-deepseek-platform-token"
const BASE = "https://platform.deepseek.com/api/v0/"
const headers = { Authorization: "Bearer " + TOKEN, Accept: "application/json", "x-client-platform": "web" }
const DAY = 86400
const today = Date.parse("2026-03-10T00:00:00Z") / 1000
const start = today - 30 * DAY
const yesterday = today - DAY

function fixture(config = {}) {
  const ctx = makeCtx()
  ctx.nowIso = "2026-03-10T18:59:33.123Z"
  const fields = { source: "platform", platformToken: TOKEN, apiKey: "sk-inactive", ...config }
  ctx.host.config.get.mockImplementation(key => fields[key])
  ctx.host.env.get.mockReturnValue("sk-environment")
  return ctx
}

function success(data) {
  return { status: 200, bodyText: JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: data } }) }
}

function cost(currency, ...buckets) {
  return { currency, series: [{ api_key: "private-key", buckets }] }
}

const amount = {
  series: [
    { api_key: { name: "private-name", tracking_id: "private-id" }, model: "deepseek-chat", buckets: [
      { time: start - DAY, usage: { REQUEST: 100 } },
      { time: start, usage: { REQUEST: 0, RESPONSE_TOKEN: "0" } },
      { time: yesterday, usage: { PROMPT_CACHE_HIT_TOKEN: "100", PROMPT_CACHE_MISS_TOKEN: 50, RESPONSE_TOKEN: 25, REQUEST: 7, FUNCTION_CALL: 13 } },
      { time: today, usage: { RESPONSE_TOKEN: 888 } },
    ] },
    { api_key: "private-key", model: "deepseek-chat", buckets: [
      { time: yesterday, usage: { RESPONSE_TOKEN: 4, REQUEST: "1" } },
    ] },
  ],
  function_series: [{ buckets: [
    { time: yesterday - DAY, usage: { FUNCTION_CALL: "2" } },
    { time: yesterday, usage: { FUNCTION_CALL: 3, REQUEST: 3 } },
  ] }],
}
const costs = {
  data: [
    cost("CNY", { time: start, cost: 0 }, { time: yesterday, cost: "0.12" }, { time: today, cost: "9" }),
    cost("USD", { time: yesterday, cost: "0.000012" }),
  ],
}

function setReports(ctx, amounts = success(amount), spending = success(costs)) {
  ctx.host.http.request.mockImplementation(({ url }) => url.includes("/amount?") ? amounts : spending)
}

let plugin
beforeEach(async () => {
  vi.resetModules()
  delete globalThis.__openusage_plugin
  const { supportingScripts } = JSON.parse(readFileSync("plugins/deepseek/plugin.json", "utf8"))
  for (const file of supportingScripts ?? []) await import("./" + file)
  await import("./plugin.js")
  plugin = globalThis.__openusage_plugin
})

describe("DeepSeek Platform balance", () => {
  it("uses only the selected session for the summary and does not load reports during refresh", () => {
    const ctx = fixture({ platformToken: "  " + TOKEN + "  " })
    ctx.host.http.request.mockReturnValue(success({
      normal_wallets: [{ currency: "USD", balance: "7.97" }, { currency: "CNY", balance: 2 }, { currency: "CNY", balance: "1.5" }],
      bonus_wallets: [{ currency: "USD", balance: 0.5 }],
    }))
    const { lines, plan } = plugin.probe(ctx)
    expect(plan).toBe("Platform")
    expect(ctx.host.http.request).toHaveBeenCalledExactlyOnceWith({
      method: "GET", url: BASE + "users/get_user_summary", headers, timeoutMs: 15000,
    })
    expect(ctx.host.config.get).not.toHaveBeenCalledWith("apiKey")
    expect(ctx.host.env.get).not.toHaveBeenCalled()
    expect(lines).toContainEqual({ type: "text", label: "CNY Balance", value: "¥3.50" })
    expect(lines).toContainEqual({ type: "text", label: "USD Balance", value: "$8.47" })
    expect(lines).toContainEqual({ type: "text", label: "USD Granted", value: "$0.50" })
    expect(lines).toContainEqual({ type: "text", label: "USD Topped Up", value: "$7.97" })
    expect(lines.some(row => row.label === "API Access")).toBe(false)
  })

  it("distinguishes an empty wallet list from a reported zero", () => {
    const ctx = fixture()
    ctx.host.http.request.mockReturnValueOnce(success({ normal_wallets: [], bonus_wallets: [] }))
      .mockReturnValueOnce(success({ normal_wallets: [], bonus_wallets: [{ currency: "CNY", balance: 0 }] }))
    expect(plugin.probe(ctx).lines).toMatchObject([{ type: "badge", label: "Balance" }])
    expect(plugin.probe(ctx).lines).toContainEqual({ type: "text", label: "CNY Balance", value: "¥0.00" })
  })

  it.each([null, "", "sk-not-a-platform-session-123", "Bearer " + TOKEN, TOKEN + "\r\nx: bad", "too-short"])(
    "rejects missing or invalid sessions without falling back to the API key (%s)", platformToken => {
      const ctx = fixture({ platformToken })
      expect(() => plugin.probe(ctx)).toThrow("DeepSeek Platform token")
      expect(plugin.probeReports(ctx).reports[0].status).toBe("authExpired")
      expect(ctx.host.http.request).not.toHaveBeenCalled()
      expect(ctx.host.env.get).not.toHaveBeenCalled()
      expect(JSON.stringify(ctx.host.log.error.mock.calls)).not.toContain(TOKEN)
    })

  it("does not select a credential for an unknown source", () => {
    const ctx = fixture({ source: "unsupported" })
    expect(() => plugin.probe(ctx)).toThrow("DeepSeek source")
    expect(plugin.probeReports(ctx).reports[0].status).toBe("error")
    expect(ctx.host.http.request).not.toHaveBeenCalled()
  })

  it.each([{}, { normal_wallets: [], bonus_wallets: null },
    { normal_wallets: [{ currency: "USD", balance: "NaN" }], bonus_wallets: [] },
    { normal_wallets: [], bonus_wallets: [{ currency: "EUR", balance: 42 }] },
  ])("rejects malformed balances without fabricating zeroes", payload => {
    const ctx = fixture()
    ctx.host.http.request.mockReturnValue(success(payload))
    expect(() => plugin.probe(ctx)).toThrow("response invalid")
    expect(ctx.host.log.error).toHaveBeenCalled()
  })
})

describe("DeepSeek Platform reports", () => {
  it.each(["apiKey", undefined])("does not send a stored session or API Key from source %s", source => {
    const ctx = fixture({ source })
    expect(plugin.probeReports(ctx)).toMatchObject({
      lines: [], reports: [{ id: "platform", status: "notSupported" }],
    })
    expect(ctx.host.config.get).not.toHaveBeenCalledWith("platformToken")
    expect(ctx.host.http.request).not.toHaveBeenCalled()
  })

  it("uses separate UTC coverage for requests, tokens and each currency without exposing key identities", () => {
    const ctx = fixture()
    setReports(ctx)
    const output = plugin.probeReports(ctx)
    expect(ctx.host.http.request.mock.calls).toEqual(["amount", "cost"].map(endpoint => [{
      method: "GET", url: BASE + "usage/by_api_key/" + endpoint + "?start=" + start + "&end=" + today + "&tz=0",
      headers, timeoutMs: 15000,
    }]))
    expect(ctx.host.env.get).not.toHaveBeenCalled()
    expect(ctx.host.config.get).not.toHaveBeenCalledWith("apiKey")
    const { lines, reports } = output
    for (const [id, name, values] of [
      ["tokens", "Daily Tokens", [["2026-02-08", 0], ["2026-03-09", 179]]],
      ["requests", "Daily Requests", [["2026-02-08", 0], ["2026-03-08", 2], ["2026-03-09", 11]]],
      ["cost-cny", "Daily Spend (CNY)", [["2026-02-08", 0], ["2026-03-09", 0.12]]],
      ["cost-usd", "Daily Spend (USD)", [["2026-03-09", 0.000012]]],
    ]) {
      const report = reports.find(section => section.id === id)
      expect(report).toMatchObject({ status: "partial", coverage: {
        fromDate: "2026-02-08", toDate: "2026-03-09", timeZone: "UTC", reportedDates: values.map(([date]) => date),
      } })
      expect(report.coverage.missingDates).toHaveLength(30 - values.length)
      expect(lines.find(row => row.label === name).points.map(({ label, value }) => [label, value])).toEqual(values)
    }
    expect(lines.find(row => row.label === "Daily Spend (USD)").points[0].valueLabel).toBe("$0.000012")
    expect(lines.find(row => row.label === "Requests").value).toBe("13")
    expect(output.scopeKey).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify([output, ctx.host.log.error.mock.calls])).not.toMatch(/private-|synthetic-deepseek|sk-inactive/)
  })

  it("keeps model usage and counts only reported tool calls in sparse buckets", () => {
    const ctx = fixture()
    setReports(ctx, success({
      series: [{ buckets: [{ time: yesterday, usage: { REQUEST: 7, RESPONSE_TOKEN: 11 } }] }],
      function_series: [{ buckets: [
        { time: start },
        { time: start + DAY, usage: { REQUEST: 9 } },
        { time: start + 2 * DAY, usage: { FUNCTION_CALL: null } },
        { time: start + 3 * DAY, usage: { FUNCTION_CALL: "0" } },
        { time: yesterday, usage: { FUNCTION_CALL: 3 } },
      ] }],
    }))
    const { lines } = plugin.probeReports(ctx)
    expect(lines.find(row => row.label === "Tokens")?.value).toBe("11")
    expect(lines.find(row => row.label === "Daily Requests")?.points).toMatchObject([{ label: "2026-03-09", value: 10 }])
  })

  it("counts a full 30 dates as ready and combines daily costs only within each currency", () => {
    const ctx = fixture()
    const buckets = Array.from({ length: 30 }, (_, day) => ({ time: start + DAY * day, usage: { REQUEST: 1, RESPONSE_TOKEN: 0 } }))
    setReports(ctx, success({ series: [{ buckets }] }), success({ data: [{ currency: "USD", series: [
      { buckets: [{ time: start, cost: "0.1" }] }, { buckets: [{ time: start, cost: 0.2 }] },
    ] }] }))
    const { lines, reports } = plugin.probeReports(ctx)
    expect(reports.map(row => row.status)).toEqual(["ready", "ready", "partial"])
    expect(lines.find(row => row.label === "Spend (USD)").value).toBe("$0.30")
    expect(lines.some(row => row.label.includes("CNY"))).toBe(false)
  })

  it("leaves empty periods unreported", () => {
    const ctx = fixture()
    setReports(ctx, success({ series: [] }), success({ data: [] }))
    const { lines, reports } = plugin.probeReports(ctx)
    expect(lines).toEqual([])
    expect(reports.every(row => row.status === "partial" && row.coverage.missingDates.length === 30)).toBe(true)
  })

  it.each([401, 40002, 40003])("recognizes rejected sessions including nested provider errors (%s)", code => {
    const ctx = fixture()
    const payload = code === 40003 ? { data: { biz_code: 40003, biz_data: TOKEN } } : { code, msg: TOKEN }
    ctx.host.http.request.mockReturnValue({ status: code === 401 ? code : 200, bodyText: JSON.stringify(payload) })
    expect(() => plugin.probe(ctx)).toThrow("DeepSeek Platform session expired")
    const output = plugin.probeReports(ctx)
    expect(output.reports[0].status).toBe("authExpired")
    expect(ctx.host.http.request).toHaveBeenCalledTimes(2)
    expect(JSON.stringify([output, ctx.host.log.error.mock.calls])).not.toContain(TOKEN)
  })

  it.each([[403, "permissionDenied"], [429, "rateLimited"], [503, "error"]])(
    "preserves independent amount data when the cost endpoint fails (%i)", (status, expected) => {
      const ctx = fixture()
      setReports(ctx, success(amount), { status, bodyText: TOKEN })
      const output = plugin.probeReports(ctx)
      expect(output.reports).toContainEqual(expect.objectContaining({ id: "cost", status: expected }))
      expect(output.lines.some(row => row.label === "Daily Tokens")).toBe(true)
      expect(output.lines.some(row => row.label.includes("Spend"))).toBe(false)
      expect(JSON.stringify([output, ctx.host.log.error.mock.calls])).not.toContain(TOKEN)
    })

  it("preserves cost if the amount request throws, without logging transport details", () => {
    const ctx = fixture()
    ctx.host.http.request.mockImplementationOnce(() => { throw new Error("failed with " + TOKEN) }).mockReturnValue(success(costs))
    const output = plugin.probeReports(ctx)
    expect(output.reports).toContainEqual(expect.objectContaining({ id: "amount", status: "error" }))
    expect(output.lines.some(row => row.label === "Daily Spend (USD)")).toBe(true)
    expect(JSON.stringify([output, ctx.host.log.error.mock.calls])).not.toContain(TOKEN)
  })

  it.each([null, "", "NaN", -1, 0.1, {}, true, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid counters without displaying partial sums (%j)", REQUEST => {
      const ctx = fixture()
      setReports(ctx, success({ series: [{ buckets: [{ time: start, usage: { REQUEST } }] }] }))
      const { lines, reports } = plugin.probeReports(ctx)
      expect(reports).toContainEqual(expect.objectContaining({ id: "amount", status: "error" }))
      expect(lines.some(row => row.label.includes("Requests"))).toBe(false)
    })

  it.each([{}, { data: [cost("USD", { time: start })] }, { data: [cost("USD", { time: "bad", cost: "0.1" })] },
    { data: [cost("", { time: start, cost: 0.2 })] }, { data: [cost("USD", { time: start, cost: -1 })] },
  ])("rejects invalid spending without guessing a currency or reporting zero", data => {
    const ctx = fixture()
    setReports(ctx, success(amount), success(data))
    const { reports, lines } = plugin.probeReports(ctx)
    expect(reports).toContainEqual(expect.objectContaining({ id: "cost", status: "error" }))
    expect(lines.some(row => row.label.includes("Spend"))).toBe(false)
  })

  it("binds the report to its platform session and rejects mid-request account changes", () => {
    const ctx = fixture()
    setReports(ctx)
    const first = plugin.probeReports(ctx)
    const next = fixture({ platformToken: TOKEN + "-changed" })
    setReports(next)
    expect(plugin.probeReports(next).scopeKey).not.toEqual(first.scopeKey)
    ctx.host.http.request.mockImplementationOnce(() => {
      ctx.host.config.get.mockImplementation(key => key === "source" ? "apiKey" : null)
      return success(amount)
    })
    expect(() => plugin.probeReports(ctx)).toThrow("connection changed")
  })
})
