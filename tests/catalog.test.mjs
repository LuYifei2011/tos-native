import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"

const bridge = ["catalog"].map(file =>
  readFileSync(new URL(`../src-tauri/bridge/${file}.js`, import.meta.url), "utf8")
).join("\n")

test("API routes preserve component IDs, iframe queries, and Docker ports", () => {
  const tree = [
      {id: "Control", type: "Control", path: "/Control"},
      {id: "filemanage", isMicroFront: true, type: "tab", path: "/fileManage/index/"},
      {id: "native", type: "iframe", path: "/app/?lang=zh#/home"},
      {id: "reader", type: "iframe", open_path: true, path: "http://${ip}:8080/reader/"},
      {id: "web", open_path: true, path: "//example.org/docs"},
      {id: "stopped", exec: true, is_running: false, type: "iframe", path: "/stopped/"},
      {id: "cli", path: ""},
      {id: "invalid", open_path: true, path: "javascript:void(0)"}
  ]
  const snapshot = runInNewContext(bridge + "\nreadCatalog(tree, packages, key => key)", {
    tree, packages: new Map([["reader", {application_type: "docker"}]]),
    URL, location: new URL("http://nas.local:8181/tos/#/desktop")
  })
  assert.deepEqual(Array.from(snapshot, item => [item.id, item.kind, item.url, item.enabled]), [
    ["Control", "builtin", "", true],
    ["filemanage", "builtin", "http://nas.local:8181/fileManage/index/", true],
    ["native", "native", "http://nas.local:8181/app/?lang=zh#/home", true],
    ["reader", "docker", "http://nas.local:8080/reader/", true],
    ["web", "external", "http://example.org/docs", true],
    ["stopped", "native", "http://nas.local:8181/stopped/", false]
  ])
})
