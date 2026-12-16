# xAI

Tracks xAI API prepaid credit, estimated remaining credit and recent spending. The Grok plugin tracks the separate consumer subscription.

## Setup

1. In the xAI Console, create a **Management API key** with billing access. An inference API key cannot read billing data.
2. Find the Team ID for that key.
3. In OpenUsageCN Settings, enter both values under xAI and enable the plugin.

If both values are already available when xAI first appears, the [one-time startup check](../provider-enablement.md) can enable it automatically. Adding them later requires the manual switch.

The Settings values take precedence over `XAI_MANAGEMENT_API_KEY` and `XAI_TEAM_ID` environment variables. The Team ID is used only in the fixed xAI Management API URL.

Changing the Team ID or key clears the previous balance and spend, even if the new connection fails.

Keys entered in Settings are stored as plaintext in the local provider settings file, which another process running as the same user can read. On Windows, set environment variables before starting the app, then fully exit and restart it.

## Displayed Data

- **Prepaid Balance** shows the credit posted to your account. The menu bar uses this balance.
- **Estimated Live Balance** subtracts the prepaid credit used and any remaining amount due in the [current invoice preview](https://docs.grok.com/developers/rest-api-reference/management/billing#preview-postpaid-invoice-of-the-month) from the posted balance. A negative estimate means the charges exceed your credit.
- **30D Spend** and **Daily Spend** show usage history. If xAI reports a row limit, the result is marked partial. This spending is shown separately so it is never deducted twice.

For example, if the posted balance is $10.00 and the invoice shows $0.07 paid from credit with $0.00 due, the estimated balance is $9.93. The estimate may change as xAI posts new charges.

The plugin makes read-only billing requests. It does not send inference requests or estimate cost from a model price catalog.

## Endpoints

```text
GET  https://management-api.x.ai/v1/billing/teams/{team_id}/prepaid/balance
POST https://management-api.x.ai/v1/billing/teams/{team_id}/usage
GET  https://management-api.x.ai/v1/billing/teams/{team_id}/postpaid/invoice/preview
Authorization: Bearer <management_api_key>
```

If xAI denies access to the preview or returns a missing or invalid invoice, OpenUsageCN shows **Live Estimate Unavailable** under the posted balance. A preview timeout has the same effect. The posted balance and any available history remain visible.

If usage history fails, OpenUsageCN keeps the available balances and logs the failure. Authentication and Team ID errors on the balance or history request still stop the refresh. See the [xAI Management API](https://docs.x.ai/developers/management-api-guide) and [billing endpoint reference](https://docs.x.ai/developers/rest-api-reference/management/billing).
