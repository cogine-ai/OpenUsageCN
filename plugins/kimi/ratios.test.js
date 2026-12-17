import { describe, expect, it } from "vitest"
import { makeCtx } from "../test-helpers.js"
import "./plugin.js"

const kimi = globalThis.__openusage_plugin

function probe(data) {
  const ctx = makeCtx()
  ctx.nowIso = "2026-09-16T12:00:00Z"
  ctx.host.fs.writeText("~/.kimi/credentials/kimi-code.json", JSON.stringify({
    access_token: "fixture",
    expires_at: 4102444800,
  }))
  ctx.host.http.request.mockReturnValue({ status: 200, bodyText: JSON.stringify(data) })
  const { lines } = kimi.probe(ctx)
  expect(ctx.host.http.request).toHaveBeenCalledTimes(1)
  return lines
}

describe("Kimi Code ratio windows", () => {
  it("does not duplicate identical counts without a distinct window duration", () => {
    const detail = { limit: 100, used: 10, resetTime: "2099-02-11T00:00:00Z" }
    const lines = probe({ usage: detail, limits: [{ detail }] })
    expect(lines.filter((line) => line.type === "progress")).toMatchObject([
      { label: "Session", used: 10 },
    ])
  })

  it("uses the reported ratios and reset times, without a fixed monthly duration", () => {
    const lines = probe({
      usages: {
        limit_5h: { used_ratio: 0.625 },
        limit_7d: { used_ratio: 0.125, reset_time: "2026-09-20T00:00:00Z" },
        limit_month_total: { used_ratio: 0.0056, reset_time: "2026-10-01T00:00:00Z" },
        limit_month_code: { used_ratio: 0.0021 },
      },
    })
    expect(lines).toMatchObject([
      { label: "Session", used: 62.5, limit: 100, periodDurationMs: 18000000 },
      { label: "Weekly", used: 12.5, resetsAt: "2026-09-20T00:00:00.000Z", periodDurationMs: 604800000 },
      { label: "Monthly", used: expect.closeTo(0.56, 8), resetsAt: "2026-10-01T00:00:00.000Z" },
    ])
    expect(lines[2]).not.toHaveProperty("periodDurationMs")
  })

  it.each([
    [300, "2026-09-19T16:45:59.449979Z", 0, 100, 19],
    [300, "2026-09-19T16:46:00.000Z", 0.1869, 100, 19],
    [300, "2026-09-19T16:45:58Z", 0.5, 100, 50],
    [300, "2026-09-19T16:46:01Z", 0, 0, 0],
    [300, undefined, 0, 0, 0],
    [120, "2026-09-19T16:45:58Z", 0, 0, 19],
  ])("resolves conflicting counts only for the same duration and reset (%i min, %s, %f)", (
    duration, resetTime, ratio, session, weekly
  ) => {
    const lines = probe({
      usage: { limit: "100", used: "19", resetTime },
      limits: [{
        window: { duration, timeUnit: "TIME_UNIT_MINUTE" },
        detail: { limit: "100", used: "100", resetTime },
      }],
      usages: {
        limit_5h: { used_ratio: 0, reset_time: "2026-09-19T16:45:58Z" },
        limit_7d: { used_ratio: ratio, reset_time: "2026-09-19T16:45:58Z" },
        limit_month_total: { used_ratio: 0.0313 },
      },
    })
    expect(lines).toMatchObject([
      { label: "Session", used: session },
      { label: "Weekly", used: weekly },
      { label: "Monthly", used: expect.closeTo(3.13, 8) },
    ])
  })

  it.each([[1, "2026-09-30T00:00:00Z"], [1.05, undefined]])(
    "keeps short windows out of available quotas when monthly usage is %f",
    (used_ratio, reset_time) => {
      const lines = probe({
        usages: {
          limit_5h: { used_ratio: 0 },
          limit_7d: { used_ratio: 0.125 },
          limit_month_total: { used_ratio, reset_time },
        },
      })
      expect(lines).toMatchObject([
        { type: "progress", label: "Monthly", used: 100 },
        { type: "badge", label: "Status", text: "月度总额度已用尽" },
        { type: "text", label: "5 小时已用", value: "0%" },
        { type: "text", label: "本周已用", value: "12.5%" },
      ])
    }
  )

  it("reports near exhaustion without turning it into a monthly block", () => {
    expect(probe({ usages: {
      limit_5h: { used_ratio: 0 },
      limit_month_total: { used_ratio: 0.999 },
    } })).toMatchObject([
      { type: "progress", label: "Session", used: 0 },
      { type: "progress", label: "Monthly", used: 99.9 },
    ])
  })

  it.each([
    undefined, {}, { used_ratio: null }, { used_ratio: false }, { used_ratio: -0.1 },
    { used_ratio: 1, reset_time: "2026-09-16T12:00:00Z" },
    { used_ratio: 1, reset_time: "bad" },
  ])("reports missing or expired monthly data without blocking (%j)", (pool) => {
    const lines = probe({
      usage: { limit: 100, used: 25 },
      usages: { limit_7d: { used_ratio: -0.5 }, limit_month_total: pool, limit_month_code: { used_ratio: 1 } },
    })
    expect(lines).toMatchObject([
      { type: "progress", label: "Weekly", used: 25 },
      { type: "badge", label: "Status", text: "月度总额度未知" },
    ])
  })

  it.each([
    { used: null }, { used: false }, { used: "  " }, { remaining: null },
    { remaining: -1 }, { remaining: 200 }, { used: -1 }, { used: 0, resetTime: "2026-09-15T10:00:00Z" },
  ])("does not present an invalid or expired counter as a weekly reading (%j)", (fields) => {
    const lines = probe({
      usage: { limit: 100, ...fields },
      usages: { limit_month_total: { used_ratio: 0.3 } },
    })
    expect(lines).toMatchObject([{ type: "progress", label: "Monthly", used: 30 }])
  })

  it("keeps a real zero with a remaining count when used is null", () => {
    expect(probe({
      usage: { limit: "100", used: null, remaining: "50" },
      usages: { limit_5h: { used_ratio: 0 }, limit_month_total: { used_ratio: 0 } },
    })).toMatchObject([
      { label: "Session", used: 0 },
      { label: "Weekly", used: 50 },
      { label: "Monthly", used: 0 },
    ])
  })

  it("does not turn a repeated five-hour counter into a weekly allowance", () => {
    const counter = (used) => ({
      window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: 100, used, resetTime: "2026-09-16T16:00:00Z" },
    })
    expect(probe({
      limits: [counter(0), counter(100)],
      usages: {
        limit_5h: { used_ratio: 0, reset_time: "2026-09-16T16:00:00Z" },
        limit_month_total: { used_ratio: 0.1 },
      },
    })).toMatchObject([
      { label: "Session", used: 100 },
      { label: "Monthly", used: 10 },
    ])
  })

  it("does not promote a seven-day counter to a session", () => {
    expect(probe({
      limits: [{ window: { duration: 7, timeUnit: "TIME_UNIT_DAY" }, detail: { limit: 100, used: 20 } }],
      usages: { limit_month_total: { used_ratio: 0.5 } },
    })).toMatchObject([
      { label: "Weekly", used: 20 },
      { label: "Monthly", used: 50 },
    ])
  })
})
