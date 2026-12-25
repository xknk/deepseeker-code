/**
 * @file tool/strings.ts
 * @description tool 域用户可见文案（#15 屏显串英文输出化，2026-12-03）：guard 安全围栏/审批日志、
 *  permissions 规则诊断、worktree manager 生命周期日志与 diff 占位、undo/restore 结果文案。
 *  形态公约见 tool/registry/strings/fsStrings.ts 头注；键集一致性由 tests/i18n-parity.test.ts 钉死。
 *  ★ `🛑 [SECURITY ALERT]` 前缀跨语言固定（测试/面板按该标记识别围栏拦截），只译中文主体。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const TOOL_STRINGS = {
    zh: {
        // —— guard.ts 路径围栏 ——
        pathPreResolveFail: (msg: string) => `路径预解析失败，可能遭遇恶意路径安全注入: ${msg}`,
        pathEscapeDenied: (rel: string) => `🛑 [SECURITY ALERT] 检测到恶意的物理路径跨界逃逸！拒绝访问：${rel}`,
        pathReResolveFail: (msg: string) => `路径二次解析失败（疑似软链接逃逸）: ${msg}`,
        pathRecheckEscape: (absPath: string) => `🛑 [SECURITY ALERT] 二次围栏复检发现越界（疑似 TOCTOU 软链接逃逸）：${absPath}`,
        envCredDropped: (dropped: string[]) => `ℹ️ 已从子进程环境剔除含凭证的变量：${dropped.join("、")}（如确需传入，设 DEEPSEEKER_COMMAND_ENV_PASSTHRU）`,
        // —— guard.ts 审批流水日志 ——
        approvalPending: (name: string, sessionId: string, toolCallId: string) => `⏳ [审批挂起] ${name} | 会话=${sessionId} | 凭证=${toolCallId}（交由宿主审批）`,
        approvalSessionRemembered: (rule: string) => `📌 [审批记忆] 本会话内免审：${rule}（会话结束自动失效，不写配置文件）`,
        approvalAllowedNoMemo: (name: string, level: string) => `♻️ [审批] ${name} 本次放行${level ? ` (${level})` : ""}（未记忆：无法安全生成作用域）`,
        approvalPersisted: (rule: string) => `📌 [审批记忆] 已写持久 allow 规则：${rule}（项目 .deepseeker-code/settings.json），后续命中该作用域免审`,
        approvalAllowedNoPersist: (name: string, level: string) => `♻️ [审批] ${name} 本次放行${level ? ` (${level})` : ""}（未持久化：未信任目录或写入失败）`,
        approvalAllowedUnsafeScope: (name: string, level: string) => `♻️ [审批] ${name} 本次放行${level ? ` (${level})` : ""}（未持久化：无法安全生成作用域，避免裸工具名静默放行全部调用）`,
        sensitiveFileOnceOnly: (name: string) => `♻️ [审批] ${name} 本次放行（敏感文件不落「不再询问」记忆——每次编辑都会再次确认；无人值守档仍硬拒）`,
        // —— guard.ts 围栏外写入批准（2026-12-11）——
        fenceRootOnce: (paths: string) => `♻️ [围栏批准] 本次放行精确路径：${paths}（未记忆目录）`,
        fenceRootSessionRemembered: (dirs: string) => `📌 [围栏批准] 本会话内该目录免审：${dirs}（会话结束失效，不写配置文件）`,
        fenceRootPersisted: (dir: string) => `📌 [围栏批准] 已持久化额外写根：${dir}（项目 .deepseeker-code/settings.json 的 permissions.extraRoots，重启后仍生效）`,
        fenceRootNoPersist: (dir: string) => `♻️ [围栏批准] ${dir} 本次放行（未持久化：未信任目录或写入失败）`,
        // —— permissions.ts 规则诊断 ——
        permRuleEmptyGlob: (raw: string, src: string) => `⚠️ [permissions] 规则 "${raw}" 的参数 glob 为空（${src}），已跳过`,
        permBareAllowDenied: (raw: string, src: string) => `⚠️ [permissions] 拒绝裸名 allow 规则 "${raw}"（${src}）：DANGER 命令工具必须带作用域，如 run_command(npm test:*)。`,
        permRuleInvalid: (raw: string, src: string) => `⚠️ [permissions] 规则 "${raw}" 格式非法（应为 ToolName / ToolName* / ToolName(argGlob)，${src}），已跳过`,
        permConfigLoadFail: (configPath: string, msg: string) => `⚠️ [permissions] 配置解析失败（${configPath}）: ${msg}`,
        permLoaded: (total: number, allowN: number, denyN: number, askN: number) => `🛡️ [permissions] 已加载 ${total} 条权限规则（allow ${allowN} / deny ${denyN} / ask ${askN}）`,
        permLoadFailSkip: (msg: string) => `⚠️ [permissions] 加载失败（已跳过，走默认审批流）: ${msg}`,
        permRuleWriteFail: (scope: string, kind: string, rule: string, msg: string) => `⚠️ [permissions] addPermissionRule 写入失败（${scope}/${kind} ${rule}）: ${msg}`,
        // —— worktree/manager.ts ——
        wtCreated: (branch: string, wtPath: string, baseSha8: string, refSuffix: string, adminBase: string) => `🌿 [worktree] 创建 ${branch} → ${wtPath}（base=${baseSha8}${refSuffix}@${adminBase}）`,
        wtNoDiff: "（该 worktree 相对基座无改动）",
        wtDiffOmitted: (omitted: number, head: number, tail: number) => `[Worktree Diff | 省略中间约 ${omitted} 行，保留首 ${head} + 末 ${tail} 行]`,
        wtDiffHidden: (omitted: number) => `\n[... ⚠️ 中间 ${omitted} 行已隐藏 ...]`,
        wtDiffFail: (msg: string) => `（收割 diff 失败: ${msg}）`,
        wtTraceAppendFail: (msg: string) => `⚠️ [worktree] Batch-Trace 尾注补打失败（不影响交付）: ${msg}`,
        wtCommitFailWarn: (msg: string) => `⚠️ [worktree] 收尾提交失败（改动仍在该 worktree 内，重启即丢）: ${msg}`,
        wtPatchBucketEvicted: (mb: string) => `♻️ [worktree] 补丁桶超限，淘汰最旧产物 ${mb}MB`,
        wtKeepBranchRecycleFail: (branch: string, msg: string) => `⚠️ [worktree] 保留分支回收失败 ${branch}: ${msg}`,
        wtKeepBranchRecycled: (count: number, days: number, names: string[]) => `♻️ [worktree] 回收过期保留分支 ${count} 条（>${days} 天）：${names.join("、")}`,
        wtKillBgFail: (msg: string) => `⚠️ [worktree] kill 后台任务失败: ${msg}`,
        wtRmFallbackFail: (msg: string) => `⚠️ [worktree] 兜底删除目录失败（残留待启动期清扫）: ${msg}`,
        wtKeepBranchKept: (branch: string, keep: string) => `🌿 [worktree] 保留分支 ${branch} → ${keep}（7 天后启动期回收）`,
        wtKeepBranchRenameFail: (branch: string, msg: string) => `⚠️ [worktree] 保留分支改名失败（保留原名 ${branch}，不删产物）: ${msg}`,
        wtRemoved: (branch: string, wtPath: string) => `🧹 [worktree] 移除 ${branch} (${wtPath})`,
        wtStartupSweep: (swept: number, skippedYoung: number) => `🧹 [worktree] 启动期清扫 ${swept} 个孤儿 worktree${skippedYoung > 0 ? `（跳过 ${skippedYoung} 个近期活跃，可能是并行进程在用）` : ""}`,
        // —— undo/restore.ts ——
        undoNotFound: (id8: string) => `❌ [undo 失败]：找不到 undoId=${id8} 的记录，请用 undo_list 核对。`,
        undoAlreadyRestored: (id8: string) => `❌ [undo 失败]：该记录已被回退过（undoId=${id8}）。`,
        undoEmpty: `ℹ️ 当前会话没有可回退的变更。`,
        undoTargetExists: (rel: string) => `❌ [undo 拒绝]：目标路径 [${rel}] 已存在，拒绝覆盖。请先手动处理（删除或改名）后重试。`,
        undoExecFail: (msg: string) => `回退执行失败（记录未标记已回退，可重试）: ${msg}`,
        undoReverseNote: (id8: string) => `\n（反向备份 ${id8} 已生成，可再次 undo_restore 回退此回退）`,
        undoDirTreeNoReverse: `\n（⚠️ 此为目录树回退，未生成反向备份，无法再次 undo_restore 回退此操作）`,
        undoOk: (body: string) => `✅ [undo 成功]：${body}`,
        undoNewerWarning: (rel: string) => `\n⚠️ 注意：[${rel}] 在此次备份之后还有更新的未回退变更。本次回退会覆盖它们（回退结果会注明是否生成反向备份：若已生成可再次 undo_restore 反向回退恢复）。若要按顺序回退，建议先回退最新的一项（undo_restore restore_last=true）。`,
        undoDeletedFile: (rel: string) => `已删除新建文件 [${rel}]`,
        undoRestoredFile: (rel: string, size: number) => `已恢复 [${rel}] 至备份前内容（${size} 字节）`,
        undoRestoredTree: (rel: string, size: number) => `已恢复目录树 [${rel}]（约 ${size} 字节）`,
    },
    en: {
        // —— guard.ts path fences ——
        pathPreResolveFail: (msg: string) => `Path pre-resolution failed — possible malicious path injection: ${msg}`,
        pathEscapeDenied: (rel: string) => `🛑 [SECURITY ALERT] Malicious physical path escape detected! Access denied: ${rel}`,
        pathReResolveFail: (msg: string) => `Path re-resolution failed (suspected symlink escape): ${msg}`,
        pathRecheckEscape: (absPath: string) => `🛑 [SECURITY ALERT] Fence re-check found an out-of-bounds path (suspected TOCTOU symlink escape): ${absPath}`,
        envCredDropped: (dropped: string[]) => `ℹ️ Removed credential-bearing variables from the child process environment: ${dropped.join(", ")} (to pass them through, set DEEPSEEKER_COMMAND_ENV_PASSTHRU)`,
        // —— guard.ts approval flow logs ——
        approvalPending: (name: string, sessionId: string, toolCallId: string) => `⏳ [Approval pending] ${name} | session=${sessionId} | credential=${toolCallId} (awaiting host approval)`,
        approvalSessionRemembered: (rule: string) => `📌 [Approval memory] session-scoped auto-approve: ${rule} (expires when the session ends; not written to config)`,
        approvalAllowedNoMemo: (name: string, level: string) => `♻️ [Approval] ${name} allowed this time${level ? ` (${level})` : ""} (not memorized: no safe scope could be derived)`,
        approvalPersisted: (rule: string) => `📌 [Approval memory] Persistent allow rule written: ${rule} (project .deepseeker-code/settings.json); matching calls will be auto-approved`,
        approvalAllowedNoPersist: (name: string, level: string) => `♻️ [Approval] ${name} allowed this time${level ? ` (${level})` : ""} (not persisted: untrusted directory or write failed)`,
        approvalAllowedUnsafeScope: (name: string, level: string) => `♻️ [Approval] ${name} allowed this time${level ? ` (${level})` : ""} (not persisted: no safe scope could be derived — a bare tool name would silently approve all calls)`,
        sensitiveFileOnceOnly: (name: string) => `♻️ [Approval] ${name} allowed for this call only (sensitive files never record "don't ask again" memory — every edit asks again; unattended modes still hard-deny)`,
        // —— guard.ts outside-fence write approvals (2026-12-11) ——
        fenceRootOnce: (paths: string) => `♻️ [Fence approval] Allowed exact paths for this call: ${paths} (directory not memorized)`,
        fenceRootSessionRemembered: (dirs: string) => `📌 [Fence approval] Directory auto-approved for this session: ${dirs} (expires when the session ends; not written to config)`,
        fenceRootPersisted: (dir: string) => `📌 [Fence approval] Persistent extra write root saved: ${dir} (permissions.extraRoots in project .deepseeker-code/settings.json; survives restart)`,
        fenceRootNoPersist: (dir: string) => `♻️ [Fence approval] ${dir} allowed this time (not persisted: untrusted directory or write failed)`,
        // —— permissions.ts rule diagnostics ——
        permRuleEmptyGlob: (raw: string, src: string) => `⚠️ [permissions] rule "${raw}" has an empty argument glob (${src}); skipped`,
        permBareAllowDenied: (raw: string, src: string) => `⚠️ [permissions] rejecting bare-name allow rule "${raw}" (${src}): DANGER command tools require a scope, e.g. run_command(npm test:*).`,
        permRuleInvalid: (raw: string, src: string) => `⚠️ [permissions] rule "${raw}" is malformed (expected ToolName / ToolName* / ToolName(argGlob); ${src}); skipped`,
        permConfigLoadFail: (configPath: string, msg: string) => `⚠️ [permissions] failed to parse config (${configPath}): ${msg}`,
        permLoaded: (total: number, allowN: number, denyN: number, askN: number) => `🛡️ [permissions] loaded ${total} permission rules (allow ${allowN} / deny ${denyN} / ask ${askN})`,
        permLoadFailSkip: (msg: string) => `⚠️ [permissions] failed to load (skipped; falling back to the default approval flow): ${msg}`,
        permRuleWriteFail: (scope: string, kind: string, rule: string, msg: string) => `⚠️ [permissions] addPermissionRule write failed (${scope}/${kind} ${rule}): ${msg}`,
        // —— worktree/manager.ts ——
        wtCreated: (branch: string, wtPath: string, baseSha8: string, refSuffix: string, adminBase: string) => `🌿 [worktree] Created ${branch} → ${wtPath} (base=${baseSha8}${refSuffix}@${adminBase})`,
        wtNoDiff: "(no changes in this worktree relative to its base)",
        wtDiffOmitted: (omitted: number, head: number, tail: number) => `[Worktree diff | ~${omitted} middle lines omitted; first ${head} + last ${tail} kept]`,
        wtDiffHidden: (omitted: number) => `\n[... ⚠️ ${omitted} middle lines hidden ...]`,
        wtDiffFail: (msg: string) => `(failed to harvest diff: ${msg})`,
        wtTraceAppendFail: (msg: string) => `⚠️ [worktree] failed to append Batch-Trace footer (delivery unaffected): ${msg}`,
        wtCommitFailWarn: (msg: string) => `⚠️ [worktree] final commit failed (changes remain in the worktree and are lost on restart): ${msg}`,
        wtPatchBucketEvicted: (mb: string) => `♻️ [worktree] patch bucket over limit; evicted oldest artifacts (${mb}MB)`,
        wtKeepBranchRecycleFail: (branch: string, msg: string) => `⚠️ [worktree] failed to recycle keep-branch ${branch}: ${msg}`,
        wtKeepBranchRecycled: (count: number, days: number, names: string[]) => `♻️ [worktree] recycled ${count} expired keep-branch(es) (>${days} days): ${names.join(", ")}`,
        wtKillBgFail: (msg: string) => `⚠️ [worktree] failed to kill background tasks: ${msg}`,
        wtRmFallbackFail: (msg: string) => `⚠️ [worktree] fallback directory deletion failed (leftovers cleaned at startup): ${msg}`,
        wtKeepBranchKept: (branch: string, keep: string) => `🌿 [worktree] kept branch ${branch} → ${keep} (recycled at startup after 7 days)`,
        wtKeepBranchRenameFail: (branch: string, msg: string) => `⚠️ [worktree] keep-branch rename failed (keeping original name ${branch}; artifacts not deleted): ${msg}`,
        wtRemoved: (branch: string, wtPath: string) => `🧹 [worktree] Removed ${branch} (${wtPath})`,
        wtStartupSweep: (swept: number, skippedYoung: number) => `🧹 [worktree] Startup sweep removed ${swept} orphan worktree(s)${skippedYoung > 0 ? ` (skipped ${skippedYoung} recently active — possibly in use by a parallel process)` : ""}`,
        // —— undo/restore.ts ——
        undoNotFound: (id8: string) => `❌ [undo failed]: no record found for undoId=${id8}; check with undo_list.`,
        undoAlreadyRestored: (id8: string) => `❌ [undo failed]: this record has already been restored (undoId=${id8}).`,
        undoEmpty: `ℹ️ No restorable changes in the current session.`,
        undoTargetExists: (rel: string) => `❌ [undo refused]: target path [${rel}] already exists; overwrite refused. Remove or rename it manually first, then retry.`,
        undoExecFail: (msg: string) => `Restore failed (record not marked as restored; retryable): ${msg}`,
        undoReverseNote: (id8: string) => `\n(reverse backup ${id8} created — call undo_restore again to revert this restore)`,
        undoDirTreeNoReverse: `\n(⚠️ this was a directory-tree restore; no reverse backup was created, so it cannot be undone via undo_restore)`,
        undoOk: (body: string) => `✅ [undo succeeded]: ${body}`,
        undoNewerWarning: (rel: string) => `\n⚠️ Note: [${rel}] has newer unrestored changes made after this backup. This restore will overwrite them (the result notes whether a reverse backup was created; if so, undo_restore can revert the restore). To restore in order, restore the latest item first (undo_restore restore_last=true).`,
        undoDeletedFile: (rel: string) => `Deleted created file [${rel}]`,
        undoRestoredFile: (rel: string, size: number) => `Restored [${rel}] to its pre-backup content (${size} bytes)`,
        undoRestoredTree: (rel: string, size: number) => `Restored directory tree [${rel}] (about ${size} bytes)`,
    },
} satisfies LocaleTable;

export const toolT = () => pickTable(TOOL_STRINGS);
