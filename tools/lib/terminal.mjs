// Escape at the display boundary. Keep original paths, evidence and JSON intact.
function escapeControl(character) {
  const code = character.charCodeAt(0);
  return code <= 0xff ? '\\x' + code.toString(16).padStart(2, '0') : '\\u' + code.toString(16).padStart(4, '0');
}

export function field(value) {
  return String(value).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu, escapeControl);
}

export function multiline(value) {
  return String(value).replaceAll('\r\n', '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu, escapeControl);
}

export function isCI(env = process.env) {
  return Boolean(env.CI) && !/^(?:false|0)$/i.test(env.CI);
}

// Neon Reef, with a 256-colour fallback for VT terminals without true colour.
const colors = {
  base: ['12;14;20', 232], text: ['224;230;240', 254], muted: ['154;168;193', 247],
  reef: ['24;213;196', 44], coral: ['240;114;138', 211], blue: ['77;139;255', 69],
  line: ['60;74;99', 239], bar: ['25;34;51', 235], focus: ['12;57;61', 23],
};

export function neonReef(color) {
  const code = name => color === 'truecolor' ? '2;' + colors[name][0] : '5;' + colors[name][1];
  return (fg, text, bg, bold = false) => {
    if (!color || !text) return text;
    const style = (bold ? '1;' : '') + '38;' + code(fg) + (bg ? ';48;' + code(bg) : '');
    const start = '\x1b[' + style + 'm';
    // Keep the parent surface when a nested label ends its emphasis.
    return start + String(text).replaceAll('\x1b[0m', '\x1b[0m' + start) + '\x1b[0m';
  };
}

export function terminal(stream = process.stdout, env = process.env) {
  const interactive = stream.isTTY && !isCI(env) && env.TERM !== 'dumb';
  const color = interactive && env.NO_COLOR === undefined &&
    (env.WT_SESSION || /^(?:truecolor|24bit)$/i.test(env.COLORTERM) || stream.getColorDepth?.(env) >= 24
      ? 'truecolor' : '256');
  const paint = neonReef(color);
  return {
    color,
    heading: text => paint('reef', text, null, true),
    info: text => paint('blue', (interactive ? '· ' : '[info] ') + text),
    progress: text => paint('reef', (interactive ? '… ' : '[work] ') + text),
    ok: text => paint('reef', (interactive ? '✓ ' : '[ok] ') + text),
    warn: text => paint('coral', (interactive ? '! ' : '[warn] ') + text),
    fail: text => paint('coral', (interactive ? '× ' : '[fail] ') + text, null, true),
    muted: text => paint('muted', text),
    diff: text => multiline(text).split('\n').map(line => {
      if (/^(diff --git |index |--- |\+\+\+ )/.test(line)) return paint('muted', line);
      if (line.startsWith('@@')) return paint('blue', line);
      if (line.startsWith('+')) return paint('reef', line);
      if (line.startsWith('-')) return paint('coral', line);
      return line;
    }).join('\n'),
  };
}
