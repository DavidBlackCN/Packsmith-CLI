import { printDependencyChanges } from './lib/command-output.mjs';
import { listCompatibleReleases } from './lib/dependency-catalog.mjs';
import { applyDirectDependencies, listLockedMods, prepareDirectDependencies } from './lib/direct-dependencies.mjs';
import { field } from './lib/terminal.mjs';

const platformNames = { modrinth: 'Modrinth', curseforge: 'CurseForge' };
const sides = { BOTH: '两端', CLIENT: '客户端', SERVER: '服务端' };

function ruleText(rule) {
  return [rule.key, rule.side && '侧别 ' + rule.side, rule.update_strategy && '更新策略 ' + rule.update_strategy].filter(Boolean).join(' · ');
}

function details(project) {
  return { detail: '锁内侧别  ' + (sides[project.side] ?? project.side), meta: [
    ...project.files.map(f => f.fileName + '  ·  ' + f.platform + '/' + f.fileId),
    ...project.rules.map(rule => 'pakku.json  ' + ruleText(rule)),
    ...Object.entries(project.projects ?? {}).map(([p, id]) => p + '  ' + id + '  ' + (project.slugs[p] ?? '')),
    'Pakku ID  ' + project.pakkuId,
  ] };
}

async function chooseReleases(ui, context, lock, project, options, commit) {
  const platforms = (lock.target === 'multiplatform' ? ['modrinth', 'curseforge'] : [lock.target])
    .filter(p => !project || project.projects?.[p]);
  if (!platforms.length) throw new Error('锁内 Mod 没有此 Target 发行平台的项目 ID');
  do {
    const index = platforms.length === 1 ? 0 : await ui.choose('选择发布平台', platforms.map(p => platformNames[p]),
      { section: 'MOD SOURCE', context });
    if (index === null) return false;
    const platform = platforms[index];
    const source = context + '  ·  ' + platformNames[platform];
    const current = project?.files.find(f => f.platform === platform);
    let input = project ? String(project.projects[platform]) : '';
    do {
      if (!project) {
        input = await ui.ask('输入项目链接、ID 或 slug，多个项目用空格或逗号分隔', {
          section: 'ADD MODS', context: source, initialValue: input,
        });
        if (!input) break;
      }
      const ids = project ? [input] : [...new Set(input.split(/[\s,，]+/u).filter(Boolean))];
      if (!ids.length) continue;
      const catalog = [], operations = [];
      for (let i = 0; i >= 0;) {
        if (!catalog[i]) {
          ui.status('progress', '正在查询 ' + platformNames[platform] + ' 上 ' + field(ids[i]) + ' 的兼容版本…');
          try {
            catalog[i] = await listCompatibleReleases(platform, ids[i], lock, options);
          } catch (error) {
            ui.error(error.message);
            break;
          }
        }
        const { id, name, releases } = catalog[i];
        const available = releases.filter(r => String(r.versionId ?? r.fileId) !== current?.fileId);
        if (!available.length) {
          ui.status('info', field(name) + (current ? ' 没有可选的其他兼容版本。' : ' 没有匹配当前工程的版本。'));
          break;
        }
        const chosen = await ui.choose('选择 ' + name + ' 的版本', available.map(r => r.version ?? r.displayName ?? r.fileName), {
          section: 'MOD RELEASE', context: source, initialIndex: Math.max(0, available.indexOf(operations[i]?.release)),
          steps: operations.slice(0, i).map(({ release }, j) => [catalog[j].name, release.fileName]),
          descriptions: available.map(r => ({ detail: r.fileName, meta: [
            ...(current ? ['当前  ' + current.fileName] : []),
            [r.channel, r.date?.slice(0, 10)].filter(Boolean).join('  '),
            'Minecraft  ' + r.gameVersions.join('、'), '加载器  ' + r.loaders.join('、'),
            '项目 ID  ' + id, '发布 ID  ' + (r.versionId ?? r.fileId),
          ] })),
        });
        if (chosen === null) { i--; continue; }
        operations[i] = { action: project ? 'update' : 'add', platform, release: available[chosen],
          ...(project ? { from: project.pakkuId } : {}) };
        if (i < ids.length - 1) i++;
        else if (await commit(operations)) return true;
      }
    } while (!project);
  } while (platforms.length > 1);
  return false;
}

async function confirmChanges(root, target, ui, context, operations, options) {
  ui.status('progress', '正在工程副本中解析依赖并比较锁文件…');
  let preview;
  try {
    preview = await prepareDirectDependencies(root, target, operations, options);
  } catch (error) {
    if (!operations.every(operation => operation.action === 'remove')) throw error;
    ui.error(error.message);
    return false;
  }
  try {
    printDependencyChanges(preview.changes, ui.write);
    if (!preview.changes.length) { ui.status('info', '锁文件已包含所选发布。'); return false; }
    const direct = preview.changes.filter(c => c.direct).length;
    if (!await ui.confirm('写入这次 Mod 依赖变更？', {
      section: 'CONFIRM MOD CHANGES', context, facts: [
        ['写入文件', target.path + '/pakku-lock.json'], ['直接变更', direct], ['连带变更', preview.changes.length - direct],
        ['完整差异', preview.diffPath], ['新锁 SHA-256', preview.after],
        ...preview.keptRules.map(({ name, removed, rule }) =>
          [name + ' 的配置', ruleText(rule) + (removed ? '（保留供重新添加时使用）' : '（保留）')]),
      ], yesLabel: '是，写入锁文件', noLabel: '否，返回',
    })) return false;
    await applyDirectDependencies(root, target, preview);
    ui.status('ok', 'Mod 依赖已写入 ' + field(target.path) + '/pakku-lock.json。');
    return true;
  } finally {
    await preview.dispose();
  }
}

export async function menuDependencies(root, target, ui, ensurePakku, options = {}) {
  for (;;) {
    const { lock, lockHash, projects } = await listLockedMods(root, target);
    const context = 'Target ' + target.id;
    const actions = ['添加 Mod'];
    const descriptions = [{ detail: '按链接、ID 或 slug 添加，只更新锁文件',
      meta: ['Minecraft  ' + lock.mc_versions.join('、'), '加载器  ' + Object.keys(lock.loaders).join('、'),
        '平台  ' + (platformNames[lock.target] ?? 'Modrinth、CurseForge')] }];
    if (projects.length > 1) {
      actions.push('批量移除');
      descriptions.push({ detail: '勾选要移除的 Mod，预览时核对依赖关系。' });
    }
    const labels = projects.map(p => p.name);
    const entries = projects.map(details);
    const index = await ui.choose('管理 Mod 依赖', [...actions, ...labels], {
      section: 'LOCKED MODS', context: context + '  ·  已锁定 ' + projects.length + ' 个 Mod',
      descriptions: [...descriptions, ...entries], initialIndex: projects.length ? actions.length : 0,
    });
    if (index === null) return;
    async function commit(operations) {
      if (!await ensurePakku()) return false;
      return confirmChanges(root, target, ui, context, operations, { ...options, expectedLockHash: lockHash });
    }
    if (index === 0) {
      await chooseReleases(ui, context, lock, null, options, commit);
    } else if (index < actions.length) {
      let checked = [];
      for (;;) {
        checked = await ui.chooseMany('选择要移除的 Mod', labels, {
          section: 'REMOVE MODS', context, descriptions: entries, initiallyChecked: checked,
        });
        if (!checked?.length || await commit(checked.map(i => ({ action: 'remove', from: projects[i].pakkuId })))) break;
      }
    } else {
      const project = projects[index - actions.length];
      const { meta } = entries[index - actions.length];
      for (;;) {
        const action = await ui.choose(project.name, ['更新指定版本', '移除 Mod'], {
          section: 'MOD', context, descriptions: [
            { detail: '选择其他兼容版本。', meta },
            { detail: '预览移除后的依赖变化。', meta },
          ],
        });
        if (action === null) break;
        const applied = action === 0 ? await chooseReleases(ui, context, lock, project, options, commit) :
          await commit([{ action: 'remove', from: project.pakkuId }]);
        if (applied) break;
      }
    }
  }
}
