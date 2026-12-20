import { clearScreenDown, cursorTo, moveCursor } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { field, multiline, terminal } from './lib/terminal.mjs';
import { renderHome } from './menu-home.mjs';
import { renderInput, renderProgress, renderSelection } from './menu-components.mjs';

export const switchTarget = Symbol('切换实例');

export class MenuCancelled extends Error {
  constructor() {
    super('已退出菜单。');
    this.name = 'MenuCancelled';
  }
}

export function createMenuUi({ input = process.stdin, output = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const keyboard = Boolean(input.isTTY && output.isTTY && env.TERM !== 'dumb');
  const style = terminal(output, env);
  const focus = new Map();
  let target;
  function connect() {
    const reader = createInterface({ input, output, terminal: keyboard, historySize: 0, escapeCodeTimeout: 100, crlfDelay: Infinity });
    const controller = new AbortController();
    reader.on('SIGINT', () => reader.close());
    // readline.question() otherwise stays pending when stdin reaches EOF.
    reader.once('close', () => controller.abort());
    return { reader, signal: controller.signal };
  }

  let session = connect();
  const write = text => output.write(`${text}\n`);
  const error = text => stderr.write(terminal(stderr, env).fail(multiline(text)) + '\n');

  function current() {
    if (!session || session.signal.aborted || input.readableEnded || input.destroyed) throw new MenuCancelled();
    return session;
  }

  async function question(prompt, onKey, redraw, initialValue, finished) {
    const { reader, signal } = current();
    const back = new AbortController();
    let cursorRows = 0;
    function keypress(ch, key) {
      const handled = onKey?.(reader, key);
      if (handled === switchTarget) {
        completedRows = reader.getCursorPos().rows + 1;
        back.abort(switchTarget);
      } else if (key.name === 'escape' && !handled) back.abort();
      else if (key.name === 'escape') completedRows = 0;
      if (redraw) cursorRows = reader.getCursorPos().rows;
    }
    function resize() {
      // VT reflows the old frame before Node receives resize. readline will
      // move up by the old row count; account for rows gained or lost to wrapping.
      const reflowedRows = reader.getCursorPos().rows;
      if (cursorRows !== reflowedRows) moveCursor(output, 0, cursorRows - reflowedRows);
      reader.setPrompt(redraw());
      cursorRows = reader.getCursorPos().rows;
    }
    let completedRows = 0;
    function measureFrame(ch, key) {
      if (key.name === 'return' || key.name === 'enter' || key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        // readline finishes the question by moving to the end and writing CRLF.
        reader.write(null, { ctrl: true, name: 'e' });
        completedRows = reader.getCursorPos().rows + 1;
      }
    }
    function dismiss() {
      measureFrame(null, { name: 'return' });
      back.abort();
    }
    if (redraw) {
      output.prependListener('resize', resize);
      input.prependListener('keypress', measureFrame);
    }
    if (keyboard) input.on('keypress', keypress);
    finished?.addEventListener('abort', dismiss);
    try {
      const answer = reader.question(prompt, { signal: AbortSignal.any([signal, back.signal]) });
      if (keyboard && initialValue) reader.write(field(initialValue));
      if (redraw) cursorRows = reader.getCursorPos().rows;
      return await answer;
    } catch (error) {
      if (signal.aborted) throw new MenuCancelled();
      if (back.signal.aborted) return back.signal.reason === switchTarget ? switchTarget : null;
      throw error;
    } finally {
      finished?.removeEventListener('abort', dismiss);
      if (keyboard) input.off('keypress', keypress);
      if (redraw) {
        output.off('resize', resize);
        input.off('keypress', measureFrame);
        if (completedRows) {
          moveCursor(output, 0, -completedRows);
          cursorTo(output, 0);
          clearScreenDown(output);
        }
      }
    }
  }

  function screen() {
    return { columns: output.columns ?? 80, rows: output.rows ?? 24,
      ascii: !keyboard, color: keyboard && style.color };
  }

  async function progress(title, action, { instance = target } = {}) {
    const { signal, reader } = current();
    if (!keyboard) {
      write(style.progress(field(title)));
      try {
        return await action(signal, () => {});
      } finally {
        if (signal.aborted) throw new MenuCancelled();
      }
    }
    const cancelled = new AbortController();
    const finished = new AbortController();
    const start = Date.now();
    const prompt = () => renderProgress({ title, target: instance,
      elapsed: Math.floor((Date.now() - start) / 1000), ...screen() }) + '\n';
    const task = AbortSignal.any([signal, cancelled.signal]);
    function report(text) {
      if (task.aborted || finished.signal.aborted) return;
      title = text;
      reader.setPrompt(prompt());
      reader.prompt(true);
    }
    async function listen() {
      // Enter must not accept a selection on the page that follows a long query.
      while (!finished.signal.aborted) {
        const answer = await question(prompt(), null, prompt, undefined, finished.signal);
        if (answer === null) {
          if (!finished.signal.aborted) cancelled.abort();
          break;
        }
      }
    }
    const listening = listen().catch(error => cancelled.abort(error));
    const timer = setInterval(() => report(title), 1000);
    try {
      const result = await action(task, report);
      return task.aborted ? null : result;
    } catch (error) {
      if (!task.aborted) throw error;
      return null;
    } finally {
      clearInterval(timer);
      finished.abort();
      await listening;
      if (signal.aborted) throw new MenuCancelled();
      if (cancelled.signal.reason && cancelled.signal.reason.name !== 'AbortError') throw cancelled.signal.reason;
    }
  }

  function readFrame(frame, onKey, initialValue) {
    if (!keyboard) {
      write(frame());
      return question('输入： ');
    }
    const prompt = () => frame() + '\n  › ';
    return question(prompt(), onKey, prompt, initialValue);
  }

  async function ask(title, { section = 'INPUT', context = '', preserveWhitespace = false, initialValue, steps } = {}) {
    const frame = () => renderInput({ title, section, context, target, steps, ...screen() });
    const answer = (await readFrame(frame, null, initialValue)) ?? '';
    return preserveWhitespace ? answer : answer.trim();
  }

  async function select(title, labels, { multiple = false, allowEmpty = false, backLabel = '返回', descriptions = [],
    home, section = 'SELECT', context = '', notice, confirm, initiallyChecked = [], initialIndex = 0, steps } = {}) {
    const options = labels.map((text, index) => {
      const description = descriptions[index];
      return { index, text, detail: description?.detail ?? (typeof description === 'string' ? description : ''),
        meta: description?.meta ?? [], keywords: description?.keywords ?? '' };
    });
    const page = home ? 'HOME' : section;
    const previous = focus.get(page);
    const remembered = !confirm && previous?.title === title ?
      options.findIndex(item => item.text === previous.label && (!previous.id || item.detail === previous.id)) : -1;
    let cursor = confirm ? 0 : remembered >= 0 ? remembered : Math.max(0, Math.min(initialIndex, labels.length - 1));
    let origin = cursor;
    let view = options, filter = '', detailOffset = 0, editing = false;
    function filterBy(text) {
      if (!filter) origin = cursor;
      filter = text;
      const keyword = text.toLowerCase();
      const matches = item => [item.text, item.detail, item.keywords, ...item.meta]
        .some(value => String(value).toLowerCase().includes(keyword));
      const prefix = item => item.text.toLowerCase().startsWith(keyword) ? 2 :
        Number(item.keywords.toLowerCase().startsWith(keyword));
      view = keyword ? options.filter(matches).sort((a,b) => prefix(b) - prefix(a)) : options;
      cursor = keyword ? 0 : origin;
      detailOffset = 0;
    }
    function selected(index) {
      const label = labels[index];
      if (!confirm && label !== undefined) {
        const duplicate = labels.indexOf(label) !== labels.lastIndexOf(label);
        focus.set(page, { title, label, id: duplicate ? options[index].detail : undefined });
      }
      return index;
    }
    const checked = new Set(initiallyChecked);
    function render() {
      const layout = { options: view, active: cursor, filter, editing, detailOffset, ...screen(),
        onScrollClamp: offset => { detailOffset = offset; } };
      if (home) return renderHome({ ...home, ...layout });
      return renderSelection({ ...layout, title, section, context, notice, target, steps, checked, total: options.length, multiple, confirm, backLabel });
    }
    if (!options.length) {
      write(render());
      return null;
    }
    function toggle(index) {
      if (checked.has(index)) checked.delete(index);
      else checked.add(index);
    }
    function bulk(key) {
      for (const { index } of view) {
        if (key === 'a') checked.add(index);
        else toggle(index);
      }
    }
    function navigate(reader, key) {
      if (key.name === 'return' || key.name === 'enter' || (key.ctrl && key.name === 'c')) return;
      if (key.name === 'escape') {
        if (confirm || (!filter && !reader.line)) return;
        reader.write(null, { ctrl: true, name: 'u' });
        editing = false;
        filterBy('');
      } else if (key.name === 'tab' && home?.canSwitch) {
        selected(view[cursor]?.index);
        return switchTarget;
      } else if (multiple && !editing && !key.ctrl && !key.meta && reader.line === key.sequence && [' ', 'a', 'i'].includes(key.sequence)) {
        reader.write(null, { name: 'backspace' });
        if (key.sequence !== ' ') bulk(key.sequence);
        else if (view[cursor]) toggle(view[cursor].index);
      } else if (key.name === 'up' || key.name === 'down') {
        cursor = Math.max(0, Math.min(view.length - 1, cursor + (key.name === 'up' ? -1 : 1)));
        detailOffset = 0;
      } else if (confirm && !reader.line && (key.name === 'left' || key.name === 'right')) {
        cursor = key.name === 'left' ? 0 : 1;
      } else if (!confirm && (key.name === 'pagedown' || key.name === 'pageup')) {
        detailOffset = Math.max(0, detailOffset + (key.name === 'pagedown' ? 1 : -1));
      } else if (!confirm && (editing || /[^\d,，\s]/u.test(reader.line))) {
        editing = reader.line && (multiple || reader.line.startsWith('/') ? 'filter' : 'search');
        filterBy(reader.line.replace(/^\//u, '').trim());
      } else return;
      reader.setPrompt(render() + '\n  › ');
      reader.prompt(true);
      return true;
    }
    while (true) {
      const input = await readFrame(render, navigate);
      if (input === switchTarget) return switchTarget;
      const answer = input?.trim();
      if (answer === undefined || answer === '0') return null;
      if (confirm) {
        if (!answer) return cursor;
        return ['2', 'y', 'yes', '是', '确认'].includes(answer.toLowerCase()) ? 1 : 0;
      }
      if ((keyboard || !home) && (answer.startsWith('/') || editing)) {
        if (!keyboard) filterBy(answer.slice(1).trim());
        editing = false;
        if (keyboard && !multiple && view.length && !answer.startsWith('/')) return selected(view[cursor].index);
        continue;
      }
      if (!keyboard && multiple && ['a', 'i'].includes(answer)) {
        bulk(answer);
        continue;
      }
      if (multiple && !answer && (checked.size || allowEmpty)) {
        selected(view[cursor]?.index);
        return [...checked];
      }
      if (keyboard && !answer) {
        if (!multiple && view.length) return selected(view[cursor].index);
        write(multiple ? '请先用空格勾选项目，或输入编号。' : '请更换筛选词，输入 / 可清除筛选。');
        continue;
      }
      const numbers = multiple ? answer.split(/[,，]/).flatMap(part => part.trim().split(/\s+/)) : [answer];
      if (numbers.every(n => /^[1-9]\d*$/.test(n) && Number(n) <= labels.length &&
          (!filter || view.some(option => option.index + 1 === Number(n))))) {
        const indexes = numbers.map(n => Number(n) - 1);
        selected(indexes[0]);
        return multiple ? [...new Set(indexes)] : indexes[0];
      }
      const hint = filter ? '请输入当前筛选中的编号' : `请输入 1 到 ${labels.length} 的编号`;
      write(`${hint}，或单独输入 0 ${backLabel}。`);
    }
  }

  return {
    ask, write, error, progress,
    writeDiff: text => write(style.diff(text)),
    setTarget(id) {
      if (target !== id) for (const key of focus.keys()) if (key !== 'HOME') focus.delete(key);
      target = id;
    },
    status: (kind, text) => write(style[kind](multiline(text))),
    choose: select,
    chooseMany: (title, labels, view) => select(title, labels, { ...view, multiple: true }),
    async confirm(title, view = {}) {
      const choice = await select(title, [view.noLabel ?? '否', view.yesLabel ?? '是'], {
        section: view.section ?? 'CONFIRM', context: view.context, steps: view.steps, confirm: view,
      });
      return choice === null ? null : choice === 1;
    },
    async suspend(callback) {
      const active = current();
      // Closing restores terminal mode and releases stdin before the child inherits it.
      active.reader.close();
      try {
        return await callback();
      } finally {
        if (session === active && !input.readableEnded && !input.destroyed) session = connect();
      }
    },
    close() {
      session?.reader.close();
      session = null;
    },
  };
}
