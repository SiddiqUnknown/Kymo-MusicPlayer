use crate::services::invidious::SongResult;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use std::time::Duration;

const DEEZER_BASE: &str = "https://api.deezer.com";
const USER_AGENT: &str = "SiddTify/1.0 (desktop app)";
static HTTP_CLIENT: OnceLock<Client> = OnceLock::new();

fn get_http_client() -> &'static Client {
    HTTP_CLIENT.get_or_init(|| {
        Client::builder()
            .timeout(Duration::from_secs(6))
            .user_agent(USER_AGENT)
            .build()
            .expect("Failed to build reqwest client")
    })
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct DeezerArtist {
    pub id: u64,
    pub name: String,
}

#[derive(Serialize, Deserialize, Debug)]
struct DeezerArtistList {
    pub data: Option<Vec<DeezerArtist>>,
}

#[derive(Deserialize, Debug)]
struct DeezerAlbum {
    cover_big: Option<String>,
    cover_medium: Option<String>,
}

#[derive(Deserialize, Debug)]
struct DeezerTrack {
    id: Option<u64>,
    title: Option<String>,
    duration: Option<u64>,
    artist: Option<DeezerArtist>,
    album: Option<DeezerAlbum>,
}

#[derive(Deserialize, Debug)]
struct DeezerTrackList {
    data: Option<Vec<DeezerTrack>>,
}

fn map_deezer_track(track: DeezerTrack) -> Option<SongResult> {
    let id = track.id?;
    let title = track.title?.trim().to_string();
    let artist = track.artist?.name.trim().to_string();
    if title.is_empty() || artist.is_empty() {
        return None;
    }

    let cover = track
        .album
        .and_then(|album| {
            album
                .cover_big
                .filter(|u| !u.trim().is_empty())
                .or_else(|| album.cover_medium.filter(|u| !u.trim().is_empty()))
        })
        .unwrap_or_default();

    Some(SongResult {
        id: format!("dz:{}", id),
        title,
        artist,
        duration: track.duration.unwrap_or(0),
        cover,
        source_page_url: String::new(),
        requires_full_audio: true,
    })
}

fn pick_best_artist_match(candidates: Vec<DeezerArtist>, artist_name: &str) -> Option<DeezerArtist> {
    let norm_query = artist_name.trim().to_lowercase();
    if norm_query.is_empty() || candidates.is_empty() {
        return None;
    }

    if let Some(exact) = candidates
        .iter()
        .find(|a| a.name.trim().to_lowercase() == norm_query)
    {
        return Some(exact.clone());
    }

    if let Some(partial) = candidates
        .iter()
        .filter(|a| {
            let norm_name = a.name.trim().to_lowercase();
            norm_name.contains(&norm_query) || norm_query.contains(&norm_name)
        })
        .min_by_key(|a| a.name.trim().len().abs_diff(norm_query.len()))
    {
        return Some(partial.clone());
    }

    candidates.into_iter().next()
}

pub async fn fetch_deezer_chart(limit: usize) -> Result<Vec<SongResult>, String> {
    let client = get_http_client();
    let clamped = limit.clamp(1, 50);
    let url = format!("{}/chart/0/tracks?limit={}", DEEZER_BASE, clamped);

    let res = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("deezer-chart-http-{}", res.status().as_u16()));
    }

    let body = res
        .json::<DeezerTrackList>()
        .await
        .map_err(|e| e.to_string())?;

    let songs: Vec<SongResult> = body
        .data
        .unwrap_or_default()
        .into_iter()
        .filter_map(map_deezer_track)
        .collect();

    if songs.is_empty() {
        return Err("deezer-chart-empty".to_string());
    }

    Ok(songs)
}

pub async fn find_artist_id_and_related(
    artist_name: &str,
) -> Option<(u64, String, Vec<(u64, String)>)> {
    let trimmed = artist_name.trim();
    if trimmed.is_empty() {
        return None;
    }

    let client = get_http_client();
    let search_url = format!(
        "{}/search/artist?q={}&limit=3",
        DEEZER_BASE,
        urlencoding::encode(trimmed)
    );

    let res = client.get(&search_url).send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }

    let body = res.json::<DeezerArtistList>().await.ok()?;
    let matched = pick_best_artist_match(body.data.unwrap_or_default(), trimmed)?;

    let related_url = format!("{}/artist/{}/related?limit=4", DEEZER_BASE, matched.id);
    let related = match client.get(&related_url).send().await {
        Ok(rel_res) if rel_res.status().is_success() => rel_res
            .json::<DeezerArtistList>()
            .await
            .ok()
            .and_then(|list| list.data)
            .unwrap_or_default()
            .into_iter()
            .filter(|a| a.id != matched.id && !a.name.trim().is_empty())
            .map(|a| (a.id, a.name))
            .collect(),
        _ => Vec::new(),
    };

    Some((matched.id, matched.name, related))
}

pub async fn fetch_artist_top_tracks(artist_id: u64, limit: usize) -> Vec<SongResult> {
    let client = get_http_client();
    let clamped = limit.clamp(1, 25);
    let url = format!("{}/artist/{}/top?limit={}", DEEZER_BASE, artist_id, clamped);

    let Ok(res) = client.get(&url).send().await else {
        return Vec::new();
    };
    if !res.status().is_success() {
        return Vec::new();
    }

    res.json::<DeezerTrackList>()
        .await
        .ok()
        .and_then(|body| body.data)
        .unwrap_or_default()
        .into_iter()
        .filter_map(map_deezer_track)
        .collect()
}

pub async fn find_related_artists(artist_name: &str) -> Vec<String> {
    match find_artist_id_and_related(artist_name).await {
        Some((_, _, related)) => related.into_iter().take(3).map(|(_, name)| name).collect(),
        None => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_exact_case_insensitive_artist_match_over_partial() {
        let candidates = vec![
            DeezerArtist { id: 1, name: "Hindia Remix".to_string() },
            DeezerArtist { id: 2, name: "Hindia".to_string() },
            DeezerArtist { id: 3, name: "Hindia Acoustic".to_string() },
        ];
        let picked = pick_best_artist_match(candidates, "hindia").unwrap();
        assert_eq!(picked.id, 2);
        assert_eq!(picked.name, "Hindia");
    }

    #[test]
    fn maps_deezer_track_with_cover_fallback() {
        let track = DeezerTrack {
            id: Some(12345),
            title: Some("Secukupnya".to_string()),
            duration: Some(205),
            artist: Some(DeezerArtist { id: 9, name: "Hindia".to_string() }),
            album: Some(DeezerAlbum {
                cover_big: None,
                cover_medium: Some("https://cdn.example/cover_med.jpg".to_string()),
            }),
        };
        let mapped = map_deezer_track(track).unwrap();
        assert_eq!(mapped.id, "dz:12345");
        assert_eq!(mapped.title, "Secukupnya");
        assert_eq!(mapped.artist, "Hindia");
        assert_eq!(mapped.duration, 205);
        assert_eq!(mapped.cover, "https://cdn.example/cover_med.jpg");
        assert_eq!(mapped.source_page_url, "");
        assert!(mapped.requires_full_audio);
    }
}
