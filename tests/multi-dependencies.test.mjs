import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyMultiDependencies, compareDependencies, prepareMultiDependencies } from '../tools/lib/multi-dependencies.mjs';
import { sha256 } from '../tools/lib/pakku.mjs';

const hashes = { sha512: 'a'.repeat(128) };
const search = id => ({ id, platform: 'modrinth', type: 'MOD', name: id });
function project(id, version = 'old', extra = {}) {
  return { pakku_id: 'local-' + id, type: 'MOD', name: { modrinth: id }, id: { modrinth: id },
    files: [{ type: 'modrinth', parent_id: id, id: version, file_name: id + '-' + version + '.jar',
      hashes, size: 123, date_published: '2025-01-01' }], ...extra };
}

async function fixture(t, groups) {
  const temp = await fs.mkdtempDisposable(path.join(await fs.realpath(os.tmpdir()), 'Packsmith 多版本 '));
  t.after(temp.remove);
  const root = temp.path;
  const file = (i, name = 'pakku-lock.json') => path.join(root, 'packs', 'v' + i, name);
  const read = (i, name) => fs.readFile(file(i, name), 'utf8');
  const locked = async i => JSON.parse(await read(i)).projects;
  const targets = [];
  for (const [i, projects] of groups.entries()) {
    const id = 'v' + i;
    targets.push({ id, path: 'packs/' + id, artifacts: ['modrinth'] });
    await fs.mkdir(path.dirname(file(i)), { recursive: true });
    await fs.writeFile(file(i, 'pakku.json'), JSON.stringify({ name: id, version: '1' }));
    await fs.writeFile(file(i), JSON.stringify({ target: 'modrinth', lockfile_version: 2, projects,
      mc_versions: ['26.' + (i + 2)], loaders: { [i === 2 ? 'neoforge' : 'fabric']: '1' } }));
  }
  await fs.writeFile(path.join(root, 'workspace.json'), JSON.stringify({ targets }));
  await fs.mkdir(path.join(root, '.cache'));
  await fs.writeFile(path.join(root, '.cache/pakku-1.5.0.jar'), 'fixture');
  await fs.writeFile(path.join(root, 'toolchain.json'), JSON.stringify({ pakku: { version: '1.5.0',
    url: 'https://example.test/pakku.jar', sha256: sha256('fixture') } }));
  const queried = [], commands = [];
  const fetchImpl = async url => {
    const id = url.pathname.split('/')[3];
    const [mc] = JSON.parse(url.searchParams.get('game_versions'));
    const [loader] = JSON.parse(url.searchParams.get('loaders'));
    queried.push([id, mc, loader]);
    if (id === 'Fail') return new Response(null, { status: 503 });
    const release = mc.replace('.', '') + loader;
    const stable = { project_id: id, id: release, version_type: 'release', date_published: '2026-02-01',
      loaders: [loader], game_versions: [mc], files: [{ filename: id + '-' + release + '.jar', hashes, size: 123 }] };
    const beta = { ...stable, id: 'beta', version_type: 'beta', date_published: '2026-03-01' };
    return Response.json(id === 'OnlyBeta' || (id === 'Build' && mc === '26.3') ? [beta] : [beta, stable]);
  };
  const execute = async (_, args, { cwd }) => {
    assert.equal(path.relative(root, cwd).split(path.sep)[0], '.work');
    const filename = path.join(cwd, 'pakku-lock.json');
    const doc = JSON.parse(await fs.readFile(filename));
    const [id, version] = args.at(-1).split(':');
    commands.push([doc.mc_versions[0], args.slice(6)]);
    const old = doc.projects.find(p => p.id.modrinth === id);
    if (args.includes('rm')) doc.projects = doc.projects.filter(p => p !== old);
    else if (old) old.files = project(id, version).files;
    else doc.projects.push(project(id, version));
    await fs.writeFile(filename, JSON.stringify(doc));
    return { code: 0, stdout: '', stderr: '' };
  };
  const prepare = async (comparison, action, selected, options = {}) => {
    const batch = await prepareMultiDependencies(root, comparison, action, selected, { execute, fetchImpl, ...options });
    t.after(batch.dispose);
    return batch;
  };
  return { root, targets, file, read, locked, queried, commands, execute, prepare };
}

test('比较依赖只看平台和项目 ID，区分同名替代项、跨平台同 ID 和读取失败', async t => {
  const a = project('42');
  const b = project('42', 'another', { pakku_id: 'different', name: { modrinth: '已改名' } });
  const alt = project('Alt', 'old', { name: a.name, pakku_id: a.pakku_id });
  const curse = project('42', 'old', { id: { modrinth: null, curseforge: 42 } });
  const curseText = project('42', 'old', { id: { curseforge: '42' } });
  const { root, targets, file } = await fixture(t, [[a], [b], [alt], [curse], [], [curseText]]);
  await fs.writeFile(file(4), '{');
  const { instances, rows } = await compareDependencies(root, targets);
  assert.ok(instances[4].error);
  assert.deepEqual(rows.map(row => [row.platform, row.id, row.entries.map(e => e.target.id)]), [
    ['modrinth', '42', ['v0', 'v1']], ['modrinth', 'Alt', ['v2']], ['curseforge', '42', ['v3', 'v5']],
  ]);
  assert.equal(rows[0].entries[1].project.files[0].fileId, 'another');
  await assert.rejects(compareDependencies(root, [targets[0], targets[0]]), /一次/);
});

test('同一锁内未填写的另一平台 ID 不会被当成同一项目', async t => {
  const group = ['One', 'Two'].map(id => project(id, 'old', { id: { modrinth: id, curseforge: null } }));
  const { root, targets, prepare, locked } = await fixture(t, [group, group]);
  const comparison = await compareDependencies(root, targets);
  assert.deepEqual(comparison.rows.map(row => row.id), ['One', 'Two']);
  const batch = await prepare(comparison, 'remove', [comparison.rows[0]]);
  assert.deepEqual(batch.results.map(r => r.status), ['ready', 'ready']);
  await applyMultiDependencies(root, batch, ['v0']);
  assert.deepEqual(await locked(0), [group[1]]);
  assert.deepEqual(await locked(1), group);
});

test('从对照行添加缺项，逐实例选择兼容稳定版，部分批准保留替代项和未选实例', async t => {
  const alt = project('Alt', 'old', { name: { modrinth: 'Build' } });
  const { root, targets, read, locked, queried, prepare } = await fixture(t, [[alt], [], [], [project('Build')], []]);
  const original = await Promise.all(targets.map((_, i) => read(i)));
  const comparison = await compareDependencies(root, targets.slice(0, 4));
  const row = comparison.rows.find(r => r.id === 'Build');
  const batch = await prepare(comparison, 'add', [row]);
  assert.deepEqual(queried, [['Build', '26.2', 'fabric'], ['Build', '26.3', 'fabric'], ['Build', '26.4', 'neoforge']]);
  assert.deepEqual(batch.results.map(r => r.status), ['ready', 'skipped', 'ready', 'skipped']);
  assert.equal(batch.results[1].issues[0].status, '暂无适配');
  assert.equal(batch.results[3].issues[0].status, '已跳过');
  assert.match(await fs.readFile(batch.results[0].preview.diffPath, 'utf8'), /Build-262fabric.jar/);
  assert.match(await fs.readFile(batch.results[2].preview.diffPath, 'utf8'), /Build-264neoforge.jar/);
  await assert.rejects(applyMultiDependencies(root, batch, ['v0', 'v1']), /预览/);
  assert.deepEqual(await Promise.all(targets.map((_, i) => read(i))), original);
  assert.deepEqual(await applyMultiDependencies(root, batch, ['v0']), [{ target: targets[0], status: 'applied' }]);
  assert.deepEqual(await locked(0), [alt, project('Build', '262fabric')]);
  for (const i of [1, 2, 3, 4]) assert.equal(await read(i), original[i]);
});

test('批量更新复用固定策略和当前实例的 Pakku ID，显示查询失败并只预览可更新项目', async t => {
  const fixed = project('Fixed', 'old', { update_strategy: 'NONE' });
  const failed = project('Fail');
  const a = project('A', 'old', { pakku_id: 'local-B' });
  const { root, targets, prepare, queried, locked } = await fixture(t, [
    [project('A'), project('B'), failed, fixed], [a, failed], [failed],
  ]);
  const comparison = await compareDependencies(root, targets);
  const batch = await prepare(comparison, 'update', comparison.rows);
  assert.deepEqual(batch.results.map(r => r.status), ['ready', 'ready', 'failed']);
  assert.deepEqual(batch.results[0].issues.map(i => i.status), ['查询失败', '已固定']);
  assert.equal(queried.some(([id]) => id === 'Fixed'), false);
  assert.deepEqual(batch.results[0].preview.changes.map(c => c.name), ['A', 'B']);
  assert.equal(batch.results[1].preview.changes[0].before.pakkuId, 'local-B');
  const results = await applyMultiDependencies(root, batch, ['v0', 'v1']);
  assert.deepEqual(results.map(r => r.status), ['applied', 'applied']);
  assert.deepEqual(await locked(0), [project('A', '262fabric'), project('B', '262fabric'), failed, fixed]);
  assert.deepEqual((await locked(1)).map(p => p.files[0].id), ['263fabric', 'old']);
  assert.deepEqual(await locked(2), [failed]);
});

test('离线批量移除按实例检查依赖，跨平台同一锁条目只移除一次', async t => {
  const dual = project('Lib', 'old', { id: { modrinth: 'Lib', curseforge: '20' } });
  const user = project('User', 'old', { pakku_links: [dual.pakku_id] });
  const { root, targets, prepare, queried, commands, locked } = await fixture(t, [[dual, user], [dual], [project('Alt')]]);
  const comparison = await compareDependencies(root, targets);
  const batch = await prepare(comparison, 'remove', comparison.rows.filter(r => r.id !== 'User' && r.id !== 'Alt'));
  assert.deepEqual(batch.results.map(r => r.status), ['failed', 'ready', 'skipped']);
  assert.match(batch.results[0].error, /仍依赖/);
  assert.deepEqual(commands, [['26.3', ['rm', '--no-deps', '--', 'Lib']]]);
  assert.deepEqual(queried, []);
  await applyMultiDependencies(root, batch, ['v1']);
  assert.deepEqual(await locked(0), [dual, user]);
  assert.deepEqual(await locked(1), []);
  assert.deepEqual(await locked(2), [project('Alt')]);
});

test('不同平台的 ID 同为 42，Pakku 连带删除未选项目时阻止写入', async t => {
  const mr = project('42');
  const cf = project('Another', 'old', { id: { modrinth: null, curseforge: 42 },
    files: [{ ...mr.files[0], type: 'curseforge', id: 954 }] });
  const { root, targets, prepare, locked, file } = await fixture(t, [[mr, cf]]);
  const doc = JSON.parse(await fs.readFile(file(0)));
  await fs.writeFile(file(0), JSON.stringify({ ...doc, target: 'multiplatform' }));
  const comparison = await compareDependencies(root, targets);
  const remove = [comparison.rows.find(row => row.platform === 'modrinth')];
  const bad = await prepare(comparison, 'remove', remove, {
    async execute(_, args, { cwd }) {
      assert.equal(args.at(-1), '42');
      await fs.writeFile(path.join(cwd, 'pakku-lock.json'), JSON.stringify({ ...doc, target: 'multiplatform', projects: [] }));
      return { code: 0 };
    },
  });
  assert.equal(bad.results[0].status, 'failed');
  assert.match(bad.results[0].error, /意外移除.*local-Another/);
  await assert.rejects(applyMultiDependencies(root, bad, ['v0']), /预览/);
  assert.deepEqual(await locked(0), [mr, cf]);
  const good = await prepare(comparison, 'remove', remove);
  assert.deepEqual(await applyMultiDependencies(root, good, ['v0']), [{ target: targets[0], status: 'applied' }]);
  assert.deepEqual(await locked(0), [cf]);
});

test('选择后变更锁、预览后改配置或候选都只拒绝该实例，其他已批准实例可独立写入', async t => {
  const { root, targets, file, read, locked, prepare } = await fixture(t, [[], [], [], []]);
  const comparison = await compareDependencies(root, targets);
  await fs.appendFile(file(0), ' ');
  const batch = await prepare(comparison, 'add', [search('A'), search('B')]);
  assert.match(batch.results[0].error, /锁文件已变化/);
  await fs.appendFile(file(1, 'pakku.json'), ' ');
  await fs.appendFile(path.join(batch.results[2].preview.staged, 'pakku-lock.json'), ' ');
  const results = await applyMultiDependencies(root, batch, ['v1', 'v2', 'v3']);
  assert.deepEqual(results.map(r => r.status), ['failed', 'failed', 'applied']);
  assert.match(results[0].error, /配置已变化/);
  assert.match(results[1].error, /候选与批准哈希不符/);
  assert.ok((await read(0)).endsWith(' '));
  for (const i of [0, 1, 2]) assert.deepEqual(await locked(i), []);
  assert.deepEqual((await locked(3)).map(p => p.id.modrinth), ['A', 'B']);
});

test('拒绝复用同一 Pakku ID 替换项目，取消后清除先前的全部预览', async t => {
  const prior = project('Alt', 'old', { pakku_id: 'local-A' });
  const { root, targets, prepare, locked, execute } = await fixture(t, [[prior], []]);
  const comparison = await compareDependencies(root, targets);
  const batch = await prepare(comparison, 'add', [search('A')], {
    async execute(...params) {
      const file = path.join(params[2].cwd, 'pakku-lock.json');
      const lock = JSON.parse(await fs.readFile(file));
      lock.projects = [];
      await fs.writeFile(file, JSON.stringify(lock));
      return execute(...params);
    },
  });
  assert.match(batch.results[0].error, /替换原有平台项目/);
  assert.equal(batch.results[1].status, 'ready');
  await batch.dispose();
  const stop = new AbortController();
  let count = 0;
  await assert.rejects(prepare(comparison, 'add', [search('B')], {
    signal: stop.signal, execute(...params) { if (++count === 2) stop.abort(); return execute(...params); },
  }), { name: 'AbortError' });
  assert.equal(count, 2);
  assert.deepEqual(await fs.readdir(path.join(root, '.work')), []);
  assert.deepEqual(await locked(0), [prior]);
  assert.deepEqual(await locked(1), []);
});
