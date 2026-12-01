// Minimal JavaScript tokenizer for the repo checks. It only needs to be accurate about
// what is code and what is a comment, string, template text or regex literal.
//
// tokenize(source) -> [{ type: 'num'|'str'|'ident'|'punct'|'regex'|'template', value, line }]
// Comments are dropped. For templates, one 'template' token (with `hasSubstitution`) is
// emitted, followed by the ordinary tokens of any ${...} expressions.

const NUMBER = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.(?:\d[\d_]*)?)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/y;
const IDENT = /[#]?[\p{ID_Start}$_][\p{ID_Continue}$‌‍]*/uy;
const PUNCT = /\.\.\.|\+\+|--|\?\.(?!\d)|[^\s]/y;

// After these words a "/" starts a regex literal, not a division.
const REGEX_AFTER_WORD = new Set([
  'return', 'typeof', 'case', 'delete', 'void', 'throw', 'new', 'in', 'of', 'else', 'do',
  'instanceof', 'yield', 'await',
]);

function regexAllowed(tokens) {
  const prev = tokens.at(-1);
  if (!prev) return true;
  if (prev.type === 'ident') {
    const isProperty = tokens.at(-2)?.value === '.';
    return !isProperty && REGEX_AFTER_WORD.has(prev.value);
  }
  if (prev.type === 'punct') return ![')', ']', '++', '--'].includes(prev.value);
  return false;
}

/** End index (exclusive) of a regex literal starting at `start`, or -1 if there is none. */
function regexEnd(src, start) {
  let inClass = false;
  for (let i = start + 1; i < src.length; i += 1) {
    const c = src[i];
    if (c === '\n') return -1;
    if (c === '\\') i += 1;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      let end = i + 1;
      while (/[a-z]/i.test(src[end] ?? '')) end += 1;
      return end;
    }
  }
  return -1;
}

export function tokenize(src) {
  const tokens = [];
  const templates = []; // open templates: { token, braceDepth }
  let i = 0;
  let line = 1;
  // Set at template boundaries, where the previous token says nothing about what "/" means.
  let slash = null; // 'regex' | 'division' | null

  const advance = (end) => {
    for (; i < end; i += 1) if (src[i] === '\n') line += 1;
  };
  const push = (type, value, extra) => {
    tokens.push({ type, value, line, ...extra });
    slash = null;
  };
  const match = (re) => {
    re.lastIndex = i;
    return re.exec(src)?.[0];
  };
  // Consume template text up to the closing backtick or the next "${".
  const templateText = () => {
    const open = templates.at(-1);
    let j = i;
    while (j < src.length) {
      if (src[j] === '\\') j += 2;
      else if (src[j] === '`') {
        open.token.value += src.slice(i, j);
        advance(j + 1);
        templates.pop();
        slash = 'division';
        return;
      } else if (src[j] === '$' && src[j + 1] === '{') {
        open.token.value += src.slice(i, j);
        open.token.hasSubstitution = true;
        open.braceDepth = 0;
        advance(j + 2);
        slash = 'regex';
        return;
      } else j += 1;
    }
    throw new SyntaxError(`unterminated template literal (line ${open.token.line})`);
  };

  if (src.startsWith('#!')) {
    const end = src.indexOf('\n');
    advance(end === -1 ? src.length : end);
  }

  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];

    if (/\s/.test(c)) {
      advance(i + 1);
    } else if (c === '/' && next === '/') {
      const end = src.indexOf('\n', i);
      advance(end === -1 ? src.length : end);
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) throw new SyntaxError(`unterminated comment (line ${line})`);
      advance(end + 2);
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      if (src[j] !== c) throw new SyntaxError(`unterminated string (line ${line})`);
      push('str', src.slice(i + 1, j));
      advance(j + 1);
    } else if (c === '`') {
      push('template', '', { hasSubstitution: false });
      templates.push({ token: tokens.at(-1), braceDepth: 0 });
      advance(i + 1);
      templateText();
    } else if (c === '}' && templates.length > 0 && templates.at(-1).braceDepth === 0) {
      advance(i + 1);
      templateText();
    } else if (c === '/' && (slash ? slash === 'regex' : regexAllowed(tokens)) && regexEnd(src, i) !== -1) {
      const end = regexEnd(src, i);
      push('regex', src.slice(i, end));
      advance(end);
    } else {
      let text = match(IDENT);
      let type = 'ident';
      if (!text) {
        text = match(NUMBER);
        type = 'num';
      }
      if (!text) {
        text = match(PUNCT);
        type = 'punct';
        if (templates.length > 0) {
          if (text === '{') templates.at(-1).braceDepth += 1;
          if (text === '}') templates.at(-1).braceDepth -= 1;
        }
      }
      push(type, text);
      advance(i + text.length);
    }
  }
  if (templates.length > 0) {
    throw new SyntaxError(`unterminated template literal (line ${templates[0].token.line})`);
  }
  return tokens;
}
