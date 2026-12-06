use directories::ProjectDirs;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;

static APP_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init_storage_dir(dir: PathBuf) {
    let _ = fs::create_dir_all(&dir);
    let _ = APP_DATA_DIR.set(dir);
}

pub fn get_storage_dir() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        let p = PathBuf::from(appdata).join("SiddTify");
        let _ = fs::create_dir_all(&p);
        return p;
    }
    if let Some(dir) = APP_DATA_DIR.get() {
        let _ = fs::create_dir_all(dir);
        return dir.clone();
    }
    if let Some(proj_dirs) = ProjectDirs::from("com", "siddtify", "SiddTify") {
        let dir = proj_dirs.data_dir().to_path_buf();
        let _ = fs::create_dir_all(&dir);
        return dir;
    }
    let fallback = PathBuf::from("./data");
    let _ = fs::create_dir_all(&fallback);
    fallback
}

#[tauri::command]
pub async fn playlists_load() -> Result<Value, String> {
    tokio::task::spawn_blocking(|| {
        let file = get_storage_dir().join("playlists.json");
        if file.is_file() {
            if let Ok(content) = fs::read_to_string(&file) {
                if let Ok(val) = serde_json::from_str::<Value>(&content) {
                    let playlists = if let Some(arr) = val.get("playlists").and_then(|p| p.as_array()) {
                        Value::Array(arr.clone())
                    } else if val.is_array() {
                        val
                    } else {
                        Value::Array(vec![])
                    };

                    return Ok(serde_json::json!({
                        "status": "loaded",
                        "playlists": playlists,
                        "path": file.to_string_lossy()
                    }));
                }
            }
        }

        Ok(serde_json::json!({
            "status": "empty",
            "playlists": [],
            "path": file.to_string_lossy()
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn playlists_save(payload: Value) -> Result<Value, String> {
    let file = get_storage_dir().join("playlists.json");
    let playlists_val = if let Some(arr) = payload.get("playlists") {
        arr.clone()
    } else if payload.is_array() {
        payload
    } else {
        serde_json::json!([])
    };

    let store_payload = serde_json::json!({
        "version": 1,
        "savedAt": chrono_iso_now(),
        "playlists": playlists_val
    });

    let json_str = serde_json::to_string_pretty(&store_payload).map_err(|e| e.to_string())?;
    fs::write(&file, json_str).map_err(|e| e.to_string())?;

    Ok(serde_json::json!({
        "ok": true,
        "path": file.to_string_lossy()
    }))
}

#[tauri::command]
pub async fn listen_history_load() -> Result<Value, String> {
    tokio::task::spawn_blocking(|| {
        let file = get_storage_dir().join("listen_history.json");
        if file.is_file() {
            if let Ok(content) = fs::read_to_string(&file) {
                if let Ok(val) = serde_json::from_str::<Value>(&content) {
                    let plays = val.get("plays").cloned().unwrap_or_else(|| serde_json::json!([]));
                    let played = val.get("played").cloned().unwrap_or_else(|| serde_json::json!([]));
                    return Ok(serde_json::json!({
                        "status": "loaded",
                        "plays": plays,
                        "played": played,
                        "path": file.to_string_lossy()
                    }));
                }
            }
        }

        Ok(serde_json::json!({
            "status": "empty",
            "plays": [],
            "played": [],
            "path": file.to_string_lossy()
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn listen_history_save(payload: Value) -> Result<Value, String> {
    let file = get_storage_dir().join("listen_history.json");
    let plays = payload.get("plays").cloned().unwrap_or_else(|| serde_json::json!([]));
    let played = payload.get("played").cloned().unwrap_or_else(|| serde_json::json!([]));

    let store_payload = serde_json::json!({
        "version": 1,
        "savedAt": chrono_iso_now(),
        "plays": plays,
        "played": played
    });

    let json_str = serde_json::to_string_pretty(&store_payload).map_err(|e| e.to_string())?;
    fs::write(&file, json_str).map_err(|e| e.to_string())?;

    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command]
pub async fn playback_state_load() -> Result<Value, String> {
    tokio::task::spawn_blocking(|| {
        let file = get_storage_dir().join("playback_state.json");
        if file.is_file() {
            if let Ok(content) = fs::read_to_string(&file) {
                if let Ok(val) = serde_json::from_str::<Value>(&content) {
                    let state = val
                        .get("state")
                        .filter(|s| s.is_object())
                        .cloned()
                        .or_else(|| if val.is_object() && val.get("currentTrack").is_some() { Some(val) } else { None });
                    if let Some(state_val) = state {
                        return Ok(serde_json::json!({
                            "status": "loaded",
                            "state": state_val,
                            "path": file.to_string_lossy()
                        }));
                    }
                }
            }
        }

        Ok(serde_json::json!({
            "status": "empty",
            "state": Value::Null,
            "path": file.to_string_lossy()
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn playback_state_save(payload: Value) -> Result<Value, String> {
    let file = get_storage_dir().join("playback_state.json");
    let state = payload.get("state").cloned().unwrap_or(payload);

    let store_payload = serde_json::json!({
        "version": 1,
        "savedAt": chrono_iso_now(),
        "state": state
    });

    let json_str = serde_json::to_string_pretty(&store_payload).map_err(|e| e.to_string())?;
    let tmp_file = get_storage_dir().join("playback_state.json.tmp");
    if fs::write(&tmp_file, &json_str).is_ok() && fs::rename(&tmp_file, &file).is_ok() {
        return Ok(serde_json::json!({
            "ok": true,
            "path": file.to_string_lossy()
        }));
    }
    let _ = fs::remove_file(&tmp_file);
    fs::write(&file, json_str).map_err(|e| e.to_string())?;

    Ok(serde_json::json!({
        "ok": true,
        "path": file.to_string_lossy()
    }))
}

fn chrono_iso_now() -> String {
    use std::time::SystemTime;
    let now = SystemTime::now();
    let duration = now.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default();
    format!("{}.{:03}Z", duration.as_secs(), duration.subsec_millis())
}
