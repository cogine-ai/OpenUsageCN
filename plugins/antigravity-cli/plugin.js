(function () {
  const LIMITS = new Map([
    ["gemini-5h", { label: "Gemini 5h", window: "5h" }],
    ["gemini-weekly", { label: "Gemini Weekly", window: "weekly" }],
    ["gemini-argon-wtu-weekly", { label: "Argon Weekly", window: "weekly" }],
    ["3p-5h", { label: "Other 5h", window: "5h" }],
    ["3p-weekly", { label: "Other Weekly", window: "weekly" }],
  ])
  const ERRORS = new Map([
    ["missing", "Antigravity CLI not found."],
    ["outdated", "Antigravity CLI upgrade required."],
    ["timeout", "Antigravity CLI timed out."],
    ["failed", "Antigravity CLI usage failed."],
  ])

  function fail(ctx, code) {
    const message = ERRORS.get(code) || "Antigravity CLI response invalid."
    ctx.host.log.error(message)
    throw message
  }

  function field(ctx, ...aliases) {
    const values = aliases.filter(value => value !== undefined)
    if (values.some(value => value !== values[0])) fail(ctx)
    return values[0]
  }

  function resetTime(ctx, raw) {
    if (raw == null) return undefined
    const timestamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
    if (typeof raw !== "string" || !timestamp.test(raw)) fail(ctx)
    // Date.parse normalizes some impossible calendar dates. Check the date before applying its offset.
    const day = raw.slice(0, 10)
    const midnight = new Date(day + "T00:00:00Z")
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) fail(ctx)
    const ms = Date.parse(raw.replace(/(\.\d{3})\d+/, "$1"))
    if (!Number.isFinite(ms)) fail(ctx)
    // The CLI uses the Unix epoch when a window has not started.
    return ms > 0 ? new Date(ms).toISOString() : undefined
  }

  function usageGroups(ctx) {
    let raw
    try {
      raw = ctx.host.antigravity.usage()
    } catch (_) {
      fail(ctx, "failed")
    }
    const report = typeof raw === "string" && ctx.util.tryParseJson(raw)
    if (!report || typeof report !== "object" || Array.isArray(report)) fail(ctx)
    if (report.error != null) fail(ctx, report.error)
    if (report.code != null && report.code !== 0 && report.code !== "0") fail(ctx)
    // A command envelope must explicitly succeed. Some CLI builds return the usage data directly.
    if ("command" in report || "status" in report) {
      if (report.status !== "SUCCESS" || report.command?.name !== "usage") fail(ctx)
      return report.command.data?.groups
    }
    return field(ctx, report.groups, report.summary?.groups, report.response?.groups)
  }

  function probe(ctx) {
    const groups = usageGroups(ctx)
    if (!Array.isArray(groups)) fail(ctx)
    const reported = new Map()
    for (const group of groups) {
      if (!Array.isArray(group?.buckets)) fail(ctx)
      for (const bucket of group.buckets) {
        const id = field(ctx, bucket?.id, bucket?.bucket_id, bucket?.bucketId)
        if (typeof id !== "string") fail(ctx)
        const metric = LIMITS.get(id)
        if (!metric || bucket.disabled === true) continue
        if (bucket.disabled != null && typeof bucket.disabled !== "boolean") fail(ctx)
        if (reported.has(id) || bucket.window !== metric.window) fail(ctx)
        const remaining = field(ctx, bucket.remaining_fraction, bucket.remainingFraction,
          bucket.remaining?.remaining_fraction, bucket.remaining?.remainingFraction,
          bucket.remaining?.case === "remainingFraction" ? bucket.remaining.value : undefined)
        if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) fail(ctx)
        reported.set(id, ctx.line.progress({
          label: metric.label, used: 100 - remaining * 100, limit: 100, format: { kind: "percent" },
          periodDurationMs: bucket.window === "5h" ? 5 * 3600000 : 7 * 86400000,
          resetsAt: resetTime(ctx, field(ctx, bucket.reset_time, bucket.resetTime)),
        }))
      }
    }
    if (!reported.size) fail(ctx)
    return { lines: Array.from(LIMITS.keys()).filter(id => reported.has(id)).map(id => reported.get(id)) }
  }

  globalThis.__openusage_plugin = { id: "antigravity-cli", probe }
})()
