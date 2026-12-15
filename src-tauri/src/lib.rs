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

/// What a single `Range: bytes=...` request asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum RangeParse {
    /// Inclusive byte window inside the file.
    Valid { start: u64, end: u64 },
    /// Syntactically fine, but the file has no byte in that window (HTTP 416).
    Unsatisfiable,
    /// Not a range this server understands; caller should serve the whole file.
    Invalid,
}

/// Parse `bytes=start-end`, `bytes=start-` or `bytes=-suffix` into an
/// inclusive window, capped to `max_chunk_size` bytes.
pub fn parse_byte_range(range_header: &str, total_len: u64, max_chunk_size: u64) -> RangeParse {
    let Some(spec) = range_header.trim().strip_prefix("bytes=") else {
        return RangeParse::Invalid;
    };

    let mut parts = spec.trim().split('-');
    let (Some(start_raw), Some(end_raw), None) = (parts.next(), parts.next(), parts.next()) else {
        return RangeParse::Invalid;
    };
    if start_raw.is_empty() && end_raw.is_empty() {
        return RangeParse::Invalid;
    }

    // Suffix range: the last N bytes, still capped so a seek stays a seek.
    if start_raw.is_empty() {
        let Ok(suffix) = end_raw.parse::<u64>() else {
            return RangeParse::Invalid;
        };
        if suffix == 0 || total_len == 0 {
            return RangeParse::Unsatisfiable;
        }
        let start = total_len.saturating_sub(suffix.min(max_chunk_size));
        return RangeParse::Valid {
            start,
            end: total_len - 1,
        };
    }

    let Ok(start) = start_raw.parse::<u64>() else {
        return RangeParse::Invalid;
    };
    let chunk_end = start.saturating_add(max_chunk_size.saturating_sub(1));
    let end = if end_raw.is_empty() {
        chunk_end
    } else {
        let Ok(requested_end) = end_raw.parse::<u64>() else {
            return RangeParse::Invalid;
        };
        if start > requested_end {
            return RangeParse::Unsatisfiable;
        }
        requested_end.min(chunk_end)
    };

    if total_len == 0 || start >= total_len {
        return RangeParse::Unsatisfiable;
    }

    RangeParse::Valid {
        start,
        end: end.min(total_len - 1),
    }
}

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
                match parse_byte_range(range_str, total_len, MAX_CHUNK_SIZE) {
                    RangeParse::Valid { start, end } => {
                        use std::io::{Read, Seek, SeekFrom};
                        let length = (end - start + 1) as usize;
                        let mut buffer = vec![0u8; length];
                        if file.seek(SeekFrom::Start(start)).is_ok()
                            && file.read_exact(&mut buffer).is_ok()
                        {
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
                    RangeParse::Unsatisfiable => {
                        // A syntactically valid range outside the file must be a
                        // 416, not a silent full-file 200: a player that seeks
                        // past the end would otherwise re-download everything.
                        return tauri::http::Response::builder()
                            .status(tauri::http::StatusCode::RANGE_NOT_SATISFIABLE)
                            .header("Access-Control-Allow-Origin", "*")
                            .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
                            .header("Access-Control-Allow-Headers", "Range, Content-Type, Accept, Origin")
                            .header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges")
                            .header("Content-Type", content_type)
                            .header("Accept-Ranges", "bytes")
                            .header("Content-Range", format!("bytes */{}", total_len))
                            .body(vec![])
                            .unwrap();
                    }
                    RangeParse::Invalid => {}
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

#[cfg(test)]
mod range_tests {
    use super::{parse_byte_range, RangeParse};

    const MAX: u64 = 512 * 1024;

    fn valid(start: u64, end: u64) -> RangeParse {
        RangeParse::Valid { start, end }
    }

    #[test]
    fn explicit_range_is_kept_as_is() {
        assert_eq!(parse_byte_range("bytes=0-99", 1000, MAX), valid(0, 99));
        assert_eq!(parse_byte_range("bytes=100-199", 1000, MAX), valid(100, 199));
        assert_eq!(parse_byte_range("bytes=0-0", 1000, MAX), valid(0, 0));
    }

    #[test]
    fn open_ended_range_is_capped_to_chunk_size() {
        assert_eq!(
            parse_byte_range("bytes=100-", 10 * MAX, MAX),
            valid(100, 100 + MAX - 1)
        );
    }

    #[test]
    fn open_ended_range_stops_at_end_of_file() {
        assert_eq!(parse_byte_range("bytes=100-", 300, MAX), valid(100, 299));
        assert_eq!(parse_byte_range("bytes=299-", 300, MAX), valid(299, 299));
    }

    #[test]
    fn explicit_range_is_capped_to_chunk_size() {
        assert_eq!(
            parse_byte_range("bytes=0-9999999", 2 * MAX, MAX),
            valid(0, MAX - 1)
        );
    }

    #[test]
    fn explicit_range_is_capped_to_file_length() {
        assert_eq!(parse_byte_range("bytes=100-5000", 1000, MAX), valid(100, 999));
    }

    #[test]
    fn suffix_range_returns_the_last_bytes() {
        assert_eq!(parse_byte_range("bytes=-100", 1000, MAX), valid(900, 999));
        assert_eq!(parse_byte_range("bytes=-1", 1000, MAX), valid(999, 999));
    }

    #[test]
    fn suffix_range_is_capped_to_chunk_size() {
        assert_eq!(parse_byte_range("bytes=-1024", 4096, 512), valid(3584, 4095));
    }

    #[test]
    fn suffix_range_longer_than_file_returns_its_tail() {
        assert_eq!(parse_byte_range("bytes=-5000", 1000, 512), valid(488, 999));
        assert_eq!(parse_byte_range("bytes=-5000", 1000, MAX), valid(0, 999));
    }

    #[test]
    fn malformed_ranges_are_invalid() {
        assert_eq!(parse_byte_range("items=0-10", 1000, MAX), RangeParse::Invalid);
        assert_eq!(parse_byte_range("bytes=abc-", 1000, MAX), RangeParse::Invalid);
        assert_eq!(parse_byte_range("bytes=0-abc", 1000, MAX), RangeParse::Invalid);
        assert_eq!(parse_byte_range("bytes=-", 1000, MAX), RangeParse::Invalid);
        assert_eq!(parse_byte_range("bytes=0-1-2", 1000, MAX), RangeParse::Invalid);
        assert_eq!(
            parse_byte_range("bytes=0-1,3-4", 1000, MAX),
            RangeParse::Invalid
        );
    }

    #[test]
    fn zero_suffix_is_unsatisfiable() {
        assert_eq!(parse_byte_range("bytes=-0", 1000, MAX), RangeParse::Unsatisfiable);
    }

    #[test]
    fn start_past_end_of_file_is_unsatisfiable() {
        assert_eq!(parse_byte_range("bytes=1000-", 1000, MAX), RangeParse::Unsatisfiable);
        assert_eq!(
            parse_byte_range("bytes=1000-1005", 1000, MAX),
            RangeParse::Unsatisfiable
        );
    }

    #[test]
    fn start_after_end_is_unsatisfiable() {
        assert_eq!(parse_byte_range("bytes=10-5", 1000, MAX), RangeParse::Unsatisfiable);
    }

    #[test]
    fn empty_file_is_unsatisfiable() {
        assert_eq!(parse_byte_range("bytes=0-", 0, MAX), RangeParse::Unsatisfiable);
        assert_eq!(parse_byte_range("bytes=-100", 0, MAX), RangeParse::Unsatisfiable);
    }
}
