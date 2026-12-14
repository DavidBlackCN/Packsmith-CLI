export const intakeKinds = new Map([
  ['mod', 'Mod JAR'], ['config', '配置'], ['kubejs', 'KubeJS'], ['script', 'CraftTweaker'],
  ['datapack', '数据包'], ['resourcepack', '资源包'], ['shaderpack', '光影'],
]);

const statusLabels = new Map([
  ['possible-replacement', '同项目的其他版本'], ['different', '内容变化'], ['mixed', '侧别之间有差异'],
  ['unmapped', '新增候选'], ['same', '内容相同'], ['locked', '已锁定'],
]);
const sides = { common: '公共', client: '客户端', server: '服务端' };
const platforms = { modrinth: 'Modrinth', curseforge: 'CurseForge' };
const projectTypes = { MOD: 'Mod', RESOURCE_PACK: '资源包', SHADER: '光影' };

// A project-ID match already appears as a possible replacement. Do not count it again as missing.
export function missingLockedProjects(lock, items) {
  const matched = new Set(items.flatMap(item => item.comparison.lockMatches ?? []).map(match => match.pakkuId));
  return (lock.projects ?? []).filter(p => Object.hasOwn(projectTypes, p.type) && !matched.has(p.pakku_id))
    .map(p => ({
      pakkuId: p.pakku_id, name: Object.values(p.name ?? p.slug ?? {})[0] ?? p.pakku_id,
      type: p.type, side: p.side ?? 'BOTH', files: (p.files ?? []).map(f => f.file_name),
    }));
}

// Only compare paths within the same scan scope. A missed path is not a deletion instruction.
export function compareScans(manifest, previous) {
  if (!previous) return { status: 'first' };
  if (previous.source !== manifest.source) return { status: 'source-changed' };
  if (previous.world !== manifest.world) return { status: 'world-changed' };
  const prior = new Map(previous.items.map(item => [item.path, item.sha256]));
  const added = [], changed = [];
  let unchanged = 0;
  for (const item of manifest.items) {
    if (!prior.has(item.path)) added.push(item.path);
    else if (prior.get(item.path) !== item.sha256) changed.push(item.path);
    else unchanged++;
    prior.delete(item.path);
  }
  return { status: 'compared', scanId: previous.scanId, added, changed, removed: [...prior.keys()], unchanged };
}

// Treat untrusted filenames, JAR declarations and platform labels as a single Markdown code span.
function literal(value) {
  const raw = String(value);
  const text = (raw.length > 240 ? raw.slice(0, 239) + '…' : raw).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  const runs = text.match(/`+/g) ?? [];
  const fence = '`'.repeat(1 + runs.reduce((n, run) => Math.max(n, run.length), 0));
  return fence + ' ' + text + ' ' + fence;
}

// Mod IDs and display names are declarations, not project identifiers. One JAR may declare many mods.
function groupKey(item, evidence) {
  if (item.kind === 'mod') {
    const locked = evidence?.comparison?.lockMatches?.[0]?.pakkuId;
    if (locked) return 'locked/' + locked;
    for (const [platform, result] of Object.entries(evidence?.platforms ?? {})) {
      if (result.status === 'exact') return platform + '/' + result.release.projectId;
    }
    return 'jar/' + item.sha256;
  }
  return item.path.match(/^(?:saves\/[^/]+\/)?(?:resourcepacks|shaderpacks|datapacks)\/[^/]+/)?.[0];
}

function analyze(manifest, review) {
  const evidence = new Map(review?.items?.map(entry => [entry.path, entry]));
  const projects = new Set(), unresolved = new Map();
  const disabled = [], duplicates = [];
  const statuses = Object.fromEntries([...statusLabels.keys()].map(key => [key, 0]));
  for (const item of manifest.items) {
    const entry = evidence.get(item.path);
    const key = groupKey(item, entry);
    if (key) projects.add(key);
    const state = entry?.comparison?.status;
    if (Object.hasOwn(statuses, state)) statuses[state]++;
    if (item.duplicateOf) duplicates.push(item);
    if (item.enabled === false) disabled.push(item);
    else if (item.kind === 'mod' && !['locked', 'same'].includes(state) &&
      !Object.values(entry?.platforms ?? {}).some(match => match.status === 'exact')) {
      if (!unresolved.has(item.sha256)) unresolved.set(item.sha256, item);
    }
  }
  const conflicts = review?.conflicts ?? [];
  const issues = [...(manifest.issues ?? []), ...(review?.issues ?? [])];
  const summary = { projects: projects.size, duplicates: duplicates.length, disabled: disabled.length,
    unresolved: unresolved.size, conflicts: conflicts.length, issues: issues.length,
    missingLocked: review?.missingLocked?.length ?? 0, statuses };
  return { summary, evidence, disabled, duplicates, unresolved: [...unresolved.values()], conflicts, issues };
}

export function summarizeIntake(manifest, review) {
  return analyze(manifest, review).summary;
}

function examples(lines, label, rows, describe, limit = 5, unit = '项') {
  if (!rows.length) return;
  lines.push('', '**' + label + ' · ' + rows.length + ' ' + unit + '**', '');
  for (const item of rows.slice(0, limit)) lines.push('- ' + describe(item));
  if (rows.length > limit) lines.push('- 另有 ' + (rows.length - limit) + ' ' + unit + '，详见结构化记录。');
}

function declarations(item) {
  const mods = item.jar?.mods ?? [];
  const labels = mods.slice(0, 4).map(mod =>
    literal([mod.name !== mod.id && mod.name, mod.id, mod.version].filter(Boolean).join(' ')));
  return labels.length ? ' · ' + labels.join('、') + (mods.length > 4 ? ' 等 ' + mods.length + ' 项声明' : '') : '';
}

function priority(lines, data) {
  const { conflicts, duplicates, disabled, unresolved, issues, evidence } = data;
  lines.push('', '## 优先核对');
  if (!conflicts.length && !duplicates.length && !disabled.length && !unresolved.length && !issues.length) {
    lines.push('', '没有需要优先核对的项目。');
    return;
  }
  examples(lines, '同 Mod ID、同版本但内容不同', conflicts, group =>
    literal(group.id + ' ' + group.version) + ' · ' + group.files.slice(0, 4).map(file => literal(file.path)).join('、'));
  duplicates.sort((a, b) => Number(b.kind === 'mod') - Number(a.kind === 'mod'));
  examples(lines, '重复内容', duplicates, item => literal(item.path) + ' 与 ' + literal(item.duplicateOf) + ' 内容相同');
  examples(lines, '已禁用', disabled, item => literal(item.path) + declarations(item));
  examples(lines, 'Mod 来源待查', unresolved, item => {
    const matches = evidence.get(item.path)?.platforms ?? {};
    const results = { error: '查询失败', 'no-match': '无匹配', unverified: '证据不足', 'not-queried': '未查询' };
    const sources = Object.entries(matches).map(([p, m]) => platforms[p] + ' ' + results[m.status]);
    return literal(item.path) + declarations(item) + (sources.length ? ' · ' + sources.join('、') : '');
  });
  examples(lines, '采集与对照提示', issues, issue => literal(issue.path) + ' · ' + literal(issue.reason));
}

function history(lines, diff) {
  lines.push('', '## 与上次实机采集相比', '');
  if (diff?.status !== 'compared') {
    const reason = diff?.status === 'source-changed' ? '已更换实机目录' :
      diff?.status === 'world-changed' ? '存档采集范围已改变' : '首次采集或未保存上次清单';
    lines.push(reason + '，没有可比较的上次记录。');
    return;
  }
  lines.push('新增 ' + diff.added.length + ' · 修改 ' + diff.changed.length + ' · 本次未见 ' + diff.removed.length +
    ' · 未变化 ' + diff.unchanged + '。');
  for (const [label, paths] of [['新增', diff.added], ['修改', diff.changed], ['本次未见', diff.removed]]) {
    if (paths.length) lines.push('- ' + label + '  ' + paths.slice(0, 5).map(literal).join('、') +
      (paths.length > 5 ? ' 等 ' + paths.length + ' 份文件' : ''));
  }
}

function describeChange(entry, item) {
  const { comparison, platforms: matches } = entry;
  const parts = [literal(item.path) + declarations(item) + (item.enabled === false ? '（已禁用）' : '')];
  for (const [platform, match] of Object.entries(matches ?? {})) {
    if (match.status !== 'exact') continue;
    const { projectId, fileId, versionId } = match.release;
    const mismatch = Object.values(match.compatibility ?? {}).includes('mismatch');
    parts.push(platforms[platform] + ' ' + literal(projectId + '/' + (versionId ?? fileId)) +
      (mismatch ? '（与实例不兼容）' : ''));
  }
  for (const previous of comparison.lockMatches ?? []) {
    if (previous.matchedBy === 'project-id' && previous.fileName) parts.push('原版本 ' + literal(previous.fileName));
  }
  const mappings = comparison.mappings ?? [];
  for (const location of mappings.length ? mappings : comparison.recommendations ?? []) {
    if (!location.projectPath) continue;
    const label = location.side ? sides[location.side] : '依赖';
    const state = location.state === 'same' ? '（相同）' : location.state === 'different' ? '（不同）' : '';
    parts.push((mappings.length ? '' : '建议') + label + ' ' + literal(location.projectPath) + state);
  }
  return parts.join(' · ');
}

function targetComparison(lines, manifest, review, { evidence, summary: { statuses } }) {
  lines.push('', '## 与当前实例相比', '');
  if (!review) {
    lines.push('尚未选择实例。运行 `pnpm review --target <id>` 对照本次采集。');
    return;
  }
  const instance = literal(review.target.id);
  if (review.error) {
    lines.push('无法对照实例 ' + instance + '。' + literal(review.error));
    return;
  }
  lines.push('实例 ' + instance + ' · ' + (review.offline ? '离线' : '联网') + '对照，按本次采集的路径统计。', '',
    [...statusLabels].map(([status, label]) => label + ' ' + statuses[status]).join(' · '));
  const diff = manifest.previousComparison;
  const recent = new Set([...(diff?.added ?? []), ...(diff?.changed ?? [])]);
  for (const [status, label] of statusLabels) {
    if (!statuses[status] || status === 'locked' || status === 'same') continue;
    const items = manifest.items.filter(item => evidence.get(item.path)?.comparison.status === status);
    // Keep a large config tree from hiding a new Mod or an unpacked resource pack.
    items.sort((a, b) => Number(recent.has(b.path)) - Number(recent.has(a.path)));
    const groups = Map.groupBy(items, item => groupKey(item, evidence.get(item.path)) ?? item.path);
    const byKind = Map.groupBy(groups.values(), group => group[0].kind);
    const limit = Math.max(2, Math.floor(12 / byKind.size));
    lines.push('', '**' + label + ' · ' + groups.size + ' 组**', '');
    for (const [kind, name] of intakeKinds) {
      const projects = byKind.get(kind);
      if (!projects) continue;
      lines.push('- ' + name + ' · ' + projects.length + ' 组');
      for (const group of projects.slice(0, limit)) {
        const first = group[0];
        const count = group.length > 1 ? '共 ' + group.length + ' 份文件，例如 ' : '';
        lines.push('  - ' + count + describeChange(evidence.get(first.path), first));
      }
      if (projects.length > limit) lines.push('  - 另有 ' + (projects.length - limit) + ' 组，详见结构化记录。');
    }
  }
  if (review.missingLocked?.length) {
    const scope = { SERVER: '仅服务端', CLIENT: '仅客户端', BOTH: '两端' };
    examples(lines, '实例已锁定但本次实机未检出', review.missingLocked, project =>
      projectTypes[project.type] + ' ' + literal(project.name) + ' · ' + (scope[project.side] ?? '侧别待查') +
      (project.files.length ? ' · ' + project.files.map(literal).join('、') : ''), 12);
    lines.push('', '实机可能未安装服务端内容，也可能使用了其他版本。请核对用途后再决定是否移除。');
  }
}

export function renderIntakeReport(manifest, review) {
  const data = analyze(manifest, review);
  const { items, world, scannedAt, stats, previousComparison } = manifest;
  const counts = Map.groupBy(items, item => item.kind);
  const lines = ['# 实机采集报告' + (review ? ' · ' + literal(review.target.id) : ''), '',
    literal(scannedAt) + ' · ' + items.length + ' 条路径 · ' + data.summary.projects + ' 个 Mod 或资源项目' +
      (world === undefined ? '' : ' · 存档 ' + literal(world)), '',
    [...intakeKinds].filter(([kind]) => counts.has(kind)).map(([kind, label]) =>
      label + ' ' + counts.get(kind).length).join(' · ') || '没有采集到候选文件。'];
  priority(lines, data);
  if (data.summary.unresolved && review?.offline) {
    lines.push('', '运行 ' + literal('pnpm review --target ' + review.target.id) + ' 可联网查询 Mod 来源。');
  }
  history(lines, previousComparison);
  targetComparison(lines, manifest, review, data);
  lines.push('', '## 结构化记录', '',
    '完整路径、哈希、声明和上次采集差异见 `.intake/current/manifest.json`。');
  if (review?.reviewedAt) lines.push('实例映射、平台文件和冲突见同目录的 `review.json`。');
  if (stats) lines.push('', '读取 ' + Number(stats.bytesRead) + ' 字节 · ' + Number(stats.snapshots) +
    ' 份文本快照 · ' + Number(stats.elapsedMs) + ' ms');
  return lines.join('\n') + '\n';
}
