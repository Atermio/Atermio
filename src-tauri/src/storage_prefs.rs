//! Persistent portable data storage location (`storage_location.json`) and atomic UTF-8 (no BOM)
//! disk mirrors for encrypted sessions (`sessions.json`) and portable preferences (`preferences.json`).

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct StorageLocationConfig {
    #[serde(default)]
    pub(crate) custom_data_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataStorageInfo {
    pub active_dir: String,
    pub default_dir: String,
    pub custom_dir: Option<String>,
    pub is_custom: bool,
    pub sessions_file_path: String,
    pub preferences_file_path: String,
    pub has_sessions_file: bool,
    pub has_preferences_file: bool,
}

pub(crate) fn normalize_display_path(p: &Path) -> String {
    let raw = p.to_string_lossy().to_string();
    raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string()
}

pub(crate) fn default_app_data_dir(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("atermio"));
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub(crate) fn storage_location_config_path(default_dir: &Path) -> PathBuf {
    default_dir.join("storage_location.json")
}

pub(crate) fn resolve_data_dir_from_base(default_dir: &Path) -> (PathBuf, Option<String>) {
    let cfg_path = storage_location_config_path(default_dir);
    if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
        if let Ok(cfg) = serde_json::from_str::<StorageLocationConfig>(&raw) {
            if let Some(custom_str) = cfg.custom_data_dir {
                let trimmed = custom_str.trim();
                if !trimmed.is_empty() {
                    let custom_path = PathBuf::from(trimmed);
                    if !custom_path.is_file() {
                        let _ = std::fs::create_dir_all(&custom_path);
                        if custom_path.is_dir() {
                            return (custom_path.clone(), Some(normalize_display_path(&custom_path)));
                        }
                    }
                }
            }
        }
    }
    let _ = std::fs::create_dir_all(default_dir);
    (default_dir.to_path_buf(), None)
}

pub(crate) fn build_data_storage_info(default_dir: &Path) -> DataStorageInfo {
    let (active, custom_opt) = resolve_data_dir_from_base(default_dir);
    let sessions_file = active.join("sessions.json");
    let preferences_file = active.join("preferences.json");
    DataStorageInfo {
        active_dir: normalize_display_path(&active),
        default_dir: normalize_display_path(default_dir),
        is_custom: custom_opt.is_some(),
        custom_dir: custom_opt,
        sessions_file_path: normalize_display_path(&sessions_file),
        preferences_file_path: normalize_display_path(&preferences_file),
        has_sessions_file: sessions_file.is_file(),
        has_preferences_file: preferences_file.is_file(),
    }
}

pub(crate) fn atomic_write_pretty_json(
    target: &Path,
    json: &str,
    label: &str,
) -> Result<String, String> {
    let parsed: serde_json::Value = serde_json::from_str(json)
        .map_err(|e| format!("Invalid {} JSON: {}", label, e))?;
    let pretty = serde_json::to_string_pretty(&parsed)
        .map_err(|e| format!("Failed to serialize {}: {}", label, e))?;

    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory for {}: {}", label, e))?;
    }

    let tmp = target.with_extension("json.tmp");
    std::fs::write(&tmp, pretty.as_bytes())
        .map_err(|e| format!("Failed to write temporary {} file: {}", label, e))?;
    if let Err(_rename_err) = std::fs::rename(&tmp, target) {
        // Fallback when Windows AV temporarily locks rename destination
        let _ = std::fs::remove_file(&tmp);
        std::fs::write(target, pretty.as_bytes())
            .map_err(|e| format!("Failed to write {}: {}", label, e))?;
    }
    Ok(normalize_display_path(target))
}

pub(crate) fn save_custom_data_dir_config(
    default_dir: &Path,
    dir: Option<String>,
) -> Result<DataStorageInfo, String> {
    std::fs::create_dir_all(default_dir)
        .map_err(|e| format!("Failed to prepare default app data directory: {}", e))?;

    let normalized_custom = match dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => {
            let candidate = PathBuf::from(raw);
            if candidate.is_file() {
                return Err("Selected path is an existing file, not a directory".to_string());
            }
            std::fs::create_dir_all(&candidate)
                .map_err(|e| format!("Cannot create or access directory '{}': {}", raw, e))?;
            if !candidate.is_dir() {
                return Err(format!("Target path '{}' is not a valid directory", raw));
            }
            // Verify writability via temporary probe file
            let probe = candidate.join(".atermio_write_probe.tmp");
            std::fs::write(&probe, b"ok")
                .map_err(|e| format!("Directory '{}' is not writable: {}", raw, e))?;
            let _ = std::fs::remove_file(&probe);

            let canon_default = std::fs::canonicalize(default_dir).ok();
            let canon_candidate = std::fs::canonicalize(&candidate).ok();
            if canon_default.is_some() && canon_default == canon_candidate {
                None
            } else {
                Some(normalize_display_path(&candidate))
            }
        }
    };

    let cfg = StorageLocationConfig {
        custom_data_dir: normalized_custom,
    };
    let json = serde_json::to_string_pretty(&cfg)
        .map_err(|e| format!("Failed to serialize storage location config: {}", e))?;
    let cfg_path = storage_location_config_path(default_dir);
    atomic_write_pretty_json(&cfg_path, &json, "storage_location.json")?;
    Ok(build_data_storage_info(default_dir))
}

fn active_data_dir(app: &AppHandle) -> PathBuf {
    let default_dir = default_app_data_dir(app);
    let (active, _) = resolve_data_dir_from_base(&default_dir);
    active
}

fn portable_preferences_path(app: &AppHandle) -> PathBuf {
    active_data_dir(app).join("preferences.json")
}

fn portable_sessions_path(app: &AppHandle) -> PathBuf {
    active_data_dir(app).join("sessions.json")
}

fn portable_ai_config_path(app: &AppHandle) -> PathBuf {
    active_data_dir(app).join("ai_config.json")
}

/// Returns active and default persistent data directory details (`sessions.json` + `preferences.json`).
#[tauri::command]
pub fn get_data_storage_info(app: AppHandle) -> DataStorageInfo {
    let default_dir = default_app_data_dir(&app);
    build_data_storage_info(&default_dir)
}

/// Sets or resets the user-selected persistent data storage directory for `sessions.json` and `preferences.json`.
#[tauri::command]
pub fn set_custom_data_directory(
    app: AppHandle,
    dir: Option<String>,
) -> Result<DataStorageInfo, String> {
    let default_dir = default_app_data_dir(&app);
    save_custom_data_dir_config(&default_dir, dir)
}

/// Atomically mirrors encrypted sessions and groups as UTF-8 (no BOM) pretty JSON
/// to `<active_data_dir>/sessions.json`.
#[tauri::command]
pub fn save_portable_sessions_file(app: AppHandle, json: String) -> Result<String, String> {
    let target = portable_sessions_path(&app);
    atomic_write_pretty_json(&target, &json, "sessions.json")
}

/// Loads `<active_data_dir>/sessions.json` if present.
#[tauri::command]
pub fn load_portable_sessions_file(app: AppHandle) -> Result<Option<String>, String> {
    let target = portable_sessions_path(&app);
    if !target.exists() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(&target)
        .map_err(|e| format!("Failed to read sessions.json: {}", e))?;
    Ok(Some(content))
}

/// Atomically mirrors non-sensitive portable preferences as UTF-8 (no BOM) pretty JSON
/// to `<active_data_dir>/preferences.json` for easy cross-machine inspection or file-copy migration.
#[tauri::command]
pub fn save_portable_preferences_file(app: AppHandle, json: String) -> Result<String, String> {
    let target = portable_preferences_path(&app);
    atomic_write_pretty_json(&target, &json, "preferences.json")
}

/// Loads `<active_data_dir>/preferences.json` if present (used on cold start for fresh-machine migration).
#[tauri::command]
pub fn load_portable_preferences_file(app: AppHandle) -> Result<Option<String>, String> {
    let target = portable_preferences_path(&app);
    if !target.exists() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(&target)
        .map_err(|e| format!("Failed to read preferences.json: {}", e))?;
    Ok(Some(content))
}

/// Returns the canonical path to `<active_data_dir>/preferences.json`.
#[tauri::command]
pub fn get_portable_preferences_path(app: AppHandle) -> String {
    normalize_display_path(&portable_preferences_path(&app))
}

/// Atomically mirrors encrypted AI configuration (`atermio_ai_config` and
/// `atermio_ai_provider_profiles`) as UTF-8 (no BOM) pretty JSON to `<active_data_dir>/ai_config.json`.
#[tauri::command]
pub fn save_portable_ai_config_file(app: AppHandle, json: String) -> Result<String, String> {
    let target = portable_ai_config_path(&app);
    atomic_write_pretty_json(&target, &json, "ai_config.json")
}

/// Loads `<active_data_dir>/ai_config.json` if present.
#[tauri::command]
pub fn load_portable_ai_config_file(app: AppHandle) -> Result<Option<String>, String> {
    let target = portable_ai_config_path(&app);
    if !target.exists() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(&target)
        .map_err(|e| format!("Failed to read ai_config.json: {}", e))?;
    Ok(Some(content))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_data_storage_dir_selection_and_atomic_json_mirrors() {
        let root = std::env::temp_dir().join(format!("atermio_storage_test_{}", uuid::Uuid::new_v4()));
        let default_dir = root.join("default_app_data");
        let custom_dir = root.join("custom_portable_dir");
        std::fs::create_dir_all(&default_dir).expect("create default dir");

        let initial = build_data_storage_info(&default_dir);
        assert!(!initial.is_custom);
        assert!(initial.custom_dir.is_none());
        assert!(!initial.has_sessions_file);
        assert!(!initial.has_preferences_file);

        let switched = save_custom_data_dir_config(
            &default_dir,
            Some(custom_dir.to_string_lossy().to_string()),
        )
        .expect("switch to custom dir");
        assert!(switched.is_custom);
        assert!(custom_dir.is_dir());
        assert!(switched.sessions_file_path.ends_with("sessions.json"));
        assert!(switched.preferences_file_path.ends_with("preferences.json"));

        let sessions_target = PathBuf::from(&switched.sessions_file_path);
        atomic_write_pretty_json(&sessions_target, r#"{"version":1,"groups":[],"sessions":[]}"#, "sessions.json")
            .expect("write sessions.json");
        let raw_bytes = std::fs::read(&sessions_target).expect("read sessions.json");
        assert!(!raw_bytes.starts_with(&[0xEF, 0xBB, 0xBF]), "must be UTF-8 without BOM");

        let refreshed = build_data_storage_info(&default_dir);
        assert!(refreshed.is_custom);
        assert!(refreshed.has_sessions_file);
        assert!(!refreshed.has_preferences_file);

        let reset_via_same = save_custom_data_dir_config(
            &default_dir,
            Some(default_dir.to_string_lossy().to_string()),
        )
        .expect("reset by choosing default dir");
        assert!(!reset_via_same.is_custom);
        assert!(reset_via_same.custom_dir.is_none());

        let bogus_file = root.join("not_a_dir.txt");
        std::fs::write(&bogus_file, b"hello").expect("write bogus file");
        assert!(save_custom_data_dir_config(
            &default_dir,
            Some(bogus_file.to_string_lossy().to_string()),
        )
        .is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_corrupted_storage_location_falls_back_cleanly_to_default() {
        let root = std::env::temp_dir().join(format!("atermio_corrupt_storage_{}", uuid::Uuid::new_v4()));
        let default_dir = root.join("default_app_data");
        std::fs::create_dir_all(&default_dir).expect("create default dir");

        let cfg_path = storage_location_config_path(&default_dir);
        std::fs::write(&cfg_path, b"{ not valid json !!!").expect("write corrupt config");
        let info = build_data_storage_info(&default_dir);
        assert!(!info.is_custom);
        assert_eq!(info.active_dir, info.default_dir);

        let blocking_file = root.join("blocking_file");
        std::fs::write(&blocking_file, b"not a directory").expect("write blocking file");
        let bad_cfg = serde_json::json!({ "custom_data_dir": blocking_file.to_string_lossy() });
        std::fs::write(&cfg_path, bad_cfg.to_string()).expect("write bad path config");
        let info_bad = build_data_storage_info(&default_dir);
        assert!(!info_bad.is_custom);
        assert_eq!(info_bad.active_dir, info_bad.default_dir);

        let sessions_path = default_dir.join("sessions.json");
        atomic_write_pretty_json(&sessions_path, r#"{"version":1,"groups":[],"sessions":[]}"#, "sessions.json")
            .expect("initial valid sessions.json");
        let before = std::fs::read_to_string(&sessions_path).expect("read before");
        assert!(atomic_write_pretty_json(&sessions_path, "{ broken json", "sessions.json").is_err());
        let after = std::fs::read_to_string(&sessions_path).expect("read after");
        assert_eq!(before, after, "failed atomic write must never corrupt existing sessions.json");

        let _ = std::fs::remove_dir_all(&root);
    }
}
