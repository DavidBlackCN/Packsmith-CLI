import { stripVTControlCharacters } from 'node:util';
import { field, neonReef } from './lib/terminal.mjs';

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
  'INST DEPS': '实例内容', 'LOCKED DEPS': '已锁定', 'DEP ACTION': '操作', 'DEP RELEASE': '发布文件',
  'DEP SOURCE': '发布平台', 'ADD DEPS': '添加依赖', 'REMOVE DEPS': '批量移除', 'DEP RESULTS': '搜索结果',
  'DEP UPDATES': '检查更新', 'DEP SELECT': '可更新', 'DEP REPORT': '更新详情', 'CONFIRM DEPS': '确认变更',
  'REVIEW MODE': '对照方式', 'REVIEW ACTION': '选择内容', 'FEATURE SELECTION': '功能提案', 'REVIEW DEPS': '实机依赖',
  'CONFIG DIFF': '配置文件', 'CONFIG DESTINATION': '分发位置', 'CONFIG SELECTION': '采纳配置', APPLY: '应用改动',
  'MANAGE TARGETS': '管理工程', 'SELECT TARGET': '选择实例', 'SELECT TARGETS': '实例', 'DEFAULT INSTANCE': '默认实例',
  'CHECK & BUILD': '检查与构建', 'TARGET ARTIFACTS': '构建产物', BOOTSTRAP: '准备构建工具',
  INTAKE: '从实机采集', 'NEW TARGET': '新建实例', 'TARGET ID': '实例标识', 'IMPORT MRPACK': '导入 MRPACK',
  'CREATE TARGET': '新建实例', 'REGISTER TARGET': '登记实例', 'REMOVE TARGET': '移除登记',
  'MULTI TARGETS': '选择实例', 'MULTI DEPS': '多实例依赖', 'MULTI PROJECTS': '项目对照',
  'MULTI PREVIEW': '分实例预览', 'MULTI CONFIRM': '写入依赖',
  'MIGRATE TARGET': '迁移内容', 'MIGRATE DEPS': '平台依赖', 'MIGRATE FILES': '本地文件',
  'MIGRATE REVIEW': '待核对', 'MIGRATE CONFIRM': '确认迁移',
};

function layout({ columns = 80, rows = 24, ascii = false, color = false }) {
  const margin = columns < 48 ? ' ' : '  ';
  const size = Math.min(116, Math.max(1, columns - margin.length * 2 - 1));
  const shorten = (text, limit = size) => clip(field(text), limit, ascii ? '..' : '…');
  const ink = neonReef(!ascii && color);
  const hot = text => ink('reef', text, null, true);
  const dim = text => ink('muted', text);
  const edge = text => ink('line', text);
  const strong = text => ink('text', text, null, true);
  const alert = text => ink('coral', text, null, true);
  function keys(pairs) {
    const lines = [];
    for (const [name, action] of pairs) {
      const cap = color && !ascii ? ink('reef', ' ' + name + ' ', 'bar', true) : '[' + name + ']';
      let hint = cap + ' ' + action;
      if (columnsOf(hint) > size) hint = shorten(stripVTControlCharacters(hint));
      if (lines.length && columnsOf(lines.at(-1)) + 2 + columnsOf(hint) <= size) {
        lines[lines.length - 1] += '  ' + hint;
      } else lines.push(hint);
    }
    return lines;
  }

  function header(home, target, section) {
    const badge = ink('base', ' Packsmith ', 'reef', true);
    const version = home?.version ? ' ' + ink('coral', shorten('v' + field(home.version).replace(/^v/, ''), 20)) : '';
    const page = section ? dim(ascii ? '  /  ' : '  ›  ') + hot(shorten(section, size - 16)) : '';
    const left = columnsOf(badge + version + page) <= size ? badge + version + page : strong(shorten('Packsmith'));
    const at = home?.target || target;
    const instance = at ? dim('实例  ') + hot(shorten(at, size - 6)) : '';
    const workspace = home?.workspace ? dim('工程  ') + strong(shorten(home.workspace, Math.floor(size / 3))) : '';
    const lines = [];
    const right = workspace + (workspace && instance ? edge(ascii ? '   /   ' : '   │   ') : '') + instance;
    if (columnsOf(left + right) + 2 <= size) {
      lines.push(fit(left, size - columnsOf(right)) + right);
    } else {
      lines.push(left);
      if (workspace && columnsOf(workspace + instance) + 2 <= size) {
        lines.push(fit(workspace, size - columnsOf(instance)) + instance);
      } else {
        if (workspace) lines.push(workspace);
        if (instance) lines.push(instance);
      }
    }
    if (home?.summary && rows >= 18 && size >= 54) {
      const { name, game, loader } = home.summary;
      if (game === '读取失败') lines.push(alert('! 无法读取实例信息'));
      else if (game !== '待选择') {
        const runtime = dim('Minecraft  ') + shorten(game, 14) + edge(ascii ? '   /   ' : '   │   ') + shorten(loader, Math.floor(size / 3));
        const pack = shorten(name, size - columnsOf(runtime) - 3);
        lines.push(fit(strong(pack), size - columnsOf(runtime)) + runtime);
      }
    }
    return lines;
  }

  function choice(option, active, limit, mark = '', digits = 1) {
    const n = String(option.index + 1);
    if (ascii) return shorten('  ' + n + '.  ' + mark + option.text, limit);
    if (active) {
      const label = shorten('▌ [' + n + ']'.padEnd(3 + digits - n.length) + mark + option.text, limit);
      return ink('reef', pad(label, limit), 'focus', true);
    }
    const prefix = '   ' + n.padEnd(digits) + '   ';
    return ink('blue', prefix.slice(0, limit)) + shorten(mark + option.text, limit - prefix.length);
  }

  function box(title, lines, length, primary) {
    const border = primary ? hot : edge;
    const label = shorten(title, length - 6);
    const head = border('╭─ ') + (primary ? hot(label) : ink('blue', label, null, true)) +
      border(' ' + '─'.repeat(Math.max(0, length - width(label) - 5)) + '╮');
    return [head, ...lines.map(line => border('│') + ' ' + fit(line, length - 4) + ' ' + border('│')),
      border('╰' + '─'.repeat(length - 2) + '╯')];
  }

  function history(steps = []) {
    const width = Math.min(Math.floor(size / 3), Math.max(0, ...steps.map(([label]) => columnsOf(field(label)))));
    return steps.map(([label, value]) => hot(ascii ? '+ ' : '✓ ') + dim(pad(shorten(label, width), width)) +
      '  ' + shorten(value, size - 4 - width));
  }
  function finish(lines) {
    return lines.map(line => color && !ascii ? ink('text', margin + fit(line, size) + margin, 'base') :
      line ? margin + line : '').join('\n');
  }
  return { size, rows, ascii, shorten, ink, hot, dim, strong, alert, edge, keys, header, choice, box, history, finish };
}

function withoutTarget(target, context) {
  if (!target || !context) return context;
  for (const prefix of [target, '实例 ' + target, 'Target ' + target]) {
    if (context === prefix) return '';
    if (context.startsWith(prefix + ' ')) return context.slice(prefix.length).replace(/^\s*·?\s*/u, '');
  }
  return context;
}

function instructions(ui, { home, multiple, confirm, filter, editing, options, checked, backLabel }) {
  if (ui.ascii && home) return ui.keys([['数字 + Enter', '选择'], ['0 / Ctrl+C', '退出']]);
  const keys = [];
  if (!ui.ascii && options.length) keys.push(['↑↓', '移动']);
  if (confirm) {
    keys.push(['Enter', ui.ascii ? '默认否' : '确定'], ['1 / 2', '选择'], ['y / 是 + Enter', '同意']);
  } else {
    if (multiple && options.length && !editing) {
      if (!ui.ascii) keys.push(['Space', '勾选']);
      keys.push([ui.ascii ? 'a + Enter' : 'a', filter ? '全选匹配项' : '全选'],
        [ui.ascii ? 'i + Enter' : 'i', filter ? '反选匹配项' : '反选']);
    }
    if (options.length || checked.size) {
      if (!ui.ascii || multiple) keys.push(['Enter', editing === 'filter' ? '结束筛选' : multiple ? '继续' : '选择']);
      if (ui.ascii) keys.push([multiple ? '多编号 + Enter' : '数字 + Enter', '选择']);
    }
    if (!editing && (options.length || filter)) keys.push([ui.ascii ? '/关键词 + Enter' : '/', '筛选']);
    if (home?.canSwitch && !ui.ascii) keys.push(['Tab', '切换实例']);
  }
  if (ui.ascii && filter) keys.push(['/ + Enter', '清除']);
  keys.push(ui.ascii ? ['0', backLabel] : ['Esc', filter || editing ? '清除' : backLabel]);
  return ui.keys(keys);
}

function checklist(ui, options, active, confirm, header, footer) {
  const { size, dim, finish, ascii, edge } = ui;
  const body = [];
  // Never elide data the user is asked to approve.
  const facts = confirm.facts ?? [];
  const labelWidth = Math.max(0, ...facts.map(([label]) => width(field(label))));
  for (const [label, value] of facts) {
    const name = field(label), text = field(value);
    if (labelWidth + 2 + width(text) <= size) body.push(dim(pad(name, labelWidth)) + '  ' + text);
    else body.push(...wrap(name, size).map(dim), ...wrap(text, size));
  }
  if (confirm.warning) body.push(...wrap('! ' + field(confirm.warning), size).map(ui.alert));
  const actions = options.map((option, i) => ui.choice(option, i === active, size));
  if (body.length) header.push(edge((ascii ? '-' : '─').repeat(size)));
  return finish([...header, ...body, '', ...actions, '', ...footer]);
}

function inspector(ui, option, home, detailWidth, split) {
  if (!option) return [];
  const { dim, hot, strong, shorten } = ui;
  if (home) {
    const facts = home.facts?.[option.index] ?? [];
    const rows = split ? [strong(shorten(option.text, detailWidth))] : [];
    if (option.detail) rows.push(...wrap(field(option.detail), detailWidth).slice(0, 2).map(dim));
    if (facts.length) rows.push(ui.edge('─'.repeat(detailWidth)));
    for (const [key, value] of facts) {
      const label = shorten(key, Math.floor(detailWidth / 2));
      const text = field(value);
      if (width(label) + width(text) + 2 > detailWidth) {
        rows.push(dim(label), ...wrap(text, detailWidth));
        continue;
      }
      const highlighted = text === '读取失败' ? ui.alert(text) : /^\d+ (?:个|份)/.test(text) ? hot(text) : text;
      rows.push(fit(dim(label), detailWidth - width(text)) + highlighted);
    }
    return rows;
  }
  const lines = [];
  if (split || width(field(option.text)) + 12 > detailWidth) lines.push(...wrap(field(option.text), detailWidth).map(strong));
  if (option.detail) lines.push(...wrap(field(option.detail), detailWidth).map(hot));
  for (const value of option.meta ?? []) lines.push(...wrap(field(value), detailWidth).map(dim));
  return lines;
}

export function renderSelection(props = {}) {
  const { title = '', section = 'SELECT', context, options = [], active = 0, target, steps, editing,
    filter = '', checked = new Set(), total = options.length, multiple = false, confirm, home,
    backLabel = '返回', detailOffset = 0 } = props;
  const ui = layout(props);
  const { size, rows, ascii, dim, hot, shorten, finish } = ui;
  const header = ui.header(home, target, confirm && (sections[section] ?? '确认'));
  const subtitle = withoutTarget(target, context);
  if (subtitle) header.push(dim(shorten(subtitle)));
  if (steps?.length) header.push(...ui.history(steps));
  if (!home && title) header.push(...wrap(field(title), size).map(ui.strong));
  if (props.notice) header.push(...wrap('! ' + field(props.notice), size).map(ui.alert));
  const foot = instructions(ui, { home, multiple, confirm, filter, editing, options, checked, backLabel });
  if (confirm) return checklist(ui, options, active, confirm, header, foot);

  if (multiple) header.push(hot(shorten('已选 ' + checked.size + ' 项 / 共 ' + total + ' 项')));
  if (filter || editing) header.push(hot(shorten('筛选  /' + field(filter) + '  ·  ' + options.length + ' 项')));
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
    foot.splice(0, foot.length, ...ui.keys([['Enter', multiple ? '继续' : '选择'], ['Esc', filter || editing ? '清除' : backLabel]]));
    if (header.length + foot.length + 1 > available) header.splice(Math.max(0, available - foot.length - 1));
  }
  const room = Math.max(1, available - header.length - foot.length);
  const hasInfo = home || options.some(o => o.detail || o.meta?.length || width(field(o.text)) + 16 > size);
  const boxed = size >= 32 && room >= 8;
  const split = boxed && size >= 74 && hasInfo;
  const nav = split ? Math.max(30, Math.floor(size * (home ? 0.38 : 0.46))) : size;
  const right = split ? size - nav - 2 : size;
  const bodyWidth = nav - (boxed ? 4 : 0);
  const detailWidth = Math.max(1, right - (split ? 4 : 0));
  const details = inspector(ui, selected, home, detailWidth, split);
  const budget = room - (boxed ? 2 : 0);
  const grouped = Boolean(boxed && home && !filter && budget >= options.length + 2 && options.some(o => o.index === 4));
  const reserve = !split && hasInfo ? Math.max(0, Math.min(home ? budget - options.length - Number(grouped) :
    Math.floor(budget / 2), home ? 8 : 7)) : 0;
  const maxRows = budget - reserve - Number(grouped);
  const scroll = options.length > maxRows && maxRows > 1;
  const count = Math.max(1, maxRows - (scroll ? 1 : 0));
  const start = Math.max(0, Math.min(focus - Math.floor(count / 2), options.length - count));
  const list = [];
  const digits = String(total).length;
  for (const item of options.slice(start, start + count)) {
    if (grouped && item.index === 4) list.push(dim(' 管理 ') + ui.edge('─'.repeat(bodyWidth - 6)));
    list.push(ui.choice(item, item === selected, bodyWidth, mark(item), digits));
  }
  if (!list.length) list.push(dim(shorten(empty, bodyWidth)));
  if (scroll) list.push(dim(shorten((start + 1) + '–' + (start + count) + ' / ' + options.length, bodyWidth)));
  const body = [];
  // 比较页为三个实例各留两行。移动焦点时列表高度不随文件名长短变化。
  const minimum = home || section === 'MULTI PROJECTS' ? 8 : section === 'MULTI PREVIEW' ? 12 : 5;
  const sideHeight = split ? Math.min(budget, Math.max(list.length, minimum)) : reserve;
  if (home && split && details.length >= 3 && details.length < sideHeight) details.splice(2, 0, '');
  const limited = details.length > sideHeight && sideHeight > 1;
  const take = Math.max(0, sideHeight - (limited ? 1 : 0));
  const offset = Math.max(0, Math.min(detailOffset, details.length - take));
  if (offset !== detailOffset) props.onScrollClamp?.(offset);
  const detail = details.slice(offset, offset + take);
  if (limited) detail.push(dim(shorten('PgUp/Dn  ' + (offset + 1) + '–' + (offset + take) + ' / ' + details.length, detailWidth)));
  const label = home ? (grouped ? '工作流' : '工作台') : sections[section] ?? (multiple ? '选择项目' : '操作');
  if (split) {
    if (grouped && list.length < sideHeight) list.splice(4, 0, '');
    while (list.length < sideHeight) list.push('');
    while (detail.length < sideHeight) detail.push('');
    const left = ui.box(label, list, nav, true);
    const aside = ui.box(home ? '本地状态' : '详情', detail, right, false);
    body.push(...left.map((line, i) => line + '  ' + aside[i]));
  } else {
    body.push(...(boxed ? ui.box(label, list, nav, true) : list));
    body.push(...detail);
  }
  const gap = room - body.length;
  return finish([...header, ...(gap >= 2 ? [''] : []), ...body, ...(gap >= 1 ? [''] : []), ...foot]);
}

export function renderInput(props = {}) {
  const { title = '', section, steps, target } = props;
  const context = withoutTarget(target, props.context);
  const ui = layout(props);
  const header = ui.header(null, target, sections[section] ?? '输入');
  const prompt = wrap(field(title), Math.max(1, ui.size - 2)).map((s, i) => (i ? '  ' : ui.hot(ui.ascii ? '> ' : '◆ ')) + ui.strong(s));
  return ui.finish([...header, '', ...ui.history(steps), ...prompt,
    ...(context ? wrap(field(context), Math.max(1, ui.size - 2)).map(s => ui.dim('  ' + s)) : []), '',
    ...ui.keys([['Enter', '提交'], [ui.ascii ? '留空 + Enter' : '留空 / Esc', '返回'], ['Ctrl+C', '退出']])]);
}

export function renderProgress(props) {
  const ui = layout(props);
  const seconds = props.elapsed ?? 0;
  const elapsed = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  return ui.finish([...ui.header(null, props.target), ui.dim(ui.shorten('已用时 ' + elapsed)), '',
    ...wrap(field(props.title), ui.size - 2).map(line => ui.hot('… ' + line)), '',
    ...ui.keys([['Esc', '取消'], ['Ctrl+C', '退出']])]);
}
