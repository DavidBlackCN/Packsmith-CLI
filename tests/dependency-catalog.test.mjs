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
      assert.deepEqual(JSON.parse(url.searchParams.get('facets')), [['project_type:mod', 'project_type:resourcepack', 'project_type:shader']]);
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
