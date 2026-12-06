let fallbackStarted = false
function startDesktopFallback(id, reason = "手动选择") {
  if (fallbackStarted) return
  fallbackStarted = true
  let requested = false
  let attempts = 0
  function activate() {
    const desktop = desktopView()
    const wrapper = document.getElementsByClassName("x-dialog-" + id)[0]
    if (wrapper?.querySelector(".tos-dialog")) {
      wrapper.setAttribute("data-tos-window", "fallback")
      wrapper.setAttribute("role", "region")
      wrapper.setAttribute("aria-label", "兼容应用窗口 " + reason)
      return
    }
    if (!location.hash.startsWith("#/desktop")) {
      attempts = 0
      requested = false
    } else if (!requested && desktop?.systemReload && desktop.getAppTree.some(app => app.id === id && app.path)) {
      requested = true
      if (!desktop.getAppTree.find(app => app.id === id)?.state) desktop.openApp(id)
    }
    if (++attempts < 180) {
      setTimeout(activate, 350)
    } else {
      const retry = document.createElement("button")
      retry.textContent = "应用尚未打开 · 重试"
      Object.assign(retry.style, { position: "fixed", top: "12px", right: "12px", zIndex: "2147483647", padding: "10px" })
      retry.onclick = () => { retry.remove(); fallbackStarted = false; startDesktopFallback(id, reason) }
      document.body.append(retry)
    }
  }
  activate()
}
