import fs from 'node:fs/promises';
import path from 'node:path';
import { build } from './lib/build.mjs';
import { checkTarget } from './lib/check.mjs';
import { printBuild, printCheck } from './lib/command-output.mjs';
import { field } from './lib/terminal.mjs';
import { readJson, safePath } from './lib/workspace.mjs';
import { MenuCancelled } from './menu-ui.mjs';

// A build becomes visible only after its .pending-* directory is renamed.
async function showLatest(root, target, ui) {
  const parent = await safePath(root, 'dist/' + target.id);
  let entries;
  try {
    entries = await fs.readdir(parent, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    entries = [];
  }
  let latest;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('build-')) continue;
    const report = await safePath(parent, entry.name + '/build-report.json');
    let stat;
    try {
      stat = await fs.stat(report);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const { mtimeMs } = stat;
    if (!latest || mtimeMs > latest.mtimeMs || (mtimeMs === latest.mtimeMs && report > latest.report)) {
      latest = { report, mtimeMs };
    }
  }
  if (!latest) {
    ui.status('info', target.id + ' 还没有本地构建产物。');
    return;
  }
  const report = await readJson(latest.report);
  if (report.targetId !== target.id || !Array.isArray(report.artifacts)) {
    throw new Error('构建报告与实例不符或缺少产物列表：' + field(latest.report));
  }
  const out = path.dirname(latest.report);
  ui.status('info', target.id + ' 最近一次构建 · ' + field(report.version));
  for (const artifact of report.artifacts) {
    const file = await safePath(out, artifact.name);
    try {
      const stat = await fs.stat(file);
      if (stat.isFile()) ui.write('  ' + field(artifact.kind) + '  ' + field(file));
      else ui.status('warn', '产物路径不是文件：' + field(file));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      ui.status('warn', '产物已移走：' + field(file));
    }
  }
  ui.write('报告：' + field(latest.report));
  ui.write('校验清单：' + field(path.join(out, 'SHA256SUMS')));
}

export async function buildsFromMenu(root, workspace, current, chooseTarget, ui, ensurePakku) {
  const labels = ['检查当前实例', '构建当前实例', '查看最近构建产物'];
  const descriptions = ['校验配置、锁文件和覆盖资源', '运行检查，构建并校验整合包', '列出当前实例最近一次构建的本地文件'];
  if (workspace.targets.length > 1) {
    labels.push('检查多个实例', '构建多个实例');
    descriptions.push('勾选要检查的实例，按 a 全选', '逐个构建所选实例，分别给出结果');
  }
  for (;;) {
    const action = await ui.choose(current ? '检查与构建 · ' + current.id : '检查与构建', labels,
      { section: 'CHECK & BUILD', context: current?.path ?? path.basename(root), descriptions });
    if (action === null) return;
    const checking = action === 0 || action === 3;
    if (action < 3) {
      current = await chooseTarget();
      if (!current) continue;
      if (action === 2) return showLatest(root, current, ui);
      if (!await ensurePakku()) continue;
      return runTargets(root, [current], ui, checking, false);
    }
    let selected = [];
    for (;;) {
      selected = await ui.chooseMany('选择要' + (checking ? '检查' : '构建') + '的实例',
        workspace.targets.map(target => target.id), { section: 'SELECT TARGETS', initiallyChecked: selected,
          descriptions: workspace.targets.map(target => ({ detail: target.path, meta: ['产物  ' + target.artifacts.join('、')] })) });
      if (!selected?.length) break;
      if (!await ensurePakku()) continue;
      return runTargets(root, selected.map(index => workspace.targets[index]), ui, checking, true);
    }
  }
}

async function runTargets(root, targets, ui, checking, batch) {
  const verb = checking ? '检查' : '构建';
  const succeeded = [], failed = [], outputs = [];
  for (const [index, target] of targets.entries()) {
    const progress = batch ? (index + 1) + '/' + targets.length + '  ' : '';
    const title = progress + '正在' + verb + ' ' + target.id;
    const task = checking ? checkTarget : build;
    try {
      let result;
      if (ui.progress) {
        result = await ui.progress(title, (buildSignal, report) => task(root, target, {
          buildSignal, onStage: stage => report(progress + stage),
        }), { instance: target.id });
        if (!result) {
          ui.status('info', '已取消' + verb + ' ' + target.id);
          break;
        }
      } else {
        ui.status('progress', title);
        result = await task(root, target);
      }
      if (checking) printCheck(target, result, ui.write);
      else {
        printBuild(target, result, ui.write);
        outputs.push(target.id + '  ' + field(result.out));
      }
      succeeded.push(target.id);
    } catch (error) {
      if (!batch || error instanceof MenuCancelled) throw error;
      failed.push(target.id);
      ui.error(target.id + '：' + error.message);
    }
  }
  if (batch) {
    if (succeeded.length) ui.status('ok', verb + '成功：' + succeeded.join('、'));
    for (const output of outputs) ui.write('  ' + output);
    if (failed.length) ui.status('warn', verb + '失败：' + failed.join('、'));
  }
}
