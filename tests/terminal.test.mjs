import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { field, isCI, multiline, terminal } from '../tools/lib/terminal.mjs';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');

test('输出按各自的 TTY 着色，NO_COLOR 保留文字和状态符号', () => {
  const tty = { isTTY: true };
  const ansi = /\x1b\[/;
  assert.match(terminal(tty, {}).heading('检查'), ansi);
  assert.match(terminal(tty, {}).progress('生成预览'), /\x1b\[38;5;44m… 生成预览/);
  assert.equal(terminal(tty, { NO_COLOR: '1' }).info('已有审查'), '· 已有审查');
  assert.equal(terminal(tty, { NO_COLOR: '1' }).ok('完成'), '✓ 完成');
  assert.equal(terminal({}, {}).ok('完成'), '[ok] 完成');
  for (const env of [{ TERM: 'dumb' }, { CI: 'true' }]) {
    const ui = terminal(tty, env);
    assert.equal(ui.info('已有审查'), '[info] 已有审查');
    assert.equal(ui.progress('生成预览'), '[work] 生成预览');
    assert.equal(ui.warn('请先采集'), '[warn] 请先采集');
    assert.equal(ui.fail('构建失败'), '[fail] 构建失败');
    assert.doesNotMatch(ui.muted('产物'), ansi);
  }
  assert.equal(isCI({ CI: 'false' }), false);
});

test('Windows Terminal、COLORTERM 与终端报告的真彩色使用同一组 Neon Reef 色值', () => {
  for (const [env, depth] of [[{ WT_SESSION: 'test' }, 8], [{ COLORTERM: '24bit' }, 8],
    [{ COLORTERM: 'truecolor' }, 8], [{}, 24]]) {
    const output = { isTTY: true, getColorDepth: () => depth };
    const ui = terminal(output, env);
    assert.match(ui.ok('完成'), /\x1b\[38;2;24;213;196m✓ 完成/);
    assert.match(ui.info('实例'), /\x1b\[38;2;77;139;255m· 实例/);
    assert.match(ui.warn('缺少锁文件'), /\x1b\[38;2;240;114;138m! 缺少锁文件/);
    assert.doesNotMatch(terminal(output, { ...env, NO_COLOR: '' }).heading('无色'), /\x1b/);
  }
  assert.match(terminal({ isTTY: true }, { TERM: 'xterm-256color' }).warn('警告'), /\x1b\[38;5;211m/);
});

test('外部字段只占一行，差异和诊断保留 LF 与制表符', () => {
  assert.equal(field('脚本\r\n\t配方\u009b\u202e'), '脚本\\x0d\\x0a\\x09配方\\x9b\\u202e');
  assert.equal(multiline('第一行\r\n\t第二行\r\x1b'), '第一行\n\t第二行\\x0d\\x1b');
  const longPath = 'packs/开发 实例/' + '配方/'.repeat(20) + 'press.js';
  assert.equal(field(longPath), longPath);
});

test('显式菜单遇到管道或 CI 会自行退出并在 stderr 给出直接命令', async () => {
  for (const ci of ['false', 'true']) {
    // execFile keeps the child's stdin pipe open. Waiting for EOF would time out.
    await assert.rejects(run(process.execPath, ['tools/menu.mjs'], {
      cwd: root, env: { ...process.env, CI: ci }, timeout: 5000,
    }), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /pnpm mp/);
      assert.doesNotMatch(error.stderr, /\x1b/);
      return true;
    });
  }
});

test('CI 下三个帮助入口都能直接结束', async () => {
  for (const args of [[], ['help'], ['--help']]) {
    const { stdout, stderr } = await run(process.execPath, ['tools/mp.mjs', ...args], {
      cwd: root, env: { ...process.env, CI: 'true' }, timeout: 5000,
    });
    assert.match(stdout, /intake/);
    assert.doesNotMatch(stdout, /\x1b/);
    assert.equal(stderr, '');
  }
});
