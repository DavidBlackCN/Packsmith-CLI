import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runIntake } from '../tools/lib/intake.mjs';
import { reviewIntake } from '../tools/lib/review.mjs';
import { reviewFromMenu } from '../tools/menu-review.mjs';

const target = { id: 'pack', path: 'packs/pack', artifacts: ['modrinth'] };
const mixed = 'config/mixed.toml', fresh = 'defaultconfigs/new.cfg';
const common = '.pakku/overrides/' + mixed, client = '.pakku/client-overrides/' + mixed;
const proposed = '.intake/current/proposal.json';

async function fixture(t) {
  const temp = await fs.mkdtempDisposable(path.join(await fs.realpath(os.tmpdir()), 'Packsmith 单文件-'));
  t.after(() => temp.remove());
  const root = temp.path;
  async function put(relative, text) {
    const dest = path.join(root, relative);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, text);
  }
  await put(target.path + '/pakku.json', JSON.stringify({ name: 'Test', version: '1' }));
  await put(target.path + '/pakku-lock.json', JSON.stringify({
    target: 'modrinth', lockfile_version: 2, loaders: { fabric: '1' }, mc_versions: ['1.21.1'],
  }));
  await put('game/' + mixed, 'recipe=2\nmap=true\n');
  await put('game/' + fresh, 'enabled=true\n');
  await put(target.path + '/' + common, 'recipe=1\nmap=false\n');
  await put(target.path + '/' + client, 'recipe=2\nmap=true\n');
  await runIntake(root, path.join(root, 'game'));
  await reviewIntake(root, target, { offline: true });
  return { root, put, read: rel => fs.readFile(path.join(root, rel), 'utf8') };
}

function menu(actions, confirmed) {
  const output = [];
  const ui = {
    write(line) { output.push(line); },
    choose(_, labels, { section, descriptions }) {
      if (!actions.length) return null;
      if (section === 'REVIEW MODE') return labels.findIndex(label => label.includes('已有审查'));
      if (section === 'REVIEW ACTION') return labels.indexOf('按文件查看与采纳配置');
      const [expected, text] = actions.shift();
      assert.equal(section, expected);
      if (text === null) return null;
      const index = labels.findIndex(label => label.startsWith(path.posix.basename(text)));
      assert.notEqual(index, -1, text);
      if (section === 'CONFIG DIFF' && text.includes('/')) {
        assert.ok(descriptions[index].detail.includes(text));
        if (text === mixed) {
          assert.match(labels[index], /^mixed\.toml.*公共 有改动.*客户端 相同/);
          assert.ok(descriptions[index].meta.some(row => row.includes(common)));
        }
      }
      return index;
    },
    confirm(_, view) { return confirmed(view, output); },
    chooseMany() { assert.fail('按文件采纳配置独立于功能提案'); },
  };
  return { ui, output };
}

test('按文件先展示指定侧别的真实 diff，新增配置明确选侧，最终拒绝不会写入', async t => {
  const { root, put, read } = await fixture(t);
  await put(proposed, '{待修的功能提案');
  const actions = [
    ['CONFIG DIFF', mixed], ['CONFIG DESTINATION', '公共'],
    ['CONFIG DIFF', mixed], ['CONFIG DESTINATION', '客户端'],
    ['CONFIG DIFF', fresh], ['CONFIG DESTINATION', '服务端'],
    ['CONFIG DIFF', '预览已选的 2 个配置位置'],
  ];
  let count = 0;
  const { ui } = menu(actions, ({ section, facts }, output) => {
    const data = Object.fromEntries(facts);
    if (section === 'APPLY') {
      assert.equal(data.所选配置位置, '2 项');
      assert.match(data.预览编号, /^[a-f0-9]{64}$/);
      assert.match(data.文件变更, /新增 1 · 修改 1 · 移除 0/);
      return false;
    }
    assert.equal(section, 'CONFIG SELECTION');
    const diff = output.at(-1);
    if (count++ === 0) {
      assert.equal(data.写入位置, target.path + '/' + common);
      assert.match(diff, /-recipe=1\n-map=false\n\+recipe=2\n\+map=true/);
      assert.doesNotMatch(diff, /client-overrides|defaultconfigs/);
    } else {
      assert.equal(data.分发侧别, '服务端');
      assert.equal(data.写入位置, target.path + '/.pakku/server-overrides/' + fresh);
      assert.match(diff, /new file mode[\s\S]*\+enabled=true/);
    }
    return true;
  });
  await reviewFromMenu(root, target, ui, () => assert.fail('取消前无需 Pakku'));
  assert.deepEqual(actions, []);
  assert.equal(count, 2);
  assert.equal(await read(target.path + '/' + common), 'recipe=1\nmap=false\n');
  assert.equal(await read(target.path + '/' + client), 'recipe=2\nmap=true\n');
  await assert.rejects(read(target.path + '/.pakku/server-overrides/' + fresh), { code: 'ENOENT' });
  assert.equal(await read(proposed), '{待修的功能提案');
});

test('取消整份配置后回到分发位置，取消合并写入后保留已选配置', async t => {
  const { root, read } = await fixture(t);
  const actions = [
    ['CONFIG DIFF', mixed], ['CONFIG DESTINATION', '公共'], ['CONFIG DESTINATION', '公共'],
    ['CONFIG DIFF', '预览已选的 1 个配置位置'], ['CONFIG DIFF', '预览已选的 1 个配置位置'],
    ['CONFIG DIFF', null],
  ];
  const replies = [null, true, false, null];
  const { ui } = menu(actions, () => replies.shift());
  await reviewFromMenu(root, target, ui, () => assert.fail('返回时无需安装工具'));
  assert.deepEqual(actions, []);
  assert.deepEqual(replies, []);
  assert.equal(await read(target.path + '/' + common), 'recipe=1\nmap=false\n');
});

test('可以撤销已选文件；源文件在看过 diff 后变化会拦住准备', async t => {
  const { root, put, read } = await fixture(t);
  const open = [['CONFIG DIFF', mixed], ['CONFIG DESTINATION', '公共']];
  const { ui } = menu([...open, ...open, ['CONFIG DIFF', null]], ({ section }) => {
    assert.equal(section, 'CONFIG SELECTION');
    return true;
  });
  await reviewFromMenu(root, target, ui, () => assert.fail());
  const staged = path.join(root, '.work/prepared');
  await assert.rejects(fs.access(staged), { code: 'ENOENT' });
  const stale = menu([...open, ['CONFIG DIFF', '预览已选的 1 个配置位置']], async () => {
    await put('game/' + mixed, 'changed\n');
    return true;
  });
  await assert.rejects(reviewFromMenu(root, target, stale.ui, () => assert.fail()), /重新采集/);
  assert.equal(await read(target.path + '/' + common), 'recipe=1\nmap=false\n');
});

test('两侧共用一个正式文件时显示完整影响范围，最终批准仍复核实例', async t => {
  const { root, put, read } = await fixture(t);
  const source = 'config/shared.toml';
  await put(target.path + '/pakku.json', JSON.stringify({
    name: 'Test', version: '1', client_overrides: [source], server_overrides: [source],
  }));
  await put(target.path + '/' + source, 'old=true\n');
  await put('game/' + source, 'new=true\n');
  await runIntake(root, path.join(root, 'game'));
  await reviewIntake(root, target, { offline: true });
  const { ui } = menu([['CONFIG DIFF', source], ['CONFIG DIFF', '预览已选的']], async ({ section, facts }, output) => {
    if (section === 'CONFIG SELECTION') {
      assert.equal(Object.fromEntries(facts).分发侧别, '客户端、服务端');
    } else {
      assert.equal(section, 'APPLY');
      assert.ok(output.some(line => line.includes('客户端、服务端  ' + target.path + '/' + source)));
      await put('game/' + source, 'new=late\n');
    }
    return true;
  });
  await assert.rejects(reviewFromMenu(root, target, ui, () => true), /重新采集/);
  assert.equal(await read(target.path + '/' + source), 'old=true\n');
  await assert.rejects(read(proposed), { code: 'ENOENT' });
});
