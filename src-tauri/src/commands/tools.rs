use crate::commands::spotify::is_spotify_connected;
use crate::services::ytdlp::{resolve_ytdlp, run_ytdlp};
use serde_json::Value;
use std::time::Duration;
#[cfg(not(target_os = "android"))]
use tokio::process::Command;

#[tauri::command]
pub async fn tools_status() -> Result<Value, String> {
    let resolved = resolve_ytdlp();
    let is_python_fallback = resolved
        .as_ref()
        .map(|cmd| !cmd.prefix_args.is_empty())
        .unwrap_or(false);
    let (ytdlp_installed, ytdlp_label) = if resolved.is_some() {
        match tokio::time::timeout(Duration::from_secs(4), run_ytdlp(&["--version"])).await {
            Ok(Ok(version)) => {
                let v = version.trim();
                let label = if v.is_empty() {
                    "yt-dlp".to_string()
                } else {
                    format!("yt-dlp {}", v)
                };
                (true, Some(label))
            }
            Ok(Err(_)) if is_python_fallback => (false, None),
            _ => (true, Some("yt-dlp".to_string())),
        }
    } else {
        (false, None)
    };

    let spotify_token_configured = std::env::var("SPOTIFY_ACCESS_TOKEN")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);

    Ok(serde_json::json!({
        "success": true,
        "data": {
            "ytDlp": {
                "installed": ytdlp_installed,
                "label": ytdlp_label,
                "supported": cfg!(not(target_os = "android"))
            },
            "youtubeBuiltin": true,
            "spotifyTokenConfigured": spotify_token_configured,
            "spotifyConnected": is_spotify_connected()
        }
    }))
}

#[tauri::command]
pub fn shell_open_external(url: String) -> Result<Value, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Ok(serde_json::json!({ "ok": false, "reason": "unsupported-protocol" }));
    }

    #[cfg(target_os = "android")]
    {
        return Ok(serde_json::json!({ "ok": false, "reason": "mobile-browser-fallback" }));
    }

    #[cfg(not(target_os = "android"))]
    {
        #[cfg(target_os = "windows")]
        {
            let _ = Command::new("cmd")
                .args(["/C", "start", "", trimmed])
                .spawn();
        }

        #[cfg(target_os = "macos")]
        {
            let _ = Command::new("open").arg(trimmed).spawn();
        }

        #[cfg(target_os = "linux")]
        {
            let _ = Command::new("xdg-open").arg(trimmed).spawn();
        }

        Ok(serde_json::json!({ "ok": true }))
    }
}
