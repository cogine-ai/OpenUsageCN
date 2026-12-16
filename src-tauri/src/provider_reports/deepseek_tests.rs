use super::*;
use crate::plugin_engine::manifest;

#[test]
fn deepseek_bundle_accepts_separate_platform_report_coverage_and_keeps_keys_private() {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../plugins");
    let mut plugin = manifest::load_plugins_from_dir(&root)
        .into_iter()
        .find(|plugin| plugin.manifest.id == "deepseek")
        .unwrap();
    let setup = r#"
        const settings = {source: "platform", platformToken: "synthetic-deepseek-platform-token"};
        __openusage_ctx.host.config.get = name => settings[name];
        __openusage_ctx.host.env.get = () => { throw "no environment"; };
        __openusage_ctx.nowIso = "2026-03-10T14:24:00.000Z";
        __openusage_ctx.util.request = opts => {
          const time = Date.parse("2026-03-09T00:00:00Z") / 1000;
          const usage = {REQUEST: 2, RESPONSE_TOKEN: "17"};
          const series = [{api_key: "private-key", buckets: [{time, usage}]}];
          const data = opts.url.includes("/amount?") ? {series} :
            {data: [{currency: "CNY", series: [{buckets: [{time, cost: "0.036"}]}]}]};
          return {status: 200, bodyText: JSON.stringify({data: {biz_data: data}})};
        };
    "#;
    plugin.entry_script = format!("{setup}\n{}", plugin.entry_script);
    let output = runtime::run_reports(
        &plugin,
        &std::env::temp_dir(),
        "0.0.0",
        Instant::now() + Duration::from_secs(2),
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    assert_eq!(output.reports.len(), 3);
    for (section, label) in [
        ("tokens", "Daily Tokens"),
        ("requests", "Daily Requests"),
        ("cost-cny", "Daily Spend (CNY)"),
    ] {
        let report = output.reports.iter().find(|row| row.id == section).unwrap();
        assert!(matches!(report.status, ReportStatus::Partial));
        let coverage = report.coverage.as_ref().unwrap();
        assert_eq!(coverage.reported_dates, ["2026-03-09"]);
        assert_eq!(coverage.missing_dates.len(), 29);
        assert!(output.lines.iter().any(|line| matches!(
            line, runtime::MetricLine::BarChart {label: name, ..} if name == label
        )));
    }
    let published = serde_json::to_string(&output).unwrap();
    assert!(!published.contains("private-key"));
    assert!(!published.contains("synthetic-deepseek-platform-token"));
}

#[test]
fn deepseek_requires_the_same_balance_source_before_and_after_the_report() {
    let values = HashMap::from([("platformToken".to_string(), serde_json::json!("synthetic-b"))]);
    let previous = HashMap::from([("platformToken".to_string(), serde_json::json!("synthetic-a"))]);
    let mut called = false;
    assert!(with_deepseek_source(
        || Ok(values.clone()),
        || false,
        |_| { called = true; Ok(()) },
    ).is_err());
    assert!(!called);
    let mut reads = 0;
    let result = with_deepseek_source(
        || { reads += 1; Ok(if reads == 1 { values.clone() } else { previous.clone() }) },
        || true,
        |actual| { assert_eq!(*actual, values); Ok(()) },
    );
    assert!(result.is_err());
    assert!(with_deepseek_source(|| Ok(values.clone()), || true, |_| Ok(())).is_ok());
}
