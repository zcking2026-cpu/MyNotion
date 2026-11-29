use sha2::{Digest, Sha256};
use std::fmt::Write;
use std::path::{Path, PathBuf};

/// Compute lowercase hexadecimal SHA-256 digest for arbitrary bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Strip Windows extended-length verbatim path prefixes (`\\?\` and `\\?\UNC\`)
/// so canonicalized paths match regular Windows display/watcher paths.
pub fn strip_windows_verbatim(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc_rest) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc_rest}"));
    }
    if let Some(local_rest) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(local_rest);
    }
    path.to_path_buf()
}

/// Normalize a canonical path into a stable cross-call key for hashing and cycle/cache lookups.
/// Strips Windows verbatim prefixes, converts `\` to `/`, and lowercases on Windows.
pub fn canonical_vault_key(canonical_vault: &Path) -> String {
    let normalized = strip_windows_verbatim(canonical_vault)
        .to_string_lossy()
        .replace('\\', "/");
    #[cfg(windows)]
    {
        normalized.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        normalized
    }
}

/// Resolves AppData directories strictly outside any user Vault directory:
/// - `<base_dir>/global/` for app-wide settings, LLM profiles, MCP servers
/// - `<base_dir>/vaults/<sha256>/` for per-vault SQLite index, schemas, and policies
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppPaths {
    base_dir: PathBuf,
}

impl AppPaths {
    /// Construct an `AppPaths` resolver rooted at `base_dir`.
    pub fn new(base_dir: PathBuf) -> Self {
        Self { base_dir }
    }

    /// Resolve the default OS AppData root (`%APPDATA%/mynotion` on Windows).
    pub fn resolve_default() -> Self {
        #[cfg(windows)]
        if let Some(appdata) = std::env::var_os("APPDATA") {
            return Self::new(PathBuf::from(appdata).join("mynotion"));
        }

        #[cfg(target_os = "macos")]
        if let Some(home) = std::env::var_os("HOME") {
            return Self::new(
                PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("mynotion"),
            );
        }

        #[cfg(all(unix, not(target_os = "macos")))]
        {
            if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
                return Self::new(PathBuf::from(xdg).join("mynotion"));
            }
            if let Some(home) = std::env::var_os("HOME") {
                return Self::new(
                    PathBuf::from(home)
                        .join(".local")
                        .join("share")
                        .join("mynotion"),
                );
            }
        }

        Self::new(std::env::temp_dir().join("mynotion"))
    }

    /// Return the base AppData directory.
    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    /// Return `<base_dir>/global`.
    pub fn global_dir(&self) -> PathBuf {
        self.base_dir.join("global")
    }

    /// Compute the deterministic 64-char SHA-256 hex ID for a canonical vault path.
    pub fn vault_hash(canonical_vault: &Path) -> String {
        let key = canonical_vault_key(canonical_vault);
        sha256_hex(key.as_bytes())
    }

    /// Return `<base_dir>/vaults/<sha256>`.
    pub fn vault_dir(&self, canonical_vault: &Path) -> PathBuf {
        self.base_dir
            .join("vaults")
            .join(Self::vault_hash(canonical_vault))
    }

    /// Create `<base_dir>/global` if missing and return its path.
    pub fn ensure_global_dir(&self) -> std::io::Result<PathBuf> {
        let dir = self.global_dir();
        std::fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    /// Create `<base_dir>/vaults/<sha256>` if missing and return its path.
    pub fn ensure_vault_dir(&self, canonical_vault: &Path) -> std::io::Result<PathBuf> {
        let dir = self.vault_dir(canonical_vault);
        std::fs::create_dir_all(&dir)?;
        Ok(dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_vault_dir_key_normalizes_verbatim_and_windows_case() {
        let paths = AppPaths::new(PathBuf::from("appdata"));
        let standard = Path::new(r"C:\Users\Dev\MyVault");
        let verbatim = Path::new(r"\\?\C:\Users\Dev\MyVault");
        assert_eq!(paths.vault_dir(standard), paths.vault_dir(verbatim));

        #[cfg(windows)]
        {
            let lower = Path::new(r"c:\users\dev\myvault");
            assert_eq!(paths.vault_dir(standard), paths.vault_dir(lower));
        }
    }
}
