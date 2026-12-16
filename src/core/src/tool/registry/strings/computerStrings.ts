/**
 * @file tool/registry/strings/computerStrings.ts
 * @description computer-use 五工具（registry/computer.ts）+ computerSession 门控的用户可见结果串双语词表。
 *  范围公约与形态公约见 strings/fsStrings.ts 头注；schema description 保持模型面中文不进词表。
 *  ★ 取值必须在调用期（computerT()），禁止模块加载期快照取串（词表取值三道守门之一）。
 *  ★ 门控文案（gateNotAuthorized / gateBatchDenied）的消费者除工具 execute 兜底外还有
 *  agent/toolExecution.resolveEarlyOutcome 早门（经 computerSession.computerUseGateDenial）——
 *  早门文本不带 ❌ 前缀（planMode 早门同款形态），execute 兜底经 toolFailure() 统一加前缀。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const COMPUTER_STRINGS = {
    zh: {
        gateNotAuthorized: "[computer-use 未授权] 本工具属于桌面操控工具面：请用户在 CLI 输入 /computer 进入 computer-use 会话后再调用（工具在表中 ≠ 已授权；授权按会话隔离，进程重启/新会话/子代理均不继承）。",
        gateBatchDenied: "[computer-use 在挂机(batch)会话恒拒] 无人值守操控真实桌面不被允许，工单 tools: 显式解锁也无效——无任何解锁路径。",
        noVision: "[截图不可用] 当前模型未开启视觉能力，无法查看截图。两条出路：① 请用户 /model 切到带视觉能力的模型后重试；② 改用 get_uia_tree（纯文本控件树，坐标精确，无需视觉模型）。",
        helperFail: "[computer helper 不可用]：{msg}（helper 进程会在下次调用时自动重启；持续失败请回报用户）",
        shotFail: "[截图失败]：{msg}（可重试一次；持续失败说明当前桌面会话不可截屏，改用 get_uia_tree）",
        shotOk: (screen: string, img: string, fg: string) =>
            `✅ 截图成功。\n屏幕（虚拟桌面物理像素）：${screen}\n前台窗口：${fg}\n图像已降采样为 ${img}。\n` +
            "坐标换算（click 用物理像素）：物理x = 图中x × kx + originX；物理y = 图中y × ky + originY（kx/ky/origin 见上行）。",
        screenInfo: (x: number, y: number, w: number, h: number, monitors: number, scale: number) =>
            `原点(${x},${y}) 尺寸 ${w}×${h}，显示器 ${monitors} 台，主屏缩放 ${Math.round(scale * 100)}%`,
        fgInfo: (title: string, process: string) => `「${title}」（${process}）`,
        imgInfo: (w: number, h: number, kx: string, ky: string, ox: number, oy: number) =>
            `${w}×${h}，缩放系数 kx=${kx} ky=${ky}，原点(${ox},${oy})——click 坐标 = 图中坐标 × k + 原点`,
        clickFail: "[点击失败]：{msg}",
        clickOk: (x: number, y: number, desc: string, fg: string) =>
            `✅ 已在物理坐标 (${x},${y}) ${desc}。前台窗口：${fg}。`,
        typeEmpty: "[输入失败]：text 不能为空。",
        typeTooLong: (max: number, len: number) => `[输入失败]：text 上限 ${max} 字符（当前 ${len}），请分段输入。`,
        typeFail: "[键入失败]：{msg}",
        typeOk: (n: number, fg: string) =>
            `✅ 已向焦点控件逐字符输入 ${n} 个字符（换行/制表按 Return/Tab 键注入）。前台窗口：${fg}。`,
        keyFail: "[按键失败]：{msg}",
        keyUnknown: (key: string) =>
            `[按键无法识别]：${key}。支持的形态：单独键名（Return/Esc/Tab/Backspace/Delete/Insert/Home/End/PageUp/PageDown/Up/Down/Left/Right/F1..F24/a-z/0-9/标点）或组合键（ctrl+s、ctrl+shift+esc、alt+Tab）。`,
        keyOk: (key: string, fg: string) => `✅ 已发送按键 ${key}。前台窗口：${fg}。`,
        uiaFail: "[UIA 读取失败]：{msg}（非 UIA 应用（画布/游戏/远程桌面）无控件树，改用截图视觉定位）",
        uiaOk: (fg: string, depth: number, nodes: number, truncNote: string) =>
            `前台窗口 ${fg} 的 UIA 控件树（深度≤${depth}，节点≤${nodes}${truncNote}；坐标为虚拟桌面物理像素，可直接作 click 坐标；密码控件只标记不读内容）：\n`,
        uiaTruncated: "，已达上限截断",
        approvalClick: (x: number, y: number, dbl: boolean) =>
            `让 agent 移动真实鼠标并${dbl ? "双击" : "点击"}桌面物理坐标 (${x},${y})？`,
        approvalType: (preview: string) => `让 agent 向当前焦点控件键入文本（前 80 字：「${preview}」）？`,
        approvalKey: (key: string) => `让 agent 向当前焦点应用发送按键「${key}」？`,
        scrollOk: (at: string, dir: string, n: number, fg: string) =>
            `✅ 已${at}${dir}滚动 ${n} 格。前台窗口：${fg}。`,
        scrollFail: "[滚动失败]：{msg}",
        passwordDenied: "[硬性禁区] 目标是密码输入框（UIA IsPassword 真属性）：不点击、不键入、不读取，凭据输入请用户自行处理。",
        sensitiveProcess: (p: string) => `[硬性禁区] 前台是敏感进程「${p}」（密码管理器类）：桌面动作直接拒绝。`,
        consentRefused: "[硬性禁区] 检测到 UAC/提权确认窗（consent.exe）：不操作提权界面，请用户手动处理。",
        takeoverYielded: "[已让出控制权] 检测到本工具上次注入之后有真实用户输入（鼠标/键盘）：按「用户输入永远优先」原则暂停接管一次。确认用户已放手、需要继续时再次调用本工具。",
        countdownProgress: (label: string, sec: number) => `⚠️ 高危操作倒计时 ${sec}s：${label}（Esc 可取消）`,
        countdownAborted: "[已取消] 高危操作倒计时被中止（用户中断）。",
        dangerDeniedByUser: "[高危动作已拒绝] 用户在确认窗中拒绝了本次高危操作。",
        noApprovalChannel: "[高危动作拒绝] 当前会话无人工审批通道（无人值守）：高危动作直接拒绝，不提供倒计时旁路。",
        approvalDanger: (label: string, target: string) =>
            `高危动作确认（本会话同类首次，之后同类只走 3s 倒计时）：${label} —— 目标控件：${target}`,
        dangerCatSend: "发送消息",
        dangerCatDelete: "删除",
        dangerCatPay: "支付",
        dangerCatUpload: "上传",
        scrollDirUp: "向上",
        scrollDirDown: "向下",
        approvalScroll: (dir: string, n: number) => `让 agent 在桌面${dir === "up" ? "向上" : "向下"}滚动滚轮 ${n} 格？`,
        winlistOk: (n: number, fg: string) => `✅ 当前可见顶层窗口 ${n} 个（进程 + "标题"；activate_window 按子串切换）。前台：${fg}。`,
        winlistFail: "[枚举窗口失败]: {msg}",
        activateOk: (title: string, matches: number, fg: string) => `✅ 已切换到窗口「${title}」（匹配 ${matches} 个取最前）。当前前台：${fg}。`,
        activateFail: "[切换窗口失败]: {msg}",
        activateEmpty: "❌ query 不能为空（窗口标题或进程名子串，如：微信 / Weixin / 记事本）。",
        approvalActivate: (q: string) => `让 agent 把窗口切到前台（匹配「${q}」）？`,
    },
    en: {
        gateNotAuthorized: "[computer-use not authorized] This tool belongs to the desktop-control tool face: ask the user to enter a computer-use session via /computer in the CLI first (a tool being in the table ≠ being authorized; authorization is per-session and never inherited across restarts/new sessions/subagents).",
        gateBatchDenied: "[computer-use always denied in batch sessions] Unattended control of the real desktop is not allowed; explicit tools: unlock in the work order has no effect — there is no unlock path.",
        noVision: "[Screenshot unavailable] The current model has no vision capability, so screenshots cannot be viewed. Two options: (1) ask the user to /model switch to a vision-capable model and retry; (2) use get_uia_tree instead (plain-text control tree, exact coordinates, no vision model needed).",
        helperFail: "[computer helper unavailable]: {msg} (the helper process restarts automatically on the next call; report to the user if it keeps failing)",
        shotFail: "[Screenshot failed]: {msg} (one retry is fine; persistent failure means the current desktop session cannot be captured — fall back to get_uia_tree)",
        shotOk: (screen: string, img: string, fg: string) =>
            `✅ Screenshot captured.\nScreen (virtual-desktop physical pixels): ${screen}\nForeground window: ${fg}\nImage downsampled to ${img}.\n` +
            "Coordinate conversion (click uses physical pixels): physicalX = imageX × kx + originX; physicalY = imageY × ky + originY (kx/ky/origin in the lines above).",
        screenInfo: (x: number, y: number, w: number, h: number, monitors: number, scale: number) =>
            `origin(${x},${y}) size ${w}×${h}, ${monitors} monitor(s), primary scale ${Math.round(scale * 100)}%`,
        fgInfo: (title: string, process: string) => `"${title}" (${process})`,
        imgInfo: (w: number, h: number, kx: string, ky: string, ox: number, oy: number) =>
            `${w}×${h}, scale factors kx=${kx} ky=${ky}, origin(${ox},${oy}) — click coords = image coords × k + origin`,
        clickFail: "[Click failed]: {msg}",
        clickOk: (x: number, y: number, desc: string, fg: string) =>
            `✅ Clicked physical coordinates (${x},${y}) (${desc}). Foreground window: ${fg}.`,
        typeEmpty: "[Type failed]: text must not be empty.",
        typeTooLong: (max: number, len: number) => `[Type failed]: text is capped at ${max} chars (got ${len}); split into chunks.`,
        typeFail: "[Type failed]: {msg}",
        typeOk: (n: number, fg: string) =>
            `✅ Typed ${n} characters into the focused control (newline/tab injected as Return/Tab keys). Foreground window: ${fg}.`,
        keyFail: "[Key press failed]: {msg}",
        keyUnknown: (key: string) =>
            `[Unrecognized key]: ${key}. Supported forms: single key names (Return/Esc/Tab/Backspace/Delete/Insert/Home/End/PageUp/PageDown/Up/Down/Left/Right/F1..F24/a-z/0-9/punctuation) or combos (ctrl+s, ctrl+shift+esc, alt+Tab).`,
        keyOk: (key: string, fg: string) => `✅ Sent key ${key}. Foreground window: ${fg}.`,
        uiaFail: "[UIA read failed]: {msg} (non-UIA apps (canvas/games/remote desktop) expose no control tree — use screenshot + vision instead)",
        uiaOk: (fg: string, depth: number, nodes: number, truncNote: string) =>
            `UIA control tree of foreground window ${fg} (depth≤${depth}, nodes≤${nodes}${truncNote}; coordinates are virtual-desktop physical pixels, usable directly as click coords; password controls are flagged, never read):\n`,
        uiaTruncated: ", truncated at cap",
        approvalClick: (x: number, y: number, dbl: boolean) =>
            `Let the agent move the real mouse and ${dbl ? "double-click" : "click"} desktop physical coordinates (${x},${y})?`,
        approvalType: (preview: string) => `Let the agent type text into the focused control (first 80 chars: "${preview}")?`,
        approvalKey: (key: string) => `Let the agent send key "${key}" to the focused app?`,
        scrollOk: (at: string, dir: string, n: number, fg: string) =>
            `✅ Scrolled ${dir} ${n} notch(es)${at}. Foreground window: ${fg}.`,
        scrollFail: "[Scroll failed]: {msg}",
        passwordDenied: "[Hard rule] The target is a password field (UIA IsPassword): no clicking, no typing, no reading — credential entry is left to the user.",
        sensitiveProcess: (p: string) => `[Hard rule] Foreground is a sensitive process "${p}" (password manager family): desktop actions are refused outright.`,
        consentRefused: "[Hard rule] A UAC/elevation consent window (consent.exe) is detected: elevated UI is not operated — the user handles it manually.",
        takeoverYielded: "[Control yielded] Real user input (mouse/keyboard) was detected after this tool's last injection: pausing take-over once per \"user input always wins\". Call this tool again once the user has let go and wants to continue.",
        countdownProgress: (label: string, sec: number) => `⚠️ Dangerous-action countdown ${sec}s: ${label} (Esc to cancel)`,
        countdownAborted: "[Cancelled] The dangerous-action countdown was aborted (user interrupt).",
        dangerDeniedByUser: "[Dangerous action denied] The user denied this dangerous action in the confirmation dialog.",
        noApprovalChannel: "[Dangerous action refused] No human approval channel in this session (unattended): dangerous actions are refused outright, no countdown bypass.",
        approvalDanger: (label: string, target: string) =>
            `Dangerous-action confirmation (first time per session for this category; afterwards only a 3s countdown): ${label} — target control: ${target}`,
        dangerCatSend: "Send message",
        dangerCatDelete: "Delete",
        dangerCatPay: "Pay",
        dangerCatUpload: "Upload",
        scrollDirUp: "up",
        scrollDirDown: "down",
        approvalScroll: (dir: string, n: number) => `Let the agent scroll the desktop wheel ${dir} ${n} notch(es)?`,
        winlistOk: (n: number, fg: string) => `✅ ${n} visible top-level windows (process + "title"; use activate_window with a substring to switch). Foreground: ${fg}.`,
        winlistFail: "[List windows failed]: {msg}",
        activateOk: (title: string, matches: number, fg: string) => `✅ Switched to window "${title}" (${matches} match(es), first taken). Foreground now: ${fg}.`,
        activateFail: "[Activate window failed]: {msg}",
        activateEmpty: "❌ query must not be empty (title or process substring, e.g. Weixin / notepad / chrome).",
        approvalActivate: (q: string) => `Let the agent bring the window matching "${q}" to the foreground?`,
    },
} satisfies LocaleTable;

/** imgW 占位（screenInfo 内嵌引用避免与 imgInfo 重复拼 kx——仅供 zh 文案拼形） */
const imgW = (w: number): string => `${w}/imgW`;

export const computerT = () => pickTable(COMPUTER_STRINGS);

/** {msg} 占位替换（helperFail/xxxFail 形态串共用） */
export const fillMsg = (tpl: string, msg: string): string => tpl.replace("{msg}", msg);
