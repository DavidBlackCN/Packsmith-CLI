// A selected save can itself be named "world.old". Only classify its game files.
export function isBackupPath(name) {
  return /\.(?:old|bak|backup)(?:\/|$)/i.test(name.replace(/^saves\/[^/]+\//, ''));
}

export function personalConfigHint(name) {
  if (/(?:^|\/)user(?:name)?[-_]?cache\.json$/i.test(name)) return '可能包含玩家名称或 ID，请核对后再分发。';
  if (/(?:^|\/)sodium-fingerprint\.json$/i.test(name)) return '可能包含本机指纹，请先确认是否需要分发。';
  if (/(?:^|\/)player-volumes\.properties$/i.test(name)) return '可能包含针对个别玩家的音量设置。';
  if (/^(?:config|defaultconfigs)\/minihud\/.+\.json$/i.test(name)) return '可能包含服务器地址或特定世界的设置。';
}

export function missingConfigs(info, target, items) {
  const seen = new Set(items.filter(item => item.kind === 'config').map(item => item.path.toLowerCase()));
  const missing = new Map();
  for (const { destination, source, side } of info.mapping) {
    if (!/^(?:config|defaultconfigs)\//i.test(destination) || isBackupPath(destination)) continue;
    const key = destination.toLowerCase();
    if (seen.has(key)) continue;
    if (!missing.has(key)) missing.set(key, { path: destination, mappings: [] });
    missing.get(key).mappings.push({ projectPath: target.path + '/' + source, side });
  }
  return [...missing.values()];
}

export function configInventory(manifest, review) {
  const diff = manifest.previousComparison;
  const changes = new Set(diff?.status === 'compared' ? [...diff.added, ...diff.changed] : []);
  const managed = [], unmanaged = [], recent = [];
  for (const item of review?.items ?? []) {
    if (item.kind !== 'config' || isBackupPath(item.path)) continue;
    // A directory rule suggests a destination even when no file has been adopted.
    if (item.comparison.mappings.length) managed.push(item);
    else {
      unmanaged.push(item);
      if (changes.has(item.path)) recent.push(item);
    }
  }
  return { managed, unmanaged, recent, missing: review?.missingConfigs ?? [] };
}
