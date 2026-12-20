import { parseArgs } from 'node:util';
import { assessMigration } from './lib/target-migration.mjs';
import { field, terminal } from './lib/terminal.mjs';
import { loadWorkspace, selectTarget } from './lib/workspace.mjs';

const help = 'pnpm mp migration --from <实例 ID> --mc <版本> --loader <名称> --loader-version <版本> [--offline] [--json]';
const sides = { common: '公共', client: '客户端', server: '服务端' };
const kinds = { jar: '自有 JAR', resourcepack: '材质包', shaderpack: '光影', datapack: '本地数据包', script: '脚本', config: '配置', resource: '资源' };

function printMigration(report) {
  const { source, spec, available, missing, manual, files, settings, unmapped } = report;
  const style = terminal();
  console.log(style.heading('PACKSMITH / MIGRATION'));
  console.log(field(source.id) + '  ·  ' + source.mcVersions.map(field).join(' / ') +
    ' → ' + field(spec.mc) + '  ·  ' + field(spec.loader) + ' ' + field(spec.loaderVersion));
  if (report.offline) console.log(style.info('离线评估，未查询平台发布文件。'));
  console.log('兼容稳定版 ' + available.length + '  ·  暂无适配 ' + missing.length + '  ·  待核对 ' + manual.length);
  for (const { project, release } of available) console.log('  ' + field(project.name) + '  →  ' + field(release.fileName));
  for (const { project, reason, missing: unavailable } of [...missing, ...manual]) {
    console.log(style.warn((unavailable ? '暂无适配  ' : '待核对  ') + field(project.name) + '  ·  ' + field(reason)));
  }
  for (const [kind, group] of Map.groupBy(files, file => file.kind)) {
    console.log(style.heading(kinds[kind] + '  ' + group.length + '  ·  ' + group[0].review));
    for (const file of group) {
      console.log('  ' + sides[file.side] + '  ' + field(file.gamePath));
      console.log('    来源  ' + field(file.source) + '  →  ' + field(file.destination));
    }
  }
  for (const key of settings) console.log('待核对的原工程设置  ' + field(key));
  for (const name of unmapped) console.log('原实例未分发  ' + field(name));
  console.log('评估完成。需要创建实例时，在管理工程中选择「从旧实例创建新版」。');
}

export async function migrationReport(root, args) {
  const { values } = parseArgs({ args, options: {
    from: { type: 'string' }, mc: { type: 'string' }, loader: { type: 'string' }, 'loader-version': { type: 'string' },
    offline: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return console.log(help);
  if (!['mc', 'loader', 'loader-version'].every(key => values[key]?.trim())) throw new Error('用法：' + help);
  const source = selectTarget(await loadWorkspace(root), values.from);
  const report = await assessMigration(root, source, {
    mc: values.mc, loader: values.loader, loaderVersion: values['loader-version'],
  }, { offline: values.offline });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else printMigration(report);
  if (report.manual.some(row => row.queryFailed)) process.exitCode = 1;
}
