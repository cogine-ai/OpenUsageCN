use super::{
    BrokerSessionCredential, BrowserSessionBroker, CancellationToken, ClaudeAccountTransportError,
    CookieProvider,
};
use serde::Deserialize;
use std::collections::HashSet;

pub(crate) struct ClaudeWeeklyUsage {
    pub used: f64,
    pub resets_at: jiff::Timestamp,
    pub products: Vec<(String, f64)>,
}

impl BrowserSessionBroker {
    /// This path consumes an existing verified session and never starts browser discovery.
    pub(crate) fn claude_weekly_usage(
        &self,
        session_ref: &str,
        credential: &BrokerSessionCredential,
    ) -> Result<(Option<ClaudeWeeklyUsage>, u64), ClaudeAccountTransportError> {
        let organization = credential
            .claude_organization
            .as_ref()
            .and_then(|value| uuid::Uuid::parse_str(value.expose()).ok())
            .ok_or(ClaudeAccountTransportError::InvalidResponse)?;
        let response = self.claude_transport.fetch_usage(
            credential.cookie_header(),
            organization,
            std::time::Duration::from_secs(4),
            &CancellationToken::new(),
        )?;
        let generation = self
            .roster
            .lock()
            .unwrap_or_else(|lock| lock.into_inner())
            .commit_cookie_refresh(
                self.clock.now(),
                session_ref,
                CookieProvider::Claude,
                credential.generation(),
                credential.cookie_header(),
                response
                    .rotated_cookie_header
                    .as_ref()
                    .map(|value| value.expose()),
            )
            .ok()
            .flatten()
            .ok_or(ClaudeAccountTransportError::Cancelled)?;
        Ok((response.weekly, generation))
    }
}

#[derive(Deserialize)]
struct Usage {
    seven_day: Option<Window>,
    seven_day_breakdown: Option<Breakdown>,
}

#[derive(Deserialize)]
struct Window {
    utilization: f64,
    resets_at: String,
}

#[derive(Deserialize)]
struct Breakdown {
    rows: Vec<Product>,
}

#[derive(Deserialize)]
struct Product {
    key: String,
    display_name: Option<String>,
    percent: f64,
}

pub(super) fn decode_usage(
    body: &[u8],
) -> Result<Option<ClaudeWeeklyUsage>, ClaudeAccountTransportError> {
    let invalid = ClaudeAccountTransportError::InvalidResponse;
    let usage: Usage = serde_json::from_slice(body).map_err(|_| invalid)?;
    let Some(breakdown) = usage.seven_day_breakdown else {
        return Ok(None);
    };
    let week = usage.seven_day.ok_or(invalid)?;
    if !(0.0..=100.0).contains(&week.utilization) || breakdown.rows.len() > 32 {
        return Err(invalid);
    }
    let mut products = Vec::new();
    let mut keys = HashSet::new();
    let mut sum = 0.0;
    for row in &breakdown.rows {
        let key = row.key.trim();
        let name = row
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(key);
        if key.is_empty()
            || key.len() > 64
            || !keys.insert(key)
            || !key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
            || !(0.0..=100.0).contains(&row.percent)
            || name.chars().count() > 80
            || name.chars().any(|c| {
                c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            })
        {
            return Err(invalid);
        }
        sum += row.percent;
        if row.percent > 0.0 {
            products.push((name.to_owned(), row.percent));
        }
    }
    // Match the OAuth mapper's allowance for independently rounded product shares.
    if (sum - 100.0).abs() > 2.0 {
        return Err(invalid);
    }
    products.sort_by(|a, b| b.1.total_cmp(&a.1));
    Ok(Some(ClaudeWeeklyUsage {
        used: week.utilization,
        resets_at: week.resets_at.parse().map_err(|_| invalid)?,
        products,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_usage_keeps_product_shares_separate_from_the_percentage_of_the_limit() {
        let usage = decode_usage(
            br#"{
          "seven_day":{"utilization":71,"resets_at":"2026-12-18T01:02:03.000000+00:00"},
          "seven_day_breakdown":{"rows":[
            {"key":"claude_code","display_name":"Claude Code","percent":96,"percent_of_limit":68},
            {"key":"chat","display_name":"Chats","percent":1},
            {"key":"cowork","percent":3},
            {"key":"other","percent":0}
          ]}
        }"#,
        )
        .unwrap()
        .unwrap();
        assert_eq!(usage.used, 71.0);
        assert_eq!(
            usage.products,
            [
                ("Claude Code".into(), 96.0),
                ("cowork".into(), 3.0),
                ("Chats".into(), 1.0)
            ]
        );
    }

    #[test]
    fn claude_usage_rejects_an_entire_inconsistent_breakdown() {
        use serde_json::json;
        for rows in [
            json!([]),
            json!([{"key":"chat","percent":"100"}]),
            json!([{"key":"chat","percent":true}]),
            json!([{"key":" ","percent":100}]),
            json!([{"key":"chat","percent":101}]),
            json!([{"key":"chat","percent":99},{"key":"x","percent":-1}]),
            json!([{"key":"chat","percent":97}]),
            json!([{"key":"chat","percent":50},{"key":" chat ","percent":50}]),
            json!([{"key":"chat","display_name":"Chat\u{202e}","percent":100}]),
            json!([{"key":"chat","display_name":"a".repeat(81),"percent":100}]),
        ] {
            let wire = json!({
                "seven_day":{"utilization":12,"resets_at":"2026-12-18T01:02:03Z"},
                "seven_day_breakdown":{"rows": rows},
            });
            assert!(decode_usage(&serde_json::to_vec(&wire).unwrap()).is_err());
        }
        assert!(
            decode_usage(br#"{"seven_day":{"utilization":12,"resets_at":"2026-12-18T00:00:00Z"}}"#)
                .unwrap()
                .is_none()
        );
        assert!(decode_usage(br#"{"seven_day_oauth_apps":{"utilization":12},"seven_day_breakdown":{"rows":[{"key":"chat","percent":100}]}}"#).is_err());
    }

    #[test]
    fn claude_usage_keeps_source_order_for_ties_and_allows_rounding() {
        let usage = decode_usage(
            br#"{
            "seven_day":{"utilization":50,"resets_at":"2026-12-18T01:02:03Z"},
            "seven_day_breakdown":{"rows":[
                {"key":"z","display_name":"  ","percent":49.5},
                {"key":"a","percent":49.5}
            ]}
        }"#,
        )
        .unwrap()
        .unwrap();
        assert_eq!(usage.products, [("z".into(), 49.5), ("a".into(), 49.5)]);
    }
}
