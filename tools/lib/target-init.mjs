import fs from 'node:fs/promises';
import { safePath } from './workspace.mjs';

export const targetLoaders = ['fabric', 'forge', 'neoforge', 'quilt'];
const platforms = ['modrinth', 'curseforge', 'multiplatform'];

export function artifactsForPlatform(platform) {
  if (!platforms.includes(platform)) throw new Error('未知的 Pakku 目标平台：' + platform);
  return platform === 'multiplatform' ? ['modrinth', 'curseforge', 'serverpack'] : [platform, 'serverpack'];
}

export function platformForArtifacts(artifacts) {
  if (!Array.isArray(artifacts) || !artifacts.length ||
      artifacts.some(kind => !['modrinth', 'curseforge', 'serverpack'].includes(kind))) {
    throw new Error('请选择有效的构建产物');
  }
  if (!artifacts.includes('curseforge')) return 'modrinth';
  return artifacts.includes('modrinth') ? 'multiplatform' : 'curseforge';
}

export function validateTargetSpec({ name, version, mc, loader, loaderVersion, platform }) {
  // The pack name and version become export filenames. Minecraft and loader
  // versions are manifest values and may use any release naming convention.
  for (const [label, value] of [['整合包名称', name], ['整合包版本', version]]) {
    if (typeof value !== 'string' || !value.trim() || /[\\/:*?"<>|\x00-\x1f]/u.test(value)) {
      throw new Error(label + '为空或含有输出文件名不支持的字符');
    }
  }
  if (typeof mc !== 'string' || !mc.length) throw new Error('请输入 Minecraft 版本');
  if (!targetLoaders.includes(loader)) throw new Error('请选择支持的加载器：' + targetLoaders.join('、'));
  if (typeof loaderVersion !== 'string' || !loaderVersion.length) throw new Error('请输入加载器版本');
  artifactsForPlatform(platform);
}

export async function initializeTarget(directory, spec) {
  validateTargetSpec(spec);
  const configPath = await safePath(directory, 'pakku.json');
  const lockPath = await safePath(directory, 'pakku-lock.json');
  if ((await fs.readdir(directory)).length) throw new Error('新 Pakku 工程需要空目录');

  // Pakku 1.5.0 init writes lockfile v2 and adds a default "config" override.
  // Empty directories disappear from Git, so a blank pack starts with no rules.
  const { name, version, platform, mc, loader, loaderVersion } = spec;
  const config = { name, version, overrides: [] };
  const lock = { target: platform, mc_versions: [mc], loaders: { [loader]: loaderVersion }, lockfile_version: 2 };
  await fs.writeFile(configPath, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  await fs.writeFile(lockPath, JSON.stringify(lock, null, 2) + '\n', { flag: 'wx' });
  return { config, lock };
}
