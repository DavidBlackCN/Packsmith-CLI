// Run from an installed checkout with `pnpm verify:build`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';
import pkg from '../package.json' with { type: 'json' };
import { verifyApprovedFeature } from './verify-apply.mjs';
import { verifyMixedArtifacts, verifyMixedFeature } from './verify-mixed.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const temp = path.join(repo, '.work');
await fs.mkdir(temp, { recursive: true });
const root = await fs.mkdtemp(path.join(temp, 'Packsmith 构建 '));
const installed = path.join(root, 'node_modules', '@packsmith', 'cli');
const loadTool = name => import(pathToFileURL(path.join(installed, 'tools', name)));
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const writeJson = async (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2) + '\n');
const resources = [
  ['config/fixture-common.json', 'overrides', 'common'],
  ['config/fixture-client.json', 'client-overrides', 'client'],
  ['config/fixture-server.json', 'server-overrides', 'server']
];

async function createFixture(loader, version) {
  const id = `${loader}-fixture`;
  const target = { id, path: `packs/${id}`, artifacts: ['modrinth', 'serverpack'] };
  const dir = path.join(root, target.path);
  await fs.mkdir(dir, { recursive: true });
  await writeJson(path.join(dir, 'pakku.json'), { name: id, version: '1.0.0', overrides: ['config'] });
  await writeJson(path.join(dir, 'pakku-lock.json'), {
    target: 'modrinth', mc_versions: ['1.21.1'], loaders: { [loader]: version }, lockfile_version: 2
  });
  for (const [gamePath, folder, side] of resources) {
    const file = side === 'common' ? path.join(dir, gamePath) : path.join(dir, '.pakku', folder, gamePath);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writeJson(file, { target: id, side });
  }
  await fs.writeFile(path.join(dir, 'config', `target-probe-${id}.txt`), id);
  return target;
}

function pnpm(cwd, ...args) {
  // Reuse the runner from pnpm verify:build. No shell quoting or .cmd shims.
  const runner = process.env.npm_execpath;
  assert.ok(runner, '请运行 pnpm verify:build');
  const [program, ...argv] = /\.[cm]?js$/i.test(runner) ? [process.execPath, runner] : [runner];
  return execFileSync(program, [...argv, ...args], { cwd, encoding: 'utf8', windowsHide: true });
}

async function installPackage() {
  pnpm(repo, 'pack', '--out', path.join(root, 'cli.tgz'));
  await writeJson(path.join(root, 'package.json'), {
    private: true, packageManager: pkg.packageManager,
    scripts: { mp: 'packsmith', targets: 'packsmith targets' },
    devDependencies: { '@packsmith/cli': 'file:./cli.tgz' },
  });
  pnpm(root, 'install', '--ignore-scripts', '--prefer-offline', '--no-frozen-lockfile');
  for (const dir of [path.join(root, 'tools'), path.join(root, 'tests'), path.join(installed, 'tests')]) {
    await assert.rejects(fs.access(dir), { code: 'ENOENT' });
  }
  assert.equal(pnpm(root, '--silent', 'mp', '--version').trim(), pkg.version);
  const { bin } = await readJson(path.join(installed, 'package.json'));
  const entry = path.join(installed, bin.packsmith);
  const cli = (...args) => execFileSync(process.execPath, [entry, ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
  });
  assert.match(cli('help'), /intake/);
  assert.throws(() => cli('menu'), /菜单需要交互式终端/);
  console.log('临时工程已从本地 tarball 安装 ' + pkg.name + '@' + pkg.version + '，命令入口验证通过。');
  return cli;
}

async function snapshot(directory) {
  const hashes = {};
  for (const entry of await fs.readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      hashes[path.relative(directory, file)] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    }
  }
  return hashes;
}

async function verifyMigration(runMenu, cli, primary) {
  const id = 'fabric-next';
  const old = path.join(root, primary.path);
  const before = await snapshot(old);
  const choices = ['管理工程', '从旧实例创建新版', primary.id, 'Fabric', '本地文件', '预览新实例', null];
  const inputs = [id, '1.21.4', '0.16.14'];
  await runMenu(root, {
    ask: () => inputs.shift(),
    choose(title, labels, { home }) {
      const key = choices.shift();
      if (key === null) { assert.equal(home.target, id); return null; }
      const index = labels.findIndex(label => label.startsWith(key));
      assert.notEqual(index, -1, title + ' 缺少菜单项 ' + key);
      return index;
    },
    chooseMany(_, labels, { initiallyChecked }) {
      assert.deepEqual(initiallyChecked, []);
      return labels.flatMap((name, i) => name.includes('fixture-') ? [i] : []);
    },
    async confirm(_, { facts }) {
      assert.equal(Object.fromEntries(facts).新建目录, 'packs/' + id);
      await assert.rejects(fs.access(path.join(root, 'packs', id)), { code: 'ENOENT' });
      return true;
    },
    write() {}, status() {}, error: reason => assert.fail(reason),
  });
  assert.equal(choices.length, 0);
  cli('build', '--target', id);
  const dir = path.join(root, 'dist', id);
  const [folder] = await fs.readdir(dir);
  const report = await readJson(path.join(dir, folder, 'build-report.json'));
  assert.deepEqual(report.dependencies, { minecraft: '1.21.4', 'fabric-loader': '0.16.14' });
  await verifyMixedArtifacts(path.join(dir, folder), report);
  for (const { kind, name } of report.artifacts) {
    const entries = unzipSync(await fs.readFile(path.join(dir, folder, name)));
    assert.equal(Object.keys(entries).some(p => p.includes('target-probe-')), false);
    for (const [gamePath, folder, side] of resources) {
      const file = kind === 'modrinth' ? folder + '/' + gamePath : gamePath;
      if (kind === 'serverpack' && side === 'client') assert.equal(entries[file], undefined);
      else assert.deepEqual(JSON.parse(Buffer.from(entries[file])), { target: primary.id, side });
    }
  }
  assert.deepEqual(await snapshot(old), before);
  console.log('已从旧实例创建新版，验证了新锁、文件选择、分发侧别及旧实例隔离。');
}

async function verifyArtifacts(target, loader, version) {
  const dir = path.join(root, 'dist', target.id);
  const files = (await fs.readdir(dir, { recursive: true })).filter(name => /\.(mrpack|zip)$/.test(name));
  assert.equal(files.length, 2, `产物数量与预期不符: ${dir}`);
  for (const suffix of ['.mrpack', '.zip']) {
    const file = files.find(name => name.endsWith(suffix));
    assert.ok(file, `缺少 ${target.id} 的 ${suffix} 产物`);
    const entries = unzipSync(await fs.readFile(path.join(dir, file)));
    const mrpack = suffix === '.mrpack';
    if (mrpack) {
      const index = JSON.parse(Buffer.from(entries['modrinth.index.json']).toString('utf8'));
      assert.equal(index.game, 'minecraft');
      assert.equal(index.formatVersion, 1);
      assert.deepEqual(index.dependencies, { minecraft: '1.21.1', [loader]: version });
    }
    for (const [gamePath, folder, side] of resources) {
      const source = side === 'common' ? gamePath : path.join('.pakku', folder, gamePath);
      const expected = await fs.readFile(path.join(root, target.path, source));
      const matching = Object.keys(entries).filter(key => key === gamePath || key.endsWith('/' + gamePath));
      if (!mrpack && side === 'client') {
        assert.deepEqual(matching, [], '服务端 ZIP 混入客户端文件');
      } else {
        const key = mrpack ? `${folder}/${gamePath}` : gamePath;
        assert.deepEqual(matching, [key], `侧别不正确: ${gamePath}`);
        assert.deepEqual(Buffer.from(entries[key]), expected, `覆盖内容不正确: ${key}`);
      }
    }
    const probes = Object.keys(entries).filter(name => path.posix.basename(name).startsWith('target-probe-'));
    const probe = (mrpack ? 'overrides/' : '') + `config/target-probe-${target.id}.txt`;
    assert.deepEqual(probes, [probe], '构建混入了其他实例的文件');
  }
}

try {
  const cli = await installPackage();
  const { initializeTarget } = await loadTool('lib/target-init.mjs');
  const { createTarget } = await loadTool('lib/target-management.mjs');
  const { runMenu } = await loadTool('menu.mjs');
  const { reviewFromMenu } = await loadTool('menu-review.mjs');
  await fs.copyFile(new URL('./fixtures/toolchain.json', import.meta.url), path.join(root, 'toolchain.json'));
  const { pakku } = await readJson(path.join(root, 'toolchain.json'));
  const cached = `.cache/pakku-${pakku.version}.jar`;
  await fs.mkdir(path.join(root, '.cache'));
  try {
    await fs.copyFile(path.join(repo, cached), path.join(root, cached));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  cli('bootstrap');

  const workspaceFile = path.join(root, 'workspace.json');
  const primary = await createFixture('fabric', '0.16.14');
  await writeJson(workspaceFile, { targets: [primary] });
  assert.ok(pnpm(root, '--silent', 'targets').includes(primary.id));
  const packs = path.join(root, 'packs');
  const singleBefore = await snapshot(packs);
  cli('check');
  cli('build');
  await verifyArtifacts(primary, 'fabric-loader', '0.16.14');
  assert.deepEqual(await snapshot(packs), singleBefore, '单实例检查或构建改动了源文件');
  console.log('单实例的默认选择、MRPACK 与服务端 ZIP 验证通过。');

  // Keep the first build apart so it cannot satisfy checks on the next one.
  await fs.rename(path.join(root, 'dist'), path.join(root, 'single-target-dist'));
  const other = await createFixture('neoforge', '21.1.172');
  await writeJson(workspaceFile, { targets: [primary, other] });
  const listing = cli('targets');
  assert.ok(listing.includes(primary.id) && listing.includes(other.id));
  const multiBefore = await snapshot(packs);
  const menuChoices = ['检查与构建', '检查多个实例', '检查与构建', '构建多个实例', null];
  const batchLog = [];
  await runMenu(root, {
    choose(title, labels) {
      const label = menuChoices.shift();
      if (label === null) return null;
      assert.ok(labels.includes(label), title + ' 缺少菜单项 ' + label);
      return labels.indexOf(label);
    },
    chooseMany(_, labels) {
      assert.deepEqual(labels, [primary.id, other.id]);
      return [0, 1];
    },
    error: reason => assert.fail(reason),
    write: line => batchLog.push(line),
    status: (_, line) => batchLog.push(line),
  });
  assert.ok(batchLog.includes('检查成功：' + primary.id + '、' + other.id));
  assert.ok(batchLog.includes('构建成功：' + primary.id + '、' + other.id));
  await verifyArtifacts(primary, 'fabric-loader', '0.16.14');
  await verifyArtifacts(other, 'neoforge', '21.1.172');
  assert.deepEqual(await snapshot(packs), multiBefore, '双实例检查或构建改动了源文件');
  console.log('双实例的显式选择、Loader、覆盖文件侧别和产物隔离验证通过。');

  const fresh = { id: 'fabric-1.20.1', path: 'packs/fabric-1.20.1', artifacts: ['modrinth', 'serverpack'] };
  await createTarget(root, fresh, dir => initializeTarget(dir, {
    name: fresh.id, version: '0.1.0', mc: '1.20.1', loader: 'fabric', loaderVersion: '0.16.14', platform: 'modrinth',
  }));
  assert.ok(cli('targets').includes(fresh.id));
  cli('build', '--target', fresh.id);
  const output = path.join(root, 'dist', fresh.id);
  const [build] = await fs.readdir(output);
  const report = await readJson(path.join(output, build, 'build-report.json'));
  assert.deepEqual(report.dependencies, { minecraft: '1.20.1', 'fabric-loader': '0.16.14' });
  assert.deepEqual(report.artifacts.map(file => file.kind), fresh.artifacts);
  console.log('新建的空实例已登记，首次构建的 MRPACK 和服务端 ZIP 验证通过。');
  const client = { ...fresh, artifacts: ['modrinth'] };
  await writeJson(workspaceFile, { targets: [primary, other, client] });
  const log = cli('build', '--target', client.id);
  assert.match(log, /跳过服务端包[\s\S]*Pakku 已导出 modrinth[\s\S]*校验归档/);
  const clientBuild = (await fs.readdir(output)).find(name => name !== build);
  const clientReport = await readJson(path.join(output, clientBuild, 'build-report.json'));
  assert.deepEqual(clientReport.artifacts.map(file => file.kind), client.artifacts);
  assert.deepEqual(clientReport.uncollected, []);
  console.log('纯客户端实例仅生成 MRPACK，未额外导出服务端 ZIP。');
  await verifyMixedFeature(root, primary, cli, snapshot);
  await verifyMigration(runMenu, cli, primary);
  await verifyApprovedFeature(root, primary, other, cli, reviewFromMenu);
} finally {
  assert.equal(path.dirname(root), temp);
  await fs.rm(root, { recursive: true, force: true });
}
