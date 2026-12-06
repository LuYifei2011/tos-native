// TOS-PATCH(search-navigation) 固件双击只上报结果行，独立窗口需解析应用 ID、文件路径或完整的设置路由。
function searchTarget(row) {
  if (!row || typeof row.openType !== "string") return null
  let type = row.openType.toLowerCase()
  let path = row.path
  const appId = row.app_id || row.id
  if (type === "system") {
    if (typeof row.argument !== "string") return null
    const [protocol, id, ...route] = row.argument.split(",")
    if (protocol === "tos" && ["Control", "Backup", "Dgconsole"].includes(id)) {
      if (route.length > 4 || !route.every(part => /^[A-Za-z0-9_-]{1,80}$/.test(part))) return null
      return route.length ? { type: "settings", id, route } : { type: "app", id }
    }
    if (protocol === "app" && id === "filemanage" && route[0]) {
      return { type: "file", kind: "folder", path: route.join(",") }
    }
    return null
  }
  if (type === "oexe") {
    if (row.app_id && !/^\d+$/.test(row.app_id)) return { type: "app", id: row.app_id }
    if (row.open_path || !row.link_path) return null
    type = row.link_icon?.split("/").pop()?.split(".")[0] || "file"
    path = row.link_path
  }
  if (type === "app") {
    return (row.path || row.url_path) && appId ? { type: "app", id: appId } : null
  }
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) return null
  const kinds = ["folder", "image", "audio", "video"]
  const kind = kinds.includes(type) ? type : kinds.includes(row.clasfy) ? row.clasfy : "file"
  return { type: "file", path, kind }
}

function installSearchBridge(desktop, standalone) {
  const pendingKey = "tos-native.search-fallback"
  const useDesktop = !standalone && sessionStorage.getItem(pendingKey) !== null
  function signal(action, target) {
    const url = new URL(desktop)
    url.hash = ""
    url.searchParams.set("__tos_native_search", action)
    if (target) url.searchParams.set("target", JSON.stringify(target))
    location.assign(url.href)
  }
  function navigate(message) {
    if (message?.appId !== "GlobalSearch" || message.type !== "handleNavigate") return false
    const target = searchTarget(message.data)
    if (target) signal("open", target)
    else if (!useDesktop) {
      // TOS-PATCH(search-navigation) 遇到未知结果格式，先保存点击的行，等原加载器 CONNECTED 后回放一次。
      const { imageList, ...row } = message.data || {}
      sessionStorage.setItem(pendingKey, JSON.stringify(row))
      if (standalone) location.replace(desktop)
      else location.reload()
    } else return false
    return true
  }
  if (!standalone) {
    window.addEventListener("datachange", event => {
      if (!event.target?.matches?.('micro-app[name="GlobalSearch"]')) return
      const message = event.detail?.data
      if (navigate(message)) event.stopImmediatePropagation()
      if (message?.state === "CONNECTED") {
        const raw = sessionStorage.getItem(pendingKey)
        if (!raw) return
        sessionStorage.removeItem(pendingKey)
        const app = event.target
        setTimeout(() => app.dispatchEvent(new CustomEvent("datachange", { detail: { data: {
          type: "handleNavigate", id: "GlobalSearch", appId: "GlobalSearch", data: JSON.parse(raw)
        } } })), 0)
      }
    }, true)
    return useDesktop
  }
  // TOS-PATCH(search-ready) 根组件先发 READY，结果视图稍后发 CONNECTED。两者齐备才结束直载超时计时。
  let ready = false, connected = false
  function dispatch(message) {
    if (message?.state === "READY") ready = true
    else if (message?.state === "CONNECTED") connected = true
    else return navigate(message)
    if (ready && connected) signal("ready")
  }
  window.microApp = {
    dispatch, clearData() {}, clearDataListener() {}, removeDataListener() {},
    addDataListener(listener, immediate) { if (immediate) listener({ isOpenFromDesktop: true }) }
  }
  document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style")
    // TOS-PATCH(app-header) 搜索页直载时仍绘制桌面标题，兼容模式的对应选择器在 window.css。
    style.textContent = "#app > .tos-dialog-header { display: none !important }"
    document.head.append(style)
  }, { once: true })
}
