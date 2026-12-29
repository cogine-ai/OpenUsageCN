(function () {
  const KEYCHAIN_SERVICE = "OpenUsageCN-copilot";
  const GH_KEYCHAIN_SERVICE = "gh:github.com";
  const USAGE_URL = "https://api.github.com/copilot_internal/user";
  const RATE_LIMIT_MESSAGE = "GitHub is limiting requests. Try again later.";

  function readJson(ctx, path) {
    try {
      if (!ctx.host.fs.exists(path)) return null;
      const text = ctx.host.fs.readText(path);
      return ctx.util.tryParseJson(text);
    } catch (e) {
      ctx.host.log.warn("readJson failed for " + path + ": " + String(e));
      return null;
    }
  }

  function writeJson(ctx, path, value) {
    try {
      ctx.host.fs.writeText(path, JSON.stringify(value));
    } catch (e) {
      ctx.host.log.warn("writeJson failed for " + path + ": " + String(e));
    }
  }

  function saveToken(ctx, token) {
    try {
      ctx.host.keychain.writeGenericPassword(
        KEYCHAIN_SERVICE,
        JSON.stringify({ token: token }),
      );
    } catch (e) {
      ctx.host.log.warn("keychain write failed: " + String(e));
    }
    writeJson(ctx, ctx.app.pluginDataDir + "/auth.json", { token: token });
  }

  function clearCachedToken(ctx) {
    try {
      ctx.host.keychain.deleteGenericPassword(KEYCHAIN_SERVICE);
    } catch (e) {
      ctx.host.log.info("keychain delete failed: " + String(e));
    }
    writeJson(ctx, ctx.app.pluginDataDir + "/auth.json", null);
  }

  function loadTokenFromKeychain(ctx) {
    try {
      const raw = ctx.host.keychain.readGenericPassword(KEYCHAIN_SERVICE);
      if (raw) {
        const parsed = ctx.util.tryParseJson(raw);
        if (parsed && parsed.token) {
          ctx.host.log.info("token loaded from OpenUsageCN keychain");
          return { token: parsed.token, source: "keychain" };
        }
      }
    } catch (e) {
      ctx.host.log.info("OpenUsageCN keychain read failed: " + String(e));
    }
    return null;
  }

  function loadTokenFromGhCli(ctx) {
    try {
      const raw = ctx.host.keychain.readGenericPassword(GH_KEYCHAIN_SERVICE);
      if (raw) {
        let token = raw;
        if (
          typeof token === "string" &&
          token.indexOf("go-keyring-base64:") === 0
        ) {
          token = ctx.base64.decode(token.slice("go-keyring-base64:".length));
        }
        if (token) {
          ctx.host.log.info("token loaded from gh CLI keychain");
          return { token: token, source: "gh-cli" };
        }
      }
    } catch (e) {
      ctx.host.log.info("gh CLI keychain read failed: " + String(e));
    }
    return null;
  }

  function loadTokenFromStateFile(ctx) {
    const data = readJson(ctx, ctx.app.pluginDataDir + "/auth.json");
    if (data && data.token) {
      ctx.host.log.info("token loaded from state file");
      return { token: data.token, source: "state" };
    }
    return null;
  }

  function loadToken(ctx, waits) {
    const cached = loadTokenFromKeychain(ctx);
    if (cached && !isWaiting(ctx, cached.token, waits)) return cached;
    // A different gh login can refresh while the cached login is waiting.
    return loadTokenFromGhCli(ctx) || cached || loadTokenFromStateFile(ctx);
  }

  function validRetryTime(time, now) {
    return Number.isFinite(time) && time > now && time <= now + 7 * 24 * 60 * 60 * 1000;
  }

  function normalizeWaits(saved, now) {
    if (!saved) return [];
    if (Array.isArray(saved)) {
      return saved.filter((wait) => validRetryTime(wait?.until, now));
    }
    if (typeof saved !== "object") return [];
    // Older builds stored one wait object or a fingerprint map before multi-login arrays.
    if (typeof saved.fingerprint === "string" && validRetryTime(saved.until, now)) {
      return [{ fingerprint: saved.fingerprint, until: saved.until }];
    }
    return Object.entries(saved)
      .filter(([, until]) => validRetryTime(until, now))
      .map(([fingerprint, until]) => ({ fingerprint, until }));
  }

  function activeWaits(ctx) {
    return normalizeWaits(readJson(ctx, ctx.app.pluginDataDir + "/rate-limit.json"), Date.now());
  }

  function isWaiting(ctx, token, waits) {
    if (!waits.length) return false;
    const fingerprint = ctx.host.crypto.sha256Hex(token);
    return waits.some((wait) => wait.fingerprint === fingerprint);
  }

  function checkRateLimit(ctx, resp, token, waits) {
    if (resp.status !== 429 && resp.status !== 403) return;
    const headers = resp.headers || {};
    const remaining = headers["x-ratelimit-remaining"] ?? headers["X-RateLimit-Remaining"];
    const retryAfter = headers["retry-after"] ?? headers["Retry-After"];
    // GitHub can report either primary or secondary rate limits as 403.
    if (resp.status === 403 && remaining !== "0" && retryAfter == null) return;
    const now = Date.now();
    const reset = headers["x-ratelimit-reset"] ?? headers["X-RateLimit-Reset"];
    const resetAt = remaining === "0" && /^\d+$/.test(reset) ? Number(reset) * 1000 : 0;
    const retryAt = /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000
      : / GMT$/.test(retryAfter) ? Date.parse(retryAfter) : 0;
    const until = Math.max(validRetryTime(resetAt, now) ? resetAt : 0, validRetryTime(retryAt, now) ? retryAt : 0);
    if (until) {
      waits.push({ until, fingerprint: ctx.host.crypto.sha256Hex(token) });
      writeJson(ctx, ctx.app.pluginDataDir + "/rate-limit.json", waits);
    }
    ctx.host.log.warn("GitHub rate limited the Copilot request (HTTP " + resp.status + ")");
    throw RATE_LIMIT_MESSAGE;
  }

  function fetchUsage(ctx, token, waits) {
    if (isWaiting(ctx, token, waits)) {
      ctx.host.log.info("Copilot refresh deferred until the GitHub rate limit expires");
      throw RATE_LIMIT_MESSAGE;
    }
    let resp;
    try {
      resp = ctx.util.request({
        method: "GET",
        url: USAGE_URL,
        headers: {
          Authorization: "token " + token,
          Accept: "application/json",
          "Editor-Version": "vscode/1.96.2",
          "Editor-Plugin-Version": "copilot-chat/0.26.7",
          "User-Agent": "GitHubCopilotChat/0.26.7",
          "X-Github-Api-Version": "2025-04-01",
        },
        timeoutMs: 10000,
      });
    } catch (e) {
      ctx.host.log.error("Copilot usage request failed");
      throw "Usage request failed. Check your connection.";
    }
    checkRateLimit(ctx, resp, token, waits);
    return resp;
  }

  function makeProgressLine(ctx, label, snapshot, resetDate, tokenBasedBilling) {
    if (!snapshot) return null;
    const { entitlement, remaining } = snapshot;
    let percent = snapshot.percent_remaining;
    if (percent == null && !snapshot.unlimited &&
        Number.isFinite(entitlement) && entitlement > 0 &&
        Number.isFinite(remaining) && remaining >= 0 && remaining <= entitlement) {
      percent = (remaining / entitlement) * 100;
    }
    if (!Number.isFinite(percent)) return null;
    // Token billing can leave the old Premium meter at 100% despite overage.
    if (tokenBasedBilling === true && percent === 100 &&
        Number.isFinite(entitlement) && entitlement > 0 && remaining === entitlement &&
        snapshot.credits_used === 0 && Number.isFinite(snapshot.overage_count) && snapshot.overage_count > 0) {
      ctx.host.log.warn("Copilot Premium quota conflicts with reported overage");
      return ctx.line.badge({
        label,
        text: "暂不可用",
        subtitle: "GitHub 返回的超额记录与剩余额度不一致。",
        color: "#f59e0b",
      });
    }
    const usedPercent = Math.min(100, Math.max(0, 100 - percent));
    return ctx.line.progress({
      label: label,
      used: usedPercent,
      limit: 100,
      format: { kind: "percent" },
      resetsAt: ctx.util.toIso(resetDate),
      periodDurationMs: 30 * 24 * 60 * 60 * 1000,
    });
  }

  function makeLimitedProgressLine(ctx, label, remaining, total, resetDate) {
    if (typeof remaining !== "number" || typeof total !== "number" || total <= 0)
      return null;
    const used = total - remaining;
    const usedPercent = Math.min(100, Math.max(0, Math.round((used / total) * 100)));
    return ctx.line.progress({
      label: label,
      used: usedPercent,
      limit: 100,
      format: { kind: "percent" },
      resetsAt: ctx.util.toIso(resetDate),
      periodDurationMs: 30 * 24 * 60 * 60 * 1000,
    });
  }

  function probe(ctx) {
    const waits = activeWaits(ctx);
    let cred = loadToken(ctx, waits);
    if (!cred) {
      throw "Not logged in. Run `gh auth login` first.";
    }

    let resp = fetchUsage(ctx, cred.token, waits);

    if (resp.status === 401 || resp.status === 403) {
      // If cached token is stale, clear it and try fallback sources
      if (cred.source === "keychain") {
        ctx.host.log.info("cached token invalid, trying fallback sources");
        clearCachedToken(ctx);
        const fallback = loadTokenFromGhCli(ctx);
        if (fallback) {
          cred = fallback;
          resp = fetchUsage(ctx, cred.token, waits);
        }
      }
      // Still failing after retry
      if (resp.status === 401 || resp.status === 403) {
        throw "Token invalid. Run `gh auth login` to re-authenticate.";
      }
    }

    if (resp.status < 200 || resp.status >= 300) {
      ctx.host.log.error("usage returned error: status=" + resp.status);
      throw (
        "Usage request failed (HTTP " +
        String(resp.status) +
        "). Try again later."
      );
    }

    const data = ctx.util.tryParseJson(resp.bodyText);
    if (data === null) {
      throw "Usage response invalid. Try again later.";
    }
    if (cred.source === "gh-cli") saveToken(ctx, cred.token);

    ctx.host.log.info("usage fetch succeeded");

    const lines = [];
    let plan = null;
    if (data.copilot_plan) {
      plan = ctx.fmt.planLabel(data.copilot_plan);
    }

    // Paid tier: quota_snapshots
    const snapshots = data.quota_snapshots;
    if (snapshots) {
      const premiumLine = makeProgressLine(
        ctx,
        "Premium",
        snapshots.premium_interactions,
        data.quota_reset_date,
        data.token_based_billing,
      );
      if (premiumLine) lines.push(premiumLine);

      const chatLine = makeProgressLine(
        ctx,
        "Chat",
        snapshots.chat,
        data.quota_reset_date,
      );
      if (chatLine) lines.push(chatLine);
    }

    // Free tier: limited_user_quotas
    if (data.limited_user_quotas && data.monthly_quotas) {
      const lq = data.limited_user_quotas;
      const mq = data.monthly_quotas;
      const resetDate = data.limited_user_reset_date;

      const chatLine = makeLimitedProgressLine(ctx, "Chat", lq.chat, mq.chat, resetDate);
      if (chatLine) lines.push(chatLine);

      const completionsLine = makeLimitedProgressLine(ctx, "Completions", lq.completions, mq.completions, resetDate);
      if (completionsLine) lines.push(completionsLine);
    }

    if (lines.length === 0) {
      lines.push(
        ctx.line.badge({
          label: "Status",
          text: "No usage data",
          color: "#a3a3a3",
        }),
      );
    }

    return { plan: plan, lines: lines };
  }

  globalThis.__openusage_plugin = { id: "copilot", probe };
})();
