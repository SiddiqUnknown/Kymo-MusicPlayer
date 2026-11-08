use reqwest::Client;
use serde_json::Value;
use std::time::Duration;

#[tauri::command]
pub async fn spotify_fetch_track(url: String) -> Result<Value, String> {
    let client = Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent("Mozilla/5.0")
        .build()
        .map_err(|e| e.to_string())?;

    let oembed_url = format!("https://open.spotify.com/oembed?url={}", urlencoding::encode(&url));
    if let Ok(res) = client.get(&oembed_url).send().await {
        if res.status().is_success() {
            if let Ok(data) = res.json::<Value>().await {
                let title = data.get("title").and_then(|t| t.as_str()).unwrap_or("").to_string();
                let thumbnail = data.get("thumbnail_url").and_then(|t| t.as_str()).unwrap_or("").to_string();

                return Ok(serde_json::json!({
                    "success": true,
                    "data": {
                        "title": title,
                        "cover": thumbnail,
                        "spotifyUri": url
                    }
                }));
            }
        }
    }

    Ok(serde_json::json!({
        "success": false,
        "reason": "no-metadata"
    }))
}

#[tauri::command]
pub async fn spotify_fetch_playlist(url: String) -> Result<Value, String> {
    let client = Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent("Mozilla/5.0")
        .build()
        .map_err(|e| e.to_string())?;

    let oembed_url = format!("https://open.spotify.com/oembed?url={}", urlencoding::encode(&url));
    if let Ok(res) = client.get(&oembed_url).send().await {
        if res.status().is_success() {
            if let Ok(data) = res.json::<Value>().await {
                let name = data.get("title").and_then(|t| t.as_str()).unwrap_or("Spotify Playlist").to_string();
                let cover = data.get("thumbnail_url").and_then(|t| t.as_str()).unwrap_or("").to_string();

                return Ok(serde_json::json!({
                    "success": true,
                    "data": {
                        "name": name,
                        "cover": cover,
                        "description": "Imported from Spotify",
                        "tracks": []
                    }
                }));
            }
        }
    }

    Ok(serde_json::json!({
        "success": false,
        "reason": "playlist-unavailable"
    }))
}
