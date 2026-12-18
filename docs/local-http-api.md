# Local HTTP API

OpenUsageCN exposes a read-only HTTP API on the loopback interface so other local apps can consume the same usage data shown in its tray panel.

**Base URL:** `http://127.0.0.1:6736`

The server starts automatically with the app. If the port is already in use, the API is disabled for that session and Settings shows the bind failure.

The API works the same on macOS and Windows and always listens on loopback only. On Windows, use the real curl executable rather than PowerShell's historical `curl` alias:

```powershell
curl.exe http://127.0.0.1:6736/health
curl.exe http://127.0.0.1:6736/v1/usage
```

PowerShell can also return parsed objects:

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:6736/v1/limits
```

## Routes

### `GET /health`

Returns local API service and cache readiness information.

- **200 OK** — The local HTTP service is running. Cached usage data may still be empty while OpenUsageCN waits for the first successful refresh.

Example:

```json
{
  "status": "ok",
  "apiVersion": "v1",
  "version": "0.6.28",
  "service": {
    "state": "running",
    "bind": "127.0.0.1:6736",
    "startedAt": "2026-06-16T10:00:00Z"
  },
  "providers": {
    "known": 18,
    "enabled": 3,
    "cached": 2
  },
  "cache": {
    "ready": true,
    "lastSuccessfulFetchAt": "2026-06-16T11:30:00Z"
  }
}
```

`providers.cached` and `cache.ready` only count enabled providers that would appear in `GET /v1/usage`. `cache.ready` is `false` on a clean launch until at least one enabled provider has refreshed successfully. That is not a service failure.

The Windows MVP reports seventeen known providers: Codex, BigModel CN, OpenAI API, OpenRouter, Z.ai, DeepSeek, Moonshot, Ollama Cloud, Doubao, xAI, Claude Platform, WorkBuddy, Trae CN, LiteLLM, SiliconFlow, Xiaomi MiMo, and Muse Code.

MiniMax China Web may return `session` and `weekly`; an Unlimited lane is display text, not zero usage.
Perplexity website subscription resources (`subscriptionCredits`, `purchasedCredits`,
`promotionalCredits`, `organizationCredits`) are distinct from desktop/API credits.
They retain the service's credit units; a member cap is not an organization balance.

On macOS, `antigravity-cli` exposes the last manual reading after you enable Antigravity.
The server never launches the CLI. Check the timestamp and stale status before using a cached
reading. The old `antigravity` identifier remains unavailable.

Server Reports are separate on-demand data and are not exposed by these cached quota routes.
OpenRouter's displayed management-Key aggregates and BYOK text are not silently converted into a
single Key budget. Cursor charge-classification history remains in Model Usage/CSV, not `/v1/limits`.

### `GET /v1/usage`

Returns an array of cached usage snapshots for all **enabled** providers, ordered by your plugin settings.

- **200 OK** — JSON array (may be empty `[]` if no cached data exists yet).

### `GET /v1/usage/:providerId`

Returns a single cached usage snapshot for the given provider.

- **200 OK** — JSON object with cached snapshot.
- **204 No Content** — Provider is known but has no cached snapshot yet.
- **404 Not Found** — Provider ID is unknown.

### `GET /v1/limits`

Returns the stable `openusage.limits.v1` machine contract for all enabled providers. The first version exports numeric progress resources declared by each plugin; standalone balances and formatted text are not exported. UI labels, colors, badges, and charts are also excluded.

- **200 OK** — A limits envelope. `providers` may be empty before the first successful refresh.

If one declared resource contains invalid machine data, the response keeps that provider's other valid resources and adds a resource-specific entry to `errors`.

### `GET /v1/limits/:providerId`

Returns the same envelope scoped to one provider, including providers disabled in Settings.

- **200 OK** — A scoped limits envelope. A refresh error can be returned even when no snapshot exists.
- **204 No Content** — Provider is known but has neither a successful snapshot nor a recorded refresh error.
- **404 Not Found** — Provider ID is unknown.

### Unsupported methods

Any method other than `GET` or `OPTIONS` on the above routes returns **405 Method Not Allowed**.

Unknown routes return **404 Not Found**.

## Usage Response Shape

```json
{
  "providerId": "claude",
  "displayName": "Claude",
  "plan": "Team 5x",
  "lines": [
    {
      "type": "progress",
      "label": "Session",
      "used": 42.0,
      "limit": 100.0,
      "format": { "kind": "percent" },
      "resetsAt": "2026-03-26T13:00:00.161Z",
      "periodDurationMs": 18000000,
      "color": null
    },
    {
      "type": "text",
      "label": "Today",
      "value": "$5.17 \u00b7 9.2M tokens",
      "color": null,
      "subtitle": null
    },
    {
      "type": "barChart",
      "label": "Usage Trend",
      "points": [
        { "label": "3/25", "value": 1200000.0, "valueLabel": "1.2M tokens" },
        { "label": "3/26", "value": 2400000.0, "valueLabel": "2.4M tokens" }
      ],
      "note": "Estimated from local logs",
      "color": null
    }
  ],
  "fetchedAt": "2026-03-26T11:16:29Z"
}
```

The `lines` array uses the same metric line types as the internal plugin output: `progress`, `text`, `badge`, and `barChart`.

Some progress lines include `limitResourceKey` to connect a changing display label to its stable `/v1/limits` resource. API consumers should use `/v1/limits` rather than depending on this internal field.

`fetchedAt` is an ISO 8601 timestamp indicating when the snapshot was last successfully fetched.

`iconUrl` is intentionally omitted from the API response to keep payloads small.

## Limits Response Shape

```json
{
  "schema": "openusage.limits.v1",
  "generatedAt": "2026-07-14T02:04:00Z",
  "providers": {
    "codex": {
      "displayName": "Codex",
      "plan": "Plus",
      "fetchedAt": "2026-07-14T02:00:00Z",
      "expiresAt": "2026-07-14T02:05:00Z",
      "stale": false,
      "resources": {
        "session": {
          "kind": "consumption",
          "unit": "percent",
          "used": 34.0,
          "limit": 100.0,
          "remaining": 66.0,
          "utilization": 0.34,
          "resetsAt": "2026-07-14T09:00:00Z",
          "windowSeconds": 18000.0
        }
      }
    }
  },
  "errors": []
}
```

Resource keys such as `session` and `weekly` are stable identifiers declared by each plugin. Units are stable values such as `percent`, `usd`, `tokens`, `requests`, or `credits`. `expiresAt` is five minutes after the successful fetch; `stale` becomes `true` at that point.

`used`, `available`, `limit`, `remaining`, and `utilization` are optional by contract so bounded consumption and unbounded balances can share the same schema. Current progress resources report `used`, `limit`, `remaining`, and `utilization`; values above `1` represent usage over the limit. Consumers must not infer missing fields.

The resource key is stable, but its `unit` can follow the live plan or metric. Consumers should read `unit` from every response instead of assuming one permanent unit for a key.

Cursor shared plans publish the confirmed shared allowance as `weekly`, in percent with a seven-day
`windowSeconds`. This replaces the old monthly `totalUsage`, `autoUsage` and `apiUsage` resources
for that reading; the same shared pool is not duplicated as `grokBotUsage`. Legacy plans retain
their existing keys, and the independent Grok Bot allowance remains `grokBotUsage`. Existing
credits and on-demand spending stay separate. A missing shared quota is omitted, not reported as zero.
For a merged Cursor Desktop or CLI account, the prepaid balance is a text reading in `/v1/usage`.
The numeric `credits` resource in `/v1/limits` applies to the legacy credits bar.

If a refresh fails for the same selected account, the last successful provider snapshot remains available and a redacted entry may appear in `errors`. If the selected account changes or its stored snapshot is unreadable, the previous account's projection is removed so it cannot be shown as the new account. If the account registry itself is unavailable, the last projection remains available with an error. Consumers should use numeric fields instead of parsing text from `/v1/usage`.

### Current Resource Keys

These identifiers are the stable keys currently exported by bundled plugins. New keys may be added without changing the schema.

On Windows, only the ten Windows MVP providers are present; the rest of this table describes the full macOS catalog.

| Provider | Resource keys |
|---|---|
| `alibaba-coding-plan` | `session`, `weekly`, `monthly` |
| `alibaba-token-plan` | `tokenQuota` |
| `amp` | `free`, `other`, `orb` |
| `bigmodel-cn` | `session`, `weekly`, `webSearches` |
| `claude` | `session`, `weekly`, `sonnet`, `claudeDesign`, `extraUsage`, `fable` |
| `codex` | `session`, `weekly`, `spark`, `sparkWeekly`, `codeReview` |
| `copilot` | `premiumCredits`, `chat`, `completions` |
| `cursor` | `credits`, `totalUsage`, `weekly`, `requests`, `autoUsage`, `apiUsage`, `grokBotUsage`, `onDemand` |
| `antigravity-cli` | `gemini5h`, `geminiWeekly`, `argonWeekly`, `other5h`, `otherWeekly` |
| `deepseek` | None; balance is text in `/v1/usage` |
| `devin` | `weekly`, `daily` |
| `doubao` | `codingSession`, `codingWeekly`, `codingMonthly`, `agentSession`, `agentWeekly`, `agentMonthly` |
| `factory` | `standard`, `premium` |
| `gemini` | `pro`, `flash`, `flashLite` |
| `grok` | `creditsUsed` |
| `jetbrains-ai-assistant` | `quota` |
| `kimi` | `session`, `weekly`, `monthly` |
| `kiro` | `credits`, `bonusCredits`, `overageCredits` |
| `mimo` | `credits` (Token Plan only) |
| `minimax` | `session`, `weekly` |
| `moonshot` | None; balance is text in `/v1/usage` |
| `ollama` | `monthly`, `session`, `weekly` when returned by the selected Cookie or API Key source |
| `openai-api` | `credits` |
| `opencode-go` | `session`, `weekly`, `monthly` |
| `opencode` | `session`, `weekly` |
| `openrouter` | `credits`, `keyLimit` |
| `perplexity` | `apiCredits`, `subscriptionCredits`, `purchasedCredits`, `promotionalCredits`, `organizationCredits` |
| `synthetic` | `fiveHour`, `mana`, `subscription`, `freeToolCalls`, `search`, `planWeekly` |
| `xai` | None; billing balance and spend are text in `/v1/usage` |
| `zai` | `session`, `weekly`, `webSearches` |

When Kimi reports an exhausted, active monthly pool, only the monthly limit is exported.
Copilot omits the Premium reading if the usage counters contradict each other.

## Filtering and Caching Behavior

- The collection endpoint (`/v1/usage`) returns **enabled providers only**, in the order defined by your plugin settings.
- Only **successful** probe results are cached. A failed probe never overwrites a previous successful snapshot.
- For an account-aware provider, the cache contains only the account selected in OpenUsageCN. Changing the selection removes an unreadable or missing target projection until that account refreshes; data from different accounts is never combined.
- For Ollama Cloud, only the explicitly selected primary connection is exposed. Browsing another
  connection does not change the API result. Home shows every connection separately; its list is
  independent of this default. Adding named keys leaves the original connection active until a
  primary is chosen. Switching the primary replaces the old projection with only that connection's
  valid saved reading, or clears it if unavailable. Removing it does not select another key or
  restore the original connection automatically.
  The API does not expose the saved key list or the credentials.
  The standalone CLI uses the same primary for cached reads and forced refreshes. Restoring a
  stored result preserves its original update time. If the Ollama account configuration becomes
  unreadable, its projection is removed rather than switching to the original connection.
  A rejected older refresh does not remove a newer primary account's cached result. Configuration
  checks and cache cleanup are protected together, including startup recovery and CLI refreshes.
  If a refresh worker crashes, a readable account configuration keeps its previous successful
  quota in both the app and API. An unreadable configuration clears it in both places.
- The API has no account selector and does not expose account lists, connection metadata, or Cursor Model Usage history in version 1.
- The single-provider endpoint (`/v1/usage/:providerId`) works for any known provider, including disabled ones.
- The limits collection follows the same enabled-provider selection. `providers` is an object, so consumers must not rely on key order. Its single-provider route also works for disabled providers.
- Limits freshness is five minutes. The HTTP API never triggers a refresh. Use the app when fresh data is required; on macOS, the [`openusage` CLI](cli.md) can also refresh it.
- On macOS, `openusage guard <provider>` checks a session or weekly remaining-quota threshold and returns distinct results for enough quota, insufficient quota, and unknown data. It uses the same selected account and numeric resources. This adds no HTTP endpoint and does not change `openusage.limits.v1`.
- OpenCode Go's session, weekly and monthly percentages and reset times come from its official account usage API. Local token history is not used to infer the remaining quota.
- Z.ai and BigModel CN support token and credit plans without changing resource keys. An unavailable bucket is omitted from numeric resources while valid sibling quotas remain available. The API does not turn missing usage into zero or guess reset times.
- Amp's paid `other` and `orb` resources are percentages. Approximate renewal days are display text only, so these resources do not claim an exact reset timestamp or fixed monthly pace.
- Codex and Claude local-log history loads separately in the detail page. New quota snapshots and CLI refreshes do not scan local history or publish it through `/v1/usage`; existing cached snapshots are replaced after the next successful quota refresh.

## CORS

Responses include preflight headers:

```http
Access-Control-Allow-Methods: GET, OPTIONS
Access-Control-Allow-Headers: Content-Type
```

Browser requests only receive `Access-Control-Allow-Origin` when the `Origin` is a loopback source such as `http://localhost:3000`, `http://127.0.0.1:1420`, `http://[::1]:3000`, or an OpenUsageCN Tauri app origin. Public website origins do not receive this header, so browsers cannot read the response body from those pages.

`OPTIONS` requests return **204 No Content** with these headers for preflight support.

## Error Responses

Error responses use this shape:

```json
{
  "error": "provider_not_found"
}
```

Possible error codes: `provider_not_found`, `not_found`, `method_not_allowed`, `server_busy`, `forbidden_host`, `internal_error`.

`server_busy` returns **503 Service Unavailable** when the local API is already handling the maximum number of concurrent connections. Clients should back off and retry later.

Requests with a non-loopback `Host` header return **403 Forbidden**:

```json
{
  "error": "forbidden_host"
}
```

Accepted hosts are `127.0.0.1`, `127.0.0.1:6736`, `localhost`, `localhost:6736`, `[::1]`, and `[::1]:6736`.

## Settings Status

Settings separates two states:

- **Service status** — whether the local HTTP server is starting, running, or failed to bind the port.
- **Data status** — whether any successful provider snapshot is cached yet.

While the service is starting or data is not ready, Settings refreshes this status automatically.

If the service is running but `GET /v1/usage` returns `[]`, check `GET /health`. An empty usage array usually means there is no cached provider data yet, not that the API is down.

## Security

The API is read-only and binds only to loopback. It does not expose provider credentials, browser sessions, account identifiers, or raw usage events. `/v1/usage` returns the selected account's cached provider presentation data, while `/v1/limits` returns only explicitly exported numeric resources and freshness metadata.

OpenUsageCN rejects non-loopback `Host` headers and only grants browser CORS reads to loopback or app origins. This reduces DNS rebinding exposure from browser pages. Keep local integrations pointed at `http://127.0.0.1:6736` or `http://localhost:6736`.


Claude Platform、WorkBuddy、Trae CN、LiteLLM、SiliconFlow、Muse Code、MiMo、OpenCode Go、DeepSeek 和 xAI 的缓存只用于产生该次结果的连接。保存或清除凭据失败时，原连接仍可使用上次成功刷新的用量。更换配置或环境来源后，需要重新刷新。无法确认来源的缓存不会显示为零额度。修改 shell 环境变量后请重启应用。


Kiro exports independent `credits`, `overageCredits` and `bonusCredits` resources when those quantities are verified. They are not added together. Bonus expiry is display text, not a refill/reset. Kiro cache entries follow the selected desktop/CLI source; changing that source requires a fresh result.

Synthetic's new `planWeekly` percentage replaces its retired windows when the new plan is present. Partial regeneration does not export a full-reset time. Claude can export the separate `fable` model window; non-USD extra spend remains labeled display text and is not exported as a USD resource. Cursor's current-user monthly additional spend uses the existing `onDemand` USD resource and never includes model-history charges. Z.ai reset coupons are read-only detail text, not numeric token resources or consumable actions.
