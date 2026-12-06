// TOS-PATCH(catalog-icons) 设备图标可能需要 TOS 登录态。在设备会话中读图后以 PNG 传给本地启动器。
function catalogIcon(source, cache, base) {
  if (!source || typeof source !== "string") return null
  let url
  try { url = new URL(source, base) } catch { return null }
  if (url.origin !== location.origin || url.username || url.password) return null

  const cached = cache.get(url.href)
  if (cached && (!cached.retryAfter || Date.now() < cached.retryAfter)) return cached
  const icon = { pending: true, data: null }
  cache.set(url.href, icon)
  const image = new Image()
  function finish(data) {
    icon.pending = false
    icon.data = data
    if (!data) icon.retryAfter = Date.now() + 30000
  }
  image.onload = () => {
    try {
      const width = image.naturalWidth || 96
      const height = image.naturalHeight || 96
      const scale = 96 / Math.max(width, height)
      const canvas = document.createElement("canvas")
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height)
      finish(canvas.toDataURL("image/png"))
    } catch { finish(null) }
  }
  image.onerror = () => finish(null)
  image.src = url.href
  return icon
}

function readCatalog(tree, packages, translate, getIcon) {
  const apps = []
  for (const item of tree) {
    if (!item) continue
    const app = { ...item, id: item.id || item.className }
    if (!app.id || !app.path || app.id === "allApp") continue
    const pkg = packages.get(app.id)
    const docker = (pkg?.application_type || app.application_type) === "docker"
    const direct = docker || app.open_path || app.type === "iframe"
    let kind = "builtin"
    let url = ""
    if (direct) {
      try {
        const target = new URL(app.path.replaceAll("${ip}", location.hostname), location.origin)
        if (!["https:", "http:"].includes(target.protocol) || target.username || target.password) continue
        url = target.href
        if (docker) kind = "docker"
        else if (target.origin !== location.origin) kind = "external"
        else kind = "native"
      } catch { continue }
    }
    if (["Market", "filemanage", "StorageManager", "USBCopy", "GlobalSearch"].includes(app.id) && kind === "builtin" && (app.isMicroFront || app.type === "microApp")) {
      try {
        const entry = new URL(app.path, location.origin)
        if (entry.origin === location.origin && !entry.username && !entry.password) url = entry.href
      } catch { /* An unknown standalone entry can still use the firmware dialog. */ }
    }
    const translated = translate(app.name)
    apps.push({
      id: app.id, name: typeof translated === "string" && translated || app.id,
      width: Number(app.width) > 0 && Number.isFinite(Number(app.width)) ? Number(app.width) : null,
      height: Number(app.height) > 0 && Number.isFinite(Number(app.height)) ? Number(app.height) : null,
      kind, url, enabled: !(app.exec && (app.is_running ?? pkg?.is_running) === false),
      icon: getIcon?.(app.icon)
    })
  }
  return apps
}
