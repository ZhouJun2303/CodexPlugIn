# CodexPlugIn

当前版本：2.0.0 · Windows x64 · .NET 9 · [发布页](https://github.com/ZhouJun2303/CodexPlugIn/releases/latest)

**当前版本可检测安装、评估兼容性和恢复旧版。当前没有能通过全部原地注入条件的安装渠道。**
商店 MSIX 受系统保护。已知的目录安装也没有经过验证的应用级自动更新控制方式。两者均会拒绝新注入。此限制同样适用于强制兼容模式。

## 操作说明

1. 打开单文件 `CodexPlugIn.exe`，查看每个安装的版本、来源、校验结果、写入限制和旧副本状态。
2. 勾选「强制兼容未收录版本（评估）」可对未收录版本进行只读检查。此选项不会将未知来源、已损坏的文件或受保护的安装标为可注入。
3. 「取消注入」会恢复已记录的安装和旧版配置，清理工具创建的旧副本和已验证指向副本的入口。执行前请先保存工作。只有需要关闭运行中的 Codex 时，界面才会提示退出。
4. 供应商、加密密钥、对话绑定及旧副本用户数据会保留。恢复后正式安装仍使用原来的系统入口。

V2 不创建独立副本、插件版快捷方式、守护进程、开机任务或新的全局 Store 更新策略。删除 exe 不会自动执行恢复。旧版写入的全局策略可能仍在生效，且无法保证阻止 Codex 自行更新。只有执行恢复才会按旧快照还原。

## 已收录的原始构建

| 包版本 | 关于页版本 | 状态 |
|---|---|---|
| `26.1212.4238.0` | 26.1212.32238 | 可校验，未开放注入 |
| 26.1212.5370.0 | 26.1212.41730 | 可校验，未开放注入 |

标准检查包含应用元数据、主入口、文件大小、app.asar 和 ChatGPT.exe 的 SHA-256、归档头部哈希及内部完整性。强制兼容评估允许检查未收录的版本，单独报告归档检查结果和无法验证的项目。内置清单中的已知版本一旦哈希不匹配，强制模式也会拒绝。

旧版副本会单独列入恢复记录。即使副本运行正常，列表也不会把它当作原包已注入。恢复前会检查备份和现有文件。文件被外部替换或备份损坏时，工具会停止覆盖并保留恢复信息。旧记录中没有保存的文件属性和时间戳无法追溯。

## 运行时源码与验证范围

`inject/` 仅存放项目自编写的运行时代码。构建产物不嵌入 OpenAI 应用代码。当前运行时修改通过本地模拟测试，尚未部署到正式安装或旧副本。

- 侧栏「Codex 插件」显示所有运行中对话的合计 tok/s，悬停可看任务数和等待首批数据的数量。仅汇总已有采样的对话，全部等待时显示省略号，空闲显示短横线。HUD 显示当前对话的速度、累计平均、供应商和其他运行中的对话数量。当前速度依据最近 60 秒的输出统计，包含工具等待。
- 点击 HUD 打开快捷列表。新对话尚无 ID 时可在编辑阶段设置新对话默认供应商，首次请求绑定。对话已有 ID 时，切换和恢复默认只修改该对话。生成中禁止切换，停止后需二次确认。窗口内的对话识别信息冲突时暂停切换。
- 修改新对话默认值前，插件会为已识别且尚未绑定的历史对话保存切换前的默认值。已绑定的对话保持原供应商。没有绑定记录时无法追溯之前实际使用的供应商。
- 详细面板里的「从 CC Switch 导入」默认折叠，首次展开时只读加载，可手动刷新。支持 Responses API Key 供应商和重复配置合并。新写入的密钥仅使用 Electron safeStorage 或 Windows DPAPI。加密失败会拒绝保存。不同 CODEX_HOME 使用独立数据目录。
- 本地网关使用动态回环端口，网关和供应商存储就绪后才应用运行期配置。运行时会校验备份和接管段，保留项目、通知和 MCP 等配置更新。顶层供应商或接管段发生冲突时停止覆盖。同一配置目录不应同时交给多个实例管理。
- 状态、恢复记录及备份保存在 `%LOCALAPPDATA%\CodexPlugIn`。旧版无哈希的配置仅在外部内容可以安全核对时恢复。

## 命令行

~~~powershell
CodexPlugIn.exe --status --json
CodexPlugIn.exe --status --force-compat --json
CodexPlugIn.exe --status --install-dir <目录>
CodexPlugIn.exe --inject [--id <安装ID>] [--force-compat]
CodexPlugIn.exe --restore [--restart]
CodexPlugIn.exe --self-test
~~~

不再支持旧参数 `--launch` 和 `--no-policy`。只读状态查询会报告安装的可操作性。注入条件不满足时，命令返回非零退出码，不关闭应用。恢复会处理全部旧记录。重启选项默认关闭。

## 构建与测试

~~~powershell
dotnet build src\CodexPlugIn.App\CodexPlugIn.App.csproj -c Release -r win-x64
node scripts\check-versions.mjs
node tests\runtime.test.js
node tests\update.test.js
dotnet src\CodexPlugIn.App\bin\Release\net9.0-windows\win-x64\CodexPlugIn.dll --self-test
dotnet publish src\CodexPlugIn.App\CodexPlugIn.App.csproj -c Release -r win-x64 --self-contained true -o publish\v2
~~~

测试使用临时文件、模拟窗口和本地 HTTP 服务。真实安装仅执行只读检测。上述自测不验证系统重启、外部工具实际唤起或更新锁定。

## 修改器自身更新与 GitHub 分发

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
  1. 双击仓库根目录的 `publish.bat` 打开交互菜单（也可直接传参：`publish.bat build` / `test` / `prepare` / `release -Version 2.0.1 -Notes "更新说明" -Yes`）；
  2. 菜单 1–3 分别用于：仅构建 `publish\CodexPlugIn.exe`、运行全部测试与自检、生成发布产物（测试 + 自包含单文件 exe + `latest.json` + `SHA256SUMS.txt` + `release-notes.md`，不提交不推送）；
  3. 菜单 4「发布新版本到 GitHub」会：选择版本升级（patch / minor / major / 自定义，必须大于当前版本）→ 写入 `CodexPlugIn.App.csproj` 的 `<Version>` 与 `README.md` 的「当前版本」→ 运行版本检查、构建、运行时/更新测试与修改器自检 → `dotnet publish` → `scripts/write-latest.mjs` 计算 SHA-256/size 并生成 `latest.json`、`SHA256SUMS.txt` 与发布说明 → 提交版本号并打 tag `v<版本>` → 更新并推送 `release` 分支的 `latest.json` → 推送提交与 tag → `gh release create` 上传 `CodexPlugIn.exe`、`latest.json`、`SHA256SUMS.txt`；
  4. 发布前需要：工作区干净、已安装 [GitHub CLI](https://cli.github.com/) 并执行 `gh auth login`；脚本默认从 git 提交记录生成更新说明，也可在菜单中手动填写；
  5. 用户端下次检查更新即可看到新版本。仓库地址若不是 `ZhouJun2303/CodexPlugIn`，修改 `Core/ToolInfo.cs` 中的 `RepoOwner` / `RepoName` 即可。
- **云端发布（可选，`.github/workflows/release.yml`）**：该工作流改为仅手动触发（`workflow_dispatch`，填入已有 tag），避免与本地 `publish.bat` 发布重复；流程同样是测试 → 发布 exe → 生成清单 → 更新 `release` 分支 → 创建/更新 GitHub Release。先在本地提交并推送 tag，再在 Actions 页面手动运行并填入该 tag 即可。
- 如需把发布版 exe 放到其它位置，注意自动替换依赖运行中的文件名是 `CodexPlugIn.exe`。
