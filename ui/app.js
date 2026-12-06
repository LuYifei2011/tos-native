const el = id => document.getElementById(id)
const invoke = (name, args) => window.__TAURI__.core.invoke(name, args)
const kinds = { builtin: ["内置模块", "▦"], native: ["原生网页", "▤"], docker: ["Docker", "⬡"], external: ["外部网页", "↗"] }
let address = ""
let entries = []
let generation = 0

function status(message, error = false) {
  el("status").textContent = message
  el("status").classList.toggle("error", error)
}

function render() {
  const needle = el("search").value.trim().toLocaleLowerCase()
  const visible = entries.filter(a => (a.name + " " + a.id).toLocaleLowerCase().includes(needle))
  el("count").textContent = String(visible.length)
  const list = el("apps")
  list.replaceChildren()
  for (const app of visible) {
    const row = document.createElement("button")
    row.className = "row"
    row.disabled = !app.enabled
    const [label, symbol] = kinds[app.kind]
    const glyph = document.createElement("span")
    glyph.className = "glyph"
    glyph.ariaHidden = "true"
    glyph.textContent = symbol
    if (app.icon?.startsWith("data:image/png;base64,")) {
      const image = document.createElement("img")
      image.alt = ""
      image.onerror = () => glyph.replaceChildren(symbol)
      image.src = app.icon
      glyph.replaceChildren(image)
    }
    const names = document.createElement("span")
    names.className = "names"
    const name = document.createElement("strong")
    name.textContent = app.name
    names.append(name)
    if (app.id !== app.name) {
      const id = document.createElement("small")
      id.textContent = app.id
      names.append(id)
    }
    const kind = document.createElement("span")
    kind.className = "kind"
    kind.textContent = app.enabled ? label : "已停用"
    row.append(glyph, names, kind)
    row.onclick = async () => {
      const current = session
      row.disabled = true
      status("")
      try { await invoke("launch", { address, scope: current.scope, id: app.id, compatibility: el("compat").checked }) }
      catch (error) { if (session === current) status(String(error), true) }
      finally { row.disabled = !app.enabled }
    }
    list.append(row)
  }
  if (!visible.length) list.textContent = needle ? "没有匹配的应用。" : "当前账户没有可打开的应用。"
}

function normalizedAddress(raw) {
  const value = raw.trim()
  const url = new URL(value.includes("://") ? value : "http://" + value)
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw Error("请输入有效的 HTTP 或 HTTPS 设备地址")
  url.search = ""
  url.hash = ""
  return url.href
}

const screens = { apps: "library", overview: "overview", messages: "messages" }
const titles = { apps: "应用", overview: "设备概览", messages: "通知中心" }
const prompts = {
  waiting: ["正在连接", "正在检查设备和登录状态。"],
  login: ["登录设备", "使用这台 NAS 的账户登录。"],
  otp: ["验证身份", "输入身份验证器中的动态验证码。"],
  verify: ["需要设备验证", "请在设备页面完成验证，启动器会自动接续会话。"],
  expired: ["请重新登录", "之前的会话已结束。"],
  offline: ["连接中断", "暂时无法访问设备，正在重试。"]
}
let page = "apps"
let session = null
let catalogReady = false
let timer, lastInbox, lastVolumes, nextCatalog = 0
let authBusy = false, wasReady = false
let waitingSince = 0, canReload = false

function put(id, value) {
  const text = String(value ?? "")
  if (el(id).textContent !== text) el(id).textContent = text
}

function clearAccount() {
  el("clearDialog").close()
  session = null
  entries = []
  catalogReady = false
  nextCatalog = 0
  lastInbox = null
  el("search").value = ""
  el("unread").checked = false
  el("apps").replaceChildren()
  el("inbox").replaceChildren()
  put("deviceName", "")
  put("count", "")
  showOverview({})
  showInbox(null)
  status("")
}

function showPage() {
  el("setup").hidden = !!address
  el("connection").hidden = !address
  el("waiting").hidden = !address || !!session
  el("logout").hidden = !session
  el("pages").hidden = el("heading").hidden = !session
  el("clearNotifications").hidden = page !== "messages"
  for (const [name, id] of Object.entries(screens)) el(id).hidden = !session || name !== page
  for (const b of el("pages").children) {
    if (b.dataset.page === page) b.setAttribute("aria-current", "page")
    else b.removeAttribute("aria-current")
  }
  put("title", titles[page])
}

function showState(state) {
  if (session) clearAccount()
  if (state === "login" && wasReady) state = "expired"
  const [title, hint] = prompts[state] || prompts.waiting
  if (state !== "waiting") waitingSince = 0
  else waitingSince ||= Date.now()
  canReload = state === "offline" || (waitingSince > 0 && Date.now() - waitingSince >= 15000)
  const otp = state === "otp"
  el("signin").hidden = !["login", "expired", "otp"].includes(state)
  el("credentials").hidden = el("credentials").disabled = otp
  el("verification").hidden = el("verification").disabled = !otp
  el("resume").hidden = !canReload && state !== "verify"
  el("cancelVerify").hidden = state !== "verify" && !otp
  put("submitLogin", otp ? "验证" : "登录")
  put("resume", canReload ? "重新连接" : "打开设备验证 ↗")
  put("session", title)
  put("reason", title)
  put("guidance", hint + (!el("signin").hidden && address.startsWith("http:") ? " 当前连接使用 HTTP，请确认网络可信。" : ""))
  el("light").className = "pending"
  showPage()
}

function showInbox(inbox) {
  el("badge").hidden = !inbox?.unread
  put("badge", inbox?.unread)
  el("badge").title = "已加载的未读通知"
  if (page !== "messages") return
  el("clearNotifications").disabled = !!session?.clearing || !(inbox?.count || inbox?.more)
  put("inboxError", inbox?.readError)
  const only = el("unread").checked
  const signature = JSON.stringify([inbox, only])
  if (lastInbox === signature) return
  lastInbox = signature
  el("more").hidden = !inbox?.paging || !inbox.more || inbox.limited || inbox.pending
  el("more").disabled = !!inbox?.loading
  const list = el("inbox")
  list.replaceChildren()
  const loaded = inbox?.rows && !inbox.pending
  let count = ""
  if (loaded && only && inbox.unread) count = `${inbox.unread} 条未读`
  if (loaded && !only && inbox.count) count = inbox.more ? `已加载 ${inbox.count} 条` : `${inbox.count} 条通知`
  const activity = loaded ? (inbox.offline ? "正在重连" : inbox.loading ? "更新中" : inbox.limited ? "已达显示上限" : "") : ""
  el("unreadFilter").hidden = !only && !inbox?.unread
  el("inboxSummary").hidden = !count && !activity && el("unreadFilter").hidden
  put("summary", [count, activity].filter(Boolean).join(" · "))
  if (!loaded) {
    put("inbox", inbox?.pending ? "正在等待通知列表，可尝试刷新。" : "暂未取得通知列表。可打开 TOS 桌面查看。")
    return
  }
  const levels = new Map([["warning", "警告"], ["error", "错误"], ["info", "信息"], ["success", "成功"]])
  for (const row of inbox.rows) {
    if (only && !row.unread) continue
    const item = document.createElement("article")
    const meta = document.createElement("div")
    meta.className = "inbox-meta"
    const source = document.createElement("strong")
    const time = document.createElement("time")
    const body = document.createElement("p")
    const level = document.createElement("span")
    source.textContent = row.source || "系统"
    level.textContent = levels.get(row.level) || row.level
    if (levels.has(row.level)) level.className = row.level
    time.textContent = row.time
    body.textContent = row.detail
    if (row.unread) {
      const dot = document.createElement("span")
      dot.className = "unreadDot"
      dot.title = "未读"
      dot.setAttribute("role", "img")
      dot.setAttribute("aria-label", "未读")
      meta.append(dot)
    }
    meta.append(source, level, time)
    item.append(meta, body)
    list.append(item)
  }
  if (!list.children.length) put("inbox", only ? "暂无未读通知。" : "暂无通知。")
}

const number = v => Number(v.toFixed(1)).toString()
function size(v, rate = false) {
  if (!Number.isFinite(v)) return "—"
  const units = ["B", "KiB", "MiB", "GiB", "TiB"]
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return number(v) + " " + units[i] + (rate ? "/s" : "")
}

function showVolumes(volumes) {
  const signature = JSON.stringify(volumes) ?? ""
  if (signature === lastVolumes) return
  lastVolumes = signature
  const list = el("volumes")
  const hasVolumes = !!volumes?.length
  list.replaceChildren()
  list.hidden = !hasVolumes
  el("volumeMessage").hidden = hasVolumes
  if (!hasVolumes) {
    put("volumeMessage", volumes === undefined ? "正在读取存储卷…" :
      volumes === null ? "暂时无法读取存储卷。" : "没有可显示的存储卷。")
    return
  }
  for (const volume of volumes) {
    const row = el("volumeTemplate").content.cloneNode(true)
    row.querySelector(".volume-name").textContent = volume.name
    const state = row.querySelector(".volume-state")
    state.textContent = volume.status || "状态未知"
    if (volume.tone) state.classList.add(volume.tone)
    const meter = row.querySelector("meter")
    meter.setAttribute("aria-label", volume.name + " 已用空间")
    const validUsage = Number.isFinite(volume.usage)
    meter.hidden = !validUsage
    if (validUsage) meter.value = volume.usage
    row.querySelector(".volume-usage").textContent = validUsage ? number(volume.usage) + "%" : ""
    row.querySelector(".volume-capacity").textContent = (volume.used || "—") + " / " + (volume.total || "—")
    list.append(row)
  }
}

function showOverview(data) {
  for (const key of ["model", "version"]) put(key, data[key] || "—")
  const seconds = data.uptimeSeconds
  put("uptime", Number.isSafeInteger(seconds) ?
    Math.floor(seconds / 86400) + " 天 " + new Date(seconds % 86400 * 1000).toISOString().slice(11, 19) :
    data.uptime || "—")
  put("who", [data.account, data.role].filter(Boolean).join(" · ") || "—")
  const samples = Object.entries(data.metrics || {})
  const live = Object.fromEntries(samples.filter(([, s]) => Date.now() - s.at < 20000))
  const last = Math.max(0, ...samples.map(([, s]) => s.at))
  put("updated", last ? (Date.now() - last >= 20000 ? "更新中断 · " : "更新于 ") +
    new Date(last).toLocaleTimeString("zh-CN", {hour12: false}) :
    data.metrics ? "等待实时数据" : "实时数据暂不可用")
  for (const id of ["load", "cpu", "mem"]) {
    const used = live[id]?.used
    const valid = Number.isFinite(used) && (id === "load" || used <= 100)
    put(id, valid ? number(used) + "%" : "—")
    el(id + "Bar").value = valid ? Math.min(used, 100) : 0
    el(id + "Bar").hidden = !valid
  }
  const load = live.load?.used
  let loadStatus = ""
  if (Number.isFinite(load)) {
    if (load >= 90) loadStatus = "运行堵塞"
    else if (load >= 80) loadStatus = "运行缓慢"
    else loadStatus = "运行流畅"
  }
  put("loadInfo", loadStatus)
  put("cpuInfo", live.cpu?.cores ? live.cpu.cores + " 核" : "")
  put("memInfo", live.mem?.total ? "总计 " + size(live.mem.total) : "")
  const temp = v => v > 0 ? number(v) + " °C" : "—"
  put("cpuTemp", temp(live.temp?.cpu))
  put("sysTemp", temp(live.temp?.system))
  put("diskTemp", temp(live.temp?.disk))
  put("fanSpeed", Number.isFinite(live.temp?.fan) ? number(live.temp.fan) + " RPM" : "—")
  for (const id of ["up", "down"]) put(id, size(live.net?.[id], true))
  for (const id of ["read", "write"]) put(id, size(live.disk?.[id], true))
  showVolumes(data.volumes)
}

// 应用图标可能需要数秒。另行读取，避免阻塞会话检查；切账户后丢弃旧结果。
async function loadCatalog() {
  const current = session
  if (current.loading) return
  current.loading = true
  try {
    const result = await invoke("catalog", { address, scope: current.scope })
    if (current !== session) return
    catalogReady = result !== null
    if (catalogReady) {
      entries = result
      render()
    } else put("apps", "应用列表尚未就绪，正在重试。")
  } catch (error) {
    if (current === session) {
      catalogReady = false
      put("apps", String(error))
    }
  } finally {
    current.loading = false
    if (current === session && !catalogReady) {
      entries = []
      put("count", "")
      nextCatalog = Date.now() + 5000
    }
  }
}

async function poll(action = "") {
  clearTimeout(timer)
  if (!address || authBusy) return
  const run = ++generation
  const target = address
  const active = document.hidden ? "apps" : page
  try {
    const data = await invoke("device_snapshot", { address: target, page: active, action })
    if (run !== generation) return
    if (data?.state !== "ready" || !data.scope) {
      showState(data?.state)
      return
    }
    if (session?.scope !== data.scope) {
      clearAccount()
      session = { scope: data.scope }
      el("signin").reset()
      wasReady = true
      waitingSince = 0
      localStorage.setItem("nas", address)
      put("apps", "正在加载应用列表…")
      showPage()
    }
    put("deviceName", data.name || data.model)
    put("session", data.account ? data.account + " · 已登录" : "已登录")
    el("light").className = "on"
    session.inbox = data.inbox
    showInbox(data.inbox)
    if (active === "overview") showOverview(data)
    if (page === "apps" && (action === "refresh" || (!catalogReady && Date.now() >= nextCatalog))) loadCatalog()
  } catch (error) {
    if (run === generation) {
      showState("offline")
      put("guidance", String(error) + "。正在重试。")
    }
  } finally {
    if (run === generation) timer = setTimeout(poll, document.hidden ? 7000 : session && page === "apps" ? 3000 : 1200)
  }
}

el("address").value = localStorage.getItem("nas") || ""
el("connect").onsubmit = async event => {
  event.preventDefault()
  el("connectBtn").disabled = true
  try {
    const target = normalizedAddress(el("address").value)
    address = target
    put("host", new URL(address).host)
    status("")
    showState("waiting")
    poll()
  } catch (error) { status(String(error), true) }
  finally { el("connectBtn").disabled = false }
}
for (const button of el("pages").children) button.onclick = () => {
  page = button.dataset.page
  status("")
  showPage()
  if (page === "overview") showOverview({})
  if (page === "messages") showInbox(session?.inbox)
  el("content").scrollTo(0, 0)
  poll()
}
el("search").oninput = () => { if (catalogReady) render() }
el("unread").onchange = () => showInbox(session?.inbox)
el("refresh").onclick = () => { status(""); poll("refresh") }
el("more").onclick = () => poll("more")
el("clearNotifications").onclick = () => el("clearDialog").showModal()
el("clearForm").onsubmit = async event => {
  const current = session
  if (event.submitter?.value !== "clear" || !current || current.clearing) return
  current.clearing = true
  showInbox(current.inbox)
  status("正在清空通知…")
  try {
    await invoke("clear_notifications", { address, scope: current.scope })
    if (session === current && page === "messages") status("")
  } catch (error) {
    if (session === current && page === "messages") status("清空通知失败。" + String(error), true)
  } finally {
    current.clearing = false
    if (session === current) {
      await poll()
      if (session === current) showInbox(current.inbox)
    }
  }
}
async function authenticate(command, args) {
  if (authBusy) return
  authBusy = true
  generation++
  clearTimeout(timer)
  for (const id of ["submitLogin", "logout", "change", "desktop", "cancelVerify"]) el(id).disabled = true
  status(command === "sign_in" ? "正在验证…" : "正在退出…")
  try {
    await invoke(command, { address, ...args })
    if (command === "sign_out") {
      wasReady = false
      clearAccount()
      showState("login")
    }
    status("")
  } catch (error) { status(String(error), true) }
  finally {
    authBusy = false
    for (const id of ["submitLogin", "logout", "change", "desktop", "cancelVerify"]) el(id).disabled = false
    poll("refresh")
  }
}
el("signin").onsubmit = event => {
  event.preventDefault()
  const otp = !el("verification").disabled
  const secret = el(otp ? "code" : "password").value
  el("code").value = el("password").value = ""
  authenticate("sign_in", { otp, secret, username: el("username").value, remember: el("remember").checked })
}
el("logout").onclick = () => authenticate("sign_out", { scope: session.scope })
el("cancelVerify").onclick = () => { status(""); poll("cancel") }
el("desktop").onclick = () => {
  const target = address
  invoke("connect", { address }).catch(e => { if (target === address) status(String(e), true) })
}
el("resume").onclick = () => canReload ? poll("refresh") : el("desktop").click()
document.addEventListener("visibilitychange", () => poll())
el("change").onclick = () => {
  generation++
  clearTimeout(timer)
  invoke("device_snapshot", { address, page: "stop", action: "" }).catch(() => {})
  el("signin").reset()
  localStorage.removeItem("nas")
  address = ""
  page = "apps"
  wasReady = false
  waitingSince = 0
  clearAccount()
  showPage()
  el("light").className = ""
  put("session", "设备未连接")
  put("host", "")
  el("address").focus()
}
