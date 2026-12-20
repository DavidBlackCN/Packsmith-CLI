import fs from 'node:fs/promises';
import path from 'node:path';
import { applyDirectDependencies } from './direct-dependencies.mjs';
import { compareDependencies, prepareMultiDependencies } from './multi-dependencies.mjs';
import { sha256 } from './pakku.mjs';
import { safePath } from './workspace.mjs';

const lockFile = 'pakku-lock.json';
const store = '.work/dependencies';

function validateProjects(action, projects) {
  const requests = new Map();
  for (const { platform, id, releaseId } of projects) {
    const pattern = platform === 'modrinth' ? /^[a-zA-Z0-9]+$/ : platform === 'curseforge' ? /^[1-9]\d*$/ : null;
    if (!pattern?.test(id ?? '')) throw new Error('请指定有效的平台和项目 ID');
    if (releaseId !== undefined && (action === 'remove' || typeof releaseId !== 'string' || !pattern.test(releaseId))) {
      throw new Error('发布文件 ID 无效或不适用于此次操作');
    }
    const key = platform + ':' + id;
    if (requests.has(key) && requests.get(key) !== releaseId) throw new Error('同一项目指定了不同的发布版本：' + key);
    requests.set(key, releaseId);
  }
}

// Keep only the reviewed lock and diff. The disposable Pakku working tree can contain downloads.
async function savePreview(root, action, preview) {
  const { target, before, after, configHash, changes, keptRules, reviews } = preview;
  const bytes = await fs.readFile(await safePath(preview.staged, lockFile));
  if (sha256(bytes) !== after) throw new Error('候选锁文件在准备期间已变化');
  const diff = await fs.readFile(preview.diffPath);
  // Older clients must not apply a plan that requires a separate confirmation.
  const plan = { schema: reviews.length ? 2 : 1, preparedAt: new Date().toISOString(), target, action, before, after,
    configHash, changes, keptRules, reviews, diffSha256: sha256(diff) };
  const raw = JSON.stringify(plan, null, 2) + '\n';
  const id = sha256(raw);
  const base = await safePath(root, store);
  await fs.mkdir(base, { recursive: true });
  const directory = await safePath(base, id);
  const temp = await fs.mkdtempDisposable(path.join(base, '.preparing-'));
  try {
    await fs.writeFile(path.join(temp.path, lockFile), bytes, { flag: 'wx' });
    await fs.writeFile(path.join(temp.path, 'plan.json'), raw, { flag: 'wx' });
    await fs.writeFile(path.join(temp.path, 'changes.diff'), diff, { flag: 'wx' });
    await fs.rename(temp.path, directory);
  } finally {
    await temp.remove();
  }
  return { id, directory, diffPath: path.join(directory, 'changes.diff'), changes, keptRules, reviews, before, after, configHash };
}

export async function prepareDependencyPreviews(root, targets, action, projects, options = {}) {
  validateProjects(action, projects);
  const comparison = await compareDependencies(root, targets);
  const batch = await prepareMultiDependencies(root, comparison, action, projects, options);
  try {
    const results = [];
    for (const { preview, ...row } of batch.results) {
      options.signal?.throwIfAborted();
      if (!preview) results.push(row);
      else if (!preview.changes.length) results.push({ ...row, status: 'skipped' });
      else {
        try {
          results.push({ ...row, preview: await savePreview(root, action, preview) });
        } catch (error) {
          results.push({ ...row, status: 'failed', error: error.message });
        }
      }
    }
    return results;
  } finally {
    await batch.dispose();
  }
}

export async function applyDependencyPreview(root, target, id, options) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('请用 --prepared 指定完整的依赖预览编号');
  const directory = await safePath(root, store + '/' + id);
  const raw = await fs.readFile(await safePath(directory, 'plan.json'));
  if (sha256(raw) !== id) throw new Error('依赖预览内容已变化，请重新准备');
  const plan = JSON.parse(raw);
  if (![1, 2].includes(plan.schema) || !plan.target?.id || !plan.changes?.length ||
      (plan.schema === 2 && !plan.reviews?.length)) throw new Error('依赖预览格式无效');
  if (sha256(await fs.readFile(await safePath(directory, 'changes.diff'))) !== plan.diffSha256) {
    throw new Error('预览差异已变化，请重新准备');
  }
  if (sha256(await fs.readFile(await safePath(directory, lockFile))) !== plan.after) {
    throw new Error('候选锁文件已变化，请重新准备');
  }
  const { alreadyApplied } = await applyDirectDependencies(root, target ?? plan.target, { ...plan, staged: directory }, options);
  return { id, target: plan.target, changes: plan.changes, reviews: plan.reviews, alreadyApplied };
}
