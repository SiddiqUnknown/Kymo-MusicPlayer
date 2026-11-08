pub mod commands;
pub mod services;

use commands::lyrics::lyrics_fetch;
use commands::offline::{offline_delete, offline_download, offline_load};
use commands::recommend::recommend_music;
use commands::search::search_songs;
use commands::spotify::{spotify_fetch_playlist, spotify_fetch_track};
use commands::storage::{
    listen_history_load, listen_history_save, playlists_load, playlists_save,
};
use commands::stream::stream_resolve_full_audio;
use commands::tools::{shell_open_external, tools_status};
use commands::trending::trending_music;
use commands::window::{window_close, window_maximize, window_minimize};
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            #[cfg(target_os = "windows")]
            {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window_vibrancy::apply_acrylic(&window, Some((15, 15, 15, 120)));
                }
            }

            Ok(())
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
            playlists_load,
            playlists_save,
            listen_history_load,
            listen_history_save,
            offline_load,
            offline_download,
            offline_delete,
            tools_status,
            shell_open_external,
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
