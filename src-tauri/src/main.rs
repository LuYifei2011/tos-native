#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod connection;
#[cfg(target_os = "macos")]
mod macos_menu;
mod remote;
mod session;
mod tpt;
use connection::{Connection, Profile};
use serde::{Deserialize, Serialize};
use session::Client;
use sha2::{Digest, Sha256};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{
    webview::NewWindowResponse, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

const DESKTOP: &str = include_str!("../bridge/desktop.js");
const DEVICE: &str = include_str!("../bridge/device.js");
const CATALOG: &str = include_str!("../bridge/catalog.js");
const FALLBACK: &str = include_str!("../bridge/fallback.js");
const WINDOW_CSS: &str = include_str!("../bridge/window.css");
const FILES: &str = include_str!("../bridge/files.js");
const SEARCH: &str = include_str!("../bridge/search.js");
const MARKET: &str = include_str!("../bridge/market.js");
const STORAGE_USB: &str = include_str!("../bridge/storage-usb.js");
const COMPONENT_PAGES: &str = include_str!("../bridge/component-pages.js");
const BUILTIN: &str = include_str!("../bridge/builtin.js");

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Docker,
    Native,
    Builtin,
    External,
}

#[derive(Deserialize, Serialize)]
struct Entry {
    id: String,
    name: String,
    kind: Kind,
    url: String,
    enabled: bool,
    width: Option<f64>,
    height: Option<f64>,
    icon: Option<String>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    unavailable: Option<String>,
}

fn check_launcher(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("此操作只能在应用列表中执行".into());
    }
    Ok(())
}

fn web_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| "请输入完整的 NAS 地址")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || url.host_str().is_some_and(|h| {
            matches!(
                h.trim_end_matches('.'),
                "tauri.localhost" | "ipc.localhost" | "asset.localhost"
            )
        })
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("地址须为无内嵌凭据的 HTTP 或 HTTPS 网址".into());
    }
    Ok(url)
}

fn desktop_url(address: &str) -> Result<Url, String> {
    let mut url = web_url(address)?;
    if url.path() == "/" {
        url.set_path("/tos/");
    }
    if !url.path().ends_with('/') {
        url.set_path(&format!("{}/", url.path()));
    }
    url.set_query(None);
    url.set_fragment(Some("/desktop"));
    Ok(url)
}

fn key(parts: &[&str]) -> [u8; 16] {
    let mut digest = Sha256::new();
    for part in parts {
        digest.update(part.as_bytes());
        digest.update([0]);
    }
    digest.finalize()[..16].try_into().unwrap()
}

fn hex(id: &[u8]) -> String {
    id.iter().map(|b| format!("{b:02x}")).collect()
}

fn focus(window: &WebviewWindow) -> Result<(), String> {
    window
        .unminimize()
        .and_then(|_| window.show())
        .and_then(|_| window.set_focus())
        .map_err(|e| e.to_string())
}

#[derive(Clone, Copy, PartialEq)]
enum Standalone {
    Search,
    Market,
    Files,
    Storage,
    UsbCopy,
    Settings,
}

enum LaunchPage {
    Home,
    Document(String),
    UsbDevices,
    SettingsRoute(Vec<String>),
    SearchFile { path: String, kind: SearchFileKind },
    SettingsTab(SettingsTab),
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsTab {
    id: String,
    index: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    children_index: Option<u8>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum SearchFileKind {
    File,
    Folder,
    Audio,
    Video,
    Image,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum SearchTarget {
    App { id: String },
    Settings { id: String, route: Vec<String> },
    File { path: String, kind: SearchFileKind },
}

impl SearchTarget {
    fn launch(self) -> Option<(String, LaunchPage)> {
        match self {
            Self::App { id } => Some((id, LaunchPage::Home)),
            Self::Settings { id, route }
                if matches!(id.as_str(), "Control" | "Backup" | "Dgconsole")
                    && (1..=4).contains(&route.len())
                    && route.iter().all(|part| {
                        !part.is_empty()
                            && part.len() <= 80
                            && part
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                    }) =>
            {
                Some((id, LaunchPage::SettingsRoute(route)))
            }
            Self::File { path, kind }
                if path.starts_with('/') && !path.starts_with("//") && !path.contains('\0') =>
            {
                Some(("filemanage".into(), LaunchPage::SearchFile { path, kind }))
            }
            _ => None,
        }
    }
}

// Remote pages receive no launcher IPC permissions. Resolve app IDs against
// the logged-in catalog and build document URLs within this NAS profile.
struct StandaloneBridge {
    kind: Standalone,
    connection: Connection,
    entry: Url,
    app: tauri::AppHandle,
    label: String,
    ready: AtomicBool,
}

impl StandaloneBridge {
    fn intercept(&self, next: &Url) -> bool {
        if next.path() != self.connection.base.path() {
            return false;
        }
        let mut query = next.query_pairs();
        let Some((key, action)) = query.next() else {
            return false;
        };
        let signal_key = match self.kind {
            Standalone::Search => "__tos_native_search",
            Standalone::Settings => "__tos_native_settings",
            Standalone::Market => "__tos_native_market",
            Standalone::Files => "__tos_native_files",
            Standalone::Storage | Standalone::UsbCopy => "__tos_native_storage",
        };
        if key != signal_key {
            return false;
        }
        match (self.kind, action.as_ref()) {
            (_, "ready") => self.ready.store(true, Ordering::Relaxed),
            (Standalone::Search, "open") => {
                if let Some((id, page)) = query
                    .find(|(key, _)| key == "target")
                    .and_then(|(_, raw)| serde_json::from_str::<SearchTarget>(&raw).ok())
                    .and_then(SearchTarget::launch)
                {
                    self.open(id, page);
                }
            }
            (Standalone::Settings, "open") => {
                let args: std::collections::HashMap<_, _> = query.collect();
                if let Some(id) = args.get("id") {
                    let tab = args
                        .get("tab")
                        .filter(|_| matches!(id.as_ref(), "Control" | "Backup"))
                        .and_then(|json| serde_json::from_str::<SettingsTab>(json).ok())
                        .filter(|tab| {
                            !tab.id.is_empty()
                                && tab.id.len() <= 64
                                && tab
                                    .id
                                    .bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b == b'_')
                        });
                    self.open(
                        id.to_string(),
                        tab.map_or(LaunchPage::Home, LaunchPage::SettingsTab),
                    );
                }
            }
            (Standalone::Market, "open") => {
                if let Some((_, id)) = query.find(|(key, _)| key == "id") {
                    self.open(id.into_owned(), LaunchPage::Home);
                }
            }
            (Standalone::Files, "text" | "office") => {
                if let Some((_, path)) = query.find(|(key, _)| key == "value") {
                    let id = if action == "text" {
                        "TextEditor"
                    } else {
                        "OnlyOffice"
                    };
                    self.open(id.into(), LaunchPage::Document(path.into_owned()));
                }
            }
            (Standalone::Files, "market") => self.open("Market".into(), LaunchPage::Home),
            (Standalone::UsbCopy, "usb") => {
                self.open("StorageManager".into(), LaunchPage::UsbDevices)
            }
            _ => {}
        }
        true
    }

    fn open(&self, id: String, page: LaunchPage) {
        let Some(window) = self.app.get_webview_window(&self.label) else {
            return;
        };
        let connection = self.connection.clone();
        let entry = self.entry.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(source) = window.url() else { return };
            if source.origin() != connection.base.origin()
                || (source.path() != entry.path() && source.path() != connection.base.path())
            {
                return;
            }
            if let Err(error) = launch_id(&window, &connection, &id, false, page, None).await {
                let message = serde_json::to_string(&error).unwrap();
                let _ = window.eval(format!("window.alert({message})"));
            }
        });
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn profile_directory(
    window: &WebviewWindow,
    profile: &[u8; 16],
) -> Result<std::path::PathBuf, String> {
    let directory = window
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?;
    Ok(directory.join("profiles").join(hex(profile)))
}

fn create_remote(
    parent: &WebviewWindow,
    label: &str,
    title: &str,
    url: &Url,
    profile: [u8; 16],
    script: Option<String>,
    standalone: Option<(Standalone, &Connection)>,
    app_entry: Option<&Entry>,
) -> Result<(), String> {
    if let Some(window) = parent.app_handle().get_webview_window(label) {
        return focus(&window);
    }
    // TOS-PATCH(window-size) 跟随固件 x-dialog 的初始尺寸和拖动下限。TOS 7.0.1652 的文件管理两者均为 1180 × 680。
    let (mut width, mut height, mut min_width, mut min_height) = match app_entry {
        Some(entry) => {
            let width = entry.width.unwrap_or(1180.);
            let height = entry.height.unwrap_or(680.);
            (width, height, width.min(1180.), height.min(680.))
        }
        None => (1100., 760., 500., 360.),
    };
    if let Ok(Some(monitor)) = parent.current_monitor() {
        let scale = monitor.scale_factor();
        let work = monitor.work_area().size.to_logical::<f64>(scale);
        let frame = parent.outer_size().ok().zip(parent.inner_size().ok());
        let frame_height = frame.map_or(0., |(outer, inner)| {
            f64::from(outer.height.saturating_sub(inner.height)) / scale
        });
        width = width.min(work.width);
        height = height.min((work.height - frame_height).max(1.));
        min_width = min_width.min(width);
        min_height = min_height.min(height);
    }
    let origin = url.origin();
    let desktop_target = standalone
        .map(|(_, connection)| connection.base.clone())
        .or_else(|| {
            (label.starts_with("nas-") || (label.starts_with("app-") && script.is_some()))
                .then(|| url.clone())
        });
    let bridge = standalone.map(|(kind, connection)| {
        Arc::new(StandaloneBridge {
            kind,
            connection: connection.clone(),
            entry: url.clone(),
            app: parent.app_handle().clone(),
            label: label.to_owned(),
            ready: AtomicBool::new(false),
        })
    });
    let navigation_bridge = bridge.clone();
    let last_desktop_request = Mutex::new(None::<Instant>);
    let support_parent = app_entry
        .filter(|entry| entry.id == "Dgconsole" && entry.kind == Kind::Builtin)
        .map(|_| (parent.app_handle().clone(), label.to_owned()));
    let api = label.starts_with("api-").then(|| url.clone());
    let builder = WebviewWindowBuilder::new(
        parent.app_handle(),
        label,
        WebviewUrl::External(url.clone()),
    )
    .visible(api.is_none())
    .focused(api.is_none())
    .title(title)
    .inner_size(width, height)
    .min_inner_size(min_width, min_height)
    .on_navigation(move |next| {
        if let Some(endpoint) = &api {
            return next == endpoint;
        }
        if next.origin() != origin {
            return false;
        }
        if navigation_bridge
            .as_ref()
            .is_some_and(|bridge| bridge.intercept(next))
        {
            return false;
        }
        if desktop_target.as_ref() == Some(next) {
            let mut previous = last_desktop_request.lock().unwrap();
            // TOS-PATCH(desktop-reload) 登录后 beforeRouteEnter 会再次导航到桌面自身；WebKit 反复加载文档导致闪白。
            if previous.is_some_and(|t| t.elapsed() < Duration::from_secs(3)) {
                *previous = None;
                return false;
            }
            *previous = Some(Instant::now());
        }
        true
    })
    .on_new_window({
        let bridge = bridge.clone();
        move |url, _| {
            // TOS-PATCH(help-links) 支持与帮助通过浏览器弹窗打开官网和论坛，这两个入口需要独立的网页窗口。
            if let Some((app, label)) = &support_parent {
                if url.scheme() == "https"
                    && url.port().is_none()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && matches!(
                        url.host_str(),
                        Some("toshelp.terra-master.com" | "forum.terra-master.com")
                    )
                {
                    let app = app.clone();
                    let label = label.clone();
                    let link = url.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(parent) = app.get_webview_window(&label) {
                            let title = if link.host_str() == Some("forum.terra-master.com") {
                                "TOS 论坛"
                            } else {
                                "TOS 帮助"
                            };
                            let profile =
                                key(&["web", link.origin().ascii_serialization().as_str()]);
                            let result = create_remote(
                                &parent,
                                &format!("support-{}", hex(&key(&[link.as_str()]))),
                                title,
                                &link,
                                profile,
                                None,
                                None,
                                None,
                            );
                            if let Err(error) = result {
                                let _ = parent.eval(format!(
                                    "window.alert({})",
                                    serde_json::to_string(&error).unwrap()
                                ));
                            }
                        }
                    });
                }
            }
            // TOS-PATCH(document-open) 兼容微前端可能直接调用原始 window.open，因此原生侧也接收 OnlyOffice 的文档路径。
            if let Some(files) = bridge.as_ref().filter(|b| b.kind == Standalone::Files) {
                if url.origin() == files.connection.base.origin()
                    && url.path() == "/OnlyOffice/editor"
                {
                    if let Some((_, path)) = url.query_pairs().find(|(key, _)| key == "fileName") {
                        files.open("OnlyOffice".into(), LaunchPage::Document(path.into_owned()));
                    }
                }
            }
            NewWindowResponse::Deny
        }
    });
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let builder = builder.profile_identifier(profile);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let builder = builder.data_directory(profile_directory(parent, &profile)?);
    let builder = match script {
        Some(js) => builder.initialization_script(js),
        None => builder,
    };
    let window = builder.build().map_err(|e| e.to_string())?;
    // TOS-PATCH(builtin-loader) 同源入口也可能返回错误页；直载窗口一直没有固件就绪信号时，导航回原加载器。
    if let Some(bridge) = bridge.filter(|bridge| bridge.entry != bridge.connection.base) {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(20)).await;
            if !bridge.ready.load(Ordering::Relaxed)
                && window
                    .url()
                    .is_ok_and(|url| url.path() != bridge.connection.base.path())
            {
                let _ = window.navigate(bridge.connection.base.clone());
            }
        });
    }
    Ok(())
}

#[tauri::command]
async fn connect(
    window: WebviewWindow,
    profile: Profile,
    reload: Option<bool>,
) -> Result<(), String> {
    check_launcher(&window)?;
    let connection = Connection::try_from(profile)?;
    let _guard = connection.enter(&window).await?;
    let label = connection.label("nas");
    if reload == Some(true) {
        if let Some(desktop) = window.app_handle().get_webview_window(&label) {
            desktop
                .navigate(connection.base)
                .map_err(|e| e.to_string())?;
            return focus(&desktop);
        }
    }
    create_remote(
        &window,
        &label,
        &connection.window_title("TOS 登录与桌面"),
        &connection.base,
        connection.store,
        None,
        None,
        None,
    )
}

#[tauri::command]
async fn device_snapshot(
    window: WebviewWindow,
    profile: Profile,
    page: String,
    action: String,
) -> Result<serde_json::Value, String> {
    check_launcher(&window)?;
    let connection = Connection::try_from(profile)?;
    if page == "stop" {
        return Client::stop(&window, &connection).await;
    }
    let client = Client::open(&window, &connection).await?;
    let mut data = client
        .call(
            "snapshot",
            serde_json::json!([page, action, connection.account]),
        )
        .await?;
    if let Some(public_key) = data
        .as_object_mut()
        .and_then(|d| d.remove("devicePublicKey"))
    {
        if let Some(raw) = public_key.as_str().filter(|s| !s.is_empty()) {
            let key = connection.check_key(raw)?;
            data["deviceKey"] = key.into();
        }
    }
    Ok(data)
}

#[tauri::command]
async fn catalog(
    window: WebviewWindow,
    profile: Profile,
    scope: String,
) -> Result<Vec<Entry>, String> {
    check_launcher(&window)?;
    let connection = Connection::try_from(profile)?;
    let (_, mut entries) = Client::open(&window, &connection)
        .await?
        .catalog(true, Some(&scope), connection.account.as_deref())
        .await?;
    for entry in &mut entries {
        entry.unavailable = connection.unavailable(entry);
    }
    Ok(entries)
}

#[tauri::command]
async fn launch(
    window: WebviewWindow,
    profile: Profile,
    id: String,
    compatibility: Option<bool>,
    scope: String,
) -> Result<(), String> {
    check_launcher(&window)?;
    launch_id(
        &window,
        &Connection::try_from(profile)?,
        &id,
        compatibility.unwrap_or(false),
        LaunchPage::Home,
        Some(&scope),
    )
    .await
}

fn open_document(
    window: &WebviewWindow,
    connection: &Connection,
    entry: &Entry,
    path: &str,
    owner: &str,
) -> Result<(), String> {
    let base = &connection.base;
    if !path.starts_with('/') || path.contains('\0') || entry.kind != Kind::Native {
        return Err("当前文件或编辑器入口无效".into());
    }
    let app_url = web_url(&entry.url)?;
    if app_url.origin() != base.origin() {
        return Err("编辑器必须与 TOS 同源".into());
    }
    let (document_url, script) = match entry.id.as_str() {
        "TextEditor" => {
            // TOS-PATCH(document-open) 文本编辑器注册文件消息监听后才发送 READY，过早传路径会只打开空白编辑器。
            let file = serde_json::to_string(path).unwrap();
            let origin = serde_json::to_string(&app_url.origin().ascii_serialization()).unwrap();
            let page = serde_json::to_string(app_url.path()).unwrap();
            let js = format!("if (window === top && location.origin === {origin} && location.pathname === {page}) {{
                const ready = e => {{
                    if (e.source !== window || e.origin !== location.origin || e.data?.state !== 'READY' || e.data.id !== 'TextEditor') return;
                    window.removeEventListener('message', ready);
                    window.postMessage({{type:'editorFile',path:{file}}}, location.origin);
                }}; window.addEventListener('message', ready);
            }}");
            (app_url, Some(js))
        }
        "OnlyOffice" => {
            let mut url = base.join("/OnlyOffice/editor").map_err(|e| e.to_string())?;
            url.query_pairs_mut()
                .append_pair("fileName", path)
                .append_pair("type", "desktop");
            (url, None)
        }
        _ => return Err("当前应用不支持打开文件".into()),
    };
    let document_label = format!(
        "doc-{owner}-{}",
        hex(&key(&[base.as_str(), &entry.id, path]))
    );
    let title = format!(
        "{} · {}",
        path.rsplit('/').next().unwrap_or(path),
        entry.name
    );
    create_remote(
        window,
        &document_label,
        &connection.window_title(&title),
        &document_url,
        connection.store,
        script,
        None,
        Some(entry),
    )
}

async fn launch_id(
    window: &WebviewWindow,
    connection: &Connection,
    id: &str,
    compatibility: bool,
    page: LaunchPage,
    scope: Option<&str>,
) -> Result<(), String> {
    let base = &connection.base;
    let client = Client::open(window, connection).await?;
    let (account, entries) = client
        .catalog(false, scope, connection.account.as_deref())
        .await?;
    let owner = format!("{}-{}", hex(&connection.store), hex(&key(&[&account])));
    if scope.is_none() && !window.label().starts_with(&format!("app-{owner}-")) {
        return Err("账户已改变，请从启动器重新打开应用".into());
    }
    let entry = entries
        .into_iter()
        .find(|a| a.id == id)
        .ok_or("当前账户的应用列表中没有此应用")?;
    if !entry.enabled {
        return Err("应用已停用，请先在 TOS 中启用".into());
    }
    if let Some(reason) = connection.unavailable(&entry) {
        return Err(reason);
    }
    let mut profile = connection.store;
    if let LaunchPage::Document(path) = &page {
        return open_document(window, connection, &entry, path, &owner);
    }
    let compatibility = entry.kind == Kind::Builtin && compatibility;
    let label = format!(
        "app-{owner}-{}",
        hex(&key(&[
            base.as_str(),
            id,
            if compatibility { "compat" } else { "default" }
        ]))
    );
    let settings_tab = match &page {
        LaunchPage::SettingsRoute(route) => serde_json::json!({"route":route}).to_string(),
        LaunchPage::SettingsTab(tab) => serde_json::to_string(tab).map_err(|e| e.to_string())?,
        _ => "null".to_owned(),
    };
    let search_file = match &page {
        LaunchPage::SearchFile { path, kind } => {
            serde_json::json!({"path":path,"kind":kind}).to_string()
        }
        _ => "null".to_owned(),
    };
    let event = match page {
        LaunchPage::SettingsTab(_) | LaunchPage::SettingsRoute(_) => {
            Some(("tos-native-settings-tab", &settings_tab))
        }
        LaunchPage::SearchFile { .. } => Some(("tos-native-search-file", &search_file)),
        _ => None,
    };
    if let (Some((event, detail)), Some(existing)) =
        (event, window.app_handle().get_webview_window(&label))
    {
        existing
            .eval(format!(
                "window.dispatchEvent(new CustomEvent('{event}', {{detail:{detail}}}))"
            ))
            .map_err(|e| e.to_string())?;
        return focus(&existing);
    }
    let open_usb = matches!(page, LaunchPage::UsbDevices);
    if open_usb {
        if let Some(existing) = window.app_handle().get_webview_window(&label) {
            existing
                .eval("window.dispatchEvent(new Event('tos-native-storage-usb'))")
                .map_err(|e| e.to_string())?;
            return focus(&existing);
        }
    }
    let standalone = match (entry.kind, id) {
        (Kind::Builtin, "Control" | "Backup" | "Dgconsole" | "security_scanning") => {
            Some(Standalone::Settings)
        }
        (Kind::Builtin, "GlobalSearch") => Some(Standalone::Search),
        (Kind::Builtin, "Market") => Some(Standalone::Market),
        (Kind::Builtin, "filemanage") => Some(Standalone::Files),
        (Kind::Builtin, "StorageManager") => Some(Standalone::Storage),
        (Kind::Builtin, "USBCopy") => Some(Standalone::UsbCopy),
        _ => None,
    };
    let (url, script) = match entry.kind {
        Kind::Builtin => {
            let origin = serde_json::to_string(&base.origin().ascii_serialization()).unwrap();
            let app_id = serde_json::to_string(&id).unwrap();
            let css = serde_json::to_string(WINDOW_CSS).unwrap();
            let mut target = base.clone();
            let mut entry_setup = String::new();
            if let Some(kind) = standalone.filter(|kind| *kind != Standalone::Settings) {
                let direct = web_url(&entry.url)
                    .ok()
                    .filter(|url| url.origin() == base.origin() && url.path() != base.path());
                if let Some(url) = direct.filter(|_| !compatibility) {
                    target = url;
                }
                let target_path = serde_json::to_string(target.path()).unwrap();
                let desktop = serde_json::to_string(base.as_str()).unwrap();
                let desktop_path = serde_json::to_string(base.path()).unwrap();
                let (bridge, installer) = match kind {
                    Standalone::Settings => unreachable!(),
                    Standalone::Search => (SEARCH, "installSearchBridge"),
                    Standalone::Market => (MARKET, "installMarketBridge"),
                    Standalone::Files => (FILES, "installFileBridge"),
                    Standalone::Storage | Standalone::UsbCopy => {
                        (STORAGE_USB, "installStorageBridge")
                    }
                };
                let detail = if kind == Standalone::Files {
                    search_file.clone()
                } else {
                    open_usb.to_string()
                };
                entry_setup = format!("{bridge}\nif (location.pathname !== {desktop_path}) {{ if (location.pathname === {target_path}) {installer}({desktop}, true, {app_id}, {detail}); return; }} legacyDesktop = {installer}({desktop}, false, {app_id}, {detail});");
            }
            let component_page =
                matches!(id, "security_scanning" | "Control" | "Backup" | "Dgconsole");
            let direct_page = component_page && !compatibility;
            let navigation = if component_page {
                let desktop = serde_json::to_string(base.as_str()).unwrap();
                format!("installSettingsNavigation({desktop}, {app_id}, {settings_tab})")
            } else {
                "null".to_owned()
            };
            let desktop_mode = compatibility && standalone.is_none() && !component_page;
            let js = format!("(() => {{ if (window !== top || location.origin !== {origin}) return; let legacyDesktop = false; {entry_setup}\n{DESKTOP}\n{FALLBACK}\n{COMPONENT_PAGES}\n{BUILTIN}\nlaunchBuiltin({app_id}, {desktop_mode} || legacyDesktop, {css}, {direct_page}, {navigation}); }})()");
            (target, Some(js))
        }
        kind => {
            let url = web_url(&entry.url)?;
            if kind == Kind::Native && url.origin() != base.origin() {
                return Err("原生应用入口必须与 TOS 同源".into());
            }
            if matches!(kind, Kind::Docker | Kind::External) {
                profile = if connection.store == key(&["tos", base.as_str()]) {
                    key(&["web", base.as_str(), &account, id])
                } else {
                    key(&["web-account", &owner, id])
                };
            }
            (url, None)
        }
    };
    create_remote(
        window,
        &label,
        &connection.window_title(&entry.name),
        &url,
        profile,
        script,
        standalone.map(|kind| (kind, connection)),
        Some(&entry),
    )
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos_menu::build).on_menu_event(|app, event| {
        if event.id() == macos_menu::SWITCH_PROFILE {
            if let Some(main) = app.get_webview_window("main") {
                let _ = focus(&main);
                let _ = main.eval("document.dispatchEvent(new Event('tos-switch-profile'))");
            }
        }
    });

    builder
        .on_window_event(|window, event| {
            let app = window.app_handle();
            let has_remote_windows = || {
                app.webview_windows().keys().any(|label| {
                    label != "main" && label != window.label() && !label.starts_with("api-")
                })
            };
            match event {
                tauri::WindowEvent::CloseRequested { api, .. }
                    if window.label() == "main" && has_remote_windows() =>
                {
                    api.prevent_close();
                    #[cfg(target_os = "macos")]
                    let _ = window.hide();
                    #[cfg(not(target_os = "macos"))]
                    let _ = window.minimize();
                }
                tauri::WindowEvent::Destroyed if window.label() == "main" => app.exit(0),
                tauri::WindowEvent::Destroyed
                    if !window.label().starts_with("api-") && !has_remote_windows() =>
                {
                    if let Some(main) = app.get_webview_window("main") {
                        if main.is_visible().is_ok_and(|visible| !visible) {
                            let _ = focus(&main);
                        }
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            connect,
            catalog,
            device_snapshot,
            session::clear_notifications,
            session::sign_in,
            session::sign_out,
            connection::probe_local,
            connection::resolve_connection,
            connection::forget_connection,
            launch
        ])
        .build(tauri::generate_context!())
        .expect("TOS Native 启动失败")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if matches!(_event, tauri::RunEvent::Reopen { .. }) {
                if let Some(main) = _app.get_webview_window("main") {
                    let _ = focus(&main);
                }
            }
        });
}
