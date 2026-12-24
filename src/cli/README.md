# DeepSeeker-Code

> DeepSeek 驱动的终端级 AI 编程助手（自研 agentic 架构）：agent 主循环 + 工具系统 + MCP + Hooks + Skills + 计划模式 + Undo 回退。本包是 **React Ink 终端客户端**。
>
> **English** — DeepSeeker-Code is an open-source, local-first AI coding agent that lives in your terminal, powered by DeepSeek: streaming output, collapsible thinking, tool calls with red/green diff previews, inline approvals, two-phase plan mode, session resume, and context compaction with recallable archives. No daemon, no port — the React Ink UI drives the agent engine in-process. `npm i -g deepseeker-code`, set `DEEP_SEEK_API_KEY`, run `deepseeker-code` in your project. The detailed docs below are in Chinese.

```bash
npm i -g deepseeker-code
export DEEP_SEEK_API_KEY=sk-你的key
cd 你的项目
deepseeker-code
```

![DeepSeeker-Code 终端 CLI——流式 agent 主循环：工具调用、diff 审批、成本/缓存实时状态栏](https://cdn.jsdelivr.net/gh/xknk/deepseeker-code@main/docs/images/terminal-cli-zh.png)

DeepSeeker-Code 在你的终端里跑一个自主 agent：流式逐字输出、可折叠思考过程、工具调用卡（编辑类附红绿 diff 预览）、行内 Markdown 渲染（标题加粗、列表对齐）、审批模态、两阶段计划模式（计划 / 自动模式下输入框带边框与模式徽标）、会话恢复、长任务自动压缩且归档细节可经 recall 检索召回。支持 `!<命令>` shell 直执行（不经模型、本机直跑，输出进下轮上下文）。**in-process 直驱引擎**——不走 HTTP/端口，工具审批走 Ink 原生模态。

> 另有 **VS Code 插件**版本（同名 `deepseeker-code`），与终端版同源共享 core 引擎和 `~/.deepseeker-code/` 数据目录，同一项目下会话可互续。

---

## 前置要求

- **Node.js ≥ 20**（esbuild target node20）
- **DeepSeek API Key**：通过 `~/.deepseeker-code/config.json` 的 `apiKey` 字段**或**环境变量 `DEEP_SEEK_API_KEY` 提供（**无交互式输入、无 `--model` 参数**）；两者都缺会直接退出并提示。切智谱（`DEEP_SEEK_PROVIDER=zhipu`）时改认环境变量 `ZHIPU_API_KEY`（config.json 不参与，见「环境变量」）。
- **真实终端（TTY）**：UI 基于 React Ink，依赖 TTY；不要在 `npm run` / 管道 / 非交互 shell 里跑。

---

## 快速开始

```bash
# 1. 全局安装
npm install -g deepseeker-code

# 2. 配置 API Key（二选一）
#    方式 A（推荐，免环境变量）：写入 ~/.deepseeker-code/config.json
mkdir -p ~/.deepseeker-code && echo '{ "apiKey": "sk-你的key" }' > ~/.deepseeker-code/config.json
#    方式 B：环境变量（写入 shell 配置持久化，如 ~/.bashrc / ~/.zshrc / PowerShell $PROFILE）
export DEEP_SEEK_API_KEY=sk-你的key          # Windows PowerShell: $env:DEEP_SEEK_API_KEY="sk-..."

# 3. 进入项目目录运行（agent 的工作区 = 当前目录）
cd ~/projects/my-app
deepseeker-code

# 可选：进入即计划模式
deepseeker-code --plan
```

---

## 命令行参数

| 参数 | 短写 | 作用 |
| --- | --- | --- |
| `--resume <会话id>` | `-r` | 续接指定会话 |
| `--continue` | `-c` | 自动续接本工作区最近一次会话 |
| `--plan` | `-p` | 初始进入计划模式（只读调研 → 方案 → 实现） |
| `--auto` | `-a` | 初始进入自动模式（按权限规则自动执行，少打断） |

> 没有 `--model` / `--print` / `--output-style` / `--session` 等参数。模型经 `DEEP_SEEK_MODEL` 环境变量设；输出风格经运行时 `/output-style <名称>` 切换。

## 聊天内命令

输入框以 `/` 开头（输入 `/` 会弹出补全菜单）：

| 命令 | 作用 |
| --- | --- |
| `/help` | 帮助 |
| `/plan` | 切换计划模式 |
| `/auto` | 切换自动模式 |
| `/model <名称>` | 切换模型 |
| `/plan-model <id>` | 计划期模型（仅计划模式 run 生效）：`off` 清除、无参弹选择器（首项「跟随会话模型」=清除）；与 `/model` 相互独立，跨重启记住 |
| `/thinking <off\|high\|max>` | 切换思考强度 |
| `/lang <zh\|en>` | 切换语言 |
| `/output-style <名称>` | 切换输出风格（人格） |
| `/sessions` | 列出并续接历史会话 |
| `/fork` | 从当前会话某轮回复处分叉出新会话 |
| `/clear` | 新会话 |
| `/status` / `/usage` / `/context` | 查看状态 / 用量 / 上下文 |
| `/permissions` / `/mcp` / `/hooks` | 查看已加载的权限规则 / MCP / Hooks |
| `/trust` | 管理已信任目录（列出 / 撤销） |
| `/debug` | 调试信息 |
| `/exit` / `/quit` | 退出 |

> 菜单超出屏高时随选中项滚动（底栏显示 `n/m 条`）；`commands/` 目录下的自定义命令引擎就绪后自动并入菜单。启动时界面先行渲染，引擎（MCP/skills/命令）后台加载，首次提交前自动等待就绪。

**快捷键**：`Ctrl+C` 退出 · `Esc` 中止/清输入 · `Ctrl+G` 中止当前轮 · `Ctrl+T` 展开/收起思考 · 模态/菜单 `↑↓ Enter`。

---

## 配置

DeepSeeker-Code 支持三种配置来源，优先级 **环境变量 > config.json（CLI）/ 设置项（VSCode）> 内置默认**。环境变量始终最高，作为临时覆盖/CI 的逃生通道。

### 配置文件 config.json（CLI 推荐）

不必再到处设环境变量——把连接/模型/运行时配置写进 `~/.deepseeker-code/config.json`（全局；位于 `DEEPSEEKER_CODE_DATA_DIR` 指向的目录），CLI 启动时自动读取并回填，**仅当对应环境变量未设时才采用 config.json 的值**。

```jsonc
// ~/.deepseeker-code/config.json
{
  "apiKey": "sk-你的key",            // 不必再 export DEEP_SEEK_API_KEY
  "model": "deepseek-flash",
  "auxModel": "deepseek-flash",
  "apiUrl": "https://api.deepseek.com",
  "reasoningEffort": "high",          // high | max
  "thinking": true,                   // 默认开；false 关闭深度思考
  "parallelSafeTools": true,          // 默认开；false 回退同轮工具完全串行
  "workflowConcurrency": 4,
  "workflowMaxSteps": 8,
  "streamIdleTimeoutMs": 120000,
  // ★ providers 组（2026-12-24，一厂一条目，双厂并行/多厂扩展只添条目）
  "provider": "deepseek",             // 默认厂（aux/摘要/无 model 时走它；等价 DEEP_SEEK_PROVIDER）
  "providers": {
    "zhipu": {                        // 配了智谱 key 后 glm-* 模型 id 即可跨厂直用
      "apiKey": "你的智谱key",
      "apiUrl": "https://open.bigmodel.cn/api/coding/paas/v4"   // GLM 套餐 key 必须 coding 端点
    }
  },
  // ★ models（选择器候选清单，非空=全权接管 /switch 与 /plan-model——配什么弹什么）
  "models": ["deepseek-flash", "glm-5.4", "glm-5.3"]
}
```

| 字段 | 类型 | 默认 | 对应环境变量 |
| --- | --- | --- | --- |
| `apiKey` | string | — | `DEEP_SEEK_API_KEY` |
| `apiUrl` | string | `https://api.deepseek.com` | `DEEP_SEEK_API_URL` |
| `model` | string | `deepseek-flash` | `DEEP_SEEK_MODEL` |
| `auxModel` | string | `deepseek-flash` | `DEEP_SEEK_AUX_MODEL` |
| `searchProvider` | string | —（自动） | `SEARCH_PROVIDER` |
| `reasoningEffort` | `high`\|`max` | `high` | `DEEP_SEEK_REASONING_EFFORT` |
| `thinking` | boolean | `true` | `DEEP_SEEK_THINKING`（false→`0`） |
| `parallelSafeTools` | boolean | `true` | `DEEP_SEEK_PARALLEL_SAFE_TOOLS`（false→`0`） |
| `streamIdleTimeoutMs` | number | `120000` | `DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS` |
| `workflowConcurrency` | number | `4` | `DEEP_SEEK_WORKFLOW_CONCURRENCY` |
| `workflowMaxSteps` | number | `8` | `DEEP_SEEK_WORKFLOW_MAX_STEPS` |
| `provider` | string | `deepseek` | `DEEP_SEEK_PROVIDER` |
| `providers` | object | `{}` | `ZHIPU_*` / `DEEP_SEEK_*` 按厂映射 |
| `models` | string[] | `[]`（自动并集） | —（不走 env，两宿主单源） |

> - **VSCode 插件也回填 config.json**（1.0.92+ 单源模式）：activate 时设置项未覆盖的字段（providers/provider/models）自动从 config.json 补——只维护这一份即可双宿主生效；优先级 VSCode 设置 > config.json > 裸 env。
> - 文件缺失或字段留空都安全（回退环境变量/默认）；JSON 解析失败会打 stderr 警告并忽略整个文件，不阻断启动。
> - `DEEPSEEKER_CODE_DATA_DIR` 仍只能用环境变量设（它决定 config.json 的位置，鸡生蛋）。
> - 智谱（zhipu）凭证经 `providers.zhipu` 条目配置（或 `ZHIPU_*` 环境变量）；未知厂 id 静默忽略，代码支持前不报错。
> - config.json 明文存放 `apiKey`（与环境变量同等明文），建议加文件权限（`chmod 600`）。

### 环境变量

#### 模型 / API（`DEEP_SEEK_*` — 指向 DeepSeek 厂商）

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `DEEP_SEEK_API_KEY` | DeepSeek API Key（**必填**） | — |
| `DEEP_SEEK_API_URL` | API 基址（兼容 OpenAI 协议的代理可改此项） | `https://api.deepseek.com` |
| `DEEP_SEEK_MODEL` | 主模型 | `deepseek-flash` |
| `DEEP_SEEK_AUX_MODEL` | 辅助模型（摘要 / 风险分类） | `deepseek-flash` |
| `DEEP_SEEK_PLAN_MODEL` | 计划期模型兜底：计划模式 run 用它覆盖会话模型（`/plan-model` 命令 > 本 env > 跟随会话模型） | 未设（跟随会话模型） |
| `DEEP_SEEK_SUBAGENT_MODEL` | 子代理兜底模型：调用参数与声明式 agent 均未指定 model 时生效（压过继承父会话模型） | 未设（继承父模型） |
| `DEEP_SEEK_REASONING_EFFORT` | 推理强度，仅 `high` / `max` | `high` |
| `DEEP_SEEK_THINKING` | 深度思考开关，设 `0` 关闭 | 开 |
| `DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS` | 流式 idle 超时（ms） | `120000` |
| `DEEP_SEEK_VISION` | 视觉多模态逃生门：贴图默认乐观直发（端点报不支持时自动降级为文本并按模型记住）；`=1`/`true` 强开、`=0`/`false` 强关 | 自动 |
| `DEEP_SEEK_IMAGE_TOKENS` | 单张图片折算 token 数（下限 100） | `1500` |

#### 模型 / API（`ZHIPU_*` — 指向智谱厂商，需 `DEEP_SEEK_PROVIDER=zhipu`）

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `DEEP_SEEK_PROVIDER` | LLM 后端：`deepseek` / `zhipu`（启动期定后端，运行期不可切；非法值启动即报错退出） | `deepseek` |
| `ZHIPU_API_KEY` | 智谱开放平台 API Key（`DEEP_SEEK_PROVIDER=zhipu` 时**必填**） | — |
| `ZHIPU_API_URL` | API 基址。**端点分轨**：标准按量 key 留空用默认；GLM Coding Plan 套餐 key 必须设 `https://open.bigmodel.cn/api/coding/paas/v4`（套餐 key 打标准端点付费模型恒 429/1113「余额不足」） | `https://open.bigmodel.cn/api/paas/v4` |
| `ZHIPU_MODEL` | 主模型 | `glm-5.4` |
| `ZHIPU_AUX_MODEL` | 辅助模型（摘要 / 风险分类） | `glm-5.3-flash` |

> `DEEP_SEEK_PROVIDER=zhipu` 时模型/凭据/基址只能走上面这批环境变量：`config.json` 的 `apiKey`/`apiUrl`/`model` 字段以及 `DEEP_SEEK_MODEL`/`DEEP_SEEK_AUX_MODEL`/`DEEP_SEEK_API_URL` 均不生效（`DEEP_SEEK_THINKING`/`DEEP_SEEK_REASONING_EFFORT`/`DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS` 等运行时开关两家共用）。

#### 产品行为

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `DEEPSEEKER_CODE_DATA_DIR` | 用户数据目录（会话/skills/hooks/mcp 全在此） | `~/.deepseeker-code` |
| `DEEP_SEEK_PARALLEL_SAFE_TOOLS` | 设 `0` 关闭同轮只读工具并发（默认开） | 开（并发） |
| `DEEP_SEEK_WORKFLOW_CONCURRENCY` | run_workflow 子 agent 并发上限 | `4` |
| `DEEP_SEEK_WORKFLOW_MAX_STEPS` | run_workflow 单次步数上限 | `8` |
| `RUN_COMMAND_AUTO_BG_MS` | run_command 前台超时自动转后台阈值（ms）；到期进程收编进后台注册表返回 task_id，不杀进程 | `120000` |
| `DEEP_SEEK_BANG_TIMEOUT_MS` | `!` 直执行命令超时（ms），超时杀进程并标注；输出截断 4000 字符保头尾 | `60000` |
| `SEARCH_PROVIDER` | 搜索后端 `deepseek` / `tavily` / `bing` / `ddg`（config.json 的 `searchProvider` 字段同款，env 优先） | 自动（有 DEEP_SEEK_API_KEY 用 DeepSeek 自家搜索，其次 Tavily，再否则 Bing） |
| `TAVILY_API_KEY` | Tavily 搜索密钥 | — |
| `WEB_FETCH_ALLOW_PRIVATE` | 设 `1` 放行 web_fetch 访问内网/回环（云元数据端点仍硬拦） | 关（SSRF 安全） |
| `MCP_CONFIG` | MCP 配置文件路径 | `<数据目录>/mcp.json` |

> CLI 经 Ink 独占 stdout；core 的 console 日志启动期被静默（调试时注释 `main.tsx` 里的重定向即可恢复）。

### 引擎偏好（`settings.json` 的 `engine` 段）

少数用户偏好类参数可在 settings.json 里调（与 VS Code 插件共享）。在数据目录下编辑 `settings.json`：

```jsonc
// ~/.deepseeker-code/settings.json （或 DEEPSEEKER_CODE_DATA_DIR 指向的目录）
{
  "engine": {
    "undoEnabled": true,              // Undo 总开关：false 跳过所有写前备份（紧急降级）
    "undoBackupSensitive": "skip",    // 敏感文件(.env/私钥)备份策略：skip|deny|allow
    "undoRetentionDays": 7,           // Undo 备份保留天数
    "traceRetentionDays": 7,          // trace 诊断日志保留天数
    "MAX_TOOL_RESULT_CHARS": 16000    // 单次工具结果截断长度（读大日志可放宽）
  }
}
```

项目级 `<项目>/.deepseeker-code/settings.json` 的 `engine` 段会**覆盖**全局；非法值会被忽略并告警。

> ⚠️ **不可调**：上下文窗口（`MAX_HISTORY_TOKENS`）、压缩阈值（`COMPACT_RATIO`）、推理轮数等是针对 DeepSeek-V4 精调过的引擎参数，刻意不开放——调高反而越过精度甜点区。如确需改，改源码重编。

### 声明式配置（Hooks / 权限 / 状态栏 / MCP / Skills）

均从 `~/.deepseeker-code/`（全局）+ `<项目>/.deepseeker-code/`（项目，**首次进入该目录会交互式确认信任**）读取。CLI 与 VS Code 插件**完全一致**：

| 配置 | 位置 | 作用 |
| --- | --- | --- |
| **Hooks** | `settings.json` 的 `hooks` 段 | 生命周期事件（PreToolUse/PostToolUse/UserPromptSubmit/Stop 等）触发命令/http/注入/子 agent |
| **权限规则** | `settings.json` 的 `permissions` 段 | `allow`/`deny`/`ask` 细粒度工具放行（命令类建议精确串，如 `run_command(npm test)`；前缀通配 `npm:*` 会把 `npm install`/`npm exec` 全族免审，勿作常规姿势） |
| **状态栏** | `settings.json` 的 `statusLine` 段 | 自定义底部状态栏命令（stdin 收 JSON 上下文，stdout 首行作状态栏） |
| **MCP** | `mcp.json`（独立文件，**非** settings.json） | 接入外部 MCP server 工具 |
| **Skills** | `skills/<name>/SKILL.md` | 可被 agent 按需加载的技能包 |
| **子 Agent** | `agents/<name>.agent.md` | 声明式子 agent 角色（frontmatter 可声明 `model`；spawn_agent/run_workflow 也可传 `model` 参数——优先级 调用参数 > frontmatter > env `DEEP_SEEK_SUBAGENT_MODEL` > 继承父会话模型） |
| **斜杠命令** | `commands/<name>.md` | 自定义 `/命令` |
| **输出风格** | `output-styles/<name>.md` | 自定义回复人格（`/output-style <name>` 选用） |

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
  },
  "statusLine": { "command": "~/.deepseeker-code/statusline.sh", "padding": 0 }
}
```

状态栏脚本示例（费用 + 缓存命中率 + 上下文水位拼一行，可复制即用）——stdin 收到的 JSON 含
`last_run_cost_yuan` / `session_cost_yuan` / `last_run_cache_hit_rate` / `context.fill_rate`
（成本信任链字段，尚无数据时自动省略该键）：

```bash
#!/usr/bin/env bash
# ~/.deepseeker-code/statusline.sh — 深度适配版：💰 会话 ¥x.xx · 命中 71% · 水位 42%
read -r ctx
node -e '
const c = JSON.parse(process.argv[1]);
const p = [];
if (typeof c.session_cost_yuan === "number") p.push(`💰 ¥${c.session_cost_yuan.toFixed(3)}`);
if (typeof c.last_run_cache_hit_rate === "number") p.push(`命中 ${Math.round(c.last_run_cache_hit_rate * 100)}%`);
if (c.context) p.push(`水位 ${Math.round(c.context.fill_rate * 100)}%`);
console.log(p.join(" · "));
' "$ctx"
```

> 水位为估算口径（与自动压缩判定同公式）；钱的数字来自 usage 真实回传按官方价折算，无价模型不显钱。

MCP 配置（`mcp.json`，独立文件）：

```jsonc
{
  "mcpServers": {
    "local":  { "command": "npx", "args": ["-y", "@xxx/server"], "env": { "KEY": "..." } },
    "remote": { "type": "http", "url": "https://.../mcp", "headers": { "Authorization": "Bearer ..." } },
    "stream": { "type": "sse", "url": "https://.../sse" }
  }
}
```

---

## 数据目录

默认 `~/.deepseeker-code/`（可用 `DEEPSEEKER_CODE_DATA_DIR` 改位置）。布局：

```text
~/.deepseeker-code/
├── config.json            # 连接/模型/运行时配置（CLI 读取，见「配置」段）
├── settings.json          # 声明式配置（engine/hooks/permissions/statusLine）
├── mcp.json               # MCP server 配置（独立文件）
├── prefs.json             # UI 偏好（语言等）
├── skills/                # 全局 skills
├── agents/                # 全局子 agent
├── commands/              # 全局斜杠命令
├── output-styles/         # 全局输出风格
└── <工作区key>/           # 按工作区隔离的会话 transcript / trace / undo 备份
```

> 工作区 key 由项目绝对路径的 sha256 短哈希派生，故**同一项目无论从 CLI 还是 VS Code 打开，都命中同一份会话历史**。首次进入一个新项目目录时，CLI 会交互式询问是否信任（信任后才会加载该项目级 hooks/permissions/skills，防恶意仓库）。

---

## 从源码构建（开发者）

```bash
cd src/cli
pnpm install
pnpm build          # esbuild 产出 dist/cli.mjs（内联 cli + core 源码，外部化 node_modules 依赖）
pnpm start          # 运行打包产物
pnpm dev            # 开发态（tsx 直跑）

# 全局安装本地构建：
pnpm build && npm i -g .
```

- **打包约定（与 VS Code 插件不同）**：CLI 用 `packages: "external"`，所有 node_modules 外部化，运行时从全局 `node_modules` 解析（ink/react/openai 等都是真运行时依赖，故留在 `dependencies`）。发布只发 `dist/cli.mjs` 单文件（`files` 字段）。
- **发布到 npm**：在 `src/cli/` 下 `npm publish`（`prepublishOnly` 自动构建）。安装方 `npm i -g deepseeker-code`。

---

## License

MIT
