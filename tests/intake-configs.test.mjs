import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configInventory, isBackupPath, personalConfigHint } from '../tools/lib/intake-configs.mjs';
import { runIntake } from '../tools/lib/intake.mjs';
import { reviewIntake } from '../tools/lib/review.mjs';

const paths = entries => entries.map(item => item.path);

test('配置托管依据各实例实际映射，按游戏路径区分同名配置，未检出时保留所有分发位置', async t => {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'Packsmith 配置 '));
  t.after(temp.remove);
  const root = await fs.realpath(temp.path);
  const put = async (name, value) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const [a, b] = ['a', 'b'].map(id => ({ id, path: 'packs/' + id, artifacts: ['modrinth'] }));
  for (const target of [a, b]) {
    await put(target.path + '/pakku.json', { name: target.id, version: '1', overrides: ['config'] });
    await put(target.path + '/pakku-lock.json', { target: 'modrinth', mc_versions: ['1.21.1'],
      loaders: { fabric: '0.16' }, lockfile_version: 2 });
  }
  await put('packs/a/config/alpha/main.toml', 'enabled = false');
  await put('packs/a/.pakku/client-overrides/defaultconfigs/rules.toml', 'a = 1');
  await put('packs/a/.pakku/server-overrides/defaultconfigs/rules.toml', 'a = 2');
  await put('packs/a/.pakku/server-overrides/config/both.json', '{}');
  await put('packs/a/.pakku/client-overrides/config/both.json', '{}');
  await put('packs/a/.pakku/overrides/config/file.json.bak', '{}');
  await put('packs/a/.pakku/overrides/scripts/example.zs', '//');
  await put('packs/b/config/beta/main.toml', 'b = 1');
  await put('game/config/alpha/main.toml', 'enabled = true');
  await put('game/config/beta/main.toml', 'b = 1');
  await put('game/defaultconfigs/RULES.toml', 'a = 1');
  const game = path.join(root, 'game');
  const first = await runIntake(root, game, { target: a });
  assert.deepEqual(first.missingConfigs, [{ path: 'config/both.json', mappings: [
    { side: 'client', projectPath: 'packs/a/.pakku/client-overrides/config/both.json' },
    { side: 'server', projectPath: 'packs/a/.pakku/server-overrides/config/both.json' },
  ] }]);
  assert.ok(first.items.every(item => !item.snapshot));
  const initial = await reviewIntake(root, a, { offline: true });
  const inventory = configInventory(first, initial);
  assert.deepEqual(inventory.missing, first.missingConfigs);
  assert.deepEqual(paths(inventory.managed), ['config/alpha/main.toml', 'defaultconfigs/RULES.toml']);
  assert.equal(inventory.managed[1].comparison.status, 'mixed');
  assert.deepEqual(paths(inventory.unmanaged), ['config/beta/main.toml']);
  assert.equal(inventory.unmanaged[0].comparison.recommendations[0].side, 'common');
  assert.deepEqual(inventory.recent, []);
  const other = configInventory(first, await reviewIntake(root, b, { offline: true }));
  assert.deepEqual(paths(other.managed), ['config/beta/main.toml']);
  assert.deepEqual(other.missing, []);

  await put('game/config/alpha/main.toml', 'enabled = false');
  await put('game/config/beta/main.toml', 'b = 2');
  await put('game/config/new.cfg', 'new = true');
  const next = await runIntake(root, game, { target: a });
  const updated = configInventory(next, await reviewIntake(root, a, { offline: true }));
  assert.deepEqual(paths(updated.recent), ['config/beta/main.toml', 'config/new.cfg']);
  await put('packs/a/config/new.cfg', 'new = true');
  const adopted = configInventory(next, await reviewIntake(root, a, { offline: true }));
  assert.deepEqual(paths(adopted.recent), ['config/beta/main.toml']);
  assert.equal(adopted.managed.find(i => i.path === 'config/new.cfg').comparison.status, 'same');
  assert.deepEqual(await fs.readdir(path.join(root, '.intake/current/files')), []);
});

test('旧采集中的备份不再参与对照，保留原始记录', async t => {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'Packsmith 旧采集 '));
  t.after(temp.remove);
  const root = await fs.realpath(temp.path);
  const target = { id: 'demo', path: 'packs/demo', artifacts: ['modrinth'] };
  const dir = path.join(root, target.path);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'pakku.json'), JSON.stringify({ name: 'demo', version: '1' }));
  await fs.writeFile(path.join(dir, 'pakku-lock.json'), JSON.stringify({
    target: 'modrinth', mc_versions: ['1.21.1'], loaders: { fabric: '0.16' }, lockfile_version: 2,
  }));
  const file = path.join(root, '.intake/current/manifest.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const legacy = JSON.stringify({ schema: 1, source: path.join(root, 'game'), scanId: 'old',
    scannedAt: new Date().toISOString(), items: [
      { kind: 'mod', path: 'mods/old.jar.bak' }, { kind: 'config', path: 'config/settings.toml.old' },
    ] });
  await fs.writeFile(file, legacy);
  const result = await reviewIntake(root, target, { fetchImpl: () => assert.fail('备份不查询平台') });
  assert.deepEqual(result.items, []);
  assert.equal(await fs.readFile(file, 'utf8'), legacy);
});

test('个人文件提示根据名称给出，不误伤同目录的普通设置', () => {
  assert.match(personalConfigHint('config/jade/usernamecache.json'), /玩家/);
  assert.match(personalConfigHint('config/voicechat/username-cache.json'), /玩家/);
  assert.match(personalConfigHint('config/voicechat/player-volumes.properties'), /音量/);
  assert.match(personalConfigHint('config/sodium-fingerprint.json'), /指纹/);
  assert.match(personalConfigHint('config/minihud/server.example_dim_1.json'), /服务器/);
  assert.equal(personalConfigHint('config/minihud.json'), undefined);
  assert.equal(personalConfigHint('config/jade/jade.json'), undefined);
  assert.equal(isBackupPath('saves/World.old/datapacks/demo/pack.mcmeta'), false);
  assert.equal(isBackupPath('saves/World.old/datapacks/demo.backup/pack.mcmeta'), true);
});
