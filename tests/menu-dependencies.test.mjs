import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { sha256 } from '../tools/lib/pakku.mjs';
import { menuDependencies } from '../tools/menu-dependencies.mjs';
import { createMenuUi, MenuCancelled } from '../tools/menu-ui.mjs';

const target = { id: 'pack', path: 'packs/pack', artifacts: ['modrinth'] };
const hashes = { sha1: 'a'.repeat(40), sha512: 'b'.repeat(128) };
const dates = { old: '2025-01-01T00:00:00Z', stable: '2025-03-01T00:00:00Z', beta: '2025-04-01T00:00:00Z' };
const types = ['MOD', 'RESOURCE_PACK', 'SHADER'];

function fileName(name, type, version) {
  return name + '-' + version + (type === 'MOD' ? '.jar' : '.zip');
}

function project(name, type = 'MOD', version = 'old') {
  return { type, pakku_id: 'local' + name, id: { modrinth: name }, name: { modrinth: name },
    files: [{ type: 'modrinth', id: version, parent_id: name, file_name: fileName(name, type, version),
      size: 28, hashes, date_published: dates[version] }] };
}

function release(name, type, version = 'stable') {
  return { id: version, version_number: version, project_id: name, version_type: version === 'beta' ? 'beta' : 'release',
    date_published: dates[version], game_versions: ['1.21.1'], loaders: [type === 'MOD' ? 'fabric' : 'minecraft'],
    dependencies: [], files: [{ filename: fileName(name, type, version), primary: true, size: 28, hashes }] };
}

async function setup(t, projects = [], rules = {}) {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'packsmith-dep-menu-'));
  t.after(temp.remove);
  const root = await fs.realpath(temp.path);
  const dir = path.join(root, target.path), file = path.join(dir, 'pakku-lock.json');
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(path.join(root, '.cache'));
  await fs.writeFile(path.join(root, '.cache/pakku-1.5.0.jar'), 'sample');
  await fs.writeFile(path.join(root, 'toolchain.json'), JSON.stringify({ pakku: { version: '1.5.0',
    sha256: sha256('sample'), url: 'https://example.test/sample.jar' } }));
  await fs.writeFile(path.join(root, 'workspace.json'), JSON.stringify({ targets: [target] }));
  await fs.writeFile(path.join(dir, 'pakku.json'), JSON.stringify({ name: 'Demo', version: '1', projects: rules }));
  await fs.writeFile(file, JSON.stringify({ lockfile_version: 2, target: 'modrinth', mc_versions: ['1.21.1'],
    loaders: { fabric: '0.16' }, projects }));
  const commands = [];
  const execute = async (java, args, { cwd }) => {
    assert.notEqual(cwd, dir);
    const staged = path.join(cwd, 'pakku-lock.json');
    const lock = JSON.parse(await fs.readFile(staged));
    const [name, version] = args.at(-1).split(':');
    const type = args.includes('--type') ? args[args.indexOf('--type') + 1] : 'MOD';
    commands.push({ name, type, version, cwd });
    const next = project(name, type, version);
    const previous = lock.projects.find(p => p.id.modrinth === name);
    if (previous) Object.assign(previous, next);
    else lock.projects.push(next);
    if (name === 'p177') {
      previous.files[0].required_dependencies = ['LIB'];
      lock.projects.push(project('LIB'));
    }
    await fs.writeFile(staged, JSON.stringify(lock));
    return { code: 0, stdout: '', stderr: '' };
  };
  return { root, commands, execute, read: async () => JSON.parse(await fs.readFile(file)).projects };
}

test('名称保留空格，重名时显示作者、平台和类型，资源包与光影可一起添加', async t => {
  const { root, commands, execute, read } = await setup(t);
  const queries = [];
  const fetchImpl = async url => {
    queries.push(url.pathname);
    if (url.pathname === '/v2/search') {
      assert.equal(url.searchParams.get('query'), 'Fresh Animations');
      return Response.json({ hits: [
        { project_type: 'mod', title: 'Fresh Animations', project_id: 'MOD', author: 'Alice' },
        { project_type: 'resourcepack', title: 'Fresh Animations', project_id: 'PACK', author: 'Bob' },
      ] });
    }
    if (url.pathname === '/v2/project/soft-shadows') {
      return Response.json({ project_type: 'shader', title: 'Soft Shadows', id: 'LIGHT' });
    }
    const name = url.pathname.split('/')[3];
    const type = name === 'PACK' ? 'RESOURCE_PACK' : 'SHADER';
    return Response.json([release(name, type, 'beta'), release(name, type)]);
  };
  let home = 0, selected = 0;
  await menuDependencies(root, target, {
    ask: () => 'Fresh Animations，https://modrinth.com/shader/soft-shadows',
    choose(title, labels, { section, descriptions, initialIndex }) {
      if (section === 'INST DEPS') {
        if (!home++) return 0;
        assert.match(descriptions[3].detail, /已锁定 1/);
        assert.match(descriptions[4].detail, /已锁定 1/);
        return null;
      }
      if (section === 'DEP RESULTS') {
        assert.deepEqual(labels, ['Fresh Animations', 'Fresh Animations']);
        assert.match(descriptions[0].detail, /Alice.*Modrinth.*Mod/);
        assert.match(descriptions[1].detail, /Bob.*Modrinth.*资源包/);
        return 1;
      }
      assert.equal(section, 'DEP RELEASE');
      assert.deepEqual(labels, ['stable', 'beta']);
      assert.equal(initialIndex, 0);
      assert.match(descriptions[0].meta.join(' '), selected >= 2 ? /光影/ : /资源包/);
      if (!selected++) return null;
      return initialIndex;
    },
    confirm: () => true, status() {}, write() {},
  }, () => true, { execute, fetchImpl });
  assert.deepEqual(queries, ['/v2/search', '/v2/project/PACK/version', '/v2/project/soft-shadows', '/v2/project/LIGHT/version']);
  assert.deepEqual(commands.map(c => [c.name, c.type]), [['PACK', 'RESOURCE_PACK'], ['LIGHT', 'SHADER']]);
  assert.deepEqual(await read(), [project('PACK', 'RESOURCE_PACK', 'stable'), project('LIGHT', 'SHADER', 'stable')]);
});

test('同一项目从 Mod 版本页返回后改选数据包，刷新版本列表并仅添加 ZIP', async t => {
  const { root, execute, commands } = await setup(t);
  const fetchImpl = async url => {
    if (!url.pathname.endsWith('/version')) return Response.json({ project_type: 'mod', id: 'HH', title: 'Higher Heights',
      loaders: ['fabric', 'datapack'] });
    const [loader] = JSON.parse(url.searchParams.get('loaders'));
    const type = loader === 'datapack' ? 'DATA_PACK' : 'MOD';
    return Response.json([{ ...release('HH', type), loaders: [loader] }]);
  };
  let home = 0, choices = 0;
  await menuDependencies(root, target, {
    ask: () => 'HH', status() {}, write() {}, error: reason => assert.fail(reason),
    choose(title, labels, { section, descriptions }) {
      if (section === 'INST DEPS') {
        if (!home++) return 0;
        assert.match(descriptions[labels.indexOf('数据包')].detail, /已锁定 1/);
        return null;
      }
      if (section === 'DEP RESULTS') {
        assert.deepEqual(labels, ['Higher Heights  ·  Mod', 'Higher Heights  ·  数据包']);
        return choices++;
      }
      assert.equal(section, 'DEP RELEASE');
      assert.match(descriptions[0].detail, choices === 1 ? /\.jar$/ : /\.zip$/);
      return choices === 1 ? null : 0;
    },
    confirm: () => true,
  }, () => true, { fetchImpl, execute: async (java, args, opts) => {
    const result = await execute(java, args, opts);
    const file = path.join(opts.cwd, 'pakku-lock.json');
    const lock = JSON.parse(await fs.readFile(file));
    Object.assign(lock.projects[0].files[0], { mc_versions: ['1.21.1'], loaders: ['datapack'] });
    await fs.writeFile(file, JSON.stringify(lock));
    return result;
  } });
  assert.deepEqual(commands.map(c => c.type), ['DATA_PACK']);
});

test('180 项实例跳过固定项，分开报告查询失败、无适配与日期不明，取消后按新选择重新预览', async t => {
  const projects = Array.from({ length: 180 }, (_, i) => project('p' + i, types[i % 3]));
  projects[4] = project('p4', types[1], 'beta');
  delete projects[5].files[0].date_published;
  projects[6] = project('p6', types[0], 'stable');
  delete projects[7].files[0].date_published;
  projects[8].update_strategy = 'NONE';
  projects[9].update_strategy = 'FLEXVER';
  projects[11].update_strategy = 'NONE';
  const { root, execute, commands, read } = await setup(t, projects, {
    p0: { update_strategy: 'NONE' }, p10: { update_strategy: 'FLEXVER' }, p11: { update_strategy: 'FLEXVER' },
  });
  const calls = [], printed = [], reportsSeen = [];
  let active = 0, peak = 0;
  const fetchImpl = async url => {
    const name = url.pathname.split('/')[3], type = projects[Number(name.slice(1))].type;
    calls.push(name);
    peak = Math.max(peak, ++active);
    await setImmediate();
    active--;
    if (name === 'p1') return new Response('', { status: 429 });
    if (name === 'p2') return Response.json([]);
    if (name === 'p3') return Response.json([release(name, type, 'beta')]);
    const versions = [release(name, type, 'beta'), release(name, type)];
    if (name === 'p7') versions.push(release(name, type, 'old'));
    return Response.json(versions);
  };
  const steps = ['INST DEPS', 'DEP UPDATES', 'DEP REPORT', 'DEP UPDATES', 'DEP REPORT', 'DEP UPDATES', 'INST DEPS'];
  let approvals = 0, reports = 0;
  await menuDependencies(root, target, {
    progress: (title, action) => action(new AbortController().signal, line => reportsSeen.push(line)),
    choose(title, labels, { section, descriptions }) {
      assert.equal(section, steps.shift());
      if (section === 'INST DEPS') return approvals ? null : 1;
      if (section === 'DEP REPORT') {
        if (reports === 1) {
          assert.deepEqual(labels, ['p1']);
          assert.match(descriptions[0].detail, /HTTP 429/);
        } else {
          assert.deepEqual(labels, ['p5', 'p9', 'p10']);
          assert.match(descriptions[0].detail, /发布日期/);
          assert.match(descriptions[1].detail, /FLEXVER/);
          assert.match(descriptions[2].detail, /FLEXVER/);
        }
        return null;
      }
      assert.deepEqual(labels, ['可更新  ·  169', '查询失败  ·  1', '暂无适配  ·  2', '待核对  ·  3', '已固定  ·  3', '无更新  ·  2']);
      return [1, 3, 0][reports++];
    },
    chooseMany(title, labels, { initiallyChecked, descriptions }) {
      assert.deepEqual(labels, ['p7', ...projects.slice(12).map(p => p.id.modrinth)]);
      assert.match(descriptions[0].detail, /p7-old\.zip.*stable/);
      assert.deepEqual(initiallyChecked, approvals ? [0] : []);
      return approvals ? ['p177', 'p178', 'p179'].map(name => labels.indexOf(name)) : [0];
    },
    async confirm(title, { facts }) {
      assert.deepEqual(await read(), projects);
      assert.equal(facts.find(([k]) => k === '直接变更')[1], approvals ? 3 : 1);
      assert.equal(facts.find(([k]) => k === '连带变更')[1], approvals ? 1 : 0);
      return ++approvals === 2;
    },
    status() {}, write: line => printed.push(line),
  }, () => true, { fetchImpl, execute });
  assert.deepEqual(steps, []);
  assert.ok(reportsSeen.includes('正在检查更新  180 / 180'));
  assert.match(reportsSeen.at(-1), /3 \/ 3.*等待当前 Pakku/);
  assert.ok(peak > 1 && peak <= 4);
  assert.equal(calls.length, 175);
  assert.ok(['p0', 'p8', 'p9', 'p10', 'p11'].every(name => !calls.includes(name)));
  assert.deepEqual(commands.map(c => c.name), ['p7', 'p177', 'p178', 'p179']);
  assert.notEqual(commands[0].cwd, commands[1].cwd);
  assert.equal(new Set(commands.slice(1).map(c => c.cwd)).size, 1);
  assert.ok(printed.some(line => line.includes('连带依赖') && line.includes('LIB')));
  const result = await read();
  assert.deepEqual(result.slice(0, 177), projects.slice(0, 177));
  assert.deepEqual(result.slice(177, 180).map(p => p.files[0].id), ['stable', 'stable', 'stable']);
  assert.equal(result[180].id.modrinth, 'LIB');
});

function terminal(t) {
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = raw => { input.isRaw = raw; };
  output.resume();
  const ui = createMenuUi({ input, output, env: {} });
  t.after(() => { ui.close(); input.destroy(); output.destroy(); });
  return { input, ui };
}

for (const [key, exit] of [['\x1b', false], ['\x03', true]]) {
  test('检查更新时 ' + (exit ? 'Ctrl+C 退出' : 'Esc 返回') + '，停止后续查询且不写入', { timeout: 5000 }, async t => {
    const projects = Array.from({ length: 150 }, (_, i) => project('p' + i));
    const { root, read } = await setup(t, projects);
    const { input, ui } = terminal(t);
    let calls = 0, aborted = 0, home = 0;
    const fetchImpl = async (url, { signal }) => {
      if (!calls++) setImmediate().then(() => input.write(key));
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
        aborted++;
        reject(signal.reason);
      }, { once: true }));
    };
    const task = menuDependencies(root, target, { ...ui, choose: () => home++ ? null : 1 },
      () => assert.fail('取消时不启动 Pakku'), { fetchImpl });
    if (exit) await assert.rejects(task, MenuCancelled);
    else await task;
    assert.equal(home, exit ? 1 : 2);
    assert.ok(calls > 0 && calls <= 4);
    assert.equal(aborted, calls);
    assert.deepEqual(await read(), projects);
    ui.close();
    assert.equal(input.isRaw, false);
  });

  test('解析依赖时 ' + (exit ? 'Ctrl+C 退出' : 'Esc 回到勾选页') + '，等待当前命令后丢弃副本', { timeout: 5000 }, async t => {
    const projects = [project('one'), project('two')];
    const { root, read, execute, commands } = await setup(t, projects);
    const { input, ui } = terminal(t);
    const choices = [1, 0, null, null];
    let active, selections = 0;
    const task = menuDependencies(root, target, {
      ...ui, choose: () => choices.shift(),
      chooseMany(title, labels, { initiallyChecked }) {
        if (!selections++) return [0, 1];
        assert.deepEqual(initiallyChecked, [0, 1]);
        return null;
      },
      progress: (title, action) => ui.progress(title, (signal, report) => {
        active = signal;
        return action(signal, report);
      }),
      confirm: () => assert.fail('取消后不能进入写入确认'),
    }, () => true, {
      fetchImpl: url => Response.json([release(url.pathname.split('/')[3], 'MOD')]),
      execute: async (...args) => {
        assert.equal(commands.length, 0);
        const stopped = once(active, 'abort');
        input.write(key);
        await stopped;
        return execute(...args);
      },
    });
    if (exit) await assert.rejects(task, MenuCancelled);
    else await task;
    assert.equal(selections, exit ? 1 : 2);
    assert.equal(commands.length, 1);
    await assert.rejects(fs.access(path.dirname(commands[0].cwd)), { code: 'ENOENT' });
    assert.deepEqual(await read(), projects);
  });
}
