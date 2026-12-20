import { printDependencyChanges } from './lib/command-output.mjs';
import { applyMigration, planMigration, prepareMigration } from './lib/target-migration.mjs';
import { field } from './lib/terminal.mjs';
import { selectTarget } from './lib/workspace.mjs';
import { runTask } from './menu-dependencies.mjs';

const sides = { common: '公共', client: '客户端', server: '服务端' };
const kinds = { jar: '本地 JAR', resourcepack: '材质包', shaderpack: '光影', datapack: '本地数据包', script: '脚本', config: '配置', resource: '其他资源' };
const fileLabel = file => kinds[file.kind] + '  ·  ' + sides[file.side] + '  ' + file.destination;

function reviewItems(plan) {
  const describe = ({ project, reason }) => ({
    label: project.name, detail: reason,
    meta: [...Object.entries(project.projects ?? {}).map(([p, id]) => p + '  ' + id),
      ...project.files.map(file => file.fileName)],
  });
  return [
    ...plan.missing.map(row => ({ ...describe(row), label: '暂无适配  ' + row.project.name })),
    ...plan.manual.map(row => ({ ...describe(row), label: '待核对  ' + row.project.name })),
    ...plan.unmapped.map(name => ({ label: '未分发  ' + name, detail: '原实例未把此文件纳入覆盖目录。' })),
    ...plan.settings.map(key => ({ label: '工程设置  ' + key, detail: '请核对原实例 pakku.json 中的自定义设置。' })),
  ];
}

async function previewSelection(root, plan, selection, review, ui, ensurePakku, options) {
  if (selection.projects.length && !await ensurePakku()) return null;
  const preview = await runTask(ui, '正在准备新实例…', (signal, report) =>
    prepareMigration(root, plan, selection, { ...options, signal,
      onProgress: (done, total) => report?.('在副本中解析依赖  ' + done + ' / ' + total),
    }));
  if (!preview) return null;
  const { source, target, spec, files, changes } = preview;
  const direct = changes.filter(c => c.direct).length;
  printDependencyChanges(changes, ui.write);
  for (const file of files) {
    ui.write(field(fileLabel(file)) + '  ·  ' + field(source.path + '/' + file.source) +
      '  →  ' + field(target.path + '/.pakku/' + file.archivePath));
  }
  for (const item of review) ui.write(field(item.label) + '  ·  ' + field(item.detail));
  const skipped = review.length + plan.files.length - files.length + plan.available.length - selection.projects.length;
  if (!await ui.confirm('创建新版并登记到工程？', {
    section: 'MIGRATE CONFIRM', facts: [
      ['原实例', source.id + '（保留）'], ['新建目录', target.path], ['整合包', spec.name + ' ' + spec.version],
      ['Minecraft', spec.mc], [spec.loader, spec.loaderVersion], ['产物', target.artifacts.join('、')],
      ['平台依赖', '直接 ' + direct + ' 项，连带 ' + (changes.length - direct) + ' 项'],
      ['本地文件', files.length ? files.length + ' 份，按原侧别复制，请核对新版兼容性' : '不复制'],
    ],
    warning: skipped ? '有 ' + skipped + ' 项待核对或未勾选。请按上方实际变更核对，创建后在实机测试。' : undefined,
    noLabel: '否，返回选择', yesLabel: '是，创建并登记',
  })) return null;
  const updated = await applyMigration(root, preview);
  ui.status('ok', '已创建 ' + target.path + '。请构建并在实机验证，再决定是否停止维护 ' + source.id + '。');
  return selectTarget(updated, target.id);
}

export async function migrateFromMenu(root, source, target, spec, ui, ensurePakku, options = {}) {
  const context = source.id + ' → ' + target.id + '  ·  ' + spec.mc + ' / ' + spec.loader + ' ' + spec.loaderVersion;
  const plan = await runTask(ui, '正在按新版本和加载器查询兼容文件…', (signal, report) =>
    planMigration(root, source, target, spec, { ...options, signal,
      onProgress: (done, total) => report?.('正在匹配兼容版本  ' + done + ' / ' + total),
    }));
  if (!plan) return null;
  const { available, files } = plan;
  const review = reviewItems(plan);
  const selection = { projects: available.map((_, i) => i), files: [] };
  for (;;) {
    const actions = [];
    if (available.length) actions.push({
      key: 'projects', label: '平台依赖  ' + selection.projects.length + ' / ' + available.length,
      detail: '按新版本匹配的稳定版，可调整选择。',
      meta: selection.projects.slice(0, 3).map(i => available[i].release.fileName),
    });
    if (review.length) actions.push({
      key: 'review', label: '待核对  ' + review.length,
      detail: '暂无适配 ' + plan.missing.length + ' 项，另有 ' + (review.length - plan.missing.length) + ' 项需核对。',
      meta: review.slice(0, 4).map(item => item.label),
    });
    if (files.length) actions.push({
      key: 'files', label: '本地文件  ' + selection.files.length + ' / ' + files.length,
      detail: '逐项核对新版兼容性，勾选要沿用的文件。',
      meta: [...Map.groupBy(files, f => f.kind)].map(([kind, items]) => kinds[kind] + '  ' + items.length + ' 份'),
    });
    actions.push({ key: 'preview', label: '预览新实例',
      detail: '核对实际依赖和文件清单，确认后创建 ' + target.path + '。' });
    const index = await ui.choose('从旧实例创建新版', actions.map(a => a.label), {
      section: 'MIGRATE TARGET', context, descriptions: actions,
      notice: plan.missing.length ? plan.missing.length + ' 个项目暂无兼容稳定版，请查看待核对项。' : undefined,
    });
    if (index === null) return null;
    const key = actions[index].key;
    if (key === 'projects') {
      const chosen = await ui.chooseMany('选择要迁移的依赖', available.map(row => row.project.name), {
        section: 'MIGRATE DEPS', context, allowEmpty: true, initiallyChecked: selection.projects,
        descriptions: available.map(({ project, platform, release }) => ({
          detail: '新版  ' + release.fileName, meta: ['原版  ' + project.files[0].fileName, platform + '  ' + release.projectId],
        })),
      });
      if (chosen) selection.projects = chosen;
    } else if (key === 'files') {
      const names = files.map(f => f.destination.split('/').at(-1) + '  ·  ' + sides[f.side]);
      const chosen = await ui.chooseMany('选择要沿用的本地文件', names, {
        section: 'MIGRATE FILES', context, allowEmpty: true, initiallyChecked: selection.files,
        descriptions: files.map(f => ({ detail: kinds[f.kind] + '  ·  ' + f.destination,
          meta: [f.review, '来源  ' + source.path + '/' + f.source, '写入  ' + target.path + '/.pakku/' + f.archivePath] })),
      });
      if (chosen) selection.files = chosen;
    } else if (key === 'review') {
      await ui.choose('以下项目和设置需手动处理', review.map(item => item.label), {
        section: 'MIGRATE REVIEW', context, descriptions: review,
      });
    } else {
      const created = await previewSelection(root, plan, selection, review, ui, ensurePakku, options);
      if (created) return created;
    }
  }
}
