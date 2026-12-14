import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectTarget } from '../tools/lib/check.mjs';
import { sha256 } from '../tools/lib/pakku.mjs';
import { applyMigration, assessMigration, planMigration, prepareMigration } from '../tools/lib/target-migration.mjs';
import { migrateFromMenu } from '../tools/menu-migration.mjs';

const source = { id: 'old', path: 'packs/old', artifacts: ['modrinth', 'serverpack'] };
const target = { ...source, id: 'new', path: 'packs/new' };
const spec = { name: '示例', version: 'A1.x', platform: 'modrinth', mc: '27.1', loader: 'quilt', loaderVersion: '用户指定' };
const hashes = { sha1: '1'.repeat(40), sha512: '2'.repeat(128) };

function project(id, version = 'old') {
  const type = id === 'Textures' ? 'RESOURCE_PACK' : 'MOD';
  return { pakku_id: version + id, type, id: { modrinth: id }, name: { modrinth: 'Name ' + id },
    files: [{ type: 'modrinth', id: version, parent_id: id, file_name: id + (type === 'MOD' ? '.jar' : '.zip'), size: 28, hashes }] };
}

async function fetchImpl(url) {
  const id = url.pathname.split('/')[3];
  const file = project(id).files[0];
  const stable = { id: 'latest', project_id: id, version_type: 'release', game_versions: ['27.1'],
    loaders: ['quilt'], files: [{ filename: file.file_name, size: file.size, hashes }] };
  if (id === 'Fail') return new Response(null, { status: 503 });
  if (id === 'NoLoader') return Response.json([{ ...stable, loaders: ['fabric'] }]);
  if (id === 'Beta') return Response.json([{ ...stable, version_type: 'beta' }]);
  return Response.json([{ ...stable, id: 'wrong', game_versions: ['26.4'] }, stable]);
}

async function setup(t, projects = []) {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'Packsmith 迁移 '));
  t.after(temp.remove);
  const root = await fs.realpath(temp.path);
  const input = path.join(root, source.path);
  const workspace = { targets: [source], defaultTarget: source.id };
  const put = async (name, data) => {
    const file = path.join(input, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof data === 'string' ? data : JSON.stringify(data));
  };
  await fs.mkdir(path.join(root, '.cache'));
  await fs.writeFile(path.join(root, '.cache/pakku-1.5.0.jar'), 'example');
  await fs.writeFile(path.join(root, 'toolchain.json'), JSON.stringify({ pakku: {
    version: '1.5.0', url: 'https://example.test/pakku.jar', sha256: sha256('example'),
  } }));
  await fs.writeFile(path.join(root, 'workspace.json'), JSON.stringify(workspace));
  await put('pakku.json', { name: spec.name, version: spec.version, overrides: ['config'], export_server_side_projects_to_client: false,
    projects: { 'Name Main': { side: 'CLIENT' }, Fixed: { update_strategy: 'NONE' } }, paths: { mods: 'local-mods' } });
  await put('pakku-lock.json', { target: 'modrinth', lockfile_version: 2, mc_versions: ['26.4'], loaders: { fabric: 'old' }, projects });
  await put('config/map.toml', 'enabled = false');
  await put('.pakku/client-overrides/mods/local.jar', '自有资源');
  await put('.pakku/server-overrides/kubejs/server_scripts/plate.js', 'recipe');
  await put('scripts/local-only.zs', 'untracked script');
  await put('build/modrinth/ignore.mrpack', 'ignored output');
  const untouched = async () => {
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'workspace.json'))), workspace);
    await assert.rejects(fs.access(path.join(root, target.path)), { code: 'ENOENT' });
  };
  const plan = options => planMigration(root, source, target, spec, { fetchImpl, ...options });
  function execute(mutate) {
    return async (_, args, { cwd }) => {
      assert.equal(path.dirname(cwd), path.join(root, '.work'));
      const lockFile = path.join(cwd, 'pakku-lock.json');
      const lock = JSON.parse(await fs.readFile(lockFile));
      assert.deepEqual(lock.mc_versions, [spec.mc]);
      assert.deepEqual(lock.loaders, { quilt: spec.loaderVersion });
      const [id, version] = args.at(-1).split(':');
      assert.equal(version, 'latest');
      (lock.projects ??= []).push(project(id, version));
      await mutate?.(lock, cwd);
      await fs.writeFile(lockFile, JSON.stringify(lock));
      return { code: 0 };
    };
  }
  return { root, put, plan, execute, untouched };
}

test('迁移按新版本和加载器查平台 ID，固定、多平台、查询失败与暂无适配逐项分开', async t => {
  const both = project('Both');
  both.files.push({ type: 'curseforge', id: '123' });
  const { plan, untouched } = await setup(t, ['Main', 'Textures', 'Fail', 'NoLoader', 'Beta', 'Fixed'].map(id => project(id)).concat(both));
  const queries = [], progress = [];
  const result = await plan({ fetchImpl: async url => {
    queries.push([url.pathname, url.searchParams.get('game_versions'), url.searchParams.get('loaders')]);
    return fetchImpl(url);
  }, onProgress: (done, total) => progress.push([done, total]) });
  assert.equal(queries.length, 5);
  assert.deepEqual(queries[0], ['/v2/project/Main/version', '["27.1"]', '["quilt"]']);
  assert.deepEqual(queries[1], ['/v2/project/Textures/version', '["27.1"]', null]);
  assert.deepEqual(progress.at(-1), [7, 7]);
  assert.deepEqual(result.available.map(row => row.release.fileName), ['Main.jar', 'Textures.zip']);
  assert.deepEqual(result.missing.map(row => row.project.name), ['Name NoLoader', 'Name Beta']);
  assert.match(result.manual[0].reason, /HTTP 503/);
  assert.match(result.manual[1].reason, /已固定/);
  assert.match(result.manual[2].reason, /多平台/);
  assert.deepEqual(result.settings, ['paths']);
  assert.deepEqual(result.unmapped, ['scripts/local-only.zs']);
  assert.deepEqual(result.files.map(f => [f.side, f.kind, f.destination]), [
    ['common', 'config', 'config/map.toml'], ['client', 'jar', 'mods/local.jar'],
    ['server', 'script', 'kubejs/server_scripts/plate.js'],
  ]);
  await untouched();
});

test('只读迁移清单给出源路径、游戏路径、目标位置和适配提示，离线时不查询平台', async t => {
  const original = project('Main');
  original.files[0].url = 'https://downloads.example.invalid/?token=private';
  const { root, put, untouched } = await setup(t, [original]);
  await put('.pakku/client-overrides/resourcepacks/我的材质.zip', 'textures');
  await put('.pakku/client-overrides/shaderpacks/day.zip', 'shaders');
  const versions = { mc: '27.1-custom', loader: 'fabric', loaderVersion: '  Preview.2  ' };
  const result = await assessMigration(root, source, versions, {
    offline: true, fetchImpl: () => assert.fail('离线评估不应联网'),
  });
  assert.deepEqual(result.source, { ...source, mcVersions: ['26.4'], loaders: { fabric: 'old' } });
  assert.deepEqual(result.spec, { ...spec, ...versions });
  assert.equal(result.offline, true);
  assert.deepEqual(result.missing, []);
  assert.match(result.manual[0].reason, /离线/);
  assert.deepEqual(result.unmapped, ['packs/old/scripts/local-only.zs']);
  assert.equal(result.files.length, 5);
  const jar = result.files.find(f => f.kind === 'jar');
  assert.equal(jar.source, 'packs/old/.pakku/client-overrides/mods/local.jar');
  assert.equal(jar.side, 'client');
  assert.equal(jar.gamePath, 'mods/local.jar');
  assert.equal(jar.destination, '.pakku/client-overrides/mods/local.jar');
  assert.equal(jar.sha256, sha256('自有资源'));
  assert.match(jar.review, /加载器/);
  assert.match(result.files.find(f => f.kind === 'resourcepack').review, /材质包/);
  assert.match(result.files.find(f => f.kind === 'shaderpack').review, /光影/);
  assert.match(result.files.find(f => f.kind === 'script').review, /事件/);
  const config = result.files.find(f => f.kind === 'config');
  assert.equal(config.source, 'packs/old/config/map.toml');
  assert.equal(config.destination, '.pakku/overrides/config/map.toml');
  assert.doesNotMatch(JSON.stringify(result), /downloads\.example|token=|\.work\/|fixture Pakku/);
  assert.deepEqual((await fs.readdir(root)).sort(), ['.cache', 'packs', 'toolchain.json', 'workspace.json']);
  await untouched();
});

test('只读评估与迁移向导按同一规则区分兼容版、缺失和失败', async t => {
  const { root, untouched } = await setup(t, ['Main', 'NoLoader', 'Fail'].map(id => project(id)));
  const result = await assessMigration(root, source, spec, { fetchImpl });
  assert.equal(result.available[0].project.projects.modrinth, 'Main');
  assert.equal(result.available[0].project.side, 'CLIENT');
  assert.equal(result.available[0].release.versionId, 'latest');
  assert.equal(result.available[0].release.fileName, 'Main.jar');
  assert.equal(result.missing[0].project.name, 'Name NoLoader');
  assert.equal(result.manual[0].queryFailed, true);
  assert.match(result.manual[0].reason, /503/);
  await untouched();
});

test('从空锁解析用户所选项目和连带依赖，按侧别复制指定文件，保留旧实例及默认值', async t => {
  const { root, plan, execute, untouched } = await setup(t, [project('Main'), project('Textures')]);
  const before = await inspectTarget(root, source);
  const preview = await prepareMigration(root, await plan(), { projects: [0], files: [1, 2] }, {
    execute: execute(lock => {
      assert.equal(lock.projects.length, 1);
      lock.projects[0].files[0].required_dependencies = ['Library'];
      lock.projects.push(project('Library', 'lib'));
    }),
  });
  assert.deepEqual(preview.changes.map(c => [c.name, c.direct, c.after.side]), [
    ['Name Main', true, 'CLIENT'], ['Name Library', false, 'BOTH'],
  ]);
  await untouched();
  assert.deepEqual(await fs.readdir(path.join(root, '.work')), []);
  const workspace = await applyMigration(root, preview);
  assert.deepEqual(workspace, { targets: [source, target], defaultTarget: 'old' });
  const next = await inspectTarget(root, target);
  assert.deepEqual(next.config.projects, { Main: { side: 'CLIENT' } });
  assert.equal(next.config.export_server_side_projects_to_client, false);
  assert.deepEqual(next.lock.projects.map(p => p.pakku_id), ['latestMain', 'libLibrary']);
  assert.deepEqual(next.lock.loaders, { quilt: spec.loaderVersion });
  assert.equal(next.mapping.length, 2);
  for (const file of preview.files) assert.equal(next.hashes['.pakku/' + file.archivePath], before.hashes[file.source]);
  assert.deepEqual((await inspectTarget(root, source)).hashes, before.hashes);
});

test('不选文件不会复制旧内容。未批准、用户取消、版本漂移或目录冲突时不写入', async t => {
  const { root, plan, put, untouched } = await setup(t, [project('Main')]);
  const controller = new AbortController();
  await assert.rejects(plan({ signal: controller.signal, fetchImpl: url => {
    controller.abort();
    return fetchImpl(url);
  } }), { name: 'AbortError' });
  const result = await plan();
  await assert.rejects(prepareMigration(root, result, { files: [9] }), /迁移选择/);
  const preview = await prepareMigration(root, result, {});
  assert.deepEqual(preview.files, []);
  assert.deepEqual(preview.changes, []);
  await put('config/map.toml', 'changed');
  await assert.rejects(applyMigration(root, preview), /原实例.*变化/);
  await untouched();
  const next = await prepareMigration(root, await plan(), {});
  await fs.mkdir(path.join(root, target.path));
  await assert.rejects(applyMigration(root, next), /路径已存在/);
  assert.deepEqual(await fs.readdir(path.join(root, target.path)), []);
});

test('迁移工作台分开显示无适配和查找失败，返回时保留选择，批准前不创建实例', async t => {
  const { root, execute, untouched } = await setup(t, ['Main', 'Textures', 'Fail', 'NoLoader'].map(id => project(id)));
  const actions = ['待核对', '平台依赖', '本地文件', '预览新实例', '本地文件', '预览新实例'];
  const log = [];
  let previews = 0;
  const ui = {
    error: text => assert.fail(text), write: text => log.push(text), status() {},
    choose(_, labels, { section, descriptions, notice }) {
      if (section === 'MIGRATE REVIEW') {
        assert.ok(labels.includes('暂无适配  Name NoLoader'));
        assert.match(descriptions[labels.indexOf('待核对  Name Fail')].detail, /503/);
        assert.ok(labels.includes('未分发  scripts/local-only.zs'));
        return null;
      }
      assert.match(notice, /1 个项目/);
      const action = actions.shift();
      const index = labels.findIndex(label => label.startsWith(action));
      assert.notEqual(index, -1, action);
      return index;
    },
    chooseMany(_, labels, { section, initiallyChecked, allowEmpty, descriptions }) {
      assert.ok(allowEmpty);
      if (section === 'MIGRATE DEPS') {
        assert.deepEqual(initiallyChecked, [0, 1]);
        return [labels.indexOf('Name Main')];
      }
      const client = labels.findIndex(label => label.includes('客户端') && label.includes('local.jar'));
      assert.notEqual(client, -1);
      assert.match(descriptions[client].detail, /本地 JAR/);
      assert.match(descriptions[client].meta.join(' '), /加载器.*packs\/old\/.*packs\/new\//);
      assert.deepEqual(initiallyChecked, previews ? [client] : []);
      return previews ? null : [client];
    },
    async confirm(_, { facts, warning }) {
      await untouched();
      assert.equal(Object.fromEntries(facts).新建目录, target.path);
      assert.match(warning, /待核对/);
      return ++previews === 2;
    },
  };
  const created = await migrateFromMenu(root, source, target, spec, ui, async () => true, { fetchImpl, execute: execute() });
  assert.deepEqual(created, target);
  assert.equal(actions.length, 0);
  const result = await inspectTarget(root, created);
  assert.deepEqual(result.mapping.map(file => file.archivePath), ['client-overrides/mods/local.jar']);
  assert.deepEqual(result.lock.projects.map(project => project.id.modrinth), ['Main']);
  assert.ok(log.some(line => line.includes('.pakku/client-overrides/mods/local.jar')));
});

test('拒绝 Pakku 解析出的错误文件、额外配置改动或自动解锁的连带依赖', async t => {
  const { root, plan, execute, untouched } = await setup(t, [project('Main'), project('Fixed')]);
  const result = await plan();
  const attempt = mutate => prepareMigration(root, result, { projects: [0] }, { execute: execute(mutate) });
  await assert.rejects(attempt(lock => { lock.projects[0].files[0].id = 'wrong'; }), /未锁定/);
  await assert.rejects(attempt((_, dir) => fs.writeFile(path.join(dir, 'pakku.json'), '{}')), /更改了新实例配置/);
  await assert.rejects(attempt(lock => {
    lock.projects[0].files[0].required_dependencies = ['Fixed'];
    lock.projects.push(project('Fixed', 'new'));
  }), /连带引入.*Name Fixed/);
  await untouched();
  assert.deepEqual(await fs.readdir(path.join(root, '.work')), []);
});
