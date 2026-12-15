import fs from 'node:fs/promises';
import path from 'node:path';
import { readJson, safePath } from './workspace.mjs';
import { isBackupPath } from './intake-configs.mjs';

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

// Multiple loaders may declare the same mod. Don't guess the identity of a bundle.
function identity(item) {
  if (item.mod) return item.mod;
  const mods = item.jar?.mods;
  const first = mods?.[0];
  if (first?.id && first.version && mods.every(m => m.id === first.id && m.version === first.version)) {
    return { id: first.id, version: first.version };
  }
}

function indexItem(item) {
  const { path, sha256 } = item;
  const mod = identity(item);
  return mod ? { path, sha256, mod } : { path, sha256 };
}

// Only infer version changes for unambiguous one-to-one matches. Keep the raw
// path delta intact for consumers that track exact files instead of mod IDs.
function modTransitions(before, after) {
  const mods = rows => rows.filter(i => i.path.startsWith('mods/'));
  const active = i => /\.jar$/i.test(i.path);
  const old = mods(before), current = mods(after);
  const hashes = Map.groupBy(old, i => i.sha256), latestHashes = Map.groupBy(current, i => i.sha256);
  const ids = Map.groupBy(old, i => identity(i)?.id), latestIds = Map.groupBy(current, i => identity(i)?.id);
  const result = [];
  for (const item of current) {
    const original = item.sha256 && hashes.get(item.sha256);
    const copies = latestHashes.get(item.sha256);
    if (original && (original.length > 1 || copies.length > 1)) {
      if (item !== copies[0]) continue;
      const retained = new Set(copies.map(i => i.path));
      const removedCopies = original.map(i => i.path).filter(p => !retained.has(p));
      if (!removedCopies.length && original.length === copies.length) continue;
      const enabled = copies.some(active);
      const action = enabled === original.some(active) ? 'copies' : enabled ? 'enabled' : 'disabled';
      result.push({ path: item.path, action, removedCopies });
      continue;
    }
    const mod = identity(item);
    const match = mod && ids.get(mod.id)?.length === 1 && latestIds.get(mod.id).length === 1;
    const previous = original?.[0] ?? (match ? ids.get(mod.id)[0] : null);
    if (!previous) continue;
    const from = identity(previous)?.version;
    const enabled = active(item);
    const switched = enabled !== active(previous);
    const version = from && mod && from !== mod.version;
    if (!switched && !version && !(original && previous.path !== item.path)) continue;
    result.push({ path: item.path, before: previous.path,
      action: switched ? (enabled ? 'enabled' : 'disabled') : version ? 'version' : 'renamed',
      ...(version && { from, to: mod.version }) });
  }
  return result;
}

export function compareScans(manifest, previous) {
  if (!previous) return { status: 'first' };
  if (previous.source !== manifest.source) return { status: 'source-changed' };
  if (previous.world !== manifest.world) return { status: 'world-changed' };
  const before = previous.items.filter(item => !isBackupPath(item.path));
  const prior = new Map(before.map(item => [item.path, item.sha256]));
  const added = [], changed = [];
  let unchanged = 0;
  for (const item of manifest.items) {
    if (!prior.has(item.path)) added.push(item.path);
    else if (prior.get(item.path) !== item.sha256) changed.push(item.path);
    else unchanged++;
    prior.delete(item.path);
  }
  const transitions = modTransitions(before, manifest.items);
  return { status: 'compared', scanId: previous.scanId, added, changed, removed: [...prior.keys()], unchanged,
    ...(transitions.length && { transitions }) };
}

// Publish the latest index and the scan together by staging both under next/.
export async function stageSources(root, next, manifest, target) {
  const entries = await records(root);
  let previous;
  if (target) {
    const index = entries.findIndex(entry => matches(entry, target));
    const { source, world, scanId, items } = manifest;
    const record = { target, source, world, scanId, items: items.map(indexItem) };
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
