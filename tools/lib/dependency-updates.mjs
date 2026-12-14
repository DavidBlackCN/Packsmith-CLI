import { listCompatibleReleases } from './dependency-catalog.mjs';

const releaseId = release => String(release.versionId ?? release.fileId);

export async function stableRelease(source, lock, options) {
  const { releases } = await listCompatibleReleases(source.platform, source, lock, options);
  const release = releases.find(r => r.channel === 'release');
  if (release) return { release, releases };
  return { reason: releases.length ? '没有标为稳定版的兼容文件。' : '没有兼容此实例的发布文件。' };
}

async function checkProject(project, lock, options) {
  const policies = [project.updateStrategy, ...project.rules.map(rule => rule.update_strategy)];
  if (policies.includes('NONE')) {
    return { status: '已固定', reason: 'Pakku 更新策略为 NONE，已跳过。' };
  }
  if (policies.includes('FLEXVER')) {
    return { status: '待核对', reason: 'FLEXVER 按文件名比较版本，请手动指定版本。' };
  }
  if (new Set(project.files.map(file => file.platform)).size > 1) {
    return { status: '待核对', reason: '该项目锁定了多个平台的文件，请核对两个平台的对应版本。' };
  }
  const sources = lock.target === 'multiplatform' ? ['modrinth', 'curseforge'] : [lock.target];
  const platform = sources.find(p => project.projects?.[p] && project.files.some(f => f.platform === p));
  if (!platform) return { status: '待核对', reason: '锁中缺少平台项目 ID 或当前文件。' };

  const current = project.files.find(f => f.platform === platform);
  const source = { platform, id: String(project.projects[platform]), type: project.type, name: project.name };
  const { release, releases, reason } = await stableRelease(source, lock, options);
  if (!release) return { status: '暂无适配', reason };
  if (releaseId(release) === current.fileId) return { status: '无更新', reason: '已使用最新兼容稳定版。' };

  // 版本号由作者自行命名。旧锁可能没有日期，按文件 ID 从同一平台补查。
  const previous = releases.find(r => releaseId(r) === current.fileId);
  const before = Date.parse(current.date ?? previous?.date), after = Date.parse(release.date);
  if (!Number.isFinite(before) || !Number.isFinite(after)) {
    return { status: '待核对', reason: '无法比较发布日期，请手动指定版本。' };
  }
  if (after <= before) return { status: '无更新', reason: '最新兼容稳定版不晚于当前文件。' };
  return { status: '可更新', platform, current, release };
}

// 队列限制同时查询的项目数，结果按原顺序返回。
export async function mapWithProgress(projects, query, onProgress) {
  const rows = [];
  let next = 0, finished = 0, lastReport = 0;
  async function worker() {
    while (next < projects.length) {
      const i = next++;
      rows[i] = await query(projects[i], i);
      finished++;
      if (finished === projects.length || Date.now() - lastReport >= 100) {
        onProgress?.(finished, projects.length);
        lastReport = Date.now();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(projects.length, 4) }, worker));
  return rows;
}

export function checkUpdates(projects, lock, options = {}, report) {
  return mapWithProgress(projects, async project => {
    options.signal?.throwIfAborted();
    try {
      return { project, ...await checkProject(project, lock, options) };
    } catch (error) {
      options.signal?.throwIfAborted();
      return { project, status: '查询失败', reason: error.message };
    }
  }, (done, total) => report?.('正在检查更新  ' + done + ' / ' + total));
}
