import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { runIntake } from '../tools/lib/intake.mjs';
import { forgetSource, savedSource } from '../tools/lib/intake-sources.mjs';
import { runMenu } from '../tools/menu.mjs';
import { collect } from '../tools/menu-intake.mjs';
import { switchTarget } from '../tools/menu-ui.mjs';

async function setup(t) {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'Packsmith 本地实机 '));
  t.after(temp.remove);
  const root = await fs.realpath(temp.path);
  const put = async (file, data) => {
    const out = path.join(root, file);
    await fs.mkdir(path.dirname(out), { recursive: true });
    await fs.writeFile(out, typeof data === 'string' ? data : JSON.stringify(data));
  };
  const targets = ['a', 'b'].map(id => ({ id, path: 'packs/' + id, artifacts: ['modrinth'] }));
  await put('workspace.json', { targets });
  for (const target of targets) {
    await put(target.path + '/pakku.json', { name: target.id, version: '1', overrides: ['config'] });
    await put(target.path + '/pakku-lock.json', {
      target: 'modrinth', mc_versions: ['1.21.1'], loaders: { fabric: '0.16' }, lockfile_version: 2,
    });
    await put(target.path + '/config/game.toml', 'level = 1');
    await put('实机 ' + target.id + '/config/game.toml', 'level = 1');
  }
  const read = name => fs.readFile(path.join(root, '.intake/current', name), 'utf8');
  const manifest = async () => JSON.parse(await read('manifest.json'));
  return { root, put, read, manifest, a: targets[0], b: targets[1],
    gameA: path.join(root, '实机 a'), gameB: path.join(root, '实机 b') };
}

const basic = {
  progress: (_, action) => action(new AbortController().signal),
  status() {}, write() {}, error: text => assert.fail(text),
  ask: () => assert.fail('不应要求重新输入目录'),
  confirm: () => assert.fail('不应要求重新选择存档'),
};

test('实机索引保留明确的声明版本，换版、禁用、重新启用和改名各自只报一次', async t => {
  const { root, a, gameA, read } = await setup(t);
  const mods = path.join(gameA, 'mods');
  await fs.mkdir(mods);
  const file = name => path.join(mods, name);
  const write = (name, version) => fs.writeFile(file(name), zipSync({
    'fabric.mod.json': Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'alpha', version })),
  }));
  const scan = () => runIntake(root, gameA, { target: a });
  await write('one.jar', '1.0');
  await scan();
  const source = await savedSource(root, a);
  assert.deepEqual(source.items.find(i => i.path === 'mods/one.jar').mod, { id: 'alpha', version: '1.0' });
  assert.deepEqual(Object.keys(source.items.find(i => i.path === 'config/game.toml')), ['path', 'sha256']);
  await fs.unlink(file('one.jar'));
  await write('two.jar', '2.0');
  const next = await scan();
  assert.deepEqual(next.summary.delta, { version: 1 });
  assert.deepEqual(next.previousComparison.removed, ['mods/one.jar']);
  assert.match(await read('report.md'), /版本变化.*1\.0.*→.*2\.0.*one\.jar.*two\.jar/);
  for (const [from, to, action] of [['two.jar', 'two.jar.disabled', 'disabled'],
    ['two.jar.disabled', 'two.jar', 'enabled'], ['two.jar', 'other.jar', 'renamed']]) {
    await fs.rename(file(from), file(to));
    assert.deepEqual((await scan()).summary.delta, { [action]: 1 });
  }
});

test('重开菜单按实例分别复用目录和存档，重采比较各自的上次记录', async t => {
  const { root, a, b, gameA, gameB, put, manifest, read } = await setup(t);
  await put('实机 a/saves/测试世界/datapacks/演示/pack.mcmeta', '{}');
  const workspace = await fs.readFile(path.join(root, 'workspace.json'));
  async function open(target, first, source) {
    let opened = false;
    await runMenu(root, {
      ...basic,
      choose(title, labels, { home, descriptions }) {
        if (home) {
          if (opened) return null;
          if (home.target === '待选择') return switchTarget;
          assert.equal(home.target, target.id);
          if (!first) assert.equal(Object.fromEntries(home.facts[0]).实机目录, source);
          opened = true;
          return labels.indexOf('从实机采集');
        }
        if (title === '选择实例') return labels.indexOf(target.id);
        assert.equal(title, '从实机采集');
        assert.equal(first, false);
        assert.deepEqual(labels, ['重新采集', '更换目录', '清除记录']);
        assert.ok(descriptions[0].meta.some(line => line.includes(source)));
        return 0;
      },
      ask(title) {
        assert.ok(first);
        return title === '游戏目录' ? '"' + source + '"' : '测试世界';
      },
      confirm(title) {
        assert.ok(first);
        assert.match(title, /指定存档/);
        return target === a;
      },
    });
    return manifest();
  }
  const firstA = await open(a, true, gameA);
  assert.equal(firstA.previousComparison.status, 'first');
  assert.equal(firstA.summary.statuses.same, 1);
  assert.equal(firstA.world, '测试世界');
  const firstB = await open(b, true, gameB);
  assert.equal(firstB.previousComparison.status, 'first');
  await put('实机 a/config/game.toml', 'level = 2');
  const nextA = await open(a, false, gameA);
  assert.equal(nextA.source, gameA);
  assert.equal(nextA.world, '测试世界');
  assert.equal(nextA.previousComparison.scanId, firstA.scanId);
  assert.deepEqual(nextA.previousComparison.changed, ['config/game.toml']);
  assert.equal(nextA.summary.statuses.different, 1);
  assert.match(await read('report.md'), /config\/game.toml/);
  const nextB = await open(b, false, gameB);
  assert.equal(nextB.previousComparison.scanId, firstB.scanId);
  assert.equal(nextB.previousComparison.unchanged, 1);
  assert.equal(nextB.source, gameB);
  assert.equal(await savedSource(root, { ...a, path: 'packs/moved' }), undefined);
  assert.deepEqual(await fs.readFile(path.join(root, 'workspace.json')), workspace);
  assert.deepEqual((await fs.readdir(root)).sort(), ['.intake', 'packs', 'workspace.json', '实机 a', '实机 b']);
});

test('取消更换、扫描中止、存档失效和拒绝清除都保留旧索引与采集', async t => {
  const { root, a, gameA, gameB, read } = await setup(t);
  await runIntake(root, gameA, { target: a });
  const current = () => Promise.all(['manifest.json', 'report.md', 'sources.json'].map(read));
  const before = await current();
  const actions = [1, 2, null];
  await collect(root, a, { ...basic, choose: () => actions.shift(), ask: () => '', confirm: () => false });
  assert.deepEqual(actions, []);
  await assert.rejects(runIntake(root, gameB, { target: a, world: 'missing' }), /存档/);
  const controller = new AbortController();
  const pending = runIntake(root, gameB, { target: a, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(await current(), before);
  assert.deepEqual(await fs.readdir(path.join(root, '.intake')), ['current']);
});

test('失效目录提示重新选择，更换后重建基准，清除只影响本实例', async t => {
  const { root, a, b, gameA, gameB, read, manifest } = await setup(t);
  await runIntake(root, gameA, { target: a });
  const prior = await savedSource(root, a);
  await runIntake(root, gameB, { target: b });
  await fs.rename(gameA, gameA + '-移动');
  await collect(root, a, { ...basic,
    choose(_, labels, options) {
      assert.match(options.notice, /失效.*更换目录/);
      assert.deepEqual(labels, ['更换目录', '清除记录']);
      return 0;
    },
    ask: () => gameA + '-移动',
    confirm: () => false,
  });
  assert.equal((await manifest()).previousComparison.status, 'source-changed');
  await assert.rejects(forgetSource(root, prior), /已变化/);
  const before = await read('manifest.json');
  await collect(root, a, { ...basic, choose: (_, labels) => labels.indexOf('清除记录'), confirm: () => true });
  assert.equal(await savedSource(root, a), undefined);
  assert.equal((await savedSource(root, b)).source, gameB);
  assert.equal((await read('sources.json')).includes('移动'), false);
  assert.equal(await read('manifest.json'), before);
  const after = await runIntake(root, gameA + '-移动', { target: a });
  assert.equal(after.previousComparison.status, 'first');
});

test('未选实例也可按路径采集，实例配置损坏时仍能采集，切换存档范围不比较', async t => {
  const { root, a, gameA, gameB, put, manifest } = await setup(t);
  await collect(root, undefined, { ...basic, ask: () => gameB, confirm: () => false });
  assert.equal((await manifest()).source, gameB);
  assert.equal(await savedSource(root, a), undefined);
  const second = await runIntake(root, gameB);
  assert.equal(second.previousComparison.unchanged, 1);
  await put(a.path + '/pakku.json', '{');
  const broken = await runIntake(root, gameA, { target: a });
  assert.match(broken.comparisonError, /pakku.json/);
  assert.equal(broken.items.length, 1);
  await put('实机 a/saves/本地/datapacks/包/pack.mcmeta', '{}');
  const world = await runIntake(root, gameA, { target: a, world: '本地' });
  assert.equal(world.previousComparison.status, 'world-changed');
});
