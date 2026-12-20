import path from 'node:path';
import { changeNames, comparisonCounts, inventoryCounts } from './intake-report.mjs';
import { reviewDirectory } from './review-records.mjs';
import { field, isCI, terminal } from './terminal.mjs';

export async function withStageLog(action, write = console.log) {
  const start = Date.now();
  const style = terminal();
  let stage;
  const report = () => {
    const seconds = Math.floor((Date.now() - start) / 1000);
    if (stage) write(style.progress(field(stage) + (seconds ? '  ·  已用时 ' + seconds + ' 秒' : '')));
  };
  const timer = process.stdout.isTTY && !isCI() ? setInterval(report, 15000) : undefined;
  try {
    return await action(text => { stage = text; report(); });
  } finally {
    clearInterval(timer);
  }
}

const sides = { common: '公共', client: '客户端', server: '服务端' };
const actions = { add: '新增', update: '更新', remove: '移除' };
const platforms = { modrinth: 'Modrinth', curseforge: 'CurseForge' };
const matchLabels = {
  exact: '精确命中', 'no-match': '无匹配', unverified: '证据不足', error: '查询失败', 'not-queried': '未查询',
};

function countBy(items, key) {
  const counts = new Map();
  for (const item of items) {
    const value = key(item);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

function heading(command, write, target) {
  const style = terminal();
  write(style.heading('PACKSMITH / ' + command));
  if (target) write('实例：' + field(target.id) + '  ' + field(target.path));
  return style;
}

export function printBootstrap(tool, write = console.log) {
  const style = heading('BOOTSTRAP', write);
  write(style.ok('Pakku ' + field(tool.version) + ' 的 SHA-256 校验通过。'));
  write('缓存：' + field(tool.jar));
}

export function printTargets(workspace, write = console.log) {
  heading('TARGETS', write);
  for (const target of workspace.targets) {
    let selection = '';
    if (workspace.defaultTarget === target.id) selection = '  （已配置默认实例）';
    else if (workspace.targets.length === 1) selection = '  （唯一实例，自动选中）';
    write(field(target.id) + selection);
    write('  实例目录：' + field(target.path));
    write('  产物：' + target.artifacts.map(field).join(', '));
  }
  if (workspace.targets.length > 1 && !workspace.defaultTarget) write('运行目标命令时，请用 --target <id> 选择。');
}

export function printIntake(manifest, write = console.log) {
  const style = heading('INTAKE', write);
  const { summary } = manifest;
  write('实机：' + field(manifest.source));
  if (manifest.world !== undefined) write('存档：' + field(manifest.world));
  const previous = manifest.previousComparison;
  if (previous?.status === 'compared') {
    const changes = Object.entries(summary.delta).map(([key, count]) => changeNames[key] + ' ' + count);
    write('本轮变化  ' + (changes.join(' · ') || '没有需要处理的新变化'));
  } else if (previous) {
    const reasons = { first: '首次采集', 'source-changed': '实机目录已更换', 'world-changed': '存档范围已变化' };
    write(reasons[previous.status] + '，没有可比较的上次采集。');
  }
  const categories = inventoryCounts(summary);
  if (categories.length) write(categories.join(' · '));
  if (manifest.comparisonError) write(style.warn(field(manifest.comparisonError)));
  else if (manifest.target && manifest.summary) printComparison(manifest.target, manifest.summary, write);
  if (summary.duplicates) write(style.warn('重复 JAR  ' + summary.duplicates + ' 份'));
  if (summary.issues) write(style.warn('采集记录了 ' + summary.issues + ' 条提示，详情见报告。'));
  write('报告：.intake/current/report.md');
  write(style.ok('采集完成。'));
}

function printComparison(target, summary, write) {
  const counts = summary.comparison ? comparisonCounts(summary) : [];
  if (counts.length) write('与实例 ' + field(target.id) + ' 相比  ' + counts.join(' · '));
  if (summary.missingLocked) write('实例已锁定但实机未检出：' + summary.missingLocked + ' 个项目');
  if (summary.missingConfigs) write('实机未检出已托管配置  ' + summary.missingConfigs + ' 份');
}

export function printReview(target, review, write = console.log, { compact = false } = {}) {
  const style = compact ? terminal() : heading('REVIEW', write, target);
  const mods = review.items.filter(item => item.kind === 'mod');
  const locked = mods.filter(item => item.comparison.status === 'locked');
  const platformRows = mods.filter(item => item.platforms || item.comparison.status !== 'locked');
  const mode = review.offline ? '离线' : '联网';
  const dir = review.summary ? reviewDirectory(target) : '.intake/current';
  if (compact) write(style.ok(mode + '审查  ·  ' + field(target.id) + '  ·  ' + dir + (review.summary ? '/report.md' : '/review.json')));
  else write('模式：' + mode);
  if (review.summary?.counts) {
    const categories = inventoryCounts(review.summary);
    if (categories.length) write(categories.join(' · '));
    printComparison(target, review.summary, write);
  }
  if (mods.length || !compact) write('JAR 路径：' + mods.length + ' 条  ·  实例已锁定：' + locked.length + ' 条');
  if (!compact) write('已锁定并跳过平台查询：' + (mods.length - platformRows.length) + ' 条');
  for (const [platform, name] of Object.entries(platforms)) {
    if (compact && !platformRows.length) break;
    const matches = platformRows.map(item => item.platforms?.[platform] ?? { status: 'not-queried' });
    const counts = countBy(matches, match => match.status);
    if (!compact) write(name + '（按 JAR 路径）');
    const totals = Object.entries(matchLabels).filter(([key]) => !compact || counts.has(key))
      .map(([key, label]) => label + ' ' + (counts.get(key) ?? 0));
    const separator = process.stdout.columns < 72 ? '\n  ' : '  ';
    write((compact ? name + '  ' : '  ') + totals.join(separator));
    const reasons = new Set();
    for (const { status, reason } of matches) {
      if (reason) reasons.add(matchLabels[status] + '：' + field(reason));
    }
    for (const reason of reasons) write('  ' + reason);
  }
  const conflicts = '同 Mod ID、同版本但内容不同的冲突：' + review.conflicts.length + ' 组';
  if (review.conflicts.length) write(style.warn(conflicts));
  else if (!compact) write(conflicts);
  if (review.issues?.length) write(style.warn('另有 ' + review.issues.length + ' 条审查问题，详情见报告。'));
  if (compact) return;
  if (review.summary) write('报告：' + dir + '/report.md');
  write('审查记录：' + dir + '/review.json');
  write(style.ok('审查完成。'));
}

function describeRelease(endpoint) {
  if (!endpoint) return '无';
  const files = endpoint.files.map(file => field(file.platform) + '/' + field(file.fileId) + ' (' + field(file.fileName) + ')');
  const source = endpoint.lockSide ? '（pakku.json 覆盖锁内 ' + field(endpoint.lockSide) + '）' : '';
  return (endpoint.type === 'DATA_PACK' ? '数据包  ' : '') + field(endpoint.side) + source + ' ' + files.join('、');
}

const fileAction = change => change.before === null ? '新增' : change.after === null ? '移除' : '修改';

export function dependencyReviewText(review) {
  const { source, projectId, name, loaders, expected, actual, modId, range } = review;
  if (review.kind === 'skip-loader') {
    return field(source.modId + ' 跳过 ' + (name ?? projectId) + ' (' + projectId + ')，仅支持 ' +
      loaders.join('/') + '，Fabric 的必需依赖已核实。');
  }
  return field(source.modId + ' → ' + modId + '  ·  Modrinth 指定 ' + expected.version + ' (' + expected.versionId +
    ')，候选锁为 ' + actual.version + ' (' + actual.versionId + ')，fabric.mod.json 允许 ' + [range].flat().join(' 或 '));
}

export function printDependencyChanges(deps, write = console.log) {
  write('依赖变更：' + deps.length);
  if (deps.length) {
    const counts = countBy(deps, change => change.kind);
    write('  ' + Object.entries(actions).map(([kind, action]) => action + ' ' + (counts.get(kind) ?? 0)).join('  '));
  }
  for (const change of deps) {
    const label = change.sideSync?.only ? '同步侧别' : actions[change.kind] + (change.direct ? '直接依赖' : '连带依赖');
    write('  ' + label + '  ' + field(change.name));
    if (change.sideSync) {
      const { from, to, rules } = change.sideSync;
      write('    ' + field(from ?? '未指定') + ' → ' + field(to) + '  ·  pakku.json  ' + rules.map(field).join('、'));
      if (change.sideSync.only) continue;
    }
    write('    原文件：' + describeRelease(change.before));
    write('    新文件：' + describeRelease(change.after));
  }
}

function selectionLabel(plan) {
  if (plan.selection === 'configs') return '所选配置位置';
  return plan.selection === 'dependencies' ? '所选依赖' : '所选功能';
}

export function approvalFacts(target, preview) {
  const { changes, dependencies, features } = preview.plan;
  const files = countBy(changes, fileAction);
  const deps = dependencies.changes;
  const direct = deps.filter(change => change.direct).length;
  return [
    ['实例', field(target.id)],
    ['写入目录', field(target.path)],
    ['预览编号', field(preview.id)],
    [selectionLabel(preview.plan), features.length + ' 项'],
    ['文件变更', ['新增', '修改', '移除'].map(action => action + ' ' + (files.get(action) ?? 0)).join(' · ')],
    ['依赖变更', '直接 ' + direct + ' · 连带 ' + (deps.length - direct)],
  ];
}

export function printSelection(target, result, preparing, write = console.log, preparedId = result.id) {
  const style = heading(preparing ? 'PREVIEW' : 'APPLY', write, target);
  const { features, changes, dependencies } = result.plan;
  const configs = result.plan.selection === 'configs';
  const selection = configs ? '所选配置' : selectionLabel(result.plan);
  write(selectionLabel(result.plan) + '：' + features.length);
  for (const feature of features) {
    write('  ' + field(feature.title) + (configs ? '' : ' [' + field(feature.id) + ']'));
    if (feature.description) write('    ' + field(feature.description));
    for (const note of feature.evidence ?? []) write('    依据  ' + field(note));
    for (const option of feature.alternatives ?? []) write('    备选（未执行）  ' + field(option));
  }
  if (preparedId) write('预览编号：' + field(preparedId));
  const fileSides = new Map(features.flatMap(feature => feature.operations.filter(op => op.type === 'file')
    .map(op => [op.destination, configs ? feature.sides.map(side => sides[side]).join('、') : sides[op.side]])));
  write('文件变更：' + changes.length);
  for (const change of changes) {
    const action = fileAction(change);
    const side = fileSides.get(change.path) ?? '工程元数据';
    write('  ' + action + '  ' + side + '  ' + field(target.path + '/' + change.path));
  }
  printDependencyChanges(dependencies.changes, write);
  if (preparing) {
    write('差异：' + field(path.join(result.directory, 'changes.diff')));
    write(style.ok(changes.length ? '预览已生成。请核对差异再写入。' : selection + '已与实例一致。'));
  } else if (!changes.length) {
    write(style.ok('已复核，' + selection + '已与实例一致，无需写入和构建。'));
  } else {
    write(style.ok(result.alreadyApplied ? '实例已含批准的改动，本次重新检查与构建通过。' : '已写入，检查与构建通过。'));
    write('产物：' + field(result.out));
  }
}

export function printCheck(target, info, write = console.log) {
  const style = heading('CHECK', write, target);
  write('Minecraft：' + info.lock.mc_versions.map(field).join(', '));
  const loaders = Object.entries(info.lock.loaders).map(([name, version]) => field(name) + ' ' + field(version));
  write('Loader：' + (loaders.join(', ') || '未声明'));
  write('覆盖映射：' + info.mapping.length + ' 条');
  const counts = countBy(info.mapping, row => row.side);
  for (const [side, label] of Object.entries(sides)) write('  ' + label + '  ' + (counts.get(side) ?? 0));
  write(style.ok('目标配置、锁文件和覆盖映射检查通过，Pakku 已读取工程。'));
}

export function printBuild(target, { out, report }, write = console.log) {
  const style = heading('BUILD', write, target);
  write('包版本：' + field(report.version));
  write(style.ok('实例检查、Pakku 导出、归档与覆盖资源校验通过。'));
  for (const file of report.artifacts) {
    write(field(file.name));
    write('  ' + field(file.kind) + '  ·  ' + file.size + ' 字节');
  }
  if (report.artifacts.some(file => file.kind === 'modrinth')) write('MRPACK 内的 Minecraft 和 Loader 已与锁文件核对。');
  write('报告：' + field(path.join(out, 'build-report.json')));
  write('校验清单：' + field(path.join(out, 'SHA256SUMS')));
  write(field(target.id) + ' 已构建 ' + report.artifacts.length + ' 份产物，输出目录 ' + field(out));
}
