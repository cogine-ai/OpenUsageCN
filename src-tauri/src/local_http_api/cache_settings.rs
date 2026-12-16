use super::cache::{CacheState, DEFAULT_ENABLED_PLUGINS, SETTINGS_FILE_NAME};
use serde::Deserialize;
use std::collections::HashSet;
use std::path::Path;

#[derive(Deserialize)]
struct SettingsFile {
    plugins: Option<PluginSettingsJson>,
}

#[derive(Deserialize)]
struct PluginSettingsJson {
    order: Option<Vec<String>>,
    disabled: Option<Vec<String>>,
}

fn read_plugin_settings(app_data_dir: &Path) -> (Vec<String>, HashSet<String>, bool) {
    let path = app_data_dir.join(SETTINGS_FILE_NAME);
    let data = match std::fs::read_to_string(&path) {
        Ok(data) => data,
        Err(_) => return (Vec::new(), HashSet::new(), false),
    };
    match serde_json::from_str::<SettingsFile>(&data) {
        Ok(settings) => {
            let plugins = settings.plugins.unwrap_or(PluginSettingsJson {
                order: None,
                disabled: None,
            });
            let has_settings = plugins.order.is_some() || plugins.disabled.is_some();
            let order = plugins.order.unwrap_or_default();
            let disabled = plugins.disabled.unwrap_or_default().into_iter().collect();
            (order, disabled, has_settings)
        }
        Err(_) => (Vec::new(), HashSet::new(), false),
    }
}

pub(super) fn enabled_plugin_ids_ordered(state: &CacheState) -> Vec<String> {
    let (settings_order, disabled, has_settings) = read_plugin_settings(&state.settings_data_dir);
    let default_enabled: HashSet<&str> = DEFAULT_ENABLED_PLUGINS.iter().copied().collect();
    let is_enabled = |id: &str| {
        // The CLI can run before the upgraded app saves the new providers as disabled.
        if matches!(id, crate::manual_usage::ANTIGRAVITY | "mimo") {
            return settings_order.iter().any(|saved| saved == id) && !disabled.contains(id);
        }
        if has_settings {
            !disabled.contains(id)
        } else {
            default_enabled.contains(id)
        }
    };

    let mut ordered = Vec::new();
    let mut seen = HashSet::new();
    for id in settings_order.iter().chain(&state.known_plugin_ids) {
        if state.known_plugin_ids.contains(id) && seen.insert(id.clone()) {
            ordered.push(id.clone());
        }
    }
    ordered.into_iter().filter(|id| is_enabled(id)).collect()
}

#[test]
#[serial_test::serial]
fn mimo_stays_out_of_upgrade_batches_until_enabled_in_settings() {
    use super::cache;
    let dir = tempfile::tempdir().unwrap();
    cache::init_with_catalog(
        dir.path(),
        dir.path(),
        vec!["codex".into(), "mimo".into()],
        vec![],
        "test".into(),
    );
    let settings = dir.path().join(SETTINGS_FILE_NAME);
    for (saved, expected) in [
        (
            r#"{"plugins":{"order":["codex"],"disabled":[]}}"#,
            vec!["codex"],
        ),
        (
            r#"{"plugins":{"order":["mimo","codex"],"disabled":[]}}"#,
            vec!["mimo", "codex"],
        ),
        (
            r#"{"plugins":{"order":["mimo","codex"],"disabled":["mimo"]}}"#,
            vec!["codex"],
        ),
    ] {
        std::fs::write(&settings, saved).unwrap();
        assert_eq!(cache::enabled_provider_ids(), expected);
    }
}
