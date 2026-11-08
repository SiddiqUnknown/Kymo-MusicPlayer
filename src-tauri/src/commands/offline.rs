use crate::services::ytdlp::run_ytdlp;
use directories::ProjectDirs;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Emitter};

fn get_downloads_dir() -> PathBuf {
    if let Some(proj_dirs) = ProjectDirs::from("com", "siddtify", "SiddTify") {
        let dir = proj_dirs.data_dir().join("downloads");
        let _ = fs::create_dir_all(&dir);
        dir
    } else {
        let fallback = PathBuf::from("./downloads");
        let _ = fs::create_dir_all(&fallback);
        fallback
    }
}

#[tauri::command]
pub fn offline_load() -> Result<Value, String> {
    let index_file = get_downloads_dir().join("index.json");
    if index_file.is_file() {
        if let Ok(content) = fs::read_to_string(&index_file) {
            if let Ok(val) = serde_json::from_str::<Value>(&content) {
                return Ok(serde_json::json!({
                    "success": true,
                    "tracks": val
                }));
            }
        }
    }

    Ok(serde_json::json!({
        "success": true,
        "tracks": []
    }))
}

#[tauri::command]
pub async fn offline_download(app: AppHandle, payload: Value) -> Result<Value, String> {
    let tracks = payload
        .get("tracks")
        .and_then(|t| t.as_array())
        .cloned()
        .unwrap_or_default();

    let dl_dir = get_downloads_dir();
    let mut downloaded = Vec::new();

    for track in &tracks {
        let title = track.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let artist = track.get("artist").and_then(|v| v.as_str()).unwrap_or("");
        let track_id = track.get("id").and_then(|v| v.as_str()).unwrap_or("track");

        let out_template = dl_dir.join(format!("{}.%(ext)s", track_id)).to_string_lossy().to_string();
        let target = format!("ytsearch1:{} {}", title, artist);

        let _ = app.emit("offline:progress", serde_json::json!({
            "trackId": track_id,
            "percent": 10.0,
            "status": "downloading"
        }));

        let args = [
            "-x",
            "--audio-format",
            "mp3",
            "-o",
            &out_template,
            &target,
        ];

        if run_ytdlp(&args).await.is_ok() {
            downloaded.push(track.clone());
            let _ = app.emit("offline:progress", serde_json::json!({
                "trackId": track_id,
                "percent": 100.0,
                "status": "done"
            }));
        }
    }

    // Update index.json
    let index_file = dl_dir.join("index.json");
    let _ = fs::write(&index_file, serde_json::to_string(&downloaded).unwrap_or_default());

    Ok(serde_json::json!({
        "ok": true,
        "downloaded": downloaded,
        "alreadyHave": [],
        "failed": []
    }))
}

#[tauri::command]
pub fn offline_delete(payload: Value) -> Result<Value, String> {
    let ids = payload
        .get("ids")
        .and_then(|i| i.as_array())
        .cloned()
        .unwrap_or_default();

    let dl_dir = get_downloads_dir();
    let mut removed = Vec::new();

    for id_val in &ids {
        if let Some(id_str) = id_val.as_str() {
            let possible_file = dl_dir.join(format!("{}.mp3", id_str));
            if possible_file.is_file() {
                let _ = fs::remove_file(possible_file);
                removed.push(id_str.to_string());
            }
        }
    }

    Ok(serde_json::json!({
        "ok": true,
        "removed": removed,
        "failed": []
    }))
}
