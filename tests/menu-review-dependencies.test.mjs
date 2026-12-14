import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { runIntake } from '../tools/lib/intake.mjs';
import { sha256 } from '../tools/lib/pakku.mjs';
import { reviewIntake } from '../tools/lib/review.mjs';
import { createTargetComparison } from '../tools/lib/review-target.mjs';
import { reviewFromMenu } from '../tools/menu-review.mjs';
import { dependencyPreviewFromMenu, reviewDependencyOptions } from '../tools/menu-review-dependencies.mjs';

const target = { id: 'pack', path: 'packs/pack', artifacts: ['modrinth', 'serverpack'] };
const settings = { mc_versions: ['1.21.1'], loaders: { fabric: '0.16.14' }, lockfile_version: 2 };

function sample(projects = [], platform = 'modrinth') {
  const lock = { ...settings, target: platform, projects };
  const item = {
    kind: 'mod', path: 'mods/本机改名.jar', enabled: true, sha256: sha256('jar'),
    platforms: {},
  };
  const release = { fileName: 'plates-2.jar', size: 3, gameVersions: settings.mc_versions, loaders: ['fabric'] };
  const compatibility = { minecraft: 'matches', loader: 'matches' };
  item.platforms.modrinth = { status: 'exact', compatibility, release: {
    ...release, projectId: 'Plates', versionId: 'V2', hashes: { sha1: 'a'.repeat(40), sha512: 'b'.repeat(128) },
  } };
  item.platforms.curseforge = { status: 'exact', compatibility, release: {
    ...release, projectId: '222', fileId: '333', hashes: { sha1: 'a'.repeat(40) },
  } };
  item.comparison = createTargetComparison({ lock, mapping: [], config: {} }, target)(item, item.platforms);
  const review = { offline: false, conflicts: [], items: [item],
    target: { ...target, platform, mcVersions: lock.mc_versions, loaders: lock.loaders } };
  return { item, review };
}

const old = {
  type: 'MOD', pakku_id: 'old', id: { modrinth: 'Plates' },
  files: [{ type: 'modrinth', id: 'V1', file_name: 'plates-1.jar' }],
};
const add = { type: 'dependency', action: 'add', platform: 'modrinth', path: 'mods/本机改名.jar' };

test('对照只提供启用、未锁定且有精确兼容发布文件的 Mod，跳过冲突、局部适配和已覆盖条目', () => {
  for (const change of [
    (item, review) => { review.offline = true; },
    (item, review) => { review.target.id = 'elsewhere'; },
    (item, review) => { review.conflicts = [{ files: [{ sha256: item.sha256, path: item.path }] }]; },
    item => { item.enabled = false; },
    item => { item.path += '.disabled'; },
    item => { item.kind = 'resourcepack'; },
    item => { item.comparison.status = 'locked'; },
    item => { item.comparison.mappings = [{ state: 'different' }]; },
    item => { item.platforms.modrinth.status = 'unverified'; },
    item => { item.platforms.modrinth.compatibility.minecraft = 'partial'; },
    item => { item.platforms.modrinth.compatibility.loader = 'unknown'; },
    item => { delete item.platforms.modrinth.release.hashes.sha512; },
    item => { delete item.platforms.modrinth.release.versionId; },
    item => { item.platforms.modrinth.release.fileName = 'pack.zip'; },
  ]) {
    const { item, review } = sample();
    change(item, review);
    assert.deepEqual(reviewDependencyOptions(review, target), [], change.toString());
  }
});

test('同内容只保留一个启用副本，同项目存在多个版本时不替用户挑选版本', () => {
  const { item, review } = sample();
  review.items.unshift({ ...item, enabled: false, path: 'mods/old.jar.bak' });
  review.items.push({ ...item, path: 'mods/copy.jar' });
  assert.deepEqual(reviewDependencyOptions(review, target).map(r => r.operation), [add]);
  const other = structuredClone(item);
  other.path = 'mods/plates-3.jar';
  other.sha256 = sha256('new');
  other.platforms.modrinth.release.versionId = 'V3';
  review.items.push(other);
  assert.deepEqual(reviewDependencyOptions(review, target), []);
});

test('更新必须对应原平台的唯一锁项目，双平台文件分别核对后才提供同一项', () => {
  const other = { type: 'MOD', pakku_id: 'other', id: { curseforge: '222' },
    files: [{ type: 'curseforge', id: '111', file_name: 'plates-1.jar' }] };
  const dual = { ...old, id: { ...old.id, ...other.id }, files: [...old.files, ...other.files] };
  const update = { ...add, action: 'update', from: 'old' };
  const both = { ...target, artifacts: ['modrinth', 'curseforge'] };
  const cf = { ...target, artifacts: ['curseforge'] };
  assert.deepEqual(reviewDependencyOptions(sample([old]).review, target)[0].operation, update);
  const sameRelease = sample([old]);
  sameRelease.item.comparison.lockMatches[0].sameReleaseId = true;
  assert.deepEqual(reviewDependencyOptions(sameRelease.review, target), []);
  assert.deepEqual(reviewDependencyOptions(sample([other]).review, target), []);
  assert.deepEqual(reviewDependencyOptions(sample([old]).review, cf), []);
  assert.deepEqual(reviewDependencyOptions(sample([other], 'curseforge').review, cf)[0].operation,
    { ...update, from: 'other', platform: 'curseforge' });
  assert.deepEqual(reviewDependencyOptions(sample([old, other], 'multiplatform').review, both), []);
  const one = sample([dual]);
  delete one.item.platforms.curseforge;
  one.item.comparison.lockMatches = one.item.comparison.lockMatches.filter(f => f.platform === 'modrinth');
  assert.deepEqual(reviewDependencyOptions(one.review, target), []);
  const { item, review } = sample([dual], 'multiplatform');
  const [row] = reviewDependencyOptions(review, both);
  assert.deepEqual(row.operation, update);
  assert.deepEqual(Object.keys(row.releases), ['modrinth', 'curseforge']);
  item.platforms.curseforge.release.hashes.sha1 = 'c'.repeat(40);
  assert.deepEqual(reviewDependencyOptions(review, both), []);
  delete item.platforms.curseforge;
  assert.deepEqual(reviewDependencyOptions(review, both), []);
});

test('选择实机 JAR 可直接预览对应发布文件，保留勾选、取消和源文件复核，不改原锁', async t => {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'packsmith-reviewed-'));
  t.after(temp.remove);
  const root = await fs.realpath(temp.path);
  const put = async (name, bytes) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  await put('workspace.json', JSON.stringify({ targets: [target] }));
  await put('packs/pack/pakku.json', JSON.stringify({ name: 'Example', version: '1' }));
  const lock = JSON.stringify({ ...settings, target: 'modrinth', projects: [] });
  await put('packs/pack/pakku-lock.json', lock);
  await put('.cache/pakku-1.5.0.jar', 'fake');
  await put('toolchain.json', JSON.stringify({ pakku: { version: '1.5.0', sha256: sha256('fake'),
    url: 'https://example.test/pakku.jar' } }));
  const jar = zipSync({ 'fabric.mod.json': Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'plates', version: '2' })) });
  await put('game/' + add.path, jar);
  const { items: [file] } = await runIntake(root, path.join(root, 'game'));
  const hashes = { sha1: file.sha1, sha512: file.sha512 };
  const review = await reviewIntake(root, target, { curseforgeKey: '', fetchImpl: async url => {
    assert.match(url, /version_files$/);
    return Response.json({ [file.sha512]: { project_id: 'Plates', id: 'V2', version_number: '2',
      loaders: ['fabric'], game_versions: ['1.21.1'], files: [{ filename: 'plates-2.jar', size: file.size, hashes }] } });
  } });
  const rows = reviewDependencyOptions(review, target);
  const steps = ['REVIEW MODE', 'REVIEW ACTION', 'REVIEW DEPS', 'REVIEW ACTION', 'REVIEW MODE'];
  await reviewFromMenu(root, target, {
    write() {},
    choose(_, labels, { section }) {
      assert.equal(section, steps.shift());
      if (steps.length < 2) return null;
      if (section === 'REVIEW MODE') {
        assert.match(labels[0], /使用已有审查/);
        return 0;
      }
      assert.ok(labels.includes('从实机采纳依赖'));
      return labels.indexOf('从实机采纳依赖');
    },
    chooseMany(_, labels, { section }) {
      assert.equal(section, steps.shift());
      assert.deepEqual(labels, ['新增  plates-2.jar']);
      return null;
    },
  }, () => assert.fail('取消时无需 Pakku'));
  assert.deepEqual(steps, []);
  const selected = new Set();
  const commands = [];
  const execute = async (java, args, { cwd }) => {
    commands.push(args.slice(6));
    const changed = { ...old, files: [{ ...old.files[0], id: 'V2', file_name: 'plates-2.jar', size: file.size, hashes }] };
    await fs.writeFile(path.join(cwd, 'pakku-lock.json'), JSON.stringify({ ...JSON.parse(lock), projects: [changed] }));
    return { code: 0, stdout: '', stderr: '' };
  };
  let choices = 0;
  const ui = {
    chooseMany(title, labels, { descriptions, initiallyChecked }) {
      assert.deepEqual(labels, ['新增  plates-2.jar']);
      assert.match(descriptions[0].meta.join(' '), /本机改名.*Modrinth.*Plates.*V2/);
      assert.deepEqual(initiallyChecked, choices++ ? [0] : []);
      return [0];
    },
    progress(title, run) { return run(new AbortController().signal, () => {}); },
  };
  const preview = (menu = ui, ready = () => true) =>
    dependencyPreviewFromMenu(root, target, review, menu, ready, selected, rows, { execute });
  assert.equal(await preview({ chooseMany: () => null }, () => assert.fail()), null);
  assert.equal(await preview(ui, () => false), null);
  assert.deepEqual([...selected], [add.path]);
  await assert.rejects(preview({ ...ui, progress: (_, run) => run(AbortSignal.abort()) }), { name: 'AbortError' });
  assert.equal(commands.length, 0);
  const result = await preview();
  assert.deepEqual(commands, [['add', 'prj', '--mr', 'Plates:V2']]);
  assert.deepEqual(result.plan.features.flatMap(f => f.operations), [add]);
  assert.equal(result.plan.dependencies.changes[0].after.files[0].fileId, 'V2');
  await assert.rejects(dependencyPreviewFromMenu(root, target, { ...review, scanId: 'earlier' }, ui,
    () => true, selected, rows, { execute }), /审查已更换/);
  await put('game/' + add.path, 'changed');
  await assert.rejects(preview(), /变化|重新采集/);
  assert.equal(commands.length, 1);
  assert.equal(await fs.readFile(path.join(root, 'packs/pack/pakku-lock.json'), 'utf8'), lock);
});
