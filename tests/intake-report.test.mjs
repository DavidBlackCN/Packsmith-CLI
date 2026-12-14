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
  assert.match(report, /与上次实机采集相比[\s\S]*新增 1 · 修改 1 · 本次未见 1 · 未变化 1/);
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
  assert.equal(data.duplicates, 1);
  assert.equal(data.disabled, 1);
  assert.equal(data.unresolved, 2);
  assert.equal(data.statuses.unmapped, 7);
  const report = renderIntakeReport(scan, review);
  assert.match(report, /优先核对[\s\S]*重复内容[\s\S]*已禁用[\s\S]*来源待查[\s\S]*与上次实机采集相比/);
  assert.match(report, /main 2.0.*extra 1.2/);
  assert.match(report, /新增候选 · 5 组/);
  assert.match(report, /共 2 份文件.*resourcepacks\/美术/);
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
  assert.match(report, /review.json/);
  assert.doesNotMatch(report, /not-for-output/);
});

test('Markdown 限定外来文字边界，大实例的正文仅展示部分例子', () => {
  const items = Array.from({ length: 180 }, (_, i) => jar(String(i) + '.jar', String(i)));
  const injected = '\x60\x60\n# bad\u202e\x1b[31m';
  items[0].jar.mods[0].id = injected;
  const report = renderIntakeReport({ ...sample, items, issues: [{ path: injected, reason: injected }] });
  assert.doesNotMatch(report, /\n# bad|\u202e|\x1b|mods\/179\.jar/);
  assert.match(report, /\x60{3} \x60\x60 # bad/);
  assert.match(report, /来源待查 · 180/);
  assert.match(report, /另有 175 项/);
  assert.ok(report.split('\n').length < 50);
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
  const section = report.slice(report.indexOf('## 与当前实例相比'));
  assert.ok(section.indexOf('example89.jar') >= 0 && section.indexOf('example89.jar') < section.indexOf('example0.jar'));
  assert.match(section, /config\/C0.toml/);
  assert.match(section, /shaderpacks\/sample.zip/);
  assert.match(report, /pnpm review --target winter/);
  assert.doesNotMatch(section, /config\/C119.toml/);
});
