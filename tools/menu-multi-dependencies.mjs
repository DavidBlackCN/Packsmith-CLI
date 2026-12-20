import { dependencyReviewText, printDependencyChanges } from './lib/command-output.mjs';
import { dependencyKinds as kinds, searchProjects } from './lib/dependency-catalog.mjs';
import { applyMultiDependencies, compareDependencies, describeComparison, prepareMultiDependencies } from './lib/multi-dependencies.mjs';
import { field } from './lib/terminal.mjs';
import { chooseProject, confirmRuntime, ruleText, runTask } from './menu-dependencies.mjs';

const platforms = { modrinth: 'Modrinth', curseforge: 'CurseForge' };

function projectView(row, instances) {
  const { status, entries: installed } = describeComparison(row, instances);
  const entries = new Map(installed.map(e => [e.target, e]));
  const meta = instances.flatMap(({ target }) => {
    const { files, side } = entries.get(target.id) ?? {};
    if (!files) return target.id + '  ·  未安装';
    return files.length ? files.flatMap(f => [target.id + '  ·  ' + f.fileId + '  ·  ' + side, '  ' + f.fileName]) :
      target.id + '  ·  缺少平台文件';
  });
  const partial = status === 'partial', same = status === 'same';
  const state = partial ? entries.size + '/' + instances.length : status === 'missing-file' ? '缺文件' : same ? '版本相同' : '版本不同';
  return { row, partial, same, label: state + '  ' + row.name + (row.type === 'DATA_PACK' ? '  ·  数据包' : ''),
    description: { detail: [kinds[row.type], platforms[row.platform], row.id].join('  ·  '), meta } };
}

async function findProjects(ui, instances, context, options) {
  const sources = Object.keys(platforms).filter(p =>
    instances.some(({ lock }) => lock.target === p || lock.target === 'multiplatform'));
  const index = sources.length === 1 ? 0 : await ui.choose('选择发布平台', sources.map(p => platforms[p]),
    { section: 'DEP SOURCE', context });
  if (index === null) return;
  const platform = sources[index];
  const source = platforms[platform] + '  ·  ' + context;
  let input = '';
  for (;;) {
    input = await ui.ask('输入名称、链接、ID 或 slug，多个项目用逗号分隔', {
      section: 'ADD DEPS', context: source, initialValue: input,
    });
    if (!input) return;
    const inputs = [...new Set(input.split(/[,，]/u).map(s => s.trim()).filter(Boolean))];
    const projects = [];
    for (const value of inputs) {
      const matches = await runTask(ui, '正在查找 ' + field(value), signal =>
        searchProjects(platform, value, { ...options, signal }));
      if (!matches) break;
      if (!matches.length) { ui.status('info', '未找到项目 ' + field(value)); break; }
      const project = matches.length === 1 && matches[0].exact ? matches[0] :
        await chooseProject(ui, source, matches, value);
      if (!project) break;
      projects.push(project);
    }
    if (projects.length && projects.length === inputs.length) return projects;
  }
}

function previewDetails({ preview, issues }) {
  const direct = preview.changes.filter(c => c.direct);
  const detail = '直接变更 ' + direct.length + '  ·  连带变更 ' + (preview.changes.length - direct.length) +
    (issues.length ? '  ·  未变更 ' + issues.length : '');
  const summary = direct.slice(0, 3).map(c => c.name).join('、') + (direct.length > 3 ? ' 等' : '');
  const meta = [summary, '完整差异  ' + preview.diffPath];
  printDependencyChanges(preview.changes, line => meta.push(line.trim()));
  meta.push(...preview.reviews.map(dependencyReviewText));
  for (const { name, rule } of preview.keptRules) meta.push('保留配置  ' + name + '  ·  ' + ruleText(rule));
  return { detail, meta, summary };
}

function reportIssues(ui, { target, status, error, issues }) {
  if (status === 'failed') ui.error(target.id + '  ·  ' + field(error));
  for (const [kind, group] of Map.groupBy(issues, item => item.status)) {
    if (kind === '无更新') ui.status('info', target.id + '  ·  ' + group.length + ' 项无更新');
    else for (const issue of group) {
      ui.status(kind === '已跳过' ? 'info' : 'warn', [target.id, kind, field(issue.name), field(issue.reason)].join('  ·  '));
    }
  }
}

async function previewBatch(root, ui, comparison, action, projects, options) {
  let batch;
  try {
    const prepared = await runTask(ui, '正在为各实例解析依赖…', async (signal, report) => {
      batch = await prepareMultiDependencies(root, comparison, action, projects, { ...options, signal, report });
      return true;
    });
    if (!prepared) return false;
    for (const result of batch.results) reportIssues(ui, result);
    const ready = batch.results.filter(r => r.status === 'ready');
    if (!ready.length) {
      ui.status('info', '没有可写入的变更。');
      return false;
    }
    const descriptions = ready.map(previewDetails);
    const failed = batch.results.filter(r => r.status === 'failed').map(r => r.target.id);
    let checked = [];
    for (;;) {
      const selected = await ui.chooseMany('核对变更，勾选要写入的实例', ready.map(r => r.target.id), {
        section: 'MULTI PREVIEW', context: '可写入 ' + ready.length + ' / ' + batch.results.length + ' 个实例',
        descriptions, initiallyChecked: checked, notice: failed.length ? '无法预览  ' + failed.join('、') : undefined,
      });
      if (!selected?.length) return false;
      checked = selected;
      const ids = checked.map(i => ready[i].target.id);
      if (!await ui.confirm('写入所选实例的依赖变更？', {
        section: 'MULTI CONFIRM', facts: checked.map(i => [
          ready[i].target.id, [ready[i].target.path + '/pakku-lock.json', descriptions[i].summary, descriptions[i].detail].join('  ·  '),
        ]),
        warning: ids.length > 1 ? '每个实例独立写入。某个实例失败时，其他实例已写入的改动会保留。' : undefined,
        noLabel: '否，返回预览', yesLabel: '是，写入 ' + ids.length + ' 个实例',
      })) continue;
      for (const i of checked) if (!await confirmRuntime(ui, ready[i].preview)) return false;
      const results = await applyMultiDependencies(root, batch, ids, { acceptRuntime: true });
      for (const result of results) {
        if (result.status === 'failed') ui.error(result.target.id + '  ·  ' + field(result.error));
        else ui.status('ok', '已写入 ' + field(result.target.path) + '/pakku-lock.json');
      }
      return true;
    }
  } finally {
    await batch?.dispose();
  }
}

async function maintain(root, targets, ui, ensurePakku, options) {
  for (;;) {
    const comparison = await compareDependencies(root, targets);
    const instances = comparison.instances.filter(i => !i.error);
    for (const { target, error } of comparison.instances) if (error) ui.error(target.id + '  ·  ' + field(error));
    if (!instances.length) return;
    const context = instances.length + ' 个实例  ·  ' + instances.map(i => i.target.id).join('、');
    const rows = comparison.rows.map(r => projectView(r, instances)).sort((a, b) => b.partial - a.partial || a.same - b.same);
    const partial = rows.filter(r => r.partial);
    const actions = [
      { label: '对照依赖', rows, detail: rows.length + ' 个平台项目，有 ' + partial.length + ' 个只在部分实例中安装。',
        meta: ['按平台项目 ID 对照文件，同名但 ID 不同的项目分别列出。',
          ...instances.map(({ target, lock }) => target.id + '  ·  Minecraft ' + lock.mc_versions.join('/') +
            '  ·  ' + Object.keys(lock.loaders).join('/'))] },
      { label: '添加依赖', action: 'add', detail: '输入名称、链接或 ID，分别匹配各实例的兼容稳定版。' },
      ...(partial.length ? [{ label: '从其他实例添加', action: 'add', rows: partial,
        detail: '仅为尚未安装的实例查找兼容版本。已有替代项目时，请跳过该实例。' }] : []),
      { label: '检查更新', action: 'update', rows, detail: '只更新已安装的项目，跳过已固定的版本。' },
      { label: '移除依赖', action: 'remove', rows, detail: '仅移除选中的项目。多平台项目的锁定文件会一并移除。' },
    ];
    const index = await ui.choose('多实例依赖', actions.map(a => a.label), {
      section: 'MULTI DEPS', context, descriptions: actions,
    });
    if (index === null) return;
    const choice = actions[index];
    if (choice.rows?.length === 0) {
      ui.status('info', '所选实例尚未添加依赖。');
      continue;
    }
    if (!choice.action) {
      await ui.choose('对照各实例的发布文件', rows.map(r => r.label), {
        section: 'MULTI PROJECTS', context, descriptions: rows.map(r => r.description),
      });
    } else if (!choice.rows) {
      const projects = await findProjects(ui, instances, context, options);
      if (projects && await ensurePakku()) await previewBatch(root, ui, comparison, choice.action, projects, options);
    } else {
      let checked = [];
      for (;;) {
        const selected = await ui.chooseMany(choice.label, choice.rows.map(r => r.label), {
          section: 'MULTI PROJECTS', context: choice.detail, descriptions: choice.rows.map(r => r.description),
          initiallyChecked: checked,
        });
        if (!selected?.length) break;
        checked = selected;
        const projects = checked.map(i => choice.rows[i].row);
        if (await ensurePakku() && await previewBatch(root, ui, comparison, choice.action, projects, options)) break;
      }
    }
  }
}

export async function manageMultiDependencies(root, workspace, ui, ensurePakku, options = {}) {
  const targets = workspace.targets;
  let checked = [];
  for (;;) {
    const selected = await ui.chooseMany('选择要一起维护的实例', targets.map(t => t.id), {
      section: 'MULTI TARGETS', descriptions: targets.map(t => t.path), initiallyChecked: checked,
    });
    if (!selected?.length) return;
    checked = selected;
    await maintain(root, selected.map(i => targets[i]), ui, ensurePakku, options);
  }
}
