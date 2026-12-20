import { dependencyReviewText, printDependencyChanges } from './lib/command-output.mjs';
import { dependencyKinds as kinds, listCompatibleReleases, searchProjects } from './lib/dependency-catalog.mjs';
import { applyDirectDependencies, listLockedDependencies, prepareDirectDependencies } from './lib/direct-dependencies.mjs';
import { field } from './lib/terminal.mjs';
import { MenuCancelled } from './menu-ui.mjs';
import { checkUpdates } from './lib/dependency-updates.mjs';

const platformNames = { modrinth: 'Modrinth', curseforge: 'CurseForge' };
const sides = { BOTH: '两端', CLIENT: '客户端', SERVER: '服务端' };
const version = file => file.version || file.displayName || file.fileName;

export function ruleText(rule) {
  return [rule.key, rule.side && '侧别 ' + rule.side, rule.update_strategy && '更新策略 ' + rule.update_strategy].filter(Boolean).join(' · ');
}

function details(project) {
  return { detail: '适用端  ' + (sides[project.side] ?? project.side), meta: [
    ...project.files.map(f => f.fileName + '  ·  ' + f.platform + '/' + f.fileId),
    ...(project.updateStrategy ? ['锁内更新策略  ' + project.updateStrategy] : []),
    ...project.rules.map(rule => 'pakku.json  ' + ruleText(rule)),
    ...Object.entries(project.projects ?? {}).map(([p, id]) => p + '  ' + id + '  ' + (project.slugs[p] ?? '')),
    'Pakku ID  ' + project.pakkuId,
  ] };
}

export async function runTask(ui, title, action) {
  try {
    if (ui.progress) return await ui.progress(title, action);
    ui.status('progress', title);
    return await action();
  } catch (error) {
    if (error instanceof MenuCancelled) throw error;
    ui.error(error.message);
    return null;
  }
}

export async function chooseProject(ui, context, matches, input) {
  const labels = matches.map(p => matches.some(other => other.id === p.id && other.type !== p.type)
    ? p.name + '  ·  ' + kinds[p.type] : p.name);
  const index = await ui.choose('选择项目  ·  ' + input, labels, {
    section: 'DEP RESULTS', context, descriptions: matches.map(p => ({
      detail: [p.author || '未知作者', platformNames[p.platform], kinds[p.type]].join('  ·  '),
      meta: ['项目 ID  ' + p.id, p.slug].filter(Boolean),
    })),
  });
  return index === null ? null : matches[index];
}

async function pickVersions(ui, context, lock, platform, inputs, project, options, commit) {
  const current = project?.files.find(f => f.platform === platform);
  const operations = [], pages = inputs.map(input => ({ input }));
  for (let i = 0; i >= 0;) {
    const page = pages[i];
    if (!project && !page.matches) {
      page.matches = await runTask(ui, '正在查找 ' + field(page.input), signal =>
        searchProjects(platform, page.input, { ...options, signal }));
      if (!page.matches) return false;
      if (!page.matches.length) {
        ui.status('info', '未找到项目 ' + field(page.input) + '，请尝试项目链接或 ID。');
        return false;
      }
    }
    const needsChoice = !project && !(page.matches.length === 1 && page.matches[0].exact);
    if (!page.selected) {
      if (project) page.selected = { platform, id: page.input, name: project.name, type: project.type };
      else if (needsChoice) page.selected = await chooseProject(ui, context, page.matches, page.input);
      else page.selected = page.matches[0];
      if (!page.selected) { i--; continue; }
    }
    if (!page.catalog || page.catalog.id !== page.selected.id || page.catalog.type !== page.selected.type) {
      page.catalog = await runTask(ui, '正在查询兼容版本  ·  ' + field(page.selected.name ?? page.input), signal =>
        listCompatibleReleases(platform, page.selected, lock, { ...options, signal }));
      if (!page.catalog) {
        if (!needsChoice) return false;
        page.selected = null;
        continue;
      }
    }
    const { id, name, type, releases } = page.catalog;
    const available = releases.filter(r => String(r.versionId ?? r.fileId) !== current?.fileId);
    let chosen = null;
    if (!available.length) {
      ui.status('info', field(name) + (current ? ' 没有其他兼容版本。' : ' 没有匹配当前实例的版本。'));
    } else {
      chosen = await ui.choose('选择 ' + name + ' 的版本', available.map(version), {
        section: 'DEP RELEASE', context, initialIndex: Math.max(0, available.indexOf(operations[i]?.release)),
        steps: operations.slice(0, i).map(({ release }, j) => [pages[j].catalog.name, release.fileName]),
        descriptions: available.map(r => ({ detail: r.fileName, meta: [
          ...(current ? ['当前  ' + current.fileName] : []),
          [kinds[type], r.channel === 'release' ? '稳定版' : r.channel, r.date?.slice(0, 10)].filter(Boolean).join('  ·  '),
          'Minecraft  ' + r.gameVersions.join('、'),
          ...(['MOD', 'DATA_PACK'].includes(type) ? ['加载器  ' + r.loaders.join('、')] : []),
          '项目 ID  ' + id, '发布 ID  ' + (r.versionId ?? r.fileId),
        ] })),
      });
    }
    if (chosen === null) {
      if (needsChoice) page.selected = null;
      else if (!available.length) return false;
      else i--;
      continue;
    }
    operations[i] = { action: project ? 'update' : 'add', platform, release: available[chosen],
      ...(project ? { from: project.pakkuId } : {}) };
    if (i < inputs.length - 1) i++;
    else if (await commit(operations)) return true;
  }
  return false;
}

async function chooseReleases(ui, context, lock, project, options, commit) {
  const platforms = (lock.target === 'multiplatform' ? ['modrinth', 'curseforge'] : [lock.target])
    .filter(p => !project || project.projects?.[p]);
  if (!platforms.length) throw new Error('锁内项目缺少此实例发行平台的项目 ID');
  do {
    const index = platforms.length === 1 ? 0 : await ui.choose('选择发布平台', platforms.map(p => platformNames[p]),
      { section: 'DEP SOURCE', context });
    if (index === null) return false;
    const platform = platforms[index];
    const source = context + '  ·  ' + platformNames[platform];
    let input = project ? String(project.projects[platform]) : '';
    do {
      if (!project) {
        input = await ui.ask('输入名称、链接、ID 或 slug，多个项目用逗号分隔', {
          section: 'ADD DEPS', context: source, initialValue: input,
        });
        if (!input) break;
      }
      const inputs = [...new Set(input.split(/[,，]/u).map(s => s.trim()).filter(Boolean))];
      if (inputs.length && await pickVersions(ui, source, lock, platform, inputs, project, options, commit)) return true;
    } while (!project);
  } while (platforms.length > 1);
  return false;
}

export async function confirmRuntime(ui, preview) {
  for (const review of preview.reviews) {
    if (review.kind === 'skip-loader') ui.status('info', dependencyReviewText(review));
    else if (!await ui.confirm('按 Fabric 声明接受本次候选版本？', {
      section: 'CONFIRM DEPS', context: preview.target.id, warning: dependencyReviewText(review),
      facts: [['要求方', review.source.modId], ['前置', review.modId],
        ['Modrinth', review.expected.version + ' (' + review.expected.versionId + ')'],
        ['候选锁', review.actual.version + ' (' + review.actual.versionId + ')'],
        ['fabric.mod.json', [review.range].flat().join(' 或 ')]],
      yesLabel: '是，仅本次接受', noLabel: '否，返回',
    })) return false;
  }
  return true;
}

async function confirmChanges(root, target, ui, context, operations, options) {
  const progress = (done, total) => '正在副本中解析依赖  ' + done + ' / ' + total + '  ·  取消后等待当前 Pakku 命令结束';
  let preview;
  try {
    const ready = await runTask(ui, progress(0, operations.length), async (signal, report) => {
      preview = await prepareDirectDependencies(root, target, operations, {
        ...options, signal, onProgress: (done, total) => report?.(progress(done, total)),
      });
      return true;
    });
    if (!ready) return false;
    printDependencyChanges(preview.changes, ui.write);
    if (!preview.changes.length) { ui.status('info', '锁文件已包含所选发布。'); return false; }
    const direct = preview.changes.filter(c => c.direct).length;
    if (!await confirmRuntime(ui, preview)) return false;
    if (!await ui.confirm('写入这次依赖变更？', {
      section: 'CONFIRM DEPS', context, facts: [
        ['写入文件', target.path + '/pakku-lock.json'], ['直接变更', direct], ['连带变更', preview.changes.length - direct],
        ['完整差异', preview.diffPath], ['新锁 SHA-256', preview.after],
        ...preview.keptRules.map(({ name, removed, rule }) =>
          [name + ' 的配置', ruleText(rule) + (removed ? '（保留供重新添加时使用）' : '（保留）')]),
      ], yesLabel: '是，写入锁文件', noLabel: '否，返回',
    })) return false;
    await applyDirectDependencies(root, target, preview, { acceptRuntime: true });
    ui.status('ok', '依赖已写入 ' + field(target.path) + '/pakku-lock.json。');
    return true;
  } finally {
    await preview?.dispose();
  }
}

async function reviewUpdates(ui, context, lock, projects, options, commit) {
  if (!projects.length) return ui.status('info', '当前实例尚未添加依赖。');
  const rows = await runTask(ui, '正在检查更新  0 / ' + projects.length, (signal, report) =>
    checkUpdates(projects, lock, { ...options, signal }, report));
  if (!rows) return;
  const groups = Map.groupBy(rows, row => row.status);
  const statuses = ['可更新', '查询失败', '暂无适配', '待核对', '已固定', '无更新'].filter(s => groups.has(s));
  let checked = [];
  for (;;) {
    const index = await ui.choose('检查更新', statuses.map(s => s + '  ·  ' + groups.get(s).length), {
      section: 'DEP UPDATES', context, descriptions: statuses.map(s => ({
        detail: s === '可更新' ? '勾选要更新的项目，预览全部连带变更。' : '查看项目和原因。',
        meta: groups.get(s).slice(0, 4).map(r => r.project.name),
      })),
    });
    if (index === null) return;
    const status = statuses[index], group = groups.get(status);
    const labels = group.map(row => row.project.name);
    if (status !== '可更新') {
      await ui.choose(status, labels, {
        section: 'DEP REPORT', context,
        descriptions: group.map(({ project, reason }) => ({ detail: reason, meta: details(project).meta })),
      });
      continue;
    }
    const descriptions = group.map(({ project, platform, current, release }) => ({
      detail: version(current) + ' -> ' + version(release),
      meta: [kinds[project.type] + '  ·  ' + platformNames[platform], '当前  ' + current.fileName,
        '新版  ' + release.fileName, '发布于  ' + release.date.slice(0, 10)],
    }));
    for (;;) {
      const chosen = await ui.chooseMany('选择要更新的依赖', labels, {
        section: 'DEP SELECT', context, descriptions, initiallyChecked: checked,
      });
      if (!chosen?.length) break;
      checked = chosen;
      if (await commit(chosen.map(i => {
        const { project, platform, release } = group[i];
        return { action: 'update', from: project.pakkuId, platform, release };
      }))) return;
    }
  }
}

async function manageCategory(ui, context, lock, kind, projects, options, commit) {
  const labels = projects.map(p => p.name), entries = projects.map(details);
  const batch = projects.length > 1;
  const remove = kind === 'Mod' ? '移除 Mod' : '移除' + kind;
  for (;;) {
    const index = await ui.choose(kind + '  ·  ' + projects.length, batch ? ['批量移除', ...labels] : labels, {
      section: 'LOCKED DEPS', context, initialIndex: batch ? 1 : 0,
      descriptions: batch ? [{ detail: '勾选要移除的项目，预览时核对依赖关系。' }, ...entries] : entries,
    });
    if (index === null) return false;
    if (batch && index === 0) {
      let checked = [];
      for (;;) {
        checked = await ui.chooseMany('选择要移除的项目', labels, {
          section: 'REMOVE DEPS', context, descriptions: entries, initiallyChecked: checked,
        });
        if (!checked?.length) break;
        if (await commit(checked.map(i => ({ action: 'remove', from: projects[i].pakkuId })))) return true;
      }
    } else {
      const i = batch ? index - 1 : index;
      const project = projects[i], { meta } = entries[i];
      for (;;) {
        const action = await ui.choose(project.name, ['更新指定版本', remove], {
          section: 'DEP ACTION', context, descriptions: [
            { detail: '选择其他兼容版本。', meta },
            { detail: '预览移除后的依赖变化。', meta },
          ],
        });
        if (action === null) break;
        const applied = action === 0 ? await chooseReleases(ui, context, lock, project, options, commit) :
          await commit([{ action: 'remove', from: project.pakkuId }]);
        if (applied) return true;
      }
    }
  }
}

export async function menuDependencies(root, target, ui, ensurePakku, options = {}) {
  const context = '实例 ' + target.id;
  let category;
  for (;;) {
    const { lock, lockHash, configHash, projects } = await listLockedDependencies(root, target);
    async function commit(operations) {
      if (!await ensurePakku()) return false;
      return confirmChanges(root, target, ui, context, operations,
        { ...options, expectedLockHash: lockHash, expectedConfigHash: configHash });
    }
    const groups = Map.groupBy(projects, p => p.type);
    if (groups.has(category)) {
      if (await manageCategory(ui, context, lock, kinds[category], groups.get(category), options, commit)) continue;
    }
    const index = await ui.choose('管理当前实例', ['添加依赖', '检查更新', ...Object.values(kinds), '配置管理'], {
      section: 'INST DEPS', context: context + '  ·  已锁定 ' + projects.length + ' 个依赖',
      descriptions: [
        { detail: '按名称、链接或 ID 添加 Mod、资源包、光影或数据包',
          meta: ['Minecraft  ' + lock.mc_versions.join('、'), '加载器  ' + Object.keys(lock.loaders).join('、'),
            '平台  ' + (platformNames[lock.target] ?? 'Modrinth、CurseForge')] },
        { detail: '检查兼容的稳定版，跳过已固定的项目。', meta: ['可选择部分或全部更新，确认后写入锁文件。'] },
        ...Object.keys(kinds).map(type => ({
          detail: groups.has(type) ? '已锁定 ' + groups.get(type).length + ' 项，可指定版本或移除。' : '尚未添加，请使用「添加依赖」。',
        })),
        { detail: '核对已托管配置，或从本次实机采集中选择要导入的配置。', keywords: 'config 配置 导入' },
      ],
    });
    if (index === null) return;
    category = index >= 2 ? Object.keys(kinds)[index - 2] : null;
    if (index === 0) await chooseReleases(ui, context, lock, null, options, commit);
    else if (index === 1) await reviewUpdates(ui, context, lock, projects, options, commit);
    else if (!category) {
      const { manageConfigs } = await import('./menu-review.mjs');
      await manageConfigs(root, target, ui, ensurePakku);
    } else if (!groups.has(category)) ui.status('info', '当前实例没有' + kinds[category] + '，请使用「添加依赖」。');
  }
}
