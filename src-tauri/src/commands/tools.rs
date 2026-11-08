use crate::services::ytdlp::resolve_ytdlp;
use serde_json::Value;
use tokio::process::Command;

#[tauri::command]
pub fn tools_status() -> Result<Value, String> {
    let ytdlp_installed = resolve_ytdlp().is_some();

    Ok(serde_json::json!({
        "success": true,
        "data": {
            "ytdlp": {
                "installed": ytdlp_installed
            }
        }
    }))
}

#[tauri::command]
pub fn shell_open_external(url: String) -> Result<Value, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Ok(serde_json::json!({ "ok": false, "reason": "unsupported-protocol" }));
    }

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
