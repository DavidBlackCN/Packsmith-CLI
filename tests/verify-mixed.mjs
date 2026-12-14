import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value) + '\n');
const jar = zipSync({
  'fabric.mod.json': json({ schemaVersion: 1, id: 'fixture_plates', name: 'Plate Labels',
    version: '1.0.0', environment: 'client', license: 'CC0-1.0' }),
  'assets/fixture_plates/lang/en_us.json': json({ 'fixture_plates.plate': 'Plate' }),
});
const textures = zipSync({
  'pack.mcmeta': json({ pack: { pack_format: 34, description: 'Plate translations' } }),
  'assets/fixture_plates/lang/zh_cn.json': json({ 'fixture_plates.plate': '压板' }),
});
const recipe = "ServerEvents.recipes(e => e.shapeless('minecraft:heavy_weighted_pressure_plate', ['minecraft:iron_ingot']))\n";
const extra = "ServerEvents.recipes(e => e.shapeless('minecraft:light_weighted_pressure_plate', ['minecraft:gold_ingot']))\n";
const script = 'kubejs/server_scripts/fixture-plates.js';
const debug = 'config/fixture-debug.json';
const approved = [
  ['jar', 'mods/fixture-plates.jar', jar, 'client'],
  ['resourcepack', 'resourcepacks/fixture-plates.zip', textures, 'client'],
  ['config', 'config/fixture-plates.json', json({ labels: true }), 'common'],
  ['script', script, Buffer.from(recipe), 'common'],
].map(([kind, gamePath, bytes, side]) => {
  const archive = (side === 'client' ? 'client-overrides/' : 'overrides/') + gamePath;
  return { kind, gamePath, bytes, side, archive, source: kind === 'config' ? gamePath : '.pakku/' + archive };
});

export async function verifyMixedArtifacts(directory, report) {
  assert.deepEqual(report.artifacts.map(a => a.kind), ['modrinth', 'serverpack']);
  for (const artifact of report.artifacts) {
    const bytes = await fs.readFile(path.join(directory, artifact.name));
    assert.equal(sha(bytes), artifact.sha256);
    const entries = unzipSync(bytes);
    const server = artifact.kind === 'serverpack';
    const names = Object.keys(entries);
    assert.ok(!names.some(name => name.endsWith(debug)));
    for (const file of approved) {
      const matching = names.filter(name => name.endsWith(file.gamePath));
      if (server && file.side === 'client') {
        assert.deepEqual(matching, []);
        assert.ok(!Object.values(entries).some(data => sha(data) === sha(file.bytes)), file.gamePath);
      } else {
        const expected = server ? file.gamePath : file.archive;
        assert.deepEqual(matching, [expected]);
        assert.equal(sha(entries[expected]), sha(file.bytes), expected);
      }
    }
  }
}

export async function verifyMixedFeature(root, target, cli, snapshot) {
  const packs = path.join(root, 'packs');
  const before = await snapshot(packs);
  const game = path.join(root, 'Dev', '.minecraft', 'versions', 'Plates');
  const operations = [];
  for (const { gamePath, bytes, source, side } of [...approved,
    { gamePath: debug, bytes: json({ debug: true }), source: debug, side: 'common' }]) {
    const file = path.join(game, gamePath);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, gamePath === script ? recipe + extra : bytes);
    const op = { type: 'file', path: gamePath, destination: source, side };
    if (/\.(?:jar|zip)$/.test(gamePath)) op.redistributable = true;
    operations.push(op);
  }
  const args = ['--target', target.id];
  cli('intake', game, ...args);
  cli('review', '--offline', ...args);
  assert.equal(JSON.parse(cli('review', '--file', script, ...args)).instance.text, recipe + extra);
  const current = path.join(root, '.intake', 'current');
  const { scanId, items } = JSON.parse(await fs.readFile(path.join(current, 'manifest.json')));
  const mod = items.find(item => item.kind === 'mod').jar.mods[0];
  assert.equal(mod.id, 'fixture_plates');
  assert.equal(mod.side, 'client');
  const feature = { id: 'plates', title: '压板配方和客户端翻译', description: '保留铁、金压板配方及调试配置。',
    evidence: [script, 'mods/fixture-plates.jar'], alternatives: ['新版暂时缺少脚本支持时，仅保留客户端翻译。'],
    operations };
  async function preview() {
    const proposal = { schema: 1, scanId, target: target.id, features: [feature] };
    await fs.writeFile(path.join(current, 'targets', target.id, 'proposal.json'), json(proposal));
    const { id, directory, plan } = JSON.parse(cli('preview', '--feature', feature.id, '--json', ...args));
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.deepEqual(plan.features, [feature]);
    const diff = await fs.readFile(path.join(directory, 'changes.diff'), 'utf8');
    assert.equal(sha(diff), plan.diffSha256);
    return { id, diff, changes: plan.changes };
  }
  const full = await preview();
  assert.equal(full.changes.length, 5);
  assert.ok(full.diff.includes(debug) && full.diff.includes(extra.trim()));
  feature.description = '保留铁压板配方和翻译，暂缓金压板配方及调试配置。';
  feature.operations = operations.filter(op => op.path !== debug);
  feature.operations.find(op => op.path === script).content = recipe;
  const selected = await preview();
  assert.notEqual(selected.id, full.id);
  assert.ok(selected.diff.includes(recipe.trim()));
  assert.ok(!selected.diff.includes(debug) && !selected.diff.includes(extra.trim()));
  assert.equal(selected.changes.length, approved.length);
  assert.throws(() => cli('apply', '--prepared', full.id, ...args), /提案/);
  assert.deepEqual(await snapshot(packs), before);
  const { id, out, alreadyApplied } = JSON.parse(cli('apply', '--prepared', selected.id, '--json', ...args));
  assert.equal(id, selected.id);
  assert.equal(alreadyApplied, false);
  const expected = { ...before };
  for (const { source, bytes } of approved) {
    const hash = sha(bytes);
    assert.equal(selected.changes.find(change => change.path === source)?.after, hash);
    expected[path.join(target.id, source)] = hash;
  }
  assert.deepEqual(await snapshot(packs), expected);
  await verifyMixedArtifacts(out, JSON.parse(await fs.readFile(path.join(out, 'build-report.json'))));
  const migration = JSON.parse(cli('migration', '--from', target.id, '--mc', '1.21.4', '--loader', 'fabric',
    '--loader-version', '0.16.14', '--offline', '--json'));
  for (const file of approved) {
    const record = migration.files.find(item => item.gamePath === file.gamePath);
    assert.equal(record.source, target.path + '/' + file.source);
    assert.equal(record.destination, '.pakku/' + file.archive);
    assert.equal(record.side, file.side);
    assert.equal(record.kind, file.kind);
    assert.equal(record.sha256, sha(file.bytes));
    assert.ok(record.review);
  }
  console.log('同一提案缩小范围后旧编号已失效。已核对新预览、脚本、配置、自有 JAR 和资源包的实际分发内容。');
}
