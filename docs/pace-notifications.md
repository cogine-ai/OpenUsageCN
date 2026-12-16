# Quota Attention and Notifications

## Overview

Expand **需要关注** to see low or fast-depleting quotas first, then unused quota near reset, failed updates and exhausted quotas. Select an item to open the provider's details. The list disappears when nothing needs attention. It works without system notifications on macOS and Windows.

The list skips money budgets, refreshes, invalid readings and quota windows that have ended or have yet to start. A failed update appears once for that provider. Its retained readings cannot trigger quota warnings. For Cursor, separate monthly pools replace their combined percentage.

## macOS Notifications

Choose any of these four alerts in Settings.

- **即将用尽** — less than 10% remains.
- **额度闲置提醒** — more than 50% of a weekly or monthly quota remains with at most 24 hours until reset. Exactly 50%, short cycles and money budgets are excluded.
- **接近上限** — the current pace is projected to finish close to the limit.
- **预计提前用尽** — the current pace is projected to exhaust the quota before reset.

All alerts are off by default. Existing preferences are preserved and the new unused-quota reminder stays off until enabled. The first enabled alert asks for macOS notification permission. System notifications require a macOS `.app` build. A bare `bun tauri dev` executable reports notifications as unavailable.

The first successful reading after launch or an account change establishes a baseline and does not notify. A continuing condition is not repeated. Unused quota triggers at most once per metric and reset cycle. The other alerts can also recur after recovery. Disabled providers do not send alerts.

Manual Antigravity snapshots do not trigger automatic quota warnings. The app checks current readings locally every five minutes and after successful updates. Enabling an alert can deliver a pending change since the baseline. No extra provider requests are needed.

If macOS permission is denied, use the Settings button to open System Settings. A failed delivery is logged and retried on a later evaluation instead of being marked as sent.

## Estimates

Predictions use the current reset window. Close To Limit means projected usage exceeds 80% and reaches at most 100%. Running Out requires more than 100%. Exactly 10% remaining does not trigger Almost Out. The initial 5% of a cycle suppresses pace predictions except for zero use or already exhausted quota. Refreshing, failed or cached rate-limited data does not produce a current prediction.

The cycle marker tracks the elapsed share of the current reset window, or its remaining share when showing remaining quota. The pace difference compares current usage with that cycle progress. Estimated depletion is explicitly labeled as an estimate.
