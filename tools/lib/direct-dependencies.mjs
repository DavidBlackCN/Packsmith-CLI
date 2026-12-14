import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describeLockedProject, runDependencyOperations } from './apply-dependencies.mjs';
import { publishChanges } from './apply-publish.mjs';
import { validateMetadata } from './check.mjs';
import { validReleaseFile } from './dependency-catalog.mjs';
import { run, sha256 } from './pakku.mjs';
import { loadWorkspace, safePath } from './workspace.mjs';

const lockFile = 'pakku-lock.json';

function projectRules(config, project) {
  const keys = new Set([project.pakku_id, ...Object.values(project.id ?? {}), ...Object.values(project.slug ?? {})]);
  return [...keys].filter(key => Object.hasOwn(config.projects ?? {}, key)).map(key => ({ key, ...config.projects[key] }));
}

async function metadata(root, target) {
  const workspace = await loadWorkspace(root);
  if (!isDeepStrictEqual(target, workspace.targets.find(t => t.id === target.id))) {
    throw new Error('Target 定义已变化，请重新打开依赖管理');
  }
  const dir = await safePath(root, target.path);
  const [configBytes, lockBytes] = await Promise.all(['pakku.json', lockFile].map(async name =>
    fs.readFile(await safePath(dir, name))));
  const config = JSON.parse(configBytes), lock = JSON.parse(lockBytes);
  validateMetadata(config, lock);
  return { config, lock, configBytes, lockBytes, lockHash: sha256(lockBytes), configHash: sha256(configBytes) };
}

export async function listLockedMods(root, target) {
  const { config, lock, lockHash } = await metadata(root, target);
  return { lock, lockHash, projects: (lock.projects ?? []).filter(p => p.type === 'MOD')
    .map(p => ({ ...describeLockedProject(p), slugs: p.slug ?? {}, rules: projectRules(config, p) })) };
}

export async function prepareDirectDependencies(root, target, operations, options = {}) {
  if (!operations.length) throw new Error('请先选择要变更的 Mod');
  const before = await metadata(root, target);
  if (options.expectedLockHash && before.lockHash !== options.expectedLockHash) throw new Error('选择期间锁文件已变化');
  const work = await safePath(root, '.work');
  await fs.mkdir(work, { recursive: true });
  const temp = await fs.mkdtempDisposable(path.join(work, 'mod-dependencies-'));
  const dir = path.join(temp.path, 'after');
  try {
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'pakku.json'), before.configBytes);
    await fs.writeFile(path.join(dir, lockFile), before.lockBytes);
    const requests = operations.map(op => {
      if (!['add', 'update', 'remove'].includes(op.action)) throw new Error('依赖操作须为新增、更新或移除');
      return { ...op, type: 'dependency' };
    });
    const { changes } = await runDependencyOperations(root, dir, requests, op => {
      const { platform, release } = op;
      if (before.lock.target !== 'multiplatform' && before.lock.target !== platform) throw new Error('所选来源与 Target 的发行平台不符');
      if (!validReleaseFile(platform, release) || !release.gameVersions?.some(v => before.lock.mc_versions.includes(v)) ||
          !release.loaders?.some(v => Object.hasOwn(before.lock.loaders, v))) throw new Error('发布文件缺少兼容标签、长度或所需哈希');
      return { item: { path: release.fileName, size: release.size, ...release.hashes }, releases: { [platform]: release } };
    }, options);
    const after = await fs.readFile(await safePath(dir, lockFile));
    const config = JSON.parse(await fs.readFile(await safePath(dir, 'pakku.json')));
    if (!isDeepStrictEqual(config, before.config)) {
      throw new Error('Pakku 同时修改了 pakku.json 工程配置。请在 Target 副本中核对项目的 side / update_strategy 与锁文件，再一起处理。');
    }
    const lock = JSON.parse(after);
    validateMetadata(config, lock);
    for (const op of requests.filter(op => op.action !== 'remove')) {
      const project = lock.projects?.find(p => String(p.id?.[op.platform]) === String(op.release.projectId));
      for (const platform of target.artifacts.filter(kind => kind !== 'serverpack')) {
        if (!project?.files?.some(f => f.type === platform)) throw new Error('新锁缺少此 Target 所发行的平台文件：' + platform);
      }
    }
    await fs.mkdir(path.join(temp.path, 'before'));
    await fs.writeFile(path.join(temp.path, 'before', lockFile), before.lockBytes);
    const diff = await run('git', ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-ext-diff', '--no-textconv',
      '--', 'before/' + lockFile, 'after/' + lockFile], { cwd: temp.path, capture: true });
    if (![0, 1].includes(diff.code)) throw new Error('无法生成 Pakku 锁文件差异：' + diff.stderr);
    const diffPath = path.join(temp.path, 'changes.diff');
    await fs.writeFile(diffPath, diff.stdout);
    const keptRules = [];
    for (const change of changes.filter(c => c.direct)) {
      const p = change.after ? lock.projects.find(p => p.pakku_id === change.after.pakkuId) :
        before.lock.projects.find(p => p.pakku_id === change.before.pakkuId);
      for (const rule of projectRules(config, p)) keptRules.push({ name: change.name, removed: !change.after, rule });
    }
    return { target, changes, keptRules, staged: dir, diffPath, before: before.lockHash, after: sha256(after),
      configHash: before.configHash, dispose: temp.remove };
  } catch (error) {
    await temp.remove();
    throw error;
  }
}

export async function applyDirectDependencies(root, target, preview) {
  if (!isDeepStrictEqual(preview.target, target)) throw new Error('此预览属于另一个 Target');
  const verify = async () => {
    if ((await metadata(root, target)).configHash !== preview.configHash) throw new Error('预览后 Pakku 配置已变化');
  };
  await verify();
  if (!preview.changes.length) return { alreadyApplied: true };
  return publishChanges(root, target, preview.staged, [{ path: lockFile, before: preview.before, after: preview.after }], verify);
}
