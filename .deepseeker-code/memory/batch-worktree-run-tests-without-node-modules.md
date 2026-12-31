---
name: batch-worktree-run-tests-without-node-modules
description: batch worktree 内无 node_modules，跑 core 测试要借主仓 tsx 绝对 file:// 路径
type: reference
---

场景：挂机批处理（batch run）在临时 git worktree（如 C:\Users\24387\AppData\Local\Temp\deepseeker-code-worktrees\...\batch-<ts>-<id>/）里执行，worktree 内**没有 node_modules**。

后果：仓库脚本 `cd src/core && node --import tsx --test tests/*.test.ts` 在该 worktree 里直接 `ERR_MODULE_NOT_FOUND: Cannot find package 'tsx'`；`run_command` 的 cwd 又被限制在工作区内（写成外部路径报「物理路径跨界逃逸」），所以不能切到主仓跑。

可行跑法（Git Bash，cwd 传 `src/core`，用主仓的 tsx 绝对 file:// URL）：
```
node --import "file:///D:/code/自研/deepSeekCode/node_modules/tsx/dist/loader.mjs" --test tests/xxx.test.ts
```
注意：cwd 必须相对工作区根（如 `src/core`），测试文件路径相对该 cwd（`tests/xxx.test.ts`，不是 `src/core/tests/...`）。

另：此类 worktree 里 `get_diagnostics`/`tsc` 会因缺 @types/node 全量报 TS2591（既有测试文件同样报），属环境噪声，不是代码问题——对照一个既有测试文件的诊断结果即可判定。
