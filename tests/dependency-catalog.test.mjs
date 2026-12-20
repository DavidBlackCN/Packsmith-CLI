import assert from 'node:assert/strict';
import test from 'node:test';
import { isCompatibleRelease, listCompatibleReleases, searchProjects, validReleaseFile } from '../tools/lib/dependency-catalog.mjs';

const lock = { mc_versions: ['1.21.1'], loaders: { fabric: '0.16' } };
const archive = { filename: 'pack.zip', size: 25, hashes: { sha512: 'a'.repeat(128) }, primary: true };
const version = { project_id: 'RP', id: 'r1', version_number: '1', version_type: 'release', date_published: '2026-02-01',
  game_versions: ['1.21.1'], loaders: ['minecraft'], files: [archive], dependencies: [] };

test('Modrinth 名称保留空格，多个结果保留作者和类型。选定项目按 ID 取文件，不再次匹配名称', async () => {
  const calls = [];
  const options = { fetchImpl: async url => {
    calls.push(url.pathname);
    if (url.pathname.endsWith('/search')) {
      assert.equal(url.searchParams.get('query'), 'Fresh Stars');
      assert.deepEqual(JSON.parse(url.searchParams.get('facets')), [['project_type:mod', 'project_type:resourcepack', 'project_type:shader', 'project_type:datapack']]);
      return Response.json({ hits: [
        { project_id: 'M', project_type: 'mod', title: 'Fresh Stars', author: 'Amy' },
        { project_id: 'RP', project_type: 'resourcepack', title: 'Fresh Stars', author: 'Jay' },
        { project_id: 'O', project_type: 'modpack', title: 'Fresh Stars' },
      ] });
    }
    assert.equal(url.searchParams.has('loaders'), false);
    assert.deepEqual(JSON.parse(url.searchParams.get('game_versions')), lock.mc_versions);
    return Response.json([
      { ...version, id: 'beta', version_type: 'beta', date_published: '2026-04-01' },
      version,
      { ...version, id: 'r2', date_published: '2026-03-01' },
      { ...version, id: 'other', project_id: 'M' },
      { ...version, id: 'mc', game_versions: ['1.20.1'] },
      { ...version, id: 'jar', files: [{ ...archive, filename: 'mod.jar' }] },
      { ...version, id: 'ambiguous', files: [archive, { ...archive, filename: 'other.zip' }] },
      { ...version, id: 'noHash', files: [{ ...archive, hashes: {} }] },
    ]);
  } };
  const matches = await searchProjects('modrinth', '  Fresh Stars  ', options);
  assert.deepEqual(matches.map(p => [p.id, p.author, p.type, p.exact]), [['M', 'Amy', 'MOD', false], ['RP', 'Jay', 'RESOURCE_PACK', false]]);
  const result = await listCompatibleReleases('modrinth', matches[1], lock, options);
  assert.equal(result.type, 'RESOURCE_PACK');
  assert.deepEqual(result.releases.map(r => [r.versionId, r.projectType]), [
    ['r2', 'RESOURCE_PACK'], ['r1', 'RESOURCE_PACK'], ['beta', 'RESOURCE_PACK'],
  ]);
  assert.deepEqual(calls, ['/v2/search', '/v2/project/RP/version']);
});

test('Higher Heights 同 ID 可选 Mod 或数据包，按 datapack 和 MC 版本筛选 ZIP，不能误用 Fabric 文件', async () => {
  const p = { project_type: 'mod', id: 'neXxXU3U', title: 'Higher Heights', loaders: ['fabric', 'datapack'] };
  const zip = { ...version, project_id: p.id, loaders: ['datapack'] };
  const jar = { ...zip, id: 'jar', loaders: ['fabric'], files: [{ ...archive, filename: 'mod.jar' }] };
  const options = { fetchImpl: async url => {
    if (url.pathname.endsWith('/search')) return Response.json({ hits: [
      { project_id: p.id, project_type: 'mod', title: p.title, categories: ['utility', ...p.loaders] },
      { project_id: 'pure', project_type: 'mod', categories: ['datapack'] },
    ] });
    if (!url.pathname.endsWith('/version')) return Response.json(p);
    assert.ok(['["datapack"]', '["fabric"]'].includes(url.searchParams.get('loaders')));
    return Response.json([zip, jar, { ...zip, id: 'bad', loaders: ['fabric'] }, { ...zip, id: 'old', game_versions: ['1.20'] },
      { ...zip, id: 'other', loaders: ['minecraft'] }, { ...zip, id: 'none', loaders: [] }]);
  } };
  const matches = await searchProjects('modrinth', p.title, options);
  assert.deepEqual(matches.map(m => m.type), ['MOD', 'DATA_PACK', 'DATA_PACK']);
  const byId = await searchProjects('modrinth', p.id, { ...options, type: 'DATA_PACK' });
  assert.deepEqual(byId.map(m => m.type), ['DATA_PACK']);
  const both = await listCompatibleReleases('modrinth', p.id, lock, options);
  assert.deepEqual(both.releases.map(r => [r.projectType, r.versionId]), [['MOD', 'jar'], ['DATA_PACK', 'r1']]);
  const result = await listCompatibleReleases('modrinth', 'https://modrinth.com/datapack/higher-heights-datapack',
    { ...lock, loaders: {} }, options);
  assert.deepEqual(result.releases.map(r => r.versionId), ['r1']);
  assert.equal(result.type, 'DATA_PACK');
});

test('CurseForge 数据包按 6945 类别和游戏版本查询，不传实例加载器', async () => {
  const opts = { curseforgeKey: 'fixture', fetchImpl: async url => {
    if (url.pathname.endsWith('/search')) {
      assert.equal(url.searchParams.get('classId'), '6945');
      return Response.json({ data: [{ id: 7, gameId: 432, classId: 6945, slug: 'world', name: 'World' }] });
    }
    assert.equal(url.searchParams.has('modLoaderType'), false);
    return Response.json({ data: [{ id: 10, modId: 7, fileName: 'heights.zip', fileLength: 25, gameVersions: ['1.21.1'],
      hashes: [{ algo: 1, value: 'a'.repeat(40) }] }] });
  } };
  const result = await listCompatibleReleases('curseforge', 'https://www.curseforge.com/minecraft/data-packs/world', lock, opts);
  assert.deepEqual(result.releases.map(r => [r.projectType, r.loaders]), [['DATA_PACK', ['datapack']]]);
});

test('Modrinth 项目主页限定类型，光影的 Iris 标签不参与 Mod 加载器匹配', async () => {
  const options = { fetchImpl: async url => {
    if (url.pathname.endsWith('/version')) {
      assert.equal(url.searchParams.has('loaders'), false);
      return Response.json([{ ...version, loaders: ['iris'] }]);
    }
    return Response.json({ project_type: 'shader', id: 'RP', title: 'Sky', slug: 'sky' });
  } };
  const [hit] = await searchProjects('modrinth', 'https://modrinth.com/shader/sky/?from=search', options);
  assert.equal(hit.exact, true);
  assert.equal(hit.type, 'SHADER');
  assert.deepEqual(await searchProjects('modrinth', 'https://modrinth.com/project/RP', options), [hit]);
  const { releases } = await listCompatibleReleases('modrinth', hit, lock, options);
  assert.equal(releases[0].fileName, 'pack.zip');
  assert.deepEqual(releases[0].loaders, ['iris']);
  await assert.rejects(searchProjects('modrinth', 'https://modrinth.com/resourcepack/sky', options), /类别/);
});

test('单词按 slug 直查，只有 404 才回退到名称搜索。锁定 ID 查询禁止回退', async () => {
  const paths = [];
  const options = { fetchImpl: async url => {
    paths.push(url.pathname);
    if (url.pathname.endsWith('error')) return new Response(null, { status: 429 });
    if (url.pathname.endsWith('/search')) return Response.json({ hits: [{ project_id: 'M', project_type: 'mod', title: 'Result' }] });
    return new Response(null, { status: 404 });
  } };
  assert.equal((await searchProjects('modrinth', 'abc', options))[0].exact, false);
  await assert.rejects(searchProjects('modrinth', 'error', options), /HTTP 429/);
  await assert.rejects(listCompatibleReleases('modrinth', 'abc', lock, options), /HTTP 404/);
  assert.deepEqual(paths, ['/v2/project/abc', '/v2/search', '/v2/project/error', '/v2/project/abc']);
});

test('CurseForge 同名项目按 Minecraft 类别和主页路径区分，数字 ID 直接查', async () => {
  const resource = { gameId: 432, classId: 12, id: 51, slug: 'night', name: 'Night Sky', authors: [{ name: 'Amy' }] };
  const shader = { ...resource, classId: 6552, id: 52 };
  const options = { curseforgeKey: 'key', fetchImpl: async url => {
    if (url.pathname === '/v1/mods/52') return Response.json({ data: shader });
    assert.equal(url.pathname, '/v1/mods/search');
    assert.equal(url.searchParams.get('gameId'), '432');
    if (!url.searchParams.has('slug')) assert.equal(url.searchParams.get('searchFilter'), 'Night Sky');
    return Response.json({ data: [resource, shader, { ...resource, gameId: 999 }, { ...resource, classId: 4471 }] });
  } };
  const matches = await searchProjects('curseforge', 'Night Sky', options);
  assert.deepEqual(matches.map(p => [p.id, p.type, p.author, p.exact]), [
    ['51', 'RESOURCE_PACK', 'Amy', false], ['52', 'SHADER', 'Amy', false],
  ]);
  const find = input => searchProjects('curseforge', input, options).then(results => results.map(p => p.id));
  assert.deepEqual(await find('night'), ['51', '52']);
  assert.deepEqual(await find('https://www.curseforge.com/minecraft/texture-packs/night'), ['51']);
  assert.deepEqual(await find('https://www.curseforge.com/minecraft/shaders/night'), ['52']);
  assert.deepEqual(await find('52'), ['52']);
  await assert.rejects(listCompatibleReleases('curseforge', 'night', lock, options), /多个/);
});

test('CurseForge 资源包和光影按游戏版本取文件，不要求 Mod 加载器。跨版本的同一文件只保留一次', async () => {
  const file = { modId: 7, id: 9, fileName: 'sky.ZIP', fileLength: 80, hashes: [{ algo: 1, value: 'b'.repeat(40) }],
    gameVersions: ['1.21.1', '1.21'], releaseType: 1, fileDate: '2026-03-01' };
  const options = { curseforgeKey: 'key', fetchImpl: async url => {
    assert.equal(url.pathname, '/v1/mods/7/files');
    assert.equal(url.searchParams.has('modLoaderType'), false);
    return Response.json({ data: [file, { ...file, id: 10, isAvailable: false }, { ...file, id: 11, gameVersions: ['1.20'] },
      { ...file, id: 12, modId: 77 }, { ...file, id: 13, fileName: 'mod.jar' }] });
  } };
  for (const type of ['RESOURCE_PACK', 'SHADER']) {
    const project = { platform: 'curseforge', id: '7', type, name: 'Sky' };
    const { releases } = await listCompatibleReleases('curseforge', project, { ...lock, mc_versions: ['1.21.1', '1.21'] }, options);
    assert.deepEqual(releases.map(r => [r.fileId, r.projectType, r.channel, r.date]), [['9', type, 'release', '2026-03-01']]);
    assert.deepEqual(releases[0].loaders, []);
  }
});

test('文件与兼容性复核沿用旧 Mod 默认值，拒绝目录路径、错配扩展名及未知类别', () => {
  const release = { fileName: 'a.jar', size: 25, hashes: archive.hashes, gameVersions: ['1.21.1'], loaders: ['fabric'] };
  assert.ok(isCompatibleRelease(release, lock) && validReleaseFile('modrinth', release));
  assert.equal(isCompatibleRelease({ ...release, loaders: ['forge'] }, lock), false);
  assert.equal(validReleaseFile('modrinth', { ...release, fileName: '../a.jar' }), false);
  assert.equal(validReleaseFile('modrinth', { ...release, projectType: 'SHADER' }), false);
  assert.equal(validReleaseFile('modrinth', { ...release, projectType: 'MODPACK' }), false);
  assert.equal(isCompatibleRelease({ ...release, projectType: 'MODPACK' }, lock), false);
});

test('无效链接和已中断的查询不会发送请求，查询过程中可取消', async () => {
  const controller = new AbortController();
  let calls = 0;
  const options = { curseforgeKey: 'key', signal: controller.signal, fetchImpl: async (url, { signal }) => {
    calls++;
    controller.abort();
    signal.throwIfAborted();
  } };
  await assert.rejects(searchProjects('curseforge', 'https://curseforge.com.example.org/minecraft/shaders/demo', options), /项目主页/);
  await assert.rejects(searchProjects('curseforge', 'private', options), { name: 'AbortError' });
  await assert.rejects(searchProjects('modrinth', 'new', options), { name: 'AbortError' });
  assert.equal(calls, 1);
});
