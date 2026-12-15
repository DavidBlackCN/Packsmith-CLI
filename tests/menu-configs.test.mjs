import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runIntake } from '../tools/lib/intake.mjs';
import { reviewIntake } from '../tools/lib/review.mjs';
import { menuDependencies } from '../tools/menu-dependencies.mjs';
import { manageConfigs, reviewFromMenu } from '../tools/menu-review.mjs';

const target = { id: 'pack', path: 'packs/pack', artifacts: ['modrinth'] };
const mixed = 'config/mixed.toml', fresh = 'defaultconfigs/new.cfg';
const common = '.pakku/overrides/' + mixed, client = '.pakku/client-overrides/' + mixed;
const proposed = '.intake/current/proposal.json';

async function fixture(t, scan = true) {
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
  await put('workspace.json', JSON.stringify({ targets: [target] }));
  if (scan) {
    await runIntake(root, path.join(root, 'game'));
    await reviewIntake(root, target, { offline: true });
  }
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
      if (section === 'CONFIGS') return labels.indexOf(actions[0][0] === 'CONFIG IMPORT' ? '导入配置' : '已托管配置');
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
    chooseMany(_, labels, { section }) {
      const [expected, text] = actions.shift();
      assert.equal(section, expected);
      const index = labels.indexOf(text);
      assert.notEqual(index, -1, text);
      return [index];
    },
  };
  return { ui, output };
}

test('按文件先展示指定侧别的真实 diff，新增配置明确选侧，最终拒绝不会写入', async t => {
  const { root, put, read } = await fixture(t);
  await put(proposed, '{待修的功能提案');
  const actions = [
    ['CONFIG DIFF', mixed], ['CONFIG DESTINATION', '公共'],
    ['CONFIG DIFF', mixed], ['CONFIG DESTINATION', '客户端'],
    ['CONFIG DIFF', null], ['CONFIG IMPORT', fresh], ['CONFIG IMPORT SIDE', '服务端'],
  ];
  let count = 0;
  const { ui } = menu(actions, ({ section, facts }, output) => {
    const data = Object.fromEntries(facts);
    if (section === 'APPLY') {
      assert.equal(data.所选配置位置, '2 项');
      assert.match(data.预览编号, /^[a-f0-9]{64}$/);
      assert.match(data.文件变更, /新增 1 · 修改 1 · 移除 0/);
      assert.match(output.at(-1), /new file mode[\s\S]*\+enabled=true/);
      assert.ok(output.some(line => line.includes('服务端  ' + target.path + '/.pakku/server-overrides/' + fresh)));
      return false;
    }
    assert.equal(section, 'CONFIG SELECTION');
    const diff = output.at(-1);
    count++;
    assert.equal(data.写入位置, target.path + '/' + common);
    assert.match(diff, /-recipe=1\n-map=false\n\+recipe=2\n\+map=true/);
    assert.doesNotMatch(diff, /client-overrides|defaultconfigs/);
    return true;
  });
  await reviewFromMenu(root, target, ui, () => assert.fail('取消前无需 Pakku'));
  assert.deepEqual(actions, []);
  assert.equal(count, 1);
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

test('管理当前实例中可直接查看配置，尚未采集时只列出实例已有位置', async t => {
  const { root } = await fixture(t, false);
  const steps = ['INST DEPS', 'CONFIG LIST', 'INST DEPS'];
  await menuDependencies(root, target, {
    choose(_, labels, { section, descriptions, notice }) {
      assert.equal(section, steps.shift());
      if (section === 'INST DEPS') return steps.length ? labels.indexOf('配置管理') : null;
      assert.deepEqual(labels, [mixed]);
      assert.match(notice, /先从实机采集/);
      assert.match(descriptions[0].meta.join(' '), /公共.*客户端/);
      return null;
    },
  }, () => assert.fail('只读时无需 Pakku'));
  assert.deepEqual(steps, []);
  await assert.rejects(fs.access(path.join(root, '.intake')), { code: 'ENOENT' });
});

test('管理配置自动离线对照，首次无近期变化基线，完整路径区分不同目录同名配置', async t => {
  const { root, put, read } = await fixture(t, false);
  const missing = 'config/server/mixed.toml';
  await put(target.path + '/.pakku/server-overrides/' + missing, 'old=true\n');
  const other = { ...target, id: 'other', path: 'packs/other' };
  await runIntake(root, path.join(root, 'game'), { target: other });
  const steps = ['CONFIGS', 'CONFIGS', 'CONFIG DIFF', 'CONFIGS'];
  const log = [];
  await manageConfigs(root, target, {
    write(line) { log.push(line); },
    choose(_, labels, { section, descriptions, notice, context }) {
      assert.equal(section, steps.shift());
      if (section === 'CONFIGS') {
        assert.match(notice, /另一实例/);
        assert.match(context, /pack.*other/);
        assert.deepEqual(labels, ['已托管配置', '导入配置', '近期变化的未托管配置']);
        return steps.length === 3 ? 2 : steps.length ? 0 : null;
      }
      assert.equal(labels.length, 2);
      assert.match(labels[1], /server\/mixed.toml.*未检出/);
      assert.match(descriptions[1].meta[0], /服务端.*server-overrides/);
      return null;
    },
  }, () => assert.fail());
  assert.deepEqual(steps, []);
  assert.match(log.join(' '), /离线对照.*首次采集/);
  assert.equal(JSON.parse(await read('.intake/current/targets/pack/review.json')).offline, true);
});

test('近期变化只列新增或更改的未托管配置，批量导入可指定客户端，拒绝预览后能取消整批勾选', async t => {
  const { root, put, read } = await fixture(t, false);
  const scan = () => runIntake(root, path.join(root, 'game'), { target });
  const one = 'config/one/main.json', two = 'config/two/main.json';
  await put(target.path + '/pakku.json', JSON.stringify({ name: 'Test', version: '1', overrides: ['config'] }));
  await put(target.path + '/config/existing.json', '{}\n');
  await put('game/' + one, '{}\n');
  await scan();
  await put('game/' + mixed, 'changed=true\n');
  await put('game/' + one, '{"one":1}\n');
  await put('game/' + two, '{"two":2}\n');
  await scan();
  await reviewIntake(root, target);
  const record = '.intake/current/targets/pack/review.json';
  const original = await read(record);
  const log = [];
  const steps = ['CONFIGS', 'CONFIG IMPORT', 'CONFIG IMPORT SIDE', 'APPLY', 'CONFIGS', 'CONFIG IMPORT', 'CONFIGS'];
  await manageConfigs(root, target, {
    write(line) { log.push(line); },
    choose(_, labels, { section, descriptions }) {
      assert.equal(section, steps.shift());
      if (section === 'CONFIG IMPORT SIDE') {
        const index = labels.indexOf('客户端');
        assert.match(descriptions[index].meta[0], /client-overrides\/config\/one/);
        return index;
      }
      assert.equal(labels.length, steps.length === 2 ? 4 : 3);
      return steps.length ? 2 : null;
    },
    chooseMany(_, labels, { section, initiallyChecked, descriptions }) {
      assert.equal(section, steps.shift());
      assert.deepEqual(labels, [one, two]);
      assert.match(descriptions[0].detail, /内容有变化/);
      assert.match(descriptions[1].detail, /新增/);
      if (steps.length === 1) {
        assert.deepEqual(initiallyChecked, [0, 1]);
        return [];
      }
      return [0, 1];
    },
    confirm(_, { section, facts }) {
      assert.equal(section, steps.shift());
      assert.equal(Object.fromEntries(facts).所选配置位置, '2 项');
      assert.match(log.at(-1), /client-overrides\/config\/one[\s\S]*\+\{"one":1\}[\s\S]*\+\{"two":2\}/);
      assert.doesNotMatch(log.join(' '), /new.cfg|mixed.toml/);
      return false;
    },
  }, () => assert.fail());
  assert.deepEqual(steps, []);
  assert.equal(await read(record), original, '保留已有的有效联网审查');
  await assert.rejects(read(target.path + '/.pakku/client-overrides/' + one), { code: 'ENOENT' });
});

test('疑似个人记录在生成差异前提示，退回后保留勾选，不输出正文', async t => {
  const { root, put } = await fixture(t, false);
  const profile = 'config/voicechat/player-volumes.properties';
  await put('game/' + profile, 'sample-player=0.6\n');
  await runIntake(root, path.join(root, 'game'));
  const log = [];
  const steps = ['CONFIGS', 'CONFIG IMPORT', 'CONFIG IMPORT SIDE', 'CONFIG PRIVACY', 'CONFIG IMPORT', 'CONFIGS'];
  await manageConfigs(root, target, {
    write(line) { log.push(line); },
    choose(_, labels, { section }) {
      assert.equal(section, steps.shift());
      if (!steps.length) return null;
      return section === 'CONFIGS' ? labels.indexOf('导入配置') : labels.indexOf('公共');
    },
    chooseMany(_, labels, { section, descriptions, initiallyChecked }) {
      assert.equal(section, steps.shift());
      const index = labels.indexOf(profile);
      assert.match(descriptions[index].meta[0], /玩家/);
      if (steps.length === 1) {
        assert.deepEqual(initiallyChecked, [index]);
        return null;
      }
      return [index];
    },
    confirm(_, { section, warning }) {
      assert.equal(section, steps.shift());
      assert.match(warning, /整份配置/);
      return false;
    },
  }, () => assert.fail());
  assert.deepEqual(steps, []);
  assert.doesNotMatch(log.join(' '), /sample-player/);
  await assert.rejects(fs.access(path.join(root, '.work/prepared')), { code: 'ENOENT' });
});
