# TOS Native 兼容补丁清单

本文按源码中的 `TOS-PATCH(名称)` 归档。同名标记属于同一项补丁，可能同时涉及 Rust 窗口、注入脚本和 CSS。补丁在客户端生效，不改写 NAS 上的固件文件。

参考环境为 TOS 7.0.1652 和 macOS WebView（WebKit）。各项的“复测”是升级或移除补丁时的操作建议。已完成的设备测试及平台限制见 [README 的验证范围](README.md#验证范围)。

## 按现象查找

| 范围 | 现象 | 补丁名 |
| --- | --- | --- |
| 登录与启动器 | [登录后循环闪白](#desktop-reload) | `desktop-reload` |
|  | [启动器一直等待设备响应](#catalog-timeout) | `catalog-timeout` |
|  | [应用列表只有占位图标](#catalog-icons) | `catalog-icons` |
| 加载与窗口布局 | [直载白屏或子页初始化失败](#builtin-loader) | `builtin-loader` |
|  | [默认尺寸和缩放下限不符](#window-size) | `window-size` |
|  | [内层窗口留边、圆角或裁切](#window-frame) | `window-frame` |
|  | [右上区域点不动或滚不动](#desktop-panels) | `desktop-panels` |
|  | [重复标题、文字重叠或顶部空行](#app-header) | `app-header` |
| 设置页与应用间跳转 | [控制面板等应用只能打开首页](#settings-pages) | `settings-pages` |
|  | [访问权限中的“应用程序”退回首页](#app-purview) | `app-purview` |
|  | [“立即设置”或备份套件“打开”丢失目标](#settings-navigation) | `settings-navigation` |
|  | [在线帮助和论坛弹窗打不开](#help-links) | `help-links` |
|  | [应用中心详情的“打开”没有拉起原生窗口](#market-open) | `market-open` |
|  | [USB Copy 跳不到存储管理的 USB 页面](#usb-devices) | `usb-devices` |
| 文件管理与预览 | [双击媒体或文档走错打开方式](#file-actions) | `file-actions` |
|  | [文本编辑器空白或 Office 文档打不开](#document-open) | `document-open` |
|  | [预览左上角图标或右上角按钮被裁切](#preview-bounds) | `preview-bounds` |
|  | [“视频.mp4”首字比后文亮](#preview-title) | `preview-title` |
| 全局搜索 | [搜索外框出现，结果区却没有加载](#search-ready) | `search-ready` |
|  | [双击结果无响应或只打开首页](#search-navigation) | `search-navigation` |
|  | [搜索打开了旧文件或目录被播放器遮住](#search-file) | `search-file` |

## 先确认加载路径

| 路径 | 怎样打开 | 窗口里实际运行的内容 |
| --- | --- | --- |
| 微前端直载 | 应用中心、文件管理、全局搜索、存储管理、USB Copy 有独立同源入口 | 直接访问应用 URL，由客户端接收需要桌面处理的消息 |
| Vue 组件直载 | 控制面板、备份、支持与帮助、安全顾问 | 从桌面路由取得组件，在 `NativeAppHost` 中渲染目标页面。保留必要的固件状态和事件总线 |
| 固件对话框 | 直载不可用，或对上述应用勾选兼容模式 | 在独立宿主中挂载固件 `x-dialog`，由它加载应用 |
| 完整桌面回退 | 对话框也无法启动、桌面已先行挂载，或搜索需要回放未知结果 | 挂载桌面，调用 `openApp(id)`，标记目标对话框并隐藏桌面面板 |

对其他未单独适配的内置应用，默认尝试固件对话框，手动兼容模式直接使用完整桌面。**地址显示 `/tos/#/desktop` 不足以判断是否挂载了完整桌面。** 在页面中查看 `data-tos-host="settings"` 或 `"security"` 可识别组件直载，`data-tos-window="direct"` 表示独立宿主中的固件对话框，`"fallback"` 表示桌面中的对话框。

## 登录与启动器

### desktop-reload

**登录后循环闪白**

[main.rs · 374](src-tauri/src/main.rs#L374)

登录通过后，TOS 的 `beforeRouteEnter` 可能再次导航到相同桌面地址。WebKit 反复重载文档，桌面在白屏和已登录页面之间闪烁。

`create_remote` 在通过同源检查后，只对与桌面目标 URL 完全相同的导航计时。3 秒内再次命中时取消这次导航并清空计时。短时间内手动重复访问同一地址也可能被拦一次。

**复测** 从登录页进入桌面，等应用列表出现，再打开一个内置应用。确认桌面稳定，稍后重新进入桌面仍能加载。

### catalog-timeout

**启动器一直等待设备响应**

[session.rs · 81](src-tauri/src/session.rs#L81)

WebKit 首次导航可能丢失脚本回调。启动器先探测后台 WebView 是否就绪，每次回调最多等 5 秒。登录或注销只提交一次，超时后重新查询设备状态。

**复测** 延迟初始页面响应，确认客户端能恢复连接。模拟提交后丢失回调，检查设备收到的登录请求数。

### catalog-icons

**应用列表只有占位图标**

[catalog.js · 1](src-tauri/bridge/catalog.js#L1)

本地启动器无法直接读取部分需要登录态的设备图标。`catalogIcon` 在设备会话中加载同源、无内嵌用户名或密码的图片，按比例缩放至最长边 96 像素，经 canvas 转成 PNG 数据交给启动器。

[设备客户端](src-tauri/bridge/device.js) 按会话和 URL 缓存图标，失败后 30 秒允许重试。等待图标超过 2 秒后返回现有结果，缺图的应用仍可显示。

**复测** 对比启动器与设备桌面的图标。模拟慢图和坏图，确认列表可用。恢复图片，等重试间隔过去后刷新。

## 加载与窗口布局

### builtin-loader

**直载白屏或子页初始化失败**

[builtin.js · 1](src-tauri/bridge/builtin.js#L1) · [builtin.js · 67](src-tauri/bridge/builtin.js#L67) · [builtin.js · 169](src-tauri/bridge/builtin.js#L169) · [main.rs · 456](src-tauri/src/main.rs#L456)

- 微前端入口必须与设备同源，且路径不同于桌面。直载 20 秒仍无就绪信号、窗口也未回到桌面路径时，Rust 将窗口导航回桌面入口。
- `launchBuiltin` 在登录守卫之后通过 `router.beforeResolve` 替换桌面组件。`createAppHost` 取得固件的 `x-dialog` 工厂，初始化应用树、配置、主题、系统信息和 WebSocket 总线。安全顾问单独加载 `securityScan-compoents`，其余设置组件见 [settings-pages](#settings-pages)。
- 宿主每 200 毫秒探测页面内容。组件报错或启动等待超过 30 秒时尝试原对话框。切换时记下当前页 ID，若新对话框仍有该标签则恢复。对话框初始化另有 30 秒上限。
- 注册表不可用、首轮路由已完成或对话框加载失败时，进入 [完整桌面回退](src-tauri/bridge/fallback.js)。桌面就绪后按需执行一次 `openApp(id)`，轮询目标窗口。仍未出现时展示重试按钮。

**复测** 在本地模拟微前端返回 HTTP 503，检查约 20 秒后是否改走原加载器。再模拟设置子页报错，检查标签恢复和桌面回退。20 秒和 30 秒属于不同阶段，不能当作总启动时限。回退无法保证失效的固件入口或缺失的标签可用。

### window-size

**默认尺寸和缩放下限不符**

[main.rs · 307](src-tauri/src/main.rs#L307)

`create_remote` 按应用树分别读取宽、高，缺失时分别取 1180、680。最小宽为初始宽与 1180 的较小值，最小高同理取 680。无应用条目的窗口默认 1100 × 760，最小 500 × 360。

尺寸以逻辑像素计算。能取得显示器信息时，先用工作区和父窗口外框高度估算可用空间，再收缩初始尺寸与下限。参考固件的文件管理默认值和下限都是 1180 × 680，其他应用以各自条目为准。

**复测** 在普通和较小工作区分别新开文件管理，拖动到最小，再对比一个声明了不同尺寸的应用。确认标题栏和底部控件可见。

### window-frame

**内层窗口留边、圆角或裁切**

[files.js · 26](src-tauri/bridge/files.js#L26) · [window.css · 11](src-tauri/bridge/window.css#L11) · [window.css · 56](src-tauri/bridge/window.css#L56) · [window.css · 67](src-tauri/bridge/window.css#L67)

固件对话框自带拖动、缩放、边框和标题栏。应用宿主和对话框固定铺满视口，隐藏内层窗口控件，允许内容区收缩。文件管理去掉外层圆角。安全顾问补回左右各 24 像素的内容边距。设置窗口保留菜单与内容区的弹性布局。

**复测** 缩放文件管理、控制面板和安全顾问，检查四角、底部和菜单宽度。若只有媒体弹窗被裁切，检查 [preview-bounds](#preview-bounds)。

### desktop-panels

**右上区域点不动或滚不动**

[window.css · 1](src-tauri/bridge/window.css#L1) · [window.css · 50](src-tauri/bridge/window.css#L50) · [window.css · 53](src-tauri/bridge/window.css#L53)

完整桌面会带入 Dock、桌面图标、资源面板和 TOS 通知层。透明通知层仍可能接收输入，表现为应用中心右侧约三分之一、上方约三分之二区域间歇失灵。

在内置应用窗口中隐藏桌面附属节点。对没有独立标识的通知侧栏，隐藏 `.page_main:has([data-tos-window])` 下除 `.view_desktop` 外的直接子节点。对启动时挂在页面根部的通知层，另行隐藏 `body > .notificationConstructor`。这不改变 macOS 通知设置或登录桌面的通知配置。

**复测** 在应用中心卡片与右侧空白处交替滚动、点击，再滚动。检查右上工具栏和详情弹窗。固件升级后尤其要检查宽泛的子节点选择器是否误藏新控件。

### app-header

**重复标题、文字重叠或顶部空行**

[market.js · 39](src-tauri/bridge/market.js#L39) · [search.js · 88](src-tauri/bridge/search.js#L88) · [storage-usb.js · 64](src-tauri/bridge/storage-usb.js#L64) · [window.css · 29](src-tauri/bridge/window.css#L29) · [window.css · 35](src-tauri/bridge/window.css#L35) · [window.css · 42](src-tauri/bridge/window.css#L42)

应用中心、存储管理、USB Copy 和全局搜索会在系统标题栏下再绘制标题。各直载脚本隐藏对应标题，`window.css` 为固件对话框提供同样的处理。

应用中心同时清除左右两栏的顶部偏移。存储管理和 USB Copy 清除右栏上边距与左栏标题占位，USB Copy 另将导航列表的 `top` 归零。文件管理的首行是可操作的标签栏，保留原样。

**复测** 两种模式下对照四款应用的第一行和左右对齐，确认搜索框、导航、工具按钮可用。再检查文件管理的标签和路径栏。

## 设置页与应用间跳转

### settings-pages

**控制面板等应用只能打开首页**

[component-pages.js · 1](src-tauri/bridge/component-pages.js#L1)

控制面板、备份、支持与帮助的子页依赖原对话框的切页逻辑。`createSettingsPage` 继承固件对话框控制器，控制面板首页渲染 `x-contorl-list`，子页组合 `menuTree-components` 和 `x-tab-index`。保留返回、未保存提示、遮罩与套件详情弹窗。缺少菜单或 `handerTab` 时交回原对话框。组件名和方法名沿用固件拼写。

**复测** 逐个进入菜单及子标签，再返回首页。打开并取消详情弹窗，确认遮罩消失。未保存提示只在测试环境检查，取消离开即可。

### app-purview

**访问权限中的“应用程序”退回首页**

[builtin.js · 27](src-tauri/bridge/builtin.js#L27)

TOS 7.0.1652 的权限页即使从普通菜单进入也会读取 `task.name`。控制面板初始化时若存在导航任务表、但缺少 `appPurview`，用 `TASK_ADD` 补一个空任务。已有的导航任务保持原样。

**复测** 从控制面板进入“访问权限 → 应用程序”，确认停留在权限页。再用带目标的入口打开，检查原任务仍能定位，无需修改权限。

### settings-navigation

**“立即设置”或备份套件“打开”丢失目标**

[component-pages.js · 42](src-tauri/bridge/component-pages.js#L42) · [component-pages.js · 81](src-tauri/bridge/component-pages.js#L81)

固件原本通过共享 Vuex 和事件总线跳转。独立窗口分别持有状态，需要把目标窗口和具体标签一起传递。

- 备份监听 `openApp`。安全顾问等入口连续提交 `OPEN_DIALOG` 和 `SET_TAB` 时，把请求排入微任务队列，合并同一轮提交后发出，带上标签 ID、`index` 和 `childrenIndex`。
- 新窗口接收初始目标，已有窗口接收 `tos-native-settings-tab`。等菜单 `isFinish` 后按标签切页并同步侧栏。
- 搜索传入完整路径时，交给固件的 `setTabPath` 按设备菜单解析。已移除的标签或固件未提供的子标签无法保证定位。

**复测** 先关闭目标窗口，再让它停在其他标签，各试一次。检查安全顾问到 SPC、快照设置的跳转，以及备份详情启动已安装套件。核对侧栏高亮和右侧实际内容。

### help-links

**在线帮助和论坛弹窗打不开**

[main.rs · 386](src-tauri/src/main.rs#L386)

支持与帮助使用浏览器弹窗。Rust 仅为该入口放行 HTTPS 默认端口、无内嵌账号信息的 `toshelp.terra-master.com` 和 `forum.terra-master.com`，在与 NAS 会话隔离的网页窗口打开。其他站点和跨源跳转仍受限制。

**复测** 分别点击在线帮助、论坛，检查窗口标题、目标站点和返回应用的操作。窗口创建成功与外站是否完成验证应分别记录。

### market-open

**应用中心详情的“打开”没有拉起原生窗口**

[market.js · 1](src-tauri/bridge/market.js#L1)

固件完成检查后发送 `openApp`。直载通过 `microApp.dispatch` 和 `forceDispatch` 接收，对话框模式捕获 Market 的 `datachange`。只转发来源为 `Market` 的非空 `openAppId`。

[原生端](src-tauri/src/main.rs) 根据 ID 回查当前账户的应用树，沿用启动器的启用状态检查、会话隔离和窗口复用规则。详情页不能借此指定任意启动 URL。

**复测** 从已安装应用的详情点“打开”，确认目标在独立窗口中显示。重复操作应聚焦已有窗口。直载和手动兼容模式各试一次，无需安装或停用服务。

### usb-devices

**USB Copy 跳不到存储管理的 USB 页面**

[storage-usb.js · 1](src-tauri/bridge/storage-usb.js#L1)

USB Copy 用 `targetId: StorageManager` 和 `index: 5` 请求跳转。直载包装 `sendToHost`，兼容模式监听 `datachange`。存储管理就绪后，在实际 `tabList` 中按 `/usb` 查找索引再调用 `dataListener`。因此目标菜单顺序可以变化，发送端的索引约定仍需复核。

**复测** 存储管理关闭时和已停在其他页时，分别点 USB Copy 的“USB 设备”。检查新建或聚焦的窗口均选中 USB 页。再检查备份、设置和日志仍可切换。

## 文件管理与预览

### file-actions

**双击媒体或文档走错打开方式**

[files.js · 133](src-tauri/bridge/files.js#L133)

固件按 `rootState.isOpenFromDesktop` 选择处理方式。通过 Vuex `hotUpdate` 包装指定动作，仅为当次调用创建继承原状态的上下文。

| 加载路径 | 动作 | 当次取值与作用 |
| --- | --- | --- |
| 直载 | `otModule.openTextEditor`、`openOnlyOffice` | `true`，让固件向宿主请求编辑器 |
| 对话框或桌面 | `fileActionModule.previewImage`、`playAudio`、`playVideo` | `false`，使用文件管理自带的查看器和播放器 |

全局状态不变，保留原动作中的安装和文件访问检查。依赖 Vuex 内部模块结构，动作名变更可能导致直载无法就绪。

**复测** 两种模式下交替打开 PNG、WAV、MP4、TXT 和 DOCX。核对媒体留在文件管理内，文档进入对应编辑器。

### document-open

**文本编辑器空白或 Office 文档打不开**

[files.js · 92](src-tauri/bridge/files.js#L92) · [files.js · 117](src-tauri/bridge/files.js#L117) · [main.rs · 429](src-tauri/src/main.rs#L429) · [main.rs · 563](src-tauri/src/main.rs#L563)

- **文本** 接收 `editorFile` 消息。Rust 打开同源 TextEditor，等编辑器自身发出 `READY` 后，再发一次包含文件路径的消息，避免监听器尚未注册。
- **Office** 捕获同源 `/OnlyOffice/editor` 的 `window.open`。兼容微前端可能绕过脚本包装，Rust 的 `on_new_window` 也处理此入口。重建 URL 时编码 `fileName`，并设置 `type=desktop`。
- **窗口与安装** 要求文件路径以 `/` 开头且不含空字符，编辑器为同源原生应用。文档窗口按设备、编辑器和路径区分。固件请求安装 TextEditor 或 OnlyOffice 时转到应用中心。

**复测** 用名称含中文、空格、`#` 或 `&` 的 TXT 和 DOCX 检查实际内容。重复打开同一文件应聚焦原窗口，不同文件应能区分。兼容模式也要检查，测试后无需保存。

### preview-bounds

**预览左上角图标或右上角按钮被裁切**

[files.js · 33](src-tauri/bridge/files.js#L33) · [files.js · 42](src-tauri/bridge/files.js#L42)

播放器按 TOS 桌面计算弹窗坐标，原生窗口变小后可能越界。对 `.review-container > .popup-wrap > .popup` 限制最大宽高为视口大小，清除最小尺寸、外边距和动画。

`fit()` 按原始 `offsetLeft/Top` 和实际宽高计算越界量，用 `--tos-preview-offset` 与 CSS `translate` 平移。保留固件坐标作为下次测量基准。监听弹窗替换、内联样式变化及窗口缩放，兼容模式同时观察微前端内部节点。

**复测** 打开 WAV 或 MP4，拖动预览、缩小窗口、最大化再还原，关闭后重开。左侧图标和文件名、右侧最大化和关闭按钮都应可见且可操作。

### preview-title

**“视频.mp4”首字比后文亮**

[files.js · 28](src-tauri/bridge/files.js#L28)

参考环境中，固件预览标题使用半透明粗体，深色主题下白色不透明度为 65%。macOS WebKit 绘制时，“视”比“频.mp4”亮。客户端只覆盖预览标题的文件名文字，优先使用 TOS 主题的不透明标题色。

```css
.review-container > .popup-wrap > .popup > .popup-header .popup-title > span {
  color: var(--dialog-title-color, var(--common-font-level1, CanvasText));
}
```

**复测** 在同一窗口、同一深色主题下打开“视频.mp4”，临时禁用和启用这条规则，对比首字、其余汉字及扩展名。再检查浅色主题和音频标题。此规则不影响系统标题栏、文件图标或视频内容。

## 全局搜索

### search-ready

**搜索外框出现，结果区却没有加载**

[search.js · 74](src-tauri/bridge/search.js#L74)

搜索根组件先发 `READY`，异步结果视图另发 `CONNECTED`。直载分别记录两种信号，都收到后才通知 Rust 就绪。缺少任一信号仍受 [builtin-loader](#builtin-loader) 的 20 秒超时保护。

**复测** 在本地分别模拟只有一个信号、两个信号和入口返回 HTTP 503。前者和错误页应回退，两个信号都到达时应留在直载页面，并能搜索和双击结果。

### search-navigation

**双击结果无响应或只打开首页**

[search.js · 1](src-tauri/bridge/search.js#L1) · [search.js · 49](src-tauri/bridge/search.js#L49)

`searchTarget` 解析 GlobalSearch 发出的 `handleNavigate`。直载接收应用消息，原加载器监听 `datachange`。[原生端](src-tauri/src/main.rs) 再校验目标，按以下方式分发。

| 结果 | 识别与处理 |
| --- | --- |
| 应用 | 从 `app_id` 或 `id` 取 ID，按当前账户应用树打开。应用结果的 URL 不直接用作窗口地址。 |
| 系统设置 | 解析 `argument` 中的 `tos,Control,…`、`tos,Backup,…` 或 `tos,Dgconsole,…`。最多 4 段子路径，每段 1–80 个英文字母、数字、下划线或短横线。无子路径时只打开应用。 |
| 文件与文件夹 | 检查绝对路径，拒绝 `//` 开头或含空字符的路径。按 `openType` 或固件字段 `clasfy` 判断类型。系统结果中的 `app,filemanage,…` 作为文件夹处理，保留路径中的逗号。 |
| 快捷方式 | `oexe` 优先使用非纯数字的应用 ID。无 `open_path` 且有 `link_path` 时，按链接路径和图标类型处理。 |

脚本无法识别目标时，把去掉 `imageList` 的结果行暂存到当前窗口的 `sessionStorage`，切换到完整桌面。收到 `CONNECTED` 后先删除暂存项，再回放一次原事件，由固件处理。Rust 拒绝的目标不会因此绕过校验。

**复测** 双击已安装应用、SPC 或快照清单、文件和文件夹。对设置结果核对固件实际给出的路径，定位精度受该路径限制。用本地样例验证未知格式只回放一次。

### search-file

**搜索打开了旧文件或目录被播放器遮住**

[files.js · 10](src-tauri/bridge/files.js#L10) · [files.js · 148](src-tauri/bridge/files.js#L148)

文件管理的双击逻辑依赖当前目录、选中项和图片列表。搜索结果可能来自另一目录，异步检查期间用户也可能改变选中项。

`openPending` 等文件管理的 Vuex 就绪，调用已有预览的 `mediaClose()`，再分发 `fileActionModule/openSearchResult`。复用固件的 `handleOpen`，只为本次编辑器动作提供所选路径和文件映射，只为本次图片预览提供单张图片列表。全局选中项不变，搜索打开的图片也不会自动组成整组相册。

**复测** 在文件管理选中文件 A，从搜索打开另一目录的文件 B，核对内容。分别试 TXT、DOCX、PNG、WAV、MP4。保持播放器打开，再双击文件夹，确认播放器关闭且目录正确。文件管理未启动时也试一次。

## 升级与移除补丁

1. 记录设备型号、TOS 版本、系统与 WebView 版本、主题、加载路径、窗口是否已打开。需要判断问题来源时，用同一账户、同一内容对照浏览器中的原始 TOS 页面。
2. 从本页索引找到补丁名，再按源码标记定位。行号链接对应整理时的位置，代码移动后以标记为准。
3. 在本地分支一次停用一项补丁，检查同名标记是否分布在直载、固件对话框及原生窗口代码中。保留同源校验、应用权限检查和会话隔离。涉及注入脚本或 CSS 时重新构建并重开目标窗口。
4. 按该项步骤对比启用与停用的结果。跨应用跳转在目标窗口关闭和已打开时都要检查。默认与手动兼容窗口使用不同标识，跨应用请求打开或复用默认窗口。
5. 确认受支持环境中原问题不再出现、相关功能仍可用，再移除补丁和对应条目。新增或移动标记时同步更新索引、实现链接与复测方法。

在仓库根目录可列出全部标记、查找单项，以及核对文档是否缺项或多项。最后一个命令在 Bash 或 Zsh 中运行，无输出表示名称一致。

```sh
rg -n -F 'TOS-PATCH(' src-tauri
rg -n -F 'TOS-PATCH(preview-title)' src-tauri
diff -u \
  <(rg --no-filename -o 'TOS-PATCH\([^)]+\)' src-tauri | cut -d '(' -f 2 | tr -d ')' | sort -u) \
  <(sed -n 's/^### //p' PATCHES.md | sort)
```

`npm test` 覆盖应用目录和搜索目标解析。窗口布局、WebView 渲染、固件子页和跨窗口交互仍需按上文复测。
