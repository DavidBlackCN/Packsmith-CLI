import { applyDirectDependencies, listLockedDependencies, prepareDirectDependencies } from './direct-dependencies.mjs';
import { checkUpdates, mapWithProgress, stableRelease } from './dependency-updates.mjs';

const key = ({ platform, id }) => platform + ':' + id;

export async function compareDependencies(root, targets) {
  if (!targets.length || new Set(targets.map(t => t.id)).size !== targets.length) {
    throw new Error('请选择实例，每个实例只能选择一次');
  }
  const instances = [], rows = new Map();
  for (const target of targets) {
    try {
      const state = await listLockedDependencies(root, target);
      const index = new Map();
      // Pakku IDs are local to one lock. Names and slugs may also belong to different projects.
      for (const project of state.projects) {
        for (const platform of ['modrinth', 'curseforge']) {
          const id = String(project.projects?.[platform] ?? '');
          if (!id) continue;
          const identity = key({ platform, id });
          if (index.has(identity)) throw new Error('锁中存在重复的平台项目：' + identity);
          index.set(identity, { platform, id, project });
        }
      }
      instances.push({ target, ...state, index });
      for (const [identity, { platform, id, project }] of index) {
        if (!rows.has(identity)) rows.set(identity, { platform, id, name: project.name, type: project.type, entries: [] });
        rows.get(identity).entries.push({ target, project });
      }
    } catch (error) {
      instances.push({ target, error: error.message });
    }
  }
  return { instances, rows: [...rows.values()] };
}

async function additions(projects, lock, options, report) {
  return mapWithProgress(projects, async project => {
    options.signal?.throwIfAborted();
    try {
      const { release, reason } = await stableRelease(project, lock, options);
      return release ? { project, platform: project.platform, release } : { project, status: '暂无适配', reason };
    } catch (error) {
      options.signal?.throwIfAborted();
      return { project, status: '查询失败', reason: error.message };
    }
  }, (done, total) => report('正在查询兼容稳定版  ' + done + ' / ' + total));
}

async function resolveOperations(instance, action, selected, issues, options, report) {
  const { lock, index } = instance;
  const candidates = new Set();
  for (const input of selected) {
    const existing = index.get(key(input))?.project;
    const { name, platform } = input;
    if (action === 'add' && existing) {
      issues.push({ name, status: '已跳过', reason: '此项目已锁定。' });
    } else if (action !== 'add' && !existing) {
      issues.push({ name, status: '已跳过', reason: '此实例未锁定该平台项目。' });
    } else if (action !== 'remove' && lock.target !== 'multiplatform' && lock.target !== platform) {
      issues.push({ name, status: '已跳过', reason: '项目来源与实例发行平台不符。' });
    } else if (action === 'update' && !existing.files.some(f => f.platform === platform)) {
      issues.push({ name, status: '待核对', reason: '锁中没有所选平台的发布文件。' });
    } else {
      // A multiplatform lock can expose the same Pakku entry in two comparison rows.
      candidates.add(existing ?? input);
    }
  }
  if (action === 'remove') return [...candidates].map(project => ({ action, from: project.pakkuId }));
  const rows = action === 'add' ? await additions([...candidates], lock, options, report)
    : await checkUpdates([...candidates], lock, options, report);
  const operations = [];
  for (const { project, release, platform, status, reason } of rows) {
    if (release) operations.push({ action, platform, release, ...(action === 'update' && { from: project.pakkuId }) });
    else issues.push({ name: project.name, status, reason });
  }
  return operations;
}

export async function prepareMultiDependencies(root, comparison, action, projects, options = {}) {
  if (!['add', 'update', 'remove'].includes(action) || !projects.length) throw new Error('请选择依赖及其操作');
  const selected = [...new Map(projects.map(p => [key(p), p])).values()];
  const results = [];
  const dispose = () => Promise.all(results.map(result => result.preview?.dispose()));
  try {
    for (const instance of comparison.instances) {
      options.signal?.throwIfAborted();
      const { target, lockHash, configHash } = instance;
      const report = text => options.report?.(target.id + '  ·  ' + text);
      const issues = [];
      if (instance.error) {
        results.push({ target, issues, status: 'failed', error: instance.error });
        continue;
      }
      try {
        const operations = await resolveOperations(instance, action, selected, issues, options, report);
        if (!operations.length) {
          const failed = issues.some(issue => issue.status === '查询失败');
          results.push(failed ? { target, issues, status: 'failed', error: '项目查询失败，没有可预览的改动。' }
            : { target, issues, status: 'skipped' });
          continue;
        }
        const onProgress = (done, total) => report('正在副本中解析依赖  ' + done + ' / ' + total);
        onProgress(0, operations.length);
        const preview = await prepareDirectDependencies(root, target, operations, {
          ...options, expectedLockHash: lockHash, expectedConfigHash: configHash, onProgress,
        });
        // A replacement could reuse the old Pakku ID. Never accept it as an add or update.
        const replaced = preview.changes.find(({ before, after }) => before && after &&
          Object.entries(before.projects ?? {}).some(([p, id]) =>
            id != null && id !== '' && String(after.projects?.[p] ?? '') !== String(id)));
        if (replaced) {
          await preview.dispose();
          throw new Error('变更会替换原有平台项目，请单独核对：' + replaced.name);
        }
        results.push({ target, issues, status: 'ready', preview });
      } catch (error) {
        options.signal?.throwIfAborted();
        results.push({ target, issues, status: 'failed', error: error.message });
      }
    }
    options.signal?.throwIfAborted();
    return { results, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export async function applyMultiDependencies(root, batch, approvedIds) {
  const ready = new Map(batch.results.filter(r => r.status === 'ready').map(r => [r.target.id, r]));
  if (new Set(approvedIds).size !== approvedIds.length || approvedIds.some(id => !ready.has(id))) {
    throw new Error('只能批准已生成预览的实例，每个实例只能批准一次');
  }
  const results = [];
  for (const id of approvedIds) {
    const { target, preview } = ready.get(id);
    try {
      await applyDirectDependencies(root, target, preview);
      results.push({ target, status: 'applied' });
    } catch (error) {
      results.push({ target, status: 'failed', error: error.message });
    }
  }
  return results;
}
