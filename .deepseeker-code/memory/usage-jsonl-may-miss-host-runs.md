---
name: usage-jsonl-may-miss-host-runs
description: usage jsonl 可能缺宿主会话部分 run 的记录，自证模型用 state.json calibByModel + prefs.json 交叉验证
type: reference
---

2026-12-24 实测：`~/.deepseeker-code/usage/usage-YYYY-MM.jsonl` 会话行可能不完整——某会话仅前 3 个宿主 run 落盘（enter_plan_mode/exit_plan_mode/spawn_agent 轮），之后约 20 分钟内的执行阶段 run 均无行（等了多次仍 8 行不变），而子代理行齐全。自证各阶段模型的取证路径：
1. usage jsonl：`grep <sessionId前缀>`，行含 model/provider/stopReason/rounds/tools——首选但可能缺行。
2. 宿主会话 sidecar `<sid>.state.json` 的 `calibByModel`：按模型记录 token 校准——若该厂从未被本会话调用则无条目，可作「没用过某厂」的排除证据（条目在会话早期写入后可能不更新，不能证明"最后用的就是它"）。
3. `~/.deepseeker-code/prefs.json`：`model`=会话默认模型、`planModel`=计划期模型（planMode run 才生效）。
4. 会话 jsonl 的 assistant 行不带 model 字段，解析不出；trace 目录该会话无记录。
结论表述时要如实区分「usage 直接记录」与「旁证推理」。
