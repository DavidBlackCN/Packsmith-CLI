import assert from 'node:assert/strict';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { renderHome, homeState } from '../tools/menu-home.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const options = [
  ['从实例采集', '扫描 Mod、配置、脚本和资源'],
  ['审查与应用', '对照候选，预览并批准选中的改动'],
  ['检查与构建', '校验 Target 并导出整合包'],
  ['提交已暂存的改动', '使用 czg 提交 Git 暂存区的改动'],
  ['管理 Target', '切换、新建、登记或移除 Target'],
  ['管理 Mod 依赖', '查看、添加、移除或更新指定 Mod'],
].map(([text, detail], index) => ({ index, text, detail }));
const frame = (overrides = {}) => renderHome({ version: '3.0.0-dev.0', workspace: '我的工作区',
  target: 'fabric-main', options, active: 0, columns: 92, rows: 24, color: false, ascii: false, ...overrides });

test('首页只读本地，区分待选、尚未采集、锁内为零和损坏的清单', async t => {
  const tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'Packsmith-local-'));
  t.after(tmp.remove);
  const root = await fs.realpath(tmp.path);
  const target = { id: 'demo', path: 'packs/demo', artifacts: ['modrinth'] };
  const workspace = { targets: [target] };
  const empty = frame(await homeState(root, workspace));
  assert.equal(empty.match(/尚未采集/g).length, 1);
  assert.match(empty, /写入位置 +\.intake\/current\//);
  const show = async t => frame({ ...await homeState(root,workspace,t), active: 5 });
  assert.match(await show(), /工程已锁定 +待选工程/);
  await fs.mkdir(path.join(root,target.path),{recursive:true});
  const save = (file,data) => fs.writeFile(path.join(root,file), JSON.stringify(data));
  await save(target.path+'/pakku.json', {name:'Demo',version:'1'});
  await save(target.path+'/pakku-lock.json', {lockfile_version:2,loaders:{fabric:'0.1'},target:'modrinth',mc_versions:['1.20.1']});
  assert.match(await show(target), /实例 Mod +尚未采集[\s\S]*工程已锁定 +0 个/);
  await fs.mkdir(path.join(root,'.intake/current'),{recursive:true});
  await save('.intake/current/manifest.json',{schema:1,source:'D:/实例',items:[{kind:'mod'},{kind:'config'}]});
  assert.match(await show(target), /实例 Mod +1 个文件[\s\S]*工程已锁定 +0 个/);
  await save('.intake/current/manifest.json',{});
  assert.match(await show(target), /实例 Mod +读取失败/);
  assert.deepEqual((await fs.readdir(root)).sort(),['.intake','packs']);
});

test('宽屏并列工作区与工程状态，显示实际采集和锁定数量', () => {
  const home = frame({ columns: 160, rows: 34, active: 1, canSwitch: true,
    facts: [[], [['实例 Mod','74 个文件'],['工程已锁定','0 个']]] });
  assert.match(home, /Packsmith +v3\.0\.0-dev\.0 +我的工作区 +Target +fabric-main/);
  assert.match(home, /╭─ 工作区 .*╭─ 工程状态/);
  assert.match(home, /实例 Mod +74 个文件/);
  assert.match(home, /工程已锁定 +0 个/);
  assert.match(home, /Tab\] 切换工程/);
  assert.match(home, /▌ \[2\] +审查与应用/);
  assert.doesNotMatch(home, /\x1b|[\r\n]$/);
});

test('过滤后保留原编号与动作，空结果可直接清除', () => {
  const filtered = frame({ options: options.slice(3), active: 1, filter: 'target' });
  assert.match(filtered, /筛选 +\/target/);
  assert.match(filtered, /切换、新建、登记或移除 Target/);
  assert.match(filtered, /▌ \[5\] +管理 Target/);
  assert.doesNotMatch(filtered, /WORKFLOW|从实例采集/);
  const empty = frame({ options: [], filter: 'xyz' });
  assert.match(empty, /没有匹配项/);
  assert.match(empty, /Esc\] 清除/);
  assert.doesNotMatch(empty, /移动|Collect Instance/);
});

test('窄屏将说明移到列表下方，按下键不改变行位置，短屏仍保留 Target', () => {
  const narrow = frame({ columns: 44, rows: 22, active: 3 });
  assert.match(narrow, /▌ \[4\] +提交已暂存的改动[\s\S]+管理 Mod 依赖[\s\S]+使用 czg/);
  const modRow = active => frame({columns:44,rows:24,active}).split('\n').findIndex(s=>s.includes('管理 Mod 依赖'));
  assert.equal(modRow(4),modRow(5));
  assert.match(frame({columns:65,rows:18}), /Target +fabric-main/);
  for (const [columns, rows] of [[160, 34], [92, 24], [44, 22], [44, 16], [80, 12], [32, 8]]) {
    for (const active of [0, 3, 4, 5]) {
      const result = frame({ columns, rows, active });
      assert.ok(result.split('\n').length < rows, '留出输入行 ' + columns + '×' + rows);
      assert.ok(result.includes('▌ [' + (active + 1) + ']'));
      assert.match(result, /退出/);
    }
  }
});

test('只用 SGR 着色，焦点整行高亮，清洗来自工程、键盘与选项的控制字符', () => {
  const injected = '注入\x1b[2J\n\u202e';
  const result = frame({ color: true, workspace: injected, target: injected, version: injected, filter: injected,
    options: [{ ...options[0], text: injected, detail: injected }] });
  assert.doesNotMatch(result, /\x1b\[2J|\u202e/);
  assert.match(result, /\\x1b\[2J\\x0a\\u202e/);
  const focus = result.match(/\x1b\[1;38;5;121;48;5;23m([^\x1b]*)\x1b\[0m/);
  assert.ok(focus && focus[1].startsWith('▌ [1]') && focus[1].endsWith(' '));
  assert.doesNotMatch(stripVTControlCharacters(result), /\x1b/);
  assert.match(result, /\x1b\[1;38;5;115mEnter\x1b\[0m 选择/);
});

test('宽中文、组合音标和 emoji 在行末按整簇截短', () => {
  const grapheme = '👩‍🔧';
  const input = ('工' + 'e\u0301' + grapheme).repeat(36);
  const result = frame({ columns: 44, rows: 22, workspace: input, target: input, version: input,
    options: [{ ...options[0], text: input, detail: input }] });
  assert.match(result, /…/);
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  for (const line of result.split('\n')) {
    let cells = 0;
    for (const { segment } of segmenter.segment(line)) {
      if (segment.includes('\u200d') || segment.includes('👩') || segment.includes('🔧')) assert.equal(segment, grapheme);
      cells += /\p{Script=Han}|\p{Emoji_Presentation}/u.test(segment) ? 2 : 1;
    }
    assert.ok(cells < 44, '超过终端宽度 ' + line);
    assert.doesNotMatch(line, /e…/);
  }
});

test('TERM=dumb 可按编号进入或退出，提示与实际按键能力吻合', () => {
  const basic = frame({ ascii: true, color: true });
  assert.match(basic, /1\. +从实例采集/);
  assert.match(basic, /数字 \+ Enter/);
  assert.match(basic, /0 \/ Ctrl\+C\] 退出/);
  assert.match(basic, /1\. +从实例采集 +扫描 Mod/);
  assert.match(basic, /4\. +提交已暂存的改动 +使用 czg/);
  assert.doesNotMatch(basic, /\x1b|↑|↓|Esc|筛选|▌|▟|Collect Instance/);
});
