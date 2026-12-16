//! Only the active OpenCode Go login belongs in the usage cache fingerprint.
use super::*;
use crate::safe_file::sha256_hex;
use std::fs;
use std::io::{ErrorKind, Read};

const UNAVAILABLE: &str = "无法核对 OpenCode Go 本机登录，请检查登录和读取权限。";

// Use file changes only to invalidate the in-process lookup. Conversation writes
// change the database and WAL too, so stamps must never enter the saved fingerprint.
#[derive(PartialEq)]
struct Stamp {
    length: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

fn stamp(path: &Path) -> Result<Option<Stamp>, &'static str> {
    let file = match fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        _ => return Err(UNAVAILABLE),
    };
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Ok(Some(Stamp {
        length: file.len(),
        modified: file.modified().map_err(|_| UNAVAILABLE)?,
        #[cfg(unix)]
        identity: (file.dev(), file.ino(), file.ctime(), file.ctime_nsec()),
    }))
}

struct Login {
    digest: String,
    expires: Option<i64>,
}

impl Login {
    fn missing() -> Self {
        Self {
            digest: "missing".into(),
            expires: None,
        }
    }
}

#[derive(PartialEq)]
struct DatabaseStamp {
    path: PathBuf,
    database: Stamp,
    wal: Option<Stamp>,
}

static DATABASE: Mutex<Option<(DatabaseStamp, Option<Login>)>> = Mutex::new(None);
static LEGACY: Mutex<Option<(PathBuf, Stamp, String)>> = Mutex::new(None);

fn selected_database_login(path: &Path) -> Result<Option<String>, &'static str> {
    let mut cache = DATABASE.lock().map_err(|_| UNAVAILABLE)?;
    let database = match stamp(path)? {
        Some(database) => database,
        None => {
            // Broken links and inaccessible parents are not a missing database.
            if host_api::opencode_go_database_exists(path).map_err(|_| UNAVAILABLE)? {
                return Err(UNAVAILABLE);
            }
            *cache = None;
            return Ok(None);
        }
    };
    let path = fs::canonicalize(path).map_err(|_| UNAVAILABLE)?;
    let mut wal = path.as_os_str().to_os_string();
    wal.push("-wal");
    let observed = DatabaseStamp {
        path,
        database,
        wal: stamp(Path::new(&wal))?,
    };
    if cache.as_ref().is_none_or(|(prior, _)| prior != &observed) {
        let login = database_key(&observed.path)?;
        *cache = Some((observed, login));
    }
    let Some((_, Some(login))) = &*cache else {
        return Ok(None);
    };
    if login
        .expires
        .is_some_and(|expiry| expiry <= jiff::Timestamp::now().as_millisecond())
    {
        return Err(UNAVAILABLE);
    }
    Ok(Some(login.digest.clone()))
}

fn selected_legacy_login(path: &Path) -> Result<String, &'static str> {
    let mut cache = LEGACY.lock().map_err(|_| UNAVAILABLE)?;
    let Some(observed) = stamp(path)? else {
        *cache = None;
        return Ok("missing".into());
    };
    if let Some((previous, prior, digest)) = &*cache
        && previous == path
        && *prior == observed
    {
        return Ok(digest.clone());
    }
    let hash = legacy_key(path)?;
    *cache = Some((path.to_owned(), observed, hash.clone()));
    Ok(hash)
}

#[derive(Deserialize)]
struct LegacyLogin {
    #[serde(rename = "opencode-go")]
    go: Option<Value>,
}

fn legacy_key(path: &Path) -> Result<String, &'static str> {
    const MAX_SIZE: u64 = 2 * 1024 * 1024;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok("missing".into()),
        Err(_) => return Err(UNAVAILABLE),
    };
    let metadata = file.metadata().map_err(|_| UNAVAILABLE)?;
    if !metadata.is_file() || metadata.len() > MAX_SIZE {
        return Err(UNAVAILABLE);
    }
    let login: LegacyLogin = serde_json::from_reader(std::io::BufReader::new(file.take(MAX_SIZE)))
        .map_err(|_| UNAVAILABLE)?;
    let Some(entry) = login.go else {
        return Ok("missing".into());
    };
    if entry["type"] != "api" {
        return Err(UNAVAILABLE);
    }
    digest(&entry["key"])
}

fn database_key(path: &Path) -> Result<Option<Login>, &'static str> {
    let Some(mut bytes) = host_api::opencode_go_active_login(path).map_err(|_| UNAVAILABLE)? else {
        return Ok(None);
    };
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(Some(Login::missing()));
    }
    let rows = serde_json::from_slice::<Vec<Value>>(&bytes);
    bytes.fill(0);
    let rows = rows.map_err(|_| UNAVAILABLE)?;
    let Some(row) = rows.first() else {
        return Ok(Some(Login::missing()));
    };
    let integration = row["integration_id"].as_str().ok_or(UNAVAILABLE)?;
    if !matches!(integration, "opencode-go" | "opencode") {
        return Err(UNAVAILABLE);
    }
    // Null includes duplicate active logins for the preferred integration.
    let value: Value =
        serde_json::from_str(row["value"].as_str().ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)?;
    let (hash, expires) = match value["type"].as_str() {
        Some("key") => (digest(&value["key"])?, None),
        Some("oauth") => {
            let expires = value["expires"].as_i64().ok_or(UNAVAILABLE)?;
            if expires > 9_007_199_254_740_991 {
                return Err(UNAVAILABLE);
            }
            (digest(&value["access"])?, Some(expires))
        }
        _ => return Err(UNAVAILABLE),
    };
    Ok(Some(Login {
        digest: format!("{integration}:{hash}"),
        expires,
    }))
}

fn digest(value: &Value) -> Result<String, &'static str> {
    let token = value.as_str().ok_or(UNAVAILABLE)?.trim();
    if token.is_empty() || token.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(UNAVAILABLE);
    }
    Ok(sha256_hex(token.as_bytes()))
}

pub(super) fn identity(
    env: &HashMap<String, Option<String>>,
    home: Option<&Path>,
) -> Result<String, &'static str> {
    let directory = match env.get("XDG_DATA_HOME").and_then(Option::as_deref) {
        Some(root) if root.starts_with('/') => PathBuf::from(root),
        _ => home.ok_or(UNAVAILABLE)?.join(".local/share"),
    }
    .join("opencode");
    let filename = env
        .get("OPENCODE_DB")
        .and_then(Option::as_deref)
        .filter(|name| !name.is_empty())
        .unwrap_or("opencode.db");
    if filename == ":memory:" {
        return Ok("missing".into());
    }
    let database = if filename.starts_with('/') {
        PathBuf::from(filename)
    } else {
        // The plugin appends every non-slash name, including Windows drive prefixes.
        let mut path = directory.as_os_str().to_owned();
        path.push("/");
        path.push(filename);
        PathBuf::from(path)
    };
    match selected_database_login(&database)? {
        Some(login) => Ok(login),
        None => selected_legacy_login(&directory.join("auth.json")),
    }
}
