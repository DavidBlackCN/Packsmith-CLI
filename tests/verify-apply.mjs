import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';

// The approved feature retires one locked dependency and adds only its replacement recipe.
export async function verifyApprovedFeature(root, target, other, cli, reviewFromMenu) {
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, windowsHide: true, encoding: 'utf8' });
  const json = data => JSON.stringify(data, null, 2) + '\n';
  const read = async name => JSON.parse(await fs.readFile(path.join(root, name), 'utf8'));
  async function put(name, bytes) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  }
  const lockPath = target.path + '/pakku-lock.json';
  const lock = await read(lockPath);
  const retired = 'OldRecipes000001';
  lock.projects = [{
    pakku_id: retired, type: 'MOD', side: 'BOTH', slug: { modrinth: 'retired-recipes' },
    name: { modrinth: 'Retired Recipes' }, id: { modrinth: 'OldRecip' },
    files: [{ type: 'modrinth', file_name: 'old.jar', mc_versions: ['1.21.1'], loaders: ['fabric'], release_type: 'release',
      url: 'https://example.invalid/old.jar', id: 'OldV0001', parent_id: 'OldRecip',
      hashes: { sha512: '1'.repeat(128), sha1: '2'.repeat(40) }, required_dependencies: [], size: 123,
      date_published: '2025-01-01T00:00:00Z' }],
  }];
  await put(lockPath, json(lock));
  const { results } = JSON.parse(cli('deps', 'remove', '--target', target.id, '--project', 'OldRecip', '--json'));
  assert.equal(results[0].status, 'ready');
  assert.deepEqual(await read(lockPath), lock);
  const applied = JSON.parse(cli('deps', 'apply', '--prepared', results[0].preview.id, '--json'));
  assert.equal(applied.target.id, target.id);
  assert.equal(applied.alreadyApplied, false);
  assert.equal((await read(lockPath)).projects?.length ?? 0, 0);
  // Reuse the same fixture for the independent feature-based removal below.
  await put(lockPath, json(lock));
  git('init', '-q');
  git('add', '--', 'packs');
  const game = 'Dev/.minecraft/versions/Playtest';
  const recipe = 'kubejs/server_scripts/plate.js', visual = 'config/visual.json';
  const code = "ServerEvents.recipes(e => e.shapeless('minecraft:heavy_weighted_pressure_plate', ['minecraft:iron_ingot']))\n";
  await put(game + '/' + recipe, code);
  await put(game + '/' + visual, '{"enabled":true}\n');
  cli('intake', path.join(root, game));
  cli('review', '--target', target.id, '--offline');
  const reviewed = JSON.parse(cli('review', '--target', target.id, '--file', recipe));
  assert.equal(reviewed.instance.text, code);
  const { scanId } = await read('.intake/current/manifest.json');
  const destination = '.pakku/overrides/' + recipe;
  const proposal = '.intake/current/targets/' + target.id + '/proposal.json';
  await put(proposal, json({ schema: 1, scanId, target: target.id, features: [
    { id: 'recipe', title: '用脚本替代旧配方 Mod', operations: [
      { type: 'file', path: recipe, destination, side: 'common' },
      { type: 'dependency', action: 'remove', from: retired },
    ] },
    { id: 'visual', title: '视觉设置', operations: [{ type: 'file', path: visual, destination: visual, side: 'common' }] },
  ] }));
  const preview = cli('preview', '--feature', 'recipe', '--target', target.id);
  const id = /预览编号：([a-f0-9]{64})/.exec(preview)?.[1];
  assert.ok(id, preview);
  assert.match(preview, /Retired Recipes/);
  const diff = await fs.readFile(path.join(root, '.work/prepared', id, 'changes.diff'), 'utf8');
  assert.ok(diff.includes(code.trim()) && diff.includes('Retired Recipes'));
  assert.doesNotMatch(diff, /visual\.json/);
  const status = () => [git('diff', '--name-only', '--', 'packs'), git('ls-files', '--others', '--exclude-standard', '--', 'packs')]
    .join('\n').split(/\r?\n/).filter(Boolean).sort();
  assert.deepEqual(status(), []);
  const applying = (...extra) => cli('apply', '--prepared', id, ...extra);
  assert.throws(() => applying('--target', other.id), /实例/);
  await put(game + '/' + recipe, code + '// later edit\n');
  assert.throws(() => applying('--target', target.id), /变化|重新采集|哈希|SHA/);
  assert.deepEqual(status(), []);
  await put(game + '/' + recipe, code);
  const menu = [];
  await reviewFromMenu(root, target, {
    write: line => menu.push(line),
    choose: (_, choices, { section }) => {
      if (section === 'REVIEW ACTION') return choices.indexOf('按功能提案选择');
      assert.match(choices[0], /使用已有审查/);
      return 0;
    },
    chooseMany: (_, labels, { descriptions }) => {
      const index = labels.findIndex(label => label.includes('[recipe]'));
      assert.notEqual(index, -1);
      assert.equal(descriptions[index].meta[0], '文件操作 1 项 · 依赖操作 1 项');
      assert.ok(descriptions[index].meta.some(line => line.includes(recipe)));
      assert.ok(descriptions[index].meta.some(line => line.includes('移除依赖') && line.includes(retired)));
      return [index];
    },
    async confirm(_, { facts }) {
      const menuId = /预览编号：([a-f0-9]{64})/.exec(menu.join('\n'))?.[1];
      assert.ok(menuId);
      const summary = Object.fromEntries(facts);
      assert.equal(summary.预览编号, menuId);
      assert.equal(summary.文件变更, '新增 1 · 修改 1 · 移除 0');
      assert.equal(summary.依赖变更, '直接 1 · 连带 0');
      assert.equal(await fs.readFile(path.join(root, '.work/prepared', menuId, 'changes.diff'), 'utf8'), diff);
      return true;
    },
  }, () => true);
  assert.ok(menu.some(line => line.includes('已写入，检查与构建通过')));
  const output = applying('--target', target.id);
  assert.match(output, /重新检查与构建通过/);
  assert.deepEqual(status(), [lockPath, target.path + '/' + destination].sort());
  assert.equal((await read(lockPath)).projects?.length ?? 0, 0);
  for (const transcript of [menu.join('\n'), output]) {
    const out = /产物：(.+)/.exec(transcript)[1].trim();
    for (const name of await fs.readdir(out)) {
      if (!/\.(mrpack|zip)$/.test(name)) continue;
      const archive = unzipSync(await fs.readFile(path.join(out, name)));
      const prefix = name.endsWith('.mrpack') ? 'overrides/' : '';
      assert.equal(Buffer.from(archive[prefix + recipe]).toString('utf8'), code);
      assert.ok(!archive[prefix + visual]);
    }
  }
  console.log('菜单与 CLI 预览差异一致。部分批准、过期候选拦截和两次构建的实际产物均通过验证。');

  // A fresh intake has no proposal. Adopt just the selected config through the same publish/build path.
  cli('intake', path.join(root, game));
  cli('review', '--target', target.id, '--offline');
  await assert.rejects(fs.access(path.join(root, proposal)), { code: 'ENOENT' });
  const configLog = [];
  await reviewFromMenu(root, target, {
    write: line => configLog.push(line),
    choose(_, labels, { section }) {
      if (section === 'REVIEW MODE') return 0;
      if (section === 'REVIEW ACTION') return labels.indexOf('按文件查看与采纳配置');
      if (section === 'CONFIGS') return labels.indexOf('导入配置');
      assert.equal(section, 'CONFIG IMPORT SIDE');
      return labels.indexOf('公共');
    },
    chooseMany(_, labels, { section }) {
      assert.equal(section, 'CONFIG IMPORT');
      const index = labels.findIndex(label => label.includes(path.posix.basename(visual)));
      assert.notEqual(index, -1, '缺少配置文件 ' + visual);
      return [index];
    },
    confirm(_, { section, facts }) {
      assert.equal(section, 'APPLY');
      assert.equal(Object.fromEntries(facts).所选配置位置, '1 项');
      assert.ok(configLog.at(-1).includes('+{"enabled":true}'));
      assert.ok(configLog.some(line => line.includes(target.path + '/' + visual)));
      return true;
    },
  }, () => true);
  assert.equal(await fs.readFile(path.join(root, target.path, visual), 'utf8'), '{"enabled":true}\n');
  assert.deepEqual(status(), [lockPath, target.path + '/' + destination, target.path + '/' + visual].sort());
  await assert.rejects(fs.access(path.join(root, proposal)), { code: 'ENOENT' });
  const configOut = /产物：(.+)/.exec(configLog.join('\n'))[1].trim();
  for (const artifact of (await read(path.relative(root, path.join(configOut, 'build-report.json')))).artifacts) {
    const archive = unzipSync(await fs.readFile(path.join(configOut, artifact.name)));
    const archived = (artifact.kind === 'modrinth' ? 'overrides/' : '') + visual;
    assert.equal(Buffer.from(archive[archived]).toString('utf8'), '{"enabled":true}\n');
  }
  console.log('无提案时，按文件采纳的配置已写入正式实例，并进入 MRPACK 和服务端 ZIP。');

  // The previous intakes had no explicit target. Establish this target's own baseline.
  const current = '.intake/current', reviewDir = current + '/targets/' + target.id;
  const collect = () => cli('intake', path.join(root, game), '--target', target.id);
  const beforeScan = status();
  collect();
  const baseline = await read(current + '/manifest.json');
  assert.equal(baseline.source, await fs.realpath(path.join(root, game)));
  assert.deepEqual(baseline.target, { id: target.id, path: target.path });
  const unmanaged = 'config/other/visual.json';
  await put(game + '/' + visual, '{"enabled":false}\n');
  await put(game + '/' + unmanaged, '{"other":true}\n');
  await put(game + '/' + visual + '.bak', '{"enabled":true}\n');
  collect();
  cli('review', '--target', target.id, '--offline');
  const scan = await read(current + '/manifest.json');
  assert.equal(scan.previousComparison.scanId, baseline.scanId);
  assert.deepEqual(scan.previousComparison.changed, [visual]);
  assert.deepEqual(scan.previousComparison.added, [unmanaged]);
  assert.deepEqual(scan.summary.delta, { changed: 1 });
  const review = await read(reviewDir + '/review.json');
  assert.equal(review.items.find(i => i.path === unmanaged).comparison.mappings.length, 0);
  const text = JSON.parse(cli('review', '--target', target.id, '--file', unmanaged));
  assert.equal(text.instance.text, '{"other":true}\n');
  for (const dir of [current, reviewDir]) {
    const report = await fs.readFile(path.join(root, dir, 'report.md'), 'utf8');
    assert.match(report, /## 本轮变化[\s\S]*修改.*config\/visual\.json.*内容不同/);
    assert.doesNotMatch(report, /config\/other|visual\.json\.bak/);
  }
  assert.equal(await fs.readFile(path.join(root, target.path, visual), 'utf8'), '{"enabled":true}\n');
  assert.deepEqual(status(), beforeScan);
  console.log('重新采集后，两份报告只列出已托管配置的变化。同名未托管配置可按需查看，备份已忽略，实例未改动。');
}
