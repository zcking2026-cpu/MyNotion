use serde::Serialize;

#[cfg(windows)]
use crate::app_paths::strip_windows_verbatim;
#[cfg(windows)]
use std::io::ErrorKind;
#[cfg(windows)]
use std::path::Path;

#[cfg(windows)]
const PRODUCTION_HKCU_BASE: &str = "Software";
#[cfg(windows)]
const PROG_ID: &str = "MyNotion.Markdown";
#[cfg(windows)]
const APP_EXE_KEY_NAME: &str = "mynotion.exe";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MarkdownAssociationStatus {
    pub supported: bool,
    pub registered: bool,
    pub exe_path: String,
    pub registered_exe_path: Option<String>,
    pub path_matches_current: bool,
}

#[cfg(not(windows))]
fn unsupported_status() -> MarkdownAssociationStatus {
    MarkdownAssociationStatus {
        supported: false,
        registered: false,
        exe_path: String::new(),
        registered_exe_path: None,
        path_matches_current: false,
    }
}

#[cfg(windows)]
fn normalize_base_subkey(base_subkey: &str) -> std::io::Result<String> {
    let trimmed = base_subkey.trim().trim_matches('\\');
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(std::io::Error::new(
            ErrorKind::InvalidInput,
            "HKCU base subkey must be non-empty",
        ));
    }
    Ok(trimmed.to_string())
}

#[cfg(windows)]
fn normalize_windows_exe_path(exe_path: &Path) -> String {
    strip_windows_verbatim(exe_path)
        .to_string_lossy()
        .trim()
        .to_string()
}

#[cfg(windows)]
fn validate_exe_path_for_registry(exe_path: &Path) -> std::io::Result<String> {
    let clean = normalize_windows_exe_path(exe_path);
    if clean.is_empty() || clean.contains('"') || clean.chars().any(|c| c.is_control() || c == '\0')
    {
        return Err(std::io::Error::new(
            ErrorKind::InvalidInput,
            format!("invalid executable path for Windows association: '{clean}'"),
        ));
    }
    Ok(clean)
}

#[cfg(windows)]
fn normalize_path_for_compare(raw: &str) -> String {
    strip_windows_verbatim(Path::new(raw.trim()))
        .to_string_lossy()
        .replace('/', "\\")
        .to_lowercase()
}

#[cfg(windows)]
fn extract_exe_from_command(command: &str) -> Option<String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    let raw_exe = if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        &rest[..end]
    } else {
        trimmed.split_whitespace().next()?
    };
    let clean = normalize_windows_exe_path(Path::new(raw_exe));
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

#[cfg(windows)]
fn delete_value_if_exists(
    hkcu: &winreg::RegKey,
    subkey_path: &str,
    value_name: &str,
) -> std::io::Result<()> {
    use winreg::enums::KEY_SET_VALUE;

    match hkcu.open_subkey_with_flags(subkey_path, KEY_SET_VALUE) {
        Ok(key) => match key.delete_value(value_name) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        },
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

#[cfg(windows)]
fn delete_subkey_tree_if_exists(hkcu: &winreg::RegKey, subkey_path: &str) -> std::io::Result<()> {
    match hkcu.delete_subkey_all(subkey_path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

#[cfg(windows)]
fn delete_empty_subkey_if_exists(hkcu: &winreg::RegKey, subkey_path: &str) -> std::io::Result<()> {
    use winreg::enums::KEY_READ;

    let is_empty = match hkcu.open_subkey_with_flags(subkey_path, KEY_READ) {
        Ok(key) => key.enum_keys().next().is_none() && key.enum_values().next().is_none(),
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    if is_empty {
        match hkcu.delete_subkey(subkey_path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        }
    } else {
        Ok(())
    }
}

#[cfg(windows)]
fn notify_shell_associations_changed() {
    use windows_sys::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};

    // SAFETY: `SHChangeNotify` with `SHCNE_ASSOCCHANGED` and `SHCNF_IDLIST` accepts null pointers
    // to broadcast an association refresh notification to Windows Explorer.
    unsafe {
        SHChangeNotify(
            SHCNE_ASSOCCHANGED as i32,
            SHCNF_IDLIST,
            std::ptr::null(),
            std::ptr::null(),
        );
    }
}

#[cfg(windows)]
fn current_exe_normalized() -> Result<std::path::PathBuf, String> {
    let raw = std::env::current_exe()
        .map_err(|err| format!("failed to resolve current executable path: {err}"))?;
    Ok(strip_windows_verbatim(&raw))
}

/// Register MyNotion `.md` and `.markdown` file associations under `HKCU\<base_subkey>\`
/// without requiring UAC elevation or modifying `UserChoice` / other applications' keys.
#[cfg(windows)]
pub fn register_markdown_association_at(
    base_subkey: &str,
    exe_path: &Path,
) -> std::io::Result<()> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let base = normalize_base_subkey(base_subkey)?;
    let exe = validate_exe_path_for_registry(exe_path)?;
    let command = format!("\"{exe}\" \"%1\"");
    let icon = format!("\"{exe}\",0");

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    let (prog_id_key, _) = hkcu.create_subkey(format!("{base}\\Classes\\{PROG_ID}"))?;
    prog_id_key.set_value("", &"Markdown Document")?;
    prog_id_key.set_value("FriendlyTypeName", &"Markdown Document")?;

    let (default_icon_key, _) =
        hkcu.create_subkey(format!("{base}\\Classes\\{PROG_ID}\\DefaultIcon"))?;
    default_icon_key.set_value("", &icon)?;

    let (prog_cmd_key, _) =
        hkcu.create_subkey(format!("{base}\\Classes\\{PROG_ID}\\shell\\open\\command"))?;
    prog_cmd_key.set_value("", &command)?;

    let (md_open_with, _) = hkcu.create_subkey(format!("{base}\\Classes\\.md\\OpenWithProgids"))?;
    md_open_with.set_value(PROG_ID, &"")?;

    let (markdown_open_with, _) =
        hkcu.create_subkey(format!("{base}\\Classes\\.markdown\\OpenWithProgids"))?;
    markdown_open_with.set_value(PROG_ID, &"")?;

    let (app_key, _) =
        hkcu.create_subkey(format!("{base}\\Classes\\Applications\\{APP_EXE_KEY_NAME}"))?;
    app_key.set_value("FriendlyAppName", &"MyNotion")?;

    let (app_cmd_key, _) = hkcu.create_subkey(format!(
        "{base}\\Classes\\Applications\\{APP_EXE_KEY_NAME}\\shell\\open\\command"
    ))?;
    app_cmd_key.set_value("", &command)?;

    let (supported_types, _) = hkcu.create_subkey(format!(
        "{base}\\Classes\\Applications\\{APP_EXE_KEY_NAME}\\SupportedTypes"
    ))?;
    supported_types.set_value(".md", &"")?;
    supported_types.set_value(".markdown", &"")?;

    let (capabilities_key, _) = hkcu.create_subkey(format!("{base}\\MyNotion\\Capabilities"))?;
    capabilities_key.set_value("ApplicationName", &"MyNotion")?;
    capabilities_key.set_value(
        "ApplicationDescription",
        &"Local-First Markdown Workspace & Editor",
    )?;

    let (file_assocs_key, _) =
        hkcu.create_subkey(format!("{base}\\MyNotion\\Capabilities\\FileAssociations"))?;
    file_assocs_key.set_value(".md", &PROG_ID)?;
    file_assocs_key.set_value(".markdown", &PROG_ID)?;

    let (registered_apps_key, _) = hkcu.create_subkey(format!("{base}\\RegisteredApplications"))?;
    registered_apps_key.set_value("MyNotion", &format!("{base}\\MyNotion\\Capabilities"))?;

    Ok(())
}

/// Remove ONLY MyNotion-owned `.md`/`.markdown` association keys and values under
/// `HKCU\<base_subkey>\`, preserving `.md`, `.markdown`, `RegisteredApplications`, and sibling apps.
#[cfg(windows)]
pub fn unregister_markdown_association_at(base_subkey: &str) -> std::io::Result<()> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let base = normalize_base_subkey(base_subkey)?;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    delete_value_if_exists(&hkcu, &format!("{base}\\Classes\\.md\\OpenWithProgids"), PROG_ID)?;
    delete_value_if_exists(
        &hkcu,
        &format!("{base}\\Classes\\.markdown\\OpenWithProgids"),
        PROG_ID,
    )?;
    delete_value_if_exists(&hkcu, &format!("{base}\\RegisteredApplications"), "MyNotion")?;

    delete_subkey_tree_if_exists(&hkcu, &format!("{base}\\Classes\\{PROG_ID}"))?;
    delete_subkey_tree_if_exists(
        &hkcu,
        &format!("{base}\\Classes\\Applications\\{APP_EXE_KEY_NAME}"),
    )?;
    delete_subkey_tree_if_exists(&hkcu, &format!("{base}\\MyNotion\\Capabilities"))?;
    delete_empty_subkey_if_exists(&hkcu, &format!("{base}\\MyNotion"))?;

    Ok(())
}

/// Read `HKCU\<base_subkey>\Classes\MyNotion.Markdown\shell\open\command` and compare its
/// registered executable path case-insensitively with `current_exe`.
#[cfg(windows)]
pub fn get_markdown_association_status_at(
    base_subkey: &str,
    current_exe: &Path,
) -> MarkdownAssociationStatus {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;

    let exe_path = normalize_windows_exe_path(current_exe);
    let Ok(base) = normalize_base_subkey(base_subkey) else {
        return MarkdownAssociationStatus {
            supported: true,
            registered: false,
            exe_path,
            registered_exe_path: None,
            path_matches_current: false,
        };
    };

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let cmd_path = format!("{base}\\Classes\\{PROG_ID}\\shell\\open\\command");
    let registered_exe_path = hkcu
        .open_subkey_with_flags(&cmd_path, KEY_READ)
        .ok()
        .and_then(|key| key.get_value::<String, _>("").ok())
        .and_then(|cmd| extract_exe_from_command(&cmd));

    let registered = registered_exe_path.is_some();
    let path_matches_current = registered_exe_path.as_deref().is_some_and(|reg| {
        normalize_path_for_compare(reg) == normalize_path_for_compare(&exe_path)
    });

    MarkdownAssociationStatus {
        supported: true,
        registered,
        exe_path,
        registered_exe_path,
        path_matches_current,
    }
}

#[cfg(windows)]
pub fn get_markdown_association_status() -> Result<MarkdownAssociationStatus, String> {
    let exe = current_exe_normalized()?;
    Ok(get_markdown_association_status_at(
        PRODUCTION_HKCU_BASE,
        &exe,
    ))
}

#[cfg(not(windows))]
pub fn get_markdown_association_status() -> Result<MarkdownAssociationStatus, String> {
    Ok(unsupported_status())
}

#[cfg(windows)]
pub fn register_markdown_association() -> Result<MarkdownAssociationStatus, String> {
    let exe = current_exe_normalized()?;
    register_markdown_association_at(PRODUCTION_HKCU_BASE, &exe)
        .map_err(|err| format!("failed to register Markdown file association: {err}"))?;
    notify_shell_associations_changed();
    Ok(get_markdown_association_status_at(
        PRODUCTION_HKCU_BASE,
        &exe,
    ))
}

#[cfg(not(windows))]
pub fn register_markdown_association() -> Result<MarkdownAssociationStatus, String> {
    Ok(unsupported_status())
}

#[cfg(windows)]
pub fn unregister_markdown_association() -> Result<MarkdownAssociationStatus, String> {
    let exe = current_exe_normalized()?;
    unregister_markdown_association_at(PRODUCTION_HKCU_BASE)
        .map_err(|err| format!("failed to unregister Markdown file association: {err}"))?;
    notify_shell_associations_changed();
    Ok(get_markdown_association_status_at(
        PRODUCTION_HKCU_BASE,
        &exe,
    ))
}

#[cfg(not(windows))]
pub fn unregister_markdown_association() -> Result<MarkdownAssociationStatus, String> {
    Ok(unsupported_status())
}

#[cfg(windows)]
pub fn open_windows_default_apps_settings() -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    std::process::Command::new("explorer.exe")
        .arg("ms-settings:defaultapps")
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|err| format!("failed to open Windows Default Apps settings: {err}"))?;
    Ok(())
}

#[cfg(not(windows))]
pub fn open_windows_default_apps_settings() -> Result<(), String> {
    Err("Windows Default Apps settings are only supported on Windows.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    struct TempHkcuRoot {
        base_subkey: String,
    }

    #[cfg(windows)]
    impl TempHkcuRoot {
        fn new() -> Self {
            Self {
                base_subkey: format!("Software\\MyNotionTest\\{}", uuid::Uuid::new_v4()),
            }
        }
    }

    #[cfg(windows)]
    impl Drop for TempHkcuRoot {
        fn drop(&mut self) {
            let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
            let _ = hkcu.delete_subkey_all(&self.base_subkey);
            if let Ok(parent) =
                hkcu.open_subkey_with_flags("Software\\MyNotionTest", winreg::enums::KEY_READ)
            {
                if parent.enum_keys().next().is_none() && parent.enum_values().next().is_none() {
                    drop(parent);
                    let _ = hkcu.delete_subkey("Software\\MyNotionTest");
                }
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn test_register_status_moved_exe_and_unregister_with_spaces_and_cjk_path() {
        use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
        use winreg::RegKey;

        let temp_root = TempHkcuRoot::new();
        let base = temp_root.base_subkey.as_str();
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);

        // Seed sibling third-party entries to prove unregister never deletes shared keys or other apps.
        let (md_open_with, _) = hkcu
            .create_subkey(format!("{base}\\Classes\\.md\\OpenWithProgids"))
            .unwrap();
        md_open_with
            .set_value("OtherEditor.Markdown", &"")
            .unwrap();
        let (reg_apps, _) = hkcu
            .create_subkey(format!("{base}\\RegisteredApplications"))
            .unwrap();
        reg_apps
            .set_value("OtherEditor", &"Software\\OtherEditor\\Capabilities")
            .unwrap();

        let verbatim_exe = Path::new(r"\\?\C:\My Apps\测试\mynotion.exe");
        let clean_exe_str = r"C:\My Apps\测试\mynotion.exe";
        let expected_cmd = format!("\"{clean_exe_str}\" \"%1\"");
        let expected_icon = format!("\"{clean_exe_str}\",0");

        // 1. Initial status before registration
        let initial = get_markdown_association_status_at(base, verbatim_exe);
        assert_eq!(
            initial,
            MarkdownAssociationStatus {
                supported: true,
                registered: false,
                exe_path: clean_exe_str.to_string(),
                registered_exe_path: None,
                path_matches_current: false,
            }
        );

        // 2. Register with verbatim CJK + spaces path
        register_markdown_association_at(base, verbatim_exe).unwrap();

        // Verify all required HKCU keys & values
        let prog_id = hkcu
            .open_subkey_with_flags(format!("{base}\\Classes\\MyNotion.Markdown"), KEY_READ)
            .unwrap();
        assert_eq!(
            prog_id.get_value::<String, _>("").unwrap(),
            "Markdown Document"
        );
        assert_eq!(
            prog_id.get_value::<String, _>("FriendlyTypeName").unwrap(),
            "Markdown Document"
        );

        let default_icon = hkcu
            .open_subkey_with_flags(
                format!("{base}\\Classes\\MyNotion.Markdown\\DefaultIcon"),
                KEY_READ,
            )
            .unwrap();
        assert_eq!(
            default_icon.get_value::<String, _>("").unwrap(),
            expected_icon
        );

        let prog_cmd = hkcu
            .open_subkey_with_flags(
                format!("{base}\\Classes\\MyNotion.Markdown\\shell\\open\\command"),
                KEY_READ,
            )
            .unwrap();
        assert_eq!(prog_cmd.get_value::<String, _>("").unwrap(), expected_cmd);

        let md_progids = hkcu
            .open_subkey_with_flags(format!("{base}\\Classes\\.md\\OpenWithProgids"), KEY_READ)
            .unwrap();
        assert_eq!(
            md_progids
                .get_value::<String, _>("MyNotion.Markdown")
                .unwrap(),
            ""
        );

        let markdown_progids = hkcu
            .open_subkey_with_flags(
                format!("{base}\\Classes\\.markdown\\OpenWithProgids"),
                KEY_READ,
            )
            .unwrap();
        assert_eq!(
            markdown_progids
                .get_value::<String, _>("MyNotion.Markdown")
                .unwrap(),
            ""
        );

        let app_key = hkcu
            .open_subkey_with_flags(
                format!("{base}\\Classes\\Applications\\mynotion.exe"),
                KEY_READ,
            )
            .unwrap();
        assert_eq!(
            app_key.get_value::<String, _>("FriendlyAppName").unwrap(),
            "MyNotion"
        );

        let app_cmd = hkcu
            .open_subkey_with_flags(
                format!("{base}\\Classes\\Applications\\mynotion.exe\\shell\\open\\command"),
                KEY_READ,
            )
            .unwrap();
        assert_eq!(app_cmd.get_value::<String, _>("").unwrap(), expected_cmd);

        let supported_types = hkcu
            .open_subkey_with_flags(
                format!("{base}\\Classes\\Applications\\mynotion.exe\\SupportedTypes"),
                KEY_READ,
            )
            .unwrap();
        assert_eq!(supported_types.get_value::<String, _>(".md").unwrap(), "");
        assert_eq!(
            supported_types.get_value::<String, _>(".markdown").unwrap(),
            ""
        );

        let caps = hkcu
            .open_subkey_with_flags(format!("{base}\\MyNotion\\Capabilities"), KEY_READ)
            .unwrap();
        assert_eq!(
            caps.get_value::<String, _>("ApplicationName").unwrap(),
            "MyNotion"
        );
        assert_eq!(
            caps.get_value::<String, _>("ApplicationDescription")
                .unwrap(),
            "Local-First Markdown Workspace & Editor"
        );

        let file_assocs = hkcu
            .open_subkey_with_flags(
                format!("{base}\\MyNotion\\Capabilities\\FileAssociations"),
                KEY_READ,
            )
            .unwrap();
        assert_eq!(
            file_assocs.get_value::<String, _>(".md").unwrap(),
            "MyNotion.Markdown"
        );
        assert_eq!(
            file_assocs.get_value::<String, _>(".markdown").unwrap(),
            "MyNotion.Markdown"
        );

        let reg_apps_read = hkcu
            .open_subkey_with_flags(format!("{base}\\RegisteredApplications"), KEY_READ)
            .unwrap();
        assert_eq!(
            reg_apps_read.get_value::<String, _>("MyNotion").unwrap(),
            format!("{base}\\MyNotion\\Capabilities")
        );

        // 3. Status matches current exe (case-insensitively on Windows)
        let matched =
            get_markdown_association_status_at(base, Path::new(r"c:\my apps\测试\MYNOTION.EXE"));
        assert!(matched.supported);
        assert!(matched.registered);
        assert!(matched.path_matches_current);
        assert_eq!(matched.registered_exe_path.as_deref(), Some(clean_exe_str));

        // 4. Moved executable detection
        let moved_exe = Path::new(r"D:\Portable\MyNotion\mynotion.exe");
        let moved = get_markdown_association_status_at(base, moved_exe);
        assert!(moved.supported);
        assert!(moved.registered);
        assert!(!moved.path_matches_current);
        assert_eq!(moved.exe_path, r"D:\Portable\MyNotion\mynotion.exe");
        assert_eq!(moved.registered_exe_path.as_deref(), Some(clean_exe_str));

        // 5. Re-register updates path cleanly
        register_markdown_association_at(base, moved_exe).unwrap();
        let updated = get_markdown_association_status_at(base, moved_exe);
        assert!(updated.registered);
        assert!(updated.path_matches_current);
        assert_eq!(
            updated.registered_exe_path.as_deref(),
            Some(r"D:\Portable\MyNotion\mynotion.exe")
        );

        // 6. Unregister removes only MyNotion-owned keys/values and preserves shared keys & siblings
        unregister_markdown_association_at(base).unwrap();

        let after_unregister = get_markdown_association_status_at(base, moved_exe);
        assert!(after_unregister.supported);
        assert!(!after_unregister.registered);
        assert!(!after_unregister.path_matches_current);
        assert_eq!(after_unregister.registered_exe_path, None);

        assert!(hkcu
            .open_subkey_with_flags(format!("{base}\\Classes\\MyNotion.Markdown"), KEY_READ)
            .is_err());
        assert!(hkcu
            .open_subkey_with_flags(
                format!("{base}\\Classes\\Applications\\mynotion.exe"),
                KEY_READ
            )
            .is_err());
        assert!(hkcu
            .open_subkey_with_flags(format!("{base}\\MyNotion\\Capabilities"), KEY_READ)
            .is_err());

        // Shared keys and sibling apps must remain intact
        let md_after = hkcu
            .open_subkey_with_flags(format!("{base}\\Classes\\.md\\OpenWithProgids"), KEY_READ)
            .unwrap();
        assert!(md_after
            .get_value::<String, _>("MyNotion.Markdown")
            .is_err());
        assert_eq!(
            md_after
                .get_value::<String, _>("OtherEditor.Markdown")
                .unwrap(),
            ""
        );

        let markdown_after = hkcu
            .open_subkey_with_flags(
                format!("{base}\\Classes\\.markdown\\OpenWithProgids"),
                KEY_READ,
            )
            .unwrap();
        assert!(markdown_after
            .get_value::<String, _>("MyNotion.Markdown")
            .is_err());

        let reg_apps_after = hkcu
            .open_subkey_with_flags(format!("{base}\\RegisteredApplications"), KEY_READ)
            .unwrap();
        assert!(reg_apps_after.get_value::<String, _>("MyNotion").is_err());
        assert_eq!(
            reg_apps_after.get_value::<String, _>("OtherEditor").unwrap(),
            "Software\\OtherEditor\\Capabilities"
        );

        // Second unregister is idempotent
        unregister_markdown_association_at(base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn test_extract_exe_from_command_and_invalid_inputs() {
        assert_eq!(
            extract_exe_from_command(r#""C:\My Apps\测试\mynotion.exe" "%1""#).as_deref(),
            Some(r"C:\My Apps\测试\mynotion.exe")
        );
        assert_eq!(
            extract_exe_from_command(r#""\\?\C:\Apps\mynotion.exe" "%1""#).as_deref(),
            Some(r"C:\Apps\mynotion.exe")
        );
        assert_eq!(
            extract_exe_from_command(r#"C:\Apps\mynotion.exe "%1""#).as_deref(),
            Some(r"C:\Apps\mynotion.exe")
        );
        assert_eq!(extract_exe_from_command(""), None);
        assert_eq!(extract_exe_from_command(r#""unclosed"#), None);

        assert!(register_markdown_association_at("", Path::new(r"C:\mynotion.exe")).is_err());
        assert!(register_markdown_association_at(
            r"Software\MyNotionTest\invalid",
            Path::new(r#"C:\bad"path\mynotion.exe"#)
        )
        .is_err());
    }

    #[cfg(not(windows))]
    #[test]
    fn test_non_windows_association_stubs_report_unsupported() {
        let expected = MarkdownAssociationStatus {
            supported: false,
            registered: false,
            exe_path: String::new(),
            registered_exe_path: None,
            path_matches_current: false,
        };
        assert_eq!(get_markdown_association_status().unwrap(), expected);
        assert_eq!(register_markdown_association().unwrap(), expected);
        assert_eq!(unregister_markdown_association().unwrap(), expected);
        assert!(open_windows_default_apps_settings().is_err());
    }
}
