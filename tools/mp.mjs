#!/usr/bin/env node
import pkg from '../package.json' with { type: 'json' };
import { parseArgs } from 'node:util';
import { printBootstrap, printBuild, printCheck, printIntake, printReview, printSelection, printTargets, withStageLog } from './lib/command-output.mjs';
import { bootstrap } from './lib/pakku.mjs';
import { reviewDirectory } from './lib/review-records.mjs';
import { field, multiline, terminal } from './lib/terminal.mjs';
import { loadWorkspace, selectTarget } from './lib/workspace.mjs';

const root = process.cwd();
const help = `Packsmith ${pkg.version}   ·   packsmith <命令> [参数]
  packsmith --version          显示工具版本
  pnpm menu                    打开本地维护菜单
  pnpm bootstrap               安装并校验固定版本的 Pakku
  pnpm targets                 列出已注册的实例
  pnpm intake "<游戏目录>" [--target <id>] [--world <存档目录名>]  离线采集实机候选
  pnpm review [--target <id>] [--offline]  对照当前采集与目标，识别 Mod 来源
  pnpm review --file "<游戏相对路径>" [--target <id>]  查看已对照的候选和正式文件文本
  pnpm preview --feature <功能ID> [--feature <功能ID>] [--target <id>] [--json]  预览所选功能的实际差异
  pnpm apply --prepared <预览编号> [--target <id>] [--json]  写入已批准的差异并构建
  pnpm mp deps compare [--target <id> ...] [--json]  按平台项目 ID 对照实例
  pnpm mp deps search <关键词> [--platform <平台>] [--target <id>] [--json]  搜索项目或查询适配版本
  pnpm mp deps add|update|remove --project <项目> [--target <id> ...] [--json]  预览依赖改动
  pnpm mp deps update --all [--target <id> ...] [--json]  预览全部可更新的依赖
  pnpm mp deps apply --prepared <预览编号> [--target <id>] [--accept-runtime] [--json]  写入单个实例的依赖预览
  pnpm mp migration --from <id> --mc <版本> --loader <名称> --loader-version <版本> [--offline] [--json]  评估迁移
  pnpm check [--target <id>]   检查目标的 Pakku 工程与覆盖资源
  pnpm build [--target <id>]   构建并校验整合包
`;

async function main(args) {
  if (args[0] === '--') args.shift();
  const command = args.shift() ?? 'help';
  if (args[0] === '--') args.shift();
  if (command === '--version' || command === '-v') {
    console.log(pkg.version);
    return;
  }
  if (command === 'menu' && !args.length) {
    const { openMenu } = await import('./menu.mjs');
    return openMenu(root);
  }
  if (command === 'deps') {
    const { runDependencies } = await import('./deps.mjs');
    return runDependencies(root, args);
  }
  if (command === 'migration') {
    const { migrationReport } = await import('./migration.mjs');
    return migrationReport(root, args);
  }
  const hasTarget = ['check', 'build', 'review', 'preview', 'apply'].includes(command);
  const isIntake = command === 'intake';
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: isIntake,
    options: {
      help: { type: 'boolean', short: 'h' },
      ...(isIntake ? { world: { type: 'string' } } : {}),
      ...(command === 'review' ? { offline: { type: 'boolean' }, file: { type: 'string' } } : {}),
      ...(command === 'preview' ? { feature: { type: 'string', multiple: true } } : {}),
      ...(command === 'apply' ? { prepared: { type: 'string' } } : {}),
      ...(['preview', 'apply'].includes(command) ? { json: { type: 'boolean' } } : {}),
      ...(hasTarget || isIntake ? { target: { type: 'string' } } : {})
    }
  });
  if (values.help || ['help', '--help', '-h'].includes(command)) {
    process.stdout.write(help);
    return;
  }
  if (command === 'bootstrap') {
    console.log(terminal().muted('正在核验 Pakku，缺少本地缓存时会下载。'));
    printBootstrap(await bootstrap(root));
    return;
  }
  if (isIntake) {
    if (positionals.length !== 1 || !positionals[0]) throw new Error('用法：pnpm intake "<游戏目录>" [--target <id>] [--world <存档目录名>]');
    const { runIntake } = await import('./lib/intake.mjs');
    let workspace;
    try {
      workspace = await loadWorkspace(root);
    } catch (error) {
      if (values.target !== undefined) throw error;
      if (error.code !== 'ENOENT') console.log(terminal().warn('将仅采集实机。' + field(error.message)));
    }
    const target = workspace && (values.target !== undefined || workspace.defaultTarget || workspace.targets.length === 1)
      ? selectTarget(workspace, values.target) : undefined;
    console.log(terminal().warn('采集成功后会替换 .intake/current/ 中的上次清单及各实例的审查和提案。'));
    printIntake(await runIntake(root, positionals[0], { world: values.world, target }));
    return;
  }
  if (!hasTarget && command !== 'targets') {
    throw new Error(`未知命令 ${field(command)}。运行 pnpm mp help 查看用法。`);
  }
  const selection = command === 'preview' || command === 'apply' ? await import('./lib/apply.mjs') : null;
  if (command === 'preview') selection.requireFeatureIds(values.feature);
  const workspace = await loadWorkspace(root);
  if (command === 'targets') {
    printTargets(workspace);
    return;
  }
  const target = selectTarget(workspace, values.target);
  if (selection) {
    const preparing = command === 'preview';
    if (!values.json && preparing && values.feature?.length) console.log(terminal().muted('正在 ' + field(target.id) + ' 的临时副本中准备预览。'));
    if (!values.json && !preparing && values.prepared) {
      console.log(terminal().muted('正在处理实例 ' + field(target.id) + ' 的已批准预览 ' + field(values.prepared)));
    }
    const apply = onStage => selection.applyPrepared(root, target, values.prepared, onStage);
    const result = preparing ? await selection.prepareSelection(root, target, values.feature) :
      values.json ? await apply() : await withStageLog(apply);
    if (values.json) {
      console.log(JSON.stringify(preparing ? result : { id: values.prepared, ...result }, null, 2));
      return;
    }
    printSelection(target, result, preparing, console.log, preparing ? result.id : values.prepared);
    return;
  }
  if (command === 'review') {
    if (values.file !== undefined) {
      const { readReviewText } = await import('./lib/review-text.mjs');
      console.log(JSON.stringify(await readReviewText(root, target, values.file), null, 2));
      return;
    }
    const { reviewIntake } = await import('./lib/review.mjs');
    console.log(terminal().muted('正在对照当前采集与实例 ' + field(target.id) + '。'));
    const review = await reviewIntake(root, target, { offline: values.offline });
    printReview(target, review);
    console.log('按功能选择时，可请 AI 助手起草或自己编写 ' + reviewDirectory(target) + '/proposal.json。');
    return;
  }
  if (command === 'check') {
    const { checkTarget } = await import('./lib/check.mjs');
    printCheck(target, await withStageLog(onStage => checkTarget(root, target, { onStage })));
    return;
  }
  const { build } = await import('./lib/build.mjs');
  console.log(terminal().muted('正在构建实例 ' + field(target.id) + '。'));
  printBuild(target, await withStageLog(onStage => build(root, target, { onStage })));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(terminal(process.stderr).fail(multiline(error.message)));
  process.exitCode = error.exitCode || 1;
}
