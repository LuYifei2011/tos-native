// Runs only in the launcher-owned, same-origin API context. No desktop or Vue runtime.
function deviceClient(base, detectOnline = false) {
  const text = (v, limit = 180) => typeof v === "string" && v !== "---" ? v.slice(0, limit) : ""
  const num = v => {
    if (typeof v === "string" && v.trim()) v = Number(v.replace(/%$/, ""))
    return Number.isFinite(v) && v >= 0 ? v : null
  }
  function sample(topic, packet) {
    const data = packet?.instant
    if (!data) return
    let sample
    if (topic === "load") sample = { used: num(data.pro) }
    if (topic === "cpu") sample = { used: num(data.cpud), cores: num(data.cores) }
    if (topic === "mem") sample = { used: num(data.mem), total: num(data.memTotal) }
    if (topic === "temp") {
      let disk = null
      if (Array.isArray(data.disk)) {
        for (const sensor of data.disk) {
          const value = num(sensor?.value)
          if (value > (disk ?? 0)) disk = value
        }
      }
      sample = { cpu: num(data.cpu), system: num(data.sys), disk, fan: num(data.fan) }
    }
    if (topic === "net" && Array.isArray(data)) {
      const network = data.find(v => v?.if === "all")
      sample = { up: num(network?.up), down: num(network?.down) }
    }
    if (topic === "disk" && Array.isArray(data)) {
      const disk = data.find(v => v?.fs === "all")
      sample = { read: num(disk?.rs), write: num(disk?.ws) }
    }
    if (sample) return { ...sample, at: Date.now() }
  }
  const cookie = name => document.cookie.split(/; */).find(s => s.startsWith(name + "="))?.slice(name.length + 1) || ""
  const marker = () => cookie("userName") + "|" + cookie("X-Csrf-Token")
  let language, publicKey, date, current, checked = 0, identity, challenge
  const icons = new Map()
  const volumeTones = { "#88BF14": "success", "#0992F6": "active", "#EA0001": "error" }

  async function fetchApi(path, method = "GET", body) {
    const headers = { "X-Csrf-Token": cookie("X-Csrf-Token") }
    if (body) {
      headers["Content-Type"] = "application/json"
      headers["X-Security-Code"] = btoa(body.date)
    }
    const response = await fetch(path, {
      method, headers, credentials: "same-origin", redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(8000),
      body: body && JSON.stringify({ enc: body.enc })
    })
    if (!response.ok) throw Error("设备请求失败（HTTP " + response.status + "）")
    return response
  }

  async function request(path, method, body) {
    const response = await fetchApi(path, method, body)
    date = response.headers.get("Date") || date
    publicKey = response.headers.get("X-Rsa-Token") || publicKey
    const result = await response.json()
    if (current?.scope && result.is_login === false && !["/v2/lang/tos", "/v2/login/state"].includes(path)) reset()
    return result
  }

  function translate(key) {
    if (!Array.isArray(key)) return text(key)
    return text(language?.[key[0]]?.[key[1]]) || text(key.at(-1))
  }

  async function readOnlineId(online) {
    // This optional background check must not change a newer login session.
    const response = await fetchApi("/v2/srv/online2/status")
    const result = await response.json()
    if (!result?.code || result.is_login === false) return
    const data = result.data
    // TOS 7 separates enabled (code) from connected (connect_status).
    // Earlier firmware reports individual components.
    const codes = Array.isArray(data?.components) && data.code == null
      ? data.components.map(item => item?.code) : [data?.code]
    if (!codes.length) return
    if (codes.every(code => code === 0)) {
      online.id = ""
      online.connected = false
      return
    }
    if (!codes.every(code => Number.isInteger(code) && code >= 1)) return
    const id = typeof data.tnasid === "string" ? data.tnasid.trim() : ""
    if (id.length >= 6 && id.length <= 32 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(id)) {
      online.id = id.toLowerCase()
      online.publicKey = response.headers.get("X-Rsa-Token") || publicKey
      if (Number.isInteger(data.connect_status) && Number.isInteger(data.code)) {
        online.connected = data.code === 2 && data.connect_status === 2
      }
    }
  }

  async function readVolumes(session, refresh) {
    if (!refresh && session.volumesAt && Date.now() - session.volumesAt < 15000) return session.volumes
    session.volumesAt = Date.now()
    const board = await request("/v2/system/board/storage").catch(() => null)
    if (!board?.code || !Array.isArray(board.data)) {
      session.volumes = null
      return null
    }

    const volumes = []
    for (const item of board.data) {
      const fields = item?.prototype
      const label = text(fields?.[0]?.label)
      if (!label || /#\s*0\s*$/.test(label)) continue // Volume #0 is the system partition.
      const state = fields[0].value
      const usage = num(item.usage?.usage)
      const name = label.replace("${global,lvm}", text(language?.global?.lvm) || "Volume")
        .replace(/\s*#\s*/, " ").trim()
      volumes.push({ name,
        status: translate(state?.label).replace(/(?:\.\.\.|…)+$/, ""),
        tone: volumeTones[text(state?.font_color).toUpperCase()],
        used: text(fields[1]?.value), total: text(fields[3]?.value),
        usage: usage !== null && usage <= 100 ? usage : null })
    }
    volumes.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }))
    session.volumes = volumes
    return volumes
  }

  function reset() {
    current?.bus?.stop()
    current = null
    checked = 0
    icons.clear()
  }
  async function check(force) {
    if (!force && current && identity === marker() &&
        Date.now() - checked < (current.scope ? 30000 : 4000)) return current
    if (!language || !cookie("X-Csrf-Token")) {
      const lang = await request("/v2/lang/tos")
      language = lang.data?.lng || {}
    }
    const state = await request("/v2/login/state")
    if (state.code_num === 41 && !state.data) {
      reset()
      current = { state: challenge?.cancel ? "login" : challenge?.username ? "otp" : "verify" }
    } else if (state.is_login !== true) {
      reset()
      current = { state: challenge?.firmware ? "verify" : "login" }
    } else {
      const init = await request("/v2/desktop/init")
      const account = text(init.data?.tosuser)
      if (!init.code || init.is_login === false || !account) throw Error("设备未返回当前账户")
      challenge = null
      if (current?.account !== account || identity !== marker()) {
        reset()
        document.cookie = "userName=" + encodeURIComponent(account) + "; Path=/; SameSite=Lax"
        current = { state: "ready", account, scope: Math.random().toString(36).slice(2),
          bus: messageBus(account, translate, sample), info: {} }
      }
      current.name = text(init.data.devname)
      current.role = ["超级管理员", "管理员", "普通用户"][init.data.user_role] || ""
    }
    checked = Date.now()
    identity = marker()
    return current
  }

  async function updateNotifications(session, action, items) {
    const clear = action === "clear"
    const result = clear ? await request("/msgcenter/delete_all", "DELETE") :
      await request("/msgcenter/read/all", "PUT")
    if (current !== session || identity !== marker()) throw Error("当前会话已改变")
    if (!result.code) throw Error(text(result.code_msg) || text(result.msg) || "设备未确认操作")
    session.bus.updateInbox(action, items)
  }

  async function clearNotifications(scope, account) {
    const session = await check(true)
    if (!session.scope || session.scope !== scope || (account && session.account !== account)) {
      throw Error("当前会话已改变，请重新打开通知中心")
    }
    await updateNotifications(session, "clear")
    session.readError = ""
    session.readRetry = 0
  }

  async function snapshot(page, action, account) {
    if (page === "stop") {
      current?.bus?.stop()
      checked = 0
      return null
    }
    if (action === "cancel") challenge = { cancel: true }
    const s = await check(action === "refresh" || action === "cancel")
    if (!s.scope) return { state: s.state }
    if (account && s.account !== account) {
      s.bus.stop()
      return { state: "mismatch", account: s.account, scope: s.scope }
    }
    if (detectOnline && (!s.online || action === "refresh" || Date.now() - s.online.at >= 300000)) {
      // A late reply updates only this check. A fresh check or account switch
      // replaces it, and a failed check leaves the saved binding alone.
      s.online = { at: Date.now() }
      readOnlineId(s.online).catch(() => {})
    }
    let live = s.bus.read(date, page, action)
    if (page === "messages" && live.inbox.unread &&
        (action === "refresh" || Date.now() >= (s.readRetry || 0))) {
      try {
        await updateNotifications(s, "read", live.inbox.rows.filter(item => item.unread))
        s.readError = ""
        live = s.bus.read(date, page)
      } catch (error) {
        s.readError = "标记已读失败。" + error.message
        s.readRetry = Date.now() + 8000
      }
    }
    if (page === "messages" && live.inbox.unread) live.inbox.readError = s.readError
    const volumes = page === "overview" ? readVolumes(s, action === "refresh") : undefined
    if (!s.at || action === "refresh" || (page === "overview" && Date.now() - s.at > 60000)) {
      s.at = Date.now()
      // Some accounts cannot read system information. App access is independent.
      const board = await request("/v2/system/board/system").catch(() => null)
      if (board?.code && Array.isArray(board.data)) {
        s.info = Object.fromEntries(board.data.map(item => [item.label?.[1], item.value]))
        s.clock = Date.now()
      }
    }
    const storage = await volumes
    if (current !== s || identity !== marker()) return { state: "waiting" }
    const uptime = num(s.info.startTime)
    return { state: s.state, scope: s.scope, account: s.account, role: s.role,
      onlineId: s.online?.id, onlineConnected: s.online?.connected, devicePublicKey: s.online?.publicKey,
      name: text(s.info.Device_Name_title) || s.name, model: text(s.info.model),
      version: text(s.info.TOSversion).split("-")[0],
      uptimeSeconds: uptime === null ? null : Math.floor(uptime + (Date.now() - s.clock) / 1000),
      volumes: storage, ...live }
  }

  async function catalog(withIcons, scope, account) {
    const s = await check(true)
    if (!s.scope || (scope && scope !== s.scope) || (account && s.account !== account)) {
      throw Error("当前会话已改变，请刷新应用列表")
    }
    const [tree, packages] = await Promise.all([
      request("/v2/desktop/list"), request("/v2/app/list")
    ])
    if (!tree.code || !Array.isArray(tree.data)) throw Error("无法读取当前账户的应用列表")
    if (!packages.code || !packages.data) throw Error("无法确认应用类型，请刷新列表")
    const list = Object.values({ ...packages.data.online_list, ...packages.data.install_list })
    const byId = new Map(list.filter(p => p?.id).map(p => [p.id, p]))
    const entries = readCatalog(tree.data, byId, translate,
      withIcons ? source => catalogIcon(source, icons, base) : undefined)
    if (withIcons) {
      const deadline = Date.now() + 2000
      while (entries.some(e => e.icon?.pending) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 80))
      }
      for (const entry of entries) entry.icon = entry.icon?.data || null
    }
    if (current !== s || identity !== marker()) throw Error("账户已改变，请重新加载")
    entries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
    return [s.account, entries]
  }

  async function authContext(otp) {
    const s = await check(true)
    if (s.scope || (otp && s.state !== "otp")) throw Error("登录状态已改变")
    return { publicKey, date, username: challenge?.username,
      system: cookie("Browse"), browser: cookie("ClientOs") }
  }

  async function submit(body, username, otp) {
    if (identity !== marker()) throw Error("登录状态已改变")
    const res = await request(otp ? "/v2/otp/checkcode" : "/v2/login", "POST", body)
    reset()
    if (res.code_num === 16 || res.data?.resetMode) {
      challenge = { firmware: true }
      return
    }
    if ((!res.code && res.code_num !== 41) || (otp && !res.data)) {
      throw Error(text(res.code_msg) || text(res.msg) || (otp ? "验证码无效" : "登录失败，请检查账户和密码"))
    }
    challenge = { username }
    const s = await check(true)
    if (s.state === "login") throw Error("设备未确认登录，请检查凭据或使用设备验证")
  }

  async function logout(scope) {
    if ((await check(true)).scope !== scope) throw Error("账户已改变，请重新确认")
    const result = await request("/v2/logout", "PUT")
    if (!result.code) throw Error("设备未确认退出登录")
    reset()
    challenge = null
  }

  return { catalog, authContext, submit, logout, clearNotifications, async snapshot(...args) {
    try { return await snapshot(...args) }
    catch (error) { reset(); language = null; throw error }
  } }
}
