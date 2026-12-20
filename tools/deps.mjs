import { parseArgs } from 'node:util';
import { dependencyReviewText, printDependencyChanges } from './lib/command-output.mjs';
import { catalogQuery, dependencyKinds, listCompatibleReleases, searchProjects } from './lib/dependency-catalog.mjs';
import { applyDependencyPreview, prepareDependencyPreviews } from './lib/dependency-preview.mjs';
import { readTargetMetadata } from './lib/direct-dependencies.mjs';
import { compareDependencies, describeComparison } from './lib/multi-dependencies.mjs';
import { field, terminal } from './lib/terminal.mjs';
import { loadWorkspace, selectTarget } from './lib/workspace.mjs';

const help = [
  'pnpm mp deps <命令> [--json]',
  '  compare [--target <id> ...]              离线对照，默认列出全部实例',
  '  search <关键词> [--platform <平台>]      查询项目 ID、名称和类别',
  '  search <ID、slug 或项目链接> --target <id>  列出匹配此实例的发布文件',
  '  add --project <ID、slug 或项目链接> [--release <发布 ID>]',
  '  update --project <项目 ID> [--release <发布 ID>]',
  '  update --all                            检查全部受管依赖',
  '  remove --project <项目 ID>',
  '  apply --prepared <预览编号> [--target <id>]  只写入编号对应的一个实例',
  '    --accept-runtime  仅在已核对本次预览中的版本冲突后，接受 JAR 声明允许的候选版本',
  '增删更新只生成预览。--target 和 --project 可以重复，指定发布 ID 时只选一个项目。',
  '--platform 可选 modrinth（默认）或 curseforge。update --all 使用锁中的平台。',
  '--type 可选 mod、resourcepack、shader 或 datapack。混合项目按类型或 --release 选择，更新默认沿用锁内类型。',
].join('\n');

function parse(action, args) {
  const search = action === 'search', edit = ['add', 'update', 'remove'].includes(action);
  const string = { type: 'string' }, list = { ...string, multiple: true };
  const { values, positionals, tokens } = parseArgs({ args, tokens: true, allowPositionals: search, options: {
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    target: list,
    ...((search || edit) && { platform: string, type: string }),
    ...(edit && { project: list }),
    ...(['add', 'update'].includes(action) && { release: string }),
    ...(action === 'update' && { all: { type: 'boolean' } }),
    ...(action === 'apply' && { prepared: string, 'accept-runtime': { type: 'boolean' } }),
  } });
  for (const key of ['prepared', 'release', 'platform', 'type']) {
    if (tokens.filter(t => t.name === key).length > 1) throw new Error('--' + key + ' 只能指定一次');
  }
  if (values.help) return values;
  if (search && positionals.length !== 1) throw new Error('请提供一个搜索关键词');
  if (search && values.target?.length > 1) throw new Error('查询发布文件时只选一个实例');
  if (action === 'apply' && (!values.prepared || values.target?.length > 1)) {
    throw new Error('请用 --prepared 指定一个依赖预览编号，最多选择一个实例');
  }
  if (values.all && (values.project || values.platform !== undefined || values.release !== undefined || values.type !== undefined)) {
    throw new Error('--all 不能与 --project、--platform、--type 或 --release 同用');
  }
  if (values.type !== undefined) {
    const type = values.type.toUpperCase();
    values.type = Object.keys(dependencyKinds).find(key => key === type || key.replace('_', '') === type);
    if (!values.type) throw new Error('--type 请选择 mod、resourcepack、shader 或 datapack');
  }
  if (edit && !values.all && !values.project) throw new Error('请用 --project 选择项目，更新全部依赖时请显式指定 --all');
  if (values.release !== undefined && values.project?.length !== 1) throw new Error('--release 只能指定一个项目的发布 ID');
  return { ...values, keyword: positionals[0] };
}

function printComparison(instances, projects) {
  const states = { same: '版本相同', different: '版本不同', partial: '部分安装', 'missing-file': '缺少平台文件' };
  for (const i of instances) {
    console.log(field(i.id) + '  ·  ' + (i.error ? terminal().fail(field(i.error)) : 'Minecraft ' + i.mcVersions.map(field).join('/')));
  }
  console.log('平台项目  ' + projects.length);
  for (const p of projects) {
    console.log(states[p.status] + '  ' + field(p.name) + '  ·  ' + dependencyKinds[p.type] + '  ·  ' + p.platform + '/' + field(p.id));
    for (const { target, files, side } of p.entries) {
      const names = files.map(f => field(f.fileName) + ' (' + field(f.fileId) + ')');
      console.log('  ' + field(target) + '  ' + (names.join(', ') || '缺少平台文件') + '  ·  ' + field(side));
    }
    if (p.missingIn.length) console.log('  未安装  ' + p.missingIn.map(field).join('、'));
  }
}

function printPreviews(results) {
  const style = terminal();
  for (const { target, error, issues, preview } of results) {
    console.log(style.heading(field(target.id)));
    for (const issue of issues) {
      const ids = Object.entries(issue.projects).map(([platform, id]) => field(platform) + '/' + field(id));
      console.log('  ' + field(issue.status) + '  ' + field(issue.name) + '  ' + ids.join(', ') + '  ·  ' + field(issue.reason));
    }
    if (error) console.log(style.fail(field(error)));
    else if (!preview) console.log('无可预览的改动。');
    else {
      printDependencyChanges(preview.changes);
      for (const review of preview.reviews) {
        console.log(review.kind === 'skip-loader' ? style.info(dependencyReviewText(review)) : style.warn(dependencyReviewText(review)));
      }
      for (const { name, rule } of preview.keptRules) console.log('保留项目规则  ' + field(name) + '  ·  ' + field(rule.key));
      console.log('差异  ' + field(preview.diffPath));
      const confirm = preview.reviews.some(r => r.kind === 'confirm-version');
      console.log((confirm ? '确认采用上述候选版本后写入' : '核对后写入') + '  pnpm mp deps apply --prepared ' +
        preview.id + (confirm ? ' --accept-runtime' : ''));
    }
  }
}

export async function runDependencies(root, [action, ...args]) {
  if (!action || ['help', '--help', '-h'].includes(action)) return console.log(help);
  if (!['compare', 'search', 'add', 'update', 'remove', 'apply'].includes(action)) throw new Error(help);
  const values = parse(action, args);
  if (values.help) return console.log(help);
  const { platform = 'modrinth', target = [], project = [], release: releaseId } = values;
  const json = data => console.log(JSON.stringify({ schema: 1, action, ...data }, null, 2));
  if (action === 'search') {
    if (target.length) {
      const instance = selectTarget(await loadWorkspace(root), target[0]);
      const { lock } = await readTargetMetadata(root, instance);
      if (lock.target !== platform && lock.target !== 'multiplatform') throw new Error('所选平台与实例发行平台不符');
      const project = await listCompatibleReleases(platform, values.keyword, lock, { type: values.type });
      if (values.json) return json({ target: instance.id, platform, ...project });
      console.log(field(instance.id) + '  ·  ' + field(project.name) + '  ·  兼容文件 ' + project.releases.length);
      for (const r of project.releases) console.log([r.versionId ?? r.fileId, dependencyKinds[r.projectType], r.channel, r.fileName].map(field).join('  '));
      return;
    }
    const projects = await searchProjects(platform, values.keyword, { type: values.type });
    if (values.json) return json({ projects });
    console.log(field(platform) + '  ·  搜索结果 ' + projects.length);
    for (const p of projects) console.log([p.id, p.name, p.type, p.slug, p.author].filter(Boolean).map(field).join('  '));
    return;
  }
  const workspace = await loadWorkspace(root);
  const targets = target.map(id => selectTarget(workspace, id));
  if (action === 'apply') {
    const result = await applyDependencyPreview(root, targets[0], values.prepared, { acceptRuntime: values['accept-runtime'] });
    if (values.json) return json(result);
    printDependencyChanges(result.changes);
    console.log(terminal().ok(field(result.target.id) + (result.alreadyApplied ? ' 已包含这些改动。' : ' 已写入依赖锁。')));
    return;
  }
  if (action === 'compare') {
    const comparison = await compareDependencies(root, targets.length ? targets : workspace.targets);
    const instances = comparison.instances.map(({ target, lock, error }) => error ? { ...target, error } :
      { ...target, platform: lock.target, mcVersions: lock.mc_versions, loaders: lock.loaders });
    const projects = comparison.rows.map(row => describeComparison(row, comparison.instances));
    if (instances.some(i => i.error)) process.exitCode = 1;
    return values.json ? json({ instances, projects }) : printComparison(instances, projects);
  }
  if (!targets.length) targets.push(selectTarget(workspace));
  const projects = [];
  for (const id of project) {
    if (action !== 'add') projects.push({ platform, id, releaseId, type: values.type });
    else {
      let matches = await searchProjects(platform, id, { type: values.type });
      if (platform === 'modrinth' && matches.length > 1 && matches.every(p => p.exact)) {
        if (!releaseId) throw new Error('此项目同时提供 Mod 和数据包，请指定 --type mod 或 --type datapack：' + id);
        if (!/^[a-zA-Z0-9]+$/.test(releaseId)) throw new Error('发布文件 ID 无效');
        const version = await catalogQuery(platform)('/version/' + releaseId);
        const type = version.loaders?.includes('datapack') ? 'DATA_PACK' : 'MOD';
        matches = matches.filter(p => p.id === version.project_id && p.type === type);
      }
      if (matches.length !== 1 || !matches[0].exact) throw new Error('请用 deps search 核对并指定唯一项目 ID：' + id);
      projects.push({ ...matches[0], releaseId });
    }
  }
  const results = await prepareDependencyPreviews(root, targets, action, projects, { updateAll: values.all });
  if (results.some(r => r.status === 'failed' || r.issues.some(i => i.status === '查询失败'))) process.exitCode = 1;
  return values.json ? json({ results }) : printPreviews(results);
}
