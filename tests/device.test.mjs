import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import test from "node:test"

const code = ["catalog", "messages", "device"].map(file =>
  readFileSync(new URL(`../src-tauri/bridge/${file}.js`, import.meta.url), "utf8")
).join("\n")
const inbox = "tosd/v1/msg-center", events = "tosd/v1/events"

function fixture() {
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
    URL, AbortSignal, btoa, WebSocket: Socket, Date: { now: () => nas.now },
    async fetch(path, options) {
      nas.requests.push([path, options.method])
      assert.equal(options.headers["X-Csrf-Token"], "csrf")
      if (nas.offline) throw Error("offline")
      if (path === "/v2/login") nas.state = "otp"
      if (path === "/v2/otp/checkcode") nas.state = true
      if (path === "/v2/logout") nas.state = false
      const data = {
        "/v2/lang/tos": { lng: { apps: { files: "文件" } } },
        "/v2/login/state": nas.state === true,
        "/v2/desktop/init": { tosuser: nas.account, user_role: 1 },
        "/v2/system/board/system": [{ label: ["settings", "startTime"], value: "180" }],
        "/v2/app/list": { install_list: {} },
        "/v2/desktop/list": [{ className: "files", path: "/files", name: ["apps","files"] }],
        "/v2/otp/checkcode": true
      }[path]
      return { ok: true, headers: new Headers({ Date: "Sat, 05 Dec 2026 03:00:00 GMT" }),
        json: async () => ({ code: true, is_login: nas.state === true,
          code_num: nas.state === "otp" ? 41 : 0, data }) }
    }
  }
  const client = runInNewContext(code + '\ndeviceClient("https://nas.test/tos/")', env)
  return { nas, client, read: async (page = "apps", action = "") =>
    JSON.parse(JSON.stringify(await client.snapshot(page, action))) }
}

test("an OTP challenge cannot grant app access, and logout invalidates the scope", async () => {
  const { nas, client, read } = fixture()
  nas.state = false
  await client.authContext(false)
  await client.submit({ enc: "test" }, "alice", false)
  assert.deepEqual(await read(), { state: "otp" })
  await assert.rejects(client.catalog(false))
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

test("read-only notifications page by raw offset, keep live arrivals and isolate accounts", async () => {
  const { nas, client, read } = fixture()
  const { scope } = await read()
  const ws = nas.sockets[0]
  ws.start()
  const live = { id: 31, sendMobile: 1, detail: "磁盘空间不足", jump: "private" }
  ws.deliver(inbox, live)
  ws.deliver(inbox, Array.from({length: 30}, (_, id) => ({ id, sendMobile: id > 0, notified: 1 })))
  const summary = (await read()).inbox
  assert.equal(summary.unread, 1)
  assert.equal(summary.rows, undefined)
  await read("messages", "more")
  assert.deepEqual(ws.sent.at(-1).data, {action:"list", limit:30, offset:30})
  ws.deliver(inbox, [{ id: 1, sendMobile: 1, notified: 1 }, { id: -1, sendMobile: 1 }])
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

test("metrics stop on leaving overview and a lost connection rebuilds subscriptions", async () => {
  const { read, nas } = fixture()
  await read("overview")
  const ws = nas.sockets[0]
  ws.start()
  ws.receive({type:4, data:events, is_ok:true})
  ws.deliver(events, { topic: "cpu", data: { instant: { cpud:"0", cores:8 } } })
  nas.now += 3000
  const snapshot = await read("overview")
  assert.equal(snapshot.uptimeSeconds, 183)
  assert.equal(snapshot.metrics.cpu.used, 0)
  await read()
  assert.ok(ws.sent.some(f => f.data.action === "unsub" && f.data.topic === "cpu"))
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
