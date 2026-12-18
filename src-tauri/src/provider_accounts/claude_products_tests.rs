use super::*;
use crate::browser_sessions::ClaudeUsageEvidence;
use crate::plugin_engine::runtime::ProgressFormat;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};

fn usage() -> Value {
    json!({
        "seven_day": {"utilization": 71, "resets_at": "2026-12-18T01:02:03.123456+00:00"},
        "seven_day_breakdown": {
            "as_of": "private-timestamp",
            "rows": [
                {"key":"private-key", "display_name":"Claude Code", "percent":96, "percent_of_limit":68},
                {"key":"cowork", "display_name":"Cowork", "percent":4},
            ]
        },
        "organization": {"uuid": ORG},
        "email_address": EMAIL,
    })
}

fn quota(plan: &str) -> PluginOutput {
    PluginOutput {
        provider_id: "claude".into(),
        display_name: "Claude".into(),
        plan: Some(plan.into()),
        lines: vec![MetricLine::Progress {
            label: "Weekly".into(),
            used: 71.0,
            limit: 100.0,
            format: ProgressFormat::Percent,
            resets_at: Some("2026-12-18T01:02:03.123Z".into()),
            period_duration_ms: Some(604800000),
            limit_resource_key: None,
            color: None,
        }],
        icon_url: String::new(),
    }
}

struct Transport {
    account_calls: AtomicUsize,
    usage_calls: AtomicUsize,
    response: Result<Value, ClaudeAccountTransportError>,
    team_email: &'static str,
}

impl Transport {
    fn new(response: Result<Value, ClaudeAccountTransportError>) -> Self {
        Self {
            account_calls: AtomicUsize::new(0),
            usage_calls: AtomicUsize::new(0),
            response,
            team_email: EMAIL,
        }
    }
}

impl ClaudeAccountTransport for Transport {
    fn fetch_account(
        &self,
        _cookie: &str,
        _timeout: Duration,
        _cancel: &CancellationToken,
    ) -> Result<ClaudeAccountEvidence, ClaudeAccountTransportError> {
        if self.account_calls.fetch_add(1, Ordering::Relaxed) == 0 {
            return Ok(evidence(EMAIL, "unknown", None));
        }
        Ok(evidence(self.team_email, "team_tier_1", None))
    }

    fn fetch_usage(
        &self,
        cookie: &str,
        organization: uuid::Uuid,
        timeout: Duration,
        _cancel: &CancellationToken,
    ) -> Result<ClaudeUsageEvidence, ClaudeAccountTransportError> {
        self.usage_calls.fetch_add(1, Ordering::Relaxed);
        assert_eq!(cookie, "sessionKey=sk-ant-original");
        assert_eq!(organization.to_string(), ORG);
        assert!(timeout <= Duration::from_secs(5));
        let body = self.response.as_ref().map_err(|e| *e)?;
        ClaudeUsageEvidence::decode(
            &serde_json::to_vec(body).unwrap(),
            Some("sessionKey=sk-ant-rotated".into()),
        )
    }
}

#[test]
fn max_uses_only_the_explicit_session_and_retains_weekly_quota() {
    let transport = Arc::new(Transport::new(Ok(usage())));
    let (accounts, _) = setup_with(transport.clone(), Some(quota("Max 5x")));
    let output = accounts.run_active_probe("claude").unwrap();
    assert_eq!(transport.account_calls.load(Ordering::Relaxed), 1);
    assert_eq!(transport.usage_calls.load(Ordering::Relaxed), 1);
    assert_eq!(output.plan.as_deref(), Some("Max 5x"));
    assert_eq!(output.lines.len(), 3);
    assert!(matches!(
        &output.lines[0],
        MetricLine::Progress { used: 71.0, .. }
    ));
    assert!(
        matches!(&output.lines[1], MetricLine::Text { label, value, .. }
        if label == "Weekly Share · Claude Code" && value == "96%")
    );
    assert!(
        accounts
            .view("claude")
            .unwrap()
            .enrichment_warning
            .is_none()
    );
    let json = serde_json::to_string(&output).unwrap();
    for sensitive in ["private-", EMAIL, ORG, "sessionKey", "sk-ant-"] {
        assert!(!json.contains(sensitive));
    }
}

#[test]
fn oauth_products_or_a_missing_week_do_not_trigger_a_browser_request() {
    let mut oauth = quota("Max");
    oauth.lines.push(MetricLine::Text {
        label: "Weekly Share · Chats".into(),
        value: "100%".into(),
        color: None,
        subtitle: None,
    });
    let mut session_only = quota("Pro");
    if let MetricLine::Progress { label, .. } = &mut session_only.lines[0] {
        *label = "Session".into();
    }
    for original in [oauth, session_only] {
        let transport = Arc::new(Transport::new(Ok(usage())));
        let (accounts, _) = setup_with(transport.clone(), Some(original.clone()));
        let output = accounts.run_active_probe("claude").unwrap();
        assert_eq!(
            serde_json::to_value(output).unwrap(),
            serde_json::to_value(original).unwrap()
        );
        assert_eq!(transport.usage_calls.load(Ordering::Relaxed), 0);
    }
}

#[test]
fn absent_different_or_unavailable_web_usage_leaves_quota_untouched() {
    let mut next_week = usage();
    next_week["seven_day"]["resets_at"] = json!("2026-12-25T01:02:03.123Z");
    let mut changed = usage();
    changed["seven_day"]["utilization"] = json!(72);
    for response in [
        Ok(next_week),
        Ok(changed),
        Ok(json!({})),
        Ok(json!({"seven_day_breakdown":{"rows":42}})),
        Err(ClaudeAccountTransportError::Timeout),
        Err(ClaudeAccountTransportError::Authentication),
    ] {
        let transport = Arc::new(Transport::new(response));
        let (accounts, _) = setup_with(transport.clone(), Some(quota("Max")));
        let output = accounts.run_active_probe("claude").unwrap();
        assert_eq!(transport.usage_calls.load(Ordering::Relaxed), 1);
        assert_eq!(
            serde_json::to_value(output).unwrap(),
            serde_json::to_value(quota("Max")).unwrap()
        );
        assert!(
            accounts
                .view("claude")
                .unwrap()
                .enrichment_warning
                .is_none()
        );
    }
}

#[test]
fn missing_session_never_reacquires_for_optional_max_details() {
    let transport = Arc::new(Transport::new(Ok(usage())));
    let (accounts, _) = setup_with(transport.clone(), Some(quota("Max")));
    {
        let mut providers = accounts.providers.lock().unwrap();
        let browser = providers.get_mut("claude").unwrap().accounts[0]
            .connections
            .iter_mut()
            .find(|conn| conn.kind == ConnectionKind::Chrome)
            .unwrap();
        browser.session_ref = None;
        browser.available = false;
    }
    assert_eq!(accounts.run_active_probe("claude").unwrap().lines.len(), 1);
    assert_eq!(transport.account_calls.load(Ordering::Relaxed), 1);
    assert_eq!(transport.usage_calls.load(Ordering::Relaxed), 0);
}

#[test]
fn a_different_oauth_organization_starts_no_browser_usage_request() {
    let transport = Arc::new(Transport::new(Ok(usage())));
    let (accounts, _) = setup_with(transport.clone(), Some(quota("Max")));
    let account = accounts.providers.lock().unwrap()["claude"].accounts[0].clone();
    let oauth = account
        .connections
        .iter()
        .find(|c| c.kind == ConnectionKind::Cli)
        .unwrap();
    let other = VerifiedClaudeOAuthIdentity::new(
        EMAIL.into(),
        "33333333-3333-3333-3333-333333333333".into(),
    )
    .unwrap();
    let fingerprint = crate::provider_accounts::identity::fingerprint(
        &[57_u8; 32],
        "claude",
        "claude-oauth-profile-v1",
        &other.opaque_identity(),
    );
    accounts.prepare_claude_products(
        &account.account_id,
        &fingerprint,
        oauth,
        &quota("Max"),
        &mut Default::default(),
    );
    assert_eq!(transport.usage_calls.load(Ordering::Relaxed), 0);
}

#[test]
fn detach_during_refresh_discards_only_the_pending_browser_details() {
    let transport = Arc::new(Transport::new(Ok(usage())));
    let (accounts, _) = setup_with(transport.clone(), Some(quota("Max")));
    let pending = accounts.prepare_active_probe("claude").unwrap();
    assert_eq!(transport.usage_calls.load(Ordering::Relaxed), 1);
    let view = accounts.view("claude").unwrap();
    let connection = view.accounts[0]
        .connections
        .iter()
        .find(|conn| conn.kind == ConnectionKind::Chrome)
        .unwrap();
    let removed = accounts.perform(
        "claude",
        ProviderOperation::DetachConnection {
            account_id: view.active_account_id.unwrap(),
            connection_id: connection.connection_id.clone(),
        },
    );
    assert_eq!(removed.status, OperationStatus::Succeeded);
    let output = accounts.publish_active_probe(pending, |_, _| {}).unwrap();
    assert_eq!(output.lines.len(), 1);
    assert!(matches!(
        output.lines[0],
        MetricLine::Progress { used: 71.0, .. }
    ));
}

#[test]
fn team_seat_survives_usage_cookie_rotation_and_mismatch_skips_usage() {
    for email in [EMAIL, "someone-else@example.invalid"] {
        let transport = Arc::new(Transport {
            team_email: email,
            ..Transport::new(Ok(usage()))
        });
        let (accounts, _) = setup_with(transport.clone(), Some(quota("Team")));
        let output = accounts.run_active_probe("claude").unwrap();
        if email == EMAIL {
            assert_eq!(output.plan.as_deref(), Some("Claude Team Premium"));
            assert_eq!(output.lines.len(), 3);
            assert_eq!(transport.usage_calls.load(Ordering::Relaxed), 1);
        } else {
            assert_eq!(output.plan.as_deref(), Some("Team"));
            assert_eq!(output.lines.len(), 1);
            assert_eq!(transport.usage_calls.load(Ordering::Relaxed), 0);
        }
    }
}
