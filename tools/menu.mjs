import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { bootstrap, requireSuccess, run, tool, verifiedTool } from './lib/pakku.mjs';
import { printBootstrap, printIntake } from './lib/command-output.mjs';
import { loadWorkspace, readJson, selectTarget } from './lib/workspace.mjs';
import { isCI, multiline, terminal } from './lib/terminal.mjs';
import { homeActions, homeState } from './menu-home.mjs';
import { createMenuUi, MenuCancelled, switchTarget } from './menu-ui.mjs';

async function collect(root, ui) {
  let directory;
  for (;;) {
    directory = (await ui.ask('游戏目录', { section: 'INTAKE', initialValue: directory,
      context: '选择直接包含 mods、config 或 kubejs 的目录。采集成功后替换上次清单。' })).replace(/^"(.*)"$/u, '$1');
    if (!directory) return;
    const steps = [['游戏目录', directory]];
    let world;
    for (;;) {
      const includeWorld = await ui.confirm('同时采集指定存档中的数据包？', { section: 'INTAKE', steps,
        noLabel: '否，只采集游戏目录', yesLabel: '是，指定存档' });
      if (includeWorld === null) break;
      if (includeWorld) {
        world = await ui.ask('存档目录名', { section: 'INTAKE', steps, context: '输入该实例 saves 下的文件夹名' });
        if (!world) continue;
      }
      const { intakeKinds, runIntake } = await import('./lib/intake.mjs');
      ui.status('progress', '正在采集实例…');
      printIntake(await runIntake(root, path.resolve(root, directory), { world: world || undefined }), intakeKinds, ui.write);
      return;
    }
  }
}

async function ensurePakku(root, ui) {
  const spec = await tool(root);
  try {
    await fs.access(spec.jar);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!await ui.confirm(`下载并校验 Pakku ${spec.version}？`, { section: 'BOOTSTRAP', facts: [['缓存', spec.jar]] })) return false;
    ui.status('progress', `正在下载并校验 Pakku ${spec.version}…`);
    printBootstrap(await bootstrap(root), ui.write);
    return true;
  }
  await verifiedTool(root);
  return true;
}

async function commitStaged(root, ui) {
  const diff = requireSuccess(await run('git', ['-c', 'core.quotePath=false', 'diff', '--cached', '--stat', '--'],
    { cwd: root, capture: true }));
  if (!diff.stdout.trim()) {
    ui.status('info', '暂存区为空。请先在编辑器中暂存，或用 git add 选择要提交的改动。');
    return;
  }
  ui.status('info', '提交助手将处理以下暂存改动');
  ui.write(multiline(diff.stdout.trimEnd()));
  const packageFile = createRequire(path.join(root, 'package.json')).resolve('czg/package.json');
  const { bin } = await readJson(packageFile);
  const entry = path.resolve(path.dirname(packageFile), bin.czg);
  // czg bundles two renderers. One checks TERM, the other checks NO_COLOR and
  // treats even FORCE_COLOR=0 as an explicit request to turn colors on.
  let env = process.env;
  if (env.NO_COLOR !== undefined || env.TERM === 'dumb') {
    env = { ...env, NO_COLOR: '1', TERM: 'dumb' };
    delete env.FORCE_COLOR;
  }
  await ui.suspend(async () => requireSuccess(await run(process.execPath, [entry], { cwd: root, env })));
  ui.status('info', '已从提交助手返回。');
}

export async function runMenu(root, ui) {
  let current;
  // Intake and Git are still available when the Target configuration needs repair.
  const reportError = ui.error ?? ui.write;
  async function chooseTarget(workspace) {
    current = workspace.targets.find(target => target.id === current?.id);
    const preferred = current?.id ?? workspace.defaultTarget;
    if (workspace.targets.length === 1 || preferred) {
      current = selectTarget(workspace, preferred);
      return current;
    }
    const { pickTarget } = await import('./menu-targets.mjs');
    current = await pickTarget(root, workspace, current, ui);
    ui.setTarget?.(current?.id);
    return current;
  }

  for (;;) {
    let workspace;
    try {
      workspace = await loadWorkspace(root);
      current = workspace.targets.find(item => item.id === current?.id);
      if (!current && (workspace.targets.length === 1 || workspace.defaultTarget)) current = selectTarget(workspace);
    } catch (error) {
      current = undefined;
      reportError(error.message);
    }
    ui.setTarget?.(current?.id);
    const labels = homeActions.map(action => action.label);
    const choice = await ui.choose('Packsmith', labels, {
      backLabel: '退出', descriptions: homeActions,
      home: { workspace: path.basename(root), version: pkg.version, target: current?.id ?? '待选择',
        ...await homeState(root,workspace,current) },
    });
    if (choice === null) return;
    try {
      if (choice === switchTarget) {
        const { pickTarget } = await import('./menu-targets.mjs');
        current = await pickTarget(root, workspace, current, ui) ?? current;
      } else if (choice === 0) {
        await collect(root, ui);
      } else if (choice === 3) {
        await commitStaged(root, ui);
      } else if (choice === 4) {
        const { manageTargets } = await import('./menu-targets.mjs');
        current = await manageTargets(root, current, ui, () => ensurePakku(root, ui));
      } else {
        const workspace = await loadWorkspace(root);
        current = workspace.targets.find(target => target.id === current?.id);
        const prepareTool = () => ensurePakku(root, ui);
        if (choice === 2) {
          const { buildsFromMenu } = await import('./menu-builds.mjs');
          await buildsFromMenu(root, workspace, current, () => chooseTarget(workspace), ui, prepareTool);
          continue;
        }
        const target = await chooseTarget(workspace);
        if (!target) continue;
        if (choice === 1) {
          const { reviewFromMenu } = await import('./menu-review.mjs');
          await reviewFromMenu(root, target, ui, prepareTool);
        } else if (choice === 5) {
          const { menuDependencies } = await import('./menu-dependencies.mjs');
          await menuDependencies(root, target, ui, prepareTool);
        }
      }
    } catch (error) {
      if (error instanceof MenuCancelled) throw error;
      reportError(error.message);
    }
  }
}

export async function openMenu(root) {
  if (isCI() || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(terminal(process.stderr).fail('菜单需要交互式终端。运行 pnpm mp help 查看直接命令。'));
    process.exitCode = 1;
  } else {
    const ui = createMenuUi();
    try {
      await runMenu(root, ui);
    } catch (error) {
      if (!(error instanceof MenuCancelled)) {
        ui.error(error.message);
        process.exitCode = 1;
      }
    } finally {
      ui.close();
    }
    if (process.platform === 'win32') {
      // A Windows console read can outlive readline after czg returns to the menu.
      await Promise.all([process.stdout, process.stderr].map(stream =>
        new Promise(resolve => stream.write('', resolve))));
      process.exit(process.exitCode ?? 0);
    }
  }
}

if (import.meta.main) await openMenu(process.cwd());
