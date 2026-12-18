mod kiro_sources;
mod bounded_process;
#[cfg(target_os = "macos")]
mod app_nap;
mod app_paths;
mod browser_sessions;
pub mod cli;
mod cli_installer;
mod config;
mod configured_providers;
mod cursor_history;
mod global_shortcut;
mod local_history;
mod manual_usage;
mod local_http_api;
mod log_path;
mod notifications;
mod muse_auth;
mod ollama_accounts;
#[cfg(target_os = "macos")]
mod panel;
#[cfg(not(target_os = "macos"))]
#[path = "panel_standard.rs"]
mod panel;
#[cfg(all(test, target_os = "macos"))]
#[allow(dead_code)]
#[path = "panel_standard.rs"]
mod panel_standard_tests;
mod platform_capabilities;
mod plugin_engine;
mod probe_batches;
mod provider_accounts;
mod provider_config;
mod provider_config_sources;
mod provider_detection;
mod provider_reports;
mod provider_status;
mod safe_file;
mod tray;
mod usage_reader;
#[cfg(target_os = "macos")]
mod webkit_config;
mod windows_autostart;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{Emitter, Manager};
use tauri_plugin_aptabase::EventTracker;
use tauri_plugin_log::{Target, TargetKind};
use uuid::Uuid;

const DAILY_ACTIVE_TRACKED_DAY_KEY: &str = "analytics.daily_active_day";
const DAILY_ACTIVE_EVENT_NAME: &str = "app_started";
const MAX_CONCURRENT_PROBES: usize = 4;

enum PendingProbe {
    Configured(configured_providers::Probe),
    Unscoped {
        output: plugin_engine::runtime::PluginOutput,
        started_at: time::OffsetDateTime,
    },
    Account(provider_accounts::ActiveAccountProbe),
    Ollama {
        output: plugin_engine::runtime::PluginOutput,
        deadline: std::time::Instant,
        generation: Option<String>,
    },
}

struct CursorHistoryState {
    service: Option<cursor_history::HistoryService>,
    store: cursor_history::HistoryStore,
    unavailable_correlation_id: Option<String>,
}

struct BrowserDiscoveryState {
    broker: Arc<browser_sessions::BrowserSessionBroker>,
    cancellations: Mutex<HashMap<String, browser_sessions::CancellationToken>>,
}

impl BrowserDiscoveryState {
    fn new(broker: Arc<browser_sessions::BrowserSessionBroker>) -> Self {
        Self {
            broker,
            cancellations: Mutex::new(HashMap::new()),
        }
    }

    fn begin(
        &self,
        request_id: &str,
    ) -> Result<browser_sessions::CancellationToken, browser_sessions::BrowserSessionError> {
        if request_id.is_empty()
            || request_id.len() > 128
            || request_id.chars().any(char::is_control)
        {
            return Err(browser_sessions::BrowserSessionError::invalid_request());
        }
        let mut cancellations = self
            .cancellations
            .lock()
            .map_err(|_| browser_sessions::BrowserSessionError::worker_failed())?;
        if cancellations.contains_key(request_id) {
            return Err(browser_sessions::BrowserSessionError::invalid_request());
        }
        let cancellation = browser_sessions::CancellationToken::new();
        cancellations.insert(request_id.to_string(), cancellation.clone());
        Ok(cancellation)
    }

    fn finish(&self, request_id: &str) {
        if let Ok(mut cancellations) = self.cancellations.lock() {
            cancellations.remove(request_id);
        }
    }

    fn cancel(&self, request_id: &str) -> bool {
        self.cancellations
            .lock()
            .ok()
            .and_then(|mut cancellations| cancellations.remove(request_id))
            .is_some_and(|cancellation| {
                cancellation.cancel();
                true
            })
    }
}

impl CursorHistoryState {
    fn new(
        app_data_dir: &std::path::Path,
        credentials: Arc<dyn cursor_history::CredentialLeasePort>,
    ) -> Self {
        let store = cursor_history::HistoryStore::new(app_data_dir);
        match cursor_history::FixedCursorTransport::new() {
            Ok(transport) => Self {
                service: Some(cursor_history::HistoryService::new(
                    credentials,
                    Arc::new(transport),
                    store.clone(),
                    cursor_history::HistoryScheduler::global(),
                )),
                store,
                unavailable_correlation_id: None,
            },
            Err(_) => {
                let correlation_id = Uuid::new_v4().to_string();
                log::error!(
                    "cursor history transport unavailable: correlation_id={}",
                    correlation_id
                );
                Self {
                    service: None,
                    store,
                    unavailable_correlation_id: Some(correlation_id),
                }
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CursorHistoryErrorView {
    code: String,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    correlation_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CursorHistoryRefreshView {
    snapshot: Option<cursor_history::CompleteHistory>,
    stale: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<CursorHistoryErrorView>,
}

fn is_autostart_launch(arguments: &[String]) -> bool {
    arguments.iter().any(|argument| argument == "--autostart")
}

fn probe_worker_count(plugin_count: usize) -> usize {
    plugin_count.min(MAX_CONCURRENT_PROBES)
}

fn today_utc_ymd() -> String {
    let date = time::OffsetDateTime::now_utc().date();
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        date.month() as u8,
        date.day()
    )
}

fn should_track_daily_active(last_tracked_day: Option<&str>, today: &str) -> bool {
    match last_tracked_day {
        Some(day) => day != today,
        None => true,
    }
}

#[cfg(desktop)]
fn track_daily_active_if_needed(app_handle: &tauri::AppHandle) {
    use tauri_plugin_store::StoreExt;

    let today = today_utc_ymd();

    let store = match app_handle.store("settings.json") {
        Ok(store) => store,
        Err(error) => {
            log::warn!(
                "Failed to access settings store for daily analytics gate: {}",
                error
            );
            return;
        }
    };

    let last_tracked_day = store
        .get(DAILY_ACTIVE_TRACKED_DAY_KEY)
        .and_then(|value| value.as_str().map(|value| value.to_string()));

    if !should_track_daily_active(last_tracked_day.as_deref(), &today) {
        return;
    }

    if let Err(error) = app_handle.track_event(DAILY_ACTIVE_EVENT_NAME, None) {
        log::warn!("Failed to track daily analytics event: {}", error);
        return;
    }

    store.set(
        DAILY_ACTIVE_TRACKED_DAY_KEY,
        serde_json::Value::String(today),
    );
    if let Err(error) = store.save() {
        log::warn!("Failed to save daily analytics tracked day: {}", error);
    }
}

#[cfg(not(desktop))]
fn track_daily_active_if_needed(app_handle: &tauri::AppHandle) {
    let _ = app_handle.track_event(DAILY_ACTIVE_EVENT_NAME, None);
}

#[cfg(desktop)]
fn seconds_until_next_utc_day(now: time::OffsetDateTime) -> u64 {
    let now_time = now.time();
    let seconds_since_midnight = u64::from(now_time.hour()) * 60 * 60
        + u64::from(now_time.minute()) * 60
        + u64::from(now_time.second());
    let seconds_until_next_day = 86_400_u64.saturating_sub(seconds_since_midnight);
    if seconds_until_next_day == 0 {
        86_400
    } else {
        seconds_until_next_day
    }
}

#[cfg(desktop)]
fn spawn_daily_active_rollover_tracker(app_handle: tauri::AppHandle) {
    std::thread::spawn(move || {
        loop {
            let sleep_for = std::time::Duration::from_secs(seconds_until_next_utc_day(
                time::OffsetDateTime::now_utc(),
            ));
            std::thread::sleep(sleep_for);
            track_daily_active_if_needed(&app_handle);
        }
    });
}

pub struct AppState {
    pub plugins: Vec<plugin_engine::manifest::LoadedPlugin>,
    pub app_data_dir: PathBuf,
    pub app_version: String,
    pub(crate) latest_probe_batches: Arc<probe_batches::LatestProbeBatches>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMeta {
    pub id: String,
    pub name: String,
    pub icon_url: String,
    pub brand_color: Option<String>,
    pub lines: Vec<ManifestLineDto>,
    pub links: Vec<PluginLinkDto>,
    pub status_page: Option<PluginStatusPageDto>,
    pub config: Option<PluginConfigDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_support: Option<plugin_engine::manifest::PluginAccountSupport>,
    /// Ordered list of primary metric candidates (sorted by primaryOrder).
    /// Frontend picks the first one that exists in runtime data.
    pub primary_candidates: Vec<String>,
    /// Label of the progress line marked `"period": "weekly"`, if any.
    /// Drives the menubar weekly-metric preference.
    pub weekly_candidate: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestLineDto {
    #[serde(rename = "type")]
    pub line_type: String,
    pub label: String,
    pub scope: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginLinkDto {
    pub label: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStatusPageDto {
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginConfigDto {
    pub fields: Vec<ConfigFieldDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigFieldDto {
    pub id: String,
    #[serde(rename = "type")]
    pub field_type: String,
    pub label: String,
    pub placeholder: Option<String>,
    pub help: Option<String>,
    pub options: Vec<ConfigOptionDto>,
    pub default: Option<serde_json::Value>,
    pub default_source: bool,
    pub required: bool,
    pub visible_when: Option<plugin_engine::manifest::PluginConfigVisibility>,
    pub environment_variables: Vec<String>,
    pub auto_value: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigOptionDto {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeBatchStarted {
    pub batch_id: String,
    pub plugin_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub batch_id: String,
    pub output: plugin_engine::runtime::PluginOutput,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invalidate_cached_data: Option<bool>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProbeAccountSwitched<'a> {
    batch_id: &'a str,
    provider_id: &'a str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeBatchComplete {
    pub batch_id: String,
}

fn publish_probe_output(
    app_handle: &tauri::AppHandle,
    batch_id: &str,
    plugin_id: &str,
    output: plugin_engine::runtime::PluginOutput,
    started_at: time::OffsetDateTime,
) {
    publish_probe_output_with_invalidation(
        app_handle, batch_id, plugin_id, output, started_at, false,
    );
}

fn publish_probe_output_with_invalidation(
    app_handle: &tauri::AppHandle,
    batch_id: &str,
    plugin_id: &str,
    output: plugin_engine::runtime::PluginOutput,
    started_at: time::OffsetDateTime,
    invalidate_cached_data: bool,
) {
    let invalidate_cached_data = invalidate_cached_data || configured_providers::invalidate_failed_output(&output);
    if let Some(message) = plugin_engine::runtime::probe_error_message(&output) {
        log::warn!("probe {} completed with error", plugin_id);
        local_http_api::record_probe_error(
            plugin_id,
            plugin_engine::host_api::redact_log_message(message),
        );
    } else {
        log::info!(
            "probe {} completed ok ({} lines)",
            plugin_id,
            output.lines.len()
        );
        if !configured_providers::supports(plugin_id) {
            local_http_api::cache_successful_output(&output, started_at);
        }
    }
    if let Err(error) = app_handle.emit(
        "probe:result",
        ProbeResult {
            batch_id: batch_id.to_string(),
            output,
            invalidate_cached_data: invalidate_cached_data.then_some(true),
        },
    ) {
        log::error!(
            "probe {} result event for batch {} failed: {}",
            plugin_id,
            batch_id,
            error
        );
    }
}

fn emit_ollama_probe_output(
    app_handle: &tauri::AppHandle,
    batch_id: &str,
    output: plugin_engine::runtime::PluginOutput,
    invalidate_cached_data: bool,
) {
    // The selected row already persisted its exact successful quota and fetch time.
    // Final publication sends UI/error state without a second cache write or file-lock wait.
    if let Some(message) = plugin_engine::runtime::probe_error_message(&output) {
        log::warn!("Ollama primary refresh completed with an error");
        local_http_api::record_probe_error(
            "ollama",
            plugin_engine::host_api::redact_log_message(message),
        );
    }
    if let Err(error) = app_handle.emit(
        "probe:result",
        ProbeResult {
            batch_id: batch_id.into(),
            output,
            invalidate_cached_data: invalidate_cached_data.then_some(true),
        },
    ) {
        log::error!("Ollama result event failed: {error}");
    }
}

/// Clears persisted and in-memory primary data while the Ollama mutation lock is held.
pub(crate) fn clear_ollama_projection() -> Result<(), String> {
    local_http_api::cache::replace_account_projection("ollama", None)
}

fn panic_probe_invalidates_cached_data(plugin_id: &str) -> Option<bool> {
    if plugin_id != "ollama" {
        return None;
    }
    match ollama_accounts::check_primary_projection() {
        Ok(()) => None,
        Err(error) => {
            log::error!(
                "Ollama crashed projection cleanup failed: {}",
                plugin_engine::host_api::redact_log_message(&error)
            );
            Some(true)
        }
    }
}

fn sync_ollama_startup_projection(plugin: Option<&plugin_engine::manifest::LoadedPlugin>) {
    let Some(plugin) = plugin else {
        return;
    };
    if let Err(error) = ollama_accounts::restore_primary_projection(plugin) {
        log::error!(
            "Ollama primary cache could not be restored: {}",
            plugin_engine::host_api::redact_log_message(&error)
        );
    }
}

fn sync_active_account_projection(
    accounts: &provider_accounts::ProviderAccounts,
    provider_id: &str,
) -> Result<(), String> {
    let projection = match accounts.active_projection(provider_id) {
        Ok(projection) => projection,
        Err(error) => {
            if error.clear_existing_projection() {
                if let Err(clear_error) =
                    local_http_api::cache::replace_account_projection(provider_id, None)
                {
                    return Err(format!(
                        "{error}; invalid selected account projection could not be cleared: {clear_error}"
                    ));
                }
            }
            return Err(error.to_string());
        }
    };
    match projection {
        Some(projection) => local_http_api::cache::replace_account_projection(
            provider_id,
            Some((&projection.output, projection.started_at)),
        ),
        None => local_http_api::cache::replace_account_projection(provider_id, None),
    }
}

#[tauri::command]
fn init_panel(app_handle: tauri::AppHandle) -> Result<(), String> {
    panel::init(&app_handle).map_err(|error| {
        log::error!("failed to initialize panel: {error}");
        error.to_string()
    })
}

#[tauri::command]
fn hide_panel(app_handle: tauri::AppHandle) {
    panel::hide_panel(&app_handle);
}

#[tauri::command]
fn reposition_panel(app_handle: tauri::AppHandle) {
    panel::reposition_visible_panel(&app_handle);
}

#[tauri::command]
fn open_devtools(#[allow(unused)] app_handle: tauri::AppHandle) {
    #[cfg(debug_assertions)]
    {
        use tauri::Manager;
        if let Some(window) = app_handle.get_webview_window("main") {
            window.open_devtools();
        }
    }
}

#[tauri::command]
async fn start_probe_batch(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    batch_id: Option<String>,
    plugin_ids: Option<Vec<String>>,
    authorize_cursor_desktop: Option<bool>,
    manual_antigravity: Option<bool>,
) -> Result<ProbeBatchStarted, String> {
    manual_usage::validate_batch(plugin_ids.as_deref(), manual_antigravity == Some(true))?;
    let authorize_cursor_desktop = authorize_cursor_desktop.unwrap_or(false);
    if authorize_cursor_desktop
        && !matches!(plugin_ids.as_deref(), Some([id]) if id == "cursor")
    {
        return Err("钥匙串授权仅适用于 Cursor 桌面连接。".into());
    }
    let batch_id = batch_id
        .and_then(|id| {
            let trimmed = id.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        })
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let (plugins, app_data_dir, app_version, latest_probe_batches) = {
        let locked = state.lock().map_err(|e| e.to_string())?;
        (
            locked.plugins.clone(),
            locked.app_data_dir.clone(),
            locked.app_version.clone(),
            Arc::clone(&locked.latest_probe_batches),
        )
    };

    let selected_plugins: Vec<_> = match plugin_ids {
        Some(ids) => {
            let mut by_id: HashMap<String, plugin_engine::manifest::LoadedPlugin> = plugins
                .into_iter()
                .map(|plugin| (plugin.manifest.id.clone(), plugin))
                .collect();
            let mut seen = HashSet::new();
            ids.into_iter()
                .filter_map(|id| {
                    if !seen.insert(id.clone()) {
                        return None;
                    }
                    by_id.remove(&id)
                })
                .collect()
        }
        None => plugins.into_iter()
            .filter(|plugin| plugin.manifest.id != manual_usage::ANTIGRAVITY)
            .collect(),
    };

    let response_plugin_ids: Vec<String> = selected_plugins
        .iter()
        .map(|plugin| plugin.manifest.id.clone())
        .collect();

    log::info!(
        "probe batch {} starting: {:?}",
        batch_id,
        response_plugin_ids
    );
    latest_probe_batches.begin_batch(&batch_id, &response_plugin_ids);

    if selected_plugins.is_empty() {
        if let Err(error) = app_handle.emit(
            "probe:batch-complete",
            ProbeBatchComplete {
                batch_id: batch_id.clone(),
            },
        ) {
            log::error!(
                "probe batch {} completion event failed: {}",
                batch_id,
                error
            );
        }
        return Ok(ProbeBatchStarted {
            batch_id,
            plugin_ids: response_plugin_ids,
        });
    }

    let selected_count = selected_plugins.len();
    let worker_count = probe_worker_count(selected_count);
    if worker_count < selected_count {
        log::info!(
            "probe batch {} using {} workers for {} plugins",
            batch_id,
            worker_count,
            selected_count
        );
    }

    let remaining = Arc::new(AtomicUsize::new(selected_count));
    let probe_queue = Arc::new(Mutex::new(
        selected_plugins.into_iter().collect::<VecDeque<_>>(),
    ));

    for _ in 0..worker_count {
        let handle = app_handle.clone();
        let completion_handle = app_handle.clone();
        let bid = batch_id.clone();
        let completion_bid = batch_id.clone();
        let data_dir = app_data_dir.clone();
        let version = app_version.clone();
        let counter = Arc::clone(&remaining);
        let queue = Arc::clone(&probe_queue);
        let latest_batches = Arc::clone(&latest_probe_batches);

        tauri::async_runtime::spawn_blocking(move || {
            loop {
                let plugin = {
                    let mut queue = queue
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    queue.pop_front()
                };

                let Some(plugin) = plugin else {
                    break;
                };

                let plugin_id = plugin.manifest.id.clone();
                let probe_started_at = time::OffsetDateTime::now_utc();
                let account_aware = plugin
                    .manifest
                    .account_support
                    .as_ref()
                    .is_some_and(|support| support.local_discovery);
                // "Allow Once" covers discovery, probing and publication revalidation.
                // Read before starting any QuickJS or HTTP deadlines.
                let mut desktop_authorization = None;
                let mut desktop_account_changed = false;
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    if plugin_id == "ollama" {
                        let deadline =
                            std::time::Instant::now() + std::time::Duration::from_secs(60);
                        let (output, generation) = ollama_accounts::run_gui_probe_before(
                            &plugin,
                            &data_dir,
                            &version,
                            deadline,
                            || {
                                if let Err(error) = handle.emit("ollama-accounts-changed", ()) {
                                    log::error!("Ollama quota view update event failed: {error}");
                                }
                            },
                        );
                        return PendingProbe::Ollama {
                            output,
                            deadline,
                            generation,
                        };
                    }
                    if configured_providers::supports(&plugin_id) {
                        return PendingProbe::Configured(configured_providers::Probe::run(&plugin, &data_dir, &version));
                    }
                    if !account_aware {
                        return PendingProbe::Unscoped {
                            output: plugin_engine::runtime::run_probe(&plugin, &data_dir, &version),
                            started_at: probe_started_at,
                        };
                    }
                    let accounts = handle.state::<Arc<provider_accounts::ProviderAccounts>>();
                    let operation = if authorize_cursor_desktop {
                        match plugin_engine::cursor_credentials::authorize_desktop() {
                            Ok(grant) => desktop_authorization = Some(grant),
                            Err(message) => return PendingProbe::Unscoped {
                                output: plugin_engine::runtime::provider_account_probe_error(
                                    &plugin, message,
                                ),
                                started_at: probe_started_at,
                            },
                        }
                        provider_accounts::ProviderOperation::RefreshCursorDesktop
                    } else {
                        provider_accounts::ProviderOperation::RefreshActive
                    };
                    let receipt = if authorize_cursor_desktop {
                        // A system prompt can stay open while a new refresh starts.
                        // Reconcile the desktop selection only while this batch still owns it.
                        let Some(receipt) = latest_batches.commit_if_latest(&bid, &plugin_id, || {
                            let previous_account = accounts.view(&plugin_id).ok()
                                .and_then(|view| view.active_account_id);
                            let receipt = accounts.perform(&plugin_id, operation);
                            desktop_account_changed = receipt.status != provider_accounts::OperationStatus::Failed
                                && receipt.view.active_account_id != previous_account;
                            if desktop_account_changed
                                && let Err(error) = handle.emit(
                                    "provider:connection-committed",
                                    ProbeAccountSwitched { batch_id: &bid, provider_id: &plugin_id },
                                )
                            {
                                log::error!("Cursor desktop quota invalidation event failed: {error}");
                            }
                            receipt
                        }) else {
                            return PendingProbe::Unscoped {
                                output: plugin_engine::runtime::provider_account_probe_error(
                                    &plugin, "Cursor 桌面刷新已被新的检查取代。",
                                ),
                                started_at: probe_started_at,
                            };
                        };
                        receipt
                    } else {
                        accounts.perform(&plugin_id, operation)
                    };
                    if let Some(event) = accounts.changed_event(&plugin_id, &receipt) {
                        if let Err(error) = handle.emit("provider-account-view-changed", event) {
                            log::error!(
                                "provider account revision event failed: provider={}, operation_id={}, error={}",
                                plugin_id,
                                receipt.operation_id,
                                error
                            );
                        }
                    }
                    if receipt.status == provider_accounts::OperationStatus::Failed {
                        let message = if authorize_cursor_desktop {
                            "无法连接 Cursor 桌面账号。请确认已在 Cursor 桌面版登录，然后重试。"
                        } else {
                            receipt.error.as_ref()
                                .map(|error| error.message.as_str())
                                .unwrap_or("Account refresh failed. Try again.")
                        };
                        return PendingProbe::Unscoped {
                            output: plugin_engine::runtime::provider_account_probe_error(
                                &plugin, message,
                            ),
                            started_at: probe_started_at,
                        };
                    }
                    if let Err(error) = sync_active_account_projection(&accounts, &plugin_id) {
                        log::error!(
                            "provider account projection sync failed: provider={}, operation_id={}, error={}",
                            plugin_id,
                            receipt.operation_id,
                            plugin_engine::host_api::redact_log_message(&error)
                        );
                    }
                    let probe = if authorize_cursor_desktop {
                        accounts.prepare_cursor_desktop_probe()
                    } else {
                        accounts.prepare_active_probe(&plugin_id)
                    };
                    match probe {
                        Ok(probe) => PendingProbe::Account(probe),
                        Err(message) => PendingProbe::Unscoped {
                            output: plugin_engine::runtime::provider_account_probe_error(
                                &plugin, &message,
                            ),
                            started_at: probe_started_at,
                        },
                    }
                }));

                let committed =
                    latest_batches.commit_if_latest(&bid, &plugin_id, || match result {
                        Ok(PendingProbe::Configured(probe)) => {
                            if let Err(error) = probe.publish(|output, started_at| {
                                publish_probe_output(&handle, &bid, &plugin_id, output.clone(), started_at); Ok(())
                            }) {
                                log::warn!("Configured provider publication rejected: provider={plugin_id}");
                                publish_probe_output_with_invalidation(&handle, &bid, &plugin_id,
                                    plugin_engine::runtime::provider_account_probe_error(&plugin, &error), probe_started_at, true);
                            }
                        }
                        Ok(PendingProbe::Unscoped { output, started_at }) => {
                            publish_probe_output_with_invalidation(
                                &handle, &bid, &plugin_id, output, started_at, desktop_account_changed,
                            );
                        }
                        Ok(PendingProbe::Ollama {
                            output,
                            deadline,
                            generation,
                        }) => {
                            let published = ollama_accounts::with_projection_guard_before(
                                &plugin,
                                generation.as_deref(),
                                deadline,
                                || emit_ollama_probe_output(&handle, &bid, output, false),
                            );
                            if let Err(error) = published {
                                log::warn!(
                                    "Ollama primary probe publication rejected: {}",
                                    plugin_engine::host_api::redact_log_message(&error)
                                );
                                emit_ollama_probe_output(
                                    &handle,
                                    &bid,
                                    plugin_engine::runtime::provider_account_probe_error(
                                        &plugin,
                                        "Ollama Cloud connection changed. Refresh usage.",
                                    ),
                                    true,
                                );
                            }
                            if let Err(error) = handle.emit("ollama-accounts-changed", ()) {
                                log::error!("Ollama quota view update event failed: {error}");
                            }
                        }
                        Ok(PendingProbe::Account(probe)) => {
                            let accounts =
                                handle.state::<Arc<provider_accounts::ProviderAccounts>>();
                            match accounts.publish_active_probe(
                                probe,
                                |output, started_at| {
                                    publish_probe_output_with_invalidation(
                                        &handle,
                                        &bid,
                                        &plugin_id,
                                        output.clone(),
                                        started_at,
                                        desktop_account_changed,
                                    );
                                },
                            ) {
                                Ok(_) if matches!(plugin_id.as_str(), "claude" | "cursor") => {
                                    if let Err(error) = handle.emit(
                                        "provider-account-view-changed",
                                        accounts.view_changed_event(&plugin_id),
                                    ) {
                                        log::error!(
                                            "provider account probe event failed: provider={plugin_id}, error={error}"
                                        );
                                    }
                                }
                                Ok(_) => {}
                                Err(message) => {
                                    let redacted =
                                        plugin_engine::host_api::redact_log_message(&message);
                                    log::warn!(
                                        "provider account probe publication rejected: provider={}, reason={}",
                                        plugin_id,
                                        redacted
                                    );
                                    publish_probe_output_with_invalidation(
                                        &handle,
                                        &bid,
                                        &plugin_id,
                                        plugin_engine::runtime::provider_account_probe_error(
                                            &plugin,
                                            &redacted,
                                        ),
                                        probe_started_at,
                                        desktop_account_changed,
                                    );
                                }
                            }
                        }
                        Err(_) => {
                            log::error!("probe {} panicked", plugin_id);
                            let invalidate_cached_data = if desktop_account_changed {
                                Some(true)
                            } else {
                                panic_probe_invalidates_cached_data(&plugin_id)
                            };
                            let output = plugin_engine::runtime::panic_probe_output(&plugin);
                            local_http_api::record_probe_error(
                                &plugin_id,
                                "The plugin crashed during refresh.",
                            );
                            if let Err(error) = handle.emit(
                                "probe:result",
                                ProbeResult {
                                    batch_id: bid.clone(),
                                    output,
                                    invalidate_cached_data,
                                },
                            ) {
                                log::error!(
                                    "probe {} result event for batch {} failed: {}",
                                    plugin_id,
                                    bid,
                                    error
                                );
                            }
                        }
                    });
                drop(desktop_authorization);
                if committed.is_none() {
                    log::debug!(
                        "probe {} result from superseded batch {} ignored",
                        plugin_id,
                        bid
                    );
                }

                if counter.fetch_sub(1, Ordering::SeqCst) == 1 {
                    log::info!("probe batch {} complete", completion_bid);
                    if let Err(error) = completion_handle.emit(
                        "probe:batch-complete",
                        ProbeBatchComplete {
                            batch_id: completion_bid.clone(),
                        },
                    ) {
                        log::error!(
                            "probe batch {} completion event failed: {}",
                            completion_bid,
                            error
                        );
                    }
                }
            }
        });
    }

    Ok(ProbeBatchStarted {
        batch_id,
        plugin_ids: response_plugin_ids,
    })
}

fn plugin_config_fields(
    state: tauri::State<'_, Mutex<AppState>>,
    plugin_id: &str,
) -> Result<Vec<plugin_engine::manifest::PluginConfigField>, String> {
    let locked = state.lock().map_err(|e| e.to_string())?;
    let plugin = locked
        .plugins
        .iter()
        .find(|plugin| plugin.manifest.id == plugin_id)
        .ok_or_else(|| format!("Unknown plugin '{plugin_id}'"))?;
    Ok(plugin
        .manifest
        .config
        .as_ref()
        .map(|config| config.fields.clone())
        .unwrap_or_default())
}

/// Exports validated field metadata, including requirements and source/visibility rules, to IPC.
fn plugin_config_dto(config: &plugin_engine::manifest::PluginConfig) -> PluginConfigDto {
    PluginConfigDto {
        fields: config
            .fields
            .iter()
            .map(|field| ConfigFieldDto {
                id: field.id.clone(),
                field_type: match field.field_type {
                    plugin_engine::manifest::PluginConfigFieldType::Secret => "secret",
                    plugin_engine::manifest::PluginConfigFieldType::Text => "text",
                    plugin_engine::manifest::PluginConfigFieldType::Select => "select",
                    plugin_engine::manifest::PluginConfigFieldType::Toggle => "toggle",
                }
                .to_string(),
                label: field.label.clone(),
                placeholder: field.placeholder.clone(),
                help: field.help.clone(),
                options: field
                    .options
                    .iter()
                    .map(|option| ConfigOptionDto {
                        value: option.value.clone(),
                        label: option.label.clone(),
                    })
                    .collect(),
                default: field.default.clone(),
                default_source: field.default_source,
                required: field.required,
                visible_when: field.visible_when.clone(),
                environment_variables: field.environment_variables.clone(),
                auto_value: field.auto_value.clone(),
            })
            .collect(),
    }
}

#[tauri::command]
/// Returns stored and environment configuration without raw secrets, resolving shells off-thread.
async fn get_provider_config(
    plugin_id: String,
    state: tauri::State<'_, Mutex<AppState>>,
) -> Result<provider_config::ProviderConfigView, String> {
    let fields = plugin_config_fields(state, &plugin_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        provider_config_sources::view_for_plugin(&plugin_id, &fields)
    })
    .await
    .map_err(|error| {
        log::error!("Provider configuration source task failed: {error}");
        "无法读取连接配置，请重试。".to_string()
    })?
}

#[tauri::command]
fn detect_local_provider_credentials(
    plugin_ids: Vec<String>,
    state: tauri::State<'_, Mutex<AppState>>,
) -> provider_detection::DetectionResult {
    let plugins = {
        let locked = state.lock().expect("plugin state poisoned");
        locked.plugins.clone()
    };
    provider_detection::detect(&plugins, &plugin_ids)
}

#[tauri::command]
async fn save_provider_config(
    plugin_id: String,
    values: HashMap<String, serde_json::Value>,
    expected_revision: Option<String>,
    state: tauri::State<'_, Mutex<AppState>>,
) -> Result<(), String> {
    let batches = Arc::clone(&state.lock().map_err(|_| "应用状态暂不可用。")?.latest_probe_batches);
    if plugin_id == "opencode-go" {
        let key = values.get("apiKey").and_then(serde_json::Value::as_str).unwrap_or("").trim().to_owned();
        // An empty draft means recheck the existing source. Removal uses delete_provider_config_field.
        if key.is_empty() {
            return Ok(());
        }
        let (plugin, dir, version) = {
            let locked = state.lock().map_err(|_| "应用状态暂不可用。")?;
            let plugin = locked.plugins.iter().find(|p| p.manifest.id == plugin_id)
                .ok_or("OpenCode Go 暂不可用。")?;
            (plugin.clone(), locked.app_data_dir.clone(), locked.app_version.clone())
        };
        return tauri::async_runtime::spawn_blocking(move || {
            configured_providers::save_go_key(
                &plugin, &dir, &version, &key, &batches,
                expected_revision.as_deref().ok_or(provider_config::CONFIG_CHANGED)?,
            )
        }).await.map_err(|_| {
            log::error!("OpenCode Go verification worker failed");
            "无法检查 OpenCode Go 连接。".to_string()
        })?;
    }
    let fields = plugin_config_fields(state, &plugin_id)?;
    if fields.is_empty() && !values.is_empty() {
        return Err(format!("Plugin '{plugin_id}' has no configurable fields"));
    }
    if configured_providers::supports(&plugin_id) {
        return configured_providers::apply_config_change(
            &batches,
            &plugin_id,
            &fields,
            configured_providers::ConfigChange::Save(values),
            expected_revision.as_deref().ok_or(provider_config::CONFIG_CHANGED)?,
        );
    }
    if plugin_id == "ollama" {
        provider_config::apply_config_change(
            &plugin_id,
            &fields,
            provider_config::ConfigChange::Save(values),
            expected_revision.as_deref().ok_or(provider_config::CONFIG_CHANGED)?,
        )
    } else {
        provider_config::save_plugin_values(&plugin_id, &fields, values)
    }
}

#[tauri::command]
fn delete_provider_config_field(
    plugin_id: String,
    field_id: String,
    expected_revision: Option<String>,
    state: tauri::State<'_, Mutex<AppState>>,
) -> Result<(), String> {
    let batches = Arc::clone(&state.lock().map_err(|_| "应用状态暂不可用。")?.latest_probe_batches);
    let fields = plugin_config_fields(state, &plugin_id)?;
    if configured_providers::supports(&plugin_id) {
        return configured_providers::apply_config_change(
            &batches,
            &plugin_id,
            &fields,
            configured_providers::ConfigChange::Delete(&field_id),
            expected_revision.as_deref().ok_or(provider_config::CONFIG_CHANGED)?,
        );
    }
    if plugin_id == "ollama" {
        provider_config::apply_config_change(
            &plugin_id,
            &fields,
            provider_config::ConfigChange::Delete(&field_id),
            expected_revision.as_deref().ok_or(provider_config::CONFIG_CHANGED)?,
        )
    } else {
        provider_config::delete_plugin_field(&plugin_id, &fields, &field_id)
    }
}

#[tauri::command]
fn get_log_path(app_handle: tauri::AppHandle) -> Result<String, String> {
    log_path::for_app(&app_handle).map(|path| path.to_string_lossy().to_string())
}

#[tauri::command]
fn get_local_http_api_status() -> local_http_api::LocalHttpApiServiceStatus {
    local_http_api::get_status()
}

#[tauri::command]
fn get_provider_account_view(
    provider_id: String,
    accounts: tauri::State<'_, Arc<provider_accounts::ProviderAccounts>>,
) -> Result<provider_accounts::ProviderAccountView, String> {
    accounts.view(&provider_id)
}

#[tauri::command]
/// Performs an account operation and publishes committed selection changes even if cleanup fails.
fn perform_provider_account_operation(
    app_handle: tauri::AppHandle,
    provider_id: String,
    operation: provider_accounts::ProviderOperation,
    accounts: tauri::State<'_, Arc<provider_accounts::ProviderAccounts>>,
) -> provider_accounts::ProviderOperationReceipt {
    let removed_account_id = match &operation {
        provider_accounts::ProviderOperation::RemoveAccount { account_id } => {
            Some(account_id.clone())
        }
        _ => None,
    };
    let receipt = accounts.perform(&provider_id, operation);
    // Cache cleanup can fail after the removal is already committed. Publish the
    // changed account selection even while the receipt asks the user to retry cleanup.
    let committed_removal = removed_account_id
        .as_deref()
        .is_some_and(|account_id| accounts.removal_committed(&provider_id, account_id));
    if receipt.status != provider_accounts::OperationStatus::Failed || committed_removal {
        if let Err(error) = sync_active_account_projection(&accounts, &provider_id) {
            let redacted = plugin_engine::host_api::redact_log_message(&error);
            log::error!(
                "provider account projection sync failed: provider={}, operation_id={}, error={}",
                provider_id,
                receipt.operation_id,
                redacted
            );
            local_http_api::record_probe_error(&provider_id, redacted);
        }
    }
    let event = if committed_removal {
        Some(accounts.view_changed_event(&provider_id))
    } else {
        accounts.changed_event(&provider_id, &receipt)
    };
    if let Some(event) = event {
        if let Err(error) = app_handle.emit("provider-account-view-changed", event) {
            log::error!(
                "provider account revision event failed: provider={}, operation_id={}, error={}",
                provider_id,
                receipt.operation_id,
                error
            );
        }
    }
    receipt
}

#[tauri::command]
async fn list_browser_profiles(
    browser: browser_sessions::Browser,
    discovery: tauri::State<'_, BrowserDiscoveryState>,
) -> Result<browser_sessions::ListProfilesResponse, browser_sessions::BrowserSessionError> {
    let broker = Arc::clone(&discovery.broker);
    tokio::task::spawn_blocking(move || broker.list_profiles(browser))
        .await
        .map_err(|_| browser_sessions::BrowserSessionError::worker_failed())?
}

#[tauri::command]
async fn discover_browser_accounts(
    request_id: String,
    provider_id: String,
    browser: browser_sessions::Browser,
    profile_key: Option<String>,
    discovery: tauri::State<'_, BrowserDiscoveryState>,
    accounts: tauri::State<'_, Arc<provider_accounts::ProviderAccounts>>,
) -> Result<browser_sessions::AllProfilesDiscovery, browser_sessions::BrowserSessionError> {
    let provider = match provider_id.as_str() {
        "cursor" => browser_sessions::CookieProvider::Cursor,
        "claude" => browser_sessions::CookieProvider::Claude,
        _ => return Err(browser_sessions::BrowserSessionError::unsupported_provider()),
    };
    let cancellation = discovery.begin(&request_id)?;
    let broker = Arc::clone(&discovery.broker);
    let accounts = Arc::clone(accounts.inner());
    let result = tokio::task::spawn_blocking(move || match (provider, profile_key) {
        (browser_sessions::CookieProvider::Cursor, Some(profile_key)) => {
            Ok(browser_sessions::AllProfilesDiscovery {
                browser,
                provider,
                profiles: vec![broker.discover_specific(
                    browser,
                    &profile_key,
                    provider,
                    &cancellation,
                )],
                partial: false,
            })
        }
        (browser_sessions::CookieProvider::Cursor, None) => {
            broker.discover_all(browser, provider, &cancellation)
        }
        (browser_sessions::CookieProvider::Claude, Some(profile_key)) => accounts
            .discover_claude_browser_profile(browser, &profile_key, &cancellation)
            .map(|discovery| browser_sessions::AllProfilesDiscovery {
                browser,
                provider,
                profiles: vec![discovery.profile],
                partial: false,
            })
            .map_err(|reason| {
                log::warn!(
                    "Claude browser profile discovery rejected: reason={}",
                    plugin_engine::host_api::redact_log_message(&reason)
                );
                browser_sessions::BrowserSessionError::provider_validation_failed()
            }),
        (browser_sessions::CookieProvider::Claude, None) => {
            Err(browser_sessions::BrowserSessionError::invalid_request())
        }
    })
    .await
    .map_err(|_| browser_sessions::BrowserSessionError::worker_failed());
    discovery.finish(&request_id);
    match result {
        Ok(result) => result,
        Err(error) => {
            log::error!("browser discovery worker failed: request_id={}", request_id);
            Err(error)
        }
    }
}

#[tauri::command]
fn cancel_browser_discovery(
    request_id: String,
    discovery: tauri::State<'_, BrowserDiscoveryState>,
) -> bool {
    discovery.cancel(&request_id)
}

#[tauri::command]
fn get_cursor_history_snapshot(
    provider_id: String,
    account_id: String,
    history: tauri::State<'_, CursorHistoryState>,
) -> Result<Option<cursor_history::CompleteHistory>, CursorHistoryErrorView> {
    history
        .store
        .load(&provider_id, &account_id)
        .map_err(cursor_history_error)
}

#[tauri::command]
async fn refresh_cursor_history(
    provider_id: String,
    account_id: String,
    time_zone: String,
    history: tauri::State<'_, CursorHistoryState>,
    accounts: tauri::State<'_, Arc<provider_accounts::ProviderAccounts>>,
) -> Result<CursorHistoryRefreshView, CursorHistoryErrorView> {
    let now_ms = i64::try_from(time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000)
        .expect("OffsetDateTime milliseconds fit in i64");
    let service = history
        .service
        .as_ref()
        .ok_or_else(|| CursorHistoryErrorView {
            code: "historyUnavailable".to_string(),
            message: "Cursor model usage is unavailable. Restart the app and try again."
                .to_string(),
            correlation_id: history.unavailable_correlation_id.clone(),
        })?;
    let billing_cycle = accounts
        .cursor_billing_cycle(&account_id, now_ms)
        .map_err(|_| {
            let correlation_id = Uuid::new_v4().to_string();
            log::error!(
                "cursor history billing cycle unavailable: correlation_id={}",
                correlation_id
            );
            CursorHistoryErrorView {
                code: "historyScopeUnavailable".to_string(),
                message:
                    "Cursor model usage could not confirm the selected account period. Try again."
                        .to_string(),
                correlation_id: Some(correlation_id),
            }
        })?;
    let handle = service
        .refresh(cursor_history::HistoryDemand {
            provider_id,
            account_id,
            now_ms,
            billing_cycle,
            time_zone,
        })
        .map_err(cursor_history_error)?;
    let refresh = tokio::task::spawn_blocking(move || handle.wait())
        .await
        .map_err(|_| CursorHistoryErrorView {
            code: "historyWorkerFailed".to_string(),
            message: "Cursor model usage refresh stopped unexpectedly. Try again.".to_string(),
            correlation_id: None,
        })?
        .map_err(cursor_history_error)?;
    Ok(CursorHistoryRefreshView {
        snapshot: refresh.snapshot,
        stale: refresh.stale,
        error: refresh.error.map(cursor_history_error),
    })
}

fn cursor_history_error(error: cursor_history::HistoryError) -> CursorHistoryErrorView {
    use cursor_history::HistoryError;
    let (code, message) = match error {
        HistoryError::AuthenticationUnavailable => (
            "authenticationUnavailable",
            "The selected Cursor account has no usable model-usage session.",
        ),
        HistoryError::IdentityChanged
        | HistoryError::CredentialLeaseChanged
        | HistoryError::CredentialLeaseMismatch
        | HistoryError::ResultScopeChanged => (
            "accountChanged",
            "The selected Cursor account changed during refresh. Try again.",
        ),
        HistoryError::Cancelled => (
            "refreshCancelled",
            "Cursor model usage refresh was cancelled.",
        ),
        HistoryError::StorageRead
        | HistoryError::StorageWrite
        | HistoryError::StorageInvalid
        | HistoryError::InvalidStorageKey
        | HistoryError::IncompleteSnapshot
        | HistoryError::SnapshotAccountMismatch => (
            "historyStorageFailed",
            "Cursor model usage could not be read or saved.",
        ),
        HistoryError::UnsupportedProvider => (
            "unsupportedProvider",
            "Model usage history is available only for Cursor.",
        ),
        HistoryError::SchedulerUnavailable | HistoryError::SchedulerClosed => (
            "historySchedulerUnavailable",
            "Cursor model usage refresh is temporarily unavailable.",
        ),
        HistoryError::Transport(_) => (
            "historyRequestFailed",
            "Cursor model usage could not be refreshed. Try again.",
        ),
        _ => (
            "incompleteHistory",
            "Cursor returned incomplete model usage, so the previous complete result was kept.",
        ),
    };
    CursorHistoryErrorView {
        code: code.to_string(),
        message: message.to_string(),
        correlation_id: None,
    }
}

#[tauri::command]
fn list_plugins(state: tauri::State<'_, Mutex<AppState>>) -> Vec<PluginMeta> {
    let plugins = {
        let locked = state.lock().expect("plugin state poisoned");
        locked.plugins.clone()
    };
    log::debug!("list_plugins: {} plugins", plugins.len());

    plugins
        .into_iter()
        .map(|plugin| {
            // Extract primary candidates: progress lines with primary_order, sorted by order
            let mut candidates: Vec<_> = plugin
                .manifest
                .lines
                .iter()
                .filter(|line| line.line_type == "progress" && line.primary_order.is_some())
                .collect();
            candidates.sort_by_key(|line| line.primary_order.unwrap());
            let primary_candidates: Vec<String> =
                candidates.iter().map(|line| line.label.clone()).collect();

            // The weekly metric is the progress line declared `"period": "weekly"`.
            let weekly_candidate: Option<String> =
                plugin_engine::manifest::weekly_candidate(&plugin.manifest.lines)
                    .map(str::to_string);

            PluginMeta {
                id: plugin.manifest.id,
                name: plugin.manifest.name,
                icon_url: plugin.icon_data_url,
                brand_color: plugin.manifest.brand_color,
                lines: plugin
                    .manifest
                    .lines
                    .iter()
                    .map(|line| ManifestLineDto {
                        line_type: line.line_type.clone(),
                        label: line.label.clone(),
                        scope: line.scope.clone(),
                    })
                    .collect(),
                links: plugin
                    .manifest
                    .links
                    .iter()
                    .map(|link| PluginLinkDto {
                        label: link.label.clone(),
                        url: link.url.clone(),
                    })
                    .collect(),
                status_page: plugin.manifest.status_page.as_ref().map(|status_page| {
                    PluginStatusPageDto {
                        url: status_page.url.clone(),
                    }
                }),
                config: plugin.manifest.config.as_ref().map(plugin_config_dto),
                account_support: plugin.manifest.account_support,
                primary_candidates,
                weekly_candidate,
            }
        })
        .collect()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Starts the desktop runtime, registers IPC handlers, and restores native services and shortcuts.
pub fn run() {
    let runtime = tokio::runtime::Runtime::new().expect("Failed to create Tokio runtime");
    let _guard = runtime.enter();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if is_autostart_launch(&args) {
                log::info!("Ignoring duplicate autostart activation");
                return;
            }
            log::info!("Secondary OpenUsageCN instance requested; showing existing panel");
            panel::show_panel(app);
        }))
        .plugin(tauri_plugin_aptabase::Builder::new("A-US-6435241436").build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_store::Builder::default().build());

    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());

    let builder = builder
        .plugin(
            tauri_plugin_log::Builder::new()
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::LogDir { file_name: None }),
                ])
                .max_file_size(10_000_000) // 10 MB
                .level(log::LevelFilter::Trace) // Allow all levels; runtime filter via tray menu
                .level_for("hyper", log::LevelFilter::Warn)
                .level_for("reqwest", log::LevelFilter::Warn)
                .level_for("tao", log::LevelFilter::Info)
                .level_for("tauri_plugin_updater", log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_process::init());

    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_plugin_global_shortcut::Builder::new().build());

    builder
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .arg("--autostart")
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            init_panel,
            muse_auth::start_muse_login,
            muse_auth::poll_muse_login,
            muse_auth::cancel_muse_login,
            hide_panel,
            reposition_panel,
            open_devtools,
            start_probe_batch,
            manual_usage::get_antigravity_snapshot,
            list_plugins,
            get_provider_config,
            detect_local_provider_credentials,
            save_provider_config,
            delete_provider_config_field,
            get_log_path,
            get_local_http_api_status,
            get_provider_account_view,
            perform_provider_account_operation,
            list_browser_profiles,
            discover_browser_accounts,
            cancel_browser_discovery,
            get_cursor_history_snapshot,
            cursor_history::commands::export_cursor_history_csv,
            refresh_cursor_history,
            local_history::refresh_local_history,
            provider_reports::refresh_provider_reports,
            provider_reports::cancel_provider_reports,
            ollama_accounts::commands::get_ollama_accounts,
            ollama_accounts::commands::verify_ollama_key,
            ollama_accounts::commands::save_ollama_key,
            ollama_accounts::commands::perform_ollama_account_operation,
            ollama_accounts::commands::check_ollama_legacy_connection,
            platform_capabilities::get_platform_capabilities,
            windows_autostart::repair_windows_autostart_command,
            provider_status::get_provider_status,
            cli_installer::get_cli_install_status,
            cli_installer::set_cli_installed,
            notifications::get_notification_permission,
            notifications::request_notification_permission,
            notifications::post_pace_notification,
            notifications::open_notification_settings,
            global_shortcut::update_global_shortcut,
            global_shortcut::get_global_shortcut_status,
            global_shortcut::set_global_shortcut_recording
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            #[cfg(target_os = "macos")]
            {
                app_nap::disable_app_nap();
                webkit_config::disable_webview_suspension(app.handle());
                notifications::register_delegate(app.handle().clone());
            }

            use tauri::Manager;

            let version = app.package_info().version.to_string();
            log::info!("OpenUsageCN v{} starting", version);

            #[cfg(not(target_os = "macos"))]
            panel::init(app.handle())?;

            let app_data_dir =
                app_paths::sensitive_data_dir(app.handle()).expect("no sensitive app data dir");
            let settings_data_dir = app.path().app_data_dir().expect("no settings app data dir");
            #[cfg(target_os = "windows")]
            {
                provider_config::initialize_path(app_data_dir.join("providers.json"));
                config::initialize_path(app_data_dir.join("config.json"));
            }

            // Load config early (lazy init via OnceLock, zero-cost after)
            let _proxy = config::get_resolved_proxy();

            track_daily_active_if_needed(app.handle());
            #[cfg(desktop)]
            spawn_daily_active_rollover_tracker(app.handle().clone());

            let resource_dir = app.path().resource_dir().expect("no resource dir");
            let app_data_dir_tail = app_data_dir
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("unknown");
            let redacted_app_data_dir =
                plugin_engine::host_api::redact_log_message(&app_data_dir.display().to_string());
            log::debug!(
                "app_data_dir: tail={}, path={}",
                app_data_dir_tail,
                redacted_app_data_dir
            );

            let (_, plugins) = plugin_engine::initialize_plugins(&app_data_dir, &resource_dir);
            let plugins = plugin_engine::plugins_for_current_platform(plugins);
            let known_plugin_ids: Vec<String> =
                plugins.iter().map(|p| p.manifest.id.clone()).collect();
            let limit_catalog = local_http_api::limits::catalog_from_plugins(&plugins);
            let ollama_plugin = plugins
                .iter()
                .find(|plugin| plugin.manifest.id == "ollama")
                .cloned();
            provider_config::register_existing_secrets(&plugins);
            let provider_accounts = Arc::new(
                provider_accounts::ProviderAccounts::open(&app_data_dir).unwrap_or_else(|error| {
                    provider_accounts::ProviderAccounts::unavailable(&error)
                }),
            );
            let browser_broker = Arc::new(browser_sessions::BrowserSessionBroker::new());
            provider_accounts.set_browser_broker(Arc::clone(&browser_broker));
            for plugin in plugins.iter().filter(|plugin| {
                plugin
                    .manifest
                    .account_support
                    .as_ref()
                    .is_some_and(|support| support.local_discovery)
            }) {
                provider_accounts.register_adapter(
                    &plugin.manifest.id,
                    Box::new(provider_accounts::QuickJsAccountAdapter::new(
                        plugin.clone(),
                        app_data_dir.clone(),
                        version.clone(),
                    )),
                );
            }
            let history_credentials: Arc<dyn cursor_history::CredentialLeasePort> =
                Arc::clone(&provider_accounts) as Arc<dyn cursor_history::CredentialLeasePort>;
            app.manage(CursorHistoryState::new(&app_data_dir, history_credentials));
            app.manage(BrowserDiscoveryState::new(browser_broker));
            app.manage(provider_reports::ProviderReportsState::default());
            app.manage(provider_accounts);
            app.manage(Mutex::new(AppState {
                plugins,
                app_data_dir: app_data_dir.clone(),
                app_version: app.package_info().version.to_string(),
                latest_probe_batches: Arc::new(probe_batches::LatestProbeBatches::default()),
            }));

            local_http_api::init_with_catalog(
                &app_data_dir,
                &settings_data_dir,
                known_plugin_ids,
                limit_catalog,
                version.clone(),
            );
            sync_ollama_startup_projection(ollama_plugin.as_ref());
            local_http_api::start_server();

            tray::create(app.handle())?;

            #[cfg(target_os = "windows")]
            if !is_autostart_launch(&std::env::args().collect::<Vec<_>>()) {
                panel::show_panel(app.handle());
            }

            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;

            #[cfg(target_os = "macos")]
            global_shortcut::initialize(app.handle());

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_, event| match event {
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
                if let Err(error) = local_http_api::flush_cache() {
                    log::error!("failed to flush usage cache during shutdown: {error}");
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::{
        DAILY_ACTIVE_TRACKED_DAY_KEY, MAX_CONCURRENT_PROBES, PluginMeta, is_autostart_launch,
        plugin_config_dto, probe_worker_count, seconds_until_next_utc_day,
        should_track_daily_active,
    };
    use crate::plugin_engine::manifest::{
        PluginAccountSupport, PluginConfig, PluginConfigField, PluginConfigFieldType,
        PluginConfigOption,
    };
    use serde_json::json;
    use time::{Date, Month, PrimitiveDateTime, Time};

    #[test]
    fn should_track_when_no_previous_day() {
        assert!(should_track_daily_active(None, "2026-02-12"));
    }

    #[test]
    fn should_not_track_when_same_day() {
        assert!(!should_track_daily_active(Some("2026-02-12"), "2026-02-12"));
    }

    #[test]
    fn should_track_when_day_changes() {
        assert!(should_track_daily_active(Some("2026-02-11"), "2026-02-12"));
    }

    #[test]
    fn daily_active_key_is_not_version_scoped() {
        assert_eq!(DAILY_ACTIVE_TRACKED_DAY_KEY, "analytics.daily_active_day");
        assert!(!DAILY_ACTIVE_TRACKED_DAY_KEY.contains("0.6.2"));
        assert!(!DAILY_ACTIVE_TRACKED_DAY_KEY.contains("0.6.3"));
    }

    #[test]
    fn rollover_sleep_waits_for_next_utc_day_boundary() {
        let now = PrimitiveDateTime::new(
            Date::from_calendar_date(2026, Month::February, 12).unwrap(),
            Time::from_hms(23, 59, 50).unwrap(),
        )
        .assume_utc();

        assert_eq!(seconds_until_next_utc_day(now), 10);
    }

    #[test]
    fn probe_worker_count_is_bounded() {
        assert_eq!(probe_worker_count(0), 0);
        assert_eq!(probe_worker_count(1), 1);
        assert_eq!(
            probe_worker_count(MAX_CONCURRENT_PROBES),
            MAX_CONCURRENT_PROBES
        );
        assert_eq!(
            probe_worker_count(MAX_CONCURRENT_PROBES + 1),
            MAX_CONCURRENT_PROBES
        );
    }

    #[test]
    fn recognizes_only_explicit_autostart_argument() {
        assert!(is_autostart_launch(&[
            "openusagecn".into(),
            "--autostart".into()
        ]));
        assert!(!is_autostart_launch(&[
            "openusagecn".into(),
            "--autostart-debug".into()
        ]));
    }

    #[test]
    fn plugin_config_dto_includes_field_declarations() {
        let dto = plugin_config_dto(&PluginConfig {
            fields: vec![PluginConfigField {
                id: "region".to_string(),
                field_type: PluginConfigFieldType::Select,
                label: "Region".to_string(),
                placeholder: Some("Choose Region".to_string()),
                help: Some("Select an API region".to_string()),
                options: vec![PluginConfigOption {
                    value: "cn".to_string(),
                    label: "China".to_string(),
                }],
                default: Some(json!("cn")),
                default_source: true,
                required: false,
                visible_when: None,
                environment_variables: Vec::new(),
                auto_value: None,
            }],
        });

        assert_eq!(dto.fields.len(), 1);
        assert_eq!(dto.fields[0].id, "region");
        assert_eq!(dto.fields[0].field_type, "select");
        assert_eq!(dto.fields[0].label, "Region");
        assert_eq!(dto.fields[0].placeholder.as_deref(), Some("Choose Region"));
        assert_eq!(dto.fields[0].help.as_deref(), Some("Select an API region"));
        assert_eq!(dto.fields[0].options[0].value, "cn");
        assert_eq!(dto.fields[0].default, Some(json!("cn")));
        assert!(dto.fields[0].default_source);
        assert!(!dto.fields[0].required);
    }

    #[test]
    fn plugin_config_dto_preserves_required_credentials() {
        let config: PluginConfig = serde_json::from_value(json!({
            "fields": [{ "id": "apiKey", "type": "secret", "label": "API Key", "required": true }]
        }))
        .unwrap();
        let dto = plugin_config_dto(&config);
        assert!(dto.fields[0].required);
        assert_eq!(
            serde_json::to_value(dto).unwrap()["fields"][0]["required"],
            true
        );
    }

    #[test]
    fn plugin_meta_serializes_account_support_in_camel_case() {
        let meta = PluginMeta {
            id: "cursor".to_string(),
            name: "Cursor".to_string(),
            icon_url: "data:image/svg+xml;base64,...".to_string(),
            brand_color: None,
            lines: Vec::new(),
            links: Vec::new(),
            status_page: None,
            config: None,
            account_support: Some(PluginAccountSupport {
                local_discovery: true,
                browser_binding: false,
                model_history: true,
            }),
            primary_candidates: Vec::new(),
            weekly_candidate: None,
        };

        let value = serde_json::to_value(meta).expect("PluginMeta should serialize");
        assert_eq!(
            value.get("accountSupport"),
            Some(&json!({
                "localDiscovery": true,
                "browserBinding": false,
                "modelHistory": true
            }))
        );
    }

    #[test]
    fn plugin_meta_omits_account_support_for_legacy_manifests() {
        let meta = PluginMeta {
            id: "legacy".to_string(),
            name: "Legacy".to_string(),
            icon_url: "data:image/svg+xml;base64,...".to_string(),
            brand_color: None,
            lines: Vec::new(),
            links: Vec::new(),
            status_page: None,
            config: None,
            account_support: None,
            primary_candidates: Vec::new(),
            weekly_candidate: None,
        };

        let value = serde_json::to_value(meta).expect("PluginMeta should serialize");
        assert!(value.get("accountSupport").is_none());
    }
}
