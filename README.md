# CodexPlugIn

针对 **Windows 版 OpenAI Codex 桌面端（Microsoft Store MSIX）** 的源码级插件修改器：一个独立的 `CodexPlugIn.exe`，一键把插件运行时写入 Codex 自己的 `app.asar`，此后每次通过「Codex 插件版」启动都自动生效；一键恢复清理副本、快捷方式、系统策略与配置。

> 本仓库不包含、不修改任何 OpenAI 官方代码的再分发：仓库顶层 `inject/` 只存放本项目自己编写的注入文件；修改器在注入时读取用户本机已校验的原始 `app.asar` 与 `ChatGPT.exe`，在内存中构建补丁副本，不把官方源码提交到仓库。

> **WindowsApps 信任标签说明**：Microsoft Store 安装包位于 `C:\Program Files\WindowsApps\...`，系统用进程信任标签（`SYSTEM_PROCESS_TRUST_LABEL_ACE`，SID `S-1-19-512-4096`）保护，即使管理员取得所有权与完全控制 ACL，仍禁止写入文件内容（`WriteData`）或在目录中新建/重命名文件（`AddFile`）。因此对商店安装采用**独立副本注入**：在 `%LOCALAPPDATA%\CodexPlugIn\app\<安装ID>\app` 完整复制应用目录——`ChatGPT.exe` 与 `resources\app.asar` 写入修补版本，其余全部为真实文件副本（实测 Electron/Chrome 无法从符号链接加载 `app.asar`/`webview.asar` 与部分加载文件；全部真实复制后，即使商店更新或清理旧版包，插件版仍可独立运行）；原商店安装一个字节都不改。非 WindowsApps 的独立安装仍使用原地补丁模式（含备份与 ACL 还原）。

当前版本：1.0.0 · 发布页：<https://github.com/ZhouJun2303/CodexPlugIn/releases/latest>

## 支持的版本

| Codex 包版本 | 关于页版本 | 状态 |
| --- | --- | --- |
| `26.1212.4238.0`（`OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0`） | `26.1212.32238`（2026-12-15，OWL / Electron / Chrome 159） | 支持 |
| `26.1212.5370.0`（`OpenAI.Codex_26.1212.5370.0_x64__2p2nqsd0c76g0`） | `26.1212.41730`（2026-12-16，商店自动更新版本） | 支持 |

注入前会同时校验 **MSIX 版本号 + `app.asar` 原始 SHA-256 + `ChatGPT.exe` 原始 SHA-256 + asar 头部哈希**，任何一项不匹配都会拒绝操作并说明原因（不会把新版 Codex 改坏）。其它版本的 Codex 需要等修改器更新支持清单。

## 功能

- **每对话不同的 URL + API Key**：面板中选择某个供应商 → 二次确认 → 该对话之后的请求全部经本地网关改写到对应上游；范围仅 API Key 类供应商，官方 ChatGPT 登录的配置原样经网关透传。
- **N 个对话同时进行**：每个对话（thread）独立绑定供应商；网关并发流式转发（SSE 不缓冲）；某对话生成中时不允许切换，停止后可切换（带二次确认弹窗），切换互不影响其他正在生成的对话。
- **新对话供应商**可在首条消息发送前通过悬浮条或详细面板选择。确认后会保存为默认供应商，未单独绑定的对话也会跟随默认设置。切换已有对话的供应商时会同时更新默认值。「恢复默认」解除当前对话的单独绑定。
- **Token 输出速度**：
  - 左侧栏 **Plugins 下方**新增「Codex 插件」入口，右侧内嵌当前对话速度徽标（`xx.x tok/s` / `N 个生成中`）；点击入口打开**详细面板**；
  - 对话区悬浮 HUD（可拖动、可开关）：显示**当前速度**（60 秒滚动）与**总平均速度**（本次会话累计输出 / 累计耗时，含工具等待）、输出 token 数、供应商名，以及其他正在生成的对话数量；
  - **点击 HUD** 打开供应商列表，蓝色对勾标记当前选择。新对话页面的悬浮条直接显示默认供应商名。点击「详细面板」可查看速度统计和正在生成的对话。
  - 算法取自 rollout 日志按批上报分摊，包含工具等待时间。
- **供应商管理**：手动添加/编辑/删除、可配置来自 `config.toml` 的已有 `[model_providers.*]`；API Key 使用 Electron `safeStorage`（Windows DPAPI）加密落盘；若当前 Electron 构建缺失 `safeStorage` 绑定（如 Codex 159 构建会抛 `No such binding was linked: electron_browser_safe_storage`），自动回退到系统 DPAPI（`ProtectedData`，`dpapi:` 前缀）加密保存，不会阻塞面板初始化与 CC Switch 导入。
- **从 CC Switch 导入**时，插件只读访问 `~/.cc-switch/cc-switch.db` 中的 Codex 供应商。启动和刷新列表时，服务地址、API Key、请求头及查询参数一致的原配置与 CC Switch 项会自动合并显示，沿用 CC Switch 名称，保留原有绑定。新供应商和有更新的项可勾选导入。官方登录项与非 `responses` 协议项会标注不可导入原因。
- **多安装自动识别**：见下文。
- **屏蔽 Codex 更新**：Windows Store 自动更新策略 + Codex 内部更新检查代码（`windows-updater.node` 与 CDN 清单请求）一并屏蔽，防止 Codex 自动更新导致注入失效。
- **图形界面 + 自动更新**：双击默认打开 WPF 图形界面（列表勾选、一键注入/恢复、检查更新面板、下载进度、SHA-256 校验、自动替换重启）；支持从 GitHub Releases 检查并安装新版本，也提供 CLI。

## 多安装与路径自动识别

修改器不写死安装路径，按以下顺序自动检测本机所有 `OpenAI.Codex` 安装：

1. `Get-AppxPackage -Name OpenAI.Codex`（当前用户）与 `Get-AppxPackage -AllUsers`（管理员），精确过滤包名 `OpenAI.Codex`（不会误选 `OpenAI.CodexPrimaryRuntime.*` 依赖包）；
2. 回退/补充扫描：`%ProgramFiles%\WindowsApps\OpenAI.Codex_*` 目录（排除 `PrimaryRuntime`）；
3. 常见独立/便携安装目录（`%LOCALAPPDATA%\Programs\Codex`、`%LOCALAPPDATA%\OpenAI\Codex`、`%ProgramFiles%\OpenAI\Codex` 等，仅当存在 `app.asar + webview.asar + ChatGPT.exe` 布局时纳入）。

每个检测到的安装都会显示：来源、版本、是否当前用户注册、路径、状态（可注入 / 已注入 / 版本不支持 / 构建不匹配 / 状态异常 / 不可用）与原因，并带有勾选框：

- **可注入**：版本与文件哈希同时匹配支持清单；
- **已注入**：当前文件等于本工具的注入版本且 `patch-state.json` 有记录；
- 版本不符或哈希不符的安装会被明确列在界面/CLI 输出中并跳过，不影响其它受支持安装的注入；
- 一键注入会处理所有勾选的受支持安装；原地模式按安装独立备份（`backup\<安装ID>\`），副本模式在 `app\<安装ID>\app\` 创建镜像，均记录在 `patch-state.json`；一键恢复会全部还原/清理；
- 商店/MSIX 安装（位于 `WindowsApps`）会自动走**独立副本模式**并创建桌面与开始菜单 `Codex 插件版.lnk` 快捷方式；启动副本时会复制一份商店版界面配置到 `%LOCALAPPDATA%\CodexPlugIn\profile`（保留登录态与界面设置，跳过缓存）；原商店版 Codex 与「Codex 插件版」可并存；
- 旧版本安装目录在系统更新后已不存在时，恢复会自动跳过该目录的还原，但仍还原策略与残留配置。
- 测试/便携副本可用 `--install-dir <目录>`（可重复）仅针对指定目录操作。

## 更新屏蔽

分两层，均由注入写入的运行时在代码层面生效，不依赖 Codex 是否遵守策略：

1. **系统策略**：注入时写入 `HKLM\SOFTWARE\Policies\Microsoft\WindowsStore`，值 `AutoDownload = 2 (DWORD)`，Microsoft Store 停止自动更新应用；恢复时按注入前记录的原值还原（原本不存在则删除该值；原本已存在则恢复原值/类型）。
2. **Codex 内部更新检查**（`inject/update-block.js`，随插件运行时写入 `.codex-plugin/`，`bootstrap.js` 启动即安装钩子）：
   - 通过 `process.dlopen` 钩子包装 `resources\native\windows-updater.node` 导出：`discoverStoreUpdates` / `trySilentDownloadStoreUpdates` / `trySilentDownloadAndInstallStoreUpdates` / `requestDownloadAndInstallStoreUpdates` / `stagePackage` 一律返回“无更新”；`isStoreUpdateBlockedByPolicy` 返回 `false`，使 Codex 将 Store 的 `store-no-offer` 视为最终结果，不再回退到 CDN 清单；
   - 保留 `getCurrentPackageFamily`、`getPackageLocalCachePath`、`readPackageMetadata`、部署与主运行时依赖等非更新接口不变；
   - 包装 `electron.net.fetch`（含 `require("electron")` 惰性加载路径），拒绝访问 `updates.oaistatic.com` 以及 `*.oaistatic.com` 下的 `appcast` / `windows-update` / `windows-release` / `codex-app*.json` 等更新清单与安装包 URL。
- **副作用**：本机所有 Microsoft Store 应用暂停自动更新，直到执行「一键恢复」。
- **重要说明（原商店版仍可能自更新）**：实测直接启动原商店版 Codex 时，它仍会通过 Store API（`DownloadAndInstallStorePackagesOperation`）下载并暂存新版（如 `26.1212.5370.0`），`AutoDownload=2` 策略无法阻止应用自身发起的商店更新；插件内部更新屏蔽只对「Codex 插件版」独立副本生效（副本没有包身份，JS 更新器不可用，原生更新导出与 CDN 请求均被钩子拦截）。因此请只通过「Codex 插件版」快捷方式启动；如果原商店版被启动并更新，插件版副本已完整独立复制，仍可继续使用；更新修改器并在新版受支持后，先「一键恢复」再重新「一键注入」即可迁移到新版（注入新版成功时会自动清理旧版本插件副本）。
- 兜底：即便原商店版被更新，新版本包只会覆盖原商店安装，不会破坏插件版或使原版应用损坏；修改器会识别版本/哈希不符并提示，此前残留的 `config.toml` 叠加与 `AutoDownload` 策略可通过一键恢复清理。

## 自动更新与 GitHub 分发

参考 Gitnuro 的发布方式：

- **更新清单 `latest.json`**（仓库根目录模板；发布时由工作流生成）：
  - `appVersion`（`x.y.z`）、`appCode`、`notes`、`releaseUrl`、`downloadUrl`，以及 `downloads.windows = { url, sha256, size }`；
  - 清单地址按顺序尝试：
    1. `https://raw.githubusercontent.com/ZhouJun2303/CodexPlugIn/release/latest.json`（`release` 分支上的最新清单，Gitnuro 同款）；
    2. `https://github.com/ZhouJun2303/CodexPlugIn/releases/latest/download/latest.json`（最新 Release 资产）；
    3. GitHub API `repos/ZhouJun2303/CodexPlugIn/releases/latest`（读取 tag、更新说明、`CodexPlugIn.exe` 资产及其 `digest` SHA-256）。
- **检查策略**：主窗口启动后每天自动检查一次（结果静默，仅在有新版本时显示顶部绿色横幅「发现新版本 · 查看更新」）；点击「检查更新」会立即检查并打开更新面板（当前版本、更新说明、更新包文件名/大小、打开发布页、复制下载链接、跳过这个版本、稍后、下载并安装）。跳过的版本不再自动提示（手动检查仍可见）。
- **下载与安装**：更新面板显示进度条、百分比、已下载/总大小与速度，可取消。下载完成先校验 SHA-256（不匹配立即丢弃），随后由已下载的新版 exe 以隐藏参数 `--apply-update` 等待旧进程退出 → 原子替换目标 exe → 校验哈希 → 重新启动。下载地址必须位于配置的 GitHub Release 资产前缀下且为安全的 `.exe` 文件名，拒绝任何其它来源；缺少 SHA-256 的版本只提供「打开发布页面」手动下载。
- **发布流程（本地 `publish.bat`，参考 Gitnuro）**：
  1. 双击仓库根目录的 `publish.bat` 打开交互菜单（也可直接传参：`publish.bat build` / `test` / `prepare` / `release -Version 1.0.1 -Notes "更新说明" -Yes`）；
  2. 菜单 1–3 分别用于：仅构建 `publish\CodexPlugIn.exe`、运行全部测试与自检、生成发布产物（测试 + 自包含单文件 exe + `latest.json` + `SHA256SUMS.txt` + `release-notes.md`，不提交不推送）；
  3. 菜单 4「发布新版本到 GitHub」会：选择版本升级（patch / minor / major / 自定义，必须大于当前版本）→ 写入 `CodexPlugIn.App.csproj` 的 `<Version>` 与 `README.md` 的「当前版本」→ 运行版本检查、构建、运行时/更新测试与修改器自检 → `dotnet publish` → `scripts/write-latest.mjs` 计算 SHA-256/size 并生成 `latest.json`、`SHA256SUMS.txt` 与发布说明 → 提交版本号并打 tag `v<版本>` → 更新并推送 `release` 分支的 `latest.json` → 推送提交与 tag → `gh release create` 上传 `CodexPlugIn.exe`、`latest.json`、`SHA256SUMS.txt`；
  4. 发布前需要：工作区干净、已安装 [GitHub CLI](https://cli.github.com/) 并执行 `gh auth login`；脚本默认从 git 提交记录生成更新说明，也可在菜单中手动填写；
  5. 用户端下次检查更新即可看到新版本。仓库地址若不是 `ZhouJun2303/CodexPlugIn`，修改 `Core/ToolInfo.cs` 中的 `RepoOwner` / `RepoName` 即可。
- **云端发布（可选，`.github/workflows/release.yml`）**：该工作流改为仅手动触发（`workflow_dispatch`，填入已有 tag），避免与本地 `publish.bat` 发布重复；流程同样是测试 → 发布 exe → 生成清单 → 更新 `release` 分支 → 创建/更新 GitHub Release。先在本地提交并推送 tag，再在 Actions 页面手动运行并填入该 tag 即可。
- 如需把发布版 exe 放到其它位置，注意自动替换依赖运行中的文件名是 `CodexPlugIn.exe`。

## 原理

1. **修改器（`CodexPlugIn.exe`）**：.NET 9 WPF，自包含单文件，`asInvoker` 启动；图形界面以及 `--inject` / `--restore` 会通过 UAC 自动提权（`ShellExecute runas`），`--status` / `--launch` 等只读或启动命令保持普通权限。只负责定位、校验、构建、镜像/改写、还原，不常驻、不实现业务逻辑。
2. **注入内容**（全部源文件位于仓库 `inject/`，编译时嵌入 exe）：
   - 在 `app.asar` 内新增 `.codex-plugin/` 目录（`bootstrap.js`、`plugin.js`、`update-block.js`、网关/路由/配置叠加/供应商存储/CC Switch 读取/速度计/UI 注入/`ui.js`/`ui.css` 等）；
   - 在 `.vite/build/early-bootstrap.js` 顶部前置一行钩子：`try{require("../../.codex-plugin/bootstrap.js");}catch(e){...}`；
   - 重新计算被修改文件与新增文件的 Electron `integrity`（整文件 SHA-256 + 4MiB 分块 SHA-256），保留原有目录结构、去重偏移、空文件与 unpacked 条目；
   - Electron 的 ASAR 完整性 fuse 处于开启状态，因此同步更新 `ChatGPT.exe` 资源 `Integrity/ElectronAsar` 中 `resources\app.asar` 的头部哈希（64 位十六进制原地等长替换，exe 体积不变）；
   - **WindowsApps/MSIX 安装（副本模式）**：在 `%LOCALAPPDATA%\CodexPlugIn\app\<安装ID>\app` 建立**完整独立副本**——`ChatGPT.exe` 与 `resources\app.asar` 为修补版本，其余全部文件（含 `resources\webview.asar`、`locales`、`resources\native`、`resources\app.asar.unpacked`、`resources\cua_node` 等）均真实复制，不含任何符号链接/联接，因此原商店包被更新清理后副本依然完整可用；复制商店版界面配置到 `profile\`；创建 `Codex 插件版.lnk` 快捷方式（桌面与开始菜单），参数 `--launch --id "<安装ID>"`；`--launch` 以普通权限设置 `CODEX_PLUGIN_COPY=1`、`CODEX_ELECTRON_USER_DATA_PATH=<profile>` 与 `--user-data-dir=<profile>` 启动副本 `ChatGPT.exe`；原商店安装完全不变；
   - **非 WindowsApps 独立安装（原地模式）**：写入时临时取得文件所有权与写权限，写入完成后**恢复原始 owner 与 DACL SDDL**（`patch-state.json` 中保存原始 SDDL），并向 `backup\` 备份原始文件。
3. **运行时（跑在 Codex 的 Electron 主进程内）**：
   - 启动时先安装更新屏蔽钩子（`update-block.js`）；
   - 启动时同步把 `~/.codex/config.toml` 临时叠加为 `model_provider = "codex_plugin"`，指向 `http://127.0.0.1:57325/<随机 token>`（`wire_api = "responses"`）；保留原配置备份 `original-config.toml`，退出时（`will-quit` / `process.exit`）还原原文；外部修改 `config.toml` 时自动重新叠加；
   - 本地网关只监听 `127.0.0.1:57325`，路径必须带随机 token；按请求头 `x-codex-turn-metadata`（优先）→ `session_id` → `x-codex-thread-id` 提取对话 ID，查 `bindings.json` 得到供应商，未绑定则用默认供应商；API Key 型改写 `Authorization: Bearer <key>`、移除 `chatgpt-account-id`、附加供应商的 `http_headers`/`query_params`；原配置/官方配置原样透传凭据；双向流式转发不缓冲 SSE；
   - 通过 `webContents.executeJavaScript` 向所有页面窗口注入 `ui.js`（绕过页面 CSP），每 500ms 推送状态并取回面板动作；不需要调试端口，没有额外守护进程/托盘/自启；
   - `CodexMulti` 多开实例（带 `--user-data-dir` 且非本工具副本启动，或非默认 `CODEX_HOME`）会自动跳过插件逻辑，不影响其使用。
4. **恢复**：
   - 副本模式：删除 `patch-state.json` 记录的快捷方式与 `app\<安装ID>` 独立副本（删除时不跟随联接/符号链接，不会触碰原商店安装）；保留 `profile\`、`providers.json`/`bindings.json` 供下次使用；
   - 原地模式：校验备份哈希 → 写回原始 `app.asar` 与 `ChatGPT.exe` → 还原 ACL/所有者；
   - 两种模式都会还原 `AutoDownload` 策略 → 清理残留的 `config.toml` 叠加 → 删除 `patch-state.json` 与备份。

## 使用

### 图形界面

双击 `CodexPlugIn.exe`（会请求管理员权限）：

1. 查看自动检测到的安装列表与状态；
2. 点击 **一键注入**（运行中的 Codex 会询问是否关闭，注入后可自动重启）；商店版会自动创建独立副本与 `Codex 插件版` 快捷方式，原商店安装不变；
3. 通过桌面/开始菜单的 **Codex 插件版** 快捷方式启动（不要从 Microsoft Store 或原快捷方式启动商店版，否则原版可能自更新）；注入后左侧栏 Plugins 下方出现「Codex 插件」入口，点击打开详细面板；对话区出现可拖动速度 HUD（点击只弹出「切换当前对话供应商」快捷弹层，可再跳转详细面板）；原商店版 Codex 仍可单独使用（无插件）；
4. 点击 **一键恢复** 可删除独立副本与快捷方式、还原策略（原地模式则还原原始文件与 ACL）。

### 命令行

```powershell
CodexPlugIn.exe --inject [--restart] [--force-close] [--id <安装ID>] [--no-policy]
CodexPlugIn.exe --restore [--restart] [--force-close]
CodexPlugIn.exe --launch [--id <安装ID>]
CodexPlugIn.exe --status [--json]
CodexPlugIn.exe --check-update [--json]
CodexPlugIn.exe --download-update [--json]
CodexPlugIn.exe --self-test
```

- `--restart`：若 Codex 正在运行先请求其优雅退出，操作成功后重新启动；`--force-close` 允许优雅退出超时后强制结束进程。
- `--launch`：普通权限启动已注入的「Codex 插件版」副本（`Codex 插件版` 快捷方式即调用此命令）；可追加 `--id <安装ID>` 选择多个安装中的某一个。
- `--install-dir <目录>`：仅对指定安装目录操作（可重复）。
- `--no-policy`：跳过更新屏蔽策略（排障用）。
- `--check-update`：检查 GitHub 更新清单并输出结果（`--json` 供脚本使用），不下载。
- `--download-update`：检查并下载/校验最新版本更新包到 `%LOCALAPPDATA%\CodexPlugIn\updates\`（不替换当前 exe）；自动替换由界面或隐藏参数 `--apply-update --pid <pid> --target <exe> --relaunch` 完成。
- `--self-test`：内嵌资源检查、合成 ASAR 往返/补丁测试、真实安装只读内存内补丁构建与完整性校验、自动检测、策略读取与更新清单/URL 安全规则检查；不修改任何安装。可加 `--install-dir <目录>` 只对指定目录做内存内补丁校验。

## 数据目录

`%LOCALAPPDATA%\CodexPlugIn\`：

| 路径 | 说明 |
| --- | --- |
| `patch-state.json` | 注入记录：每个安装的模式（`copy`/`inplace`）、备份/副本路径、原始/补丁哈希、快捷方式、原始 ACL SDDL、策略快照 |
| `backup\<安装ID>\app.asar`、`ChatGPT.exe` | 原地模式下的原始安装文件备份（恢复时校验哈希）；副本模式无需备份 |
| `app\<安装ID>\app\` | 商店/MSIX 安装的完整独立副本应用目录（全部真实文件副本，`ChatGPT.exe` 与 `resources\app.asar` 为修补版本；约 1.7 GB） |
| `profile\` | 从商店版界面配置目录（`%LOCALAPPDATA%\Packages\<包族名>\LocalCache\Roaming\Codex\web\Codex`）复制的一份 Electron 用户数据（保留登录态与界面设置，跳过缓存类目录）；副本模式启动时作为 `userData` 目录使用 |
| `providers.json` | 供应商列表与默认供应商；API Key 为 `enc:`（Electron safeStorage）或 `dpapi:`（系统 DPAPI 回退，密钥经 stdin 传给 PowerShell `ProtectedData`，不出现在命令行） |
| `bindings.json` | 对话 ID → 供应商 ID 绑定 |
| `settings.json` | HUD 可见性、侧栏速度徽标开关 |
| `original-config.toml`、`overlay-state.json` | 运行期 `config.toml` 叠加前的原文备份与状态 |
| `logs\modifier.log`、`logs\runtime.log` | 修改器日志与 Codex 内运行时日志（各 2MB 轮转） |
| `update-state.json` | 上次自动检查时间与「跳过这个版本」记录 |
| `updates\CodexPlugIn-<版本>.exe` | 已下载并校验通过的待安装更新包 |
| `dev\`（可选） | 开发覆盖目录：若存在 `dev\plugin.js`，`bootstrap.js` 优先加载它（改 UI 后重启 Codex 即可，无需重新注入；发布使用时请删除该目录） |

## 构建与测试

需要 .NET 9 SDK（Windows）、Node.js（仅测试/开发工具）与 GitHub CLI（仅发布用）。

```powershell
# 图形化发布菜单（交互）
.\publish.bat

# 或非交互：
.\publish.bat build     # 仅构建 publish\CodexPlugIn.exe
.\publish.bat test      # 版本检查 + 构建 + 全部测试 + 自检
.\publish.bat prepare   # 测试 + 构建 + 生成 latest.json / SHA256SUMS / release-notes（不提交不推送）
.\publish.bat release -Version 1.0.1 -Notes "更新说明" -Yes

# 手动构建自包含单文件 exe → publish\CodexPlugIn.exe
dotnet publish src\CodexPlugIn.App\CodexPlugIn.App.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -o publish

# 运行时 JS 单元测试（模拟上游、并发网关、路由、速度计、TOML 等）
node tests\runtime.test.js

# 更新功能集成测试（本地模拟 Release 服务器：检查、下载校验、坏哈希拒绝、替换 helper）
node tests\update.test.js

# 修改器自检（内嵌资源 / 合成与真实 asar 补丁 / 检测 / 更新规则，只读不修改安装）
dotnet src\CodexPlugIn.App\bin\Release\net9.0-windows\win-x64\CodexPlugIn.dll --self-test

# 版本一致性检查（csproj / README / latest.json；发布时可加 --tag v1.0.0）
node scripts\check-versions.mjs

# 本地生成发布清单（与 CI 相同，可先手动验证）
node scripts\write-latest.mjs --version 1.0.0 --tag v1.0.0 --exe publish\CodexPlugIn.exe --out publish\latest.json --sums publish\SHA256SUMS.txt --notes-out publish\release-notes.md

# 开发工具：查看 / 校验 asar（含 Electron integrity）
node tools\inspect-asar.js info <app.asar> --json
node tools\inspect-asar.js verify <app.asar>
```

## 目录结构

```
CodexPlugIn.sln
publish.bat                     # 本地发布入口（构建 / 测试 / 生成产物 / 发布到 GitHub）
latest.json                     # 发布更新清单模板（发布时会更新并推送到 release 分支）
.github/workflows/ci.yml        # 构建 + 三套测试 + 自检
.github/workflows/release.yml   # 手动触发：云端发布 CodexPlugIn.exe / latest.json / SHA256SUMS
scripts/check-versions.mjs      # 版本一致性检查
scripts/write-latest.mjs        # 生成 latest.json / SHA256SUMS / release notes
scripts/publish-menu.ps1        # 交互式发布菜单
scripts/publish-windows.ps1     # 构建 / 测试 / 发布流水线
inject/                         # 注入进 Codex 的全部文件（编译时嵌入 exe，注入到 asar 的 .codex-plugin/）
  bootstrap.js, plugin.js, update-block.js, gateway.js, router.js, config-overlay.js,
  provider-parse.js, provider-store.js, ccswitch.js, speed.js, toml.js, ui-inject.js, ui.js, ui.css, util.js
src/CodexPlugIn.App/
  App.xaml(.cs), MainWindow.xaml(.cs), UpdateWindow.xaml(.cs), app.manifest (asInvoker)
  Assets/app.ico                # 应用图标（窗口图标 + exe 图标，多尺寸 16–256px）
  Core/
    AsarArchive.cs        # ASAR 解析 / 重建 / 完整性哈希 / 校验
    ExeIntegrity.cs       # ChatGPT.exe Integrity/ElectronAsar 资源修补
    PatchBuilder.cs       # 钩子 + .codex-plugin 资源 → 补丁构建与校验
    PatchManifest.cs      # 支持版本清单（版本 + 哈希锁定）
    PackageLocator.cs     # 多安装自动识别与状态评估（含副本模式评估）
    CopyInjector.cs       # WindowsApps 独立副本镜像、profile 复制、快捷方式、启动与安全清理
    Elevation.cs          # UAC 自动提权（GUI/注入/恢复）
    AclHelper.cs          # owner/DACL 保存、临时授权、恢复（Win32）
    PolicyHelper.cs       # AutoDownload 策略快照/设置/还原
    Injector.cs           # 一键注入 / 一键恢复（副本模式与原地模式、备份、回滚、多安装）
    ConfigRecovery.cs     # 清理残留的 config.toml 叠加
    CodexProcesses.cs     # 检测/优雅关闭运行中的 Codex（含副本进程）
    AppActivator.cs       # 通过 AAM 重新启动 MSIX 应用 / 通过快捷方式启动副本
    UpdateService.cs      # 更新清单解析、下载校验、--apply-update 替换重启
    SelfTest.cs, Cli.cs, PatchState.cs, ToolInfo.cs, ModifierLog.cs
tests/runtime.test.js
tests/update.test.js
tools/inspect-asar.js
```

## 已知限制与排查

- **仅支持 API Key 供应商**：官方 ChatGPT 登录的配置只能作为原样透传（默认 `__original__`），不做官方账号按对话切换。
- **固定网关端口 `57325`**：只绑定 `127.0.0.1`；若被其他程序占用，面板状态会显示网关错误且请求不会发出。请单独运行「Codex 插件版」；不要同时运行原商店版与插件版（两者共享 `~/.codex/config.toml` 与固定网关端口）。
- **对话识别**：优先使用 Codex 请求头 `x-codex-turn-metadata` 中的 `thread_id`；如果某些请求不带可识别的对话 ID，会走默认供应商。
- **切换限制**：面板检测到当前对话仍在生成（rollout 日志中回合未结束）时禁用切换并提示，需等待对话停止后切换；切换必须经过二次确认弹窗。
- **未注入/已恢复**：`~/.codex/config.toml` 仅在 Codex 运行期间被改写，正常退出/恢复后与原始字节一致；若异常断电残留接管标记，运行 `--restore` 或直接再次启动 Codex 会自动用 `original-config.toml` 恢复。
- **日志**：运行时问题先看 `%LOCALAPPDATA%\CodexPlugIn\logs\runtime.log`（含网关路由行 `gateway >> POST /responses thread=<id> provider=<id> upstream=...`）；修改器问题看 `logs\modifier.log`。
- **Electron 完整性**：`ChatGPT.exe` 与 `app.asar` 必须成对修补/还原；若某次写入中断，`patch-state.json` 仍保留备份，重新执行一键恢复即可复原（状态异常时界面也会提示）。
- **商店版独立副本**：`WindowsApps` 受系统信任标签保护，无法原地替换 `app.asar`，因此商店版通过**完整独立副本**生效；请始终用「Codex 插件版」快捷方式启动插件版。副本内全部文件为真实复制，原商店包更新或旧版本目录被清理后副本仍可独立运行；要迁移到新版 Codex，先「一键恢复」再对新版「一键注入」（注入成功会自动清理旧版本插件副本）。原商店版被直接启动时仍会由 Store 自动更新，请避免用原快捷方式/商店启动它。
- **副本界面配置**：首次注入时从商店版配置目录复制一份到 `%LOCALAPPDATA%\CodexPlugIn\profile`；如果之后在商店版里重新登录或修改界面设置，副本不会自动同步（可删除该 `profile` 目录后重新注入，或手动复制）。API Key 供应商配置保存在 `providers.json`，与界面配置无关。
