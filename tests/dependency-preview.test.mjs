import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { confirmRuntime } from '../tools/menu-dependencies.mjs';
import { dependencyReviewText } from '../tools/lib/command-output.mjs';
import { applyDependencyPreview, prepareDependencyPreviews } from '../tools/lib/dependency-preview.mjs';
import { compareDependencies, describeComparison } from '../tools/lib/multi-dependencies.mjs';
import { assessMigration } from '../tools/lib/target-migration.mjs';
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
  return { root, file, lock, targets, cached, prepare, workspace, execute };
}

test('Higher Heights 数据包按发布 ID 预览、确认、检查更新、跨实例对照、迁移评估和移除', async t => {
  const id = 'neXxXU3U', type = 'DATA_PACK';
  const input = { ...item, type, id, name: 'Higher Heights' };
  const f = await fixture(t, [[], [project(id)]]);
  const config = { name: 'Higher', version: '1', projects: { [id]: { side: 'CLIENT' } } };
  await fs.writeFile(f.file(0, 'pakku.json'), JSON.stringify(config));
  const fetchImpl = async url => {
    assert.equal(url.searchParams.get('loaders'), '["datapack"]');
    const [mc] = JSON.parse(url.searchParams.get('game_versions'));
    return Response.json(['V2', 'V1'].map(v => ({ id: v, project_id: id, game_versions: [mc], loaders: ['datapack'],
      version_type: 'release', date_published: v === 'V2' ? '2026-04-01' : '2026-01-01',
      files: [{ filename: v + '-' + mc + '.zip', hashes, size: 16 }] })));
  };
  const run = async (action, projects, options = {}) => {
    const [result] = await prepareDependencyPreviews(f.root, [f.targets[0]], action, projects, {
      fetchImpl, execute: async (java, args, opts) => {
        const result = await f.execute(java, args, opts);
        if (args.includes('rm')) return result;
        assert.ok(args.includes('DATA_PACK'));
        const file = path.join(opts.cwd, 'pakku-lock.json');
        const doc = JSON.parse(await fs.readFile(file));
        const [p] = doc.projects;
        p.type = type;
        p.side = 'SERVER';
        Object.assign(p.files[0], { file_name: p.files[0].id + '-26.2.zip', loaders: ['datapack'], mc_versions: ['26.2'] });
        await fs.writeFile(file, JSON.stringify(doc));
        return result;
      }, ...options,
    });
    assert.equal(result.status, 'ready', result.error);
    return result.preview;
  };
  const first = await run('add', [{ ...input, releaseId: 'V1' }]);
  assert.equal(first.changes[0].after.side, 'CLIENT');
  assert.equal(first.changes[0].after.lockSide, 'SERVER');
  assert.deepEqual((await f.lock(0)).projects, []);
  assert.match(apply(f.root, first.id), /数据包.*CLIENT.*SERVER.*V1-26.2.zip/);
  const next = await run('update', [], { updateAll: true });
  assert.equal(next.changes[0].after.files[0].fileId, 'V2');
  await applyDependencyPreview(f.root, f.targets[0], next.id);
  const { rows, instances } = await compareDependencies(f.root, f.targets);
  assert.deepEqual(rows.map(row => row.type), ['DATA_PACK', 'MOD']);
  assert.deepEqual(describeComparison(rows[0], instances).missingIn, ['t1']);
  const assessment = await assessMigration(f.root, f.targets[0], { mc: '26.4', loader: 'quilt', loaderVersion: '1' }, { fetchImpl });
  assert.equal(assessment.available[0].release.fileName, 'V2-26.4.zip');
  assert.equal(assessment.available[0].project.side, 'CLIENT');
  const removed = await run('remove', [input]);
  await applyDependencyPreview(f.root, f.targets[0], removed.id);
  assert.deepEqual((await f.lock(0)).projects, []);
  assert.deepEqual(JSON.parse(await fs.readFile(f.file(0, 'pakku.json'))), config);
});

test('26.2 和 26.3 增删更新其他项目时，C2ME 与 Simple Datapacks 按配置同步并随预览批准', async t => {
  const c2me = { ...project('VSNURh3q'), slug: { modrinth: 'c2me-fabric' }, side: 'SERVER' };
  const simple = { ...project('Re6xQ62Z'), name: { modrinth: 'Simple Datapacks' }, side: 'SERVER' };
  const projects = { 'c2me-fabric': { side: 'BOTH' }, Re6xQ62Z: { side: 'BOTH' } };
  for (const action of ['add', 'remove', 'update']) {
    const prior = [c2me, simple, ...(action === 'add' ? [] : [project('Map')])];
    const f = await fixture(t, [prior, prior]);
    for (const i of [0, 1]) {
      await fs.writeFile(f.file(i, 'pakku.json'), JSON.stringify({ name: 'Test', version: '1', projects }));
    }
    const rows = await f.prepare(action, [item], { execute: async (java, args, options) => {
      const result = await f.execute(java, args, options);
      const file = path.join(options.cwd, 'pakku-lock.json');
      const lock = JSON.parse(await fs.readFile(file));
      for (const p of lock.projects.slice(0, 2)) p.side = 'BOTH';
      await fs.writeFile(file, JSON.stringify(lock));
      return result;
    } });
    for (const [i, row] of rows.entries()) {
      assert.equal(row.status, 'ready', row.error);
      assert.deepEqual((await f.lock(i)).projects, prior);
      const { id, changes, diffPath } = row.preview;
      assert.deepEqual(changes.map(c => [c.kind, c.direct]), [['update', false], ['update', false], [action, true]]);
      assert.deepEqual(changes[0].sideSync, { from: 'SERVER', to: 'BOTH', rules: ['c2me-fabric'], only: true });
      assert.deepEqual(changes[1].sideSync.rules, ['Re6xQ62Z']);
      assert.match(await fs.readFile(diffPath, 'utf8'), /SERVER[\s\S]*BOTH/);
      const output = apply(f.root, id);
      assert.match(output, /同步侧别  Simple Datapacks\s+SERVER → BOTH.*pakku\.json.*Re6xQ62Z/);
      assert.deepEqual((await f.lock(i)).projects, [{ ...c2me, side: 'BOTH' }, { ...simple, side: 'BOTH' },
        ...(action === 'remove' ? [] : [project('Map', 'V2')])]);
    }
  }
});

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

// Model the actual platform shape, including Pakku's surviving required_dependencies
// and a jar whose mod ID is unrelated to its platform project ID.
function fabricCase(mc, { zoom, actual = '0.9.2+mc26.2', depends, breaks, loaders = ['forge', 'neoforge'],
  corrupt, badHash, dangling, downgrade, rename = false } = {}) {
  const main = zoom ? 'w7ThoJFB' : 'fxxUqruK', lib = zoom ? '1eAoo2KR' : 'AANobbMI';
  const releaseId = zoom || 'LzyXnE51', other = '1vrSzlao';
  const modId = zoom ? 'yet_another_config_lib_v3' : rename ? 'another_library' : 'sodium';
  const versions = new Map(), files = new Map();
  function jar(id, projectId, spec, required = [], tags = ['fabric']) {
    const bytes = zipSync({ 'fabric.mod.json': strToU8(JSON.stringify({ schemaVersion: 1, ...spec })) });
    files.set(id, bytes);
    const hashes = { sha512: createHash('sha512').update(bytes).digest('hex') };
    const filename = projectId + '-' + id + '.jar';
    versions.set(id, { id, project_id: projectId, version_number: spec.version, loaders: tags, game_versions: [mc],
      dependencies: required.map(([project_id, version_id]) => ({ dependency_type: 'required', project_id, version_id })),
      files: [{ filename, hashes, size: bytes.length, url: 'https://cdn.modrinth.com/data/' + projectId + '/versions/' + id + '/' + filename }] });
    const p = project(projectId, id);
    Object.assign(p.files[0], { size: bytes.length, hashes: { ...hashes }, loaders: tags, required_dependencies: required.map(d => d[0]) });
    return p;
  }
  const wanted = jar('2Yom1N68', lib, { id: modId, version: '0.9.1' });
  const locked = jar('xJZxADzI', lib, { id: modId, version: actual });
  if (badHash) locked.files[0].hashes.sha512 = '1'.repeat(128);
  const source = jar(releaseId, main, { id: zoom ? 'zoomify' : 'voxy', version: zoom ? '2.17.2' : '0.2.19-beta',
    depends: depends ?? { [modId]: zoom ? '*' : ['=0.9.1', '>=0.9.2- <=0.9.2'] }, breaks },
    zoom ? [[lib], [other]] : [[lib, '2Yom1N68']], zoom ? ['fabric', 'neoforge'] : ['fabric']);
  if (dangling) source.pakku_links = [other];
  const fetchImpl = async url => {
    const [, , kind, id, route] = url.pathname.split('/');
    if (url.hostname === 'cdn.modrinth.com') {
      const bytes = files.get(route).slice();
      if (corrupt === route) bytes[0] ^= 1;
      return new Response(bytes);
    }
    if (kind === 'version') return Response.json(versions.get(id));
    if (route === 'version') return Response.json([...versions.values()].filter(v => v.project_id === id));
    assert.equal(id, other);
    return Response.json({ id, title: 'KotlinLangForge', project_type: 'mod', loaders });
  };
  const execute = async (_, args, { cwd }) => {
    const file = path.join(cwd, 'pakku-lock.json');
    const lock = JSON.parse(await fs.readFile(file));
    const [id] = args.at(-1).split(':');
    lock.projects = lock.projects.filter(p => p.id.modrinth !== id && !(downgrade && p.id.modrinth === lib));
    if (downgrade) lock.projects.push(wanted);
    lock.projects.push(id === main ? source : locked);
    await fs.writeFile(file, JSON.stringify(lock));
    return { code: 0 };
  };
  return { locked, source, wanted, options: { fetchImpl, execute },
    selected: { ...item, id: main, releaseId }, library: { ...item, id: lib, releaseId: 'xJZxADzI' } };
}

const mp = path.resolve(import.meta.dirname, '../tools/mp.mjs');
function apply(root, id, ...flags) {
  return execFileSync(process.execPath, [mp, 'deps', 'apply', '--prepared', id, ...flags], {
    cwd: root, windowsHide: true, encoding: 'utf8', stdio: 'pipe',
  });
}

test('直接新增 Zoomify，26.2 至 26.4 仅跳过已核实的跨加载器引用，原锁引用保留', async t => {
  const cases = ['2G1MPaaj', 'TmQ26dl5', '4zz5dAAC'].map((zoom, i) => fabricCase('26.' + (i + 2), { zoom }));
  const { root, targets, lock } = await fixture(t, cases.map(c => [c.locked]));
  for (const [i, c] of cases.entries()) {
    const [row] = await prepareDependencyPreviews(root, [targets[i]], 'add', [c.selected], c.options);
    assert.equal(row.status, 'ready', row.error);
    const { reviews, id } = row.preview;
    assert.equal(reviews.length, 1);
    assert.match(dependencyReviewText(reviews[0]), /跳过 KotlinLangForge.*forge\/neoforge/);
    assert.deepEqual((await lock(i)).projects, [c.locked]);
    apply(root, id);
    assert.deepEqual((await lock(i)).projects, [c.locked, c.source]);
  }
});

test('Voxy 直接新增须按预览确认，JAR 的范围允许保留 Sodium 0.9.2，不降级、不额外安装', async t => {
  const c = fabricCase('26.2');
  const { prepare, root, lock, file } = await fixture(t, [[c.locked]]);
  const [row] = await prepare('add', [c.selected], c.options);
  assert.equal(row.status, 'ready', row.error);
  const { id, reviews, directory } = row.preview;
  assert.equal(reviews.length, 1);
  assert.match(dependencyReviewText(reviews[0]), /0\.9\.1.*2Yom1N68.*0\.9\.2\+mc26\.2.*xJZxADzI.*fabric.mod.json.*>=0.9.2- <=0.9.2/);
  assert.equal(await confirmRuntime({ confirm: async () => false }, { reviews, target: row.target }), false);
  assert.throws(() => apply(root, id), /--accept-runtime/);
  assert.deepEqual((await lock(0)).projects, [c.locked]);
  const bytes = await fs.readFile(file(0));
  await fs.appendFile(file(0), ' ');
  assert.throws(() => apply(root, id, '--accept-runtime'), /不一致/);
  await fs.writeFile(file(0), bytes);
  apply(root, id, '--accept-runtime');
  assert.deepEqual((await lock(0)).projects, [c.locked, c.source]);
  await fs.appendFile(path.join(directory, 'plan.json'), ' ');
  assert.throws(() => apply(root, id, '--accept-runtime'), /预览内容已变化/);
  const [removed] = await prepare('remove', [{ ...item, id: c.library.id }], c.options);
  assert.match(removed.error, /仍依赖/);
});

test('单独更新前置或要求方时重新核实，按真实 mod ID 匹配', async t => {
  const c = fabricCase('26.2', { rename: true });
  const { prepare, root, lock } = await fixture(t, [[c.wanted, c.source]]);
  const [result] = await prepare('update', [c.library], c.options);
  assert.equal(result.status, 'ready', result.error);
  assert.throws(() => apply(root, result.preview.id), /accept-runtime/);
  apply(root, result.preview.id, '--accept-runtime');
  assert.deepEqual((await lock(0)).projects, [c.source, c.locked]);
  const old = project(c.selected.id, 'old');
  const second = await fixture(t, [[c.locked, old]]);
  const [updated] = await second.prepare('update', [c.selected], c.options);
  assert.equal(updated.status, 'ready', updated.error);
  assert.throws(() => apply(second.root, updated.preview.id), /accept-runtime/);
});

test('适用或未知加载器、失效链接、缺失声明、运行时冲突、自动降级和异常哈希均阻断', async t => {
  const zoom = '2G1MPaaj';
  for (const [options, reason] of [
    [{ zoom, loaders: ['fabric'] }, /必需依赖/], [{ zoom, loaders: [] }, /必需依赖/],
    [{ zoom, dangling: true }, /失效关联/], [{ zoom, depends: { missing: '*' } }, /必需前置/],
    [{ actual: '0.9.3' }, /未允许/], [{ depends: {} }, /未允许/],
    [{ depends: { sodium: '~0.9' } }, /无法核实/], [{ breaks: { sodium: '>=0.9.2' } }, /排斥/],
    [{ downgrade: true }, /替换已锁定/], [{ badHash: true }, /哈希/],
    [{ corrupt: 'LzyXnE51' }, /哈希/], [{ corrupt: 'xJZxADzI' }, /哈希/],
  ]) {
    const c = fabricCase('26.2', options);
    const { prepare, lock } = await fixture(t, [[c.locked]]);
    const [result] = await prepare('add', [c.selected], c.options);
    assert.equal(result.status, 'failed', JSON.stringify(options));
    assert.match(result.error, reason);
    assert.deepEqual((await lock(0)).projects, [c.locked]);
  }
});
