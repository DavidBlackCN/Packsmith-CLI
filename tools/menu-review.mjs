import fs from 'node:fs/promises';
import { applyPrepared, prepareSelection, readProposalFeatures } from './lib/apply.mjs';
import { approvalFacts, printReview, printSelection, withStageLog } from './lib/command-output.mjs';
import { readCurrentReview, readManifest, reviewIntake } from './lib/review.mjs';
import { reviewDirectory } from './lib/review-records.mjs';
import { dependencyPreviewFromMenu, reviewDependencyOptions } from './menu-review-dependencies.mjs';
import { field, multiline } from './lib/terminal.mjs';
import { safePath } from './lib/workspace.mjs';
import { configPreviewFromMenu, listUnscannedConfigs } from './menu-configs.mjs';

function featureDetails(feature) {
  const meta = [];
  if (Array.isArray(feature.evidence)) for (const line of feature.evidence) meta.push('依据  ' + field(line));
  if (Array.isArray(feature.alternatives)) for (const line of feature.alternatives) meta.push('备选（未执行）  ' + field(line));
  let files = 0, dependencies = 0;
  const sides = { common: '公共', client: '客户端', server: '服务端' };
  const actions = { add: '新增', update: '更新', replace: '替换', remove: '移除' };
  for (const op of Array.isArray(feature.operations) ? feature.operations : []) {
    if (op?.type === 'file') {
      files++;
      const side = sides[op.side] ?? op.side ?? '';
      if (op.path && op.path !== op.destination) meta.push('来源  ' + field(op.path));
      if (op.destination) meta.push(field(side) + '文件  ' + field(op.destination));
    } else if (op?.type === 'dependency') {
      dependencies++;
      const action = actions[op.action] ?? op.action ?? '';
      const identity = [op.platform, op.path, op.from && '原项目 ' + op.from].filter(Boolean);
      meta.push([field(action) + '依赖', ...identity.map(field)].join('  '));
    }
  }
  meta.unshift('文件操作 ' + files + ' 项 · 依赖操作 ' + dependencies + ' 项');
  return { detail: typeof feature.description === 'string' ? field(feature.description) : '', meta };
}

async function showDiff(directory, write) {
  const file = await fs.open(await safePath(directory, 'changes.diff'), 'r');
  try {
    const { size } = await file.stat();
    const length = Math.min(size, 16 * 1024);
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await file.read(bytes, 0, length, 0);
    // Keep tabs and line breaks while displaying control bytes from instance files literally.
    const text = new TextDecoder().decode(bytes.subarray(0, bytesRead), { stream: bytesRead < size });
    if (text) write(multiline(text).replace(/\n$/, ''));
    if (bytesRead < size) write('终端只显示了差异的开头。请打开上面的 changes.diff 查看余下内容，再决定是否写入。');
  } finally {
    await file.close();
  }
}

export async function reviewFromMenu(root, target, ui, ensurePakku) {
  const status = ui.status ?? ((_, text) => ui.write(text));
  const context = '实例 ' + field(target.id);
  for (;;) {
    const manifest = await readManifest(root);
    let { review, reason, file } = await readCurrentReview(root, manifest, target);
    const choices = ['联网审查（查询 Mod 来源）', '离线审查（只用本地证据）'];
    const descriptions = ['查询候选 JAR 的平台发布记录。', '对照已采集的文件、实例和锁文件。'];
    if (review) {
      choices.unshift('使用已有审查' + (review.offline ? '（离线）' : '（联网）'));
      descriptions.unshift('读取已保存的 ' + file + '。');
    }
    const choice = await ui.choose('如何审查本次采集？', choices,
      { section: 'REVIEW MODE', context: context + ' · 采集批次 ' + field(manifest.scanId),
        notice: reason, descriptions });
    if (choice === null) return;
    const offline = choice === choices.length - 1;
    const reuse = review && choice === 0;
    if (!reuse) {
      status('progress', offline ? '正在对照本地证据…' : '正在对照实例并查询 Mod 来源…');
      review = await reviewIntake(root, target, { offline });
    }
    printReview(target, review, ui.write, { compact: true });
    if (await selectChanges(root, target, review, ui, ensurePakku, status, context)) return;
  }
}

export async function manageConfigs(root, target, ui, ensurePakku) {
  const status = ui.status ?? ((_, text) => ui.write(text));
  const file = await safePath(root, '.intake/current/manifest.json');
  const exists = await fs.stat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!exists) return listUnscannedConfigs(root, target, ui);
  const manifest = await readManifest(root);
  let { review, reason } = await readCurrentReview(root, manifest, target);
  if (!review) {
    if (reason) status('info', field(reason));
    status('progress', '正在用本次采集离线对照当前实例…');
    review = await reviewIntake(root, target, { offline: true });
  }
  const selected = new Map();
  return runPreviews(root, target, review, ui, ensurePakku, status,
    () => configPreviewFromMenu(root, target, review, ui, selected));
}

async function selectChanges(root, target, review, ui, ensurePakku, status, context) {
  const configs = new Map(), features = new Set(), dependencies = new Set();
  const rows = reviewDependencyOptions(review, target);
  const actions = [{
    label: '按功能提案选择', detail: '选择提案中的功能与依赖。',
    preview: () => featurePreview(root, target, ui, review, ensurePakku, status, context, features),
  }];
  if (review.items.some(item => item.kind === 'config') || review.missingConfigs?.length) actions.push({
    label: '按文件查看与采纳配置', detail: '打开配置管理，核对已托管配置或导入新配置。',
    preview: () => configPreviewFromMenu(root, target, review, ui, configs),
  });
  if (rows.length) actions.push({
    label: '从实机采纳依赖', detail: '有 ' + rows.length + ' 个 Mod 已核实来源且兼容，可直接勾选新增或更新。',
    preview: () => dependencyPreviewFromMenu(root, target, review, ui, ensurePakku, dependencies, rows),
  });
  do {
    const action = actions.length === 1 ? 0 : await ui.choose('如何选择本次改动？', actions.map(a => a.label), {
      section: 'REVIEW ACTION', context,
      descriptions: actions.map(a => a.detail),
    });
    if (action === null) return false;
    if (await runPreviews(root, target, review, ui, ensurePakku, status, actions[action].preview)) return true;
  } while (actions.length > 1);
  return false;
}

async function runPreviews(root, target, review, ui, ensurePakku, status, prepare) {
  for (;;) {
    const preview = await prepare();
    if (!preview) return false;
    if (preview.plan.scanId !== review.scanId) throw new Error('选择期间当前采集已更换，请重新审查。');
    printSelection(target, preview, true, ui.write);
    if (!preview.plan.changes.length) continue;
    await showDiff(preview.directory, ui.writeDiff ?? ui.write);
    if (!await ui.confirm('将这份预览写入正式实例并构建？', {
      section: 'APPLY', facts: approvalFacts(target, preview),
      warning: '确认后将复核源文件与实例，写入上述改动并构建。',
      noLabel: '否，返回', yesLabel: '是，写入并构建',
    })) continue;
    if (!await ensurePakku()) continue;
    status('progress', '正在复核并应用批准的预览，随后构建 ' + field(target.id) + '…');
    const applied = await withStageLog(onStage => applyPrepared(root, target, preview.id, onStage), ui.write);
    printSelection(target, applied, false, ui.write, preview.id);
    return true;
  }
}

async function featurePreview(root, target, ui, review, ensurePakku, status, context, selected) {
  const { features, reason: proposalReason } = await readProposalFeatures(root, review.scanId, target);
  if (!features) {
    status('warn', field(proposalReason));
    ui.write('可请 AI 助手起草提案，也可手写 ' + reviewDirectory(target) + '/proposal.json。');
    return;
  }
  const indices = await ui.chooseMany('选择要预览的功能', features.map(feature => field(feature.title) + ' [' + field(feature.id) + ']'), {
    section: 'FEATURE SELECTION', context: context + (review.offline ? ' · 离线审查' : ' · 联网审查'),
    descriptions: features.map(featureDetails),
    initiallyChecked: features.flatMap((feature, index) => selected.has(feature.id) ? [index] : []),
  });
  if (!indices?.length) return;
  const chosen = indices.map(index => features[index]);
  selected.clear();
  for (const feature of chosen) selected.add(feature.id);
  const hasDependencies = chosen.some(feature => feature.operations?.some(op => op?.type === 'dependency'));
  if (hasDependencies && !await ensurePakku()) return;
  status('progress', '正在为选中的 ' + chosen.length + ' 项功能生成预览…');
  return prepareSelection(root, target, chosen.map(feature => feature.id));
}
