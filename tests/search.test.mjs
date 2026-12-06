import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"

const bridge = readFileSync(new URL("../src-tauri/bridge/search.js", import.meta.url), "utf8")
const desktop = "http://nas.local:8181/tos/#/desktop"

test("search result dispatch preserves NAS paths, catalog IDs and complete settings routes", () => {
  const calls = []
  const window = {}
  runInNewContext(bridge + "\ninstallSearchBridge(desktop, true)", {
    desktop, window, document: { addEventListener() {} }, URL,
    location: { assign: url => calls.push(new URL(url)) }
  })
  const open = data => window.microApp.dispatch({ appId: "GlobalSearch", type: "handleNavigate", data })
  open({ openType: "png", clasfy: "image", path: "/Volume1/测试/A & B#1.png" })
  open({ openType: "app", id: "result-uuid", app_id: "StorageManager", path: "/StorageManager/" })
  open({ openType: "system", argument: "tos,Control,Security,spc" })
  assert.deepEqual(calls.map(url => JSON.parse(url.searchParams.get("target"))), [
    { type: "file", kind: "image", path: "/Volume1/测试/A & B#1.png" },
    { type: "app", id: "StorageManager" },
    { type: "settings", id: "Control", route: ["Security", "spc"] }
  ])
})
