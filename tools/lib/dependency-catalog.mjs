import { curseforgeRelease, modrinthRelease } from './review-platforms.mjs';

const loaderIds = { forge: 1, cauldron: 2, liteloader: 3, fabric: 4, quilt: 5, neoforge: 6 };
const userAgent = 'DavidBlackCN/Packsmith/3 (https://github.com/DavidBlackCN/Packsmith)';
export const dependencyKinds = { MOD: 'Mod', RESOURCE_PACK: '资源包', SHADER: '光影', DATA_PACK: '数据包' };
const modrinthTypes = new Map([['mod', 'MOD'], ['resourcepack', 'RESOURCE_PACK'], ['shader', 'SHADER'], ['datapack', 'DATA_PACK']]);
const curseforgeTypes = new Map([[6, 'MOD'], [12, 'RESOURCE_PACK'], [6552, 'SHADER'], [6945, 'DATA_PACK']]);
const curseforgeRoutes = new Map([['mc-mods', 6], ['texture-packs', 12], ['shaders', 6552], ['data-packs', 6945]]);
const extensions = new Map([['MOD', /\.jar$/i], ['RESOURCE_PACK', /\.zip$/i], ['SHADER', /\.zip$/i], ['DATA_PACK', /\.zip$/i]]);
const slugPattern = /^[a-zA-Z0-9_-]+$/;

function projectInput(platform, input) {
  const value = input.trim();
  if (!value) throw new Error('请输入项目名称、ID、slug 或项目主页链接');
  if (!/^(?:\w+:\/\/|\/\/|(?:www\.)?(?:modrinth|curseforge)\.com\/)/i.test(value)) return { value };
  const link = URL.parse(value);
  if (link?.protocol === 'https:' && !link.username && !link.password && !link.port &&
      link.hostname.replace(/^www\./, '') === platform + '.com') {
    const path = link.pathname.match(platform === 'modrinth' ? /^\/([^/]+)\/([\w-]+)\/?$/ :
      /^\/minecraft\/([^/]+)\/([\w-]+)\/?$/);
    if (path && (platform === 'modrinth' ? modrinthTypes.has(path[1]) || path[1] === 'project' : curseforgeRoutes.has(path[1]))) {
      return { route: path[1], value: path[2] };
    }
  }
  throw new Error('请输入所选平台的 Mod、资源包、光影或数据包项目主页链接');
}

export function catalogQuery(platform, { fetchImpl = fetch, curseforgeKey = process.env.CURSEFORGE_API_KEY, signal } = {}) {
  if (!['modrinth', 'curseforge'].includes(platform)) throw new Error('请选择 Modrinth 或 CurseForge');
  const headers = { Accept: 'application/json', 'User-Agent': userAgent };
  const base = platform === 'modrinth' ? 'https://api.modrinth.com/v2' : 'https://api.curseforge.com/v1';
  if (platform === 'curseforge') {
    if (!curseforgeKey) throw new Error('查询 CurseForge 需要环境变量 CURSEFORGE_API_KEY');
    headers['x-api-key'] = curseforgeKey;
  }
  return async function query(route, params, allowMissing = false) {
    signal?.throwIfAborted();
    const url = new URL(base + route);
    if (params) url.search = new URLSearchParams(params).toString();
    const timeout = AbortSignal.timeout(15000);
    const response = await fetchImpl(url, { headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (response.status === 404 && allowMissing) return null;
    if (!response.ok) throw new Error(platform + ' 查询失败，HTTP ' + response.status);
    return response.json();
  };
}

function modrinthProjects(project, exact) {
  const type = modrinthTypes.get(project.project_type);
  const id = exact ? project.id : project.project_id;
  if (!type || !id || !/^[a-zA-Z0-9]+$/.test(id)) return [];
  // Modrinth v2 can list both JAR and datapack releases under a single "mod" ID.
  const tags = project.loaders ?? project.categories ?? [];
  const datapack = type === 'MOD' && tags.includes('datapack');
  const types = datapack ? (tags.some(tag => Object.hasOwn(loaderIds, tag)) ? ['MOD', 'DATA_PACK'] : ['DATA_PACK']) : [type];
  return types.map(type => ({ platform: 'modrinth', id, name: project.title, author: project.author, slug: project.slug, type, exact }));
}

function curseforgeProject(project, exact) {
  const type = curseforgeTypes.get(project.classId);
  if (!type || project.gameId !== 432 || !Number.isSafeInteger(project.id) || project.id < 1) return null;
  return { platform: 'curseforge', id: String(project.id), name: project.name, author: project.authors?.[0]?.name,
    slug: project.slug, type, exact };
}

async function resolveProjects(platform, input, query, allowSearch) {
  const { value, route } = projectInput(platform, input);
  if (platform === 'modrinth') {
    if (slugPattern.test(value)) {
      const data = await query('/project/' + value, undefined, allowSearch && !route);
      if (data) {
        const type = modrinthTypes.get(route);
        const results = modrinthProjects(data, true).filter(p => !type || p.type === type);
        if (!results.length) throw new Error('该 Modrinth 项目不属于指定的 Mod、资源包、光影或数据包类别');
        return results;
      }
    }
    if (!allowSearch) return [];
    const facets = JSON.stringify([[...modrinthTypes.keys()].map(key => 'project_type:' + key)]);
    const { hits } = await query('/search', { query: value, facets, limit: 50 });
    return hits.flatMap(hit => modrinthProjects(hit, false));
  }
  if (!route && /^\d+$/.test(value)) {
    const { data } = await query('/mods/' + value);
    const project = curseforgeProject(data, true);
    if (!project || project.id !== value) throw new Error('未找到对应的 Minecraft CurseForge Mod、资源包、光影或数据包项目');
    return [project];
  }
  if (slugPattern.test(value)) {
    const slug = value.toLowerCase();
    const classId = curseforgeRoutes.get(route);
    const { data } = await query('/mods/search', { gameId: 432, slug, ...(classId ? { classId } : {}), pageSize: 50 });
    const results = data.filter(mod => mod.slug === slug && (!classId || classId === mod.classId))
      .map(mod => curseforgeProject(mod, true)).filter(Boolean);
    if (results.length || route) return results;
  }
  if (!allowSearch) return [];
  const { data } = await query('/mods/search', { gameId: 432, searchFilter: value, pageSize: 50 });
  return data.map(mod => curseforgeProject(mod, false)).filter(Boolean);
}

export async function searchProjects(platform, input, options) {
  const projects = await resolveProjects(platform, input, catalogQuery(platform, options), true);
  return projects.filter(p => !options?.type || p.type === options.type);
}

export function validReleaseFile(platform, release) {
  const extension = extensions.get(release?.projectType ?? 'MOD');
  return !!extension && typeof release?.fileName === 'string' && extension.test(release.fileName) &&
    !/[/\\\0]/.test(release.fileName) && Number.isSafeInteger(release.size) && release.size > 0 &&
    (platform === 'modrinth' ? /^[a-f0-9]{128}$/i.test(release.hashes?.sha512 ?? '') :
      platform === 'curseforge' && /^[a-f0-9]{40}$/i.test(release.hashes?.sha1 ?? ''));
}

export function isCompatibleRelease(release, lock) {
  const type = release.projectType ?? 'MOD';
  if (!extensions.has(type) || !release.gameVersions?.some(v => lock.mc_versions.includes(v))) return false;
  if (type === 'DATA_PACK') return release.loaders?.includes('datapack') === true;
  return type !== 'MOD' || release.loaders?.some(v => Object.hasOwn(lock.loaders, v)) === true;
}

async function modrinthReleases(query, project, lock) {
  const versions = await query('/project/' + project.id + '/version', {
    game_versions: JSON.stringify(lock.mc_versions),
    ...(project.type === 'MOD' ? { loaders: JSON.stringify(Object.keys(lock.loaders)) } : {}),
    ...(project.type === 'DATA_PACK' ? { loaders: '["datapack"]' } : {}),
  });
  const releases = [];
  for (const version of versions) {
    if (version.project_id !== project.id || !version.id) continue;
    const files = version.files?.filter(file => extensions.get(project.type).test(file.filename));
    const primary = files?.filter(file => file.primary);
    const file = primary?.length === 1 ? primary[0] : files?.length === 1 ? files[0] : null;
    if (!file?.hashes?.sha512) continue;
    const release = { ...modrinthRelease(version, file), projectType: project.type,
      date: version.date_published, channel: version.version_type };
    if (validReleaseFile('modrinth', release) && isCompatibleRelease(release, lock)) releases.push(release);
  }
  return releases;
}

async function curseforgeReleases(query, project, lock) {
  const loaders = project.type === 'MOD' ? Object.keys(lock.loaders).filter(v => Object.hasOwn(loaderIds, v)) : [null];
  const releases = new Map();
  for (const gameVersion of lock.mc_versions) {
    for (const loader of loaders) {
      for (let index = 0; index < 10000;) {
        const { data, pagination } = await query('/mods/' + project.id + '/files', {
          gameVersion, ...(loader ? { modLoaderType: loaderIds[loader] } : {}), index, pageSize: 50,
        });
        for (const file of data) {
          if (String(file.modId) !== project.id || (file.gameId !== undefined && file.gameId !== 432) ||
              !Number.isSafeInteger(file.id) || file.id < 1 || file.isAvailable === false ||
              !file.gameVersions?.includes(gameVersion) || !file.hashes?.some(h => h.algo === 1 && h.value)) continue;
          const release = { ...curseforgeRelease(file), projectType: project.type,
            ...(project.type === 'DATA_PACK' && { loaders: ['datapack'] }),
            gameVersions: file.gameVersions.filter(v => lock.mc_versions.includes(v)),
            date: file.fileDate, channel: ['', 'release', 'beta', 'alpha'][file.releaseType] };
          if (validReleaseFile('curseforge', release) && isCompatibleRelease(release, lock)) releases.set(file.id, release);
        }
        index += data.length;
        if (index >= (pagination?.totalCount ?? index)) break;
        if (!data.length || index >= 10000) throw new Error('CurseForge 分页未能返回全部符合条件的文件');
      }
    }
  }
  return [...releases.values()];
}

export async function listCompatibleReleases(platform, input, lock, options) {
  const query = catalogQuery(platform, options);
  // Never search by name when resolving a locked ID or a user-selected project.
  const projects = typeof input === 'string' ? (await resolveProjects(platform, input, query, false))
    .filter(p => !options?.type || p.type === options.type) : [input];
  if (platform === 'modrinth' && projects.length > 1) {
    const choices = await Promise.all(projects.filter(p => p.type !== 'MOD' || Object.keys(lock.loaders).length)
      .map(p => listCompatibleReleases(platform, p, lock, options)));
    return { id: projects[0].id, name: projects[0].name, type: 'MIXED', releases: choices.flatMap(c => c.releases) };
  }
  if (projects.length !== 1) throw new Error(projects.length ? '存在多个同名项目，请先选择具体项目' : '未找到对应项目');
  const [project] = projects;
  const idPattern = platform === 'modrinth' ? /^[a-zA-Z0-9]+$/ : /^\d+$/;
  if (project?.platform !== platform || !extensions.has(project.type) || !project.id || !idPattern.test(project.id)) {
    throw new Error('项目 ID、平台或类别无效');
  }
  if (project.type === 'MOD' && !Object.keys(lock.loaders).length) throw new Error('此实例未声明 Mod 加载器');
  const releases = await (platform === 'modrinth' ? modrinthReleases : curseforgeReleases)(query, project, lock);
  releases.sort((a, b) => (b.channel === 'release') - (a.channel === 'release') ||
    (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  return { name: project.name, id: project.id, type: project.type, releases };
}
