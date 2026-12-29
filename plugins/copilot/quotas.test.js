import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePluginTestContext } from "../test-helpers.js";

describe("Copilot quota refresh", () => {
  let ctx, plugin;

  beforeEach(async () => {
    vi.resetModules();
    await import("./plugin.js");
    plugin = globalThis.__openusage_plugin;
    ctx = makePluginTestContext();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ctx.nowIso));
    ctx.host.keychain.readGenericPassword.mockImplementation((name) =>
      name === "OpenUsageCN-copilot" ? '{"token":"cached"}' : "alternative",
    );
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    [403, { "x-ratelimit-remaining": "0" }],
    [403, { "Retry-After": "120" }],
    [429, {}],
  ])("keeps the same login on HTTP %i with %j", (status, headers) => {
    ctx.host.http.request.mockReturnValue({ status, headers, bodyText: "private" });
    expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    expect(ctx.host.http.request).toHaveBeenCalledOnce();
    expect(ctx.host.keychain.readGenericPassword).toHaveBeenCalledOnce();
    expect(ctx.host.keychain.deleteGenericPassword).not.toHaveBeenCalled();
    expect(ctx.host.keychain.writeGenericPassword).not.toHaveBeenCalled();
    expect(ctx.host.fs.exists(ctx.app.pluginDataDir + "/auth.json")).toBe(false);
    expect(ctx.host.log.warn).toHaveBeenCalled();
    expect(JSON.stringify(ctx.host.log.warn.mock.calls)).not.toContain("private");
  });

  it("reports rate limiting on a retry with a fresh GitHub CLI login", () => {
    ctx.host.http.request.mockReturnValueOnce({ status: 401 }).mockReturnValueOnce({
      status: 403, headers: { "retry-after": "120" },
    });
    expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    expect(ctx.host.http.request).toHaveBeenCalledTimes(2);
    expect(ctx.host.keychain.writeGenericPassword).not.toHaveBeenCalled();
  });

  it.each([
    [403, { "retry-after": "120" }],
    [429, { "Retry-After": "Mon, 02 Feb 2026 00:02:00 GMT" }],
    [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse("2026-02-02T00:02Z") / 1000) }],
  ])("honors the server wait across probes for %i %j", async (status, headers) => {
    ctx.host.keychain.readGenericPassword.mockImplementation((name) =>
      name === "OpenUsageCN-copilot" ? '{"token":"cached"}' : "cached",
    );
    ctx.host.http.request
      .mockReturnValueOnce({ status, headers })
      .mockReturnValue({ status: 200, bodyText: '{"copilot_plan":"pro"}' });
    expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    expect(JSON.stringify(ctx.host.fs.writeText.mock.calls)).not.toContain("cached");
    vi.resetModules();
    await import("./plugin.js");
    vi.advanceTimersByTime(119_000);
    expect(() => globalThis.__openusage_plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    expect(ctx.host.http.request).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1_000);
    expect(globalThis.__openusage_plugin.probe(ctx).plan).toBe("Pro");
    expect(ctx.host.http.request).toHaveBeenCalledTimes(2);
  });

  it("does not apply an earlier login's wait to a new token", () => {
    ctx.host.http.request
      .mockReturnValueOnce({ status: 429, headers: { "retry-after": "120" } })
      .mockReturnValue({ status: 200, bodyText: '{"copilot_plan":"business"}' });
    expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    ctx.host.keychain.readGenericPassword.mockReturnValue('{"token":"new"}');
    expect(plugin.probe(ctx).plan).toBe("Business");
    expect(ctx.host.http.request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["array", (wait) => [wait]],
    ["legacy wait object", (wait) => wait],
    ["legacy fingerprint map", (wait) => ({ [wait.fingerprint]: wait.until })],
  ])("honors a saved wait from %s when the CLI has no other login", (_label, wrap) => {
    const wait = { fingerprint: ctx.host.crypto.sha256Hex("cached"), until: Date.now() + 60_000 };
    ctx.host.fs.writeText(ctx.app.pluginDataDir + "/rate-limit.json", JSON.stringify(wrap(wait)));
    ctx.host.keychain.readGenericPassword.mockImplementation((name) =>
      name === "OpenUsageCN-copilot" ? '{"token":"cached"}' : null,
    );
    ctx.host.http.request.mockReturnValue({ status: 200, bodyText: '{"copilot_plan":"pro"}' });
    expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    expect(ctx.host.http.request).not.toHaveBeenCalled();
  });

  it("keeps independent legacy map waits per token fingerprint", () => {
    const until = Date.now() + 60_000;
    const map = {
      [ctx.host.crypto.sha256Hex("cached")]: until,
      [ctx.host.crypto.sha256Hex("alternative")]: until,
    };
    ctx.host.fs.writeText(ctx.app.pluginDataDir + "/rate-limit.json", JSON.stringify(map));
    ctx.host.http.request.mockReturnValue({ status: 200, bodyText: '{"copilot_plan":"pro"}' });
    ctx.host.keychain.readGenericPassword.mockImplementation((name) =>
      name === "OpenUsageCN-copilot" ? '{"token":"cached"}' : null,
    );
    expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    ctx.host.keychain.readGenericPassword.mockImplementation((name) =>
      name === "OpenUsageCN-copilot" ? null : "alternative",
    );
    expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    expect(ctx.host.http.request).not.toHaveBeenCalled();
  });

  it("uses a different GitHub CLI login while the cached token is waiting", () => {
    ctx.host.http.request
      .mockReturnValueOnce({ status: 429, headers: { "retry-after": "120" } })
      .mockReturnValueOnce({ status: 200, bodyText: '{"copilot_plan":"business"}' });
    expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    expect(plugin.probe(ctx).plan).toBe("Business");
    expect(ctx.host.http.request.mock.calls.map(([req]) => req.headers.Authorization))
      .toEqual(["token cached", "token alternative"]);
    expect(ctx.host.keychain.writeGenericPassword).toHaveBeenCalledWith(
      "OpenUsageCN-copilot", '{"token":"alternative"}',
    );
    expect(ctx.host.keychain.deleteGenericPassword).not.toHaveBeenCalled();
  });

  it("keeps independent waits when the GitHub CLI login is also limited", () => {
    ctx.host.http.request
      .mockReturnValueOnce({ status: 429, headers: { "retry-after": "120" } })
      .mockReturnValueOnce({ status: 403, headers: { "retry-after": "30" } })
      .mockReturnValueOnce({ status: 200, bodyText: '{"copilot_plan":"pro"}' });
    for (let i = 0; i < 3; i++) {
      expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    }
    expect(ctx.host.http.request).toHaveBeenCalledTimes(2);
    expect(ctx.host.keychain.writeGenericPassword).not.toHaveBeenCalled();
    expect(JSON.stringify(ctx.host.fs.writeText.mock.calls)).not.toMatch(/cached|alternative/);
    vi.advanceTimersByTime(30_000);
    expect(plugin.probe(ctx).plan).toBe("Pro");
    expect(ctx.host.http.request.mock.calls[2][0].headers.Authorization).toBe("token alternative");
  });

  it.each([
    [{ status: 401 }, "Token invalid"],
    [{ status: 200, bodyText: "invalid" }, "Usage response invalid"],
  ])("keeps the waiting login when the CLI returns %j", (response, error) => {
    ctx.host.http.request
      .mockReturnValueOnce({ status: 429, headers: { "retry-after": "120" } })
      .mockReturnValueOnce(response);
    expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    expect(() => plugin.probe(ctx)).toThrow(error);
    expect(ctx.host.keychain.deleteGenericPassword).not.toHaveBeenCalled();
    expect(ctx.host.keychain.writeGenericPassword).not.toHaveBeenCalled();
    expect(ctx.host.fs.exists(ctx.app.pluginDataDir + "/auth.json")).toBe(false);
  });

  it.each([
    { "retry-after": "120invalid" },
    { "retry-after": "0" },
    { "retry-after": "-120" },
    { "retry-after": "9999999999999999" },
    { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" },
  ])("does not save an invalid or expired retry time %j", (headers) => {
    ctx.host.http.request.mockReturnValue({ status: 429, headers });
    expect(() => plugin.probe(ctx)).toThrow("GitHub is limiting requests.");
    expect(ctx.host.fs.writeText).not.toHaveBeenCalled();
  });

  function readSnapshot(premium, options = {}) {
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({
        quota_snapshots: { premium_interactions: premium, chat: { percent_remaining: 80 } },
        quota_reset_date: "2026-03-01",
        ...options,
      }),
    });
    return plugin.probe(ctx).lines;
  }

  it.each([
    [{ entitlement: 100, remaining: 75 }, 25],
    [{ entitlement: 200, remaining: 199 }, 0.5],
    [{ entitlement: 50, remaining: 0 }, 100],
    [{ entitlement: 50, remaining: 0, percent_remaining: 12 }, 88],
  ])("uses reported percent, or a fraction from valid counts, for %j", (premium, used) => {
    expect(readSnapshot(premium)[0]).toMatchObject({
      type: "progress", label: "Premium", used, limit: 100, resetsAt: "2026-03-01T00:00:00.000Z",
    });
  });

  it.each([
    { entitlement: 0, remaining: 0 },
    { entitlement: 100, remaining: -1 },
    { entitlement: 100, remaining: 101 },
    { entitlement: 100, remaining: null },
    { entitlement: 100, remaining: 100, unlimited: true },
  ])("never infers a premium allowance from invalid or unlimited counts %j", (premium) => {
    expect(readSnapshot(premium)).toMatchObject([{ label: "Chat", used: 20 }]);
  });

  const overage = { entitlement: 1500, remaining: 1500, credits_used: 0, overage_count: 100 };
  it.each([100, undefined])("flags overage with a conflicting full allowance (reported percent %s)", (percent) => {
    const lines = readSnapshot(
      { ...overage, percent_remaining: percent },
      { token_based_billing: true },
    );
    expect(lines).toMatchObject([
      { type: "badge", label: "Premium", text: "暂不可用" },
      { type: "progress", label: "Chat", used: 20 },
    ]);
    expect(ctx.host.log.warn).toHaveBeenCalled();
  });

  it.each([
    [true, { overage_count: 0 }, 0],
    [true, { remaining: 1350, percent_remaining: 90, credits_used: 150 }, 10],
    [false, {}, 0],
  ])("preserves reliable and legacy readings with token billing %s and %j", (billed, extra, used) => {
    const lines = readSnapshot(
      { ...overage, percent_remaining: 100, ...extra },
      { token_based_billing: billed },
    );
    expect(lines[0]).toMatchObject({ type: "progress", label: "Premium", used });
  });
});
