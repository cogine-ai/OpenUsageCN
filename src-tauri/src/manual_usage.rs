//! The Antigravity CLI is invoked only for an explicit, enabled single-provider refresh.
use crate::local_http_api::cache;

pub(crate) const ANTIGRAVITY: &str = "antigravity-cli";
pub(crate) const DISABLED: &str = "请在 OpenUsageCN 设置中先启用 Antigravity。";

pub(crate) fn enabled() -> bool {
    cache::enabled_provider_ids()
        .iter()
        .any(|id| id == ANTIGRAVITY)
}

pub(crate) fn validate_batch(ids: Option<&[String]>, manual: bool) -> Result<(), String> {
    if !ids.is_some_and(|list| list.iter().any(|id| id == ANTIGRAVITY)) && !manual {
        return Ok(());
    }
    if !manual || !matches!(ids, Some([id]) if id == ANTIGRAVITY) {
        return Err("请单独手动刷新 Antigravity。".into());
    }
    if !enabled() {
        return Err(DISABLED.into());
    }
    Ok(())
}

pub(crate) fn should_refresh(
    id: &str,
    target: Option<&str>,
    force: bool,
    stale: impl FnOnce() -> bool,
) -> bool {
    if id == ANTIGRAVITY {
        return target == Some(ANTIGRAVITY) && force;
    }
    force || stale()
}

#[tauri::command]
pub(crate) fn get_antigravity_snapshot() -> Option<cache::CachedPluginSnapshot> {
    if !enabled() {
        return None;
    }
    cache::snapshot_for_provider(ANTIGRAVITY).filter(|row| row.provider_id == ANTIGRAVITY)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn antigravity_cannot_run_in_automatic_or_mixed_gui_batches() {
        let agy = ANTIGRAVITY.to_string();
        assert!(validate_batch(Some(std::slice::from_ref(&agy)), false).is_err());
        assert!(validate_batch(Some(&["codex".into(), agy]), true).is_err());
        assert!(validate_batch(None, true).is_err());
        assert!(validate_batch(Some(&["codex".into()]), false).is_ok());
    }

    #[test]
    fn antigravity_cli_explicit_force_is_the_only_live_read() {
        for (target, force) in [(None, true), (None, false), (Some(ANTIGRAVITY), false)] {
            assert!(!should_refresh(ANTIGRAVITY, target, force, || true));
        }
        assert!(should_refresh(ANTIGRAVITY, Some(ANTIGRAVITY), true, || {
            false
        }));
        assert!(should_refresh("codex", None, false, || true));
        assert!(!should_refresh("codex", None, false, || false));
    }
}
