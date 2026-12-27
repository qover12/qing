# Changelog

All notable changes to **qing** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.3.3] - 2026-12-27

### Android 移动端证书与抓包优化

- **Root 系统证书临时直装与状态区分**：清晰区分「模块生效（永久）」「系统直装（重启失效）」「系统生效（外部）」与用户证书状态；临时直装仅在本次开机生效，支持一键移除与重启后自动失效无残留，并支持一键升级为证书模块实现永久生效。
- **证书模块与临时直装安全共存**：重构系统直装挂载与模块热更新协同流程，在证书模块已启用时执行临时直装或增删模块证书互不覆盖，并增强对 Magisk、KernelSU、SukiSU 与 APatch 的安装与热更新兼容。
- **模块免重启热升级与桌面端一致检测**：支持老版本证书模块免重启原地升级关键能力脚本；同步优化桌面端连接 Android 设备时的模块证书识别，避免已激活模块证书被误判为物理直写安装。

### 问题修复

- **修复重新生成本机独立根 CA 后仍无法抓包的问题**：修复重置或重新生成本机独立根 CA 后证书安装文件名沿用旧哈希的缺陷，并在证书检测时同步核对系统信任库文件名哈希一致性，避免错名证书被误报为已生效；重装时自动清理同指纹错名残留。
- **修复状态重检时误提示外部证书的问题**：改进本次开机直装记录的会话校验机制，避免因单次检测读取不到内核启动标识而误清直装记录并降级显示为外部证书。
- **修复清理失效证书时的同名冲突与槽位断裂问题**：按文件实际内容核验受保护证书，避免清理残留旧证时误删或误拦同哈希名的有效桌面端证书，并在清理主槽位旧证时自动回填占位文件以保持系统证书链连续。

## [1.3.2] - 2026-12-24

### 断点调试与详情视图

- **断点响应快照与多视图切换**：响应断点挂起、修改、中止或超时放行时自动保留上游原始响应与未生效草稿快照，详情页支持直接切换查看最终响应、原始响应、未生效草稿及对比视图，清晰区分客户端实际收到的内容。
- **断点状态展示与历史完整归档**：列表新增更直观的断点状态与原因提示（挂起中、已修改、原样放行、超时放行、已中止等）；保存历史会话时同步完整归档断点原始响应与草稿正文，并支持大响应体磁盘缓冲。
- **结构化参数表格与表单交互优化**：优化请求/响应结构化表格的筛选、工具栏与文本模式渲染，提升详情页查看、浏览与编辑器交互体验。

### 交互修复与跨端稳定性

- **快捷键作用域保护**：为会话操作与「清空」等快捷键增加作用域校验，避免在非列表页签或历史工作台误触调试会话操作。
- **顶栏菜单与历史工作台体验修复**：修复顶栏二级菜单勾选槽左对齐问题，改进历史工作台列表展示、列宽与断点独立窗口联动表现。
- **协同唤起与冷启动防护**：在纯看包冷启动及暂停态下拦截非手动协同唤起，减少后台误连接与状态干扰。

## [1.3.1] - 2026-12-24

### 桌面端功能与文件导入

- **外部双击打开抓包文件**：支持在 Windows 与 macOS 上直接双击抓包文件或通过命令行传入文件路径启动应用；应用已在运行时自动转发至现有主窗口打开，避免多开实例。
- **新增 SAZ 与 CHLSJ 会话导入**：除原有格式外，现已支持导入 `.saz` 与 `.chlsj` 抓包会话文件（自动兼容常见导出结构并正确还原正文），方便从其他工具迁移排查记录。
- **详情页表单与视图细节优化**：大幅增强请求/响应 KV 表单的自动格式化与复制视图，支持更直观地浏览与拷贝结构化参数；同步优化图片查看器、TLS 状态提示栏、重写/镜像/网关/上游代理弹窗及通用浮层视觉细节。

### 系统代理与稳定性

- **系统代理生命周期加固**：完善桌面端系统代理的接管、状态检测与退出还原流程，显著降低异常退出或强关场景下的代理残留风险。
- **一键直接重置系统代理与端口冲突提示**：支持在设置与代理控制处直接重置系统代理；当监听端口被其他程序占用时，提供更清晰的冲突提示与排查指引。

### 跨端协同与连接体验

- **协同连接与设备发现优化**：增强桌面端与移动端协同拨号、协议识别与局域网设备发现稳定性，提升多设备联动抓包与切换时的流畅度。
- **跨设备身份识别与桌面端分组**：引入稳定的跨平台设备标识，避免重连或切换网络后出现重复设备记录；移动端协同列表支持按桌面端设备清晰分组展示与选择。

### Android 移动端体验升级

- **证书安装与校验体验重构**：升级证书管理页面，新增全流程进度遮罩弹窗与更通俗的错误原因提示，安装、校验或失败排查更一目了然。
- **协同页面、目标选择与后台服务加固**：优化协同管理页面并新增协同目标选择抽屉；持续改进 VPN 连接稳定性、网络状态监测与已安装应用扫描体验。
- **应用过滤、外观设置与导航栏打磨**：升级应用过滤与外观设置页面，进一步打磨底部液态玻璃导航栏及通用界面组件的视觉质感与交互响应。
- **统一动效体验**：引入更连贯的页面切换与弹层反馈动效，提升移动端整体操作手感。

## [1.3.0] - 2026-12-23

### 协议、代理与网络核心

- **gRPC 客户端与 Protobuf 反射/解码**：内置 gRPC 调试客户端，支持服务端反射（Server Reflection）、`.proto` Schema 管理与二进制 Protobuf 抓包报文自动解码展示。
- **REST 客户端新增 WebSocket 调试支持**：内置 REST 工作台原生支持 WebSocket 连接管理、实时消息收发、帧检视与自动重连策略。
- **Windows TUN 提权路由守卫与内嵌 `wintun`**：内嵌 `wintun` 驱动免手动下载，增强提权启动、路由表保护与异常退出自动回滚机制。
- **智能绕过本机第三方 TUN（不破坏内网与 VPN）**：新增 `tun_bypass` 公网出口直连控制，仅对公网单播流量绑定物理网卡绕过第三方代理 TUN，保留私网、回环与常见组网 VPN 路由连通性；REST 客户端同步复用该能力。
- **可配置内存 DNS 缓存**：代理核心与 REST 客户端新增正向域名解析缓存（支持 5~3600 秒自定义 TTL，默认 60 秒），在修改 Hosts、网络切换或菜单一键清空时自动失效。
- **SSL 自动绕行独立管理窗口**：新增 `/ssl-autobypass` 管理界面及菜单/设置/快捷键统一入口，支持握手失败域名自动临时直通（重启清空）并一键转为永久绕行策略。

### 桌面端功能与原生体验

- **独立「会话对比（Diff）」窗口**：全新 `/diff` 对比窗口，支持总览 / 请求头 / 请求体 / 响应头 / 响应体 5 维度页签与差异计数角标、并排/统一视图、设为基准对比、同接口快速对比，以及二进制正文体积/SHA-256 摘要与前 4 KB 十六进制对比。
- **多级规则文件夹与全站实时拖拽排序**：重写/网关等规则全面支持任意深度嵌套文件夹分组、子树级联启停/删改与级联菜单（同步适配 macOS 原生菜单）；新增共享 Pointer Events 实时拖拽排序引擎，带来实体浮起、FLIP 滑让与边缘自动滚动手感。
- **macOS 原生体验全面升级**：将自定义菜单迁移至 macOS 原生系统菜单栏并接入 5 语种国际化；统一 macOS 快捷键符号（`⌘/⌥/⇧/⌃`）与原生字体排版；首次启动自动配置原生保存弹窗默认展开态（保留用户后续手动折叠偏好）。
- **跨平台窗口尺寸与交互增强**：统一 Windows / macOS 各主子窗口最小尺寸与几何适配；新增标签页右键批量关闭（关闭其他/左侧/右侧/全部）、全站 `Ctrl+A` 作用域全选、会话详情状态提示条（截断/落盘失败/改写未生效等），以及网关应用绕行多规则追加选择。

### AI 助手与调试工具

- **多对话并发与本地项目工作区侧边栏**：AI 助手升级左侧对话与项目分组侧边栏，支持绑定本地项目目录、多对话并发运行、历史对话搜索，以及从实时/历史批次多选会话快照作为上下文。
- **技能（Skills）管理与 `/` 触发、`@` 文件引用**：新增 AI 技能管理页，支持工作区 / 用户目录 / 兼容目录 / 内置多级优先级覆盖；输入框支持 `/` 单轮激活技能与 `@` 检索引用工作区文件。
- **交互式提问卡片与多模态开关**：支持 AI 发起结构化交互式提问卡片（单选/多选/推荐项/自定义输入）；接入点模型配置新增图片（Vision）支持度切换（自动检测 / 强制支持 / 强制不支持）。
- **纯 Go 内置解码与增强分析工具**：新增免审批、零外部进程的纯 Go 数据解码工具（Base64 / JWT / 时间戳 / 压缩流毫秒级解析），并扩展 Protobuf/流式报文读取与全量搜索工具。

### Android 移动端

- **液态玻璃导航栏与设置页优化**：升级移动端底部导航栏视觉与交互体验，完善设置页与相关组件回归测试。
- **TUN 桥接稳定性与原生诊断加固**：为包名反查增加并发上限与超时兜底，防止高并发或系统 Binder 瞬时阻塞拖慢 TCP SYN-ACK 握手；异常诊断日志改为限流直写原生 Android `logcat`。

### 跨端应用内更新与多语言体系

- **跨端应用内直接下载与多源镜像清单**：桌面端与 Android 端新增应用内直接下载更新包并支持失败自动回退镜像源；发布流水线自动生成 `latest.json` 版本清单并同步镜像分发节点。
- **5 语种国际化全量同步**：全面补齐新增模块在 **简体中文、繁體中文、English、日本語、한국어** 下的词典条目、引用扫描与多端生成产物。

### 体验与性能优化

- **桌面端独立子窗「常驻秒开」加固**：优化隐藏 WebView 空壳预热池（预注入 45 项通用绑定、显窗前直撤启动遮罩、服务端直出 SSR i18n 版本哈希命中强缓存），显著降低首次打开子窗延迟。
- **TLS 叶子证书私钥预生成池**：新增懒启动、零空转的后台 RSA-2048 叶子私钥预生成池，显著加快首次 HTTPS 建连签发速度。
- **内嵌前端压缩与系统调用静默化**：支持内嵌前端资源 Gzip 压缩；Windows 拉起控制台子进程统一启用 `CREATE_NO_WINDOW` 避免黑框闪烁；WinHTTP 系统代理异步调用串行化并增加优雅退出等待，防止退出竞态覆盖。

### 问题修复

- **HTTP/1.0 普通响应截断修复**：修复 `dechunkReader` 遇到非 chunked 响应语法回退时误置 `done=true` 导致标准 HTTP/1.0 无 `Content-Length` 响应被静默截断为首行的问题。
- **更新下载响应头超时回退修复**：修复应用内更新下载单源响应头超时误触发 `context.Canceled` 被判定为用户取消、导致中断后续镜像源自动回退的问题。
- **REST WebSocket 自动重连上限修复**：修复 REST WebSocket 客户端在重连持续失败时漏检 `ReconnectMaxAttempts` 导致无限重连、以及重连成功后未重置重连计数的问题。
- **cURL 长参数导出表单修复**：修复 REST 客户端以长参数导出 `x-www-form-urlencoded` 表单时误用 `--data-urlencode` 导致双重编码与多字段损坏的问题。
- **多端测试与门禁修复**：修复英文 CI 环境断言、macOS 快捷键/Protobuf/i18n/主题 E2E 定位器与断言，并移除发布流程对官网 Pages 的自动触发。

## [1.2.0] - 2026-12-20

### 新增功能

- **全端多语言国际化支持**：建立 `i18n/` 单一真源并支持 **简体中文、繁體中文、English、日本語、한국어** 及「跟随系统」自动切换；覆盖 Go 核心接口与错误文案、桌面 Web 界面、渐进式 Svelte 前端、Windows / macOS 原生菜单与子窗标题，以及 Android Flutter 与原生界面，支持运行时无缝切换。
- **网关支持按应用程序（进程名 / 包名）匹配**：代理核心与桌面/移动端网关新增 `app` 规则类型，在 L4（CONNECT / 明文 / SOCKS）与 L7 阶段均支持按本机进程名或手机包名执行绕行、屏蔽、挂起或仅允许，内置大小写忽略、`*` / `?` 通配符及 `.exe` 后缀双向容错。
- **iOS `.mobileconfig` 描述文件与移动端证书引导页升级**：新增按根 CA 指纹确定性生成的 Apple `.mobileconfig` 配置描述文件导出（避免重复下载堆叠）；升级 `/cert` 手机扫码引导页，支持多语言、按 iOS 版本自动适配安装步骤、展示根证书 SHA-256 指纹及常见问题排查说明。
- **桌面端快捷操作栏自定义与统一快捷键体系**：新增主窗口右上角快捷操作栏排序、显隐与实时预览，并将快捷栏与全站快捷键配置统一持久化至后端（支持跨窗口即时同步、冲突检测与动态文案联动）。
- **Android 端历史记录与存储管理升级**：重构历史记录页面，统一展示批次数、总会话数、磁盘占用、自动保留策略与存储位置；新增应用内部/外部/自定义存储目录切换与数据迁移、「所有文件访问权限」引导、左滑删除及保留星标一键清空能力。
- **项目官网与可视化演示**：新增双语静态官网（支持 GitHub Pages 自动部署）与深浅主题界面预览图 / 动态演示素材。

### 体验与性能优化

- **桌面与移动端交互细节**：优化多语言切换下的窗口标题、菜单与子窗联动刷新表现；完善 Android 端历史批次卡片元信息展示与批量操作流畅度。
- **跨平台构建与质量门禁加固**：前置预检脚本新增 5 语种词典一致性校验（`check-i18n.py`）及 Linux 桩单测齐备校验；优化 macOS 远程排障工作流的服务就绪顺序与低延迟渲染配置。

### 问题修复

- **重写规则编辑窗关闭残留**：修复重写规则编辑窗口保存关闭后偶发残留空白窗口的问题。
- **网关与存储迁移稳定性**：修复长连接场景下 L4 应用规则切换后未即时生效的问题，并补充历史存储目录迁移与跨平台多语言接口回归测试。

## [1.1.1] - 2026-12-19

### 问题修复

- **管理端口防双栈分裂与冲突自动顺延**：重构跨平台 TCP 监听封装（强制 IPv4 优先绑定并在 Windows 启用独占保护、IPv6 采用 `IPV6_V6ONLY=1` 补绑），彻底消除 Windows 与 macOS 通配监听引发的 IPv4/IPv6 双栈分裂；管理端口改为同步强绑定与回环归属自检，遇到 `9001` 被占用或回环劫持时自动顺延至空闲端口（`9001` → `9002..9010` → 随机端口）并全链路同步至界面、MCP 端点、局域网发现与 CORS/CSRF 白名单，同时消除启动无响应、黑屏及 Windows 最长 10 分钟的等待假死。
- **全协议代理与辅助端口监听加固**：统一将 MITM 主代理、SOCKS5、反向代理、AI 调试端口及独立局域网 MCP 监听接入防双栈分裂封装，避免与本机占位进程静默共存；同步修复监听启动覆盖 `APIAddr` 及局域网发现重复启停的状态竞态问题。
- **macOS 桌面端稳定性修复**：补齐原生应用图标提取的主线程派发与自动释放池管理、窗口操作按存活句柄实时解析及外部系统命令超时控制，消除跨线程闪退、关窗拖拽异常与首启阻塞风险。

## [1.1.0] - 2026-12-19

### 新增功能

- **macOS 桌面壳原生适配**：新增 Cocoa `purego` 原生菜单与标题栏手势适配，完善原生应用图标、进程解析及 `.app` 打包脚本。
- **全协议捕获与历史回读增强**：补齐 Plain Tunnel 响应体捕获、SSE 实时流解析与 UDP 小包预览，支持历史批次中 SSE / TCP / DNS / CBOR 明细回读。
- **桌面端规则编辑与 AI / 设置体验升级**：新增断点表单 JSON 格式化编辑弹窗；升级重写规则与修改助手（支持原生表单 / 内嵌 JSON、列对齐与路径配色）；重构设置与 AI 设置为双栏及二级菜单布局并整合「关于」页，同步增强 AI 任务与卡片能力。
- **Android 端全面对齐桌面端**：新增自动高亮、SSL 代理、上游代理、流量对比（Diff）、代码生成、WebSocket / SSE 详情视图与统一 UI 组件，全面升级抓包列表、详情、断点、重发器、网关、历史与限速页面。
- **Android 端 MCP 服务、二级设置与检查更新**：新增移动端 MCP 管理页与独立局域网 MCP 监听器（私有网段隔离），支持通过 Android Keystore（AES-256-GCM）硬件级加密存储令牌；将设置页拆分为外观、抓包、网络、系统权限与引擎诊断模块，并新增独立「关于」与应用内检查更新流程（支持 Markdown 更新说明与按 ABI 推荐 APK）。

### 体验与性能优化

- **桌面端渲染与列表交互**：优化子窗缓存池与重绘表现，统一列表筛选态可见选中保护、文件夹分组与右键操作，并优化徽章语义配色与主题变量。
- **WebSocket 对话视图防闪烁**：调整 WebSocket 对话模式柔和中性底色，并将刷新机制改为原地局部更新以消除闪烁。

### 问题修复

- **历史批次与列表滚动**：修复历史批次搜索偶发持续加载、元信息覆盖明细及虚拟列表误回顶问题。
- **非模态浮层防误关闭**：统一非模态浮层手势保护，修复局部重绘与键值对浮窗交互导致的意外关闭问题。

## [1.0.1] - 2026-12-18

### 新增功能

- **WebSocket 对话气泡模式**：WebSocket 详情页新增「列表 / 对话气泡」双视图切换并记忆偏好；发送与接收消息分列左右气泡，PING / PONG / CLOSE 控制帧居中弱化展示，支持一键隐藏心跳帧及长消息 6 行预览与展开全文。
- **「关于 qing」页内弹窗**：菜单栏「帮助 → 关于 qing」升级为居中品牌信息弹窗，展示当前版本、运行平台、运行时环境与开源协议，支持直达 GitHub 项目主页、问题反馈、一键复制环境信息及联动检查更新。
- **应用内检查更新升级**：检查更新弹窗支持规范 Markdown 更新说明渲染、自动识别当前系统与架构并推荐对应下载包，同时提供校验文件下载入口。
- **Android 端重写规则全面升级**：新增实时搜索、文件夹分组与整组启停、多选批量管理、`.config` 规则文件与桌面端互通，以及内置变量助手与修改助手。

### 体验与性能优化

- **菜单与浮层交互**：优化多级菜单悬停安全三角与滚动保活，原地刷新列表时不再闪烁或回顶；为规则父项新增启用状态点，统一菜单勾选色并提升选中行复选框对比度。
- **桌面端内存与后台开销**：Windows 独立子窗最小化后延迟挂起渲染进程并在还原时即时唤醒，显著降低后台内存与 CPU 占用；会话批量淘汰或删除后自动回收切片冗余容量。
- **日志稳定性**：对同一客户端与域名的连续 TLS 握手失败日志增加短窗节流，避免高频重试导致日志刷屏。

### 问题修复

- **WebSocket 抓包与解析**：修复实时连接列表为空时偶发持续加载、HTTP/1.1 `101` 升级响应头缺失、超过 2000 帧后增量同步异常，以及二进制帧与 Close 控制帧状态码/关闭原因解析问题。
- **浮层防误关闭**：修复程序化滚动与瞬间失焦抖动导致的下拉菜单和浮层意外关闭问题。
- **macOS 外部工具识别**：修复 macOS 从 Finder 启动时环境 `PATH` 不完整导致 `adb` 等外部工具查找失败的问题。
- **设置页版本号同步**：修正「设置 → 关于」版本号硬编码问题，改为动态读取当前运行版本。
- **Android 协同状态**：修复桌面端首次探活完成前连接状态误显示为已连通的问题。

## [1.0.0] - 2026-12-15

Initial public open-source release.

### Highlights

- **Go MITM Proxy Core (`src/core/`)**
  - Full HTTP/1.1, HTTP/2 (including RFC 8441 Extended CONNECT), WebSocket, SSE, SOCKS4/5, and QUIC-to-TCP fallback capture.
  - Automatic gzip / deflate / brotli decompression, HAR 1.2 import/export, and per-host dynamic leaf certificate issuance with automatic blind-tunnel fallback for pinned hosts.
  - Traffic intervention engine: Rewrite, Breakpoint, Gateway, Mirror (domain mapping), Python Scripting, Network Throttling (10 built-in presets + custom), and Reverse Proxy.
  - Built-in REST API client (collections, environments, dynamic variables, Cookie Jar, cURL / Postman / OpenAPI / HAR import).
  - Batch-based session history persistence, multi-criteria filtering across headers and bodies, local MCP server, and optional AI debugging assistant.
  - Coexistence detection and LAN app-metadata sync with Clash / Mihomo / CMFA.

- **Desktop Shells (Windows & macOS)**
  - `[win]` Single-executable WebView2 desktop shell (`cmd/desktop`) with multi-window orchestration, single-instance guard, native file/folder dialogs, system proxy toggle, Windows TUN capture support, and persistent app-icon caching.
  - `[mac]` Zero-CGO `purego` Wails v3 + WKWebView shell (`cmd/desktop-mac`) packaged as a standalone `.app` bundle with Login Keychain certificate integration.
  - Unified SVG icon sprite powered by **Google Material Symbols Outlined (Apache-2.0)** and system-native UI font stack.
  - Dark / light / follow-system themes, live cross-window accent colors, and 15 syntax highlighting themes.

- **Android Companion & Standalone App (`mobile/`)**
  - Flutter + Kotlin `VpnService` client powered by the shared Go core (`libqingcore.so`).
  - Supports standalone on-device capture, Quick Settings tile toggle, LAN QR pairing with desktop, and root certificate management via the `qing-cert-magisk` module (Magisk / KernelSU / APatch, Android 8–17).

- **Progressive Frontend & Quality Gates (`frontend/`, `tests/`)**
  - Vite + Svelte 5 (Runes) + TypeScript strict MPA foundation (starting with `/qr`) with custom ESLint governance rules and dual-engine Playwright E2E regression tests.
  - Cross-platform GitHub Actions CI (`crosscheck`, `macos-build`, and tag-driven `release` workflows).
