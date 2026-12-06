use reqwest::{redirect::Policy, Client, Url};
use serde::{de::DeserializeOwned, Deserialize};
use std::{collections::HashMap, net::Ipv4Addr, sync::LazyLock, time::Duration};

const SERVICE: &str = "http://127.0.0.1:9698/online";
static CLIENT: LazyLock<Result<Client, reqwest::Error>> = LazyLock::new(|| {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(2))
        .build()
});

#[derive(Deserialize)]
struct Reply<T> {
    code: i32,
    data: Option<T>,
}

#[derive(Deserialize)]
struct Channel {
    #[serde(rename = "type")]
    kind: u16,
}

#[derive(Deserialize)]
struct Address {
    url: String,
}

#[derive(Deserialize)]
struct Peer {
    tnas: bool,
    #[serde(default)]
    tnasid: String,
    #[serde(default)]
    ipv4: String,
    #[serde(default)]
    https_port: String,
}

type Peers = HashMap<String, Peer>;

async fn query<T: DeserializeOwned>(client: &Client, method: &str) -> Result<T, String> {
    let reply = client
        .get(format!("{SERVICE}/{method}"))
        .send()
        .await
        .map_err(|_| "无法连接本机隧道服务，请在 TNAS PC 中登录该设备")?;
    if !reply.status().is_success() {
        return Err("TNAS PC 隧道查询失败，请检查客户端版本和连接状态".into());
    }
    let reply: Reply<T> = reply
        .json()
        .await
        .map_err(|_| "无法识别 TNAS PC 隧道信息")?;
    reply
        .data
        .filter(|_| reply.code == 200)
        .ok_or_else(|| "TNAS PC 尚未建立可用的隧道".into())
}

fn matching_address(id: &str, raw: &str, peers: &Peers) -> Result<Url, String> {
    let invalid = "TNAS PC 返回的隧道地址无效";
    let url = Url::parse(raw).map_err(|_| invalid)?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err(invalid.into());
    }
    let host = url.host_str().ok_or(invalid)?;
    let port = url
        .port_or_known_default()
        .filter(|p| *p > 0)
        .ok_or(invalid)?;
    let loopback = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    if loopback {
        if url.scheme() != "http" || url.port().is_none() || port == 9698 {
            return Err(invalid.into());
        }
    } else if url.scheme() != "https" || host.parse::<Ipv4Addr>().is_err() {
        return Err(invalid.into());
    }

    // The loopback proxy can switch devices without changing its URL. It is
    // usable only when the active peer list identifies a single NAS.
    let mut targets = peers.values().filter(|peer| {
        peer.tnas && (loopback || (peer.ipv4 == host && peer.https_port.parse() == Ok(port)))
    });
    if !targets
        .next()
        .is_some_and(|peer| peer.tnasid.eq_ignore_ascii_case(id))
        || targets.next().is_some()
    {
        return Err(format!(
            "无法确认当前 TPT 隧道属于 {id}，请检查 TNAS PC 的连接"
        ));
    }
    Ok(url)
}

// TNAS PC 5.2.560's Online service returns these endpoints only while
// connected. GetOnlineTNasURL bypasses GetTNasURL's preference for LAN IPs.
pub async fn resolve(id: &str) -> Result<Url, String> {
    let client = CLIENT.as_ref().map_err(|e| e.to_string())?;
    let channel: Channel = query(client, "GetTNasConnType").await?;
    match channel.kind {
        128 => {}
        131 => return Err("TNAS PC 当前使用 TRT 中继".into()),
        _ => return Err("TNAS PC 尚未建立 TPT 直连".into()),
    }
    let address: Address = query(client, "GetOnlineTNasURL").await?;
    let peers: Peers = query(client, "peers").await?;
    matching_address(id, &address.url, &peers)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_reused_loopback_port_or_virtual_ip_must_still_belong_to_the_requested_nas() {
        let mut peers: Peers = serde_json::from_value(json!({
            "a": {"tnas":true,"tnasid":"HOME","ipv4":"100.88.0.2","https_port":"8443"}
        }))
        .unwrap();
        let proxy = "http://localhost:28443";
        assert!(matching_address("home", proxy, &peers).is_ok());
        assert!(matching_address("office", proxy, &peers).is_err());
        peers.insert(
            "b".into(),
            serde_json::from_value(json!({
                "tnas":true,"tnasid":"office","ipv4":"100.88.0.3","https_port":"5443"
            }))
            .unwrap(),
        );
        assert!(matching_address("home", proxy, &peers).is_err());
        assert!(matching_address("home", "https://100.88.0.2:8443", &peers).is_ok());
        assert!(matching_address("home", "https://100.88.0.3:5443", &peers).is_err());
        assert!(matching_address("home", "https://100.88.0.2:5443", &peers).is_err());
    }
}
