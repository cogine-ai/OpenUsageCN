use super::*;
use rquickjs::{Context, Runtime};

#[test]
fn only_the_new_plugin_id_has_the_usage_function() {
    let runtime = Runtime::new().unwrap();
    let directory = tempfile::tempdir().unwrap();
    for (id, expected) in [
        ("antigravity", "undefined"),
        ("codex", "undefined"),
        ("antigravity-cli", "function"),
    ] {
        Context::full(&runtime).unwrap().with(|ctx| {
            crate::plugin_engine::host_api::inject_host_api(
                &ctx,
                id,
                &directory.path().to_owned(),
                "0.0.0",
            )
            .unwrap();
            let value: String = ctx
                .eval("typeof __openusage_ctx.host.antigravity?.usage")
                .unwrap();
            assert_eq!(value, expected, "{id}");
        });
    }
}

#[test]
fn missing_and_expired_probes_never_start_a_command() {
    assert_eq!(usage(ProbeDeadline::none(), || None), Err("missing"));
    let expired = ProbeDeadline::at(Instant::now());
    assert_eq!(
        usage(expired, || panic!("must not search PATH")),
        Err("timeout")
    );
}

#[test]
fn supports_released_versions_only() {
    for allowed in ["1.5.22\n", "v1.5.25", "1.10.0", "2.0.0"] {
        assert_eq!(check_version(allowed), Ok(()));
    }
    for old in ["1.5.21", "0.99.0", "1.4.999"] {
        assert_eq!(check_version(old), Err("outdated"));
    }
    for invalid in [
        "",
        "1.5",
        "1.5.22-rc",
        "1.5.22.0",
        "1.5.9\nupgrade to 2.0.0",
    ] {
        assert_eq!(check_version(invalid), Err("invalid"));
    }
}

#[cfg(unix)]
mod cli {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn fixture(version: &str, command: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("agy");
        let body = format!(
            r#"#!/bin/sh
set -eu
[ "$PWD" = "/" ]
[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ]
if read -r input; then exit 92; fi
echo "$*" >> "$0.calls"
if [ "$#" = 1 ] && [ "$1" = "--version" ]; then
  echo '{version}'
  exit 0
fi
[ "$#" = 2 ] && [ "$1" = usage ] && [ "$2" = --json ] || exit 93
{command}
"#
        );
        std::fs::write(&program, body).unwrap();
        std::fs::set_permissions(program, std::fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    fn replies(dir: &tempfile::TempDir) -> (String, String) {
        let program = dir.path().join("agy");
        let runtime = Runtime::new().unwrap();
        Context::full(&runtime).unwrap().with(|ctx| {
            let host = Object::new(ctx.clone()).unwrap();
            inject_with(&ctx, &host, ProbeDeadline::none(), move || {
                Some(program.clone())
            })
            .unwrap();
            ctx.globals().set("host", host).unwrap();
            let first: String = ctx.eval("host.antigravity.usage()").unwrap();
            let second: String = ctx.eval("host.antigravity.usage()").unwrap();
            (first, second)
        })
    }

    #[test]
    fn absolute_executable_search_skips_directories_nonexecutables_and_relative_paths() {
        let dir = tempfile::tempdir().unwrap();
        let bad = dir.path().join("not-executable");
        let good = dir.path().join("bin");
        std::fs::create_dir_all(&bad).unwrap();
        std::fs::create_dir_all(&good).unwrap();
        std::fs::write(bad.join("agy"), "").unwrap();
        std::fs::write(good.join("agy"), "").unwrap();
        std::fs::set_permissions(good.join("agy"), std::fs::Permissions::from_mode(0o700)).unwrap();
        let candidates = [PathBuf::from("."), dir.path().to_owned(), bad, good.clone()];
        assert_eq!(find_executable(candidates), Some(good.join("agy")));
    }

    #[test]
    fn two_calls_in_a_probe_run_only_the_two_fixed_commands() {
        let raw = r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}"#;
        let dir = fixture("1.5.22", &format!("echo '{raw}'"));
        let (first, second) = replies(&dir);
        assert_eq!(first, format!("{raw}\n"));
        assert_eq!(second, first);
        let calls = std::fs::read_to_string(dir.path().join("agy.calls")).unwrap();
        assert_eq!(calls, "--version\nusage --json\n");
    }

    #[test]
    fn an_old_cli_never_receives_usage_or_a_prompt() {
        let dir = fixture("1.5.21", "exit 44");
        let (first, second) = replies(&dir);
        assert_eq!(first, r#"{"error":"outdated"}"#);
        assert_eq!(second, first);
        let calls = std::fs::read_to_string(dir.path().join("agy.calls")).unwrap();
        assert_eq!(calls, "--version\n");
    }

    #[test]
    fn failed_invalid_and_oversize_outputs_never_cross_into_javascript() {
        for (body, expected) in [
            (
                "echo 'sensitive stdout'; echo 'sensitive stderr' >&2; exit 1",
                "failed",
            ),
            (r#"echo '{"error":"sensitive failure"}'"#, "failed"),
            ("echo 'malformed sensitive payload'", "invalid"),
            ("printf '%0300000d' 1", "invalid"),
        ] {
            let dir = fixture("1.5.22", body);
            let (first, second) = replies(&dir);
            assert_eq!(first, serde_json::json!({"error":expected}).to_string());
            assert_eq!(second, first);
        }
    }

    #[test]
    fn timeout_includes_inherited_output_pipes() {
        let dir = fixture("1.5.22", "(sleep 10) & exit 0");
        let program = dir.path().join("agy");
        // Launch this new test executable once before measuring its short pipe deadline.
        assert!(
            Command::new(&program)
                .arg("--version")
                .current_dir("/")
                .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .status()
                .unwrap()
                .success()
        );
        let started = Instant::now();
        let deadline = ProbeDeadline::at(started + Duration::from_millis(500));
        assert_eq!(usage(deadline, || Some(program)), Err("timeout"));
        assert!(started.elapsed() < Duration::from_secs(2));
        let calls = std::fs::read_to_string(dir.path().join("agy.calls")).unwrap();
        assert_eq!(calls, "--version\n--version\nusage --json\n");
    }
}
