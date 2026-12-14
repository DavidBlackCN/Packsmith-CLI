import fs from 'node:fs/promises';
import path from 'node:path';
import { readJson, safePath } from './workspace.mjs';

const indexFile = '.intake/current/sources.json';

function matches(record, target) {
  return record.target.id === target.id && record.target.path === target.path;
}

async function records(root) {
  let entries;
  try {
    entries = await readJson(await safePath(root, indexFile));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!Array.isArray(entries) || entries.some(entry => !entry?.target?.id || !entry.target.path ||
    !entry.scanId || typeof entry.source !== 'string' || !path.isAbsolute(entry.source) || !Array.isArray(entry.items))) {
    throw new Error(indexFile + ' 格式无效，请检查或移走该文件后重新采集');
  }
  return entries;
}

export async function savedSource(root, target) {
  if (target) return (await records(root)).find(entry => matches(entry, target));
}

// Publish the latest index and the scan together by staging both under next/.
export async function stageSources(root, next, manifest, target) {
  const entries = await records(root);
  let previous;
  if (target) {
    const index = entries.findIndex(entry => matches(entry, target));
    const { source, world, scanId, items } = manifest;
    const record = { target, source, world, scanId, items: items.map(({ path, sha256 }) => ({ path, sha256 })) };
    if (index === -1) entries.push(record);
    else [previous] = entries.splice(index, 1, record);
  } else {
    // Without a selected instance, the path is never offered for reuse.
    try {
      const latest = await readJson(await safePath(root, '.intake/current/manifest.json'));
      if (latest?.schema === 1 && !latest.target && Array.isArray(latest.items)) previous = latest;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }
  if (entries.length) await fs.writeFile(path.join(next, 'sources.json'), JSON.stringify(entries) + '\n');
  return previous;
}

export async function forgetSource(root, saved) {
  const pending = await safePath(root, '.intake/.pending');
  try {
    await fs.mkdir(pending);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('采集记录正在更新，请稍后重试');
    throw error;
  }
  try {
    const entries = await records(root);
    const active = entries.find(entry => matches(entry, saved.target));
    if (active?.scanId !== saved.scanId) throw new Error('实机记录已变化，请重新打开采集页');
    const staged = path.join(pending, 'sources.json');
    await fs.writeFile(staged, JSON.stringify(entries.filter(entry => entry !== active)) + '\n');
    await fs.rename(staged, await safePath(root, indexFile));
  } finally {
    await fs.rm(pending, { recursive: true, force: true });
  }
}
