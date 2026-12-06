// TOS-PATCH(builtin-loader) 固件在登录路由守卫之后才提供桌面组件注册表，从中取得当前版本的 x-dialog 加载器。
function createAppHost(Desktop, id, directPage, navigation) {
  const options = Desktop.options || Desktop
  const loadDialog = options.components?.["x-dialog"]
  let Dialog
  let Page
  return {
    name: "NativeAppHost",
    data: () => ({ entry: null, compatibility: false, direct: false, masked: false }),
    async created() {
      this.bootTimer = setTimeout(() => (this.direct || this.loadingPage) ? this.useDialog() : this.useDesktop("加载超时"), 30000)
      try {
        if (typeof loadDialog !== "function") throw Error("Missing dialog loader")
        const [module] = await Promise.all([
          loadDialog(), this.$store.dispatch("desktopConfig", false),
          this.$store.dispatch("desktopInt"), this.$store.dispatch("getThemeMode"),
          this.$store.dispatch("getSystemInfo")
        ])
        if (this._isDestroyed || this.compatibility) return
        Dialog = module.default || module
        const item = this.$store.getters.getAppTree.find(app => app.id === id)
        if (!item?.path || (item.exec && item.is_running === false)) return this.useDesktop("入口不可用")
        options.methods.initWebSocketBus.call(this)
        this.catalogEntry = { ...item, state: true }
        this.stopNavigation = navigation?.observe(this)
        if (id === "Control" && this.$store.getters.getNavigatorTasks && !this.$store.getters.getNavigatorTasks.appPurview) {
          // TOS-PATCH(app-purview) TOS 7.0.1652 在普通入口也会读 task.name。补空任务以免「应用程序」退回首页。
          this.$store.commit("TASK_ADD", { event: "appPurview", data: {} })
        }
        this.loadingPage = directPage
        if (directPage && id === "security_scanning") {
          const loadPage = (Dialog.options || Dialog).components?.["securityScan-compoents"]
          if (typeof loadPage === "function") {
            try {
              const page = await loadPage()
              Page = page.default || page
            } catch { /* The original dialog is still available. */ }
          }
        } else if (directPage) {
          Page = createSettingsPage(Dialog)
        }
        if (this._isDestroyed || this.compatibility) return
        this.direct = Boolean(Page) && this.loadingPage
        this.loadingPage = false
        this.entry = this.catalogEntry
      } catch {
        this.useDesktop("固件加载器初始化失败")
      }
    },
    beforeDestroy() {
      this.stopNavigation?.()
      clearTimeout(this.bootTimer)
      clearTimeout(this.probeTimer)
    },
    errorCaptured() {
      if (this.direct) {
        this.useDialog()
        return false
      }
      if (!this.ready && !this.compatibility) {
        this.useDesktop("组件初始化失败")
        return false
      }
    },
    methods: {
      useDialog() {
        // TOS-PATCH(builtin-loader) 子页加载出错时记住当前标签，等原对话框初始化完成再恢复。
        this.restoreTab = this.$refs.page?.json?.id
        this.loadingPage = false
        this.entry = this.catalogEntry
        this.direct = false
        this.masked = false
        this.ready = false
        clearTimeout(this.probeTimer)
        clearTimeout(this.bootTimer)
        this.bootTimer = setTimeout(() => this.useDesktop("加载超时"), 30000)
      },
      checkPage() {
        if (!this.direct || this._isDestroyed) return
        const page = this.$refs.page
        navigation?.mounted(page)
        if (page?.isErrorTipNum > 0) return this.useDialog()
        const content = page?.$refs.dialogContent || page?.$refs.tos_dialog_wrap
        if (page?.tableParams?.body?.length || (page?.isFinish && content?.innerText.trim())) {
          this.ready = true
          clearTimeout(this.bootTimer)
        } else {
          this.probeTimer = setTimeout(() => this.checkPage(), 200)
        }
      },
      subscribeAppCenter() { return this.$store.dispatch("subscribeAppCenter") },
      useDesktop(reason) {
        if (this._isDestroyed || this.compatibility) return
        clearTimeout(this.bootTimer)
        clearTimeout(this.probeTimer)
        this.stopNavigation?.()
        this.stopNavigation = null
        this.compatibility = true
        this.$nextTick(() => startDesktopFallback(id, reason))
      },
      checkContent() {
        if (this.compatibility || this._isDestroyed) return
        const dialog = this.$refs.dialog
        if (dialog?.isFinish && this.restoreTab) {
          const tab = this.restoreTab
          this.restoreTab = null
          if (tab !== id && dialog.getTab?.[tab]) dialog.autoOpenDialog(tab, id)
        }
        navigation?.mounted(dialog)
        if (dialog?.microAppLoadError) return this.useDesktop("微前端入口未就绪")
        const micro = this.entry.isMicroFront || this.entry.type === "microApp"
        const body = dialog?.$el.querySelector(micro ? "micro-app" : ".tos-dialog-wrap")
        if (body && (micro ? body.querySelector("micro-app-body,iframe") || body.shadowRoot?.childElementCount : body.childElementCount)) {
          this.ready = true
          clearTimeout(this.bootTimer)
        } else {
          this.probeTimer = setTimeout(() => this.checkContent(), 200)
        }
      }
    },
    render(h) {
      if (this.compatibility) return h(Desktop)
      if (this.entry && this.direct) {
        const security = id === "security_scanning"
        return h("main", { class: "x-dialog-" + id, attrs: { "data-tos-host": security ? "security" : "settings", "aria-label": this.MakeText(this.entry.name) } }, [
          h(Page, { ref: "page", props: security ? {} : { data_app: this.entry, zIndex: this.$store.getters.getDialogIndex },
            on: { popup: value => { this.masked = value } }, hook: { insert: () => this.checkPage() } }),
          security && h("x-mark", { props: { markStatus: this.masked } })
        ])
      }
      const app = this.entry && h(Dialog, {
        ref: "dialog", class: "x-dialog-" + id,
        attrs: { "data-tos-window": "direct" },
        props: { data_app: this.entry, zIndex: this.$store.getters.getDialogIndex },
        hook: { insert: () => this.checkContent() }
      })
      return h("main", { attrs: { "data-tos-host": "", "aria-label": "独立应用窗口" } }, [app])
    }
  }
}

function launchBuiltin(id, compatibility, css, directPage, navigation) {
  function installStyle() {
    const style = document.createElement("style")
    style.textContent = css
    document.head.append(style)
  }
  if (document.head) installStyle()
  else document.addEventListener("DOMContentLoaded", installStyle, { once: true })
  if (compatibility) return startDesktopFallback(id)

  let attached = false
  function attach() {
    if (attached) return
    const router = window.vm?.$router
    if (desktopView()) {
      attached = true
      return startDesktopFallback(id, "桌面已挂载")
    }
    if (!router?.beforeResolve) return setTimeout(attach, 40)
    attached = true
    router.beforeResolve((to, from, next) => {
      const record = to.matched.find(route => route.path === "/desktop")
      if (record && record.components.default?.name !== "NativeAppHost") {
        record.components.default = createAppHost(record.components.default, id, directPage, navigation)
      }
      next()
    })
    // TOS-PATCH(builtin-loader) 若首轮导航已越过 beforeResolve，桌面仍会挂载，此时改由原桌面打开应用。
    router.onReady(() => window.vm.$nextTick(() => {
      if (desktopView()) startDesktopFallback(id, "已完成初始路由")
    }))
  }
  document.addEventListener("DOMContentLoaded", attach, { once: true })
  attach()
}
