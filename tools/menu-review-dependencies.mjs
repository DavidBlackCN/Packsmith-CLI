import { prepareDependencySelection } from './lib/apply.mjs';
import { field } from './lib/terminal.mjs';
export { reviewDependencyOptions } from './lib/review-dependencies.mjs';

const names = { modrinth: 'Modrinth', curseforge: 'CurseForge' };

function describe({ operation, releases, previous }) {
  const file = releases[operation.platform];
  return {
    detail: field(file.version || file.displayName || file.fileName),
    meta: [
      '实机  ' + field(operation.path),
      ...previous.map(old => '原文件  ' + field(old.fileName ?? old.fileId)),
      ...Object.entries(releases).map(([platform, release]) =>
        names[platform] + '  ' + field(release.projectId) + ' / ' + field(release.versionId ?? release.fileId)),
    ],
  };
}

export async function dependencyPreviewFromMenu(root, target, review, ui, ensurePakku, selected, rows, options = {}) {
  if (!rows.length) return null;
  const labels = rows.map(({ operation, releases }) =>
    (operation.action === 'add' ? '新增  ' : '更新  ') + field(releases[operation.platform].fileName));
  const indices = await ui.chooseMany('选择要从实机采纳的 Mod', labels, {
    section: 'REVIEW DEPS', context: '实例 ' + field(target.id) + ' · 仅列出已核实且兼容的发布文件',
    descriptions: rows.map(describe),
    initiallyChecked: rows.flatMap(({ operation }, i) => selected.has(operation.path) ? [i] : []),
  });
  if (!indices?.length) return null;
  const operations = indices.map(i => rows[i].operation);
  selected.clear();
  for (const op of operations) selected.add(op.path);
  if (!await ensurePakku()) return null;

  const progress = (done, total) => '正在副本中解析依赖  ' + done + ' / ' + total + '  ·  取消后等待当前 Pakku 命令结束';
  const title = progress(0, operations.length);
  if (ui.progress) {
    return ui.progress(title, (signal, report) => prepareDependencySelection(root, target, review, operations, {
      ...options, signal, onProgress: (done, total) => report?.(progress(done, total)),
    }));
  }
  if (ui.status) ui.status('progress', title);
  else ui.write(title);
  return prepareDependencySelection(root, target, review, operations, options);
}
