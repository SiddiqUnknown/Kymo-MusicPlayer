use crate::commands::storage::get_storage_dir;
use crate::services::innertube::{get_download_client, resolve_track_for_download};
use crate::services::ytdlp::{resolve_ytdlp, run_ytdlp};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Emitter};

pub const OFFLINE_EXTENSIONS: [&str; 5] = ["mp3", "m4a", "webm", "ogg", "opus"];
const MAX_OFFLINE_ID_LEN: usize = 120;

pub fn sanitize_offline_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix("yt:").unwrap_or(trimmed).trim();
    if stripped.is_empty() || stripped == "." || stripped == ".." {
        return None;
    }

    let mapped: String = stripped
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(MAX_OFFLINE_ID_LEN)
        .collect();

    let clean = mapped.trim_matches(|c| c == '_' || c == '.');
    if clean.is_empty() || clean == "." || clean == ".." {
        return None;
    }

    Some(clean.to_string())
}

pub fn safe_download_path(dl_dir: &Path, file_name: &str) -> Option<PathBuf> {
    if file_name.is_empty() || file_name.contains('/') || file_name.contains('\\') {
        return None;
    }

    let mut components = Path::new(file_name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(name)), None) => Some(dl_dir.join(name)),
        _ => None,
    }
}

pub fn get_downloads_dir() -> PathBuf {
    let dir = get_storage_dir().join("downloads");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn get_offline_store_path() -> PathBuf {
    get_storage_dir().join("offline_tracks.json")
}

fn read_offline_store() -> HashMap<String, Value> {
    let store_file = get_offline_store_path();
    if let Ok(content) = fs::read_to_string(&store_file) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&content) {
            if let Some(tracks_obj) = parsed.get("tracks").and_then(|t| t.as_object()) {
                let mut map = HashMap::new();
                for (k, v) in tracks_obj {
                    map.insert(k.clone(), v.clone());
                }
                return map;
            }
        }
    }
    HashMap::new()
}

fn write_offline_store(tracks: &HashMap<String, Value>) -> Result<(), String> {
    let store_file = get_offline_store_path();
    let payload = serde_json::json!({
        "version": 1,
        "savedAt": format!("{:?}", std::time::SystemTime::now()),
        "tracks": tracks
    });
    let json_str = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
    fs::write(&store_file, json_str).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn offline_load() -> Result<Value, String> {
    tokio::task::spawn_blocking(|| {
        let stored = read_offline_store();
        let dl_dir = get_downloads_dir();
        let mut valid_tracks = Vec::new();
        let mut dropped_any = false;
        let mut clean_map = HashMap::new();

        for (id, mut entry) in stored {
            let file_name = entry.get("file").and_then(|f| f.as_str()).unwrap_or("");
            if let Some(file_path) = safe_download_path(&dl_dir, file_name) {
                if let Ok(meta) = fs::metadata(&file_path) {
                    if meta.is_file() && meta.len() > 0 {
                        if entry.get("bytes").and_then(|b| b.as_u64()).unwrap_or(0) == 0 {
                            if let Some(obj) = entry.as_object_mut() {
                                obj.insert("bytes".to_string(), serde_json::json!(meta.len()));
                            }
                        }
                        clean_map.insert(id, entry.clone());
                        valid_tracks.push(entry);
                        continue;
                    }
                }
            }
            dropped_any = true;
        }

        if dropped_any {
            let _ = write_offline_store(&clean_map);
        }

        Ok(serde_json::json!({
            "success": true,
            "tracks": valid_tracks
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn has_existing_offline_file(
    stored: &HashMap<String, Value>,
    dl_dir: &Path,
    track_id: &str,
    clean_video_id: &str,
) -> bool {
    if let Some(entry) = stored.get(track_id) {
        if let Some(file_name) = entry.get("file").and_then(|f| f.as_str()) {
            if let Some(p) = safe_download_path(dl_dir, file_name) {
                if let Ok(meta) = fs::metadata(&p) {
                    if meta.is_file() && meta.len() > 0 {
                        return true;
                    }
                }
            }
        }
    }
    for ext in OFFLINE_EXTENSIONS {
        let candidate = format!("{}.{}", clean_video_id, ext);
        if let Some(p) = safe_download_path(dl_dir, &candidate) {
            if let Ok(meta) = fs::metadata(&p) {
                if meta.is_file() && meta.len() > 0 {
                    return true;
                }
            }
        }
    }
    false
}

async fn download_via_innertube(
    app: &AppHandle,
    dl_dir: &Path,
    track_id: &str,
    clean_video_id: &str,
    source_url: Option<&str>,
    title: &str,
    artist: &str,
) -> Result<(String, String, u64, Option<f64>), String> {
    let (resolved_vid, stream) = resolve_track_for_download(source_url, title, artist).await?;
    let safe_ext = if stream.ext.chars().all(|c| c.is_ascii_alphanumeric()) && !stream.ext.is_empty() {
        stream.ext.as_str()
    } else {
        "m4a"
    };
    let file_name = format!("{}.{}", clean_video_id, safe_ext);
    let part_name = format!("{}.{}.part", clean_video_id, safe_ext);
    let final_path = safe_download_path(dl_dir, &file_name)
        .ok_or_else(|| "invalid-download-filename".to_string())?;
    let part_path = safe_download_path(dl_dir, &part_name)
        .ok_or_else(|| "invalid-part-filename".to_string())?;

    let client = get_download_client();
    let mut res = client
        .get(&stream.audio_url)
        .header(reqwest::header::USER_AGENT, &stream.user_agent)
        .send()
        .await
        .map_err(|e| format!("stream-download-request-failed: {}", e))?;

    if !res.status().is_success() {
        return Err(format!("stream-download-status-{}", res.status().as_u16()));
    }

    let total_bytes = res.content_length();
    let mut file = fs::File::create(&part_path)
        .map_err(|e| format!("create-part-file-failed: {}", e))?;

    let mut written: u64 = 0;
    let mut last_emitted_pct: f64 = 15.0;

    let download_result: Result<(), String> = async {
        while let Some(chunk) = res
            .chunk()
            .await
            .map_err(|e| format!("stream-chunk-failed: {}", e))?
        {
            file.write_all(&chunk)
                .map_err(|e| format!("write-chunk-failed: {}", e))?;
            written += chunk.len() as u64;

            if let Some(total) = total_bytes.filter(|&t| t > 0) {
                let pct = (15.0 + (written as f64 / total as f64) * 80.0).min(95.0);
                if pct - last_emitted_pct >= 5.0 {
                    last_emitted_pct = pct;
                    let _ = app.emit(
                        "offline:progress",
                        serde_json::json!({
                            "trackId": track_id,
                            "percent": pct.round(),
                            "status": "downloading"
                        }),
                    );
                }
            }
        }
        file.flush().map_err(|e| format!("flush-part-failed: {}", e))?;
        Ok(())
    }
    .await;

    drop(file);

    if let Err(err) = download_result {
        let _ = fs::remove_file(&part_path);
        return Err(err);
    }

    if written == 0 {
        let _ = fs::remove_file(&part_path);
        return Err("no-file-produced".to_string());
    }

    if final_path.exists() {
        let _ = fs::remove_file(&final_path);
    }
    fs::rename(&part_path, &final_path).map_err(|e| {
        let _ = fs::remove_file(&part_path);
        format!("rename-part-failed: {}", e)
    })?;

    Ok((file_name, resolved_vid, written, stream.duration_secs))
}

#[tauri::command]
pub async fn offline_download(app: AppHandle, payload: Value) -> Result<Value, String> {
    let tracks = payload
        .get("tracks")
        .and_then(|t| t.as_array())
        .cloned()
        .unwrap_or_default();

    let dl_dir = get_downloads_dir();
    let mut stored = read_offline_store();
    let mut downloaded = Vec::new();
    let mut already_have = Vec::new();
    let mut failed = Vec::new();
    let use_ytdlp = resolve_ytdlp().is_some();

    for track in &tracks {
        let track_id = track.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let title = track.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let artist = track.get("artist").and_then(|v| v.as_str()).unwrap_or("");
        let cover = track.get("cover").cloned().unwrap_or(Value::Null);
        let track_duration = track.get("duration").and_then(|v| v.as_f64());

        let Some(clean_video_id) = sanitize_offline_id(track_id) else {
            failed.push(serde_json::json!({ "id": track_id, "reason": "missing-identity" }));
            continue;
        };

        if has_existing_offline_file(&stored, &dl_dir, track_id, &clean_video_id) {
            already_have.push(track.clone());
            continue;
        }

        let _ = app.emit("offline:progress", serde_json::json!({
            "trackId": track_id,
            "percent": 15.0,
            "status": "downloading"
        }));

        let source_url = track
            .get("sourcePageUrl")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if use_ytdlp {
            let file_name = format!("{}.mp3", clean_video_id);
            let Some(out_path) = safe_download_path(&dl_dir, &file_name) else {
                failed.push(serde_json::json!({ "id": track_id, "reason": "missing-identity" }));
                continue;
            };
            let out_template = dl_dir
                .join(format!("{}.%(ext)s", clean_video_id))
                .to_string_lossy()
                .to_string();
            let target = match source_url {
                Some(src) => src.to_string(),
                None => format!("ytsearch1:{} {}", title, artist),
            };

            let args = [
                "-x",
                "--audio-format",
                "mp3",
                "--audio-quality",
                "0",
                "-o",
                &out_template,
                &target,
            ];

            match run_ytdlp(&args).await {
                Ok(_) => {
                    let bytes = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
                    let entry = serde_json::json!({
                        "id": track_id,
                        "title": title,
                        "artist": artist,
                        "cover": cover,
                        "duration": track_duration.map(|d| d.round() as i64).unwrap_or(0),
                        "file": file_name,
                        "videoId": clean_video_id,
                        "bytes": bytes,
                        "savedAt": format!("{:?}", std::time::SystemTime::now())
                    });

                    stored.insert(track_id.to_string(), entry.clone());
                    downloaded.push(entry);

                    let _ = app.emit("offline:progress", serde_json::json!({
                        "trackId": track_id,
                        "percent": 100.0,
                        "status": "done"
                    }));
                }
                Err(e) => {
                    failed.push(serde_json::json!({
                        "id": track_id,
                        "reason": "download-threw",
                        "error": e
                    }));
                }
            }
        } else {
            match download_via_innertube(
                &app,
                &dl_dir,
                track_id,
                &clean_video_id,
                source_url,
                title,
                artist,
            )
            .await
            {
                Ok((file_name, resolved_vid, bytes, stream_duration)) => {
                    let final_duration = track_duration
                        .filter(|&d| d > 0.0)
                        .or(stream_duration)
                        .map(|d| d.round() as i64)
                        .unwrap_or(0);
                    let entry = serde_json::json!({
                        "id": track_id,
                        "title": title,
                        "artist": artist,
                        "cover": cover,
                        "duration": final_duration,
                        "file": file_name,
                        "videoId": resolved_vid,
                        "bytes": bytes,
                        "savedAt": format!("{:?}", std::time::SystemTime::now())
                    });

                    stored.insert(track_id.to_string(), entry.clone());
                    downloaded.push(entry);

                    let _ = app.emit("offline:progress", serde_json::json!({
                        "trackId": track_id,
                        "percent": 100.0,
                        "status": "done"
                    }));
                }
                Err(e) => {
                    failed.push(serde_json::json!({
                        "id": track_id,
                        "reason": "download-threw",
                        "error": e
                    }));
                }
            }
        }
    }

    let _ = write_offline_store(&stored);

    Ok(serde_json::json!({
        "ok": true,
        "downloaded": downloaded,
        "alreadyHave": already_have,
        "failed": failed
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
    let mut stored = read_offline_store();
    let mut removed = Vec::new();
    let failed: Vec<Value> = Vec::new();

    for id_val in &ids {
        if let Some(id_str) = id_val.as_str() {
            if let Some(entry) = stored.remove(id_str) {
                if let Some(file_name) = entry.get("file").and_then(|f| f.as_str()) {
                    if let Some(file_path) = safe_download_path(&dl_dir, file_name) {
                        let _ = fs::remove_file(file_path);
                    }
                }
                removed.push(id_str.to_string());
            } else if let Some(clean_id) = sanitize_offline_id(id_str) {
                for ext in OFFLINE_EXTENSIONS {
                    let candidate = format!("{}.{}", clean_id, ext);
                    if let Some(possible_file) = safe_download_path(&dl_dir, &candidate) {
                        if possible_file.is_file() {
                            let _ = fs::remove_file(possible_file);
                            removed.push(id_str.to_string());
                            break;
                        }
                    }
                }
            }
        }
    }

    let _ = write_offline_store(&stored);

    Ok(serde_json::json!({
        "ok": true,
        "removed": removed,
        "failed": failed
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_offline_id_accepts_valid_and_maps_unsafe_chars() {
        assert_eq!(sanitize_offline_id("yt:abc123"), Some("abc123".to_string()));
        assert_eq!(
            sanitize_offline_id("spotify:track:xyz"),
            Some("spotify_track_xyz".to_string())
        );
        assert_eq!(sanitize_offline_id("AC/DC"), Some("AC_DC".to_string()));
        assert_eq!(
            sanitize_offline_id("../../etc/passwd"),
            Some("etc_passwd".to_string())
        );
        assert_eq!(
            sanitize_offline_id(&"a".repeat(200)).map(|s| s.len()),
            Some(MAX_OFFLINE_ID_LEN)
        );
    }

    #[test]
    fn sanitize_offline_id_rejects_traversal_and_empty_inputs() {
        assert_eq!(sanitize_offline_id(""), None);
        assert_eq!(sanitize_offline_id("   "), None);
        assert_eq!(sanitize_offline_id("."), None);
        assert_eq!(sanitize_offline_id(".."), None);
        assert_eq!(sanitize_offline_id("../.."), None);
        assert_eq!(sanitize_offline_id("/"), None);
        assert_eq!(sanitize_offline_id("\\"), None);
        assert_eq!(sanitize_offline_id("___"), None);
        assert_eq!(sanitize_offline_id("yt:.."), None);
    }

    #[test]
    fn safe_download_path_blocks_traversal_and_absolute_paths() {
        let dl_dir = Path::new("/tmp/siddtify-downloads");
        assert_eq!(
            safe_download_path(dl_dir, "abc123.m4a"),
            Some(dl_dir.join("abc123.m4a"))
        );
        assert_eq!(safe_download_path(dl_dir, ""), None);
        assert_eq!(safe_download_path(dl_dir, "."), None);
        assert_eq!(safe_download_path(dl_dir, ".."), None);
        assert_eq!(safe_download_path(dl_dir, "../secret.mp3"), None);
        assert_eq!(safe_download_path(dl_dir, "sub/file.mp3"), None);
        assert_eq!(safe_download_path(dl_dir, "sub\\file.mp3"), None);
        assert_eq!(safe_download_path(dl_dir, "/etc/passwd"), None);
        assert_eq!(safe_download_path(dl_dir, "C:\\Windows\\win.ini"), None);
    }
}
