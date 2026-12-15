import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { directoryDiff, prepareConfigSelection } from './lib/apply.mjs';
import { inspectTarget } from './lib/check.mjs';
import { configInventory, missingConfigs, personalConfigHint } from './lib/intake-configs.mjs';
import { maxTextSize } from './lib/intake-scan.mjs';
import { sha256 } from './lib/pakku.mjs';
import { isConfigTextPath, readReviewText } from './lib/review-text.mjs';
import { readReviewEvidence } from './lib/review.mjs';
import { field, multiline } from './lib/terminal.mjs';
import { safePath } from './lib/workspace.mjs';

const sides = { common: '公共', client: '客户端', server: '服务端' };
const folders = { common: 'overrides', client: 'client-overrides', server: 'server-overrides' };
const states = { mixed: '各侧内容不同', same: '相同', different: '有改动', unmapped: '新增' };

function destinations(text) {
  const rows = new Map();
  for (const { projectPath, side, text: before } of text.mappings) {
    const row = rows.get(projectPath) ?? { projectPath, sides: [], before };
    row.sides.push(side);
    rows.set(projectPath, row);
  }
  return [...rows.values()];
}

// Compare only the two verified texts. The complete 实例 is staged once, after selection.
async function configDiff(destination, before, after) {
  const temp = await fs.mkdtempDisposable(path.join(await fs.realpath(os.tmpdir()), 'packsmith-config-diff-'));
  try {
    for (const [folder, text] of [['before', before], ['after', after]]) {
      const dir = path.join(temp.path, folder);
      await fs.mkdir(dir);
      const file = await safePath(dir, destination);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text);
    }
    return await directoryDiff(temp.path);
  } finally {
    await temp.remove();
  }
}

function fileSummary(item) {
  const { mappings, status } = item.comparison;
  const labels = mappings.map(({ side, state }) => sides[side] + ' ' + (states[state] ?? state));
  return field(path.posix.basename(item.path)) + '  ·  ' + (labels.join('、') || states[status] || field(status));
}

function locationDetails({ path: name, mappings }) {
  return { detail: field(name), meta: mappings.map(row => sides[row.side] + '  ' + field(row.projectPath)) };
}

export async function listUnscannedConfigs(root, target, ui) {
  const items = missingConfigs(await inspectTarget(root, target), target, []);
  const notice = '请先从实机采集，再核对差异或导入配置。';
  if (!items.length) return ui.write('当前实例尚未托管配置。' + notice);
  await ui.choose('已托管配置', items.map(item => field(item.path)), {
    section: 'CONFIG LIST', context: '实例 ' + field(target.id), notice, descriptions: items.map(locationDetails),
  });
}

function canPreview(item, sizes) {
  return isConfigTextPath(item.path) && sizes.get(item.path) <= maxTextSize;
}

async function managedConfigs(root, target, ui, evidence, selected, { managed, missing }, sizes) {
  if (!managed.length && !missing.length) {
    ui.write('当前实例尚未托管配置，可选择「导入配置」。');
    return;
  }
  const configs = [...managed].sort((a, b) => (a.comparison.status === 'same') - (b.comparison.status === 'same'));
  for (;;) {
    const choices = configs.map(fileSummary);
    const descriptions = configs.map(item => ({ detail: '实机  ' + field(item.path),
      meta: [
        ...item.comparison.mappings.map(row => sides[row.side] + '  ' + states[row.state] + '  ' + field(row.projectPath)),
        ...(!canPreview(item, sizes) ? ['仅支持 256 KiB 以内的文本配置，此处只显示路径。'] : []),
        ...[...selected.values()].filter(pick => pick.path === item.path).map(pick => '已选  ' + field(target.path + '/' + pick.destination)),
      ] }));
    for (const item of missing) {
      choices.push(field(item.path) + '  ·  实机未检出');
      descriptions.push(locationDetails(item));
    }
    if (selected.size) {
      choices.unshift('预览已选的 ' + selected.size + ' 个配置位置');
      descriptions.unshift({ detail: '生成本次完整差异，核对后再决定是否写入。' });
    }
    const cursor = await ui.choose('查看配置差异', choices, { section: 'CONFIG DIFF', descriptions,
      context: '实例 ' + field(target.id) + ' · 已选 ' + selected.size + ' 个位置' });
    if (cursor === null) return;
    if (selected.size && cursor === 0) return true;
    const item = configs[cursor - (selected.size ? 1 : 0)];
    if (!item) { ui.write('实机未检出此配置，保留实例里的文件。'); continue; }
    if (!canPreview(item, sizes)) { ui.write('仅支持 256 KiB 以内的文本配置。'); continue; }
    let text;
    try { text = await readReviewText(root, target, item.path, evidence); }
    catch (error) { (ui.error ?? ui.write)(field(error.message)); continue; }
    const routes = destinations(text);
    const sideLabel = row => row.sides.map(side => sides[side]).join('、');
    do {
      const index = routes.length === 1 ? 0 : await ui.choose('选择要对照的分发位置', routes.map(row =>
        sideLabel(row) + '  ·  ' + (row.before === text.instance.text ? '相同' : '有改动')), {
        section: 'CONFIG DESTINATION', context: target.id + '  ·  ' + field(item.path),
        descriptions: routes.map(row => ({ detail: row.projectPath, meta: ['实机  ' + field(item.path)] })),
      });
      if (index === null) break;
      const route = routes[index];
      const destination = route.projectPath.slice(target.path.length + 1);
      const diff = await configDiff(destination, route.before, text.instance.text);
      if (!diff) { ui.write(field(route.projectPath) + ' 与实机内容相同。'); break; }
      const textDiff = multiline(diff).replace(/\n$/, '');
      if (ui.writeDiff) {
        // This comparison has exactly one file. The confirmation lists both real paths.
        const hunk = textDiff.search(/^@@ /m);
        ui.writeDiff('\n  ' + sideLabel(route) + '  ·  ' + field(item.path) +
          '\n' + textDiff.slice(Math.max(0, hunk)) + '\n');
      } else ui.write(textDiff);
      const previous = selected.get(destination);
      const remove = previous?.path === item.path;
      const facts = [['实机文件', item.path], ['分发侧别', sideLabel(route)], ['写入位置', route.projectPath]];
      if (previous && !remove) facts.push(['将替换已选来源', previous.path]);
      const keep = await ui.confirm(remove ? '从本次选择中移除这份配置？' : '将这份实机配置整文件加入本次选择？', {
        section: 'CONFIG SELECTION', facts,
        warning: remove ? undefined : personalConfigHint(item.path) ?? '若只需要部分改动，请在功能提案中合并所需内容。',
      });
      if (!keep) continue;
      if (remove) selected.delete(destination);
      else selected.set(destination, { path: item.path, destination, side: route.sides[0] });
      break;
    } while (routes.length > 1);
  }
}

function importChoice(target, item, side) {
  // A shared source declared for two sides would bypass a single-side selection.
  const rules = item.comparison.recommendations.filter(r => r.projectPath === target.path + '/' + item.path);
  const destination = rules.length === 1 && rules[0].side === side ? item.path :
    '.pakku/' + folders[side] + '/' + item.path;
  return { path: item.path, destination, side };
}

async function importConfigs(root, target, ui, evidence, selected, items, sizes, recent) {
  const history = evidence.manifest.previousComparison;
  if (recent && history?.status !== 'compared') {
    const reasons = { 'source-changed': '实机目录已更换', 'world-changed': '存档范围已更换' };
    ui.write((reasons[history?.status] ?? '首次采集或缺少上次记录') + '，无法比较近期变化。可用「导入配置」浏览本次采集。');
    return;
  }
  const configs = items.filter(item => canPreview(item, sizes));
  if (configs.length !== items.length) ui.write('仅列出 256 KiB 以内的文本配置。');
  if (!configs.length) {
    ui.write(recent ? '近期没有新增或变化的未托管文本配置。' : '本次采集没有可导入的未托管文本配置。');
    return;
  }
  const added = new Set(history?.added);
  const changed = new Set(history?.changed);
  const names = new Set(configs.map(i => i.path));
  const previous = [...selected.values()].filter(pick => names.has(pick.path));
  const checked = new Set(previous.map(pick => pick.path));
  let indices = configs.flatMap((item, i) => checked.has(item.path) ? [i] : []);
  const descriptions = configs.map(item => ({
    detail: added.has(item.path) ? '本轮新增' : changed.has(item.path) ? '本轮内容有变化' : '未托管',
    meta: [personalConfigHint(item.path), field(item.path)].filter(Boolean),
  }));
  for (;;) {
    indices = await ui.chooseMany(recent ? '近期变化的未托管配置' : '导入配置', configs.map(item => field(item.path)), {
      section: 'CONFIG IMPORT', context: '实例 ' + target.id + '  ·  勾选要一起分发的配置',
      descriptions, initiallyChecked: indices, allowEmpty: previous.length > 0,
    });
    if (!indices) return;
    if (!indices.length) {
      for (const pick of previous) selected.delete(pick.destination);
      return;
    }
    const choices = indices.map(i => configs[i]);
    const routes = Object.keys(sides).map(side => choices.map(item => importChoice(target, item, side)));
    const index = await ui.choose('选择这批配置的分发范围', Object.values(sides), {
      section: 'CONFIG IMPORT SIDE', context: '实例 ' + target.id + '  ·  ' + choices.length + ' 份配置',
      descriptions: routes.map(picks => ({ detail: '整文件导入，下一步预览实际差异。',
        meta: picks.map(pick => field(target.path + '/' + pick.destination)) })),
    });
    if (index === null) continue;
    const personal = choices.filter(item => personalConfigHint(item.path));
    if (personal.length && !await ui.confirm('所选配置可能包含个人记录，继续预览？', {
      section: 'CONFIG PRIVACY', facts: personal.map(item => [item.path, personalConfigHint(item.path)]),
      warning: '预览会保存整份配置。请先排除不应共享的记录，或通过功能提案只保留需要的设置。',
      noLabel: '否，重新选择', yesLabel: '是，继续预览',
    })) continue;
    for (const item of choices) await readReviewText(root, target, item.path, evidence);
    for (const pick of previous) selected.delete(pick.destination);
    for (const pick of routes[index]) selected.set(pick.destination, pick);
    return true;
  }
}

export async function configPreviewFromMenu(root, target, review, ui, selected = new Map()) {
  const evidence = await readReviewEvidence(root, target);
  if (evidence.review.scanId !== review.scanId || evidence.review.reviewedAt !== review.reviewedAt) {
    throw new Error('审查已更换，请重新打开配置对照');
  }
  const { manifest } = evidence;
  const inventory = configInventory(manifest, evidence.review);
  if (!review.missingConfigs) inventory.missing = missingConfigs(await inspectTarget(root, target), target, review.items);
  const sizes = new Map(manifest.items.map(item => [item.path, item.size]));
  const origin = manifest.target?.id;
  const context = '实例 ' + field(target.id) + (origin ? '  ·  采集自 ' + field(origin) : '');
  const meta = ['实机目录  ' + field(manifest.source)];
  for (;;) {
    const actions = ['已托管配置', '导入配置', '近期变化的未托管配置'];
    const descriptions = [
      { detail: '按游戏路径对照已分发的配置，查看差异和实机未检出项。', meta },
      { detail: '按完整路径搜索实机配置，勾选文件并确认分发范围。', meta },
      { detail: '只看实机自上次采集以来新增或修改的未托管配置。', meta },
    ];
    if (selected.size) {
      actions.push('预览已选的 ' + selected.size + ' 个配置位置');
      descriptions.push({ detail: '核对合并后的差异，再决定是否写入。',
        meta: [...selected.values()].map(pick => field(target.path + '/' + pick.destination)) });
    }
    const mode = await ui.choose('配置管理', actions, { section: 'CONFIGS', context, descriptions,
      notice: origin && origin !== target.id ? '当前采集来自另一实例，请先核对实机目录。' : undefined });
    if (mode === null) return;
    if (mode === 0) {
      if (!await managedConfigs(root, target, ui, evidence, selected, inventory, sizes)) continue;
    } else if (mode === 1 || mode === 2) {
      const items = mode === 1 ? inventory.unmanaged : inventory.recent;
      if (!await importConfigs(root, target, ui, evidence, selected, items, sizes, mode === 2)) continue;
    }
    const progress = '正在为选中的 ' + selected.size + ' 个配置位置生成预览…';
    if (ui.status) ui.status('progress', progress);
    else ui.write(progress);
    return prepareConfigSelection(root, target, sha256(evidence.reviewBytes), [...selected.values()]);
  }
}
