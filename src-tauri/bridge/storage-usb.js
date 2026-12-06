// TOS-PATCH(usb-devices) USB Copy 的「USB 设备」向宿主发送 index 5；在存储管理中按 /usb 查找实际标签。
// 固件升级后分别从未打开和已打开的存储管理窗口验证跳转。
function installStorageBridge(desktop, standalone, id, openUsb) {
  const isStorage = id === "StorageManager"
  const hostSelector = 'micro-app[name="' + id + '"]'
  function signal(action) {
    const url = new URL(desktop)
    url.hash = ""
    url.searchParams.set("__tos_native_storage", action)
    location.assign(url.href)
  }

  let app
  let pendingUsb = openUsb
  function showUsb() {
    if (!app || !pendingUsb) return
    const index = app.tabList.findIndex(item => item.path === "/usb")
    if (index >= 0) {
      pendingUsb = false
      app.dataListener({ index })
    }
  }
  if (isStorage) window.addEventListener("tos-native-storage-usb", () => {
    pendingUsb = true
    showUsb()
  })
  const usbRequest = message => message?.targetId === "StorageManager" && message.index === 5

  if (!standalone && !isStorage) {
    window.addEventListener("datachange", event => {
      if (event.target?.matches?.(hostSelector) && usbRequest(event.detail?.data)) {
        event.stopPropagation()
        signal("usb")
      }
    }, true)
    return
  }

  function connect() {
    const root = standalone ? document : document.querySelector(hostSelector)
    const vm = root?.querySelector("#" + id)?.parentElement?.__vue__
    if (!vm?.tabList?.length || !vm.$router?.currentRoute?.matched?.length) return false
    if (isStorage && (typeof vm.dataListener !== "function" || !vm.tabList.some(item => item.path === "/usb"))) return false
    if (!isStorage && typeof vm.sendToHost !== "function") return false
    if (!root.querySelector(isStorage ? "#app > .content > .flex-right" : "#app > .flex-right")) return false
    app = vm
    if (standalone) {
      if (!isStorage) {
        const send = vm.sendToHost
        vm.sendToHost = function (message) {
          if (usbRequest(message)) return signal("usb")
          return send.call(this, message)
        }
      }
      vm.$router.onError(() => location.replace(desktop))
      signal("ready")
    }
    showUsb()
    return true
  }

  if (standalone) document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style")
    // TOS-PATCH(app-header) 直载时移除两款应用的标题及侧栏占位。对应的兼容模式规则在 window.css。
    style.textContent = `
      #app > .tos-dialog-header, #app > .tos-dialog-left > .tos-dialog-wrap-space { display: none !important; }
      #app > .content > .flex-right, #app > .flex-right { margin-top: 0 !important; }
      #USBCopy > .tos-dialog-content > div > .tab { top: 0 !important; }
    `
    document.head.append(style)
  }, { once: true })
  const observer = new MutationObserver(() => { if (connect()) observer.disconnect() })
  observer.observe(document, { childList: true, subtree: true })
  window.setTimeout(() => observer.disconnect(), standalone ? 20000 : 65000)
}
