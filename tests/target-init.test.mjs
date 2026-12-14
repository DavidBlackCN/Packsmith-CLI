import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectTarget } from '../tools/lib/check.mjs';
import { artifactsForPlatform, initializeTarget, platformForArtifacts, targetLoaders } from '../tools/lib/target-init.mjs';

const base = { name: '测试整合包', version: '0.1.0', mc: '1.21.1', loader: 'fabric',
  loaderVersion: '0.16.14', platform: 'modrinth' };

async function tempProject(t) {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'packsmith-init-'));
  t.after(temp.remove);
  return fs.realpath(temp.path);
}

test('仅生成原生空工程元数据，将用户的 MC 与加载器版本原样写入，不依赖本机工具或平台查询', async t => {
  const root = await tempProject(t);
  for (const loader of targetLoaders) {
    const target = { path: 'packs/' + loader };
    const dir = path.join(root, target.path);
    await fs.mkdir(dir, { recursive: true });
    const spec = { ...base, loader, mc: ' 实验版 26wXX+A/B ', loaderVersion: ' Nightly+CUSTOM_β ' };
    const { config, lock } = await initializeTarget(dir, spec);
    const info = await inspectTarget(root, target);
    assert.deepEqual(info.source, ['pakku-lock.json', 'pakku.json']);
    assert.deepEqual(info.mapping, []);
    assert.deepEqual(config, { name: spec.name, version: spec.version, overrides: [] });
    assert.deepEqual(info.config, config);
    assert.deepEqual(info.lock, lock);
    assert.deepEqual(lock, { target: 'modrinth', mc_versions: [spec.mc],
      loaders: { [loader]: spec.loaderVersion }, lockfile_version: 2 });
  }
});

test('依据产物选择发行平台，服务端单独构建使用 Modrinth 格式的空锁', () => {
  assert.deepEqual(artifactsForPlatform('curseforge'), ['curseforge', 'serverpack']);
  assert.deepEqual(artifactsForPlatform('modrinth'), ['modrinth', 'serverpack']);
  assert.deepEqual(artifactsForPlatform('multiplatform'), ['modrinth', 'curseforge', 'serverpack']);
  for (const platform of ['curseforge', 'modrinth', 'multiplatform']) {
    assert.equal(platformForArtifacts(artifactsForPlatform(platform)), platform);
  }
  assert.equal(platformForArtifacts(['serverpack']), 'modrinth');
  assert.equal(platformForArtifacts(['curseforge']), 'curseforge');
  assert.equal(platformForArtifacts(['curseforge', 'modrinth']), 'multiplatform');
  assert.throws(() => artifactsForPlatform('unrecognized'), /平台/);
  assert.throws(() => platformForArtifacts([]), /产物/);
  assert.throws(() => platformForArtifacts(['something-else']), /产物/);
});

test('资料不完整或名称不能用作输出文件名时，空目录仍可重新填写', async t => {
  const dir = await tempProject(t);
  for (const [fields, diagnostic] of [[{ name: 'a/b' }, /名称/], [{ version: 'a:b' }, /整合包版本/],
    [{ mc: '' }, /Minecraft/], [{ loader: 'other' }, /加载器/], [{ loaderVersion: '' }, /加载器版本/],
    [{ platform: 'other' }, /平台/]]) {
    await assert.rejects(initializeTarget(dir, { ...base, ...fields }), diagnostic);
    assert.deepEqual(await fs.readdir(dir), []);
  }
});

test('拒绝在已有内容的目录中生成或替换项目', async t => {
  const dir = await tempProject(t);
  await fs.writeFile(path.join(dir, 'pakku-lock.json'), '保留现有内容');
  await assert.rejects(initializeTarget(dir, base), /空目录/);
  assert.equal(await fs.readFile(path.join(dir, 'pakku-lock.json'), 'utf8'), '保留现有内容');
  assert.deepEqual(await fs.readdir(dir), ['pakku-lock.json']);
});
