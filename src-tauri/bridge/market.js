// TOS-PATCH(market-open) 应用中心完成固件检查后向桌面发送 openApp。直载和兼容入口都需把该事件转给原生窗口。
function installMarketBridge(entry, standalone) {
  function signal(action, id) {
    const target = new URL(entry)
    target.search = ""
    target.hash = ""
    target.searchParams.set("__tos_native_market", action)
    if (id) target.searchParams.set("id", id)
    location.assign(target.href)
  }

  function dispatch(message) {
    if (message?.type === "openApp" && message.appId === "Market" &&
        typeof message.openAppId === "string" && message.openAppId) {
      signal("open", message.openAppId)
    } else if (standalone && message?.state === "READY") {
      signal("ready")
    }
  }

  if (!standalone) {
    // In the original loader the same message is a micro-app DOM event.
    window.addEventListener("datachange", event => {
      if (event.target?.matches?.('micro-app[name="Market"]') && event.detail?.data?.type === "openApp") {
        dispatch(event.detail.data)
        event.stopPropagation()
      }
    }, true)
    return
  }

  // Leave the micro-frontend environment flags unset so Market uses standalone mode.
  window.microApp = {
    getData: () => ({}), clearData() {}, addDataListener() {}, removeDataListener() {},
    dispatch, forceDispatch: dispatch
  }
  document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style")
    // TOS-PATCH(app-header) 应用中心直载时仍绘制标题并下移两栏，顶部处理需与 window.css 的兼容模式同步。
    style.textContent = `
      #app > .tos-dialog-header { display: none !important; }
      #app > #Market, #app > .app.flex-right { margin-top: 0 !important; }
    `
    document.head.append(style)
  }, { once: true })
}
