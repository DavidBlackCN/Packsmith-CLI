import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { build } from '../tools/lib/build.mjs';
import { sha256 } from '../tools/lib/pakku.mjs';

const jar = zipSync({ 'fabric.mod.json': Buffer.from('{"id":"local"}') });
const pack = zipSync({ 'pack.mcmeta': Buffer.from('{}') });
const client = { 'client-overrides/mods/local.jar': jar, 'client-overrides/resourcepacks/theme.zip': pack };
const shared = Buffer.from('common');
const server = Buffer.from('server');

async function fixture(t) {
  const temp = await fs.mkdtempDisposable(path.join(await fs.realpath(os.tmpdir()), 'Packsmith 分发 '));
  t.after(temp.remove);
  const root = temp.path;
  async function put(file, data) {
    const dest = path.join(root, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, data instanceof Uint8Array ? data : JSON.stringify(data));
  }
  await put('.cache/pakku-1.5.0.jar', jar);
  await put('toolchain.json', { pakku: { version: '1.5.0', sha256: sha256(jar), url: 'https://example.invalid/tool.jar' } });
  await put('packs/demo/pakku.json', { name: 'Demo', version: '1', overrides: ['config'] });
  await put('packs/demo/pakku-lock.json', { lockfile_version: 2, mc_versions: ['1.21.1'],
    loaders: { fabric: '0.16' }, target: 'multiplatform' });
  await put('packs/demo/config/features.toml', shared);
  await put('packs/demo/.pakku/server-overrides/config/features.toml', server);
  for (const [file, bytes] of Object.entries(client)) await put('packs/demo/.pakku/' + file, bytes);

  const json = value => Buffer.from(JSON.stringify(value));
  const correct = {
    modrinth: {
      'modrinth.index.json': json({ formatVersion: 1, game: 'minecraft', files: [],
        dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.16' } }),
      ...client, 'overrides/config/features.toml': shared, 'server-overrides/config/features.toml': server,
    },
    serverpack: { 'config/features.toml': server, 'mods/platform.jar': Buffer.from('platform') },
    curseforge: {
      'manifest.json': json({ manifestVersion: 1, minecraft: { version: '1.21.1' }, files: [] }),
      'overrides/config/features.toml': shared, 'overrides/mods/local.jar': jar, 'overrides/resourcepacks/theme.zip': pack,
    },
  };
  async function run(kind, extras = {}) {
    return build(root, { id: 'demo', path: 'packs/demo', artifacts: [kind] }, {
      async execute(_, args, { cwd }) {
        if (args.at(-1) === 'ls') return { code: 0, stdout: 'Projects total: 0' };
        assert.equal(args.at(-1), 'export');
        const filename = kind === 'modrinth' ? 'demo.mrpack' : 'demo.zip';
        const out = path.join(cwd, 'build', kind);
        await fs.mkdir(out, { recursive: true });
        await fs.writeFile(path.join(out, filename), zipSync({ ...correct[kind], ...extras }));
        return { code: 0, stdout: '[' + kind + " profile] exported to '" + filename + "'" };
      },
    });
  }
  return { root, run };
}

test('客户端 JAR 和材质包在 MRPACK 与 CurseForge 按侧别导出，服务端采用同路径的服务端配置', async t => {
  const { run } = await fixture(t);
  for (const kind of ['modrinth', 'curseforge', 'serverpack']) {
    const { report } = await run(kind);
    assert.equal(report.mapping.length, 4);
  }
  await run('serverpack', { 'mods/local.jar': zipSync({ 'server.txt': Buffer.from('different file') }) });
});

test('拒绝在错误侧别或改名后重复导出客户端资源，失败时不发布产物', async t => {
  const { root, run } = await fixture(t);
  for (const [kind, name, data] of [
    ['modrinth', 'overrides/mods/local.jar', jar],
    ['modrinth', 'server-overrides/resourcepacks/theme.zip', pack],
    ['serverpack', 'Mods/LOCAL.JAR', jar],
    ['serverpack', 'resourcepacks/renamed.zip', pack],
    ['modrinth', 'overrides/mods/different.jar', jar],
  ]) {
    await assert.rejects(run(kind, { [name]: data }), /未声明侧别|客户端专用/);
  }
  await assert.rejects(run('modrinth', { 'client-overrides/mods/local.jar': Buffer.from('changed') }), /修改覆盖资源/);
  await assert.rejects(fs.access(path.join(root, 'dist')), { code: 'ENOENT' });
});
