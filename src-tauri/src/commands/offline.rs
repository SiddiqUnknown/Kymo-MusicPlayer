use crate::commands::storage::get_storage_dir;
use crate::services::innertube::{
    get_download_client, invalidate_visitor_data, reset_api_client, reset_download_client,
    resolve_innertube_stream, resolve_track_for_download,
};
use crate::services::ytdlp::{resolve_ytdlp, run_ytdlp_with_progress};
use reqwest::StatusCode;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

pub const OFFLINE_EXTENSIONS: [&str; 5] = ["mp3", "m4a", "webm", "ogg", "opus"];
const MAX_OFFLINE_ID_LEN: usize = 120;
const DOWNLOAD_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
const CHUNK_IO_TIMEOUT: Duration = Duration::from_secs(35);
const MAX_CONSECUTIVE_ERRORS: usize = 6;
const MAX_URL_REFRESHES: usize = 2;
const MAX_FULL_BODY_ATTEMPTS: usize = 3;

pub fn can_resume_refreshed_stream(
    old_ext: &str,
    old_mime: &str,
    old_total: Option<u64>,
    new_ext: &str,
    new_mime: &str,
    new_total: Option<u64>,
) -> bool {
    old_ext == new_ext
        && old_mime == new_mime
        && old_total.is_some()
        && old_total == new_total
}

pub fn parse_content_range_total(header_val: &str) -> Option<u64> {
    let trimmed = header_val.trim();
    if trimmed.len() <= 6 || !trimmed[..6].eq_ignore_ascii_case("bytes ") {
        return None;
    }
    let rest = trimmed[6..].trim();
    let (range_part, total_part) = rest.split_once('/')?;
    if total_part.contains('/') {
        return None;
    }
    let (start_str, end_str) = range_part.trim().split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = end_str.trim().parse::<u64>().ok()?;
    if start > end {
        return None;
    }
    let total_trimmed = total_part.trim();
    if total_trimmed == "*" {
        return None;
    }
    total_trimmed.parse::<u64>().ok().filter(|&t| t > 0)
}

pub fn compute_download_percent(written: u64, total: Option<u64>) -> f64 {
    match total.filter(|&t| t > 0) {
        Some(t) => (5.0 + (written as f64 / t as f64) * 94.0).clamp(5.0, 99.0),
        None => 5.0,
    }
}

fn sanitize_stream_ext(ext: &str) -> &str {
    if !ext.is_empty() && ext.chars().all(|c| c.is_ascii_alphanumeric()) {
        ext
    } else {
        "m4a"
    }
}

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
    let (resolved_vid, mut stream) = resolve_track_for_download(source_url, title, artist).await?;
    let _ = app.emit(
        "offline:progress",
        serde_json::json!({
            "trackId": track_id,
            "percent": 5.0,
            "status": "downloading"
        }),
    );

    let safe_ext = sanitize_stream_ext(&stream.ext).to_string();
    let mut file_name = format!("{}.{}", clean_video_id, safe_ext);
    let part_name = format!("{}.{}.part", clean_video_id, safe_ext);
    let mut final_path = safe_download_path(dl_dir, &file_name)
        .ok_or_else(|| "invalid-download-filename".to_string())?;
    let mut part_path = safe_download_path(dl_dir, &part_name)
        .ok_or_else(|| "invalid-part-filename".to_string())?;

    let mut file = Some(
        OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part_path)
            .map_err(|e| format!("create-part-file-failed: {}", e))?,
    );

    let mut written: u64 = 0;
    let mut high_water_written: u64 = 0;
    let mut total_bytes: Option<u64> = stream.content_length;
    let mut last_emitted_pct: f64 = 5.0;
    let mut consecutive_errors: usize = 0;
    let mut url_refreshes: usize = 0;
    let mut full_body_attempts: usize = 0;

    let download_result: Result<(), String> = async {
        while total_bytes.map(|t| written < t).unwrap_or(true) {
            let range_end = total_bytes
                .map(|t| (written + DOWNLOAD_CHUNK_BYTES - 1).min(t.saturating_sub(1)))
                .unwrap_or(written + DOWNLOAD_CHUNK_BYTES - 1);
            let range_header = format!("bytes={}-{}", written, range_end);

            let client = get_download_client();
            let send_fut = client
                .get(&stream.audio_url)
                .header(reqwest::header::USER_AGENT, &stream.user_agent)
                .header(reqwest::header::RANGE, range_header)
                .send();

            let mut res = match tokio::time::timeout(CHUNK_IO_TIMEOUT, send_fut).await {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    consecutive_errors += 1;
                    if consecutive_errors <= MAX_CONSECUTIVE_ERRORS {
                        reset_download_client();
                        tokio::time::sleep(Duration::from_secs((consecutive_errors as u64).min(5)))
                            .await;
                        continue;
                    }
                    return Err(format!("stream-download-request-failed: {}", e));
                }
                Err(_) => {
                    consecutive_errors += 1;
                    if consecutive_errors <= MAX_CONSECUTIVE_ERRORS {
                        reset_download_client();
                        tokio::time::sleep(Duration::from_secs((consecutive_errors as u64).min(5)))
                            .await;
                        continue;
                    }
                    return Err("stream-download-timeout".to_string());
                }
            };

            let status = res.status();

            if status == StatusCode::RANGE_NOT_SATISFIABLE {
                if written > 0 && total_bytes.map(|t| written >= t).unwrap_or(true) {
                    break;
                }
                return Err("stream-download-status-416".to_string());
            }

            if status == StatusCode::FORBIDDEN || status == StatusCode::GONE {
                if url_refreshes < MAX_URL_REFRESHES {
                    url_refreshes += 1;
                    invalidate_visitor_data();
                    reset_api_client();
                    reset_download_client();
                    let new_stream = resolve_innertube_stream(&resolved_vid)
                        .await
                        .map_err(|e| format!("stream-refresh-failed: {}", e))?;

                    let ext_changed = new_stream.ext != stream.ext;
                    let can_resume = can_resume_refreshed_stream(
                        &stream.ext,
                        &stream.mime_type,
                        total_bytes,
                        &new_stream.ext,
                        &new_stream.mime_type,
                        new_stream.content_length,
                    );

                    if ext_changed || (written > 0 && !can_resume) {
                        if ext_changed {
                            let new_ext = sanitize_stream_ext(&new_stream.ext).to_string();
                            let new_file_name = format!("{}.{}", clean_video_id, new_ext);
                            let new_part_name = format!("{}.{}.part", clean_video_id, new_ext);
                            let new_final_path = safe_download_path(dl_dir, &new_file_name)
                                .ok_or_else(|| "invalid-download-filename".to_string())?;
                            let new_part_path = safe_download_path(dl_dir, &new_part_name)
                                .ok_or_else(|| "invalid-part-filename".to_string())?;

                            file = None;
                            let _ = fs::remove_file(&part_path);
                            file = Some(
                                OpenOptions::new()
                                    .create(true)
                                    .write(true)
                                    .truncate(true)
                                    .open(&new_part_path)
                                    .map_err(|e| format!("create-part-file-failed: {}", e))?,
                            );
                            file_name = new_file_name;
                            final_path = new_final_path;
                            part_path = new_part_path;
                        } else if let Some(f) = file.as_mut() {
                            f.seek(SeekFrom::Start(0))
                                .map_err(|e| format!("seek-part-failed: {}", e))?;
                            f.set_len(0)
                                .map_err(|e| format!("truncate-part-failed: {}", e))?;
                        }
                        written = 0;
                        high_water_written = 0;
                        total_bytes = new_stream.content_length;
                        last_emitted_pct = 5.0;
                    } else if written == 0 {
                        total_bytes = new_stream.content_length;
                    }

                    stream = new_stream;
                    consecutive_errors = 0;
                    continue;
                }
                return Err(format!("stream-download-status-{}", status.as_u16()));
            }

            if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
                consecutive_errors += 1;
                if consecutive_errors <= MAX_CONSECUTIVE_ERRORS {
                    reset_download_client();
                    tokio::time::sleep(Duration::from_secs((consecutive_errors as u64).min(5)))
                        .await;
                    continue;
                }
                return Err(format!("stream-download-status-{}", status.as_u16()));
            }

            if status == StatusCode::OK {
                full_body_attempts += 1;
                if written > 0 {
                    if let Some(f) = file.as_mut() {
                        f.seek(SeekFrom::Start(0))
                            .map_err(|e| format!("seek-part-failed: {}", e))?;
                        f.set_len(0)
                            .map_err(|e| format!("truncate-part-failed: {}", e))?;
                    }
                    written = 0;
                    last_emitted_pct = 5.0;
                }
                total_bytes = res.content_length().filter(|&c| c > 0).or(total_bytes);

                let mut read_error: Option<String> = None;
                loop {
                    match tokio::time::timeout(CHUNK_IO_TIMEOUT, res.chunk()).await {
                        Ok(Ok(Some(chunk))) => {
                            if !chunk.is_empty() {
                                if let Some(f) = file.as_mut() {
                                    f.write_all(&chunk)
                                        .map_err(|e| format!("write-chunk-failed: {}", e))?;
                                }
                                written += chunk.len() as u64;
                                if written > high_water_written {
                                    high_water_written = written;
                                    consecutive_errors = 0;
                                }
                                let pct = compute_download_percent(written, total_bytes);
                                if pct - last_emitted_pct >= 2.0 {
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
                        Ok(Ok(None)) => break,
                        Ok(Err(e)) => {
                            read_error = Some(format!("stream-chunk-failed: {}", e));
                            break;
                        }
                        Err(_) => {
                            read_error = Some("stream-chunk-timeout".to_string());
                            break;
                        }
                    }
                }

                if let Some(err_msg) = read_error {
                    consecutive_errors += 1;
                    if full_body_attempts >= MAX_FULL_BODY_ATTEMPTS
                        || consecutive_errors > MAX_CONSECUTIVE_ERRORS
                    {
                        return Err(err_msg);
                    }
                    reset_download_client();
                    tokio::time::sleep(Duration::from_secs((consecutive_errors as u64).min(5)))
                        .await;
                    continue;
                }

                if total_bytes.map(|t| written >= t).unwrap_or(true) {
                    break;
                }

                consecutive_errors += 1;
                if full_body_attempts >= MAX_FULL_BODY_ATTEMPTS
                    || consecutive_errors > MAX_CONSECUTIVE_ERRORS
                {
                    return Err(format!(
                        "incomplete-download-{}-of-{}",
                        written,
                        total_bytes.unwrap_or(0)
                    ));
                }
                reset_download_client();
                tokio::time::sleep(Duration::from_secs((consecutive_errors as u64).min(5))).await;
                continue;
            }

            if status == StatusCode::PARTIAL_CONTENT {
                if total_bytes.is_none() {
                    if let Some(cr_val) = res
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|h| h.to_str().ok())
                    {
                        total_bytes = parse_content_range_total(cr_val);
                    }
                }

                let mut chunk_received: u64 = 0;
                let mut read_error: Option<String> = None;
                loop {
                    match tokio::time::timeout(CHUNK_IO_TIMEOUT, res.chunk()).await {
                        Ok(Ok(Some(chunk))) => {
                            if !chunk.is_empty() {
                                if let Some(f) = file.as_mut() {
                                    f.write_all(&chunk)
                                        .map_err(|e| format!("write-chunk-failed: {}", e))?;
                                }
                                let n = chunk.len() as u64;
                                written += n;
                                chunk_received += n;
                                if written > high_water_written {
                                    high_water_written = written;
                                    consecutive_errors = 0;
                                }
                                let pct = compute_download_percent(written, total_bytes);
                                if pct - last_emitted_pct >= 2.0 {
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
                        Ok(Ok(None)) => break,
                        Ok(Err(e)) => {
                            read_error = Some(format!("stream-chunk-failed: {}", e));
                            break;
                        }
                        Err(_) => {
                            read_error = Some("stream-chunk-timeout".to_string());
                            break;
                        }
                    }
                }

                if let Some(err_msg) = read_error {
                    consecutive_errors += 1;
                    if consecutive_errors <= MAX_CONSECUTIVE_ERRORS {
                        reset_download_client();
                        tokio::time::sleep(Duration::from_secs((consecutive_errors as u64).min(5)))
                            .await;
                        continue;
                    }
                    return Err(err_msg);
                }

                if chunk_received == 0 {
                    if total_bytes.is_none() {
                        break;
                    }
                    consecutive_errors += 1;
                    if consecutive_errors <= MAX_CONSECUTIVE_ERRORS {
                        reset_download_client();
                        tokio::time::sleep(Duration::from_secs((consecutive_errors as u64).min(5)))
                            .await;
                        continue;
                    }
                    return Err("stream-empty-chunk".to_string());
                }

                if total_bytes.is_none() && chunk_received < DOWNLOAD_CHUNK_BYTES {
                    break;
                }
                continue;
            }

            return Err(format!("stream-download-status-{}", status.as_u16()));
        }

        if let Some(f) = file.as_mut() {
            f.flush().map_err(|e| format!("flush-part-failed: {}", e))?;
        }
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

    if let Some(total) = total_bytes {
        if written < total {
            let _ = fs::remove_file(&part_path);
            return Err(format!("incomplete-download-{}-of-{}", written, total));
        }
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
            let _ = app.emit(
                "offline:progress",
                serde_json::json!({
                    "trackId": track_id,
                    "percent": 0.0,
                    "status": "failed"
                }),
            );
            failed.push(serde_json::json!({ "id": track_id, "reason": "missing-identity" }));
            continue;
        };

        if has_existing_offline_file(&stored, &dl_dir, track_id, &clean_video_id) {
            let _ = app.emit(
                "offline:progress",
                serde_json::json!({
                    "trackId": track_id,
                    "percent": 100.0,
                    "status": "done"
                }),
            );
            already_have.push(track.clone());
            continue;
        }

        let _ = app.emit(
            "offline:progress",
            serde_json::json!({
                "trackId": track_id,
                "percent": 0.0,
                "status": "downloading"
            }),
        );

        let source_url = track
            .get("sourcePageUrl")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if use_ytdlp {
            let file_name = format!("{}.mp3", clean_video_id);
            let Some(out_path) = safe_download_path(&dl_dir, &file_name) else {
                let _ = app.emit(
                    "offline:progress",
                    serde_json::json!({
                        "trackId": track_id,
                        "percent": 0.0,
                        "status": "failed"
                    }),
                );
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
                "--no-playlist",
                "--retries",
                "5",
                "--fragment-retries",
                "5",
                "--newline",
                "--progress",
                "-x",
                "--audio-format",
                "mp3",
                "--audio-quality",
                "0",
                "-o",
                &out_template,
                &target,
            ];

            let mut last_ytdlp_pct: f64 = 0.0;
            let ytdlp_result = run_ytdlp_with_progress(&args, |raw_pct| {
                let mapped = (5.0 + (raw_pct / 100.0) * 93.0).clamp(5.0, 98.0);
                if mapped - last_ytdlp_pct >= 2.0 {
                    last_ytdlp_pct = mapped;
                    let _ = app.emit(
                        "offline:progress",
                        serde_json::json!({
                            "trackId": track_id,
                            "percent": mapped.round(),
                            "status": "downloading"
                        }),
                    );
                }
            })
            .await;

            match ytdlp_result {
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
                    let _ = write_offline_store(&stored);
                    downloaded.push(entry.clone());

                    let _ = app.emit(
                        "offline:progress",
                        serde_json::json!({
                            "trackId": track_id,
                            "percent": 100.0,
                            "status": "done",
                            "track": entry
                        }),
                    );
                }
                Err(e) => {
                    let _ = app.emit(
                        "offline:progress",
                        serde_json::json!({
                            "trackId": track_id,
                            "percent": 0.0,
                            "status": "failed"
                        }),
                    );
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
                    let _ = write_offline_store(&stored);
                    downloaded.push(entry.clone());

                    let _ = app.emit(
                        "offline:progress",
                        serde_json::json!({
                            "trackId": track_id,
                            "percent": 100.0,
                            "status": "done",
                            "track": entry
                        }),
                    );
                }
                Err(e) => {
                    let _ = app.emit(
                        "offline:progress",
                        serde_json::json!({
                            "trackId": track_id,
                            "percent": 0.0,
                            "status": "failed"
                        }),
                    );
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

    #[test]
    fn parse_content_range_total_handles_valid_wildcard_and_invalid_headers() {
        assert_eq!(parse_content_range_total("bytes 0-4194303/94371840"), Some(94_371_840));
        assert_eq!(parse_content_range_total("BYTES 4194304-8388607/94371840"), Some(94_371_840));
        assert_eq!(parse_content_range_total("bytes 0-1023/*"), None);
        assert_eq!(parse_content_range_total("bytes 0-1023/0"), None);
        assert_eq!(parse_content_range_total("bytes 100-50/1000"), None);
        assert_eq!(parse_content_range_total("items 0-10/100"), None);
        assert_eq!(parse_content_range_total("invalid"), None);
        assert_eq!(parse_content_range_total(""), None);
    }

    #[test]
    fn compute_download_percent_maps_and_clamps_range() {
        assert_eq!(compute_download_percent(0, None), 5.0);
        assert_eq!(compute_download_percent(1024, None), 5.0);
        assert_eq!(compute_download_percent(1024, Some(0)), 5.0);
        assert_eq!(compute_download_percent(0, Some(1000)), 5.0);
        assert_eq!(compute_download_percent(500, Some(1000)), 52.0);
        assert_eq!(compute_download_percent(1000, Some(1000)), 99.0);
        assert_eq!(compute_download_percent(1500, Some(1000)), 99.0);
    }

    #[test]
    fn can_resume_refreshed_stream_requires_exact_format_and_known_length() {
        assert!(can_resume_refreshed_stream(
            "m4a",
            "audio/mp4",
            Some(94_371_840),
            "m4a",
            "audio/mp4",
            Some(94_371_840),
        ));
        assert!(!can_resume_refreshed_stream(
            "m4a",
            "audio/mp4",
            None,
            "m4a",
            "audio/mp4",
            None,
        ));
        assert!(!can_resume_refreshed_stream(
            "m4a",
            "audio/mp4",
            Some(94_371_840),
            "m4a",
            "audio/mp4",
            None,
        ));
        assert!(!can_resume_refreshed_stream(
            "m4a",
            "audio/mp4",
            Some(94_371_840),
            "m4a",
            "audio/mp4",
            Some(90_000_000),
        ));
        assert!(!can_resume_refreshed_stream(
            "m4a",
            "audio/mp4",
            Some(94_371_840),
            "m4a",
            "video/mp4",
            Some(94_371_840),
        ));
        assert!(!can_resume_refreshed_stream(
            "m4a",
            "audio/mp4",
            Some(94_371_840),
            "webm",
            "audio/webm",
            Some(94_371_840),
        ));
    }
}
