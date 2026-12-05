(function () {
  const STATE_DB =
    "~/Library/Application Support/Cursor/User/globalStorage/state.vscdb"
  const KEYCHAIN_ACCESS_TOKEN_SERVICE = "cursor-access-token"
  const KEYCHAIN_REFRESH_TOKEN_SERVICE = "cursor-refresh-token"
  const BASE_URL = "https://api2.cursor.sh"
  const USAGE_URL = BASE_URL + "/aiserver.v1.DashboardService/GetCurrentPeriodUsage"
  const SAND_URL = BASE_URL + "/aiserver.v1.DashboardService/GetSandUsageStatus"
  const PLAN_URL = BASE_URL + "/aiserver.v1.DashboardService/GetPlanInfo"
  const REFRESH_URL = BASE_URL + "/oauth/token"
  const CREDITS_URL = BASE_URL + "/aiserver.v1.DashboardService/GetCreditGrantsBalance"
  const PREPAID_CREDITS_URL = BASE_URL + "/aiserver.v1.DashboardService/GetComplatCreditBalance"
  const REST_USAGE_URL = "https://cursor.com/api/usage"
  const STRIPE_URL = "https://cursor.com/api/auth/stripe"
  const AUTH_ME_URL = "https://cursor.com/api/auth/me"
  const CLIENT_ID = "KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB"
  const REFRESH_BUFFER_MS = 5 * 60 * 1000 // refresh 5 minutes before expiration
  const LOGIN_HINT = "Sign in via Cursor app or run `agent login`."

  function readStateValue(ctx, key, raw = false) {
    let value = null
    try {
      const rows = ctx.util.tryParseJson(ctx.host.sqlite.query(STATE_DB,
        "SELECT value FROM ItemTable WHERE key = '" + key + "' LIMIT 1;"))
      if (!Array.isArray(rows)) throw new Error("sqlite returned invalid json")
      if (rows.length && rows[0].value) value = rows[0].value
    } catch (e) {
      ctx.host.log.warn("sqlite read failed for " + key + ": " + String(e))
      return null
    }
    if (!raw && typeof value === "string" && value.startsWith("cursor-safe-storage:")) {
      if (!ctx.host.cursor || typeof ctx.host.cursor.decryptToken !== "function") {
        throw new Error("Cursor encrypted credentials require an updated host.")
      }
      return ctx.host.cursor.decryptToken(value)
    }
    return value
  }

  function sqlLiteral(value) {
    return "'" + String(value).replace(/'/g, "''") + "'"
  }

  function stateValueMatches(key, expectedValue) {
    const keyLiteral = sqlLiteral(key)
    if (typeof expectedValue !== "string" || !expectedValue) {
      return "NOT EXISTS (SELECT 1 FROM ItemTable WHERE key = " + keyLiteral +
        " AND value IS NOT NULL AND value <> '')"
    }
    return "EXISTS (SELECT 1 FROM ItemTable WHERE key = " + keyLiteral +
      " AND value = " + sqlLiteral(expectedValue) + ")"
  }

  function writeStateValueIfAuthUnchanged(ctx, key, value, expectedAuthState) {
    try {
      const accessMatches = stateValueMatches(
        "cursorAuth/accessToken",
        expectedAuthState.accessToken
      )
      const refreshMatches = stateValueMatches(
        "cursorAuth/refreshToken",
        expectedAuthState.refreshToken
      )
      const sql =
        "BEGIN IMMEDIATE;" +
        "CREATE TEMP TABLE openusage_cas_guard(ok INTEGER CHECK(ok = 1));" +
        "INSERT INTO openusage_cas_guard(ok) SELECT CASE WHEN (" +
        accessMatches + ") AND (" + refreshMatches + ") THEN 1 ELSE 0 END;" +
        "INSERT OR REPLACE INTO ItemTable (key, value) VALUES (" +
        sqlLiteral(key) + ", " + sqlLiteral(value) + ");" +
        "COMMIT;"
      ctx.host.sqlite.exec(STATE_DB, sql)
      return true
    } catch (e) {
      ctx.host.log.warn("sqlite conditional write failed for " + key + ": " + String(e))
      return false
    }
  }

  function readKeychainValue(ctx, service) {
    if (!ctx.host.keychain || typeof ctx.host.keychain.readGenericPassword !== "function") {
      return null
    }
    try {
      const value = ctx.host.keychain.readGenericPassword(service)
      if (typeof value !== "string") return null
      const trimmed = value.trim()
      return trimmed || null
    } catch (e) {
      ctx.host.log.info("keychain read failed for " + service + ": " + String(e))
      return null
    }
  }

  function writeKeychainValue(ctx, service, value) {
    if (!ctx.host.keychain || typeof ctx.host.keychain.writeGenericPassword !== "function") {
      ctx.host.log.warn("keychain write unsupported")
      return false
    }
    try {
      ctx.host.keychain.writeGenericPassword(service, String(value))
      return true
    } catch (e) {
      ctx.host.log.warn("keychain write failed for " + service + ": " + String(e))
      return false
    }
  }

  function loadAuthState(ctx) {
    const desktop = loadDesktopAuth(ctx)
    const sqliteAccessToken = desktop.accessToken
    const sqliteRefreshToken = desktop.refreshToken
    const sqliteMembershipTypeRaw = readStateValue(ctx, "cursorAuth/stripeMembershipType")
    const sqliteMembershipType = typeof sqliteMembershipTypeRaw === "string"
      ? sqliteMembershipTypeRaw.trim().toLowerCase()
      : null

    const keychainAccessToken = readKeychainValue(ctx, KEYCHAIN_ACCESS_TOKEN_SERVICE)
    const keychainRefreshToken = readKeychainValue(ctx, KEYCHAIN_REFRESH_TOKEN_SERVICE)

    const sqliteSubject = getTokenSubject(ctx, sqliteAccessToken)
    const keychainSubject = getTokenSubject(ctx, keychainAccessToken)
    const hasDifferentSubjects = !!sqliteSubject && !!keychainSubject && sqliteSubject !== keychainSubject
    const sqliteLooksFree = sqliteMembershipType === "free"

    if (sqliteAccessToken || sqliteRefreshToken) {
      if ((keychainAccessToken || keychainRefreshToken) && sqliteLooksFree && hasDifferentSubjects) {
        ctx.host.log.info("sqlite auth looks free and differs from keychain account; preferring keychain token")
        return {
          accessToken: keychainAccessToken,
          refreshToken: keychainRefreshToken,
          source: "keychain",
        }
      }

      return {
        ...desktop,
      }
    }

    if (keychainAccessToken || keychainRefreshToken) {
      return {
        accessToken: keychainAccessToken,
        refreshToken: keychainRefreshToken,
        source: "keychain",
      }
    }

    return {
      accessToken: null,
      refreshToken: null,
      source: null,
    }
  }

  function discoverConnections(ctx) {
    let desktop
    let desktopUnavailable = false
    try {
      desktop = loadDesktopAuth(ctx)
    } catch {
      desktopUnavailable = true
      ctx.host.log.warn("Cursor desktop credential could not be read.")
    }
    const sqliteAccessToken = desktop?.accessToken
    const sqliteRefreshToken = desktop?.refreshToken
    const sqliteMembershipTypeRaw = readStateValue(ctx, "cursorAuth/stripeMembershipType")
    const sqliteMembershipType = typeof sqliteMembershipTypeRaw === "string"
      ? sqliteMembershipTypeRaw.trim().toLowerCase()
      : null
    const keychainAccessToken = readKeychainValue(ctx, KEYCHAIN_ACCESS_TOKEN_SERVICE)
    const keychainRefreshToken = readKeychainValue(ctx, KEYCHAIN_REFRESH_TOKEN_SERVICE)

    const sqliteSubject = getTokenSubject(ctx, sqliteAccessToken) ||
      getTokenSubject(ctx, sqliteRefreshToken)
    const keychainSubject = getTokenSubject(ctx, keychainAccessToken) ||
      getTokenSubject(ctx, keychainRefreshToken)
    const observations = []
    const sourceOutcomes = []

    function addLocalSource(connectionKey, connectionKind, subject, hasCredential) {
      if (subject) {
        observations.push({
          identityNamespace: "cursor-sub-v1",
          normalizedIdentity: subject,
          connectionKey,
          connectionKind,
        })
        sourceOutcomes.push({ sourceKey: connectionKey, status: "available" })
      } else {
        sourceOutcomes.push({
          sourceKey: connectionKey,
          status: hasCredential ? "unavailable" : "absent",
        })
      }
    }

    addLocalSource(
      "cursor-desktop",
      "desktop",
      sqliteSubject,
      desktopUnavailable || !!sqliteAccessToken || !!sqliteRefreshToken
    )
    addLocalSource(
      "cursor-cli",
      "cli",
      keychainSubject,
      !!keychainAccessToken || !!keychainRefreshToken
    )

    let defaultConnectionKey = null
    if (sqliteSubject) {
      const shouldPreferCli = !!keychainSubject &&
        sqliteMembershipType === "free" &&
        sqliteSubject !== keychainSubject
      defaultConnectionKey = shouldPreferCli ? "cursor-cli" : "cursor-desktop"
    } else if (keychainSubject) {
      defaultConnectionKey = "cursor-cli"
    }

    return { observations, sourceOutcomes, defaultConnectionKey }
  }

  function loadAuthStateForConnection(ctx, connectionTarget) {
    if (connectionTarget === undefined || connectionTarget === null) {
      return loadAuthState(ctx)
    }
    const connectionKey = connectionTarget && connectionTarget.connectionKey
    if (connectionKey === "cursor-desktop") {
      return loadDesktopAuth(ctx)
    }
    if (connectionKey === "cursor-cli") {
      return {
        accessToken: readKeychainValue(ctx, KEYCHAIN_ACCESS_TOKEN_SERVICE),
        refreshToken: readKeychainValue(ctx, KEYCHAIN_REFRESH_TOKEN_SERVICE),
        source: "keychain",
      }
    }
    throw "Selected Cursor account connection is unavailable."
  }

  function loadDesktopRawAuth(ctx) {
    return {
      accessToken: readStateValue(ctx, "cursorAuth/accessToken", true),
      refreshToken: readStateValue(ctx, "cursorAuth/refreshToken", true),
    }
  }

  function loadDesktopAuth(ctx) {
    // Capture stored values once; generation must describe the credentials actually decrypted.
    const rawAuth = loadDesktopRawAuth(ctx)
    const decode = (value) => {
      if (typeof value !== "string" || !value.startsWith("cursor-safe-storage:")) return value
      if (!ctx.host.cursor || typeof ctx.host.cursor.decryptToken !== "function") {
        throw new Error("Cursor encrypted credentials require an updated host.")
      }
      return ctx.host.cursor.decryptToken(value)
    }
    return { accessToken: decode(rawAuth.accessToken), refreshToken: decode(rawAuth.refreshToken), source: "sqlite", rawAuth }
  }

  function encryptedDesktopAuth(authState) {
    return authState.source === "sqlite" && !!authState.rawAuth &&
      Object.values(authState.rawAuth).some((value) => typeof value === "string" && value.startsWith("cursor-safe-storage:"))
  }

  function credentialGenerationForAuthState(ctx, authState) {
    if (authState.rawAuth) authState = authState.rawAuth
    const accessToken = typeof authState.accessToken === "string" ? authState.accessToken : ""
    const refreshTokenValue = typeof authState.refreshToken === "string" ? authState.refreshToken : ""
    if (!accessToken && !refreshTokenValue) {
      throw "Selected Cursor account connection is unavailable."
    }
    const framed = "cursor-credential-v1\n" +
      String(accessToken.length) + ":" + accessToken +
      String(refreshTokenValue.length) + ":" + refreshTokenValue
    return ctx.host.crypto.sha256Hex(framed)
  }

  function credentialGeneration(ctx, connectionTarget) {
    return credentialGenerationForAuthState(
      ctx,
      connectionTarget && connectionTarget.connectionKey === "cursor-desktop"
        ? loadDesktopRawAuth(ctx)
        : loadAuthStateForConnection(ctx, connectionTarget)
    )
  }

  function getTokenSubject(ctx, token) {
    if (!token) return null
    const payload = ctx.jwt.decodePayload(token)
    if (!payload || typeof payload.sub !== "string") return null
    const subject = payload.sub.trim()
    return subject || null
  }

  function persistAccessToken(ctx, source, accessToken, expectedAuthState) {
    if (source === "keychain") {
      return writeKeychainValue(ctx, KEYCHAIN_ACCESS_TOKEN_SERVICE, accessToken)
    }
    if (!expectedAuthState || !writeStateValueIfAuthUnchanged(ctx, "cursorAuth/accessToken", accessToken,
      expectedAuthState.rawAuth || expectedAuthState)) {
      throw "Account credentials changed during refresh. Try again."
    }
    return true
  }

  function persistScopedAccessTokenCas(
    ctx,
    connectionTarget,
    source,
    selectedSubject,
    accessToken,
    expectedGeneration
  ) {
    const current = loadAuthStateForConnection(ctx, connectionTarget)
    if (credentialGenerationForAuthState(ctx, current) !== expectedGeneration) {
      throw "Account credentials changed during refresh. Try again."
    }
    const currentSubject = getTokenSubject(ctx, current.accessToken) ||
      getTokenSubject(ctx, current.refreshToken)
    if (currentSubject !== selectedSubject || current.source !== source) {
      throw "Account identity changed during refresh. Try again."
    }
    if (source === "keychain" || encryptedDesktopAuth(current)) {
      // Encrypted Desktop credentials also remain read-only; never write plaintext over ciphertext.
      // macOS Keychain has no compare-by-value update primitive. Keep scoped refreshes in memory
      // so an old probe can never overwrite a concurrent CLI login or logout.
      return expectedGeneration
    }
    if (!writeStateValueIfAuthUnchanged(
      ctx,
      "cursorAuth/accessToken",
      accessToken,
      current
    )) {
      throw "Account credentials changed during refresh. Try again."
    }
    return credentialGenerationForAuthState(ctx, {
      accessToken,
      refreshToken: current.refreshToken,
      source,
    })
  }

  function getTokenExpiration(ctx, token) {
    const payload = ctx.jwt.decodePayload(token)
    if (!payload || typeof payload.exp !== "number") return null
    return payload.exp * 1000 // Convert to milliseconds
  }

  function needsRefresh(ctx, accessToken, nowMs) {
    if (!accessToken) return true
    const expiresAt = getTokenExpiration(ctx, accessToken)
    return ctx.util.needsRefreshByExpiry({
      nowMs,
      expiresAtMs: expiresAt,
      bufferMs: REFRESH_BUFFER_MS,
    })
  }

  function refreshToken(ctx, refreshTokenValue, source, persistRefreshedCredential, expectedAuthState) {
    if (!refreshTokenValue) {
      ctx.host.log.warn("refresh skipped: no refresh token")
      return null
    }

    ctx.host.log.info("attempting token refresh")
    try {
      const resp = ctx.util.request({
        method: "POST",
        url: REFRESH_URL,
        headers: { "Content-Type": "application/json" },
        bodyText: JSON.stringify({
          grant_type: "refresh_token",
          client_id: CLIENT_ID,
          refresh_token: refreshTokenValue,
        }),
        timeoutMs: 15000,
      })

      if (resp.status === 400 || resp.status === 401) {
        let errorInfo = null
        errorInfo = ctx.util.tryParseJson(resp.bodyText)
        const shouldLogout = errorInfo && errorInfo.shouldLogout === true
        ctx.host.log.error("refresh failed: status=" + resp.status + " shouldLogout=" + shouldLogout)
        if (shouldLogout) {
          throw "Session expired. " + LOGIN_HINT
        }
        throw "Token expired. " + LOGIN_HINT
      }

      if (resp.status < 200 || resp.status >= 300) {
        ctx.host.log.warn("refresh returned unexpected status: " + resp.status)
        return null
      }

      const body = ctx.util.tryParseJson(resp.bodyText)
      if (!body) {
        ctx.host.log.warn("refresh response not valid JSON")
        return null
      }

      // Check if server wants us to logout
      if (body.shouldLogout === true) {
        ctx.host.log.error("refresh response indicates shouldLogout=true")
        throw "Session expired. " + LOGIN_HINT
      }

      const newAccessToken = body.access_token
      if (!newAccessToken) {
        ctx.host.log.warn("refresh response missing access_token")
        return null
      }

      if (persistRefreshedCredential) {
        persistAccessToken(ctx, source, newAccessToken, expectedAuthState)
        ctx.host.log.info("refresh succeeded, token persisted")
      } else {
        ctx.host.log.info("refresh succeeded for scoped probe")
      }

      // Note: Cursor refresh returns access_token which is used as both
      // access and refresh token in some flows
      return newAccessToken
    } catch (e) {
      if (typeof e === "string") throw e
      ctx.host.log.error("refresh exception: " + String(e))
      return null
    }
  }

  function connectPost(ctx, url, token, timeoutMs) {
    return ctx.util.request({
      method: "POST",
      url: url,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
      },
      bodyText: "{}",
      timeoutMs: timeoutMs || 10000,
    })
  }

  function buildSessionToken(ctx, accessToken) {
    var payload = ctx.jwt.decodePayload(accessToken)
    if (!payload || !payload.sub) return null
    if (typeof payload.sub !== "string") return null
    var parts = payload.sub.split("|")
    if (parts.length > 2 || parts.some((part) => !part || /\s/.test(part))) return null
    var userId = parts.length === 2 ? parts[1] : parts[0]
    if (!userId) return null
    return { userId: userId, sessionToken: userId + "%3A%3A" + accessToken }
  }

  function verifyScopedLocalIdentity(ctx, accessToken, expectedSubject) {
    const session = buildSessionToken(ctx, accessToken)
    // The lease binds the complete subject, including the provider. A refreshed token
    // from another provider must never be accepted just because its user component matches.
    if (!session || !expectedSubject || ctx.jwt.decodePayload(accessToken)?.sub !== expectedSubject) {
      throw "Selected Cursor account identity could not be verified."
    }

    let response
    try {
      response = ctx.util.request({
        method: "GET",
        url: AUTH_ME_URL,
        headers: {
          Accept: "application/json",
          Cookie: "WorkosCursorSessionToken=" + session.sessionToken,
        },
        timeoutMs: 10000,
      })
    } catch (_error) {
      ctx.host.log.error("scoped identity verification request failed")
      throw "Selected Cursor account identity could not be verified."
    }

    const status = response && Number(response.status)
    if (!Number.isInteger(status) || status < 200 || status >= 300) {
      ctx.host.log.error(
        "scoped identity verification failed: status=" +
        (Number.isInteger(status) ? String(status) : "invalid")
      )
      throw "Selected Cursor account identity could not be verified."
    }
    const identity = ctx.util.tryParseJson(response.bodyText)
    const parts = expectedSubject.split("|")
    const acceptsBareSubject = parts.length === 2 && parts.every((part) => part && !/\s/.test(part)) &&
      identity && typeof identity.sub === "string" && !identity.sub.includes("|") && identity.sub === parts[1]
    // New responses omit the provider prefix. This validates only this accepted token;
    // account registration, fingerprints and cache ownership still use the full subject.
    if (!identity || typeof identity.sub !== "string" ||
        (identity.sub !== expectedSubject && !acceptsBareSubject)) {
      ctx.host.log.error("scoped identity verification failed")
      throw "Selected Cursor account identity could not be verified."
    }
  }

  function historyCredential(ctx, connectionTarget) {
    const authState = loadAuthStateForConnection(ctx, connectionTarget)
    const expectedGeneration = connectionTarget && connectionTarget.credentialGeneration
    if (typeof expectedGeneration !== "string" || !/^[a-f0-9]{64}$/.test(expectedGeneration)) {
      throw "Selected Cursor account credential lease is invalid."
    }
    if (credentialGenerationForAuthState(ctx, authState) !== expectedGeneration) {
      throw "Account credentials changed during refresh. Try again."
    }
    let accessToken = authState.accessToken
    const originalSubject = getTokenSubject(ctx, accessToken) || getTokenSubject(ctx, authState.refreshToken)
    if (needsRefresh(ctx, accessToken, Date.now())) {
      let refreshed = null
      try {
        refreshed = refreshToken(ctx, authState.refreshToken, authState.source, false)
      } catch (error) {
        if (!accessToken) throw error
      }
      if (refreshed) accessToken = refreshed
    }
    const session = buildSessionToken(ctx, accessToken)
    if (!session || !originalSubject || ctx.jwt.decodePayload(accessToken)?.sub !== originalSubject) {
      throw "Cursor model usage is unavailable for this local session."
    }
    return {
      cookieHeader: "WorkosCursorSessionToken=" + session.sessionToken,
    }
  }

  function grokBotLine(ctx, accessToken) {
    try {
      const response = connectPost(ctx, SAND_URL, accessToken, 5000)
      if (response.status < 200 || response.status >= 300) throw new Error("request failed")
      const status = ctx.util.tryParseJson(response.bodyText)
      if (!status || typeof status !== "object" || Array.isArray(status)) throw new Error("invalid response")
      if (status.usesPooledEnterpriseAllowance === true) return null
      if (status.includedLimitZero != null && typeof status.includedLimitZero !== "boolean") throw new Error("invalid allowance")
      const hasLimit = typeof status.includedLimitZero === "boolean"
        ? !status.includedLimitZero
        : status.hasNonZeroIncludedLimit
      function parseDate(value) {
        return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
          ? Date.parse(value) : NaN
      }
      const trialEnd = parseDate(status.sandTrialExpiresAt)
      const trial = hasLimit !== true && Number.isFinite(trialEnd) && trialEnd > Date.now()
      if (hasLimit === false && !trial) return null
      if (hasLimit !== true && !trial) throw new Error("allowance unavailable")
      const used = status.usagePercent
      if (typeof used !== "number" || !Number.isFinite(used) || used < 0) throw new Error("invalid percentage")
      const end = parseDate(status.nextResetTimestampUtc)
      const sharedWeekly = status.isUnified === true && hasLimit === true && Number.isFinite(end) && end > Date.now()
      return ctx.line.progress({
        label: sharedWeekly ? "Shared Weekly Usage" : "Grok Bot",
        ...(sharedWeekly ? { limitResourceKey: "weekly" } : {}),
        used: Math.min(100, used),
        limit: 100,
        format: { kind: "percent" },
        resetsAt: !trial && Number.isFinite(end) ? ctx.util.toIso(end) : null,
        // Paid included allowance resets weekly, even when its grant starts mid-week.
        periodDurationMs: !trial && Number.isFinite(end) ? 7 * 86400000 : null,
      })
    } catch (_) {
      // Never include response bodies, credentials, or transport exception text in logs.
      ctx.host.log.warn("Grok Bot usage unavailable; keeping the current Cursor plan usage")
      return ctx.line.text({ label: "Grok Bot", value: "Unavailable" })
    }
  }

  function fetchRequestBasedUsage(ctx, accessToken) {
    var session = buildSessionToken(ctx, accessToken)
    if (!session) {
      ctx.host.log.warn("request-based: cannot build session token")
      return null
    }
    try {
      var resp = ctx.util.request({
        method: "GET",
        url: REST_USAGE_URL + "?user=" + encodeURIComponent(session.userId),
        headers: {
          Cookie: "WorkosCursorSessionToken=" + session.sessionToken,
        },
        timeoutMs: 10000,
      })
      if (resp.status < 200 || resp.status >= 300) {
        ctx.host.log.warn("request-based usage returned status=" + resp.status)
        return null
      }
      return ctx.util.tryParseJson(resp.bodyText)
    } catch (e) {
      ctx.host.log.warn("request-based usage fetch failed: " + String(e))
      return null
    }
  }

  function fetchStripeBalance(ctx, accessToken) {
    var session = buildSessionToken(ctx, accessToken)
    if (!session) {
      ctx.host.log.warn("stripe: cannot build session token")
      return null
    }
    try {
      var resp = ctx.util.request({
        method: "GET",
        url: STRIPE_URL,
        headers: {
          Cookie: "WorkosCursorSessionToken=" + session.sessionToken,
        },
        timeoutMs: 10000,
      })
      if (resp.status < 200 || resp.status >= 300) {
        ctx.host.log.warn("stripe balance returned status=" + resp.status)
        return null
      }
      var stripe = ctx.util.tryParseJson(resp.bodyText)
      if (!stripe) return null
      var customerBalanceCents = Number(stripe.customerBalance)
      if (!Number.isFinite(customerBalanceCents)) return null
      // Stripe stores customer credits as a negative balance.
      return customerBalanceCents < 0 ? Math.abs(customerBalanceCents) : 0
    } catch (e) {
      ctx.host.log.warn("stripe balance fetch failed: " + String(e))
      return null
    }
  }

  function legacyCreditsLine(ctx, accessToken) {
    let grants = null
    try {
      const response = connectPost(ctx, CREDITS_URL, accessToken)
      if (response.status >= 200 && response.status < 300) {
        grants = ctx.util.tryParseJson(response.bodyText)
      }
    } catch (error) {
      ctx.host.log.warn("credit grants fetch failed: " + String(error))
    }

    const stripeBalanceCents = fetchStripeBalance(ctx, accessToken) || 0
    const hasGrants = grants && grants.hasCreditGrants === true
    const grantTotalCents = hasGrants ? parseInt(grants.totalCents, 10) : 0
    const grantUsedCents = hasGrants ? parseInt(grants.usedCents, 10) : 0
    const validGrants = hasGrants && grantTotalCents > 0 && !isNaN(grantTotalCents) && !isNaN(grantUsedCents)
    const combinedTotalCents = (validGrants ? grantTotalCents : 0) + stripeBalanceCents
    if (!(combinedTotalCents > 0)) return null
    return ctx.line.progress({
      label: "Credits",
      used: ctx.fmt.dollars(validGrants ? grantUsedCents : 0),
      limit: ctx.fmt.dollars(combinedTotalCents),
      format: { kind: "dollars" },
    })
  }

  function formatCursorPlan(ctx, planName) {
    const rawPlan = typeof planName === "string" ? planName.trim() : ""
    if (!rawPlan) return null
    if (rawPlan.toLowerCase() === "pro_plus") return "Pro+"
    return ctx.fmt.planLabel(rawPlan) || null
  }

  function parseBillingTimestamp(raw) {
    if (typeof raw !== "number" && (typeof raw !== "string" || !/^\d+$/.test(raw.trim()))) return null
    var value = Number(raw)
    return Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000 ? value : null
  }

  function onDemandLine(ctx, su) {
    if (!su) return null
    const limit = su.individualLimit ?? su.pooledLimit ?? 0
    const remaining = su.individualRemaining ?? su.pooledRemaining ?? 0
    return limit > 0 ? ctx.line.progress({
      label: "On-demand",
      used: ctx.fmt.dollars(limit - remaining),
      limit: ctx.fmt.dollars(limit),
      format: { kind: "dollars" },
    }) : null
  }

  function buildRequestBasedResult(ctx, accessToken, planName, unavailableMessage, allowance, spendLimitUsage) {
    var requestUsage = fetchRequestBasedUsage(ctx, accessToken)
    var lines = []

    if (requestUsage) {
      var gpt4 = requestUsage["gpt-4"]
      if (gpt4 && typeof gpt4.maxRequestUsage === "number" && gpt4.maxRequestUsage > 0) {
        var used = gpt4.numRequests || 0
        var limit = gpt4.maxRequestUsage

        lines.push(ctx.line.progress({
          label: "Requests",
          used: used,
          limit: limit,
          format: { kind: "count", suffix: "requests" },
        }))
      }
    }

    if (lines.length === 0) {
      if (requestUsage && typeof requestUsage === "object" && !Array.isArray(requestUsage) &&
          !Object.prototype.hasOwnProperty.call(requestUsage, "error") && !Object.prototype.hasOwnProperty.call(requestUsage, "gpt-4") &&
          allowance && allowance.limitResourceKey === "weekly") {
        const onDemand = onDemandLine(ctx, spendLimitUsage)
        return { plan: formatCursorPlan(ctx, planName), lines: onDemand ? [allowance, onDemand] : [allowance] }
      }
      ctx.host.log.warn("request-based: no usage data available")
      throw unavailableMessage
    }

    var plan = formatCursorPlan(ctx, planName)
    if (allowance && allowance.limitResourceKey !== "weekly") lines.push(allowance)

    return { plan: plan, lines: lines }
  }

  function buildEnterpriseResult(ctx, accessToken, planName, allowance, spendLimitUsage) {
    return buildRequestBasedResult(
      ctx,
      accessToken,
      planName,
      "Enterprise usage data unavailable. Try again later.",
      allowance, spendLimitUsage
    )
  }

  function buildTeamRequestBasedResult(ctx, accessToken, planName, allowance, spendLimitUsage) {
    return buildRequestBasedResult(
      ctx,
      accessToken,
      planName,
      "Team request-based usage data unavailable. Try again later.",
      allowance, spendLimitUsage
    )
  }

  function buildUnknownRequestBasedResult(ctx, accessToken, planName, allowance, spendLimitUsage) {
    return buildRequestBasedResult(
      ctx,
      accessToken,
      planName,
      "Cursor request-based usage data unavailable. Try again later.",
      allowance, spendLimitUsage
    )
  }

  function probeCurrent(ctx, connectionTarget, captureBillingAccount) {
    const authState = loadAuthStateForConnection(ctx, connectionTarget)
    const isScopedProbe = connectionTarget !== undefined && connectionTarget !== null
    let leaseGeneration = isScopedProbe ? connectionTarget.credentialGeneration : null
    const selectedSubject = isScopedProbe
      ? getTokenSubject(ctx, authState.accessToken) || getTokenSubject(ctx, authState.refreshToken)
      : null
    if (isScopedProbe) {
      const expectedGeneration = connectionTarget.credentialGeneration
      if (typeof expectedGeneration !== "string" || !/^[a-f0-9]{64}$/.test(expectedGeneration)) {
        throw "Selected Cursor account credential lease is invalid."
      }
      if (credentialGenerationForAuthState(ctx, authState) !== expectedGeneration) {
        throw "Account credentials changed during refresh. Try again."
      }
      if (!selectedSubject) {
        throw "Selected Cursor account identity could not be verified."
      }
    }
    let accessToken = authState.accessToken
    const refreshTokenValue = authState.refreshToken
    const authSource = authState.source

    if (!accessToken && !refreshTokenValue) {
      ctx.host.log.error("probe failed: no access or refresh token in sqlite/keychain")
      throw "Not logged in. " + LOGIN_HINT
    }

    ctx.host.log.info("tokens loaded from " + authSource + ": accessToken=" + (accessToken ? "yes" : "no") + " refreshToken=" + (refreshTokenValue ? "yes" : "no"))

    const nowMs = Date.now()
    let pendingScopedAccessToken = null

    // Proactively refresh if token is expired or about to expire
    if (needsRefresh(ctx, accessToken, nowMs)) {
      ctx.host.log.info("token needs refresh (expired or expiring soon)")
      let refreshed = null
      try {
        refreshed = refreshToken(ctx, refreshTokenValue, authSource, !connectionTarget && !encryptedDesktopAuth(authState), authState)
      } catch (e) {
        // If refresh fails but we have an access token, try it anyway
        ctx.host.log.warn("refresh failed but have access token, will try: " + String(e))
        if (!accessToken) throw e
      }
      if (refreshed) {
        accessToken = refreshed
        if (isScopedProbe) pendingScopedAccessToken = refreshed
      } else if (!accessToken) {
        ctx.host.log.error("refresh failed and no access token available")
        throw "Not logged in. " + LOGIN_HINT
      }
    }

    if (isScopedProbe) {
      verifyScopedLocalIdentity(ctx, accessToken, selectedSubject)
      if (pendingScopedAccessToken) {
        leaseGeneration = persistScopedAccessTokenCas(
          ctx,
          connectionTarget,
          authSource,
          selectedSubject,
          pendingScopedAccessToken,
          leaseGeneration
        )
      }
    }

    let usageResp
    let didRefresh = false
    try {
      usageResp = ctx.util.retryOnceOnAuth({
        request: (token) => {
          try {
            return connectPost(ctx, USAGE_URL, token || accessToken)
          } catch (e) {
            ctx.host.log.error("usage request exception: " + String(e))
            if (didRefresh) {
              throw "Usage request failed after refresh. Try again."
            }
            throw "Usage request failed. Check your connection."
          }
        },
        refresh: () => {
          ctx.host.log.info("usage returned 401, attempting refresh")
          didRefresh = true
          const refreshed = refreshToken(ctx, refreshTokenValue, authSource, !connectionTarget && !encryptedDesktopAuth(authState), authState)
          if (refreshed) {
            accessToken = refreshed
            if (isScopedProbe) {
              verifyScopedLocalIdentity(ctx, refreshed, selectedSubject)
              leaseGeneration = persistScopedAccessTokenCas(
                ctx,
                connectionTarget,
                authSource,
                selectedSubject,
                refreshed,
                leaseGeneration
              )
            }
          }
          return refreshed
        },
      })
    } catch (e) {
      if (typeof e === "string") throw e
      ctx.host.log.error("usage request failed: " + String(e))
      throw "Usage request failed. Check your connection."
    }

    if (ctx.util.isAuthStatus(usageResp.status)) {
      ctx.host.log.error("usage returned auth error after all retries: status=" + usageResp.status)
      throw "Token expired. " + LOGIN_HINT
    }

    if (usageResp.status < 200 || usageResp.status >= 300) {
      ctx.host.log.error("usage returned error: status=" + usageResp.status)
      throw "Usage request failed (HTTP " + String(usageResp.status) + "). Try again later."
    }

    ctx.host.log.info("usage fetch succeeded")

    const usage = ctx.util.tryParseJson(usageResp.bodyText)
    if (usage === null || typeof usage !== "object" || Array.isArray(usage) ||
        Object.prototype.hasOwnProperty.call(usage, "error") ||
        (usage.planUsage != null && (typeof usage.planUsage !== "object" || Array.isArray(usage.planUsage)))) {
      throw "Usage response invalid. Try again later."
    }

    // Fetch plan info early (needed for request-based fallback detection)
    let planName = ""
    let isMerged = false
    let planInfoUnavailable = false
    try {
      const planResp = connectPost(ctx, PLAN_URL, accessToken)
      if (planResp.status >= 200 && planResp.status < 300) {
        const plan = ctx.util.tryParseJson(planResp.bodyText)
        isMerged = plan?.isMerged === true
        if (plan && plan.planInfo && plan.planInfo.planName) {
          planName = plan.planInfo.planName
        }
      } else {
        planInfoUnavailable = true
        ctx.host.log.warn("plan info returned error: status=" + planResp.status)
      }
    } catch (e) {
      planInfoUnavailable = true
      ctx.host.log.warn("plan info fetch failed: " + String(e))
    }
    captureBillingAccount(accessToken, isMerged)

    const normalizedPlanName = typeof planName === "string"
      ? planName.toLowerCase()
      : ""
    // One selected-account Sand response serves either Grok Bot or the shared pool.
    const allowance = grokBotLine(ctx, accessToken)
    if (allowance && allowance.limitResourceKey === "weekly" && usage.planUsage) {
      for (const key of ["limit", "remaining", "totalSpend", "totalPercentUsed", "autoPercentUsed", "apiPercentUsed"]) {
        const value = usage.planUsage[key]
        if (value != null && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
          throw "Usage response invalid. Try again later."
        }
      }
    }

    const hasPlanUsage = !!usage.planUsage
    const hasPlanUsageLimit = hasPlanUsage &&
      typeof usage.planUsage.limit === "number" &&
      Number.isFinite(usage.planUsage.limit)
    const planUsageLimitMissing = hasPlanUsage && !hasPlanUsageLimit
    const hasTotalUsagePercent = hasPlanUsage &&
      typeof usage.planUsage.totalPercentUsed === "number" &&
      Number.isFinite(usage.planUsage.totalPercentUsed)

    // Enterprise and some Team request-based accounts can return no planUsage
    // or a planUsage object without limit from the Connect API.
    const needsRequestBasedFallback = usage.enabled !== false && (!hasPlanUsage || planUsageLimitMissing) && (
      normalizedPlanName === "enterprise" ||
      normalizedPlanName === "team"
    )
    if (needsRequestBasedFallback) {
      if (normalizedPlanName === "enterprise") {
        ctx.host.log.info("detected enterprise account, using REST usage API")
        return buildEnterpriseResult(ctx, accessToken, planName, allowance, usage.spendLimitUsage)
      }
      ctx.host.log.info("detected team request-based account, using REST usage API")
      return buildTeamRequestBasedResult(ctx, accessToken, planName, allowance, usage.spendLimitUsage)
    }

    const needsFallbackWithoutPlanInfo = usage.enabled !== false &&
      (!hasPlanUsage || planUsageLimitMissing) &&
      !hasTotalUsagePercent &&
      !normalizedPlanName &&
      planInfoUnavailable
    if (needsFallbackWithoutPlanInfo) {
      ctx.host.log.info("plan info unavailable with missing planUsage, attempting REST usage API fallback")
      return buildUnknownRequestBasedResult(ctx, accessToken, planName, allowance, usage.spendLimitUsage)
    }

    if (usage.enabled !== false && planUsageLimitMissing && !hasTotalUsagePercent) {
      ctx.host.log.warn("planUsage.limit missing, attempting REST usage API fallback")
      try {
        return buildUnknownRequestBasedResult(ctx, accessToken, planName, allowance, usage.spendLimitUsage)
      } catch (e) {
        ctx.host.log.warn("REST usage fallback unavailable: " + String(e))
      }
    }

    // Team plans may omit `enabled` even with valid plan usage data.
    if (usage.enabled === false || !usage.planUsage) {
      if (usage.enabled === true && allowance && allowance.limitResourceKey === "weekly") {
        return buildUnknownRequestBasedResult(ctx, accessToken, planName, allowance, usage.spendLimitUsage)
      }
      if (usage.enabled === true) {
        const spend = usage.spendLimitUsage
        if (spend != null && (typeof spend !== "object" || Array.isArray(spend) ||
          ["individualLimit", "individualRemaining", "pooledLimit", "pooledRemaining"].some((key) =>
            spend[key] != null && (typeof spend[key] !== "number" || !Number.isFinite(spend[key]) || spend[key] < 0)))) {
          throw "Usage response invalid. Try again later."
        }
        return { plan: formatCursorPlan(ctx, planName), lines: [], requiresBillingReading: true }
      }
      throw "No active Cursor subscription."
    }

    let plan = formatCursorPlan(ctx, planName)

    const lines = []
    const pu = usage.planUsage

    if (!isMerged) {
      const credits = legacyCreditsLine(ctx, accessToken)
      if (credits) lines.push(credits)
    }

    // Total usage (always present) - fallback primary metric
    if (!hasPlanUsageLimit && !hasTotalUsagePercent) {
      throw "Total usage limit missing from API response."
    }
    const planUsed = hasPlanUsageLimit
      ? (typeof pu.totalSpend === "number"
        ? pu.totalSpend
        : pu.limit - (pu.remaining ?? 0))
      : 0
    const computedPercentUsed = hasPlanUsageLimit && pu.limit > 0
      ? (planUsed / pu.limit) * 100
      : 0
    const totalUsagePercent = hasTotalUsagePercent
      ? pu.totalPercentUsed
      : computedPercentUsed

    // Only provider-reported start and end dates define a billing period.
    var cycleStart = parseBillingTimestamp(usage.billingCycleStart)
    var cycleEnd = parseBillingTimestamp(usage.billingCycleEnd)
    var billingPeriodMs = cycleStart !== null && cycleEnd !== null && cycleEnd > cycleStart
      ? cycleEnd - cycleStart
      : null

    const su = usage.spendLimitUsage
    const isTeamAccount = (
      normalizedPlanName === "team" ||
      (su && su.limitType === "team") ||
      (su && typeof su.pooledLimit === "number" && su.pooledLimit > 0)
    )

    if (isTeamAccount) {
      if (!hasPlanUsageLimit) {
        ctx.host.log.warn("team-inferred account missing planUsage.limit, attempting REST usage API fallback")
        return buildUnknownRequestBasedResult(ctx, accessToken, planName, allowance, usage.spendLimitUsage)
      }
      lines.push(ctx.line.progress({
        label: "Total usage",
        used: ctx.fmt.dollars(planUsed),
        limit: ctx.fmt.dollars(pu.limit),
        format: { kind: "dollars" },
        resetsAt: ctx.util.toIso(cycleEnd),
        periodDurationMs: billingPeriodMs
      }))

      if (typeof pu.bonusSpend === "number" && pu.bonusSpend > 0) {
        lines.push(ctx.line.text({ label: "Bonus spend", value: "$" + String(ctx.fmt.dollars(pu.bonusSpend)) }))
      }
    } else {
      lines.push(ctx.line.progress({
        label: "Total usage",
        used: totalUsagePercent,
        limit: 100,
        format: { kind: "percent" },
        resetsAt: ctx.util.toIso(cycleEnd),
        periodDurationMs: billingPeriodMs
      }))
    }

    if (typeof pu.autoPercentUsed === "number" && Number.isFinite(pu.autoPercentUsed)) {
      lines.push(ctx.line.progress({
        label: "Cursor Models",
        used: pu.autoPercentUsed,
        limit: 100,
        format: { kind: "percent" },
        resetsAt: ctx.util.toIso(cycleEnd),
        periodDurationMs: billingPeriodMs
      }))
    }

    if (typeof pu.apiPercentUsed === "number" && Number.isFinite(pu.apiPercentUsed)) {
      lines.push(ctx.line.progress({
        label: "Other Models",
        used: pu.apiPercentUsed,
        limit: 100,
        format: { kind: "percent" },
        resetsAt: ctx.util.toIso(cycleEnd),
        periodDurationMs: billingPeriodMs
      }))
    }

    if (allowance) {
      if (allowance.limitResourceKey === "weekly") {
        for (let index = lines.length - 1; index >= 0; index--) {
          if (["Total usage", "Cursor Models", "Other Models"].includes(lines[index].label)) lines.splice(index, 1)
        }
      }
      lines.push(allowance)
    }

    // On-demand (if available) - not a primary candidate
    const onDemand = onDemandLine(ctx, su)
    if (onDemand) lines.push(onDemand)

    return { plan: plan, lines: lines }
  }

  function probe(ctx, connectionTarget) {
    let selectedToken, isMerged
    const { requiresBillingReading, ...output } = probeCurrent(ctx, connectionTarget, (token, merged) => {
      selectedToken = token
      isMerged = merged
    })
    const enriched = __openusage_cursor_unified.enrich(ctx, output, buildSessionToken(ctx, selectedToken))
    if (isMerged) {
      const balance = __openusage_cursor_unified.prepaidBalance(ctx, () =>
        connectPost(ctx, PREPAID_CREDITS_URL, selectedToken, 5000))
      if (balance !== null || !requiresBillingReading || enriched.lines.length > 0) {
        enriched.lines.unshift(ctx.line.text({ label: "Credits", value: balance ?? "Unavailable" }))
      }
    }
    if (requiresBillingReading && enriched.lines.length === 0) {
      throw isMerged ? "Cursor billing data is unavailable. Try again later." : "No active Cursor subscription."
    }
    return enriched
  }

  globalThis.__openusage_plugin = {
    id: "cursor",
    probe,
    discoverConnections,
    credentialGeneration,
    historyCredential,
  }
})()
