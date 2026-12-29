//! Secrets must not go in the TOML config; `Config` derives `Debug`.

use std::path::{Path, PathBuf};

#[derive(Debug, thiserror::Error)]
pub enum SecretError {
    #[error("failed to read credential file {path}")]
    Read {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("environment variable {name} is not valid unicode")]
    NotUnicode { name: String },
    #[error("key_store is set and {name} is absent: it must have at least {min} characters")]
    Absent { name: &'static str, min: usize },
    #[error("{name} has {length} characters: with key_store set it must have at least {min}")]
    TooShort {
        name: &'static str,
        length: usize,
        min: usize,
    },
}

pub const NONCE_SECRET: &str = "ASHTWIN_NONCE_SECRET";
const NONCE_SECRET_MIN: usize = 32;

/// Never derive `Debug` here; a secret must not reach a log.
pub struct Secrets {
    /// The key of the HMAC in each nonce of the key routes.
    pub nonce: Option<String>,
}

impl Secrets {
    pub fn read(key_store: bool) -> Result<Self, SecretError> {
        if !key_store {
            return Ok(Self { nonce: None });
        }
        let nonce = nonce_secret(secret(NONCE_SECRET)?)?;
        Ok(Self { nonce: Some(nonce) })
    }
}

fn nonce_secret(found: Option<String>) -> Result<String, SecretError> {
    let (name, min) = (NONCE_SECRET, NONCE_SECRET_MIN);
    let value = found.ok_or(SecretError::Absent { name, min })?;
    let length = value.chars().count();
    if length < min {
        return Err(SecretError::TooShort { name, length, min });
    }
    Ok(value)
}

pub fn secret(name: &str) -> Result<Option<String>, SecretError> {
    let credentials_dir = std::env::var_os("CREDENTIALS_DIRECTORY").map(PathBuf::from);
    secret_from(credentials_dir.as_deref(), name)
}

fn secret_from(credentials_dir: Option<&Path>, name: &str) -> Result<Option<String>, SecretError> {
    if let Some(dir) = credentials_dir
        && let Some(value) = read_credential(dir, name)?
    {
        return Ok(Some(value));
    }
    match std::env::var(name) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err(SecretError::NotUnicode {
            name: name.to_owned(),
        }),
    }
}

fn read_credential(dir: &Path, name: &str) -> Result<Option<String>, SecretError> {
    let path = dir.join(name);
    match std::fs::read_to_string(&path) {
        // Only trim line endings; other whitespace is part of the secret.
        Ok(raw) => Ok(Some(raw.trim_end_matches(['\r', '\n']).to_owned())),
        Err(source) if source.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(source) => Err(SecretError::Read { path, source }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_file_is_read_and_trimmed() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("API_TOKEN"), "s3cret\n").unwrap();
        let value = secret_from(Some(dir.path()), "API_TOKEN").unwrap();
        assert_eq!(value.as_deref(), Some("s3cret"));
    }

    #[test]
    fn credential_file_wins_over_env() {
        // PATH is set in any test environment.
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("PATH"), "from-file").unwrap();
        let value = secret_from(Some(dir.path()), "PATH").unwrap();
        assert_eq!(value.as_deref(), Some("from-file"));
    }

    #[test]
    fn missing_credential_file_falls_back_to_env() {
        let dir = tempfile::tempdir().unwrap();
        let value = secret_from(Some(dir.path()), "PATH").unwrap();
        assert_eq!(value, std::env::var("PATH").ok());
        assert!(value.is_some());
    }

    #[test]
    fn the_nonce_secret_has_at_least_32_characters() {
        let err = nonce_secret(None).err().unwrap().to_string();
        assert!(err.contains("ASHTWIN_NONCE_SECRET is absent"), "{err}");
        let err = nonce_secret(Some("x".repeat(31)))
            .err()
            .unwrap()
            .to_string();
        assert!(
            err.contains("ASHTWIN_NONCE_SECRET has 31 characters"),
            "{err}"
        );
        assert_eq!(nonce_secret(Some("x".repeat(32))).unwrap(), "x".repeat(32));
    }

    #[test]
    fn no_key_store_reads_no_secret() {
        assert!(Secrets::read(false).unwrap().nonce.is_none());
    }

    #[test]
    fn absent_everywhere_is_none() {
        let value = secret_from(None, "ASHTWIN_TEST_SECRET_THAT_IS_NEVER_SET").unwrap();
        assert_eq!(value, None);
    }
}
