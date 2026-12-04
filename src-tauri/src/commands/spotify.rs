use crate::commands::storage::get_storage_dir;
use crate::services::innertube::fetch_youtube_url_tracks;
use crate::services::ytdlp::{resolve_ytdlp, run_ytdlp};
use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
#[cfg(desktop)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
#[cfg(desktop)]
use std::sync::{Arc, Mutex};
use std::time::Duration;
#[cfg(desktop)]
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
#[cfg(desktop)]
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
#[cfg(desktop)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};
#[cfg(desktop)]
use tokio::net::TcpListener;
#[cfg(desktop)]
use tokio::sync::oneshot;

const SPOTIFY_API: &str = "https://api.spotify.com/v1";
#[cfg(desktop)]
const PATHFINDER_URL: &str = "https://api-partner.spotify.com/pathfinder/v2/query";
#[cfg(desktop)]
const FETCH_PLAYLIST_HASH: &str =
    "7982b11e21535cd2594badc40030b745671b61a1fa66766e569d45e6364f3422";

static HTTP_CLIENT: OnceLock<Client> = OnceLock::new();
#[cfg(desktop)]
static WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);

fn get_http_client() -> &'static Client {
    HTTP_CLIENT.get_or_init(|| {
        Client::builder()
            .timeout(Duration::from_secs(15))
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36")
            .build()
            .expect("Failed to build reqwest client")
    })
}

fn spotify_webview_dir() -> PathBuf {
    let dir = get_storage_dir().join("spotify_webview");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn spotify_connected_flag() -> PathBuf {
    get_storage_dir().join("spotify_connected.flag")
}

pub fn is_spotify_connected() -> bool {
    spotify_connected_flag().is_file()
}

#[cfg(desktop)]
fn next_nonce() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}", nanos, seq)
}

fn extract_spotify_playlist_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.starts_with("spotify:") {
        let re = Regex::new(r"playlist:([A-Za-z0-9]+)").ok()?;
        return re.captures(trimmed).map(|c| c[1].to_string());
    }

    let re = Regex::new(r"spotify\.com/(?:intl-[a-z-]+/|embed/)?playlist/([A-Za-z0-9]+)").ok()?;
    if let Some(caps) = re.captures(trimmed) {
        return Some(caps[1].to_string());
    }

    if let Ok(parsed) = url::Url::parse(trimmed) {
        if parsed.host_str().unwrap_or("").ends_with("spotify.com") {
            for (k, v) in parsed.query_pairs() {
                if k == "playlist" && v.chars().all(|c| c.is_ascii_alphanumeric()) && !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }

    None
}

fn is_playlist_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }

    if let Ok(parsed) = url::Url::parse(trimmed) {
        let path = parsed.path().to_lowercase();
        let host = parsed.host_str().unwrap_or("").to_lowercase();

        for (k, _) in parsed.query_pairs() {
            if k == "v" {
                return false;
            }
        }
        if host.contains("youtu.be")
            || path.contains("/shorts/")
            || path.contains("/live/")
            || path.contains("/embed/")
            || path.contains("/v/")
        {
            return false;
        }

        for (k, _) in parsed.query_pairs() {
            if k == "list" {
                return true;
            }
        }
        return path.contains("/playlist/") || path.contains("/sets/") || path.contains("/album/");
    }

    let lower = trimmed.to_lowercase();
    lower.contains("/playlist/") || lower.contains("/sets/") || lower.contains("/album/")
}

fn largest_image_url(sources: Option<&Value>) -> Option<String> {
    let arr = sources?.as_array()?;
    arr.iter()
        .filter_map(|item| {
            let url = item.get("url").and_then(|u| u.as_str())?.trim();
            if url.is_empty() {
                return None;
            }
            let width = item.get("width").and_then(|w| w.as_i64()).unwrap_or(0);
            Some((width, url.to_string()))
        })
        .max_by_key(|(w, _)| *w)
        .map(|(_, u)| u)
}

#[cfg(desktop)]
fn normalize_pathfinder_item(entry: &Value, playlist_id: &str, index: usize) -> Option<Value> {
    let data = entry
        .get("itemV2")
        .and_then(|v| v.get("data"))
        .or_else(|| entry.get("item").and_then(|v| v.get("data")))?;

    let typename = data.get("__typename").and_then(|t| t.as_str()).unwrap_or("");
    if typename == "RestrictedContent" || typename == "NotFound" {
        return None;
    }

    if typename == "Episode" {
        let title = data.get("name").and_then(|n| n.as_str()).unwrap_or("").trim();
        if title.is_empty() {
            return None;
        }
        let artist = data
            .get("podcastV2")
            .and_then(|p| p.get("data"))
            .and_then(|d| d.get("name"))
            .and_then(|n| n.as_str())
            .unwrap_or("Podcast");
        let duration_ms = data
            .get("duration")
            .and_then(|d| d.get("totalMilliseconds"))
            .and_then(|m| m.as_f64())
            .unwrap_or(0.0);
        let uri = data.get("uri").and_then(|u| u.as_str());
        let cover = largest_image_url(data.get("coverArt").and_then(|c| c.get("sources")));

        return Some(serde_json::json!({
            "id": uri.map(|s| s.to_string()).unwrap_or_else(|| format!("spotify-{}-{}", playlist_id, index)),
            "title": title,
            "artist": artist,
            "duration": (duration_ms / 1000.0).round() as i64,
            "cover": cover,
            "spotifyUri": uri,
            "previewOnly": false,
            "requiresFullAudio": true,
            "lyrics": []
        }));
    }

    let title = data.get("name").and_then(|n| n.as_str()).unwrap_or("").trim();
    if title.is_empty() {
        return None;
    }

    let artists = data
        .get("artists")
        .and_then(|a| a.get("items"))
        .and_then(|i| i.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|a| {
                    a.get("profile")
                        .and_then(|p| p.get("name"))
                        .or_else(|| a.get("name"))
                        .and_then(|n| n.as_str())
                        .map(|s| s.trim().to_string())
                })
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(", ")
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown Artist".to_string());

    let album = data
        .get("albumOfTrack")
        .and_then(|a| a.get("name"))
        .and_then(|n| n.as_str());

    let duration_ms = data
        .get("trackDuration")
        .and_then(|d| d.get("totalMilliseconds"))
        .or_else(|| data.get("duration").and_then(|d| d.get("totalMilliseconds")))
        .and_then(|m| m.as_f64())
        .unwrap_or(0.0);

    let cover = largest_image_url(
        data.get("albumOfTrack")
            .and_then(|a| a.get("coverArt"))
            .and_then(|c| c.get("sources")),
    );
    let uri = data.get("uri").and_then(|u| u.as_str());

    Some(serde_json::json!({
        "id": uri.map(|s| s.to_string()).unwrap_or_else(|| format!("spotify-{}-{}", playlist_id, index)),
        "title": title,
        "artist": artists,
        "album": album,
        "duration": (duration_ms / 1000.0).round() as i64,
        "cover": cover,
        "spotifyUri": uri,
        "previewOnly": false,
        "requiresFullAudio": true,
        "lyrics": []
    }))
}

#[cfg(desktop)]
fn normalize_pathfinder_playlist(playlist_v2: &Value, items: &[Value], playlist_id: &str) -> Value {
    let mut tracks = Vec::new();
    let mut seen = HashSet::new();

    for (idx, item) in items.iter().enumerate() {
        if let Some(track) = normalize_pathfinder_item(item, playlist_id, idx) {
            let id = track
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if id.is_empty() || seen.contains(&id) {
                continue;
            }
            seen.insert(id);
            tracks.push(track);
        }
    }

    let owner = playlist_v2
        .get("ownerV2")
        .and_then(|o| o.get("data"))
        .and_then(|d| d.get("name"))
        .and_then(|n| n.as_str())
        .map(|s| s.to_string());

    let cover = playlist_v2
        .get("images")
        .and_then(|i| i.get("items"))
        .and_then(|items| items.as_array())
        .and_then(|arr| arr.first())
        .and_then(|first| largest_image_url(first.get("sources")));

    let total_count = playlist_v2
        .get("content")
        .and_then(|c| c.get("totalCount"))
        .and_then(|t| t.as_u64());

    let raw_desc = playlist_v2
        .get("description")
        .and_then(|d| d.as_str())
        .unwrap_or("")
        .trim();

    let description = if !raw_desc.is_empty() {
        raw_desc.to_string()
    } else if let Some(ref o) = owner {
        format!("Imported from Spotify by {}", o)
    } else {
        "Imported from Spotify".to_string()
    };

    let tracks_truncated = match total_count {
        Some(total) if total > 0 => (items.len() as u64) < total,
        _ => false,
    };

    let count = tracks.len();
    serde_json::json!({
        "name": playlist_v2.get("name").and_then(|n| n.as_str()),
        "owner": owner,
        "cover": cover,
        "description": description,
        "tracks": tracks,
        "fetchedTrackCount": count,
        "trackTotal": total_count.unwrap_or(count as u64),
        "tracksTruncated": tracks_truncated,
        "sourceTrackLimit": Value::Null,
        "via": "spotify-web-player"
    })
}

#[cfg(desktop)]
async fn start_loopback_receiver(expected_path: String) -> Result<(u16, oneshot::Receiver<String>), String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind loopback port: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read loopback addr: {}", e))?
        .port();

    let (tx, rx) = oneshot::channel::<String>();
    let tx_slot = Arc::new(Mutex::new(Some(tx)));

    tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(50);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            let accepted = match tokio::time::timeout(remaining, listener.accept()).await {
                Ok(Ok((socket, _))) => socket,
                _ => break,
            };

            let mut socket = accepted;
            let mut buf = Vec::with_capacity(8192);
            let mut chunk = [0u8; 8192];
            let mut header_end = None;

            while header_end.is_none() && buf.len() < 65536 {
                match socket.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                        }
                    }
                }
            }

            let Some(hdr_end) = header_end else {
                continue;
            };

            let header_str = String::from_utf8_lossy(&buf[..hdr_end]).to_string();
            let first_line = header_str.lines().next().unwrap_or("");

            if first_line.starts_with("OPTIONS ") {
                let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nConnection: close\r\n\r\n";
                let _ = socket.write_all(resp.as_bytes()).await;
                continue;
            }

            let content_length: usize = header_str
                .lines()
                .find_map(|line| {
                    let lower = line.to_ascii_lowercase();
                    lower
                        .strip_prefix("content-length:")
                        .and_then(|v| v.trim().parse::<usize>().ok())
                })
                .unwrap_or(0)
                .min(64 * 1024 * 1024);

            while buf.len() < hdr_end + content_length {
                match socket.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                }
            }

            let body = String::from_utf8_lossy(&buf[hdr_end..buf.len().min(hdr_end + content_length)]).to_string();
            let resp = "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
            let _ = socket.write_all(resp.as_bytes()).await;

            if first_line.contains(&expected_path) {
                if let Ok(mut guard) = tx_slot.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(body);
                    }
                }
                break;
            }
        }
    });

    Ok((port, rx))
}

#[cfg(desktop)]
async fn fetch_playlist_via_web_player(app: &AppHandle, playlist_id: &str) -> Result<Value, String> {
    let nonce = next_nonce();
    let expected_path = format!("/result?nonce={}", nonce);
    let (port, rx) = start_loopback_receiver(expected_path.clone()).await?;

    let callback_url = format!("http://127.0.0.1:{}{}", port, expected_path);
    let playlist_uri = format!("spotify:playlist:{}", playlist_id);
    let target_url: url::Url = format!("https://open.spotify.com/playlist/{}", urlencoding::encode(playlist_id))
        .parse()
        .map_err(|e| format!("Invalid Spotify URL: {}", e))?;

    let init_script = format!(
        r#"(() => {{
            if (window.location.hostname !== 'open.spotify.com') return;
            if (window.__siddtifyHooked) return;
            window.__siddtifyHooked = true;

            const callbackUrl = {callback_url};
            const playlistUri = {playlist_uri};
            const endpoint = {endpoint};
            const hash = {hash};

            let captured = null;
            let started = false;

            function postBack(payload) {{
                try {{
                    fetch(callbackUrl, {{
                        method: 'POST',
                        headers: {{ 'Content-Type': 'text/plain' }},
                        body: JSON.stringify(payload)
                    }}).catch(() => {{}});
                }} catch {{}}
            }}

            async function runPagination(headers) {{
                try {{
                    async function queryPage(offset) {{
                        const res = await fetch(endpoint, {{
                            method: 'POST',
                            headers: {{ ...headers, 'content-type': 'application/json;charset=UTF-8' }},
                            body: JSON.stringify({{
                                variables: {{ uri: playlistUri, offset, limit: 200, enableWatchFeedEntrypoint: false }},
                                operationName: 'fetchPlaylist',
                                extensions: {{ persistedQuery: {{ version: 1, sha256Hash: hash }} }}
                            }})
                        }});
                        const text = await res.text();
                        let json = null;
                        try {{ json = JSON.parse(text); }} catch {{}}
                        return {{ status: res.status, json, rawError: !json ? text.slice(0, 200) : null }};
                    }}

                    const first = await queryPage(0);
                    if (first.status !== 200 || !first.json?.data?.playlistV2) {{
                        postBack({{ ok: false, status: first.status, errors: first.json?.errors || first.rawError || null }});
                        return;
                    }}

                    const playlistV2 = first.json.data.playlistV2;
                    if (playlistV2.__typename && playlistV2.__typename !== 'Playlist') {{
                        postBack({{ ok: false, typename: playlistV2.__typename }});
                        return;
                    }}

                    const firstBatch = Array.isArray(playlistV2.content?.items) ? playlistV2.content.items : [];
                    const allItems = [...firstBatch];
                    const totalCount = typeof playlistV2.content?.totalCount === 'number' ? playlistV2.content.totalCount : null;

                    let offset = firstBatch.length;
                    let pages = 1;
                    while (firstBatch.length > 0 && pages < 100 && (totalCount === null || allItems.length < totalCount)) {{
                        const next = await queryPage(offset);
                        if (next.status !== 200) break;
                        const batch = Array.isArray(next.json?.data?.playlistV2?.content?.items)
                            ? next.json.data.playlistV2.content.items
                            : [];
                        if (batch.length === 0) break;
                        allItems.push(...batch);
                        offset += batch.length;
                        pages++;
                    }}

                    postBack({{ ok: true, playlistV2, items: allItems }});
                }} catch (err) {{
                    postBack({{ ok: false, error: err?.message || String(err) }});
                }}
            }}

            function maybeCapture(headersObj) {{
                if (started || !headersObj) return;
                let auth = null;
                let clientToken = null;
                let appPlatform = 'WebPlayer';
                let appVersion = '';

                const entries = headersObj instanceof Headers
                    ? Array.from(headersObj.entries())
                    : Array.isArray(headersObj)
                        ? headersObj
                        : Object.entries(headersObj);

                for (const [rawKey, val] of entries) {{
                    const k = String(rawKey || '').toLowerCase();
                    if (k === 'authorization') auth = String(val || '');
                    else if (k === 'client-token') clientToken = String(val || '');
                    else if (k === 'app-platform') appPlatform = String(val || 'WebPlayer');
                    else if (k === 'spotify-app-version') appVersion = String(val || '');
                }}

                if (auth && clientToken) {{
                    started = true;
                    captured = {{
                        authorization: auth,
                        'client-token': clientToken,
                        'app-platform': appPlatform,
                        'spotify-app-version': appVersion
                    }};
                    runPagination(captured);
                }}
            }}

            const origFetch = window.fetch.bind(window);
            window.fetch = function(input, init) {{
                try {{
                    const url = typeof input === 'string' ? input : (input?.url || '');
                    if (url.includes('api-partner.spotify.com') || url.includes('spclient.wg.spotify.com')) {{
                        maybeCapture(init?.headers || input?.headers);
                    }}
                }} catch {{}}
                return origFetch(input, init);
            }};

            const origOpen = XMLHttpRequest.prototype.open;
            const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
            const origSend = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.open = function(method, url) {{
                this.__siddtifyUrl = String(url || '');
                this.__siddtifyHeaders = {{}};
                return origOpen.apply(this, arguments);
            }};
            XMLHttpRequest.prototype.setRequestHeader = function(name, value) {{
                if (this.__siddtifyHeaders) {{
                    this.__siddtifyHeaders[name] = value;
                }}
                return origSetHeader.apply(this, arguments);
            }};
            XMLHttpRequest.prototype.send = function() {{
                try {{
                    const url = this.__siddtifyUrl || '';
                    if (url.includes('api-partner.spotify.com') || url.includes('spclient.wg.spotify.com')) {{
                        maybeCapture(this.__siddtifyHeaders);
                    }}
                }} catch {{}}
                return origSend.apply(this, arguments);
            }};
        }})();"#,
        callback_url = serde_json::to_string(&callback_url).unwrap(),
        playlist_uri = serde_json::to_string(&playlist_uri).unwrap(),
        endpoint = serde_json::to_string(PATHFINDER_URL).unwrap(),
        hash = serde_json::to_string(FETCH_PLAYLIST_HASH).unwrap(),
    );

    let label = format!("spotify-sync-{}", nonce);
    let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(target_url))
        .title("SiddTify Spotify Sync")
        .visible(false)
        .inner_size(1200.0, 800.0)
        .data_directory(spotify_webview_dir())
        .initialization_script(&init_script)
        .build()
        .map_err(|e| format!("Failed to create Spotify sync window: {}", e))?;

    let raw_result = tokio::time::timeout(Duration::from_secs(45), rx).await;
    let _ = win.destroy();

    let body = match raw_result {
        Ok(Ok(b)) => b,
        Ok(Err(_)) => return Err("spotify-web-player-channel-closed".to_string()),
        Err(_) => return Err("spotify-web-player-timeout".to_string()),
    };

    let parsed: Value = serde_json::from_str(&body)
        .map_err(|e| format!("Invalid response from Spotify web player: {}", e))?;

    if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let typename = parsed.get("typename").and_then(|t| t.as_str()).unwrap_or("");
        let status = parsed.get("status").and_then(|s| s.as_u64()).unwrap_or(0);
        if typename == "NotFound" || status == 404 {
            if is_spotify_connected() {
                return Err("playlist-unavailable".to_string());
            }
            return Err("spotify-playlist-private-or-unavailable".to_string());
        }
        return Err("spotify-web-player-failed".to_string());
    }

    let playlist_v2 = parsed.get("playlistV2").cloned().unwrap_or(Value::Null);
    let items = parsed
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let normalized = normalize_pathfinder_playlist(&playlist_v2, &items, playlist_id);
    let track_count = normalized
        .get("tracks")
        .and_then(|t| t.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    if track_count == 0 {
        return Err("no-tracks".to_string());
    }

    Ok(normalized)
}

#[cfg(not(desktop))]
async fn fetch_playlist_via_web_player(_app: &AppHandle, _playlist_id: &str) -> Result<Value, String> {
    Err("web-player-unsupported-on-mobile".to_string())
}

async fn fetch_playlist_via_web_api(client: &Client, playlist_id: &str) -> Result<Value, String> {
    let token = std::env::var("SPOTIFY_ACCESS_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "spotify-token-missing".to_string())?;

    let auth = format!("Bearer {}", token);
    let meta_res = client
        .get(format!("{}/playlists/{}", SPOTIFY_API, playlist_id))
        .header("Authorization", &auth)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if meta_res.status().as_u16() == 401 || meta_res.status().as_u16() == 403 {
        return Err("spotify-token-invalid".to_string());
    }
    if meta_res.status().as_u16() == 404 {
        return Err("playlist-unavailable".to_string());
    }
    if !meta_res.status().is_success() {
        return Err("spotify-api-error".to_string());
    }

    let playlist: Value = meta_res.json().await.map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    let mut total = playlist
        .get("tracks")
        .and_then(|t| t.get("total"))
        .and_then(|n| n.as_u64());
    let mut offset = 0usize;

    for _ in 0..40 {
        let page_res = client
            .get(format!(
                "{}/playlists/{}/tracks?limit=50&offset={}",
                SPOTIFY_API, playlist_id, offset
            ))
            .header("Authorization", &auth)
            .send()
            .await
            .map_err(|e| e.to_string())?;

        if !page_res.status().is_success() {
            break;
        }
        let page: Value = page_res.json().await.map_err(|e| e.to_string())?;
        if let Some(t) = page.get("total").and_then(|n| n.as_u64()) {
            total = Some(t);
        }

        let batch = page
            .get("items")
            .and_then(|i| i.as_array())
            .cloned()
            .unwrap_or_default();
        if batch.is_empty() {
            break;
        }

        for entry in &batch {
            let Some(track) = entry.get("track") else { continue };
            let Some(id) = track.get("id").and_then(|v| v.as_str()) else { continue };
            let title = track.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if title.is_empty() {
                continue;
            }
            let artist = track
                .get("artists")
                .and_then(|a| a.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.get("name").and_then(|n| n.as_str()))
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Unknown Artist".to_string());
            let album = track.get("album").and_then(|a| a.get("name")).and_then(|n| n.as_str());
            let duration = (track.get("duration_ms").and_then(|d| d.as_f64()).unwrap_or(0.0) / 1000.0).round() as i64;
            let cover = largest_image_url(track.get("album").and_then(|a| a.get("images")));
            let uri = track.get("uri").and_then(|u| u.as_str());
            let preview = track.get("preview_url").and_then(|u| u.as_str());

            items.push(serde_json::json!({
                "id": uri.map(|s| s.to_string()).unwrap_or_else(|| format!("spotify:track:{}", id)),
                "title": title,
                "artist": artist,
                "album": album,
                "duration": duration,
                "cover": cover,
                "spotifyUri": uri,
                "audioUrl": preview,
                "previewOnly": preview.is_some(),
                "requiresFullAudio": true,
                "lyrics": []
            }));
        }

        if page.get("next").is_none() || page.get("next") == Some(&Value::Null) {
            break;
        }
        offset += batch.len();
    }

    let owner = playlist
        .get("owner")
        .and_then(|o| o.get("display_name"))
        .and_then(|n| n.as_str())
        .map(|s| s.to_string());
    let cover = playlist
        .get("images")
        .and_then(|i| i.as_array())
        .and_then(|a| a.first())
        .and_then(|f| f.get("url"))
        .and_then(|u| u.as_str())
        .map(|s| s.to_string());

    let fetched = items.len();
    Ok(serde_json::json!({
        "name": playlist.get("name").and_then(|n| n.as_str()),
        "owner": owner,
        "cover": cover,
        "description": owner.as_ref().map(|o| format!("Imported from Spotify by {}", o)).unwrap_or_else(|| "Imported from Spotify via Spotify Web API".to_string()),
        "tracks": items,
        "fetchedTrackCount": fetched,
        "trackTotal": total.unwrap_or(fetched as u64),
        "tracksTruncated": total.map(|t| (fetched as u64) < t).unwrap_or(false),
        "sourceTrackLimit": Value::Null,
        "via": "spotify-web-api"
    }))
}

async fn fetch_playlist_via_embed(client: &Client, raw_url: &str, playlist_id: &str) -> Result<Value, String> {
    let oembed_url = format!("https://open.spotify.com/oembed?url={}", urlencoding::encode(raw_url));
    let embed_url = format!("https://open.spotify.com/embed/playlist/{}", urlencoding::encode(playlist_id));

    let oembed = match client.get(&oembed_url).send().await {
        Ok(res) if res.status().is_success() => res.json::<Value>().await.ok(),
        _ => None,
    };

    let html = client
        .get(&embed_url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .text()
        .await
        .map_err(|e| e.to_string())?;

    let re = Regex::new(r#"(?s)<script[^>]+id=["']__NEXT_DATA__["'][^>]*>(.*?)</script>"#).map_err(|e| e.to_string())?;
    let caps = re.captures(&html).ok_or_else(|| "no-tracks".to_string())?;
    let next_data: Value = serde_json::from_str(&caps[1]).map_err(|_| "no-tracks".to_string())?;

    let entity = &next_data["props"]["pageProps"]["state"]["data"]["entity"];
    let raw_tracks = entity
        .get("trackList")
        .and_then(|t| t.as_array())
        .cloned()
        .unwrap_or_default();

    if raw_tracks.is_empty() {
        let status = next_data["props"]["pageProps"]["status"].as_i64().unwrap_or(0);
        if status >= 400 {
            return Err("playlist-unavailable".to_string());
        }
        return Err("no-tracks".to_string());
    }

    let hits_cap = raw_tracks.len() >= 100;
    let mut tracks = Vec::new();
    let mut seen = HashSet::new();

    for (idx, entry) in raw_tracks.iter().enumerate() {
        let item = entry.get("track").unwrap_or(entry);
        let uri = item.get("uri").and_then(|u| u.as_str());
        let id = uri
            .map(|s| s.to_string())
            .or_else(|| item.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| format!("spotify-{}-{}", playlist_id, idx));
        if seen.contains(&id) {
            continue;
        }
        seen.insert(id.clone());

        let title = item
            .get("title")
            .or_else(|| item.get("name"))
            .and_then(|n| n.as_str())
            .unwrap_or("Track");
        let artist = item
            .get("subtitle")
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty() && *s != "Spotify")
            .map(|s| s.to_string())
            .unwrap_or_else(|| "Unknown Artist".to_string());
        let duration_ms = item.get("duration").and_then(|d| d.as_f64()).unwrap_or(0.0);
        let duration = if duration_ms > 10000.0 {
            (duration_ms / 1000.0).round() as i64
        } else {
            duration_ms.round() as i64
        };
        let preview = item
            .get("audioPreview")
            .and_then(|a| a.get("url"))
            .and_then(|u| u.as_str());

        tracks.push(serde_json::json!({
            "id": id,
            "title": title,
            "artist": artist,
            "duration": duration,
            "spotifyUri": uri,
            "audioUrl": preview,
            "previewOnly": preview.is_some(),
            "requiresFullAudio": true,
            "lyrics": []
        }));
    }

    let owner = oembed
        .as_ref()
        .and_then(|o| o.get("author_name"))
        .and_then(|a| a.as_str())
        .map(|s| s.to_string());
    let name = entity
        .get("name")
        .and_then(|n| n.as_str())
        .or_else(|| oembed.as_ref().and_then(|o| o.get("title")).and_then(|t| t.as_str()))
        .map(|s| s.to_string());
    let cover = oembed
        .as_ref()
        .and_then(|o| o.get("thumbnail_url"))
        .and_then(|t| t.as_str())
        .map(|s| s.to_string());

    Ok(serde_json::json!({
        "name": name,
        "owner": owner,
        "cover": cover,
        "description": owner.as_ref().map(|o| format!("Imported from Spotify by {}", o)).unwrap_or_else(|| "Imported from Spotify".to_string()),
        "tracks": tracks,
        "fetchedTrackCount": tracks.len(),
        "trackTotal": Value::Null,
        "tracksTruncated": hits_cap,
        "sourceTrackLimit": if hits_cap { serde_json::json!(100) } else { Value::Null },
        "via": "spotify-embed"
    }))
}

async fn fetch_playlist_via_ytdlp(raw_url: &str) -> Result<Value, String> {
    if resolve_ytdlp().is_none() {
        return Err("yt-dlp-not-installed".to_string());
    }

    let is_pl = is_playlist_url(raw_url);
    let stdout = if is_pl {
        run_ytdlp(&["--flat-playlist", "-J", "--no-warnings", "--no-config", "--ignore-config", "--socket-timeout", "20", raw_url]).await
    } else {
        run_ytdlp(&["--dump-single-json", "--no-warnings", "--no-config", "--ignore-config", "--socket-timeout", "20", raw_url]).await
    };

    let text = stdout.map_err(|err| {
        if err.contains("Unsupported URL") {
            "yt-dlp-unsupported-url".to_string()
        } else {
            err
        }
    })?;

    let parsed: Value = serde_json::from_str(&text).map_err(|_| "yt-dlp-invalid-json".to_string())?;
    if !is_pl {
        let title = parsed.get("title").and_then(|t| t.as_str()).unwrap_or("");
        if title.is_empty() {
            return Err("yt-dlp-empty-playlist".to_string());
        }
        let id = parsed.get("id").and_then(|v| v.as_str()).unwrap_or("video");
        let uploader = parsed
            .get("uploader")
            .or_else(|| parsed.get("channel"))
            .and_then(|u| u.as_str())
            .unwrap_or("Unknown Artist");
        let duration = parsed.get("duration").and_then(|d| d.as_f64()).unwrap_or(0.0).round() as i64;
        let cover = parsed
            .get("thumbnails")
            .and_then(|t| t.as_array())
            .and_then(|a| a.last())
            .and_then(|f| f.get("url"))
            .and_then(|u| u.as_str());
        let page_url = parsed
            .get("webpage_url")
            .or_else(|| parsed.get("original_url"))
            .and_then(|u| u.as_str());

        return Ok(serde_json::json!({
            "name": title,
            "owner": uploader,
            "cover": cover,
            "description": format!("Imported from {} via yt-dlp", uploader),
            "tracks": [{
                "id": format!("yt:{}", id),
                "title": title,
                "artist": uploader,
                "duration": duration,
                "cover": cover,
                "sourcePageUrl": page_url,
                "requiresFullAudio": true,
                "lyrics": []
            }],
            "fetchedTrackCount": 1,
            "trackTotal": 1,
            "tracksTruncated": false,
            "sourceTrackLimit": Value::Null,
            "via": "yt-dlp"
        }));
    }

    let entries = parsed
        .get("entries")
        .and_then(|e| e.as_array())
        .cloned()
        .unwrap_or_default();
    if entries.is_empty() {
        return Err("yt-dlp-empty-playlist".to_string());
    }

    let mut tracks = Vec::new();
    for (idx, entry) in entries.iter().enumerate() {
        let Some(title) = entry.get("title").and_then(|t| t.as_str()) else { continue };
        let id = entry
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| format!("yt:{}", s))
            .unwrap_or_else(|| format!("yt-entry-{}", idx));
        let uploader = entry
            .get("uploader")
            .or_else(|| entry.get("channel"))
            .and_then(|u| u.as_str())
            .unwrap_or("Unknown Artist");
        let duration = entry.get("duration").and_then(|d| d.as_f64()).unwrap_or(0.0).round() as i64;
        let cover = entry
            .get("thumbnails")
            .and_then(|t| t.as_array())
            .and_then(|a| a.last())
            .and_then(|f| f.get("url"))
            .and_then(|u| u.as_str());
        let page_url = entry
            .get("url")
            .or_else(|| entry.get("webpage_url"))
            .and_then(|u| u.as_str());

        tracks.push(serde_json::json!({
            "id": id,
            "title": title,
            "artist": uploader,
            "duration": duration,
            "cover": cover,
            "sourcePageUrl": page_url,
            "requiresFullAudio": true,
            "lyrics": []
        }));
    }

    Ok(serde_json::json!({
        "name": parsed.get("title").and_then(|t| t.as_str()),
        "owner": parsed.get("channel").or_else(|| parsed.get("uploader")).and_then(|u| u.as_str()),
        "description": "Imported via yt-dlp",
        "tracks": tracks,
        "fetchedTrackCount": tracks.len(),
        "trackTotal": entries.len(),
        "tracksTruncated": false,
        "sourceTrackLimit": Value::Null,
        "via": "yt-dlp"
    }))
}

#[tauri::command]
pub async fn spotify_auth_status() -> Result<Value, String> {
    Ok(serde_json::json!({
        "connected": is_spotify_connected()
    }))
}

#[tauri::command]
pub async fn spotify_disconnect() -> Result<Value, String> {
    let _ = fs::remove_file(spotify_connected_flag());
    let _ = fs::remove_dir_all(spotify_webview_dir());
    Ok(serde_json::json!({
        "success": true,
        "connected": false
    }))
}

#[cfg(desktop)]
#[tauri::command]
pub async fn spotify_connect(app: AppHandle) -> Result<Value, String> {
    let nonce = next_nonce();
    let expected_path = format!("/connected?nonce={}", nonce);
    let (port, rx) = start_loopback_receiver(expected_path.clone()).await?;
    let callback_url = format!("http://127.0.0.1:{}{}", port, expected_path);

    let init_script = format!(
        r#"(() => {{
            if (window.location.hostname !== 'open.spotify.com') return;
            const callbackUrl = {callback_url};
            let checked = false;
            async function checkAuth() {{
                if (checked) return;
                try {{
                    const res = await fetch('/api/token?reason=init&productType=web-player', {{ credentials: 'include' }});
                    if (!res.ok) return;
                    const data = await res.json();
                    if (data && data.isAnonymous === false) {{
                        checked = true;
                        await fetch(callbackUrl, {{
                            method: 'POST',
                            headers: {{ 'Content-Type': 'text/plain' }},
                            body: JSON.stringify({{ connected: true }})
                        }});
                    }}
                }} catch {{}}
            }}
            setTimeout(checkAuth, 600);
            setInterval(checkAuth, 1800);
        }})();"#,
        callback_url = serde_json::to_string(&callback_url).unwrap(),
    );

    let login_url: url::Url = "https://accounts.spotify.com/en/login?continue=https%3A%2F%2Fopen.spotify.com%2F"
        .parse()
        .map_err(|e| format!("Invalid login URL: {}", e))?;

    let (closed_tx, closed_rx) = oneshot::channel::<()>();
    let closed_slot = Arc::new(Mutex::new(Some(closed_tx)));

    let label = format!("spotify-login-{}", nonce);
    let win = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(login_url))
        .title("Connect Spotify Account - SiddTify")
        .inner_size(520.0, 740.0)
        .data_directory(spotify_webview_dir())
        .initialization_script(&init_script)
        .build()
        .map_err(|e| format!("Failed to open Spotify login window: {}", e))?;

    let closed_slot_clone = closed_slot.clone();
    win.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed | WindowEvent::CloseRequested { .. }) {
            if let Ok(mut guard) = closed_slot_clone.lock() {
                if let Some(sender) = guard.take() {
                    let _ = sender.send(());
                }
            }
        }
    });

    let connected = tokio::select! {
        res = rx => res.is_ok(),
        _ = closed_rx => false,
        _ = tokio::time::sleep(Duration::from_secs(180)) => false,
    };

    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.destroy();
    }

    if connected {
        let _ = fs::write(spotify_connected_flag(), "1");
        Ok(serde_json::json!({ "success": true, "connected": true }))
    } else {
        Ok(serde_json::json!({ "success": false, "connected": is_spotify_connected(), "reason": "cancelled" }))
    }
}

#[cfg(not(desktop))]
#[tauri::command]
pub async fn spotify_connect(_app: AppHandle) -> Result<Value, String> {
    Ok(serde_json::json!({
        "success": false,
        "connected": false,
        "reason": "desktop-only"
    }))
}

#[tauri::command]
pub async fn spotify_fetch_track(url: String) -> Result<Value, String> {
    let client = get_http_client();

    let oembed_url = format!("https://open.spotify.com/oembed?url={}", urlencoding::encode(&url));
    if let Ok(res) = client.get(&oembed_url).send().await {
        if res.status().is_success() {
            if let Ok(data) = res.json::<Value>().await {
                let raw_title = data.get("title").and_then(|t| t.as_str()).unwrap_or("").trim();
                let author = data.get("author_name").and_then(|a| a.as_str()).unwrap_or("").trim();
                let clean_title = if author.is_empty() && raw_title.contains(" - ") {
                    raw_title.splitn(2, " - ").nth(1).unwrap_or(raw_title).trim().to_string()
                } else {
                    raw_title.to_string()
                };
                let thumbnail = data.get("thumbnail_url").and_then(|t| t.as_str()).unwrap_or("").to_string();

                return Ok(serde_json::json!({
                    "success": true,
                    "data": {
                        "title": clean_title,
                        "artist": if author.is_empty() { Value::Null } else { Value::String(author.to_string()) },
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
pub async fn spotify_fetch_playlist(app: AppHandle, url: String) -> Result<Value, String> {
    let raw = url.trim().to_string();
    if raw.is_empty() {
        return Ok(serde_json::json!({ "success": false, "reason": "empty-url" }));
    }

    let client = get_http_client();
    let mut attempts = Vec::new();
    let playlist_id = extract_spotify_playlist_id(&raw);

    if let Some(ref pid) = playlist_id {
        match fetch_playlist_via_web_api(client, pid).await {
            Ok(mut data) => {
                if let Some(obj) = data.as_object_mut() {
                    obj.insert("sourceUrl".to_string(), Value::String(raw.clone()));
                }
                return Ok(serde_json::json!({ "success": true, "data": data, "attempts": attempts }));
            }
            Err(reason) => attempts.push(format!("spotify-web-api:{}", reason)),
        }

        match fetch_playlist_via_web_player(&app, pid).await {
            Ok(mut data) => {
                if let Some(obj) = data.as_object_mut() {
                    obj.insert("sourceUrl".to_string(), Value::String(raw.clone()));
                }
                return Ok(serde_json::json!({ "success": true, "data": data, "attempts": attempts }));
            }
            Err(reason) => attempts.push(format!("spotify-web-player:{}", reason)),
        }
    }

    match fetch_playlist_via_ytdlp(&raw).await {
        Ok(mut data) => {
            if let Some(obj) = data.as_object_mut() {
                obj.insert("sourceUrl".to_string(), Value::String(raw.clone()));
            }
            return Ok(serde_json::json!({ "success": true, "data": data, "attempts": attempts }));
        }
        Err(reason) => attempts.push(format!("yt-dlp:{}", reason)),
    }

    let Some(pid) = playlist_id else {
        match fetch_youtube_url_tracks(&raw).await {
            Ok(mut data) => {
                if let Some(obj) = data.as_object_mut() {
                    obj.insert("sourceUrl".to_string(), Value::String(raw.clone()));
                }
                return Ok(serde_json::json!({ "success": true, "data": data, "attempts": attempts }));
            }
            Err(reason) => attempts.push(format!("innertube:{}", reason)),
        }

        return Ok(serde_json::json!({
            "success": false,
            "reason": "no-supported-playlist-source",
            "attempts": attempts
        }));
    };

    match fetch_playlist_via_embed(client, &raw, &pid).await {
        Ok(mut data) => {
            if let Some(obj) = data.as_object_mut() {
                obj.insert("sourceUrl".to_string(), Value::String(raw));
            }
            Ok(serde_json::json!({ "success": true, "data": data, "attempts": attempts }))
        }
        Err(reason) => {
            let final_reason = if attempts.iter().any(|a| a.contains("spotify-playlist-private-or-unavailable"))
                && reason == "playlist-unavailable"
            {
                "spotify-playlist-private-or-unavailable".to_string()
            } else {
                reason
            };
            Ok(serde_json::json!({
                "success": false,
                "reason": final_reason,
                "attempts": attempts
            }))
        }
    }
}
