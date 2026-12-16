use super::*;
use crate::local_http_api::cache;
use crate::provider_accounts::{DiscoveryReport, ProviderAccountAdapter};
use std::sync::mpsc;
use std::time::{Duration, Instant};

// Keep one worker busy until the other provider's reading is available.
struct SlowAccount(mpsc::Sender<Option<String>>);

impl ProviderAccountAdapter for SlowAccount {
    fn discover_default(&self) -> Result<DiscoveryReport, String> {
        let deadline = Instant::now() + Duration::from_secs(3);
        while cache::snapshot_for_provider("muse").is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        let plan = cache::snapshot_for_provider("muse").and_then(|row| row.plan);
        self.0.send(plan).unwrap();
        Err("Slow account unavailable".into())
    }
}

#[test]
#[serial_test::serial]
fn configured_result_is_available_before_a_slow_peer_finishes() {
    let dir = tempfile::tempdir().unwrap();
    let plugins = plugin_engine::manifest::load_plugins_from_dir(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../plugins"),
    );
    let plugin = |id: &str| {
        plugins
            .iter()
            .find(|p| p.manifest.id == id)
            .unwrap()
            .clone()
    };
    let mut fast = plugin("muse");
    fast.entry_script = r#"globalThis.__openusage_plugin = { probe(ctx) {
        return { plan: "Fresh", lines: [ctx.line.text({label:"Usage", value:"42"})] }
    }}"#
    .into();
    let accounts = Arc::new(ProviderAccounts::in_memory([1; 32]));
    let (sent, seen) = mpsc::channel();
    accounts.register_adapter("cursor", Box::new(SlowAccount(sent)));
    cache::init_with_catalog(
        dir.path(),
        dir.path(),
        vec!["cursor".into(), "muse".into()],
        vec![],
        "test".into(),
    );

    let (_, crashed) = run_probes(
        vec![plugin("cursor"), fast],
        dir.path().to_owned(),
        "test".into(),
        accounts,
    );

    assert!(!crashed);
    assert_eq!(seen.try_recv().unwrap().as_deref(), Some("Fresh"));
    cache::flush_cache().unwrap();
    assert_eq!(
        cache::load_cache(dir.path())["muse"].plan.as_deref(),
        Some("Fresh")
    );
}
