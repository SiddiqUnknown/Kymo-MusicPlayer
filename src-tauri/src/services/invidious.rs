use crate::services::deezer::fetch_deezer_chart;
use crate::services::innertube::search_innertube;
use crate::services::ytdlp::{resolve_ytdlp, run_ytdlp};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::OnceLock;
use std::time::Duration;

pub const INVIDIOUS_INSTANCES: &[&str] = &[
    "https://yewtu.be",
    "https://invidious.nerdvpn.de",
    "https://inv.nadeko.net",
    "https://invidious.jing.rocks",
    "https://invidious.f5.si",
];

const USER_AGENT: &str = "SiddTify/1.0 (desktop app)";
static HTTP_CLIENT: OnceLock<Client> = OnceLock::new();

fn get_http_client() -> &'static Client {
    HTTP_CLIENT.get_or_init(|| {
        Client::builder()
            .user_agent(USER_AGENT)
            .build()
            .expect("Failed to build reqwest client")
    })
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct SearchItem {
    #[serde(rename = "videoId")]
    pub video_id: Option<String>,
    pub title: Option<String>,
    pub author: Option<String>,
    #[serde(rename = "lengthSeconds")]
    pub length_seconds: Option<u64>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct SongResult {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub duration: u64,
    pub cover: String,
    #[serde(rename = "sourcePageUrl")]
    pub source_page_url: String,
    #[serde(rename = "requiresFullAudio")]
    pub requires_full_audio: bool,
}

fn split_artist_prefix(title: &str, artist: &str) -> String {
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

pub async fn search_invidious(query: &str) -> Result<Vec<SongResult>, String> {
    let client = get_http_client();

    for base in INVIDIOUS_INSTANCES {
        let url = format!("{}/api/v1/search?q={}&type=video", base, urlencoding::encode(query));
        if let Ok(res) = client.get(&url).timeout(Duration::from_secs(3)).send().await {
            if res.status().is_success() {
                if let Ok(items) = res.json::<Vec<SearchItem>>().await {
                    let mut songs = Vec::new();
                    for item in items {
                        if let (Some(vid), Some(title)) = (item.video_id, item.title) {
                            if !vid.is_empty() {
                                let author = item.author.unwrap_or_else(|| "Unknown Artist".to_string());
                                let dur = item.length_seconds.unwrap_or(0);
                                let cover = format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", vid);
                                let clean_title = split_artist_prefix(&title, &author);
                                songs.push(SongResult {
                                    id: format!("yt:{}", vid),
                                    title: clean_title,
                                    artist: author,
                                    duration: dur,
                                    cover,
                                    source_page_url: format!("https://www.youtube.com/watch?v={}", vid),
                                    requires_full_audio: true,
                                });
                            }
                        }
                    }
                    if !songs.is_empty() {
                        return Ok(songs);
                    }
                }
            }
        }
    }

    Err("all-invidious-instances-failed".to_string())
}

#[derive(Deserialize)]
struct ItunesTrack {
    #[serde(rename = "trackId")]
    track_id: Option<u64>,
    #[serde(rename = "trackName")]
    track_name: Option<String>,
    #[serde(rename = "artistName")]
    artist_name: Option<String>,
    #[serde(rename = "trackTimeMillis")]
    track_time_millis: Option<u64>,
    #[serde(rename = "artworkUrl100")]
    artwork_url_100: Option<String>,
}

#[derive(Deserialize)]
struct ItunesPayload {
    results: Option<Vec<ItunesTrack>>,
}

pub async fn search_itunes(query: &str) -> Result<Vec<SongResult>, String> {
    let client = get_http_client();

    let url = format!(
        "https://itunes.apple.com/search?term={}&media=music&entity=song&limit=12",
        urlencoding::encode(query)
    );

    let res = client
        .get(&url)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err("itunes-request-failed".to_string());
    }

    let payload = res.json::<ItunesPayload>().await.map_err(|e| e.to_string())?;
    let mut songs = Vec::new();

    if let Some(items) = payload.results {
        for item in items {
            if let (Some(title), Some(artist)) = (item.track_name, item.artist_name) {
                let track_id = item.track_id.map(|t| t.to_string()).unwrap_or_else(|| title.clone());
                let dur = item.track_time_millis.unwrap_or(0) / 1000;
                let cover = item.artwork_url_100.unwrap_or_default().replace("100x100", "300x300");
                songs.push(SongResult {
                    id: format!("itunes:{}", track_id),
                    title,
                    artist,
                    duration: dur,
                    cover,
                    source_page_url: "".to_string(),
                    requires_full_audio: true,
                });
            }
        }
    }

    if songs.is_empty() {
        return Err("itunes-empty".to_string());
    }

    Ok(songs)
}

pub async fn search_ytdlp(query: &str) -> Result<Vec<SongResult>, String> {
    let target = format!("ytsearch8:{}", query);
    let args = [
        "--no-warnings",
        "--dump-json",
        "--flat-playlist",
        "--default-search",
        "ytsearch",
        &target,
    ];

    let output = run_ytdlp(&args).await?;
    let mut songs = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();

    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            let vid = val.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let title = val.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let uploader = val
                .get("uploader")
                .or_else(|| val.get("channel"))
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown Artist");
            let dur = val.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);

            let live_status = val.get("live_status").and_then(|v| v.as_str()).unwrap_or("");
            if live_status == "is_live" || live_status == "is_upcoming" {
                continue;
            }

            if !vid.is_empty() && !title.is_empty() && !seen_ids.contains(vid) {
                seen_ids.insert(vid.to_string());
                let clean_title = split_artist_prefix(title, uploader);
                songs.push(SongResult {
                    id: format!("yt:{}", vid),
                    title: clean_title,
                    artist: uploader.to_string(),
                    duration: dur,
                    cover: format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", vid),
                    source_page_url: format!("https://www.youtube.com/watch?v={}", vid),
                    requires_full_audio: true,
                });
            }
        }
    }

    if songs.is_empty() {
        return Err("ytdlp-empty".to_string());
    }

    Ok(songs)
}

pub async fn search_all_resilient(query: &str) -> Result<Vec<SongResult>, String> {
    let q0 = query.to_string();
    let q1 = query.to_string();
    let has_ytdlp = resolve_ytdlp().is_some();

    let mut innertube_task = tokio::spawn(async move { search_innertube(&q0).await });
    let mut invidious_task = tokio::spawn(async move { search_invidious(&q1).await });

    let mut ytdlp_task = if has_ytdlp {
        let q2 = query.to_string();
        Some(tokio::spawn(async move { search_ytdlp(&q2).await }))
    } else {
        None
    };

    let mut innertube_done = false;
    let mut invidious_done = false;
    let mut ytdlp_done = ytdlp_task.is_none();

    loop {
        tokio::select! {
            res = &mut innertube_task, if !innertube_done => {
                innertube_done = true;
                if let Ok(Ok(songs)) = res {
                    if !songs.is_empty() {
                        invidious_task.abort();
                        if let Some(ref t) = ytdlp_task { t.abort(); }
                        return Ok(songs);
                    }
                }
            }
            res = &mut invidious_task, if !invidious_done => {
                invidious_done = true;
                if let Ok(Ok(songs)) = res {
                    if !songs.is_empty() {
                        innertube_task.abort();
                        if let Some(ref t) = ytdlp_task { t.abort(); }
                        return Ok(songs);
                    }
                }
            }
            res = async {
                match ytdlp_task.as_mut() {
                    Some(task) => Some(task.await),
                    None => None,
                }
            }, if !ytdlp_done => {
                ytdlp_done = true;
                if let Some(Ok(Ok(songs))) = res {
                    if !songs.is_empty() {
                        innertube_task.abort();
                        invidious_task.abort();
                        return Ok(songs);
                    }
                }
            }
        }

        if innertube_done && invidious_done && ytdlp_done {
            break;
        }
    }

    // Fallback to iTunes only if all YouTube providers failed
    if let Ok(res) = search_itunes(query).await {
        if !res.is_empty() {
            return Ok(res);
        }
    }

    Err("All search providers failed to return results".to_string())
}

pub async fn fetch_trending_invidious() -> Result<Vec<SongResult>, String> {
    if let Ok(chart_hits) = fetch_deezer_chart(16).await {
        if !chart_hits.is_empty() {
            return Ok(chart_hits);
        }
    }

    let client = get_http_client();

    for base in INVIDIOUS_INSTANCES {
        let url = format!("{}/api/v1/trending?type=music", base);
        if let Ok(res) = client.get(&url).timeout(Duration::from_secs(4)).send().await {
            if res.status().is_success() {
                if let Ok(items) = res.json::<Vec<SearchItem>>().await {
                    let mut songs = Vec::new();
                    for item in items {
                        if let (Some(vid), Some(title)) = (item.video_id, item.title) {
                            if !vid.is_empty() {
                                let author = item.author.unwrap_or_else(|| "Unknown Artist".to_string());
                                let dur = item.length_seconds.unwrap_or(0);
                                let cover = format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", vid);
                                songs.push(SongResult {
                                    id: format!("yt:{}", vid),
                                    title,
                                    artist: author,
                                    duration: dur,
                                    cover,
                                    source_page_url: format!("https://www.youtube.com/watch?v={}", vid),
                                    requires_full_audio: true,
                                });
                            }
                        }
                    }
                    if !songs.is_empty() {
                        return Ok(songs);
                    }
                }
            }
        }
    }

    Err("all-trending-instances-failed".to_string())
}
