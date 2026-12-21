# CodexPlugIn

当前版本：2.0.3 · Windows x64 · .NET 9 · [发布页](https://github.com/ZhouJun2303/CodexPlugIn/releases/latest)

工具支持已收录的 Codex 桌面端构建，并自动检测其他 `26.x` 构建的兼容性。目录安装可以原地修改。商店 MSIX 注入会保留商店注册，复制并校验独立目录，在当前用户的桌面和开始菜单创建「Codex」快捷方式。无需开启开发者模式或移除其他账号的安装记录。

## 操作说明

1. 打开单文件 `CodexPlugIn.exe`，按提示授予管理员权限。查看每个安装的版本、来源和校验结果。
2. 退出正在运行的 Codex，勾选目标并点击「一键注入」。工具会打开 cmd 窗口显示完整日志，备份原始 `app.asar` 和 `ChatGPT.exe`，校验后写入补丁。
3. 独立目录注入成功后，从桌面打开「Codex」或在 Windows 搜索「Codex」。需要时按系统提示将 CODEX 协议设为「Codex」。已注入的旧版可点击「修复启动入口」，无需退出 Codex。
   - 开发调试时，用新构建的工具勾选「已注入」的安装，点击「重新注入」。工具会先校验原始备份，再提示退出运行中的 Codex，自动恢复所选安装的文件并注入当前插件。进度显示在主窗口日志中。保留原始备份、启动入口和更新策略。勾选「操作成功后重启 Codex」可在完成后自动启动。
4. 「取消注入」会校验并还原原文件、启动入口和工具修改过的更新策略，并清理运行期配置。若 CC Switch 等工具在运行期间切换了顶层 `model_provider`，清理时会保留该外部选择，只移除插件接管段和网关供应商表。即使旧版本曾留下恢复记录，只要当前文件已是可校验的官方版本，工具仍会允许重新注入并更新记录。独立目录保留，可再次使用。勾选重启时优先回到当前用户已注册的商店版。旧版创建的副本仍按原恢复记录清理。
5. 标为「同主版本兼容」且显示「可注入」的构建可直接选择。勾选「只读评估范围外版本」或使用 `--force-compat` 可额外检查其他版本的归档和入口，不会放宽注入条件。

### 启动和外部工具识别

- 独立目录的目标为 `%ProgramData%\CodexPlugIn\registered\OpenAI.Codex_2p2nqsd0c76g0\app\ChatGPT.exe`。路径取自本机系统目录。桌面和开始菜单按用户的实际位置创建，支持重定向。工具同时写入当前用户的 `App Paths\Codex.exe` 和 `codex://` 处理程序，保留 PATH、终端命令及原商店入口。
- 图形界面注入或修复成功后，如果 CODEX 链接还没有指向独立目录，点击提示中的「确定」即会打开 Windows 选择框。选「Codex」，再点「始终」或「设为默认值」。「ChatGPT」是商店版。已关联时自动跳过。如果取消，可点击「设置 CODEX 默认应用」重试。系统选择框不可用时会尝试打开默认应用设置，在其中搜索 CODEX 即可。工具不会改写受系统保护的 UserChoice。
- 注入或恢复后请在 Gitnuro 的 AgentGUI 中重新检测，自动检测需要将自定义程序路径留空。它优先读取协议命令，普通打开使用系统协议，带提示词的打开可直接启动检测到的程序。只查商店安装或固定到商店的其他入口仍使用商店版。
- 如果从 Gitnuro 的 AgentGUI 打开项目时，Codex 只回到原对话，请用新版工具点击「修复启动入口」或运行 `CodexPlugIn.exe --repair-launch`。工具会更新旧版注册的 `codex://` 命令，让 Codex 在指定项目打开新对话，无需退出或重新注入。
- Windows 上的 `codex app` 在检测到商店应用后通过 `codex://` 打开目录。CC Switch 的终端启动使用原有 codex CLI。独立目录没有 MSIX 身份，登录状态、包数据和依赖商店身份的功能可能不同。
- 首次写入前备份同名快捷方式和相关注册表值。取消注入会移除工具新增的入口，恢复原值并保留外部改动。若曾在系统里选过默认应用，Windows 可能在下次打开链接时要求重新选择原应用。

### 处理“未打包版本无法替换该版本”

`0x80073CFB` 表示 Windows 拒绝同身份替换。即使当前账号已卸载，其他账号的 `Staged` 记录仍可能占用包身份。提高修订号或开启开发者模式不能消除这类冲突。需要核对时，可在管理员 PowerShell 中只读查询。

~~~powershell
Get-AppxPackage -AllUsers -Name OpenAI.Codex | Format-List PackageFullName, InstallLocation, PackageUserInformation, Status
~~~

如果旧版已移除商店注册，重新打开新版工具即可检测保留的目录。检测和注入都不会重新注册该目录。要恢复官方入口，请从 [Microsoft Store](https://apps.microsoft.com/detail/9PLM9XGG6VKS) 安装官方版本。保留应用数据和已有备份，不需要删除沙箱账号。

### 分发兼容性

- 支持目录安装、商店 MSIX、独立目录与已注册的可写包。商店版首次注入直接使用独立目录，不重新注册应用包。注入前检查该目录是否被其他账号注册。仅注入独立目录时保留系统商店更新策略。
- 支持超过 260 字符的包内路径。已保留的独立目录需要通过清单身份、应用文件哈希和归档完整性检查。
- 主界面通过 `--id` 选择目标。子进程使用当前程序自身路径，支持空格及单文件发布，cmd 使用 UTF-8 并保留退出码。
- 要求 Windows 10/11 x64 与系统自带的 Windows PowerShell。

## 已收录的原始构建

| 包版本 | 关于页版本 | 状态 |
|---|---|---|
| `26.1212.4238.0` | 26.1212.32238 | 可校验、可注入 |
| 26.1212.5370.0 | 26.1212.41730 | 可校验、可注入 |

已收录构建按清单核对应用元数据、主入口、文件大小、`app.asar` 和 `ChatGPT.exe` 的 SHA-256、归档头部哈希及内部完整性。可写注册包的修订号可能高于商店版本，工具会结合关于页版本与原文件哈希识别构建。命中已收录版本但文件不匹配时会停止。

其他 `26.x` 构建按关于页版本自动检测。有包版本时，它的前两段需与关于页版本一致。工具检查应用身份、主入口、归档完整性、原程序的 OpenAI 数字签名及程序记录的归档头部哈希。通过后会记录该构建的实际文件大小和哈希，重新注入和恢复时复核原始备份。通过检测的构建仍可能存在界面或运行接口差异。可用 `--status --json` 查看 `IsKnownBuild`、`IsCompatibleBuild`、`SelectableForInject` 和 `Reason`。

旧版副本会单独列入恢复记录。即使副本运行正常，列表也不会把它当作原包已注入。恢复前会检查备份和现有文件。文件被外部替换或备份损坏时，工具会停止覆盖并保留恢复信息。旧记录中没有保存的文件属性和时间戳无法追溯。

## 运行时源码与验证范围

`inject/` 仅存放项目自编写的运行时代码。构建产物不嵌入 OpenAI 应用代码。运行时模块通过本地模拟测试验证。

- 侧栏「Codex 插件」和悬浮卡片显示所有生成中对话的合计 tok/s。只汇总已采样的速度，全部等待时显示省略号，空闲时显示短横线。拖动卡片顶部可移动，点击重置图标可回到右下角，点击箭头可收起或展开。
- 桌面悬浮监控是单独的程序 `CodexMonitor.exe`，不是 `CodexPlugIn.exe`，也不是修改器里的 WebView2 窗口。开关在 Codex 的「插件设置 → 显示 → 显示桌面悬浮监控」，默认关闭。开启后，任务栏托盘出现图标。左键显示或隐藏卡片，右键打开菜单。提示文字跟着当前合计速度更新。Codex 最小化或隐藏时托盘和卡片都还在；Codex 进程退出后托盘图标和卡片一起退出。修改器窗口不会启动它，也不必保持打开。内置悬浮和桌面悬浮可以同时显示。
- 注入或重新注入会把 `CodexMonitor.exe` 复制到 `%LOCALAPPDATA%\CodexPlugIn\`，供 Codex 启动。卡片只读取不含凭据的快照 `monitor-snapshot.json`，看不到 API Key 或请求体。拖动卡片即可移动，标题栏重置按钮可回到右下角，位置和进度条设置保存在 `%LOCALAPPDATA%\CodexPlugIn\monitor-ui.json`。
- 桌面卡片固定使用深色背景和浅色文字，不随 Codex 明暗主题变化，显示上下文圆环、速度与首字趋势、累计用量和模型。每次展示两条，滚轮或底部箭头可翻看。点击标题栏箭头折叠，点击对话行可定位对应对话。底部「全部对话」和供应商入口在 Codex 内打开，供应商切换直接提交并提示结果。使用 DeepSeek 时也可在桌面卡片选择思考强度。
- 点击桌面卡片右上角的齿轮，可拖动调整背景不透明度（10%–100%，默认 96%）。打开「上下文进度条」后可单独调整进度条不透明度（10%–100%）和高度（2–14 px）。两处卡片共用进度条设置，背景不透明度仅影响桌面卡片。松开滑块后保存到 `monitor-ui.json`。
- 「插件设置 → 显示」中的「显示悬浮速度条」和「显示桌面悬浮监控」可同时打开。另有两个独立选项，默认都关闭。「Codex 打开时自动隐藏桌面悬浮框」在任一 Codex 主窗口可见且未最小化时隐藏桌面卡片，保留托盘。所有窗口最小化或隐藏后恢复原状态，手动隐藏的卡片保持隐藏。「Codex 打开时自动显示内置悬浮面板」在窗口可见时自动显示内置速度卡片，无需修改原有显示开关。桌面悬浮布局可选卡片或顶部横条，修改后立即生效，顶部横条支持展开、收起、横向滚动和最近完成的对话。
- 悬浮卡片置顶标记当前对话，列出所有生成中的对话。Codex 内点击对话行可定位到该对话。Codex 内点击卡片底部「全部对话」直接打开对话列表，可按标题或 ID 搜索，按页读取本机当前 CODEX_HOME 的会话和归档日志，包括压缩日志。没有标题时显示缩写 ID。点击内置卡片或列表顶部的齿轮可进入插件设置。设置页不再重复显示速度列表和图例。
- 悬浮卡片默认按完成时间倒序展示最近正常完成的两个其他对话，点击「最近完成」可收起或展开。当前对话与生成中的对话不会重复列出，已停止、失败和后台审查任务不列入最近完成。已完成的对话不计入生成数量和合计速度。在「插件设置 → 显示」中可隐藏整组或选择显示 1 至 5 个，重启后保留设置。最近完成列表仅在内存中保留，启动时从近期会话日志恢复。
- 悬浮卡片和「全部对话」在每行标题右侧显示该对话的供应商，Codex 内悬停可查看全名；每行也会显示该对话实际使用的模型和思考强度，包括最近完成列表与历史记录（从请求或会话日志的 `turn_context` 获取）。未绑定时显示当前默认供应商，待切换时保留本轮供应商。插件按会话来源识别并隐藏 Guardian review 后台审查任务，审查请求不计入对话速度或生成数量。Codex 清空历史或删除会话索引后，全部对话会在下一次索引刷新移除失效条目，当前已打开的对话仍保留当前路由和内存状态。
- 在供应商的「编辑」或「编辑模型」中设置「跟随 Codex 的模型和思考强度」。新建和从 CC Switch 导入的供应商默认开启，网关原样转发 Codex 选择的模型与思考强度。关闭后可以单独指定模型和思考强度，例如 `deepseek-flash` 和 `max`。留空的项仍跟随 Codex。重新开启会保留已填的值，直到下次关闭才会使用。
- DeepSeek 供应商（按名称、模型或地址识别，也识别 Codex 输入框当前选择的 `deepseek-*` 模型）在悬浮卡片底部显示一个「思考」下拉框，插件设置里保留同一项，快捷列表不再重复。选项为自动、关闭、轻度、高、最大。悬停可查看匹配规则。DeepSeek 官方支持的模型为 `deepseek-flash` 和 `deepseek-v4-pro`，Responses API 的默认强度为 `high`。
- 自动匹配按每次 Codex 实际请求的模型与 `reasoning.effort` 决定：`none → none`、`minimal / low → low`、`medium / high / xhigh → high`、`max / ultra → max`、`persistent → high`。/review、Guardian 审查和 `codex-auto-review` 请求固定使用最低思考强度 `low`，不受当前对话或新对话设置影响；审查请求也不计入对话速度与生成数量。切换 Codex 思考强度后，悬浮卡片和插件设置里的对应关系会立即刷新。
- DeepSeek 当前对话的强度选择只影响该对话，生成中修改会保存为「待本轮结束后生效」，下一轮请求开始前自动应用；空闲时修改从下一次请求立即生效。新对话编辑阶段可单独设置默认强度，首条请求绑定真实对话时沿用该默认值，已有对话保持各自设置。
- DeepSeek 对话在 HUD 和最近完成列表中显示「模型 … · 上次思考 …」，表示最近一次实际转发给 DeepSeek 的强度。悬浮卡片只在下拉框旁显示一行当前对应关系，例如 `xhigh → high` 或 `固定 low`，用来区分「当前选择」和「上次实际请求」。
- 升级时，旧版保存的 GPT、Codex 和 o 系列模型恢复跟随，已有的 DeepSeek 等自定义模型保留覆盖。之后以手动保存的开关为准。刷新或重新导入 CC Switch 不会改变开关。
- DeepSeek 中转把 DSML 工具调用作为文本返回时，网关只转换位于消息末尾、完整且在代码块外的调用。支持请求中的命名空间和开发者声明的附加工具。未声明或同名且无法区分的调用保留原文。请求里只有一个自定义工具 `exec` 时，名为 `exec_command` 且带有非空 `cmd` 的调用会改写成该工具中的 `await tools.exec_command({...})`，并输出命令结果；请求已声明 `exec_command`，或存在多个 `exec` 时仍保留原文。带工具的思考模式下，网关会为历史记录补齐缺失的 `reasoning_text`。
- 每行右侧上排为 token 均速：左侧绘制本轮各次模型请求的速度曲线，右侧紧跟对应的当前速度与请求均速；空闲时保留最近一轮的曲线。速度使用上游实际返回的输出 token 数除以对应请求耗时，请求之间的工具执行和等待不计入。流式请求收到首段内容后先显示带 `~` 的估算速度，完成后用上游实际用量校准，首个内容到达前显示「等待采样」。虚线为本对话请求均速。绿色 ↑ 表示高于均速 10% 以上，红色 ↓ 表示低于均速 10% 以上，蓝色 ≈ 表示在均速上下 10% 以内，当前速度和均速会同步变色。
- 右侧下排为首字耗时：左侧绘制历次请求的首字耗时折线，右侧紧跟该对话最近测得的首字耗时。曲线越低表示越快，绿点表示低于均值 10% 以上，红点表示高于均值 10% 以上。耗时从本地网关发出请求计时，到上游返回首段非空正文、推理或工具参数为止。等待新首字时保留上次的数值和曲线，收到新首字后追加一个采样点。悬停可查看毫秒数。本次启动后该对话尚无采样时显示「—」。
- 每行同时显示该对话累计使用的总 token 数和总耗时，均带单位，token 数超过 1000 后以 K/M/B/T 紧凑显示（如 `1.8K tokens`、`2.3M tokens`），总耗时使用秒/分/小时。总 token 数来自 Codex 会话日志中递增的累计用量，避免把共享输入重复计入；累计用量到达前的仅末次用量阶段只累加输出 token，累计用量到达后以累计值为准并扣除此前估算。总耗时为已结束轮次耗时加上进行中轮次的实时耗时。悬浮卡片、插件设置、「全部对话」和最近完成列表使用同一组统计。
- 新建对话时，只有能通过会话日志或窗口选择确认的对话才计入「生成中」和合计速度。网关收到的临时请求不会单独列为对话。
- 生成中的对话每 1.6 秒从 0 填充到当前上下文已用比例，刷新速度时连续播放。圆环中心显示 0–100 的整数百分比，超过 100% 按 100 显示，未知时显示短横线；用量为 0 或未知时圆环轻微明暗变化。已完成和空闲对话的圆环保持静止。悬停可看一位小数的实际用量和总 token 数。
- 圆环和中心数字始终按实际占用比例显示，低于 50% 为蓝色，达到 50% 变绿，达到 80% 变橙，达到 90% 变红。缓存命中率使用累计缓存输入量除以累计输入量，缺少累计统计时使用最近一次请求并在悬停提示中说明。没有数据时显示虚线圆环或短横线。
- 新对话发送前就会显示供应商、模型和思考强度。悬浮卡片和供应商列表优先读取当前窗口输入框的选择，再应用各供应商已启用的覆盖。选择器暂不可用时使用当前对话最近一次请求中 Codex 的原始选择或配置默认值。其他生成中的对话仍显示各自实际转发的模型和思考强度。
- 点击卡片底部的供应商名称打开快捷列表。新对话编辑阶段可设置新对话默认供应商，首次请求绑定。已有对话的切换和恢复默认只修改该对话，选择后立即提交并在完成后提示结果。生成中也可以切换，界面会标明「待切换」。本轮工具调用和重试沿用原供应商，结束或停止且旧请求关闭后生效。再次选择当前供应商可取消待切换。待切换记录随对话绑定一起保存。
- 插件只读查询当前 CODEX_HOME 下的 `.codex-global-state.sqlite`，把临时对话标识映射到真实线程。速度、绑定和请求按真实线程匹配。已有正式绑定优先，旧版误写的临时 UUID 不会覆盖正式绑定。窗口内标识冲突时暂停切换。
- 网关通过会话日志中明确的子任务关系沿用所属会话的供应商，普通分支和独立对话各自绑定。无法确认所属线程的生成请求会在本地返回 409。更新已注入的版本时，使用新工具点击「重新注入」，仅重启不会替换已有插件。
- 若外部工具在插件运行期间修改了 `config.toml` 的顶层供应商，插件会保留外部选择并重新接管本地网关；上次退出未清理的接管段会在下次注入或取消注入时按校验规则恢复，不会覆盖其他项目、MCP 或模型配置。
- 修改新对话默认值前，插件会为已识别且尚未绑定的历史对话保存切换前的默认值。已绑定的对话保持原供应商。没有绑定记录时无法追溯之前实际使用的供应商。
- 详细面板里的「从 CC Switch 导入」默认折叠，首次展开时只读加载，可手动刷新。支持 Responses API Key 供应商和重复配置合并。新写入的密钥仅使用 Electron safeStorage 或 Windows DPAPI。加密失败会拒绝保存。不同 CODEX_HOME 使用独立数据目录。
- 本地网关使用动态回环端口，网关和供应商存储就绪后才应用运行期配置。运行时会校验备份和接管段，保留项目、通知、MCP 和外部切换的顶层供应商等配置更新。接管段本身或网关表被外部修改、无法确认来源时停止覆盖。同一配置目录不应同时交给多个实例管理。
- 状态、恢复记录及备份保存在 `%LOCALAPPDATA%\CodexPlugIn`。旧版无哈希的配置仅在外部内容可以安全核对时恢复。

## 命令行

~~~powershell
CodexPlugIn.exe --status --json
CodexPlugIn.exe --status --force-compat --json
CodexPlugIn.exe --status --install-dir <目录>
CodexPlugIn.exe --inject [--id <安装ID>] [--force-compat] [--no-launch-prompt]
CodexPlugIn.exe --choose-launch
CodexPlugIn.exe --repair-launch
CodexPlugIn.exe --restore-launch
CodexPlugIn.exe --restore [--restart]
CodexPlugIn.exe --self-test
~~~

注入条件不满足时，命令返回非零退出码，不关闭应用。恢复会处理全部旧记录。重启选项默认关闭。商店 MSIX 注入需要管理员权限。`--repair-launch` 和 `--restore-launch` 可单独设置或撤回当前用户的启动入口，不修改补丁。`--status --json` 的 `protocolTarget` 为 Windows 实际解析结果，`OpenWith.exe` 表示系统仍需选择默认应用。

交互式命令行注入成功后也会按需弹出选择框。重定向输出或指定 `--no-launch-prompt` 时跳过。要单独触发选择，可使用 `--choose-launch`。

## 构建与测试

~~~powershell
dotnet build src\CodexPlugIn.App\CodexPlugIn.App.csproj -c Release -r win-x64
node scripts\check-versions.mjs
node tests\runtime.test.js
node tests\update.test.js
dotnet src\CodexPlugIn.App\bin\Release\net9.0-windows\win-x64\CodexPlugIn.dll --self-test
dotnet publish src\CodexMonitor\CodexMonitor.csproj -c Release -r win-x64 -o src\CodexMonitor\bin\Release\net9.0\win-x64\publish
dotnet publish src\CodexPlugIn.App\CodexPlugIn.App.csproj -c Release -r win-x64 --self-contained true -o publish\v2
~~~

测试使用临时文件、独立的临时注册表项、模拟窗口和本地 HTTP 服务。真实安装仅执行只读检测。上述自测不验证系统重启、外部工具实际唤起或更新锁定。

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
  1. 双击仓库根目录的 `publish.bat` 打开版本管理与发布菜单；也可直接传参：`publish.bat patch -Yes` / `minor -Yes` / `major -Yes` / `set -Version 2.1.0 -Yes` / `current -Yes`（也兼容 `publish.bat release -Version 2.1.0 -Notes "更新说明" -Yes`）、`publish.bat package-patch -Yes` / `package -Yes` / `build` / `test` / `status`；
  2. 菜单 1–5 用于正式发布：patch / minor / major / 自定义版本 / 保持当前版本（用于续传）。版本号统一写入 `CodexPlugIn.App.csproj` 与 `CodexMonitor.csproj` 的 `<Version>`、`README.md` 的「当前版本」与 `latest.json` 的 `appVersion`，并自动提交 `chore: 版本 x.y.z`；新版本必须高于当前版本；
  3. 发布时先向远程推送源分支，再创建或合入 `release` 分支（合并仅在 `latest.json` 冲突时保留 `release` 的已发布下载信息并更新版本号）；完成后自动切回原分支；脚本会自动识别 `CodexPlugIn` 或 `origin` 远程名；
  4. 发布流水线依次执行：版本检查 → 构建 → 运行时/更新测试 → 修改器自检 → `dotnet publish` 自包含单文件 exe → `write-latest.mjs` 计算 SHA-256/size 并递增 `appCode`，生成 `publish/latest.json`、`SHA256SUMS.txt`、`release-notes.md` → 提交 `latest.json` 并打标签 `v<版本>` → 创建 GitHub 草稿 Release，逐个上传 `CodexPlugIn.exe`、`latest.json`、`SHA256SUMS.txt`，全部完成后公开 Release 并推送 `release` 分支；
  5. 失败保护：在发布阶段前失败会撤回本次 `release` 合并并切回原分支；若草稿 Release 或标签已创建，重新运行 `publish.bat current -Yes` 可复用已有 tag、清单和程序，只补传缺失附件，不升高版本号，也不会重复构建；
  6. 菜单 6「修订号 +1，只生成发布产物」会本地提交版本号但不推送；菜单 7「不改版本，只生成发布产物」不提交不推送；菜单 8 仅构建并自动打开 `publish\CodexPlugIn.exe`（会先结束正在运行的 CodexPlugIn 进程，管理员进程会请求 UAC 授权）；菜单 9 运行全部测试与自检；
  7. 发布前需要：工作区干净、已安装 .NET 9、Node.js、Git 与 [GitHub CLI](https://cli.github.com/) 并执行 `gh auth login`；正式发布时交互菜单会检测 `claude`、`codex`、`grok`、`cursor-agent`，默认用上次选择的 Agent 按上次发布后的提交总结更新说明，也可选择跳过或直接传 `-Notes` 手动填写；Agent 输出的 Markdown 用于 GitHub Release，纯文本版本写入 `latest.json`；
  8. 用户端下次检查更新即可看到新版本。仓库地址若不是 `ZhouJun2303/CodexPlugIn`，修改 `Core/ToolInfo.cs` 中的 `RepoOwner` / `RepoName` 及 `scripts/publish-menu.ps1`、`scripts/check-versions.mjs`、`scripts/write-latest.mjs` 中的仓库常量即可。
- **云端发布（可选，`.github/workflows/release.yml`）**：该工作流改为仅手动触发（`workflow_dispatch`，填入已有 tag），避免与本地 `publish.bat` 发布重复；流程同样是测试 → 发布 exe → 生成清单 → 更新 `release` 分支 → 创建/更新 GitHub Release。先在本地提交并推送 tag，再在 Actions 页面手动运行并填入该 tag 即可。
- 如需把发布版 exe 放到其它位置，注意自动替换依赖运行中的文件名是 `CodexPlugIn.exe`。
