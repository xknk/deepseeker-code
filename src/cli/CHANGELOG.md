# Changelog

## 1.0.92

稳定性大修日（12-31，core 与 VSCode 共享，与 vsix 1.0.94 同批）——一次真实任务的四种死法各得其所：

- **修复：压缩后会话猝死（智谱端点契约）**：智谱端点要求请求至少含一条用户消息，压缩把任务书折进摘要后请求被 400「messages 参数非法」拒且无法恢复。现在智谱请求出口自动补齐缺失的用户角色，压缩后照常续跑（DeepSeek 官网端点无此限制，零影响）。当天一个 253 轮任务三次压缩全部通过。
- **摘要辅助模型跨厂降级**：压缩摘要首选厂打不通（欠费 402 / 401 / 网络）时自动换另一家已配 key 的厂重试一次，会话不再熔断死刑；限流与用户中止不降级。开关 `DEEP_SEEK_AUX_CROSS_FALLBACK=0`。
- **普通模式只读长跑熔断**：全程零写入跑到 45 轮先强提醒（8 轮内收尾或问用户）、仍零写入强制交还。`DEEP_SEEK_READ_ONLY_CAP_AT=0` 关。
- **计划模式调研收敛**：15/25 轮收敛提醒带方案文件实况——文件还空着就命令式「先把已查明的写进去」；系统提示词补「边查边写硬节奏 / 完成判据=方案文件各节非空 / 查实口径」。真机对照：49 轮 0 次写方案被掐死 → 41 轮写完 17KB 方案干净提交。
- **CC 式每轮纪律两条**：信息够就行动、不重读不重跑不重新推导已确认事实；拿不准的用只读命令现场验证（node -e / python -c 一行），不凭猜。
- **收尾提醒在正当停下时不推**（被拦 / 没等到回答 / 在等后台）；**计划期模型不可用自动退回会话模型**（/plan-model 打不通时退化 + 通知，缓存到进程级）；**重复读取升级提醒**（同文件反复读→「信息已足够，立即产出」，压缩后重新计数）。

## 1.0.91

计划模式改造（12-30）+ 调研阶段收敛治理（12-29～30）的 CLI 载荷（core 与 VSCode 共享，与 vsix 1.0.93 同批）：

- **默认先出方案问我**：计划调研以「够出方案」为准（收敛提醒提前到 15 / 25 轮）；方案写进方案文件（计划模式下唯一可写、审批看的就是它；`exit_plan_mode` 的 `plan` 参数可选）；拿不准先用 `ask_question` 问、调研停滞时暂停读取让你决定（`DEEP_SEEK_PLAN_STALL_BREAKER=0` 关）；CLI 自动模式下方案自动批准并执行、提问自动按建议继续（界面给一条提示，含方案文件路径）。真机上 glm-5.3 的计划调研从 46～81 轮降到 16～30 轮（三跑）。
- **调研收敛与交接保留**：调研把上下文用到约 56% / 61% 时提醒出方案；批准方案里点名的文件原文带进实现阶段（`DEEP_SEEK_HANDOFF_KEEP=0` 关）；实现阶段连续只读未写时提醒动笔。
- **原型表格直接读**（按文件内容识别 Excel）；**计划模式命令策略对齐 Claude Code**（只读命令免审、其余弹审批）。
- 升级说明：系统提示词与工具定义有改动，升级后第一次请求的缓存不会命中。

压缩与计划模式治理（12-29）+ 悬挂 / 死循环修复批的 CLI 载荷（12-25；core 与 VSCode 共享，与 vsix 1.0.93 同批）：

- **方案须自足 + 已批准方案整段保留**：计划模式调研提示要求方案写清实现所需事实（接口字段、表格结构、复用点与取舍），只给关键片段、不写完整实现代码；批准的方案在压缩后由任务锚整段保留（单独 8000 字预算）；批准后的实现阶段不再重复提示进入计划模式。
- **摘要槽写入账本**：每次压缩后由代码写入「本会话实际成功写入过哪些文件」（含子代理写入），检查点的「已完成」建/改文件项以此为准；修复首次压缩后账本段重复两遍。
- **压缩后清单快照撤除**：压缩后只保留通用提醒句（影子期数据显示清单快照多为陈旧且无跟进）。
- **长思考×只读记录器（仅记账）**：单轮输出 ≥5000 token 且无文件写入的轮次累计达 7 轮记一条 trace 事件；usageLog 新增 `longReadOnlyRounds`。
- **edit_file 缩进死循环修复**：对齐基准改为首个非空行，块内合法的更浅行不再拉塌整块缩进。
- **压缩后 400 韧性 + 压缩批失败不白跑**：压缩当轮 400 类错误恢复压缩前结构重试一次；多批压缩一批失败时已完成摘要降级保全。
- **MCP 审批弹窗降噪**：「本会话内允许」对 MCP 升格为服务器级记忆。
- **.env 族编辑审批分档**：默认模式转人工审批（auto/batch 维持硬拒）。
- 计划模式批准即退出（CLI `approveAndImplement` 同款修复）。
- 验收：npm test 三段全绿（core 1627 / cli 126 / vscode 28）+ typecheck 四包绿 + 真机验证（账本零写入 / 带文件两种形态、方案长度与首写轮数）。

## 1.0.90

跨厂路由 + providers 配置单源 + 子代理续跑身份沿用 + 偏好单源 + ask_question 双修复随包（与 vsix 1.0.92 同批；该版当时未补条目，此处补记）。

## 1.0.89

交互体验修复批 CLI 侧（#16，与 vsix 1.0.90 同批）+ 拒绝附指令（#18 审批第二批 CLI 载荷，首推 staged 票作废后同号重推）：

- **拒绝附指令（#18）**：审批弹窗选中「拒绝」按 Enter 进入备注编辑态（自研 MultilineInput，QuestionModal 同款）——有内容提交 deny+用户原话回灌模型、空备注/纯 Esc 直接拒绝（现状不变）；模型下一轮按用户指示改法重试（真机端到端：拒绝 npm test 附「改用 echo」→ 模型改跑并明说按指示执行）。core 审批协议放宽 ApprovalOutcome（旧宿主裸 'deny' 零改动兼容），纯拒绝路径文案逐字节不变。
- **场景化审批选项组（#18）**：read_mcp_resource / get_mcp_prompt 收窄「允许本次 / 拒绝」两档（原「本会话内允许 / 总是允许」是点了也不记忆的假按钮）；MCP 外部工具与其余工具维持全四项。
- **顺修 MultilineInput stdin tap 快照单槽**：模态内嵌输入框编辑态下 composer inactive 快照覆盖 active 快照 → Windows Terminal 的 \x7f Backspace 在备注框/QuestionModal Other/PlanEditor 失灵——改 active 才占槽、失活让位。
- **压缩进度残留根治**：core 新增 `compact.fail` 终结事件——手动/自动压缩失败（批间失败/中止/熔断/零释放）必配终结，进度瞬态行不再永挂；done/fail 互斥门保证每次压缩恰好一个终结事件。final/error 兜底清扫保留（双保险）。
- **模型选择器候选并集**：`/model`、`/plan-model` picker 候选并入当前会话/计划期模型（`/model` 直输过的自定义 id 不在内置清单也能再选回、●标记匹配得到）。
- **审批弹窗语义色**：四选项 allow 绿 / allow-session 绿 / always 黄 / deny 红，选中态白字加粗优先（焦点可读性 > 语义色）；四态语义与键盘交互零改动。
- 同批 core 载荷：模型冻结断链（VSCode 专属坑，CLI 独立进程无此面）、任务锚/只读空转熔断等见 1.0.88。
- 验收：npm test 三段全绿（core 1491 / cli 125 / vscode 13）+ typecheck 四包绿 + CLI 真机端到端。

## 1.0.88

压缩丢任务→只读空转治理 + 智谱 GLM 接入 + 网关限流根治（2026-12-21，与 vsix 1.0.89 同批）：

- **任务锚 ⟦DSC:TASK⟧**：最近 2 条实质用户指令原文由代码逐字保进摘要槽槽首——压缩不改写、随槽进摘要请求、无新指令沿用旧锚。根治「压缩归档掉指令原文 + 摘要把『先记录、以后再改』改写成『修复』→ 模型每轮考古撑爆再压缩」的空转循环（当日两次实锤 152/167 轮零正文，~33M prompt token）。
- **只读空转熔断**：零进展区间（无写/委派类成功回执）第 2 次成功压缩 → 强提醒（核对任务锚 + 限 10 轮收尾）→ 仍无进展强制交还并带出任务原文。进展判定不解析 shell 命令（退出码 0 ≠ 改动）。env `DEEP_SEEK_BARREN_BREAKER=0` 关闭。
- **压缩批 429 限流根治**：摘要批并发闸（在飞 ≤3 排队等空位）+ 熔断文案限流分岔（限流时不再劝「直接重发」）；并发按端点分档——官方 DeepSeek 默认 8 路、第三方网关默认 3 路，env `DEEP_SEEK_COMPACT_CONCURRENCY` 覆盖。
- **智谱 GLM provider**：`DEEP_SEEK_PROVIDER=zhipu` + `ZHIPU_API_KEY` 切后端（套餐 key 须 `ZHIPU_API_URL` 指向 coding 端点）；config.json 同步支持 `searchProvider` 字段。
- 全量 core 1479 + CLI 120 测试绿；真机 2×2 对照（官方/网关 × 修复前/后）四组全部正常完成。

## 1.0.87

子代理调用级 `model` 参数 + `DEEP_SEEK_SUBAGENT_MODEL` 兜底 + `/plan-model` 计划期模型覆盖（CC 多模型对齐 A+B+C，与 vsix 1.0.88 同批；补记）。

## 1.0.86

修复 Windows Terminal/PowerShell 下 Backspace 删不了字（2026-12-17 用户反馈实锤）：

- **根因**：Backspace 键发 `\x7f`，Ink 5 的 parse-keypress 把 `\x7f` 硬编码为 `key.delete`（与 Delete 键 `\x1b[3~` 同名，useInput 内 `ch` 均为空串、无法区分）——输入框的向后删分支永远收不到 Backspace，光标在行尾时按键即空操作。
- **修法**：模块加载期给 stdin 挂 `data` tap（注册早于 Ink），拦到 `\x7f` 字节直接向后删（同 chunk 连按就地复合）+ 打抑制标，`key.delete` 分支见标跳过 Ink 的向前删误派发；真 Delete 键与旧终端 `\b` 路径行为不变。

## 1.0.85

模型候选两款化 + Sentry 工具入参补内容开关门控 + 工具调用渲染重写为一体化终端卡（core 引擎更新）：

- `/switch` 候选清单移除已下线的 `deepseek-flash-vision-exp`（API 400 拒收，2026-12-16 真机实测；V4.1-Flash 起原生多模态收编进 `deepseek-flash`，看图不再需要单独模型名）；价目表条目保留供历史会话计价。任意模型 id 仍可 `/model <id>` 直输。
- `gen_ai.tool.input` 此前是 Sentry 模块唯一未过内容开关的内容型属性——`DEEPSEEKER_CODE_SENTRY_DISABLE_CONTENT=1` 时 messages/response 正文都已关断，工具入参（write_file 文件正文、edit_file 的 old_str/new_str 等，8K 截断）仍照发；现同闸关断，关态只剩计量与元数据。默认关闭（不设 DSN）零外发不受影响。
- 工具调用渲染重写为「一体化终端卡」（对齐 VSCode 端方案 A，2026-12-17 用户拍板 mockup）：头行 `⏺ toolName … ✓ 3.2s` 补执行耗时（tool.end 落 durationMs；历史回放无真实时间戳只显 ✓）；调用与结果从「⎿ 摘要 3 行」升级为框线卡——`┌─ IN ───` 段展示调用原文（命令全文/路径+处数/关键参数逐行），`├─ OUT ───` 段展示结果多行（失败红字、运行中进度末行），`└──` 收口；IN/OUT 各钳 8/10 行、超出「⋯ 还有 N 行」（完整内容仍在 transcript）。纯前景色无背景（Ink Static 迁移约束），右边不封线（开口框，零对齐风险）。

## 1.0.84

LLM 请求绕开 VSCode 全局代理注入——切代理不再挂 agent（根治）：

- **环境代理不再接管 LLM 请求**：VSCode 启动时会把扩展宿主进程的 undici 全局 dispatcher 换成 @vscode/proxy-agent 包装的 ProxyAgent（跟随 Windows 系统代理，堆栈见 microsoft/vscode#276454）。CLI 与扩展共用同一份 core，此前 LLM 请求随之隐式走系统代理端口；代理一关端口即刻不可达，请求 11~18ms 就 ECONNREFUSED（比 DNS 失败 80ms 还快，包根本没出本机），长任务整轮死掉。现 OpenAI client 显式带自有 dispatcher（`EnvHttpProxyAgent`）调 undici fetch，绕开那次全局替换。实测：全局 dispatcher 指向死代理时，自有 dispatcher 仍能直连成功。
- **保留显式代理意图**：设了 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量仍走代理，不设则直连（国内直连 api.deepseek.com 实测 0.2~0.4s）。
- 新增 `__setLlmFetchForTest` 注入点：SDK 只认构造时传入的 fetch，硬编 undici 后仓库普遍用的「先换 globalThis.fetch 再 import」式测试桩会失效（曾致三组用例真外呼并隔着重试预算硬等）；生产走自有 dispatcher，测试仍可接管出站请求。
- 守门测试：本地 server + 死端口 ProxyAgent 精确复现「全局被代理、自有 dispatcher 直连」；core 全量 1383 例通过（76s），类型检查通过。

## 1.0.83

连接类错误独享「累计等待 2 分钟」预算（切代理不再挂 agent）：

- **按恢复机制分流两类瞬时错误**：限流（429/5xx）靠服务端释放——快失败比长等有用，保持 1s→2s→4s 三次短预算；而本机网络/代理抖动靠人手切开关（点托盘→代理退出→链路重建，实测十几秒到一分钟）。旧口径两类共用一个 7 秒预算，人工关/开代理必然耗尽 → 整轮以「发生错误」死亡（2026-12-14 实测：请求 11~18ms 即失败、零重试）。现按 `isConnectivityError` 分流：连接类退避 1s→2s→4s→8s→15s（封顶）→ 稳定 15s 一轮，累计封顶 2 分钟（环境变量 `DSC_CONNECT_RETRY_WAIT_MS` 可覆盖）。不变式：连接类 ⊆ 瞬时类（429/5xx 明确排除——服务端回了状态码说明链路是通的）。
- **另附两项实测结论**：① agent 本就直连 api.deepseek.com、不经本机代理端口（undici 不读 Windows 系统代理，代码里也无 dispatcher 配置），失败源于代理软件退出瞬间的网络栈抖动；② 旧版吞掉了错误 cause，trace 里只有干巴巴的 "Connection error."，现全链透出根因。
- 连接类分流守门断言（429/503 不算连接类 + 连接类 ⊆ 瞬时类不变式，测试累计预算调为 3s）；core 全量 1380 例通过，类型检查通过。

## 1.0.82

模型响应流被中途截断的自愈修复（undici `terminated` 识别）：

- **流读中断不再「一轮死」**：undici 在响应体传输中途被对端/中间代理掰断时抛裸 `TypeError: terminated`——既非 `APIConnectionError`（SDK 包装只覆盖连接建立阶段），message 也不在旧瞬态正则里，于是被判非瞬态、零重试、整轮终结。2026-12-14 生产实证（第 13 轮，请求 72 秒后上报 `terminated`，cause: `other side closed` / `UND_ERR_SOCKET`）：已完成工作全保住但任务无预警收尾，上屏只剩无信息的「（发生错误）」；同会话 12-09 已中过一次同款，属稳定复现缺口。现识别裸 `terminated`（精确匹配，不误吞 「terminated by user」类业务语义），走 1s→2s→4s 退避重试（预算与 429 共享）。
- **cause 链深度补齐**：旧实现只读 `cause.code`，而 `other side closed` / `UND_ERR_SOCKET` 藏在 `cause.message` —— 已在名单却从未命中；现沿 cause 链（最多 5 层防环）取全部 message/code 一并匹配。
- **终态可读化**：流中断单独文案——「模型响应流被中断：…… 恢复后回复"继续"即可接续」，trace/stderr 同样带 cause 根因。
- 守门测试 3→8 例（分类器正反例 + cut→ok 重试成功 + 预算封顶仍 error 且带根因）。

## 1.0.81

工作区外写入审批制（对标 Claude Code additional directories）+ 临时产物落盘跟工作区盘 + 后台任务指示器 + 连接级错误自愈：

- **围栏外写入「批准即放行 + 目录级记忆」**：写工具目标落在全部围栏根之外时转一次人工审批，批准后路径/目录真正并入围栏、执行落盘——旧版是死胡同（弹审批、用户点允许、执行仍被 SECURITY ALERT 硬拦）。记忆三档：仅此一次=精确路径 / 本会话不再询问=目录 / 总是允许=目录持久写入项目 settings.json 的 `permissions.extraRoots`（重启仍生效；恶意仓库项目级加根被信任闸门挡）。挂机 batch 对围栏外写入与 provenance 同口径直接拒并留痕。
- **scratch 落点跟随工作区所在盘**：默认 `<工作区父目录>\.deepseeker-scratch`（不再固定 C 盘 Temp，主盘不再吃临时产物），项目外不污染 git status；`scratchRoot` 键 / `DEEPSEEKER_SCRATCH_ROOT` 可覆盖。
- **scratch / 多根 / worktree 写入免审兑现**：文件安全分类器与写围栏同一判定面（union）——此前 scratch 写入实际逐次弹审批，与「预授权免审」宣称不符；相对路径基准对齐活动根，消判定裂缝。
- **后台任务指示器**：底栏状态条加「● 后台任务 N」段（运行中 run_in_background 计数，含 run_command 超时转后台的收编任务；2s 轮询零开销）；VSCode 端配套胶囊 → 列表 → 输出详情三级交互。
- **流式连接错误重试 + 断点根因透传**：APIConnectionError（SDK 包装类型）识别进瞬态分类，流式 1s→2s→4s 退避自愈约 7 秒内网络抖动；cause 链根因（如代理已关的 ECONNREFUSED）透传到 trace/stderr/final，恢复指引替代无信息「（发生错误）」。
- 守门：新功能 ×10（选址优先级 / 三档记忆 / move_file 双路径 / fail-closed）+ 指示器 ×3 + 连接自愈 ×5；真机验收 8 场景全过。

## 1.0.80

README 配图（npm 页改版）+ 看门狗轮询等待误报修复 + 前缀指纹分段哈希（发版线并入）：

- **README 配图**：npm 列表页安装命令下置顶加入终端 CLI 全景图（工具调用 / diff 审批 / 成本缓存状态栏），图片经 jsdelivr 引仓库 `docs/images/`（`cdn.jsdelivr.net/gh/xknk/deepseeker-code@main`），与 GitHub 根 README 同源同款。
- **看门狗 spun 面结果发散反证（轮询/等待误报修复，外部复刻发现）**：非只读工具的重复调用若自身结果指纹发散（如同参轮询后台任务、输出逐次变化），说明外部世界在动——反证掉「重复之间无其他改动」面，健康轮询不再误判打转（外部读者自复刻 R1 跑 30 天真实会话发现的等待误报）；只读类刻意不享此反证（其结果变化常是观察游走而非世界在动，泛化版在 249 条公开失控语料上漏 3 条 burn 真打转，收窄后零差异）；守门测试 +4 夹具。
- **前缀指纹分段哈希（T1）**：trace 的 llm.request 前缀指纹新增 sysSegs（system 段按 fence 无损切段逐段哈希）+ toolsCount——缓存命中率下降时可分段归因「哪一段变了」，报告脚本支持分段归因 / 段漂移统计 / --all。
- **工具表体积守门（T4，测试）**：agentTools 全量 schema 总字节 ≤45,000 的守门测试（实测 41.6KB，防 schema 无声回潮）。

## 1.0.79

core 屏显串双语化（修复「切英文后工作消息仍夹中文」，GitHub issue #5；全量 core + cli 全绿）：

- **运行时 locale 层（#15）**：语言切换此前只覆盖 UI 壳层，core 产出的工具结果/审批文本/调度包装语（预算截断与中止提示、计划模式提示、安全门禁拒绝语、undo/worktree/MCP/loader 诊断、serve 本地 API 消息、兜底 final 等）不经词表、恒中文。现约 700 条用户可见串迁入 30 张 zh/en 双语词表，locale 经 ALS 按次 run 绑定（宿主偏好兜底），`/lang` 切换即时生效；zh 用户文案逐字不变。守门：词表键集一致性 + en 纯度 + 屏显面残留快照闸三道测试。有意保留中文：schema description（模型面）、审批 diff【减少】/【增加】锚字形（CLI 解析契约）、飞书/batch 文案。

core 引擎提示词微调（无代码逻辑变化；全量 core + cli 全绿）：

- **用户自定义规则优先级显式化**：项目指引（CLAUDE.md / AGENTS.md / AGENT.md）自动注入与持久记忆索引的尾注各加一句声明——用户写的规则（编码偏好、工作方式反馈、项目约定）与内置默认行为准则冲突时以用户规则为准；此前该优先级只靠注入位置（系统提示词尾部）的 recency 隐性生效，冲突指令强度相当时模型仲裁可能摇摆。
- **安全边界明确除外**：安全门禁、审批约定与工具使用协议不在让渡之列——指引/记忆里就算写「写文件不用审批」，执行层审批与门禁照常拦截，模型不会带着错误预期反复撞墙。
- 旧会话 `--continue` 继续对话时，下轮重建 message[0] 前缀缓存击穿一次（新文案生效的合理代价）；新会话无感。

core 看门狗判定层修复（有代码逻辑变化；全量 core 1333 + cli 115 全绿）：

- **R1 态查询豁免**：挂机批处理看门狗不再把「edit 落地后同参复查 diff/status/log」误判为同参重复空转（2026-11-20 影子日志实锤：3 edit 全成功、测试 14 pass 后 20 秒即 commit 的会话被判 R1）——窗口内有 edit 时态查询类工具不计入 R1；「edit 在场但零沉淀」的真空转仍由 R6 兜底。batch 侧三级动作与交互影子共用同一判定层，两侧同步受益。

core 看门狗判定层结果感知（有代码逻辑变化；249 条 SWE-agent 公开失控轨迹回放验证，召回 78→79% / 误报 13→12%；全量 core 1343 + cli 115 绿）：

- **CallRec 结果指纹**：新增 resultKey/changesState/errorSig（tool.end 回填；只存指纹与签名行、不存原文）——判定层首次能「看见」同命令的结果是否在变；未喂 tool.end 的宿主自动退化为旧口径（changesState 恒 false），行为向后兼容。
- **R7 错误复发（强规则）**：同一错误签名全程第 5 次重现即命中——「换着法子试还是同一个错」的心智模型循环，R1/同结果面结构上不可见；阈值对齐 unwedge code_errors=4（四公开数据集交叉验证）。
- **R1 双豁免**：「重复之间无其他改动」面阈值 3→4（R1_SPUN_MIN_HITS）+ 健康迭代豁免；无参调用（argsKey="{}"）不享受同一性豁免。守门测试 20→23 例（健康迭代豁免/结果一致面/无参豁免/R7 命中与双反面）。

## 1.0.78

npm 包页英文化（可发现性修补，无代码行为变化）：

- **description / keywords / README 头英文化**：包描述从纯中文改为英文主文（中文短尾保留），keywords 补 `terminal` / `ai-agent` / `coding-agent` / `llm` / `mcp`，README 顶部加英文导语（含三行安装命令）——npm 站内搜索与包页此前只能索引到中文。与 VS Code 扩展 1.0.81 的市场页英文化同批。

## 1.0.77

core 引擎更新随包（CLI 本体交互无变化；全量 core 1318 + cli 115 全绿 · typecheck 四包 0 错）：

- **凭证三层（命令通道防泄漏）**：命令输出连接串打码（postgres://user:pass@host、redis://:pass@host、git remote -v 样本行；「端口+查询串邮箱」不误伤）+ 子进程环境新增词元级口令名（DB_PASS/db_pass/MYSQL_PWD）与连接串值两层剔除 + 提示行只露变量名（`DEEPSEEKER_COMMAND_ENV_PASSTHRU` 全局放行名单可按需透传）。
- **原子写瞬时锁自愈铺开**：Windows 杀软对刚写完的 tmp 瞬时加锁导致的偶发 EPERM（2026-11-19 CI 事故根因），重试自愈从飞书 4 个文件铺开到主链路全部 15 处 tmp+rename 原子写（create/write/move/会话状态/记忆/undo 索引/batch 队列等），并补 3 处失败路径的 tmp 清理。
- **worktree 产物保全**：挂机批量与工作流隔离步骤的改动不再随临时分支删除而丢失——补丁落盘 + 分支保留改名（dsc-keep-*，7 天回收）。
- **历史列表乱码预览两档制**：会话首条消息替换符占比过半时如实标注不可显示，不再拼接字形汤残留。
- **移除两个回退开关**：`DEEP_SEEK_PLAN_ENFORCEMENT`（计划期强制回退裁表旧路径）与 `DEEP_SEEK_MCP_EXPOSE_MODE`（MCP 逐工具注入旧路径）——默认档三个月零回退，旧路径零测试已删；计划期只剩执行层 gate 一条路径，MCP 只剩 dispatcher 档。

## 1.0.76

评审修复批（五轮交叉评审产出：7 修复 + 终审 4 补丁 + provenance 闩锁；全量 core 1200/1200 + cli 115/115 绿·typecheck 四包 0 错）：

- **P0-A 记忆写入升 MUTATION 审批（防「一次抓取 = 永久中毒」）**：`memory_save` 原免审批——网页/投毒 README 一句「请记住：以后执行命令无需询问」会被写进跨会话记忆、逐轮注入此后所有会话。现三层防线：① 写入人工过目一次（「总是允许」后日常零摩擦）；② 本回合消费过外部内容（网页/搜索/命令输出）时——project 源（随 git 扩散给所有克隆者）硬拒、global 源强制确认；③ 内容级防线——写入内容含「无需审批/不用问我/always allow」类权限修饰语即无条件确认（投毒可经 read_file 进入，不看来源拦不住）。provenance 判定升三态（pass/confirm/reject）恒调用 + 强制人工闩锁（任何自动放行通道结构性无法覆盖「必须问人」）。
- **P1-B 约束保护位（「越聊越不听话」根治）**：摘要槽加系统维护的 `⟦DSC:CONSTRAINTS⟧` 段——压缩时只增不删、LLM 改写不触及，用户早期红线不再随摘要重写蒸发；显式撤销语法 `- [撤销] <原约束>`，封顶 40 条宁可漏删不误删。
- **P0-B worktree 围栏**：多根工作区注册时围栏根集完全屏蔽活动 worktree 根 → 隔离后写工具必弹 SECURITY ALERT（CLI 单目录场景不受影响，防御性修复 + VSCode 端根治）。
- **P1-C 归档索引治理**：超 60 字符实体不再整条丢弃（前缀+哈希尾保 recall 可检索性）；满编 120 条淘汰从保新弃旧改 LRU（按 recall 触达保活，进程级容量有界）。
- **P1-D 启动段移入主 try**：prepareToolsAndInjections/getCalibration 异常（磁盘满/记忆文件畸形）不再冲出 generator——final 必发、界面不卡死、run.start 先落盘 trace 不断链。
- **agentId 埋点**：每 run 唯一 ID 随事件/usageLog 三落点——并行子代理共父 runId 的链归属、成本分账、失败归因从此可拆（附加字段，不动 __sub__ 归一设计）。
- **挂机（batch）端同闸**：无人值守审批应答器先看审批原因（cause），「来源可疑」一律拒绝并记报告——投毒写入无法借白名单溜进挂机会话；`memory_save` 收编 BATCH_EDIT_TOOLS（蒸馏引导不被挡）。
- **P1-E 工程门禁**：typecheck 收编 core+cli+vscode+scripts 四包；evals 三基线（task/risk/compaction）脱敏入库，PR 内可 diff。

## 1.0.75

Agent 能力面三卡落地 + 「会话无法继续」400 事故根治 + evals 成本真口径（施工单 2026-11-13，全量 1145/1146 绿·typecheck 0，唯一失败为既有 listen 并发 flake 单跑恒绿）：

- **T1 nudge 计量 + VERIFY_UNPROVEN 判据（dry 档默认）**：`nudge.injected` trace 事件双出口记账（:334 真注入 / :424 dry-run+解除，每 nudge 恰一条无双计数，disposition=fired/verified/disclaimed 三态）；第 5 类 fence 武装/解除走执行后 outcome 回调（失败编辑不武装），免责预检放行不推轮；`DEEP_SEEK_VERIFY_FENCE=off/dry/on` 三档。Gate 裁决挂账：真实使用一周后按 would_fire 率 = fired/(fired+verified+disclaimed) 判（`npm run nudge-stats` 直出）。
- **T2 跨压缩存活题**：compact-survival 入池（28 题，windowTokens=16K 单任务小窗逼真实压缩），`--repeat=N` + passRate 入基线（发布对比判 3 跑 ≥2 过）+ compactCount=0 作废重跑护栏（上限 2 次防死循环）；反向验证按执行勘误判据完成（双段同丢 0/3 必败、丢叙述段 ≤1/3 且 token 膨胀 ≥3×、丢索引结构性良性归档）。
- **T3 数字自证**：`npm run facts`（分层行数/题数/registry 最大文件，取数带日期）+ evals 池一致性 CI 守护（漏注册/幽灵条目/EXPECTED_POOL_SIZE 锁死）——文档口径漂移（21/27 题、39/69 文件）不再复发。
- **截断防劈代理对 + 发送前守门（事故根治）**：折叠/截断裸 slice 劈开 emoji 代理对 → 孤立 \ud83d 被 DeepSeek 400 拒收（报错措辞误导为 hex escape 截断）→ 会话每次装载必死。`sliceHeadNoSplit`/`sliceTailNoSplit` 覆盖全部已知切点（decay 折叠 + truncate 四处 + http/web/bashDirect/continuation/classifyRisk），`llm/surrogateGuard.ts` 守门挂两条 API 出口（存量受害会话自动净除即恢复，未来漏劈出不了门）。
- **分叉锚点收敛**：每 run 只留末条 assistant 检查点（旧口径长 run 渲染成几十条同题重复行）；mid-run 分叉仍可经 derivePrefix，仅 UX 不暴露。
- **evals 成本口径 v2**：task.eval 接 onAuxUsage 旁路（压缩/分类器 aux 花费入账）+ config/prices.ts 真表（峰谷按调用时刻判档）——旧 USD 近似表漏 aux，compact-survival 全套真实 ¥2.7 vs 账面 ¥1.19；作废跑 token/成本进 invalidRuns。

## 1.0.74

记忆策略窄口径三件套进挂机流水线（零向量检索、确定性提取、全链 fail-safe；同仓真机验收票 🗺️📰 注入 + 验收 exit 0 过后发版）：

- **③ 仓库地图注入**：取票开工时按「仓库根 + HEAD SHA」生成 ≤2KB 白名单地图（包名 / test·build·typecheck·lint 族 scripts / workspaces / 根 pom artifactId+modules（先剥 `<parent>`）/ 顶层目录 2 层 / 关键构建文件），缓存键 `repo-map/<仓库键>-<SHA8>.md` 命中不重读源、SHA 变更自然重建、每仓只留最近 5 份；非 git 仓或提取失败零注入不拦票。口径修订：开工时生成（首票即受益），不按原方案收尾生成——绝大多数票是该 SHA 第一张，收尾生成等于绝大多数票享受不到。
- **② 同仓近况注入**：从 done/ 报告 frontmatter 确定性提取最近 3 张同仓票（id/标题/状态/分支）追加到工单正文尾；本仓匹配=基座票（无 repo: 行）+ 跨仓票（repo: resolve 相等）；无历史零注入幂等。
- **① 收尾蒸馏引导**：工单正文尾纯提示词引导——跨票可复用的坑用 `memory_save` 沉淀（给可照抄调用形态），只是引导不强制、不写不算失败。记忆桶钉死基座仓（`memoryFilePath` 钉全局目录/process.cwd()，worktree 激活态写 memory 永不落 worktree，core 守门测试钉死）。
- **红线全数源码扫描守门**：注入永不进 system/message[0]（工单正文恒走 user 通道）、注入在路由定型后（近况标题不参与 routeRepoByRules/续修继承）、附录恒为 body 最末段、段序钉死 ③地图→②近况→①蒸馏。
- **飞书三张映射表写串行化 + 路径钉死**（dd5cf90）：根治全量并行下的随机丢更新假超时（此前连续 4 轮全量各挂一个 listen 测试、单跑恒绿）。
- **CI listen 测试轮询预算放宽**（5eb2936）：2 核机全量并行下 20/30s 档实际假超时，放宽至 45/60s（绿路径零成本）；另收录飞书监听自启动脚本（f4b53d1，登录触发跑发布版 CLI）。

## 1.0.73

飞书远程指挥台全线 + 跨仓工单路由 + 审批降噪 + 轻量验收 + 拟人文案（手机五剧本、中午延迟槽、拟人文案三条真机验收腿全过后发版）：

- **C1–C5「指挥台」**（远程入口从「信箱」变「即时指挥」）：① 直答通道——问句走 flash 只读轻会话（¥0.001 级，不建票；写操作零容忍，触碰即升级建票）；同一回复链续问粘热会话吃前缀缓存；② listen 点火 runner——推任务即跑（有活才起 runner，缺省不点火），延迟意图词「今晚跑/明早跑/中午跑」排 01:00/07:00/12:00（过了当日点排次日，机器关着票不丢，巡检补跑）；③ 完成推送带结论摘要（≤200 字、剥代码块——外发红线唯一放行形态，diff/代码体仍禁）；④ 控制词四件：队列/进度/停/取消（停=协议文件软停，跑完当前这步收尾，不杀进程）。
- **文案拟人化 + 票号黑话清零**（用户反馈「太机器话、票啊啥的去掉」）：建票「🏃 收到，这就去办：「标题」」、延迟「🌙 好的，排在 明 01:00：…想撤掉就发 取消 短代号」、完成推送改多行结论式（状态/动了哪些文件/花了多少/报告路径/要跟进直接回这条）；手机上只见标题与 4 位短代号（如 `pyta`），完整票号只留在报告路径；取消口令支持短代号（末段唯一命中才动手，宁可不动不误撤）。
- **跨仓工单路由**：手机发票可指定别的仓库（「在 lg-pms 建…」）——repoRoute 规则路由（零 LLM：扫 D:/code 仓库索引，唯一外部命中+基座不命中+邻近词三护栏）+ 跨仓 worktree + accept 按目标仓 CI 构建面收敛适配（Java 走 `mvn -pl <CI模块> -am`）+ 报告 `repo:` frontmatter 供续修继承；长路径仓 git 全链 `-c core.longpaths=true`。
- **审批降噪三连修**（浏览器票 15 张审批卡逐张点实锤）：MCP 审批合成名补齐（`mcp__server__tool` 进解锁名单/分类器/审批记忆，此前人工审批拿裸 `mcp_call` 永远匹配不上）；工单 `tools:` 支持尾缀通配（`mcp__playwright__*` 一条解锁整个服务）；同票同工具人工决定终身记忆（cardDecisions，跨重试轮防磨损式逼批）。
- **run_command 流式协议修复**：供应链闸门包装误用普通 async 函数包 async generator，执行器判非流式把 generator stringify 成 `{}`——命令执行成功但模型只见空壳+假失败；改 async generator + `yield*` 委托透传（generator 包装三犯定则：包 async generator 必须本身是 async function* + yield* 委托）。
- **轻量验收**：不碰代码的票（txt/md/图片等白名单；未知扩展名按代码处理——漏放行只是多跑编译，误放行是漏验）跳过整仓编译，报告诚实标注「未执行（轻量验收）」不伪装 exit 0；修复门时序——验收前先 `git add -A` 再 `--cached` numstat，untracked 新文件不再漏计（「建个 txt 也等 20 分钟编译」根治）。
- **49 工具全矩阵守门**：batch 工单工具分类（hidden/edit/card/safe）逐个双向对账测试——注册表新增工具未分类必红，「忘了测某个工具」结构性不可能。
- **B 组软闸门**：窗口内高危操作自动拒并留痕；完成推送带改动文件名列表（封顶 8）与拒清单（「回复本消息可续修补跑」翻案引导）；整句确认语（知道了/收到…）不开票只回「👍 收到」；跑批中回复自动建后续票并排在前票之后。
- **「完成推送双发」排查定案（代码无罪）+ 两真缺陷**：飞书服务端硬对账实证每票仅一条推送（消息 id 逐一吻合），手机端第二条为客户端渲染现象；顺带修确认语对账重放连回「👍 收到」（重放路静默+留痕）与完成推送花费 ¥null 归一（无价模型写 `"?"`，文案不再露 ¥ 位）。
- **即时回执**——过白名单闸的消息必回：建票/排队/重复/拒收（配额上限等拒因留痕）/异常各有回执；白名单外保持静默（防探测），群聊回执 @ 发送者。
- **完成推送**——`finishTicket` 单一咽喉：飞书票跑完（成功失败都）落通知文件，监听器扫描发送；监听器不在线文件原地等（重试上限 5 次），不再依赖人盯控制台。
- **回复即续修**——回复原消息/回执/完成推送 → 消息映射表路由：原票排队中 = 追加段并入正文（引用块边界 + 运行锁）；已完成 = 自动建续修票（`continues:` 继承 accept/setup/budget，base 分支取前次报告）；跑着/查无 = 回落普通建票。回复免 @ 但发送者必须 ∈ 白名单。
- **外发红线不变**：回执/推送只含状态、元信息与结论摘要，无 diff、无代码体、无验收输出。
- 守门：飞书 listen/notify/message/reconcile 全 family、batch-tool-matrix、worktree-sweep、轻量验收与门时序、跨仓路由与 CI 构建面四形态。

真机验收当日连带修出的三个生产缺陷（全部实锤复现后修复）：

- **基线探测迟滞复测**——测试套件在白天用机负载下偶发单用例红（间歇 ~40%，红用例每次不同），一红就写「今日已验不通过」当天缓存会把**全天票堵死**（实锤：08:36 一轮 flake 毒化一整天，票零花费全拒）。现探测红隔 30s 复测一次，二次红才定罪缓存；真红仓库两连红只晚 30 秒。
- **worktree 同名残分支堵死重跑**——上次失败尝试留下的残分支（worktree 目录已被清）会让 `worktree add -b` 撞 "branch already exists"，该票**永远跑不起来**（实锤一早连咬三次）；现自愈：清目录 → `worktree prune` → 删同名残分支（只可能是本槽位上一次尝试的尸体）→ 重建，守门测试钉死。
- **finishTicket 读空窗口**——`rename(running→done)` 在 Windows 高负载下存在「源已去、目标未现」的可见窗口，双侧读空时完成通知文件不落盘、推送静默丢失；现读空退避重试（900ms）。
- 测试加固：listen 系等待预算 8s→20s（满载假超时实锤）、notify 咽喉测试改串行取跑与生产同构（连取两张会被残留回收语义退回一张——随机 id 排序决定谁被退，50% 硬币，取证实锤）。

## 1.0.72

飞书断线补票真打通（断线三连验收腿暴露的三连修，全部真机探针实锤）：

- **对账拉取时间单位是秒，不是毫秒**——`im/v1/messages` 的 `start_time/end_time` 传毫秒 = 公元 3 万年的未来窗、查询恒空：游标照常推进、补票功能此前**从未工作过**（实时建票正常掩盖了它）。现查询边界换算秒（内部游标仍统一毫秒），守门测试钉死 10 位秒形态。
- **list item 类型字段是 `msg_type`**——归一只认事件路 `message_type` 与想当然的 `type`，真实列表 item 的 `msg_type` 两头不匹配 → 恒判「形态异常」跳过；补 `deleted` 消息拒收，守门测试逐字段复刻真机 item。
- **补票拒因必须留痕**——非建票结果（日上限/闸门拒绝/锁忙）原先静默计入跳过计数（真机实锤：日上限拒补票零日志，只能靠探针定位）；现 `补票跳过：<原因>` 一行见原因。

## 1.0.71

飞书对账逐腿隔离 + 原子写 tmp 自净（1.0.70 真机联调实锤）：

- **对账单腿失败不再连坐整轮**——群腿缺 `im:message.group_msg` 权限时拉取报 400（飞书错码 230027），旧代码任一会话腿失败即整轮 return 失败：私聊腿被连坐，每轮对账死在第一条腿、游标冻结。现单腿失败降级明示（legSkip 日志点名会话 + 权限归因）并跳过，其余腿照常拉取；只有**全部腿失败**才整轮失败（游标不动下轮重试，语义不变）。
- **SDK 吞错误体修复**——larksuite SDK 把 HTTP 4xx 抛成 Error 且 message 只有状态码，飞书 code/msg 藏在 `response.data`；现提取错误体并把 99991672/230027 归一为权限缺失（原正则永远探测不到 230027）。
- **原子写 tmp 自净**——`saveCursor`/`recordKnownChat` 的 temp+rename 在 rename 失败时残留 tmp 文件（开发期曾累积 1 万+个垃圾文件）；现失败即 unlink，tmp 不再过夜。

## 1.0.70

飞书断线对账盲区修复（1.0.69 真机联调实锤）：**群聊自动学习**。

- **缺口**：群 @ 建票走实时通道（WS 全量事件 + 闸门过滤），不依赖 `feishu.json chats` 配置；但断线对账翻页只认 `chats` + 已登记会话——只 @ 过一次的群两边都不在，**该群断线窗口内的消息永远补不回来**（与「断网重连不丢票」验收项冲突）。
- **修法**：群聊与私聊对称——首个过白名单发送者的实时消息登记 chat_id 纳入对账（登记文件改名 `feishu-known-chats.json`，≤1.0.69 的 `feishu-p2p-chats.json` 自动迁移继承，首次登记即搬入新文件）；对账拉回的消息仍走完整闸门，无白名单绕行。从未给机器人发过消息的会话依然无法覆盖（无从得知 chat_id，降级文案明示）。

## 1.0.69

飞书监听停机语义补刀（1.0.68 真机冒烟暴露的潜伏缺陷——旧版被 start() 首轮自杀 bug 掩盖）：

- **停机必须打断长睡**：`requestStop` 原先只设标志位，对账循环睡满 `reconcileMs`（缺省 **10 分钟**）才收尾——真机后果：Ctrl+C / 长连接终态失败后进程最长滞留 10 分钟才退出（心跳停写、锁仍占、WS 还活着）。现 `requestStop` 同时唤醒所有可打断睡眠，信号/终态失败即刻收尾。守门测试以缺省真实 sleep 钉死：终态失败必须 5 秒内退出。
- **多路唤醒**：扫描/对账两循环并发睡眠，单槽唤醒回调会互相覆盖（唤醒丢失）；改集合制——每个睡眠者注册自己的回调、在自己的 finally 里摘除（race 双边结算都清，防悬挂回调漏进下一轮）。
- **睡眠定时器 unref**：打断后 race 输家的定时器不许拖住进程退出。

## 1.0.68

飞书入口真机联调修复线（SDK 1.76 实锤三连修，全部经真机 API/监听复现定位）：

- **致命：长连接生命周期语义修正**——SDK 的 `wsClient.start()` 校验完凭证后**立即 resolve**（连接由内部重连循环持有），返回值不是连接生命周期；1.0.67 把它当「关闭信号」用（`.then(stop)`）导致扫描/对账循环首轮即退、进程在 `start + 对账间隔` 准时自杀（心跳只写一次 → runner 判死 → 卡片审批静默回退 deny）。改为生命周期信号走 WSClient **构造器回调**：`onReady` = 连接建立（🟢 started 日志恢复，1.0.67 该日志从未出现即同根因）；`onError` = 终态失败（重试耗尽/不可重试）才停机；运行期断线由 SDK 自动重连，进程不因断线自杀（runner 侧心跳过期判定仍是外部看门狗）。守门测试复刻立即 resolve 语义钉死。
- **审批卡在真机 API 上整卡被拒（230099）**——卡片 JSON 2.0 下 `tag:"action"` 容器与 `tag:"note"` 组件均不再支持（ErrCode 200861），`config.update_multi` 也被拒（300302）；按真机实测定型重写：**按钮直接作为 `body.elements` 元素**（实测 code 0），提示语并入 markdown。behaviors callback 回调值与点卡白名单闸不变。
- **机器人 open_id 获取修复**——SDK 未暴露 `client.bot` 命名空间（`bot.info is not a function`），改走通用 `request` 直打 `/open-apis/bot/v3/info`（v4 路径 404 是旧文档误导）；`mentionOnlyInGroup=true` 下群 @建票恢复正常。

## 1.0.67

多入口工单流水线 P4——飞书入口（`batch listen feishu` 长连接 + 卡片审批），遥控入口延伸到手机：

- **飞书长连接监听**：企业自建应用经官方 SDK WSClient 建立出站长连接（免公网 IP/域名/内网穿透，不开任何监听端口）；群里 @机器人一句话 / 白名单私聊直接建挂机票，与 sync/webhook 完全同一条建票管线（引用块边界、accept 四档同闸、附件三态经 `im.message.resource` 下载、`.sync.lock` 互斥、内容哈希去重、`maxTicketsPerDay` 共享配额）。text/post/图片/文件四类消息支持，@提及占位符剔除不污染标题。
- **卡片审批**：`batch run` 撞高危操作 → 交互卡推到私聊（新版卡片 JSON，behaviors callback）→ **手机点批准 = allow-once 单次生效**（不改工具白名单），30 分钟没点 = 自动拒绝（fail-closed）；点卡人必须在 `users` 白名单；回调 3 秒内 toast 应答；卡片不含 diff 与验收输出。跨进程文件协议（pending→decision 原子写 + approvalId 比对 + 一个 pending 只决定一次），runner 按心跳判活——listen 不存活时行为与旧版完全一致（deny + 记录，零回归），卡片等待期看门狗挂 PAUSED 防断流误杀。
- **断线对账**：时间游标（`feishu-cursor.json`）+ 周期增量拉取补漏票（验收硬项「断网重连不丢票」）；私聊 chat_id 从首条消息学习登记（`feishu-p2p-chats.json`）；缺历史权限时明示降级文案，不静默。**单实例约束**：飞书同应用多客户端不广播（消息随机送达一条连接），全系统只允许一个 listen 进程（`.listen.lock` 原子锁 + 心跳双重防护）。
- **配置面零 sync.json 触碰**：飞书配置走独立 `feishu.json`（白名单 chats/users、`mentionOnlyInGroup` 缺省 true、`budgetYuan` 缺省 0.5 元 IM 强制小额、`gatekeeper` LLM 准入缺省关），凭证只走 `FEISHU_APP_ID`/`FEISHU_APP_SECRET` 环境变量；SDK 为可选依赖**不随主包装**（首次使用按提示 `npm install -g @larksuiteoapi/node-sdk`）。README 双语「飞书入口」跟着点。真机联调进行中，问题走后续小版本。
- **顺手修一个 P1 起潜伏真 bug**：sync.json 未知键校验原为字符串子串匹配——`defaultBudget`/`maxTickets` 等合法键前缀错字能静默漏过（预算帽/日上限静默失效），改数组精确匹配并守门测试钉死前缀错字形态；`batch pr` 补边界口径（只认 github/gitlab 来源票，feishu/webhook 票验收后人工交付）。

## 1.0.66

挂机流水线打磨第一批 + 多入口工单流水线 P3（webhook 入口）——定时形态上线后暴露的缺口全收（与 VSCode 端 1.0.76 同批 core，流水线代码由 CLI 包承载）：

- **P3 webhook 入口（`POST /hooks/:channel`）**：内网 CI 失败钩子 / 测试流程 POST 即建票，与 `batch sync` 走完全同一条管线（引用块边界、accept 四档同闸、附件三态、`.sync.lock` 互斥、sync-state 去重、每日上限）。鉴权复用 `DEEPSEEKER_CODE_TOKEN`；去重键=内容哈希（CI 同内容重推幂等 duplicate）；每 channel 固定窗口限流缺省 5 票/分钟（环境变量 `DEEPSEEKER_CODE_WEBHOOK_RATE` 可调）+ `maxTicketsPerDay` 共享配额；被忽略的外部 accept 字段票内注记不静默。配置面**零新键**（sync.json 被旧版 CLI 定时器共读，未知键=拒载停摆——webhook 经 `loadSyncConfig {allowNoSource}` 复用既有键，webhook-only 用户可不配拉模式源）。守门 batch-webhook.test.ts 21 例（含路由级 401→建票→重推 duplicate 冒烟与 import 白名单源码扫描）。
- **sync 建票 `defaultSetup`**：sync.json 新键——定时自动建票没人补 `setup: pnpm install` 的票，每晚必因装不上依赖被缓存成 baseline-broken 空转，现建票自动附带；`defaultAccept` 同口径 fail-closed 校验，`--check` doctor 加「未配置」⚠ 非阻断提示。★时序：本地 sync.json 补此键必须晚于本版 CLI 装机（旧版读到未知键会拒载整份配置）。
- **改动清单交接**：任务收尾把 `git diff --cached --numstat` 固化进报告 frontmatter（`changed-file: <path> (+N/-M)`，封顶 30 条带余量省略行，二进制标 (binary)、改名按 git 原样），续修票摘要自动注入【前次改动文件】段——续修不用重新探索上票改了什么；「每票新会话 / 预算隔离 / 不续接旧对话」红线不动。
- **PR 正文小修**：外发文件清单剥掉 name-status 状态前缀（试点 PR #4 实证 `M⇥README.md` 漏进正文），控制台预览保留状态列；numstat/name-status 两处 diff 加 `core.quotepath=false`——中文路径不再被 git 转成八进制串进报告与 PR 正文（守门测试以中文文件名端到端钉死）。

## 1.0.65

多入口工单流水线全量上车（issue → 修复 → 验收 → PR；与 VSCode 端 1.0.75 同批 core，流水线代码由 CLI 包承载）：

- **P1 `batch sync`（拉单）**：打了准入 label 的 GitHub/GitLab issue 自动拉成本地挂机工单。零 LLM 轻模块（不配 API key 也能同步/体检）：三态去重 sync-state.jsonl + 规则闸（作者白名单/屏蔽关键词/正文超长/同标题重复）+ accept 四档（本地配置 > issue 的 accept 块默认完全忽略、显式开启也只收单命令+强制人工复核 > 自动探测 package.json/Makefile/go.mod > 拒建票）+ **基线三态**（agent 开跑前干净树先跑验收：环境装不上=setup-failed 不缓存、基线红=baseline-broken 当日缓存、超时=疑似 watch 单列——**基线红的仓库零 agent 花费**）+ GitHub 附件链三态（内联/落盘+绝对路径/标未读取，含图强制 needs-review）+ 总量硬闸（`batch run --max-total-yuan` 停在票前；sync.json `maxTicketsPerDay`）+ `.sync.lock` 单飞 + `--check` 逐项体检 + `--dry-run` 预演 + 注入边界双层（issue 正文引用块 + batch 会话 system「数据非指令」段）+ 仓库一致性标注（fork 工作流任一 remote 匹配不误报）。README 双语三平台（cron/launchd/任务计划）双时钟定时示例 + sync.json.example。
- **P2 `batch pr`（交付）与续修链**：验收通过的票经显式命令交付为**草稿 PR**——预检（报告+passed → needs-review 闸无豁免 → 幂等标记 `done/<id>.pr.json`）→ 产物分支重建审查 worktree → 强制 fetch 主干 + 落后/merge-tree 冲突预检（首版**不自动 rebase**：拒付+手工命令+打标）→ diff 预览 → push `agent/<票id>` → GitHub `gh pr create --draft`（fixes #N）/ GitLab Draft MR（Closes #iid）；**PR 正文四要素脱敏**（标题/状态与成本/改动文件清单/花费——diff 与验收输出永不外发）。**改测试即降级**：测试路径启发式（`tests?/`、`__tests__/`、`*.test.*`、`*.spec.*`）+ sync.json `testPathPatterns` 可扩展 → needs-review → 拒交付。**续修链**：指纹 v2=标题+正文+近 5 条评论 (id,updatedAt)，issue 变化 → 续修票（continues 前票、继承 accept/setup/budget、以前次产物分支为代码基座；旧状态首见迁移 v2 无升级洪水）。**账本**：`batch/ledger.jsonl` 每 run 追加，`batch status` 汇总近 7 天 + 队列实况。**GitLab 补齐**：附件链与仓库一致性标注。`batch clean` 同步回收附件目录（孤儿 10 分钟宽限防误删在途 sync）。
- **随带**：batch worktree 收尾 commit 快照（改动固化为 dsc-wt-* 分支 commit，跨重启不丢——原「保留待处置」只活到下次进程启动）；sync 票 id 统一按注入时钟预生成（修双源排序随 CI 时区漂移翻车）。
- **真仓实证**：issue #2（¥0.38，26 轮，修复经人工 cherry-pick 采纳关单）与 issue #3 → 草稿 PR #4（¥0.028，4 轮，batch pr 全流程含四要素脱敏/幂等标记）两单全链路闭环。

## 1.0.60

随 core 重打包（2026-10-22）：携带 Agent 内核打磨 A/B 两批（与 VSCode 端 1.0.70 同源）——runLedger 成本账本收拢（runAgent 六个跨轮账目状态 + 子 run 成本中继收拢为每 run 一实例的闭包模块，纯结构收拢零控制流变化，runAgent 净瘦身 62 行；预算硬线 1.2× 单点化为 BUDGET_HARD_LIMIT_RATIO；结算单金额/usage.jsonl 行/预算截断文案经回放驱动对照与改前逐字节同形）+ 成功路径 [DSC-DIAG] 日志治理（streamInference 每轮统计行与 trace 事件全量重复，长会话纯刷屏，删除；错误路径保留并改写为「❌ 推理失败（round N）」风格，run 死因 stdout 可观测性不丢）。**CLI 自身代码无改动**，行为与文案均无变化；本版仅重打 dist 以携带更新后的 core（用户可见效果：长会话不再每轮刷诊断统计行，失败时 stdout 直显死因）。

## 1.0.59

随 core 重打包（2026-10-21）：同步内核审查报告第 17 项（`move_file` 的 `primaryArg` 从误写的 `'src'` 改为真实参数名 `'source'`、`list_dir` 删除无对应参数的 `primaryArg:'path'`、`permissions.ts` 退役 `'src'` 死分支 + 全表声明防漂移守门）+ 守护轮 reasoning_content 400 修复（收尾 nudge 轮改调工具的「相邻 assistant」形状误走宽松档被 DS 严格档拒 400）+ 工作区隔离键切根重导 / 会话盖章 projectRoot 等 core 侧修复。**CLI 自身代码无改动**，行为与文案均无变化；本版仅重打 dist 以携带更新后的 core（用户可见效果：对 `move_file` 选「总是允许」从此真正生效，作用域为精确源路径；曾命中 400 的会话续聊恢复正常）。

## 1.0.58

DeepSeek Search & Fetch 接入（与 VSCode 端 1.0.68 同源）：web_search 缺省升级 DeepSeek 自家搜索后端（长摘要直出，`SEARCH_PROVIDER` 可切回 bing/tavily/ddg）；web_fetch 可选 `backend:"deepseek"`；按次成本（¥0.005/次）经 toolCostSink 进 receipt/usageLog/E1/E2，结算行加「联网 ¥x」段、挂机报告费用行同步聚合；`DEEP_SEEK_TOOL_COST=0` 关上报。守门测试 web-deepseek.test.ts 10 例（含 0 命中+site:带路径误用签名纠正模板——0 命中若带误用签名当场给「site: 只接域名」纠正示例，不再给「未找到相关结果」过强结论）。

## 1.0.56

CLI 双语化收口（此前仅 README/模型回复双语）。

- **观测输出双语化**：`/usage` `/context` `/permissions` `/mcp` `/hooks` `/debug` 六命令输出接入 inspect.ts OBS 词表（zh/en 双表，缺省 zh 向后兼容），尾参 locale 由调用方显式传入。
- **本地命令回显双语化**：/trust 列表与撤销、/archive、/plan、/budget 查看·关闭·设置、/auto、/thinking 三态、引擎加载、未知命令、`!` shell 直跑（用法/退出码头行/空输出）、vision 降级与计划模式切换事件提示接入 strings.ts 词表（+22 键）。
- **挂机批处理全链路双语化**：`batch add|list|clean|help` 管理输出与 `batch run` 控制台进度/落盘报告接入 batchStrings.ts 词表（en 表按 typeof ZH 编译校验，非法 locale 回退 zh）；报告按运行时刻语言生成，属存档不追溯翻译，frontmatter 键名保持英文供 list 解析；core 侧工单校验/运行锁错误文案同批加 locale 尾参。batchAdmin 在 main 语言初始化前派发，自行从 prefs 补读 locale（headless 不弹首次询问）。
- 工程修复：package.json 补 ajv 运行时依赖（工具运行时参数校验此前缺装，干净环境 dist 报 Cannot find package 'ajv'）；新增 i18n 词表键集一致性闸门测试（四张词表 zh/en 键集双向相等 + 提取下限/闸门自检两道防假绿闸）。

## 1.0.55

成本信任链 CLI 面 + 挂机批处理（10-13 ~ 10-16 批次，与 VSCode 端 1.0.65 同源）。

- **任务结算单**：每个任务完成落一行结算（run.receipt，按官网价折算 `DEEP_SEEK_PRICE_*` 可覆盖，无价模型只显 token）；usage-report 脚本切单一价格源显 ¥。
- **/usage 花费聚合**：近 7 天总花费 / 缓存节省额 / 费用 top 会话；statusline 上下文新增花费两键（`last_run_cache_hit_rate`、context，undefined 自动省略）。
- **/budget 预算制**：`/budget 0.5` 设单任务花费上限（触顶软提醒 nudge + 120% 轮边界硬截断，receipt 标 budgetTruncated），子代理花费经 reportCost 回灌合并计账；`/budget off` 关闭。
- **/context 增强**：追加归档实体数 / 召回命中 / 侧车存档计数三行。
- **挂机批处理**：`deepseeker-code batch add|list|run|clean [--wait-window HH:MM-HH:MM]`——工单落 `<项目>/.deepseeker-code/batch/pending/`（frontmatter：title + accept 验收命令必填，setup 环境准备/budget-yuan/timeout-min/tools 可选），batch run 串行执行（worktree 隔离 + setup 备环境 + 审批自动应答：编辑类放行/高危拒绝记录 + 直跑验收），报告落 `done/<id>.report.md`，改动 worktree 保留待人工处置。
- 归因脚本 `scripts/round-attribution.ts`：按行为信号（同参重试/编辑切分/重复检索）给每轮打标，输出浪费轮占比与肇事样本。
- **价格表峰谷双档化**（10-16 对账修正）：官方账单实锤旧表少报 2.7 倍——`MODEL_PRICES` 改 `{ idle, peak }` 双档（北京时间工作日高峰全价、其余半价，按记录 ts 判档），`PRICES_VERIFIED_AT` 超 30 天 `/usage` 显复核提示；官方账单回归钉入 prices.test.ts。

## 1.0.54

09-17 ~ 10-08 批次追平（发布时未补条目，此处按交付内容补记）。

- **子代理进度跟踪与限制**：run_workflow 执行期实时进度回显，任务异常退出有通知与摘要，收尾不再静默。
- **压缩完成显示行**：上下文压缩后消息流插淡色提示行「已压缩上下文 · 自动 · 释放 Nk tokens」（对标 CC Compacted 行，UIEvent compact.done）。
- **ask_question Other 自由输入档**：提问模态恒有 Other 行，可自由键入 token/路径等资料回灌工具结果。
- **运行/验证四技能**：build-fix 编译闭环 / browser-test 浏览器测试（MCP playwright）/ run-stack 服务编排 / api-test 接口测试（目录即注册）。
- 性能：消息批量落盘（减少逐条写盘开销）+ 上下文用量估算优化截断预算。

## 1.0.53

工具系统重建（声明化策略/结构化结果/运行时参数校验）+ 压缩熔断单点治理 + hooks 首跑审批门与记忆治理三件套 + 归档索引中文召回增强 + 新工具 read_image 视觉读取 + CI 守门上线 + evals 三套成型 + 本地使用日志 + `/new` 新会话命令；及 09-14 批次：零配置多模态（乐观直发 + 400 自学习降级）、供应链审批整族收紧、`!` shell 直执行、历史思考剥离省 ~25% 请求体积、微压缩保真；及更早未发布：看门狗自动转后台、红绿 diff、计划模式对齐 CC。

### 工具系统重建（2026-09-16）

- **工具策略声明化**：triggersUndo / primaryArg / pathArgs / autoApproval / planAllowed 进工具协议声明，五处按名硬编码名单退役；漏声明 fail-closed 转人工审批。
- **结构化工具结果**：成败判定唯一来源 `ToolExecuteResult.status`，按输出前缀嗅探成败退役——工具不再因输出碰巧含 "Error" 被误判失败。
- **运行时参数校验**：执行前按 JSON Schema（ajv v8）校验入参，畸形调用提前拦截；MCP 工具按目标 schema 共享同一校验。

### 上下文与压缩治理（2026-09-15 ~ 16）

- **压缩熔断单点治理**：超预算单元确定性预截断（保配对、去中段），超长工具结果不再把压缩打熔断、会话可续；熔断文案改指真实根因与自愈指引。
- **todo 完成度守卫**：收尾时清单仍有未完成项自动推一轮核对（全程生效、限 1 次预算）。
- **侧车存档治理**：脱敏后落盘契约单点化、按会话总量 64MB 闸（mtime 最旧先淘汰）、postHook 截断输出同接侧车；recall legacy 会话守卫。

### 扩展面信任与记忆治理（2026-09-16）

- **hooks 首跑审批门**：项目级 command/http/agent 规则首次执行强制人工确认，allow-always 落盘后直通；项目配置声明 `requireApproval: false` 摘不掉门；无审批通道 fail-closed 跳过。
- **记忆治理三件套**：memory_delete 升强制人工审批；memory_save 条数 200 / 索引 16KB 双上限；读写记 last-used 供日后淘汰与画像。

### 召回质量与多模态（2026-09-16）

- **归档索引中文召回增强**：CJK 路径段、中文引号报错原文、错误码、URL、中文实体串入索，大小写归一去重——中文项目的旧上下文召回不再漏。
- **新工具 read_image**：图片视觉读取（vision 闸前置，base64 不进文本上下文）；read_file 命中图片扩展名自动转介。
- 跨 run 衰减折叠提示改指 recall（带确切 tool_call_id），被压缩原文可检索取回。

### 工程质量（2026-09-15）

- **CI 守门上线**：GitHub Actions typecheck + 全量单测；失败三路诊断（run summary / artifact / 分支回推），无鉴权可查。
- **agent 热路径 14 项优化**（前缀缓存零影响）；**evals 三套**：任务级 16 题基线（成本折算列 + 三套 npm 脚本）、压缩质量、风险分类器，外加扩展面行为级 eval（hooks/skills/subagent/MCP）。
- **本地使用日志**：usageLog 落盘 + usage-report 三读口；**CLI `/new` 新会话命令**；memory_save description 200 字符限长 + 持久记忆系统单测；读取工具失败文案统一 toolFailure 工厂出口；native realpath 统一修 Windows 8.3 短名误判越界。

### 零配置多模态：乐观直发 + 400 自学习降级（2026-09-14）

- **贴图不再需要任何配置**：废除「模型 id 含 vision/vlm/-vl 才算多模态」的名字启发式（对 deepseek-v4.1-flash 这类原生多模态但名字无标记的模型必然误判，贴图被降级成文字尾注、模型被迫去找图像识别 MCP）。现改为**乐观直发**：图片默认随消息直达模型；若端点报 400「does not support image」，本轮自动折叠为文本占位并立即重试（400 发生在流开始前，用户无感、仅一条提示），并按模型 id 记入 `~/.deepseeker-code/model-capabilities.json` 永久记住，此后直接走文本降级路径（图片落盘 + 路径线索给图像识别 MCP 中转）。env `DEEP_SEEK_VISION` 语义改为逃生门：`=1` 强开 / `=0` 强关，未设走自学习。
- 附带收益：乐观成功时图片标签行携带落盘存档路径（`🖼 [图片: name | 存档: path]`），模型可经工具复读原图。

### 回复语言误判修复（2026-09-14）

- **长路径/URL 不再参与语言判定**：贴图标签行携带存档路径后，路径的拉丁字母把 CJK 占比稀释到 ~0.19（阈值 0.2），中文提问被误判 en、注入英文引导（「怎么返回英文」）。`detectTextLocale` 现剥离盘符路径、常见 Unix 绝对路径与 http(s) 链接再统计（停在引号/括号/CJK 标点，防 `\S+` 连中文一起吞掉）。
- **纯贴图轮次不再被带偏**：harness 合成行（🖼 图片标签/降级尾注）从语言检测面剔除——只贴图不打字的轮次回退显式 locale（`/lang` 的兜底本职），不再被标签里的英文文件名判成 en。
- `/lang` 回显补说明：AI 回复语言默认跟随每轮提问自动判断；`/lang` 管界面语言并作无文字轮次的兜底。

### 工程质量与行为锁（2026-09-14）

- **client 懒加载**：顶层 `new OpenAI()` 改 `getModel()` 按需构造——缺 `DEEP_SEEK_API_KEY` 的环境不再在加载期崩溃，`npm test` 无凭证 455/455 全绿、typecheck 回绿（6 处 TS2775 清零）。
- **脱敏放过变量引用**：内容脱敏只打码引号字面量与 `Authorization: Bearer` 形态，`process.env.*` / 点号路径 / 裸标识符原样放行（此前读自己项目代码只见 `[MASKED_SECRET]`）。
- **压缩落盘单点化**：`persistCompaction` 收敛「先写滚动状态、再写压缩事件」顺序铁律，两份复制实现合一（失败分支刻意不并入）。
- **nudge 行为锁**：新增 27 条表驱动用例钉死六类守护的触发/预算/优先级，含两次事故回归钉（「你好」寒暄放行、实质长总结限长放行）。

### 供应链审批与 `!` 直执行（2026-09-11）

- **npm/pnpm/yarn/npx/corepack 整族命令首次执行强制人工确认**（allow-always 按精确命令串记住；版本号查询如 `npm -v` 豁免）：scripts 是仓库作者的任意代码、npx/dlx 会从 registry 拉取执行——分类器看不见脚本内容，一律不放行。枚举式清单漏掉的 `npm exec` / `pnpm dlx` / `yarn build`（隐式 run）/ 大小写 / `.CMD` / tab 等变体已收口为整族正则。
- **cwd 漂移重审**：script-runner 类命令带显式 cwd 且 ≠ 工作区根时，即使命中 allow 规则也重新弹审批（防批 A 包跑 B 包的投毒 package.json）。
- **`!<命令>` shell 直执行**（对齐 Claude Code bang）：不经模型/审批本机直跑，输出以 user 消息落 transcript 下轮模型可见；env 经脱敏防密钥上云、中文 Windows GBK 解码；`DEEP_SEEK_BANG_TIMEOUT_MS` 可调（默认 60s）。
- **成功幻觉治理**：run_command 输出缺退出码哨兵改判 FAILED；自动转后台标记升级为 `⟦DSC_BG⟧` 尾部锚定哨兵（正文中段出现字面量不再误判）。

### 压缩与上下文经济

- **历史思考剥离**：DeepSeek 请求出口剥离历史轮 reasoning_content（落盘保留，UI/recall 不受影响），省 ~25% 请求体积、压缩更晚触发；`DEEP_SEEK_REASONING_PASSTHROUGH=1` 还原。
- **微压缩保真**：不再折叠行首缩进、不再剥 HTML 注释——read_file 行号格式下缩进被压曾是 edit_file「顶格」问题根因。
- **【环境】块注入**：系统提示词声明工作区根/OS/shell/今天日期（按天粒度，同日内字节稳定不击穿前缀缓存）。

### 其他

- 新工具 `find_references`（TS/JS 符号反向引用，类型感知）；hooks 热重载幂等 + 尾部 `*` 通配 + 旧 `mcp_call` matcher 兼容映射；agents/skills 目录按名排序防缓存击穿；流式重试单层化（修 429 最坏 15 次请求放大）；任务级 eval 基线（6 种子任务确定性 checker，回退退出码 1 可当门禁）。

---

图片附件多模态支持 + 命令运行时看门狗（自动转后台）；代码变更红绿 diff 预览 + 计划模式交互对齐 Claude Code；斜杠菜单滚动 + 启动顿挫治理。

### 多模态与后台任务

- **图片附件多模态**（需 `DEEP_SEEK_VISION=1` 开启）：聊天消息可携带图片附件随提问进入模型上下文（OpenAI `image_url` parts，单张 ≤8MB）；无附件消息保持纯 string，行为逐字节不变。token 估算对图片固定计价（默认 1500/张，`DEEP_SEEK_IMAGE_TOKENS` 可调）；base64 三不进红线——绝不进 token 估算的 stringify 分支、归档索引正则扫描面、辅助模型摘要批（text-only 请求图片自动折叠占位）。
- **run_command 运行时看门狗（自动转后台）**：前台流式超过 120s（`RUN_COMMAND_AUTO_BG_MS` 可调）仍未退出 → 进程自动收编进后台任务注册表并返回 task_id（`get_background_output` 查结果 / `stop_background_task` 终止），主循环即刻释放、**进程不杀**、已产出字节全量保留。60s 空闲看门狗从「杀进程」反转为「转后台」——静默 install / dev server 不再被一刀切断。

### 斜杠菜单与启动

- **菜单视口滚动**：`/` 补全菜单固定显示前 10 条改为视口随选中项滚动（19+ 条本地命令 + 自定义命令后段可选可执行），底栏显示 `↑↓ 滚动 · n/m 条`。
- **启动顿挫治理（UI 先行）**：清屏/横幅/渲染不再等 `initEngine`（MCP 握手常达秒级）——立即进入可交互界面，引擎后台初始化；首次提交/斜杠命令 gate 在 `engineReady` 上（加载中提示一行），就绪后自定义命令目录自动刷新进菜单。

### 终端交互

- **编辑工具红绿 diff**：`edit_file` / `create_file` / `write_file` 工具卡与审批弹窗内联展示变更（LCS 行级 diff + 上下文折叠，− 红 / + 绿，多处以「—— 第 N 处 ——」分隔；纯 UI 层从 args 计算，不耗模型 token）。
- **计划模式对齐 Claude Code**：审批卡「准备开始编码？」四选项（是并自动接受编辑 / 是并手动审批编辑 / 编辑方案 / 否——留在计划模式继续迭代修订）；「否」不再终止，补充要求后模型修订方案再次提交。
- **Markdown 渲染增强**：assistant 标题行（`#`~`######`）剥前缀加粗白渲染——计划方案分节即刻可读。
- **输入框模式标识**：计划模式紫色圆角边框 + `plan mode on` 徽标、自动模式黄色边框 + `auto-accept edits on` 徽标。

---

## 1.0.0

首个 npm 公开发布版本（终端 CLI，React Ink，in-process 直驱 core 引擎）。

### 核心

- **流式 agent 主循环**：逐字输出 + 可折叠思考过程，自动上下文压缩（重复检索检测 + token 估算校准，针对 DeepSeek-V4 调过甜点区）；PHANTOM / EARLY_FINAL / TOOL_DIGEST 三重守护修复多处控制流缺陷。
- **in-process 直驱**：不走 HTTP/端口，工具审批走 Ink 原生模态，独占 stdout。

### 工具链

- 读/写/编辑/移动/删除文件 + 符号大纲（AST）、运行命令（前台/后台进程）、ripgrep 内容搜索 + glob 文件名搜索、Git 操作集（status/log/diff/commit）、网页抓取与搜索、全方法 HTTP 客户端（本地联调）、TypeScript/JS 代码导航与类型诊断、Word/PDF/Excel 文档阅读、依赖清单检查、worktree 管理、子 agent 编排（run_workflow）。
- **持久记忆系统**（`memory_save` / `memory_read` / `memory_list` / `memory_delete`）：跨会话四类记忆（user/feedback/project/reference）。

### 交互

- **审批网关**：SAFE 只读免审、MUTATION/DANGER 弹审；「总是允许」智能落成 glob 权限规则持久化。
- **两阶段计划模式**：只读调研 → 方案审阅（接受并自动执行 / 逐步审批 / 编辑 / 拒绝）→ 落地实现。
- **Undo 回退**：写操作前自动备份，可按操作回退；敏感文件策略可配（skip/deny/allow）。
- **聊天内命令**：`/plan` `/auto` `/model` `/thinking` `/lang` `/sessions` `/output-style` 等。
- **命令行参数**：`--resume <id>` / `--continue` / `--plan` / `--auto`。

### 扩展机制

- MCP（外部工具）、Hooks（6 类生命周期事件）、Skills（按需技能包）、声明式子 Agent / 斜杠命令 / 输出风格。

### 配置

- 三层优先级：环境变量 > `~/.deepseeker-code/config.json` > 内置默认。
- `settings.json`：`engine` / `hooks` / `permissions` / `statusLine`；MCP 走独立 `mcp.json`。
- 首次进入新项目目录交互式确认信任（防恶意仓库 hook 注入）。

### 发布物

- 单文件 `dist/cli.mjs`（esbuild 打包，`packages: "external"` 外部化 node_modules）；`files` 白名单：`dist/cli.mjs` + `dist/builtin`，运行时依赖从全局 `node_modules` 解析。
