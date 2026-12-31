## 1.0.94

**修复：压缩后会话猝死（智谱端点契约，12-31 晚）**——实现阶段的会话在两次压缩后被「messages 参数非法」打断且无法恢复：

- 根因：智谱 OpenAI 兼容端点要求请求至少含一条用户消息；压缩把任务书折进摘要后、保留区只剩工具往返，压缩后的第一个请求被 400 拒绝。离线对照矩阵确认：同一形态补一条用户消息即恢复；DeepSeek 官网端点无此限制（该修复只在智谱链路生效，官网零影响）。
- 现在：智谱请求出口自动补齐缺失的用户角色（「（继续当前任务）」），压缩后照常续跑。当天一个 253 轮的真实任务三次压缩全部顺利通过（旧版在同一位置死过两次）。

**收尾提醒与工具体验修复批 · 第一批（12-31，#28 卡 5/2/1/7）**：

- **卡 5 webview 流式围栏**：流式中未闭合的代码块不再闪成「裸文本 + 反引号」，整段按代码块渲染到文末（对齐 CLI 与 CommonMark）；流式尾巴的半截开栏行先压住不画。被中途停止的消息也停在正确的样子。**补修（同日验收纠偏）**：压住半截开栏行时，已渲染的标题/粗体/行内码不再当场塌成转义文本再弹回——此前每次模型开始写代码块整条消息会闪一下。
- **卡 2 拒绝文案**：provenance 拒绝把「新回合」说清——「系统的续跑提醒不算新回合；需要用户发一条新消息后才能重试」，不再被理解成「换一轮就是新回合」。
- **卡 1 收尾提醒在正当停下时不推**：被安全闸拦下、提问没等到回答、或在等后台任务时，收尾检查类提醒一律不推（harness 自己知道模型为什么停）。配套：提醒文案注明「这是系统的收尾检查，不是用户的新消息」。
- **卡 7 计划期模型不可用自动退回**：`/plan-model` 指到的模型打不通（未配 key / 401 / 欠费 / 不存在）时，计划轮自动退回会话模型继续，并发通知；结论进程级缓存，`/plan-model` 重设即清。真机验证：402 实测 → 当轮退回 glm-5.3 → 后续轮零请求直接退化。

**重复读取治理（12-31 晚）**：同一文件被反复读取时提醒升级（「已到手的信息足够动手了，立即产出」，每运行最多 2 次）；压缩后重新计数——压缩后的重读是合法的，不冤枉。

**摘要辅助模型失败时跨厂降级（12-31）**——压缩摘要不再因一把坏 key 把会话演成死刑：

- **会话突然以错误收场的根因**：上下文压缩的摘要调用走「默认厂」，默认厂指到的网关 key 欠费（402）时，连续三次失败会触发压缩熔断、整轮运行终止——而这类失败是 key 级的，同厂换模型救不了。当天一次真实事故里，第一次失败到熔断之间又白跑了 7 分钟（占该次运行 token 的 76%）。
- **现在**：摘要的首选厂失败时，自动换另一家已配 key 的厂重试一次（例如默认厂是 DeepSeek 网关时换智谱），成功即恢复正常；用户主动中止、接口限流（429）、回放模式不降级；重试也失败才走原有的失败计数与熔断链（熔断保护本身保留）。开关 `DEEP_SEEK_AUX_CROSS_FALLBACK=0` 可关闭。

**只读长跑熔断（12-31 晚追加）**——普通模式的调研跑满 45 轮还一无所写时，agent 不再无限烧下去：

- 触发条件全部来自机制信号：非计划模式、主循环、开过工、整个运行没有任何写入成功、轮数满 45（可调 `DEEP_SEEK_READ_ONLY_CAP_AT`，0=关）。计划模式不受影响（有自己的停滞治理）。
- 先强提醒一次（最多 8 轮内收尾或直接问你）；提醒后仍零写入则强制交还，收尾文案带「你最近的要求」方便你决定回「继续」还是直接要结论。当天一次事故里同样的形态烧了 ¥53、185 轮零产出——熔断后会在 ~53 轮交还（约省 75%）。

**计划模式调研收敛：方案文件实况提醒（12-31 晚第二批）**——治「调研停不下来、最后被熔断掐死」的根：

- 当天一次真实任务里，计划模式调研跑了 49 轮，**方案文件一次都没写**、也从没提交方案——「边调研边写进方案文件」的指令一直在，但它没有状态反馈，模型一路「全查完再写」，查无止境，最后触发停滞熔断。
- 现在 15/25 轮的收敛提醒会**看方案文件的实况**：文件还是空的 → 提醒直接变成命令——「现在就把已查明的部分写进方案文件，查完一部分写一部分；调研完成的判据是方案文件各节都非空，不是把一切查清」；强档时仍空 → 「没有可提交的方案（提交读的就是这个文件），先写再提交」。系统提示词与双宿主入口提示同步补了「查实口径」：任务书给了行号的读点名行段即算查实，不展开全文、不读未点名文件。

**调研读取纪律（12-31）**——治「一次只读几十行、九成消息只发一个工具调用」的调研形态（同一次事故里 185 轮烧掉 2458 万 prompt token 的两个放大器）：

- **一次读够**：提示词明确按段读不等于每次几十行地回头补读——目标行号前后多带上下文、要修改的文件整读或大段读（read_file 单次可读 2000 行）。
- **并行打包补可照抄示例与成本归因**：同一消息连发多个只读调用（附示例）；点明「每轮请求都携带全部历史上下文，一轮只发一个调用等于按轮数重复计费」。
- 升级说明：系统提示词有改动，升级后第一次请求的缓存不会命中。

## 1.0.93

**计划模式：默认先出方案问我（12-30）**——非简单任务先给一份可以拍板的方案，批准后才动手：

- **调研以「够出方案」为准**：计划模式的调研目标改为尽快出一份能让你拍板的方案，不再要求把一切查实；收敛提醒提前到第 15 / 25 轮。真机上 glm-5.3 的计划调研从 46～81 轮降到 16～30 轮（三跑）。
- **方案写进文件**：计划模式下 agent 把方案边调研边写进一个方案文件（该模式下唯一可写的文件），提交方案、你审批时看到的就是它，你可以直接改这个文件。`exit_plan_mode` 的 `plan` 参数改为可选，以文件为准。
- **拿不准先问，调研停滞让你决定**：影响做法又拿不准的事，agent 会先用 `ask_question` 问你，而不是自己一直读到确定；调研又长又没进展（满 45 轮、最近 15 轮几乎没读到新文件）时暂停读取，由你决定继续还是先出方案。开关 `DEEP_SEEK_PLAN_STALL_BREAKER=0`。
- **自动模式不等人**：自动模式下方案提交后自动批准并开始实现，界面只给一条提示（含方案文件路径）；提问自动按第一个选项（agent 的建议）继续，并记进方案文件。
- 升级说明：系统提示词与工具定义有改动，升级后第一次请求的缓存不会命中。

**调研阶段收敛治理（12-29～30）**：

- **调研读得差不多了就提醒出方案**：计划模式的调研把上下文用到约 56% / 61% 时各提醒一次，让方案赶在压缩之前写出来。
- **批准方案里点名的文件，原文带进实现阶段**：方案批准后，调研读过的原文会随之带进实现阶段（按方案给的行区间带、额度随窗口走），实现阶段不用重读；开关 `DEEP_SEEK_HANDOFF_KEEP=0`。已批准方案的实现阶段若连续几轮只读不写，会当场提醒动笔。
- **原型表格直接读**：`read_xlsx` / `read_file` 按文件内容识别 Excel，不再只看扩展名（后缀是 `.csv` 的表格原型也能读出版式）。
- **计划模式的命令策略对齐 Claude Code**：只读命令免审批直接执行，其它命令弹审批（此前 `run_command` 一律拒绝）；计划期命令被拒也计入熔断。
- **计划模式压缩时保住已查实的事实**（兜底）。

**压缩与计划模式治理（12-28「方案批准后只读不写」事故修复批）**：

- **方案写清实现要用的事实**（12-30 起口径调整为「够出方案」，见上面「计划模式」一节）：计划模式的调研提示要求方案写清实现要用的事实（接口请求/响应字段、原型表格结构、要复用或改动的既有代码位置、已定取舍），只给关键片段、不写完整实现代码——实现阶段拿不到调研原文的问题从此有解。
- **已批准方案整段保留**：用户批准的方案在压缩后由任务锚单独保留（8000 字预算；此前与普通指令共用 1500 字、会被截断），批准后的实现阶段也不再重复弹出「建议先进入计划模式」。
- **摘要槽写入账本**：每次压缩后，摘要里由代码写入「本会话实际成功写入过哪些文件」（含子代理写入），检查点的「已完成」建/改文件项以此为准——治理摘要凭空写「已新建文件」、模型满盘找不存在文件的问题。只在压缩时刷新，不影响缓存前缀。
- **压缩后清单快照撤除**：一周影子期数据显示注入的清单多为陈旧且无跟进，压缩后只保留通用提醒句。
- **长思考×只读记录器（仅记账）**：单轮输出 ≥5000 token 且本轮没有文件写入的轮次，run 内累计达 7 轮记一条 trace 事件（默认 dry，不注入提示）；usageLog 新增 `longReadOnlyRounds` 字段。
- 修复：首次压缩后摘要里的账本段重复两遍（真机验证时发现）。

**悬挂 / 死循环修复批（12-25 真机日）**：

- **edit_file 缩进死循环**：对齐基准从全块公共前缀改为首个非空行——块内合法的更浅行（如收尾括号）不再把整块缩进拉塌（255 轮死循环实证）。
- **压缩后 400 韧性**：压缩当轮请求遇 400 类错误时恢复压缩前结构重试一次（每 run 至多一次）；400 类收尾不再被吞成「发生错误」，带端点根因与接续指引。
- **压缩批失败不白跑**：多批压缩中一批失败时，已完成批次的摘要降级保全，不再连坐丢弃。
- **静默悬挂治理**：`/context` 观测 10 秒必回显；引擎初始化 120 秒看门狗降级启动；启动日志逐 loader 计时。
- **MCP 审批弹窗降噪**：「本会话内允许」对 MCP 记忆升格为服务器级（`mcp__server__*`），验证流不再一轮十余弹；「总是允许」仍按工具精确记忆。
- **.env 族编辑审批分档**：默认模式下 `.env` 等敏感文件的编辑转人工审批（auto/batch 模式维持硬拒）。
- 贴图待发确认只留缩略图 chip、不再打提示行；流式贴底跟随「轻微打架」修复（上滚暂停跟随、回底恢复）。

**思考过程流式闪屏**：展开的思考块流式刷新改为定点更新，不再每 60ms 重播入场动画、不再丢文本选区。

**计划模式批准即退出（真机实证 lg-wms-admin）**：

- **修复胶囊常亮**：方案批准后 `planMode` 复位旧代码在调用点等实现轮跑完才执行——调研/审批/实现全程「plan mode on」胶囊不灭（用户真机截图实证）；现改为 **accept 瞬间即复位宿主字段并同步 webview**，胶囊在批准那刻熄灭。
- **顺修镜像面**：实现期间宿主 `planMode=true` 会让实现期的子代理唤醒轮误按计划模式跑（误带 planModel——9b358c1 唤醒修复的镜像缺口）；CLI `approveAndImplement` 同款双修。
- 守门：provider-env.test.ts 增双宿主源码顺序扫描（accept → planMode 复位 → 实现轮 runOnce，顺序不得倒）。

**计划模式样式（去钉化）+ 审批卡通栏化**：

- **计划模式徽标去钉化**（12-24 拍板方案 B）：composer 输入框悬浮徽标（⏻ plan/auto）与 plan-on/auto-on 边框高亮全撤；聚焦光圈 box-shadow 同收（focusBorder 紫主题下曾被误认成计划模式残留），聚焦指示只走边框变色；模式态=模式胶囊 plan/auto 类高亮承担，切模式一次性 info 提示既有不动；清 cpBadgePlan 死键（中英两表）。
- **审批弹窗去掉 520px 定宽**：`.modal.approval` 撤 `max-width: 520px; margin: 0 auto`，卡片自然撑满锚点（left/right:12px）——与输入框同宽，不再比输入框窄一截。

## 1.0.92

**跨厂路由 + providers 配置组（#17，12-22 三轮评审立项、12-23 施工、12-24 真机验收 S1–S8 全过）**：

- **按模型 id 跨厂路由，双 key 并行**：`glm-*` 打智谱、`deepseek-*` 打 DS、unknown 回落默认厂；`DEEP_SEEK_PROVIDER` 语义从独占变**默认厂**（aux/摘要/无 model 走它）。`/model glm-5.4`、`/plan-model`、spawn_agent `model:` 直输即用；`/switch` 候选**跨厂并集**（对方 key 在场才列该家族）；replay 下路由禁用（红线）。
- **resolver 六步**：非内置厂短路（保 31 个 setActiveProvider 注入测试面）> 静态清单显式命中 > 前缀兜底（新模型 glm-5.5 即插即用）> 默认厂回落（零回归锚）> 同厂返 Proxy 本体。streamInference 七点接线：streamChat / 四个错误分类器 / buildAssistantMessage 全跟路由——智谱数字码错误体（套餐 key 打标准端点 429/1113）**快速失败不重试风暴**（真机实测 680ms）。
- **providers 配置组（一厂一条目 `{apiKey, apiUrl, model, auxModel}`，格式一次定稳）**：VSCode `deepseekerCode.providers` / `.provider` 设置（组 > 旧扁平四项 > env，旧扁平兼容保留）+ **CLI/VSCode 共用 `~/.deepseeker-code/config.json` 单源回退**（VSCode 设置 > config.json > env）——只维护一份配置双宿主生效，#18 加厂只添条目不改格式，未知厂静默忽略。
- **models 全权接管（用户拍板「一切以 models 为主」）**：候选接管链 VSCode `models` 设置 > config.json `models` 键 > 自动跨厂并集——非空即全量候选（配什么弹什么，仅补当前生效模型），推翻 #16-③「只追加不隐藏」口径；CLI `/switch` 与 `/plan-model` 同源同语义。
- **账与身份**：usageLog 增 `provider` 字段（按 run 的 effectiveModel 同源解析）；主循环身份段按路由厂（跑 GLM 不再自称 DeepSeek）；`/debug` 增可达厂商行；补 `deepseek-v4.1-flash-1214` 价格别名行（官网明示 flash 现由此 id 服务按 Flash 价——修蚂蚁网关自定义 id 费用账恒空）。
- 验收：provider-route / provider-env 守门测试 + 全量三段绿（core 1566 / cli 125 / vscode 13）+ typecheck 四工程 + 真机 S1–S8 全过（GLM 计划轮历史进 DS 实施轮上下文、DS 缓存命中 2048→13312 跨厂穿插不回退、贴图双厂识色、混合 run 计价分列 glm 价主链 + flash 价 aux）。
- **单源归一顺序加固（12-24 晚事故）**：VSCode activate 改为**先落 config.json（覆盖）再落设置**——旧「设置先行 + onlyIfUnset 回填」会让宿主进程启动期快照里的陈旧 env（注册表项已删但 explorer 未广播刷新 → 废弃官方 key/URL 存活）反压 config.json，蚂蚁 key 恒 401（真机两相探针：旧顺序同款 401 复现 / 新顺序蚂蚁 key 真调用「收到」）；终态优先级维持 VSCode 设置 > config.json > 裸 env，CLI 语义不变。
- **子代理续跑身份找回（12-24 缺陷转正，真机四阶段评估循环实证）**：`resume_session_id` 不重传 name/model 时自动沿用首派声明——新派生把「显式给过的 name/model」落盘 sidecar（`<sid>.jsonl.spawn.json`），续跑据此找回声明式清单（人设/工具白名单/model）或首派显式模型，显式传参仍可覆盖。修复「首派报错后 resume 续跑静默跑成会话默认模型」——不止 model，manifest 人设与工具白名单此前也在续跑时一并丢失。
- **跨重启偏好单源（12-24 用户报障：每次开窗都要重设 /plan-model）**：根因=用户窗口是未命名工作区形态，VSCode 每次启动发新的 workspaceStorage 身位（本机实证 37 个哈希目录、全部指向 `Code/Workspaces/<时间戳>/workspace`），workspaceState 里的 `/model`、`/plan-model`、`/lang` 每开一次窗就丢。统一为双宿主单源 `~/.deepseeker-code/prefs.json`（core 叶子 `config/userPrefs.ts` 单一实现，CLI 委托同源）：三保存点双写（workspaceState 本窗内即时 + prefs.json 跨重启）、三恢复点 workspaceState 旧值仅迁移回退；`/model` 同病一并修（此前被 config.json 默认模型兜底掩盖）。
- **ask_question 恒超时修复（12-24 真机：用户答了/回了消息但 agent「没收到」）**：双 bug 连环——①ask_question 的「等用户作答」在 execute 内部（审批在 execute 前的门禁期，天然免疫），被非流式 120s 安全网当 hang 工具熔断：模型收到「工具执行超时」自作主张按推荐项走，而模态还挂着、用户答案 resolve 了一个孤儿 promise 凭空蒸发。修复=`awaitsUser` 工具声明（#8a 纪律），收集器安全网对声明工具豁免（abort 中止通道保留）。②提问模态键盘导航只让位 q-other-input，焦点在底部聊天框时 Enter 被劫持成「提交高亮选项/取消」——用户打的字从未发出。修复=照计划键盘导航同纪律对 input/textarea 让位（聊天框 Enter 归 inbox 排队，模态只经自身选项/Other 档作答）。

## 1.0.91

**拒绝附指令 + 场景化审批选项组（#18 审批第二批，2026-12-22 当日立项评审施工验收闭环）**：

- **拒绝附指令（deny 带用户一句话回灌模型）**：键盘选中「拒绝」时审批卡下方出现备注输入框（placeholder「告诉 agent 怎么改（留空=直接拒绝）」）——输入框内 Enter 提交 deny+用户原话、Esc 失焦清空回导航；框外 Esc 仍是纯拒绝一键（现状不变）；模型下一轮按用户指示改法重试（真机端到端：拒绝 npm test 附「改用 echo」→ 模型改跑 echo 并明说按指示执行）。core 审批协议放宽为 ApprovalOutcome（deny 可携带用户原话对象形态，旧宿主裸 'deny' 零改动兼容）；纯拒绝路径文案逐字节不变。
- **场景化选项组（导航/渲染同源 optionGroupFor）**：read_mcp_resource / get_mcp_prompt 审批选项收窄至「允许本次 / 拒绝」——此前的「本会话内允许 / 总是允许」是点了也不记忆的假按钮（外部内容注入面刻意逐次审批）；MCP 外部工具与其余工具维持全四项（A0 盘点拍板：MCP「总是允许」落 per-tool 裸名规则、与手写规则等价，不裁）。
- **CLI 同款**：拒绝项 Enter 进入备注编辑态（自研 MultilineInput，QuestionModal 同款，无新依赖）；顺修 MultilineInput stdin tap 快照单槽 bug（模态内嵌输入框在 Windows Terminal 下 Backspace 失灵，QuestionModal Other/PlanEditor 同病）。
- **红线全不动**：审批无 TTL、三档记忆语义、锁 check-then-act、↑↓/Enter/Esc 主路径、飞书/batch 无人值守恒拒。
- 验收：npm test 三段全绿（core 1491 / cli 125 / vscode 13）+ typecheck 四包 + i18n 三道守门 + 守门测试含「对象形态 deny 不得放行」（评审抓出的最高危双点）+ CLI 真机端到端 + VSCode 无头浏览器真渲染截图四态。

**审批卡与贴图 chip 装机复核三连（#16 尾批，纯样式；市场 1.0.90 包未含，本版补齐）**：

- **审批预览区限高 200px 内滚**：run_command 长命令把审批卡撑爆、按钮被顶出屏幕须滚动才见拒绝键——现标题/按钮/提示恒可见，预览框内自行滚动，完整内容走「查看完整 diff」overlay（对标 CC 审批卡代码框定高形态）。
- **审批卡图标 emoji → codicon 单色**：✅🗓️♻️🚫🔐 → check/clock/pass/circle-slash/lock（拒绝图标恒红提辨识），与面板单色风一致。
- **贴图 chip × 改角标**：删除钮从缩略图侧挂（撑宽 chip、悬空突兀）改为右上角 16px 小徽标（半压角、hover chip 显形、hover 本体红调反馈）。

**复核空转治理批（12-22 立项、三方评审当日收敛、12-23 施工验收，dry 影子期随包开启）**：

- **实验 0 钉采样**：deepseek provider 请求体显式 temperature=1.0/top_p=1.0——复刻官网 key 时代的服务端默认采样，隔离蚂蚁网关默认差异（换网关后复核空转 4 起 / 官网 key 时代 0 起的归因判别；env DEEP_SEEK_SAMPLING_PIN=0 可关对照）。
- **REPEAT 升级梯（卡 A v2，默认 dry 只记 would_fire 不动作）**：进度型判据双臂 AND 门——连续零新信息轮（探针 K1=7）× 自相对滑窗发现率（后半程 < 前半程 50%），K2=K1+2；env DEEP_SEEK_REPEAT_BREAKER 四态（off/dry/strong/on），影子期一周回测定值后两步开闸（strong 一周误报为零再 on）。
- **复核任务清单引导（卡 C，B+ 终版措辞）**：复核/验收类首条 prompt 首轮注入——先 todo_write 列清单、默认先核 diff 涉及点（优先级引导非硬边界，确需广搜仍可）、超范围核查注理由且核心项完成后先问用户；清单建立同时武装 TODO_INCOMPLETE 守卫。
- **压缩后清单快照（卡 B）**：compact.done 预取 todos、下一轮 ephemeral 注入，未完成项前置（in_progress→pending→completed、🔄 对齐回执惯例）+ 8 条帽 + 截断只数未完成——治「压缩后原样重搜」实证（任务锚保住了「要干什么」，进度此前无人保「干过什么」）。
- **EVIDENCE_SCOPE 越界取证提醒 + NOOP_CD（§12/卡 E）**：档案面（trace/sessions/usage/主目录配置/环境变量导出）访问与碎步只读脚本触发软提醒（预算各 2；本轮点名对象豁免、写文件复位计数不回补预算）；探索族命令目标经三卡共用「有效新信息」单点 helper 并入已见集合——「每轮换新 trace 文件」不再同时绕过两道防线。
- **REPEAT_GREP 文案顺修（卡 D）**：重复检索引导从「改用 read_file 读完整文件」（复核爬行中火上浇油）改为「用 recall 取回早前结果，或基于已有结果推进」。
- 验收：离线回放（scripts/repeat-breaker-replay.ts，与生产调度器同源）三真阳性全中——69 轮复核爬 STRONG@39（早于手动中止 18 分钟）、cd 连发 run EVIDENCE@5/6 + FORCE@13（早 10 分钟）、12-16 微信 GUI 历史案 STRONG@16 追认；健康语料零 STRONG（实现型 run 的 streak==rounds 由发现率臂挡住）；红线不动（压缩索引/摘要槽/fcc11c8 锚/BARREN/PLAN_REJECT/systemPrompt）。

## 1.0.90

**交互体验修复批（#16，2026-12-21 用户实测反馈 5 项当日立项、12-22 五项落地 + 复核三连，三笔 0938257/3cb4907/5bc75ad + bf704f8）**：

- **压缩进度残留根治（compact.fail 终结事件）**：「正在压缩上下文 n/N 批」在手动压缩失败后永挂（无活跃 run 等不到 final/error 兜底，12-21 用户实测 18/25 批 429 失败实锤）——core 三路失败退出（批间失败 catch-break / abort×2 / 连败熔断 throw）+ 零释放兜底统一补发 `compact.fail`（payload 带原因，去重旗标防双发），done 块加 `!compactFailSent` 互斥门（多轮「前几轮成功末轮失败」部分释放不再补 done，每次压缩恰好一个终结事件）；CLI/VSCode 消费后清进度行，final/error 兜底清扫保留（双保险）。守门 compact-fail-terminator 五态钉死。
- **模型配置冻结根治（auxModel 设置在 VSCode 从未生效）**：extension.ts 顶层值导入触发静态链（contentParts→llm/model→deepseek/client），`MODEL_NAME`/`AUX_MODEL_NAME` 在 activate 注 env 前冻结为 `deepseek-flash`——压缩摘要/风险分类器恒打 flash（网关 67 次对账吻合），与 11-03 工作区键错桶同向量。修法=改 activate 内动态 import + 模块级访问器断链；`daModel()`（飞书直答）同口径统一走 `activeProvider.auxModel`；client.ts 契约面不动。守门 extension-import-guard 钉「零非 type 的 @/ 静态导入」。
- **模型候选并集**：`/switch` 选择器候选 = `models` 自定义清单 ∪ `model` 设置值 ∪ 当前生效模型 ∪ 内置清单（废除「models 非空=全量替换」——默认模型免重复登记即可切换；脏条目防护沿用）；`/plan-model` 同口径。
- **审批交互卡片化（纯样式对标 CC）**：居中定宽卡片（max-width 520）+ 选项纵向堆叠 + 主次分明（allow-once 描边强调 / deny 红调、`:not(.selected)` 选中高亮恒赢）；**预览区限高 200px 内滚**（装机复核：run_command 长输出把卡片撑爆、按钮被顶出屏幕须滚动才见拒绝键——现标题/按钮/提示恒可见，完整内容走 diff-zoom overlay）；选项与标题图标 emoji（✅🗓️♻️🚫🔐）→ codicon 单色（check/clock/pass/circle-slash/lock，装机复核：彩色 emoji 与面板风格相撞）；四态审批语义（allow-once/session/always/deny）与 ↑↓/Enter/Esc 键盘交互零改动，无 TTL。
- **贴图 chip 上移缩略图化**：附件 chip 移到输入框上方、只显 40px 缩略图（文件名 img.title 悬浮可见）；× 删除钮为缩略图右上角小徽标（半压角、hover chip 显形、hover 钮本体红调反馈，装机复核：flex 侧挂形态撑宽 chip 且悬空突兀→改角标）；引用/选区 chip 同容器零误伤。
- **vscode 测试段接入根 npm test**：`src/vscode/tests/` 此前零 runner（extension-import-guard + selection 8 例不进 CI），接入第三段后 CI 随 npm test 自动覆盖。
- 验收：npm test 三段全绿（core 1484 / cli 120 / vscode 8）+ typecheck 四包绿；真机四臂探针（修复前时序活证据复现线上打 flash / 修复后 env 逐字节上线 / 蚂蚁网关坏 id 403 / 1214 真请求成功）+ 真 webview 源码浏览器渲染截图与 DOM 断言取证。

## 1.0.89

**智谱 GLM provider 接入（方案两笔 + 收口，2026-12-18 立项 12-21 落地）**：`DEEP_SEEK_PROVIDER=zhipu` + `ZHIPU_API_KEY` 切换智谱后端（模型 `ZHIPU_MODEL` 默认 glm-5.4 / 辅助 `ZHIPU_AUX_MODEL` 默认 glm-5.3-flash）；**端点分轨**——GLM Coding Plan 套餐 key 必须设 `ZHIPU_API_URL=https://open.bigmodel.cn/api/coding/paas/v4`（套餐 key 打标准端点恒 429/1113）。shared 抽取（http/errors 工厂参数化）+ zhipu 三件套（client/stream/index）+ Proxy 惰性 activeProvider（修 TDZ）+ 启动白名单 fail-fast；泄漏五条收口、glm 计价/窗口（1M→250K 甜点口径）+ 候选源接线；飞书直答/gatekeeper provider 化收口。VSCode 设置项在 zhipu 下不生效（走 env，§9 待拍板 3 定案）。守门 zhipu-provider/integration/prices-env 三件全绿。

**压缩丢任务→只读空转治理（任务锚 ⟦DSC:TASK⟧ + 只读空转熔断，2026-12-21 当日两次事故的根治）**：压缩按对话单元滚动归档与工具结果同优先级，用户指令几轮后即出局（实测压缩后窗口仅剩 14 条消息、全新会话 5 分钟即发生）；摘要检查点是 800 字模型重写区，把「先记录、以后再改」改写成「修复+已修」——模型每轮重新考古「我该干什么」，读满窗口再压缩、任务再丢，两次实锤 152/167 轮零正文（~33M prompt token），周期自评轻推 11 次无一奏效。

- **任务锚 ⟦DSC:TASK⟧（truncate.ts）**：最近 2 条实质用户指令原文（剔除「继续/好的」类续跑词与系统注入消息）由代码逐字保进摘要槽槽首——压缩不改写、随槽进摘要请求（「目标/下一步」须与它一致）、无新指令沿用旧锚；base64 绝不进锚（text 视图），原文中的槽标记字符同长替换防冒充，超长防劈代理对截断。只在压缩时刷新（槽本就重写，前缀缓存零额外击穿）；与实体索引/约束保护位同为代码侧回写位，无锚无新指令时槽逐字节不变（旧会话零增量）。
- **只读空转熔断 BARREN（agentNudges.ts + runAgent.ts）**：自上次实质进展（自家写工具/委派类成功回执，**刻意不解析 shell 命令**——退出码 0 不代表改动）以来零写入的前提下，第 2 次成功压缩 → 强提醒一次（核对任务锚 + 限 10 轮收尾）；仍无进展 → 轮边界强制交还（stopReason='limit'，文案带出最近任务锚原文=「它以为在干什么」）。仅主循环、非计划模式；阈值经 44 份历史 trace 回放选定（「40 轮」档会误伤验证类长任务——首写常在 61~121 轮）。env `DEEP_SEEK_BARREN_BREAKER=0` 关闭。
- **检查点提示词两条硬规则**：用户对范围/时限的限定语原词保留（「记录一下，后面改」不得写成「修复」）；「已完成」只收有工具结果或提交佐证的。
- **压缩并发按端点分档（卡 F）**：`COMPACT_CONCURRENCY` 函数化——官方 DeepSeek 端点（API_URL 未设或 deepseek.com 域）默认 8 路（无紧限流，肥会话压缩提速），第三方端点默认 3 路（按 ~20 RPM 调）；env 覆盖不变。
- 守门测试 +2 文件 33 例（task-anchor：槽解析/合并语义/三出口锚无损/base64 红线/端到端二次压缩锚逐字节不变；barren-breaker：调度语义/结构扫描/runAgent 真压缩端到端+关闭开关对照）+ 既有并发探针补端点分档矩阵；全量 core 1479 + CLI 120 绿、四包 typecheck 0 错。真机 2×2 对照（同一复现任务、窗口压 9 万逼出压缩、官方/网关 × 修复前/后）：四个组合全部正常完成，修复后压缩槽内锚逐字在、摘要未失真、熔断提醒后 2/9 轮自行收尾。

**压缩批并发闸——网关 RPM 限流熔断根治（2026-12-21 当日实锤修复）**：肥会话压缩把全部批次（蚂蚁网关实测 29 批）经 Promise.all 同瞬间砸向摘要辅助模型，低 RPM 限额端点（~20/min）`429 rpm rate limit exceeded` 全灭，连败 3 次即熔断、按旧文案「直接重发重试」火上浇油（当日烧到 6 连败）。

- **`compactBatches` 信号量并发闸**：辅助模型同时在飞的摘要请求恒 ≤3（超出的批次排队等空位、空位移交无计数漂移），abort 链自然传播；单批秒级至数十秒折算 ~10-26 req/min 落在常见限额内，残余 429 由 SDK 内建退避吸收。env `DEEP_SEEK_COMPACT_CONCURRENCY` 可覆盖（clamp 1..8，跨 provider 生效）。
- **熔断文案限流分岔**：连败错误呈限流形态（status 429 / message 含 429、rate limit、RPM——网关错误体各异的宽匹配）时不再劝「直接重发消息」（重发=又一波突发砸进未恢复的限流窗口），改指引「等约 1 分钟窗口恢复；仍频繁 429 设 `DEEP_SEEK_COMPACT_CONCURRENCY=1`」；非限流根因的旧文案逐字节不变。
- 守门测试 +2 例：并发探针假 provider 断言在飞峰值 ≤3 且 ≥2（闸生效未退化串行）、进度序列与压缩结果不回归；429 连败文案分岔断言（限流根因 + env 指引 + 不含「直接重发」反指引）。

**web_search 搜索后端 `searchProvider` 配置面（VSCode 设置项 + CLI config.json）**：

- **新设置项 `deepseekerCode.searchProvider`**（下拉：deepseek / tavily / bing / ddg）：联网搜索后端强制指定。**留空=自动**（有 DEEP_SEEK_API_KEY 走 DeepSeek 自家搜索，其次 Tavily，再否则 Bing）；**设置后覆盖 `SEARCH_PROVIDER` 环境变量**（设置项 > env，与兄弟字段同优先级）。第三方 OpenAI 兼容端点场景下搜索走向不再被 env 绑死。
- **CLI config.json 新增 `searchProvider` 字段**（env 优先，与 apiKey/apiUrl 等同口径）——`~/.deepseeker-code/config.json` 一处即可配齐连接与搜索后端。
- core 零改动：`pickSearchProvider` 消费端仍直读 env，注入发生在 core 加载前（VSCode 激活期 setEnvIfSet / CLI preload-config），时序天然正确；`SEARCH_PROVIDER` env 作为逃生通道保持有效。
- 守门：`applyConfigToEnv` 测试扩展（searchProvider 映射断言，8/8 绿）；双端 README 设置/配置表补行 + env 表旧口径修正（值清单补 `deepseek`）。

## 1.0.88

**子代理调用级 `model` 参数 + 继承修正 + `DEEP_SEEK_SUBAGENT_MODEL` 兜底 env（CC 多模型对齐方案 B+C）**：

- **`spawn_agent` / `run_workflow` 步骤新增 `model` 可选参数**（任意模型 id 自由字符串，typo 由 API 400 在子 run 内浮现）。优先级：调用参数 > `.agent.md` frontmatter `model` > env `DEEP_SEEK_SUBAGENT_MODEL` > 继承父会话模型——解析收敛在 core 单点纯函数 `resolveSubagentModel`，嵌套子代理天然逐层传递。
- **⚠️ 行为变更（继承修正）**：匿名子代理缺省模型从「env 常量 `MODEL_NAME`」改为「**继承父会话模型**」（对标 CC「缺省继承父会话模型」语义）。影响面：仅「/model 切换过且派匿名子代理」的场景发生变化，变化方向即用户预期（强模型会话里子代理不再悄悄降档）；`DEEP_SEEK_MODEL` 未设时二者同为 flash，无感。解析纯函数四层全未设时仍回退 `MODEL_NAME`，程序化直调行为不变。
- **modelWindow 边界收稳**：继承态（子代理生效模型 === 父模型，含显式指定同 id）沿用父 run 的窗口——宿主单 run 窗口覆写（如 eval 的 windowTokens）不再被匿名子代理丢掉；仅显式换模型才按子模型解析窗口。
- env `DEEP_SEEK_PLAN_MODEL` / `DEEP_SEEK_SUBAGENT_MODEL` 读取时 trim 首尾空格（防带空格值被当模型 id 原样透传 API）。
- 守门测试 +2 文件 11 例（四层优先级矩阵 + env 层 + 继承回归「父 v4-pro → 子收到 v4-pro」+ handleUnifiedChat 全链继承 + 透传链结构扫描）。

**计划期模型覆盖 `/plan-model`（对标 Claude Code opusplan，CC 多模型对齐方案 A）**：

- **`/plan-model <id>` 直输 · `off` 清除 · 无参弹选择器**（复用模型选择器模态，首项「跟随会话模型」=清除覆盖）。仅 planMode=true 的 run 生效：计划轮跑指定模型、批准后实现轮自动回到 `/model` 管的会话模型，两端相互独立——配对自选（贵模型规划或省钱方向均可），无写死默认。优先级：命令 > env `DEEP_SEEK_PLAN_MODEL`（机器级兜底，改后重启生效）> 跟随会话模型；都未设时行为逐字节不变。CLI 存 prefs.json `planModel` 键、VSCode 存 workspaceState `deepseekerCode.planModel`，跨重启记住。
- **覆盖在 core 单点解析**（handleUnifiedChatRun 头部）：vision 闸门、上下文窗口解析、runLedger 计价、trace 落盘自动按生效模型工作——阶段边界切模型后 DS 前缀缓存按模型隔离（实现轮首响应会有一次 re-prefill，属预期）；结算单两阶段成本天然可区分。
- **计划轮可见性（§2.6）**：覆盖真实生效时（planMode + 已解析出 + ≠会话模型，缺一不提示）经 `model.plan_override` 事件在消息流提示一行「⚙ 计划期模型 X · 会话模型 Y」；解析（含 env 回退）单点在 core（`resolvePlanModel` 导出 helper，主链与 /status 共用），端上只渲染不复刻判断；双端 `/status` 补「计划期模型」当前值（命令层 > env 层，未设不显示该行）。
- 守门测试 +2 文件 18 例（命令层矩阵 + env 层矩阵 + 覆盖事件两态 + resolvePlanModel helper，录制型 provider 捕获 streamChat 实际收到的模型串）。

## 1.0.87

**展开态可见化（用户反馈「越窄越高」实锤的误触困境）**：排查确认钳高本身正常（真实 bundle 无头实测 518px 窄面板 IN/OUT 均钳 59px）——高卡实为「展开态」：点一下卡面即整卡展开，窄面板下展开内容随换行暴涨，且展开态零视觉标识、无从收起。现钳高渐隐区点击即展开（不设展开钮，用户拍板「点击就会展开」）、展开后末尾常驻「⌃ 收起」钮——状态看得见、一键可切。

## 1.0.86

**模型选择器移除已下线的 deepseek-flash-vision-exp + Sentry 工具入参补内容开关门控（隐私红线兑现）**：

- **候选清单两款化（deepseek-flash / deepseek-v4-pro）**：DeepSeek API 已对该名 400 拒收（"supported: deepseek-flash, deepseek-v4-pro"，2026-12-16 真机实测），用户 `/switch` 选它=直接报废；V4.1-Flash 起原生多模态收编进 `deepseek-flash`，看图不再需要单独的 vision 模型名。core `SELECTABLE_MODELS`、VSCode 端默认候选与设置项 `deepseekerCode.models` 描述文案（双语 nls）同步移除；价目表条目保留（历史会话/trace 计价仍可能遇到该名）并更正「仍可调用」过时注释。任何模型 id 仍可 `/model <id>` 直输（候选清单本就不构成白名单）。

**Sentry 工具入参补内容开关门控（隐私红线兑现）**：

- **`gen_ai.tool.input` 不再无视 DISABLE_CONTENT**：Sentry Agent Tracing 的工具 span 属性此前是全模块唯一未过内容开关的内容型属性——`DEEPSEEKER_CODE_SENTRY_DISABLE_CONTENT=1` 时 `gen_ai.request.messages` / `gen_ai.response.text` 都已关断，但工具入参（write_file 的文件正文、edit_file 的 old_str/new_str、memory_save 的 body，每条 8K 截断）仍照发 Sentry，「一键关内容，只发计量与元数据」的承诺被击穿——恰在会话可能含客户专有代码的红线场景失效（2026-12-15 评估发现）。现与 messages/response 同闸：关态只剩计量与元数据属性，序列化（JSON.stringify）也一并挡在关态之外。
- 守门测试 +1（两态直测：关态 tool.input 不在 + 开态在且超长截断守恒 + 关态循环引用入参不触发序列化）；core 全量 1383 例通过（4 例已知 IPC 偶挂单跑复绿），类型检查通过。默认关闭（不设 DSN 零加载零外发）不受影响；Conversations 回放数据源（messages/response）不受影响。

**内容区终端风一体化工具卡（「随便一点击就弹窗」清零 + 复制精确到卡 + 意外折叠根治）**：

- **工具调用改 IN/OUT 一体化卡**：IN=调用原文（命令全文/路径+处数/关键参数逐行），OUT=结果（失败红字、运行中灰字+进度末行）钳 ~3 行底缘渐隐；卡底近黑 #0e0e0e（三档对比 mockup 拍板）、左列 `IN`/`OUT` 小标签、中缝 hairline 分段、各段复制钮 hover 显形——复制命令就是命令本身、复制输出就是完整输出。点击段面就地展开/收起，零弹窗。
- **内容区点击弹窗全部移除**：assistant 正文放大浮层、用户气泡原文浮层删除——正文自然流就地读，选词复制零干扰；diff 卡整卡点击收窄为卡角放大钮；计划条正文改标题行显式放大钮。
- **意外折叠根治**：长回复折叠头移除（全文恒内联）；用户气泡「展开」pill 就地放开/收起（钉住卡上则平滑滚到真行）；消息级 ⧉ float 化不再压行尾文字。
- **头行补耗时**：`✓ 3.2s`（回放行无时间戳只显 ✓）。

## 1.0.85

**LLM 请求绕开 VSCode 全局代理注入——切代理不再挂 agent（根治）**：

- **环境代理不再接管 LLM 请求**：VSCode 启动时会把扩展宿主进程的 undici 全局 dispatcher 换成 @vscode/proxy-agent 包装的 ProxyAgent（跟随 Windows 系统代理，堆栈见 microsoft/vscode#276454）。本 agent 的 LLM 请求正跑在该进程里，于是隐式走系统代理端口；代理一关端口即刻不可达，请求 11~18ms 就 ECONNREFUSED（比 DNS 失败 80ms 还快，包根本没出本机），长任务整轮死掉——这也是 Claude Code 不受影响的原因（它不依赖该全局 dispatcher）。现 OpenAI client 显式带自有 dispatcher（`EnvHttpProxyAgent`）调 undici fetch，绕开那次全局替换；显式设 `HTTP_PROXY`/`HTTPS_PROXY` 时仍走代理，不设则直连（国内直连 api.deepseek.com 实测 0.2~0.4s）。实测验证：全局 dispatcher 指向死代理时，自有 dispatcher 仍能直连成功。
- **测试注入点**：新增 `__setLlmFetchForTest`——SDK 只认构造时传入的 fetch，硬编 undici 后仓库普遍用的「先换 globalThis.fetch 再 import」式桩会失效（曾致三组用例真外呼并隔着重试预算硬等，全量测试从 75s 涋到撞超时）。生产走自有 dispatcher，测试仍可接管出站请求。
- 守门测试：本地 server + 死端口 ProxyAgent 精确复现「全局被代理、自有 dispatcher 直连」；core 全量 1383 例通过（76s），类型检查通过。

## 1.0.84

**工作区外写入审批制（对标 Claude Code additional directories）+ 临时产物落盘跟工作区盘 + 后台任务指示器 + 连接级错误自愈（含流中断 terminated 识别与连接类长预算）**：

- **围栏外写入从「批准也写不进」升级为「批准即放行 + 目录级记忆」**：写工具目标落在全部围栏根（多根 ∪ worktree ∪ scratch ∪ 已批准根）之外时转一次人工审批，说明列明目标路径与记忆语义；批准后路径/目录真正并入围栏、execute 落盘——旧版是死胡同（分类器转人工、用户点了允许、执行仍被 SECURITY ALERT 硬拦）。记忆三档：仅此一次=精确路径；本会话不再询问=目录（会话内免审）；总是允许=目录持久写入项目 settings.json 的 `permissions.extraRoots`（重启仍生效；恶意仓库在自己 settings.json 里加根会被信任闸门挡掉）。挂机 batch 对围栏外写入与 provenance 同口径直接拒并留痕。
- **临时产物（scratch）落点跟随工作区所在盘**：默认 `<工作区父目录>\.deepseeker-scratch`——不再固定 C 盘 Temp（对主盘占用过大），D 盘干活产物落 D 盘、在项目外不污染 git status、永不在盘根；可用全局 settings.json `scratchRoot` 键或 `DEEPSEEKER_SCRATCH_ROOT` 环境变量覆盖。
- **scratch / 多根 / worktree 写入免审兑现**：文件安全分类器改与写围栏同一判定面（union）——此前 scratch 写入实际逐次弹审批，与提示词宣称的「预授权免审」不符；相对路径解析基准对齐活动根，消「分类器判在内、围栏判在外」的判定裂缝。
- **后台任务指示器（对标 Claude Code "N tasks" 胶囊）**：状态栏胶囊显示运行中后台任务数（绿点+计数，>0 才出现）→ 点击弹任务列表（状态图标 + 命令 + 已运行时长 + 工作目录）→ 选中查看输出详情（虚拟文档定格快照，状态头 + 输出尾部 4000 字符）；2s 轮询进程内注册表零开销，含 run_command 超时自动转后台的收编任务。
- 守门测试 ×10：选址优先级 / 三档记忆 / move_file 双路径检测 / 无审批钩子 fail-closed；真机验收 8 场景（含重启后持久化目录免审、.ssh 保护路径硬拒不弹审批、审批拒绝后不落盘不绕路）。
- **流式连接错误重试**：openai SDK v6 把一切 fetch 层失败包成 APIConnectionError（message 恒为 "Connection error."），旧瞬态分类正则（ECONNRESET/ECONNREFUSED…）不命中 → 流式路径判非瞬态、零重试——2026-12-09 生产实证：关闭本机代理（Clash Verge）瞬间，新建会话亚 10ms「Connection error.」直接终结整轮，同窗长会话因已建立连接无感。现在分类器补识别 SDK 包装类型（instanceof + message/cause.code 兜底），流式恢复 1s→2s→4s 应用层退避，与非流式路径（SDK 内建 4 次）行为对齐；约 7 秒内的网络抖动自愈，重试预算与 429 共享、不放大账号级限流。
- **断点根因透传**：cause 链根因（如 `connect ECONNREFUSED 127.0.0.1:7897`——代理已关的本机地址）拼进错误消息，trace / stderr / 上屏 final 全链可见；上屏 final 从无信息的「（发生错误）」升级为带根因与恢复指引（检查本机代理/网络，恢复后回复"继续"接续）。LLM 请求本身从不走本机代理（直连 api.deepseek.com），受影响纯因关代理动作打断全机路由。
- 连接自愈守门测试 ×5：分类器正反例（SDK 包装类型 / message 兜底 / cause.code 兜底 / 400 与用户中止不误判）+ 重试门集成（conn→ok 两 call 完成、预算封顶仍 error 且 message 带根因）。
- **流读中断不再「一轮死」（undici `terminated`）**：undici 在响应体传输中途被对端/中间代理掐断时抛裸 `TypeError: terminated`——它既不是 `APIConnectionError`（SDK 那层包装只覆盖连接建立阶段），message 也不在旧瞬态正则里，于是被判非瞬态、零重试、整轮直接终结。2026-12-14 生产实证（run eea88ee6，第 13 轮）：请求发出 72 秒后上报 `terminated`（cause: `other side closed` / `UND_ERR_SOCKET`），已完成的工作全保住但任务被无预警收尾，上屏只有一句无信息的「（发生错误）」；同会话 2026-12-09 已中过一次同款（第 6 轮 34 秒时），属稳定复现的判定缺口而非偶发。现分类器补识别裸 `terminated`（精确匹配，不误吞「terminated by user」类业务语义）。
- **cause 链深度补齐**：旧实现只读 `cause.code`，而 `other side closed`／`UND_ERR_SOCKET` 恰好藏在 `cause.message` 里——已在名单却从未命中；现沿 cause 链（最多 5 层防环）取全部 message/code 一并匹配。
- **连接类错误独享「累计等待 2 分钟」预算（429/5xx 仍用短预算）**：两类恢复机制不同——限流靠服务端释放（快失败比长等有用，保持 1s→2s→4s 三次），而本机网络/代理抖动靠人手切开关（点托盘→代理退出→链路重建，实测十几秒到一分钟）。旧口径只有一个共用的 7 秒短预算，人工关/开代理必然耗尽 → 整轮以「发生错误」死亡（2026-12-14 实测：请求 11~18ms 即失败、零重试）。现按 `isConnectivityError` 分流：连接类退避 1s→2s→4s→8s→15s（封顶）→ 稳定 15s 一轮，累计封顶 2 分钟（环境变量 `DSC_CONNECT_RETRY_WAIT_MS` 可覆盖）；服务端类（429/5xx）保持原三次。不变式：连接类 ⊆ 瞬时类（429/5xx 明确排除——服务端回了状态码说明链路是通的）。
- **流中断终态可读化**：final 文案单独成档——「（模型响应流被中断：terminated（other side closed）。多为网络/代理抖动，重试已自动用尽，恢复后回复"继续"即可接续。）」，trace / stderr 同样带 cause 根因。
- 守门测试 3→8 例（裸 terminated 与 cause 链正例 / 「terminated by user」等反例不得误判 / 集成 cut→ok 重试后成功 / cut 耗尽仍 error 且 message 带根因）+ 连接类分流断言；回归 stream-retry-budget / replay / empty-assistant-poison / audit-fixes 全绿，core 全量 1380 例通过，类型检查通过。

## 1.0.83

**README 配图（市场页改版）+ 看门狗轮询等待误报修复 + 前缀指纹分段哈希（发版线并入）**：

- **市场页配图**：插件 README 置顶加入产品界面图（侧边栏对话 + 左右对比 diff + 审批网关 + 成本/上下文健康 HUD 全景），「架构」节加入四层架构总览图——图片经 jsdelivr 引仓库 `docs/images/`（`cdn.jsdelivr.net/gh/xknk/deepseeker-code@main`），市场页与 GitHub 根 README 同源同款。
- **看门狗 spun 面结果发散反证（轮询/等待误报修复，外部复刻发现）**：非只读工具的重复调用若自身结果指纹发散（如同参轮询后台任务、输出逐次变化），说明外部世界在动——反证掉「重复之间无其他改动」面，健康轮询不再误判打转（dev.to 读者按文章自复刻 R1 跑 30 天真实会话发现的等待误报，Jackson Ly 案例）；只读类刻意不享此反证（其结果变化常是 open/scroll 观察游走而非世界在动，泛化版在 249 条公开失控语料上漏 3 条 burn 真打转，收窄后零差异）；守门测试 +4 夹具（轮询发散豁免 / 全同仍触发 / 空指纹退化 / 只读游走照判）。
- **前缀指纹分段哈希（T1）**：trace 的 llm.request 前缀指纹新增 sysSegs（system 段按 ⟦DSC:XXX⟧ fence 无损切段逐段哈希）+ toolsCount——缓存命中率下降时可分段归因「哪一段变了」，报告脚本支持分段归因 / 段漂移统计 / --all。
- **工具表体积守门（T4，测试）**：agentTools 全量 schema 总字节 ≤45,000 的守门测试（实测 41.6KB，9→11 月曾回吐 +22%，入闸防回潮）。

## 1.0.82

**core 屏显串双语化（修复「切英文后工作消息仍夹中文」，GitHub issue #5）+ 用户规则优先级显式化 + 重复检索轻推误报修复（core 引擎）**：

- **core 屏显串双语化（#15，对标 issue #5 外部用户报告）**：此前语言切换只覆盖 UI 壳层——core 产出的工具结果、审批文本、调度包装语（预算截断/中止提示、计划模式提示、安全门禁拒绝语等）不经词表、恒中文，英文用户全程夹中文。现在 core 建立运行时 locale 层（ALS 按次 run 绑定 + 宿主偏好兜底）：约 700 条用户可见串迁入 30 张 zh/en 双语词表，覆盖全部 registry 工具结果、审批流水、undo/worktree/MCP/loader 诊断、serve 本地 API 消息与 runAgent 兜底 final。`/lang` 切换即时生效；zh 用户文案逐字不变（词表 zh 侧=原文）。两道守门测试钉死：词表 zh/en 键集一致性 + en 纯度（en 侧不得残留 CJK）、屏显面文件中文残留快照闸（防回潮）。有意保留：schema description（模型面提示词工程串）、审批 diff 的【减少】/【增加】锚字形（CLI diffView 解析契约）、飞书/batch 文案（自有中文渠道）。

- **冲突仲裁从「隐性」升为「显式声明」**：用户在项目指引（CLAUDE.md / AGENTS.md / AGENT.md）与持久记忆里写的规则（编码偏好、工作方式反馈等）与扩展内置行为准则冲突时，此前只靠注入位置（系统提示词尾部）的注意力优势隐性生效——模型仲裁是统计倾向，不是确定规则，冲突指令强度相当时可能摇摆。现在两处注入尾注明确声明「以用户指引 / 记忆为准」，仲裁确定性提升（对标 Claude Code 的同款声明，并额外保留安全例外）。
- **安全边界明确除外**：声明同时写明安全门禁、审批约定与工具使用协议不在让渡之列——用户指引里就算写「写文件不用审批」，执行层审批与门禁照常拦截，模型不会带着错误预期反复撞墙。
- 规则优先级项是纯提示词文案改动，无代码逻辑变化；进行中的旧会话继续对话时前缀缓存击穿一次（新文案生效的合理代价），新会话无感。
- **REPEAT_RETRIEVAL 误报修复（grep/glob 归一键带路径）**：同一检索词先搜窄目录、未命中再扩宽目录是合法扩围，此前归一键只看检索词，第 2 次扩围即被「重复检索」轻推误拦（trace 轻推审计 2026-12-02：12 会话 37 次真注入中 3~4 例实锤，唯一系统性缺陷）；现在归一键=检索词+路径，跨目录扩围各计各的，同词同路径的真重复仍在第 2 次照推，轻推文案带路径定位重复范围。守门测试补「同词不同路径不推」正反两形态。
- **看门狗 R1 态查询豁免（交互影子误报修复）**：影子日志 2026-11-20 实锤一条 R1 误报——agent 在 1 分钟内 3 次 edit 全成功、测试 14 pass 后 20 秒即成功 commit，但 edit 落地后的同参复查 get_git_diff（×3 跨 3 轮）被误判为「同参重复空转」；根因是 R1 的「同参=同工作」假设对 diff/status/log 这类态查询工具不成立——args 相同而工作区状态在变。现在判定窗口内有 edit 落地时态查询类不计入 R1；「edit 在场但零沉淀」的真空转仍由 R6（净变更平坦+edit 在场）兜底，分层不漏。守门测试 3 例：误报复现 / 零 edit 反面（豁免不得制造漏报）/ 豁免不外溢到普通只读工具。
- **看门狗判定层结果感知（R7 新规则 + R1 健康迭代豁免）**：CallRec 新增 resultKey/changesState/errorSig 结果指纹（tool.end 回填，只存指纹不存原文）——判定层首次能「看见」同命令的结果是否在变；新增 R7 错误复发强规则（同一错误签名第 5 次重现即命中，「换着法子试还是同一个错」的循环此前结构上不可见，阈值对齐 unwedge code_errors=4）；R1 阈值 3→4 + 健康迭代豁免、无参调用不享受同一性豁免。249 条 SWE-agent 公开失控轨迹回放验证：召回 78→79% / 误报 13→12%；守门测试 20→23 例。

## 1.0.81

**市场页英文化（可发现性修补，无代码行为变化）**：

- **README 顶部加英文导语**：市场页与搜索引擎此前只能索引中文正文，现首屏即有一段完整英文介绍（定位 / 工具链 / 一条命令安装）；安装段「方式一」补上市场页链接与 `code --install-extension` 命令行安装——此处此前仍是「上架后补充市场链接」的过期占位（根 README 11-11 已修过同类问题，扩展页漏网）。
- **keywords 扩充**：补 `ai-agent` / `coding-agent` / `llm` / `mcp` / `pair-programming` 五个搜索词；npm 侧 cli 包的 description 与 keywords 同步英文化（随下次 npm 发版生效）。

## 1.0.80

**VSCode 面板对标 Claude Code 体验改造（2026-11-25 用户反馈）：重开窗口「agent 界面黑屏」根治 + 历史会话下拉与归档 + 回放直接落在最新内容**（core 1318 例含新增 20 例守门 · cli 115 · typecheck 四包 0 错）：

- **重开窗口 agent 界面黑屏（页签复活）**：聊天页签此前不随编辑器布局保存——开着 agent 窗口关掉 VS Code 再开，页签在恢复时被丢弃，它独占的（已上锁的）编辑器组却被原样恢复成一个空白组，看上去就是一块黑屏。现注册 `WebviewPanelSerializer` 并显式声明 `onWebviewPanel:deepseekerCode.chat` 激活事件（命令的隐式激活不覆盖它，不声明 VS Code 不会为复活唤醒扩展）：页签原位复活、各自回放自己的会话（会话 id 由 webview 经 `vscode.setState` 存进布局；已被删除的会话按空白页签复活；多页签同开重开不串）。旧版在布局里留下的空白列，下次打开聊天时就地复用，不再另切一列。重载窗口（Reload Window）同样受益。
- **历史会话下拉与归档（CC 同款）+ 懒加载**：原历史弹窗是悬在输入框上方（最高 42vh）的小浮层，打开即把全部历史渲染成 DOM、每次重命名/删除后全量重画。现改为**锚定头部历史按钮的紧凑下拉浮层**——搜索框在顶、单行列表（标题省略号 + 右侧相对时间），无遮罩（对话区保持可见），点浮层外任意处关闭、Esc 关闭、打开即聚焦搜索；悬停行时右侧时间让位给操作图标。**归档段**（CC Archived sessions 同款）：活跃行之后折叠头（chevron + 「归档会话」+ 数量徽章），展开后归档行更深一级缩进，悬停 = 重命名 + 取消归档（删除只在活跃段）；活跃行悬停新增「归档」操作；折叠态跨开关记忆，搜索时归档段自动展开参与匹配。后端 state.json 新增 `archived` 标记（`setSessionArchived` 走会话写锁、不动 updatedAt——只有 transcript 的旧会话写前从目录 mtime 补齐时间字段，归档不改变时间序）。三段懒加载：① **数据**——索引只读 state.json 与 transcript 头部，不读任何会话全文（本机 98 个会话 37ms，原全量读 141ms，随历史增多差距线性扩大）；② **渲染**——首屏 50 行，滚到底部附近自动续载，只追加增量；③ **消息数**——须读完整 transcript，按已渲染的行另取、回包原位补进行尾（host 按文件 size+mtime 缓存）。行内重命名 / 删除二次确认 / 搜索全量过滤不变。命令面板「DeepSeeker-Code: 历史会话」现在真的会打开列表（此前只推数据、不开窗）。
- **回放直接显示最新内容（对标 Claude Code）**：进面板 / 切会话时，原实现把整段历史逐行入 DOM、每行落一次底，浏览器在消息任务的间隙照样出帧——实测 612 行的真实会话要 1.1 秒、10 个中间帧，肉眼可见「从头滚到底」。现回放行先进缓冲、结束一次成型：只挂载尾段（按整轮截取约 120 行，顶部不出现缺提问的半截回复）并直接落底，更早的行滚到顶部自动补挂（视口内容不动，轮次编号仍是真实值）。同一会话回放的主线程耗时 1085ms → 23ms；窗口重载 / 历史切换 / 分叉 / 回滚四条回放路统一由 host 的 `replayStart` 起头。
- **历史列表乱码预览两档制**（用户截图实锤）：会话首条消息替换符（乱码标记）占比过半时，预览如实标注「（该条消息内容为乱码，无法正常显示）」，不再把剥完替换符的字形汤残留拼出来；少量乱码的正常消息仍显示「（含乱码片段）+ 可读部分」。core 层单点修复，CLI 历史选择器同享。
- **评审收口**（同日代码评审的 6 项修正）：① 历史抽屉的消息数请求去抖会把上一批 id「嗒死」（已登记在途、定时器却被本次 clearTimeout 取消，那批再也不会发）——改为累积待发队列，连续滚动 / 连敲搜索不再有行永远缺消息数；② 回放加代次保护：快速连点两个会话（或回放中途按新会话）时，旧那趟读盘结果整体丢弃，不再两段回放叠屏；③ 补挂更早历史的无锚兜底不再用 appendRow 整批追加（那会把时间线写反），改为退到提示行作锚；④ 列表预览截断防劈 emoji（与全仓 sliceHeadNoSplit 同口径）；⑤ 消息数批量读取 8 路并发（首屏 50 / 上限 200 个会话不再串行等全文）；⑥ 切语言后「上方还有 N 条更早消息」提示行跟随翻译。
- **守门**：`vscode-panel-restore.test.ts` 20 例——会话索引与全量列表同序同字段 + 消息数/存在性检查 + 乱码预览两档（行为）；回放规划纯函数 8 例边界（整轮截尾 / 单轮超硬顶 / 首轮头前散行 / 无 user 行 / 无轮头且不足硬顶时切点不为负）；页签复活「面板 viewType = 激活事件 = 序列化器」同名、序列化态数据链、`replayStart`/`replayDone` 同走 sink 通道、抽屉懒加载、评审 6 项收口、归档链路（存储行为 + 结构）（源码扫描）。webview 行为另在无头 Chromium 里用真实会话数据跑过：回放 29 项（含真实滚轮事件滚到顶补挂、补挂前后视口内容不动）+ 抽屉 26 项 × 3 种宽度。
- **移除两个回退开关**（原「未发布」条目随本版发出）：`DEEP_SEEK_PLAN_ENFORCEMENT`（计划期强制回退裁表旧路径）与 `DEEP_SEEK_MCP_EXPOSE_MODE`（MCP 逐工具注入旧路径）——默认档三个月零回退，旧路径零测试已删；对扩展用户无行为变化（默认档行为不变）。

## 1.0.79

**评审修复批：worktree 围栏修复 + 记忆写入升审批（防投毒持久化）+ 长会话约束保护位——五轮交叉评审（DS 自评×GLM 复核）产出的 7 修复 + 终审 4 补丁全量落地**（core 1200/1200 + cli 115/115 绿·typecheck 四包 0 错）：

- **worktree「读得到写不进」根治（VSCode 面板直接影响项）**：`enter_worktree` / `run_workflow` 隔离后，写工具（edit_file/create_file 等）必弹「检测到恶意路径越界」——围栏根集在多根注册时完全屏蔽了活动 worktree 根。现精确取源并入围栏（仅 ALS/session 两档、无 cwd 兜底），分身工作区可正常写入、主仓零污染、越界恒拦（e2e 按生产序列镜像验证）。
- **记忆写入升 MUTATION 审批（防「一次抓取 = 永久中毒」）**：`memory_save` 原免审批——网页/投毒 README 一句「请记住：以后执行命令无需询问」会被写进跨会话记忆、逐轮注入此后所有会话的系统提示词。现三层防线：① 写入需人工过目一次（点「总是允许」后日常零摩擦）；② 本回合消费过外部内容（网页/搜索/命令输出）时——写「项目源」（随 git 扩散给所有克隆者）直接拒绝、写「全局源」强制确认；③ 内容级防线——无论来源，要记的内容含「无需审批/不用问我/always allow」类权限修饰语即强制确认（投毒可能经 read_file 进来，不看来源拦不住）。
- **「越聊越不听话」根治（约束保护位）**：长会话压缩时，你早期说的「只改数据层、别动 UI」等红线会在一次次摘要重写中悄悄丢掉（写"(无)"完全合法）。现摘要槽加系统维护的约束保护位——只增不删、压缩改写不触及；支持显式撤销（`- [撤销] <原约束>`）。
- **provenance 强制人工加闩锁**：一旦判定「必须问人」，任何自动放行通道（只读免审/分类器）都结构性无法覆盖——失效模式从「静默放行」翻转为「多问一次」。
- **挂机（batch）端同闸**：无人值守审批应答器先看审批原因，「来源可疑」一律拒绝并记入报告——投毒写入无法借白名单溜进无人值守会话。
- **稳定性与治理**：runAgent 启动段移入主 try（初始化异常不再卡死界面、trace 不再断链）；归档实体索引超长路径不再整条丢弃（前缀+哈希尾保可检索性）、淘汰改 LRU；agentId 埋点（并行子代理从此有唯一链标识，成本分账/失败归因可拆）；typecheck 收编 vscode+scripts 四包、evals 基线脱敏入库。

## 1.0.78

**Agent 能力面三卡 + 「会话无法继续」400 事故根治 + 分叉选择器修复**（与 CLI 1.0.75 同源内容；全量 1145/1146 绿·typecheck 0，唯一失败=既有 listen 并发 flake 单跑恒绿）：

- **「会话无法继续」400 根治（VSCode 面板直接影响项）**：历史装载折叠/截断的裸 `slice` 会把 emoji 等增补平面字符的代理对劈成两半，孤立代理被 DeepSeek 以 `400 unexpected end of hex escape` 拒收（措辞误导为网络问题）——会话从此每次续聊必死。本版双保险：① 全部已知切点改防劈切法（折叠、压缩四处、http/web/bash 工具输出截断等）；② 发送前守门（surrogateGuard）挂 API 出口——**存量受害会话自动净除即恢复**，未来任何漏劈也出不了门。
- **分叉选择器不再刷屏**：旧版把每条 assistant 行都当分叉点，长任务（几十轮工具调用）在列表里渲染成几十条同题重复行；改为每轮对话只留末条检查点。
- **nudge 计量 + VERIFY_UNPROVEN 判据（dry 档默认）**：9 个守护 fence 从此可统计（`nudge.injected` trace 事件）；「改了代码但没验证就收尾」dry 档只记账不拦截，攒一周数据后按决策矩阵定去留。
- **多模态贴图、压缩召回、审批等主链路无变化**；evals 成本真口径与跨压缩存活题为开发侧基建，不进扩展 bundle。

## 1.0.77

**飞书远程指挥台全线落地 + 跨仓工单路由 + 审批降噪 + 轻量验收——手机五剧本、中午延迟槽、拟人文案三条真机验收腿全过后发版**——流水线代码由 CLI npm 包承载（实测扩展 bundle 不含 batch/feishu 模块，要用流水线请升级 CLI `deepseeker-code@1.0.73`），本条为对齐记录：

- **C1–C5「指挥台」**（远程入口从「信箱」变「即时指挥」）：① 直答通道——问句走 flash 只读轻会话（¥0.001 级，不建票），写操作零容忍触碰即升级建票，同一回复链续问粘热会话吃前缀缓存；② listen 点火 runner——推任务即跑（有活才起 runner），延迟意图词「今晚跑/明早跑/**中午跑**」排 01:00/07:00/12:00，过了当日点排次日、机器关着票不丢（巡检补跑）；③ 完成推送带结论摘要（≤200 字、剥代码块——外发红线唯一放行形态，diff/代码体仍禁）；④ 控制词四件（队列/进度/停/取消，停=协议文件软停不杀进程）。
- **文案拟人化 + 票号黑话清零**（用户反馈「太机器话」）：建票回执「🏃 收到，这就去办：「标题」」、延迟「🌙 好的，排在 明 01:00…想撤掉就发 取消 短代号」、完成推送改多行结论式（状态/动了哪些文件/花了多少/报告路径/要跟进直接回这条）；手机上只见标题与 4 位短代号，完整票号只留在报告路径；取消支持短代号（末段唯一命中才动手，宁可不动不误撤）。
- **跨仓工单路由**：手机发票可指定别的仓库（「在 lg-pms 建…」）——repoRoute 规则路由（零 LLM，扫 D:/code 仓库索引，唯一外部命中+基座不命中+邻近词三护栏）+ 跨仓 worktree + accept 按 CI 构建面收敛适配（Java 走 mvn -pl CI模块 -am）+ 报告 repo frontmatter 供续修继承。
- **审批降噪三连修**（浏览器票 15 张卡逐张点实锤）：MCP 审批合成名补齐（解锁名单此前永远匹配不上）；工单 `tools:` 支持尾缀通配（`mcp__playwright__*` 一条解锁整个服务）；同票同工具人工决定终身记忆（防磨损式逼批）。
- **run_command 流式协议修复**：供应链闸门包装误用普通 async 函数包 async generator，命令成功但模型只见空壳——改 async generator + yield* 委托透传（generator 包装三犯定则收官）。
- **轻量验收**：不碰代码的票（txt/md/图片等，未知扩展按代码处理）跳过整仓编译，报告诚实标注「未执行（轻量验收）」；修复门时序——验收先 `git add -A` 再 numstat，untracked 新文件不再漏计（「建个 txt 也等 20 分钟编译」根治）。
- **「完成推送双发」排查定案（代码无罪）+ 两真缺陷**：服务端硬对账实证每票仅一条推送，手机第二条为飞书客户端渲染现象；顺带修确认语对账重放连回「👍 收到」（重放路静默）与完成推送花费 ¥null 归一（写点改 `"?"`）。
- 守门：49 工具全矩阵双向对账（注册表新增未分类必红）、飞书 listen/notify/message/reconcile 全 family 重钉、轻量验收分类器与门时序锚、跨仓路由与 CI 构建面四形态。

## 1.0.76

**多入口流水线 P3（webhook 入口）+ 挂机打磨第一批（defaultSetup / 改动清单交接 / PR 正文小修），随 CLI 1.0.66 同批 core 发版**——流水线代码由 CLI npm 包承载，扩展侧无行为变化，本条为对齐记录：

- **P3 `POST /hooks/:channel`**：内网 CI 钩子 POST 即建票入挂机队列，与 `batch sync` 同闸同管线（引用块边界 / accept 四档 / 附件三态 / 锁互斥 / 内容哈希去重 / 每 channel 限流 + 每日上限共享配额），鉴权复用 serve token，配置面零新键。
- **`defaultSetup` 配置键**：定时建票自动附带环境准备命令——没人补 setup 的票不再每晚 baseline-broken 空转。
- **改动清单交接**：报告固化 `changed-file:` 清单、续修票注入【前次改动文件】段，续修免重新探索上票改动。
- **PR 正文**：剥 name-status 状态前缀 + 中文路径 quotepath 修复（八进制串不再进正文）。

## 1.0.75

**多入口工单流水线 P1+P2：`batch sync` 拉单 + `batch pr` 交付——GitHub/GitLab issue → 挂机票 → agent 修复 → 验收 → 草稿 PR**。真仓闭环实证两单：本仓库 issue #2（dogfood，修的正是流水线自己的遗留「batch clean 不清附件目录」）一单走通——sync 建票 → 基线校验（setup 装依赖 + 干净树探针）→ agent 26 轮 ¥0.38 缓存命中 96% → 验收 exit 0 → 产物分支 → 人工采纳关单：

- **多入口工单流水线 P1（`batch sync`：issue → 修复 → 验收 → 产物分支）**：把打了准入 label 的 GitHub/GitLab issue 自动拉成本地挂机工单。sync 是**零 LLM 轻模块**（不配 API key 也能同步/体检）：三态去重（sync-state.jsonl，正文变化记 changed 续修留 P2）+ 规则闸（作者白名单/屏蔽关键词/正文超长/同标题重复，纯规则无 LLM）+ **accept 四档**（本地配置 > issue 的 accept 块默认完全忽略、显式开启也只收单命令形态并强制人工复核 > 自动探测 package.json/Makefile/go.mod > 拒绝建票；watch 抑制由 runner 注入 CI=1 环境变量，跨平台）+ **基线三态校验**（agent 开跑前在干净树上先跑验收：环境装不上=setup-failed 不缓存、基线红=baseline-broken 当日缓存、超时=疑似 watch 单列——**基线红的仓库零 agent 花费**）+ 附件链 GitHub 单平台（下载落盘到保护段、正文给绝对路径、文本内联尾部、图片/未知类型三态标注，含图强制 needs-review，报告统计 read_image 次数）+ **总量硬闸**（`batch run --max-total-yuan` 每票开工前检查、超限停在票前；sync.json `maxTicketsPerDay` 每日建票上限）+ `.sync.lock` 单飞 + `--check` doctor 逐项体检（每项 ✓/✗+怎么修，失败退出码 1）+ `--dry-run` 零副作用预演 + **注入边界双层**（issue 正文引用块包裹 + 仅 batch-* 会话的 system「数据非指令」段）+ **仓库一致性标注**（多 repo 配置下本地 remote 与 issue 来源不一致→控制台警示+票内注记+强制 needs-review，fork 工作流任一 remote 匹配即不报）+ CLI 退出码透传（定时器/CI 能看见失败）；README 双语三平台（cron/launchd/任务计划）双时钟示例 + sync.json.example。新工单字段 source/source-url/source-id/needs-review/continues/attachments 全部不进模型上下文、非法值 fail-closed 拒收。
- **多入口工单流水线 P2（交付与续修）**：`batch pr <票id>` 把验收通过的票交付为**草稿 PR**——前置预检（报告+passed → needs-review 闸无豁免 → 幂等标记 done/<id>.pr.json 防重复交付）→ 从产物分支重建审查 worktree → 强制 fetch 主干 + 落后/merge-tree 冲突预检（首版**不自动 rebase**：拒付 + 手工命令 + 打标）→ diff 预览 → push `agent/<票id>` → GitHub `gh pr create --draft`（fixes #N）/ GitLab Draft MR（Closes #iid）；**PR 正文四要素脱敏**（标题/状态与成本/改动文件清单封顶 20/花费——diff 与验收输出永不外发）。**改测试即降级**：路径启发式（tests?/、__tests__/、*.test.*、*.spec.*）+ sync.json `testPathPatterns` 可扩展 → needs-review → 拒交付（「改测试过验收」靠结构检测不靠提示词）。**续修链**：指纹 v2=标题+正文+近 5 条评论 (id,updatedAt)，issue 变化 → 续修票（continues 前票、继承 accept/setup/budget、以前次产物分支为代码基座，不从 main 重做；P1 旧状态首见迁移 v2 无升级洪水）。**账本**：`batch/ledger.jsonl` 每 run 追加 {at,tickets,green,red,costYuan}，`batch status` 汇总近 7 天 + 队列实况。**GitLab 补齐**：附件链三态与仓库一致性标注（P1 只落了 GitHub 侧）。真仓试点实证：issue #3 → 票 20261105-130304-fr7x → agent 4 轮 ¥0.028 → 草稿 PR #4（正文四要素、diff 未外发、幂等标记落盘全验证）。
- **P1 前置：batch worktree 收尾 commit 快照**：任务收尾把全部改动固化为 dsc-wt-* 分支上的 commit（`--no-verify`/关签名/显式身份兜底无人值守机器，失败不抛错带回报告）——原「改动保留待人工处置」实际只活到下次进程启动（启动清扫 tmpdir worktree），现在跨重启不丢、`batch pr`（P2）才有可交付物。守门 worktree-commit.test.ts 5 例（有改动/无改动/agent 自提交/提交失败/无 git 身份）。
- **sync 票 id 统一按注入时钟预生成**：github 票走附件分支先占 id（注入 now()），gitlab 票曾落到队列默认真实墙钟——队列按文件名字典序当 FIFO，同 run 多源建票的排序随现实时刻漂移：CI runner（UTC）上午跑时 gitlab 票排到 github 票前，双源测试读「最后一张」读错票断言炸，本地 UTC+8 下午跑恒绿（典型「我机器上没问题」）。修后两票 id 同源，排序确定性成立，原断言成为回归锚。
- **`batch clean` 回收附件目录（L0 dogfood 产物，agent 修复采纳）**：清 done 存档时同步回收 `attachments/<票id>/`——本次清掉的票直接删；无票可依的真孤儿按 10 分钟宽限期删（防误删在途 sync 的下载目录，clean 与 sync 可并发）；pending/running 的票及附件一律不动。守门测试进 batch-ticket.test.ts。
## 1.0.74

**版本口径重置后首个发版（版本号按 Marketplace 线上+1 重编；原本地号链 1.0.75–1.0.77 作废未发布）**，批量携带四组已合入主干但从未单独发版的修复 + 本轮 D5 四轮收尾 + 缓存塌方治理：

- **缓存塌方治理（M1 观测 + M2 记忆冻结 + M3-1 单次破规则）**：11-04 全天 trace 实证三处前缀缓存塌方（合计 ≈¥1.0/天；miss 单价是 hit 的 50 倍）。**M1 观测先行**：trace 新增 `context.check` / `context.decay` / `llm.contextDowngraded` 事件，`llm.request` 增补 estReal / thresholdAtSend / correctionRatioUsed 三值——「当时为什么触发」焊进 trace，事后可回算；sumHash 定义钉死 = sha1short(摘要槽)，据此排除 r54 两个候选根因（写槽必变 sumHash，全天恒空 = 槽全程字面空串）。**M2 记忆索引会话级冻结**：会话中途 memory_write / memory_forget 不再改写 message[0]（前缀缓存不被击穿，实测该项损失 ¥0.58/天量级），新记忆下一会话生效；serve SessionEnd 释放快照防长驻进程无界增长。**M3-1 单次破规则**：decay 改写历史后不再「降回阈值内就早退」，无条件续走同一次调用里的 LLM 压缩——消灭「衰减破一次 → 下轮压缩再破一次」的双破形态（r53→r54 实锤），压缩红利当次兑现；compactRatio / cacheFactor / 硬顶 0.82 参数零改动，调参等 M1 埋点攒 1–2 周真实分布数据（M3-2）。守门 window-check-events / prefix-fingerprint / memory 契约测试共 +13 例。
- **调度层落盘降级并入 run 级 degraded（D5 四轮，本轮新增）**：ScheduleResult 增加 degraded 字段回传调度层 6 个落盘点（终结/中止占位、并行批、终结工具、串行工具、图片跟随）的失败——工具结果丢失 = 上下文永久残缺（恢复补占位、原始结果不可逆），比边界事件丢失重一个量级，此前完全静默；appendMessages 返回 {written, failed}（批内回落路径的二次失败也计数）；重复熔断占位落盘失败可观测；trace 中途丢批粘性计数（定时器/阈值档 flush 失败不再无人接收——粘性留标记，run 收尾全量 drain 报一次即清；swap-and-clear + 串行化防「在途写」误判为「没货」）；聚合告警措辞改为「具体后果见组件名」（degraded 现含收尾旁路/消息落盘/emptyAssistantSkip 三类性质不同的信号，旧措辞只覆盖第一类）。守门 audit-fixes-d5-round4-2026-11-03.test.ts（单元/集成/反向三档）。
- **空断流毒化会话三层设防（生产 0d245bd0 实证）**：DS 服务故障期流 126s 0 chunk 0 usage「干净」结束被当 ok 完成，content:null 的 assistant 消息进历史并落盘，此后每轮请求必 400（Invalid assistant message），会话永久报废。三层：streamInference 空断流按 stall 同款重试（共享 idle 预算、让位中止信号）+ emptyStream trace 标记；runAgent 空 assistant 不 push 不落盘（PHANTOM nudge 接管 + markDegraded）；出口 stripHistoricalReasoning 整条丢弃存量毒消息（受害会话免迁移自愈，不受 PASSTHROUGH 门控）。守门 empty-assistant-poison.test.ts 8 例；replay PHANTOM 剧本与 async-wake 门控桩补 usage 末包（对齐真实 wire）。
- **收尾降级观测从「外层猜」改为「内层如实回报」（D5 二轮）**：appendEvent / appendMessage / recordUsageRun 返回 boolean、flushTraceBuffer 返回失败会话数、flushLeftoverToTranscript 返回 {flushed, failed}——吞错照旧（旁路不击垮收尾）但调用方拿得到真话；runAgent 收尾按返回值聚合 degraded[]，结算单新增可选 degraded 字段（用户可见通道）。EISDIR 毒化法守门打通真实落盘失败路径。
- **主循环盲区消费返回值（D5 三轮）**：round.end 两条闭合路径与 appendMessage(assistant/user) 的写失败接入 markDegraded；degraded/markDegraded 上提至函数体顶部；receipt 快照边界前移（updateCalibration 前置于结算单，其降级进用户可见通道）。
- **运维与成本审查五项（D6→D3→D5→D2→D1）**：PreCompact/PostCompact 三条中途退出路径强制配对（try/finally）；收尾旁路降级聚合可见（degraded[] 雏形）；崩溃恢复文案中性化（unclosed/cause unknown，不再硬编码「崩溃」伪结论）；压缩自收敛判据只量叙述段（索引段满编长会话不再白付不可能有收益的辅助模型调用）；注释纠偏。

## 1.0.73

**修复：VSCode 端存储分桶键错挂（会话/trace/undo/usage 全部落错桶）**——扩展文件顶部的静态 import 链会在主根 chdir **之前**求值 core config，存储隔离键被钉死成扩展宿主 cwd（即 VSCode 安装目录，「App-Microsoft VS Code」桶）。2026-10-21 的切根修复只覆盖了**显式切换**路径，首次挂载仍错——真实数据实锤 10 月 78/98 个 run 归因错位。现 activate 注入重导钩子后**无条件按已解析主根重导一次**（幂等，CLI 形态零行为差异），守门测试源码扫描钉死该兜底调用。注意：历史 VSCode 会话仍留在旧桶（磁盘不迁移），修复后新会话按项目正确分桶。

---

子代理异步化与完成唤醒（路径 B）：**spawn_agent / run_workflow 异步启动**——首个工具结果即返回 agent_id / 工作流概要，子代理在后台执行；完成后**结构化汇报自动送达主会话并程序化唤醒新一轮 run**（主会话在跑 → 轮边界自然消化，idle → 自动续跑）——模型不再同步长阻塞等待，对标 CC 的后台 agent 体验。（版本号按线上迭代：Marketplace 线上 1.0.72，本版 1.0.73。）

- **异步启动 + 完成自动唤醒**：两工具改 `isSync:false`（执行层首个 yield 即回、generator 挂起期间后台 drain）；完成回调推三态汇报（final/aborted/error），正文超 **4096** 字符截断并附 resume 追问提示，工作流只回流终态汇总（截断 **18000**，中间态不回流）；主 run 还在跑 → inbox 轮边界 claim 消化，已结束 → 哨兵 user 消息（`⟦DSC:AGENT-DONE⟧`，transcript 回放一眼看懂「主 agent 为何自己开始说话」）+ 程序化唤醒 run，CLI/VSCode 端有清晰唤醒标识。
- **风暴防护与链路收敛**：同会话唤醒串行单飞（busy 泵），多个子代理同时完成**合并进同一次唤醒 run**（一次 claim 整队兑付）；唤醒 run 纯确认不再产生新唤醒；无宿主驱动时唤醒丢弃、inbox 保留永不丢失。
- **缓存纪律（红线）**：唤醒 run 首条消息与 inbox 注入都是「既有前缀之后追加」，不重排/不改写历史——DS 前缀缓存跨轮照常命中；完成回调先于在飞释放，`waitSessionQuiescent` 真正意味着「无在跑 run、无待发唤醒」（batch 验收不与唤醒 run 赛跑）；子会话 trace 共文件设计不变。
- **既有护栏原样 + 中止语义**：同 ID 在飞拒续跑（transcript 单写者）保留并加回归；子代理禁 `run_in_background` 名单不动；不新增轮询式取结果工具（wait 仍是长阻塞，路径 A 明确否决）。宿主中止只断本轮交付——执行层 `gen.return()` 拦在完成回调前，无中止后唤醒；唤醒 run 被中止则汇报产物保留、不引发新唤醒。
- **三端接线 + batch 继承**：serve（headless 兜底驱动）/ CLI / VSCode 各自注册唤醒驱动（VSCode 代际守卫：旧轮 finally 不误清唤醒轮的中止柄与 busy 态）；batch 的唤醒 run **继承工单自动应答器与预算**、worktree 重挂，验收前等唤醒链收敛，任务定态先摘驱动防 teardown 竞态。
- **守门**：新增 core `agent-async-wake.test.ts` **11 例**（异步返回零 LLM 调用/run 在跑回流/idle 唤醒/合并唤醒/截断/工具表语义钉死/中止双路/级联收敛/护栏回归/batch 继承），线路路由门控假 LLM 全链路驱动、零 API 成本零真 sleep；core 全量 **789 例** + cli **23 例**绿，三端 typecheck 绿。

---

看门狗双闭环：**挂机批处理看门狗（进展感知）** + **交互空转影子模式（影子先行）**。batch 侧给无人值守任务装上烧钱闸门——默认开启，`DEEP_SEEK_BATCH_WATCHDOG=0` 一键关闭（关闭路径与现状逐字节一致，守门钉死）；交互侧判定层照进真实 VSCode 会话，只记日志不干预，为黄灯版（2b）攒误报率数据——默认开启，`DEEP_SEEK_WATCHDOG_SHADOW=0` 关闭（零实例零文件）。

- **batch·六条规则 + 健康信号短路**：R1 同参数重复调用（强）/ R2 只读空转（弱）/ R3 事件流断流（**唯一直杀**，5 分钟无任何事件）/ R4 烧钱无产出（弱）/ R5 写入方向偏差（弱，工单正文提取不到目标路径则整条自关）/ R6 净进展停滞（强，每 tick 在 worktree 跑 `git diff --numstat` 维护净变更行数时间序列，排除 lockfile、基线取 setup 完成后）；连续窗口 diff 增长 >20 行或新文件出现 → 健康短路直接判 normal（对 R2/R4 的反证，跳过二层调用）。
- **batch·二级仲裁**：程序规则只出「疑似」，强规则疑似才升级 AUX 小模型非流式复核（normal/idle/offtrack 三值 + 证据）；AUX 调用任何异常（网络/超时/非法 JSON）一律降级 normal——看门狗自己坏，不能变成误杀器。
- **batch·三级动作闭环**：nudge-1（inbox 改道提示）→ nudge-2（最后通牒 + 收尾汇报 + 5 分钟冻结窗）→ 第三次连续非 normal 才 abort；nudge 走 `pushSessionInbox` 不新造通道；经收尾汇报正常 final 的任务照常走 accept 验收，不标 watchdog-killed。判定循环用可注入 scheduler（缺省 setInterval，测试假时钟零真 sleep）；setup/accept 命令执行期 PAUSED 豁免。
- **batch·工单可选 `retry` 字段（默认 0，上限 3）**：被终止后同 worktree 带证据重试——上轮 verdict/evidence/收尾摘要注入二轮首条任务（强制换思路锚点），budget-yuan 跨轮累计共享、timeout-min 每轮重计；二轮再挂即终态，报告记两轮证据。解析封顶 0-3（双倍烧钱口子须关）。
- **batch·报告新增「看门狗」段**：判定/疑似/宽限/杀令/重试全程证据落 `batch/done/<id>.report.md`；`status: watchdog-killed` 的报告**不跑验收**（工单已被杀，accept 无意义），watchdog-killed 终态报告与重试二轮报告均含看门狗段，普通报告零新增段。
- **判定层上收 core（StallDetector）**：状态 + 采样 + R1-R6 + 健康短路 + tick 循环（可注入时钟/调度器）收进 `core/agent/stallDetector.ts`，每 tick 产出 StallEvaluation 交政策层——batch 三级动作与交互影子日志是**同一求值结果的两种消费**；batch 特有字段（nudge/杀令/AUX 裁决）留在 cli 政策层，BatchWatchdog 公开 API 一个不改、23 例守门断言不变（搬迁零回归双保险）。
- **影子政策零干预零成本（shadowWatchdog.ts）**：只追加写 `<项目>/.deepseeker-code/watchdog-shadow.jsonl`（JSONL 每行 ts/sessionId/kind/rules/evidence/runMin/round/netLines），不亮灯不 nudge 不 abort、**永不调 AUX 小模型**（守门测试注入 auxAdjudicate 断言零调用）；强命中记日志后 5 分钟抑制窗（同一空转 episode 去重），弱信号不抑制；健康行作复核时的对照组。
- **交互规则适配（不是照搬）**：R3 断流降级为仅记录——交互端静默常态是等审批/等提问（走 PAUSED 豁免），PAUSED 外静默才记；R4 关（交互 run 无工单预算语义）；R5 自动关（无工单 → 目标路径集合空集）。判定周期 60s、起步宽限 5 分钟——短问答 run 全程在宽限期内零求值零采样；R6 diff 采样固定跑会话主根（process.cwd()）。
- **VSCode host 接线（~15 行）**：sink 尾部 feed（白名单五类事件，其余静默忽略）、审批/提问挂起 `setPaused(true)` 与解锁恢复、runOnce 创建 start / finally stop（run 生命周期 = detector 生命周期）；开关关零实例零文件；`.gitignore` 同粒度补日志行。
- **守门**：新增 core `stall-detector.test.ts` 14 例（规则触发/防误杀/宽限/抑制窗/silence 面/PAUSED/结构化输出）+ `shadow-watchdog.test.ts` 8 例（零 AUX 红线/抑制窗/schema/默认落盘/开关/host 接线源码扫描）；cli 23 例断言不变只换 import；ticket retry 解析 1 例；npm test 链路扩展进 cli 测试套件（根 package.json `test` 串联、新增 `test:cli`），三端 typecheck 绿。

---

外部记忆桥接（External Memory Bridge）：把其他 agent 的规则/指令文件——全局 `~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md`、`~/.gemini/GEMINI.md`，项目级 `CLAUDE.md` / `AGENTS.md` / `GEMINI.md`、`.cursor/rules/*.md`、`.github/copilot-instructions.md`——以**只读条目**纳入记忆索引，多 agent 并行工作流里「别人踩过的坑」不再从零再踩。默认关闭，settings.json `engine.memoryExternal: true` 显式开启（关闭时记忆行为与旧版逐字节一致，守门钉死）。

- **只读红线**：外部条目 `ext-` 前缀、type=reference，索引行带 `[外部:xx]` 来源标注（二手信息可打折看待）；`memory_save` 拒 ext- 开头名称（保留字）、`memory_delete` 拒执行并提示到来源文件处修改——绝不回写外部文件。
- **缓存纪律（生命线）**：外部文件仅进程启动时读盘一次，此后 run 间/会话间绝不重读，变更生效粒度 = 进程重启（CLI 每命令新进程自然刷新；VSCode 重启窗口生效）；索引行稳定性靠「description 定长截 120 字符 + 固定前缀 + 正文不进索引」，同组文件二次加载索引逐字节相等有守门钉死。
- **预算双闸**：外部条目计入既有共享池（200 条 / 16KB 索引字节，越界单项拒载、自有记忆优先保住），另设外部独立软上限 **12 条**（超限按 mtime 丢最旧 + warn 一次），防 `.cursor/rules` 规则大户无界侵蚀索引预算。
- **隐私边界**：开启即意味着同意来源文件内容随请求发送给 DeepSeek API——首次接入时 console 提示一次；项目层来源与项目记忆同受工作区信任闸门（未信任不加载）。
- **守门**：新增 core `memory-external.test.ts` **11 例**（扫描发现/缺省静默/开关关/name 保留字/delete 拒绝/超限丢弃/共享预算/索引稳定/覆盖语义/body 截断 + cursor 文件名清洗）；core 全量 **800 例** + cli **23 例**绿，三端 typecheck 绿。

## 1.0.72

IDE 选区注入（对标 Claude Code 的 ide_selection）：编辑器里选中代码后，**composer 上方自动出现选区 chip**（`file.py#L22-23`，× 可忽略），随下一条消息发送——**标签块拼进模型可见正文尾部**（照抄 CC 文案含 "may or may not be related"，相关性判断交模型），消息行内以折叠块展示选区原文，历史回放经反解还原同构。

（版本号说明：一律按线上迭代——Marketplace 线上 1.0.71，本版 1.0.72；本地曾以 1.0.72/1.0.73 打包未上架，号位让回线上序列。）

- **判断纯机械**：活动编辑器非空且含非空白字符的选区即快照（150ms 尾沿去抖）；切编辑器立即作废旧快照，防把 A 文件的选区附到看 B 文件的消息上；纯空白选区（拖过空行）不注入。
- **webview 聚焦不清快照**：聚焦聊天面板时 activeTextEditor 变 undefined 且事件照发——此刻正值发送前，清了等于自废选区；只切到另一个文本编辑器才作废重取。
- **一次性附带**：发送即消费（同贴图/引用），选区未变不自动重发，避免陈旧选区逐轮重背；`!` 直执行轮与 busy 排队轮不带选区（排队协议纯文本，如实提示不静默丢）。
- **缓存零损伤**：标签块只进当前消息尾部，system+历史前缀逐字节不变；选区原文超 4000 字符截断标注。
- **纯逻辑模块 selection.ts** + 守门 7 例（round-trip 闭合、冒号/换行误切、截断、入站校验）；两条消息通道（sink/handleEvent 与顶层 onMessage）的 row 均透传 sel。

## 1.0.71

两天修复总包（相对线上 1.0.70 的全部增量）：Agent 并行工具批与可观测性六批次 + 四项用户可感知修复。core 全量 755 例绿 + core/cli typecheck 绿。

- **并行批批级上下文预算（A）**：并行批按「距压缩阈值剩余窗口」50% 设批级输出上限、按批均分，治 read_file 128K × 并行 N 个一次注入十余万 token 直击压缩阈值——降压缩触发频率省 token；单工具/串行路径截断行为逐字节不变；tool.batch.budget 校准埋点随包（真实分布 ≥50 批后回调 CHAR_PER_TOKEN）。
- **异常隔离（B）+ 重试解耦（C）+ trace 治理（D）+ 日志截断（E）+ 子 agent 一屏汇报（F2）**：单个工具未预期异常收敛成隔离 outcome，不再炸整批留孤儿 tool_calls；idle/API 重试计数解耦（限流不再吃掉 stall 预算）；trace 批量落盘 + 超长截断 + 错误即时 flush（黑匣子尾巴不丢）；工具调用日志 >200 字符截断（DSC_DEBUG_TOOL_ARGS 还原全量）；顺手修 collectToolResult 定时器泄漏（promise 拒绝时挂住进程退出 122s→2s）。
- **run_command 中止语义收敛**：「■ 终止无效」根治——abort 不再只杀最外层（孙进程攥住继承管道令 close 永不触发），killTree 整树剿灭 + 中止退出码恒归一 ⟦DSC_EXIT:-1⟧（与命令自身失败可区分，verifyResult -1 专用提示生效）；新增中止链路集成守门（单进程基线 + tsx 多层进程树生产挂死形状）。
- **后台等待不再空转**：get_background_output wait_seconds 上限 120s→90s——旧上限与调度层 120s 工具熔断同时钟响，wait 调用真实结果被超时文案吞掉、模型原样重试再熔断（会话历史 7 连挂实锤，每轮空烧 2–4 分钟）；schema 文案同步改写：预计更久就传 90，返回仍 running 再调一次接着等。
- **嵌套围栏渲染修复（webview + CLI）**：4+ 反引号包整份可复制文档（交接汇总等）不再被内层 ``` 误切碎成散段——闭栏反引号数 ≥ 开栏才算闭合（CommonMark），未闭合到 EOF 回落纯文本。
- **webview 钉顶提问卡空白根治**：钉住态行盒退出布局、改零高 sticky 占位卡悬挂卡片克隆——钉住与否都不占布局、不动 scrollHeight，~254px 悬空空白由构造消失；钉住判定/折叠/重建三路同步随迁。

## 1.0.70

Agent 内核打磨（runAgent 主循环 + 四协作模块走查后两批收拢）：成本账本收拢成 runLedger 模块（主项）+ [DSC-DIAG] 日志治理。core 全量 729 例绿（711 基线 + 18 新增）+ 三端 typecheck 绿；改前/改后以回放驱动对照：结算单金额、usage.jsonl 落盘行、预算截断 final 文案逐字节同形（剔除时间戳类易变字段）。

- **成本账本收拢（runLedger）**：runAgent 平铺的六个跨轮账目状态（主模型 token 账 / 按次工具账 / 辅助模型账 / 子 run 展示账 / 预算圈 / 用量合计）+ 子 run 成本中继收拢为每 run 一实例的 runLedger 闭包模块——分账/并账关系、flush 基数=子树完整口径（防 depth≥2 孙代花费困在中继层以下）、精度红线（入账点裸浮点累加、快照输出点才六位舍入，防 1.2× 截断轮次漂移）由代码结构与文件头单一论证钉死；纯结构收拢零控制流变化，runAgent 净瘦身 62 行。
- **预算硬线单点化**：1.2× 硬截断倍率提为 BUDGET_HARD_LIMIT_RATIO 常量，子任务自武装探测与轮边界硬截断共用同一判定（overHardLimit，>= 语义与改前逐字节等价）；预算圈武装条件在调用处收窄（仅主 run 且 >0，保留 != null 判定链）。
- **校准 EMA 权重常量化**：历史 0.6 / 新观测 0.4 提为 CALIB_EMA_KEEP / CALIB_EMA_NEW 文件顶常量。
- **新守门**：run-ledger.test.ts 18 例——分/并账矩阵（五笔入账各进正确落盘账且全部进预算圈、子账绝不进 usageLog 防双重计量）、入账守卫（NaN/0/负数/Infinity 忽略，防 NaN 毒化预算圈致硬截断静默失效）、观察者转发（usage 缺省仍转发 + 抛错被吞）、无价模型 costYuan=null 不编数、硬线 >= 边界、中继幂等 + depth=2 子树口径模拟、结构断言（中继基数钉在预算圈变量 + budgetYuan 调用处收窄）；既有内核审查守门等价改写 2 处（flush 计数换 ledger.flushRelay 目标、子账扫描随迁 runLedger.ts，意图不减）。
- **日志治理**：删除 streamInference 成功路径 [DSC-DIAG] 行（与 trace llm.response 事件全量重复 + stdout 刷屏）；错误路径保留但改写为 console.error ❌ 风格（stdout 对「run 为什么死了」的可观测性保留）。

## 1.0.69

线上 1.0.68 后的全部积累一次发布（本地曾以 1.0.69–1.0.78 十个版本迭代、均未上架；现按线上版本序列收敛重排为 1.0.69，十个细分条目全文见 git 历史）。core 全量 706 例绿 + 三端 typecheck 绿。

- **Agent 内核审查报告四批修复**：P0 firstPrompt 取当前轮 / 辅助模型花费入账 / 文件类二元快路径；子 agent 预算增量上报（costRelay 增量中继 + budgetCheck 闭包三环贯通，轮边界即时中止超支子任务）；计划拒绝熔断（2 次转向 nudge / 4 次强制收尾）；窗口/校准按模型维度（MODEL_WINDOWS + per-model 校准分键）；工具声明化收尾（CustomTool 五声明字段，四处按名特判退役为声明优先+名单兜底）；allow-session 真会话级（Map<sessionId,规则桶> 容量 64 + 双会话隔离守门）；processToolCall 四阶段纯移动拆分（安全链 9 环节顺序零变化）。
- **CLI 后置命令**：/undo（restoreLast 同链路 LIFO 可逆）、/rewind（listUndoable 分页 + restoreByUndoId 选择性回退，creation_marker 回退=删新建）、/diff（本 run 时间窗 undo 记录 vs 磁盘净变化红绿汇总）、审批按 f 展开截断前全文（meta.fullDetail 透传，400 行绝对上限）。
- **审批与可见性**：审批四态（allow-once / allow-session / allow-always / deny）CLI/VSCode/serve 三端同步；命令安全分类器全程可观测（判定中进度 + 结论回报 + fail-closed 来由入审批 detail）；子 agent 进度按 agentKey 分行互不踩；结算单并列展示子任务花费（展示账/计量账分账零重复计数）。
- **挂机批处理**：batch 工具过滤改读声明（batchAllowed 优先、fail-closed 兜底）；解释器×仓库脚本供应链闸门（node/python/裸构建工具直跑仓库内脚本默认拦截，工单 tools: 加 interpreter 伪槽位解锁，交互链零打扰）。
- **收尾回复治理**：【回答形式】新增说人话（先效果后手段、术语跟白话）与收尾自然简短（原则化对标 Claude Code，无硬模板/行数上限）；EARLY_FINAL/TOOL_DIGEST nudge 文案收紧，完成判据与四类收尾守护逻辑零改动。
- **工具声明漂移收尾（审查报告第 17 项）**：move_file primaryArg 'src'→'source'（「总是允许」从不生效→生效，作用域宁窄不放大）；list_dir 删幽灵主参数；permissions.ts 退役 'src' 死分支；tool-declaration-drift.test.ts 全表断言 + 防假绿 + 回潮锚点（反向验证过）。
- **守护轮 400 修复（reasoning_content）**：收尾 nudge 轮模型改调工具 → 历史出现「相邻 assistant 且后者带 tool_calls」，出口剥离器误走宽松档全剥思考记录被 DS 严格档 400、run 以 error 终止；stripHistoricalReasoning 新增该形状判定回退全量回传（纯文本相邻不触发，~25% 瘦身收益保留；探针 W7/W8/W9 真实 API 实证 + 守门 14 例）。
- **多根工作区隔离键**：deriveWorkspaceKey 纯函数 + VSCode 切根后重导隔离键（会话/trace/undo/worktree/用量五桶跟随新主根）；切根即开新会话（旧对话保留可切回续接）；会话 state.json 盖章 projectRoot——修历史面板跨项目串显。
- **webview 交互**：assistant 回复与围栏代码块一键复制（复制原始 Markdown 保真、capture 委托与点击放大互不干扰、剪贴板降级原语 + ✓ 反馈）；钉顶提问块穿模修复（独立不透明垫板 + 双层背景，纯 CSS）。

## 1.0.68

DeepSeek Search & Fetch 接入（以现有 web_search / web_fetch 的「工具后端」形态补强联网能力，2026-10-19 随 V4.1-Flash-1017 开放的 /tools/search · /tools/fetch REST 端点）+ 价格表例行复核 + vision-exp 补价。

- **web_search 新增 deepseek 后端并设为缺省优先**（配 DEEP_SEEK_API_KEY 即自动启用，通常已配）：自家引擎、长摘要直出（summary 面向模型，实测中文/英文长尾显著优于 Bing 爬虫路径）；`SEARCH_PROVIDER=deepseek|tavily|bing|ddg` 可强制，失败不静默回退（报错附 `SEARCH_PROVIDER=bing` 一键回退指引）；原 bing/tavily/ddg 路径零改动。输出体积按 summary 长度做预算截断（整条丢弃），不再触发 16K 全局熔断拦腰。
- **web_fetch 新增可选 `backend:"deepseek"` 参数**（缺省 local 现状不动）：服务端返回 markdown 正文，套现有长度熔断；`allow_private` 对该后端无效（SSRF 防护是本机语义）。实测反爬/国际站同样受限，失败引导改走 web_search 的 `site:` 语法从索引侧拿正文，不做自动切换。
- **site: 误用防连环空转（A/B 实锤两轮修出）**：失败引导只写「可用 site: 语法」不给示例时，模型会把失败 URL 整条塞进 site:（`site:域名/路径`，坏语法恒 0 命中）→ 误判「索引里没有」连环空转（实测多烧 2 轮 5 个工具调用）。修法两处——web_fetch 失败文案现场用失败 URL 的 hostname 拼好 `site:域名` 可照抄前缀（示例形如 `site:zhuanlan.zhihu.com 页面标题或主题关键词`）；web_search 0 命中若带 `site:xxx/yyy` 误用签名，当场点破语法问题并给剥好路径的纠正模板（维持 success 语义；无 site: 或合法 site:域名 的 0 命中维持原文案）。
- **按次成本进结算单闭环**（¥0.005/次，官网 ¥5/1000 次）：新增 `toolCostSink` 通道（呼应 E1 reportCost），成功调用后按次上报——receipt 结算单与 usageLog 各加 `toolCostYuan` 字段（无调用自动省略）、E1 子 run 回灌与 E2 预算圈并入按次花费；CLI/VSCode 结算行加「联网 ¥x」段、挂机报告费用行同步聚合。`DEEP_SEEK_TOOL_COST=0` 可关上报（成本链异常时保结算单不脏）。
- **价格表例行复核无漂移**（2026-10-19 官网页面实拉逐项比对）：flash/pro 两模型共 12 项峰谷数字、峰谷时段定义（工作日 9–12/14–18 高峰、空闲减半）、扣费公式（token×单价）与本地 `MODEL_PRICES`/`isBeijingPeak`/`calcCostYuan` 全部一致；`PRICES_VERIFIED_AT` 刷新为 2026-10-19。
- **`deepseek-flash-vision-exp` 补表价**：官网脚注 (1) 明示旧模型名仍可调用、由 V4.1-Flash-1017 提供服务并**按 Flash 价格计费**——1.0.67 时「官网无公开报价→刻意无条目」的前提不再成立，补与 flash 同价条目（非猜价，官方口径）；此前选 vision-exp 时只显 token 不显钱，现在正常折算。prices.test.ts 三处断言随语义更新（无价模型样例改用 unknown-model）。
- **顺手核实 11 月按次收费边界**：官网 Search/Fetch API 5 元/千次（11-01 起计费）只覆盖官方搜索/抓取接口——模型调用仍按 token 计费不变，Search/Fetch 的按次花费已经上方 toolCostSink 通道独立入账，成本信任链计费根基不变。
- **刻意不做生成内 server-side tool**：那会绕过本地工具系统（审批/trace/侧车/结算全瞎，与成本信任链冲突）；与对标 CC 的差异是有意的。守门测试 web-deepseek.test.ts 10 例（count 字段钉死/钳位/映射/预算截断/失败指引/计费时机/site: 纠正两形态/local 零改动）。

## 1.0.67

价格信任地基修复（峰谷双档价 + 过期可见性）与挂机 setup 环境准备——均由 2026-10-16 挂机首跑实锤修出：官方账单收 ¥0.53 vs 本地折算 ¥0.19（token 计数与官方差 <0.3%，纯单价表错——旧表峰谷不分档、部分数字失真，少报 2.7 倍）。

- **价格表峰谷双档化**：`MODEL_PRICES` 改 `{ idle, peak }` 双档结构（官网 2026-10-16 核实，flash 高峰档并按官方账单对账验证：代入仪表盘 token 分毫不差得 ¥0.5279 ≈ ¥0.53）；`priceFor`/`calcCostYuan` 加可选 `ts` 判档（北京时间工作日 9:00–12:00、14:00–18:00 高峰，午间/晚间/周末空闲=半价；法定节假日本地判不了 → 按工作日处理，方向=高估、预算闸偏保守）。runAgent 逐轮折算即逐轮判档；历史记录折算（/usage 近 7 天、usage-report 脚本）传记录自身 ts 判档。
- **价格表过期可见性（防再犯）**：`PRICES_VERIFIED_AT` 日期戳 + `pricesAgeDays()`，超 30 天 `/usage` 显「价格表 N 天未复核」提示（zh/en 双语）——「价格表过期」必须可见，不允许静默错钱（本次事故根因即 10-13 核实过的表 3 天后已失真而无人知）。临时校准走 env 三键 `DEEP_SEEK_PRICE_*`（平价语义，覆盖两档）。
- **对账回归钉**：prices.test.ts 内建官方账单回归钉（batch 会话真实 usage 代入须得 ¥0.5279）与峰谷边界判档钉（12:00 整空闲 / 14:00 整高峰 / 周末高峰时段仍空闲）——峰谷测试全传显式 ts，任何时刻跑结果恒定。
- **挂机工单 `setup` 字段**：worktree 是干净 git 检出（无 node_modules），验收命令依赖环境时先跑 setup——agent 阶段前在 worktree 内执行（复用验收执行器：同 shell 形态/凭证剔除/超时护栏）；失败即任务失败（新终态 `setup-failed`，报告含输出尾部），不烧 agent 钱。首跑验收 `ERR_MODULE_NOT_FOUND` 的根治。
- 工程杂项：`.deepseeker-code/batch/` 运行时目录（done 报告存档等）入 .gitignore；CLAUDE.md batch 行补 setup 字段；batch `--wait-window` 注释更新（峰谷价已核实，空闲档半价）。
- **i18n 词表键集一致性闸门测试**：四张词表（webview strings.js / core inspect OBS / cli batchStrings / 宿主 i18n.ts）各自断言 zh/en 键集双向相等——各端都是「缺键回退 zh」的容错结构，单边加键运行时静默不报错，肉眼难发现；配提取下限（防正则失配空集假绿）与闸门自检（内存 fixture 证明单边加键必失败）两道防假绿闸。
- **CI 修复**：GitHub Actions install 步注入 `GITHUB_TOKEN`——vscode-ripgrep 的 postinstall 拉 rg 二进制被 api.github.com 未鉴权限流 403（2026-10-16 run 实锤：41s 挂在 install、代码判据未跑）；注入后限额 60→1000 次/时。

## 1.0.66

全插件 UI 与观测/挂机输出双语化（/lang zh|en 一键切换，此前仅 CLI/README/模型回复支持双语）。

- **webview 前端**：全部用户可见文案接入 `S` 词表代理（工具栏/输入区/斜杠菜单/审批/提问/方案/历史/分叉/检查点/diff/动作面板/事件行 ~190 键）；静态 DOM（工具栏 title、输入区模板、浮层骨架）靠 `ds-locale` 重建机制刷新，切换时草稿文本、待发贴图/引用 chip、阻塞中的审批/提问/方案条全量保留；历史 info/system 行属会话记录不追溯翻译（与 CC 行为一致）。
- **扩展宿主**：extension.ts（命令面板 QuickPick/通知/观测命令回显/导出与回滚对话框）/ host.ts（~25 条 info 行与错误抛出）/ ideBridge.ts（ide_* 工具结果）接入 `i18n.ts` 词表（makeT 闭包按访问时 locale 分发）；无 tab 语境（activate 期）按 VS Code 显示语言。
- **核心观测输出（CLI/VSCode 共用）**：`/usage` `/context` `/permissions` `/mcp` `/hooks` `/debug` 六命令双语化——inspect.ts 内建 OBS 词表（模板函数 + zh 缺省回退），尾参 locale 由调用方显式传入（CLI 取界面语言、VSCode 取页签语言），缺省 zh 向后兼容旧调用点。
- **CLI 本地命令回显补齐**：/trust /archive /plan /budget /auto /thinking 回显、`!` shell 直跑（用法/退出码头行/空输出）、引擎加载与未知命令提示、vision 降级与计划模式切换事件提示接入 strings.ts 词表（+22 键）。
- **挂机批处理全链路双语化**：`batch add|list|clean|help` 管理输出与 `batch run` 控制台进度/落盘报告接入 batchStrings.ts 词表（en 表按 typeof ZH 编译校验；报告按运行时刻语言生成，落盘属存档不追溯翻译——与历史会话记录同语义；报告 frontmatter 键名保持英文供 list 解析）；工单校验与运行锁错误文案在 core 侧加尾参 locale（ticket/queue，缺省 zh 向后兼容，同 inspect.ts 模式）；batchAdmin 在 main 语言初始化【前】派发，自行从 prefs 补读 locale（未设置保持 zh，headless 不弹首次询问）。
- **清单与设置**：package.json 的 description/10 条命令标题/17 项设置描述改 `%key%` 引用 + `package.nls.json`（英文默认）/`package.nls.zh-cn.json`（中文镜像）——命令面板与设置页随 VS Code 显示语言自动切换。
- **语言解析链**：`/lang` 选择持久化 workspaceState（重开页签/重载窗口不丢，与模型选择同模式）> 设置项 `deepseekerCode.locale` > VS Code 显示语言；`<html lang>` 随语言渲染，切换即时同步。
- **边界（有意保留中文）**：模型侧提示词（计划调研引导/方案批准重跑语）；core 审批 detail 的【减少】/【增加】标记（diff 解析锚点）；queue.ts 收尾落盘失败的 console.warn（诊断级，不面向用户）。

## 1.0.65

提问钉顶与逐消息撤回 UX + 成本信任链四环 + 检查点回滚/统一动作面板（本版起追平 09-17 ~ 10-14 全部未上架批次，即本地 1.0.72–1.0.100 累积更新；版本号按线上 +1 重排，避免与已上架 1.0.64 之间留空洞）。

### 提问钉顶与消息 UX（1.0.85–1.0.100）

- **用户提问块粘性置顶（对标 CC）**：长回答把提问顶出视野时，当前轮提问自动钉在消息区顶部——`.row-user` sticky top:0，滑行空间=消息区整列，下一条用户行滚上来自然顶掉前一条；钉住态收拢为 ~2 行钳高卡片、底部渐变溶入底色（`.stuck` 态才渲染渐变，自然流不加防吃掉下一条开头）；纯 CSS sticky 驱动，贴底跟随与历史回放不受影响。
- **卡片右上角时间戳**：HH:MM 淡显，live=发送时刻、回放=transcript ts；老会话缺 ts 不渲染（宁缺勿假）；时间行右留白即 ↺ 徽标位。
- **「展开」pill（对标 CC Show more）**：超过 2 行即挂（与钉住态钳高对齐——沿用 5 行/300 字门槛会漏掉「被截断却不给入口」的 3~4 行消息），点击 pill 或气泡弹全屏浮层读原文；气泡内滚动条隐藏，wheel/触控板仍可滚。
- **逐消息撤回 ↺ 徽标落位**：徽标从「块角 -9px 悬垂」收到时间线右端——钉住态行顶=滚动容器顶，负偏移部分被 overflow 裁成弧线残影（「看不见」的根因，top 必须 ≥0）；与「展开」pill 同为 hover 行显形。
- **钉顶关键坑修复**：① `.stuck` 多版不生效根因 = `getBoundingClientRect` 是视口坐标、`top <= 1` 永不满足（#toolbar 在消息区上方）——改为与 #messages 容器顶比对，MutationObserver 在行重建后回同步；② sticky 的约束矩形是滚动容器 padding 内缘，消息区顶部 padding 让块永远钉在缝下——去顶部 padding、提问行 margin-top 归零（自然流间距靠 margin 塌陷不变）；③ 透明 body 透出宿主绘制的底色随主题/停靠变——body 改自绘 sideBar-background，「遮挡色=面板底色」由构造保证任何主题不出补丁。

### 成本信任链（1.0.74–1.0.84，四环）

- **任务结算单**：官网价价格表（`DEEP_SEEK_PRICE_*` 可覆盖，无价模型 graceful 只显 token）+ run.receipt 结算行落盘（CLI+VSCode 双端）；statusline 花费两键 + `/usage` 近 7 天花费/缓存节省额/费用 top 会话；轮数浪费归因脚本 `scripts/round-attribution.ts`（同参重试/编辑切分/重复检索行为级打标）。
- **预算制运行**：`/budget` 设单任务花费上限，触顶先软提醒（BUDGET_FENCE nudge）+ 120% 轮边界硬截断（final 带截断提示、receipt 标 budgetTruncated）；子代理花费经 reportCost 回灌合并计账（不进落盘 costYuan，防 depth 拆分双重计量）。
- **上下文健康 HUD**：输入框旁水位环（UIEvent `context.usage`，口径与压缩判定同公式；填充 <50% 隐藏、70% 橙/90% 红），悬停显已用/窗口/阈值/压缩次数，点击手动压缩；旁边胶囊显会话累计花费 + 最近 run 缓存命中率（无价模型只显命中率）。
- **挂机批处理**：`deepseeker-code batch add|list|run|clean`——工单落 `<项目>/.deepseeker-code/batch/pending/`（frontmatter 标题 + accept 验收命令必填 + 预算/时限/工具白名单可选），batch run 串行执行（worktree 隔离 + 审批自动应答：编辑放行/高危拒绝记录 + 直跑验收），报告落 done/、改动 worktree 保留待人工处置；命令面板「查看挂机队列」+ 动作面板 Batch queue 项双入口。

### 检查点回滚与统一动作面板（1.0.72–1.0.73）

- **C1 对话级回滚**：每轮发送前自动记检查点，⏱ 面板选点原地截断回滚（字节级前缀重写 + 压缩态回落 + 水位失效），CC Checkpoints 同形态。
- **C2 文件级联动**：undo 记录按时间戳圈定写集合，每文件取最早未回退记录走 restoreForRewind（force 通道），modal 确认清单后先文件恢复、再截断对话；反向备份保手动改动可逆。
- **逐消息撤回（↺）**：检查点的单消息快捷形态——每条提问 hover 显 ↺，点击回滚到此消息发送前（对话与文件可选），原文自动回填输入框可改写重发。
- **统一动作面板**：输入框 "/" 按钮开面板（Context/Model/Commands 分组 + 模糊过滤 + 全键盘导航）；@ 文件提及全工作区模糊搜索；附件按大小自动分流（小文件全文内联、大文件转 read_file 引用）；`/bookmark` 常用 prompt 收藏；会话导出 Markdown。
- **性能**：子代理 system 段模板化（task/role/续跑说明挪首条 user 消息），同 manifest 派生与续跑首轮可命中历史前缀（前缀缓存逐字节匹配）。

## 1.0.63

工具系统重建 + 压缩/扩展面治理 + 召回增强（本版起追平 09-15 ~ 09-16 全部未上架批次，即本地 1.0.63–1.0.71 累积更新；版本号按线上 +1 重排，避免与已上架 1.0.62 之间留空洞）。

### 工具系统重建（路线 #8）

- **工具策略声明化**：triggersUndo / primaryArg / pathArgs / autoApproval / planAllowed 全部进工具协议声明，五处按名硬编码名单退役；漏声明 fail-closed 转人工审批，不再静默猜。
- **结构化工具结果**：成败判定唯一来源 `ToolExecuteResult.status`，按输出前缀嗅探成败退役——工具不再因输出文案碰巧含 "Error" 被误判失败。
- **运行时参数校验**：执行前按 JSON Schema（ajv v8）校验入参，畸形调用提前拦截并回结构化报错；MCP 工具按目标 schema 共享同一校验。

### 压缩与上下文治理（路线 #7 + 收尾批次）

- **压缩熔断单点治理**：超预算单元确定性预截断（保配对、去中段），超长工具结果不再把压缩打熔断、会话可续；熔断文案改指真实根因与自愈指引。
- **todo 完成度守卫**：收尾时清单仍有未完成项自动推一轮核对（全程生效、限 1 次预算，与 EARLY_FINAL 互补）。
- **超长输出侧车治理**：`完整原文已存档` 契约提为共享常量；侧车按会话总量 64MB 闸（mtime 最旧先淘汰）；postHook 截断输出同接侧车。

### 扩展面信任与记忆治理（路线 #9）

- **hooks 首跑审批门**：项目级 command/http/agent 规则首次执行强制人工确认，「总是允许」落盘 trusted_hooks.json 后直通；项目配置声明 `requireApproval: false` 摘不掉门；无审批通道 fail-closed 跳过。
- **记忆治理三件套**：memory_delete 升强制人工审批；memory_save 条数 200 / 索引 16KB 双上限；读写记 last-used 供日后淘汰与画像。

### 召回质量与多模态（路线 #10）

- **归档索引中文召回增强**：CJK 路径段、中文引号报错原文、错误码、URL、中文实体串入索，大小写归一去重——中文项目的旧上下文召回不再漏。
- **新工具 read_image**：图片视觉读取（vision 闸前置，base64 不进文本上下文）；read_file 命中图片扩展名自动转介。
- 跨 run 衰减折叠提示改指 recall（带确切 tool_call_id），被压缩原文可检索取回。

### VSCode 端

- **webview 防腐化拆分**：app.js 2236 行巨石拆为 9 个 ES 模块（state→markdown→diff→rows→toolbar→panels→modals→composer→events，bundle 入口与宿主零改动），顺手修 onMessage commands 分支调用闭包内 updateSlashMenu 的 ReferenceError。

### 工程质量

- **CI 守门上线**：GitHub Actions typecheck + 全量单测；失败时摘要进 run summary / artifact / 回推分支，无鉴权可诊断。
- **agent 热路径 14 项优化**（前缀缓存零影响）；**evals 三套成型**（任务级 16 题基线含成本折算列、压缩质量、风险分类器 + 扩展面行为级 eval）。
- **本地使用日志**：usageLog 落盘 + usage-report 三读口，真实使用数据回路。
- memory_save description 200 字符限长 + 持久记忆系统单测；读取工具失败文案统一 toolFailure 工厂出口；native realpath 统一修 Windows 8.3 短名误判越界。

## 1.0.61

工程质量与读代码体验修复（本版起追平此前本地打包、未上架的 1.0.64 / 1.0.65 全部内置更新，明细见本节末「本地 1.0.64 / 1.0.65」两个子节）。

- **修复：读代码被脱敏误伤**：内容脱敏此前把 `apiKey: process.env.XXX` 这类变量引用也打码成 `[MASKED_SECRET]`——agent 读自己项目代码只见掩码、看不到配置来源。现只打码引号包裹的字面量与 `Authorization: Bearer` 形态，变量引用原样放行（附 privacy-mask 回归测试）。
- **修复：无凭证环境测试/加载整崩**：OpenAI client 改 `getModel()` 懒构造，缺 `DEEP_SEEK_API_KEY` 不再在 import 期炸掉整条依赖链；`npm test` 无凭证 455/455 全绿，`npm run typecheck` 回绿（6 处 TS2775 清零）。
- **压缩落盘顺序铁律结构化**：「先写滚动状态、再写压缩事件」抽成 persistCompaction 单点，两份复制实现收敛为一处——崩溃恢复的方向性保证不再靠注释自觉。
- **nudge 行为锁死**：新增 27 条表驱动用例钉死六类守护（PLAN_FIRST / PHANTOM / EARLY_FINAL / TOOL_DIGEST / 周期自评 / 重复检索）的触发、预算与优先级，含两次事故回归钉（「你好」寒暄放行、实质长总结限长放行）。

### 本地 1.0.65（已并入 1.0.61 上架批次）

执行中动画（busy 指示）+ trace 记录生效模型。

- **全局状态栏指示**：任一页签 agent 执行中，VSCode 底部状态栏出现「⟳ DeepSeeker-Code」（CSS 自旋），点击直达聊天页签；面板被切走/最小化也能一眼看出「还在跑」，全部结束自动熄灭。
- **输入框上方 busy 条**：生成期间显示「⟳ 生成中… Ns」实时计时，结束即隐藏。
- **工具行转圈 + 已跑秒数**：running 状态的工具卡片右侧显示旋转 spinner 与逐秒计时（纯 CSS 动画 + 1s 定时器只改文本节点，不重建行，保留展开状态），工具结束被 ✓/✕ 状态替换。
- **trace 记录生效模型**：`llm.request` / `llm.response` 事件 metadata 新增 `model` 字段（streamInference 埋点），跨模型对账 / 按模型折算费用可直接分组，不再靠猜。

### 本地 1.0.64（已并入 1.0.61 上架批次）

模型名对齐官方在售清单 + 选择器清单实时化 + 修复死页签。

- **候选清单语义改为「非空 = 全量替换」**：设置项 `deepseekerCode.models` 配了什么选择器就只显示什么（此前是追加在内置之后，删不掉内置三项）；留空/未配回退内置 deepseek-flash / deepseek-v4-pro / deepseek-flash-vision-exp。
- **修复：未配置模型时选择器无「当前」标记、光标不落在生效模型上**。状态快照此前下发裸覆盖值（未配置时为空串，webview 匹配不到任何候选），现兜底为全局生效模型（core 默认 deepseek-flash）——标题「当前：…」、行内 ● 标记、预选光标三者一致。
- **修复：`/switch` 选择器显示已删除的候选模型**。聊天框 `/switch` 此前用 webview 缓存的快照清单直开（只在 state 消息时刷新），改了设置项后没有新快照落地就吃到旧清单。现一律经 host 回环现读设置（与命令面板入口同源），改动即时生效。
- **模型默认值更名**：`deepseek-v4-flash` → `deepseek-flash`（官方 API 当前在售名，2026-09-14 核对）。任何地方（env / 设置 / 记住的选择）都未配置模型时缺省 `deepseek-flash`；候选清单同步为 deepseek-flash / deepseek-v4-pro / deepseek-flash-vision-exp。此前手动配过旧名 `deepseek-v4.1-flash` / `deepseek-v4-flash` 的设置项需改为新名或清空走默认。
- 选择器预选：「切换模型」选择器打开时默认定位并预选当前使用中的模型。
- 修复：关闭最后一个聊天页签后再点「打开聊天」必报「Webview is disposed」，且不重载窗口永不自愈。
  - 根因：页签销毁清理时 `activeTab = latestTab()` 的求值顺序缺陷——`latestTab()` 优先读 `activeTab`，而此刻它仍指向正被销毁的面板，等于自己赋值给自己，死引用永久滞留。之后 openChat/newSession/selectModel 等命令经 `revealTab` 对已销毁面板 `reveal()` 直接抛错，且 `tabs` 为空也永远走不到新建分支。
  - 修法：`latestTab()` 只认活页签（跳过 `disposed`）；`onDidDispose` 里 `activeTab` 直接从过滤后的 `tabs` 取尾，不再经 `latestTab()` 自我引用。
  - 同类加固：`handleUploadImage` 在文件落盘 `await` 期间面板可能已销毁，回投 `imageSaved` 前补 `disposed` 守卫，消除同源未处理 rejection。
