// The firmware's standalone media viewer owns image lists, playback and tabs.
// Document actions still use the firmware installation and file-access checks.
function installFileBridge(desktop, standalone, id, initialFile) {
  let fileStore
  let pendingFile = initialFile
  function openPending() {
    if (!fileStore || !pendingFile) return
    const { path, kind } = pendingFile
    pendingFile = null
    // TOS-PATCH(search-file) 已打开的播放器会盖住新跳转的目录；切换结果时先走播放器自己的关闭流程。
    for (const viewer of document.querySelectorAll(".review-container")) viewer.__vue__?.mediaClose?.()
    const file = { path, uid: path, name: path.split("/").pop(), f_type: kind }
    fileStore.dispatch("fileActionModule/openSearchResult", file).catch(() => {
      window.alert("无法打开搜索结果，请检查文件是否仍然存在。")
    })
  }
  window.addEventListener("tos-native-search-file", event => {
    pendingFile = event.detail
    openPending()
  })

  document.addEventListener("DOMContentLoaded", () => {
    const selector = ".review-container > .popup-wrap > .popup"
    const style = document.createElement("style")
    style.textContent = `
      /* TOS-PATCH(window-frame) 文件管理自带桌面窗口圆角，铺满原生窗口后由系统裁切外框。 */
      #app.fileManage-app, .fileManage-app #FileManagerContainer { border-radius: 0 !important; }
      /* TOS-PATCH(preview-title) macOS WebKit 绘制固件的半透明粗体时，「视频.mp4」的首字异常偏亮。
         使用主题的不透明标题色。升级后可暂时移除此规则，用同一文件在深色主题下对照。 */
      ${selector} > .popup-header .popup-title > span {
        color: var(--dialog-title-color, var(--common-font-level1, CanvasText));
      }
      /* TOS-PATCH(preview-bounds) 固件按桌面尺寸定位预览框。这里限制宽高，fit() 校正剩余的位置偏移。 */
      ${selector} {
        box-sizing: border-box !important; max-width: 100vw !important; max-height: 100vh !important;
        min-width: 0 !important; min-height: 0 !important; margin: 0 !important; animation: none !important;
        translate: var(--tos-preview-offset, none);
      }
    `
    document.head.append(style)

    // TOS-PATCH(preview-bounds) 拖动或缩放会重写固件的内联坐标。用 translate 纠偏，保留 offsetLeft/Top 作为测量基准。
    function fit(popup) {
      const x = popup.offsetLeft, y = popup.offsetTop
      const left = Math.max(0, Math.min(x, innerWidth - popup.offsetWidth))
      const top = Math.max(0, Math.min(y, innerHeight - popup.offsetHeight))
      const shift = left === x && top === y ? "" : `${left - x}px ${top - y}px`
      if (popup.style.getPropertyValue("--tos-preview-offset") !== shift) {
        popup.style.setProperty("--tos-preview-offset", shift)
      }
    }
    function watchPlayer(root) {
      let active
      const changes = new MutationObserver(() => active && fit(active))
      const resize = () => active && fit(active)
      function findPlayer() {
        const popup = root.querySelector(selector)
        if (popup === active) return
        changes.disconnect()
        window.removeEventListener("resize", resize)
        active = popup
        if (popup) {
          fit(popup)
          changes.observe(popup, { attributes: true, attributeFilter: ["style"] })
          window.addEventListener("resize", resize)
        }
      }
      // The firmware appends a fresh viewer to its document body on each open.
      new MutationObserver(findPlayer).observe(root, { childList: true })
      findPlayer()
    }
    watchPlayer(document.body)
    if (!standalone) {
      const observer = new MutationObserver(() => {
        const body = document.querySelector('micro-app[name="filemanage"] micro-app-body')
        if (body) { watchPlayer(body); observer.disconnect() }
      })
      observer.observe(document.body, { childList: true, subtree: true })
      window.setTimeout(() => observer.disconnect(), 65000)
    }
  }, { once: true })

  function signal(action, value) {
    const url = new URL(desktop)
    url.search = ""
    url.hash = ""
    url.searchParams.set("__tos_native_files", action)
    if (value) url.searchParams.set("value", value)
    location.assign(url.href)
  }

  // TOS-PATCH(document-open) 文本编辑器由宿主消息启动；兼容加载器通过 datachange 传递同一消息。
  function dispatch(message) {
    if (message?.targetId === "TextEditor" && message.type === "editorFile" && typeof message.path === "string") {
      signal("text", message.path)
      return true
    }
    if (message?.type === "installApp" && ["TextEditor", "OnlyOffice"].includes(message.id)) {
      signal("market")
      return true
    }
    return false
  }

  if (!standalone) {
    window.addEventListener("datachange", event => {
      if (event.target?.matches?.('micro-app[name="filemanage"]') && dispatch(event.detail?.data)) {
        event.stopPropagation()
      }
    }, true)
  } else {
    window.microApp = {
      clearData() {}, addDataListener() {}, removeDataListener() {}, getData: () => ({}),
      dispatch
    }
  }
  // TOS-PATCH(document-open) OnlyOffice 从 window.open 传入文件路径，原生窗口需要把请求交给文档启动器。
  const openWindow = window.open.bind(window)
  window.open = (raw, ...args) => {
    const url = new URL(raw || "about:blank", location.href)
    if (url.origin === location.origin && url.pathname === "/OnlyOffice/editor" && url.searchParams.has("fileName")) {
      signal("office", url.searchParams.get("fileName"))
      return null
    }
    return openWindow(raw, ...args)
  }

  function connect() {
    const scope = standalone ? document : document.querySelector('micro-app[name="filemanage"]')
    const store = scope?.querySelector(".fileManage-app")?.__vue__?.$store
    if (!store?.hotUpdate || !scope.querySelector("#FileList")) return false

    // TOS-PATCH(file-actions) 固件按 isOpenFromDesktop 选择打开方式。直载时编辑器需要宿主，兼容模式下媒体需要内置播放器。
    // 只覆盖本次 action 的上下文。升级后分别在两种模式下打开文本和媒体复核。
    const moduleName = standalone ? "otModule" : "fileActionModule"
    const methods = standalone ? ["openTextEditor", "openOnlyOffice"] : ["previewImage", "playAudio", "playVideo"]
    const module = store._modules?.root?.getChild?.(moduleName)?._rawModule
    if (!methods.every(name => typeof module?.actions?.[name] === "function")) return false
    const actions = { ...module.actions }
    for (const name of methods) {
      const original = actions[name]
      actions[name] = function (context, ...args) {
        const rootState = Object.create(context.rootState, { isOpenFromDesktop: { value: standalone } })
        return original.call(this, { ...context, rootState }, ...args)
      }
    }
    store.hotUpdate({ modules: { [moduleName]: { namespaced: module.namespaced, actions } } })
    // TOS-PATCH(search-file) 固件双击依赖当前目录的选中项和图片列表。跨窗口搜索只为本次打开传入结果行，
    // 以免异步权限检查读到另一个文件。可在文件管理停留于另一目录时分别双击文本和图片复核。
    const fileModule = store._modules.root.getChild("fileActionModule")._rawModule
    const office = store._modules.root.getChild("otModule")
    const fileActions = fileModule.actions
    if (typeof fileActions.handleOpen === "function" && typeof fileActions.previewImage === "function" && office?.context) {
      function openSearchResult(context, file) {
        let opened
        const dispatch = (name, ...args) => {
          if (name === "previewImage") {
            const rootGetters = Object.create(context.rootGetters, {
              "fileListsModule/isColumnMode": { value: false },
              "loadListsModule/getVirtualList": { value: [file] }
            })
            return fileActions.previewImage.call(store, { ...context, rootGetters }, ...args)
          }
          if (name === "otModule/openTextEditor" || name === "otModule/openOnlyOffice") {
            const rootGetters = Object.create(context.rootGetters, {
              "fileSelectModule/getSelectedFileLists": { value: [file.path] }
            })
            const rootState = Object.create(context.rootState, {
              fileSelectModule: { value: { selectedFilesMap: { [file.path]: file } } }
            })
            const editor = { ...office.context, state: office.context.state, getters: office.context.getters, rootGetters, rootState }
            const actions = office._rawModule.actions
            editor.dispatch = (action, ...values) => action === "openOnlyOffice"
              ? actions.openOnlyOffice.call(store, editor, ...values) : office.context.dispatch(action, ...values)
            opened = actions[name.split("/")[1]].call(store, editor, ...args)
            return opened
          }
          return context.dispatch(name, ...args)
        }
        fileActions.handleOpen.call(store, { ...context, dispatch }, file)
        return opened
      }
      store.hotUpdate({ modules: { fileActionModule: { namespaced: true, actions: { ...fileActions, openSearchResult } } } })
      fileStore = store
      openPending()
    } else if (pendingFile) {
      if (standalone) location.replace(desktop)
      else window.alert("当前固件的文件管理器无法打开这个搜索结果。")
      return true
    }
    if (standalone) signal("ready")
    return true
  }
  const observer = new MutationObserver(() => { if (connect()) observer.disconnect() })
  observer.observe(document, { childList: true, subtree: true })
  // Unknown firmware versions will use the original loader after the watchdog.
  window.setTimeout(() => observer.disconnect(), standalone ? 20000 : 65000)
}
