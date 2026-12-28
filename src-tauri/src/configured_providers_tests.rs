use super::*;
use crate::plugin_engine::manifest;
use serde_json::json;

fn plugins() -> Vec<LoadedPlugin> {
    manifest::load_plugins_from_dir(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../plugins"))
}
#[test]
fn fingerprint_environment_names_match_each_bundled_manifest() {
    for plugin in plugins().into_iter().filter(|p| supports(&p.manifest.id)) {
        let declared: std::collections::BTreeSet<_> = plugin
            .manifest
            .config
            .map(|config| config.fields)
            .unwrap_or_default()
            .into_iter()
            .flat_map(|f| f.environment_variables)
            .collect();
        let captured: std::collections::BTreeSet<_> = config_fields(&plugin.manifest.id)
            .unwrap()
            .into_iter()
            .flat_map(|field| field.environment_variables)
            .collect();
        assert_eq!(declared, captured, "{}", plugin.manifest.id);
    }
}

#[test]
fn saved_credentials_do_not_require_an_unused_shell_environment_lookup() {
    let fields = config_fields("litellm").unwrap();
    let saved = HashMap::from([
        ("baseUrl".into(), json!("https://proxy.example")),
        ("apiKey".into(), json!("synthetic-key")),
    ]);
    assert!(required_environment("litellm", &fields, &saved).is_empty());
    let fields = config_fields("siliconflow").unwrap();
    let mut saved = HashMap::from([
        ("region".into(), json!("china")),
        ("apiKey".into(), json!("synthetic-key")),
    ]);
    assert!(required_environment("siliconflow", &fields, &saved).is_empty());
    saved.insert("region".into(), json!("auto"));
    assert_eq!(
        required_environment("siliconflow", &fields, &saved),
        ["SILICONFLOW_REGION"]
    );
}

#[test]
fn request_environment_is_frozen_and_undeclared_variables_are_absent() {
    let runtime = rquickjs::Runtime::new().unwrap();
    let context = rquickjs::Context::full(&runtime).unwrap();
    context.with(|vm| {
        vm.eval::<(), _>(
            "globalThis.__openusage_ctx={host:{env:{get:()=> 'unexpected-live-value'}}}",
        )
        .unwrap();
        let mut captured =
            HashMap::from([("LITELLM_API_KEY".into(), Some("synthetic-key-a".into()))]);
        host_api::override_environment(&vm, &captured).unwrap();
        captured.insert("LITELLM_API_KEY".into(), Some("synthetic-key-b".into()));
        assert_eq!(
            vm.eval::<String, _>("__openusage_ctx.host.env.get('LITELLM_API_KEY')")
                .unwrap(),
            "synthetic-key-a"
        );
        assert!(vm
            .eval::<Option<String>, _>("__openusage_ctx.host.env.get('WORKBUDDY_COOKIE')")
            .unwrap()
            .is_none());
    });
}

struct Configuration {
    path: PathBuf,
    original: Option<Vec<u8>>,
}
impl Configuration {
    fn new() -> Self {
        let path = crate::provider_config::config_path().unwrap();
        assert!(path
            .to_string_lossy()
            .contains("openusage-provider-config-tests-"));
        let original = std::fs::read(&path).ok();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        Self { path, original }
    }
    fn write(&self, token: &str) {
        std::fs::write(
            &self.path,
            json!({"version":1,"providers":{"muse":{"accessToken":token}}}).to_string(),
        )
        .unwrap();
    }
}
impl Drop for Configuration {
    fn drop(&mut self) {
        if let Some(original) = &self.original {
            std::fs::write(&self.path, original).unwrap();
        } else {
            let _ = std::fs::remove_file(&self.path);
        }
        crate::provider_config::reload_store_for_test();
    }
}

#[test]
#[serial_test::serial]
fn ollama_original_settings_reject_old_edits_before_clearing_usage() {
    use crate::provider_config::{CONFIG_CHANGED, view_for_plugin};

    let config = Configuration::new();
    let manifest: manifest::PluginManifest =
        serde_json::from_str(include_str!("../../plugins/ollama/plugin.json")).unwrap();
    let fields = manifest.config.unwrap().fields;
    let view = || view_for_plugin("ollama", &fields).unwrap();
    let write = |key: &str| {
        let file = json!({"providers": {"ollama": {"source":"apiKey", "apiKey":key}}});
        std::fs::write(&config.path, file.to_string()).unwrap();
    };
    write("first-1111");
    let old = view().revision.unwrap();
    write("second-1111");
    let current = view();
    assert_ne!(current.revision.as_ref(), Some(&old));
    let masked = serde_json::to_string(&current).unwrap();
    assert!(masked.contains("...1111"));
    assert!(!masked.contains("second-1111"));
    let accounts = config.path.with_file_name("ollama-accounts.json");
    let before = std::fs::read(&config.path).unwrap();
    let original_accounts = std::fs::read(&accounts).ok();
    for change in [
        ConfigChange::Save(HashMap::from([("apiKey".into(), json!("new-key"))])),
        ConfigChange::Delete("apiKey"),
    ] {
        assert_eq!(
            crate::provider_config::apply_config_change("ollama", &fields, change, &old)
                .unwrap_err(),
            CONFIG_CHANGED
        );
        assert_eq!(std::fs::read(&config.path).unwrap(), before);
        assert_eq!(std::fs::read(&accounts).ok(), original_accounts);
    }
}

#[test]
#[serial_test::serial]
fn failed_ollama_legacy_config_save_preserves_usage_cache() {
    use crate::local_http_api::cache::{self, CachedPluginSnapshot};
    use crate::provider_config::view_for_plugin;

    let config = Configuration::new();
    let manifest: manifest::PluginManifest =
        serde_json::from_str(include_str!("../../plugins/ollama/plugin.json")).unwrap();
    let fields = manifest.config.unwrap().fields;
    let id = "ollama";
    let original = json!({"version":1,"providers":{id:{"source":"apiKey","apiKey":"original-key"}}});
    std::fs::write(&config.path, original.to_string()).unwrap();
    let accounts_path = config.path.with_file_name("ollama-accounts.json");
    let accounts_before = json!({
        "version": 1,
        "revision": 0,
        "projectionRevision": 0,
        "legacy": {
            "revision": 0,
            "source": "apiKey",
            "configured": true,
            "snapshot": {
                "providerId": id,
                "displayName": "Ollama Cloud",
                "iconUrl": "",
                "plan": "Legacy Original",
                "lines": []
            },
            "lastUpdatedAt": "2026-11-04T13:00:00Z"
        },
        "primary": {"mode": "legacy"},
        "connections": []
    });
    std::fs::write(&accounts_path, accounts_before.to_string()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    cache::init_with_catalog(&dir.path(), &dir.path(), vec![id.into()], vec![], "test".into());
    cache::replace_cached_account_projection(
        id,
        Some(CachedPluginSnapshot {
            provider_id: id.into(),
            display_name: "Ollama Cloud".into(),
            plan: Some("Legacy Original".into()),
            lines: vec![],
            started_at: "2026-11-04T13:00:00Z".into(),
            fetched_at: "2026-11-04T13:00:00Z".into(),
            config_fingerprint: None,
        }),
    )
    .unwrap();
    cache::flush_cache().unwrap();
    #[cfg(unix)]
    let target = {
        let target = config.path.parent().unwrap().join("p".repeat(240));
        std::fs::rename(&config.path, &target).unwrap();
        std::os::unix::fs::symlink(&target, &config.path).unwrap();
        target
    };
    #[cfg(windows)]
    let guard = {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&config.path)
            .unwrap()
    };
    let revision = view_for_plugin(id, &fields).unwrap().revision.unwrap();
    let change = ConfigChange::Save(HashMap::from([(
        "apiKey".into(),
        json!("replacement-key"),
    )]));
    let failed = crate::provider_config::apply_config_change(id, &fields, change, &revision);
    #[cfg(unix)]
    std::fs::rename(target, &config.path).unwrap();
    #[cfg(windows)]
    drop(guard);
    assert!(
        failed
            .unwrap_err()
            .contains("Failed to replace provider config")
    );
    let saved =
        || serde_json::from_slice::<Value>(&std::fs::read(&config.path).unwrap()).unwrap();
    assert_eq!(saved(), original);
    assert_eq!(
        cache::snapshot_for_provider(id).unwrap().plan.as_deref(),
        Some("Legacy Original")
    );
    assert_eq!(std::fs::read(&accounts_path).unwrap(), accounts_before.to_string().as_bytes());
}

#[test]
#[serial_test::serial]
fn settings_observe_external_credentials_and_reject_old_edits() {
    let config = Configuration::new();
    let id = "deepseek";
    let fields = config_fields(id).unwrap();
    let write = |token: &str| {
        let file = json!({"providers": {id: {"source":"platform", "platformToken":token}}});
        std::fs::write(&config.path, file.to_string()).unwrap();
    };
    let view = || crate::provider_config::view_for_plugin(id, &fields).unwrap();
    write("first-1111");
    let first = serde_json::to_value(view()).unwrap();
    write("second-2222");
    let second = serde_json::to_value(view()).unwrap();
    assert_eq!(first["values"]["platformToken"]["hint"], "...1111");
    assert_eq!(second["values"]["platformToken"]["hint"], "...2222");
    assert!(!second.to_string().contains("second-2222"));

    let batches = crate::probe_batches::LatestProbeBatches::default();
    batches.begin_batch("pending", &[id.into()]);
    let stale = second["revision"].as_str().unwrap();
    write("changed-2222");
    let before = std::fs::read(&config.path).unwrap();
    for change in [
        ConfigChange::Delete("platformToken"),
        ConfigChange::Save(HashMap::from([(
            "platformToken".into(),
            json!("new-token"),
        )])),
    ] {
        assert_eq!(
            apply_config_change(&batches, id, &fields, change, stale).unwrap_err(),
            "provider_config_changed"
        );
        assert_eq!(std::fs::read(&config.path).unwrap(), before);
        assert!(batches.commit_if_latest("pending", id, || ()).is_some());
    }
    let fresh = view().revision.unwrap();
    assert_ne!(fresh, stale);
    // Once committed, even a cache directory failure must retire the old refresh.
    let dir = tempfile::tempdir().unwrap();
    let blocked = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
    let path = blocked.path();
    crate::local_http_api::cache::init_with_catalog(
        path,
        path,
        vec![id.into()],
        vec![],
        "test".into(),
    );
    apply_config_change(
        &batches,
        id,
        &fields,
        ConfigChange::Delete("platformToken"),
        &fresh,
    )
    .unwrap();
    assert!(!view().stored_fields.contains(&"platformToken".into()));
    assert!(batches.commit_if_latest("pending", id, || ()).is_none());
    blocked.close().unwrap();
    crate::local_http_api::cache::flush_cache().unwrap();
}

#[test]
#[serial_test::serial]
fn rebuilding_missing_settings_preserves_other_connections_and_rejects_stale_edits() {
    use crate::provider_config::{CONFIG_CHANGED, view_for_plugin};

    let config = Configuration::new();
    config.write("keep-muse");
    let id = "deepseek";
    let fields = config_fields(id).unwrap();
    let revision = || view_for_plugin(id, &fields).unwrap().revision.unwrap();
    let batches = crate::probe_batches::LatestProbeBatches::default();
    let save = |field: &str, token: &str, expected: &str| {
        let values = HashMap::from([(field.into(), json!(token))]);
        apply_config_change(&batches, id, &fields, ConfigChange::Save(values), expected)
    };
    save("platformToken", "old-platform", &revision()).unwrap();
    let stale = revision();
    std::fs::remove_file(&config.path).unwrap();
    assert_eq!(save("apiKey", "stale", &stale).unwrap_err(), CONFIG_CHANGED);
    assert!(!config.path.exists());

    save("apiKey", "replacement", &revision()).unwrap();
    let written: Value = serde_json::from_slice(&std::fs::read(&config.path).unwrap()).unwrap();
    assert_eq!(written["providers"]["muse"]["accessToken"], "keep-muse");
    assert_eq!(written["providers"][id], json!({"apiKey": "replacement"}));

    // An existing empty file is authoritative, even if we still remember other connections.
    std::fs::write(&config.path, r#"{"providers":{}}"#).unwrap();
    save("apiKey", "after-reset", &revision()).unwrap();
    let reset: Value = serde_json::from_slice(&std::fs::read(&config.path).unwrap()).unwrap();
    assert_eq!(reset["providers"], json!({"deepseek": {"apiKey": "after-reset"}}));
}

#[test]
#[serial_test::serial]
fn a_checked_save_can_rebuild_after_both_damaged_files_are_moved_aside() {
    let config = Configuration::new();
    let backup = config.path.with_extension("json.bak");
    std::fs::write(&config.path, "{damaged").unwrap();
    crate::provider_config::reload_store_for_test();
    assert!(backup.exists());
    let moved = tempfile::tempdir_in(config.path.parent().unwrap()).unwrap();
    std::fs::rename(&config.path, moved.path().join("original")).unwrap();
    let id = "deepseek";
    let fields = config_fields(id).unwrap();
    let view = || crate::provider_config::view_for_plugin(id, &fields).unwrap();
    let revision = view().revision.unwrap();
    let save = || {
        let change = ConfigChange::Save(HashMap::from([("apiKey".into(), json!("new"))]));
        crate::provider_config::apply_config_change(id, &fields, change, &revision)
    };
    assert!(save().is_err());
    assert!(!config.path.exists());
    std::fs::rename(backup, moved.path().join("backup")).unwrap();
    save().unwrap();
    assert!(view().stored_fields.contains(&"apiKey".into()));
}

#[test]
#[serial_test::serial]
fn failed_save_preserves_the_in_flight_refresh_until_a_successful_retry() {
    check_config_change(
        || {
            ConfigChange::Save(HashMap::from([(
                "platformToken".into(),
                json!("replacement"),
            )]))
        },
        Some("replacement"),
    );
}

#[test]
#[serial_test::serial]
fn failed_removal_preserves_the_in_flight_refresh_until_a_successful_retry() {
    check_config_change(|| ConfigChange::Delete("platformToken"), None);
}

fn check_config_change(change: impl Fn() -> ConfigChange<'static>, expected_token: Option<&str>) {
    use crate::local_http_api::cache;
    use crate::probe_batches::LatestProbeBatches;

    let id = "deepseek";
    let configuration = Configuration::new();
    let original = json!({"version": 1, "providers": {
        "deepseek": {"source": "platform", "platformToken": "original"}
    }});
    std::fs::write(&configuration.path, original.to_string()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let mut plugin = plugins().into_iter().find(|p| p.manifest.id == id).unwrap();
    let fields = config_fields(id).unwrap();
    plugin.entry_script = r#"globalThis.__openusage_plugin = { probe(ctx) {
        if (ctx.host.config.get("platformToken") !== "original") throw "Wrong connection";
        return { plan: "Original", lines: [ctx.line.text({label:"Balance", value:"42"})] }
    }}"#
    .into();
    let batches = LatestProbeBatches::default();
    batches.begin_batch("pending", &[id.into()]);
    let probe = Probe::run(&plugin, &dir.path().to_owned(), "test");
    assert!(runtime::probe_error_message(&probe.output).is_none());

    let path = dir.path().to_owned();
    cache::init_with_catalog(&path, &path, vec![id.into()], vec![], "test".into());
    probe.publish(|_, _| Ok(())).unwrap();
    cache::flush_cache().unwrap();
    // Leave the file readable and the writer lock available, but fail the final write.
    #[cfg(unix)]
    let target = {
        // The file name fits, but the staged sibling with its UUID suffix cannot fit.
        let target = path.join("p".repeat(240));
        std::fs::rename(&configuration.path, &target).unwrap();
        std::os::unix::fs::symlink(&target, &configuration.path).unwrap();
        target
    };
    #[cfg(windows)]
    let guard = {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&configuration.path)
            .unwrap()
    };
    let revision = crate::provider_config::view_for_plugin(id, &fields)
        .unwrap()
        .revision
        .unwrap();
    let failed = apply_config_change(&batches, id, &fields, change(), &revision);
    #[cfg(unix)]
    std::fs::rename(target, &configuration.path).unwrap();
    #[cfg(windows)]
    drop(guard);
    assert!(
        failed
            .unwrap_err()
            .contains("Failed to replace provider config")
    );
    let saved =
        || serde_json::from_slice::<Value>(&std::fs::read(&configuration.path).unwrap()).unwrap();
    assert_eq!(saved(), original);
    assert_eq!(
        cache::snapshot_for_provider(id).unwrap().plan.as_deref(),
        Some("Original")
    );
    assert_eq!(
        cache::load_cache(&path)[id].plan.as_deref(),
        Some("Original")
    );

    let delivered = batches.commit_if_latest("pending", id, || {
        probe.publish(|output, _| Ok(output.plan.clone()))
    });
    assert_eq!(delivered, Some(Ok(Some("Original".into()))));
    cache::flush_cache().unwrap();
    assert_eq!(
        cache::load_cache(&path)[id].plan.as_deref(),
        Some("Original")
    );

    batches.begin_batch("before-retry", &[id.into()]);
    apply_config_change(&batches, id, &fields, change(), &revision).unwrap();
    assert_eq!(
        saved()["providers"][id]["platformToken"].as_str(),
        expected_token
    );
    assert!(
        batches
            .commit_if_latest("before-retry", id, || ())
            .is_none()
    );
    assert!(cache::snapshot_for_provider(id).is_none());
    let disk: Value =
        serde_json::from_slice(&std::fs::read(path.join("usage-api-cache.json")).unwrap()).unwrap();
    assert!(disk["snapshots"].get(id).is_none());
    batches.begin_batch("after-retry", &[id.into()]);
    assert_eq!(batches.commit_if_latest("after-retry", id, || ()), Some(()));
}

#[test]
#[serial_test::serial]
fn final_publication_rejects_changed_credentials_expired_budget_and_preparation_failure() {
    let configuration = Configuration::new();
    configuration.write("dca:synthetic-account-a");
    let plugin = plugins()
        .into_iter()
        .find(|p| p.manifest.id == "muse")
        .unwrap();
    let fields = &plugin.manifest.config.as_ref().unwrap().fields;
    let mut probe = Probe {
        values: crate::provider_config::resolved_values_from_disk("muse", fields).unwrap(),
        fingerprint: crate::provider_config::configuration_fingerprint("muse").unwrap(),
        output: runtime::provider_account_probe_error(&plugin, "Synthetic usage unavailable"),
        plugin,
        started_at: time::OffsetDateTime::now_utc(),
        environment: HashMap::new(),
        preparation_error: None,
        deadline: Instant::now() + Duration::from_secs(30),
    };
    assert!(probe.publish(|_, _| Ok("published account a")).is_ok());
    configuration.write("dca:synthetic-account-b");
    assert!(probe
        .publish::<()>(|_, _| panic!("late account a must not publish"))
        .is_err());
    configuration.write("dca:synthetic-account-a");
    probe.deadline = Instant::now();
    assert!(probe
        .publish::<()>(|_, _| panic!("expired probe must not publish"))
        .is_err());
    probe.deadline = Instant::now() + Duration::from_secs(30);
    probe.preparation_error = Some("Synthetic source error".into());
    assert_eq!(
        probe
            .publish::<()>(|_, _| panic!("failed source must not publish"))
            .unwrap_err(),
        "Synthetic source error"
    );
}

#[test]
#[serial_test::serial]
fn go_key_replacement_requires_a_valid_quota_before_changing_storage() {
    let configuration = Configuration::new();
    let original = r#"{"version":1,"providers":{"opencode-go":{"apiKey":"old-go"},"muse":{"accessToken":"keep-muse"}}}"#;
    std::fs::write(&configuration.path, original).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let batches = crate::probe_batches::LatestProbeBatches::default();
    let mut plugin = plugins().into_iter().find(|p| p.manifest.id == "opencode-go").unwrap();
    // Exercise the real plugin in QuickJS, replacing the network boundary only.
    plugin.entry_script = format!(r#"
        __openusage_ctx.host.http.request = req => {{
            if (req.headers.Authorization !== 'Bearer good-go') return {{status:401,bodyText:'{{}}'}};
            const item = {{ percent: 12, resetsAt: '2027-01-01T00:00:00Z' }};
            return {{status:200,bodyText:JSON.stringify({{usage:{{rolling:item, weekly:item, monthly:item}}}})}};
        }};
        {}"#, plugin.entry_script);
    let id = "opencode-go";
    let path = dir.path().to_owned();
    crate::local_http_api::cache::init_with_catalog(
        &path,
        &path,
        vec![id.into()],
        vec![],
        "test".into(),
    );
    let revision = crate::provider_config::view_for_plugin(id, &config_fields(id).unwrap())
        .unwrap()
        .revision
        .unwrap();
    let save = |key: &str| save_go_key(&plugin, &path, "test", key, &batches, &revision);
    assert!(save("invalid-go").is_err());
    assert_eq!(std::fs::read_to_string(&configuration.path).unwrap(), original);
    save("good-go").unwrap();
    let updated: Value = serde_json::from_slice(&std::fs::read(&configuration.path).unwrap()).unwrap();
    assert_eq!(updated["providers"]["opencode-go"]["apiKey"], "good-go");
    assert_eq!(save("good-go").unwrap_err(), "provider_config_changed");

    std::fs::remove_file(&configuration.path).unwrap();
    let fresh = crate::provider_config::view_for_plugin(id, &config_fields(id).unwrap())
        .unwrap()
        .revision
        .unwrap();
    save_go_key(&plugin, &path, "test", "good-go", &batches, &fresh).unwrap();
    let rebuilt: Value = serde_json::from_slice(&std::fs::read(&configuration.path).unwrap()).unwrap();
    assert_eq!(rebuilt["providers"], updated["providers"]);
}

#[test]
fn deepseek_platform_session_does_not_read_or_depend_on_an_api_key() {
    assert!(supports("deepseek"));
    let fields = config_fields("deepseek").unwrap();
    let platform = HashMap::from([("source".to_string(), json!("platform"))]);
    assert!(required_environment("deepseek", &fields, &platform).is_empty());
    assert_eq!(required_environment("deepseek", &fields, &HashMap::new()), ["DEEPSEEK_API_KEY"]);
}

#[test]
#[serial_test::serial]
fn xai_replacement_is_bound_to_both_team_and_management_key() {
    let fixture = Configuration::new();
    assert!(supports("xai"));
    let fields = config_fields("xai").unwrap();
    let stamp = |team: &str, token: &str| {
        let values = json!({"teamId":team, "managementKey":token});
        std::fs::write(&fixture.path, json!({"version":1,"providers":{"xai":values}}).to_string()).unwrap();
        let resolved = crate::provider_config::resolved_values_from_disk("xai", &fields).unwrap();
        assert!(required_environment("xai", &fields, &resolved).is_empty());
        crate::provider_config::configuration_fingerprint("xai").unwrap()
    };
    let original = stamp("one", "synthetic-key-a");
    assert_ne!(original, stamp("two", "synthetic-key-a"));
    assert_ne!(original, stamp("one", "synthetic-key-b"));
}
