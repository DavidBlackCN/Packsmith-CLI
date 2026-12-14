import { validReleaseFile } from './dependency-catalog.mjs';

const platforms = ['modrinth', 'curseforge'];

function exactRelease(match, platform) {
  const release = match?.release;
  if (match?.status !== 'exact' || match.compatibility?.minecraft !== 'matches' ||
      match.compatibility?.loader !== 'matches' || !validReleaseFile(platform, release) ||
      (release.projectType ?? 'MOD') !== 'MOD') return false;
  const modrinth = platform === 'modrinth';
  const pattern = modrinth ? /^[a-zA-Z0-9]+$/ : /^[1-9]\d*$/;
  return pattern.test(release.projectId ?? '') && pattern.test((modrinth ? release.versionId : release.fileId) ?? '');
}

function option(item, sources) {
  const { status, mappings, lockMatches } = item.comparison;
  if (mappings.length || !['unmapped', 'possible-replacement'].includes(status)) return;
  const releases = {};
  for (const platform of sources) {
    const match = item.platforms?.[platform];
    if (!exactRelease(match, platform)) return;
    releases[platform] = match.release;
  }
  if (sources.length === 2) {
    const { modrinth, curseforge } = releases;
    if (modrinth.size !== curseforge.size || modrinth.hashes.sha1 !== curseforge.hashes.sha1) return;
  }

  const platform = sources[0];
  const operation = { type: 'dependency', action: 'add', platform, path: item.path };
  if (status === 'unmapped') {
    if (lockMatches.length) return;
  } else {
    // A project-ID match on the other platform alone would require a deliberate replacement.
    const from = lockMatches[0]?.pakkuId;
    if (!from || lockMatches.length !== sources.length) return;
    for (const source of sources) {
      const old = lockMatches.find(file => file.platform === source);
      if (old?.matchedBy !== 'project-id' || old.matchedPlatform !== source || old.pakkuId !== from ||
          old.matchedProjectId !== String(releases[source].projectId) || old.sameReleaseId !== false ||
          old.lockedPlatforms?.some(p => !sources.includes(p))) return;
    }
    operation.action = 'update';
    operation.from = from;
  }
  return { operation, releases, previous: lockMatches };
}

export function reviewDependencyOptions(review, target) {
  if (review.offline || review.target.id !== target.id || review.target.path !== target.path) return [];
  const sources = platforms.filter(p => review.target.platform === p || review.target.platform === 'multiplatform');
  if (!sources.length || target.artifacts.some(p => p !== 'serverpack' && !sources.includes(p))) return [];

  const conflicts = new Set(review.conflicts.flatMap(group => group.files.map(file => file.sha256)));
  const byHash = new Map(), seen = new Set(), ambiguous = new Set();
  for (const item of review.items) {
    if (item.kind !== 'mod' || item.enabled !== true || !/^mods\/.+\.jar$/i.test(item.path) ||
        conflicts.has(item.sha256) || byHash.has(item.sha256)) continue;
    const row = option(item, sources);
    if (!row) continue;
    byHash.set(item.sha256, row);
    for (const platform of sources) {
      const key = platform + ':' + row.releases[platform].projectId;
      if (seen.has(key)) ambiguous.add(key);
      seen.add(key);
    }
  }
  // Renamed copies represent one choice. Distinct builds of the same project need a manual decision.
  return [...byHash.values()].filter(row => sources.every(p => !ambiguous.has(p + ':' + row.releases[p].projectId)));
}
