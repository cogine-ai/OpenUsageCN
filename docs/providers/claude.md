# Claude Code

> Reverse-engineered, undocumented API. May change without notice.

## Overview

- **Protocol:** REST (plain JSON)
- **Base URL:** `https://api.anthropic.com`
- **Auth provider:** `platform.claude.com` (OAuth 2.0)
- **Client ID:** `9d1c250a-e61b-44d9-88ed-5944d1962f5e`
- **Beta header required:** `anthropic-beta: oauth-2025-04-20`
- **Utilization:** percentage points, including fractional values such as 0.5%
- **Extra Usage:** original currency minor units; divide by `10^decimal_places`
- **Timestamps:** ISO 8601 (response), unix milliseconds (credentials file)

## Endpoints

### GET /api/oauth/usage

Returns rate limit windows and optional extra credits.

#### Headers

| Header | Required | Value |
|---|---|---|
| Authorization | yes | `Bearer <access_token>` |
| Accept | yes | `application/json` |
| Content-Type | yes | `application/json` |
| anthropic-beta | yes | `oauth-2025-04-20` |

#### Response

```jsonc
{
  "five_hour": {
    "utilization": 25,              // % used in 5h rolling window
    "resets_at": "2026-01-28T15:00:00Z"
  },
  "seven_day": {
    "utilization": 40,              // % used in 7-day window
    "resets_at": "2026-02-01T00:00:00Z"
  },
  "seven_day_opus": {               // separate weekly Opus limit (optional, plan-dependent)
    "utilization": 0,
    "resets_at": "2026-02-01T00:00:00Z"
  },
  "seven_day_omelette": {           // separate weekly Claude Design limit (optional, plan-dependent)
    "utilization": 0,
    "resets_at": "2026-02-01T00:00:00Z"
  },
  "extra_usage": {                  // on-demand overage credits (optional)
    "is_enabled": true,
    "used_credits": 500,
    "monthly_limit": 10000,         // zero/missing does not establish a positive cap
    "currency": "USD",
    "decimal_places": 2
  },
  "limits": [{
    "kind": "weekly_scoped",
    "group": "weekly",
    "percent": 0.5,
    "resets_at": "2026-02-01T00:00:00Z",
    "scope": { "model": { "id": "fable", "display_name": "Fable" } }
  }]
}
```

All windows are enforced simultaneously — hitting any limit throttles the user.

### Weekly Product Shares

Claude details can show how this week's usage is split across Claude Code, Chats, Cowork
and other products. For example, if **Weekly** is 71% and **Weekly Share · Claude Code**
is 96%, Claude Code accounts for 96% of the usage so far. The weekly quota remains 71% used.
These rows are display text and add no limit resources or alerts.

OpenUsageCN uses `seven_day_breakdown.rows[].percent` from the same response as the combined
`seven_day` window when available. It shows nonzero shares in descending order. Invalid rows,
duplicate keys or totals outside 98–102% discard the breakdown. The two-point allowance covers
rounding. [CodexBar's sample](https://github.com/steipete/CodexBar/pull/5170) is from the web
service. The OAuth endpoint may omit this field.

On macOS, when the OAuth weekly window needs a breakdown, OpenUsageCN can make one read-only
`GET https://claude.ai/api/organizations/{organization_uuid}/usage` request. This requires a
live browser session that you explicitly connected to the same OAuth email and organization.
The product lookup never scans browsers or reads new cookies. The in-memory session expires
ten minutes after the browser check. Team seat verification continues to follow its own rules.

The web response must match the OAuth weekly reset time and percentage used. If the browser
connection changes, the request fails, or the data is missing or inconsistent, the OAuth
quota remains available without the additional rows.

### Model Weekly Limits

The `limits` list adds independent model weekly rows in details, including `Fable Weekly` and
models not known in advance. Percentages are already percentage points: 0.5 means 0.5%, not 50%.
Only `weekly_scoped` entries in the `weekly` group are shown. The all-models entry is not duplicated.
An exact Sonnet or Claude Design scoped row replaces that model's old flat row; other model names
stay separate. Duplicate model identities are shown once. Invalid entries do not remove valid quota.

Fable has the stable Local HTTP API resource `fable`. Known Sonnet and Claude Design rows retain
their existing resource keys. Other model rows are display-only. External model names are bounded
plain text, and each row uses only its own supplied reset date.

### Original Currency Spending

An absent currency defaults to USD and an absent `decimal_places` defaults to two. Explicit invalid
metadata is unavailable rather than guessed. Amounts must be finite, nonnegative minor-unit numbers
no greater than JavaScript's safe integer maximum. Fractional minor-unit amounts remain readable
and are divided without rounding first; decimal places must be an integer from zero to six. For example, JPY 500 with zero decimal
places stays JPY 500; BHD 1234 with three decimal places becomes BHD 1.234.

USD with a positive cap retains the existing `extraUsage` numeric resource. Other currencies show
`Extra Spent` and, when positive, `Extra Limit` as currency-labelled text. They are not converted to
USD and do not export a misleading USD limit. Zero spend remains visible; a missing or zero cap
does not imply free or unlimited usage. Invalid spending data leaves Session and Weekly available.

The two-place default follows [OpenUsage's fixed parser](https://github.com/robinebers/openusage/blob/0a3813a964f030c50f8c3f1ed13c2781c1f207e3/Sources/OpenUsage/Providers/Claude/ClaudeUsageMapper.swift), including when a currency is explicitly supplied. The endpoint is undocumented; this is implementation evidence rather than an official currency guarantee.

## Plan Labels

The exact seat identifiers `team_standard` and `team_tier_1` resolve to `Claude Team Standard`
and `Claude Team Premium`. A generic Team subscription continues to display as `Team` unless the
seat can be verified from the same account.

### Verifying A Team Seat

On macOS, a Claude browser profile can enrich the local Claude OAuth account with an exact Team
seat. OpenUsageCN first verifies the OAuth email and organization with
`GET https://api.anthropic.com/api/oauth/profile`. It then reads the selected Chrome or Arc profile
with the packaged `@steipete/sweet-cookie` helper and checks
`GET https://claude.ai/api/account`.

The exact seat is used only when the browser email and organization both match the OAuth profile.
Email matching ignores surrounding whitespace and ASCII letter case; the organization UUID must
match exactly. Missing, mismatched, or unknown evidence keeps the label at `Team`. A Claude browser
session cannot create a separate browser-only account.

When exact-seat verification cannot complete, the account panel shows a nonsecret Claude Team
verification warning and reference ID. The successful quota result remains available with the
generic `Team` label, so a browser mismatch or temporary browser failure does not turn quota into an
error.

The browser profile must be selected explicitly. Cookies, OAuth identity fields, and raw account
responses remain in memory. Persisted account data contains only opaque identifiers, fingerprints,
the selected profile locator, and local labels.

## Local History

Choose **Load Local History** in Claude details to read `Today`, `Yesterday`, `Last 31 Days`, model
shares, and `Usage Trend`. **Refresh Local History** updates them independently. Opening the page
or refreshing quota does not run `ccusage`.

This view requires the selected account's available local CLI connection. OpenUsageCN checks the
account, connection, and credential version before returning the result. Switching accounts or
changing the CLI connection clears the previous detail history. Ordinary quota updates and
same-account refreshes preserve it; browser connections do not borrow the local CLI history.

History uses `CLAUDE_CONFIG_DIR`, or the default Claude log directory, and includes today plus the
preceding 30 calendar days. Costs are estimated at API prices. The directory can contain multiple
sessions, so these totals are not a subscription bill or proof of complete account spending.

The history tool has separate loading, errors, and an update time. Its result does not update quota
freshness, account snapshots, notifications, or the Local HTTP cache. Fresh CLI and `/v1/usage`
responses no longer include these local history lines; `/v1/limits` continues to report quotas.

## Authentication

### Token Location

On macOS, OpenUsageCN reads Claude Code credentials from Keychain first. The default service name is:

```text
Claude Code-credentials
```

When `CLAUDE_CONFIG_DIR` is set, Claude Code may use a config-specific service name instead. OpenUsageCN checks this hashed name before the default service:

```text
Claude Code-credentials-<sha256(CLAUDE_CONFIG_DIR).slice(0, 8)>
```

Keychain values use the same JSON structure as the legacy credentials file:

```jsonc
{
  "claudeAiOauth": {
    "accessToken": "<jwt>",          // OAuth access token (Bearer)
    "refreshToken": "<token>",
    "expiresAt": 1738300000000,      // unix ms
    "scopes": ["..."],
    "subscriptionType": "pro",
    "rateLimitTier": "..."
  }
}
```

**Fallback:** `~/.claude/.credentials.json`. This file can be left behind by older Claude Code versions, so it is treated as a fallback when Keychain does not contain usable credentials.

OpenUsageCN does not refresh Keychain credentials because macOS Keychain has no compare-by-value
update that can protect a concurrent Claude Code login. When that access token needs refresh, run
`claude` and try again. Credentials-file refreshes use a conditional safe replacement so a newer
file is not overwritten. If that replacement cannot be saved, the refresh fails visibly and asks
you to refresh the session with Claude Code.

### Token Refresh

Access tokens are short-lived JWTs. Refreshed proactively 5 minutes before expiration, or reactively on 401/403.

```
POST https://platform.claude.com/v1/oauth/token
Content-Type: application/json
```

```json
{
  "grant_type": "refresh_token",
  "refresh_token": "<refresh_token>",
  "client_id": "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  "scope": "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload"
}
```

```jsonc
{
  "access_token": "<new_jwt>",
  "refresh_token": "<new_refresh_token>",  // may be same as previous
  "expires_in": 3600                       // seconds
}
```

## Checking A Browser Connection

Browser connection starts with an explicit browser and profile choice. It can enrich an existing local Claude OAuth account only after matching the verified email and organization. It cannot create an independent browser-only Claude account. Without a usable local CLI connection, connect Claude Code first.

Not Logged In, Session Expired, Token Expired and Keychain refresh errors open the local Claude Code login steps directly. Browser connection cannot repair these local login failures.

The account list presents **跟随本机** and individual accounts as one choice. Choose **跟随本机** to follow the local login, or choose an account to keep using that identity. The current-account marker identifies the account actually supplying usage, separately from the selected mode. If a pinned account becomes inactive, **跟随本机** remains available to return to the local default.
Use the arrow keys to move between choices. After switching finishes or fails, focus returns to
that choice unless you moved to another control.

Candidate display identity comes from the verified OAuth identity and stays in memory. A candidate lasts ten minutes and is consumed when adding starts. Failed or expired candidates require another check of the same source. Email and name are redacted from logs and are not added to the persisted registry.
