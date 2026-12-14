import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runIntake } from '../tools/lib/intake.mjs';
import { runMenu } from '../tools/menu.mjs';
import { reviewFromMenu } from '../tools/menu-review.mjs';

test('多实例菜单记住当前选择，取消切换后仍使用原目标', async t => {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'Packsmith targets '));
  t.after(() => temp.remove());
  const root = await fs.realpath(temp.path);
  const targets = ['fabric', 'neo'].map(id => ({ id, path: 'packs/' + id, artifacts: ['modrinth'] }));
  for (const target of targets) await fs.mkdir(path.join(root, target.path), { recursive: true });
  await fs.writeFile(path.join(root, 'workspace.json'), JSON.stringify({ targets }));

  const prompts = [];
  const homeTargets = [];
  const actions = ['检查与构建', '查看最近构建产物', 'neo', '管理工程', '切换当前实例', null, null,
    '检查与构建', null, '管理工程', '切换当前实例', 'fabric', null];
  await runMenu(root, {
    choose(title, labels, { home } = {}) {
      prompts.push(title);
      if (home) {
        assert.equal(home.workspace, path.basename(root));
        homeTargets.push(home.target);
      }
      assert.ok(actions.length);
      const action = actions.shift();
      if (action === null) return null;
      const index = labels.indexOf(action);
      assert.notEqual(index, -1, action);
      return index;
    },
    status(kind, message) { assert.equal(kind, 'info'); assert.match(message, /neo.*还没有/); },
    write: message => assert.fail(message),
  });
  assert.deepEqual(actions, []);
  assert.deepEqual(prompts.filter(title => title.startsWith('检查与构建')), ['检查与构建', '检查与构建 · neo']);
  assert.equal(homeTargets[0], '待选择');
  assert.equal(homeTargets.at(-1), 'fabric');
});

test('离线审查只预览勾选项，拒绝应用保留原文件，也不会要求安装 Pakku', async t => {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'Packsmith 菜单 '));
  t.after(() => temp.remove());
  const root = await fs.realpath(temp.path);
  const target = { id: 'fabric', path: 'packs/fabric', artifacts: ['modrinth'] };
  const pack = path.join(root, target.path);
  const game = path.join(root, '游戏 实机');
  await fs.mkdir(path.join(pack, 'config'), { recursive: true });
  await fs.writeFile(path.join(pack, 'pakku.json'), JSON.stringify({ name: 'Menu', version: '1.0', overrides: ['config'] }));
  await fs.writeFile(path.join(pack, 'pakku-lock.json'), JSON.stringify({
    target: 'modrinth', mc_versions: ['1.21.1'], loaders: { fabric: '0.16.14' }, lockfile_version: 2,
  }));
  await fs.mkdir(path.join(game, 'config'), { recursive: true });
  const files = ['difficulty.json', 'visual.json'];
  for (const file of files) {
    await fs.writeFile(path.join(pack, 'config', file), '{"level":1}\n');
    await fs.writeFile(path.join(game, 'config', file), '{"level":2}\n');
  }
  const { scanId } = await runIntake(root, game);
  const features = files.map((id, index) => ({
    id, title: ['难度调整', '视觉设置'][index],
    operations: [{ type: 'file', side: 'common', path: 'config/' + id, destination: 'config/' + id }],
  }));
  features[1].description = '调整\n视觉效果';
  features[1].evidence = ['visual.json\n亮度变化'];
  features[1].alternatives = ['沿用原设置'];
  const proposal = path.join(root, '.intake', 'current', 'proposal.json');
  const save = targetId => fs.writeFile(proposal, JSON.stringify({ schema: 1, scanId, target: targetId, features }));
  await save(target.id);

  const output = [];
  const states = [];
  const visited = new Set();
  const ui = {
    write: line => output.push(line),
    status: (kind, message) => { states.push(kind); output.push(message); },
    choose(_, labels, { section, context }) {
      if (visited.has(section)) return null;
      visited.add(section);
      if (section === 'REVIEW ACTION') return labels.indexOf('按功能提案选择');
      assert.equal(section, 'REVIEW MODE');
      assert.ok(context.includes(target.id) && context.includes(scanId));
      return labels.findIndex(label => label.startsWith('离线审查'));
    },
    chooseMany(_, labels, { descriptions, section, context, initiallyChecked }) {
      if (visited.has(section)) {
        assert.deepEqual(initiallyChecked, [1]);
        return null;
      }
      visited.add(section);
      assert.equal(section, 'FEATURE SELECTION');
      assert.match(context, /fabric.*离线审查/);
      assert.match(labels[1], /视觉设置/);
      assert.deepEqual(descriptions[1], {
        detail: '调整\\x0a视觉效果', meta: ['文件操作 1 项 · 依赖操作 0 项',
          '依据  visual.json\\x0a亮度变化', '备选（未执行）  沿用原设置', '公共文件  config/visual.json'],
      });
      return [1];
    },
    confirm(_, { section, facts, noLabel, yesLabel, warning }) {
      assert.equal(section, 'APPLY');
      const data = Object.fromEntries(facts);
      assert.equal(data.实例, 'fabric');
      assert.equal(data.写入目录, target.path);
      assert.equal(data.所选功能, '1 项');
      assert.equal(data.预览编号, /预览编号：([a-f0-9]{64})/.exec(output.join('\n'))[1]);
      assert.equal(data.文件变更, '新增 0 · 修改 1 · 移除 0');
      assert.equal(data.依赖变更, '直接 0 · 连带 0');
      assert.ok(noLabel.includes('否') && yesLabel.includes('是') && warning.includes('写入'));
      const diff = output.find(line => line.startsWith('diff --git'));
      assert.match(diff, /visual\.json/);
      assert.doesNotMatch(diff, /difficulty\.json/);
      return false;
    },
  };
  const noInstall = () => assert.fail('纯文件预览不需要 Pakku');
  await reviewFromMenu(root, target, ui, noInstall);
  assert.deepEqual(states, ['progress', 'progress']);
  assert.deepEqual(JSON.parse(await fs.readFile(proposal, 'utf8')).features, features);
  assert.ok(output.some(line => line.startsWith('diff --git')), '应展示实际差异');
  for (const file of files) assert.equal(await fs.readFile(path.join(pack, 'config', file), 'utf8'), '{"level":1}\n');

  await save('other');
  visited.clear();
  output.length = 0;
  await reviewFromMenu(root, target, { ...ui, chooseMany: () => assert.fail('其他实例的提案不可选') }, noInstall);
  assert.match(output.join('\n'), /提案.*实例不符/);
});
