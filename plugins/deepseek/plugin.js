(function () {
  const BALANCE_URL = "https://api.deepseek.com/user/balance"

  function loadApiKey(ctx) {
    const configured = ctx.host.config.get("apiKey")
    if (typeof configured === "string" && configured.trim()) return configured.trim()

    const fromEnv = ctx.host.env.get("DEEPSEEK_API_KEY")
    return typeof fromEnv === "string" && fromEnv.trim() ? fromEnv.trim() : null
  }

  function invalidResponse(ctx, reason) {
    ctx.host.log.error("DeepSeek balance response invalid: " + reason)
    throw "Balance response invalid. Try again later."
  }

  function parseAmount(ctx, value, field) {
    if (typeof value !== "string" || !/^-?\d+(?:\.\d+)?$/.test(value)) {
      invalidResponse(ctx, field + " is not a decimal string")
    }
    const amount = Number(value)
    if (!Number.isFinite(amount)) invalidResponse(ctx, field + " is not finite")
    return amount
  }

  function formatAmount(currency, amount) {
    const symbol = currency === "CNY" ? "¥" : "$"
    return (amount < 0 ? "-" : "") + symbol + Math.abs(amount).toFixed(2)
  }

  function fetchBalance(ctx, apiKey) {
    let response
    try {
      response = ctx.util.request({
        method: "GET",
        url: BALANCE_URL,
        headers: {
          Authorization: "Bearer " + apiKey,
          Accept: "application/json",
        },
        timeoutMs: 15000,
      })
    } catch (_) {
      ctx.host.log.error("DeepSeek balance request failed")
      throw "Balance request failed. Check your connection."
    }

    if (ctx.util.isAuthStatus(response.status)) {
      ctx.host.log.error("DeepSeek balance request rejected the API key (HTTP " + response.status + ")")
      throw "DeepSeek API key invalid. Check your API key."
    }
    if (response.status < 200 || response.status >= 300) {
      ctx.host.log.error("DeepSeek balance request failed (HTTP " + response.status + ")")
      throw "Balance request failed (HTTP " + response.status + "). Try again later."
    }

    const data = ctx.util.tryParseJson(response.bodyText)
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      invalidResponse(ctx, "invalid JSON object")
    }
    if (typeof data.is_available !== "boolean" || !Array.isArray(data.balance_infos)) {
      invalidResponse(ctx, "missing availability or balance list")
    }
    return data
  }

  function apiBalance(ctx) {
    const apiKey = loadApiKey(ctx)
    if (!apiKey) {
      ctx.host.log.error("DeepSeek API key is not configured")
      throw "No DeepSeek API key found. Add it in Settings or set DEEPSEEK_API_KEY."
    }

    const data = fetchBalance(ctx, apiKey)
    const lines = [ctx.line.badge({
      label: "API Access",
      text: data.is_available ? "Available" : "Unavailable",
      color: data.is_available ? "#16a34a" : "#ef4444",
    })]
    const seen = new Set()
    for (const info of data.balance_infos) {
      if (!info || typeof info !== "object" || Array.isArray(info)) {
        invalidResponse(ctx, "balance entry is not an object")
      }
      const currency = info.currency
      if ((currency !== "CNY" && currency !== "USD") || seen.has(currency)) {
        invalidResponse(ctx, "unsupported or duplicate balance currency")
      }
      seen.add(currency)
      const total = parseAmount(ctx, info.total_balance, currency + " total_balance")
      const granted = parseAmount(ctx, info.granted_balance, currency + " granted_balance")
      const toppedUp = parseAmount(ctx, info.topped_up_balance, currency + " topped_up_balance")
      lines.push(ctx.line.text({ label: currency + " Balance", value: formatAmount(currency, total) }))
      lines.push(ctx.line.text({ label: currency + " Granted", value: formatAmount(currency, granted) }))
      lines.push(ctx.line.text({ label: currency + " Topped Up", value: formatAmount(currency, toppedUp) }))
    }
    if (data.is_available && seen.size === 0) {
      invalidResponse(ctx, "available account has no balance entries")
    }
    return { plan: "API Key", lines }
  }

  function failure(status, message) {
    const error = new Error(message)
    error.reportStatus = status
    return error
  }

  // A Platform session covers a whole account. Never borrow credentials from the other source.
  function platformToken(ctx) {
    const source = ctx.host.config.get("source") ?? "apiKey"
    if (source === "apiKey") return null
    if (source !== "platform") throw failure("error", "Choose a DeepSeek source in Settings.")
    const raw = ctx.host.config.get("platformToken")
    const token = typeof raw === "string" ? raw.trim() : ""
    if (!token) throw failure("authExpired", "No DeepSeek Platform token found. Add it in Settings.")
    if (token.length < 20 || /^sk-/i.test(token) || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
      throw failure("authExpired", "DeepSeek Platform token invalid. Check your session in Settings.")
    }
    return token
  }

  function platformGet(ctx, token, path) {
    let response
    try {
      response = ctx.util.request({
        method: "GET", url: "https://platform.deepseek.com/api/v0/" + path,
        headers: { Authorization: "Bearer " + token, Accept: "application/json", "x-client-platform": "web" },
        timeoutMs: 15000,
      })
    } catch (_) {
      throw failure("error", "DeepSeek Platform request failed. Check your connection.")
    }
    const body = ctx.util.tryParseJson(response.bodyText)
    const codes = [body?.code, body?.data?.biz_code]
    if (response.status === 401 || codes.some(code => code === 40002 || code === 40003)) {
      throw failure("authExpired", "DeepSeek Platform session expired. Update your token in Settings.")
    }
    if (response.status === 403) throw failure("permissionDenied", "DeepSeek Platform denied access. Check account permissions.")
    if (response.status === 429) throw failure("rateLimited", "DeepSeek Platform is limiting requests. Try again later.")
    if (response.status !== 200 || codes.some(code => code !== undefined && code !== 0)) {
      throw failure("error", "DeepSeek Platform request failed. Try again later.")
    }
    const data = body?.data?.biz_data
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw failure("error", "DeepSeek Platform response invalid. Try again later.")
    }
    return data
  }

  function platformBalance(ctx, token) {
    const data = platformGet(ctx, token, "users/get_user_summary")
    const currencies = new Map()
    for (const [wallets, field] of [[data.normal_wallets, "paid"], [data.bonus_wallets, "granted"]]) {
      if (!Array.isArray(wallets)) invalidResponse(ctx, "missing wallet list")
      for (const wallet of wallets) {
        const currency = wallet?.currency
        if (currency !== "CNY" && currency !== "USD") invalidResponse(ctx, "unsupported wallet currency")
        const totals = currencies.get(currency) || { paid: 0, granted: 0 }
        totals[field] += typeof wallet.balance === "number" ? wallet.balance : parseAmount(ctx, wallet.balance, "wallet balance")
        if (!Number.isFinite(totals.paid + totals.granted)) invalidResponse(ctx, "invalid wallet total")
        currencies.set(currency, totals)
      }
    }
    const lines = []
    for (const [currency, totals] of currencies) {
      lines.push(ctx.line.text({ label: currency + " Balance", value: formatAmount(currency, totals.paid + totals.granted) }))
      lines.push(ctx.line.text({ label: currency + " Granted", value: formatAmount(currency, totals.granted) }))
      lines.push(ctx.line.text({ label: currency + " Topped Up", value: formatAmount(currency, totals.paid) }))
    }
    if (!lines.length) lines.push(ctx.line.badge({ label: "Balance", text: "暂无钱包" }))
    return { plan: "Platform", lines }
  }

  function probe(ctx) {
    try {
      const token = platformToken(ctx)
      return token === null ? apiBalance(ctx) : platformBalance(ctx, token)
    } catch (error) {
      if (!error.reportStatus) throw error
      ctx.host.log.error("DeepSeek Platform balance unavailable: " + error.reportStatus)
      throw error.message
    }
  }

  function probeReports(ctx) {
    return globalThis.__deepseekReports(ctx, platformToken, platformGet)
  }

  globalThis.__openusage_plugin = { id: "deepseek", probe, probeReports }
})()
