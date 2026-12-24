# DeepSeeker-Code for Visual Studio Code

> DeepSeek 优先、多模型可插拔的终端级 agent（自研 agentic 架构，智谱 GLM 已接入）：agent 主循环 + 工具系统 + MCP + Hooks + Skills + 计划模式 + Undo 回退。
>
> **English** — DeepSeeker-Code is an open-source, local-first AI agent for VS Code — DeepSeek by default, pluggable models (Zhipu GLM included): a streaming agent loop with a full toolchain (files / commands / search / web), an approval gateway, two-phase plan mode, undo, and four extension mechanisms (MCP / Hooks / Skills / sub-agents). Single-user by design — your API key, your machine, no server. Install from the Marketplace (`code --install-extension deepseeker-code.deepseeker-code`), set a DeepSeek API key, done. The detailed docs below are in Chinese.

DeepSeeker-Code 把一个完整的 agent 编码引擎塞进 VS Code 的一个聊天面板：流式逐字输出、可折叠思考过程、工具调用卡、内联审批、两阶段计划模式、历史会话续接、文件级 Undo 回退，以及对 MCP / Hooks / Skills / 声明式子 Agent 的全套支持。支持 `!<命令>` shell 直执行（不经模型、本机直跑，输出进下轮上下文）。

- **自包含，无需另装 CLI**：整个 core 引擎已内联进插件，只需填一个 DeepSeek API Key 即可用。
- **与终端版 CLI 同源**：两者共享同一套 core 引擎和 `~/.deepseeker-code/` 数据目录，同一项目下会话可互续。

![DeepSeeker-Code VS Code 插件——侧边栏对话、左右对比 diff、审批网关、成本/上下文健康 HUD](https://cdn.jsdelivr.net/gh/xknk/deepseeker-code@main/docs/images/vscode-panel-zh.png)

---

## 安装

### 方式一：VS Code 扩展市场（推荐）

市场页：[DeepSeeker-Code](https://marketplace.visualstudio.com/items?itemName=deepseeker-code.deepseeker-code)（扩展面板 `Ctrl+Shift+X` 搜索 **DeepSeeker-Code**），或命令行直装：

```bash
code --install-extension deepseeker-code.deepseeker-code
```

### 方式二：从 .vsix 安装

```bash
# 在 VS Code 命令面板（Ctrl+Shift+P）执行：
# Developer: Install Extension from Location...  →  指向本目录
# 或命令行：
code --install-extension deepseeker-code-<version>.vsix
```

---

## 快速开始

1. **配置 API Key**：打开 VS Code 设置，搜索 `deepseekerCode`，在 **API Key** 填入你的 DeepSeek API Key（也可改用环境变量，见下）。
2. **打开聊天面板**：命令面板执行 `DeepSeeker-Code: 打开聊天`。
3. **开始对话**：在输入框提问即可。agent 会自主读文件、改代码、跑命令，危险操作会弹审批条。

---

## 功能特性

- **流式输出**：逐字打字效果 + 可折叠的思考过程块。
- **图片贴图提问（零配置）**：输入框支持 Ctrl+V 直接粘贴截图（微信/QQ 等截图工具）或点击按钮上传（单张 ≤8MB），chip 悬停显 × 可移除，发送后用户消息气泡内联缩略图回显，历史会话回放同样还原。无需任何配置：图片默认随消息乐观直发模型上下文，多模态模型（含名字无 vision/vlm 标记的，如 deepseek-v4.1-flash）直接看图；若端点报「不支持图片」（400），本轮自动降级为文本占位并重试（用户无感、UI 提示一条），按模型 id 记入 `~/.deepseeker-code/model-capabilities.json` 永久记住，此后图片自动存 `~/.deepseeker-code/tmp/paste/`（不进项目目录、不污染 git，>24h 自动清扫），落盘路径随消息带给模型，由已配置的图像识别 MCP 工具中转读图（用户输入框保持零文本）。env `DEEP_SEEK_VISION` 为逃生门：`=1`/`true` 强开、`=0`/`false` 强关，未设走自学习。不贴图时请求体逐字节不变。已知局限：个别 OpenAI 兼容代理对不支持图片的模型不报错、静默丢图——此类端点无法自学习，请用 `DEEP_SEEK_VISION=0` 显式关闭。
- **长任务细节不丢**：上下文自动压缩，被压缩归档的原始消息与工具结果经 `recall` 工具按需检索取回（文件类结果带实时 mtime 校验，防过期盲改），超长工具结果脱敏侧车存档、分页取回。
- **工具调用**：读/写/编辑文件 + 符号大纲、运行命令（前台/后台）、ripgrep 搜索 + glob、Git 操作集、网页抓取与搜索、HTTP 客户端（联调）、TypeScript 诊断与跳转、Word/PDF/Excel 阅读，每步以工具卡展示。
- **审批网关**：写操作 / 危险命令弹内联审批（允许本次 / 总是允许 / 拒绝）；「总是允许」会智能落成 glob 规则持久化。
- **代码变更 diff 视图**：文件修改工具卡内联左右对比（红删绿增），点击放大全屏阅读（Esc / ✕ / 点空白关闭），亦可「⎇ 打开左右对比」唤起原生 `vscode.diff` 编辑器长期对照；不依赖 git。
- **两阶段计划模式**：先只读调研出方案 →「准备开始编码？」审批（是并自动接受编辑 / 是并手动审批编辑 / 编辑方案 / 否——留在计划模式继续迭代修订）→ 再落地实现；计划 / 自动模式下输入框带彩色边框与模式徽标。
- **结构化提问**：agent 需要澄清时以选项按钮提问，而非盲猜。
- **提问钉顶（对标 Claude Code）**：长回答把提问顶出视野时，当前轮提问自动钉在消息区顶部——紧凑边框卡片 + 右上角 HH:MM 时间戳，超过 2 行自动钳高、底部渐变溶入底色；悬浮卡片显「展开」（全屏浮层读原文）与 ↺ 撤回徽标。纯 CSS sticky 驱动，贴底跟随与历史回放不受影响。
- **逐消息撤回（↺）**：每条提问 hover 显 ↺ 徽标，点击回滚到「此消息发送前」——对话消息与文件变更可选回滚，原文自动回填输入框可改写重发（⏱ 检查点回滚的单消息快捷形态）。
- **任务结算单**：每个任务完成落「结算单」行，按官网价折算真实花费（`DEEP_SEEK_PRICE_*` 可覆盖，无价模型只显 token）；`/usage` 聚合近 7 天花费 / 缓存节省额 / 费用 top 会话。
- **预算制运行**：`/budget` 设单任务花费上限（¥），触顶先软提醒、120% 轮边界硬截断；子代理花费经 reportCost 合并计账。
- **上下文健康 HUD**：输入框旁水位环显上下文填充（<50% 隐藏、70% 橙 / 90% 红），悬停看已用/窗口/压缩次数，点击手动压缩；旁边胶囊显会话累计花费与最近 run 缓存命中率。
- **挂机批处理**：`deepseeker-code batch add|list|run|clean`——验收命令必填的工单挂 `<项目>/.deepseeker-code/batch/` 队列，`batch run` 串行执行（worktree 隔离 + 审批自动应答 + 直跑验收），报告落 `done/`、改动 worktree 保留待人工处置；命令面板「查看挂机队列」可只读看队列与报告。
- **检查点回滚**：每次提问发送前自动记检查点，⏱ 面板原地回滚到任一检查点，可选联动恢复此后被改过的文件（先文件恢复、再截断对话，反向备份保手动改动可逆）。
- **Composer 工具箱**：输入框 "/" 按钮开统一动作面板（Context / Model / Commands 分组 + 模糊过滤 + 全键盘导航）；`@` 文件提及全工作区模糊搜索；`/bookmark` 收藏常用 prompt；会话导出 Markdown。
- **历史会话**：`/sessions`（工具栏时钟图标 / 命令面板「历史会话」）打开右侧抽屉点选续接过往会话——列表懒加载（首屏 50 条，滚到底自动续载；消息数按需补全），搜索框全量过滤；同一项目目录的会话在 CLI 与插件间互通。
- **页签随窗口恢复**：聊天页签随编辑器布局保存，重载窗口 / 重启 VS Code 后原位恢复并各自回放自己的会话；回放直接落在最新内容上（更早的消息滚到顶部按需加载），不再从头滚到底。
- **Undo 回退**：每次写操作前自动备份，可按操作回退文件变更。
- **持久记忆**：跨会话记忆（用户偏好 / 反馈 / 项目约束 / 外部资源），agent 主动保存与召回。
- **多根工作区**：agent 跟随「当前活动编辑器所属文件夹」工作，无需手动切目录。
- **MCP / Hooks / Skills / 子 Agent**：完整的声明式扩展机制（见下「可扩展配置」）。

---

## 配置

### VS Code 设置项

命令面板 → `Preferences: Open Settings` → 搜索 `deepseekerCode`：

| 设置项 | 说明 |
|---|---|
| `deepseekerCode.apiKey` | DeepSeek API Key。**留空**则回退读取环境变量 `DEEP_SEEK_API_KEY`。 |
| `deepseekerCode.model` | 默认模型（如 `deepseek-flash` / `deepseek-v4-pro`）。**留空**回退 `DEEP_SEEK_MODEL`，再缺省 `deepseek-flash`。 |
| `deepseekerCode.apiUrl` | API 基址（兼容 OpenAI 协议的代理可改）。留空回退 `DEEP_SEEK_API_URL`，再缺省 `https://api.deepseek.com`。 |
| `deepseekerCode.auxModel` | 辅助模型（摘要等轻量任务）。留空回退 `DEEP_SEEK_AUX_MODEL`，再缺省 `deepseek-flash`。 |
| `deepseekerCode.provider` | 默认厂 id（`deepseek` / `zhipu`），等价 `DEEP_SEEK_PROVIDER`；留空即 deepseek。aux/摘要跟默认厂走。 |
| `deepseekerCode.providers` | 厂商凭证组，一厂一条目 `{apiKey, apiUrl, model, auxModel}`（真值覆盖旧扁平设置与 env）。示例（GLM 套餐）：`providers.zhipu.apiUrl = https://open.bigmodel.cn/api/coding/paas/v4`。 |
| `deepseekerCode.models` | 选择器候选清单。**非空=全权接管**（配什么弹什么，仅补当前生效模型）；留空回落 `~/.deepseeker-code/config.json` 的 `models` 键，再空用自动跨厂并集。 |
| `deepseekerCode.reasoningEffort` | 推理力度：`high` / `max`（low/medium 已废弃）。留空回退环境变量，缺省 `high`。 |
| `deepseekerCode.thinking` | 深度思考：`on` / `off`，留空默认开。选 `off` 等价 `DEEP_SEEK_THINKING=0`。 |
| `deepseekerCode.parallelSafeTools` | 同轮 SAFE 只读工具并发（写/审批/后台仍串行）。**默认开**；关掉回退完全串行。 |
| `deepseekerCode.workflowConcurrency` | run_workflow 子 agent 并发上限。留空(0)回退环境变量，缺省 4。 |
| `deepseekerCode.workflowMaxSteps` | run_workflow 单次最大步骤数。留空(0)回退环境变量，缺省 8。 |
| `deepseekerCode.streamIdleTimeoutMs` | 流式 idle 超时(ms)。留空(0)回退环境变量，缺省 120000。 |
| `deepseekerCode.searchProvider` | 联网搜索后端：`deepseek` / `tavily` / `bing` / `ddg`。留空回退 `SEARCH_PROVIDER` 环境变量，再自动选择（有 DeepSeek key 走自家搜索，其次 Tavily，再否则 Bing）。设置后覆盖环境变量。 |
| `deepseekerCode.locale` | 界面/回复语言：`zh` / `en`，留空表示首次询问。 |

> 优先级：**设置项 > 环境变量 > 内置默认**。留空(0/未选)的设置项不覆盖环境变量。VSCode 插件**不读取** CLI 的 `~/.deepseeker-code/config.json`——所有配置都在设置界面完成（如需跨 CLI/VSCode 共享某项，用环境变量）。
>
> 智谱 provider（`DEEP_SEEK_PROVIDER=zhipu`）：`apiKey`/`model`/`auxModel`/`apiUrl` 四个设置项**不生效**（改认 `ZHIPU_*` 环境变量，见下）；`thinking`/`reasoningEffort`/`streamIdleTimeoutMs` 仍生效（经共享 `DEEP_SEEK_*` 环境变量下发）。

### 环境变量

> VS Code 里设置环境变量的方式：在系统环境变量里配置，然后**重启 VS Code**（插件激活时读取，激活后改环境变量无效）。

#### 模型 / API（`DEEP_SEEK_*` — 指向 DeepSeek 厂商）

| 变量 | 作用 | 默认 |
|---|---|---|
| `DEEP_SEEK_API_KEY` | DeepSeek API Key（与 `deepseekerCode.apiKey` 二选一，必填） | — |
| `DEEP_SEEK_API_URL` | API 基址（兼容 OpenAI 协议的代理可用此项改） | `https://api.deepseek.com` |
| `DEEP_SEEK_MODEL` | 主模型 | `deepseek-flash` |
| `DEEP_SEEK_AUX_MODEL` | 辅助模型（摘要 / 风险分类） | `deepseek-flash` |
| `DEEP_SEEK_PLAN_MODEL` | 计划期模型兜底：计划模式 run 用它覆盖会话模型（`/plan-model` 命令 > 本 env > 跟随会话模型） | 未设（跟随会话模型） |
| `DEEP_SEEK_SUBAGENT_MODEL` | 子代理兜底模型：调用参数与声明式 agent 均未指定 model 时生效（压过继承父会话模型） | 未设（继承父模型） |
| `DEEP_SEEK_REASONING_EFFORT` | 推理强度，仅 `high` / `max`（`low`/`medium` 已废弃） | `high` |
| `DEEP_SEEK_THINKING` | 深度思考开关，设 `0` 关闭 | 开 |
| `DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS` | 流式 idle 超时（ms） | `120000` |
| `DEEP_SEEK_VISION` | 视觉多模态逃生门：贴图默认乐观直发（端点报不支持时自动降级为文本并按模型记住）；`=1`/`true` 强开、`=0`/`false` 强关 | 自动 |
| `DEEP_SEEK_IMAGE_TOKENS` | 单张图片折算 token 数（下限 100） | `1500` |

#### 模型 / API（`ZHIPU_*` — 指向智谱厂商，需 `DEEP_SEEK_PROVIDER=zhipu`）

| 变量 | 作用 | 默认 |
|---|---|---|
| `DEEP_SEEK_PROVIDER` | LLM 后端：`deepseek` / `zhipu`（启动期定后端，运行期不可切；非法值启动即报错） | `deepseek` |
| `ZHIPU_API_KEY` | 智谱开放平台 API Key（`DEEP_SEEK_PROVIDER=zhipu` 时**必填**，与 `deepseekerCode.apiKey` 无关） | — |
| `ZHIPU_API_URL` | API 基址。**端点分轨**：标准按量 key 留空用默认；GLM Coding Plan 套餐 key 必须设 `https://open.bigmodel.cn/api/coding/paas/v4`（套餐 key 打标准端点付费模型恒 429/1113「余额不足」） | `https://open.bigmodel.cn/api/paas/v4` |
| `ZHIPU_MODEL` | 主模型 | `glm-5.4` |
| `ZHIPU_AUX_MODEL` | 辅助模型（摘要 / 风险分类） | `glm-5.3-flash` |

> `DEEP_SEEK_PROVIDER=zhipu` 时设置项的 `deepseekerCode.apiKey`/`model`/`auxModel`/`apiUrl` 不生效，只能经上面这批环境变量配置（`thinking`/`reasoningEffort`/`streamIdleTimeoutMs` 设置项仍生效）。

#### 产品行为（`DEEPSEEKER_CODE_*` / `DEEP_SEEK_*`）

| 变量 | 作用 | 默认 |
|---|---|---|
| `DEEPSEEKER_CODE_DATA_DIR` | 用户数据目录（会话/skills/hooks/mcp 全在此；解决 Windows C 盘小等场景） | `~/.deepseeker-code` |
| `DEEP_SEEK_PARALLEL_SAFE_TOOLS` | 设 `0` 关闭同轮只读工具并发（默认开） | 开（并发） |
| `DEEP_SEEK_WORKFLOW_CONCURRENCY` | run_workflow 子 agent 并发上限 | `4` |
| `DEEP_SEEK_WORKFLOW_MAX_STEPS` | run_workflow 单次步数上限 | `8` |
| `RUN_COMMAND_AUTO_BG_MS` | run_command 前台超时自动转后台阈值（ms）；到期进程收编进后台注册表返回 task_id，不杀进程 | `120000` |
| `DEEP_SEEK_BANG_TIMEOUT_MS` | `!` 直执行命令超时（ms），超时杀进程并标注；输出截断 4000 字符保头尾 | `60000` |
| `SEARCH_PROVIDER` | 搜索后端 `deepseek` / `tavily` / `bing` / `ddg`（设置项 `deepseekerCode.searchProvider` 同款，设置项优先） | 自动（有 DEEP_SEEK_API_KEY 用 DeepSeek 自家搜索，其次 Tavily，再否则 Bing） |
| `TAVILY_API_KEY` | Tavily 搜索密钥 | — |
| `WEB_FETCH_ALLOW_PRIVATE` | 设 `1` 放行 web_fetch 访问内网/回环（云元数据端点仍硬拦） | 关（SSRF 安全） |
| `MCP_CONFIG` | MCP 配置文件路径 | `<数据目录>/mcp.json` |

### 引擎偏好（`settings.json` 的 `engine` 段）

少数用户偏好类参数可在 settings.json 里调（CLI 与插件共享）。在数据目录下编辑 `settings.json`：

```jsonc
// ~/.deepseeker-code/settings.json （或 DEEPSEEKER_CODE_DATA_DIR 指向的目录）
{
  "engine": {
    "undoEnabled": true,              // Undo 总开关：false 跳过所有写前备份（紧急降级）
    "undoBackupSensitive": "skip",    // 敏感文件(.env/私钥)备份策略：skip|deny|allow
    "undoRetentionDays": 7,           // Undo 备份保留天数
    "traceRetentionDays": 7,          // trace 诊断日志保留天数
    "MAX_TOOL_RESULT_CHARS": 16000,   // 单次工具结果截断长度（读大日志可放宽）
    "memoryExternal": false           // 外部记忆桥接：true 只读接入其他 agent 规则文件（CLAUDE.md/AGENTS.md 等，内容将随请求发给 DeepSeek API）
  }
}
```

> 项目级 `<项目>/.deepseeker-code/settings.json` 的 `engine` 段会**覆盖**全局。非法值会被忽略并告警。
>
> ⚠️ **不可调**：上下文窗口（`MAX_HISTORY_TOKENS`）、压缩阈值（`COMPACT_RATIO`）、推理轮数等是针对 DeepSeek-V4 精调过的引擎参数，刻意不开放——调高反而越过精度甜点区。如确需改，改源码重编。

---

## 聊天内命令

在输入框以 `/` 开头（弹出补全菜单，随选中项滚动，与 CLI 命令集对齐）：

| 命令 | 作用 |
|---|---|
| `/plan` | 切换计划模式（只读调研 → 方案 → 实现） |
| `/auto` | 切换自动模式（按权限规则自动执行，少打断） |
| `/model <名称>` | 切换模型 |
| `/plan-model <id>` | 计划期模型（仅计划模式 run 生效）：`off` 清除、无参弹选择器（首项「跟随会话模型」=清除）；与 `/model` 相互独立，跨重载窗口记住 |
| `/thinking <off\|high\|max>` | 切换思考强度 |
| `/lang <zh\|en>` | 切换语言 |
| `/output-style <名称>` | 切换输出风格（人格），`off` 恢复默认 |
| `/sessions` | 列出并续接历史会话 |
| `/fork` | 从当前会话某轮回复处分叉出新会话 |
| `/clear`、`/new` | 新会话 |
| `/status` / `/usage` / `/context` | 查看状态 / 用量 / 上下文 |
| `/permissions` / `/mcp` / `/hooks` | 查看已加载的权限规则 / MCP / Hooks |
| `/trust` | 管理已信任目录（列出 / 撤销，撤销后重载窗口生效） |
| `/debug` | 调试信息 |
| `/help` | 帮助 |

> `commands/` 目录下的自定义命令在引擎加载完成后自动并入 `/` 菜单（回车即交给 agent 展开）。插件激活后面板立即可用——引擎（MCP/skills/命令）后台初始化，首次提交前自动等待就绪。

---

## 可扩展配置（声明式）

下列配置对 CLI 与 VS Code 插件**完全一致**，都从 `~/.deepseeker-code/`（全局）+ `<项目>/.deepseeker-code/`（项目，需信任该目录）读取：

| 配置 | 位置 | 作用 |
|---|---|---|
| **Hooks** | `settings.json` 的 `hooks` 段 | 6 类生命周期事件（PreToolUse/PostToolUse/UserPromptSubmit/Stop 等）触发命令/http/注入/子 agent |
| **权限规则** | `settings.json` 的 `permissions` 段 | `allow`/`deny`/`ask` 细粒度工具放行（命令类建议精确串，如 `run_command(npm test)`；前缀通配 `npm:*` 会把 `npm install`/`npm exec` 全族免审，勿作常规姿势） |
| **状态栏** | `settings.json` 的 `statusLine` 段 | 自定义底部状态栏命令（CLI 专用，插件不消费） |
| **MCP** | `mcp.json`（独立文件，**非** settings.json） | 接入外部 MCP server 工具 |
| **Skills** | `skills/<name>/SKILL.md` | 可被 agent 按需加载的技能包 |
| **子 Agent** | `agents/<name>.agent.md` | 声明式子 agent 角色（frontmatter 可声明 `model`；spawn_agent/run_workflow 也可传 `model` 参数——优先级 调用参数 > frontmatter > env `DEEP_SEEK_SUBAGENT_MODEL` > 继承父会话模型） |
| **斜杠命令** | `commands/<name>.md` | 自定义 `/命令` |
| **输出风格** | `output-styles/<name>.md` | 自定义回复人格 |

settings.json 完整示例（代码真正消费的字段）：

```jsonc
{
  "engine": { /* 见上 */ },
  "hooks": {
    "PreToolUse": [
      { "matcher": "run_command", "command": "./audit.sh", "denyOnNonZero": true }
    ],
    "UserPromptSubmit": [
      { "type": "prompt", "text": "涉及数据库时先确认备份策略。" }
    ]
  },
  "permissions": {
    "allow": ["run_command(npm test)", "read_file(src/*)"],
    "deny":  ["read_file(.env)", "run_command(rm:*)"],
    "ask":   ["web_fetch(*)"]
  }
}
```

MCP 配置（`mcp.json`，独立文件）：

```jsonc
{
  "mcpServers": {
    "local":  { "command": "npx", "args": ["-y", "@xxx/server"], "env": { "KEY": "..." } },
    "remote": { "type": "http", "url": "https://.../mcp", "headers": { "Authorization": "Bearer ..." } }
  }
}
```

---

## 数据目录

默认 `~/.deepseeker-code/`（可用 `DEEPSEEKER_CODE_DATA_DIR` 改位置）。布局：

```text
~/.deepseeker-code/
├── settings.json          # 声明式配置（engine/hooks/permissions/statusLine）
├── mcp.json               # MCP server 配置（独立文件）
├── prefs.json             # UI 偏好（语言等）
├── skills/                # 全局 skills
├── agents/                # 全局子 agent
├── commands/              # 全局斜杠命令
├── output-styles/         # 全局输出风格
└── <工作区key>/           # 按工作区隔离的会话 transcript / trace / undo 备份
```

> 工作区 key 由项目绝对路径的 sha256 短哈希派生，故**同一项目在 CLI 和 VS Code 打开会命中同一份会话历史**。

---

## 架构

![DeepSeeker-Code 架构总览——入口层 / Agent 内核 / 工具层 / 模型底座 四层](https://cdn.jsdelivr.net/gh/xknk/deepseeker-code@main/docs/images/architecture-zh.png)

```text
┌─────────────────────────────┐        ┌──────────────────────────────┐
│  webview（前端，零依赖 DOM）  │  ◄──►  │  extension host（Node 进程）  │
│  聊天流 / 审批条 / 方案卡 /     │ 消息   │  extension.ts 激活/chdir/env  │
│  提问 / 工具栏 / 历史会话       │ 协议   │  host.ts 会话编排             │
└─────────────────────────────┘        └──────────────┬───────────────┘
                                                      │ handleUnifiedChat / agentTools / initEngine
                                              ┌───────▼───────┐
                                              │  core（内联）  │  runAgent / MCP / hooks / undo / skills…
                                              └───────────────┘
```

- **配置注入通道**：插件激活时把 `apiKey`/`model` 写入 `process.env`、`chdir` 到工作区，**之后**才动态 import core；core 的 `appConfig` 与文件沙箱随之就位。
- **引擎后台加载**：activate 注册完命令即返回（面板秒开），`initEngine`（MCP/skills/命令目录）后台初始化；首轮提交经 `waitEngineReady` 闸门等待注入完成，自定义斜杠命令就绪后推给 webview 并入 `/` 菜单。
- **审批**：core 的 `createWebRequestApproval` 把 `approval_request` 发给前端 → 前端弹按钮 → `resolveUserApprovalLock` 解锁挂起的工具调用。
- **多根工作区**：按「活动编辑器所属文件夹」解析项目根，每次提问自动跟随，无需重载窗口。

---

## 开发与调试

> 以下面向贡献者。普通用户无需关心。

```bash
cd src/vscode
npm install
npm run build      # 产出 dist/（extension.js 内联 core 全部源码 + webview.js + 资产）
npm run dev        # 监听模式
npm run package    # 打 .vsix（esbuild 瘦身：纯 JS 依赖全 bundle，只 external vscode + vscode-ripgrep）
```

- **F5 调试**：用 VS Code 打开 `src/vscode/`，F5 启动「Run Extension (DeepSeeker-Code)」（preLaunchTask 自动 `node build.mjs`），会弹出 Extension Development Host 新窗口。
- **打包瘦身约定**：`build.mjs` 把 openai/undici/ignore/typescript 等纯 JS 依赖 bundle 进 `dist/extension.js`，`dependencies` 只留 `vscode-ripgrep`（原生 rg 二进制），故 vsix ~4.8MB（随 read_docx/read_pdf/read_xlsx 等新工具引入 mammoth/exceljs/unpdf 等纯 JS 依赖而增长）。新增运行时依赖默认进 `devDependencies`（会被 bundle），只有原生二进制才进 `dependencies`。

---

## 已知限制

- webview 前端零依赖，markdown 为最小渲染器（代码块/行内码/粗体/列表/链接/标题）。
- 插件激活后修改环境变量需重启 VS Code 方能生效（core 模块加载期冻结）。
- 关闭面板时若仍有挂起的审批/提问，重开后需重新触发。

## License

MIT
