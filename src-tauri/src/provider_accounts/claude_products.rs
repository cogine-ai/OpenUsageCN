use super::{
    ClaudeBrowserBinding, ClaudeEnrichmentResult, ConnectionRecord, ProviderAccounts,
    session_matches,
};
use crate::browser_sessions::ClaudeWeeklyUsage;
use crate::plugin_engine::runtime::{
    MetricLine, PluginOutput, ProgressFormat, probe_error_message,
};
use crate::provider_accounts::{identity, state::ProviderState};

const PREFIX: &str = "Weekly Share · ";

pub(super) struct PendingProducts {
    binding: ClaudeBrowserBinding,
    generation: u64,
    products: Vec<(String, f64)>,
}

fn week(output: &PluginOutput) -> Option<(f64, jiff::Timestamp)> {
    if output.provider_id != "claude"
        || probe_error_message(output).is_some()
        || output.lines.iter().any(|line| {
            matches!(line,
                MetricLine::Text { label, .. } if label.starts_with(PREFIX)
            ) || matches!(line, MetricLine::Badge { label, .. } if label == "Status")
        })
    {
        return None;
    }
    output.lines.iter().find_map(|line| match line {
        MetricLine::Progress {
            label,
            used,
            limit: 100.0,
            format: ProgressFormat::Percent,
            resets_at: Some(reset),
            ..
        } if label == "Weekly" && (0.0..=100.0).contains(used) => {
            Some((*used, reset.parse().ok()?))
        }
        _ => None,
    })
}

impl ProviderAccounts {
    /// Optional product details may reuse a verified in-memory session but cannot acquire one.
    pub(in crate::provider_accounts) fn prepare_claude_products(
        &self,
        account_id: &str,
        fingerprint: &str,
        oauth: &ConnectionRecord,
        output: &PluginOutput,
        enrichment: &mut ClaudeEnrichmentResult,
    ) {
        let Some((expected_usage, expected_reset)) = week(output) else {
            return;
        };
        if enrichment
            .warning
            .as_ref()
            .is_some_and(|warning| warning.code != "unknownSeat")
        {
            return;
        }
        let Some(binding) =
            self.claude_browser_binding(account_id, &oauth.connection_id, &oauth.connection_key)
        else {
            return;
        };
        let Some(session) = binding.session_ref.as_deref().filter(|_| binding.available) else {
            return;
        };
        let Some(broker) = self.browser_broker.lock().ok().and_then(|b| b.clone()) else {
            return;
        };
        if !session_matches(&broker, &binding, session) {
            return;
        }
        let Ok(credential) = broker.session_credential(session) else {
            return;
        };
        // The OAuth probe has already verified this fingerprint and loaded the installation key.
        let Some(key) = self.installation_key.lock().ok().and_then(|k| *k) else {
            return;
        };
        if identity::fingerprint(
            &key,
            "claude",
            "claude-oauth-profile-v1",
            credential.normalized_identity(),
        ) != fingerprint
            || enrichment.lease.as_ref().is_some_and(|seat| {
                seat.session_ref != session || seat.credential_generation != credential.generation()
            })
        {
            log::warn!("Claude weekly products skipped because the browser binding changed");
            return;
        }
        let (usage, generation) = match broker.claude_weekly_usage(session, &credential) {
            Ok(response) => response,
            Err(code) => {
                log::warn!("Claude weekly products unavailable: {code:?}");
                return;
            }
        };
        // A successful rotation must not invalidate the seat verified in this very probe.
        if let Some(seat) = &mut enrichment.lease {
            seat.credential_generation = generation;
        }
        let Some(ClaudeWeeklyUsage {
            used,
            resets_at,
            products,
        }) = usage
        else {
            return;
        };
        // The plugin normalizes timestamps to milliseconds. Don't mix two billing windows.
        if resets_at.as_millisecond() != expected_reset.as_millisecond() || used != expected_usage {
            log::warn!("Claude weekly products do not match the current weekly reading");
            return;
        }
        enrichment.products = Some(PendingProducts {
            binding,
            generation,
            products,
        });
    }

    /// Publish only while the same browser connection still belongs to the selected account.
    pub(in crate::provider_accounts) fn apply_claude_products(
        &self,
        enrichment: &mut ClaudeEnrichmentResult,
        current: Option<&ProviderState>,
        persisted: Option<&ProviderState>,
        output: &mut PluginOutput,
    ) {
        let Some(pending) = enrichment.products.take() else {
            return;
        };
        let binding = pending.binding;
        let attached = |provider: &ProviderState, live: bool| {
            provider.active_account_id.as_ref() == Some(&binding.account_id)
                && provider.accounts.iter().any(|account| {
                    account.account_id == binding.account_id
                        && account.connections.iter().any(|conn| {
                            conn.attached
                                && conn.connection_id == binding.connection_id
                                && conn.connection_key == binding.connection_key
                                && conn.attachment_revision == binding.attachment_revision
                                && (!live
                                    || (conn.available && conn.session_ref == binding.session_ref))
                        })
                })
        };
        let Some(session) = binding.session_ref.as_deref() else {
            return;
        };
        if !current.is_some_and(|state| attached(state, true))
            || persisted.is_some_and(|state| !attached(state, false))
            || !self
                .browser_broker
                .lock()
                .ok()
                .and_then(|b| b.clone())
                .and_then(|broker| broker.session_credential(session).ok())
                .is_some_and(|credential| credential.generation() == pending.generation)
        {
            log::warn!("Claude weekly products discarded after a browser connection change");
            return;
        }
        let Some(index) = output.lines.iter().position(
            |line| matches!(line, MetricLine::Progress { label, .. } if label == "Weekly"),
        ) else {
            return;
        };
        output.lines.splice(
            index + 1..index + 1,
            pending
                .products
                .into_iter()
                .map(|(name, percent)| MetricLine::Text {
                    label: format!("{PREFIX}{name}"),
                    value: format!("{percent}%"),
                    color: None,
                    subtitle: None,
                }),
        );
    }
}
