use crate::services::invidious::SongResult;
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

const INNERTUBE_SEARCH_URL: &str = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
const INNERTUBE_PLAYER_URL: &str = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const INNERTUBE_BROWSE_URL: &str = "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false";
const INNERTUBE_VISITOR_URL: &str = "https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false";

const WEB_CLIENT_VERSION: &str = "2.20250219.01.00";
const WEB_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MOBILE_WEBVIEW_UA: &str =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const VISIONOS_UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const ANDROID_VR_UA: &str =
    "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";
const IOS_UA: &str =
    "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";

const VISITOR_DATA_TTL: Duration = Duration::from_secs(30 * 60);

static API_CLIENT: OnceLock<RwLock<Client>> = OnceLock::new();
static DOWNLOAD_CLIENT: OnceLock<RwLock<Client>> = OnceLock::new();
static VISITOR_DATA_CACHE: OnceLock<Mutex<Option<(Instant, String)>>> = OnceLock::new();
static LAST_WORKING_PROFILE: OnceLock<Mutex<Option<&'static str>>> = OnceLock::new();

#[derive(Debug, Clone)]
pub struct InnerTubeStream {
    pub audio_url: String,
    pub mime_type: String,
    pub ext: String,
    pub content_length: Option<u64>,
    pub matched_title: Option<String>,
    pub duration_secs: Option<f64>,
    pub provider: String,
    pub user_agent: String,
}

fn build_api_client() -> Client {
    Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(8))
        .pool_idle_timeout(Duration::from_secs(15))
        .tcp_keepalive(Duration::from_secs(15))
        .build()
        .expect("Failed to build InnerTube API reqwest client")
}

fn get_api_client() -> Client {
    let lock = API_CLIENT.get_or_init(|| RwLock::new(build_api_client()));
    match lock.read() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    }
}

pub fn reset_api_client() {
    if let Some(lock) = API_CLIENT.get() {
        let fresh = build_api_client();
        match lock.write() {
            Ok(mut guard) => *guard = fresh,
            Err(poisoned) => *poisoned.into_inner() = fresh,
        }
    } else {
        let _ = API_CLIENT.get_or_init(|| RwLock::new(build_api_client()));
    }
}

pub fn invalidate_visitor_data() {
    if let Some(cache) = VISITOR_DATA_CACHE.get() {
        match cache.lock() {
            Ok(mut guard) => *guard = None,
            Err(poisoned) => *poisoned.into_inner() = None,
        }
    }
    if let Some(profile) = LAST_WORKING_PROFILE.get() {
        match profile.lock() {
            Ok(mut guard) => *guard = None,
            Err(poisoned) => *poisoned.into_inner() = None,
        }
    }
}

fn build_download_client() -> Client {
    Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .pool_idle_timeout(Duration::from_secs(20))
        .tcp_keepalive(Duration::from_secs(15))
        .build()
        .expect("Failed to build InnerTube download reqwest client")
}

pub fn get_download_client() -> Client {
    let lock = DOWNLOAD_CLIENT.get_or_init(|| RwLock::new(build_download_client()));
    match lock.read() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    }
}

pub fn reset_download_client() {
    if let Some(lock) = DOWNLOAD_CLIENT.get() {
        let fresh = build_download_client();
        match lock.write() {
            Ok(mut guard) => *guard = fresh,
            Err(poisoned) => *poisoned.into_inner() = fresh,
        }
    } else {
        let _ = DOWNLOAD_CLIENT.get_or_init(|| RwLock::new(build_download_client()));
    }
}

fn is_youtube_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "youtu.be" || h == "youtube.com" || h.ends_with(".youtube.com")
}

pub fn extract_youtube_id(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if !is_youtube_host(&host) {
        return None;
    }

    if host == "youtu.be" {
        return parsed
            .path_segments()?
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
    }

    for (k, v) in parsed.query_pairs() {
        if k == "v" && !v.trim().is_empty() {
            return Some(v.trim().to_string());
        }
    }

    let segments: Vec<&str> = parsed
        .path_segments()
        .map(|s| s.filter(|seg| !seg.is_empty()).collect())
        .unwrap_or_default();
    if segments.len() >= 2
        && matches!(
            segments[0].to_ascii_lowercase().as_str(),
            "shorts" | "embed" | "live" | "v"
        )
    {
        return Some(segments[1].to_string());
    }

    None
}

pub fn extract_youtube_playlist_id(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    let host = parsed.host_str()?;
    if !is_youtube_host(host) {
        return None;
    }

    for (k, v) in parsed.query_pairs() {
        if k == "list" && !v.trim().is_empty() {
            return Some(v.trim().to_string());
        }
    }
    None
}

pub fn parse_duration_text(text: &str) -> Option<u64> {
    let trimmed = text.trim();
    if trimmed.is_empty() || !trimmed.contains(':') {
        return None;
    }
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() != 2 && parts.len() != 3 {
        return None;
    }

    let mut total: u64 = 0;
    for part in parts {
        let num = part.trim().parse::<u64>().ok()?;
        total = total.checked_mul(60)?.checked_add(num)?;
    }
    Some(total)
}

fn extract_yt_text(val: Option<&Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.get("simpleText").and_then(|t| t.as_str()) {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(runs) = v.get("runs").and_then(|r| r.as_array()) {
        let joined: String = runs
            .iter()
            .filter_map(|run| run.get("text").and_then(|t| t.as_str()))
            .collect();
        let trimmed = joined.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

fn strip_artist_prefix(title: &str, artist: &str) -> String {
    let t = title.trim();
    let a = artist.trim();
    if a.is_empty() {
        return t.to_string();
    }
    let prefix = format!("{} - ", a);
    let mut t_iter = t.char_indices();
    for p_ch in prefix.chars() {
        let Some((_, t_ch)) = t_iter.next() else {
            return t.to_string();
        };
        if !t_ch.to_lowercase().eq(p_ch.to_lowercase()) {
            return t.to_string();
        }
    }
    match t_iter.next() {
        Some((rest_idx, _)) => {
            let rest = t[rest_idx..].trim();
            if rest.is_empty() {
                t.to_string()
            } else {
                rest.to_string()
            }
        }
        None => t.to_string(),
    }
}

fn collect_video_renderers(node: &Value, seen: &mut HashSet<String>, out: &mut Vec<SongResult>) {
    if out.len() >= 15 {
        return;
    }

    match node {
        Value::Object(map) => {
            if let Some(vr) = map.get("videoRenderer") {
                if let Some(song) = parse_video_renderer(vr, seen) {
                    out.push(song);
                    if out.len() >= 15 {
                        return;
                    }
                }
            }
            for (k, v) in map {
                if k == "videoRenderer" {
                    continue;
                }
                collect_video_renderers(v, seen, out);
                if out.len() >= 15 {
                    return;
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_video_renderers(item, seen, out);
                if out.len() >= 15 {
                    return;
                }
            }
        }
        _ => {}
    }
}

fn parse_video_renderer(vr: &Value, seen: &mut HashSet<String>) -> Option<SongResult> {
    let vid = vr.get("videoId").and_then(|v| v.as_str())?.trim();
    if vid.is_empty() || seen.contains(vid) {
        return None;
    }

    let length_str = extract_yt_text(vr.get("lengthText"))?;
    let duration = parse_duration_text(&length_str)?;
    let raw_title = extract_yt_text(vr.get("title"))?;
    let artist = extract_yt_text(vr.get("ownerText"))
        .or_else(|| extract_yt_text(vr.get("longBylineText")))
        .or_else(|| extract_yt_text(vr.get("shortBylineText")))
        .unwrap_or_else(|| "Unknown Artist".to_string());

    seen.insert(vid.to_string());
    let clean_title = strip_artist_prefix(&raw_title, &artist);

    Some(SongResult {
        id: format!("yt:{}", vid),
        title: clean_title,
        artist,
        duration,
        cover: format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", vid),
        source_page_url: format!("https://www.youtube.com/watch?v={}", vid),
        requires_full_audio: true,
    })
}

pub fn parse_search_response(root: &Value) -> Vec<SongResult> {
    let mut seen = HashSet::new();
    let mut results = Vec::new();
    collect_video_renderers(root, &mut seen, &mut results);
    results
}

pub async fn search_innertube(query: &str) -> Result<Vec<SongResult>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("empty-query".to_string());
    }

    let body = json!({
        "context": {
            "client": {
                "clientName": "WEB",
                "clientVersion": WEB_CLIENT_VERSION,
                "hl": "en",
                "gl": "US"
            }
        },
        "query": trimmed
    });

    let res = get_api_client()
        .post(INNERTUBE_SEARCH_URL)
        .header("User-Agent", WEB_USER_AGENT)
        .header("X-YouTube-Client-Name", "1")
        .header("X-YouTube-Client-Version", WEB_CLIENT_VERSION)
        .header("Origin", "https://www.youtube.com")
        .header("Referer", "https://www.youtube.com/")
        .json(&body)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .map_err(|e| format!("innertube-search-request-failed: {}", e))?;

    if !res.status().is_success() {
        return Err(format!("innertube-search-status-{}", res.status().as_u16()));
    }

    let root: Value = res
        .json()
        .await
        .map_err(|e| format!("innertube-search-json-failed: {}", e))?;
    let songs = parse_search_response(&root);
    if songs.is_empty() {
        return Err("innertube-search-empty".to_string());
    }
    Ok(songs)
}

fn clean_mime_base(mime: &str) -> String {
    mime.split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn mime_to_ext(mime: &str) -> &'static str {
    let base = clean_mime_base(mime);
    if base.starts_with("audio/mp4") || base.starts_with("video/mp4") {
        "m4a"
    } else if base.starts_with("audio/webm") || base.starts_with("video/webm") {
        "webm"
    } else if base.starts_with("audio/ogg") {
        "ogg"
    } else {
        "m4a"
    }
}

fn is_direct_format_url(fmt: &Value) -> Option<String> {
    if fmt.get("signatureCipher").is_some() || fmt.get("cipher").is_some() {
        return None;
    }
    let url = fmt.get("url")?.as_str()?.trim();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return None;
    }
    let lower = url.to_ascii_lowercase();
    if lower.contains(".m3u8")
        || lower.contains("/manifest/hls")
        || lower.contains("/manifest/dash")
    {
        return None;
    }
    Some(url.to_string())
}

fn parse_format_content_length(fmt: &Value) -> Option<u64> {
    fmt.get("contentLength")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
        })
        .filter(|&len| len > 0)
}

pub fn pick_best_audio_format(
    streaming_data: &Value,
) -> Option<(String, String, String, Option<u64>)> {
    if let Some(adaptive) = streaming_data.get("adaptiveFormats").and_then(|v| v.as_array()) {
        let mut best: Option<(u64, String, String, String, Option<u64>)> = None;

        for fmt in adaptive {
            let Some(url) = is_direct_format_url(fmt) else {
                continue;
            };
            let raw_mime = fmt.get("mimeType").and_then(|m| m.as_str()).unwrap_or("");
            let base_mime = clean_mime_base(raw_mime);
            if !(base_mime.starts_with("audio/mp4")
                || base_mime.starts_with("audio/webm")
                || base_mime.starts_with("audio/ogg"))
            {
                continue;
            }

            let bitrate = fmt
                .get("bitrate")
                .or_else(|| fmt.get("averageBitrate"))
                .and_then(|b| b.as_u64())
                .unwrap_or(0);
            // Slightly favor audio/mp4 (AAC) for universal HTML5 <audio> playback on Android WebView.
            let mp4_bonus = if base_mime == "audio/mp4" { 64_000 } else { 0 };
            let score = bitrate.saturating_add(mp4_bonus);

            if best.as_ref().map(|(s, _, _, _, _)| score > *s).unwrap_or(true) {
                let ext = mime_to_ext(&base_mime).to_string();
                let content_length = parse_format_content_length(fmt);
                best = Some((score, url, base_mime, ext, content_length));
            }
        }

        if let Some((_, url, mime, ext, content_length)) = best {
            return Some((url, mime, ext, content_length));
        }
    }

    if let Some(formats) = streaming_data.get("formats").and_then(|v| v.as_array()) {
        let mut best: Option<(u64, String, String, String, Option<u64>)> = None;
        for fmt in formats {
            let Some(url) = is_direct_format_url(fmt) else {
                continue;
            };
            let raw_mime = fmt.get("mimeType").and_then(|m| m.as_str()).unwrap_or("audio/mp4");
            let base_mime = clean_mime_base(raw_mime);
            let bitrate = fmt
                .get("bitrate")
                .or_else(|| fmt.get("averageBitrate"))
                .and_then(|b| b.as_u64())
                .unwrap_or(0);

            if best.as_ref().map(|(s, _, _, _, _)| bitrate > *s).unwrap_or(true) {
                let ext = mime_to_ext(&base_mime).to_string();
                let content_length = parse_format_content_length(fmt);
                best = Some((bitrate, url, base_mime, ext, content_length));
            }
        }
        if let Some((_, url, mime, ext, content_length)) = best {
            return Some((url, mime, ext, content_length));
        }
    }

    None
}

struct PlayerClientProfile {
    tag: &'static str,
    user_agent: &'static str,
    client_name_header: &'static str,
    client_version_header: &'static str,
    context: Value,
}

fn player_client_profiles() -> Vec<PlayerClientProfile> {
    vec![
        // VISIONOS 1.02 currently serves direct, unbounded (Range: bytes=0-) audio
        // streams accepted by Android WebView <audio> without PO-token 403s.
        PlayerClientProfile {
            tag: "visionos",
            user_agent: VISIONOS_UA,
            client_name_header: "101",
            client_version_header: "1.02",
            context: json!({
                "client": {
                    "clientName": "VISIONOS",
                    "clientVersion": "1.02",
                    "deviceMake": "Apple",
                    "deviceModel": "RealityDevice17,1",
                    "osName": "visionOS",
                    "osVersion": "26.5.23O471",
                    "userAgent": VISIONOS_UA,
                    "hl": "en",
                    "gl": "US"
                }
            }),
        },
        PlayerClientProfile {
            tag: "android_vr",
            user_agent: ANDROID_VR_UA,
            client_name_header: "28",
            client_version_header: "1.65.10",
            context: json!({
                "client": {
                    "clientName": "ANDROID_VR",
                    "clientVersion": "1.65.10",
                    "deviceMake": "Oculus",
                    "deviceModel": "Quest 3",
                    "osName": "Android",
                    "osVersion": "12L",
                    "androidSdkVersion": 32,
                    "userAgent": ANDROID_VR_UA,
                    "hl": "en",
                    "gl": "US"
                }
            }),
        },
        PlayerClientProfile {
            tag: "ios",
            user_agent: IOS_UA,
            client_name_header: "5",
            client_version_header: "21.26.4",
            context: json!({
                "client": {
                    "clientName": "IOS",
                    "clientVersion": "21.26.4",
                    "deviceMake": "Apple",
                    "deviceModel": "iPhone16,2",
                    "osName": "iPhone",
                    "osVersion": "18.3.2.22D82",
                    "userAgent": IOS_UA,
                    "hl": "en",
                    "gl": "US"
                }
            }),
        },
    ]
}

fn ordered_player_client_profiles() -> Vec<PlayerClientProfile> {
    let mut profiles = player_client_profiles();
    let preferred_tag = LAST_WORKING_PROFILE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|g| *g);

    if let Some(tag) = preferred_tag {
        if let Some(pos) = profiles.iter().position(|p| p.tag == tag) {
            if pos > 0 {
                let preferred = profiles.remove(pos);
                profiles.insert(0, preferred);
            }
        }
    }
    profiles
}

fn remember_working_profile(tag: &'static str) {
    if let Ok(mut guard) = LAST_WORKING_PROFILE.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some(tag);
    }
}

pub async fn warm_visitor_data() {
    let _ = get_visitor_data().await;
}

async fn get_visitor_data() -> Option<String> {
    get_visitor_data_with_status().await.0
}

async fn get_visitor_data_with_status() -> (Option<String>, bool) {
    let cache = VISITOR_DATA_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((at, ref vd)) = *guard {
            if at.elapsed() < VISITOR_DATA_TTL && !vd.is_empty() {
                return (Some(vd.clone()), true);
            }
        }
    }

    let body = json!({
        "context": {
            "client": {
                "clientName": "VISIONOS",
                "clientVersion": "1.02",
                "hl": "en",
                "gl": "US"
            }
        }
    });

    let Ok(res) = get_api_client()
        .post(INNERTUBE_VISITOR_URL)
        .header("User-Agent", VISIONOS_UA)
        .json(&body)
        .timeout(Duration::from_secs(4))
        .send()
        .await
    else {
        return (None, false);
    };

    if !res.status().is_success() {
        return (None, false);
    }

    let Ok(root) = res.json::<Value>().await else {
        return (None, false);
    };
    let Some(vd) = root
        .get("responseContext")
        .and_then(|rc| rc.get("visitorData"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        return (None, false);
    };

    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), vd.clone()));
    }
    (Some(vd), false)
}

async fn request_player_json(
    video_id: &str,
    profile: &PlayerClientProfile,
    visitor_data: Option<&str>,
) -> Result<Value, String> {
    let mut context = profile.context.clone();
    if let Some(vd) = visitor_data {
        if let Some(client_obj) = context.get_mut("client").and_then(|c| c.as_object_mut()) {
            client_obj.insert("visitorData".to_string(), Value::String(vd.to_string()));
        }
    }

    let body = json!({
        "videoId": video_id,
        "context": context,
        "contentCheckOk": true,
        "racyCheckOk": true
    });

    let mut req = get_api_client()
        .post(INNERTUBE_PLAYER_URL)
        .header("User-Agent", profile.user_agent)
        .header("X-YouTube-Client-Name", profile.client_name_header)
        .header("X-YouTube-Client-Version", profile.client_version_header);
    if let Some(vd) = visitor_data {
        req = req.header("X-Goog-Visitor-Id", vd);
    }

    let res = req
        .json(&body)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .map_err(|e| format!("{}:request-failed:{}", profile.tag, e))?;

    if !res.status().is_success() {
        return Err(format!("{}:status-{}", profile.tag, res.status().as_u16()));
    }

    res.json::<Value>()
        .await
        .map_err(|e| format!("{}:json-failed:{}", profile.tag, e))
}

async fn probe_webview_stream_url(url: &str) -> bool {
    let resp = match get_api_client()
        .get(url)
        .header("User-Agent", MOBILE_WEBVIEW_UA)
        .header("Range", "bytes=0-")
        .timeout(Duration::from_secs(4))
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return false,
    };

    let status = resp.status();
    if status != StatusCode::OK && status != StatusCode::PARTIAL_CONTENT {
        return false;
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    !(content_type.starts_with("text/") || content_type.contains("mpegurl"))
}

async fn try_resolve_profiles(
    vid: &str,
    visitor_data: Option<&str>,
) -> Result<InnerTubeStream, (String, bool)> {
    let mut last_err = "innertube-no-client-succeeded".to_string();
    let mut saw_request_error = false;

    for profile in ordered_player_client_profiles() {
        let data = match request_player_json(vid, &profile, visitor_data).await {
            Ok(v) => v,
            Err(e) => {
                if e.contains(":request-failed:") {
                    saw_request_error = true;
                }
                last_err = e;
                continue;
            }
        };

        let status = data
            .get("playabilityStatus")
            .and_then(|p| p.get("status"))
            .and_then(|s| s.as_str())
            .unwrap_or("");
        if status != "OK" {
            last_err = format!("{}:playability-{}", profile.tag, status);
            continue;
        }

        let details = data.get("videoDetails");
        let is_live = details
            .and_then(|d| d.get("isLive"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || details
                .and_then(|d| d.get("isLiveContent"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                && details
                    .and_then(|d| d.get("lengthSeconds"))
                    .and_then(|l| l.as_str())
                    .and_then(|s| s.parse::<f64>().ok())
                    .unwrap_or(0.0)
                    <= 0.0;
        if is_live {
            last_err = format!("{}:live-stream", profile.tag);
            continue;
        }

        let Some(streaming_data) = data.get("streamingData") else {
            last_err = format!("{}:missing-streaming-data", profile.tag);
            continue;
        };

        let Some((audio_url, mime_type, ext, content_length)) =
            pick_best_audio_format(streaming_data)
        else {
            last_err = format!("{}:no-direct-audio-format", profile.tag);
            continue;
        };

        let matched_title = details
            .and_then(|d| d.get("title"))
            .and_then(|t| t.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let duration_secs = details
            .and_then(|d| d.get("lengthSeconds"))
            .and_then(|l| {
                l.as_str()
                    .and_then(|s| s.parse::<f64>().ok())
                    .or_else(|| l.as_f64())
            })
            .filter(|&d| d > 0.0);

        if !probe_webview_stream_url(&audio_url).await {
            last_err = format!("{}:stream-probe-rejected", profile.tag);
            continue;
        }

        remember_working_profile(profile.tag);

        return Ok(InnerTubeStream {
            audio_url,
            mime_type,
            ext,
            content_length,
            matched_title,
            duration_secs,
            provider: format!("innertube:{}", profile.tag),
            user_agent: MOBILE_WEBVIEW_UA.to_string(),
        });
    }

    Err((last_err, saw_request_error))
}

pub async fn resolve_innertube_stream(video_id: &str) -> Result<InnerTubeStream, String> {
    let vid = video_id.trim();
    if vid.is_empty() {
        return Err("empty-video-id".to_string());
    }

    let (visitor_data, from_cache) = get_visitor_data_with_status().await;
    match try_resolve_profiles(vid, visitor_data.as_deref()).await {
        Ok(stream) => Ok(stream),
        Err((last_err, saw_request_error)) => {
            invalidate_visitor_data();
            if saw_request_error {
                reset_api_client();
            }

            if from_cache {
                let (fresh_visitor_data, _) = get_visitor_data_with_status().await;
                return try_resolve_profiles(vid, fresh_visitor_data.as_deref())
                    .await
                    .map_err(|(retry_err, retry_req_err)| {
                        if retry_req_err {
                            reset_api_client();
                        }
                        retry_err
                    });
            }

            Err(last_err)
        }
    }
}

pub async fn resolve_track_for_download(
    source_url: Option<&str>,
    title: &str,
    artist: &str,
) -> Result<(String, InnerTubeStream), String> {
    if let Some(vid) = source_url.and_then(extract_youtube_id) {
        let stream = resolve_innertube_stream(&vid).await?;
        return Ok((vid, stream));
    }

    let query = format!("{} {} Official Audio", title.trim(), artist.trim())
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if query.is_empty() {
        return Err("missing-title".to_string());
    }

    let songs = search_innertube(&query).await?;
    let chosen = songs
        .iter()
        .find(|s| s.duration >= 35)
        .or_else(|| songs.first())
        .ok_or_else(|| "no-video-found".to_string())?;

    let vid = extract_youtube_id(&chosen.source_page_url)
        .or_else(|| chosen.id.strip_prefix("yt:").map(ToString::to_string))
        .ok_or_else(|| "no-video-found".to_string())?;

    let stream = resolve_innertube_stream(&vid).await?;
    Ok((vid, stream))
}

fn collect_playlist_video_renderers(
    node: &Value,
    seen: &mut HashSet<String>,
    out: &mut Vec<Value>,
) {
    if out.len() >= 200 {
        return;
    }

    match node {
        Value::Object(map) => {
            if let Some(pvr) = map.get("playlistVideoRenderer") {
                if let Some(track) = parse_playlist_video_renderer(pvr, seen) {
                    out.push(track);
                    if out.len() >= 200 {
                        return;
                    }
                }
            }
            for (k, v) in map {
                if k == "playlistVideoRenderer" {
                    continue;
                }
                collect_playlist_video_renderers(v, seen, out);
                if out.len() >= 200 {
                    return;
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_playlist_video_renderers(item, seen, out);
                if out.len() >= 200 {
                    return;
                }
            }
        }
        _ => {}
    }
}

fn parse_playlist_video_renderer(pvr: &Value, seen: &mut HashSet<String>) -> Option<Value> {
    let vid = pvr.get("videoId").and_then(|v| v.as_str())?.trim();
    if vid.is_empty() || seen.contains(vid) {
        return None;
    }
    let title = extract_yt_text(pvr.get("title"))?;
    let artist = extract_yt_text(pvr.get("shortBylineText"))
        .or_else(|| extract_yt_text(pvr.get("longBylineText")))
        .unwrap_or_else(|| "Unknown Artist".to_string());
    let duration = pvr
        .get("lengthSeconds")
        .and_then(|l| l.as_str().and_then(|s| s.parse::<u64>().ok()).or_else(|| l.as_u64()))
        .or_else(|| {
            extract_yt_text(pvr.get("lengthText")).and_then(|t| parse_duration_text(&t))
        })
        .unwrap_or(0);

    seen.insert(vid.to_string());
    let cover = format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", vid);
    let page_url = format!("https://www.youtube.com/watch?v={}", vid);

    Some(json!({
        "id": format!("yt:{}", vid),
        "title": title,
        "artist": artist,
        "duration": duration,
        "cover": cover,
        "sourcePageUrl": page_url,
        "requiresFullAudio": true,
        "lyrics": []
    }))
}

pub fn parse_playlist_browse_response(
    root: &Value,
) -> (Option<String>, Option<String>, Option<String>, Vec<Value>) {
    let name = root
        .pointer("/metadata/playlistMetadataRenderer/title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| extract_yt_text(root.pointer("/header/playlistHeaderRenderer/title")));

    let owner = extract_yt_text(root.pointer("/header/playlistHeaderRenderer/ownerText"));

    let mut seen = HashSet::new();
    let mut tracks = Vec::new();
    collect_playlist_video_renderers(root, &mut seen, &mut tracks);

    let cover = root
        .pointer("/header/playlistHeaderRenderer/playlistHeaderBanner/heroPlaylistThumbnailRenderer/thumbnail/thumbnails")
        .and_then(|v| v.as_array())
        .and_then(|a| a.last())
        .and_then(|t| t.get("url"))
        .and_then(|u| u.as_str())
        .map(ToString::to_string)
        .or_else(|| {
            tracks
                .first()
                .and_then(|t| t.get("cover"))
                .and_then(|c| c.as_str())
                .map(ToString::to_string)
        });

    (name, owner, cover, tracks)
}

pub async fn fetch_youtube_url_tracks(raw_url: &str) -> Result<Value, String> {
    let trimmed = raw_url.trim();
    let parsed = url::Url::parse(trimmed).map_err(|_| "invalid-url".to_string())?;
    let host = parsed.host_str().unwrap_or("");
    if !is_youtube_host(host) {
        return Err("not-a-youtube-url".to_string());
    }

    if let Some(vid) = extract_youtube_id(trimmed) {
        let visitor_data = get_visitor_data().await;
        let profiles = ordered_player_client_profiles();
        let mut details: Option<Value> = None;
        for profile in &profiles {
            if let Ok(resp) = request_player_json(&vid, profile, visitor_data.as_deref()).await {
                if resp
                    .pointer("/playabilityStatus/status")
                    .and_then(|s| s.as_str())
                    == Some("OK")
                {
                    if let Some(vd) = resp.get("videoDetails") {
                        details = Some(vd.clone());
                        break;
                    }
                }
            }
        }

        let vd = details.ok_or_else(|| "innertube-video-unavailable".to_string())?;
        let title = vd
            .get("title")
            .and_then(|t| t.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "innertube-empty-video".to_string())?;
        let author = vd
            .get("author")
            .and_then(|a| a.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Unknown Artist");
        let duration = vd
            .get("lengthSeconds")
            .and_then(|l| l.as_str().and_then(|s| s.parse::<u64>().ok()).or_else(|| l.as_u64()))
            .unwrap_or(0);
        let cover = vd
            .pointer("/thumbnail/thumbnails")
            .and_then(|t| t.as_array())
            .and_then(|a| a.last())
            .and_then(|item| item.get("url"))
            .and_then(|u| u.as_str())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", vid));
        let page_url = format!("https://www.youtube.com/watch?v={}", vid);

        return Ok(json!({
            "name": title,
            "owner": author,
            "cover": cover,
            "description": format!("Imported from {} via YouTube", author),
            "tracks": [{
                "id": format!("yt:{}", vid),
                "title": title,
                "artist": author,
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
            "via": "innertube"
        }));
    }

    let Some(list_id) = extract_youtube_playlist_id(trimmed) else {
        return Err("unsupported-youtube-url".to_string());
    };

    let body = json!({
        "context": {
            "client": {
                "clientName": "WEB",
                "clientVersion": WEB_CLIENT_VERSION,
                "hl": "en",
                "gl": "US"
            }
        },
        "browseId": format!("VL{}", list_id)
    });

    let res = get_api_client()
        .post(INNERTUBE_BROWSE_URL)
        .header("User-Agent", WEB_USER_AGENT)
        .header("X-YouTube-Client-Name", "1")
        .header("X-YouTube-Client-Version", WEB_CLIENT_VERSION)
        .header("Origin", "https://www.youtube.com")
        .header("Referer", "https://www.youtube.com/")
        .json(&body)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| format!("innertube-browse-failed: {}", e))?;

    if !res.status().is_success() {
        return Err(format!("innertube-browse-status-{}", res.status().as_u16()));
    }

    let root: Value = res
        .json()
        .await
        .map_err(|e| format!("innertube-browse-json-failed: {}", e))?;
    let (name, owner, cover, tracks) = parse_playlist_browse_response(&root);
    if tracks.is_empty() {
        return Err("innertube-empty-playlist".to_string());
    }

    let count = tracks.len();
    Ok(json!({
        "name": name,
        "owner": owner,
        "cover": cover,
        "description": owner.as_ref().map(|o| format!("Imported from YouTube by {}", o)).unwrap_or_else(|| "Imported from YouTube".to_string()),
        "tracks": tracks,
        "fetchedTrackCount": count,
        "trackTotal": count,
        "tracksTruncated": false,
        "sourceTrackLimit": Value::Null,
        "via": "innertube"
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_artist_prefix_is_unicode_safe_with_turkish_dotted_i() {
        assert_eq!(
            strip_artist_prefix("İSTANBUL - Gece", "İSTANBUL"),
            "Gece"
        );
        assert_eq!(
            strip_artist_prefix("İstanbul - Gece", "istanbul"),
            "İstanbul - Gece"
        );
        assert_eq!(
            strip_artist_prefix("İİİ", "ab"),
            "İİİ"
        );
        assert_eq!(
            strip_artist_prefix("Österreich - Walzer", "österreich"),
            "Walzer"
        );
        assert_eq!(
            strip_artist_prefix("Artist - ", "Artist"),
            "Artist -"
        );
    }

    #[test]
    fn parse_duration_text_handles_mm_ss_h_mm_ss_and_live() {
        assert_eq!(parse_duration_text("3:45"), Some(225));
        assert_eq!(parse_duration_text("1:02:05"), Some(3725));
        assert_eq!(parse_duration_text("0:59"), Some(59));
        assert_eq!(parse_duration_text("LIVE"), None);
        assert_eq!(parse_duration_text("SHORTS"), None);
        assert_eq!(parse_duration_text(""), None);
    }

    #[test]
    fn pick_best_audio_format_prefers_direct_audio_rejects_cipher_and_m3u8() {
        let streaming = json!({
            "adaptiveFormats": [
                {
                    "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                    "bitrate": 256000,
                    "signatureCipher": "s=encrypted&url=https://rr1.googlevideo.com/cipher"
                },
                {
                    "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                    "bitrate": 256000,
                    "url": "https://manifest.googlevideo.com/api/manifest/hls_playlist/index.m3u8"
                },
                {
                    "mimeType": "audio/webm; codecs=\"opus\"",
                    "bitrate": 140000,
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=251"
                },
                {
                    "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                    "bitrate": 130000,
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=140"
                }
            ],
            "formats": [
                {
                    "mimeType": "video/mp4; codecs=\"avc1.42001E, mp4a.40.2\"",
                    "bitrate": 500000,
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=18"
                }
            ]
        });

        let picked = pick_best_audio_format(&streaming).expect("should pick audio format");
        assert_eq!(picked.0, "https://rr1.googlevideo.com/videoplayback?itag=140");
        assert_eq!(picked.1, "audio/mp4");
        assert_eq!(picked.2, "m4a");
    }

    #[test]
    fn pick_best_audio_format_falls_back_to_progressive() {
        let streaming = json!({
            "adaptiveFormats": [
                {
                    "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                    "bitrate": 130000,
                    "signatureCipher": "s=abc"
                }
            ],
            "formats": [
                {
                    "mimeType": "video/mp4; codecs=\"avc1.42001E, mp4a.40.2\"",
                    "bitrate": 450000,
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=18"
                }
            ]
        });

        let picked = pick_best_audio_format(&streaming).expect("should fall back to progressive");
        assert_eq!(picked.0, "https://rr1.googlevideo.com/videoplayback?itag=18");
        assert_eq!(picked.2, "m4a");
        assert_eq!(picked.3, None);
    }

    #[test]
    fn pick_best_audio_format_parses_content_length_string_and_number() {
        let with_string = json!({
            "adaptiveFormats": [
                {
                    "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                    "bitrate": 130000,
                    "contentLength": "94371840",
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=140"
                }
            ]
        });
        let picked_str = pick_best_audio_format(&with_string).expect("should parse string contentLength");
        assert_eq!(picked_str.3, Some(94_371_840));

        let with_number = json!({
            "formats": [
                {
                    "mimeType": "video/mp4; codecs=\"avc1.42001E, mp4a.40.2\"",
                    "bitrate": 450000,
                    "contentLength": 12_345_678u64,
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=18"
                }
            ]
        });
        let picked_num = pick_best_audio_format(&with_number).expect("should parse numeric contentLength");
        assert_eq!(picked_num.3, Some(12_345_678));

        let with_zero = json!({
            "adaptiveFormats": [
                {
                    "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                    "bitrate": 130000,
                    "contentLength": "0",
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=140"
                }
            ]
        });
        let picked_zero = pick_best_audio_format(&with_zero).expect("should ignore zero contentLength");
        assert_eq!(picked_zero.3, None);
    }

    #[test]
    fn parse_search_response_extracts_videos_and_skips_live() {
        let payload = json!({
            "contents": {
                "twoColumnSearchResultsRenderer": {
                    "primaryContents": {
                        "sectionListRenderer": {
                            "contents": [{
                                "itemSectionRenderer": {
                                    "contents": [
                                        {
                                            "videoRenderer": {
                                                "videoId": "live1234567",
                                                "title": { "runs": [{ "text": "24/7 Lofi Stream" }] },
                                                "ownerText": { "runs": [{ "text": "Lofi Girl" }] }
                                            }
                                        },
                                        {
                                            "videoRenderer": {
                                                "videoId": "d5gf9dXbPi0",
                                                "title": { "runs": [{ "text": "Billie Eilish - BIRDS OF A FEATHER" }] },
                                                "ownerText": { "runs": [{ "text": "Billie Eilish" }] },
                                                "lengthText": { "simpleText": "3:31" }
                                            }
                                        },
                                        {
                                            "videoRenderer": {
                                                "videoId": "d5gf9dXbPi0",
                                                "title": { "runs": [{ "text": "Duplicate Entry" }] },
                                                "ownerText": { "runs": [{ "text": "Billie Eilish" }] },
                                                "lengthText": { "simpleText": "3:31" }
                                            }
                                        }
                                    ]
                                }
                            }]
                        }
                    }
                }
            }
        });

        let songs = parse_search_response(&payload);
        assert_eq!(songs.len(), 1);
        assert_eq!(songs[0].id, "yt:d5gf9dXbPi0");
        assert_eq!(songs[0].title, "BIRDS OF A FEATHER");
        assert_eq!(songs[0].artist, "Billie Eilish");
        assert_eq!(songs[0].duration, 211);
        assert_eq!(
            songs[0].source_page_url,
            "https://www.youtube.com/watch?v=d5gf9dXbPi0"
        );
    }

    #[test]
    fn extract_playlist_id_and_parse_playlist_browse_response() {
        assert_eq!(
            extract_youtube_playlist_id("https://www.youtube.com/playlist?list=PL12345abc"),
            Some("PL12345abc".to_string())
        );
        assert_eq!(
            extract_youtube_playlist_id("https://music.youtube.com/playlist?list=OLAK5uy_test"),
            Some("OLAK5uy_test".to_string())
        );
        assert_eq!(
            extract_youtube_playlist_id("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"),
            None
        );

        let browse = json!({
            "metadata": {
                "playlistMetadataRenderer": {
                    "title": "Chill Mix"
                }
            },
            "header": {
                "playlistHeaderRenderer": {
                    "ownerText": { "runs": [{ "text": "SiddTify Curated" }] }
                }
            },
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "tabs": [{
                        "tabRenderer": {
                            "content": {
                                "sectionListRenderer": {
                                    "contents": [{
                                        "playlistVideoListRenderer": {
                                            "contents": [
                                                {
                                                    "playlistVideoRenderer": {
                                                        "videoId": "abc12345678",
                                                        "title": { "runs": [{ "text": "First Song" }] },
                                                        "shortBylineText": { "runs": [{ "text": "Artist One" }] },
                                                        "lengthSeconds": "204"
                                                    }
                                                },
                                                {
                                                    "playlistVideoRenderer": {
                                                        "videoId": "def87654321",
                                                        "title": { "simpleText": "Second Song" },
                                                        "shortBylineText": { "runs": [{ "text": "Artist Two" }] },
                                                        "lengthText": { "simpleText": "4:10" }
                                                    }
                                                }
                                            ]
                                        }
                                    }]
                                }
                            }
                        }
                    }]
                }
            }
        });

        let (name, owner, cover, tracks) = parse_playlist_browse_response(&browse);
        assert_eq!(name.as_deref(), Some("Chill Mix"));
        assert_eq!(owner.as_deref(), Some("SiddTify Curated"));
        assert_eq!(
            cover.as_deref(),
            Some("https://i.ytimg.com/vi/abc12345678/mqdefault.jpg")
        );
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0]["id"], "yt:abc12345678");
        assert_eq!(tracks[0]["duration"], 204);
        assert_eq!(tracks[1]["id"], "yt:def87654321");
        assert_eq!(tracks[1]["duration"], 250);
    }

    static TEST_STATE_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn ordered_profiles_promotes_last_working_profile_first() {
        let _guard = TEST_STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        remember_working_profile("ios");
        let ordered = ordered_player_client_profiles();
        assert_eq!(ordered[0].tag, "ios");
        assert_eq!(ordered.len(), 3);
        // Reset back to default first profile so other tests stay deterministic.
        remember_working_profile("visionos");
        let reset = ordered_player_client_profiles();
        assert_eq!(reset[0].tag, "visionos");
    }

    #[test]
    fn invalidate_visitor_data_clears_cache_and_working_profile() {
        let _guard = TEST_STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        {
            let cache = VISITOR_DATA_CACHE.get_or_init(|| Mutex::new(None));
            *cache.lock().unwrap_or_else(|e| e.into_inner()) =
                Some((Instant::now(), "stale-visitor-token".to_string()));
        }
        remember_working_profile("ios");
        assert_eq!(ordered_player_client_profiles()[0].tag, "ios");

        invalidate_visitor_data();

        let cached_vd = VISITOR_DATA_CACHE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        assert!(cached_vd.is_none(), "visitor data cache should be cleared");
        assert_eq!(
            ordered_player_client_profiles()[0].tag,
            "visionos",
            "working profile should reset to default ordering"
        );
    }

    #[test]
    fn reset_api_client_swaps_client_cleanly() {
        let _guard = TEST_STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _before = get_api_client();
        reset_api_client();
        let _after = get_api_client();
        assert!(API_CLIENT.get().is_some());
    }

    #[test]
    fn reset_download_client_swaps_client_cleanly() {
        let _guard = TEST_STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _before = get_download_client();
        reset_download_client();
        let _after = get_download_client();
        assert!(DOWNLOAD_CLIENT.get().is_some());
    }

    #[test]
    #[ignore]
    fn live_resolve_innertube_visionos() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let stream = resolve_innertube_stream("4NRXx6U8ABQ")
                .await
                .expect("VISIONOS InnerTube should resolve Blinding Lights");
            println!(
                "LIVE_INNERTUBE provider={} ext={} mime={} dur={:?}",
                stream.provider, stream.ext, stream.mime_type, stream.duration_secs
            );
            assert!(stream.audio_url.starts_with("https://"));
            assert!(stream.provider.contains("visionos"));
        });
    }
}
