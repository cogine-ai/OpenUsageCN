# Kimi Code

> Reverse-engineered, undocumented API. May change without notice.

## Overview

Kimi can report a five-hour session, a weekly allowance and a shared monthly total.
When the monthly total is exhausted, shorter windows may still show little or no
use. OpenUsageCN shows the monthly limit in the menu bar and keeps those shorter
readings as text in the details. Only `monthly` is then published in
`/v1/limits`, so the CLI guard returns `unknown` for `session` and `weekly`.

If the monthly total is missing or expired, the available Code windows stay
visible with a reminder to check the Kimi membership page. An unknown total
does not confirm how much you can still use.

- **Protocol:** REST (plain JSON)
- **Base URL:** `https://api.kimi.com/coding/v1`
- **Auth provider:** `https://auth.kimi.com` (OAuth 2.0)
- **Client ID:** `17e5f671-d194-4dfb-9706-5516cb48c098`
- **Token store:** `~/.kimi/credentials/kimi-code.json`

## Endpoints

### GET /usages

The response can include ratios, request counts, or both. Each window is optional.

#### Headers

| Header | Required | Value |
|---|---|---|
| Authorization | yes | `Bearer <access_token>` |
| Accept | yes | `application/json` |

#### Ratio Example

```json
{
  "usages": {
    "limit_5h": { "used_ratio": 0.625 },
    "limit_7d": { "used_ratio": 0.125, "reset_time": "2026-09-20T00:00:00Z" },
    "limit_month_total": { "used_ratio": 0.0056, "reset_time": "2026-10-01T00:00:00Z" }
  }
}
```

These values mean 62.5%, 12.5% and 0.56% used. The monthly reset comes from
Kimi. The app leaves its duration unknown. `limit_month_code` is part of the
monthly total and adds no separate allowance.

When counts and ratios cover the same duration and their reset times are
within two seconds, the larger usage wins. Otherwise the reported ratio takes
priority for that window. The mapping follows the
[CodexBar Kimi examples](https://github.com/steipete/CodexBar/blob/v0.87.0/Tests/CodexBarTests/KimiRatioPoolTests.swift).

#### Count Example

The five-hour and weekly allowances stay separate even when both have the same counts and reset time.

```jsonc
{
  "usage": {
    "limit": "100",
    "remaining": "74",
    "resetTime": "2026-02-11T17:32:50.757941Z"
  },
  "limits": [
    {
      "window": {
        "duration": 300,
        "timeUnit": "TIME_UNIT_MINUTE"
      },
      "detail": {
        "limit": "100",
        "remaining": "85",
        "resetTime": "2026-02-07T12:32:50.757941Z"
      }
    }
  ],
  "user": {
    "membership": {
      "level": "LEVEL_INTERMEDIATE"
    }
  }
}
```

### POST https://auth.kimi.com/api/oauth/token

Refreshes `access_token` using `refresh_token`.

#### Request

`application/x-www-form-urlencoded`

```text
client_id=17e5f671-d194-4dfb-9706-5516cb48c098
grant_type=refresh_token
refresh_token=<refresh_token>
```

#### Response

```json
{
  "access_token": "<new_access_token>",
  "refresh_token": "<new_refresh_token>",
  "expires_in": 3600,
  "scope": "kimi-code",
  "token_type": "Bearer"
}
```

## Authentication File

`~/.kimi/credentials/kimi-code.json`

```jsonc
{
  "access_token": "<token>",
  "refresh_token": "<token>",
  "expires_at": 1769861835.261056,
  "scope": "kimi-code",
  "token_type": "Bearer"
}
```

## Notes

- The plugin refreshes tokens when near expiry (5-minute buffer).
- If refresh is rejected (401/403), user must run `kimi login` again.
- `limits[0].window.duration=300` and `TIME_UNIT_MINUTE` maps to the 5-hour session window.
