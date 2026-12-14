import { run } from './lib/pakku.mjs';
import { validateMetadata } from './lib/check.mjs';
import { readJson, safePath } from './lib/workspace.mjs';
import { renderSelection } from './menu-components.mjs';

export const homeActions = [
  { label: '从实例采集', detail: '扫描 Mod、配置、脚本和资源', keywords: 'intake scan' },
  { label: '审查与应用', detail: '对照候选，按功能或配置预览差异', keywords: 'review apply diff' },
  { label: '检查与构建', detail: '检查工程，导出整合包或查看最近产物', keywords: 'check build' },
  { label: '提交已暂存的改动', detail: '使用 czg 提交 Git 暂存区的改动', keywords: 'git commit' },
  { label: '管理 Target', detail: '切换、新建、登记或导入工程', keywords: 'target mrpack' },
  { label: '管理 Mod 依赖', detail: '查看、添加、更新或移除指定 Mod', keywords: 'mod add update remove' },
];

// Read only the local index, package metadata and the last intake manifest.
// A missing snapshot, a broken one and a genuine zero are different states.
export async function homeState(root, workspace, target) {
  const json = async file => readJson(await safePath(root, file));
  const pending = target ? '读取失败' : '待选工程';
  let mods = pending, game = pending, loader = pending, name = pending;
  let source = '尚未采集', count = source, jars = source, configs = source;
  let hasIntake = false;
  let staged = '未读取';
  if (target) {
    try {
      const [config, lock] = await Promise.all(['pakku.json', 'pakku-lock.json'].map(file => json(target.path + '/' + file)));
      validateMetadata(config, lock);
      mods = (lock.projects ?? []).filter(p => p.type === 'MOD').length + ' 个';
      game = lock.mc_versions.join(' / ');
      loader = Object.entries(lock.loaders).map(([key, v]) => key + ' ' + v).join(' / ') || '未声明';
      name = config.name + ' ' + config.version;
    } catch {
      // Keep unrelated workflows available. Check and Mod management report the exact error.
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
  const locked = ['工程已锁定', mods];
  const instance = ['实例 Mod', jars];
  const destination = ['工程目录', target?.path ?? pending];
  return {
    canSwitch: workspace?.targets.length > 1,
    facts: [
      hasIntake ? [['上次采集', count], instance, ['配置', configs], ['游戏目录', source]] :
        [['上次采集', count], ['游戏目录', '共享或版本隔离'], ['存档数据包', '按需选择'], ['写入位置', '.intake/current/']],
      hasIntake ? [instance, locked, ['实例配置', configs], ['采集清单', count]] :
        [['采集清单', count], locked, destination, ['下一步', '先从实例采集']],
      [['整合包', name], ['Minecraft', game], ['加载器', loader], ['产物', artifacts]],
      [['已暂存', staged], ['提交范围', '仅暂存区'], ['提交助手', 'czg'], ['推送', '手动']],
      [['已登记', workspace ? workspace.targets.length + ' 个工程' : '读取失败'],
        ['默认工程', workspace?.defaultTarget ?? '未设置'], destination, ['产物', artifacts]],
      [instance, locked, ['Minecraft', game], ['加载器', loader]],
    ],
  };
}

export function renderHome({ version, workspace, target, facts, canSwitch, ...screen }) {
  return renderSelection({ ...screen, title: '工作区', section: 'HOME', backLabel: '退出',
    home: { version, workspace, target, facts, canSwitch } });
}
