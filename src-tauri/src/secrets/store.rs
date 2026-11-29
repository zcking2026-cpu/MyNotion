use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum SecretError {
    #[error("secret key must not be empty")]
    EmptyKey,
    #[error("keyring error: {0}")]
    Keyring(String),
    #[error("secret fallback I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("secret fallback serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

impl Serialize for SecretError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

trait KeyringBackend: Send + Sync + fmt::Debug {
    fn set(&self, service: &str, key: &str, value: &str) -> Result<(), keyring::Error>;
    fn get(&self, service: &str, key: &str) -> Result<String, keyring::Error>;
    fn delete(&self, service: &str, key: &str) -> Result<(), keyring::Error>;
}

#[derive(Debug)]
struct OsKeyringBackend;

impl KeyringBackend for OsKeyringBackend {
    fn set(&self, service: &str, key: &str, value: &str) -> Result<(), keyring::Error> {
        let entry = keyring::Entry::new(service, key)?;
        entry.set_password(value)
    }

    fn get(&self, service: &str, key: &str) -> Result<String, keyring::Error> {
        let entry = keyring::Entry::new(service, key)?;
        entry.get_password()
    }

    fn delete(&self, service: &str, key: &str) -> Result<(), keyring::Error> {
        let entry = keyring::Entry::new(service, key)?;
        entry.delete_credential()
    }
}

/// Cross-platform secret store backed by OS Credential Manager (`keyring` v4)
/// with a protected AppData fallback file when OS keyring is unavailable.
#[derive(Debug, Clone)]
pub struct SecretStore {
    inner: Arc<SecretStoreInner>,
}

#[derive(Debug)]
struct SecretStoreInner {
    service: String,
    fallback_path: PathBuf,
    keyring: Option<Arc<dyn KeyringBackend>>,
    lock: Mutex<()>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct FallbackSecretsFile {
    #[serde(default)]
    entries: BTreeMap<String, String>,
}

impl SecretStore {
    /// Create a secret store using OS Credential Manager primary with `fallback_path` fallback.
    pub fn new(fallback_path: PathBuf) -> Self {
        Self {
            inner: Arc::new(SecretStoreInner {
                service: "mynotion".to_string(),
                fallback_path,
                keyring: Some(Arc::new(OsKeyringBackend)),
                lock: Mutex::new(()),
            }),
        }
    }

    /// Create an isolated file-backed secret store (used in unit tests so `cargo test`
    /// never mutates the host user's real OS Credential Manager).
    pub fn new_file_only(fallback_path: PathBuf) -> Self {
        Self {
            inner: Arc::new(SecretStoreInner {
                service: "mynotion".to_string(),
                fallback_path,
                keyring: None,
                lock: Mutex::new(()),
            }),
        }
    }

    /// Create the default store for `global_dir`: uses OS Credential Manager in production,
    /// and isolated AppData fallback file during `cargo test`.
    pub fn for_global_dir(global_dir: &Path) -> Self {
        let path = global_dir.join("secrets.json");
        #[cfg(test)]
        {
            Self::new_file_only(path)
        }
        #[cfg(not(test))]
        {
            Self::new(path)
        }
    }

    #[cfg(test)]
    fn with_backend_for_test(fallback_path: PathBuf, backend: Arc<dyn KeyringBackend>) -> Self {
        Self {
            inner: Arc::new(SecretStoreInner {
                service: "mynotion-test".to_string(),
                fallback_path,
                keyring: Some(backend),
                lock: Mutex::new(()),
            }),
        }
    }

    fn normalize_key(key: &str) -> Result<&str, SecretError> {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Err(SecretError::EmptyKey);
        }
        Ok(trimmed)
    }

    /// Persist a secret under `key`.
    pub fn set_secret(&self, key: &str, value: &str) -> Result<(), SecretError> {
        let key = Self::normalize_key(key)?;
        let _guard = self.inner.lock.lock().unwrap_or_else(|p| p.into_inner());

        if let Some(ref keyring) = self.inner.keyring {
            match keyring.set(&self.inner.service, key, value) {
                Ok(()) => {
                    // Remove any stale fallback copy when OS keyring succeeds.
                    let _ = self.remove_fallback_entry(key);
                    return Ok(());
                }
                Err(_) => {
                    // Scrub any older keyring entry so it cannot shadow the fallback file.
                    let _ = keyring.delete(&self.inner.service, key);
                }
            }
        }

        self.write_fallback_entry(key, value)
    }

    /// Retrieve a stored secret for `key`, returning `Ok(None)` if absent.
    pub fn get_secret(&self, key: &str) -> Result<Option<String>, SecretError> {
        let key = Self::normalize_key(key)?;
        let _guard = self.inner.lock.lock().unwrap_or_else(|p| p.into_inner());

        if let Some(ref keyring) = self.inner.keyring {
            match keyring.get(&self.inner.service, key) {
                Ok(val) => return Ok(Some(val)),
                Err(keyring::Error::NoEntry) => {
                    // Check fallback file in case a prior write used fallback.
                }
                Err(_) => {
                    // Check fallback file when keyring is unavailable.
                }
            }
        }

        let map = self.read_fallback_file()?;
        Ok(map.entries.get(key).cloned())
    }

    /// Delete a stored secret for `key` (idempotent if missing).
    pub fn delete_secret(&self, key: &str) -> Result<(), SecretError> {
        let key = Self::normalize_key(key)?;
        let _guard = self.inner.lock.lock().unwrap_or_else(|p| p.into_inner());

        if let Some(ref keyring) = self.inner.keyring {
            let _ = keyring.delete(&self.inner.service, key);
        }

        self.remove_fallback_entry(key)
    }

    fn read_fallback_file(&self) -> Result<FallbackSecretsFile, SecretError> {
        if !self.inner.fallback_path.exists() {
            return Ok(FallbackSecretsFile::default());
        }
        let raw = std::fs::read_to_string(&self.inner.fallback_path)?;
        if raw.trim().is_empty() {
            return Ok(FallbackSecretsFile::default());
        }
        let parsed: FallbackSecretsFile = serde_json::from_str(&raw)?;
        Ok(parsed)
    }

    fn write_fallback_entry(&self, key: &str, value: &str) -> Result<(), SecretError> {
        let mut data = self.read_fallback_file()?;
        data.entries.insert(key.to_string(), value.to_string());
        self.write_fallback_file(&data)
    }

    fn remove_fallback_entry(&self, key: &str) -> Result<(), SecretError> {
        if !self.inner.fallback_path.exists() {
            return Ok(());
        }
        let mut data = self.read_fallback_file()?;
        if data.entries.remove(key).is_some() {
            self.write_fallback_file(&data)?;
        }
        Ok(())
    }

    fn write_fallback_file(&self, data: &FallbackSecretsFile) -> Result<(), SecretError> {
        let parent = self
            .inner
            .fallback_path
            .parent()
            .ok_or_else(|| std::io::Error::other("secret fallback path has no parent"))?;
        std::fs::create_dir_all(parent)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }

        let json = serde_json::to_vec_pretty(data)?;
        let tmp_name = format!(".secrets-{}.tmp", Uuid::new_v4());
        let tmp_path = parent.join(tmp_name);

        let write_result = (|| -> Result<(), SecretError> {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&tmp_path)?;
            file.write_all(&json)?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&tmp_path, &self.inner.fallback_path)?;
            Ok(())
        })();

        if write_result.is_err() {
            let _ = std::fs::remove_file(&tmp_path);
        }
        write_result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    #[derive(Debug)]
    struct FailingKeyring;

    impl KeyringBackend for FailingKeyring {
        fn set(&self, _service: &str, _key: &str, _value: &str) -> Result<(), keyring::Error> {
            Err(keyring::Error::NoDefaultStore)
        }
        fn get(&self, _service: &str, _key: &str) -> Result<String, keyring::Error> {
            Err(keyring::Error::NoDefaultStore)
        }
        fn delete(&self, _service: &str, _key: &str) -> Result<(), keyring::Error> {
            Err(keyring::Error::NoDefaultStore)
        }
    }

    #[derive(Debug, Default)]
    struct MemoryKeyring {
        map: StdMutex<BTreeMap<String, String>>,
    }

    impl KeyringBackend for MemoryKeyring {
        fn set(&self, _service: &str, key: &str, value: &str) -> Result<(), keyring::Error> {
            self.map
                .lock()
                .unwrap()
                .insert(key.to_string(), value.to_string());
            Ok(())
        }
        fn get(&self, _service: &str, key: &str) -> Result<String, keyring::Error> {
            self.map
                .lock()
                .unwrap()
                .get(key)
                .cloned()
                .ok_or(keyring::Error::NoEntry)
        }
        fn delete(&self, _service: &str, key: &str) -> Result<(), keyring::Error> {
            let removed = self.map.lock().unwrap().remove(key);
            if removed.is_some() {
                Ok(())
            } else {
                Err(keyring::Error::NoEntry)
            }
        }
    }

    #[test]
    fn test_file_backed_secret_store_crud_without_os_keyring() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("secrets.json");
        let store = SecretStore::new_file_only(path.clone());

        assert!(matches!(store.get_secret("  "), Err(SecretError::EmptyKey)));
        assert_eq!(store.get_secret("k1").unwrap(), None);

        store.set_secret("k1", "super-secret-value").unwrap();
        assert_eq!(
            store.get_secret("k1").unwrap().as_deref(),
            Some("super-secret-value")
        );

        // Persists across new store instances
        let store2 = SecretStore::new_file_only(path);
        assert_eq!(
            store2.get_secret("k1").unwrap().as_deref(),
            Some("super-secret-value")
        );

        store2.delete_secret("k1").unwrap();
        assert_eq!(store2.get_secret("k1").unwrap(), None);
        // Deleting missing key is idempotent
        store2.delete_secret("k1").unwrap();
    }

    #[test]
    fn test_secret_store_falls_back_when_os_keyring_unavailable() {
        let tmp = tempfile::tempdir().unwrap();
        let fallback_path = tmp.path().join("fallback.json");
        let store = SecretStore::with_backend_for_test(
            fallback_path.clone(),
            Arc::new(FailingKeyring),
        );

        store.set_secret("mcp:gh:token", "ghp_abc").unwrap();
        assert!(fallback_path.exists());
        assert_eq!(
            store.get_secret("mcp:gh:token").unwrap().as_deref(),
            Some("ghp_abc")
        );
        store.delete_secret("mcp:gh:token").unwrap();
        assert_eq!(store.get_secret("mcp:gh:token").unwrap(), None);
    }

    #[test]
    fn test_secret_store_clears_stale_fallback_when_keyring_succeeds() {
        let tmp = tempfile::tempdir().unwrap();
        let fallback_path = tmp.path().join("fallback.json");
        let file_store = SecretStore::new_file_only(fallback_path.clone());
        file_store.set_secret("api_key", "old-fallback").unwrap();

        let mem = Arc::new(MemoryKeyring::default());
        let store = SecretStore::with_backend_for_test(fallback_path.clone(), mem.clone());
        store.set_secret("api_key", "new-keyring").unwrap();

        assert_eq!(
            store.get_secret("api_key").unwrap().as_deref(),
            Some("new-keyring")
        );
        // Stale fallback value was scrubbed
        let raw = std::fs::read_to_string(&fallback_path).unwrap();
        assert!(!raw.contains("old-fallback"));
    }
}
