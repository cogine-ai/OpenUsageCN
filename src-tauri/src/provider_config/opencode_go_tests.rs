use super::*;
use std::fs;

struct Fixture {
    root: tempfile::TempDir,
    env: HashMap<String, Option<String>>,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let env = HashMap::from([
            (
                "XDG_DATA_HOME".into(),
                Some(root.path().to_str().unwrap().into()),
            ),
            ("OPENCODE_DB".into(), None),
        ]);
        let fixture = Self { root, env };
        fs::create_dir_all(fixture.directory()).unwrap();
        fixture
    }

    fn directory(&self) -> PathBuf {
        // The plugin accepts only slash-prefixed XDG overrides.
        if cfg!(windows) {
            self.root.path().join(".local/share/opencode")
        } else {
            self.root.path().join("opencode")
        }
    }

    fn fingerprint(&self) -> Result<String, String> {
        fingerprint_at(
            &self.root.path().join("providers.json"),
            "opencode-go",
            &self.env,
        )
    }

    fn write_login(&self, key: &str, other: &str) {
        fs::write(
            self.directory().join("auth.json"),
            serde_json::json!({
                "opencode-go": { "type": "api", "key": key },
                "unrelated": { "type": "api", "key": other }
            })
            .to_string(),
        )
        .unwrap();
    }

    #[cfg(unix)]
    fn execute(&self, sql: &str) {
        let db = self.directory().join("opencode.db");
        let status = std::process::Command::new("sqlite3")
            .args(["-init", "/dev/null"])
            .arg(db)
            .arg(sql)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[cfg(unix)]
    fn hold_database(&self, sql: &str) -> std::process::Child {
        use std::process::{Command, Stdio};
        let mut child = Command::new("sqlite3")
            .current_dir(self.root.path())
            .args(["-init", "/dev/null", "-bail", "opencode/opencode.db"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        writeln!(
            child.stdin.as_mut().unwrap(),
            "{sql}\n.once ready\nSELECT 1;"
        )
        .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while !self.root.path().join("ready").exists() {
            assert!(std::time::Instant::now() < deadline && child.try_wait().unwrap().is_none());
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        child
    }
}

#[cfg(unix)]
#[test]
#[serial_test::serial]
fn unchanged_database_can_validate_cached_quota_while_an_exclusive_lock_prevents_queries() {
    let fixture = Fixture::new();
    fixture.execute(
        r#"
        CREATE TABLE credential(integration_id TEXT, value TEXT, active INTEGER);
        INSERT INTO credential VALUES ('opencode-go', '{"type":"key","key":"go-a"}', 1);
    "#,
    );
    let initial = fixture.fingerprint().unwrap();
    let mut child = fixture.hold_database("BEGIN EXCLUSIVE;");
    let cached = fixture.fingerprint();
    assert!(child.wait().unwrap().success());
    assert_eq!(cached.unwrap(), initial);
}

#[cfg(unix)]
#[test]
#[serial_test::serial]
fn database_uses_the_active_go_login_and_ignores_conversations_and_other_providers() {
    let fixture = Fixture::new();
    fixture.write_login("legacy", "unrelated");
    let legacy = fixture.fingerprint().unwrap();
    fixture.execute("CREATE TABLE conversation(message TEXT)");
    assert_eq!(legacy, fixture.fingerprint().unwrap());
    fixture.execute(
        r#"
        CREATE TABLE credential(integration_id TEXT, value TEXT, active INTEGER);
        INSERT INTO credential VALUES
            ('opencode', '{"type":"key","key":"shared"}', 1),
            ('opencode-go', '{"type":"key","key":"go-a"}', 1),
            ('opencode-go', '{"type":"key","key":"go-b"}', 0);
    "#,
    );
    let first = fixture.fingerprint().unwrap();
    assert_ne!(first, legacy);
    fixture.execute(r#"
        INSERT INTO conversation VALUES ('new message');
        UPDATE credential SET value = '{"type":"key","key":"other"}' WHERE integration_id = 'opencode';
    "#);
    fixture.write_login("different-legacy", "irrelevant");
    assert_eq!(fixture.fingerprint().unwrap(), first);
    fixture
        .execute("UPDATE credential SET active = 1 - active WHERE integration_id = 'opencode-go'");
    let second = fixture.fingerprint().unwrap();
    assert_ne!(second, first);
    fixture.execute("UPDATE credential SET active = 0 WHERE integration_id = 'opencode-go'");
    let shared = fixture.fingerprint().unwrap();
    assert_ne!(shared, second);
    fixture.execute("UPDATE credential SET active = 0");
    let logged_out = fixture.fingerprint().unwrap();
    assert_ne!(logged_out, shared);
    fixture.write_login("login-after-logout", "irrelevant");
    assert_eq!(fixture.fingerprint().unwrap(), logged_out);
}

#[test]
#[serial_test::serial]
fn legacy_login_replacement_invalidates_only_the_selected_go_credential() {
    let fixture = Fixture::new();
    fixture.write_login("synthetic-go-a", "other");
    let first = fixture.fingerprint().unwrap();
    assert_eq!(first.len(), 64);
    fixture.write_login("synthetic-go-a", "another");
    let auth = fixture.directory().join("auth.json");
    let modified = fs::metadata(&auth).unwrap().modified().unwrap();
    assert_eq!(first, fixture.fingerprint().unwrap());
    // An equal-length key replacement can land in the same filesystem clock tick.
    fixture.write_login("synthetic-go-b", "another");
    fs::File::options()
        .write(true)
        .open(auth)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_ne!(first, fixture.fingerprint().unwrap());
}

#[test]
#[serial_test::serial]
fn manual_key_ignores_unreadable_local_storage_and_rotates_independently() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.directory().join("opencode.db")).unwrap();
    assert!(fixture.fingerprint().is_err());
    let configure = |key: &str| {
        fs::write(
            fixture.root.path().join("providers.json"),
            serde_json::json!({"providers": {"opencode-go": {"apiKey": key}}}).to_string(),
        )
        .unwrap()
    };
    configure("manual-one");
    let first = fixture.fingerprint().unwrap();
    fixture.write_login("unrelated-go", "other");
    assert_eq!(first, fixture.fingerprint().unwrap());
    configure("manual-two");
    assert_ne!(first, fixture.fingerprint().unwrap());
}

#[test]
#[serial_test::serial]
fn relative_data_directory_uses_the_default_under_the_supplied_home() {
    let mut fixture = Fixture::new();
    fixture
        .env
        .insert("XDG_DATA_HOME".into(), Some("relative".into()));
    let directory = fixture.root.path().join(".local/share/opencode");
    fs::create_dir_all(&directory).unwrap();
    let before = fixture.fingerprint().unwrap();
    fs::write(
        directory.join("auth.json"),
        r#"{"opencode-go":{"type":"api","key":"fixture"}}"#,
    )
    .unwrap();
    assert_ne!(before, fixture.fingerprint().unwrap());
    fixture
        .env
        .insert("OPENCODE_DB".into(), Some(":memory:".into()));
    let memory = fixture.fingerprint().unwrap();
    fs::write(directory.join("auth.json"), "broken").unwrap();
    assert_eq!(memory, fixture.fingerprint().unwrap());
}

#[cfg(unix)]
#[test]
#[serial_test::serial]
fn uncheckpointed_wal_credential_switch_invalidates_the_old_account() {
    let fixture = Fixture::new();
    fixture.execute(
        r#"
        PRAGMA journal_mode = WAL;
        CREATE TABLE credential(integration_id TEXT, value TEXT, active INTEGER);
        INSERT INTO credential VALUES ('opencode-go', '{"type":"key","key":"go-a"}', 1);
    "#,
    );
    let initial = fixture.fingerprint().unwrap();
    let mut child =
        fixture.hold_database(r#"UPDATE credential SET value = '{"type":"key","key":"go-b"}';"#);
    let next = fixture.fingerprint();
    assert!(child.wait().unwrap().success());
    let next = next.unwrap();
    assert_ne!(initial, next);
    assert_eq!(next, fixture.fingerprint().unwrap());
}

#[cfg(unix)]
#[test]
#[serial_test::serial]
fn custom_database_takes_precedence_and_invalid_or_expired_logins_never_revive_legacy() {
    let mut fixture = Fixture::new();
    fixture.write_login("legacy", "unrelated");
    fixture.execute(r#"
        CREATE TABLE credential(integration_id TEXT, value TEXT, active INTEGER);
        INSERT INTO credential VALUES ('opencode-go', '{"type":"oauth","access":"active-a","expires":4102444800000}', 1);
    "#);
    let default = fixture.directory().join("opencode.db");
    let custom = fixture.directory().join("custom.db");
    fs::rename(&default, &custom).unwrap();
    for name in ["custom.db", custom.to_str().unwrap()] {
        fixture.env.insert("OPENCODE_DB".into(), Some(name.into()));
        let first = fixture.fingerprint().unwrap();
        fs::rename(&custom, &default).unwrap();
        let legacy = fixture.fingerprint().unwrap();
        assert_ne!(first, legacy);
        fs::rename(&default, &custom).unwrap();
        assert_eq!(first, fixture.fingerprint().unwrap());
    }
    fs::rename(&custom, &default).unwrap();
    fixture.env.insert("OPENCODE_DB".into(), None);
    fixture.execute(
        r#"UPDATE credential SET value = '{"type":"oauth","access":"expired","expires":1}'"#,
    );
    assert!(fixture.fingerprint().is_err());
    fixture.execute(
        r#"
        UPDATE credential SET value = '{"type":"key","key":"active"}';
        INSERT INTO credential SELECT * FROM credential;
    "#,
    );
    assert!(fixture.fingerprint().is_err());
    fs::write(&default, "unreadable db").unwrap();
    assert!(fixture.fingerprint().is_err());
}

#[cfg(unix)]
#[test]
#[serial_test::serial]
fn broken_database_symlinks_and_unsupported_auth_files_do_not_use_unrelated_secrets() {
    let fixture = Fixture::new();
    let auth = fixture.directory().join("auth.json");
    fs::write(
        &auth,
        r#"{"opencode-go":{"type":"oauth","access":"synthetic-secret"}}"#,
    )
    .unwrap();
    let error = fixture.fingerprint().unwrap_err();
    assert!(!error.contains("synthetic-secret"));
    fixture.write_login("legacy", "other");
    std::os::unix::fs::symlink(
        fixture.directory().join("missing"),
        fixture.directory().join("opencode.db"),
    )
    .unwrap();
    assert!(fixture.fingerprint().is_err());
}
