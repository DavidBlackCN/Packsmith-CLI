import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTarget, discoverTargets, registerTarget, removeTarget } from '../tools/lib/target-management.mjs';
import { loadWorkspace } from '../tools/lib/workspace.mjs';

const entry = (id, directory = id) => ({ id, path: 'packs/' + directory, artifacts: ['serverpack'] });
const base = entry('base');

async function project(directory) {
  await fs.writeFile(path.join(directory, 'pakku.json'), JSON.stringify({ name: '示例', version: '1.0' }));
  await fs.writeFile(path.join(directory, 'pakku-lock.json'), JSON.stringify({
    target: 'modrinth', lockfile_version: 2, mc_versions: ['snapshot-X'], loaders: { fabric: 'arbitrary' },
  }));
}

async function workspace(t) {
  const temp = await fs.mkdtempDisposable(path.join(await fs.realpath(os.tmpdir()), 'Packsmith 登记-'));
  t.after(() => temp.remove());
  const root = temp.path;
  await fs.mkdir(path.join(root, base.path), { recursive: true });
  await project(path.join(root, base.path));
  await fs.writeFile(path.join(root, 'workspace.json'), JSON.stringify({ targets: [base], defaultTarget: base.id }));
  return root;
}

test('发现未登记的真实 Pakku 元数据，登记与注销保留原文件并处理默认项', async t => {
  const root = await workspace(t);
  const extra = entry('test', '组/已有工程');
  const pack = path.join(root, extra.path);
  await fs.mkdir(pack, { recursive: true });
  await project(pack);
  await fs.mkdir(path.join(root, 'packs/损坏'));
  await project(path.join(root, 'packs/损坏'));
  await fs.writeFile(path.join(root, 'packs/损坏/pakku.json'), '{');
  await fs.symlink(pack, path.join(root, 'packs/别名'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await discoverTargets(root), [{
    path: extra.path, name: '示例', version: '1.0',
    platform: 'modrinth', mcVersions: ['snapshot-X'], loaders: { fabric: 'arbitrary' },
  }]);
  const config = await fs.readFile(path.join(pack, 'pakku.json'));
  await assert.rejects(registerTarget(root, { ...extra, artifacts: ['curseforge'] }), /平台/);
  await assert.rejects(registerTarget(root, entry('link', '别名')), /junction/);
  await assert.rejects(registerTarget(root, entry('missing')), /ENOENT/);
  assert.deepEqual(await registerTarget(root, extra), { targets: [base, extra], defaultTarget: base.id });
  assert.deepEqual(await discoverTargets(root), []);
  await assert.rejects(registerTarget(root, { ...extra, id: 'duplicate' }), /重复/);
  assert.deepEqual(await removeTarget(root, extra.id), { targets: [base], defaultTarget: base.id });
  assert.deepEqual(await fs.readFile(path.join(pack, 'pakku.json')), config);
  await registerTarget(root, extra);
  assert.deepEqual(await removeTarget(root, base.id), { targets: [extra] });
  await assert.rejects(removeTarget(root, extra.id), /最后一个/);
  assert.deepEqual(await loadWorkspace(root), { targets: [extra] });
});

test('创建在临时目录初始化，发布前检查，新目录不覆盖已有的空目录或大小写别名', async t => {
  const root = await workspace(t);
  const next = entry('new');
  const official = path.join(root, next.path);
  await assert.rejects(createTarget(root, base, () => assert.fail()), /重复/);
  await fs.mkdir(path.join(root, 'packs/Empty'));
  for (const dir of ['Empty', 'empty']) {
    await assert.rejects(createTarget(root, entry('occupied', dir), project), /存在/);
  }
  for (const dir of ['con', 'NUL.txt', 'group/aux', 'bad*path', 'Empty.']) {
    await assert.rejects(createTarget(root, entry('occupied', dir), () => assert.fail()), /路径/);
  }
  await assert.rejects(createTarget(root, next, async staging => {
    assert.deepEqual(await fs.readdir(staging), []);
    assert.ok(staging.startsWith(path.join(root, '.work') + path.sep));
    await fs.writeFile(path.join(staging, 'partial'), 'partial');
    throw new Error('初始化失败');
  }), /初始化失败/);
  await assert.rejects(fs.access(official), { code: 'ENOENT' });
  const result = await createTarget(root, next, async staging => {
    await project(staging);
    await assert.rejects(fs.access(official), { code: 'ENOENT' });
  });
  assert.deepEqual(result, { targets: [base, next], defaultTarget: base.id });
  assert.deepEqual(await loadWorkspace(root), result);
  assert.deepEqual((await fs.readdir(official)).sort(), ['pakku-lock.json', 'pakku.json']);
});

test('并行管理不能丢写，创建期间手工改过的 workspace.json 不会被替换', async t => {
  const root = await workspace(t);
  const next = entry('parallel');
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const creating = createTarget(root, next, async staging => {
    await project(staging);
    entered.resolve();
    await resume.promise;
  });
  await entered.promise;
  try {
    await assert.rejects(removeTarget(root, base.id), /正在修改/);
    const edited = { targets: [base] };
    await fs.writeFile(path.join(root, 'workspace.json'), JSON.stringify(edited));
  } finally { resume.resolve(); }
  await assert.rejects(creating, /已更改/);
  assert.deepEqual(await loadWorkspace(root), { targets: [base] });
  await assert.rejects(fs.access(path.join(root, next.path)), { code: 'ENOENT' });
  assert.deepEqual(await createTarget(root, next, project), { targets: [base, next] });
});

test('最终写入 workspace.json 失败时撤回此次已发布的工程', async t => {
  const root = await workspace(t);
  const next = entry('rollback');
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path.join(root, 'workspace.json')) {
      assert.equal(JSON.parse(await fs.readFile(path.join(root, next.path, 'pakku.json'))).name, '示例');
      throw new Error('模拟 workspace.json 写入失败');
    }
    return rename(from, to);
  });
  await assert.rejects(createTarget(root, next, project), /模拟 workspace.json 写入失败/);
  await assert.rejects(fs.access(path.join(root, next.path)), { code: 'ENOENT' });
  assert.deepEqual(await loadWorkspace(root), { targets: [base], defaultTarget: base.id });
  assert.deepEqual(await fs.readdir(path.join(root, '.work')), []);
});

test('写入失败回滚时保留外部编辑，只清理本次仍未变动的文件', async t => {
  const root = await workspace(t);
  const next = entry('external');
  t.mock.method(fs, 'rename', async (_, to) => {
    assert.equal(to, path.join(root, 'workspace.json'));
    await fs.writeFile(path.join(root, next.path, 'pakku-lock.json'), 'edited elsewhere');
    throw new Error('登记失败');
  });
  await assert.rejects(createTarget(root, next, project), /已保留/);
  assert.equal(await fs.readFile(path.join(root, next.path, 'pakku-lock.json'), 'utf8'), 'edited elsewhere');
  await assert.rejects(fs.access(path.join(root, next.path, 'pakku.json')), { code: 'ENOENT' });
  assert.deepEqual(await loadWorkspace(root), { targets: [base], defaultTarget: base.id });
});
