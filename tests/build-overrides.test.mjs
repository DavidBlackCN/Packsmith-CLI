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
  async function run(kind, extras = {}, { noServer = kind === 'curseforge', onStage, buildSignal } = {}) {
    return build(root, { id: 'demo', path: 'packs/demo', artifacts: [kind] }, {
      buildSignal, onStage,
      async execute(_, args, { cwd, onLine }) {
        if (args.at(-1) === 'ls') return { code: 0, stdout: 'Projects total: 0' };
        assert.deepEqual(args.slice(args.indexOf('export')), noServer ? ['export', '--no-server'] : ['export']);
        const filename = kind === 'modrinth' ? 'demo.mrpack' : 'demo.zip';
        const out = path.join(cwd, 'build', kind);
        await fs.mkdir(out, { recursive: true });
        await fs.writeFile(path.join(out, filename), zipSync({ ...correct[kind], ...extras }));
        const stdout = '[' + kind + " profile] exported to '" + filename + "'";
        onLine?.(stdout);
        return { code: 0, stdout };
      },
    });
  }
  async function removeServerOverride() {
    await fs.unlink(path.join(root, 'packs/demo/.pakku/server-overrides/config/features.toml'));
    delete correct.modrinth['server-overrides/config/features.toml'];
    correct.serverpack['config/features.toml'] = shared;
  }
  return { root, run, put, removeServerOverride };
}

test('仅客户端的 MRPACK 跳过服务端下载，依据配置判断锁中的旧侧别，保留服务端专用内容', async t => {
  const { run, put, removeServerOverride } = await fixture(t);
  await removeServerOverride();
  const lock = { lockfile_version: 2, mc_versions: ['1.21.1'], loaders: { fabric: '0.16' }, target: 'modrinth',
    projects: [{ id: { modrinth: 'demo' }, side: 'SERVER' }] };
  await put('packs/demo/pakku-lock.json', lock);
  await run('modrinth', {}, { noServer: false });
  await run('serverpack', {}, { noServer: false });
  await put('packs/demo/pakku.json', { name: 'Demo', version: '1', overrides: ['config'], projects: { demo: { side: 'BOTH' } } });
  const stages = [];
  const { report } = await run('modrinth', {}, { noServer: true, onStage: text => stages.push(text) });
  assert.deepEqual(report.artifacts.map(item => item.kind), ['modrinth']);
  assert.match(stages.join('\n'), /检查配置.*\nPakku 正在读取.*\n准备构建.*\n.*跳过服务端包.*\nPakku 已导出 modrinth.*\n校验归档.*\n复核源文件/);
  lock.projects[0].side = 'CLIENT';
  await put('packs/demo/pakku-lock.json', lock);
  await put('packs/demo/pakku.json', { name: 'Demo', version: '1', overrides: ['config'] });
  await run('modrinth', {}, { noServer: true });
  await run('serverpack', {}, { noServer: false });
  await put('packs/demo/pakku.json', { name: 'Demo', version: '1', overrides: ['config'], projects: { demo: { side: 'SERVER' } } });
  await run('modrinth', {}, { noServer: false });
  await run('serverpack', {}, { noServer: false });
});

test('取消构建时不发布任何产物', async t => {
  const { root, run } = await fixture(t);
  const cancel = new AbortController();
  const onStage = text => { if (text.includes('已导出')) cancel.abort(); };
  await assert.rejects(run('modrinth', {}, { onStage, buildSignal: cancel.signal }), { name: 'AbortError' });
  await assert.rejects(fs.access(path.join(root, 'dist')), { code: 'ENOENT' });
});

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
