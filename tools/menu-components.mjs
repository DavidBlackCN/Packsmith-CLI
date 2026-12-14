import { stripVTControlCharacters } from 'node:util';
import { field } from './lib/terminal.mjs';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Terminal cell widths, with ambiguous symbols narrow (the usual VT setting).
function cells(cluster) {
  if (/^[\p{Mark}\p{Cf}]+$/u.test(cluster)) return 0;
  if (/\p{Emoji_Presentation}|\uFE0F|\u20E3/u.test(cluster)) return 2;
  const n = cluster.codePointAt(0);
  return n >= 0x1100 && (n <= 0x115f || n === 0x2329 || n === 0x232a ||
    (n >= 0x2e80 && n <= 0xa4cf && n !== 0x303f) || (n >= 0xa960 && n <= 0xa97f) ||
    (n >= 0xac00 && n <= 0xd7a3) || (n >= 0xf900 && n <= 0xfaff) ||
    (n >= 0xfe10 && n <= 0xfe19) || (n >= 0xfe30 && n <= 0xfe6f) ||
    (n >= 0xff01 && n <= 0xff60) || (n >= 0xffe0 && n <= 0xffe6) ||
    (n >= 0x1b000 && n <= 0x1b2ff) || (n >= 0x20000 && n <= 0x3fffd)) ? 2 : 1;
}

export function width(text) {
  let count = 0;
  for (const { segment } of graphemes.segment(text)) count += cells(segment);
  return count;
}

function clip(text, limit, ellipsis = '…') {
  if (limit <= 0) return '';
  let count = 0, result = '', prefix = '';
  const stop = limit - width(ellipsis);
  for (const { segment } of graphemes.segment(text)) {
    count += cells(segment);
    if (count > limit) return prefix + (stop >= 0 ? ellipsis : '');
    result += segment;
    if (count <= stop) prefix = result;
  }
  return result;
}

function pad(text, length) {
  return text + ' '.repeat(Math.max(0, length - width(text)));
}

// Keep every code point of approved values when a single terminal row is too short.
function wrap(text, limit) {
  const lines = [];
  let line = '', count = 0;
  for (const { segment } of graphemes.segment(text)) {
    const next = cells(segment);
    if (line && count + next > limit) {
      lines.push(line);
      line = '';
      count = 0;
    }
    line += segment;
    count += next;
  }
  lines.push(line);
  return lines;
}

const columnsOf = styled => width(stripVTControlCharacters(styled));
const fit = (text, size) => text + ' '.repeat(Math.max(0, size - columnsOf(text)));

const sections = {
  'MOD DEPENDENCIES': 'Mod 依赖', 'LOCKED MODS': '已锁定', 'MOD RELEASE': '发布文件',
  'REVIEW MODE': '审查方式', 'REVIEW ACTION': '选择内容', 'FEATURE SELECTION': '功能提案',
  'CONFIG DIFF': '配置文件', 'MANAGE TARGETS': '管理工程', 'SELECT TARGET': '选择工程',
  'CHECK & BUILD': '检查与构建', 'TARGET ARTIFACTS': '构建产物', 'ADD MODS': '添加 Mod',
  'CONFIG DESTINATION': '分发位置', 'MOD SOURCE': '发布平台', 'REMOVE MODS': '移除 Mod', 'SELECT TARGETS': '工程',
  INTAKE: '采集实例', 'NEW TARGET': '新建工程', 'TARGET ID': '工程标识', 'IMPORT MRPACK': '导入 MRPACK',
};

function layout({ columns = 80, rows = 24, ascii = false, color = false }) {
  const margin = columns < 48 ? ' ' : '  ';
  const size = Math.min(116, Math.max(1, columns - margin.length * 2 - 1));
  const shorten = (text, limit = size) => clip(field(text), limit, ascii ? '..' : '…');
  const ink = (code, text) => color && !ascii && text ? '\x1b[' + code + 'm' + text + '\x1b[0m' : text;
  const hot = text => ink('1;38;5;115', text);
  const dim = text => ink('38;5;246', text);
  const edge = text => ink('38;5;240', text);
  const strong = text => ink('1', text);
  const key = (name, label) => (color && !ascii ? hot(name) : '[' + name + ']') + ' ' + label;
  function keys(pairs) {
    const lines = [];
    for (const [name, action] of pairs) {
      let hint = key(name, action);
      if (columnsOf(hint) > size) hint = shorten(stripVTControlCharacters(hint));
      if (lines.length && columnsOf(lines.at(-1)) + 3 + columnsOf(hint) <= size) {
        lines[lines.length - 1] += '   ' + hint;
      } else lines.push(hint);
    }
    return lines;
  }

  function header(home, target, context) {
    const badge = ink('1;38;5;233;48;5;115', ' Packsmith ');
    const version = home?.version ? '  ' + dim(shorten('v' + field(home.version).replace(/^v/,''), 20)) : '';
    const left = badge + version;
    const at = home?.target || target;
    const right = at ? dim('Target  ') + strong(shorten(at, size - 8)) : '';
    const ws = home?.workspace ? '   ' + shorten(home.workspace, Math.max(8, Math.floor(size / 3))) : '';
    const lines = [];
    if (columnsOf(left + ws + right) + 2 <= size) lines.push(fit(left + ws, size - columnsOf(right)) + right);
    else {
      lines.push(columnsOf(left) > size ? strong(shorten('Packsmith')) :
        fit(left, size - Math.max(0, Math.min(columnsOf(ws), size - columnsOf(left)))) +
        (ws ? shorten(ws, size - columnsOf(left)) : ''));
      if (right) lines.push(right);
    }
    context = withoutTarget(at, context);
    if (context) lines.push(dim(shorten(context)));
    return lines;
  }

  function choice(option, active, limit, mark = '') {
    const n = option.index + 1;
    const prefix = ascii ? '  ' + n + '.  ' : active ? '▌ [' + n + ']  ' : '   ' + n + '   ';
    const label = shorten(prefix + mark + option.text, limit);
    if (!active || ascii) return label;
    return ink('1;38;5;121;48;5;23', pad(label, limit));
  }

  function box(title, lines, length, primary) {
    const border = primary ? hot : edge;
    const label = shorten(title, length - 6);
    const head = border('╭─ ') + (primary ? hot(label) : dim(label)) +
      border(' ' + '─'.repeat(Math.max(0, length - width(label) - 5)) + '╮');
    return [head, ...lines.map(line => border('│') + ' ' + fit(line, length - 4) + ' ' + border('│')),
      border('╰' + '─'.repeat(length - 2) + '╯')];
  }

  function history(steps = []) {
    return steps.map(([label,value]) => hot(ascii ? '+ ' : '✓ ') + dim(shorten(label, Math.floor(size / 3))) +
      '  ' + shorten(value, size - 4 - Math.min(width(field(label)), Math.floor(size / 3))));
  }
  function finish(lines) {
    return lines.map(line => line ? margin + line : '').join('\n');
  }
  return { size, rows, ascii, shorten, ink, hot, dim, strong, edge, keys, header, choice, box, history, finish };
}

function withoutTarget(target, context) {
  if (!target || !context) return context;
  if (context === target || context === 'Target ' + target) return '';
  return context.startsWith('Target ' + target + ' ') ?
    context.slice(target.length + 7).replace(/^\s*·\s*/u, '') : context;
}

function instructions(ui, { home, multiple, confirm, filter, options, checked, backLabel }) {
  const end = [ui.ascii ? '0' : 'Esc', filter ? '清除' : backLabel];
  if (ui.ascii && home) return ui.keys([['数字 + Enter','选择'],['0 / Ctrl+C','退出']]);
  const keys = [];
  if (!ui.ascii && options.length) keys.push(['↑↓','移动']);
  if (confirm) {
    keys.push(['Enter',ui.ascii ? '默认否' : '确定'], ['1 / 2','选择'], ['y / 是 + Enter','同意']);
  } else {
    if (multiple && options.length) {
      if (!ui.ascii) keys.push(['Space','勾选']);
      keys.push([ui.ascii ? 'a + Enter':'a',filter?'全选匹配项':'全选'],
        [ui.ascii ? 'i + Enter':'i',filter?'反选匹配项':'反选']);
    }
    if (options.length || checked.size) {
      if (!ui.ascii || multiple) keys.push(['Enter',multiple?'继续':'选择']);
      if (ui.ascii) keys.push([multiple ? '多编号 + Enter':'数字 + Enter','选择']);
    }
    if (options.length || filter) keys.push([ui.ascii ? '/关键词 + Enter':'/','筛选']);
    if (home?.canSwitch && !ui.ascii) keys.push(['Tab','切换工程']);
  }
  if (ui.ascii && filter) keys.push(['/ + Enter','清除']);
  keys.push(ui.ascii ? ['0',backLabel] : end);
  return ui.keys(keys);
}

function checklist(ui, options, active, confirm, header, footer) {
  const { size, dim, finish } = ui;
  const body = [];
  // Never elide data the user is asked to approve.
  for (const [label, value] of confirm.facts ?? []) {
    const name = field(label), text = field(value);
    if (width(name + '  ' + text) <= size) body.push(dim(name) + '  ' + text);
    else body.push(...wrap(name, size).map(dim), ...wrap(text, size));
  }
  if (confirm.warning) body.push(...wrap('! ' + field(confirm.warning), size).map(s => ui.ink('1;33', s)));
  const actions = options.map((option,i) => ui.choice(option, i === active, size));
  return finish([...header, ...body, '', ...actions, ...footer]);
}

function inspector(ui, option, home, detailWidth, split) {
  if (!option) return [];
  const { dim, hot, strong, shorten } = ui;
  if (home) {
    const action = home.facts?.[option.index];
    const rows = [strong(shorten(option.text, detailWidth))];
    if (option.detail) rows.push(...wrap(field(option.detail), detailWidth).slice(0, 2).map(dim));
    if (action?.length) rows.push(ui.edge('─'.repeat(detailWidth)));
    for (const [key, value] of action ?? []) {
      const label = field(key);
      const text = shorten(value, detailWidth - width(label) - 2);
      rows.push(fit(dim(label), detailWidth - width(text)) + (text === '读取失败' ? ui.ink('33',text) : text));
    }
    return rows;
  }
  const lines = [];
  if (split || width(field(option.text)) + 8 > detailWidth) lines.push(...wrap(field(option.text),detailWidth).map(strong));
  if (option.detail) lines.push(...wrap(field(option.detail),detailWidth).map(hot));
  for (const value of option.meta ?? []) lines.push(...wrap(field(value),detailWidth).map(dim));
  return lines;
}

export function renderSelection(props = {}) {
  const { title = '', section = 'SELECT', context, options = [], active = 0, target, steps,
    filter = '', checked = new Set(), total = options.length, multiple = false, confirm, home,
    backLabel = '返回', detailOffset = 0 } = props;
  const ui = layout(props);
  const { size, rows, ascii, dim, hot, shorten, finish } = ui;
  const header = ui.header(home, target, context);
  if (steps?.length) header.push(...ui.history(steps));
  if (!home && title) header.push(...wrap(field(title), size).map(ui.strong));
  const foot = instructions(ui, { home, multiple, confirm, filter, options, checked, backLabel });
  if (confirm) return checklist(ui, options, active, confirm, header, foot);

  const status = [];
  if (multiple) status.push('已选 ' + checked.size + ' 项 / 共 ' + total + ' 项');
  if (filter) status.push('筛选  /' + field(filter) + '  ·  ' + options.length + ' 项');
  if (status.length) header.push(hot(shorten(status.join('    '))));
  const mark = option => multiple ? (checked.has(option.index) ? '[x] ' : '[ ] ') : '';
  const empty = filter ? '没有匹配项。' : '暂无可选项。';

  if (ascii) {
    const body = [];
    for (const item of options) {
      const line = '  ' + (item.index + 1) + '.  ' + mark(item) + field(item.text);
      if (home && item.detail && width(line + '  ' + field(item.detail)) <= size) {
        body.push(line + '  ' + field(item.detail));
      } else {
        body.push(...wrap(line, size));
        for (const info of [item.detail, ...(item.meta ?? [])].filter(Boolean)) {
          body.push(...wrap(field(info), Math.max(1, size - 4)).map(text => '    ' + text));
        }
      }
    }
    return finish([...header, '-'.repeat(size), ...(body.length ? body : [empty]), ...foot]);
  }

  const focus = Math.max(0, Math.min(options.length - 1, active));
  const selected = options[focus];
  const available = rows - 1;
  if (header.length + foot.length + 4 > available) {
    foot.splice(0,foot.length,...ui.keys([['Enter',multiple?'继续':'选择'],['Esc',backLabel]]));
    if (header.length + foot.length + 1 > available) header.splice(Math.max(0, available-foot.length-1));
  }
  const room = Math.max(1, available - header.length - foot.length);
  const hasInfo = home || options.some(o => o.detail || o.meta?.length) || (selected && width(field(selected.text))+12 > size);
  const boxed = size >= 32 && room >= 8;
  const split = boxed && size >= 74 && hasInfo;
  const nav = split ? Math.max(30, Math.floor(size * 0.39)) : size;
  const right = split ? size - nav - 2 : size;
  const bodyWidth = nav - (boxed ? 4 : 0);
  const detailWidth = Math.max(1, right - (split ? 4 : 0));
  const details = inspector(ui, selected, home, detailWidth, split);
  const budget = room - (boxed ? 2 : 0);
  const reserve = !split && hasInfo ? Math.max(0, Math.min(home ? budget - options.length :
    Math.floor(budget / 2), home ? 8 : 7)) : 0;
  const maxRows = budget - reserve;
  const scroll = options.length > maxRows && maxRows > 1;
  const count = Math.max(1,maxRows - (scroll ? 1 : 0));
  const start = Math.max(0, Math.min(focus - Math.floor(count / 2),options.length - count));
  const list = options.slice(start,start + count).map(item => ui.choice(item, item === selected, bodyWidth, mark(item)));
  if (!list.length) list.push(dim(shorten(empty, bodyWidth)));
  if (scroll) list.push(dim(shorten((start + 1) + '–' + (start + count) + ' / ' + options.length, bodyWidth)));
  const body = [];
  const sideHeight = split ? Math.min(budget, Math.max(list.length, home ? 8 : Math.min(12,details.length))) : reserve;
  const limited = details.length > sideHeight && sideHeight > 1;
  const take = Math.max(0,sideHeight - (limited ? 1 : 0));
  const offset = Math.max(0,Math.min(detailOffset,details.length - take));
  const detail = details.slice(offset,offset + take);
  if (limited) detail.push(dim(shorten('PgUp/Dn  ' + (offset+1) + '–' + (offset+take) + ' / ' + details.length, detailWidth)));
  const label = home ? '工作区' : sections[section] ?? (multiple ? '选择项目' : '操作');
  if (split) {
    const blank = sideHeight - list.length;
    list.unshift(...Array(Math.floor(blank / 2)).fill(''));
    while (list.length < sideHeight) list.push('');
    while (detail.length < sideHeight) detail.push('');
    const left = ui.box(label, list, nav, true);
    const aside = ui.box(home ? '工程状态' : '详情', detail, right, false);
    body.push(...left.map((line,i) => line + '  ' + aside[i]));
  } else {
    body.push(...(boxed ? ui.box(label,list,nav,true) : list));
    body.push(...detail);
  }
  const gap = room - body.length;
  return finish([...header, ...(gap >= 2 ? [''] : []), ...body, ...(gap >= 1 ? [''] : []), ...foot]);
}

export function renderInput(props = {}) {
  const { title = '', section, steps, target } = props;
  const context = withoutTarget(target, props.context);
  const ui = layout(props);
  const header = ui.header(null, target, sections[section]);
  const prompt = wrap(field(title),Math.max(1,ui.size-2)).map((s,i) => (i ? '  ' : ui.hot(ui.ascii ? '> ' : '◆ '))+ui.strong(s));
  return ui.finish([...header, '', ...ui.history(steps), ...prompt,
    ...(context ? wrap(field(context),Math.max(1,ui.size-2)).map(s => ui.dim('  '+s)) : []), '',
    ...ui.keys([['Enter','提交'],[ui.ascii?'留空 + Enter':'留空 / Esc','返回'],['Ctrl+C','退出']])]);
}
