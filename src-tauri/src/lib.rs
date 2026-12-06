pub mod commands;
pub mod services;

use commands::lyrics::lyrics_fetch;
use commands::offline::{offline_delete, offline_download, offline_load};
use commands::recommend::recommend_music;
use commands::search::search_songs;
use commands::spotify::{
    spotify_auth_status, spotify_connect, spotify_disconnect, spotify_fetch_playlist,
    spotify_fetch_track,
};
use commands::storage::{
    listen_history_load, listen_history_save, playback_state_load, playback_state_save,
    playlists_load, playlists_save,
};
use commands::stream::stream_resolve_full_audio;
use commands::tools::{shell_open_external, tools_status};
use commands::trending::trending_music;
use commands::window::{window_close, window_maximize, window_minimize};
use tauri::Manager;

fn mime_type_for_path(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("mp3") => "audio/mpeg",
        Some("m4a") | Some("mp4") => "audio/mp4",
        Some("webm") => "audio/webm",
        Some("ogg") | Some("opus") => "audio/ogg",
        _ => "audio/mpeg",
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if let Ok(dir) = app.path().app_data_dir() {
                commands::storage::init_storage_dir(dir);
            }

            tauri::async_runtime::spawn(async {
                services::innertube::warm_visitor_data().await;
            });

            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            Ok(())
        })
        .register_uri_scheme_protocol("siddtify-offline", |_app, req| {
            if req.method() == "OPTIONS" {
                return tauri::http::Response::builder()
                    .status(tauri::http::StatusCode::NO_CONTENT)
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
                    .header("Access-Control-Allow-Headers", "Range, Content-Type, Accept, Origin")
                    .header("Access-Control-Max-Age", "86400")
                    .body(vec![])
                    .unwrap();
            }

            let path = req.uri().path();
            let raw = path.trim_start_matches('/');
            let raw_id = raw.strip_prefix("track/").unwrap_or(raw);
            let track_id = urlencoding::decode(raw_id)
                .unwrap_or(std::borrow::Cow::Borrowed(raw_id))
                .to_string();

            let store_path = commands::storage::get_storage_dir().join("offline_tracks.json");
            let dl_dir = commands::offline::get_downloads_dir();

            let mut target_file: Option<std::path::PathBuf> = None;
            if let Ok(content) = std::fs::read_to_string(&store_path) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&content) {
                    if let Some(tracks) = val.get("tracks").and_then(|t| t.as_object()) {
                        let clean_id = track_id.strip_prefix("yt:").unwrap_or(&track_id);
                        let yt_id = format!("yt:{}", clean_id);

                        let entry = tracks.get(&track_id)
                            .or_else(|| tracks.get(clean_id))
                            .or_else(|| tracks.get(&yt_id));

                        if let Some(e) = entry {
                            if let Some(file_name) = e.get("file").and_then(|f| f.as_str()) {
                                if let Some(p) = commands::offline::safe_download_path(&dl_dir, file_name) {
                                    if p.is_file() {
                                        target_file = Some(p);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if target_file.is_none() {
                if let Some(clean) = commands::offline::sanitize_offline_id(&track_id) {
                    for ext in commands::offline::OFFLINE_EXTENSIONS {
                        let candidate = format!("{}.{}", clean, ext);
                        if let Some(p) = commands::offline::safe_download_path(&dl_dir, &candidate) {
                            if p.is_file() {
                                target_file = Some(p);
                                break;
                            }
                        }
                    }
                }
            }

            let file_path = match target_file {
                Some(p) => p,
                None => {
                    return tauri::http::Response::builder()
                        .status(tauri::http::StatusCode::NOT_FOUND)
                        .header("Access-Control-Allow-Origin", "*")
                        .body(vec![])
                        .unwrap();
                }
            };

            let content_type = mime_type_for_path(&file_path);

            let mut file = match std::fs::File::open(&file_path) {
                Ok(f) => f,
                Err(_) => {
                    return tauri::http::Response::builder()
                        .status(tauri::http::StatusCode::INTERNAL_SERVER_ERROR)
                        .header("Access-Control-Allow-Origin", "*")
                        .body(vec![])
                        .unwrap();
                }
            };

            let total_len = match file.metadata() {
                Ok(m) => m.len(),
                Err(_) => 0,
            };

            if req.method() == "HEAD" {
                return tauri::http::Response::builder()
                    .status(tauri::http::StatusCode::OK)
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
                    .header("Access-Control-Allow-Headers", "Range, Content-Type, Accept, Origin")
                    .header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges")
                    .header("Content-Type", content_type)
                    .header("Accept-Ranges", "bytes")
                    .header("Content-Length", total_len.to_string())
                    .body(vec![])
                    .unwrap();
            }

            let range_header = req.headers().get("range").and_then(|h| h.to_str().ok());
            const MAX_CHUNK_SIZE: u64 = 512 * 1024;

            if let Some(range_str) = range_header {
                if let Some(bytes_range) = range_str.strip_prefix("bytes=") {
                    let parts: Vec<&str> = bytes_range.split('-').collect();
                    let start = parts.first().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
                    let requested_end = parts
                        .get(1)
                        .filter(|s| !s.is_empty())
                        .and_then(|s| s.parse::<u64>().ok())
                        .unwrap_or_else(|| {
                            start
                                .saturating_add(MAX_CHUNK_SIZE - 1)
                                .min(total_len.saturating_sub(1))
                        });
                    let end = requested_end
                        .min(start.saturating_add(MAX_CHUNK_SIZE - 1))
                        .min(total_len.saturating_sub(1));

                    if start <= end && start < total_len {
                        use std::io::{Read, Seek, SeekFrom};
                        let length = (end - start + 1) as usize;
                        let mut buffer = vec![0u8; length];
                        if file.seek(SeekFrom::Start(start)).is_ok() && file.read_exact(&mut buffer).is_ok() {
                            return tauri::http::Response::builder()
                                .status(tauri::http::StatusCode::PARTIAL_CONTENT)
                                .header("Access-Control-Allow-Origin", "*")
                                .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
                                .header("Access-Control-Allow-Headers", "Range, Content-Type, Accept, Origin")
                                .header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges")
                                .header("Content-Type", content_type)
                                .header("Accept-Ranges", "bytes")
                                .header("Content-Range", format!("bytes {}-{}/{}", start, end, total_len))
                                .header("Content-Length", length.to_string())
                                .body(buffer)
                                .unwrap();
                        }
                    }
                }
            }

            use std::io::Read;
            let mut file_bytes = Vec::with_capacity(total_len as usize);
            let _ = file.read_to_end(&mut file_bytes);

            tauri::http::Response::builder()
                .status(tauri::http::StatusCode::OK)
                .header("Access-Control-Allow-Origin", "*")
                .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
                .header("Access-Control-Allow-Headers", "Range, Content-Type, Accept, Origin")
                .header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges")
                .header("Content-Type", content_type)
                .header("Accept-Ranges", "bytes")
                .header("Content-Length", total_len.to_string())
                .body(file_bytes)
                .unwrap()
        })
        .invoke_handler(tauri::generate_handler![
            window_minimize,
            window_maximize,
            window_close,
            lyrics_fetch,
            stream_resolve_full_audio,
            search_songs,
            trending_music,
            recommend_music,
            spotify_fetch_track,
            spotify_fetch_playlist,
            spotify_auth_status,
            spotify_connect,
            spotify_disconnect,
            playlists_load,
            playlists_save,
            listen_history_load,
            listen_history_save,
            playback_state_load,
            playback_state_save,
            offline_load,
            offline_download,
            offline_delete,
            tools_status,
            shell_open_external,
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
