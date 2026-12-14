import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sha256 } from '../tools/lib/pakku.mjs';
import { manageMultiDependencies } from '../tools/menu-multi-dependencies.mjs';
import { MenuCancelled } from '../tools/menu-ui.mjs';

const hashes = { sha1: 'a'.repeat(40), sha512: 'b'.repeat(128) };
const versions = ['26.2', '26.3', '26.4'];
const targets = versions.map(id => ({ id, path: 'packs/' + id, artifacts: ['modrinth'] }));
const project = (id, file = 'old') => ({
  type: 'MOD', pakku_id: 'local' + id, id: { modrinth: id }, name: { modrinth: id === 'alt' ? 'map' : id },
  files: [{ type: 'modrinth', id: file, file_name: id + '-' + file + '.jar', size: 28, hashes,
    date_published: '2025-01-01T00:00:00Z' }],
});

async function fixture(t) {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), '多实例菜单-'));
  t.after(temp.remove);
  const root = await fs.realpath(temp.path);
  const save = (name, value) => fs.writeFile(path.join(root, name), JSON.stringify(value));
  await fs.mkdir(path.join(root, '.cache'));
  await fs.writeFile(path.join(root, '.cache/pakku-1.5.0.jar'), 'sample');
  await save('toolchain.json', { pakku: { version: '1.5.0', sha256: sha256('sample'), url: 'https://example.test/sample' } });
  await save('workspace.json', { targets });
  const groups = [[project('map')], [project('alt')], []];
  for (const [i, target] of targets.entries()) {
    await fs.mkdir(path.join(root, target.path), { recursive: true });
    await save(target.path + '/pakku.json', { name: 'Demo', version: '1' });
    await save(target.path + '/pakku-lock.json', { lockfile_version: 2, target: 'modrinth',
      mc_versions: [target.id], loaders: { fabric: '0.16' }, projects: [project('base'), ...groups[i]] });
  }
  const read = async i => JSON.parse(await fs.readFile(path.join(root, targets[i].path, 'pakku-lock.json'))).projects;
  const fetchImpl = async url => {
    const id = url.pathname.split('/')[3];
    if (!url.pathname.endsWith('/version')) return Response.json({ title: id, project_type: 'mod', id });
    const [mc] = JSON.parse(url.searchParams.get('game_versions'));
    if (mc === '26.4' && id === 'base') return Response.json([]);
    const file = 'v' + mc.replace('.', '');
    return Response.json([{ id: file, version_number: file, project_id: id, version_type: 'release',
      date_published: '2026-01-01T00:00:00Z', game_versions: [mc], loaders: ['fabric'], dependencies: [],
      files: [{ filename: project(id, file).files[0].file_name, primary: true, size: 28, hashes }] }]);
  };
  const execute = async (_, args, { cwd }) => {
    const file = path.join(cwd, 'pakku-lock.json');
    const lock = JSON.parse(await fs.readFile(file));
    const [id, version] = args.at(-1).split(':');
    lock.projects = lock.projects.filter(p => p.id.modrinth !== id);
    if (!args.includes('rm')) lock.projects.push(project(id, version));
    await fs.writeFile(file, JSON.stringify(lock));
    return { code: 0 };
  };
  const messages = [];
  const ui = {
    status: (_, text) => messages.push(text), error: text => messages.push(text),
    choose: () => null, chooseMany: () => null, confirm: () => assert.fail('不应进入写入确认页'),
  };
  const run = (steps, options) => manageMultiDependencies(root, { targets }, { ...ui, ...steps },
    () => true, { fetchImpl, execute, ...options });
  const clean = async () => assert.deepEqual((await fs.readdir(path.join(root, '.work'))).filter(f => f.startsWith('mod-dependencies-')), []);
  return { root, read, run, clean, messages };
}

function actions(...labels) {
  return (_, options, { section }) => {
    assert.equal(section, 'MULTI DEPS');
    if (!labels.length) return null;
    const choice = options.indexOf(labels.shift());
    assert.notEqual(choice, -1);
    return choice;
  };
}

test('同名替代项目按平台 ID 分开显示，从其他实例添加时仅批准空缺版本', async t => {
  const { run, read, clean } = await fixture(t);
  const next = actions('对照依赖', '从其他实例添加');
  let picked = false;
  await run({
    choose(title, labels, view) {
      if (view.section !== 'MULTI PROJECTS') return next(title, labels, view);
      assert.equal(labels.filter(name => name.includes('map')).length, 2);
      assert.deepEqual(view.descriptions.slice(0, 2).map(d => d.detail), ['Mod  ·  Modrinth  ·  map', 'Mod  ·  Modrinth  ·  alt']);
      assert.match(view.descriptions[0].meta.join(' '), /26.2.*map-old.jar.*26.3.*未安装.*26.4.*未安装/);
      return null;
    },
    chooseMany(_, labels, { section, descriptions, initiallyChecked }) {
      if (section === 'MULTI TARGETS') return initiallyChecked.length ? null : [0, 1, 2];
      if (section === 'MULTI PROJECTS') {
        assert.equal(labels.length, 2);
        return [0];
      }
      assert.equal(section, 'MULTI PREVIEW');
      assert.deepEqual(labels, ['26.3', '26.4']);
      assert.match(descriptions[1].meta.join(' '), /changes.diff.*map-v264.jar/);
      picked = true;
      return [1];
    },
    confirm(_, { facts }) {
      assert.deepEqual(facts.map(([id]) => id), ['26.4']);
      return true;
    },
  });
  assert.ok(picked);
  assert.deepEqual(await read(1), [project('base'), project('alt')]);
  assert.deepEqual(await read(2), [project('base'), project('map', 'v264')]);
  await clean();
});

test('更新多个项目时报告无适配和已跳过，拒绝后保留选择，部分批准可独立失败', async t => {
  const { run, read, root, messages, clean } = await fixture(t);
  let confirmations = 0;
  await run({
    choose: actions('检查更新'),
    chooseMany(_, labels, { section, initiallyChecked }) {
      if (section === 'MULTI TARGETS') return initiallyChecked.length ? null : [0, 1, 2];
      if (section === 'MULTI PROJECTS') return [0, 1, 2];
      assert.deepEqual(labels, ['26.2', '26.3']);
      assert.deepEqual(initiallyChecked, confirmations ? [0] : []);
      return confirmations ? [0, 1] : [0];
    },
    async confirm() {
      if (!confirmations++) return false;
      await fs.appendFile(path.join(root, 'packs/26.2/pakku.json'), ' ');
      return true;
    },
  });
  assert.equal(confirmations, 2);
  assert.match(messages.join('\n'), /26\.4.*暂无适配.*base/);
  assert.match(messages.join('\n'), /26\.2.*已跳过/);
  assert.match(messages.join('\n'), /26\.2.*配置已变化/);
  assert.deepEqual(await read(0), [project('base'), project('map')]);
  assert.deepEqual(await read(1), [project('alt', 'v263'), project('base', 'v263')]);
  assert.deepEqual(await read(2), [project('base')]);
  await clean();
});

test('从链接和 ID 添加多个项目，未勾选实例不受影响', async t => {
  const { run, read, clean } = await fixture(t);
  await run({
    choose: actions('添加依赖'), ask: () => 'https://modrinth.com/mod/more，blocks',
    chooseMany(_, labels, { section, initiallyChecked }) {
      if (section === 'MULTI TARGETS') return initiallyChecked.length ? null : [0, 2];
      assert.deepEqual(labels, ['26.2', '26.4']);
      return [0, 1];
    },
    confirm: () => true,
  });
  assert.deepEqual((await read(0)).slice(-2), [project('more', 'v262'), project('blocks', 'v262')]);
  assert.deepEqual(await read(1), [project('base'), project('alt')]);
  assert.deepEqual((await read(2)).slice(-2), [project('more', 'v264'), project('blocks', 'v264')]);
  await clean();
});

test('移除预览时退出，清理所有副本且保留原锁', async t => {
  const { run, read, clean } = await fixture(t);
  await assert.rejects(run({
    choose: actions('移除依赖'),
    chooseMany(_, labels, { section }) {
      if (section === 'MULTI TARGETS') return [0, 1];
      if (section === 'MULTI PROJECTS') return [labels.findIndex(s => s.includes('base'))];
      assert.deepEqual(labels, ['26.2', '26.3']);
      throw new MenuCancelled();
    },
  }), MenuCancelled);
  assert.deepEqual(await read(0), [project('base'), project('map')]);
  assert.deepEqual(await read(1), [project('base'), project('alt')]);
  await clean();
});

test('进度页结束前按 Esc，释放刚生成的预览并保留项目勾选', async t => {
  const { run, read, clean } = await fixture(t);
  let cancelled = false;
  await run({
    choose: actions('移除依赖'),
    chooseMany(_, labels, { section, initiallyChecked }) {
      if (section === 'MULTI TARGETS') return initiallyChecked.length ? null : [0, 1];
      assert.equal(section, 'MULTI PROJECTS');
      const selected = [labels.findIndex(name => name.includes('base'))];
      if (!cancelled) return selected;
      assert.deepEqual(initiallyChecked, selected);
      return null;
    },
    async progress(_, action) {
      await action(new AbortController().signal);
      cancelled = true;
      return null;
    },
  });
  assert.ok(cancelled);
  assert.deepEqual(await read(0), [project('base'), project('map')]);
  await clean();
});
