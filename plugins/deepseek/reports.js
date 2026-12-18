(function () {
  const DAY = 86400
  const TOKENS = ["PROMPT_CACHE_HIT_TOKEN", "PROMPT_CACHE_MISS_TOKEN", "RESPONSE_TOKEN"]

  function reportWindow(now) {
    const end = Math.floor(Date.parse(now) / (DAY * 1000)) * DAY
    const start = end - 30 * DAY
    const dates = []
    for (let time = start; time < end; time += DAY) dates.push(new Date(time * 1000).toISOString().slice(0, 10))
    return { dates, start, end }
  }

  function invalid() {
    throw new Error("Invalid DeepSeek Platform report")
  }

  function add(days, date, raw, kind = "counter") {
    const value = typeof raw === "number" ? raw :
      typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN
    const sum = (days.get(date) || 0) + value
    if (value < 0 || !Number.isFinite(sum) || (kind !== "cost" && (!Number.isSafeInteger(value) || !Number.isSafeInteger(sum)))) invalid()
    if (kind === "tool" && value === 0) return
    days.set(date, sum)
  }

  function eachBucket(series, range, read) {
    if (!Array.isArray(series)) invalid()
    for (const entry of series) {
      if (!Array.isArray(entry?.buckets)) invalid()
      for (const bucket of entry.buckets) {
        const time = bucket?.time
        if (!Number.isSafeInteger(time)) invalid()
        if (time < range.start || time >= range.end) continue
        read(range.dates[Math.floor((time - range.start) / DAY)], bucket)
      }
    }
  }

  function amountMetrics(data, range) {
    const tokens = new Map()
    const requests = new Map()
    eachBucket(data.series, range, (date, { usage }) => {
      if (!usage || typeof usage !== "object" || Array.isArray(usage)) invalid()
      for (const key of TOKENS) {
        if (key in usage) add(tokens, date, usage[key])
      }
      if ("REQUEST" in usage) add(requests, date, usage.REQUEST)
    })
    // Tool calls are a separate series. REQUEST there can repeat the same calls.
    eachBucket(data.function_series ?? [], range, (date, { usage }) => {
      if (usage == null) return
      if (typeof usage !== "object" || Array.isArray(usage)) invalid()
      if (usage.FUNCTION_CALL != null) add(requests, date, usage.FUNCTION_CALL, "tool")
    })
    return [
      { id: "tokens", label: "Tokens", days: tokens },
      { id: "requests", label: "Requests", days: requests },
    ]
  }

  function costMetrics(data, range) {
    if (!Array.isArray(data.data)) invalid()
    const currencies = new Map()
    for (const block of data.data) {
      const currency = block?.currency
      if (currency !== "CNY" && currency !== "USD") invalid()
      const days = currencies.get(currency) || new Map()
      eachBucket(block.series, range, (date, bucket) => add(days, date, bucket.cost, "cost"))
      currencies.set(currency, days)
    }
    if (!currencies.size) return [{ id: "cost", label: "Spend", days: new Map() }]
    return Array.from(currencies, ([currency, days]) => ({
      id: "cost-" + currency.toLowerCase(), label: "Spend (" + currency + ")", currency, days,
    }))
  }

  function format(value, currency) {
    if (!currency) return String(value)
    const symbol = currency === "CNY" ? "¥" : "$"
    // Very small usage charges must remain visible even when below one cent.
    const rounded = Number(value.toPrecision(12))
    return symbol + (Number.isInteger(rounded * 100) ? rounded.toFixed(2) : String(rounded))
  }

  function present(ctx, { id, label, currency, days }, { dates }) {
    const reportedDates = dates.filter(day => days.has(day))
    const missingDates = dates.filter(day => !days.has(day))
    const report = {
      id, label, status: missingDates.length ? "partial" : "ready",
      coverage: { fromDate: dates[0], toDate: dates[dates.length - 1], timeZone: "UTC", reportedDates, missingDates },
    }
    if (!reportedDates.length) {
      report.message = "此期间没有上报记录。"
      return { report, lines: [] }
    }
    const total = reportedDates.reduce((sum, day) => sum + days.get(day), 0)
    if (!Number.isFinite(total) || (!currency && !Number.isSafeInteger(total))) invalid()
    const points = reportedDates.map(day => ({
      label: day, value: days.get(day), valueLabel: format(days.get(day), currency),
    }))
    const lines = [
      ctx.line.text({ label, value: format(total, currency), subtitle: missingDates.length ? "仅统计已报告日期" : undefined }),
      ctx.line.barChart({ label: "Daily " + label, points }),
    ]
    return { report, lines }
  }

  function failure(ctx, id, label, error) {
    const status = error.reportStatus || "error"
    ctx.host.log.error("DeepSeek Platform " + id + " unavailable: " + status)
    return { id, label, status, message: error.reportStatus ? error.message : "DeepSeek Platform report invalid. Try again later." }
  }

  function probeReports(ctx, platformToken, platformGet) {
    let token
    try {
      token = platformToken(ctx)
    } catch (error) {
      return { scopeKey: ctx.host.crypto.sha256Hex("deepseek:unconfigured"), lines: [],
        reports: [failure(ctx, "platform", "Platform", error)] }
    }
    if (token === null) {
      return { scopeKey: ctx.host.crypto.sha256Hex("deepseek:apiKey"), lines: [],
        reports: [{ id: "platform", label: "Platform", status: "notSupported",
          message: "API Key 仅支持查询余额。请在连接设置中选择平台会话以查看历史明细。" }] }
    }
    const scopeKey = ctx.host.crypto.sha256Hex(JSON.stringify(["deepseek", "platform", token]))
    const range = reportWindow(ctx.nowIso)
    const query = "?start=" + range.start + "&end=" + range.end + "&tz=0"
    const reports = []
    const lines = []
    for (const [id, label, parse] of [["amount", "Usage", amountMetrics], ["cost", "Spend", costMetrics]]) {
      try {
        const data = platformGet(ctx, token, "usage/by_api_key/" + id + query)
        const metrics = parse(data, range).map(metric => present(ctx, metric, range))
        for (const metric of metrics) {
          reports.push(metric.report)
          lines.push(...metric.lines)
        }
      } catch (error) {
        const report = failure(ctx, id, label, error)
        reports.push(report)
        if (report.status === "authExpired" || report.status === "rateLimited") break
      }
    }
    let current
    try { current = platformToken(ctx) } catch (_) { current = null }
    if (current !== token) throw "DeepSeek connection changed. Refresh reports again."
    return { scopeKey, lines, reports }
  }

  globalThis.__deepseekReports = probeReports
})()
