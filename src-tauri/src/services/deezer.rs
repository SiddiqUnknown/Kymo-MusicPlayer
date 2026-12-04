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

#[derive(Serialize, Deserialize, Debug)]
pub struct DeezerArtist {
    pub id: u64,
    pub name: String,
}

#[derive(Serialize, Deserialize, Debug)]
struct DeezerArtistList {
    pub data: Option<Vec<DeezerArtist>>,
}

pub async fn find_related_artists(artist_name: &str) -> Vec<String> {
    let client = get_http_client();

    let search_url = format!("{}/search/artist?q={}", DEEZER_BASE, urlencoding::encode(artist_name));
    let artist_id = if let Ok(res) = client.get(&search_url).send().await {
        if let Ok(body) = res.json::<DeezerArtistList>().await {
            body.data.and_then(|list| list.into_iter().next().map(|a| a.id))
        } else {
            None
        }
    } else {
        None
    };

    if let Some(id) = artist_id {
        let related_url = format!("{}/artist/{}/related", DEEZER_BASE, id);
        if let Ok(res) = client.get(&related_url).send().await {
            if let Ok(body) = res.json::<DeezerArtistList>().await {
                if let Some(list) = body.data {
                    return list.into_iter().take(3).map(|a| a.name).collect();
                }
            }
        }
    }

    Vec::new()
}
