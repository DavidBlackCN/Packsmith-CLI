import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describeLockedProject, managedTypes, runDependencyOperations } from './apply-dependencies.mjs';
import { inspectTarget, validateMetadata } from './check.mjs';
import { mapWithProgress, stableRelease } from './dependency-updates.mjs';
import { describeDependencies } from './direct-dependencies.mjs';
import { sha256 } from './pakku.mjs';
import { initializeTarget, validateTargetSpec } from './target-init.mjs';
import { createTarget, requireNewDirectory } from './target-management.mjs';
import { loadWorkspace, readJson, safePath, validateWorkspace } from './workspace.mjs';

const metadata = ['pakku.json', 'pakku-lock.json'];
const inherited = ['description', 'authors', 'export_server_side_projects_to_client'];

function fileKind(name) {
  if (/\.jar$/i.test(name)) return 'jar';
  if (/^resourcepacks\//i.test(name)) return 'resourcepack';
  if (/^shaderpacks\//i.test(name)) return 'shaderpack';
  if (/^datapacks\//i.test(name)) return 'datapack';
  if (/^(?:scripts|kubejs\/(?:client|server|startup)_scripts)\//i.test(name) || /\.(?:[cm]?js|zs|kts)$/i.test(name)) return 'script';
  if (/^(?:config\/|defaultconfigs\/|options\.txt$)/i.test(name) || /\.(?:toml|cfg|properties)$/i.test(name)) return 'config';
  return 'resource';
}

const fileReview = {
  jar: '核对 JAR 的游戏版本、加载器、前置依赖和运行侧别。',
  resourcepack: '核对材质包格式和资源路径。仅供客户端使用的文件应放在客户端覆盖目录。',
  shaderpack: '核对光影加载器和游戏版本。确认是否只需向客户端分发。',
  datapack: '核对数据包格式、游戏版本和加载位置。复制文件不会自动启用数据包。',
  script: '核对脚本 API、事件名和引用的物品或配方 ID。',
  config: '核对新版配置键、默认值和生效侧别。',
  resource: '核对文件格式、游戏路径和生效侧别。',
};

function manualReason(project, platform) {
  const policies = [project.updateStrategy, ...project.rules.map(rule => rule.update_strategy)];
  if (policies.includes('NONE')) return '已固定版本，请核对新版后再添加。';
  if (policies.includes('FLEXVER')) return '使用 FLEXVER，请手动核对版本。';
  if (platform === 'multiplatform' || new Set(project.files.map(f => f.platform)).size > 1) {
    return '多平台项目需分别核对发布文件。';
  }
  if (project.rules.some(rule => Object.keys(rule).some(key => key !== 'key' && key !== 'side')) ||
      new Set(project.rules.map(rule => rule.side).filter(Boolean)).size > 1) {
    return '项目有自定义规则，请手动核对。';
  }
  const [file] = project.files;
  if (!project.projects?.[platform] || project.files.length !== 1 || file.platform !== platform ||
      file.projectId !== String(project.projects[platform])) return '原锁文件无法确定唯一的平台项目。';
}

async function assertSource(root, source) {
  const workspace = await loadWorkspace(root);
  if (!isDeepStrictEqual(workspace.targets.find(t => t.id === source.id), source)) {
    throw new Error('原实例的登记已变化，请重新选择实例');
  }
  return workspace;
}

export async function planMigration(root, source, target, spec, options = {}) {
  options.signal?.throwIfAborted();
  validateTargetSpec(spec);
  const workspace = await assertSource(root, source);
  validateWorkspace({ ...workspace, targets: [...workspace.targets, target] });
  await requireNewDirectory(root, target.path);
  const info = await inspectTarget(root, source);
  const { config, lock } = info;
  if (spec.name !== config.name || spec.version !== config.version) throw new Error('原整合包名称或版本已变化，请重新选择旧实例');
  if (spec.platform !== lock.target) throw new Error('迁移需沿用原实例的发布平台');
  return { source, target, spec, ...await collectMigration(info, spec, options) };
}

// A read-only assessment needs no destination ID or temporary Pakku project.
export async function assessMigration(root, source, { mc, loader, loaderVersion }, options = {}) {
  options.signal?.throwIfAborted();
  await assertSource(root, source);
  const info = await inspectTarget(root, source);
  const { config, lock } = info;
  const spec = { name: config.name, version: config.version, platform: lock.target, mc, loader, loaderVersion };
  validateTargetSpec(spec);
  const { available, missing, manual, files, unmapped, settings } = await collectMigration(info, spec, options);
  // Keep platform identities and file evidence, not arbitrary project settings.
  const summary = ({ project, ...row }) => {
    const { name, type, pakkuId, projects, files, updateStrategy } = project;
    const side = project.rules?.find(rule => rule.side)?.side ?? project.side;
    return { project: { name, type, pakkuId, projects, files, side, updateStrategy }, ...row };
  };
  return {
    schema: 1, offline: Boolean(options.offline),
    source: { ...source, mcVersions: lock.mc_versions, loaders: lock.loaders }, spec,
    available: available.map(summary), missing: missing.map(summary), manual: manual.map(summary),
    files: files.map(file => ({
      source: source.path + '/' + file.source, gamePath: file.destination, side: file.side,
      destination: '.pakku/' + file.archivePath, kind: file.kind, sha256: info.hashes[file.source], review: file.review,
    })),
    unmapped: unmapped.map(name => source.path + '/' + name), settings,
  };
}

async function collectMigration({ config, lock, mapping, source: paths, hashes }, spec, options) {
  const projects = describeDependencies(config, lock);
  const available = [], missing = [], manual = [];
  const next = { mc_versions: [spec.mc], loaders: { [spec.loader]: spec.loaderVersion } };
  const rows = await mapWithProgress(projects, async project => {
    options.signal?.throwIfAborted();
    const platform = spec.platform;
    const problem = manualReason(project, platform);
    if (problem) return { project, reason: problem };
    if (options.offline) return { project, reason: '离线评估，尚未查询兼容的发布文件。' };
    const id = String(project.projects[platform]);
    try {
      const { release, reason } = await stableRelease({ platform, id, type: project.type, name: project.name }, next, options);
      if (!release) return { project, reason, missing: true };
      return { project, platform, release };
    } catch (error) {
      options.signal?.throwIfAborted();
      return { project, queryFailed: true, reason: '查询失败，' + error.message };
    }
  }, options.onProgress);
  options.signal?.throwIfAborted();
  for (const row of rows) {
    if (row.release) available.push(row);
    else if (row.missing) missing.push(row);
    else manual.push(row);
  }
  for (const item of lock.projects ?? []) {
    if (!managedTypes.includes(item.type)) manual.push({ project: describeLockedProject(item), reason: '暂不支持此项目类别。' });
  }

  const files = mapping.map(file => {
    const kind = fileKind(file.destination);
    return { ...file, kind, review: fileReview[kind] };
  });
  const mapped = new Set([...metadata, ...files.map(file => file.source)]);
  const unmapped = paths.filter(file => !mapped.has(file));
  const known = new Set([...inherited, 'name', 'version', 'projects', 'overrides', 'client_overrides', 'server_overrides']);
  const settings = Object.keys(config).filter(key => !known.has(key));
  const matched = new Set(projects.flatMap(project => project.rules.map(rule => rule.key)));
  for (const key of Object.keys(config.projects ?? {})) if (!matched.has(key)) settings.push('projects.' + key);
  const defaults = Object.fromEntries(inherited.filter(key => Object.hasOwn(config, key)).map(key => [key, config[key]]));
  return { available, missing, manual, files, unmapped, settings, defaults, hashes };
}

function selected(items, choices = []) {
  if (new Set(choices).size !== choices.length || choices.some(index => !Number.isInteger(index) || !items[index])) {
    throw new Error('迁移选择已变化，请重新选择');
  }
  return choices.map(index => items[index]);
}

// A new dependency can pull an old project back in. Keep its distribution side,
// but don't silently unpin a version or discard a custom rule in the process.
function migrateRules(plan, lock, changes) {
  const platform = plan.spec.platform;
  const previous = new Map([...plan.available, ...plan.manual, ...plan.missing]
    .map(row => [String(row.project.projects?.[platform]), row]));
  const rules = Object.create(null);
  for (const change of changes) {
    const id = String(change.after.projects?.[platform]);
    const row = previous.get(id);
    if (!row) continue;
    if (!row.release) throw new Error('Pakku 连带引入了需复核的原项目 ' + row.project.name + '，' + row.reason);
    const side = row.project.rules.find(rule => rule.side)?.side;
    if (side || row.project.side !== 'BOTH') {
      rules[id] = { side: side ?? row.project.side };
      if (change.after.side !== rules[id].side) change.after.lockSide = change.after.side;
      change.after.side = rules[id].side;
    }
  }
  for (const project of lock.projects ?? []) {
    if (!project.files?.some(file => file.type === platform &&
      (!file.mc_versions?.length || file.mc_versions.includes(plan.spec.mc)) &&
      (project.type !== 'MOD' || !file.loaders?.length || file.loaders.includes(plan.spec.loader)))) {
      throw new Error('Pakku 新锁缺少兼容的平台文件：' + project.pakku_id);
    }
  }
  return Object.keys(rules).length ? { projects: rules } : {};
}

export async function prepareMigration(root, plan, selection, options = {}) {
  options.signal?.throwIfAborted();
  const { source, target, spec, hashes } = plan;
  const files = selected(plan.files, selection.files);
  const requests = selected(plan.available, selection.projects).map(({ platform, release }) =>
    ({ type: 'dependency', action: 'add', platform, release }));
  const work = await safePath(root, '.work');
  await fs.mkdir(work, { recursive: true });
  const temp = await fs.mkdtempDisposable(path.join(work, 'migration-'));
  try {
    const { config } = await initializeTarget(temp.path, spec);
    const { changes } = await runDependencyOperations(root, temp.path, requests, ({ platform, release }) => ({
      item: { path: release.fileName, size: release.size, ...release.hashes }, releases: { [platform]: release },
    }), options);
    options.signal?.throwIfAborted();
    if (!isDeepStrictEqual(config, await readJson(await safePath(temp.path, 'pakku.json')))) {
      throw new Error('Pakku 解析期间更改了新实例配置，请核对项目规则');
    }
    const lock = await readJson(await safePath(temp.path, 'pakku-lock.json'));
    const settings = { ...config, ...plan.defaults, ...migrateRules(plan, lock, changes) };
    validateMetadata(settings, lock);
    return { source, target, spec, hashes, changes, files, config: settings, lock };
  } finally {
    await temp.remove();
  }
}

export async function applyMigration(root, preview) {
  const { source, target, hashes, config, lock, files } = preview;
  return createTarget(root, target, async staging => {
    await assertSource(root, source);
    const current = await inspectTarget(root, source);
    if (!isDeepStrictEqual(current.hashes, hashes)) throw new Error('原实例在迁移期间已变化，请重新预览');
    for (const [name, data] of [['pakku.json', config], ['pakku-lock.json', lock]]) {
      await fs.writeFile(path.join(staging, name), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
    }
    for (const file of files) {
      const bytes = await fs.readFile(await safePath(current.dir, file.source));
      if (sha256(bytes) !== hashes[file.source]) throw new Error('复制期间原文件已变化：' + file.source);
      const output = await safePath(staging, '.pakku/' + file.archivePath);
      await fs.mkdir(path.dirname(output), { recursive: true });
      await fs.writeFile(output, bytes, { flag: 'wx' });
    }
  }, { withOverrides: true });
}
