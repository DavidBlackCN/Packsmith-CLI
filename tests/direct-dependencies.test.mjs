import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listCompatibleReleases } from '../tools/lib/dependency-catalog.mjs';
import { applyDirectDependencies, listLockedDependencies, listLockedMods, prepareDirectDependencies } from '../tools/lib/direct-dependencies.mjs';
import { runIntake } from '../tools/lib/intake.mjs';
import { reviewIntake } from '../tools/lib/review.mjs';
import { createHash } from 'node:crypto';
import { sha256 } from '../tools/lib/pakku.mjs';
import { menuDependencies } from '../tools/menu-dependencies.mjs';
import { checkUpdates } from '../tools/lib/dependency-updates.mjs';

const target = { id: 'pack', path: 'packs/pack', artifacts: ['modrinth', 'serverpack'] };
const base = { lockfile_version: 2, target: 'modrinth', mc_versions: ['1.21.1'], loaders: { fabric: '0.16' } };
const release = { projectId: 'MOD', versionId: 'V2', fileName: 'mod-2.jar', size: 28,
  hashes: { sha1: 'a'.repeat(40), sha512: 'b'.repeat(128) }, loaders: ['fabric'], gameVersions: ['1.21.1'] };
const add = { action: 'add', platform: 'modrinth', release };
function project(id = 'MOD', version = 'V2', needs = []) {
  return { pakku_id: 'local'+id, type: 'MOD', id: { modrinth: id }, slug: { modrinth: 'slug-'+id }, name: { modrinth: id },
    files: [{ type: 'modrinth', id: version, parent_id: id, file_name: id === 'MOD' ? 'mod-2.jar' : 'library.jar',
      size: release.size, hashes: release.hashes, required_dependencies: needs }] };
}
async function setup(t, projects = []) {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'packsmith-direct-mods-'));
  t.after(temp.remove);
  const root = await fs.realpath(temp.path);
  const dir = path.join(root, target.path), file = path.join(dir, 'pakku-lock.json');
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(path.join(root, '.cache'));
  await fs.writeFile(path.join(root, '.cache/pakku-1.5.0.jar'), 'sample');
  await fs.writeFile(path.join(root, 'toolchain.json'), JSON.stringify({ pakku: { version: '1.5.0',
    sha256: sha256('sample'), url: 'https://example.test/sample.jar' } }));
  await fs.writeFile(path.join(root, 'workspace.json'), JSON.stringify({ targets: [target] }));
  await fs.writeFile(path.join(dir, 'pakku.json'), JSON.stringify({ name: 'Example', version: '1' }));
  await fs.writeFile(file, JSON.stringify({ ...base, projects }));
  const lock = () => fs.readFile(file, 'utf8').then(JSON.parse);
  const command = mutate => async (java, args, { cwd }) => {
    assert.notEqual(cwd, dir);
    const staged = path.join(cwd, 'pakku-lock.json');
    const changed = JSON.parse(await fs.readFile(staged, 'utf8'));
    await mutate(changed, args.slice(6), cwd);
    await fs.writeFile(staged, JSON.stringify(changed));
    return { code: 0, stdout: '', stderr: '' };
  };
  return { root, dir, file, lock, command };
}

test('平台项目无须实例，可固定版本，查看直接和连带差异；批准只写锁文件，复用发布锁', async t => {
  const { root, dir, file, lock, command } = await setup(t);
  const execute = command((doc, args) => {
    assert.deepEqual(args, ['add', 'prj', '--mr', 'MOD:V2']);
    doc.projects.push(project('MOD', 'V2', ['LIB']), project('LIB', 'L1'));
  });
  const preview = await prepareDirectDependencies(root, target, [add], { execute });
  t.after(preview.dispose);
  assert.deepEqual((await lock()).projects, []);
  assert.deepEqual(preview.changes.map(c => [c.name,c.direct]), [['MOD',true],['LIB',false]]);
  assert.match(await fs.readFile(preview.diffPath, 'utf8'), /mod-2\.jar/);
  await fs.mkdir(path.join(root, '.work/publish'));
  const guard = path.join(root, '.work/publish/pack.lock');
  await fs.writeFile(guard, 'other');
  await assert.rejects(applyDirectDependencies(root, target, preview), /正在发布/);
  await fs.unlink(guard);
  assert.equal((await applyDirectDependencies(root, target, preview)).alreadyApplied, false);
  assert.equal(sha256(await fs.readFile(file)), preview.after);
  assert.equal((await applyDirectDependencies(root, target, preview)).alreadyApplied, true);
  const listed = await listLockedMods(root, target);
  assert.equal(listed.projects[0].slugs.modrinth, 'slug-MOD');
  assert.deepEqual(await fs.readdir(dir), ['pakku-lock.json', 'pakku.json']);
  for (const sub of ['.intake', 'dist']) await assert.rejects(fs.access(path.join(root, sub)), { code:'ENOENT' });
});

test('不批准错误版本、已被依赖的移除或 Pakku 对配置的额外写入', async t => {
  const { root, lock, command } = await setup(t, [project('LIB','L1')]);
  await assert.rejects(prepareDirectDependencies(root, target, [add], { expectedLockHash: '0'.repeat(64) }), /锁文件已变化/);
  await assert.rejects(prepareDirectDependencies(root, target, [add], { execute: command(doc => {
    doc.projects.push(project('MOD', 'V3'));
  }) }), /未锁定/);
  await assert.rejects(prepareDirectDependencies(root, target, [add], { execute: command(async (doc, args, dir) => {
    doc.projects.push(project());
    await fs.writeFile(path.join(dir,'pakku.json'), '{"name":"OTHER","version":"2"}');
  }) }), /工程配置/);
  assert.equal((await lock()).projects.length, 1);
  const dependent = project('MOD','V2',['LIB']), library = project('LIB','L1');
  dependent.name.modrinth = 'Pressure Plate Recipes';
  dependent.pakku_links = [library.pakku_id];
  library.name.modrinth = 'Recipe Library';
  const linked = await setup(t, [dependent, library]);
  const removeLibrary = { action: 'remove', from: library.pakku_id };
  await assert.rejects(prepareDirectDependencies(linked.root, target, [removeLibrary],
    { execute: () => assert.fail('须在 Pakku 清理引用前指出依赖冲突') }),
    { message: '无法移除依赖：\nPressure Plate Recipes [localMOD] 仍依赖 Recipe Library [localLIB]' });
  const both = await prepareDirectDependencies(linked.root, target, [removeLibrary, { action: 'remove', from: dependent.pakku_id }], {
    execute: linked.command((doc, args) => { doc.projects = doc.projects.filter(p => p.id.modrinth !== args.at(-1)); }),
  });
  t.after(both.dispose);
  assert.deepEqual(both.changes.map(c => c.name).sort(), ['Pressure Plate Recipes', 'Recipe Library']);
  await applyDirectDependencies(linked.root, target, both);
  assert.deepEqual((await linked.lock()).projects, []);
});

test('预览后正式配置或锁改变时重新准备，批量移除保留用户取消时的原锁', async t => {
  const { root, dir, file, command, lock } = await setup(t,[project(),project('LIB','L1')]);
  const execute = command((doc, args) => {
    assert.deepEqual(args.slice(0,3), ['rm','--no-deps','--']);
    doc.projects = doc.projects.filter(p => p.id.modrinth !== args[3]);
  });
  let gotFacts;
  const choices = [2, 0, null, null];
  let selections = 0;
  await menuDependencies(root,target,{ choose:async () => choices.shift(),
    chooseMany:async (_, labels, { initiallyChecked }) => {
      assert.deepEqual(labels, ['MOD', 'LIB']);
      if (!selections++) return [0, 1];
      assert.deepEqual(initiallyChecked, [0, 1]);
      return null;
    }, write() {}, status() {},
    confirm:async (title, {facts}) => {gotFacts = facts; return false;} },async () => true,{execute});
  assert.ok(gotFacts.some(([key,n]) => key === '直接变更' && n === 2));
  assert.equal((await lock()).projects.length,2);
  const preview = await prepareDirectDependencies(root,target,[{action:'remove',from:'localMOD'}],{execute});
  t.after(preview.dispose);
  const cfg = path.join(dir,'pakku.json'), orig = await fs.readFile(cfg);
  await fs.writeFile(cfg,'{"name":"edited","version":"1"}');
  await assert.rejects(applyDirectDependencies(root,target,preview), /配置已变化/);
  await fs.writeFile(cfg,orig);
  await fs.appendFile(file,'\n');
  await assert.rejects(applyDirectDependencies(root,target,preview), /正式文件与批准时不一致/);
  assert.equal((await lock()).projects.length,2);
});

test('导入包的侧别与固定版本规则来自 pakku.json；移除保留规则并在确认前列出', async t => {
  const { root, dir, command } = await setup(t, [project()]);
  const rules = { MOD: { side: 'CLIENT', update_strategy: 'NONE' } };
  const config = JSON.stringify({ name: 'Imported', version: '1', projects: rules });
  await fs.writeFile(path.join(dir, 'pakku.json'), config);
  const { projects } = await listLockedMods(root, target);
  assert.equal(projects[0].side, 'CLIENT');
  assert.equal(projects[0].lockSide, 'BOTH');
  assert.deepEqual(projects[0].rules, [{ key: 'MOD', ...rules.MOD }]);
  const remove = { action: 'remove', from: 'localMOD' };
  const preview = await prepareDirectDependencies(root, target, [remove], {
    execute: command(lock => { lock.projects = []; }),
  });
  t.after(preview.dispose);
  assert.deepEqual(preview.keptRules, [{ name: 'MOD', removed: true, rule: projects[0].rules[0] }]);
  await applyDirectDependencies(root, target, preview);
  assert.equal(await fs.readFile(path.join(dir, 'pakku.json'), 'utf8'), config);
});

test('从列表移除仍在使用的前置 Mod 时显示依赖方，回到原项目且不执行 Pakku', async t => {
  const { root, lock } = await setup(t, [project('MOD', 'V2', ['LIB']), project('LIB', 'L1')]);
  const choices = ['Mod', 'LIB', '移除 Mod', null, null, null];
  const errors = [];
  await menuDependencies(root, target, {
    choose(title, labels) {
      if (choices.length === 3) assert.equal(title, 'LIB');
      const choice = choices.shift();
      if (choice === null) return null;
      assert.ok(labels.includes(choice));
      return labels.indexOf(choice);
    },
    status() {}, error(text) { errors.push(text); },
  }, () => true, { execute: () => assert.fail('前置被依赖时无需执行 Pakku') });
  assert.deepEqual(choices, []);
  assert.match(errors.join('\n'), /MOD .*仍依赖 LIB/);
  assert.equal((await lock()).projects.length, 2);
});

test('批量新增由用户分别选定版本，再一次核对两项变更', async t => {
  const { root, lock, command } = await setup(t);
  const fetchImpl = async url => {
    const id = url.pathname.split('/')[3];
    if (!url.pathname.endsWith('/version')) return Response.json({ project_type: 'mod', id, title: id });
    return Response.json(['V3', 'V2'].map(version => ({ project_id: id, id: version,
      version_number: version, game_versions: ['1.21.1'], loaders: ['fabric'], dependencies: [],
      files: [{ filename: id === 'MOD' ? 'mod-2.jar' : 'library.jar', primary: true, size: 28, hashes: release.hashes }],
    })));
  };
  const chosen = [0, 1, null, 1, 0, null], commands = [], summaries = [];
  await menuDependencies(root, target, {
    choose: async (_, labels, { section, context, steps, initialIndex }) => {
      assert.ok(chosen.length);
      assert.match(context, /pack/);
      if (chosen.length === 6) {
        assert.deepEqual(labels, ['添加依赖', '检查更新', 'Mod', '资源包', '光影', '数据包', '配置管理']);
        assert.match(context, /已锁定 0 个/);
      }
      if (chosen.length === 3) assert.equal(initialIndex, 1);
      if (section === 'DEP RELEASE' && chosen.length === 2) assert.deepEqual(steps, [['MOD', 'mod-2.jar']]);
      if (chosen.length === 1) assert.match(context, /已锁定 2 个/);
      return chosen.shift();
    }, ask: async () => 'MOD,LIB',
    confirm: async (title, { facts }) => facts.some(([key, value]) => key === '直接变更' && value === 2),
    write: text => summaries.push(text), status() {},
  }, async () => true, { fetchImpl, execute: command((doc, args) => {
    commands.push(args);
    const [id, version] = args[3].split(':');
    doc.projects.push(project(id, version));
  }) });
  assert.deepEqual(commands, [['add', 'prj', '--mr', 'MOD:V2'], ['add', 'prj', '--mr', 'LIB:V3']]);
  assert.equal((await lock()).projects.length, 2);
  assert.deepEqual(chosen, []);
  assert.ok(summaries.some(text => text.includes('library.jar')));
});

test('Modrinth 查询指定项目兼容发布，只接受可固定的具体 JAR', async () => {
  const version = { project_id:'MOD',id:'V2',version_number:'2', game_versions:['1.21.1'],loaders:['fabric'],
    files:[{filename:'mod-2.jar',primary:true,size:28,hashes:release.hashes}],dependencies:[] };
  const calls=[];
  const api = async url => {
    calls.push(url.pathname);
    if (!url.pathname.endsWith('/version')) return Response.json({ project_type:'mod',id:'MOD',title:'Example' });
    assert.deepEqual(JSON.parse(url.searchParams.get('game_versions')),['1.21.1']);
    return Response.json([version,{...version,id:'other',loaders:['forge']},{...version,id:'tool',files:[{filename:'notes.md'}]}]);
  };
  const result = await listCompatibleReleases('modrinth','https://modrinth.com/mod/example',base,{ fetchImpl:api });
  assert.deepEqual(calls,['/v2/project/example','/v2/project/MOD/version']);
  assert.deepEqual(result.releases.map(r => r.versionId),['V2']);
  await assert.rejects(listCompatibleReleases('modrinth','https://example.org/mod/test',base,{fetchImpl:api}),/项目主页/);
});

test('直接浏览锁内 Mod，指定其他版本后可原地移除；从版本页返回不重复请求', async t => {
  const { root, lock, command } = await setup(t, [project('MOD', 'V1')]);
  const choices = ['Mod', 'MOD', '更新指定版本', 'V2', 'V2', 'MOD', '移除 Mod', null];
  const approvals = [false, true, true];
  let queries = 0;
  const fetchImpl = async url => {
    queries++;
    if (!url.pathname.endsWith('/version')) return Response.json({ project_type: 'mod', id: 'MOD', title: 'Example' });
    return Response.json(['V2', 'V1'].map(id => ({ project_id: 'MOD', id, version_number: id,
      game_versions: ['1.21.1'], loaders: ['fabric'], dependencies: [],
      files: [{ filename: 'mod-2.jar', primary: true, size: 28, hashes: release.hashes }],
    })));
  };
  await menuDependencies(root, target, {
    choose(_, labels, { section, descriptions }) {
      if (section === 'DEP RELEASE') assert.deepEqual(labels, ['V2']);
      if (choices.length === 3) assert.ok(descriptions[0].meta.some(text => text.includes('modrinth/V2')));
      const next = choices.shift();
      if (next === null) { assert.equal(section, 'INST DEPS'); return null; }
      assert.ok(labels.includes(next), next);
      return labels.indexOf(next);
    },
    confirm: () => approvals.shift(), write() {}, status() {},
  }, () => true, { fetchImpl, execute: command((doc, args) => {
    if (args[0] === 'rm') doc.projects = [];
    else {
      assert.equal(args.at(-1), 'MOD:V2');
      doc.projects = [project()];
    }
  }) });
  assert.equal(queries, 1);
  assert.deepEqual(approvals, []);
  assert.deepEqual((await lock()).projects, []);
});

test('CurseForge 仅向官方主机发密钥，按模组 slug 查询、遍历匹配文件分页并核对标签', async () => {
  const pages=[];
  const api = async (url,{ headers, redirect }) => {
    assert.equal(headers['x-api-key'],'secret');
    assert.equal(redirect,'error');
    assert.equal(url.hostname,'api.curseforge.com');
    if (url.pathname.endsWith('/search')) return Response.json({data:[{slug:'example',id:42,name:'Example',classId:6,gameId:432}]});
    assert.equal(url.searchParams.get('gameVersion'),'1.21.1');
    assert.equal(url.searchParams.get('modLoaderType'),'4');
    const index=Number(url.searchParams.get('index'));
    pages.push(index);
    return Response.json({data:[{modId:42,id:index+1,fileName:'mod.jar',fileLength:28,hashes:[{algo:1,value:release.hashes.sha1}],
      gameVersions:['1.21.1',index ? 'Forge':'Fabric'],dependencies:[{modId:13,relationType:3}]}],pagination:{totalCount:2}});
  };
  const result=await listCompatibleReleases('curseforge','example',base,{fetchImpl:api,curseforgeKey:'secret'});
  assert.deepEqual(pages,[0,1]);
  assert.deepEqual(result.releases.map(r=>[r.fileId,r.dependencies[0].type]),[['1','required']]);
  await assert.rejects(listCompatibleReleases('curseforge','42',base,{fetchImpl:api,curseforgeKey:''}), /CURSEFORGE_API_KEY/);
});

test('资源包、光影和数据包按各自类型锁定，采集 ZIP 时按种类和平台哈希对照', async t => {
  const { root, command, lock } = await setup(t);
  const game = path.join(root, 'game');
  const ops = [];
  for (const [folder, projectType, loader] of [['resourcepacks', 'RESOURCE_PACK', 'minecraft'], ['shaderpacks', 'SHADER', 'iris'],
    ['datapacks', 'DATA_PACK', 'datapack']]) {
    const bytes = Buffer.from(folder);
    const fileName = folder + '.zip';
    await fs.mkdir(path.join(game, folder), { recursive: true });
    await fs.writeFile(path.join(game, folder, fileName), bytes);
    ops.push({ ...add, release: { ...release, projectId: folder, projectType, fileName, size: bytes.length,
      loaders: [loader], hashes: { sha512: createHash('sha512').update(bytes).digest('hex') } } });
  }
  await fs.copyFile(path.join(game, 'resourcepacks/resourcepacks.zip'), path.join(game, 'shaderpacks/other.zip'));
  const execute = command((doc, args) => {
    const r = ops[doc.projects.length].release;
    assert.deepEqual(args, ['add', 'prj', '--type', r.projectType, '--mr', r.projectId + ':V2']);
    const p = project(r.projectId);
    Object.assign(p.files[0], { file_name: r.fileName, size: r.size, hashes: r.hashes, loaders: r.loaders, mc_versions: r.gameVersions });
    doc.projects.push({ ...p, type: r.projectType, side: 'CLIENT' });
  });
  const preview = await prepareDirectDependencies(root, target, ops, { execute });
  t.after(preview.dispose);
  assert.equal((await lock()).projects.length, 0);
  await applyDirectDependencies(root, target, preview);
  const { projects } = await listLockedDependencies(root, target);
  assert.deepEqual(projects.map(p => [p.type, p.side]), [['RESOURCE_PACK', 'CLIENT'], ['SHADER', 'CLIENT'], ['DATA_PACK', 'CLIENT']]);
  await runIntake(root, game);
  const { items } = await reviewIntake(root, target, { offline: true });
  assert.equal(items.length, 4);
  for (const { path, comparison } of items) {
    assert.equal(comparison.status, path.endsWith('other.zip') ? 'unmapped' : 'locked');
    if (comparison.status === 'locked') assert.match(comparison.recommendations[0].projectPath, /pakku-lock.json$/);
  }
  await assert.rejects(prepareDirectDependencies(root, target, [{ ...ops[0], action: 'update', from: projects[0].pakkuId,
    release: { ...ops[0].release, projectType: 'SHADER' } }], { execute }), /依赖类型/);
});

test('数据包拒绝错误的锁内类型、哈希、加载器、游戏版本和缺失的前置，不使用 Fabric 例外', async t => {
  const { root, command, lock } = await setup(t);
  const zip = { ...release, projectType: 'DATA_PACK', loaders: ['datapack'], fileName: 'world.zip' };
  for (const mutate of [
    p => { p.type = 'MOD'; },
    p => { p.files[0].hashes = { sha512: 'c'.repeat(128) }; },
    p => { p.files[0].loaders = ['fabric']; },
    p => { p.files[0].mc_versions = ['1.20.1']; },
    p => { p.files[0].required_dependencies = ['lost']; },
  ]) {
    const execute = command(doc => {
      const p = { ...project(), type: 'DATA_PACK' };
      Object.assign(p.files[0], { file_name: zip.fileName, loaders: zip.loaders, mc_versions: zip.gameVersions });
      mutate(p);
      doc.projects.push(p);
    });
    await assert.rejects(prepareDirectDependencies(root, target, [{ ...add, release: zip }], { execute }),
      /未锁定|缺少必需依赖/);
    assert.deepEqual((await lock()).projects, []);
  }
});

test('更新前核对配置，阻止连带替换已固定的依赖，取消解析后清理副本', async t => {
  const lib = project('LIB', 'V1');
  lib.name.modrinth = 'Shared Lib';
  lib.aliases = ['core'];
  const { root, dir, command, lock } = await setup(t, [lib]);
  const { configHash } = await listLockedDependencies(root, target);
  await fs.writeFile(path.join(dir, 'pakku.json'), JSON.stringify({ name: 'Pack', version: '1',
    projects: { core: { side: 'BOTH' }, sharedlib: { update_strategy: 'NONE' } } }));
  const { projects } = await listLockedDependencies(root, target);
  assert.deepEqual(projects[0].rules.map(r => r.key), ['core', 'sharedlib']);
  await assert.rejects(prepareDirectDependencies(root, target, [add], { expectedConfigHash: configHash }), /配置已变化/);
  const execute = command(doc => {
    doc.projects[0].files[0].id = 'V2';
    doc.projects.push(project('MOD', 'V2', ['LIB']));
  });
  await assert.rejects(prepareDirectDependencies(root, target, [add], { execute }), /已固定.*Shared Lib/);
  const controller = new AbortController();
  const second = { ...add, release: { ...release, projectId: 'Next' } };
  let runs = 0;
  await assert.rejects(prepareDirectDependencies(root, target, [add, second], {
    execute: command(() => runs++), signal: controller.signal,
    onProgress(done, total) { assert.deepEqual([done, total], [1, 2]); controller.abort(); },
  }), { name: 'AbortError' });
  assert.equal(runs, 1);
  assert.deepEqual((await lock()).projects, [lib]);
  assert.deepEqual(await fs.readdir(path.join(root, '.work')), []);
});

test('无关项目只接受配置明确且一致的侧别，不能夹带其他项目属性、文件或关联变动', async t => {
  const prior = { ...project('lib'), side: 'SERVER', slug: { modrinth: 'lib-slug' } };
  const { root, dir, command, lock } = await setup(t, [prior]);
  const rule = { side: 'BOTH' };
  for (const [projects, alter] of [
    [{ other: rule }], [{ lib: {} }], [{ lib: { side: 'CLIENT' } }],
    [{ lib: rule, 'lib-slug': { side: 'SERVER' } }],
    [{ lib: { side: 'ANY' } }, p => { p.side = 'ANY'; }],
    [{ lib: rule }, p => { delete p.side; }],
    [{ lib: rule }, p => { p.files[0].hashes.sha512 = '0'.repeat(128); }],
    [{ lib: rule }, p => { p.files[0].id = 'unknown'; }],
    [{ lib: rule }, p => { p.pakku_links = ['unrelated']; }],
    [{ lib: rule }, p => { p.pakku_id = 'changed'; }],
    [{ lib: rule }, p => { p.aliases = ['changed']; }],
    [{ lib: { ...rule, update_strategy: 'NONE' } }, p => { p.update_strategy = 'NONE'; }],
  ]) {
    await fs.writeFile(path.join(dir, 'pakku.json'), JSON.stringify({ name: 'Test', version: '1', projects }));
    const execute = command(doc => {
      doc.projects[0].side = 'BOTH';
      alter?.(doc.projects[0]);
      doc.projects.push(project());
    });
    await assert.rejects(prepareDirectDependencies(root, target, [add], { execute }), /无关的原锁项目/);
    assert.deepEqual((await lock()).projects, [prior]);
  }
});

test('手动更新不会隐式解除固定策略或丢失其他平台，跨平台项目留给手动核对', async t => {
  const old = project('MOD', 'V1');
  const update = { ...add, action: 'update', from: old.pakku_id };
  const both = { ...old, id: { ...old.id, curseforge: '123' },
    files: [...old.files, { ...old.files[0], type: 'curseforge', parent_id: '123', id: '99' }] };
  for (const [prior, error] of [[both, /丢失原有平台/], [{ ...old, update_strategy: 'NONE' }, /解除固定/]]) {
    const { root, command, lock } = await setup(t, [prior]);
    const state = await listLockedDependencies(root, target);
    const [row] = await checkUpdates(state.projects, state.lock, { fetchImpl: () => assert.fail('不应自动查询') });
    assert.equal(row.status, prior === both ? '待核对' : '已固定');
    await assert.rejects(prepareDirectDependencies(root, target, [update], {
      execute: command(doc => { doc.projects = [project()]; }),
    }), error);
    assert.deepEqual((await lock()).projects, [prior]);
  }
});
