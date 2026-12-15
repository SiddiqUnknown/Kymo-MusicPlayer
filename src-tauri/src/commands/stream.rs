use crate::services::innertube::{
    extract_youtube_id as extract_innertube_video_id, invalidate_visitor_data, reset_api_client,
    resolve_innertube_stream, search_innertube,
};
use crate::services::invidious::{search_invidious, INVIDIOUS_INSTANCES};
use crate::services::ytdlp::{resolve_ytdlp, run_ytdlp_cancellable};
use regex::Regex;
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
#[cfg(not(target_os = "android"))]
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::{watch, Semaphore};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct StreamData {
    #[serde(rename = "audioUrl")]
    pub audio_url: String,
    pub provider: String,
    #[serde(rename = "matchedTitle")]
    pub matched_title: Option<String>,
    #[serde(rename = "resolvedDuration")]
    pub resolved_duration: Option<f64>,
    #[serde(rename = "metadataDuration")]
    pub metadata_duration: Option<f64>,
    #[serde(rename = "sourcePageUrl", skip_serializing_if = "Option::is_none")]
    pub source_page_url: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct StreamResponse {
    pub success: bool,
    pub reason: Option<String>,
    pub data: Option<StreamData>,
}

const STREAM_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const STREAM_CACHE_LIMIT: usize = 50;
const VIDEO_ID_CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const VIDEO_ID_CACHE_LIMIT: usize = 200;
const MIN_FULL_AUDIO_SECONDS: f64 = 35.0;
const CHROME_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Desktop prefers m4a/AAC (cheaper to decode in WebKit) before falling back to any audio.
const YTDLP_DEFAULT_FORMAT: &str =
    "bestaudio[ext=m4a][protocol^=http][protocol!*=m3u8][protocol!*=dash]/bestaudio[acodec^=mp4a][protocol^=http][protocol!*=m3u8][protocol!*=dash]/bestaudio[protocol^=http][protocol!*=m3u8][protocol!*=dash][acodec!=none]/bestaudio[acodec!=none]/best[protocol^=http][protocol!*=m3u8][acodec!=none]/best";
const YTDLP_ANDROID_FORMAT: &str =
    "bestaudio[protocol^=http][protocol!*=m3u8]/best[protocol^=http][protocol!*=m3u8]";

const PROBE_BACKOFF_MS: [u64; 5] = [1000, 1200, 1500, 1800, 2000];

static STREAM_CACHE: OnceLock<Mutex<HashMap<String, (Instant, StreamData)>>> = OnceLock::new();
static VIDEO_ID_CACHE: OnceLock<Mutex<HashMap<String, (Instant, String)>>> = OnceLock::new();
static YTDLP_SEMAPHORE: Semaphore = Semaphore::const_new(1);
static INNERTUBE_SEMAPHORE: Semaphore = Semaphore::const_new(3);
static PROBE_CLIENT: OnceLock<RwLock<Client>> = OnceLock::new();
static INVIDIOUS_CLIENT: OnceLock<RwLock<Client>> = OnceLock::new();
static ACTIVE_GEN: AtomicU64 = AtomicU64::new(0);
static CANCEL_CH: OnceLock<(watch::Sender<u64>, watch::Receiver<u64>)> = OnceLock::new();
static FOREGROUND_INFLIGHT: AtomicUsize = AtomicUsize::new(0);

fn cancel_channel() -> &'static watch::Sender<u64> {
    &CANCEL_CH.get_or_init(|| watch::channel(0u64)).0
}

struct ForegroundGuard;
impl ForegroundGuard {
    fn acquire() -> Self {
        FOREGROUND_INFLIGHT.fetch_add(1, Ordering::SeqCst);
        Self
    }
}
impl Drop for ForegroundGuard {
    fn drop(&mut self) {
        FOREGROUND_INFLIGHT.fetch_sub(1, Ordering::SeqCst);
    }
}

fn build_probe_client() -> Client {
    let builder = Client::builder()
        .redirect(Policy::limited(5))
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(6))
        .pool_idle_timeout(Duration::from_secs(15))
        .tcp_keepalive(Duration::from_secs(15))
        .user_agent(CHROME_USER_AGENT);
    #[cfg(not(target_os = "android"))]
    let builder = builder.local_address(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    builder
        .build()
        .expect("Failed to build probe reqwest client")
}

fn build_invidious_client() -> Client {
    Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(4))
        .pool_idle_timeout(Duration::from_secs(15))
        .tcp_keepalive(Duration::from_secs(15))
        .user_agent(CHROME_USER_AGENT)
        .build()
        .expect("Failed to build invidious reqwest client")
}

fn get_probe_client() -> Client {
    let lock = PROBE_CLIENT.get_or_init(|| RwLock::new(build_probe_client()));
    match lock.read() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    }
}

fn get_invidious_client() -> Client {
    let lock = INVIDIOUS_CLIENT.get_or_init(|| RwLock::new(build_invidious_client()));
    match lock.read() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    }
}

fn reset_http_clients() {
    if let Some(lock) = PROBE_CLIENT.get() {
        let fresh = build_probe_client();
        match lock.write() {
            Ok(mut guard) => *guard = fresh,
            Err(poisoned) => *poisoned.into_inner() = fresh,
        }
    }
    if let Some(lock) = INVIDIOUS_CLIENT.get() {
        let fresh = build_invidious_client();
        match lock.write() {
            Ok(mut guard) => *guard = fresh,
            Err(poisoned) => *poisoned.into_inner() = fresh,
        }
    }
}

fn get_cached_stream(cache_key: &str) -> Option<StreamData> {
    let cache_mutex = STREAM_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut cache) = cache_mutex.lock() {
        if let Some((at, data)) = cache.get(cache_key) {
            if at.elapsed() < STREAM_CACHE_TTL {
                return Some(data.clone());
            }
        }
        cache.remove(cache_key);
    }
    None
}

fn remove_cached_stream(cache_key: &str) {
    let cache_mutex = STREAM_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut cache) = cache_mutex.lock() {
        cache.remove(cache_key);
    }
}

fn put_cached_stream(cache_key: String, data: StreamData) {
    let cache_mutex = STREAM_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut cache) = cache_mutex.lock() {
        if !cache.contains_key(&cache_key) && cache.len() >= STREAM_CACHE_LIMIT {
            if let Some(oldest_key) = cache
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest_key);
            }
        }
        cache.insert(cache_key, (Instant::now(), data));
    }
}

fn video_id_cache_key(title: &str, artist: &str) -> Option<String> {
    let clean_title = title.trim().to_ascii_lowercase();
    if clean_title.is_empty() {
        return None;
    }
    let clean_artist = artist.trim().to_ascii_lowercase();
    Some(format!("{}|{}", clean_title, clean_artist))
}

fn get_cached_video_id(title: &str, artist: &str) -> Option<String> {
    let key = video_id_cache_key(title, artist)?;
    let cache_mutex = VIDEO_ID_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut cache) = cache_mutex.lock() {
        if let Some((at, vid)) = cache.get(&key) {
            if at.elapsed() < VIDEO_ID_CACHE_TTL && !vid.is_empty() {
                return Some(vid.clone());
            }
        }
        cache.remove(&key);
    }
    None
}

fn put_cached_video_id(title: &str, artist: &str, video_id: &str) {
    let trimmed_vid = video_id.trim();
    if trimmed_vid.is_empty() {
        return;
    }
    let Some(key) = video_id_cache_key(title, artist) else {
        return;
    };
    let cache_mutex = VIDEO_ID_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut cache) = cache_mutex.lock() {
        if !cache.contains_key(&key) && cache.len() >= VIDEO_ID_CACHE_LIMIT {
            if let Some(oldest_key) = cache
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest_key);
            }
        }
        cache.insert(key, (Instant::now(), trimmed_vid.to_string()));
    }
}

fn remove_cached_video_id(title: &str, artist: &str) {
    let Some(key) = video_id_cache_key(title, artist) else {
        return;
    };
    let cache_mutex = VIDEO_ID_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut cache) = cache_mutex.lock() {
        cache.remove(&key);
    }
}

pub fn sanitize_title_for_search(title: &str) -> String {
    static BRACKET_RE: OnceLock<Regex> = OnceLock::new();
    static SUFFIX_RE: OnceLock<Regex> = OnceLock::new();
    static SYMBOL_RE: OnceLock<Regex> = OnceLock::new();
    static SPACE_RE: OnceLock<Regex> = OnceLock::new();

    let bracket_re = BRACKET_RE
        .get_or_init(|| Regex::new(r"\([^()]*\)|\[[^\[\]]*\]|\{[^}]*\}").expect("valid regex"));
    let suffix_re = SUFFIX_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:official\s+(?:music\s+)?(?:video|audio)|lyric\s+video|audio|visualizer|mv|hd|hq|4k|8k|ft\.?|feat\.?|featuring)\b")
            .expect("valid regex")
    });
    let symbol_re = SYMBOL_RE
        .get_or_init(|| Regex::new(r"[^\p{L}\p{N}\s''&\-]+").expect("valid regex"));
    let space_re = SPACE_RE.get_or_init(|| Regex::new(r"\s+").expect("valid regex"));

    let mut cleaned = title.to_string();
    loop {
        let next = bracket_re.replace_all(&cleaned, " ").into_owned();
        if next == cleaned {
            break;
        }
        cleaned = next;
    }

    cleaned = suffix_re.replace_all(&cleaned, " ").into_owned();
    cleaned = symbol_re.replace_all(&cleaned, " ").into_owned();
    let collapsed = space_re.replace_all(&cleaned, " ").trim().to_string();

    if collapsed.is_empty() {
        space_re.replace_all(title, " ").trim().to_string()
    } else {
        collapsed
    }
}

pub fn build_search_queries(title: &str, artist: &str, source_url: Option<&str>) -> Vec<String> {
    if let Some(url) = source_url.map(str::trim).filter(|s| !s.is_empty()) {
        return vec![url.to_string()];
    }

    let clean_title = title.replace('"', "").trim().to_string();
    let clean_artist = artist.replace('"', "").trim().to_string();
    let sanitized = sanitize_title_for_search(&clean_title);

    let candidates = [
        format!("ytsearch1:{} {} Official Audio", sanitized, clean_artist),
        format!("ytsearch1:{} {}", clean_title, clean_artist),
        format!("ytsearch1:{} {} Audio", sanitized, clean_artist),
    ];

    let mut queries = Vec::new();
    for cand in candidates {
        let normalized = cand.split_whitespace().collect::<Vec<_>>().join(" ");
        if !normalized.is_empty() && !queries.contains(&normalized) {
            queries.push(normalized);
        }
    }
    queries
}

fn is_direct_http_playable(url: &str, protocol: &str, ext: &str, acodec: Option<&str>) -> bool {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return false;
    }
    if ext.eq_ignore_ascii_case("mhtml") {
        return false;
    }
    let proto_lower = protocol.to_ascii_lowercase();
    if proto_lower.contains("m3u8") || proto_lower.contains("dash") {
        return false;
    }
    if trimmed.to_ascii_lowercase().contains(".m3u8") {
        return false;
    }
    if let Some(ac) = acodec {
        if ac.eq_ignore_ascii_case("none") {
            return false;
        }
    }
    true
}

fn format_bitrate(fmt: &Value) -> f64 {
    fmt.get("abr")
        .and_then(|v| v.as_f64())
        .or_else(|| fmt.get("tbr").and_then(|v| v.as_f64()))
        .or_else(|| fmt.get("abitrate").and_then(|v| v.as_f64()))
        .unwrap_or(0.0)
}

// Desktop playback decodes AAC cheaper than Opus in the webview; Android keeps plain
// bitrate ordering so its behaviour stays exactly as it was.
fn aac_rank(fmt: &Value) -> u8 {
    if cfg!(target_os = "android") {
        return 0;
    }
    let ext = fmt.get("ext").and_then(|e| e.as_str()).unwrap_or("");
    let acodec = fmt.get("acodec").and_then(|a| a.as_str()).unwrap_or("");
    u8::from(ext.eq_ignore_ascii_case("m4a") || acodec.to_ascii_lowercase().starts_with("mp4a"))
}

pub fn pick_playable_audio_url(entry: &Value) -> Option<String> {
    if let Some(formats) = entry.get("formats").and_then(|f| f.as_array()) {
        let mut audio_only: Vec<(u8, f64, String)> = Vec::new();
        let mut progressive: Vec<(u8, f64, String)> = Vec::new();

        for fmt in formats {
            let Some(url) = fmt.get("url").and_then(|u| u.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let protocol = fmt.get("protocol").and_then(|p| p.as_str()).unwrap_or("");
            let ext = fmt.get("ext").and_then(|e| e.as_str()).unwrap_or("");
            let acodec = fmt.get("acodec").and_then(|a| a.as_str());
            let vcodec = fmt.get("vcodec").and_then(|v| v.as_str()).unwrap_or("none");

            if !is_direct_http_playable(url, protocol, ext, acodec) {
                continue;
            }

            let br = format_bitrate(fmt);
            let rank = aac_rank(fmt);
            let has_audio = acodec.map(|a| !a.eq_ignore_ascii_case("none") && !a.is_empty()).unwrap_or(false);
            if has_audio && vcodec.eq_ignore_ascii_case("none") {
                audio_only.push((rank, br, url.to_string()));
            } else if has_audio {
                progressive.push((rank, br, url.to_string()));
            }
        }

        if !audio_only.is_empty() {
            audio_only.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.total_cmp(&a.1)));
            return Some(audio_only.remove(0).2);
        }
        if !progressive.is_empty() {
            progressive.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.total_cmp(&a.1)));
            return Some(progressive.remove(0).2);
        }
    }

    let url = entry.get("url").and_then(|u| u.as_str())?.trim();
    let protocol = entry.get("protocol").and_then(|p| p.as_str()).unwrap_or("");
    let ext = entry.get("ext").and_then(|e| e.as_str()).unwrap_or("");
    let acodec = entry.get("acodec").and_then(|a| a.as_str());
    if is_direct_http_playable(url, protocol, ext, acodec) {
        Some(url.to_string())
    } else {
        None
    }
}

fn is_live_entry(entry: &Value) -> bool {
    if entry.get("is_live").and_then(|v| v.as_bool()) == Some(true) {
        return true;
    }
    matches!(
        entry.get("live_status").and_then(|v| v.as_str()),
        Some("is_live") | Some("is_upcoming")
    )
}

fn is_preview_clip(entry_duration: Option<f64>, metadata_duration: Option<f64>) -> bool {
    let expected_short = metadata_duration
        .map(|d| d > 0.0 && d < MIN_FULL_AUDIO_SECONDS)
        .unwrap_or(false);
    if expected_short {
        return false;
    }
    entry_duration
        .map(|d| d > 0.0 && d < MIN_FULL_AUDIO_SECONDS)
        .unwrap_or(false)
}

async fn wait_for_stream_ready(
    client: &Client,
    url: &str,
    cancel_rx: &mut watch::Receiver<u64>,
    my_gen: u64,
) -> Result<bool, &'static str> {
    for attempt in 0..=PROBE_BACKOFF_MS.len() {
        if *cancel_rx.borrow() != my_gen {
            return Err("aborted");
        }

        let probe_res = tokio::select! {
            res = client.get(url).header("Range", "bytes=0-1023").send() => res,
            _ = cancel_rx.wait_for(|g| *g != my_gen) => return Err("aborted"),
        };

        match probe_res {
            Ok(resp) => {
                let status = resp.status();
                if status == StatusCode::OK || status == StatusCode::PARTIAL_CONTENT {
                    let content_type = resp
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    drop(resp);
                    if content_type.starts_with("text/") || content_type.contains("mpegurl") {
                        return Ok(false);
                    }
                    return Ok(true);
                }

                drop(resp);
                if status == StatusCode::FORBIDDEN && attempt < PROBE_BACKOFF_MS.len() {
                    let delay = Duration::from_millis(PROBE_BACKOFF_MS[attempt]);
                    tokio::select! {
                        _ = tokio::time::sleep(delay) => {}
                        _ = cancel_rx.wait_for(|g| *g != my_gen) => return Err("aborted"),
                    }
                    continue;
                }
                return Ok(false);
            }
            Err(_) => return Ok(false),
        }
    }

    Ok(false)
}

async fn resolve_ytdlp_entry(
    target: &str,
    player_client: Option<&str>,
    timeout: Duration,
    cancel_rx: &mut watch::Receiver<u64>,
    my_gen: u64,
) -> Result<Value, String> {
    let mut args = vec![
        "-4",
        "--no-warnings",
        "--no-playlist",
        "--no-config",
        "--ignore-config",
        "--socket-timeout",
        "15",
    ];
    let client_arg;
    if let Some(client) = player_client {
        args.push("--extractor-args");
        client_arg = format!("youtube:player_client={}", client);
        args.push(&client_arg);
        args.push("-f");
        args.push(YTDLP_ANDROID_FORMAT);
    } else {
        args.push("-f");
        args.push(YTDLP_DEFAULT_FORMAT);
    }
    args.push("-J");
    args.push(target);

    let output = run_ytdlp_cancellable(&args, timeout, cancel_rx, my_gen).await?;
    let parsed: Value = serde_json::from_str(&output).map_err(|e| e.to_string())?;
    let entry = parsed
        .get("entries")
        .and_then(|e| e.as_array())
        .and_then(|a| a.first())
        .cloned()
        .unwrap_or(parsed);
    Ok(entry)
}

fn build_stream_data(entry: &Value, audio_url: String, provider: &str, metadata_duration: Option<f64>) -> StreamData {
    let matched_title = entry
        .get("title")
        .and_then(|t| t.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let resolved_duration = entry
        .get("duration")
        .and_then(|d| d.as_f64())
        .filter(|&d| d > 0.0)
        .or(metadata_duration);
    let source_page_url = entry
        .get("webpage_url")
        .and_then(|u| u.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    StreamData {
        audio_url,
        provider: provider.to_string(),
        matched_title,
        resolved_duration,
        metadata_duration,
        source_page_url,
    }
}

async fn probe_invidious_video(
    client: &Client,
    base: &str,
    vid: &str,
    metadata_duration: Option<f64>,
) -> Option<StreamData> {
    let api_url = format!("{}/api/v1/videos/{}", base, vid);
    let res = client.get(&api_url).send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    let video_data = res.json::<Value>().await.ok()?;
    let length_seconds = video_data.get("lengthSeconds").and_then(|v| v.as_f64());
    if is_preview_clip(length_seconds, metadata_duration) {
        return None;
    }

    let formats = video_data.get("adaptiveFormats")?.as_array()?;
    let mut best: Option<(i64, String)> = None;
    for fmt in formats {
        let mime = fmt.get("type").and_then(|t| t.as_str()).unwrap_or("");
        if !mime.starts_with("audio/") {
            continue;
        }
        let Some(u) = fmt.get("url").and_then(|u| u.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let bitrate = fmt.get("bitrate").and_then(|b| b.as_i64()).unwrap_or(0);
        if best.as_ref().map(|(b, _)| bitrate > *b).unwrap_or(true) {
            best = Some((bitrate, u.to_string()));
        }
    }

    let (_, url) = best?;
    let host = base.trim_start_matches("https://").trim_start_matches("http://");
    let matched_title = video_data
        .get("title")
        .and_then(|t| t.as_str())
        .map(ToString::to_string);

    Some(StreamData {
        audio_url: url,
        provider: format!("invidious:{}", host),
        matched_title,
        resolved_duration: length_seconds.or(metadata_duration),
        metadata_duration,
        source_page_url: Some(format!("https://www.youtube.com/watch?v={}", vid)),
    })
}

async fn fallback_innertube(
    source_url: Option<&str>,
    title: &str,
    artist: &str,
    metadata_duration: Option<f64>,
    cancel_rx: &mut watch::Receiver<u64>,
    my_gen: u64,
) -> Option<StreamData> {
    if *cancel_rx.borrow() != my_gen {
        return None;
    }

    let (video_id, used_cached_vid) = if let Some(vid) = source_url
        .and_then(extract_innertube_video_id)
        .or_else(|| source_url.and_then(extract_youtube_id))
    {
        (vid, false)
    } else if let Some(cached_vid) = get_cached_video_id(title, artist) {
        (cached_vid, true)
    } else {
        let sanitized = sanitize_title_for_search(title);
        let query = format!("{} {} Official Audio", sanitized, artist)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if query.is_empty() {
            return None;
        }
        let search_fut = search_innertube(&query);
        let songs = match tokio::select! {
            res = tokio::time::timeout(Duration::from_secs(6), search_fut) => res,
            _ = cancel_rx.wait_for(|g| *g != my_gen) => return None,
        } {
            Ok(Ok(items)) => items,
            _ => return None,
        };

        let chosen = songs
            .iter()
            .find(|item| !is_preview_clip(Some(item.duration as f64), metadata_duration))
            .or_else(|| songs.first())?;

        let found_vid = extract_innertube_video_id(&chosen.source_page_url)
            .or_else(|| chosen.id.strip_prefix("yt:").map(ToString::to_string))?;
        (found_vid, false)
    };

    // resolve_innertube_stream already performs a single unbounded
    // Range: bytes=0- probe with MOBILE_WEBVIEW_UA for each candidate profile and
    // is cancelled cleanly when cancel_rx advances, avoiding a duplicate
    // googlevideo.com round-trip.
    let stream = match tokio::select! {
        res = tokio::time::timeout(
            Duration::from_secs(20),
            resolve_innertube_stream(&video_id),
        ) => res,
        _ = cancel_rx.wait_for(|g| *g != my_gen) => return None,
    } {
        Ok(Ok(s)) => s,
        _ => {
            if used_cached_vid {
                remove_cached_video_id(title, artist);
            }
            return None;
        }
    };

    if is_preview_clip(stream.duration_secs, metadata_duration) {
        if used_cached_vid {
            remove_cached_video_id(title, artist);
        }
        return None;
    }

    if source_url.is_none() {
        put_cached_video_id(title, artist, &video_id);
    }

    Some(StreamData {
        audio_url: stream.audio_url,
        provider: stream.provider,
        matched_title: stream.matched_title,
        resolved_duration: stream.duration_secs.or(metadata_duration),
        metadata_duration,
        source_page_url: Some(format!("https://www.youtube.com/watch?v={}", video_id)),
    })
}

async fn fallback_invidious(
    source_url: Option<&str>,
    title: &str,
    artist: &str,
    metadata_duration: Option<f64>,
    cancel_rx: &mut watch::Receiver<u64>,
    my_gen: u64,
) -> Option<StreamData> {
    if *cancel_rx.borrow() != my_gen {
        return None;
    }

    let (video_id, used_cached_vid) = if let Some(u) = source_url {
        (extract_youtube_id(u)?, false)
    } else if let Some(cached_vid) = get_cached_video_id(title, artist) {
        (cached_vid, true)
    } else {
        let query = format!("{} {}", title, artist).trim().to_string();
        if query.is_empty() {
            return None;
        }
        let search_fut = search_invidious(&query);
        let found = match tokio::select! {
            res = tokio::time::timeout(Duration::from_secs(3), search_fut) => res,
            _ = cancel_rx.wait_for(|g| *g != my_gen) => return None,
        } {
            Ok(Ok(items)) => items
                .first()
                .and_then(|item| extract_youtube_id(&item.source_page_url)),
            _ => None,
        }?;
        (found, false)
    };

    let inv_client = get_invidious_client();
    let probe_client = get_probe_client();

    let mut set = tokio::task::JoinSet::new();
    for &base in INVIDIOUS_INSTANCES {
        let vid = video_id.clone();
        let client = inv_client.clone();
        set.spawn(async move {
            probe_invidious_video(&client, base, &vid, metadata_duration).await
        });
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while !set.is_empty() {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() || *cancel_rx.borrow() != my_gen {
            break;
        }
        let next = tokio::select! {
            res = tokio::time::timeout(remaining, set.join_next()) => res,
            _ = cancel_rx.wait_for(|g| *g != my_gen) => return None,
        };
        match next {
            Ok(Some(Ok(Some(candidate)))) => {
                match wait_for_stream_ready(&probe_client, &candidate.audio_url, cancel_rx, my_gen).await {
                    Ok(true) => {
                        if source_url.is_none() {
                            put_cached_video_id(title, artist, &video_id);
                        }
                        return Some(candidate);
                    }
                    Err("aborted") => return None,
                    _ => {}
                }
            }
            Ok(Some(_)) => continue,
            _ => break,
        }
    }

    if used_cached_vid && *cancel_rx.borrow() == my_gen {
        remove_cached_video_id(title, artist);
    }
    None
}

#[tauri::command]
pub async fn stream_resolve_full_audio(track: Value) -> Result<StreamResponse, String> {
    let source_url = track
        .get("sourcePageUrl")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let title = track
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let artist = track
        .get("artist")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let metadata_duration = track.get("duration").and_then(|v| v.as_f64());
    let force = track.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
    let background = track
        .get("background")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if title.is_empty() && source_url.is_none() {
        return Ok(StreamResponse {
            success: false,
            reason: Some("missing-title".to_string()),
            data: None,
        });
    }

    let cache_key = format!(
        "{}|{}",
        source_url.as_deref().unwrap_or(title).to_lowercase(),
        artist.to_lowercase()
    );

    if force {
        remove_cached_stream(&cache_key);
        remove_cached_video_id(title, artist);
        invalidate_visitor_data();
        reset_api_client();
        reset_http_clients();
    } else if let Some(cached) = get_cached_stream(&cache_key) {
        return Ok(StreamResponse {
            success: true,
            reason: None,
            data: Some(cached),
        });
    }

    let has_ytdlp = resolve_ytdlp().is_some();
    let semaphore = if has_ytdlp {
        &YTDLP_SEMAPHORE
    } else {
        &INNERTUBE_SEMAPHORE
    };

    let (_fg_guard, _permit, my_gen, mut cancel_rx) = if background {
        if FOREGROUND_INFLIGHT.load(Ordering::SeqCst) > 0 {
            return Ok(StreamResponse {
                success: false,
                reason: Some("aborted".to_string()),
                data: None,
            });
        }
        let Ok(permit) = semaphore.try_acquire() else {
            return Ok(StreamResponse {
                success: false,
                reason: Some("aborted".to_string()),
                data: None,
            });
        };
        let my_gen = ACTIVE_GEN.load(Ordering::SeqCst);
        let cancel_rx = cancel_channel().subscribe();
        if FOREGROUND_INFLIGHT.load(Ordering::SeqCst) > 0 || *cancel_rx.borrow() != my_gen {
            return Ok(StreamResponse {
                success: false,
                reason: Some("aborted".to_string()),
                data: None,
            });
        }
        (None, permit, my_gen, cancel_rx)
    } else {
        let fg_guard = ForegroundGuard::acquire();
        let my_gen = ACTIVE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        cancel_channel().send_replace(my_gen);
        let mut cancel_rx = cancel_channel().subscribe();

        let permit = tokio::select! {
            permit = semaphore.acquire() => permit.map_err(|e| e.to_string())?,
            _ = cancel_rx.wait_for(|g| *g != my_gen) => {
                return Ok(StreamResponse {
                    success: false,
                    reason: Some("aborted".to_string()),
                    data: None,
                });
            }
        };
        if *cancel_rx.borrow() != my_gen {
            return Ok(StreamResponse {
                success: false,
                reason: Some("aborted".to_string()),
                data: None,
            });
        }
        (Some(fg_guard), permit, my_gen, cancel_rx)
    };

    if !force {
        if let Some(cached) = get_cached_stream(&cache_key) {
            return Ok(StreamResponse {
                success: true,
                reason: None,
                data: Some(cached),
            });
        }
    }

    let probe_client = get_probe_client();

    if has_ytdlp {
        let queries = build_search_queries(title, artist, source_url.as_deref());

        for query in &queries {
            if *cancel_rx.borrow() != my_gen {
                return Ok(StreamResponse {
                    success: false,
                    reason: Some("aborted".to_string()),
                    data: None,
                });
            }

            let mut discovered_page_url: Option<String> = None;

            match resolve_ytdlp_entry(
                query,
                None,
                Duration::from_secs(25),
                &mut cancel_rx,
                my_gen,
            )
            .await
            {
                Ok(entry) => {
                    if is_live_entry(&entry) {
                        continue;
                    }
                    let entry_duration = entry.get("duration").and_then(|d| d.as_f64());
                    if is_preview_clip(entry_duration, metadata_duration) {
                        continue;
                    }
                    discovered_page_url = entry
                        .get("webpage_url")
                        .and_then(|u| u.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string);

                    if let Some(audio_url) = pick_playable_audio_url(&entry) {
                        match wait_for_stream_ready(&probe_client, &audio_url, &mut cancel_rx, my_gen).await {
                            Ok(true) => {
                                let data = build_stream_data(&entry, audio_url, "yt-dlp", metadata_duration);
                                if source_url.is_none() {
                                    if let Some(ref url) = data.source_page_url {
                                        if let Some(vid) = extract_innertube_video_id(url).or_else(|| extract_youtube_id(url)) {
                                            put_cached_video_id(title, artist, &vid);
                                        }
                                    }
                                }
                                put_cached_stream(cache_key, data.clone());
                                return Ok(StreamResponse {
                                    success: true,
                                    reason: None,
                                    data: Some(data),
                                });
                            }
                            Err("aborted") => {
                                return Ok(StreamResponse {
                                    success: false,
                                    reason: Some("aborted".to_string()),
                                    data: None,
                                });
                            }
                            _ => {}
                        }
                    }
                }
                Err(err) if err == "aborted" => {
                    return Ok(StreamResponse {
                        success: false,
                        reason: Some("aborted".to_string()),
                        data: None,
                    });
                }
                Err(_) => {}
            }

            if *cancel_rx.borrow() != my_gen {
                return Ok(StreamResponse {
                    success: false,
                    reason: Some("aborted".to_string()),
                    data: None,
                });
            }

            let android_target = discovered_page_url.as_deref().unwrap_or(query.as_str());
            match resolve_ytdlp_entry(
                android_target,
                Some("android"),
                Duration::from_secs(20),
                &mut cancel_rx,
                my_gen,
            )
            .await
            {
                Ok(entry) => {
                    if is_live_entry(&entry) {
                        continue;
                    }
                    let entry_duration = entry.get("duration").and_then(|d| d.as_f64());
                    if is_preview_clip(entry_duration, metadata_duration) {
                        continue;
                    }
                    if let Some(audio_url) = pick_playable_audio_url(&entry) {
                        match wait_for_stream_ready(&probe_client, &audio_url, &mut cancel_rx, my_gen).await {
                            Ok(true) => {
                                let data = build_stream_data(&entry, audio_url, "yt-dlp:android", metadata_duration);
                                if source_url.is_none() {
                                    if let Some(ref url) = data.source_page_url {
                                        if let Some(vid) = extract_innertube_video_id(url).or_else(|| extract_youtube_id(url)) {
                                            put_cached_video_id(title, artist, &vid);
                                        }
                                    }
                                }
                                put_cached_stream(cache_key, data.clone());
                                return Ok(StreamResponse {
                                    success: true,
                                    reason: None,
                                    data: Some(data),
                                });
                            }
                            Err("aborted") => {
                                return Ok(StreamResponse {
                                    success: false,
                                    reason: Some("aborted".to_string()),
                                    data: None,
                                });
                            }
                            _ => {}
                        }
                    }
                }
                Err(err) if err == "aborted" => {
                    return Ok(StreamResponse {
                        success: false,
                        reason: Some("aborted".to_string()),
                        data: None,
                    });
                }
                Err(_) => {}
            }
        }
    }

    if let Some(data) = fallback_innertube(
        source_url.as_deref(),
        title,
        artist,
        metadata_duration,
        &mut cancel_rx,
        my_gen,
    )
    .await
    {
        put_cached_stream(cache_key, data.clone());
        return Ok(StreamResponse {
            success: true,
            reason: None,
            data: Some(data),
        });
    }

    if let Some(data) = fallback_invidious(
        source_url.as_deref(),
        title,
        artist,
        metadata_duration,
        &mut cancel_rx,
        my_gen,
    )
    .await
    {
        put_cached_stream(cache_key, data.clone());
        return Ok(StreamResponse {
            success: true,
            reason: None,
            data: Some(data),
        });
    }

    if *cancel_rx.borrow() != my_gen {
        return Ok(StreamResponse {
            success: false,
            reason: Some("aborted".to_string()),
            data: None,
        });
    }

    Ok(StreamResponse {
        success: false,
        reason: Some("no-provider-match".to_string()),
        data: None,
    })
}

fn extract_youtube_id(url: &str) -> Option<String> {
    if let Ok(parsed) = url::Url::parse(url) {
        if parsed.host_str() == Some("youtu.be") {
            return parsed
                .path_segments()
                .and_then(|mut s| s.next())
                .map(|id| id.to_string());
        }
        for (k, v) in parsed.query_pairs() {
            if k == "v" {
                return Some(v.to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sanitize_strips_brackets_and_suffixes() {
        assert_eq!(
            sanitize_title_for_search("Blinding Lights (Remastered) [Official Video]"),
            "Blinding Lights"
        );
        assert_eq!(
            sanitize_title_for_search("Song Title (feat. Someone) Official Audio"),
            "Song Title"
        );
    }

    #[test]
    fn build_queries_uses_direct_url_when_given() {
        assert_eq!(
            build_search_queries("Title", "Artist", Some("https://www.youtube.com/watch?v=abc")),
            vec!["https://www.youtube.com/watch?v=abc".to_string()]
        );
    }

    #[test]
    fn build_queries_builds_expected_variants() {
        let q = build_search_queries("Blinding Lights (Remastered)", "The Weeknd", None);
        assert_eq!(
            q,
            vec![
                "ytsearch1:Blinding Lights The Weeknd Official Audio".to_string(),
                "ytsearch1:Blinding Lights (Remastered) The Weeknd".to_string(),
                "ytsearch1:Blinding Lights The Weeknd Audio".to_string(),
            ]
        );
    }

    #[test]
    fn pick_playable_rejects_m3u8_and_mhtml_and_prefers_audio_only() {
        let entry = json!({
            "formats": [
                {
                    "url": "https://i.ytimg.com/sb/abc/storyboard.mhtml",
                    "ext": "mhtml",
                    "protocol": "mhtml",
                    "acodec": "none",
                    "vcodec": "none",
                    "abr": 999
                },
                {
                    "url": "https://manifest.googlevideo.com/api/manifest/hls_playlist/index.m3u8",
                    "ext": "mp4",
                    "protocol": "m3u8_native",
                    "acodec": "mp4a.40.2",
                    "vcodec": "none",
                    "abr": 256
                },
                {
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=18",
                    "ext": "mp4",
                    "protocol": "https",
                    "acodec": "mp4a.40.2",
                    "vcodec": "avc1.42001E",
                    "tbr": 500
                },
                {
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=251",
                    "ext": "webm",
                    "protocol": "https",
                    "acodec": "opus",
                    "vcodec": "none",
                    "abr": 130
                }
            ]
        });

        assert_eq!(
            pick_playable_audio_url(&entry).as_deref(),
            Some("https://rr1.googlevideo.com/videoplayback?itag=251")
        );
    }

    #[test]
    fn pick_playable_falls_back_to_progressive_when_no_audio_only() {
        let entry = json!({
            "formats": [
                {
                    "url": "https://manifest.googlevideo.com/index.m3u8",
                    "ext": "mp4",
                    "protocol": "m3u8_native",
                    "acodec": "mp4a.40.2",
                    "vcodec": "none"
                },
                {
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=18",
                    "ext": "mp4",
                    "protocol": "https",
                    "acodec": "mp4a.40.2",
                    "vcodec": "avc1.42001E",
                    "tbr": 400
                }
            ]
        });

        assert_eq!(
            pick_playable_audio_url(&entry).as_deref(),
            Some("https://rr1.googlevideo.com/videoplayback?itag=18")
        );
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn pick_playable_prefers_m4a_over_higher_bitrate_webm() {
        let entry = json!({
            "formats": [
                {
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=251",
                    "ext": "webm",
                    "protocol": "https",
                    "acodec": "opus",
                    "vcodec": "none",
                    "abr": 160
                },
                {
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=140",
                    "ext": "m4a",
                    "protocol": "https",
                    "acodec": "mp4a.40.2",
                    "vcodec": "none",
                    "abr": 128
                }
            ]
        });

        assert_eq!(
            pick_playable_audio_url(&entry).as_deref(),
            Some("https://rr1.googlevideo.com/videoplayback?itag=140")
        );
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn pick_playable_falls_back_to_webm_when_m4a_missing() {
        let entry = json!({
            "formats": [
                {
                    "url": "https://rr1.googlevideo.com/videoplayback?itag=251",
                    "ext": "webm",
                    "protocol": "https",
                    "acodec": "opus",
                    "vcodec": "none",
                    "abr": 160
                }
            ]
        });

        assert_eq!(
            pick_playable_audio_url(&entry).as_deref(),
            Some("https://rr1.googlevideo.com/videoplayback?itag=251")
        );
    }

    #[test]
    fn cancel_channel_updates_generation_and_supersedes_previous() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let gen1 = ACTIVE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
            cancel_channel().send_replace(gen1);
            let mut rx1 = cancel_channel().subscribe();
            assert_eq!(*rx1.borrow(), gen1);

            let gen2 = ACTIVE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
            cancel_channel().send_replace(gen2);
            let rx2 = cancel_channel().subscribe();
            assert_eq!(*rx2.borrow(), gen2);

            let waited = tokio::time::timeout(
                Duration::from_millis(200),
                rx1.wait_for(|g| *g != gen1),
            )
            .await
            .expect("receiver should wake promptly")
            .expect("channel stays open");
            assert_eq!(*waited, gen2);
        });
    }

    #[test]
    fn probe_client_initializes_cleanly() {
        let _ = get_probe_client();
    }

    #[test]
    fn video_id_cache_roundtrips_case_insensitively() {
        put_cached_video_id("Blinding Lights", "The Weeknd", "4NRXx6U8ABQ");
        assert_eq!(
            get_cached_video_id("  blinding lights ", "THE WEEKND"),
            Some("4NRXx6U8ABQ".to_string())
        );
        assert_eq!(get_cached_video_id("", "The Weeknd"), None);
    }

    #[test]
    fn remove_cached_video_id_evicts_case_insensitively() {
        put_cached_video_id("Evict Me", "Test Artist", "dQw4w9WgXcQ");
        assert_eq!(
            get_cached_video_id("evict me", "test artist"),
            Some("dQw4w9WgXcQ".to_string())
        );
        remove_cached_video_id("  EVICT ME ", "Test Artist");
        assert_eq!(get_cached_video_id("Evict Me", "Test Artist"), None);
        // Removing missing or empty keys should be a safe no-op.
        remove_cached_video_id("", "Test Artist");
        remove_cached_video_id("Never Cached", "Unknown");
    }

    #[test]
    fn reset_http_clients_swaps_clients_cleanly() {
        let _probe_before = get_probe_client();
        let _inv_before = get_invidious_client();
        reset_http_clients();
        let _probe_after = get_probe_client();
        let _inv_after = get_invidious_client();
    }

    #[test]
    #[ignore]
    fn live_resolve_youtube_url_succeeds() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let tracks = [
                json!({
                    "title": "BIRDS OF A FEATHER (Official Lyric Video)",
                    "artist": "Billie Eilish",
                    "duration": 212,
                    "sourcePageUrl": "https://www.youtube.com/watch?v=d5gf9dXbPi0"
                }),
                json!({
                    "title": "Right Now (Audio)",
                    "artist": "One Direction",
                    "duration": 202,
                    "sourcePageUrl": "https://www.youtube.com/watch?v=96C7zX178-s"
                }),
            ];

            for track in tracks {
                let title = track["title"].as_str().unwrap_or("");
                let started = Instant::now();
                let resp = stream_resolve_full_audio(track.clone())
                    .await
                    .expect("command returns Ok");
                println!(
                    "LIVE_RESOLVE title={:?} elapsed_ms={} success={} reason={:?} provider={:?}",
                    title,
                    started.elapsed().as_millis(),
                    resp.success,
                    resp.reason,
                    resp.data.as_ref().map(|d| d.provider.as_str())
                );
                assert!(resp.success, "expected success for {}, got reason={:?}", title, resp.reason);
                let url = resp.data.as_ref().map(|d| d.audio_url.as_str()).unwrap_or("");
                assert!(url.starts_with("https://"), "expected https url for {}, got {}", title, url);
            }
        });
    }
}
