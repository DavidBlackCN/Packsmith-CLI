import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/mp.mjs', import.meta.url));

async function fixture(t) {
  const temp = await fs.mkdtempDisposable(path.join(await fs.realpath(os.tmpdir()), 'Packsmith 依赖 '));
  t.after(temp.remove);
  const root = temp.path;
  const save = (name, json) => fs.writeFile(path.join(root, name), JSON.stringify(json));
  const targets = ['first', 'second', 'empty'].map(id => ({ id, path: 'packs/' + id, artifacts: ['modrinth'] }));
  await save('workspace.json', { targets });
  for (const target of targets) {
    await fs.mkdir(path.join(root, target.path), { recursive: true });
    await save(target.path + '/pakku.json', { name: target.id, version: '1' });
    await save(target.path + '/pakku-lock.json', {
      target: 'modrinth', lockfile_version: 2, mc_versions: ['1.21.1'], loaders: { fabric: '1' },
      projects: target.id === 'empty' ? [] : [{
        pakku_id: target.id, name: { modrinth: '示例\nMod' }, type: 'MOD', id: { modrinth: 'Demo' },
        files: [{ type: 'modrinth', parent_id: 'Demo', id: target.id, file_name: target.id + '.jar',
          size: 123, hashes: { sha512: 'a'.repeat(128) }, url: 'https://example.test/private' }],
      }],
    });
  }
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, CI: 'true', NO_COLOR: '1' },
  });
  return { root, save, run };
}

test('CLI 按平台项目对照实例，区分不同文件、未安装和读取失败，不输出锁内下载链接', async t => {
  const { run, save } = await fixture(t);
  const all = run('deps', 'compare', '--json');
  assert.equal(all.status, 0, all.stderr);
  assert.doesNotMatch(all.stdout, /private/);
  const report = JSON.parse(all.stdout);
  assert.equal(report.instances.length, 3);
  assert.equal(report.projects[0].status, 'partial');
  assert.deepEqual(report.projects[0].missingIn, ['empty']);
  assert.equal(report.projects[0].entries[1].files[0].fileId, 'second');
  const text = run('deps', 'compare', '--target', 'first', '--target', 'second');
  assert.match(text.stdout, /版本不同.*示例\\x0aMod/);
  await save('packs/empty/pakku-lock.json', {});
  const failed = run('deps', 'compare', '--json');
  assert.equal(failed.status, 1);
  const partial = JSON.parse(failed.stdout);
  assert.ok(partial.instances[2].error);
  assert.deepEqual(partial.projects[0].missingIn, []);
  assert.equal(partial.projects[0].status, 'different');
});

test('CLI 依赖操作要求明确的项目和实例，拒绝混用参数，空实例无写入', async t => {
  const { run, root } = await fixture(t);
  for (const args of [
    ['search', 'Demo', '--target', 'first', '--target', 'second'],
    ['search', 'Demo', '--target', 'first', '--platform', 'curseforge'],
    ['update'], ['add'], ['remove'], ['update', '--all', '--project', 'Demo'],
    ['update', '--all', '--platform', 'modrinth'], ['update', '--project', 'A', '--project', 'B', '--release', 'V'],
    ['apply', '--prepared', 'x', '--prepared', 'y'], ['apply', '--target', 'first', '--target', 'second', '--prepared', 'x'],
    ['remove', '--project', 'Demo'], ['remove', '--project', 'Demo', '--target', 'first', '--target', 'first'],
    ['remove', '--target', 'first', '--project', 'Demo', '--release', 'V'],
  ]) {
    const result = run('deps', ...args, '--json');
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.ok(result.stderr);
  }
  for (const args of [['update', '--all'], ['remove', '--project', 'Demo']]) {
    const result = run('deps', ...args, '--target', 'empty', '--json');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).results[0].status, 'skipped');
  }
  assert.deepEqual((await fs.readdir(root)).sort(), ['packs', 'workspace.json']);
});

test('CLI 离线迁移分别输出可读报告和 JSON，不创建实例', async t => {
  const { run, root } = await fixture(t);
  const args = ['migration', '--from', 'first', '--mc', '1.21.4', '--loader', 'fabric', '--loader-version', '1', '--offline'];
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /待核对.*示例\\x0aMod/);
  const report = JSON.parse(run(...args, '--json').stdout);
  assert.equal(report.manual.length, 1);
  assert.equal(report.offline, true);
  assert.deepEqual((await fs.readdir(path.join(root, 'packs'))).sort(), ['empty', 'first', 'second']);
});
