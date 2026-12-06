// TOS 7 /msg_bus frames. Only list/sub/last/unsub requests are sent.
function messageBus(account, translate, sample) {
  const inbox = "tosd/v1/msg-center"
  const events = "tosd/v1/events"
  const topics = ["load", "cpu", "mem", "temp", "net", "disk"]
  let socket, id, subscribed, monitoring, wantMetrics, metrics
  let retry = 0, lastFrame, ping, pending, offset = 0, more = false, received = false
  let refreshInbox = false
  let rows = new Map()
  const parse = value => typeof value === "string" ? JSON.parse(value) : value
  function stop() {
    const old = socket
    socket = null
    old?.close()
    subscribed = monitoring = false
    pending = id = null
    metrics = {}
    retry = Date.now() + 6000
  }
  function send(type, module = "", data) {
    socket.send(JSON.stringify({ type, data: data ? JSON.stringify(data) : "",
      module, session_id: id || "", time: Date.now(), user: account }))
  }
  function list(append, live = []) {
    if (!subscribed || pending) return
    const limit = append ? 30 : Math.min(200, Math.max(30, offset))
    pending = { append, limit, at: Date.now(), live }
    refreshInbox = false
    send(1, inbox, { action: "list", limit, offset: append ? offset : 0 })
  }
  function merge(items) {
    for (const item of items) {
      if (item?.id == null || !item.sendMobile) continue
      const source = String(item.type_name || item.type || "")
      const id = String(item.id).slice(0, 180)
      rows.set(id, { id, source: translate(source.includes(",") ? source.split(",") : source),
        time: String(item.time || "").slice(0, 80), level: String(item.level || "").slice(0, 32),
        detail: String(item.detail || "").slice(0, 2048),
        unread: !item.notified || item.notified === "0" })
    }
    rows = new Map([...rows].sort((a, b) => b[1].time.localeCompare(a[1].time)
      || Number(b[0]) - Number(a[0])).slice(0, 200))
  }
  function messages(data) {
    if (!Array.isArray(data)) {
      if (pending && pending.live.length < 200) pending.live.push(data)
      merge([data])
      return
    }
    if (!pending) return
    // A list requested before a successful write may still contain old records.
    if (refreshInbox) {
      const { live } = pending
      pending = null
      list(false, live)
      return
    }
    if (!pending.append) {
      rows.clear()
      offset = 0
    }
    offset += data.length // Includes records filtered out by sendMobile.
    more = data.length >= pending.limit
    merge(data.concat(pending.live))
    pending = null
    received = true
    if (more && rows.size < 30 && offset < 300) list(true)
  }
  function syncTopics() {
    if (!id || monitoring === wantMetrics) return
    monitoring = wantMetrics
    if (monitoring) send(4, events, events)
    else {
      for (const topic of topics) send(1, events, { topic, action: "unsub" })
      send(5, "", events)
      metrics = {}
    }
  }
  function open(date) {
    const url = new URL("/msg_bus", location.origin)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    url.searchParams.set("token", btoa(date))
    const ws = socket = new WebSocket(url.href)
    monitoring = false
    metrics = {}
    lastFrame = ping = Date.now()
    ws.onopen = () => { if (ws === socket) send(0) }
    ws.onclose = ws.onerror = () => { if (ws === socket) stop() }
    ws.onmessage = event => {
      if (ws !== socket) return
      try {
        const frame = parse(event.data)
        lastFrame = Date.now()
        if (frame.type === 0) {
          if (!frame.session_id) return stop()
          id = frame.session_id
          send(4, inbox, inbox)
          syncTopics()
        } else if (frame.type === 4 && frame.is_ok) {
          if (frame.data === inbox) {
            subscribed = true
            list(false)
          }
          if (frame.data === events && monitoring) {
            for (const topic of topics) {
              send(1, events, { topic, action: "sub" })
              send(1, events, { topic, action: "last" })
            }
          }
        } else if (frame.type === 1) {
          const data = parse(frame.data)
          if (frame.module === inbox) messages(data)
          if (frame.module === events && monitoring && topics.includes(data.topic)) {
            const value = sample(data.topic, data.data)
            if (value) metrics[data.topic] = value
          }
        } else if (frame.type === 3) stop()
      } catch { /* Ignore unknown or malformed packets. */ }
    }
  }

  function read(date, page, action) {
    wantMetrics = page === "overview"
    const now = Date.now()
    try {
      if (socket && (now - lastFrame > 65000 || pending && now - pending.at > 15000 ||
          !subscribed && now - ping > 12000)) stop()
      if (!socket && (now >= retry || action === "refresh")) open(date)
      if (id && now - ping >= 20000) {
        send(2, "", { action: "ping" })
        ping = now
      }
      syncTopics()
      if (refreshInbox || (page === "messages" && action === "refresh")) list(false)
      if (action === "more" && more && rows.size < 200) list(true)
    } catch { stop() }
    const items = [...rows.values()]
    return { metrics: wantMetrics ? metrics : undefined,
      inbox: { unread: items.filter(item => item.unread).length, count: items.length,
        more, loading: !!pending, pending: !received && !items.length,
        offline: !socket, paging: !!subscribed, refresh: true, limited: items.length === 200,
        rows: page === "messages" ? items : undefined } }
  }

  function updateInbox(action, items) {
    if (action === "clear") {
      rows.clear()
      offset = 0
      more = false
      received = true
    } else {
      for (const { id } of items) {
        const item = rows.get(id)
        if (item) rows.set(id, { ...item, unread: false })
      }
    }
    if (pending) pending.live.length = 0
    refreshInbox = true
  }

  return { read, stop, updateInbox }
}
