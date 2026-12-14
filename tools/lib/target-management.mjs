import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inspectTarget, validateMetadata } from './check.mjs';
import { portablePath } from './content-policy.mjs';
import { sha256 } from './pakku.mjs';
import { artifactsForPlatform } from './target-init.mjs';
import { loadWorkspace, safePath, validateWorkspace } from './workspace.mjs';

const metadata = ['pakku.json', 'pakku-lock.json'];

export async function discoverTargets(root) {
  const { targets } = await loadWorkspace(root);
  const registered = targets.map(target => target.path.toLowerCase());
  const found = [];
  async function visit(relative) {
    const key = relative.toLowerCase();
    if (registered.includes(key)) return;
    const directory = await safePath(root, relative);
    const entries = await fs.readdir(directory, { withFileTypes: true });
    if (relative !== 'packs' && metadata.every(name => entries.some(entry => entry.name === name && entry.isFile()))) {
      if (registered.some(name => name.startsWith(key + '/'))) return;
      const source = await Promise.all(metadata.map(async name => fs.readFile(await safePath(directory, name), 'utf8')));
      try {
        const [config, lock] = source.map(text => JSON.parse(text));
        validateMetadata(config, lock);
        found.push({ path: relative, name: config.name, version: config.version,
          platform: lock.target, mcVersions: lock.mc_versions, loaders: lock.loaders });
      } catch { /* A broken Pakku project is not available for registration. */ }
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) await visit(relative + '/' + entry.name);
    }
  }
  await visit('packs');
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

async function changeWorkspace(root, update) {
  const file = await safePath(root, 'workspace.json');
  const work = await safePath(root, '.work');
  await fs.mkdir(work, { recursive: true });
  const lock = await safePath(work, 'target-management.lock');
  try { await fs.mkdir(lock); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('实例登记正在修改或上次操作中断。请重试；若持续锁定，核对锁内 owner.json 和工作区后再移走 ' + lock);
  }
  const temp = path.join(root, '.workspace-' + randomUUID() + '.tmp');
  try {
    const original = await fs.readFile(file);
    const current = validateWorkspace(JSON.parse(original.toString('utf8')));
    await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }));
    async function unchanged() {
      if (!(await fs.readFile(await safePath(root, 'workspace.json'))).equals(original)) {
        throw new Error('workspace.json 在本次操作期间已更改，请重新打开 工程管理');
      }
    }
    async function save(next) {
      await fs.writeFile(temp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: (await fs.stat(file)).mode & 0o777 });
      await unchanged();
      await fs.rename(temp, file);
      return next;
    }
    return await update(current, save, lock, unchanged);
  } finally {
    await fs.rm(temp, { force: true });
    await fs.rm(lock, { recursive: true, force: true });
  }
}

function withTarget(workspace, target) {
  return validateWorkspace({ ...workspace, targets: [...workspace.targets, target] });
}

function checkArtifacts(target, platform) {
  const allowed = artifactsForPlatform(platform);
  if (target.artifacts.some(kind => !allowed.includes(kind))) {
    throw new Error('所选产物与 Pakku 发布平台 ' + platform + ' 不符，可选 ' + allowed.join('、'));
  }
}

export function registerTarget(root, target) {
  return changeWorkspace(root, async (workspace, save) => {
    const next = withTarget(workspace, target);
    const info = await inspectTarget(root, target);
    checkArtifacts(target, info.lock.target);
    return save(next);
  });
}

export function setDefaultTarget(root, id, expected) {
  return changeWorkspace(root, async (workspace, save) => {
    if (!isDeepStrictEqual(workspace, expected)) throw new Error('workspace.json 已变化，请重新选择默认实例');
    const next = { ...workspace };
    if (id === null) delete next.defaultTarget;
    else next.defaultTarget = id;
    return save(validateWorkspace(next));
  });
}

export function removeTarget(root, id) {
  return changeWorkspace(root, async (workspace, save) => {
    const targets = workspace.targets.filter(target => target.id !== id);
    if (targets.length === workspace.targets.length) throw new Error('未登记此实例: ' + id);
    if (!targets.length) throw new Error('工程至少要保留一个实例，不能移除最后一个');
    const next = { ...workspace, targets };
    if (workspace.defaultTarget === id) delete next.defaultTarget;
    return save(next);
  });
}

export async function requireNewDirectory(root, relative) {
  await safePath(root, relative);
  let directory = root;
  for (const part of relative.split('/')) {
    const match = (await fs.readdir(directory)).find(name => name.toLowerCase() === part.toLowerCase());
    if (!match) return;
    if (match !== part) throw new Error('目录已存在且大小写不同: ' + path.join(directory, match));
    directory = path.join(directory, part);
  }
  throw new Error('路径已存在，请登记已有实例或选择其他目录: ' + relative);
}

async function rollBack(destination, installed, directories, hashes) {
  const conflicts = [];
  for (const name of installed) {
    try {
      const file = await safePath(destination, name);
      if (!(await fs.lstat(file)).isFile() || sha256(await fs.readFile(file)) !== hashes[name]) {
        throw new Error('已被其他操作修改');
      }
      await fs.unlink(file);
    } catch (error) {
      if (error.code !== 'ENOENT') conflicts.push(name + ' (' + error.message + ')');
    }
  }
  for (const dir of directories.reverse()) {
    try { await fs.rmdir(await safePath(destination, dir)); }
    catch (error) { if (error.code !== 'ENOENT') conflicts.push(dir + ' (' + error.code + ')'); }
  }
  if (conflicts.length) throw new Error('有其他改动，已保留: ' + conflicts.join('、'));
  await fs.rmdir(destination);
}

export function createTarget(root, target, initialize, { withOverrides = false } = {}) {
  return changeWorkspace(root, async (workspace, save, lock, unchanged) => {
    const next = withTarget(workspace, target);
    portablePath(target.path);
    const staging = path.join(lock, 'project');
    await fs.mkdir(staging);
    await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, target }));
    await initialize(staging);
    const info = await inspectTarget(root, { ...target, path: path.relative(root, staging).split(path.sep).join('/') });
    checkArtifacts(target, info.lock.target);
    if (!withOverrides && (await fs.readdir(staging)).length !== metadata.length) throw new Error('空工程只应生成 pakku.json 和 pakku-lock.json');
    const files = withOverrides ? [...metadata, ...info.mapping.map(item => item.source)] : metadata;
    if (files.length !== info.source.length) throw new Error('工程包含未声明的源文件');
    await unchanged();
    await requireNewDirectory(root, target.path);
    const destination = await safePath(root, target.path);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    // Reserve the real directory and copy only the inspected source files.
    await fs.mkdir(destination);
    const installed = [], directories = new Set();
    try {
      for (const name of files) {
        let parent = '';
        for (const part of name.split('/').slice(0, -1)) {
          parent = parent ? parent + '/' + part : part;
          if (!directories.has(parent)) {
            await fs.mkdir(await safePath(destination, parent));
            directories.add(parent);
          }
        }
        const to = await safePath(destination, name);
        await fs.copyFile(await safePath(staging, name), to, fs.constants.COPYFILE_EXCL);
        installed.push(name);
        if (sha256(await fs.readFile(to)) !== info.hashes[name]) throw new Error('复制期间文件发生变化: ' + name);
      }
      return await save(next);
    } catch (error) {
      try { await rollBack(destination, installed, [...directories], info.hashes); }
      catch (rollbackError) {
        throw new Error('实例登记失败，请核对 ' + target.path + ': ' + rollbackError.message, { cause: error });
      }
      throw error;
    }
  });
}
