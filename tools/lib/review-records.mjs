import fs from 'node:fs/promises';
import { isTargetId, safePath } from './workspace.mjs';

export function reviewDirectory(target) {
  if (!isTargetId(target.id)) throw new Error('实例 ID 无效');
  return '.intake/current/targets/' + target.id;
}

// dev.2 used a single review/proposal per scan. Callers still validate its scan and target.
export async function readTargetRecord(root, target, name) {
  for (const directory of [reviewDirectory(target), '.intake/current']) {
    const file = directory + '/' + name;
    try {
      return { file, bytes: await fs.readFile(await safePath(root, file)) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return null;
}
