import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildsFromMenu } from '../tools/menu-builds.mjs';

const targets = ['fabric', 'neo'].map(id => ({ id, path: 'packs/' + id, artifacts: ['modrinth'] }));
const workspace = { targets };
const never = () => assert.fail('意外调用');

test('最近产物按报告时间选择完整构建，忽略准备区并指出被移走的文件', async t => {
  const temp = await fs.mkdtempDisposable(path.join(await fs.realpath(os.tmpdir()), 'Packsmith 产物-'));
  t.after(() => temp.remove());
  const root = temp.path, logs = [];
  const ui = { choose: () => 2, write: text => logs.push(text), status: (kind, text) => logs.push([kind, text].join(' ')) };
  const show = () => buildsFromMenu(root, workspace, targets[0], () => targets[0], ui, never);
  await show();
  assert.match(logs.pop(), /还没有本地构建/);
  for (const [folder, version, date] of [['build-ZZZ', 'OLD', 1], ['build-AAA', 'CURRENT', 5], ['.pending-P', 'PENDING', 8]]) {
    const dir = path.join(root, 'dist/fabric', folder);
    await fs.mkdir(dir, { recursive: true });
    const report = path.join(dir, 'build-report.json');
    await fs.writeFile(report, JSON.stringify({ targetId: 'fabric', version,
      artifacts: [{ kind: 'modrinth', name: 'pack.mrpack' }, { kind: 'serverpack', name: 'server.zip' }] }));
    await fs.writeFile(path.join(dir, 'pack.mrpack'), 'pack');
    await fs.utimes(report, date, date);
  }
  await fs.mkdir(path.join(root, 'dist/fabric/build-incomplete'));
  await show();
  assert.match(logs.join('\n'), /CURRENT/);
  assert.match(logs.join('\n'), /build-AAA[/\\]pack\.mrpack/);
  assert.match(logs.join('\n'), /warn 产物已移走.*server\.zip/);
  assert.doesNotMatch(logs.join('\n'), /OLD|PENDING|build-ZZZ/);
});

test('批量选择与当前实例独立，取消时不安装工具，逐个报告每个实例的错误', async t => {
  const temp = await fs.mkdtempDisposable(path.join(await fs.realpath(os.tmpdir()), 'Packsmith 批量-'));
  t.after(() => temp.remove());
  const logs = [], errors = [];
  const actions = ['检查多个实例', '构建当前实例', null, '检查多个实例'];
  let targetRequests = 0;
  const ui = { choose: (_, labels) => {
    const action = actions.shift();
    return action === null ? null : labels.indexOf(action);
  }, chooseMany: () => null,
    write: never, status: (kind, text) => logs.push([kind, text].join(' ')), error: text => errors.push(text) };
  await buildsFromMenu(temp.path, workspace, undefined, () => { targetRequests++; return null; }, ui, never);
  assert.equal(targetRequests, 1);
  assert.deepEqual(logs, []);
  ui.chooseMany = (_, labels) => { assert.deepEqual(labels, ['fabric', 'neo']); return [1, 0]; };
  await buildsFromMenu(temp.path, workspace, undefined, never, ui, () => true);
  assert.deepEqual(errors.map(msg => msg.split('：')[0]), ['neo', 'fabric']);
  assert.match(logs[0], /1\/2  正在检查 neo/);
  assert.match(logs[1], /2\/2  正在检查 fabric/);
  assert.match(logs.at(-1), /失败：neo、fabric/);
});

test('批量构建中取消会停止后续实例，进度页指向正在构建的实例', async () => {
  const logs = [];
  await buildsFromMenu('.', workspace, targets[0], never, {
    choose: () => 4, chooseMany: () => [1, 0],
    progress(title, action, { instance }) {
      assert.equal(instance, 'neo');
      assert.match(title, /1\/2  正在构建 neo/);
      return null;
    },
    status: (_, text) => logs.push(text), error: never, write: never,
  }, () => true);
  assert.deepEqual(logs, ['已取消构建 neo']);
});

test('取消安装后保留多选项目，返回检查与构建，不执行构建', async () => {
  const actions = [4, null];
  let rounds = 0;
  await buildsFromMenu('.', workspace, undefined, never, {
    choose: () => actions.shift(),
    chooseMany(_, labels, { initiallyChecked }) {
      if (rounds++ === 0) return [1];
      assert.deepEqual(initiallyChecked, [1]);
      return null;
    },
    write: never, status: never,
  }, () => false);
  assert.equal(rounds, 2);
  assert.deepEqual(actions, []);
});
