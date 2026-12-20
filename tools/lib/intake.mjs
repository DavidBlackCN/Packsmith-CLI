import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inspectTarget } from './check.mjs';
import { missingConfigs } from './intake-configs.mjs';
import { missingLockedProjects, renderIntakeReport, summarizeIntake } from './intake-report.mjs';
import { scanInstance } from './intake-scan.mjs';
import { compareScans, stageSources } from './intake-sources.mjs';
import { createTargetComparison } from './review-target.mjs';
import { safePath } from './workspace.mjs';

async function localReview(root, target, manifest) {
  if (!target) return;
  try {
    const info = await inspectTarget(root, target);
    const compare = createTargetComparison(info, target);
    const items = manifest.items.map(item => ({ path: item.path, kind: item.kind, comparison: compare(item) }));
    return {
      target: { ...target, mcVersions: info.lock.mc_versions, loaders: info.lock.loaders },
      items, offline: true, missingLocked: missingLockedProjects(info.lock, items, info.config),
      missingConfigs: missingConfigs(info, target, items),
    };
  } catch (error) {
    return { target, error: error instanceof SyntaxError ? '请检查 pakku.json 和 pakku-lock.json 的格式' : error.message };
  }
}

function contains(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Stage and publish on the same volume. Windows requires moving a nonempty current aside first.
export async function runIntake(root, directory, { world, target, signal } = {}) {
  signal?.throwIfAborted();
  const source = await fs.realpath(path.resolve(directory));
  if (!(await fs.stat(source)).isDirectory()) throw new Error('采集来源必须是游戏目录');
  await fs.access(source, constants.R_OK | constants.X_OK);
  const output = await safePath(await fs.realpath(root), '.intake');
  if (contains(source, output) || contains(output, source)) {
    throw new Error('游戏目录与采集输出 .intake/ 不能互相包含');
  }
  await fs.mkdir(output, { recursive: true });
  const pending = path.join(output, '.pending');
  try {
    await fs.mkdir(pending);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('已有采集正在运行，或上次采集中断。请检查 .intake/.pending/，恢复步骤见 README。');
    throw error;
  }

  let keepBackup = false;
  try {
    const current = await safePath(output, 'current');
    const existing = await fs.lstat(current).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing && !existing.isDirectory()) throw new Error('.intake/current 不是目录');
    const next = path.join(pending, 'next');
    const previous = path.join(pending, 'previous');
    await fs.mkdir(path.join(next, 'files'), { recursive: true });
    const scannedAt = new Date().toISOString();
    const start = performance.now();
    const { items, issues, stats } = await scanInstance(source, next, { world, signal });
    signal?.throwIfAborted();
    const instance = target && { id: target.id, path: target.path };
    const manifest = {
      schema: 1, scanId: randomUUID(), source, world, scannedAt, target: instance,
      stats: { ...stats, elapsedMs: Math.round(performance.now() - start) }, items, issues,
    };
    manifest.previousComparison = compareScans(manifest, await stageSources(root, next, manifest, instance));
    const review = await localReview(root, instance, manifest);
    if (review?.error) manifest.comparisonError = review.error;
    if (review?.missingLocked) manifest.missingLocked = review.missingLocked;
    if (review?.missingConfigs) manifest.missingConfigs = review.missingConfigs;
    manifest.summary = summarizeIntake(manifest, review);
    await fs.writeFile(path.join(next, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    await fs.writeFile(path.join(next, 'report.md'), renderIntakeReport(manifest, review));
    signal?.throwIfAborted();
    if (existing) {
      await fs.rename(current, previous);
      keepBackup = true;
    }
    try {
      signal?.throwIfAborted();
      await fs.rename(next, current);
    } catch (error) {
      if (keepBackup) {
        await fs.rename(previous, current);
        keepBackup = false;
      }
      throw error;
    }
    keepBackup = false;
    return manifest;
  } finally {
    if (!keepBackup) await fs.rm(pending, { recursive: true, force: true });
  }
}
