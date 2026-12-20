import fs from 'node:fs/promises';
import path from 'node:path';
import { inspectArchive } from './archive.mjs';
import { checkTarget, inspectTarget } from './check.mjs';
import { distributionSide, exportPakku, run, sha256, verifiedTool } from './pakku.mjs';
import { filesUnder, safePath } from './workspace.mjs';

function verifyOverrides(entries, kind, { mapping, hashes }) {
  const expected = new Map();
  if (kind === 'modrinth') {
    for (const item of mapping) expected.set(item.archivePath, item.source);
  } else {
    // Flat exports place the chosen side's file over the common one at the same destination.
    const side = kind === 'serverpack' ? 'server' : 'client';
    const prefix = kind === 'curseforge' ? 'overrides/' : '';
    for (const layer of ['common', side]) {
      for (const item of mapping) {
        if (item.side === layer) expected.set(prefix + item.destination, item.source);
      }
    }
  }
  for (const [entry, source] of expected) {
    if (!Object.hasOwn(entries, entry) || sha256(entries[entry]) !== hashes[source]) {
      throw new Error(`${kind} 导出遗漏/修改覆盖资源: ${source}`);
    }
  }
  // An extra copy under overrides/ can expose a client-only file on servers
  // even when its required client-overrides/ entry exists and matches.
  const managed = new Map(mapping.map(item => [item.destination.toLowerCase(), hashes[item.source]]));
  const clientArchives = new Set(mapping.filter(item => item.side === 'client' && /\.(jar|zip)$/i.test(item.destination))
    .map(item => hashes[item.source]));
  for (const item of mapping) if (item.side !== 'client') clientArchives.delete(hashes[item.source]);
  for (const entry of Object.keys(entries)) {
    if (expected.has(entry) || entry.endsWith('/')) continue;
    if (kind !== 'serverpack' && !/^(?:client-|server-)?overrides\//i.test(entry)) continue;
    const gamePath = kind === 'serverpack' ? entry : entry.slice(entry.indexOf('/') + 1);
    // A flat export may also contain a distinct platform dependency with the same name.
    const original = managed.get(gamePath.toLowerCase());
    if (original && (kind === 'modrinth' || sha256(entries[entry]) === original)) {
      throw new Error(kind + ' 导出包含未声明侧别的覆盖资源: ' + entry);
    }
    const server = kind === 'serverpack' || (kind === 'modrinth' && !entry.startsWith('client-overrides/'));
    if (server && clientArchives.size && clientArchives.has(sha256(entries[entry]))) {
      throw new Error(kind + ' 服务端含有改名后的客户端专用资源: ' + entry);
    }
  }
}

function fingerprint(hashes, tool) {
  return sha256(JSON.stringify({ hashes, pakku: tool.sha256 }));
}

function needsServer(target, { mapping, config, lock }) {
  if (target.artifacts.includes('serverpack')) return true;
  // Pakku 1.5.0 --no-server also strips server-only content from MRPACK.
  if (!target.artifacts.includes('modrinth')) return false;
  if (mapping.some(item => item.side === 'server')) return true;
  return (lock.projects ?? []).some(project => distributionSide(config, project) === 'SERVER');
}

export async function build(root, target, options = {}) {
  const info = await checkTarget(root, target, options);
  const { onStage, buildSignal } = options;
  const noServer = !needsServer(target, info);
  onStage?.('准备构建副本 · ' + info.source.length + ' 个文件');
  const loaders = Object.fromEntries(Object.entries(info.lock.loaders).map(([name, version]) => [
    ({ fabric: 'fabric-loader', quilt: 'quilt-loader' })[name] ?? name, version,
  ]));
  const tool = await verifiedTool(root);
  const sourceFingerprint = fingerprint(info.hashes, tool);
  const workRoot = await safePath(root, '.work');
  await fs.mkdir(workRoot, { recursive: true });
  const work = await fs.mkdtemp(path.join(workRoot, `${target.id}-`));
  for (const file of info.source) {
    buildSignal?.throwIfAborted();
    const bytes = await fs.readFile(await safePath(info.dir, file));
    if (sha256(bytes) !== info.hashes[file]) throw new Error('复制期间源文件发生变化: ' + file);
    const dest = path.join(work, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, bytes, { flag: 'wx' });
  }
  buildSignal?.throwIfAborted();
  onStage?.('Pakku 正在导出 ' + info.lock.target + (noServer ? ' · 跳过服务端包' :
    target.artifacts.includes('serverpack') ? ' 和服务端包 · 可能需要下载依赖' : ' · 保留服务端内容，Pakku 会同时生成服务端包'));
  await exportPakku(root, work, { ...options, noServer });

  buildSignal?.throwIfAborted();
  onStage?.('校验归档、版本和覆盖资源');
  const found = (await filesUnder(work)).filter(file =>
    file.startsWith('build/') && !file.startsWith('build/.cache/') && /\.(mrpack|zip)$/.test(file));
  const artifacts = [];
  let dependencies = { minecraft: info.lock.mc_versions[0], ...loaders };
  for (const kind of target.artifacts) {
    const extension = kind === 'modrinth' ? '.mrpack' : '.zip';
    const matches = found.filter(file => file.startsWith(`build/${kind}/`) && file.endsWith(extension));
    if (matches.length !== 1) throw new Error(`${kind} 期望 1 份产物，实际 ${matches.length}。准备区: ${work}`);
    const [source] = matches;
    const bytes = await fs.readFile(await safePath(work, source));
    const entries = inspectArchive(bytes, kind);
    verifyOverrides(entries, kind, info);
    if (kind === 'modrinth') {
      dependencies = JSON.parse(Buffer.from(entries['modrinth.index.json']).toString('utf8')).dependencies;
      const declaredLoaders = Object.keys(dependencies).filter(name => name !== 'minecraft');
      if (!info.lock.mc_versions.includes(dependencies.minecraft) ||
          (Object.keys(loaders).length && !declaredLoaders.length) ||
          declaredLoaders.some(name => dependencies[name] !== loaders[name])) {
        throw new Error('MRPACK 中的 Minecraft / Loader 与目标锁文件不匹配');
      }
    }
    const basename = path.basename(source);
    const name = artifacts.some(item => item.name.toLowerCase() === basename.toLowerCase())
      ? `${kind}-${basename}` : basename;
    artifacts.push({ source, bytes, kind, name, sha256: sha256(bytes), size: bytes.length });
  }
  buildSignal?.throwIfAborted();
  onStage?.('复核源文件，生成构建报告和校验清单');
  const current = await inspectTarget(root, target);
  if (fingerprint(current.hashes, await verifiedTool(root)) !== sourceFingerprint) {
    throw new Error('构建期间源文件或工具链发生变化，请重新构建');
  }

  const gitOptions = { cwd: root, capture: true };
  const [revision, status] = await Promise.all([
    run('git', ['rev-parse', 'HEAD'], gitOptions),
    run('git', ['status', '--porcelain', '--untracked-files=normal'], gitOptions),
  ]);
  const report = {
    schema: 1, targetId: target.id, version: info.config.version,
    git: revision.code === 0 ? revision.stdout.trim() : null,
    dirty: status.code !== 0 || Boolean(status.stdout.trim()),
    toolchain: tool.chain, sourceFingerprint, lockHash: info.hashes['pakku-lock.json'], configHash: info.hashes['pakku.json'],
    dependencies,
    artifacts: artifacts.map(({ kind, name, sha256, size }) => ({ kind, name, sha256, size })),
    missing: [], uncollected: found.filter(file => !artifacts.some(item => item.source === file)), mapping: info.mapping,
  };

  buildSignal?.throwIfAborted();
  const outRoot = await safePath(root, `dist/${target.id}`);
  await fs.mkdir(outRoot, { recursive: true });
  const pending = await fs.mkdtemp(path.join(outRoot, '.pending-'));
  // Publish the directory only once all artifacts, the report and checksums are complete.
  const out = path.join(outRoot, 'build-' + path.basename(pending).slice('.pending-'.length));
  for (const { name, bytes } of artifacts) await fs.writeFile(path.join(pending, name), bytes, { flag: 'wx' });
  const reportText = JSON.stringify(report, null, 2) + '\n';
  await fs.writeFile(path.join(pending, 'build-report.json'), reportText);
  const sums = [...artifacts.map(item => `${item.sha256}  ${item.name}`), `${sha256(reportText)}  build-report.json`];
  await fs.writeFile(path.join(pending, 'SHA256SUMS'), sums.join('\n') + '\n');
  buildSignal?.throwIfAborted();
  await fs.rename(pending, out);
  return { out, report };
}
