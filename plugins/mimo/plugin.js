(function () {
  const SOURCES = {
    china: { key: "apiKeyCn", label: "中国", url: "https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan" },
    singapore: { key: "apiKeySgp", label: "新加坡", url: "https://token-plan-sgp.xiaomimimo.com/v1/platform/token_plan" },
    balance: { key: "apiKey", label: "按量付费", url: "https://api.xiaomimimo.com/v1/platform/balance" },
  }

  function fail(ctx, reason, message) {
    ctx.host.log.error("MiMo " + reason)
    throw message || "MiMo usage response invalid. Try again later."
  }

  // MiMo sends both regional billing periods in UTC without a timezone suffix.
  function utcTime(ctx, raw) {
    if (raw == null) return null
    if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)) fail(ctx, "period format invalid")
    const iso = raw.replace(" ", "T") + ".000Z"
    const date = new Date(iso)
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso) fail(ctx, "period date invalid")
    return date
  }

  function tokenPlan(ctx, data) {
    if (data.object !== "token_plan" || !data.quota ||
        !data.period || typeof data.period !== "object" || Array.isArray(data.period)) fail(ctx, "plan shape invalid")
    const { total_credits: total, used_credits: used, remaining_credits: remaining } = data.quota
    if (![total, used, remaining].every((n) => Number.isSafeInteger(n) && n >= 0) ||
        remaining !== Math.max(0, total - used)) fail(ctx, "inconsistent credit counts")
    const start = utcTime(ctx, data.period.start_at)
    const end = utcTime(ctx, data.period.end_at)
    if (start && end && start >= end) fail(ctx, "period dates out of order")
    const lines = []
    const now = Date.parse(ctx.nowIso)
    const inactive = end && end <= now ? "已到期" : start && start > now ? "尚未生效" : total === 0 ? "暂无额度" : null
    if (inactive) {
      lines.push(ctx.line.badge({ label: "Token Plan", text: inactive }))
    } else {
      lines.push(ctx.line.progress({
        label: "Token Plan", used, limit: total, format: { kind: "count", suffix: "credits" },
        resetsAt: end ? end.toISOString() : undefined,
        periodDurationMs: start && end ? end - start : undefined,
      }))
    }
    for (const [label, count] of [["Used", used], ["Total", total], ["Remaining", remaining]]) {
      lines.push(ctx.line.text({ label, value: String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + " credits" }))
    }
    if (end) lines.push(ctx.line.text({ label: "Period Ends", value: data.period.end_at + " UTC" }))
    const code = data.plan_code
    const plan = typeof code === "string" && /^(?!tp-|sk-)[A-Za-z0-9_-]{1,40}$/i.test(code) ? ctx.fmt.planLabel(code) : "Token Plan"
    return { plan, lines }
  }

  function accountBalance(ctx, data) {
    if (data.object !== "balance" || typeof data.is_available !== "boolean" ||
        !Array.isArray(data.balance_infos) || data.balance_infos.length !== 1) fail(ctx, "balance shape invalid")
    const account = data.balance_infos[0]
    if (!account || typeof account.currency !== "string" || !/^[A-Z]{3}$/.test(account.currency)) {
      fail(ctx, "currency invalid")
    }
    const symbol = account.currency === "CNY" ? "CN¥" : account.currency === "USD" ? "$" : account.currency + " "
    function money(raw) {
      if (typeof raw !== "string" || !/^-?\d+(\.\d{1,2})?$/.test(raw)) fail(ctx, "balance amount invalid")
      const [whole, decimal = ""] = raw.replace(/^-/, "").split(".")
      return (raw.startsWith("-") ? "-" : "") + symbol + whole + "." + decimal.padEnd(2, "0")
    }
    // The reported total includes frozen funds. Availability is a separate MiMo signal.
    const notes = []
    if (!data.is_available) notes.push("API 暂不可用")
    if (account.frozen_balance != null) {
      const frozen = money(account.frozen_balance)
      if (Number(account.frozen_balance) !== 0) notes.push("其中冻结 " + frozen)
    }
    const lines = [ctx.line.text({ label: "Balance", value: money(account.total_available), subtitle: notes.join(" · ") })]
    for (const [field, label] of [["cash_balance", "Cash"], ["gift_balance", "Gift"], ["credit_available", "Available Credit"]]) {
      if (account[field] != null) lines.push(ctx.line.text({ label, value: money(account[field]) }))
    }
    return { plan: "API", lines }
  }

  function probe(ctx) {
    const selected = ctx.host.config.get("source") ?? "china"
    if (!Object.prototype.hasOwnProperty.call(SOURCES, selected)) fail(ctx, "source invalid", "Choose a MiMo source in Settings.")
    const source = SOURCES[selected]
    const raw = ctx.host.config.get(source.key)
    if (typeof raw !== "string" || !raw.trim()) fail(ctx, "key missing", "No MiMo API key found. Add one in Settings.")
    const key = raw.trim()
    const prefix = selected === "balance" ? "sk-" : "tp-"
    if (!key.startsWith(prefix) || key.length <= prefix.length || /[^\x21-\x7e]/.test(key)) {
      fail(ctx, "key format invalid", "MiMo API key invalid. Check the key and selected source.")
    }
    let response
    try {
      response = ctx.util.request({
        method: "GET", url: source.url, headers: { Authorization: "Bearer " + key, Accept: "application/json" }, timeoutMs: 15000,
      })
    } catch (_) {
      fail(ctx, "request failed", "MiMo request failed. Check your connection.")
    }
    if (response.status === 401) fail(ctx, "key rejected", "MiMo API key invalid. Check the key and selected source.")
    if (response.status === 403) fail(ctx, "access denied", "MiMo access denied. Check your region and key permissions.")
    if (response.status === 429) fail(ctx, "rate limited", "MiMo is limiting requests. Try again later.")
    if (response.status !== 200) fail(ctx, "HTTP " + response.status, "MiMo request failed. Try again later.")
    const data = ctx.util.tryParseJson(response.bodyText)
    if (!data || typeof data !== "object" || Array.isArray(data)) fail(ctx, "response shape invalid")
    const result = selected === "balance" ? accountBalance(ctx, data) : tokenPlan(ctx, data)
    result.lines.push(ctx.line.text({ label: "Source", value: source.label }))
    return result
  }

  globalThis.__openusage_plugin = { id: "mimo", probe }
})()
