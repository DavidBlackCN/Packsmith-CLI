import { isBackupPath, personalConfigHint } from './intake-configs.mjs';
import { dependencyKinds as projectTypes } from './dependency-catalog.mjs';
import { distributionSide } from './pakku.mjs';
export { compareScans } from './intake-sources.mjs';

export const intakeKinds = new Map([
  ['mod', 'Mod'], ['config', '已托管配置'], ['kubejs', 'KubeJS'], ['script', 'CraftTweaker'],
  ['datapack', '数据包'], ['resourcepack', '资源包'], ['shaderpack', '光影'], ['shaderSettings', '光影附带文本'],
]);

const statuses = {
  'possible-replacement': '同项目的其他发布文件', different: '内容不同', mixed: '分发侧别有差异',
  unmapped: '未匹配', same: '内容相同', locked: '已锁定',
};
const sides = { common: '公共', client: '客户端', server: '服务端' };
const platforms = { modrinth: 'Modrinth', curseforge: 'CurseForge' };
export const changeNames = {
  added: '新增', changed: '修改', removed: '本次未见', enabled: '启用', disabled: '禁用',
  version: '版本变化', renamed: '改名', copies: '副本变化',
};

export function missingLockedProjects(lock, items, config = {}) {
  const matched = new Set(items.flatMap(item => item.comparison.lockMatches ?? []).map(match => match.pakkuId));
  return (lock.projects ?? []).filter(p => Object.hasOwn(projectTypes, p.type) && !matched.has(p.pakku_id))
    .map(p => ({
      pakkuId: p.pakku_id, name: Object.values(p.name ?? p.slug ?? {})[0] ?? p.pakku_id,
      type: p.type, side: distributionSide(config, p), files: (p.files ?? []).map(f => f.file_name),
    }));
}

// Escape table separators even inside code spans. Keep filenames copyable, including leading spaces.
function literal(value) {
  const text = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replaceAll('|', '\\|');
  const fence = '\x60'.repeat(1 + (text.match(/\x60+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0));
  const pad = /^\x60|\x60$|^ .* $/.test(text) ? ' ' : '';
  return fence + pad + text + pad + fence;
}

function packPath(path) {
  return path.match(/^(?:saves\/[^/]+\/)?(?:resourcepacks|shaderpacks|datapacks)\/[^/]+/)?.[0];
}

function issueText(reason) {
  // A system error often includes the absolute source path and account name.
  const code = /(?:^|：)(E[A-Z0-9_]+): /.exec(reason)?.[1];
  if (reason.includes('禁止符号链接/junction: ')) return '已跳过符号链接或目录联接';
  return code ? literal(code) + '，请检查文件路径和访问权限' : literal(reason);
}

function isConfig(path) {
  return /^(?:config|defaultconfigs)(?:\/|$)/i.test(path);
}

function history(groups, manifest, missing) {
  const diff = manifest.previousComparison;
  if (diff?.status !== 'compared') return [];
  const added = new Set(diff.added), changed = new Set(diff.changed);
  const transitions = new Map(diff.transitions?.map(t => [t.path, t]));
  const paired = new Set([...transitions.values()].flatMap(t => t.removedCopies ?? [t.before]));
  const tracked = new Set(missing.map(item => item.path.toLowerCase()));
  const removed = Map.groupBy(diff.removed.filter(path => !paired.has(path) && !isBackupPath(path) &&
    (!isConfig(path) || tracked.has(path.toLowerCase()))), path => packPath(path) ?? path);
  const rows = [];
  for (const group of groups) {
    const { path, files } = group;
    const previous = removed.get(path);
    if (previous) removed.delete(path);
    const edited = files.filter(f => added.has(f.path) || changed.has(f.path));
    const transition = files.map(f => transitions.get(f.path)).find(Boolean);
    if (!edited.length && !previous && !transition) continue;
    const fresh = !previous && files.every(f => added.has(f.path));
    const action = transition?.action ?? (fresh ? 'added' : 'changed');
    rows.push({ action, path, group, transition, edited, previous });
  }
  for (const [path, previous] of removed) rows.push({ action: 'removed', path, previous });
  return rows;
}

function analyze(manifest, review) {
  const evidence = new Map(review?.items?.map(entry => [entry.path, entry]));
  const missing = review?.missingConfigs ?? [];
  const managed = new Set(missing.map(item => item.path.toLowerCase()));
  const byKey = new Map(), disabled = [], duplicates = [];
  const pathCounts = Object.fromEntries(Object.keys(statuses).map(key => [key, 0]));
  for (const item of manifest.items) {
    if (isBackupPath(item.path)) continue;
    const entry = evidence.get(item.path);
    const comparison = entry?.comparison;
    if (item.kind === 'config') {
      if (!comparison?.mappings?.length) continue;
      managed.add(item.path.toLowerCase());
    }
    if (Object.hasOwn(pathCounts, comparison?.status)) pathCounts[comparison.status]++;
    if (item.enabled === false) disabled.push(item);
    const kind = /^shaderpacks\/[^/]+\.txt$/i.test(item.path) ? 'shaderSettings' : item.kind;
    const pack = packPath(item.path);
    const key = kind === 'mod' ? 'jar/' + item.sha256 : pack ?? item.path;
    if (!byKey.has(key)) byKey.set(key, { kind, path: pack ?? item.path, files: [], entries: [] });
    const group = byKey.get(key);
    group.files.push(item);
    if (entry) group.entries.push(entry);
  }
  const groups = [...byKey.values()];
  const counts = {}, comparison = {};
  let unresolved = 0, activeMods = 0;
  for (const group of groups) {
    const { kind, files, entries } = group;
    const states = new Set(entries.map(e => e.comparison.status));
    group.status = states.size > 1 ? 'partial' : states.values().next().value;
    if (group.status) comparison[group.status] = (comparison[group.status] ?? 0) + 1;
    counts[kind] = (counts[kind] ?? 0) + 1;
    if (kind !== 'mod') continue;
    const enabled = files.filter(item => item.enabled !== false);
    if (enabled.length) activeMods++;
    if (enabled.length > 1) duplicates.push(enabled);
    if (enabled.length && !['locked', 'same'].includes(group.status) &&
        !entries.some(e => Object.values(e.platforms ?? {}).some(m => m.status === 'exact'))) unresolved++;
  }
  const changes = history(groups, manifest, missing);
  const delta = {};
  for (const { action } of changes) delta[action] = (delta[action] ?? 0) + 1;
  const conflicts = review?.conflicts ?? [];
  const issues = [...(manifest.issues ?? []), ...(review?.issues ?? [])].filter(i => {
    if (isBackupPath(i.path)) return false;
    if (!isConfig(i.path)) return true;
    const path = i.path.toLowerCase();
    return managed.has(path) || [...managed].some(file => file.startsWith(path + '/'));
  });
  const projects = groups.filter(g => ['mod', 'resourcepack', 'shaderpack', 'datapack'].includes(g.kind)).length;
  const summary = {
    projects, counts, activeMods, comparison, delta, duplicates: duplicates.reduce((sum, files) => sum + files.length - 1, 0),
    disabled: disabled.length, unresolved, conflicts: conflicts.length, issues: issues.length,
    missingLocked: review?.missingLocked?.length ?? 0, missingConfigs: missing.length, statuses: pathCounts,
  };
  return { summary, groups, changes, duplicates, conflicts, issues, missing };
}

export function summarizeIntake(manifest, review) {
  return analyze(manifest, review).summary;
}

function table(lines, headers, rows) {
  const row = cells => '| ' + cells.join(' | ') + ' |';
  lines.push('', row(headers), row(headers.map(() => '---')), ...rows.map(row));
}

function fold(lines, title, body) {
  if (!body.length) return;
  lines.push('', '<details>', '<summary>' + title + '</summary>');
  if (body[0] !== '') lines.push('');
  lines.push(...body, '', '</details>');
}

function declarations(item) {
  const mods = item.jar?.mods ?? [];
  const labels = mods.map(mod => [mod.name !== mod.id && mod.name, mod.id, mod.version].filter(Boolean).join(' '));
  return [...new Set(labels)].map(literal).join('、') || '未读到 Mod 声明';
}

function displayPath(path) {
  const spaces = path.match(/^mods\/( +)/)?.[1].length;
  return literal(path) + (spaces ? '（文件名开头有 ' + spaces + ' 个空格）' : '');
}

function title(group) {
  if (group.kind === 'mod') return declarations(group.files[0]);
  const directory = group.files[0].path !== group.path;
  return literal(group.path + (directory ? '/' : '')) + (directory ? '（' + group.files.length + ' 个文件）' : '');
}

function state(group) {
  if (!group) return '本次未检出';
  const status = group.status === 'partial' ? '包内文件状态不一' : statuses[group.status];
  const disabled = group.files.every(i => i.enabled === false);
  if (disabled) return group.status === 'locked' ? '实机已禁用，实例仍锁定' : '实机已禁用';
  return status ?? '未对照';
}

function platformInfo(entry) {
  const data = [];
  for (const [platform, match] of Object.entries(entry?.platforms ?? {})) {
    const name = platforms[platform];
    if (match.status !== 'exact') {
      const label = { error: '查询失败', 'no-match': '无匹配', unverified: '证据不足', 'not-queried': '未查询' };
      if (match.status !== 'not-queried') data.push(name + ' ' + label[match.status]);
      continue;
    }
    const { projectId, fileId, versionId } = match.release;
    const mismatch = Object.values(match.compatibility ?? {}).includes('mismatch');
    data.push(name + ' ' + literal(projectId + '/' + (versionId ?? fileId)) + (mismatch ? '（与实例不兼容）' : ''));
  }
  for (const previous of entry?.comparison.lockMatches ?? []) {
    if (previous.matchedBy === 'project-id' && previous.fileName) data.push('实例文件 ' + literal(previous.fileName));
  }
  return data.join('、');
}

function mappingDetails(entry) {
  return (entry?.comparison.mappings ?? []).map(m => sides[m.side] + ' ' + literal(m.projectPath) +
    (m.state === 'same' ? '（相同）' : '（不同）')).join('<br>');
}

function differenceDetails(group, full = false) {
  if (group.kind === 'mod') return platformInfo(group.entries[0]);
  if (group.path === group.files[0].path) return mappingDetails(group.entries[0]);
  const states = Map.groupBy(group.entries, e => e.comparison.status);
  const counts = [...states].map(([status, entries]) => statuses[status] + ' ' + entries.length + ' 个').join('、');
  const differences = group.entries.filter(e => !['same', 'locked'].includes(e.comparison.status));
  if (!full && differences.length > 3) return counts + '。展开下方' + intakeKinds.get(group.kind) + '清单查看路径。';
  return [counts, ...differences.map(e => mappingDetails(e) || literal(e.path) + '（未匹配）')].join('<br>');
}

function fullRow(group) {
  const { files, entries, kind } = group;
  const entry = entries[0];
  if (kind === 'mod') {
    const names = files.map(i => displayPath(i.path) + (i.enabled === false ? '（已禁用）' : ''));
    const info = [...new Set(entries.map(platformInfo).filter(Boolean))];
    const side = [...new Set(files[0].jar?.mods?.map(mod => mod.side).filter(Boolean))];
    const label = side.length === 1 ? { client: '仅客户端', server: '仅服务端', both: '未限制' }[side[0]] : '';
    return [title(group), names.join('<br>'), label || '未声明', [state(group), ...info].join('<br>')];
  }
  const details = group.path === files[0].path ? mappingDetails(entry) :
    ['partial', 'different', 'mixed'].includes(group.status) ? differenceDetails(group, true) : '';
  return [title(group), [state(group), details].filter(Boolean).join('<br>')];
}

function inventory(lines, groups) {
  if (!groups.length) return;
  lines.push('', '## 完整清单');
  if (groups.some(g => g.kind === 'mod')) {
    lines.push('', 'Mod 版本和运行端来自 JAR 声明。启用状态按文件名判断。');
  }
  const categories = Map.groupBy(groups, g => g.kind);
  for (const [kind, label] of intakeKinds) {
    const selected = categories.get(kind);
    if (!selected) continue;
    const details = [];
    const headers = kind === 'mod' ? ['Mod 声明', '实机文件', '运行端', '实例对照'] : ['游戏路径', '实例对照'];
    table(details, headers, selected.map(fullRow));
    fold(lines, label + ' · ' + selected.length, details);
  }
}

function recent(lines, changes) {
  lines.push('', '## 本轮变化');
  if (!changes.length) return lines.push('', '与上次采集相比，没有需要处理的新变化。');
  const rows = changes.map(({ action, path, group, transition, edited, previous }) => {
    const detail = [];
    if (transition?.from) detail.push(literal(transition.from) + ' → ' + literal(transition.to));
    if (transition?.before && transition.before !== path) detail.push('原文件 ' + displayPath(transition.before));
    if (transition?.removedCopies) {
      for (const removed of transition.removedCopies) detail.push('不再检出 ' + displayPath(removed));
      for (const f of group.files) detail.push((f.enabled === false ? '当前禁用 ' : '当前启用 ') + displayPath(f.path));
    } else if (group?.kind === 'mod') detail.push(...edited.map(i => displayPath(i.path)));
    if (group && group.files[0].path !== path && action === 'changed') {
      if (edited.length) detail.push('新增或修改 ' + edited.length + ' 个文件');
      if (previous?.length) detail.push('未再检出 ' + previous.length + ' 个文件');
    }
    const name = group ? title(group) : literal(path);
    const sidesChanged = group?.entries[0]?.comparison.mappings?.map(m => sides[m.side] +
      (m.state === 'same' ? '内容相同' : '内容不同')) ?? [];
    return [changeNames[action], [name, ...detail].join('<br>'),
      group?.kind === 'config' && sidesChanged.length ? sidesChanged.join('、') : state(group)];
  });
  table(lines, ['变化', '内容', '与当前实例相比'], rows);
}

function attention(lines, data, review) {
  const notes = [], secondary = [];
  const loaders = review?.target.loaders ?? {};
  const files = new Map(data.groups.filter(g => g.kind === 'mod').flatMap(g => g.files.map(i => [i.path, i])));
  for (const conflict of data.conflicts) {
    notes.push('**同 Mod ID、同版本但内容不同** · ' + literal(conflict.id + ' ' + conflict.version) +
      ' · ' + conflict.files.map(f => displayPath(f.path)).join('、'));
  }
  for (const copies of data.duplicates) {
    notes.push('**重复 JAR** · ' + copies.map(i => displayPath(i.path)).join('、') + ' 内容相同，整理依赖时只计一次。');
  }
  for (const issue of data.issues) {
    const item = files.get(issue.path);
    const label = displayPath(issue.path) + ' · ' + issueText(issue.reason);
    if (item?.jar?.mods.some(m => Object.hasOwn(loaders, m.loader))) {
      secondary.push('- ' + label + '。已读到当前加载器的声明。');
    } else notes.push((item ? '**核对 Mod 声明** · ' : '') + label);
  }
  for (const group of data.groups) {
    if (group.kind === 'config') {
      const hint = personalConfigHint(group.path);
      if (hint) notes.push('**核对分发范围** · ' + literal(group.path) + ' · ' + hint);
    }
    if (group.kind !== 'mod') continue;
    const entry = group.entries[0];
    const matches = Object.values(entry?.platforms ?? {});
    if (matches.some(m => Object.values(m.compatibility ?? {}).includes('mismatch'))) {
      notes.push('**发布文件不兼容** · ' + title(group) + ' · ' + platformInfo(entry));
    }
    if (group.files.every(f => f.enabled === false) && group.status === 'locked') {
      notes.push('**实机已禁用，实例仍锁定** · ' + title(group));
    }
  }
  if (notes.length || secondary.length) lines.push('', '## 需要关注');
  if (notes.length) lines.push('', ...notes.map(n => '- ' + n));
  fold(lines, '其他加载器或附加声明的读取提示 · ' + secondary.length, secondary);
}

function compareTarget(lines, data, review, compared) {
  if (!review) return lines.push('', '尚未选择实例。运行 `pnpm review --target <id>` 对照本次采集。');
  if (review.error) return lines.push('', '无法对照实例 ' + literal(review.target.id) + '。' + issueText(review.error));
  const differences = [];
  const recent = new Set(data.changes.map(row => row.group));
  const missing = review.missingLocked ?? [];
  const scope = { SERVER: '仅服务端', CLIENT: '仅客户端', BOTH: '两端' };
  for (const p of missing) {
    differences.push([projectTypes[p.type] + ' ' + literal(p.name), '实例已锁定但本次实机未检出',
      (scope[p.side] ?? '侧别待查') + ' · ' + p.files.map(literal).join('、')]);
  }
  for (const item of data.missing) {
    differences.push([literal(item.path), '已托管配置，实机未检出',
      item.mappings.map(m => sides[m.side] + ' ' + literal(m.projectPath)).join('<br>')]);
  }
  for (const g of data.groups) {
    if (!['different', 'mixed', 'possible-replacement', 'partial'].includes(g.status)) continue;
    if (compared && recent.has(g)) continue;
    differences.push([title(g), state(g), differenceDetails(g)]);
  }
  const totals = comparisonCounts(data.summary);
  if (differences.length || totals.length) {
    lines.push('', '## 与当前实例相比');
    if (totals.length) lines.push('', totals.join(' · ') +
      (data.summary.comparison.unmapped ? '。未匹配表示实例中没有对应的文件或锁定记录。' : ''));
  }
  if (differences.length) {
    const body = [];
    table(body, ['项目', '差异', '实例文件与分发范围'], differences);
    if (compared || differences.length > 10) fold(lines, '实例中需要核对的项目 · ' + differences.length, body);
    else lines.push(...body);
    if (missing.length || data.missing.length) lines.push('', '实机未检出时先保留实例里的文件。实机可能缺少服务端内容或使用了其他版本。');
  }
  if (data.summary.unresolved && review.offline) {
    lines.push('', '本次未联网。需要核对 Mod 来源时，运行 ' + literal('pnpm review --target ' + review.target.id) + '。',
      '联网报告会写入 ' + literal('.intake/current/targets/' + review.target.id + '/report.md') + '。');
  }
}

function localTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return literal(value);
  return date.toLocaleString('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', timeZoneName: 'shortOffset' });
}

export function renderIntakeReport(manifest, review) {
  const data = analyze(manifest, review);
  const target = review?.target;
  const title = review?.reviewedAt ? '实例对照报告' : '实机采集报告';
  const lines = ['# ' + title + (target ? ' · ' + literal(target.id) : '')];
  const facts = [];
  if (target?.mcVersions) facts.push('Minecraft ' + target.mcVersions.map(literal).join('、'));
  for (const [name, version] of Object.entries(target?.loaders ?? {})) facts.push(literal(name + ' ' + version));
  if (manifest.world !== undefined) facts.push('存档 ' + literal(manifest.world));
  facts.push('采集于 ' + localTime(manifest.scannedAt));
  if (review?.reviewedAt) facts.push('对照于 ' + localTime(review.reviewedAt));
  if (review && !review.error) facts.push(review.offline ? '离线对照' : '联网对照');
  lines.push('', facts.join(' · '));
  const comparison = manifest.previousComparison?.status ?? 'first';
  if (manifest.target && target && manifest.target.id !== target.id) {
    lines.push('', '这批实机文件采集于 ' + literal(manifest.target.id) + '，本轮变化沿用它的采集历史。');
  }
  if (comparison !== 'compared') {
    const reason = { first: '首次采集', 'source-changed': '已更换实机目录', 'world-changed': '存档采集范围已变化' };
    lines.push('', '**' + reason[comparison] + '**，本次记录实机现状，暂无可比较的上次记录。');
  }
  const counts = inventoryCounts(data.summary);
  if (counts.length) lines.push('', counts.join(' · '));
  if (!counts.length && !data.missing.length) lines.push('', '本次没有可列出的项目。');
  if (comparison === 'compared') recent(lines, data.changes);
  attention(lines, data, review);
  compareTarget(lines, data, review, comparison === 'compared');
  inventory(lines, data.groups);
  return lines.join('\n') + '\n';
}

export function comparisonCounts(summary) {
  return Object.entries({ ...statuses, partial: '包内状态不一' })
    .filter(([key]) => summary.comparison[key]).map(([key, label]) => label + ' ' + summary.comparison[key] + ' 项');
}

export function inventoryCounts(summary) {
  const labels = [];
  for (const [key, name] of intakeKinds) {
    if (key === 'mod') {
      if (summary.activeMods) labels.push('启用 Mod ' + summary.activeMods + '（按内容去重）');
      if (summary.disabled) labels.push('已禁用 ' + summary.disabled);
    } else if (summary.counts[key]) labels.push(name + ' ' + summary.counts[key]);
  }
  return labels;
}
