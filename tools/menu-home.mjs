import { run } from './lib/pakku.mjs';
import { validateMetadata } from './lib/check.mjs';
import { savedSource } from './lib/intake-sources.mjs';
import { readJson, safePath } from './lib/workspace.mjs';
import { renderSelection } from './menu-components.mjs';

export const homeActions = [
  { label: '从实机采集', detail: '扫描实机中的 Mod、配置、脚本和资源', keywords: 'intake scan' },
  { label: '对照与应用', detail: '对照实机与实例，预览并确认要写入的改动', keywords: 'review apply diff 审查' },
  { label: '检查与构建', detail: '检查实例，导出整合包或查看最近的产物', keywords: 'check build' },
  { label: '提交改动', detail: '使用 czg 提交 Git 暂存区的改动', keywords: 'git commit' },
  { label: '管理工程', detail: '新建、导入或迁移实例，管理多实例依赖', keywords: 'target mrpack migrate 切换 登记 默认 停止维护 批量' },
  { label: '管理当前实例', detail: '添加、更新或移除 Mod、资源包和光影', keywords: 'mod add update remove shader resourcepack 依赖' },
];

// Read only the local index, package metadata and the last intake manifest.
// A missing snapshot, a broken one and a genuine zero are different states.
export async function homeState(root, workspace, target) {
  const json = async file => readJson(await safePath(root, file));
  const pending = target ? '读取失败' : '待选择';
  let mods = pending, packs = pending, shaders = pending, game = pending, loader = pending, name = pending;
  let source = '尚未采集', count = source, jars = source, configs = source;
  let hasIntake = false;
  let staged = '未读取';
  if (target) {
    try {
      const [config, lock] = await Promise.all(['pakku.json', 'pakku-lock.json'].map(file => json(target.path + '/' + file)));
      validateMetadata(config, lock);
      const projects = type => (lock.projects ?? []).filter(p => p.type === type).length + ' 个';
      mods = projects('MOD');
      packs = projects('RESOURCE_PACK');
      shaders = projects('SHADER');
      game = lock.mc_versions.join(' / ');
      loader = Object.entries(lock.loaders).map(([key, v]) => key + ' ' + v).join(' / ') || '未声明';
      name = config.name + ' ' + config.version;
    } catch {
      // Check and dependency management can report the precise metadata error.
    }
  }
  try {
    const manifest = await json('.intake/current/manifest.json');
    if (manifest.schema !== 1 || typeof manifest.source !== 'string' || !Array.isArray(manifest.items)) {
      throw new Error('采集清单无效');
    }
    source = manifest.source;
    count = manifest.items.length + ' 个文件';
    jars = manifest.items.filter(i => i.kind === 'mod').length + ' 个文件';
    configs = manifest.items.filter(i => i.kind === 'config').length + ' 份';
    hasIntake = true;
  } catch (error) {
    if (error.code !== 'ENOENT') source = count = jars = configs = '读取失败';
  }
  try {
    const result = await run('git', ['diff', '--cached', '--name-only', '-z', '--'], { cwd: root, capture: true });
    staged = result.code ? '读取失败' : result.stdout.split('\0').filter(Boolean).length + ' 个文件';
  } catch { staged = 'Git 不可用'; }
  const artifacts = target?.artifacts.join(' / ') ?? pending;
  const locked = ['实例 Mod', mods];
  const sourceMods = ['实机 Mod', jars];
  const destination = ['实例目录', target?.path ?? pending];
  let intakeFacts = hasIntake ? [['上次采集', count], sourceMods, ['实机配置', configs], ['实机目录', source]] :
    [['上次采集', count], ['实机目录', '共享或版本隔离'], ['存档数据包', '按需选择'], ['写入位置', '.intake/current/']];
  if (target && hasIntake) {
    try {
      const saved = await savedSource(root, target);
      intakeFacts = saved ?
        [['上次采集', saved.items.length + ' 个文件'], ['存档数据包', saved.world ?? '未采集'], ['实机目录', saved.source]] :
        [['实机目录', '尚未设置'], ['存档数据包', '按需选择'], ['写入位置', '.intake/current/']];
    } catch {
      intakeFacts = [['实机记录', '读取失败']];
    }
  }
  return {
    canSwitch: workspace?.targets.length > 1,
    summary: { game, loader, name },
    facts: [
      intakeFacts,
      hasIntake ? [sourceMods, locked, ['实机配置', configs], ['采集清单', count], ['采集来源', source]] :
        [['采集清单', count], locked, destination, ['下一步', '先从实机采集']],
      [['整合包', name], ['Minecraft', game], ['加载器', loader], ['产物', artifacts]],
      [['已暂存', staged], ['提交范围', '仅暂存区'], ['提交助手', 'czg'], ['推送', '手动']],
      [['已登记', workspace ? workspace.targets.length + ' 个实例' : '读取失败'],
        ['默认实例', workspace?.defaultTarget ?? '未设置'], destination, ['产物', artifacts]],
      [locked, ['资源包', packs], ['光影', shaders], destination],
    ],
  };
}

export function renderHome({ version, workspace, target, facts, canSwitch, summary, ...screen }) {
  return renderSelection({ ...screen, title: '工作区', section: 'HOME', backLabel: '退出',
    home: { version, workspace, target, facts, canSwitch, summary } });
}
