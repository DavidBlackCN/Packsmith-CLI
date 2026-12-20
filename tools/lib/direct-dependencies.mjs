import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describeLockedProject, managedTypes, runDependencyOperations } from './apply-dependencies.mjs';
import { publishChanges } from './apply-publish.mjs';
import { validateMetadata } from './check.mjs';
import { isCompatibleRelease, validReleaseFile } from './dependency-catalog.mjs';
import { run, sha256 } from './pakku.mjs';
import { loadWorkspace, safePath } from './workspace.mjs';

const lockFile = 'pakku-lock.json';

function projectRules(config, project) {
  // Pakku matches IDs, slugs and aliases literally, and ignores case and whitespace for display names.
  const normalize = value => value.toLowerCase().replace(/\s/g, '');
  const keys = new Set([...Object.values(project.id ?? {}).map(String), ...Object.values(project.slug ?? {})]);
  const names = Object.values(project.name ?? {}).map(normalize);
  let aliases = project.aliases ?? [];
  const rules = [];
  for (const [key, rule] of Object.entries(config.projects ?? {})) {
    if (!keys.has(key) && !aliases.includes(key) && !names.includes(normalize(key))) continue;
    rules.push({ ...rule, key });
    aliases = rule.aliases ?? aliases;
  }
  return rules;
}

export async function readTargetMetadata(root, target) {
  const workspace = await loadWorkspace(root);
  if (!isDeepStrictEqual(target, workspace.targets.find(t => t.id === target.id))) {
    throw new Error('实例定义已变化，请重新打开依赖管理');
  }
  const dir = await safePath(root, target.path);
  const [configBytes, lockBytes] = await Promise.all(['pakku.json', lockFile].map(async name =>
    fs.readFile(await safePath(dir, name))));
  const config = JSON.parse(configBytes), lock = JSON.parse(lockBytes);
  validateMetadata(config, lock);
  return { config, lock, configBytes, lockBytes, lockHash: sha256(lockBytes), configHash: sha256(configBytes) };
}

export function describeDependencies(config, lock) {
  return (lock.projects ?? []).filter(p => managedTypes.includes(p.type))
    .map(p => ({ ...describeLockedProject(p), slugs: p.slug ?? {}, updateStrategy: p.update_strategy,
      rules: projectRules(config, p) }));
}

export async function listLockedDependencies(root, target) {
  const { config, lock, lockHash, configHash } = await readTargetMetadata(root, target);
  return { lock, lockHash, configHash, projects: describeDependencies(config, lock) };
}

export async function listLockedMods(root, target) {
  const result = await listLockedDependencies(root, target);
  return { ...result, projects: result.projects.filter(p => p.type === 'MOD') };
}

export async function prepareDirectDependencies(root, target, operations, options = {}) {
  options.signal?.throwIfAborted();
  if (!operations.length) throw new Error('请先选择要变更的依赖');
  const before = await readTargetMetadata(root, target);
  if (options.expectedLockHash && before.lockHash !== options.expectedLockHash) throw new Error('选择期间锁文件已变化');
  if (options.expectedConfigHash && before.configHash !== options.expectedConfigHash) throw new Error('选择期间 Pakku 配置已变化，请重新检查依赖');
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
    const { changes, reviews } = await runDependencyOperations(root, dir, requests, op => {
      const { platform, release } = op;
      if (before.lock.target !== 'multiplatform' && before.lock.target !== platform) throw new Error('所选来源与实例的发行平台不符');
      if (!validReleaseFile(platform, release) || !isCompatibleRelease(release, before.lock)) {
        throw new Error('发布文件缺少兼容标签、长度或所需哈希');
      }
      return { item: { path: release.fileName, size: release.size, ...release.hashes }, releases: { [platform]: release } };
    }, { ...options, evidenceDir: temp.path });
    const after = await fs.readFile(await safePath(dir, lockFile));
    const config = JSON.parse(await fs.readFile(await safePath(dir, 'pakku.json')));
    if (!isDeepStrictEqual(config, before.config)) {
      throw new Error('Pakku 同时修改了 pakku.json 工程配置。请在实例副本中核对项目的 side / update_strategy 与锁文件，再一起处理。');
    }
    const lock = JSON.parse(after);
    validateMetadata(config, lock);
    for (const op of requests.filter(op => op.action !== 'remove')) {
      const project = lock.projects?.find(p => String(p.id?.[op.platform]) === String(op.release.projectId));
      for (const platform of target.artifacts.filter(kind => kind !== 'serverpack')) {
        if (!project?.files?.some(f => f.type === platform)) throw new Error('新锁缺少此实例所发行的平台文件：' + platform);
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
    const pinned = p => p.update_strategy === 'NONE' || projectRules(config, p).some(r => r.update_strategy === 'NONE');
    for (const { name, direct, before: old, after: next } of changes) {
      const prior = old && before.lock.projects.find(p => p.pakku_id === old.pakkuId);
      const current = next && lock.projects.find(p => p.pakku_id === next.pakkuId);
      if (prior && current && pinned(prior)) {
        if (!direct && !isDeepStrictEqual(old.files, next.files)) throw new Error('连带变更会替换已固定的依赖：' + name);
        if (!pinned(current)) throw new Error('更新会解除固定版本，请先核对 Pakku 更新策略：' + name);
      }
      if (direct) {
        for (const rule of projectRules(config, current ?? prior)) keptRules.push({ name, removed: !next, rule });
      }
    }
    options.signal?.throwIfAborted();
    return { target, changes, reviews, keptRules, staged: dir, diffPath, before: before.lockHash, after: sha256(after),
      configHash: before.configHash, dispose: temp.remove };
  } catch (error) {
    await temp.remove();
    throw error;
  }
}

export async function applyDirectDependencies(root, target, preview, { acceptRuntime = false } = {}) {
  if (!isDeepStrictEqual(preview.target, target)) throw new Error('此预览属于另一个实例');
  if (preview.reviews?.some(r => r.kind === 'confirm-version') && !acceptRuntime) {
    throw new Error('平台指定版本与候选锁不同。核对 fabric.mod.json 和实际版本后，仅对此预览使用 --accept-runtime 确认。');
  }
  const verify = async () => {
    if ((await readTargetMetadata(root, target)).configHash !== preview.configHash) throw new Error('预览后 Pakku 配置已变化');
  };
  await verify();
  if (!preview.changes.length) return { alreadyApplied: true };
  return publishChanges(root, target, preview.staged, [{ path: lockFile, before: preview.before, after: preview.after }], verify);
}
