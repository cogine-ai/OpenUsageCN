use super::*;
use serde_json::{Value, json};

#[test]
fn ccusage_first_success_stops_runner_discovery() {
    let mut paths = 0;
    let mut probes = Vec::new();
    let mut parses = 0;
    let reply = run_ccusage_query_with_runners(
        "codex",
        ProbeDeadline::none(),
        || {
            paths += 1;
            Some(OsString::from("/test/bin"))
        },
        |kind, path, _| {
            probes.push(kind);
            assert_eq!(path, Some(OsStr::new("/test/bin")));
            Some("fixture".to_string())
        },
        |runner| {
            assert_eq!(runner.enriched_path, Some(OsStr::new("/test/bin")));
            let data = normalize_ccusage_output_with(r#"{"daily":[]}"#, |candidate| {
                parses += 1;
                serde_json::from_str(candidate).ok()
            });
            CcusageRunnerResult::Success(data.unwrap())
        },
    );
    assert_eq!(
        serde_json::from_str::<Value>(&reply).unwrap(),
        json!({"status":"ok","data":{"daily":[]}})
    );
    assert_eq!(probes, [CcusageRunnerKind::Bunx]);
    assert_eq!(paths, 1);
    assert_eq!(parses, 1);
}

#[test]
fn ccusage_discovery_skips_missing_runners_and_resumes_only_after_failure() {
    let mut paths = 0;
    let mut probes = Vec::new();
    let mut attempts = Vec::new();
    let reply = run_ccusage_query_with_runners(
        "claude",
        ProbeDeadline::none(),
        || {
            paths += 1;
            Some(OsString::from("/test/bin"))
        },
        |kind, path, _| {
            probes.push(kind);
            assert_eq!(path, Some(OsStr::new("/test/bin")));
            (kind != CcusageRunnerKind::Bunx).then(|| ccusage_runner_label(kind).to_string())
        },
        |runner| {
            assert_eq!(runner.enriched_path, Some(OsStr::new("/test/bin")));
            attempts.push(runner.program.to_string());
            if runner.kind == CcusageRunnerKind::PnpmDlx {
                CcusageRunnerResult::Failed
            } else {
                CcusageRunnerResult::Success(json!({"daily":[]}))
            }
        },
    );
    assert_eq!(
        serde_json::from_str::<Value>(&reply).unwrap()["status"],
        "ok"
    );
    assert_eq!(probes, ccusage_runner_order()[..3]);
    assert_eq!(attempts, ["pnpm dlx", "yarn dlx"]);
    assert_eq!(paths, 1);
}

#[test]
fn ccusage_discovery_does_no_io_after_deadline() {
    let reply = run_ccusage_query_with_runners(
        "claude",
        ProbeDeadline::at(Instant::now()),
        || panic!("expired queries must not read PATH"),
        |_, _, _| panic!("expired queries must not start version checks"),
        |_| panic!("expired queries must not start ccusage"),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&reply).unwrap()["status"],
        "runner_failed"
    );
}

#[test]
fn ccusage_discovery_keeps_unavailable_and_failed_distinct() {
    for (available, expected) in [(false, "no_runner"), (true, "runner_failed")] {
        let mut probes = Vec::new();
        let mut runs = 0;
        let result = run_ccusage_query_with_runners(
            "codex",
            ProbeDeadline::none(),
            || None,
            |kind, _, _| {
                probes.push(kind);
                available.then(|| "fixture".to_string())
            },
            |_| {
                runs += 1;
                CcusageRunnerResult::Failed
            },
        );
        assert_eq!(probes, ccusage_runner_order());
        assert_eq!(runs, if available { probes.len() } else { 0 });
        assert_eq!(
            serde_json::from_str::<Value>(&result).unwrap()["status"],
            expected
        );
    }
}

#[test]
fn ccusage_normalizes_nested_results_once_and_skips_noise() {
    let payload = json!({
        "daily": [{ "date":"2026-12-16", "models": [{"input":5}, {"input":7}] }],
        "totals": { "input":12 }
    });
    for prefix in ["", "Saved lockfile\n"] {
        let mut parses = 0;
        let result = normalize_ccusage_output_with(&format!("{prefix}{payload}"), |candidate| {
            parses += 1;
            serde_json::from_str(candidate).ok()
        });
        assert_eq!(result.as_ref(), Some(&payload));
        assert_eq!(parses, 1);
    }
    let separated = format!("[trace] {{\"prior\":true}}\n{payload}");
    assert_eq!(normalize_ccusage_output(&separated), Some(payload));
    assert!(normalize_ccusage_output(r#"{"daily":[]} trailing"#).is_none());
    assert!(normalize_ccusage_output(r#"{"daily":false}"#).is_none());
}
