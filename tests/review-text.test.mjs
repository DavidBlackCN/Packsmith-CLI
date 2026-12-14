import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sha256 } from '../tools/lib/pakku.mjs';
import { readCurrentReview, reviewIntake } from '../tools/lib/review.mjs';
import { reviewFromMenu } from '../tools/menu-review.mjs';
import { readReviewText } from '../tools/lib/review-text.mjs';

async function fixture(t) {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'Packsmith-review-text-'));
  t.after(() => temp.remove());
  const root = await fs.realpath(temp.path);
  const current = path.join(root, '.intake/current');
  const game = path.join(root, 'game');
  const target = { id: 'fabric', path: 'packs/fabric' };
  const item = { path: 'config/tuning.toml', kind: 'config', sha256: sha256('bonus = 3'), size: 9 };
  const manifest = { schema: 1, scanId: 'scan-1', source: game, items: [item] };
  const mapping = {
    source: '.pakku/client-overrides/' + item.path, destination: item.path, side: 'client', sha256: sha256('bonus = 2'),
  };
  mapping.projectPath = target.path + '/' + mapping.source;
  const reviewed = { ...item, comparison: { mappings: [mapping] } };
  const review = { schema: 1, scanId: 'scan-1', target, items: [reviewed] };
  async function put(base, name, value) {
    const file = path.join(base, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
  }
  async function save() {
    await put(current, 'manifest.json', JSON.stringify(manifest));
    await put(current, 'review.json', JSON.stringify(review));
  }
  await put(game, item.path, 'bonus = 3');
  await put(root, mapping.projectPath, 'bonus = 2');
  await save();
  return { current, game, root, target, item, manifest, mapping, reviewed, review, put, save,
    read: () => readReviewText(root, target, item.path) };
}

test('单文件对照核对实例和侧别源文件的实际 SHA-256', async t => {
  const f = await fixture(t);
  const result = await f.read();
  assert.equal(result.path, f.item.path);
  assert.deepEqual(result.instance, { text: 'bonus = 3', origin: 'source', sha256: f.item.sha256 });
  assert.deepEqual(result.mappings, [{ projectPath: f.mapping.projectPath, side: 'client', sha256: f.mapping.sha256, text: 'bonus = 2' }]);
  await f.put(f.root, f.mapping.projectPath, 'bonus = 1');
  await assert.rejects(f.read, /SHA-256.*pnpm review/);
  await f.put(f.game, f.item.path, 'bonus = 4');
  await assert.rejects(f.read, /SHA-256.*pnpm intake/);
});

test('已有审查须匹配采集与实例，缺失或损坏时仍能选择重新审查', async t => {
  const f = await fixture(t);
  const load = () => readCurrentReview(f.root, f.manifest, f.target);
  await fs.unlink(path.join(f.current, 'review.json'));
  assert.deepEqual(await load(), {});
  await f.put(f.current, 'review.json', '{');
  assert.match((await load()).reason, /review.json.*JSON.*pnpm review/);
  f.review.conflicts = [];
  f.review.scanId = 'earlier';
  await f.save();
  assert.match((await load()).reason, /采集与审查/);
  f.review.scanId = f.manifest.scanId;
  f.review.target = { ...f.target, path: 'packs/other' };
  await f.save();
  assert.match((await load()).reason, /其他实例/);
  f.review.target = f.target;
  await f.save();
  const lock = { target: 'modrinth', mc_versions: ['1.21.1'], loaders: { fabric: '0.16.14' }, lockfile_version: 2 };
  const pack = path.join(f.root, f.target.path);
  await f.put(pack, 'pakku-lock.json', JSON.stringify(lock));
  await f.put(pack, 'pakku.json', JSON.stringify({ name: 'Pack', version: '1' }));
  const saved = await reviewIntake(f.root, f.target, { offline: true });
  const result = await load();
  assert.deepEqual(result.review, JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(result.bytes, await fs.readFile(path.join(f.current, 'targets/fabric/review.json')));
  await f.put(pack, 'pakku-lock.json', JSON.stringify({ ...lock, projects: [] }));
  const warnings = [];
  await reviewFromMenu(f.root, f.target, {
    choose(title, choices, { notice }) {
      warnings.push(notice);
      assert.equal(choices.length, 2);
      assert.ok(!choices.some(label => label.includes('使用已有审查')));
      return null;
    },
  });
  assert.match(warnings.join(''), /锁文件.*重新对照.*沿用/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.current, 'manifest.json'))), f.manifest);
  await f.put(pack, 'pakku-lock.json', JSON.stringify(lock));
  await f.put(pack, 'pakku.json', JSON.stringify({ name: 'Pack', version: '2' }));
  assert.match((await load()).reason, /配置已变化/);
  await f.put(pack, 'pakku.json', JSON.stringify({ name: 'Pack', version: '1' }));
  await f.put(pack, '.pakku/overrides/config/new.toml', 'bonus = 2');
  assert.match((await load()).reason, /实例文件/);
  await fs.unlink(path.join(pack, '.pakku/overrides/config/new.toml'));
  assert.ok((await load()).review);
  delete saved.target.sourceSha256;
  await f.put(f.current, 'targets/fabric/review.json', JSON.stringify(saved));
  assert.match((await load()).reason, /旧审查/);
});

test('复用其他路径的同内容快照，保留离线或已移动实例的审阅能力', async t => {
  const f = await fixture(t);
  const path = 'kubejs/server_scripts/sample.js';
  const snapshot = 'files/' + path;
  f.manifest.items.push({ ...f.item, kind: 'kubejs', path, snapshot });
  await f.put(f.current, snapshot, 'bonus = 3');
  await fs.rename(f.game, f.game + '-moved');
  await f.save();
  assert.deepEqual((await f.read()).instance, { text: 'bonus = 3', sha256: f.item.sha256, origin: 'snapshot', snapshot });
  f.item.snapshot = snapshot;
  f.reviewed.snapshot = snapshot;
  await f.save();
  assert.equal((await f.read()).instance.snapshot, snapshot);
  await f.put(f.current, snapshot, 'bonus = 7');
  await assert.rejects(f.read, /SHA-256.*pnpm intake/);
});

test('拒绝过期或错实例的报告以及不属于候选的路径映射', async t => {
  const f = await fixture(t);
  await assert.rejects(() => readReviewText(f.root, f.target, 'config/unlisted.toml'), /不在当前/);
  await assert.rejects(() => readReviewText(f.root, { ...f.target, path: 'packs/other' }, f.item.path), /其他实例/);
  f.review.scanId = 'old';
  await f.save();
  await assert.rejects(f.read, /采集与审查/);
  f.review.scanId = f.manifest.scanId;
  f.mapping.projectPath = 'packs/other/config/tuning.toml';
  await f.save();
  await assert.rejects(f.read, /目标覆盖映射无效/);
  f.item.snapshot = '../private.json';
  f.reviewed.snapshot = f.item.snapshot;
  await f.save();
  await assert.rejects(f.read, /快照路径/);
});

test('拒绝过大文件、非 UTF-8、NUL 和可能含凭据的文本', async t => {
  const f = await fixture(t);
  for (const [bytes, reason] of [
    [Buffer.alloc(256 * 1024 + 1), /256 KiB/], [Buffer.from([0xff]), /UTF-8/],
    [Buffer.from([0x41, 0]), /NUL/], [Buffer.from('accessToken="fixture-secret"'), /凭据/],
  ]) {
    Object.assign(f.item, { size: bytes.length, sha256: sha256(bytes) });
    f.reviewed.sha256 = f.item.sha256;
    await f.put(f.game, f.item.path, bytes);
    await f.save();
    await assert.rejects(f.read, reason);
  }
  await f.put(f.root, f.mapping.projectPath, Buffer.alloc(256 * 1024 + 1));
  await f.put(f.game, f.item.path, 'bonus = 3');
  Object.assign(f.item, { size: 9, sha256: sha256('bonus = 3') });
  f.reviewed.sha256 = f.item.sha256;
  await f.save();
  await assert.rejects(f.read, /256 KiB/);
});
