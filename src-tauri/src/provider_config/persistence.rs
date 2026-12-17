use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

pub(crate) enum ConfigChange<'a> {
    Save(HashMap<String, Value>),
    Delete(&'a str),
}

// The webview gets an opaque, process-local version, never the secret or a reusable hash of it.
pub(super) fn revision(id: &str, stored: &HashMap<String, Value>) -> String {
    static KEY: OnceLock<uuid::Uuid> = OnceLock::new();
    let key = KEY.get_or_init(uuid::Uuid::new_v4);
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("valid HMAC key");
    let sorted: std::collections::BTreeMap<_, _> = stored.iter().collect();
    mac.update(&serde_json::to_vec(&(id, sorted)).expect("JSON configuration is serializable"));
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

fn check_revision(id: &str, stored: &HashMap<String, Value>, expected: &str) -> Result<(), String> {
    if revision(id, stored) != expected {
        log::warn!("Rejected stale connection settings for {id}");
        return Err(CONFIG_CHANGED.into());
    }
    Ok(())
}

/// Verify the displayed connection before testing a replacement Go key.
pub(crate) fn checked_values(
    id: &str,
    fields: &[PluginConfigField],
    expected: &str,
) -> Result<HashMap<String, Value>, String> {
    let (mut config, _) = login::read(&config_path()?)?;
    let stored = config.providers.remove(id).unwrap_or_default();
    check_revision(id, &stored, expected)?;
    Ok(resolve_values(fields, &stored))
}

pub fn save_plugin_values(
    plugin_id: &str,
    fields: &[PluginConfigField],
    input: HashMap<String, Value>,
) -> Result<(), String> {
    save_plugin_values_to_path(&config_path()?, plugin_id, fields, input)
}

pub(super) fn save_plugin_values_to_path(
    path: &Path,
    plugin_id: &str,
    fields: &[PluginConfigField],
    input: HashMap<String, Value>,
) -> Result<(), String> {
    change_at(path, plugin_id, fields, ConfigChange::Save(input), None)
}

pub fn delete_plugin_field(
    plugin_id: &str,
    fields: &[PluginConfigField],
    field_id: &str,
) -> Result<(), String> {
    delete_plugin_field_from_path(&config_path()?, plugin_id, fields, field_id)
}

pub(super) fn delete_plugin_field_from_path(
    path: &Path,
    plugin_id: &str,
    fields: &[PluginConfigField],
    field_id: &str,
) -> Result<(), String> {
    change_at(
        path,
        plugin_id,
        fields,
        ConfigChange::Delete(field_id),
        None,
    )
}

pub(crate) fn apply_config_change(
    id: &str,
    fields: &[PluginConfigField],
    change: ConfigChange<'_>,
    expected: &str,
) -> Result<(), String> {
    change_at(&config_path()?, id, fields, change, Some(expected))
}

fn change_at(
    path: &Path,
    id: &str,
    fields: &[PluginConfigField],
    change: ConfigChange<'_>,
    expected: Option<&str>,
) -> Result<(), String> {
    // Take Ollama's account lock first. Only invalidate usage after checking the displayed version.
    let legacy = if id == "ollama" {
        expected.ok_or(CONFIG_CHANGED)?;
        Some(crate::ollama_accounts::LegacyConfigurationChange::lock()?)
    } else {
        None
    };
    let _writer = save_lock()
        .lock()
        .expect("provider config save lock poisoned");
    let _file_guard = login::lock_config_file(path)?;
    let (mut config, original) = read_for_write(path, expected.map(|_| id))?;
    let mut stored = config.providers.remove(id).unwrap_or_default();
    if let Some(expected) = expected {
        check_revision(id, &stored, expected)?;
    }
    match change {
        ConfigChange::Save(values) => stored = merge_values(fields, stored, values)?,
        ConfigChange::Delete(field) => {
            if !fields.iter().any(|f| f.id == field) {
                return Err(format!("Unknown config field '{field}' for plugin {id}"));
            }
            stored.remove(field);
        }
    }
    if !stored.is_empty() {
        register_secret_values(fields, &stored);
        config.providers.insert(id.into(), stored);
    }
    config.version = CONFIG_VERSION;
    let text = serde_json::to_string_pretty(&config)
        .map_err(|err| format!("Failed to encode provider config: {err}"))?;
    if expected.is_some() {
        let write = || match original {
            Some(bytes) => crate::safe_file::write_text_if_unchanged(
                path,
                &text,
                &crate::safe_file::sha256_hex(&bytes),
            )
            .map_err(|err| format!("Failed to replace provider config: {err}")),
            None => login::create_if_missing(path, text.as_bytes(), None),
        };
        let saved = match &legacy {
            Some(legacy) => legacy.commit(write)?,
            None => write()?,
        };
        if !saved {
            return Err(CONFIG_CHANGED.into());
        }
    } else {
        crate::safe_file::write_text(path, &text)
            .map_err(|err| format!("Failed to replace provider config: {err}"))?;
    }
    set_private_permissions(path);
    *store().lock().expect("provider config store poisoned") = config;
    LOAD_DEGRADED.store(false, Ordering::Release);
    if expected.is_some() && legacy.is_none() {
        crate::configured_providers::clear_snapshot(id);
    }
    Ok(())
}

pub(super) fn read_for_write(
    path: &Path,
    checked_provider: Option<&str>,
) -> Result<(ProviderConfigFile, Option<Vec<u8>>), String> {
    let (mut config, original) = login::read(path)?;
    if original.is_none() {
        config = store()
            .lock()
            .expect("provider config store poisoned")
            .clone();
    } else if checked_provider.is_some() {
        return Ok((config, original));
    }
    merge_persisted_providers_if_degraded(path, &mut config);
    if LOAD_DEGRADED.load(Ordering::Acquire) && !has_recoverable_disk_config(path) {
        // A checked write can recreate a missing file once the damaged backup is gone too.
        let backup = path.with_extension("json.bak");
        if checked_provider.is_none() || !matches!(backup.try_exists(), Ok(false)) {
            return Err(damaged_config_message(path));
        }
    }
    // A checked edit must still match the empty record currently on disk.
    if let Some(id) = checked_provider {
        config.providers.remove(id);
    }
    Ok((config, original))
}
