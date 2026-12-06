const el = id => document.getElementById(id)
const storageKey = "tos-profiles"
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("")
const newAccount = (account = "") => ({ id: newId(), account })

export function localHost(hostname) {
  const host = hostname.replace(/\.$/, "")
  if (host.startsWith("[")) return host === "[::1]" || /^\[(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/.test(host)
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return /^(?:10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(host)
  }
  return !host.includes(".") || /\.(?:local|localhost|lan|internal|home\.arpa)$/.test(host)
}

function normalizedAddress(raw, legacy = false) {
  let value = raw.trim()
  if (/^[\da-f]*:[\da-f]*:[\da-f:.]*$/i.test(value)) value = "[" + value + "]"
  let url
  try {
    if (value.includes("://")) url = new URL(value)
    else {
      url = new URL("http://" + value)
      if (!legacy && !localHost(url.hostname)) url = new URL("https://" + value)
    }
  }
  catch { throw Error("请输入有效的 HTTP 或 HTTPS 设备地址") }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      ["tauri.localhost", "ipc.localhost", "asset.localhost"].includes(url.hostname.replace(/\.$/, ""))) {
    throw Error("请输入有效的 HTTP 或 HTTPS 设备地址")
  }
  url.search = ""
  url.hash = ""
  if (url.pathname === "/") url.pathname = "/tos/"
  if (!url.pathname.endsWith("/")) url.pathname += "/"
  return url.href
}

function linkedId(value) {
  const link = value.replace(/^https?:\/\//i, "").split(/[?#]/)[0]
  const gateway = link.match(/^(?:(?:v[123]\.)?tnas\.(?:online|link)|online2\.tnas2\.link)\/(.*)$/i)
  if (gateway) return gateway[1].replace(/(?:\/tos)?\/?$/i, "")
  const relay = link.match(/^([a-z\d-]{6,32})\.(?:[a-z\d-]+\.)?tnas2?\.link(?:\/tos)?\/?$/i)
  return relay?.[1]
}

const modeHints = {
  address: "公网 IP 和 DDNS 默认使用 HTTPS。登录后若检测到 TNAS ID，局域网不可用时可自动切换远程线路。",
  auto: "优先使用 TNAS PC 的 TPT 隧道，否则使用 TRT。",
  tpt: "请先在本机的 TNAS PC 中与这台设备建立 TPT 直连。",
  trt: "请在设备上启用 TNAS.online 远程访问。"
}

function connectionFields(container, inputId) {
  container.prepend(el("connectionFields").content.cloneNode(true))
  const form = container.closest("form")
  const { kind, endpoint, mode } = form.elements
  const hint = form.querySelector(".connection-fields p")
  endpoint.id = inputId
  hint.id = inputId + "Hint"
  endpoint.setAttribute("aria-describedby", hint.id)
  mode.setAttribute("aria-describedby", hint.id)
  let alternate = ""

  function render() {
    const remote = kind.value === "id"
    endpoint.setAttribute("aria-label", remote ? "TNAS ID" : "NAS 地址")
    endpoint.placeholder = remote ? "TNAS ID 或 TNAS.online 链接" : "http://tnas.local:8181"
    endpoint.autocomplete = remote ? "off" : "url"
    endpoint.inputMode = remote ? "text" : "url"
    mode.parentElement.hidden = !remote
    hint.textContent = modeHints[remote ? mode.value : "address"]
  }

  function fill(device) {
    kind.value = device?.mode ? "id" : "address"
    mode.value = device?.mode || "auto"
    endpoint.value = device?.address || ""
    alternate = linkedId(endpoint.value) || ""
    render()
  }

  function read() {
    const value = endpoint.value.trim()
    if (kind.value === "address") return { address: normalizedAddress(value) }
    const id = linkedId(value) ?? value
    if (id.length < 6 || id.length > 32 || !/^[a-z\d]+(?:-[a-z\d]+)*$/i.test(id)) {
      throw Error("TNAS ID 须为 6–32 个字母或数字，中间可用单个短横线分隔")
    }
    return { address: id.toLowerCase(), mode: mode.value }
  }

  for (const option of kind) option.oninput = () => {
    const previous = endpoint.value
    endpoint.value = alternate
    alternate = previous
    render()
  }
  endpoint.oninput = () => {
    if (kind.value === "address" && linkedId(endpoint.value.trim()) !== undefined) {
      kind.value = "id"
      alternate = ""
      render()
    }
  }
  mode.oninput = render
  form.onreset = () => fill()
  fill()
  return { fill, read }
}

function loadProfiles() {
  const saved = localStorage.getItem(storageKey)
  if (saved) {
    try {
      const value = JSON.parse(saved)
      if (Array.isArray(value?.devices)) return value
    } catch { /* Try migrating the address from the previous launcher. */ }
  }
  const oldAddress = localStorage.getItem("nas")
  if (oldAddress) {
    let address
    try { address = normalizedAddress(oldAddress, true) }
    catch { return { devices: [], active: null } }
    const migrated = {
      devices: [{ id: newId(), address, name: "", accounts: [{ id: "legacy", account: "" }] }],
      active: "legacy"
    }
    localStorage.setItem(storageKey, JSON.stringify(migrated))
    localStorage.removeItem("nas")
    return migrated
  }
  return { devices: [], active: null }
}

function connectionFor(device, account) {
  const { address, mode, name, onlineId, deviceKey, localOnly = false } = device
  return { ...account, address, mode, name, onlineId, deviceKey, localOnly }
}
const deviceTitle = device => device.name || device.reportedName || (device.mode ? device.address : new URL(device.address).host)
const deviceDetail = device => device.mode ?
  "TNAS ID · " + device.address + " · " + (device.mode === "auto" ? "自动选择" : device.mode.toUpperCase()) : device.address
const accountTitle = account => account.account || "待登录账户"

export function profileManager({ onSelect, onForget }) {
  const dialog = el("profileDialog")
  const setup = connectionFields(el("connect"), "address")
  const editor = connectionFields(el("deviceFields"), "deviceAddress")
  let data = loadProfiles()
  let editing = null
  let removal = null

  function current() {
    for (const device of data.devices) {
      const account = device.accounts.find(item => item.id === data.active)
      if (account) return connectionFor(device, account)
    }
    return null
  }

  function save(change) {
    const next = structuredClone(data)
    change(next)
    localStorage.setItem(storageKey, JSON.stringify(next))
    data = next
    renderPicker()
    onSelect(current())
  }

  function lookup(id) {
    return data.devices.find(device => device.accounts.some(account => account.id === id))
  }

  function hasAccount(id, username) {
    return !!lookup(id)?.accounts.some(account => account.id !== id && account.account === username)
  }

  function recordIdentity(id, username, name, onlineId, deviceKey, onlineConnected) {
    const device = lookup(id)
    if (!device) return
    const account = device.accounts.find(item => item.id === id)
    const reportedName = name?.trim()
    const learnedAccount = !account.account && username
    const identity = {}
    if (reportedName && reportedName !== device.reportedName) identity.reportedName = reportedName
    if (typeof onlineId === "string" && onlineId !== device.onlineId) {
      identity.onlineId = onlineId
      identity.deviceKey = deviceKey
      identity.onlineConnected = onlineConnected
    } else if (onlineConnected !== undefined && onlineConnected !== device.onlineConnected) {
      identity.onlineConnected = onlineConnected
    }
    if (typeof deviceKey === "string" && deviceKey !== device.deviceKey) identity.deviceKey = deviceKey
    if (!learnedAccount && !Object.keys(identity).length) return
    save(next => {
      const updated = next.devices.find(item => item.id === device.id)
      if (learnedAccount) updated.accounts.find(item => item.id === id).account = username
      Object.assign(updated, identity)
    })
    if (dialog.open && !el("profileListView").hidden) renderList()
    if (dialog.open && !el("deviceEditor").hidden && editing === device.id) {
      if (learnedAccount) renderAccounts(lookup(id))
      updateEditor()
    }
  }

  function ensureUnique(target, currentDevice) {
    if (data.devices.some(device => device.id !== currentDevice && device.address === target.address)) {
      throw Error(target.mode ? "此 TNAS ID 已添加，请编辑现有设备以更换线路" : "此设备地址已添加，请从设备列表选择")
    }
  }

  function addDevice(target = setup.read(), name = "") {
    ensureUnique(target)
    const account = newAccount()
    save(next => {
      next.devices.push({ id: newId(), ...target, name, accounts: [account] })
      next.active = account.id
    })
  }

  function showError(error) {
    el("profileError").textContent = String(error)
  }

  function keepFocus(action) {
    try { action() }
    catch (error) {
      if (!dialog.open) showList()
      showError(error)
    }
  }

  function addAccount(device) {
    const draft = device.accounts.find(account => !account.account)
    if (draft) return selectAccount(draft.id)
    keepFocus(() => {
      const account = newAccount()
      save(next => {
        next.devices.find(item => item.id === device.id).accounts.push(account)
        next.active = account.id
      })
      dismissPicker()
    })
  }

  function button(label, action, className) {
    const node = document.createElement("button")
    node.type = "button"
    node.textContent = label
    node.onclick = action
    if (className) node.className = className
    return node
  }

  const options = el("profileOptions")
  const search = el("profileSearch")
  const menu = el("profileMenu")
  const trigger = el("switchProfile")

  function deviceLabel(device) {
    const title = deviceTitle(device)
    if (!data.devices.some(other => other.id !== device.id && deviceTitle(other) === title)) return title
    return device.name || device.reportedName ? title + " · " + deviceDetail(device) : deviceDetail(device)
  }

  function renderPicker() {
    const focusedId = document.activeElement?.dataset.profile
    const tokens = search.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
    options.replaceChildren()
    trigger.hidden = !data.devices.length
    const device = lookup(data.active)
    const active = device?.accounts.find(item => item.id === data.active)
    el("switchDevice").textContent = device ? deviceLabel(device) : "选择设备"
    el("switchAccount").textContent = active ? accountTitle(active) : ""
    trigger.setAttribute("aria-label", ["切换设备与账户", el("switchDevice").textContent, el("switchAccount").textContent].filter(Boolean).join("，"))
    el("welcomeDevice").hidden = !!data.devices.length
    for (const device of data.devices) {
      const group = document.createElement("section")
      const title = deviceLabel(device)
      const heading = document.createElement("h3")
      heading.textContent = title
      heading.title = deviceDetail(device)
      group.append(heading)
      for (const account of device.accounts) {
        const label = accountTitle(account)
        const searchable = [title, device.reportedName, heading.title, device.onlineId, label].join(" ").toLocaleLowerCase()
        if (!tokens.every(token => searchable.includes(token))) continue
        const row = button(label, () => selectAccount(account.id), "account-option")
        row.dataset.profile = account.id
        row.title = title + " · " + label
        row.setAttribute("aria-label", row.title)
        if (account.id === data.active) row.setAttribute("aria-current", "true")
        group.append(row)
      }
      if (!device.accounts.length && !tokens.length) {
        group.append(button("添加账户", () => addAccount(device), "account-option"))
      }
      if (group.children.length > 1) options.append(group)
    }
    if (!options.childElementCount && tokens.length) options.textContent = "无匹配账户"
    if (focusedId) options.querySelector(`[data-profile="${CSS.escape(focusedId)}"]`)?.focus()
  }

  function dismissPicker() {
    if (dialog.open) dialog.close()
    if (menu.matches(":popover-open")) menu.hidePopover()
    trigger.focus({ preventScroll: true })
  }

  function selectAccount(id) {
    try {
      if (id !== data.active) save(next => { next.active = id })
      dismissPicker()
    } catch (error) {
      showList()
      showError(error)
    }
  }

  function positionMenu() {
    const rect = trigger.getBoundingClientRect()
    menu.style.left = rect.left + "px"
    menu.style.top = rect.bottom + 5 + "px"
    menu.style.maxHeight = (innerHeight - rect.bottom - 16) + "px"
  }

  function openSearch() {
    if (dialog.open || el("clearDialog").open) return
    if (trigger.hidden) return el("address").focus()
    if (!menu.matches(":popover-open")) menu.showPopover()
    search.focus()
    search.select()
  }

  function renderList() {
    const list = el("deviceList")
    list.replaceChildren()
    if (!data.devices.length) list.textContent = "尚未添加设备"
    for (const device of data.devices) {
      const row = button("", () => editDevice(device), "manage-device")
      const name = document.createElement("strong")
      const address = deviceDetail(device)
      name.textContent = device.name || device.reportedName || address
      row.append(name)
      if (name.textContent !== address) {
        const detail = document.createElement("small")
        detail.textContent = address
        row.append(detail)
      }
      list.append(row)
    }
  }

  function view(id, title) {
    for (const pane of ["profileListView", "deviceEditor", "profileRemoval"]) el(pane).hidden = pane !== id
    el("addDevice").hidden = id !== "profileListView"
    el("profileTitle").textContent = title
    showError("")
  }

  function showList() {
    if (menu.matches(":popover-open")) menu.hidePopover()
    view("profileListView", "管理设备")
    renderList()
    if (!dialog.open) dialog.showModal()
    const first = el("deviceList").querySelector("button") || el("addDevice")
    first.focus()
  }

  function renderAccounts(device) {
    el("managedAccounts").hidden = !device
    const accounts = el("accountList")
    accounts.replaceChildren()
    if (device) {
      for (const account of device.accounts) {
        const row = document.createElement("li")
        const label = document.createElement("span")
        label.textContent = accountTitle(account)
        const remove = button("移除", () => confirmRemoval(device, account))
        remove.setAttribute("aria-label", "移除账户 " + label.textContent)
        row.append(label, remove)
        accounts.append(row)
      }
      el("addAccount").onclick = () => addAccount(device)
    }
  }

  function editDevice(device) {
    editing = device?.id
    view("deviceEditor", device ? "编辑设备" : "添加设备")
    el("deviceAlias").value = device?.name || ""
    editor.fill(device)
    el("autoSwitch").checked = !device?.localOnly
    renderAccounts(device)
    el("removeDevice").hidden = !device
    updateEditor()
    el("deviceFields").scrollTop = 0
    el("deviceAddress").focus()
  }

  function updateEditor() {
    const device = data.devices.find(item => item.id === editing)
    let target
    try { if (device) target = editor.read() }
    catch { /* The form reports invalid addresses on submit. */ }
    const changed = target && target.address !== device.address
    el("deviceAlias").placeholder = (!changed && device?.reportedName) || "登录后自动获取设备名称"
    el("addressChange").hidden = !changed
    el("saveDevice").textContent = changed ? "更新连接" : device ? "保存" : "添加设备"

    const local = target && !changed && !target.mode && localHost(new URL(target.address).hostname)
    el("autoSwitch").parentElement.hidden = !(local && device.onlineId && device.deviceKey)
    if (local) {
      const hint = el("deviceAddressHint")
      if (device.onlineId) {
        const status = device.onlineConnected == null ? "连接状态未知" :
          device.onlineConnected ? "上次检测已连接" : "上次检测未连接"
        hint.textContent = ["TNAS ID", device.onlineId, status, device.deviceKey ? "" : "待确认设备身份"]
          .filter(Boolean).join(" · ")
      } else {
        hint.textContent = device.onlineId === "" ? "上次检测时 TNAS.online 远程访问已关闭。" : "尚未获取设备的 TNAS.online 状态。"
      }
    } else if (el("deviceEditor").elements.kind.value === "address") {
      el("deviceAddressHint").textContent = modeHints.address
    }
  }

  el("deviceEditor").oninput = () => {
    showError("")
    updateEditor()
  }

  el("deviceEditor").onsubmit = event => {
    event.preventDefault()
    keepFocus(() => {
      const name = el("deviceAlias").value.trim()
      const target = editor.read()
      const device = data.devices.find(item => item.id === editing)
      if (!device) {
        addDevice(target, name)
        dialog.close()
        return
      }
      ensureUnique(target, editing)
      const changed = target.address !== device.address
      save(next => {
        const updated = next.devices.find(item => item.id === editing)
        updated.name = name
        updated.address = target.address
        updated.mode = target.mode
        if (changed) {
          delete updated.reportedName
          delete updated.onlineId
          delete updated.onlineConnected
          delete updated.deviceKey
          delete updated.localOnly
          updated.accounts = updated.accounts.map(account => {
            const replacement = newAccount(account.account)
            if (next.active === account.id) next.active = replacement.id
            return replacement
          })
        } else if (!el("autoSwitch").parentElement.hidden) {
          updated.localOnly = !el("autoSwitch").checked
        }
      })
      showList()
      if (changed) onForget(device.accounts.map(account => connectionFor(device, account)))
    })
  }

  function confirmRemoval(device, account) {
    removal = { device, account }
    const name = account ? accountTitle(account) : deviceTitle(device)
    view("profileRemoval", `移除${account ? "账户" : "设备"}？`)
    el("removalNote").textContent = `将移除「${name}」的本机配置、清除 TOS 会话并关闭相关窗口。请先保存窗口中的工作。`
    el("profileRemoval").querySelector("[data-back]").focus()
  }

  el("profileRemoval").onsubmit = event => {
    event.preventDefault()
    keepFocus(() => {
      const { device, account } = removal
      const removed = account ? [account] : device.accounts
      save(next => {
        const updated = next.devices.find(item => item.id === device.id)
        if (account) updated.accounts = updated.accounts.filter(item => item.id !== account.id)
        else next.devices = next.devices.filter(item => item.id !== device.id)
        if (removed.some(item => item.id === next.active)) {
          next.active = (account && updated.accounts[0]?.id) ||
            next.devices.find(item => item.accounts.length)?.accounts[0].id || null
        }
      })
      showList()
      onForget(removed.map(item => connectionFor(device, item)))
    })
  }

  trigger.title = /Mac/.test(navigator.platform) ? "切换设备与账户（⌘K）" : "切换设备与账户（Ctrl+K）"
  menu.addEventListener("beforetoggle", event => {
    if (event.newState !== "open") return
    search.value = ""
    renderPicker()
    positionMenu()
  })
  menu.addEventListener("toggle", () => {
    if (menu.matches(":popover-open") && document.activeElement === search && !search.value) {
      options.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" })
    }
  })
  window.addEventListener("resize", () => {
    if (menu.matches(":popover-open")) positionMenu()
  })
  document.addEventListener("tos-switch-profile", openSearch)
  dialog.addEventListener("close", () => (trigger.hidden ? el("address") : trigger).focus())
  search.oninput = renderPicker
  el("manageProfiles").onclick = showList
  el("closeProfiles").onclick = () => dialog.close()
  el("addDevice").onclick = () => editDevice()
  el("removeDevice").onclick = () => confirmRemoval(data.devices.find(item => item.id === editing))
  for (const back of dialog.querySelectorAll("[data-back]")) back.onclick = showList
  menu.addEventListener("keydown", event => {
    if (event.isComposing || (event.target !== search && !event.target.matches(".account-option"))) return
    if (event.key === "Escape") {
      event.preventDefault()
      dismissPicker()
      return
    }
    const rows = [...options.querySelectorAll(".account-option")]
    if (event.target === search && event.key === "Enter") {
      event.preventDefault()
      rows[0]?.click()
    } else if (rows.length && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault()
      const index = rows.indexOf(event.target)
      const next = event.key === "ArrowDown" ? index + 1 : index < 0 ? rows.length - 1 : index - 1
      rows[(next + rows.length) % rows.length].focus()
    }
  })
  document.addEventListener("keydown", event => {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") {
      event.preventDefault()
      openSearch()
    }
  })
  renderPicker()
  return { current, addDevice, hasAccount, recordIdentity, showError }
}
