//! Unknown keys must be a hard error.

use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use ashtwin_core::blobs::DEFAULT_MAX_BLOB_BYTES;
use serde::Deserialize;

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error(
        "config file {path} not found; copy ashtwin.example.toml there or point ASHTWIN_CONFIG at one"
    )]
    Missing { path: PathBuf },
    #[error(
        "could not determine default config path; set HOME or XDG_CONFIG_HOME, or point ASHTWIN_CONFIG at a config file"
    )]
    NoConfigDir,
    #[error("failed to read config file {path}")]
    Read {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to parse config")]
    Parse(#[from] toml::de::Error),
    #[error(
        "bind {0} is reachable from outside the tailnet and [auth] is not configured: \
         use 127.0.0.1 behind `tailscale serve`, a tailnet address in 100.64.0.0/10, or set [auth]"
    )]
    PublicBind(SocketAddr),
    #[error(
        "key_store is set and [auth] is not configured: every route under /api/keys \
         requires a session"
    )]
    KeyStoreWithoutAuth,
    #[error("remove [auth.oauth] from the config; the server sets what a connected app can do")]
    OAuthTable,
    #[error(
        "key_store {key_store} and media_store {media_store} are one bucket, or one directory \
         is inside the other: the server's account can delete in the key store, and the media \
         store keeps an account that cannot"
    )]
    OneStore {
        key_store: String,
        media_store: String,
    },
    #[error("failed to resolve {key} {path} to an absolute path")]
    ResolvePath {
        key: &'static str,
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Config {
    pub server: ServerConfig,
    pub storage: StorageConfig,
    /// Unset means no accounts, and the tailnet is the only boundary.
    pub auth: Option<apert::Config>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct ServerConfig {
    pub bind: SocketAddr,
    /// Directory of the built web app, served at `/`. `None` means no static serving; in dev, vite
    /// serves the app and proxies `/api` and `/sync` to this server. When set, the directory must
    /// have an `index.html` at startup.
    pub web_dist: Option<PathBuf>,
    /// Stop spawning the worker that rewrites `[[Old Title]]` links after a rename. Pending
    /// rewrites then make `/healthz` fail.
    pub disable_rename_worker: bool,
    /// Where the sign-in rate limiter reads each client's address.
    pub client_ip: ClientIp,
    pub markdown_rewrite: Option<MarkdownRewrite>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            bind: SocketAddr::from(([127, 0, 0, 1], 7777)),
            web_dist: None,
            disable_rename_worker: false,
            client_ip: ClientIp::default(),
            markdown_rewrite: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MarkdownRewrite {
    DryRun,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ClientIp {
    /// Behind a proxy, every client shares the proxy's limit, so one client can lock everyone
    /// out of sign-in.
    #[default]
    Peer,
    /// The last `X-Forwarded-For` entry. Without a proxy that always sets it, a client picks its
    /// own address.
    XForwardedFor,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct StorageConfig {
    pub db_path: PathBuf,
    /// Accounts and sessions are in their own database, so restoring or rolling back one never
    /// touches the other.
    pub auth_db_path: PathBuf,
    pub media_store: MediaStore,
    /// Clients reject a paste above the default before uploading, so against a lower cap their
    /// outboxes would retry a 413 forever.
    #[serde(deserialize_with = "de_media_max_bytes")]
    pub media_max_bytes: usize,
    /// litestream's Prometheus metrics listener (`addr:` in litestream.yml). When set, `/healthz`
    /// has a `replication` check.
    pub litestream_metrics_addr: Option<SocketAddr>,
    /// Unset means the server doesn't offer encryption or read `ASHTWIN_NONCE_SECRET`.
    pub key_store: Option<MediaStore>,
}

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            db_path: PathBuf::from("ashtwin.db"),
            auth_db_path: PathBuf::from("auth.db"),
            media_store: MediaStore::Dir(PathBuf::from("blobs")),
            media_max_bytes: DEFAULT_MAX_BLOB_BYTES,
            litestream_metrics_addr: None,
            key_store: None,
        }
    }
}

impl StorageConfig {
    fn check_key_store(&self) -> Result<(), ConfigError> {
        let Some(key_store) = &self.key_store else {
            return Ok(());
        };
        let one = match (key_store, &self.media_store) {
            (MediaStore::Bucket(keys), MediaStore::Bucket(media)) => bucket(keys) == bucket(media),
            (MediaStore::Dir(keys), MediaStore::Dir(media)) => {
                keys.starts_with(media) || media.starts_with(keys)
            }
            _ => false,
        };
        if !one {
            return Ok(());
        }
        Err(ConfigError::OneStore {
            key_store: key_store.to_string(),
            media_store: self.media_store.to_string(),
        })
    }
}

/// The store opens the bucket in the URL's host, whatever path follows it.
fn bucket(url: &str) -> &str {
    let name = url.strip_prefix("gs://").unwrap_or(url);
    name.split_once('/').map_or(name, |(bucket, _)| bucket)
}

impl std::fmt::Display for MediaStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Bucket(url) => f.write_str(url),
            Self::Dir(dir) => write!(f, "{}", dir.display()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MediaStore {
    /// A `gs://bucket` URL. Credentials come from `GOOGLE_*` variables, the gcloud default
    /// credentials file, or the VM's metadata server.
    Bucket(String),
    /// A local directory, created at startup if missing. Dev only; bytes here are outside every
    /// backup path.
    Dir(PathBuf),
}

impl<'de> Deserialize<'de> for MediaStore {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        if raw
            .strip_prefix("gs://")
            .is_some_and(|rest| !rest.is_empty())
        {
            return Ok(MediaStore::Bucket(raw));
        }
        // A near-miss bucket URL must not become a directory named after it, or a production server
        // would store its objects on unreplicated local disk.
        if raw.contains("://") || raw.to_ascii_lowercase().starts_with("gs:") {
            return Err(serde::de::Error::custom(format!(
                "{raw:?} is not a gs:// bucket URL or a plain directory path"
            )));
        }
        Ok(MediaStore::Dir(PathBuf::from(raw)))
    }
}

fn de_media_max_bytes<'de, D>(deserializer: D) -> Result<usize, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = usize::deserialize(deserializer)?;
    if value < DEFAULT_MAX_BLOB_BYTES {
        return Err(serde::de::Error::custom(format!(
            "media_max_bytes {value} is below the {DEFAULT_MAX_BLOB_BYTES} floor clients assume"
        )));
    }
    Ok(value)
}

/// Loopback, or a tailnet address (100.64.0.0/10 or fd7a:115c:a1e0::/48). Without `[auth]`, any
/// other bind exposes every note to whoever finds the port.
fn private(addr: SocketAddr) -> bool {
    match addr.ip().to_canonical() {
        IpAddr::V4(ip) => {
            let [a, b, ..] = ip.octets();
            ip.is_loopback() || (a == 100 && (64..=127).contains(&b))
        }
        IpAddr::V6(ip) => {
            let [a, b, c, ..] = ip.segments();
            ip.is_loopback() || [a, b, c] == [0xfd7a, 0x115c, 0xa1e0]
        }
    }
}

impl Config {
    pub fn resolve() -> Result<Self, ConfigError> {
        match std::env::var_os("ASHTWIN_CONFIG") {
            Some(path) => Self::load(Path::new(&path)),
            None => Self::load(&Self::default_path()?),
        }
    }

    fn default_path() -> Result<PathBuf, ConfigError> {
        Self::default_path_from(
            std::env::var_os("XDG_CONFIG_HOME"),
            std::env::var_os("HOME"),
        )
    }

    fn default_path_from(
        xdg_config_home: Option<std::ffi::OsString>,
        home: Option<std::ffi::OsString>,
    ) -> Result<PathBuf, ConfigError> {
        let config_home = match xdg_config_home {
            Some(dir) if !dir.is_empty() => PathBuf::from(dir),
            _ => {
                let home = home.filter(|h| !h.is_empty());
                PathBuf::from(home.ok_or(ConfigError::NoConfigDir)?).join(".config")
            }
        };
        Ok(config_home.join("ashtwin").join("ashtwin.toml"))
    }

    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let raw = std::fs::read_to_string(path).map_err(|source| match source.kind() {
            std::io::ErrorKind::NotFound => ConfigError::Missing {
                path: path.to_owned(),
            },
            _ => ConfigError::Read {
                path: path.to_owned(),
                source,
            },
        })?;
        let mut config = Self::parse(&raw)?;
        // Relative paths resolve against the config file's directory, never the working directory,
        // where `create_if_missing` would make a fresh empty database.
        let config_dir = path.parent().unwrap_or_else(|| Path::new(""));
        config.storage.db_path = resolve_against(config_dir, &config.storage.db_path, "db_path")?;
        config.storage.auth_db_path =
            resolve_against(config_dir, &config.storage.auth_db_path, "auth_db_path")?;
        if let MediaStore::Dir(dir) = &config.storage.media_store {
            config.storage.media_store =
                MediaStore::Dir(resolve_against(config_dir, dir, "media_store")?);
        }
        if let Some(MediaStore::Dir(dir)) = &config.storage.key_store {
            let dir = resolve_against(config_dir, dir, "key_store")?;
            config.storage.key_store = Some(MediaStore::Dir(dir));
        }
        if let Some(web_dist) = &config.server.web_dist {
            config.server.web_dist = Some(resolve_against(config_dir, web_dist, "web_dist")?);
        }
        // Check again after resolving; `parse` compared the two directories as the file spells
        // them.
        config.storage.check_key_store()?;
        tracing::info!("loaded config from {}", path.display());
        Ok(config)
    }

    pub fn parse(raw: &str) -> Result<Self, ConfigError> {
        let mut config: Self = toml::from_str(raw)?;
        if config.auth.is_none() && !private(config.server.bind) {
            return Err(ConfigError::PublicBind(config.server.bind));
        }
        if config.storage.key_store.is_some() && config.auth.is_none() {
            return Err(ConfigError::KeyStoreWithoutAuth);
        }
        if let Some(auth) = &mut config.auth
            && auth.oauth.replace(crate::mcp::oauth()).is_some()
        {
            return Err(ConfigError::OAuthTable);
        }
        config.storage.check_key_store()?;
        Ok(config)
    }
}

fn resolve_against(
    config_dir: &Path,
    value: &Path,
    key: &'static str,
) -> Result<PathBuf, ConfigError> {
    let joined = config_dir.join(value);
    std::path::absolute(&joined).map_err(|source| ConfigError::ResolvePath {
        key,
        path: joined,
        source,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_config_yields_defaults() {
        let config = Config::parse("").unwrap();
        assert_eq!(config, Config::default());
    }

    #[test]
    fn example_config_parses() {
        let config = Config::parse(include_str!("../../ashtwin.example.toml")).unwrap();
        assert_eq!(config, Config::default());
    }

    #[test]
    fn markdown_rewrite_takes_dry_run() {
        let config = Config::parse("[server]\nmarkdown_rewrite = \"dry-run\"\n").unwrap();
        assert_eq!(
            config.server.markdown_rewrite,
            Some(MarkdownRewrite::DryRun)
        );
        assert!(Config::parse("[server]\nmarkdown_rewrite = \"apply\"\n").is_err());
    }

    #[test]
    fn bind_outside_loopback_and_tailnet_is_refused() {
        for bind in [
            "0.0.0.0:7777",
            "192.168.1.10:7777",
            "100.0.0.1:7777",
            "100.63.255.255:7777",
            "100.128.0.1:7777",
            "[::]:7777",
            "[fd00::1]:7777",
            "[fd7a:115c:a1e1::1]:7777",
            "[::ffff:0.0.0.0]:7777",
        ] {
            let err = Config::parse(&format!("[server]\nbind = \"{bind}\"\n")).unwrap_err();
            assert!(matches!(err, ConfigError::PublicBind(_)), "{bind}: {err:?}");
            let with_auth = format!(
                "[server]\nbind = \"{bind}\"\n[auth]\npublic_origin = \"https://ashtwin.net\"\n"
            );
            Config::parse(&with_auth).unwrap();
        }
    }

    #[test]
    fn auth_table_is_apert_config() {
        let config = Config::parse("[auth]\npublic_origin = \"http://localhost:5173\"\n").unwrap();
        let auth = config.auth.unwrap();
        assert_eq!(auth.rp_id, "localhost");
        assert!(!auth.secure);
        assert!(Config::parse("[auth]\npublic_origin = \"http://ashtwin.net\"\n").is_err());
        let oauth = "[auth]\npublic_origin = \"https://ashtwin.net\"\n[[auth.oauth.resources]]\n\
                     path = \"/mcp\"\nscope = \"all\"\ndescription = \"Everything\"\n";
        let err = Config::parse(oauth).unwrap_err();
        assert!(matches!(err, ConfigError::OAuthTable), "{err:?}");
    }

    #[test]
    fn client_ip_spellings() {
        let parse = |toml: &str| Config::parse(toml).map(|c| c.server.client_ip);
        assert_eq!(parse("").unwrap(), ClientIp::Peer);
        assert_eq!(
            parse("[server]\nclient_ip = \"x-forwarded-for\"\n").unwrap(),
            ClientIp::XForwardedFor
        );
        assert!(parse("[server]\nclient_ip = \"forwarded\"\n").is_err());
    }

    #[test]
    fn loopback_and_tailnet_binds_parse() {
        for bind in [
            "127.0.0.1:7777",
            "[::1]:7777",
            "[::ffff:127.0.0.1]:7777",
            "100.64.0.0:7777",
            "100.100.1.2:7777",
            "100.127.255.255:7777",
            "[fd7a:115c:a1e0::1]:7777",
        ] {
            Config::parse(&format!("[server]\nbind = \"{bind}\"\n")).unwrap();
        }
    }

    #[test]
    fn partial_config_fills_in_defaults() {
        let config =
            Config::parse("[storage]\ndb_path = \"/var/lib/ashtwin/ashtwin.db\"\n").unwrap();
        assert_eq!(
            config.storage.db_path,
            PathBuf::from("/var/lib/ashtwin/ashtwin.db")
        );
        assert_eq!(config.server, ServerConfig::default());
    }

    #[test]
    fn litestream_metrics_addr_parses() {
        let config =
            Config::parse("[storage]\nlitestream_metrics_addr = \"127.0.0.1:9090\"\n").unwrap();
        assert_eq!(
            config.storage.litestream_metrics_addr,
            Some(SocketAddr::from(([127, 0, 0, 1], 9090)))
        );
    }

    #[test]
    fn media_store_splits_on_scheme() {
        let config = Config::parse("[storage]\nmedia_store = \"gs://ashtwin-media\"\n").unwrap();
        assert_eq!(
            config.storage.media_store,
            MediaStore::Bucket("gs://ashtwin-media".into())
        );

        let config =
            Config::parse("[storage]\nmedia_store = \"/var/lib/ashtwin/blobs\"\n").unwrap();
        assert_eq!(
            config.storage.media_store,
            MediaStore::Dir(PathBuf::from("/var/lib/ashtwin/blobs"))
        );
    }

    #[test]
    fn media_max_bytes_raises_but_never_lowers() {
        let config = Config::parse("[storage]\nmedia_max_bytes = 33554432\n").unwrap();
        assert_eq!(config.storage.media_max_bytes, 33_554_432);

        let err = Config::parse("[storage]\nmedia_max_bytes = 1048576\n");
        assert!(matches!(err, Err(ConfigError::Parse(_))));

        let config = Config::parse("").unwrap();
        assert_eq!(config.storage.media_max_bytes, DEFAULT_MAX_BLOB_BYTES);
    }

    #[test]
    fn media_store_rejects_near_miss_bucket_urls() {
        for bad in [
            "gcs://ashtwin-media",
            "gs:/ashtwin-media",
            "GS://ashtwin-media",
            "s3://ashtwin-media",
            "gs://",
        ] {
            let err = Config::parse(&format!("[storage]\nmedia_store = \"{bad}\"\n"));
            assert!(
                matches!(err, Err(ConfigError::Parse(_))),
                "{bad} should be rejected"
            );
        }
    }

    const AUTH: &str = "[auth]\npublic_origin = \"https://ashtwin.net\"\n";

    #[test]
    fn key_store_splits_on_scheme_and_has_no_default() {
        assert_eq!(Config::parse("").unwrap().storage.key_store, None);
        let parse = |store: &str| {
            Config::parse(&format!("[storage]\nkey_store = \"{store}\"\n{AUTH}"))
                .map(|config| config.storage.key_store)
        };
        assert_eq!(
            parse("gs://ashtwin-keys").unwrap(),
            Some(MediaStore::Bucket("gs://ashtwin-keys".into()))
        );
        assert_eq!(
            parse("/var/lib/ashtwin/keys").unwrap(),
            Some(MediaStore::Dir(PathBuf::from("/var/lib/ashtwin/keys")))
        );
        assert!(matches!(parse("s3://keys"), Err(ConfigError::Parse(_))));
    }

    #[test]
    fn key_store_without_auth_is_refused() {
        let err = Config::parse("[storage]\nkey_store = \"gs://ashtwin-keys\"\n").unwrap_err();
        assert!(matches!(err, ConfigError::KeyStoreWithoutAuth), "{err:?}");
    }

    /// Also through `load`, where `./blobs` and `blobs` collide once resolved.
    #[test]
    fn key_store_is_never_the_media_store() {
        for (media, keys) in [
            ("gs://ashtwin-media", "gs://ashtwin-media"),
            ("gs://ashtwin-media", "gs://ashtwin-media/"),
            ("gs://ashtwin-media", "gs://ashtwin-media/keys"),
            ("gs://ashtwin-media/images", "gs://ashtwin-media"),
            ("blobs", "blobs"),
            ("blobs", "blobs/keys"),
            ("data/blobs", "data"),
        ] {
            let both = format!("[storage]\nmedia_store = \"{media}\"\nkey_store = \"{keys}\"\n");
            let err = Config::parse(&format!("{both}{AUTH}")).unwrap_err();
            assert!(
                matches!(err, ConfigError::OneStore { .. }),
                "{keys}: {err:?}"
            );
        }
        for (media, keys) in [
            ("gs://ashtwin-media", "gs://ashtwin-media-keys"),
            ("gs://ashtwin-media", "ashtwin-media"),
            ("blobs", "blobs-keys"),
        ] {
            let both = format!("[storage]\nmedia_store = \"{media}\"\nkey_store = \"{keys}\"\n");
            Config::parse(&format!("{both}{AUTH}")).unwrap();
        }

        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("ashtwin.toml");
        let write = |key_store: &str| {
            let storage =
                format!("[storage]\nmedia_store = \"blobs\"\nkey_store = \"{key_store}\"\n");
            std::fs::write(&config_path, format!("{storage}{AUTH}")).unwrap();
            Config::load(&config_path)
        };
        let err = write("./blobs").unwrap_err();
        assert!(matches!(err, ConfigError::OneStore { .. }), "{err:?}");
        let config = write("keys").unwrap();
        assert_eq!(
            config.storage.key_store,
            Some(MediaStore::Dir(dir.path().join("keys")))
        );
    }

    #[test]
    fn unknown_keys_are_rejected() {
        let err = Config::parse("[server]\nbnd = \"0.0.0.0:80\"\n");
        assert!(matches!(err, Err(ConfigError::Parse(_))));
    }

    #[test]
    fn missing_config_file_is_a_hard_error() {
        let dir = tempfile::tempdir().unwrap();
        let err = Config::load(&dir.path().join("ashtwin.toml"));
        assert!(matches!(err, Err(ConfigError::Missing { .. })));
    }

    #[test]
    fn relative_db_path_resolves_against_config_dir() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("ashtwin.toml");
        std::fs::write(&config_path, "[storage]\ndb_path = \"data/ashtwin.db\"\n").unwrap();
        let config = Config::load(&config_path).unwrap();
        assert_eq!(config.storage.db_path, dir.path().join("data/ashtwin.db"));
        assert!(config.storage.db_path.is_absolute());
    }

    #[test]
    fn default_path_prefers_xdg_config_home() {
        let path =
            Config::default_path_from(Some("/xdg".into()), Some("/home/user".into())).unwrap();
        assert_eq!(path, PathBuf::from("/xdg/ashtwin/ashtwin.toml"));
    }

    #[test]
    fn default_path_falls_back_to_home_dot_config() {
        let path = Config::default_path_from(None, Some("/home/user".into())).unwrap();
        assert_eq!(
            path,
            PathBuf::from("/home/user/.config/ashtwin/ashtwin.toml")
        );
    }

    #[test]
    fn empty_xdg_config_home_falls_back_to_home() {
        let path = Config::default_path_from(Some("".into()), Some("/home/user".into())).unwrap();
        assert_eq!(
            path,
            PathBuf::from("/home/user/.config/ashtwin/ashtwin.toml")
        );
    }

    #[test]
    fn default_path_errors_without_home_or_xdg() {
        assert!(matches!(
            Config::default_path_from(None, None),
            Err(ConfigError::NoConfigDir)
        ));
    }

    #[test]
    fn relative_web_dist_resolves_against_config_dir() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("ashtwin.toml");
        std::fs::write(&config_path, "[server]\nweb_dist = \"web/build\"\n").unwrap();
        let config = Config::load(&config_path).unwrap();
        assert_eq!(
            config.server.web_dist.as_deref(),
            Some(dir.path().join("web/build").as_path())
        );
    }

    #[test]
    fn absolute_db_path_is_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("ashtwin.toml");
        std::fs::write(
            &config_path,
            "[storage]\ndb_path = \"/var/lib/ashtwin/ashtwin.db\"\n",
        )
        .unwrap();
        let config = Config::load(&config_path).unwrap();
        assert_eq!(
            config.storage.db_path,
            PathBuf::from("/var/lib/ashtwin/ashtwin.db")
        );
    }
}
