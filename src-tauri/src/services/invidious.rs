use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const INVIDIOUS_INSTANCES: &[&str] = &[
    "https://invidious.f5.si",
    "https://inv.hostux.net",
    "https://invidious.nerdvpn.de",
];

const USER_AGENT: &str = "SiddTify/1.0 (desktop app)";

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

pub async fn search_invidious(query: &str) -> Result<Vec<SongResult>, String> {
    let client = Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| e.to_string())?;

    for base in INVIDIOUS_INSTANCES {
        let url = format!("{}/api/v1/search?q={}&type=video", base, urlencoding::encode(query));
        if let Ok(res) = client.get(&url).send().await {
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
                                    id: format!("yt-{}", vid),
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

    Err("all-instances-failed".to_string())
}

pub async fn fetch_trending_invidious() -> Result<Vec<SongResult>, String> {
    let client = Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| e.to_string())?;

    for base in INVIDIOUS_INSTANCES {
        let url = format!("{}/api/v1/trending?type=music", base);
        if let Ok(res) = client.get(&url).send().await {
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
                                    id: format!("yt-{}", vid),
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

    Err("trending-failed".to_string())
}
