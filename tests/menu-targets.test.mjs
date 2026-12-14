import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { initializeTarget } from '../tools/lib/target-init.mjs';
import { runMenu } from '../tools/menu.mjs';
import { pickTarget } from '../tools/menu-targets.mjs';

async function fixture(t) {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'Packsmith menu targets '));
  t.after(() => temp.remove());
  const root = await fs.realpath(temp.path);
  const first = { id: 'first', path: 'packs/first', artifacts: ['modrinth'] };
  await fs.mkdir(path.join(root, first.path), { recursive: true });
  await fs.writeFile(path.join(root, 'workspace.json'), JSON.stringify({ targets: [first] }));
  return root;
}

function menu(steps, overrides) {
  return {
    choose(title, labels, { home } = {}) {
      if (home) assert.equal(labels[4], '管理 Target');
      const step = steps.shift();
      assert.equal(title, step[0]);
      if (step[1] === null) return null;
      const index = labels.indexOf(step[1]);
      assert.notEqual(index, -1, step[1]);
      return index;
    },
    error: message => assert.fail(message),
    status() {},
    ...overrides,
  };
}

test('从单 Target 菜单新建、取消后重试；确认后立即使用原样版本的新工程', async t => {
  const root = await fixture(t);
  const steps = [];
  const create = [['Packsmith', '管理 Target'], ['管理 Target', '从零新建 Target'], ['选择 Mod Loader', 'NeoForge']];
  steps.push(...create, ['Packsmith', '检查与构建'], ['检查与构建 · winter', null], ['Packsmith', null]);
  const mc = ' 1.21-Custom+nightly ', version = '  Unknown+BUILD v42  ';
  let confirmed = 0;
  await runMenu(root, menu(steps, {
    ask(title, opts) {
      if (title === 'Target ID') return 'winter';
      assert.equal(opts.preserveWhitespace, true);
      return title === 'Minecraft 版本' ? mc : version;
    },
    chooseMany(_, names, { initiallyChecked, steps }) {
      assert.deepEqual(steps, [['工程', 'winter'], ['Minecraft', mc], ['加载器', 'NeoForge'], ['版本', version]]);
      assert.deepEqual(initiallyChecked.map(i => names[i]), confirmed ? ['CurseForge (.zip)'] : ['Modrinth (.mrpack)', '服务器包 (.zip)']);
      return [names.indexOf('CurseForge (.zip)')];
    },
    async confirm(_, { facts }) {
      const selected = Object.fromEntries(facts);
      assert.equal(selected.新建目录, 'packs/winter');
      assert.equal(selected.Minecraft, mc);
      assert.equal(selected.NeoForge, version);
      assert.equal(selected.构建产物, 'CurseForge (.zip)');
      await assert.rejects(fs.access(path.join(root, 'packs/winter')), { code: 'ENOENT' });
      return ++confirmed === 2;
    },
  }));
  assert.deepEqual(steps, []);
  const lock = JSON.parse(await fs.readFile(path.join(root, 'packs/winter/pakku-lock.json')));
  assert.deepEqual(lock.mc_versions, [mc]);
  assert.deepEqual(lock.loaders, { neoforge: version });
  assert.equal(lock.target, 'curseforge');
});

test('登记已有工程采用可用目录名和锁平台；移除后保留工程，最后一个 Target 无法移除', async t => {
  const root = await fixture(t);
  const project = 'packs/group/old-pack';
  const directory = path.join(root, project);
  await fs.mkdir(directory, { recursive: true });
  await initializeTarget(directory, { name: 'Existing', version: '2.0', mc: '1.21.1', loader: 'fabric',
    loaderVersion: '0.16.14', platform: 'curseforge' });
  const selectRemove = [['Packsmith', '管理 Target'], ['管理 Target', '从工作区移除 Target']];
  const steps = [['Packsmith', '管理 Target'], ['管理 Target', '登记已有工程'], ['选择已有 Pakku 工程', project],
    ['Packsmith', '检查与构建'], ['检查与构建 · old-pack', null], ...selectRemove,
    ['选择要移除登记的 Target', 'old-pack（当前）'], ...selectRemove, ['管理 Target', null], ['Packsmith', '检查与构建'],
    ['检查与构建 · first', null], ['Packsmith', null]];
  const states = [];
  const before = await fs.readFile(path.join(directory, 'pakku-lock.json'));
  await runMenu(root, menu(steps, {
    chooseMany(_, labels, { initiallyChecked }) {
      assert.deepEqual(labels, ['CurseForge (.zip)', '服务器包 (.zip)']);
      return initiallyChecked;
    },
    confirm(_, { section, facts }) {
      const attrs = Object.fromEntries(facts);
      if (section === 'REGISTER TARGET') {
        assert.equal(attrs['Target ID'], 'old-pack');
        assert.equal(attrs.Fabric, '0.16.14');
      } else {
        assert.equal(attrs.保留目录, project);
      }
      return true;
    },
    status: (_, message) => states.push(message),
  }));
  assert.deepEqual(steps, []);
  assert.ok(states.some(line => line.includes('至少需要一个 Target')));
  const { targets } = JSON.parse(await fs.readFile(path.join(root, 'workspace.json')));
  assert.deepEqual(targets.map(t => t.id), ['first']);
  assert.deepEqual(await fs.readFile(path.join(directory, 'pakku-lock.json')), before);
});

test('切换 Target 时默认高亮当前工程，尚未选择时定位默认工程', async () => {
  const targets = [{ id: 'a', path: 'packs/a', artifacts: ['modrinth'] }, { id: 'b', path: 'packs/b', artifacts: ['curseforge'] }];
  const ui = { choose: (_, __, { initialIndex }) => initialIndex };
  assert.equal(await pickTarget('.', { targets, defaultTarget: 'a' }, targets[1], ui), targets[1]);
  assert.equal(await pickTarget('.', { targets, defaultTarget: 'b' }, null, ui), targets[1]);
});

test('新建向导返回上一项保留输入，更换加载器后清空原加载器版本，取消不建目录', async t => {
  const root = await fixture(t);
  const answers = [
    ['Target ID', '', 'bad ID'], ['Target ID', 'bad ID', 'winter'], ['Minecraft 版本', '', '1.20.1'],
    ['Fabric 版本', '', 'custom-1'], ['Fabric 版本', 'custom-1', ''], ['Forge 版本', '', ''],
    ['Minecraft 版本', '1.20.1', ''], ['Target ID', 'winter', ''],
  ];
  const steps = [['Packsmith', '管理 Target'], ['管理 Target', '从零新建 Target'], ['选择 Mod Loader', 'Fabric'],
    ['选择 Mod Loader', 'Forge'], ['选择 Mod Loader', null], ['管理 Target', null], ['Packsmith', null]];
  await runMenu(root, menu(steps, {
    ask(title, { initialValue }) {
      const [expected, before, after] = answers.shift();
      assert.equal(title, expected);
      assert.equal(initialValue, before);
      return after;
    },
    error: text => assert.match(text, /Target ID/),
    chooseMany: () => null,
  }));
  assert.deepEqual(answers, []);
  assert.deepEqual(steps, []);
  assert.deepEqual(await fs.readdir(path.join(root, 'packs')), ['first']);
});

test('导入 MRPACK 时可退回修改工程 ID 和来源，保留输入且不提前安装 Pakku', async t => {
  const root = await fixture(t);
  const before = await fs.readFile(path.join(root, 'workspace.json'));
  const file = path.join(root, '输入.mrpack');
  const index = { formatVersion: 1, game: 'minecraft', name: 'Example', versionId: 'A1', files: [],
    dependencies: { minecraft: '1.20.1', 'fabric-loader': '0.16' } };
  await fs.writeFile(file, zipSync({ 'modrinth.index.json': Buffer.from(JSON.stringify(index)) }));
  const steps = [['Packsmith', '管理 Target'], ['管理 Target', '从本地 MRPACK 导入'], ['管理 Target', null], ['Packsmith', null]];
  const answers = [['', '"' + file + '"'], ['', 'imported'], ['imported', ''], ['"' + file + '"', '']];
  await runMenu(root, menu(steps, {
    ask(_, { initialValue }) {
      const [expected, value] = answers.shift();
      assert.equal(initialValue, expected);
      return value;
    },
    chooseMany(_, labels, { steps }) {
      assert.deepEqual(labels, ['Modrinth (.mrpack)', '服务器包 (.zip)']);
      assert.equal(Object.fromEntries(steps).工程, 'imported');
      assert.equal(Object.fromEntries(steps).Fabric, '0.16');
      return null;
    },
    confirm: () => assert.fail('取消时不安装 Pakku 或登记工程'),
  }));
  assert.deepEqual(answers, []);
  assert.deepEqual(await fs.readFile(path.join(root, 'workspace.json')), before);
  assert.deepEqual(await fs.readdir(path.join(root, 'packs')), ['first']);
});
