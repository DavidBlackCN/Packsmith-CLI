import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { printIntake } from './lib/command-output.mjs';
import { intakeKinds, runIntake } from './lib/intake.mjs';
import { forgetSource, savedSource } from './lib/intake-sources.mjs';

async function promptSource(root, ui) {
  let directory;
  for (;;) {
    directory = (await ui.ask('游戏目录', { section: 'INTAKE', initialValue: directory,
      context: '选择直接包含 mods、config 或 kubejs 的目录。成功后替换上次采集、审查和提案。' })).replace(/^"(.*)"$/u, '$1');
    if (!directory) return;
    const steps = [['游戏目录', directory]];
    for (;;) {
      const includeWorld = await ui.confirm('同时采集指定存档中的数据包？', { section: 'INTAKE', steps,
        noLabel: '否，只采集游戏目录', yesLabel: '是，指定存档' });
      if (includeWorld === null) break;
      let world;
      if (includeWorld) {
        world = await ui.ask('存档目录名', { section: 'INTAKE', steps, context: '输入实机 saves 下的文件夹名' });
        if (!world) continue;
      }
      return { source: path.resolve(root, directory), world };
    }
  }
}

async function accessible(source) {
  try {
    await fs.access(source, constants.R_OK | constants.X_OK);
    return (await fs.stat(source)).isDirectory() && path.relative(source, await fs.realpath(source)) === '';
  } catch {
    return false;
  }
}

async function selectSource(root, target, ui) {
  const saved = await savedSource(root, target);
  if (!saved) return promptSource(root, ui);
  for (;;) {
    const valid = await accessible(saved.source);
    const meta = ['游戏目录  ' + saved.source, '存档数据包  ' + (saved.world ?? '不采集')];
    const actions = [
      { label: '更换目录', detail: '重新选择游戏目录和存档。采集成功后记住新路径。', meta },
      { label: '清除记录', detail: '忘记本实例的实机目录和上次文件索引，保留当前采集结果。', meta },
    ];
    if (valid) actions.unshift({ label: '重新采集', detail: '沿用上次的目录和存档选择。成功后替换上次采集、审查和提案。', meta });
    const choice = await ui.choose('从实机采集', actions.map(action => action.label), {
      section: 'INTAKE', context: '实例 ' + target.id,
      notice: valid ? undefined : '上次的游戏目录已失效或无法访问，请更换目录。',
      descriptions: actions,
    });
    if (choice === null) return;
    if (actions[choice].label === '重新采集') return saved;
    if (actions[choice].label === '更换目录') {
      const next = await promptSource(root, ui);
      if (next) return next;
    } else if (await ui.confirm('清除这个实例的实机目录记录？', {
      section: 'INTAKE', facts: [['实例', target.id], ['游戏目录', saved.source]],
      warning: '保留当前采集结果。下次采集时，没有上次记录可供比较。',
      noLabel: '否，返回', yesLabel: '是，清除记录',
    })) {
      await forgetSource(root, saved);
      ui.status('ok', '已清除 ' + target.id + ' 的实机目录记录。');
      return;
    }
  }
}

export async function collect(root, target, ui) {
  const selected = await selectSource(root, target, ui);
  if (!selected) return;
  const scan = signal => runIntake(root, selected.source, { world: selected.world, target, signal });
  const manifest = ui.progress ? await ui.progress('正在采集实机…', scan) : await scan();
  if (manifest) printIntake(manifest, intakeKinds, ui.write);
}
