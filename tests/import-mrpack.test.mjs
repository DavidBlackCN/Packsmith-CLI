import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { inspectMrpack, importMrpack } from '../tools/lib/import-mrpack.mjs';
import { sha256 } from '../tools/lib/pakku.mjs';

const bytes = Buffer.from('fixture project release');
const digest = algorithm => createHash(algorithm).update(bytes).digest('hex');
const item = { path: 'mods/example.jar', fileSize: bytes.length, hashes: { sha1: digest('sha1'), sha512: digest('sha512') },
  env: { client: 'required', server: 'unsupported' }, downloads: ['https://example.invalid/example.jar'] };
const original = { formatVersion: 1, game: 'minecraft', name: 'Example', versionId: 'release-A', summary: '导入测试',
  dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.16.14' }, files: [item] };
const overrides = {
  'overrides/config/shared.txt': Buffer.from('common'), 'client-overrides/config/shared.txt': Buffer.from('client'),
  'server-overrides/config/rules.txt': Buffer.from('server'),
};
const target = { id: 'imported', path: 'packs/imported', artifacts: ['modrinth', 'serverpack'] };
const zip = (index, files = overrides) => zipSync({ 'modrinth.index.json': Buffer.from(JSON.stringify(index)), ...files });

async function fixture(t) {
  const temp = await fs.mkdtempDisposable(path.join(await fs.realpath(os.tmpdir()), 'Packsmith 导入 MRPACK '));
  t.after(() => temp.remove());
  const root = temp.path;
  await fs.mkdir(path.join(root, '.cache'));
  await fs.mkdir(path.join(root, 'packs/base'), { recursive: true });
  const workspace = { targets: [{ ...target, id: 'base', path: 'packs/base' }] };
  await fs.writeFile(path.join(root, 'workspace.json'), JSON.stringify(workspace));
  await fs.writeFile(path.join(root, '.cache/pakku-1.5.0.jar'), bytes);
  await fs.writeFile(path.join(root, 'toolchain.json'), JSON.stringify({ pakku: {
    version: '1.5.0', sha256: sha256(bytes), url: 'https://example.invalid/tool.jar',
  } }));
  const file = path.join(root, '输入.mrpack');
  await fs.writeFile(file, zip(original));
  return { root, file, workspace };
}

function native({ downloaded = bytes, output = original, exported = overrides, locked = item.hashes, changedAfterExport = false } = {}) {
  return { execute: async (_, args, { cwd }) => {
    if (args.includes('import')) {
      assert.equal(args.at(-1), path.join('..', 'modrinth.index.json'));
      await fs.access(path.resolve(cwd, args.at(-1)));
      const name = path.join(cwd, 'pakku-lock.json');
      const data = JSON.parse(await fs.readFile(name));
      data.projects = [{ id: { modrinth: 'mrProject' }, files: [{ type: 'modrinth', id: 'releaseId',
        parent_id: 'mrProject', size: bytes.length, file_name: 'example.jar', hashes: locked }] }];
      await fs.writeFile(name, JSON.stringify(data));
    } else if (args.includes('fetch')) {
      await fs.mkdir(path.join(cwd, 'mods'));
      await fs.writeFile(path.join(cwd, item.path), downloaded);
    } else {
      assert.ok(args.includes('export'));
      const dir = path.join(cwd, 'build/modrinth');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'result.mrpack'), zip(output, exported));
      if (changedAfterExport) {
        const file = path.join(cwd, 'pakku-lock.json');
        const lock = JSON.parse(await fs.readFile(file));
        lock.projects[0].files[0].id = 'different';
        await fs.writeFile(file, JSON.stringify(lock));
      }
      return { code: 0, stdout: "[modrinth profile] exported to 'result.mrpack'", stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  } };
}

test('导入时仅验证 MRPACK，客户端内容跳过服务端下载，原包的服务端覆盖文件仍须验证', async t => {
  const { root, file } = await fixture(t);
  for (const exported of [{}, overrides]) {
    await fs.writeFile(file, zip(original, exported));
    const pack = await inspectMrpack(file);
    const { execute } = native({ exported });
    await importMrpack(root, target, pack, async () => false, {
      execute(java, args, options) {
        if (args.includes('export')) assert.equal(args.includes('--no-server'), exported !== overrides);
        return execute(java, args, options);
      },
    });
  }
});

test('原生锁、实际下载字节、侧别及全部覆盖重导出验证后才登记，缓存不进正式工程', async t => {
  const { root, file } = await fixture(t);
  const pack = await inspectMrpack(file);
  const output = { ...original, files: [{ ...item, downloads: ['https://cdn.modrinth.com/example.jar'] }] };
  await importMrpack(root, target, pack, async result => {
    assert.deepEqual(result, { releases: [{ path: item.path, projectId: 'mrProject', versionId: 'releaseId' }], changedDownloads: [item.path] });
    await assert.rejects(fs.access(path.join(root, target.path)), { code: 'ENOENT' });
    return true;
  }, native({ output }));
  const dir = path.join(root, target.path);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['.pakku', 'pakku-lock.json', 'pakku.json']);
  for (const [name, data] of Object.entries(overrides)) assert.deepEqual(await fs.readFile(path.join(dir, '.pakku', name)), data);
  const config = JSON.parse(await fs.readFile(path.join(dir, 'pakku.json')));
  assert.equal(config.projects.mrProject.side, 'CLIENT');
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'pakku-lock.json'))).projects[0].files[0].id, 'releaseId');
});

test('变更哈希、下载字节、侧别、覆盖层及确认期间变动逐项阻止登记，默认否只清理临时工程', async t => {
  const { root, file, workspace } = await fixture(t);
  const pack = await inspectMrpack(file);
  const noConfirm = () => assert.fail('未通过验证不能询问写入');
  const run = (options, approve = noConfirm) => importMrpack(root, target, pack, approve, native(options));
  await assert.rejects(run({ locked: { ...item.hashes, sha1: '0'.repeat(40) } }), /确切的发布版本：mods\/example/);
  await assert.rejects(run({ downloaded: Buffer.alloc(bytes.length) }), /下载文件哈希不符/);
  await assert.rejects(run({ output: { ...original, files: [{ ...item, env: undefined }] } }), /侧别改变/);
  await assert.rejects(run({ output: { ...original, files: [{ ...item, env: { server: 'required', client: 'unsupported' } }, item] } }), /路径重复/);
  await assert.rejects(run({ exported: { ...overrides, 'overrides/config/shared.txt': Buffer.from('bad') } }), /覆盖文件侧别或内容不同/);
  await assert.rejects(run({ changedAfterExport: true }), /锁与已验证/);
  assert.equal(await run({}, () => false), null);
  await assert.rejects(run({}, async () => { await fs.writeFile(file, 'changed'); return true; }), /原 MRPACK 已变化/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'workspace.json'))), workspace);
  assert.deepEqual(await fs.readdir(path.join(root, 'packs')), ['base']);
  assert.deepEqual(await fs.readdir(path.join(root, '.work')), []);
});

test('覆盖文件已落盘而工作区登记失败时，一并撤回文件与此次创建的子目录', async t => {
  const { root, file, workspace } = await fixture(t);
  const pack = await inspectMrpack(file);
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to !== path.join(root, 'workspace.json')) return rename(from, to);
    await fs.access(path.join(root, target.path, '.pakku/server-overrides/config/rules.txt'));
    throw new Error('登记故障');
  });
  await assert.rejects(importMrpack(root, target, pack, () => true, native()), /登记故障/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'workspace.json'))), workspace);
  assert.deepEqual(await fs.readdir(path.join(root, 'packs')), ['base']);
});

test('optional 和未知加载器在调用 Pakku 前说明不能转换的原因', async t => {
  const { file } = await fixture(t);
  await fs.writeFile(file, zip({ ...original, files: [{ ...item, env: { client: 'optional' } }] }));
  await assert.rejects(inspectMrpack(file), /optional.*mods\/example/);
  await fs.writeFile(file, zip({ ...original, dependencies: { minecraft: '1.21.1', unknown: '5' } }));
  await assert.rejects(inspectMrpack(file), /加载器/);
});
