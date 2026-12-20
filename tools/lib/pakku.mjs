import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { readJson, safePath } from './workspace.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function projectRules(config, project) {
  // Pakku matches IDs, slugs and aliases literally, and ignores case and whitespace for display names.
  const normalize = value => value.toLowerCase().replace(/\s/g, '');
  const ids = Object.values(project.id ?? {}).filter(id => id != null).map(String);
  const keys = new Set([...ids, ...Object.values(project.slug ?? {})]);
  const names = Object.values(project.name ?? {}).map(normalize);
  let aliases = project.aliases ?? [];
  const rules = [];
  for (const [key, rule] of Object.entries(config.projects ?? {})) {
    const alias = Array.isArray(aliases) && aliases.includes(key);
    if (!key.trim() || (!keys.has(key) && !alias && !names.includes(normalize(key)))) continue;
    rules.push({ ...rule, key });
    aliases = rule.aliases ?? aliases;
  }
  return rules;
}

// A newly added project can keep its platform default in the lock until the next Pakku command.
export function distributionSide(config, project, rules = projectRules(config, project)) {
  const sides = new Set(rules.map(rule => rule.side).filter(Boolean));
  if (sides.size === 1) return sides.values().next().value;
  // Conflicting rules require review. Keep server content until they are resolved.
  return sides.has('SERVER') ? 'SERVER' : project.side ?? 'BOTH';
}

export function run(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    if (options.onLine && options.capture) {
      for (const input of [child.stdout, child.stderr]) {
        createInterface({ input, crlfDelay: Infinity }).on('line', options.onLine);
      }
    }
    // Only interrupt isolated builds and checks, never an in-flight dependency edit.
    const stop = () => child.kill();
    const signal = options.buildSignal;
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    child.on('error', reject);
    child.on('close', (code, reason) => {
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(signal.reason);
      else resolve({ code: code ?? 1, signal: reason, stdout, stderr });
    });
  });
}

export function requireSuccess(result) {
  if (result.code !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
    throw Object.assign(new Error(`工具退出码 ${result.code}\n${output}`), { exitCode: result.code });
  }
  return result;
}

export async function tool(root) {
  const chain = await readJson(await safePath(root, 'toolchain.json'));
  const spec = chain.pakku;
  if (!spec || !/^\d+\.\d+\.\d+$/.test(spec.version) ||
      !/^[a-f0-9]{64}$/.test(spec.sha256) || !spec.url?.startsWith('https://')) {
    throw new Error('toolchain.json 的 Pakku 版本、SHA-256 或下载地址无效');
  }
  return { ...spec, chain, jar: await safePath(root, `.cache/pakku-${spec.version}.jar`) };
}

export async function verifiedTool(root) {
  const spec = await tool(root);
  let bytes;
  try {
    bytes = await fs.readFile(spec.jar);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Pakku 未安装，请运行 pnpm bootstrap');
    throw error;
  }
  if (sha256(bytes) !== spec.sha256) throw new Error(`Pakku SHA-256 不匹配，请移走损坏缓存再运行 pnpm bootstrap: ${spec.jar}`);
  return spec;
}

export async function bootstrap(root, download = fetch) {
  const spec = await tool(root);
  try {
    await fs.access(spec.jar);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const response = await download(spec.url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`下载 Pakku 失败 HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== spec.sha256) throw new Error('下载的 Pakku SHA-256 不匹配');
    await fs.mkdir(path.dirname(spec.jar), { recursive: true });
    const partial = `${spec.jar}.${randomUUID()}.part`;
    try {
      await fs.writeFile(partial, bytes, { flag: 'wx' });
      await fs.rename(partial, spec.jar);
    } finally {
      await fs.rm(partial, { force: true });
    }
    return spec;
  }
  return verifiedTool(root);
}

export async function pakku(root, targetPath, args, options = {}) {
  const spec = await verifiedTool(root);
  // Windows 上 Java 启动器可能把命令行中的中文路径转成问号。
  // 由 Node 设置 cwd，Pakku 1.5.0 的导出规则也以该目录为基准。
  const java = options.java ?? process.env.PACKSMITH_JAVA ?? 'java';
  return (options.execute ?? run)(java, [
    '-Dfile.encoding=UTF-8', '-jar', path.relative(targetPath, spec.jar), '--working-path', '.', ...args,
  ], { ...options, cwd: targetPath });
}

const downloadFailure = /\[serverpack profile\] Failed to download '(.+)'\./i;
const plain = line => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

export function validateExportOutput(result) {
  // 1.5.0 遇到 profile 导出错误或迁移时也可能以 0 退出。
  const output = plain([result.stdout, result.stderr].filter(Boolean).join('\n'));
  const lines = output.split(/\r?\n/);
  const failures = new Set(lines.map(line => line.match(downloadFailure)?.[1]).filter(Boolean));
  if (failures.size) {
    const names = [...failures].map(file => file.replace(/^.*[\\/]/, ''));
    const other = lines.filter(line => line.trim() && !downloadFailure.test(line) && !/\] exported to '/.test(line));
    const message = ['Pakku 服务端包导出失败，' + names.length + ' 个文件下载失败。本次未发布产物。',
      ...names.map(name => '  ' + name), ...other].join('\n');
    throw Object.assign(new Error(message), { exitCode: result.code || 1 });
  }
  requireSuccess(result);
  const profiles = lines.filter(line => /\[[^\]]+ profile\]/.test(line));
  if (!profiles.length || profiles.some(line => !/\] exported to '/.test(line)) || output.includes('[Migration]')) {
    throw new Error(`Pakku 导出报告含错误、遗漏或隐式迁移\n${output}`);
  }
  return result;
}

export async function exportPakku(root, directory, options = {}) {
  const args = options.noServer ? ['export', '--no-server'] : ['export'];
  const failed = new Set();
  let waitingForServer = !options.noServer;
  const onLine = options.onStage && (raw => {
    const line = plain(raw);
    const file = line.match(downloadFailure)?.[1];
    const done = line.match(/\[(modrinth|curseforge|serverpack) profile\] exported to '/);
    if (file && !failed.has(file)) {
      failed.add(file);
      options.onStage('Pakku 服务端包已有 ' + failed.size + ' 个文件下载失败，等待导出结束');
    } else if (done && !failed.size) {
      if (done[1] === 'serverpack') waitingForServer = false;
      options.onStage('Pakku 已导出 ' + done[1] + (waitingForServer ? ' · 等待服务端包，可能需要下载依赖' : ''));
    }
  });
  const result = await pakku(root, directory, args, { ...options, capture: true, onLine });
  return validateExportOutput(result);
}
