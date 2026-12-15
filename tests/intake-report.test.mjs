import assert from 'node:assert/strict';
import test from 'node:test';
import { compareScans, missingLockedProjects, renderIntakeReport, summarizeIntake } from '../tools/lib/intake-report.mjs';
import { createTargetComparison } from '../tools/lib/review-target.mjs';

const target = { id: 'winter', path: 'packs/winter' };
const sample = { source: '/game', scanId: 'scan-2', scannedAt: '2026-01-01T12:00:00Z', items: [] };
const jar = (name, sha256) => ({ path: 'mods/' + name, sha256, kind: 'mod', enabled: true,
  jar: { mods: [{ id: 'main', version: '2.0' }, { id: 'extra', version: '1.2' }] } });

test('只比较同一实机和同一存档范围，使用内容哈希识别变化', () => {
  const items = [jar('new.jar', 'a'), jar('edit.jar', 'b'), jar('same.jar', 'c')];
  const scan = { ...sample, items };
  const previous = { ...scan, scanId: 'old', items: [
    jar('edit.jar', 'old'), { ...items[2], mtimeMs: 100 }, jar('gone.jar', 'd'),
  ] };
  assert.deepEqual(compareScans(scan, previous), { status: 'compared', scanId: 'old', added: ['mods/new.jar'],
    changed: ['mods/edit.jar'], removed: ['mods/gone.jar'], unchanged: 1 });
  for (const [prior, status, message] of [
    [undefined, 'first', /首次采集/], [{ ...previous, source: '/other' }, 'source-changed', /更换实机/],
    [{ ...previous, world: '城' }, 'world-changed', /存档采集范围/],
  ]) {
    const previousComparison = compareScans(scan, prior);
    assert.deepEqual(previousComparison, { status });
    assert.match(renderIntakeReport({ ...scan, previousComparison }), message);
  }
  const report = renderIntakeReport({ ...scan, previousComparison: compareScans(scan, previous) });
  assert.match(report, /## 本轮变化[\s\S]*新增.*new\.jar[\s\S]*修改.*edit\.jar/);
  assert.match(report, /本次未见 .*gone.jar/);
  assert.match(report, /尚未选择实例/);
  assert.match(renderIntakeReport(scan, { target, error: '锁文件无效' }), /无法对照实例.*锁文件无效/);
});

test('一份 JAR 的多项声明和副本合并，同名不同内容的 JAR 分开，解压包按目录汇总', () => {
  const first = jar('a.jar', 'hash1');
  const items = [first, { ...jar('b.jar.disabled', 'hash1'), duplicateOf: first.path, enabled: false },
    jar('c.jar', 'hash2'), { kind: 'config', path: 'config/options.toml' }];
  for (const path of ['resourcepacks/美术/assets/icon.png', 'resourcepacks/美术/pack.mcmeta', 'resourcepacks/b.zip']) {
    items.push({ path, kind: 'resourcepack' });
  }
  const scan = { ...sample, items };
  const review = { target, offline: true, items: items.map(item => ({ path: item.path, comparison: { status: 'unmapped' } })) };
  const data = summarizeIntake(scan, review);
  assert.equal(data.projects, 4);
  assert.equal(data.duplicates, 0);
  assert.equal(data.disabled, 1);
  assert.equal(data.unresolved, 2);
  assert.equal(data.statuses.unmapped, 6);
  assert.deepEqual(data.counts, { mod: 2, resourcepack: 2 });
  const report = renderIntakeReport(scan, review);
  assert.match(report, /首次采集[\s\S]*已禁用 1/);
  assert.match(report, /main 2.0.*extra 1.2/);
  assert.doesNotMatch(report, /配置|config\/options|重复 JAR|来源待查|新增候选/);
  assert.match(report, /resourcepacks\/美术\/.*2 个文件/);
  assert.doesNotMatch(report, /pack.mcmeta|icon\.png/);
});

test('区分命中锁文件、同项目其他版本与实机未检出，列出平台身份、侧别和实际配置差异', () => {
  const project = (id, side) => ({ pakku_id: id, name: { modrinth: id }, type: 'MOD', side, id: { modrinth: id },
    files: [{ type: 'modrinth', id: id + 'V1', file_name: id + '-1.jar', hashes: { sha256: id } }] });
  const lock = { projects: [project('locked', 'BOTH'), project('upgrade', 'BOTH'), project('server', 'SERVER'),
    { ...project('other', 'CLIENT'), type: 'WORLD' }] };
  const config = 'config/video.toml';
  const info = { lock, config: { overrides: ['config'] }, source: [config], hashes: { [config]: 'cfg1' },
    mapping: [{ source: config, destination: config, side: 'common' }] };
  const compare = createTargetComparison(info, target);
  const scan = { ...sample, items: [jar('renamed.jar', 'locked'), jar('update.jar', 'new-jar'),
    { kind: 'config', path: config, sha256: 'cfg2' }, jar('local.jar', 'unknown')] };
  const sources = [undefined, { modrinth: { status: 'exact', release: { projectId: 'upgrade', versionId: 'V2' } } },
    undefined, { modrinth: { status: 'error', reason: 'not-for-output' }, curseforge: { status: 'no-match' } }];
  const items = scan.items.map((item, index) => ({ path: item.path, comparison: compare(item, sources[index]),
    platforms: sources[index] }));
  const review = { target, items, missingLocked: missingLockedProjects(lock, items), reviewedAt: sample.scannedAt,
    conflicts: [{ id: 'same-id', version: '1', files: [{ path: 'mods/a.jar' }, { path: 'mods/b.jar' }] }] };
  assert.deepEqual(review.missingLocked, [{ pakkuId: 'server', name: 'server', type: 'MOD',
    side: 'SERVER', files: ['server-1.jar'] }]);
  const data = summarizeIntake(scan, review);
  assert.equal(data.missingLocked, 1);
  assert.equal(data.unresolved, 1);
  assert.equal(data.conflicts, 1);
  assert.deepEqual(data.statuses, { same: 0, locked: 1, different: 1, mixed: 0, unmapped: 1, 'possible-replacement': 1 });
  const report = renderIntakeReport(scan, review);
  assert.match(report, /同 Mod ID.*[\s\S]*same-id 1/);
  assert.match(report, /实例已锁定但本次实机未检出[\s\S]*仅服务端.*server-1.jar/);
  assert.match(report, /Modrinth.*upgrade\/V2.*upgrade-1.jar/);
  assert.match(report, /公共.*packs\/winter\/config\/video.toml.*不同/);
  assert.match(report, /Modrinth 查询失败、CurseForge 无匹配/);
  assert.match(report, /# 实例对照报告/);
  assert.doesNotMatch(report, /not-for-output|review\.json|manifest\.json/);
});

test('Markdown 限定外来文字边界，大实例的全部文件可在折叠清单里查找', () => {
  const items = Array.from({ length: 180 }, (_, i) => jar(String(i) + '.jar', String(i)));
  const injected = '\x60\x60\n# bad\u202e\x1b[31m';
  items[0].jar.mods[0].id = injected;
  const report = renderIntakeReport({ ...sample, items, issues: [{ path: injected, reason: injected }] });
  assert.doesNotMatch(report, /\n# bad|\u202e|\x1b|详见结构化记录|另有 \d+/);
  assert.match(report, /\x60{3} \x60\x60 # bad/);
  assert.match(report, /<summary>Mod · 180<\/summary>[\s\S]*mods\/179\.jar[\s\S]*<\/details>/);
  assert.ok(report.split('<details>')[0].split('\n').length < 30);
});

test('大型实例先展示每类中上次采集后有变化的项目，配置不会挤掉 Mod 和光影', () => {
  const items = [
    ...Array.from({ length: 120 }, (_, i) => ({ path: 'config/C' + i + '.toml', kind: 'config', sha256: 'old' })),
    ...Array.from({ length: 90 }, (_, i) => jar('example' + i + '.jar', 'jar' + i)),
    { path: 'shaderpacks/sample.zip', kind: 'shaderpack', sha256: 'zip' },
  ];
  const previous = { ...sample, scanId: 'scan-1', items: items.slice(0, -2) };
  const scan = { ...sample, items };
  scan.previousComparison = compareScans(scan, previous);
  const review = { target, offline: true, items: items.map(item => ({ path: item.path, comparison: { status: 'unmapped' } })) };
  const report = renderIntakeReport(scan, review);
  const section = report.split('## 完整清单')[0];
  assert.match(section, /example89.jar/);
  assert.doesNotMatch(section, /example0.jar/);
  assert.match(section, /shaderpacks\/sample.zip/);
  assert.match(report, /pnpm review --target winter/);
  assert.doesNotMatch(report, /config\/C|120|未托管/);
});

test('清理副本时列明当前保留的文件，旧版纯路径索引也适用', () => {
  const kept = jar('sodium.jar', 's');
  const previous = { ...sample, items: [{ path: 'mods/ sodium.jar', sha256: 's' }, { path: kept.path, sha256: 's' }] };
  const scan = { ...sample, items: [kept] };
  scan.previousComparison = compareScans(scan, previous);
  assert.deepEqual(summarizeIntake(scan).delta, { copies: 1 });
  assert.match(renderIntakeReport(scan), /副本变化.*不再检出 .*mods\/ sodium\.jar.*当前启用 .*mods\/sodium\.jar/);
  const disabled = { ...sample, items: [{ ...kept, enabled: false, path: 'mods/sodium.jar.disabled' }] };
  disabled.previousComparison = compareScans(disabled, previous);
  assert.deepEqual(summarizeIntake(disabled).delta, { disabled: 1 });
});

test('解压包中只标明真正有差异的文件，包内相同内容不按重复 JAR 告警', () => {
  const items = ['a.png', 'z.png'].map(name => ({ kind: 'resourcepack', path: 'resourcepacks/demo/' + name, sha256: 'x' }));
  const review = { target, items: items.map(({ path }, index) => {
    const state = index ? 'different' : 'same';
    return { path, comparison: { status: state, mappings: [{ side: 'client', projectPath: target.path + '/' + path, state }] } };
  }) };
  const report = renderIntakeReport({ ...sample, items }, review);
  assert.match(report, /包内文件状态不一.*内容相同 1 个、内容不同 1 个.*z\.png/);
  assert.doesNotMatch(report, /a\.png|重复 JAR/);
});

test('采集失败和旧索引指纹补算错误不会把本机绝对路径写入 Markdown', () => {
  const reason = "EACCES: permission denied, open '/home/user123/secret'";
  const scan = { ...sample, issues: [{ path: 'mods/test.jar', reason }, { path: 'config/unmanaged.toml', reason },
    { path: 'scripts', reason: '禁止符号链接/junction: /home/user123/secret' }] };
  const report = renderIntakeReport(scan, { target, error: reason, issues: [
    { path: 'mods/old.jar', reason: '补算旧采集指纹失败：' + reason },
  ] });
  assert.match(report, /test.jar.*EACCES/);
  assert.match(report, /scripts.*符号链接/);
  assert.doesNotMatch(report, /user123|unmanaged|secret/);
});

test('未托管配置从实机移除或变化不进入日常差异，托管文件缺失仍须核对', () => {
  const paths = ['config/noise.toml', 'defaultconfigs/gone.toml', 'config/managed.toml', 'config/managed.toml.old'];
  const items = [{ path: paths[0], kind: 'config', sha256: 'new' }];
  const scan = { ...sample, items, issues: [{ path: 'config', reason: 'EACCES: denied' }] };
  scan.previousComparison = compareScans(scan, { ...sample, items: paths.map(path => ({ path, sha256: 'old' })) });
  const review = { target, items: [{ path: paths[0], comparison: { status: 'unmapped', mappings: [] } }],
    missingConfigs: [{ path: paths[2], mappings: [{ projectPath: target.path + '/' + paths[2], side: 'common' }] }] };
  assert.deepEqual(summarizeIntake(scan, review).delta, { removed: 1 });
  const report = renderIntakeReport(scan, review);
  assert.match(report, /本次未见.*managed\.toml/);
  assert.match(report, /config.*EACCES/);
  assert.doesNotMatch(report, /noise|gone|\.old|未托管/);
});
