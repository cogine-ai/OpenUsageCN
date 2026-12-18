//! A probe may ask the installed Antigravity CLI for its own quota once.
use super::host_api::ProbeDeadline;
use crate::bounded_process;
use rquickjs::{Ctx, Function, Object};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const MAX_OUTPUT_BYTES: usize = 256 * 1024;
const MAX_DURATION: Duration = Duration::from_secs(15);

pub(super) fn inject<'js>(
    ctx: &Ctx<'js>,
    host: &Object<'js>,
    deadline: ProbeDeadline,
) -> rquickjs::Result<()> {
    inject_with(ctx, host, deadline, installed_cli)
}

fn inject_with<'js>(
    ctx: &Ctx<'js>,
    host: &Object<'js>,
    deadline: ProbeDeadline,
    locate: impl Fn() -> Option<PathBuf> + 'static,
) -> rquickjs::Result<()> {
    let api = Object::new(ctx.clone())?;
    let response = OnceLock::new();
    api.set(
        "usage",
        Function::new(ctx.clone(), move || {
            response
                .get_or_init(|| {
                    usage(deadline, &locate).unwrap_or_else(|code| {
                        log::warn!("[plugin:antigravity-cli] usage unavailable ({code})");
                        serde_json::json!({"error": code}).to_string()
                    })
                })
                .clone()
        })?,
    )?;
    host.set("antigravity", api)
}

#[cfg(unix)]
fn installed_cli() -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let directories = dirs::home_dir()
        .map(|home| home.join(".local/bin"))
        .into_iter()
        .chain([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ])
        .chain(std::env::split_paths(&path));
    find_executable(directories)
}

#[cfg(not(unix))]
fn installed_cli() -> Option<PathBuf> {
    None
}

#[cfg(unix)]
fn find_executable(directories: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    directories
        .into_iter()
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("agy"))
        .find(|path| {
            path.metadata()
                .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        })
}

fn usage(
    probe: ProbeDeadline,
    locate: impl FnOnce() -> Option<PathBuf>,
) -> Result<String, &'static str> {
    let started = Instant::now();
    let deadline = started + probe.clamp_duration(MAX_DURATION).ok_or("timeout")?;
    let cli = locate()
        .filter(|path| path.is_absolute())
        .ok_or("missing")?;
    check_version(&run(&cli, &["--version"], deadline)?)?;
    let raw = run(&cli, &["usage", "--json"], deadline)?;
    let response: serde_json::Value = serde_json::from_str(&raw).map_err(|_| "invalid")?;
    if !response.is_object() {
        return Err("invalid");
    }
    if !response["error"].is_null()
        || response
            .get("status")
            .is_some_and(|status| status != "SUCCESS")
        || response
            .get("code")
            .is_some_and(|code| !code.is_null() && code != 0 && code != "0")
    {
        return Err("failed");
    }
    Ok(raw)
}

fn check_version(output: &str) -> Result<(), &'static str> {
    let text = output.trim();
    let version = text.strip_prefix('v').unwrap_or(text);
    let mut numbers = version.split('.').map(str::parse::<u32>);
    let (Some(Ok(major)), Some(Ok(minor)), Some(Ok(patch)), None) = (
        numbers.next(),
        numbers.next(),
        numbers.next(),
        numbers.next(),
    ) else {
        return Err("invalid");
    };
    if (major, minor, patch) < (1, 5, 22) {
        return Err("outdated");
    }
    Ok(())
}

fn run(cli: &Path, args: &[&str], deadline: Instant) -> Result<String, &'static str> {
    let mut command = Command::new(cli);
    command
        .args(args)
        .current_dir("/")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
    // Keep the CLI's own login and network settings without forwarding other providers' keys.
    for name in [
        "HOME",
        "TMPDIR",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "ALL_PROXY",
        "https_proxy",
        "http_proxy",
        "no_proxy",
        "all_proxy",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    let output =
        bounded_process::run(&mut command, None, deadline, MAX_OUTPUT_BYTES).map_err(|error| {
            match error.kind() {
                ErrorKind::TimedOut => "timeout",
                ErrorKind::InvalidData => "invalid",
                ErrorKind::NotFound => "missing",
                _ => "failed",
            }
        })?;
    if !output.status.success() {
        return Err("failed");
    }
    String::from_utf8(output.stdout).map_err(|_| "invalid")
}

#[cfg(test)]
#[path = "antigravity_tests.rs"]
mod tests;
