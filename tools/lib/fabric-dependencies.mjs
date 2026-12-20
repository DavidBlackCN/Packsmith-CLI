import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { catalogQuery, isCompatibleRelease, validReleaseFile } from './dependency-catalog.mjs';
import { inspectJar } from './intake-jar.mjs';
import { modrinthRelease } from './review-platforms.mjs';

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9]+$/.test(id);
const builtins = new Set(['minecraft', 'java', 'fabricloader']);

// Only prove numeric Fabric comparisons. An empty prerelease sorts before the
// final release and build metadata does not affect ordering. Unknowns fail closed.
function numeric(value) {
  const match = /^(\d+(?:\.\d+)*)(-?)(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
  if (!match) throw new Error('无法核实 Fabric 版本 ' + value);
  const parts = match[1].split('.').map(Number);
  if (parts.some(n => n > 2147483647)) throw new Error('Fabric 版本分量超出范围');
  return { parts, prerelease: !!match[2] };
}

function matches(version, ranges) {
  return [ranges].flat().some(range => range.trim().split(/ +/).every(term => {
    if (term === '*') return true;
    const [, op = '=', bound] = /^(>=|<=|>|<|=)?(.*)$/.exec(term) ?? [];
    const a = numeric(version), b = numeric(bound);
    let diff = 0;
    for (let i = 0; !diff && i < Math.max(a.parts.length, b.parts.length); i++) {
      diff = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
    }
    diff ||= Number(b.prerelease) - Number(a.prerelease);
    return { '=': diff === 0, '>': diff > 0, '>=': diff >= 0, '<': diff < 0, '<=': diff <= 0 }[op];
  }));
}

function verifyRelation(source, dependency) {
  const requirement = source.dependencies.find(d => d.type === 'required' && d.id === dependency.id);
  if (!requirement || !matches(dependency.version, requirement.versionRange)) {
    throw new Error(source.id + ' 的 fabric.mod.json 未允许 ' + dependency.id + ' ' + dependency.version);
  }
  for (const [a, b] of [[source, dependency], [dependency, source]]) {
    if (a.dependencies.some(d => d.type === 'incompatible' && d.id === b.id && matches(b.version, d.versionRange))) {
      throw new Error(a.id + ' 的 fabric.mod.json 明确排斥 ' + b.id + ' ' + b.version);
    }
  }
  return requirement.versionRange;
}

async function readFabricJar(dir, release, url, { fetchImpl = fetch, signal }) {
  const link = URL.parse(url);
  const prefix = '/data/' + release.projectId + '/versions/' + release.versionId + '/';
  if (link?.origin !== 'https://cdn.modrinth.com' || link.username || link.password ||
      !link.pathname.startsWith(prefix) || decodeURIComponent(link.pathname.slice(prefix.length)) !== release.fileName ||
      release.size > 128 * 1024 * 1024) throw new Error('无法安全核实 Modrinth 文件 ' + release.fileName);
  const timeout = AbortSignal.timeout(60000);
  const response = await fetchImpl(link, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok || !response.body) throw new Error('无法读取 JAR ' + release.fileName + '，HTTP ' + response.status);
  const hashes = Object.keys(release.hashes).map(name => [name, createHash(name)]);
  let size = 0;
  // The temporary preview directory is disposed before returning the saved plan.
  await using file = await fs.open(path.join(dir, randomUUID() + '.jar'), 'wx+');
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > release.size) throw new Error('JAR 超出声明长度');
    for (const [, hash] of hashes) hash.update(chunk);
    await file.writeFile(chunk);
  }
  if (size !== release.size || hashes.some(([name, hash]) => hash.digest('hex') !== release.hashes[name])) {
    throw new Error('JAR 长度或哈希不符 ' + release.fileName);
  }
  const result = await inspectJar(file, size);
  const mod = result.mods.find(m => m.loader === 'fabric');
  if (result.status !== 'recognized' || !mod) throw new Error('无法核实 fabric.mod.json ' + release.fileName);
  return mod;
}

function mrFile(project) {
  const files = project?.files?.filter(f => f.type === 'modrinth');
  return files?.length === 1 ? files[0] : undefined;
}

// One cache per candidate lock. Never infer a mod ID or version from a filename.
export function fabricReview(lock, before, after, options) {
  const query = catalogQuery('modrinth', options);
  const records = new Map(), reviews = [];
  const enabled = Object.keys(lock.loaders).length === 1 && Object.hasOwn(lock.loaders, 'fabric');
  const lookup = (index, id) => index.byPlatform.get('modrinth:' + id);

  async function version(id, projectId) {
    if (!validId(id) || !validId(projectId)) throw new Error('缺少有效的 Modrinth 发布身份');
    const data = await query('/version/' + id);
    if (data.id !== id || data.project_id !== projectId || !data.loaders?.includes('fabric') ||
        !data.game_versions?.some(v => lock.mc_versions.includes(v))) throw new Error('Modrinth 发布身份或兼容性不符 ' + id);
    return data;
  }

  async function record(project) {
    if (records.has(project)) return records.get(project);
    const file = mrFile(project), projectId = project.id.modrinth;
    if (project.type !== 'MOD' || !file || file.parent_id !== projectId) throw new Error('无法确定唯一的 Modrinth 前置文件');
    const data = await version(file.id, projectId);
    const files = data.files.filter(f => f.filename === file.file_name);
    if (files.length !== 1) throw new Error('无法确定 Modrinth 发布文件 ' + file.id);
    const release = modrinthRelease(data, files[0]);
    if (!validReleaseFile('modrinth', release) || !isCompatibleRelease(release, lock) ||
        release.size !== file.size || file.hashes?.sha512?.toLowerCase() !== release.hashes.sha512 ||
        (file.hashes.sha1 && file.hashes.sha1.toLowerCase() !== release.hashes.sha1)) {
      throw new Error('锁文件与 Modrinth 的长度或哈希不符 ' + file.id);
    }
    const result = { release, url: files[0].url };
    records.set(project, result);
    return result;
  }

  async function inspect(project) {
    const result = await record(project);
    result.mod ??= await readFabricJar(options.evidenceDir, result.release, result.url, options);
    return result;
  }

  async function resolve(project, dep) {
    const id = dep.projectId;
    if (!enabled || !validId(id) || project.type !== 'MOD') return false;
    const dependency = lookup(after, id);
    const file = mrFile(project);
    if (!dependency && (!file?.loaders?.includes('fabric') ||
        !file.loaders.some(l => l === 'neoforge' || l === 'forge'))) return false;
    const { release, mod } = await inspect(project);
    const required = release.dependencies?.filter(d => d.type === 'required') ?? [];
    if (!required.some(d => d.projectId === id && d.versionId === dep.versionId)) return false;
    const source = { projectId: release.projectId, versionId: release.versionId, sha512: release.hashes.sha512, modId: mod.id };
    if (!dependency) {
      if (dep.versionId || lookup(before, id)) return false;
      const info = await query('/project/' + id);
      if (info.id !== id || info.project_type !== 'mod' || !Array.isArray(info.loaders) || !info.loaders.length ||
          !info.loaders.every(l => l === 'neoforge' || l === 'forge') ||
          !info.loaders.some(l => release.loaders.includes(l))) return false;
      // Absence of a platform ID in fabric.mod.json proves nothing. Account for
      // every external required mod by its real ID in a verified, locked JAR.
      const pending = new Set(mod.dependencies.filter(d => d.type === 'required' && !builtins.has(d.id)).map(d => d.id));
      for (const other of required) {
        if (!pending.size) break;
        const candidate = lookup(after, other.projectId);
        if (!candidate) continue;
        const { mod: actual } = await inspect(candidate);
        if (pending.delete(actual.id)) verifyRelation(mod, actual);
      }
      if (pending.size) throw new Error('无法核实 Fabric 必需前置 ' + [...pending].join(', '));
      reviews.push({ kind: 'skip-loader', source, projectId: id, name: info.title, loaders: info.loaders });
    } else {
      const expected = await version(dep.versionId, id);
      if (!expected.version_number) throw new Error('缺少 Modrinth 指定版本号 ' + dep.versionId);
      const { mod: actual, release: locked } = await inspect(dependency);
      const range = verifyRelation(mod, actual);
      reviews.push({ kind: 'confirm-version', source, projectId: id, modId: actual.id, range,
        expected: { versionId: expected.id, version: expected.version_number },
        actual: { versionId: locked.versionId, version: actual.version, sha512: locked.hashes.sha512 } });
    }
    return true;
  }

  // Updating a library alone must not reuse a previous approval by its consumer.
  async function checkDependents(selected) {
    if (!enabled) return;
    for (const project of after.byId.values()) {
      if (selected.has(project) || project.type !== 'MOD') continue;
      for (const id of mrFile(project)?.required_dependencies ?? []) {
        const prior = mrFile(lookup(before, id)), next = mrFile(lookup(after, id));
        if (!prior || !next || (prior.id === next.id && prior.hashes?.sha512 === next.hashes?.sha512)) continue;
        const { release } = await record(project);
        for (const dep of release.dependencies ?? []) {
          if (dep.type !== 'required' || dep.projectId !== id || !dep.versionId || dep.versionId === next.id) continue;
          if (!await resolve(project, dep)) throw new Error('无法核实更新后的前置 ' + id);
        }
      }
    }
  }
  return { reviews, resolve, checkDependents };
}
