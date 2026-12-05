# Cursor

> Reverse-engineered, undocumented API. May change without notice.

## Overview

- **Protocol:** Connect RPC v1 (JSON over HTTP)
- **Base URL:** `https://api2.cursor.sh`
- **Service:** `aiserver.v1.DashboardService`
- **Auth provider:** Auth0 (via Cursor)
- **Client ID:** `KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB`
- **Amounts:** cents (divide by 100 for dollars)
- **Timestamps:** unix milliseconds (as strings)

## Plugin metrics

| Metric | Source field | Scope | Format | Notes |
|---|---|---|---|---|
| Credits | Merged account prepaid balance, or credit grants plus Stripe balance for other Desktop/CLI accounts | overview | dollars | The merged-account row shows the remaining balance. The legacy bar shows combined credits, with usage based on the grant. |
| Total usage | `planUsage.totalPercentUsed` | overview | percent (individual) / dollars (team) | Falls back to `totalSpend / limit * 100` (or `(limit - remaining) / limit * 100` without spend) when `totalPercentUsed` is not finite. Free/individual payloads observed on 2026-03-06 may omit `limit`; plugin uses `totalPercentUsed` directly in that case. Team accounts use dollars format and still require `limit`. |
| Cursor Models | `planUsage.autoPercentUsed` | overview + detail | percent | Cursor model pool; omitted when missing or non-finite |
| Other Models | `planUsage.apiPercentUsed` | overview + detail | percent | Third-party model pool; omitted when missing or non-finite |
| Shared Weekly Usage | Sand `isUnified` + paid `usagePercent` and future `nextResetTimestampUtc` | overview + detail | percent | Replaces the old monthly pools for a confirmed shared plan; not inferred from the plan name |
| Grok Bot | `GetSandUsageStatus.usagePercent` | overview + detail | percent | Separate included allowance; its own reset dates, or a trial without recurring reset |
| Requests | `/api/usage` (enterprise) | overview | count | Enterprise accounts only; unchanged from previous behavior |
| On-demand | Unified personal monthly billing, otherwise `spendLimitUsage` | detail | dollars / spend-only text | One separate spending reading; no addition to included or history usage |

For legacy plans, the overview shows the individual model pools and Grok Bot separately. When both model pools
are available, their percentage Total is omitted there to avoid repeating the same information.
Team dollar budgets and accounts without both pools retain Total. The detail page labels it **Monthly Total**;
it remains the provider-reported total, not a sum or average of the displayed percentages.
Grok Bot weekly usage, credits and on-demand spending are separate from monthly Total.

The underlying resource keys `autoUsage`, `apiUsage` and `totalUsage` remain stable for CLI and
Local HTTP API consumers. Grok Bot adds `grokBotUsage`. The Auto routing mode can use different
model pools; **Cursor Models** describes the quota pool, not the routing mode.

Confirmed shared plans publish one **Shared Weekly Usage** pool with the separate resource key
`weekly`. They omit the old Total, Cursor Models, Other Models and duplicate Grok Bot lines.
This applies to Enterprise accounts too when the server explicitly identifies a shared plan.
Valid legacy request quotas still take priority. Credits and on-demand spending stay separate.
The CLI and Local HTTP API use `weekly`; `guard cursor --window weekly` checks that pool only.

Shared weekly usage requires an explicit `isUnified: true`, a paid included allowance and a valid
future reset. Trial allowance, missing fields or an expired reset do not establish a shared week.
If the optional weekly request fails, including permission errors, the other Cursor quotas stay
visible and Grok Bot is marked unavailable. Permission errors or invalid responses from the base
quota request make the refresh report an error. OpenUsageCN never shows a guessed weekly quota.

**Legacy request-based Enterprise flow** continues to use the REST `/api/usage` endpoint.
Request counts remain available when that endpoint only supplies `startOfMonth`; OpenUsageCN
does not assume a 30-day duration or invent the cycle's end date from it.

Billing duration is shown only when Cursor supplies valid start and end dates. A reported end
date can still be shown on its own, but it does not prove the duration or the billing cycle start.

### Merged Account Prepaid Balance

For a Desktop or CLI connection, Cursor confirms that the account is merged through
`GetPlanInfo.isMerged`. The app reads that account's remaining prepaid balance from
`GetComplatCreditBalance.usdRemainingCents` and shows it as **Credits**, including a zero balance.
Pending transfers and monthly spending are separate. If the balance cannot be read, **Credits**
shows **Unavailable** while other verified readings remain visible. If both quota and billing data
are unavailable, refresh reports that Cursor billing data is unavailable.

The app shows the prepaid balance as text because Cursor only reports the amount remaining.
It appears in the app and `/v1/usage`. The CLI and `/v1/limits` continue to expose measurable limits.
Chrome and Arc connections currently show included quota and additional usage when available.

### Unified Personal Monthly Spending

For Desktop/CLI and browser connections, additional monthly spending uses the selected account's
session. `GET https://cursor.com/api/usage-summary` must explicitly identify a `unified_` membership
and `limitType: "user"` before the app requests
`GET https://cursor.com/api/dashboard/v2/usage-status?scope=user`.
Team scope, missing scope and legacy plans never borrow this personal billing reading.

The new response must report `availability: "available"` and a current `monthlyUsage` with
nonnegative finite `usedCents`, `limitCents`, `periodStart` and `resetsAt`. The current instant must
be at or after the start and before the reset. Amounts are divided by 100. A valid zero remains
zero, and `creditsUsedCents` is not added to it.

This reading replaces the single `On-demand` row and retains its stable `onDemand` resource.
`Billing Scope` says `Current User`. A positive cap produces a dollar progress line with its real
monthly dates; a zero cap produces spend-only text without a numeric limit. Shared Weekly Usage
and explicit request quotas keep their existing priority. Additional spending never changes
Model Usage history or adds historical charged amounts to the current monthly reading.
If no included or legacy request quota is reported, a verified current-user monthly reading can
stand alone as a partial result with `On-demand` and `Billing Scope`. A verified merged-account
prepaid balance can also appear on its own when no included quota is reported.
For Desktop/CLI, this partial result applies only to the non-request-based branch with an explicitly
enabled, otherwise valid base response and no `planUsage`. Enterprise and Team request-based flows
retain Requests priority and their existing failure behavior; monthly spending does not recover
those failures. Authentication, identity, malformed-response and explicitly disabled-subscription
errors remain errors. The independent browser partial-result behavior is unchanged.

Unavailable, rejected, malformed or out-of-period optional billing leaves the verified old
spending reading in place and logs a fixed warning. The app never changes accounts to fill it.

**Team detection**: an account is treated as "team" when `planName` is `"Team"`, or `spendLimitUsage.limitType` is `"team"`, or `spendLimitUsage.pooledLimit` is greater than `0`. Team accounts display Total usage in dollars; individual accounts display it as a percentage.

The Cursor plan identifier `pro_plus` is displayed as `Pro+`. Matching ignores surrounding
whitespace and letter case; other plan names keep the existing display formatting.

## Accounts

On macOS, OpenUsageCN discovers Cursor Desktop and Cursor CLI sessions independently. Sessions
with the same complete JWT subject become two connections to one account; different subjects stay
as separate accounts. Accounts are never merged by email or by the suffix after `|`.

The account selector presents one choice at a time:

- **Auto** keeps the previous Cursor preference: Desktop normally wins, except a different CLI
  account wins when the Desktop account appears to be Free.
- Selecting a fixed account pins it until **跟随本机** is chosen again.

Only **跟随本机** is selected in Auto mode, even when it resolves to a saved account below it.
The current account is shown separately from the selected mode. Choose a saved account to pin it,
or **跟随本机** to return to the local default, including when a pinned account is unavailable.
Use the arrow keys to move between choices. After switching finishes or fails, focus returns to
that choice unless you moved to another control.

Only the selected account is published to the overview, tray, notifications, CLI, and Local HTTP
API. Switching to an account without a snapshot shows loading instead of relabeling another
account's data.

Chrome and Arc accounts can be added by choosing an exact browser profile. Browser access is
explicit and macOS-only. OpenUsageCN uses the packaged `@steipete/sweet-cookie` helper to read a
SQLite snapshot and let macOS Keychain decrypt matching Cursor cookies. Cookies and raw account
subjects stay in memory; persisted account data contains random IDs, an identity fingerprint, the
chosen profile locator, and local labels. A saved browser connection is reacquired from that exact
profile after restart and can be detached at any time.

An already selected browser account can refresh when Cursor Desktop's Keychain
item is unavailable. OpenUsageCN verifies the account in the saved profile
before showing its quota.

Local account-scoped probes verify `GET https://cursor.com/api/auth/me` before requesting quota.
The actual access token must still carry the selected account's complete JWT subject. The server
may return that complete subject, or its exact user component when the token has one unambiguous
`provider|user` subject. This response compatibility applies only to that authenticated local
session; account identities, fingerprints and caches always keep the complete subject. A refreshed
token with another provider or user is rejected even when the user component happens to match.
Browser sessions are not mapped by user-component matching. A refreshed plaintext Desktop token is written with one SQLite transaction
that requires the original access token and refresh token to remain unchanged. A scoped CLI
Keychain refresh stays in memory because macOS Keychain does not provide a compare-by-value update.
A concurrent login switch therefore cannot be overwritten. Model-history refreshes also stay in
memory.

## Model Usage

The selected account's detail page loads Model Usage on demand. It requests the current billing
cycle, capped to the latest 30 days, from
`POST https://cursor.com/api/dashboard/get-filtered-usage-events`. When reliable cycle metadata is
not available, it uses a bounded 30-day window. Every fetch first proves the session with
`/api/auth/me` and uses the same accepted session for all pages.

A newer refresh for the same account and session replaces an earlier in-progress refresh,
including when newly available billing dates change its window. Only the latest successful result
is cached locally for each account.

The view separates **调用**, **扣减记录**, and **标价估算**. Requests and tokens appear together;
Metered Usage and On-Demand Charges keep separate rows, and List-Price Equivalent stays in its
own estimate group. These amounts are not added together. **会话记录** and **非账单** identify the
source; expand **数据来源** for event counts, coverage, update time, time zone and cache details.

Model details group complete results by local date and raw model name and show input, output, cache
write, and cache read tokens plus request counts. Local dates use the selected IANA time zone's
rules at each event, including daylight-saving changes inside the window. The UI sends only that
time zone, while the backend chooses the current time once for the refresh. Missing
optional counters are zero; invalid or inexact totals fail the refresh without replacing the last
complete result. A blank model name is displayed as `Unknown` but is not rewritten in storage.

`List-Price Equivalent` sums event-level model prices when present. `Metered Usage` is a separate
whole-window value and is shown only when every in-window event has a valid charged amount. These
figures describe dashboard data, not an invoice. Incomplete coverage is marked beside the affected
amount, including a model's partial list-price estimate. Missing amounts stay unavailable; valid
zeroes stay zero. If pagination, identity, numeric validation, or
account ownership cannot be proven, the previous complete aggregate remains visible as stale and
the incomplete result is not saved. Raw events and ownership fields are not persisted.

A successful refresh replaces the whole cached result without adding overlapping usage. Older
billing periods are not archived or compared. Actual coverage and billing dates remain separate;
complete pagination means only that all requested pages were fetched.

History accepts billing dates only from a new quota reading with explicit start and end dates.
Quota snapshots saved by older app versions remain visible, but their old duration fields are
not used to infer a billing period. Until an explicit cycle is available, history uses the bounded
window and labels its billing period as unknown.
Shared weekly and Grok Bot reset dates are not monthly billing dates and do not shorten this
history window to a week.

**Export CSV** saves the currently displayed cached result to Downloads and shows the saved path.
The file contains daily model details, source and coverage dates, and separate list-price and
metered amounts. See [Usage History](../usage-history.md) for caching and export details.
If writing or saving the file fails, the export reports an error and attempts to remove the
incomplete file. An existing file is never overwritten or removed by the export.

## Usage Charge Classification

Model Usage retains the existing **Metered Usage** (plan deductions from `chargedCents`) and
**List-Price Equivalent** (known model prices). **On-Demand Charges** counts only
`kind=USAGE_EVENT_KIND_USAGE_BASED` with `isChargeable=true` and a valid nonnegative amount.
An explicit `isChargeable=false` is not an on-demand charge. Unknown kinds, missing/invalid flags
or missing/invalid charge amounts leave an incomplete known subtotal; they are not assumed free.
**数据来源** shows the unclassified event count. These figures are session-visible records, not invoices.

**Usage Events** includes valid window events without tokens. **Requests** keeps its existing
token-bearing request definition. The new charge/event columns are added only to CSV window
summaries, and older caches show them as unavailable until refreshed. See [Usage History](../usage-history.md).

## Grok Bot Allowance

Desktop/CLI reads `POST https://api2.cursor.sh/aiserver.v1.DashboardService/GetSandUsageStatus`
with the same account token as the main quota request. Browser accounts read
`POST https://cursor.com/api/dashboard/get-sand-usage-status` with their selected browser session.
Both send an empty JSON object. No other account or browser session is used as a fallback.

The response supplies `usagePercent`, `currentPeriodStart` and `nextResetTimestampUtc`.
Percentages are already in percent units: `0.36` means 0.36%, not 36%. Displayed Grok Bot usage
is capped at 100%; exhausted allowance stays visible. A confirmed paid included allowance with
a valid reset uses a seven-day cycle even if its grant starts mid-week. Missing or invalid reset
dates do not establish a cycle. The monthly billing cycle is never used for Grok Bot.

An explicitly absent included allowance is omitted. Active trial allowance may be shown, but
trial expiry is not presented as a recurring weekly reset. Unsupported pooled allowances are
not shown as a personal weekly quota. If the optional request fails or returns invalid data,
the other Cursor quotas remain usable and Grok Bot is marked unavailable; the failure is logged.

Weekly included usage and paid on-demand spending are separate. These percentages cannot be
used to infer a token limit or dollar allowance. See Cursor's
[usage pools](https://cursor.com/help/models-and-usage/usage-limits) and
[Grok Bot billing](https://cursor.com/help/grok-bot/plans) documentation.

## Endpoints

### POST /aiserver.v1.DashboardService/GetCurrentPeriodUsage

Returns current billing cycle spend, limits, and percentage used.

#### Headers

| Header | Required | Value |
|---|---|---|
| Authorization | yes | `Bearer <access_token>` |
| Content-Type | yes | `application/json` |
| Connect-Protocol-Version | yes | `1` |

#### Request

```json
{}
```

#### Response

```jsonc
{
  "billingCycleStart": "1768399334000",   // unix ms (string)
  "billingCycleEnd": "1771077734000",
  "planUsage": {
    "totalSpend": 23222,                  // cents — includedSpend + bonusSpend
    "includedSpend": 23222,               // cents — counted against plan limit
    "bonusSpend": 0,                      // cents — free credits from model providers
    "remaining": 16778,                   // cents — limit minus includedSpend
    "limit": 40000,                       // cents — plan included amount
    "remainingBonus": false,              // true when bonus credits still available
    "bonusTooltip": "...",
    "autoPercentUsed": 0,                 // auto-mode usage %
    "apiPercentUsed": 46.444,             // API/manual usage %
    "totalPercentUsed": 15.48             // combined %
  },
  "spendLimitUsage": {                    // on-demand budget (after plan exhausted)
    "totalSpend": 0,                      // cents
    "pooledLimit": 50000,                 // cents — team pool (team plans only, optional)
    "pooledUsed": 0,
    "pooledRemaining": 50000,
    "individualLimit": 10000,             // cents — per-user cap
    "individualUsed": 0,
    "individualRemaining": 10000,
    "limitType": "user"                   // "user" | "team"
  },
  "displayThreshold": 200,               // basis points
  "enabled": true,
  "displayMessage": "You've used 46% of your usage limit",
  "autoModelSelectedDisplayMessage": "...",
  "namedModelSelectedDisplayMessage": "..."
}
```

### POST /aiserver.v1.DashboardService/GetPlanInfo

Returns plan name, price, and included amount.

#### Headers

Same as above.

#### Request

```json
{}
```

#### Response

```json
{
  "planInfo": {
    "planName": "Ultra",
    "includedAmountCents": 40000,
    "price": "$200/mo",
    "billingCycleEnd": "1771077734000"
  }
}
```

### POST /aiserver.v1.DashboardService/GetUsageLimitPolicyStatus

Returns whether user is in slow pool, feature gates, and allowed models. Response undocumented.

### POST /aiserver.v1.DashboardService/GetUsageLimitStatusAndActiveGrants

Returns limit policy status plus any active credit grants. Response undocumented.

### GET /api/auth/stripe

Returns subscription and Stripe customer balance metadata from `cursor.com`.

#### Headers

| Header | Required | Value |
|---|---|---|
| Cookie | yes | `WorkosCursorSessionToken=<userId>%3A%3A<access_token>` |

#### Response (partial)

```json
{
  "membershipType": "ultra",
  "subscriptionStatus": "active",
  "customerBalance": -123456
}
```

`customerBalance` is in cents. Negative means customer credit/prepaid balance.

## Authentication

### Token Sources

The account-aware path reads Cursor Desktop SQLite and Cursor CLI Keychain independently so both
accounts remain available. The legacy single-account path keeps the original preference order:

1. **Cursor Desktop SQLite** (normally preferred)
2. **Cursor CLI Keychain** (fallback, or preferred for a different account when Desktop is Free)

#### 1) Cursor Desktop SQLite (preferred)

Path: `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb`

```bash
sqlite3 ~/Library/Application\ Support/Cursor/User/globalStorage/state.vscdb \
  "SELECT value FROM ItemTable WHERE key = 'cursorAuth/accessToken'"
```

| Key | Description |
|---|---|
| `cursorAuth/accessToken` | JWT bearer token |
| `cursorAuth/refreshToken` | Token refresh credential |
| `cursorAuth/cachedEmail` | Account email |
| `cursorAuth/stripeMembershipType` | Plan tier (e.g. `pro`, `ultra`) |
| `cursorAuth/stripeSubscriptionStatus` | Subscription status |

Cursor 3.27+ may encrypt both token values with `cursor-safe-storage:v1:`.
In **Cursor → Accounts → Cursor Desktop Connection**, choose **Authorize and Refresh**
(**授权并刷新**). macOS asks for permission to let OpenUsageCN read the
**Cursor Safe Storage** item. Allow Once covers the current refresh. Always Allow
also lets later refreshes use the item. After approval, OpenUsageCN selects the
desktop account and checks its quota. Background refreshes run without prompting.
If you cancel or deny access, use the same button to retry.

Encrypted Desktop credentials remain read-only. Refreshed tokens stay in memory;
OpenUsageCN never replaces Cursor's encrypted values with plaintext. Account identity and
credential-change checks still apply to quota and history requests. Desktop credential-version checks
hash the stored values without decrypting them or accessing Keychain; token decryption occurs
only when the session itself is needed.

#### 2) Cursor CLI keychain (fallback)

OpenUsageCN reads Cursor CLI tokens from keychain:

- `cursor-access-token`
- `cursor-refresh-token`

To initialize CLI auth:

```bash
agent login
```

### Token Refresh

Access tokens are short-lived JWTs. The legacy single-account probe refreshes before a request and
persists the new access token back to its original plaintext SQLite or Keychain source.
Encrypted Desktop tokens are refreshed only in memory. Account-scoped probes
verify the complete identity before use. Desktop writes use the guarded SQLite transaction described
above; CLI Keychain and model-history refreshes stay in memory and never overwrite the local source.

```
POST https://api2.cursor.sh/oauth/token
Content-Type: application/json
```

```json
{
  "grant_type": "refresh_token",
  "client_id": "KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB",
  "refresh_token": "<refresh_token>"
}
```

**Success:**

```json
{
  "access_token": "<new_jwt>",
  "id_token": "<id_token>",
  "shouldLogout": false
}
```

**Invalid/expired token:**

```json
{
  "access_token": "",
  "id_token": "",
  "shouldLogout": true
}
```

When `shouldLogout` is `true`, the refresh token is invalid and the user must re-authenticate via Cursor.

### Session Cookie (for `cursor.com` endpoints)

Some web endpoints (for example `/api/auth/stripe` and enterprise `/api/usage`) use a session cookie instead of bearer auth:

```
WorkosCursorSessionToken=<userId>%3A%3A<access_token>
```

`userId` is derived from JWT `sub` (e.g. `google-oauth2|user_abc` -> `user_abc`).

### Reading Account Details

Accounts are collapsed by default. The summary identifies the current account and its connection
sources; expand it to switch, rename, add or remove accounts. Unavailable states remain visible.

Removing an account removes all its OpenUsageCN connections and clears its quota and model-usage
caches. Ordinary refresh does not rediscover the removed identity. Use **重新添加本机账号** for a
local Desktop/CLI account, or add a browser profile again explicitly. Readding starts with a fresh
cache. This does not sign out of the external app or browser. Other accounts remain available.
If cache cleanup fails after removal, the account section provides a retry action.

A browser connection can also be detached individually, keeping its account and cache.
Account refresh and CSV export use icon buttons with hover descriptions. Model rows expand to
show input, output and cache counts; see [Usage History](../usage-history.md).

## Checking A Browser Connection

Opening account management does not scan browser credentials. Choose Chrome or Arc and a profile to check that exact source. The verified email or name comes from Cursor's fixed authentication endpoint; the profile name identifies the source only. Cursor also offers an explicit check of all profiles in the chosen browser. A candidate lasts ten minutes and is consumed as soon as adding begins. If adding fails or it expires, check the same source again before retrying.

A browser profile can be added only when the response confirms a usable email or name as well as its subject. A subject-only response shows **无法确认账号身份**; the profile name is not used as an account identity.

Display identity stays in memory and is removed when its session expires or is detached. Email and name are not added to the persisted account registry. They are registered for log redaction.
