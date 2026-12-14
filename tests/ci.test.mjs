import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildCiTarget, classifyChanges, planCi } from '../tools/ci.mjs';

const workspace = { targets: ['a', 'b'].map(id => ({ id, path: 'packs/' + id, artifacts: ['serverpack'] })) };
const none = { targets: [], tests: false, verify: false };
const everything = { targets: ['a', 'b'], tests: true, verify: true };

test('根据包内容、构建输入、维护工具和普通文档选择预览与验证范围', () => {
  const plan = (...files) => classifyChanges(workspace, files);
  assert.deepEqual(plan('README.md', 'docs/maintenance.md', '.agents/skills/modpack-maintainer/SKILL.md'), none);
  assert.deepEqual(plan('packs/a/.pakku/overrides/AGENTS.md'), { ...none, targets: ['a'] });
  assert.deepEqual(plan('packs/b/pakku-lock.json', 'tests/ci.test.mjs'), { targets: ['b'], tests: true, verify: false });
  for (const file of ['workspace.json', 'package.json', 'toolchain.json', 'pnpm-lock.yaml', 'tools/lib/build.mjs',
    'tools/lib/content-policy.mjs', 'tools/ci.mjs', '.github/workflows/ci.yml', '.github/actions/setup/action.yml',
    '.github/actions/pakku/action.yml', 'vendor/packsmith-cli-3.0.0-dev.1.tgz']) {
    assert.deepEqual(plan(file), everything, file);
  }
  for (const file of ['tools/lib/intake-jar.mjs', 'tools/lib/review.mjs', 'tools/lib/apply-publish.mjs',
    'tools/lib/curseforge-fingerprint.mjs', 'tests/verify-apply.mjs']) {
    assert.deepEqual(plan(file), { targets: [], tests: true, verify: true }, file);
  }
});

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'Packsmith CI '));
  t.after(async () => {
    assert.equal(path.dirname(root), temp);
    await fs.rm(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  const put = async (name, bytes) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  await put('workspace.json', JSON.stringify(workspace));
  await put('.gitignore', 'dist/\n.work/\nnode_modules/\n');
  await put('package.json', '{}');
  for (const target of workspace.targets) await put(target.path + '/pakku.json', '{}');
  return { root, git, put, commit, first: commit() };
}

test('push 只看本次提交范围；跨 Target 移动选两包，随后的文档 push 不触发预览', async t => {
  const f = await fixture(t);
  await f.put('packs/a/中文文件.md', 'one');
  const added = f.commit();
  const push = (before, after) => planCi(f.root, 'push', { before, after });
  assert.deepEqual(await push(f.first, added), { ...none, targets: ['a'] });
  f.git('mv', 'packs/a/中文文件.md', 'packs/b/中文文件.md');
  const moved = f.commit();
  assert.deepEqual(await push(added, moved), { ...none, targets: ['a', 'b'] });
  await f.put('README.md', 'docs');
  assert.deepEqual(await push(moved, f.commit()), none);
});

test('PR 从共同祖先计算累计修改，首次 push、不可达基线与手动运行保守全量', async t => {
  const f = await fixture(t);
  f.git('checkout', '-qb', 'topic');
  await f.put('packs/a/recipe.json', '{}');
  const head = f.commit();
  f.git('checkout', '-q', 'main');
  await f.put('packs/b/recipe.json', '{}');
  const base = f.commit();
  const pr = { pull_request: { base: { sha: base }, head: { sha: head } } };
  assert.deepEqual(await planCi(f.root, 'pull_request', pr), { ...none, targets: ['a'] });
  for (const before of [undefined, '0'.repeat(40), 'f'.repeat(40)]) {
    assert.deepEqual(await planCi(f.root, 'push', { before, after: head }), everything);
  }
  assert.deepEqual(await planCi(f.root, 'workflow_dispatch', {}), everything);
  assert.deepEqual(await planCi(f.root, 'push', { deleted: true }), none);
});

test('从 pnpm 链接执行的计划和清洁检查均使用调用工程', async t => {
  const f = await fixture(t);
  const install = path.join(f.root, 'node_modules/@packsmith');
  await fs.mkdir(install, { recursive: true });
  await fs.symlink(path.resolve(import.meta.dirname, '..'), path.join(install, 'cli'),
    process.platform === 'win32' ? 'junction' : 'dir');
  const event = path.join(f.root, '.work/event.json'), output = path.join(f.root, '.work/result');
  await f.put('.work/event.json', '{}');
  const invoke = command => execFileSync(process.execPath, ['node_modules/@packsmith/cli/tools/ci.mjs', command],
    { cwd: f.root, env: { ...process.env, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_PATH: event,
      GITHUB_OUTPUT: output }, stdio: 'pipe', windowsHide: true });
  invoke('plan');
  assert.match(await fs.readFile(output, 'utf8'), /^matrix=\{"target":\["a","b"\]\}$/m);
  invoke('clean');
  await f.put('packs/b/edit.txt', 'dirty');
  assert.throws(() => invoke('clean'), /edit\.txt/);
});

async function verifyBuilder(t, installed) {
  const f = await fixture(t);
  if (installed) await f.put('package.json', JSON.stringify({ devDependencies: { '@packsmith/cli': '3.0.0-dev.1' } }));
  const builder = (installed ? 'node_modules/@packsmith/cli/' : '') + 'tools/lib/build.mjs';
  await f.put(builder, `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import { execFileSync } from 'node:child_process';
    export async function build(root, target) {
      const out = path.join(root, 'dist', target.id, 'build-fixture');
      await fs.mkdir(out, { recursive: true });
      const git = execFileSync('git', ['rev-parse','HEAD'], { cwd: root, encoding: 'utf8' }).trim();
      const report = { schema: 1, targetId: target.id, git, dirty: false, missing: [],
        artifacts: [{ kind: 'serverpack', name: 'server.zip' }], uncollected: ['build/modrinth/sample.mrpack'] };
      await fs.writeFile(path.join(out, 'build-report.json'), JSON.stringify(report));
      await fs.writeFile(path.join(out, 'server.zip'), 'fixture');
      await fs.writeFile(path.join(out, 'SHA256SUMS'), 'fixture');
      return { out, report };
    }
  `);
  const head = f.commit();
  const ci = fileURLToPath(new URL('../tools/ci.mjs', import.meta.url));
  const outputFile = path.join(f.root, '.work', 'github-output');
  await fs.mkdir(path.dirname(outputFile));
  execFileSync(process.execPath, [ci, 'build'], { cwd: f.root, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, TARGET_ID: 'a', EXPECTED_COMMIT: head, GITHUB_OUTPUT: outputFile } });
  assert.equal((await fs.readFile(outputFile, 'utf8')).trim(), 'output=dist/a/build-fixture');
  await assert.rejects(buildCiTarget(f.root, 'a', '0'.repeat(40)), /预期提交/);
  await f.put('untracked.txt', 'unexpected source change');
  await assert.rejects(buildCiTarget(f.root, 'a', head), /未跟踪/);
}

test('旧标签使用所选提交的内置构建器，只上传声明的产物', t => verifyBuilder(t, false));
test('新模板使用所选提交安装的 npm 构建器，只上传声明的产物', t => verifyBuilder(t, true));

test('新模板缺包时停止，不能回退到旧 tools 或上级安装的构建器', async t => {
  const f = await fixture(t);
  await f.put('package.json', JSON.stringify({ dependencies: { '@packsmith/cli': '3.0.0-dev.1' } }));
  await f.put('tools/lib/build.mjs', "throw new Error('unexpected fallback')");
  await assert.rejects(buildCiTarget(f.root, 'a', f.commit()), { code: 'ERR_MODULE_NOT_FOUND' });
});

test('空凭据时仍实际尝试构建，保留 CurseForge 授权失败的原始错误并解释如何复验', async t => {
  const f = await fixture(t);
  await f.put('tools/lib/build.mjs', "export async function build() { throw new Error('CurseForge HTTP 403: Forbidden'); }");
  const head = f.commit();
  const env = { ...process.env, TARGET_ID: 'a', EXPECTED_COMMIT: head };
  delete env.CURSEFORGE_API_KEY;
  const ci = fileURLToPath(new URL('../tools/ci.mjs', import.meta.url));
  assert.throws(() => execFileSync(process.execPath, [ci, 'build'], { cwd: f.root, env, encoding: 'utf8',
    stdio: 'pipe', windowsHide: true }), error => {
    assert.equal(error.status, 1);
    assert.match(error.stderr, /CurseForge HTTP 403: Forbidden/);
    assert.match(error.stderr, /CURSEFORGE_API_KEY/);
    return true;
  });
});
