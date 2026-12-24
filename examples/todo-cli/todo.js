// todo.js —— 命令行待办工具（纯 Node，零第三方依赖，ESM）
// 用法：node todo.js add "内容" | list | done <序号>
// 数据存脚本同目录 todo.json；损坏时报错不重建，防静默丢数据；
// 写盘原子化（临时文件 + rename）；入口兜底 try/catch，任何路径不裸抛堆栈。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, 'todo.json');

const isPositiveInt = (v) => Number.isInteger(v) && v > 0;

// ---------- 数据层 ----------

const loadTodos = () => {
  if (!fs.existsSync(DATA_FILE)) return { nextId: 1, items: [] };

  let raw;
  try {
    // 剥 UTF-8 BOM（Windows 记事本手改常带，JSON.parse 不认）
    raw = fs.readFileSync(DATA_FILE, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    throw new Error(`todo.json 不可读：${err.message}`);
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('todo.json 不是合法 JSON，已停止操作；请手工修复或删除该文件后重试（不会自动重建，防误丢数据）');
  }

  const bad = (why) => {
    throw new Error(`todo.json 结构损坏（${why}），已停止操作；请手工修复或删除该文件后重试`);
  };
  if (Array.isArray(data) || data === null || typeof data !== 'object') bad('顶层必须是对象');
  if (!Array.isArray(data.items)) bad('items 必须是数组');
  if (!isPositiveInt(data.nextId)) bad('nextId 必须是 ≥1 的整数');

  const seen = new Set();
  let maxId = 0;
  for (const it of data.items) {
    if (it === null || typeof it !== 'object' || Array.isArray(it)) bad('存在非对象条目');
    if (!isPositiveInt(it.id)) bad(`条目 id 必须是正整数（实际 ${JSON.stringify(it.id)}）`);
    if (seen.has(it.id)) bad(`条目 id 重复（${it.id}）`);
    seen.add(it.id);
    if (typeof it.text !== 'string') bad(`条目 #${it.id} 的 text 必须是字符串`);
    if (typeof it.done !== 'boolean') bad(`条目 #${it.id} 的 done 必须是布尔值`);
    if (it.id > maxId) maxId = it.id;
  }
  // nextId 落后于最大 id（手工编辑导致）时自愈，防 add 分配出重复 id
  if (data.nextId <= maxId) data.nextId = maxId + 1;
  return data;
};

const saveTodos = (data) => {
  // 原子写：先写带 pid 的临时文件再 rename 覆盖，极端中断不留半截 JSON；失败时清理残留
  const tmp = `${DATA_FILE}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 残留清理尽力而为 */
    }
    throw new Error(`写入 todo.json 失败：${err.message}`);
  }
};

// ---------- 命令层 ----------

// 归一化：连续空白（含换行/制表）折叠为单空格 + 去首尾；折叠后若残留其他控制字符仍拒绝
const normalizeText = (raw) => raw.replace(/\s+/g, ' ').trim();

const cmdAdd = (argv) => {
  if (argv.length === 0) {
    console.error('用法: node todo.js add "内容"');
    process.exitCode = 1;
    return;
  }
  if (argv.length > 1) console.error('提示: 多余参数已按空格拼接');
  const text = normalizeText(argv.join(' '));
  if (!text) {
    console.error('添加失败: 内容不能为空');
    process.exitCode = 1;
    return;
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    console.error('添加失败: 内容包含控制字符，请写成一行普通文本');
    process.exitCode = 1;
    return;
  }

  const data = loadTodos();
  // 判重只比未完成条目（归一化后精确比较）；与已完成条目同文视为新一轮待办，允许
  const dup = data.items.find((it) => !it.done && it.text === text);
  if (dup) {
    console.error(`添加失败: 已存在相同内容的未完成待办 #${dup.id}，完成后可重新添加`);
    process.exitCode = 1;
    return;
  }

  const item = { id: data.nextId, text, done: false, createdAt: new Date().toISOString() };
  data.items.push(item);
  data.nextId += 1;
  saveTodos(data);
  console.log(`已添加 #${item.id} ${text}`);
};

const cmdList = () => {
  const data = loadTodos();
  if (data.items.length === 0) {
    console.log('暂无待办，先用 add 添加一条吧');
    return;
  }
  let pending = 0;
  for (const it of [...data.items].sort((a, b) => a.id - b.id)) {
    if (!it.done) pending += 1;
    console.log(`#${it.id} [${it.done ? 'x' : ' '}] ${it.text}`);
  }
  console.log(`共 ${data.items.length} 条，未完成 ${pending} 条`);
};

const cmdDone = (argv) => {
  if (argv.length !== 1) {
    console.error('用法: node todo.js done <序号>（只接受一个序号参数）');
    process.exitCode = 1;
    return;
  }
  // 严格校验：只接受十进制正整数字面量，拒绝 0 / 负数 / 小数 / 0x1 / 1e0 / +1 / 前导零 / 前后空白
  if (!/^[1-9]\d*$/.test(argv[0])) {
    console.error(`完成失败: 序号必须是 ≥1 的整数，收到「${argv[0]}」`);
    process.exitCode = 1;
    return;
  }
  const id = Number(argv[0]);
  const data = loadTodos();
  if (data.items.length === 0) {
    console.error('完成失败: 当前没有任何待办');
    process.exitCode = 1;
    return;
  }
  const item = data.items.find((it) => it.id === id);
  if (!item) {
    const maxId = Math.max(...data.items.map((it) => it.id));
    console.error(`完成失败: 不存在序号 ${id} 的待办（当前最大序号为 ${maxId}），可先执行 node todo.js list 查看`);
    process.exitCode = 1;
    return;
  }
  if (item.done) {
    console.log(`#${item.id} 已是完成状态，无需重复操作`); // 幂等：不重复写盘
    return;
  }
  item.done = true;
  saveTodos(data);
  console.log(`已完成 #${item.id} ${item.text}`);
};

const printUsage = () => {
  console.error(
    [
      '用法: node todo.js <命令> [参数]',
      '',
      '命令:',
      '  add "内容"    添加一条待办（与未完成条目重复会被拒绝）',
      '  list          列出全部待办',
      '  done <序号>   将对应序号的待办标记为完成（序号为 ≥1 的整数）',
      '',
      '示例: node todo.js add "买牛奶"',
    ].join('\n'),
  );
};

const main = () => {
  const [cmd, ...argv] = process.argv.slice(2);
  try {
    if (cmd === 'add') cmdAdd(argv);
    else if (cmd === 'list') cmdList();
    else if (cmd === 'done') cmdDone(argv);
    else {
      printUsage();
      process.exitCode = 1;
    }
  } catch (err) {
    // 兜底：数据层抛出的损坏/写盘错误统一收敛为一行中文提示，绝不裸抛堆栈
    console.error(`[todo] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
};

main();
