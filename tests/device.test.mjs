import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import test from "node:test"

const code = ["catalog", "messages", "device"].map(file =>
  readFileSync(new URL(`../src-tauri/bridge/${file}.js`, import.meta.url), "utf8")
).join("\n")
const inbox = "tosd/v1/msg-center", events = "tosd/v1/events"
const onlinePath = "/v2/srv/online2/status"

function fixture(detectOnline = false) {
  const nas = { account: "alice", state: true, sockets: [], now: 10000, requests: [] }
  const cookies = new Map([["X-Csrf-Token", "csrf"]])
  class Socket {
    sent = []
    constructor() { nas.sockets.push(this) }
    send(raw) {
      const frame = JSON.parse(raw)
      this.sent.push({ ...frame, data: frame.data && JSON.parse(frame.data) })
    }
    close() { this.closed = true }
    receive(frame) { this.onmessage({ data: JSON.stringify(frame) }) }
    deliver(module, data) { this.receive({ type: 1, module, data: JSON.stringify(data) }) }
    start() {
      this.onopen()
      this.receive({ type: 0, session_id: "test" })
      this.receive({ type: 4, data: inbox, is_ok: true })
    }
  }
  const env = {
    location: new URL("https://nas.test/v2/Initialise/IsInitialise"),
    document: {
      get cookie() { return [...cookies].map(pair => pair.join("=")).join("; ") },
      set cookie(s) { cookies.set(...s.split(";")[0].split("=")) }
    },
    URL, AbortSignal, btoa, WebSocket: Socket, Date: { now: () => nas.now }, detectOnline,
    async fetch(path, options) {
      nas.requests.push([path, options.method])
      assert.equal(options.headers["X-Csrf-Token"], "csrf")
      if (nas.offline) throw Error("offline")
      if (path === "/v2/login") nas.state = "otp"
      if (path === "/v2/otp/checkcode") nas.state = true
      if (path === "/v2/logout") nas.state = false
      const data = {
        "/v2/lang/tos": { lng: { apps: { files: "文件" }, global: { lvm: "Volume" }, storage: { normal: "正常" } } },
        "/v2/login/state": nas.state === true,
        "/v2/desktop/init": { tosuser: nas.account, user_role: 1 },
        "/v2/system/board/system": [{ label: ["settings", "startTime"], value: "180" }],
        "/v2/system/board/storage": nas.volumes ?? [],
        [onlinePath]: nas.online,
        "/v2/app/list": { install_list: {} },
        "/v2/desktop/list": [{ className: "files", path: "/files", name: ["apps","files"] }],
        "/v2/otp/checkcode": true
      }[path]
      const headers = new Headers({ Date: "Sat, 05 Dec 2026 03:00:00 GMT" })
      if (path === "/v2/lang/tos") headers.set("X-Rsa-Token", "device-key")
      if (path === onlinePath && nas.onlineDelay) await nas.onlineDelay
      return { ok: true, headers,
        json: async () => ({ code: path !== nas.rejectedPath, is_login: nas.state === true,
          code_num: nas.state === "otp" ? 41 : 0, data }) }
    }
  }
  const client = runInNewContext(code + '\ndeviceClient("https://nas.test/tos/", detectOnline)', env)
  return { nas, client, read: async (page = "apps", action = "", account) =>
    JSON.parse(JSON.stringify(await client.snapshot(page, action, account))) }
}

test("an OTP challenge cannot grant app access, and logout invalidates the scope", async () => {
  const { nas, client, read } = fixture()
  nas.state = false
  await client.authContext(false)
  await client.submit({ enc: "test" }, "alice", false)
  assert.deepEqual(await read(), { state: "otp" })
  await assert.rejects(client.catalog(false))
  await read("stop")
  assert.deepEqual(await read(), { state: "otp" })
  await client.authContext(true)
  await client.submit({ enc: "test" }, "alice", true)
  const { scope } = await read()
  const [user, entries] = await client.catalog(false, scope)
  assert.equal(user, "alice")
  assert.equal(entries[0].name, "文件")
  await client.logout(scope)
  assert.equal((await read()).state, "login")
  await assert.rejects(client.catalog(false, scope))
})

test("a session for another account cannot load profile data or clear notifications", async () => {
  const { nas, client, read } = fixture(true)
  nas.account = "bob"
  const snapshot = await read("messages", "refresh", "alice")
  assert.equal(snapshot.state, "mismatch")
  assert.equal(snapshot.account, "bob")
  assert.equal(snapshot.inbox, undefined)
  assert.equal(nas.sockets.length, 0)

  await assert.rejects(client.catalog(false, snapshot.scope, "alice"))
  await assert.rejects(client.clearNotifications(snapshot.scope, "alice"))
  assert.ok(!nas.requests.some(([path, method]) =>
    path === "/v2/desktop/list" || path === onlinePath || method === "PUT" || method === "DELETE"))

  await client.logout(snapshot.scope)
  assert.equal((await read("apps", "", "alice")).state, "login")
})

test("TNAS.online discovery distinguishes a disabled service from an unavailable one", async () => {
  const { nas, read } = fixture(true)
  nas.online = { code: 1, connect_status: 0, tnasid: "Home-NAS" }
  const enabled = await read()
  assert.equal(enabled.onlineId, "home-nas")
  assert.equal(enabled.onlineConnected, false)
  assert.equal(enabled.devicePublicKey, "device-key")

  nas.online = { code: 0, tnasid: "Home-NAS" }
  nas.rejectedPath = onlinePath
  assert.equal((await read("apps", "refresh")).onlineId, undefined)
  nas.rejectedPath = null
  nas.now += 300000
  await read()
  const disabled = await read()
  assert.equal(disabled.onlineId, "")
  assert.equal(disabled.devicePublicKey, undefined)
})

test("a delayed online status cannot block the launcher or undo a newer binding", async () => {
  const { nas, read } = fixture(true)
  let finish
  nas.online = { code: 0 }
  nas.onlineDelay = new Promise(resolve => { finish = resolve })
  assert.equal((await read()).state, "ready")
  nas.onlineDelay = null
  nas.online = { code: 2, connect_status: 2, tnasid: "new-nas" }
  await read("apps", "refresh")
  finish()
  await new Promise(resolve => setImmediate(resolve))
  const current = await read()
  assert.equal(current.onlineId, "new-nas")
  assert.equal(current.onlineConnected, true)
})

test("notification paging uses raw offsets and isolates accounts", async () => {
  const { nas, client, read } = fixture()
  const { scope } = await read()
  const ws = nas.sockets[0]
  ws.start()
  const live = { id: 31, sendMobile: 1, notified: 1, detail: "磁盘空间不足", jump: "private" }
  ws.deliver(inbox, live)
  ws.deliver(inbox, Array.from({length: 30}, (_, id) => ({ id, sendMobile: id > 0, notified: 1 })))
  const summary = (await read()).inbox
  assert.equal(summary.count, 30)
  assert.equal(summary.rows, undefined)
  await read("messages", "more")
  assert.deepEqual(ws.sent.at(-1).data, {action:"list", limit:30, offset:30})
  ws.deliver(inbox, [{ id: 1, sendMobile: 1, notified: 1 }, { id: -1, sendMobile: 1, notified: 1 }])
  const list = (await read("messages")).inbox
  assert.equal(list.rows.length, 31)
  assert.equal(list.rows[0].detail, "磁盘空间不足")
  assert.equal(list.rows[0].jump, undefined)
  assert.equal(list.more, false)
  assert.ok(nas.requests.every(([,method]) => method === "GET"))
  assert.ok(ws.sent.every(f => f.type !== 1 || f.data.action === "list"))
  nas.account = "bob"
  await assert.rejects(client.catalog(false, scope))
  assert.ok(ws.closed)
  ws.deliver(inbox, live)
  assert.equal((await read()).inbox.count, 0)
})

test("opening the notification center marks device notifications read", async () => {
  const { nas, read } = fixture()
  await read()
  const ws = nas.sockets[0]
  ws.start()
  const history = [{ id: 5, sendMobile: 1, notified: 0 }]
  ws.deliver(inbox, history)
  assert.equal((await read()).inbox.unread, 1)
  const writes = () => nas.requests.filter(([, method]) => method === "PUT")
  assert.deepEqual(writes(), [])

  nas.rejectedPath = "/msgcenter/read/all"
  const rejected = (await read("messages")).inbox
  assert.equal(rejected.unread, 1)
  assert.ok(rejected.readError)
  nas.rejectedPath = null
  const opened = (await read("messages", "refresh")).inbox
  assert.equal(opened.unread, 0)
  assert.equal(opened.rows[0].unread, false)
  assert.deepEqual(writes(), [["/msgcenter/read/all", "PUT"], ["/msgcenter/read/all", "PUT"]])

  ws.deliver(inbox, history) // Earlier refresh completed after the write.
  assert.equal((await read()).inbox.unread, 0)
  ws.deliver(inbox, [{ ...history[0], notified: 1 }])
  assert.equal((await read("messages")).inbox.unread, 0)
  assert.equal(writes().length, 2)
})

test("clearing waits for the NAS, discards stale history and checks the account", async () => {
  const { nas, client, read } = fixture()
  const { scope } = await read()
  const ws = nas.sockets[0]
  ws.start()
  const history = [{ id: 8, sendMobile: 1, notified: 1 }]
  ws.deliver(inbox, history)
  await read("messages", "refresh")

  nas.rejectedPath = "/msgcenter/delete_all"
  await assert.rejects(client.clearNotifications(scope))
  assert.equal((await read()).inbox.count, 1)
  nas.rejectedPath = null
  await client.clearNotifications(scope)
  assert.equal((await read("messages")).inbox.count, 0)

  const arrived = { id: 9, sendMobile: 1, notified: 0 }
  ws.deliver(inbox, arrived)
  ws.deliver(inbox, history)
  ws.deliver(inbox, [])
  const { count, unread } = (await read()).inbox
  assert.equal(count, 1)
  assert.equal(unread, 1)
  nas.account = "bob"
  await assert.rejects(client.clearNotifications(scope))
  assert.deepEqual(nas.requests.filter(([, method]) => method === "DELETE"),
    [["/msgcenter/delete_all", "DELETE"], ["/msgcenter/delete_all", "DELETE"]])
})

test("metrics stop on leaving overview and a lost connection rebuilds subscriptions", async () => {
  const { read, nas } = fixture()
  await read("overview")
  const ws = nas.sockets[0]
  ws.start()
  ws.receive({type:4, data:events, is_ok:true})
  assert.ok(ws.sent.some(f => f.data.action === "last" && f.data.topic === "load"))
  ws.deliver(events, { topic: "load", data: { instant: { pro: "2.5", utilization: "8%" } } })
  ws.deliver(events, { topic: "cpu", data: { instant: { cpud:"0", cores:8 } } })
  ws.deliver(events, { topic: "temp", data: { instant: { cpu: "55", sys: 36, fan: "0",
    disk: [{ value: "-" }, { value: "42" }, { value: "39" }] } } })
  nas.now += 3000
  const snapshot = await read("overview")
  assert.equal(snapshot.uptimeSeconds, 183)
  assert.equal(snapshot.metrics.cpu.used, 0)
  assert.equal(snapshot.metrics.load.used, 2.5)
  const { at, ...hardware } = snapshot.metrics.temp
  assert.deepEqual(hardware, { cpu: 55, system: 36, disk: 42, fan: 0 })
  await read()
  assert.ok(ws.sent.some(f => f.data.action === "unsub" && f.data.topic === "load"))
  ws.deliver(events, { topic: "cpu", data: { instant: { cpud:99 } } })
  assert.deepEqual((await read("overview")).metrics, {})
  ws.onclose()
  nas.now += 6500
  await read("overview")
  const next = nas.sockets[1]
  next.start()
  assert.ok(next.sent.some(f => f.module === inbox && f.data.action === "list"))
  nas.offline = true
  await assert.rejects(read("overview", "refresh"), /offline/)
  assert.ok(next.closed)
  nas.offline = false
  assert.notEqual((await read()).scope, snapshot.scope)
})

test("overview reads only data volumes and refreshes storage independently of the live metrics", async () => {
  const { read, nas } = fixture()
  const storagePath = "/v2/system/board/storage"
  const makeVolume = (id, percent) => ({
    prototype: [{ label: "${global,lvm}#" + id, value: { label: ["storage", "normal"], font_color: "#88bf14" } },
      { value: "116.22 GB" }, { value: "1.68 TB" }, { value: "1.80 TB" }],
    usage: { usage: percent }
  })
  nas.volumes = [makeVolume(10, "-"), makeVolume(0, "22%"), makeVolume(2, "6.5%")]
  await read()
  assert.ok(!nas.requests.some(([path]) => path === storagePath))
  const { volumes } = await read("overview")
  assert.deepEqual(volumes.map(v => v.name), ["Volume 2", "Volume 10"])
  assert.deepEqual(volumes[0], { name: "Volume 2", status: "正常", tone: "success",
    used: "116.22 GB", total: "1.80 TB", usage: 6.5 })
  assert.equal(volumes[1].usage, null)
  nas.volumes = []
  assert.deepEqual((await read("overview")).volumes, volumes)
  assert.deepEqual((await read("overview", "refresh")).volumes, [])

  nas.rejectedPath = storagePath
  nas.now += 16000
  const unavailable = await read("overview")
  assert.equal(unavailable.state, "ready")
  assert.equal(unavailable.volumes, null)
  assert.equal(unavailable.uptimeSeconds, 196)
})
