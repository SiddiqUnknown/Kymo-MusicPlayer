use directories::ProjectDirs;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

fn get_storage_dir() -> PathBuf {
    if let Some(proj_dirs) = ProjectDirs::from("com", "siddtify", "SiddTify") {
        let dir = proj_dirs.data_dir().to_path_buf();
        let _ = fs::create_dir_all(&dir);
        dir
    } else {
        let fallback = PathBuf::from("./data");
        let _ = fs::create_dir_all(&fallback);
        fallback
    }
}

#[tauri::command]
pub fn playlists_load() -> Result<Value, String> {
    let file = get_storage_dir().join("playlists.json");
    if file.is_file() {
        if let Ok(content) = fs::read_to_string(&file) {
            if let Ok(val) = serde_json::from_str::<Value>(&content) {
                return Ok(serde_json::json!({
                    "success": true,
                    "playlists": val
                }));
            }
        }
    }

    Ok(serde_json::json!({
        "success": true,
        "playlists": []
    }))
}

#[tauri::command]
pub fn playlists_save(payload: Value) -> Result<Value, String> {
    let file = get_storage_dir().join("playlists.json");
    let playlists = payload.get("playlists").unwrap_or(&payload);
    let json_str = serde_json::to_string_pretty(playlists).map_err(|e| e.to_string())?;
    fs::write(&file, json_str).map_err(|e| e.to_string())?;

    Ok(serde_json::json!({ "success": true }))
}

#[tauri::command]
pub fn listen_history_load() -> Result<Value, String> {
    let file = get_storage_dir().join("listen-history.json");
    if file.is_file() {
        if let Ok(content) = fs::read_to_string(&file) {
            if let Ok(val) = serde_json::from_str::<Value>(&content) {
                return Ok(serde_json::json!({
                    "success": true,
                    "data": val
                }));
            }
        }
    }

    Ok(serde_json::json!({
        "success": true,
        "data": { "plays": [], "played": [] }
    }))
}

#[tauri::command]
pub fn listen_history_save(payload: Value) -> Result<Value, String> {
    let file = get_storage_dir().join("listen-history.json");
    let json_str = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
    fs::write(&file, json_str).map_err(|e| e.to_string())?;

    Ok(serde_json::json!({ "success": true }))
}
