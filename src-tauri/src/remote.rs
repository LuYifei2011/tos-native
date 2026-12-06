use reqwest::{header, redirect, Client, Url};
use std::time::Duration;

pub fn valid_id(id: &str) -> bool {
    (6..=32).contains(&id.len())
        && id
            .split('-')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric()))
}

// TNAS.online redirects through versioned gateways before assigning a
// dedicated origin such as ID.t3.tnas.link or ID.s1.tnas2.link.
fn next_hop(from: &Url, location: &str, id: &str) -> Option<Url> {
    let mut url = from.join(location).ok()?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let host = url.host_str()?;
    if matches!(
        host,
        "tnas.online"
            | "v1.tnas.online"
            | "v2.tnas.online"
            | "v3.tnas.online"
            | "online2.tnas2.link"
    ) {
        if url.path().trim_end_matches('/') != format!("/{id}") {
            return None;
        }
    } else {
        let device = host
            .strip_suffix(".tnas.link")
            .or_else(|| host.strip_suffix(".tnas2.link"))?;
        if device.split('.').next()? != id {
            return None;
        }
        // An unknown ID can still redirect to a relay hostname. Probe the
        // same anonymous TOS endpoint that the login WebView will use.
        url.set_path("/v2/lang/tos");
    }
    url.set_query(None);
    url.set_fragment(None);
    Some(url)
}

async fn follow(client: &Client, mut url: Url, id: &str) -> Result<Url, String> {
    for _ in 0..=5 {
        let res = client
            .get(url.clone())
            .send()
            .await
            .map_err(|_| format!("无法通过 HTTPS 连接 {}", url.authority()))?;
        if res.status().is_redirection() {
            url = res
                .headers()
                .get(header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .and_then(|location| next_hop(&url, location, id))
                .ok_or("TNAS.online 返回的地址与设备 ID 或中转域名不符")?;
            continue;
        }
        let json = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
        if url.path() == "/v2/lang/tos" && res.status().is_success() && json {
            url.set_path("/tos/");
            return Ok(url);
        }
        return Err(format!(
            "未找到在线的 TOS 设备（HTTP {}），请检查 TNAS ID 和设备的远程访问状态",
            res.status().as_u16()
        ));
    }
    Err("TNAS.online 重定向次数过多".into())
}

pub async fn resolve(id: &str) -> Result<Url, String> {
    if !valid_id(id) {
        return Err("TNAS ID 应为 6 至 32 位字母、数字，字符之间可用单个连字符".into());
    }
    let id = id.to_ascii_lowercase();
    let client = Client::builder()
        .redirect(redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let lookup = async |host| {
        let url = Url::parse(&format!("https://{host}/{id}")).map_err(|e| e.to_string())?;
        tokio::time::timeout(Duration::from_secs(10), follow(&client, url, &id))
            .await
            .map_err(|_| "TNAS.online 解析超时".to_string())?
    };
    match lookup("tnas.online").await {
        Ok(url) => Ok(url),
        Err(first) => lookup("v3.tnas.online").await.map_err(|_| first),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_gateways_but_only_probes_the_requested_relay() {
        let start = Url::parse("https://tnas.online/my-nas").unwrap();
        let gateway = next_hop(&start, "//v2.tnas.online/my-nas", "my-nas").unwrap();
        let relay = next_hop(&gateway, "//my-nas.t3.tnas.link", "my-nas").unwrap();
        assert_eq!(relay.as_str(), "https://my-nas.t3.tnas.link/v2/lang/tos");
        for location in [
            "/another-id",
            "//other-my-nas.tnas.link",
            "//my-nas.tnas.link.example.com",
            "//my-nas.tnas.link@localhost",
            "http://my-nas.tnas2.link",
        ] {
            assert!(next_hop(&gateway, location, "my-nas").is_none());
        }
    }
}
