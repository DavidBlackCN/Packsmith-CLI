import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inspectArchive } from './archive.mjs';
import { withStableFile } from './intake-scan.mjs';
import { exportPakku, pakku, requireSuccess, sha256 } from './pakku.mjs';
import { initializeTarget, validateTargetSpec } from './target-init.mjs';
import { createTarget } from './target-management.mjs';
import { filesUnder, readJson, safePath } from './workspace.mjs';

const loaderKeys = new Map([['fabric-loader', 'fabric'], ['quilt-loader', 'quilt'], ['forge', 'forge'], ['neoforge', 'neoforge']]);
const indexName = 'modrinth.index.json';
const sides = file => ({ client: file.env?.client ?? 'required', server: file.env?.server ?? 'required' });
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');

function knownFields(object, allowed, label) {
  const unknown = Object.keys(object).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error(label + ' 含无法保留的字段：' + unknown.join('、'));
}

async function original(file, read) {
  return withStableFile(path.dirname(file), path.basename(file), async (handle, stat) => {
    if (stat.size > 512 * 1024 * 1024) throw new Error('MRPACK 超过 512 MiB');
    return read(await handle.readFile());
  });
}

export async function inspectMrpack(file) {
  if (path.extname(file).toLowerCase() !== '.mrpack') throw new Error('请选择本地 .mrpack 文件');
  file = path.resolve(file);
  const bytes = await original(file, data => data);
  const entries = inspectArchive(bytes, 'modrinth');
  const index = JSON.parse(Buffer.from(entries[indexName]).toString('utf8'));
  knownFields(index, ['formatVersion', 'game', 'versionId', 'name', 'summary', 'files', 'dependencies'], indexName);
  const loaders = Object.keys(index.dependencies).filter(key => key !== 'minecraft');
  if (loaders.length !== 1 || !loaderKeys.has(loaders[0])) throw new Error('转换需要一个 Fabric、Forge、NeoForge 或 Quilt 加载器');
  const spec = { name: index.name, version: index.versionId, mc: index.dependencies.minecraft,
    loader: loaderKeys.get(loaders[0]), loaderVersion: index.dependencies[loaders[0]], platform: 'modrinth' };
  validateTargetSpec(spec);
  if (index.summary !== undefined && typeof index.summary !== 'string') throw new Error('MRPACK summary 必须是文本');
  const paths = new Set();
  for (const item of index.files) {
    knownFields(item, ['path', 'hashes', 'env', 'downloads', 'fileSize'], item.path);
    knownFields(item.hashes, ['sha1', 'sha512'], item.path + ' hashes');
    if (item.env !== undefined) {
      if (!item.env || typeof item.env !== 'object' || Array.isArray(item.env)) throw new Error('无效的 env：' + item.path);
      knownFields(item.env, ['client', 'server'], item.path + ' env');
    }
    const { client, server } = sides(item);
    if (client === 'optional' || server === 'optional') throw new Error('Pakku 无法无损表达 optional 侧别：' + item.path);
    if (client === 'unsupported' && server === 'unsupported') throw new Error('两侧均禁用：' + item.path);
    if (paths.has(item.path.toLowerCase())) throw new Error('同一路径的多份下载文件不能合并：' + item.path);
    paths.add(item.path.toLowerCase());
  }
  const overrides = Object.keys(entries).filter(name => name !== indexName && !name.endsWith('/'));
  for (const name of overrides) {
    if (paths.has(name.slice(name.indexOf('/') + 1).toLowerCase())) throw new Error('覆盖文件与下载文件同名：' + name);
  }
  return { file, sha256: sha256(bytes), spec, index, entries, overrides };
}

function exactProjects(index, lock) {
  const byHash = new Map();
  for (const project of lock.projects ?? []) {
    const files = project.files?.filter(file => file.type === 'modrinth') ?? [];
    if (files.length !== 1 || !project.id?.modrinth) throw new Error('Pakku 未唯一锁定 Modrinth 发布文件：' + project.pakku_id);
    const [file] = files;
    if (byHash.has(file.hashes?.sha512)) throw new Error('Pakku 多个项目声明了相同发布文件：' + file.file_name);
    byHash.set(file.hashes?.sha512, { project, file });
  }
  const projects = Object.create(null), releases = [];
  for (const item of index.files) {
    const match = byHash.get(item.hashes.sha512);
    if (!match || match.file.hashes?.sha1 !== item.hashes.sha1 || match.file.size !== item.fileSize ||
        !match.file.id || match.file.parent_id !== match.project.id.modrinth) {
      throw new Error('Pakku 未能按 SHA-512、SHA-1、长度匹配确切的发布版本：' + item.path);
    }
    byHash.delete(item.hashes.sha512);
    const id = match.project.id.modrinth;
    if (Object.hasOwn(projects, id)) throw new Error('同一项目的多个文件或版本无法无损登记：' + item.path);
    const { client, server } = sides(item);
    projects[id] = { side: client === 'unsupported' ? 'SERVER' : server === 'unsupported' ? 'CLIENT' : 'BOTH', update_strategy: 'NONE' };
    releases.push({ path: item.path, projectId: id, versionId: match.file.id });
  }
  if (byHash.size) throw new Error('Pakku 锁含原包之外的文件：' + [...byHash.values()].map(m => m.file.file_name).join('、'));
  return { projects, releases };
}

async function validateDownloads(dir, files) {
  for (const file of files) {
    const target = await safePath(dir, file.path);
    const handle = await fs.open(target, 'r').catch(error => {
      if (error.code === 'ENOENT') throw new Error('Pakku 未在原下载路径生成文件：' + file.path);
      throw error;
    });
    try {
      if ((await handle.stat()).size !== file.fileSize) throw new Error('下载文件长度不符：' + file.path);
      const sha1 = createHash('sha1'), sha512 = createHash('sha512');
      for await (const piece of handle.createReadStream({ autoClose: false })) { sha1.update(piece); sha512.update(piece); }
      if (sha1.digest('hex') !== file.hashes.sha1 || sha512.digest('hex') !== file.hashes.sha512) {
        throw new Error('下载文件哈希不符：' + file.path);
      }
    } finally { await handle.close(); }
  }
}

function compareExport(pack, entries) {
  const result = JSON.parse(Buffer.from(entries[indexName]).toString('utf8'));
  if (result.name !== pack.index.name || result.versionId !== pack.index.versionId ||
      (result.summary ?? '') !== (pack.index.summary ?? '') || !isDeepStrictEqual(result.dependencies, pack.index.dependencies)) {
    throw new Error('导出的名称、版本、描述或 Minecraft / Loader 与原包不一致');
  }
  const files = new Map(result.files.map(item => [item.path, item]));
  if (files.size !== result.files.length) throw new Error('导出的下载文件路径重复，无法逐项核对侧别');
  const changedDownloads = [];
  for (const item of pack.index.files) {
    const other = files.get(item.path);
    if (!other || item.fileSize !== other.fileSize || !isDeepStrictEqual(item.hashes, other.hashes) ||
        !isDeepStrictEqual(sides(item), sides(other))) throw new Error('导出的路径、哈希、大小或侧别改变：' + item.path);
    if (!isDeepStrictEqual(item.downloads, other.downloads)) changedDownloads.push(item.path);
    files.delete(item.path);
  }
  if (files.size) throw new Error('导出多出下载文件：' + [...files.keys()].join('、'));
  const expected = new Set(pack.overrides);
  for (const [name, bytes] of Object.entries(entries)) {
    if (name === indexName || name.endsWith('/')) continue;
    if (!expected.delete(name) || !Buffer.from(bytes).equals(pack.entries[name])) throw new Error('导出覆盖文件侧别或内容不同：' + name);
  }
  if (expected.size) throw new Error('导出遗漏覆盖文件：' + [...expected].join('、'));
  return changedDownloads;
}

export async function importMrpack(root, target, pack, confirm, options = {}) {
  const work = await safePath(root, '.work');
  await fs.mkdir(work, { recursive: true });
  const temp = await fs.mkdtemp(path.join(work, 'mrpack-import-'));
  try {
    const dir = path.join(temp, 'project');
    await fs.mkdir(dir);
    await initializeTarget(dir, pack.spec);
    if (pack.index.files.length) {
      const index = path.join(temp, indexName);
      await writeJson(index, pack.index);
      requireSuccess(await pakku(root, dir, ['--yes', 'import', path.relative(dir, index)], { ...options, capture: true }));
    }
    const lockFile = path.join(dir, 'pakku-lock.json');
    const lock = await readJson(lockFile);
    const { projects, releases } = exactProjects(pack.index, lock);
    const config = { ...await readJson(path.join(dir, 'pakku.json')), description: pack.index.summary ?? '',
      projects, export_server_side_projects_to_client: false };
    await writeJson(path.join(dir, 'pakku.json'), config);
    const sources = ['pakku.json', 'pakku-lock.json'];
    for (const name of pack.overrides) {
      const relative = '.pakku/' + name, to = await safePath(dir, relative);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.writeFile(to, pack.entries[name], { flag: 'wx' });
      sources.push(relative);
    }
    if (releases.length) {
      requireSuccess(await pakku(root, dir, ['--yes', 'fetch'], { ...options, capture: true }));
      await validateDownloads(dir, pack.index.files);
    }
    const noServer = !pack.overrides.some(name => name.startsWith('server-overrides/')) &&
      !Object.values(projects).some(rule => rule.side === 'SERVER');
    await exportPakku(root, dir, { ...options, noServer });
    const packs = (await filesUnder(dir, 'build/modrinth')).filter(name => name.endsWith('.mrpack'));
    if (packs.length !== 1) throw new Error('Pakku 未生成唯一可验证的 MRPACK');
    const changedDownloads = compareExport(pack, inspectArchive(await fs.readFile(await safePath(dir, packs[0])), 'modrinth'));
    const finalLock = await readJson(lockFile);
    if (finalLock.target !== pack.spec.platform || !isDeepStrictEqual(finalLock.mc_versions, [pack.spec.mc]) ||
        !isDeepStrictEqual(finalLock.loaders, { [pack.spec.loader]: pack.spec.loaderVersion }) ||
        !isDeepStrictEqual(exactProjects(pack.index, finalLock).releases, releases)) {
      throw new Error('导出后的 Pakku 锁与已验证的工程、加载器或发布版本不符');
    }
    const hashes = new Map();
    for (const name of sources) hashes.set(name, sha256(await fs.readFile(await safePath(dir, name))));
    if (!await confirm({ releases, changedDownloads })) return null;
    if (await original(pack.file, sha256) !== pack.sha256) throw new Error('原 MRPACK 已变化，请重新导入');
    return await createTarget(root, target, async staging => {
      for (const [name, expected] of hashes) {
        const bytes = await fs.readFile(await safePath(dir, name));
        if (sha256(bytes) !== expected) throw new Error('已确认的转换源发生变化：' + name);
        const to = await safePath(staging, name);
        await fs.mkdir(path.dirname(to), { recursive: true });
        await fs.writeFile(to, bytes, { flag: 'wx' });
      }
    }, { withOverrides: true });
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
