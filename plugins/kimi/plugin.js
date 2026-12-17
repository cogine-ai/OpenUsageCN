(function () {
  const CRED_PATH = "~/.kimi/credentials/kimi-code.json"
  const USAGE_URL = "https://api.kimi.com/coding/v1/usages"
  const REFRESH_URL = "https://auth.kimi.com/api/oauth/token"
  const CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098"
  const REFRESH_BUFFER_SEC = 5 * 60
  const SESSION_MS = 5 * 60 * 60 * 1000
  const WEEKLY_MS = 7 * 24 * 60 * 60 * 1000

  function readNumber(value) {
    if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }

  function titleCaseWords(value) {
    return String(value)
      .trim()
      .toLowerCase()
      .replace(/\b[a-z]/g, function (c) {
        return c.toUpperCase()
      })
  }

  function parsePlanLabel(data) {
    const level =
      data &&
      data.user &&
      data.user.membership &&
      typeof data.user.membership.level === "string"
        ? data.user.membership.level
        : null
    if (!level) return null

    const cleaned = level.replace(/^LEVEL_/, "").replace(/_/g, " ")
    const label = titleCaseWords(cleaned)
    return label || null
  }

  function loadCredentials(ctx) {
    if (!ctx.host.fs.exists(CRED_PATH)) {
      ctx.host.log.warn("credentials file not found: " + CRED_PATH)
      return null
    }

    try {
      const text = ctx.host.fs.readText(CRED_PATH)
      const parsed = ctx.util.tryParseJson(text)
      if (!parsed || typeof parsed !== "object") {
        ctx.host.log.warn("credentials file is not valid json")
        return null
      }
      if (!parsed.access_token && !parsed.refresh_token) {
        ctx.host.log.warn("credentials missing access_token and refresh_token")
        return null
      }
      return parsed
    } catch (e) {
      ctx.host.log.warn("credentials read failed: " + String(e))
      return null
    }
  }

  function saveCredentials(ctx, creds) {
    try {
      ctx.host.fs.writeText(CRED_PATH, JSON.stringify(creds))
    } catch (e) {
      ctx.host.log.warn("failed to persist credentials: " + String(e))
    }
  }

  function needsRefresh(creds, nowSec) {
    if (!creds.access_token) return true
    const expiresAt = readNumber(creds.expires_at)
    if (expiresAt === null) return true
    return nowSec + REFRESH_BUFFER_SEC >= expiresAt
  }

  function refreshToken(ctx, creds) {
    if (!creds.refresh_token) {
      ctx.host.log.warn("refresh skipped: no refresh token")
      return null
    }

    ctx.host.log.info("attempting token refresh")
    let resp
    try {
      resp = ctx.util.request({
        method: "POST",
        url: REFRESH_URL,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        bodyText:
          "client_id=" +
          encodeURIComponent(CLIENT_ID) +
          "&grant_type=refresh_token" +
          "&refresh_token=" +
          encodeURIComponent(creds.refresh_token),
        timeoutMs: 15000,
      })
    } catch (e) {
      ctx.host.log.error("refresh exception: " + String(e))
      return null
    }

    if (ctx.util.isAuthStatus(resp.status)) {
      throw "Session expired. Run `kimi login` to authenticate."
    }

    if (resp.status < 200 || resp.status >= 300) {
      ctx.host.log.warn("refresh returned unexpected status: " + resp.status)
      return null
    }

    const body = ctx.util.tryParseJson(resp.bodyText)
    if (!body || !body.access_token) {
      ctx.host.log.warn("refresh response missing access_token")
      return null
    }

    creds.access_token = body.access_token
    if (body.refresh_token) creds.refresh_token = body.refresh_token
    if (typeof body.expires_in === "number") {
      creds.expires_at = Date.now() / 1000 + body.expires_in
    }
    if (typeof body.scope === "string") creds.scope = body.scope
    if (typeof body.token_type === "string") creds.token_type = body.token_type

    saveCredentials(ctx, creds)
    return creds.access_token
  }

  function fetchUsage(ctx, accessToken) {
    return ctx.util.request({
      method: "GET",
      url: USAGE_URL,
      headers: {
        Authorization: "Bearer " + accessToken,
        Accept: "application/json",
        "User-Agent": "OpenUsageCN",
      },
      timeoutMs: 10000,
    })
  }

  function parseWindowPeriodMs(window) {
    if (!window || typeof window !== "object") return null
    const duration = readNumber(window.duration)
    if (duration === null || duration <= 0) return null

    const unit = String(window.timeUnit || window.time_unit || "").toUpperCase()
    if (unit.indexOf("MINUTE") !== -1) return duration * 60 * 1000
    if (unit.indexOf("HOUR") !== -1) return duration * 60 * 60 * 1000
    if (unit.indexOf("DAY") !== -1) return duration * 24 * 60 * 60 * 1000
    if (unit.indexOf("SECOND") !== -1) return duration * 1000
    return null
  }

  function parseQuota(row, ctx) {
    if (!row || typeof row !== "object") return null

    const limit = readNumber(row.limit)
    if (limit === null || limit <= 0) return null

    let used = readNumber(row.used)
    if (used === null || used < 0) {
      const remaining = readNumber(row.remaining)
      if (remaining === null || remaining < 0 || remaining > limit) {
        ctx.host.log.warn("Kimi returned invalid quota counts")
        return null
      }
      used = limit - remaining
    }
    const resetsAt = ctx.util.toIso(row.resetTime || row.reset_at || row.resetAt || row.reset_time)
    if (resetsAt && Date.parse(resetsAt) <= Date.parse(ctx.nowIso)) return null
    return { used: Math.min(used, limit), limit, resetsAt }
  }

  function resolveWindow(ctx, pool, periodMs, counts = null) {
    if (pool == null) return counts
    if (!Number.isFinite(pool.used_ratio) || pool.used_ratio < 0) {
      ctx.host.log.warn("Kimi returned an invalid usage ratio")
      return counts
    }
    const resetsAt = ctx.util.toIso(pool.reset_time)
    if (pool.reset_time != null && !resetsAt) {
      ctx.host.log.warn("Kimi returned an invalid quota reset")
      return counts
    }
    if (resetsAt && Date.parse(resetsAt) <= Date.parse(ctx.nowIso)) return counts
    // Kimi's two formats can round the same reset a second apart.
    if (counts && counts.periodMs === periodMs && resetsAt && counts.quota.resetsAt &&
        Math.abs(Date.parse(resetsAt) - Date.parse(counts.quota.resetsAt)) <= 2000 &&
        counts.quota.used / counts.quota.limit > pool.used_ratio) {
      return counts
    }
    return {
      quota: {
        used: Math.min(1, pool.used_ratio),
        limit: 1,
        resetsAt,
      },
      periodMs,
    }
  }

  function progress(ctx, label, window) {
    const { quota, periodMs } = window
    return ctx.line.progress({
      label,
      used: (quota.used / quota.limit) * 100,
      limit: 100,
      format: { kind: "percent" },
      resetsAt: quota.resetsAt || undefined,
      periodDurationMs: periodMs || undefined,
    })
  }

  function quotaLines(ctx, session, weekly, monthly) {
    const lines = []
    // An empty monthly pool blocks even freshly reset Code windows.
    // Keep the short readings in details, out of the tray and quota guard.
    if (monthly && monthly.quota.used >= monthly.quota.limit) {
      lines.push(progress(ctx, "Monthly", monthly))
      lines.push(ctx.line.badge({
        label: "Status", text: "月度总额度已用尽", color: "#dc2626",
        subtitle: "月度额度重置前，短期额度无法使用。",
      }))
      for (const [label, window] of [["5 小时已用", session], ["本周已用", weekly]]) {
        if (!window) continue
        const value = Number((window.quota.used / window.quota.limit * 100).toFixed(2))
        lines.push(ctx.line.text({ label, value: value + "%" }))
      }
      return lines
    }
    if (session) lines.push(progress(ctx, "Session", session))
    if (weekly) lines.push(progress(ctx, "Weekly", weekly))
    if (monthly) lines.push(progress(ctx, "Monthly", monthly))
    else if (session || weekly) {
      lines.push(ctx.line.badge({
        label: "Status", text: "月度总额度未知", color: "#d97706",
        subtitle: "请在 Kimi 会员页确认本月剩余额度。",
      }))
    } else {
      ctx.host.log.warn("Kimi reported no usable quota windows")
      lines.push(ctx.line.badge({ label: "Status", text: "No usage data", color: "#a3a3a3" }))
    }
    return lines
  }

  function collectLimitCandidates(ctx, data) {
    const limits = Array.isArray(data && data.limits) ? data.limits : []
    const out = []

    for (let i = 0; i < limits.length; i += 1) {
      const item = limits[i]
      const detail = item && typeof item.detail === "object" ? item.detail : item
      const quota = parseQuota(detail, ctx)
      if (!quota) continue

      const periodMs = parseWindowPeriodMs(item && item.window)
      const sameWindow = periodMs && quota.resetsAt && out.find((candidate) =>
        candidate.periodMs === periodMs && candidate.quota.resetsAt === quota.resetsAt
      )
      if (!sameWindow) out.push({ quota, periodMs })
      else if (quota.used / quota.limit > sameWindow.quota.used / sameWindow.quota.limit) {
        sameWindow.quota = quota
      }
    }

    return out
  }

  function pickSessionCandidate(candidates) {
    if (!candidates.length) return null
    const sorted = candidates.slice().sort(function (a, b) {
      const aKnown = typeof a.periodMs === "number"
      const bKnown = typeof b.periodMs === "number"
      if (aKnown && bKnown) return a.periodMs - b.periodMs
      if (aKnown) return -1
      if (bKnown) return 1
      return 0
    })
    return sorted.find((candidate) => candidate.periodMs === SESSION_MS)
      || sorted.find((candidate) => candidate.periodMs !== WEEKLY_MS)
  }

  function pickLargestByPeriod(candidates) {
    if (!candidates.length) return null
    let best = candidates[0]
    for (let i = 1; i < candidates.length; i += 1) {
      const cur = candidates[i]
      const curMs = typeof cur.periodMs === "number" ? cur.periodMs : -1
      const bestMs = typeof best.periodMs === "number" ? best.periodMs : -1
      if (curMs > bestMs) best = cur
    }
    return best
  }

  function sameQuota(a, b) {
    if (!a || !b) return false
    if (a.periodMs != null && b.periodMs != null && a.periodMs !== b.periodMs) return false
    return (
      a.quota.used === b.quota.used &&
      a.quota.limit === b.quota.limit &&
      (a.quota.resetsAt || null) === (b.quota.resetsAt || null)
    )
  }

  function probe(ctx) {
    const creds = loadCredentials(ctx)
    if (!creds) {
      throw "Not logged in. Run `kimi login` to authenticate."
    }

    const nowSec = Date.now() / 1000
    let accessToken = creds.access_token || ""

    if (needsRefresh(creds, nowSec)) {
      const refreshed = refreshToken(ctx, creds)
      if (refreshed) {
        accessToken = refreshed
      } else if (!accessToken) {
        throw "Not logged in. Run `kimi login` to authenticate."
      }
    }

    let didRefresh = false
    let resp
    try {
      resp = ctx.util.retryOnceOnAuth({
        request: function (token) {
          return fetchUsage(ctx, token || accessToken)
        },
        refresh: function () {
          didRefresh = true
          const refreshed = refreshToken(ctx, creds)
          if (refreshed) accessToken = refreshed
          return refreshed
        },
      })
    } catch (e) {
      if (typeof e === "string") throw e
      if (didRefresh) {
        throw "Usage request failed after refresh. Try again."
      }
      throw "Usage request failed. Check your connection."
    }

    if (ctx.util.isAuthStatus(resp.status)) {
      throw "Token expired. Run `kimi login` to authenticate."
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw "Usage request failed (HTTP " + String(resp.status) + "). Try again later."
    }

    const data = ctx.util.tryParseJson(resp.bodyText)
    if (!data || typeof data !== "object") {
      throw "Usage response invalid. Try again later."
    }

    const candidates = collectLimitCandidates(ctx, data)
    const sessionCandidate = pickSessionCandidate(candidates)

    let weeklyCandidate = null
    const usageQuota = parseQuota(data.usage, ctx)
    if (usageQuota) {
      weeklyCandidate = { quota: usageQuota, periodMs: WEEKLY_MS }
    } else {
      const withoutSession = candidates.filter(function (candidate) {
        return candidate !== sessionCandidate && candidate.periodMs !== SESSION_MS
      })
      weeklyCandidate = pickLargestByPeriod(withoutSession)
    }

    if (sameQuota(weeklyCandidate, sessionCandidate)) weeklyCandidate = null
    const pools = data.usages || {}
    const session = resolveWindow(ctx, pools.limit_5h, SESSION_MS, sessionCandidate)
    const weekly = resolveWindow(ctx, pools.limit_7d, WEEKLY_MS, weeklyCandidate)
    const monthly = resolveWindow(ctx, pools.limit_month_total)

    return {
      plan: parsePlanLabel(data),
      lines: quotaLines(ctx, session, weekly, monthly),
    }
  }

  globalThis.__openusage_plugin = { id: "kimi", probe }
})()
