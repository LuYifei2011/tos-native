use tauri::{
    menu::{
        AboutMetadata, Menu, MenuBuilder, MenuItem, SubmenuBuilder, HELP_SUBMENU_ID,
        WINDOW_SUBMENU_ID,
    },
    AppHandle, Wry,
};

pub const SWITCH_PROFILE: &str = "switch-profile";

pub fn build(app: &AppHandle<Wry>) -> tauri::Result<Menu<Wry>> {
    let package = app.package_info();
    let bundle = &app.config().bundle;
    let name = &package.name;
    let about = AboutMetadata {
        name: Some(name.clone()),
        version: Some(package.version.to_string()),
        copyright: bundle.copyright.clone(),
        authors: bundle.publisher.clone().map(|publisher| vec![publisher]),
        ..Default::default()
    };

    let application = SubmenuBuilder::new(app, name)
        .about_with_text(format!("关于 {name}"), Some(about))
        .separator()
        .services_with_text("服务")
        .separator()
        .hide_with_text(format!("隐藏 {name}"))
        .hide_others_with_text("隐藏其他")
        .separator()
        .quit_with_text(format!("退出 {name}"))
        .build()?;
    let file = SubmenuBuilder::new(app, "文件")
        .close_window_with_text("关闭窗口")
        .build()?;
    let edit = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("拷贝")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;
    let view = SubmenuBuilder::new(app, "显示")
        .fullscreen_with_text("切换全屏")
        .build()?;
    let switch = MenuItem::with_id(
        app,
        SWITCH_PROFILE,
        "切换设备与账户",
        true,
        Some("CmdOrCtrl+K"),
    )?;
    let window = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "窗口")
        .item(&switch)
        .separator()
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .separator()
        .close_window_with_text("关闭窗口")
        .build()?;
    let help = SubmenuBuilder::with_id(app, HELP_SUBMENU_ID, "帮助").build()?;

    MenuBuilder::new(app)
        .items(&[&application, &file, &edit, &view, &window, &help])
        .build()
}
