import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyDependencyPreview, prepareDependencyPreviews } from '../tools/lib/dependency-preview.mjs';
import { sha256 } from '../tools/lib/pakku.mjs';

const hashes = { sha512: 'a'.repeat(128), sha1: 'b'.repeat(40) };
const item = { platform: 'modrinth', id: 'Map', name: '地图', type: 'MOD' };
const version = { ...item, releaseId: 'V1' };

function project(id, release = 'V0', platform = 'modrinth') {
  return { type: 'MOD', id: { [platform]: id }, pakku_id: 'local-' + id, name: { [platform]: id },
    files: [{ id: release, parent_id: id, type: platform, file_name: id + '-' + release + '.jar', size: 16,
      hashes, date_published: '2026-01-01' }] };
}

async function fixture(t, groups = [[]], platform = 'modrinth') {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'Packsmith 依赖预览 '));
  t.after(temp.remove);
  const root = await fs.realpath(temp.path);
  const targets = groups.map((_, i) => ({ id: 't' + i, path: 'packs/t' + i, artifacts: [platform] }));
  const file = (i, name = 'pakku-lock.json') => path.join(root, targets[i].path, name);
  const lock = async i => JSON.parse(await fs.readFile(file(i)));
  for (const [i, projects] of groups.entries()) {
    await fs.mkdir(path.join(root, targets[i].path), { recursive: true });
    await fs.writeFile(file(i, 'pakku.json'), JSON.stringify({ name: '示例', version: '1' }));
    await fs.writeFile(file(i), JSON.stringify({ target: platform, lockfile_version: 2,
      mc_versions: ['26.' + (i + 2)], loaders: { fabric: '1' }, projects }));
  }
  const workspace = path.join(root, 'workspace.json');
  await fs.writeFile(workspace, JSON.stringify({ targets }));
  const cached = path.join(root, '.cache/pakku-1.5.0.jar');
  await fs.mkdir(path.dirname(cached));
  await fs.writeFile(cached, 'fixture');
  await fs.writeFile(path.join(root, 'toolchain.json'), JSON.stringify({ pakku: {
    version: '1.5.0', url: 'https://example.test/pakku.jar', sha256: sha256('fixture'),
  } }));
  const fetchImpl = async url => {
    if (platform === 'curseforge') return Response.json({ data: [{ modId: 42, id: 9, fileName: '42-9.jar',
      fileLength: 16, hashes: [{ algo: 1, value: hashes.sha1 }], gameVersions: ['26.2', 'Fabric'], releaseType: 2 }] });
    const id = url.pathname.split('/')[3];
    const [mc] = JSON.parse(url.searchParams.get('game_versions'));
    if (id === 'Broken') return new Response(null, { status: 503 });
    const release = (v, channel) => ({ id: v, project_id: id, loaders: ['fabric'], game_versions: [mc],
      version_type: channel, date_published: '2026-02-01', files: [{ filename: id + '-' + v + '.jar', size: 16, hashes }] });
    return Response.json([release('V2', 'release'), ...(mc === '26.2' ? [release('V1', 'beta')] : [])]);
  };
  const execute = async (_, args, { cwd }) => {
    const staged = path.join(cwd, 'pakku-lock.json');
    const current = JSON.parse(await fs.readFile(staged));
    const [id, v] = args.at(-1).split(':');
    current.projects = current.projects.filter(p => p.id[platform] !== id);
    if (!args.includes('rm')) current.projects.push(project(id, v, platform));
    await fs.writeFile(staged, JSON.stringify(current));
    return { code: 0 };
  };
  const prepare = (action, projects, options) => prepareDependencyPreviews(root, targets, action, projects,
    { fetchImpl, execute, curseforgeKey: 'fixture', ...options });
  return { root, file, lock, targets, cached, prepare, workspace };
}

test('指定发布 ID 逐实例预览，版本不适配时拒绝替换为最新版，仅批准成功的预览', async t => {
  const { root, targets, prepare, cached, lock } = await fixture(t, [[], []]);
  const [first, second] = await prepare('add', [version]);
  assert.equal(first.status, 'ready');
  assert.equal(second.status, 'failed');
  assert.match(second.error, /指定发布文件.*V1/);
  const { directory, id, diffPath } = first.preview;
  assert.equal(directory, path.join(root, '.work/dependencies', id));
  assert.equal(sha256(await fs.readFile(path.join(directory, 'plan.json'))), id);
  assert.match(await fs.readFile(diffPath, 'utf8'), /Map-V1.jar/);
  assert.deepEqual((await lock(0)).projects, []);
  assert.deepEqual(await fs.readdir(path.join(root, '.work')), ['dependencies']);
  await fs.unlink(cached);
  await assert.rejects(applyDependencyPreview(root, targets[1], id), /另一个实例/);
  const module = new URL('../tools/lib/dependency-preview.mjs', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e',
    'import {applyDependencyPreview} from ' + JSON.stringify(module) +
    '; await applyDependencyPreview(process.cwd(), undefined, process.argv[1]);', id], { cwd: root, windowsHide: true });
  assert.equal((await applyDependencyPreview(root, targets[0], id)).alreadyApplied, true);
  assert.deepEqual((await lock(0)).projects, [project('Map', 'V1')]);
  assert.deepEqual((await lock(1)).projects, []);
  for (const dir of ['.intake', 'dist']) await assert.rejects(fs.access(path.join(root, dir)), { code: 'ENOENT' });
});

test('预览编号绑定候选锁、差异、清单、登记与批准前的配置和锁', async t => {
  const { root, targets, prepare, file, workspace, lock } = await fixture(t, [[project('Map')]]);
  const [{ preview }] = await prepare('remove', [item], { fetchImpl: () => assert.fail('移除不查询平台') });
  const apply = () => applyDependencyPreview(root, undefined, preview.id);
  for (const [name, pattern] of [
    ['plan.json', /预览内容已变化/], ['changes.diff', /差异已变化/], ['pakku-lock.json', /候选锁文件已变化/],
    [file(0), /正式文件与批准时不一致/], [file(0, 'pakku.json'), /配置已变化/],
  ]) {
    const location = path.resolve(preview.directory, name);
    const original = await fs.readFile(location);
    await fs.appendFile(location, '\n');
    await assert.rejects(apply(), pattern);
    await fs.writeFile(location, original);
  }
  await assert.rejects(applyDependencyPreview(root, targets[0], '../' + preview.id), /完整/);
  await fs.writeFile(workspace, JSON.stringify({ targets: [{ ...targets[0], artifacts: ['serverpack'] }] }));
  await assert.rejects(apply(), /实例定义已变化/);
  assert.deepEqual((await lock(0)).projects, [project('Map')]);
  await fs.writeFile(workspace, JSON.stringify({ targets }));
  assert.equal((await apply()).alreadyApplied, false);
  assert.deepEqual((await lock(0)).projects, []);
});

test('检查全部时按实例筛选更新，区分已固定、无更新、查询失败和空锁', async t => {
  const pinned = { ...project('Pinned'), update_strategy: 'NONE' };
  const { prepare, root, lock } = await fixture(t, [[pinned, project('Map')], [project('Map', 'V2')], [project('Broken')], []]);
  await assert.rejects(prepare('update', []), /选择依赖/);
  const result = await prepare('update', [], { updateAll: true });
  assert.deepEqual(result.map(r => r.status), ['ready', 'skipped', 'failed', 'skipped']);
  assert.equal(result[0].issues[0].status, '已固定');
  assert.equal(result[1].issues[0].status, '无更新');
  assert.equal(result[2].issues[0].status, '查询失败');
  assert.equal(result[2].issues[0].projects.modrinth, 'Broken');
  assert.equal(result[2].issues[0].pakkuId, 'local-Broken');
  assert.equal(result[3].preview, undefined);
  await applyDependencyPreview(root, undefined, result[0].preview.id);
  assert.deepEqual((await lock(0)).projects, [pinned, project('Map', 'V2')]);
  assert.equal((await prepare('update', [{ platform: 'modrinth', id: 'Map', releaseId: 'V2' }]))[0].status, 'skipped');
});

test('同一项目不得指定两种版本，移除不接受发布文件，显式版本可更新非稳定版', async t => {
  const { prepare, root, lock } = await fixture(t, [[project('Map'), project('Other')]]);
  await assert.rejects(prepare('update', [version, item]), /不同的发布版本/);
  await assert.rejects(prepare('add', [version, { ...version, releaseId: 'V2' }]), /不同的发布版本/);
  await assert.rejects(prepare('remove', [version]), /发布文件/);
  await assert.rejects(prepare('remove', []), /选择依赖/);
  const [result] = await prepare('update', [{ platform: 'modrinth', id: 'Map', releaseId: 'V1' }]);
  assert.equal(result.status, 'ready');
  await applyDependencyPreview(root, undefined, result.preview.id);
  assert.deepEqual((await lock(0)).projects, [project('Other'), project('Map', 'V1')]);
});

test('CurseForge 精确文件使用平台数字文件 ID，不要求稳定版', async t => {
  const { prepare, root, lock } = await fixture(t, [[]], 'curseforge');
  const [mismatch] = await prepare('add', [version]);
  assert.equal(mismatch.status, 'failed');
  assert.match(mismatch.error, /发行平台不符/);
  const [{ preview }] = await prepare('add', [{ platform: 'curseforge', id: '42', type: 'MOD', releaseId: '9' }]);
  await applyDependencyPreview(root, undefined, preview.id);
  assert.deepEqual((await lock(0)).projects, [project('42', '9', 'curseforge')]);
});
