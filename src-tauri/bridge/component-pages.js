// TOS-PATCH(settings-pages) 设置子页依赖对话框控制器处理标签切换、未保存提示和遮罩；直载时保留控制器和原菜单组件。
function createSettingsPage(Dialog) {
  const options = Dialog.options || Dialog
  if (!options.components?.["menuTree-components"] || !options.methods?.handerTab) return null
  return {
    name: "NativeSettingsPage",
    extends: Dialog,
    render(h) {
      const model = this.json
      const mark = h("x-mark", { props: { markStatus: this.markStatus } })
      let children = []
      if (this.isFinish && model.type === "Control") {
        children = [h("x-contorl-list", { on: { changetype: this.changetype } })]
      } else if (this.isFinish) {
        const page = this.activeTab
        children = [
          h("menuTree-components", {
            attrs: { type: model.id, "main-id": model.mainId, width: this.styles.width,
              watcherChange: this.watcherChange, "event-emitter": this.eventFn },
            on: { handerTab: this.handerTab, setHeadWidth: this.setHeadWidth, back: this.changetype }
          }),
          h("div", { class: ["tos-dialog-frame", model.id] }, [
            h("div", { ref: "dialogContent", class: "tos-dialog-content" }, [
              h("x-tab-index", {
                attrs: { type: model.id, path: page?.path, dialogstyle: this.styles,
                  "open-id": model.mainId, "title-name": this.MakeText(page?.name), detail: page },
                on: { watcher: this.watcher, eventEmitter: this.eventEmitter, popup: value => { this.markStatus = value } }
              })
            ])
          ])
        ]
      }
      return h("div", { class: "tos-dialog", ref: "main_view" }, [
        h("div", { class: "tos-dialog-wrap", ref: "tos_dialog_wrap" }, children), mark,
        h("app-detail-popup", { attrs: { "scope-id": model.id, "show-mark": this.markStatus },
          on: { "update:showMark": value => { this.markStatus = value } } })
      ])
    }
  }
}

// TOS-PATCH(settings-navigation) 固件通过同一桌面的 Vuex 和事件总线切页。跨窗口时等目标菜单就绪，再还原标签路径。
function installSettingsNavigation(desktop, id, initialTab) {
  let pending = initialTab
  let settings
  function applyTab() {
    if (!settings?.isFinish || !pending) return
    const tab = pending
    pending = null
    if (Array.isArray(tab.route)) {
      // Firmware resolves tab and child names against this device's menu tree.
      settings.$store.commit("OPEN_DIALOG", id)
      settings.$store.dispatch("setTabPath", { dialogId: id, path: [id, ...tab.route] })
      return
    }
    if (!settings.getTab?.[tab.id]) return
    settings.$store.commit("SET_TAB", { ...tab, mainId: id, auto: true })
    settings.autoOpenDialog(tab.id, id)
    settings.$bus.$emit("setTabAside", id, tab.id)
  }
  window.addEventListener("tos-native-settings-tab", event => {
    pending = event.detail
    applyTab()
  })
  return {
    mounted(page) {
      settings = page
      applyTab()
    },
    observe(host) {
      if (id !== "security_scanning" && id !== "Backup") return
      function open(target, tab) {
        if (typeof target !== "string" || target === id) return
        const url = new URL(desktop)
        url.hash = ""
        url.searchParams.set("__tos_native_settings", "open")
        url.searchParams.set("id", target)
        if (tab) url.searchParams.set("tab", JSON.stringify(tab))
        location.assign(url.href)
      }
      // TOS-PATCH(settings-navigation) 备份详情通过 openApp 打开套件，安全顾问则连续提交 OPEN_DIALOG 和 SET_TAB。
      if (id === "Backup") host.$bus.$on("openApp", open)
      let opening
      const unsubscribe = host.$store.subscribe(({ type, payload }) => {
        if (type === "OPEN_DIALOG" && typeof payload === "string" && payload !== id) {
          const request = { target: payload }
          opening = request
          queueMicrotask(() => {
            if (opening !== request) return
            opening = null
            open(request.target, request.tab)
          })
        }
        if (type === "SET_TAB" && opening && (payload.mainId || "Control") === opening.target) {
          opening.tab = { id: payload.id, index: payload.index, childrenIndex: payload.childrenIndex }
        }
      })
      return () => {
        unsubscribe()
        opening = null
        if (id === "Backup") host.$bus.$off("openApp", open)
      }
    }
  }
}
