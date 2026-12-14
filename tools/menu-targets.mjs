import path from 'node:path';
import { artifactsForPlatform, initializeTarget, platformForArtifacts, targetLoaders } from './lib/target-init.mjs';
import { createTarget, discoverTargets, registerTarget, removeTarget } from './lib/target-management.mjs';
import { field } from './lib/terminal.mjs';
import { isTargetId, loadWorkspace, selectTarget } from './lib/workspace.mjs';

const artifactNames = { modrinth: 'Modrinth (.mrpack)', curseforge: 'CurseForge (.zip)', serverpack: '服务器包 (.zip)' };
const loaderNames = { fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt' };

export async function pickTarget(root, workspace, current, ui, title = '选择 Target') {
  const labels = workspace.targets.map(target => target.id + (target.id === current?.id ? '（当前）' :
    target.id === workspace.defaultTarget ? '（默认）' : ''));
  const descriptions = workspace.targets.map(target => ({ detail: target.path,
    meta: ['产物  ' + target.artifacts.map(kind => artifactNames[kind]).join('、')] }));
  const initialIndex = Math.max(0, workspace.targets.findIndex(t => t.id === (current?.id ?? workspace.defaultTarget)));
  const index = await ui.choose(title, labels, { section: 'SELECT TARGET', context: path.basename(root), descriptions, initialIndex });
  return index === null ? null : workspace.targets[index];
}

async function askId(ui, workspace, context, steps = [], initialValue = '') {
  for (;;) {
    const id = await ui.ask('Target ID', { section: 'TARGET ID', context, steps, initialValue });
    if (!id) return null;
    if (!isTargetId(id)) ui.error('Target ID 需以小写字母或数字开头，可用小写字母、数字、点和连字符。');
    else if (workspace.targets.some(target => target.id === id)) ui.error('Target ID 已登记：' + id);
    else return id;
    initialValue = id;
  }
}

async function chooseArtifacts(ui, platform, context, steps, previous) {
  const options = artifactsForPlatform(platform);
  const defaultClient = options.includes('modrinth') ? 'modrinth' : 'curseforge';
  const selected = await ui.chooseMany('构建哪些产物？', options.map(kind => artifactNames[kind]), {
    section: 'TARGET ARTIFACTS', context, steps,
    initiallyChecked: (previous ?? [defaultClient, 'serverpack']).map(kind => options.indexOf(kind)),
  });
  return selected?.length ? selected.map(index => options[index]) : null;
}

function artifactFact(artifacts) {
  return ['构建产物', artifacts.map(kind => artifactNames[kind]).join('、')];
}

async function newTarget(root, workspace, ui) {
  let id, mc, loader, loaderVersion, artifacts;
  for (let step = 0; step >= 0;) {
    const directory = 'packs/' + id;
    const history = [['工程', id], ['Minecraft', mc], ['加载器', loaderNames[loader]], ['版本', loaderVersion]];
    const question = { section: 'NEW TARGET', context: directory, steps: history.slice(0, step) };
    if (step === 0) {
      const value = await askId(ui, workspace, '工程将创建在 packs/<ID>/', [], id);
      if (!value) return null;
      id = value;
    } else if (step === 1 || step === 3) {
      const minecraft = step === 1;
      const version = await ui.ask((minecraft ? 'Minecraft' : loaderNames[loader]) + ' 版本', {
        ...question, preserveWhitespace: true, initialValue: (minecraft ? mc : loaderVersion) ?? '',
      });
      if (!version.trim()) { step--; continue; }
      if (minecraft) mc = version;
      else loaderVersion = version;
    } else if (step === 2) {
      const index = await ui.choose('选择 Mod Loader', targetLoaders.map(key => loaderNames[key]),
        { ...question, initialIndex: Math.max(0, targetLoaders.indexOf(loader)) });
      if (index === null) { step--; continue; }
      if (loader !== targetLoaders[index]) loaderVersion = undefined;
      loader = targetLoaders[index];
    } else if (step === 4) {
      const selection = await chooseArtifacts(ui, 'multiplatform', directory, history, artifacts);
      if (!selection) { step--; continue; }
      artifacts = selection;
    } else {
      const spec = { name: id, version: '0.1.0', mc, loader, loaderVersion, platform: platformForArtifacts(artifacts) };
      if (!await ui.confirm('新建工程并登记到工作区？', {
        section: 'CREATE TARGET', facts: [['Target ID', id], ['新建目录', directory], ['整合包名称', spec.name],
          ['整合包版本', spec.version], ['Minecraft', mc], [loaderNames[loader], loaderVersion],
          ['Pakku 平台', spec.platform], artifactFact(artifacts)],
        yesLabel: '是，新建并登记', noLabel: '否，返回',
      })) { step--; continue; }
      const updated = await createTarget(root, { id, path: directory, artifacts }, dir => initializeTarget(dir, spec));
      ui.status('ok', '已创建 ' + directory + '，当前 Target 为 ' + id + '。');
      return selectTarget(updated, id);
    }
    step++;
  }
}

async function addTarget(root, workspace, ui) {
  const projects = await discoverTargets(root);
  if (!projects.length) {
    ui.status('info', 'packs/ 下没有可登记的工程。已有 Pakku 工程需同时包含 pakku.json 和 pakku-lock.json。');
    return null;
  }
  const descriptions = projects.map(project => ({ detail: project.name + ' ' + project.version, meta: [
    'Minecraft  ' + project.mcVersions.join('、'),
    ...Object.entries(project.loaders).map(([loader, version]) => (loaderNames[loader] ?? loader) + '  ' + version),
    '平台  ' + project.platform,
  ] }));
  for (;;) {
    const index = await ui.choose('选择已有 Pakku 工程', projects.map(project => project.path),
      { section: 'REGISTER TARGET', context: 'packs/', descriptions });
    if (index === null) return null;
    const project = projects[index];
    const name = path.posix.basename(project.path);
    const ask = !isTargetId(name) || workspace.targets.some(target => target.id === name);
    let id = ask ? '' : name, artifacts;
    do {
      if (ask) {
        id = await askId(ui, workspace, '目录名不可用，请填写另一个 ID。', [['目录', project.path]], id);
        if (!id) break;
      }
      for (;;) {
        const selected = await chooseArtifacts(ui, project.platform, project.path, [['工程', id]], artifacts);
        if (!selected) break;
        artifacts = selected;
        if (!await ui.confirm('将已有工程登记到工作区？', { section: 'REGISTER TARGET',
          facts: [['Target ID', id], ['工程目录', project.path], ['整合包', descriptions[index].detail],
            ['Minecraft', project.mcVersions.join('、')], ...Object.entries(project.loaders).map(([loader, version]) =>
              [loaderNames[loader] ?? loader, version]), ['Pakku 平台', project.platform], artifactFact(artifacts)],
          yesLabel: '是，登记', noLabel: '否，返回',
        })) continue;
        const updated = await registerTarget(root, { id, path: project.path, artifacts });
        ui.status('ok', '已登记 ' + project.path + '，当前 Target 为 ' + id + '。');
        return selectTarget(updated, id);
      }
    } while (ask);
  }
}

async function fromMrpack(root, workspace, ui, ensurePakku) {
  const { inspectMrpack, importMrpack } = await import('./lib/import-mrpack.mjs');
  let input = '';
  for (;;) {
    input = await ui.ask('本地 .mrpack 文件', { section: 'IMPORT MRPACK', context: '选择要导入的 Modrinth 整合包', initialValue: input });
    if (!input) return null;
    let pack;
    try {
      pack = await inspectMrpack(path.resolve(root, input.replace(/^"(.*)"$/u, '$1')));
    } catch (error) {
      ui.error(error.message);
      continue;
    }
    const steps = [['来源', path.basename(pack.file)], ['整合包', pack.spec.name + ' · ' + pack.spec.version],
      ['Minecraft', pack.spec.mc], [loaderNames[pack.spec.loader], pack.spec.loaderVersion]];
    let id = '', artifacts;
    for (;;) {
      const value = await askId(ui, workspace, '将导入到 packs/<ID>/', steps, id);
      if (!value) break;
      id = value;
      for (;;) {
        const selected = await chooseArtifacts(ui, 'modrinth', pack.spec.name, [...steps, ['工程', id]], artifacts);
        if (!selected) break;
        artifacts = selected;
        if (ensurePakku && !await ensurePakku()) continue;
        const target = { id, path: 'packs/' + id, artifacts };
        ui.status('progress', '正在临时工程中核对依赖并重新导出 MRPACK…');
        const updated = await importMrpack(root, target, pack, async ({ releases, changedDownloads }) => {
          for (const entry of releases) ui.write(field(entry.path) + '  ' + field(entry.projectId) + ' / ' + field(entry.versionId));
          if (changedDownloads.length) ui.status('info', '以下文件将使用 Pakku 导出的下载地址，文件哈希一致：' + changedDownloads.join('、'));
          return ui.confirm('将已验证的 MRPACK 转换结果登记为新 Target？', { section: 'IMPORT MRPACK',
            facts: [['来源文件', pack.file], ['原包 SHA-256', pack.sha256], ['Target ID', id], ['新建目录', target.path],
              ['整合包', pack.spec.name + ' ' + pack.spec.version], ['Minecraft', pack.spec.mc],
              [loaderNames[pack.spec.loader], pack.spec.loaderVersion], ['已验证下载', releases.length + ' 个'],
              ['覆盖文件', pack.overrides.length + ' 个'], artifactFact(artifacts)],
            yesLabel: '是，导入并登记', noLabel: '否，返回',
          });
        });
        if (!updated) continue;
        ui.status('ok', '已导入 ' + target.path + '，当前 Target 为 ' + id + '。');
        return selectTarget(updated, id);
      }
    }
  }
}

async function removeRegistration(root, workspace, current, ui) {
  if (workspace.targets.length === 1) {
    ui.status('info', '工作区至少需要一个 Target。请先新建或登记另一个工程。');
    return null;
  }
  for (;;) {
    const target = await pickTarget(root, workspace, current, ui, '选择要移除登记的 Target');
    if (!target) return null;
    const warning = target.id === workspace.defaultTarget ? '这也会清除 workspace.json 的 defaultTarget。' : undefined;
    if (!await ui.confirm('从工作区移除这个 Target？', { section: 'REMOVE TARGET', warning,
      facts: [['移除登记', target.id], ['保留目录', target.path]], yesLabel: '是，移除登记', noLabel: '否，返回',
    })) continue;
    const updated = await removeTarget(root, target.id);
    ui.status('ok', '已移除 ' + target.id + ' 的登记，工程仍在 ' + target.path + '。');
    return updated.targets.find(item => item.id === current?.id) ??
      (updated.defaultTarget || updated.targets.length === 1 ? selectTarget(updated) : undefined);
  }
}

export async function manageTargets(root, current, ui, ensurePakku) {
  const workspace = await loadWorkspace(root);
  current = workspace.targets.find(target => target.id === current?.id);
  for (;;) {
    const action = await ui.choose('管理 Target', ['切换当前 Target', '从零新建 Target', '登记已有工程', '从工作区移除 Target', '从本地 MRPACK 导入'], {
      section: 'MANAGE TARGETS', context: current?.id ?? path.basename(root),
      descriptions: ['只切换本次会话的 Target。', '创建一个新的 Pakku 工程并写入 workspace.json。',
        '登记 packs/ 下已有的 Pakku 工程。', '移除登记并保留工程目录。', '按原包的依赖版本、侧别和覆盖文件转换为新工程。'],
    });
    if (action === null) return current;
    let result;
    if (action === 0) result = await pickTarget(root, workspace, current, ui);
    if (action === 1) result = await newTarget(root, workspace, ui);
    if (action === 2) result = await addTarget(root, workspace, ui);
    if (action === 3) result = await removeRegistration(root, workspace, current, ui);
    if (action === 4) result = await fromMrpack(root, workspace, ui, ensurePakku);
    if (result !== null) return result;
  }
}
