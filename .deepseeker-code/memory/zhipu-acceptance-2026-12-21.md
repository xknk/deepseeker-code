---
name: zhipu-acceptance-2026-12-21
description: 智谱真机验收 S1–S7 结果、套餐 key 类型与 coding 端点、验收脚本位置、S6 受限项（key 文件已删）
type: project
---

2026-12-21 真机验收结果（提交 9e9c6c8，dev 分支，未推 origin）：
- 智谱 key 是 **GLM Coding Plan 套餐 key**，验收用的临时 key 文件 `~/.deepseeker-code/zhipu.key.txt` 已删除；用户需用智谱时须设 `DEEP_SEEK_PROVIDER=zhipu` + `ZHIPU_API_KEY` + `ZHIPU_API_URL=https://open.bigmodel.cn/api/coding/paas/v4`（套餐 key 打标准端点恒 429/1113）。
- 验收脚本在 `d:\code\自研\.deepseek-scratch\zhipu-accept\`（env.mts / s1-s3 / s1-trace / s2-compact / s4-vision / s5-transient / s6-deepseek / s7-context），可复跑（需自备 key）。
- 结论：S1–S5、S7 全过；S6 因本机 Windows 用户级 DeepSeek key 返回 402 Insufficient Balance 只验到 provider 解析（不是代码问题）。run_command 子环境会剥离 DEEP_SEEK_API_KEY，脚本里用 PowerShell 读 User 级变量注入。
- 真机踩点：glm-4.7-flash 免费档高峰期常 429/1305（要带等待重试）；S7 用 378K 字输入 + modelWindow=10M 能稳定命中真实 400/1261 → 强制压缩（预截断 16K tokens 一批，便宜）→ 重试成功。
- 观察：CLI 未 /switch 时 options.model 为 undefined → trace llm.request/response 的 metadata.model 为 null（deepseek 既有行为）；`/switch` 选过或 serve/VSCode 宿主显式传 model 才会落 glm-*。
- 补修（已提交）：directAnswer zhipu 下默认 auxModel、listen gatekeeper 按 provider 认 key、CLI/VSCode README 补 ZHIPU_* 表、CLAUDE.md 措辞更正；CHANGELOG（发版三件套）未动。
