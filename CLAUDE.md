# DeepSeeker-Code

DeepSeek 优先的本地 agent（自研 agentic 架构，多模型可插拔——智谱 GLM 已接入，更多可扩展）：agent 主循环 + 工具系统 + MCP + Hooks + Skills。

## 产品定位（评估 / 规划基准）

DeepSeeker-Code 的定位是 **单人本地 AI coding 工具**——DeepSeek 优先、多模型可插拔（智谱 GLM 已接入），供开发者在自己的机器上完成编码工作。

**明确不做**（非本项目范围，评估/对标时勿当缺口）：
- 不做公网部署 / 多租户 / SaaS / 团队协作服务端。
- 不追求强制 TLS、多租户隔离、OS 级沙箱、多进程锁协调、headless 自动审批防护等服务端或重型产品才需要的特性。

**评估准则**：判断"是否满足上线 / 发布"时，以「**单人本地能否稳定完成 AI coding**」为唯一标准，勿套用公网 SaaS 产品的安全 / 规模标准——那是不同产品形态的门槛，不属于本项目。HTTP 服务（`src/core/src/serve/`）仅作为**本地程序化 API 入口**保留（默认 `127.0.0.1`），不是多用户服务端。

## 开发规则

- **优先使用箭头函数**（`const fn = (...) => {...}`），减少 `function` 关键字和 `class` 的使用频率。仅当确实需要 hoisting、`this` 绑定或构造函数语义时才用 `function`/`class`；对象方法可用简写（`execute(args){}`，不算 `function` 关键字）。
- **单测 stdout 已 ASCII 化预载**（`tests/ascii-stdout.mjs`，npm test 自动注入）：node:test v22 的帧管道缺陷（nodejs/node#64061，v22 无上游修复）下，测试/被测代码往 stdout 写非 ASCII 会让全量并发随机挂整文件；预载把 stdout 中文转 `\uXXXX`（stderr 不动；仅 string chunk，含中文 Buffer 仍会触发——当前无此用法）。上游修复进 v22 后可退役（挂账见 `.ai-docs/后续路线.md`）。
- **提交前先看 `git_status` 过目工作区**，只提交本次任务相关的文件（并行会话可能同仓工作，`git add -A` 式提交会吞入对方的半成品——2026-10 曾实际发生，当次的处置是压成一行提示词提醒）。

## 运行与调试

- 服务启动**必须**指定 core tsconfig（`@/` 路径别名只在 `src/core/tsconfig.json` 配置，根 tsconfig.json 没有，否则报 `Cannot find package '@/tool'`）：
  ```
  npx tsx --tsconfig src/core/tsconfig.json src/core/src/serve/index.ts
  ```
- 默认监听 `127.0.0.1:3000`；`HOST`/`PORT` 环境变量可覆盖。鉴权：设 `DEEPSEEKER_CODE_TOKEN` 跨重启稳定，否则启动时随机生成并打印到 stdout。
- provider 切换（启动期定默认厂，运行期不可切，2026-12-21 智谱接入；#17 跨厂路由 2026-12-23）：`DEEP_SEEK_PROVIDER=zhipu` + `ZHIPU_API_KEY=<智谱 key>`；模型 `ZHIPU_MODEL`（默认 glm-5.4）/ `ZHIPU_AUX_MODEL`（默认 glm-5.3-flash）。**端点分轨**：标准 key 用默认 `https://open.bigmodel.cn/api/paas/v4`（按量计费）；GLM Coding Plan 套餐 key 必须设 `ZHIPU_API_URL=https://open.bigmodel.cn/api/coding/paas/v4`（套餐 key 打标准端点付费模型恒 429/1113「余额不足」）。**providers 配置组**（2026-12-24「一次改好」，#18 配置面）：一厂一条目 `{apiKey, apiUrl, model, auxModel}`——VSCode 设置 `deepseekerCode.providers` + `deepseekerCode.provider`（默认厂；组 > 旧扁平四项（`apiKey`/`apiUrl`/`model`/`auxModel`，仍仅 deepseek 语义、兼容保留）> env，activate 期归一）；CLI `~/.deepseeker-code/config.json` 的 `providers`/`provider` 键（env 未设才回填——env 逃生通道惯例；preload-config 期归一）。两宿主映射表同源 core `llm/providerEnv.ts`（零 core import 叶子），**#18 加厂只往组里添条目、格式不再变**；未知厂 id 静默忽略（配置先行、代码后到）。**单源模式（2026-12-24 用户拍板 + 当晚 401 事故加固）**：VSCode activate **先**经 `applyGlobalProvidersConfig()`（覆盖语义——宿主 env 残留的陈旧 key/URL 在此被压掉：注册表项已删但 explorer 未收 WM_SETTINGCHANGE 广播时，进程启动期快照会一直携带旧值，旧 onlyIfUnset 形态让其反压 config.json → 蚂蚁 key 恒 401）落 config.json 的 providers/provider/运行时字段，**再**归一 VSCode 设置（真值覆盖）——只维护 config.json 一份即可双宿主生效，优先级 VSCode 设置 > config.json > 裸 env。`thinking`/`reasoningEffort`/`streamIdleTimeoutMs` 经共享 `DEEP_SEEK_*` env 仍生效；serve（`src/core/src/serve/`）顶层静态 import 无预导入期，继续走裸 env；非法 `DEEP_SEEK_PROVIDER` 值启动期 fail-fast。
- 双厂并行（#17 跨厂路由，2026-12-23）：`DEEP_SEEK_PROVIDER` 语义为**默认厂**（aux/摘要/无 model 时走它），两 key 同设合法且是推荐配置——`DEEP_SEEK_API_KEY` + `ZHIPU_API_KEY`（+ 套餐 key 配 `ZHIPU_API_URL`；亦可全部经 providers 配置组设置，无需系统环境变量）齐备后按模型 id 跨厂路由：`glm-*` 打智谱、`deepseek-*` 打 DS、unknown 回落默认厂；`/model glm-5.4`、`/plan-model glm-5.4`、spawn_agent `model: glm-5.4` 直输即用。推荐形态（缓存玩法 A）：主循环钉死一家（如默认 DS 吃缓存命中价），规划/UI 评审/测试子代理给另一家。缺对方 key 时路由不可达（首次调用显式中文报错，无启动期预检）；`DEEP_SEEK_PROVIDER=replay` 下路由禁用。VSCode 设置项 `model`/`auxModel` 在 zhipu 默认厂下不生效（走 env）——双 key 下切模型走 `/model` 直输或 `/switch` 选择器（候选 = 跨厂并集，对方 key 在场才列对方家族；CLI 与 VSCode 同源），勿在设置项里改。选择器候选接管链：VSCode `deepseekerCode.models` 设置 > config.json `models` 键 > 自动并集——非空即全权接管（配什么弹什么）。
- 配置位置：声明式 hooks → `~/.deepseeker-code/settings.json` 或 `<项目>/.deepseeker-code/settings.json`；skills → 对应目录下的 `skills/<name>/SKILL.md`；输出风格（output-styles）→ `~/.deepseeker-code/output-styles/<name>.md` 或 `<项目>/.deepseeker-code/output-styles/<name>.md`（frontmatter `name`+`description` + persona 正文，`/output-style <name>` 选用）；状态栏（statusline）→ settings.json 的 `statusLine` 段：`{"statusLine":{"command":"<shell 命令>","padding":0}}`，命令经 stdin 收 JSON 上下文、stdout 首行作底部状态栏；模型切换 → `/model <id>` 直输、`/switch` 弹候选选择器（内置跨厂并集 `crossProviderSelectableModels`：默认厂在售档 ∪ 对方家族在售档按 key 在场过滤；候选接管链 VSCode `deepseekerCode.models` 设置 > config.json `models` 键 > 自动并集——非空即全权接管「配什么弹什么」，仅补当前生效模型；VSCode 命令面板「DeepSeeker-Code: 切换模型」同款），选择跨重启记住（双宿主统一存 `~/.deepseeker-code/prefs.json`，core 叶子 `config/userPrefs.ts` 单一实现；VSCode 旧 workspaceState 值仅迁移期回退——未命名工作区窗口每次重启换 workspaceStorage 身位，workspaceState 存不住偏好，12-24 实证后统一）；计划期模型 → `/plan-model <id|off>`（无参弹同款选择器，首项「跟随会话模型」=清除；双宿主统一存 prefs.json `planModel` 键（VSCode workspaceState 旧值仅迁移回退）），env `DEEP_SEEK_PLAN_MODEL` 为机器级兜底，优先级 命令 > env > 跟随会话模型，仅 planMode=true 的 run 生效（与历史 `DEEP_SEEK_PLAN_ENFORCEMENT` 同前缀不同名，无冲突）；子代理模型 → spawn_agent/run_workflow 可传 `model` 参数，优先级 调用参数 > `.agent.md` frontmatter model > env `DEEP_SEEK_SUBAGENT_MODEL` > 继承父会话模型（匿名子代理缺省继承父模型，2026-12-18 修正——此前回退 env 常量 MODEL_NAME）；续跑（resume_session_id）不重传 name/model 时自动沿用首派声明——首派落盘 sidecar `<sid>.jsonl.spawn.json`（声明式清单人设/工具白名单/model 或首派显式模型），显式传参可覆盖（2026-12-24：此前续跑静默丢 manifest，评估/验收首派报错后续跑全跑成会话默认模型）。
- 挂机批处理（batch）→ `deepseeker-code batch add|list|run|clean [--wait-window HH:MM-HH:MM]`：工单放 `<项目>/.deepseeker-code/batch/pending/<id>.md`（frontmatter `title` + `accept` 验收命令**必填** + `setup` 环境准备命令（agent 前在 worktree 内执行，如装依赖）/`budget-yuan`/`timeout-min`/`tools` 可选；正文=任务描述）；`batch run` 串行逐任务执行（worktree 隔离 + setup 备环境 + 审批自动应答：编辑类放行/高危拒绝记录 + worktree 内直跑 accept 验收），报告落 `batch/done/<id>.report.md`，改动 worktree 保留待人工处置；VSCode 端「查看挂机队列」命令 / 动作面板 Batch queue 项只读看队列与报告；`batch-` 前缀会话不参与 `--continue`。`tools` 解锁 `run_command` 时，「解释器直跑仓库内脚本」（node/python/tsx… + 仓库脚本路径、裸 tsc/make/cargo/go）仍被供应链闸门拦截——确需执行再加伪槽位 `interpreter` 显式解锁（N5，2026-10-20）。
- 一次性产物落点与审批记忆（2026-12-01 对齐 CC；2026-12-11 选址重做+围栏外写入审批制）：用户未指定去向的临时产物（预览页/报告/图）默认写 scratch 根 `<主题>/` 子目录——选址优先级 `DEEPSEEKER_SCRATCH_ROOT` env > 全局 settings.json `scratchRoot` 键 > 默认 `<工作区父目录>/.deepseeker-scratch`（跟工作区同盘、不进项目、不落盘根；写围栏恒预授权且**分类器文件快路径免审**、undo 兼容；提示词引导，交付物才进项目）。围栏外写入审批制（对标 CC additional directories）：写工具 pathArgs 落在围栏 union 外 → 转人工审批（cause=`outside-fence`，闩锁不可被 allow 规则/分类器顶掉），批准记忆 = once 精确路径 / session 目录（运行期根） / always 目录（+持久化项目 settings.json 的 `permissions.extraRoots`，恶意仓库的项目级 extraRoots 被信任闸门挡）；batch 无人值守对 outside-fence 与 provenance 同口径恒拒。审批记忆白名单：MCP 合成名 `mcp__<server>__<tool>`、`git_commit`、`enter_worktree`/`exit_worktree`、`undo_restore` 的「本会话记住/总是允许」落裸名 allow 规则（总是允许进项目 settings.json）；`ide_run_task` 按任务名精确记忆；`read_mcp_resource`/`get_mcp_prompt` 刻意逐次审（外部内容注入面）。

## 架构要点

- **agent 主循环**：`src/core/src/agent/runAgent.ts`（流式 `AsyncGenerator`）。硬约定：`message[0]=system`、`message[1]=summary 槽`，被 `ensureSummarySlot`/`ensureFitsWindow` 强依赖——**勿改前两个下标**，提示词注入一律追加到 `message[0].content`。
- **压缩归档与召回**（truncate.ts / recall.ts）：摘要槽为双段结构——`⟦DSC:ARCHIVE-INDEX⟧` 实体索引由代码正则确定性提取、仅去重合并（索引段随槽进入压缩请求，重建时按旧值原样回写、不被改写——见 assembleSlot，索引无损是硬约束），`⟦DSC:ARCHIVE-NOTES⟧` 叙述可自收敛；被归档消息经 `recall` 工具检索取回（文件类命中现场 stat 标 staleness）；超长工具结果在**脱敏后、截断前**落盘 `<会话目录>/tool-outputs/<tool_call_id>.txt` 侧车缓存（位置顺序是安全红线）。
- **工具注册**：`src/core/src/tool/index.ts` 聚合 `agentTools`；新增工具在 `tool/registry/` 加文件并 `push`；工具协议见 `tool/type.ts`（`CustomTool`，含 safetyLevel/审批/锁/环境断言等）。
- **扩展机制**：
  - Hooks：`src/core/src/hooks/`，11 类生命周期事件（核心 6 类 SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/Stop/SessionEnd + SubagentStart/SubagentStop/PreCompact/PostCompact/PermissionRequest），声明式配置 + 程序化注册。
  - Skills：`src/core/src/skills/`，目录发现（builtin/global/project）+ `load_skill` 按需加载；内置 skill 放 `skills/builtin/<name>/SKILL.md`。
  - MCP：`src/core/src/tool/mcp/`，动态发现外部工具。
- **文档索引**：架构与计划见 `.ai-docs/`（后续路线 / 子代理委派指南）+ `src/core/src/memory/`（持久记忆系统：loader/inject/registry）。
