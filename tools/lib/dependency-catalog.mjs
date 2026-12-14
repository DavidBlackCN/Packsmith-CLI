import { curseforgeRelease, modrinthRelease } from './review-platforms.mjs';

const loaderIds = { forge: 1, cauldron: 2, liteloader: 3, fabric: 4, quilt: 5, neoforge: 6 };
const userAgent = 'DavidBlackCN/Packsmith/3 (https://github.com/DavidBlackCN/Packsmith)';

function identifier(platform, input) {
  let value = input.trim();
  if (value.startsWith('https://')) {
    const link = new URL(value);
    const expected = platform === 'modrinth' ? /^(?:www\.)?modrinth\.com$/ : /^(?:www\.)?curseforge\.com$/;
    const route = platform === 'modrinth' ? /^\/mod\/([^/]+)\/?$/ : /^\/minecraft\/mc-mods\/([^/]+)\/?$/;
    value = expected.test(link.hostname) && link.pathname.match(route)?.[1] || '';
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('请输入所选平台的 Mod 项目 ID、slug 或项目主页链接');
  return value;
}

function primaryJar(version) {
  const files = version.files?.filter(file => /\.jar$/i.test(file.filename));
  const primary = files?.filter(file => file.primary);
  return primary?.length === 1 ? primary[0] : files?.length === 1 ? files[0] : null;
}

export function validReleaseFile(platform, release) {
  return typeof release?.fileName === 'string' && /\.jar$/i.test(release.fileName) &&
    Number.isSafeInteger(release.size) && release.size > 0 &&
    (platform === 'modrinth' ? /^[a-f0-9]{128}$/i.test(release.hashes?.sha512 ?? '') :
      platform === 'curseforge' && /^[a-f0-9]{40}$/i.test(release.hashes?.sha1 ?? ''));
}

export async function listCompatibleReleases(platform, input, lock, {
  fetchImpl = fetch, curseforgeKey = process.env.CURSEFORGE_API_KEY,
} = {}) {
  if (!['modrinth', 'curseforge'].includes(platform)) throw new Error('请选择 Modrinth 或 CurseForge');
  const id = identifier(platform, input);
  const loaders = Object.keys(lock.loaders);
  if (!loaders.length) throw new Error('此 Target 未声明 Mod 加载器');
  const headers = { Accept: 'application/json', 'User-Agent': userAgent };
  const base = platform === 'modrinth' ? 'https://api.modrinth.com/v2' : 'https://api.curseforge.com/v1';
  if (platform === 'curseforge') {
    if (!curseforgeKey) throw new Error('查询 CurseForge 需要环境变量 CURSEFORGE_API_KEY');
    headers['x-api-key'] = curseforgeKey;
  }
  async function query(route, params) {
    const url = new URL(base + route);
    if (params) url.search = new URLSearchParams(params).toString();
    const response = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(platform + ' 查询失败，HTTP ' + response.status);
    return response.json();
  }
  if (platform === 'modrinth') {
    const project = await query('/project/' + id);
    if (project.project_type !== 'mod' || !/^[a-zA-Z0-9]+$/.test(project.id)) throw new Error('Modrinth 条目不是 Mod 项目');
    const versions = await query('/project/' + project.id + '/version', {
      game_versions: JSON.stringify(lock.mc_versions), loaders: JSON.stringify(loaders),
    });
    const releases = [];
    for (const version of versions) {
      if (version.project_id !== project.id || !version.game_versions?.some(v => lock.mc_versions.includes(v)) ||
          !version.loaders?.some(v => loaders.includes(v))) continue;
      const file = primaryJar(version);
      if (!file?.hashes?.sha512) continue;
      const release = modrinthRelease(version, file);
      if (validReleaseFile(platform, release)) releases.push({ ...release, date: version.date_published, channel: version.version_type });
    }
    return { name: project.title, id: project.id, releases };
  }
  const project = /^\d+$/.test(id) ? (await query('/mods/' + id)).data :
    (await query('/mods/search', { gameId: 432, classId: 6, slug: id })).data.find(mod => mod.slug === id);
  if (project?.gameId !== 432 || project.classId !== 6 || !Number.isSafeInteger(project.id)) {
    throw new Error('未找到对应的 Minecraft CurseForge Mod 项目');
  }
  const releases = new Map();
  for (const gameVersion of lock.mc_versions) {
    for (const loader of loaders) {
      if (!Object.hasOwn(loaderIds, loader)) continue;
      for (let index = 0; index < 10000;) {
        const { data, pagination } = await query('/mods/' + project.id + '/files', {
          gameVersion, modLoaderType: loaderIds[loader], index, pageSize: 50,
        });
        for (const file of data) {
          if (file.modId !== project.id || file.isAvailable === false || !file.gameVersions?.includes(gameVersion) ||
              !file.gameVersions.some(tag => tag.toLowerCase() === loader) || !file.hashes?.some(h => h.algo === 1)) continue;
          const release = curseforgeRelease(file);
          release.gameVersions = file.gameVersions.filter(v => lock.mc_versions.includes(v));
          if (validReleaseFile(platform, release)) releases.set(file.id, { ...release, date: file.fileDate,
            channel: ['','release','beta','alpha'][file.releaseType] });
        }
        index += data.length;
        if (!data.length || index >= (pagination?.totalCount ?? index)) break;
        if (index >= 10000) throw new Error('符合条件的文件超过 CurseForge 分页上限');
      }
    }
  }
  return { name: project.name, id: String(project.id), releases: [...releases.values()].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')) };
}
