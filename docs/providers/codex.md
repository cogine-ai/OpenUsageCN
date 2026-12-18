# Codex

> Reverse-engineered, undocumented API. May change without notice.

## Overview

- **Protocol:** REST (plain JSON)
- **Base URL:** `https://chatgpt.com`
- **Auth provider:** `auth.openai.com` (OAuth 2.0)
- **Client ID:** `app_EMoamEEZ73f0CkXaXp7hrann`
- **Percentages:** integers (0-100)
- **Timestamps:** unix seconds
- **Window durations:** seconds (18000 = 5h, 604800 = 7d)

Codex is enabled by default in the Windows MVP. Windows reads the same remote quota, credits, and manual reset data, but does not run `ccusage` or offer Local History.

## Endpoints

### GET /backend-api/wham/usage

Returns rate limit windows, optional credits, and the number of available manual resets.

#### Headers

| Header | Required | Value |
|---|---|---|
| Authorization | yes | `Bearer <access_token>` |
| Accept | yes | `application/json` |
| ChatGPT-Account-Id | no | `<account_id>` |

#### Response

```jsonc
{
  "plan_type": "plus",                     // plan tier
  "rate_limit": {
    "primary_window": {                     // first returned window
      "used_percent": 6,                   // % used in 5h rolling window
      "reset_at": 1738300000,              // unix seconds
      "limit_window_seconds": 18000        // 5 hours
    },
    "secondary_window": {                   // optional second window
      "used_percent": 24,                  // % used in 7-day window
      "reset_at": 1738900000,
      "limit_window_seconds": 604800       // 7 days
    }
  },
  "code_review_rate_limit": {              // separate weekly code review limit (optional)
    "primary_window": {
      "used_percent": 0,
      "reset_at": 1738900000,
      "limit_window_seconds": 604800
    }
  },
  "credits": {                             // purchased credits (optional)
    "has_credits": true,
    "unlimited": false,
    "balance": 820.6969075                 // remaining credits
  },
  "rate_limit_reset_credits": {            // on-demand resets (optional)
    "available_count": 1
  }
}
```

Window type is determined by `limit_window_seconds`, not by whether it appears under
`primary_window` or `secondary_window`. The API can return one or both windows. When the 5-hour
window is unavailable, the 7-day window can appear by itself under `primary_window`.

OpenUsageCN floors the remaining credit balance to a whole number and displays its fixed USD
equivalent at `$0.04` per credit. For example, `820.6969075` renders as
`$32.80 · 820 点数`. The credit balance is unbounded; the API does not provide a maximum.

A plan reported as `pro` displays as **Pro**, and `prolite`, `pro_lite` and `pro-lite` display as
**Pro Lite**. Explicit labels such as **Pro 100** and **Pro 10x** are kept. The app does not
guess a quota multiplier from the plan name.

The Codex quota card uses short Chinese labels: `5小时`, `每周`, `代码审查`, `手动重置`, and `点数`.
`5小时` is shown only when an 18000-second window is
present. Model names and the `tokens` unit stay unchanged.

Token totals keep one decimal place. Values below `1万` use the original number, values from `1万`
to below `0.1亿` use `万`, and values from `0.1亿` use `亿`. For example, `6005000` is shown as
`600.5万 tokens`.

### GET /backend-api/wham/rate-limit-reset-credits

Returns the manual reset inventory, including each reset's status and expiry time.

#### Headers

| Header | Required | Value |
|---|---|---|
| Authorization | yes | `Bearer <access_token>` |
| Accept | yes | `application/json` |
| ChatGPT-Account-Id | no | `<account_id>` |
| OpenAI-Beta | yes | `codex-1` |
| originator | yes | `Codex Desktop` |

#### Response

```jsonc
{
  "credits": [
    {
      "id": "<reset_credit_id>",
      "status": "available",
      "expires_at": "2026-07-18T00:39:53Z"
    }
  ],
  "available_count": 1
}
```

OpenUsageCN ignores redeemed and expired resets, then shows the nearest valid expiry. Examples are
`2 次可用 · 下一个2天3时后过期`, `2 次可用 · 下一个 18小时后过期`, and
`2 次可用 · 下一个 <1小时后过期`. Expiries under 24 hours use a warning color.

## Local History

On macOS, open **用量历史 → 本机估算** in Codex details and choose **加载本机估算** to read
`今日`, `昨日`, `近31天`, model shares, and `用量趋势`. Use the refresh icon to read them again.
Opening the page, switching sources, or refreshing quota does not launch the local history tool.
Switching to **官方统计** clears the displayed estimate; returning requires a new explicit load.
Refreshing quota while viewing an estimate leaves it visible.

History reads the current `CODEX_HOME` logs, or the default Codex directory, through `ccusage`. The app stops checking other package runners after the first successful result.
The window includes today and the preceding 30 calendar days. Costs are estimates at API prices;
local logs may include several sessions and accounts, so these totals are not an account bill.

History has its own loading state, error, and update time. A missing or slow runner does not delay
quota, reset countdowns, or notifications. History is kept only in the open detail view and is not
written into quota snapshots. Fresh CLI and `/v1/usage` results contain quota, credits, and resets;
they no longer include these local history lines. `/v1/limits` remains a quota-only contract.

## Authentication

### Credential Storage Locations

Codex CLI supports multiple credential storage modes:

- **file** (default): `CODEX_HOME/auth.json` (or `~/.codex/auth.json` by default)
- **keyring**: OS keychain/credential manager entry (service name `Codex Auth`)
- **auto**: keyring first, fallback to file
- **ephemeral**: memory-only (no persistence)

For `keyring`/`auto`, Codex may not keep `auth.json` on disk. If keyring save succeeds, Codex removes the fallback `auth.json`.

OpenUsageCN Codex plugin auth lookup order on macOS:

1. `CODEX_HOME/auth.json` (when `CODEX_HOME` is set)
2. `~/.config/codex/auth.json`
3. `~/.codex/auth.json`
4. macOS keychain service `Codex Auth` (fallback)

On Windows:

1. `CODEX_HOME/auth.json` when `CODEX_HOME` is set.
2. `%USERPROFILE%\.codex\auth.json` otherwise.

The Windows MVP does not read Windows Credential Manager or use the macOS Keychain API. When file credentials are missing or invalid, the app explains that file storage is required. Signing in again with `keyring` or `auto` may still leave no readable file.

If you want to use file storage, set `cli_auth_credentials_store = "file"` in your Codex `config.toml`, then run `codex login` and retry in OpenUsageCN. Use the configuration under your `CODEX_HOME`, or `%USERPROFILE%\.codex` when it is unset. OpenUsageCN does not change this setting or move credentials for you. File storage keeps tokens in `auth.json`; keep this file private. See [Codex credential storage](https://learn.chatgpt.com/docs/auth#credential-storage).

Paths containing spaces or Windows backslashes are supported. An explicitly configured `CODEX_HOME` remains authoritative: a missing file there does not make the app read another account from the default directory.

On Windows, set `CODEX_HOME` for your user before the app starts, then fully exit and restart OpenUsageCN. A PowerShell `$env:CODEX_HOME` value is visible only when OpenUsageCN is launched from that terminal session.

If file-based OAuth credentials are missing, invalid, or fail with an auth/session error during refresh or usage lookup, OpenUsageCN tries the macOS keychain fallback. Non-auth usage failures, such as server errors or invalid responses, are shown directly.

Keychain fallback is available on macOS only. If `auth.json` changes while OpenUsageCN is refreshing a token, it reloads the file and saves the refreshed tokens only when the account and original refresh token still match. It never overwrites credentials already rotated by Codex.

Expected auth payload shape (file or keychain JSON value):

```jsonc
{
  "OPENAI_API_KEY": null,                  // legacy API key field
  "tokens": {
    "access_token": "<jwt>",               // OAuth access token (Bearer)
    "refresh_token": "<token>",
    "id_token": "<jwt>",                   // OpenID Connect ID token
    "account_id": "<uuid>"                 // sent as ChatGPT-Account-Id header
  },
  "last_refresh": "2026-01-28T08:05:37Z"  // ISO 8601
}
```

> Note: Codex also stores MCP OAuth tokens in `~/.codex/.credentials.json` (or keyring), but that is separate from ChatGPT CLI auth used by this plugin.

### Token Refresh

Access tokens are short-lived JWTs. Refreshed when `last_refresh` is older than 8 days, or on 401/403.

```
POST https://auth.openai.com/oauth/token
Content-Type: application/x-www-form-urlencoded
```

```
grant_type=refresh_token
&client_id=app_EMoamEEZ73f0CkXaXp7hrann
&refresh_token=<refresh_token>
```

Response returns new `access_token`, and optionally new `refresh_token` and `id_token`.


## Server Reports

Open **用量历史 → 官方统计** in Codex details and choose **加载官方统计** to read the latest
30 UTC calendar days, including today. This source is selected initially and is separate from
**本机估算**; it does not run ccusage or estimate API costs. Windows offers only official statistics.
Switching sources cancels pending official reports and clears their display. Returning requires
a new explicit load. **数据来源** provides the source details on demand.
Tokens, turns and charged credits keep their own units. Credits are never converted to dollars.

Refreshing the main quota clears loaded reports and cancels pending reports, so an old login's
report cannot remain beside newly refreshed quota. Loading official statistics is disabled during that refresh;
load reports again after it finishes, including after a failed quota refresh.

Reports use the current local ChatGPT login and its workspace. API keys and logins without a
complete user/workspace identity cannot load these reports. Each read stays on the same credential
source. Only a missing local file permits trying the next source; an existing file that cannot
be read or contains invalid credentials reports an error instead of loading another account.
Changing the login, workspace or saved credentials while it runs rejects the result;
starting another read or closing the report view cancels the old request.

The read has a 60-second total budget, including time waiting for a worker; individual HTTP requests
use at most 15 seconds and the remaining budget. Reports do not refresh or write OAuth tokens.
If the login expires, refresh Codex usage through the existing control, then load reports again.
No report data is added to the quota bars or the local cost estimate.

Token and turn reports show only dates and measures the server reports. An absent date is not zero;
an explicitly reported zero remains visible. The coverage note shows the number of unreported days.
Daily charts keep a slot for every date in their report range: striped slots mean unreported data,
while a reported zero remains a short solid bar. Hover or focus shows the date and its value or
**未报告**. Daily charts use UTC. Available model attribution is shown separately and may cover fewer turns or tokens than
the daily total. Each report shows at most 100 models, sorted by name; a larger model breakdown
is marked **Partial**. This limit affects optional model rows only: all reported daily totals,
coverage dates and signed credit adjustments are retained.

Personal plans read token and turn counts. Supported Team/Business/Enterprise/Edu plan types can
also provide a separate charged-credit report. Unknown plan types do not guess a credit source.
A refused, rate-limited or damaged credit report leaves readable token/turn data visible, with an
explicit status. Negative credit adjustments retain their sign and appear as text because the
existing usage charts display nonnegative values only.

These reports use the ChatGPT client's WHAM report endpoints with the current Bearer token and
`ChatGPT-Account-Id`. They are not the administrator Analytics API or an invoice. Availability
still depends on the account and workspace permissions. Responses with unread-page markers are
rejected rather than presented as a complete total. No server-report history is persisted locally.
