// @summary: Lightweight zero-dependency XML tree parser with entity decoding & namespace stripping for OWPML/HWPX | last-verified: 2026-12-08

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

export function decodeXmlEntities(str) {
  if (!str || !str.includes('&')) return str || '';
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, code) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const cp = parseInt(code.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
    }
    if (code.startsWith('#')) {
      const cp = parseInt(code.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
    }
    return NAMED_ENTITIES[code] ?? match;
  });
}

export function stripNs(tagName) {
  const idx = tagName.indexOf(':');
  return idx >= 0 ? tagName.slice(idx + 1) : tagName;
}

function parseAttributes(attrStr) {
  const attrs = {};
  if (!attrStr || !attrStr.trim()) return attrs;
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    const rawKey = m[1];
    const val = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
    attrs[rawKey] = val;
    const local = stripNs(rawKey);
    if (!(local in attrs)) attrs[local] = val;
  }
  return attrs;
}

/**
 * Parse XML string into a simple AST: { tag, local, attrs, children, text }.
 */
export function parseXml(xmlStr) {
  const root = { tag: '#root', local: '#root', attrs: {}, children: [] };
  const stack = [root];

  const src = String(xmlStr || '');
  const len = src.length;
  let i = 0;

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      const text = decodeXmlEntities(src.slice(i));
      if (text) stack[stack.length - 1].children.push({ tag: '#text', local: '#text', text });
      break;
    }

    if (lt > i) {
      const text = decodeXmlEntities(src.slice(i, lt));
      if (text) stack[stack.length - 1].children.push({ tag: '#text', local: '#text', text });
    }

    // Comments
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    // CDATA
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      const text = end === -1 ? src.slice(lt + 9) : src.slice(lt + 9, end);
      stack[stack.length - 1].children.push({ tag: '#text', local: '#text', text });
      i = end === -1 ? len : end + 3;
      continue;
    }
    // Processing instructions / XML declaration / DOCTYPE
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (src.startsWith('<!', lt)) {
      const end = src.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Find closing '>' outside quotes
    let gt = lt + 1;
    let quote = null;
    while (gt < len) {
      const ch = src[gt];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      gt++;
    }
    if (gt >= len) break;

    const inside = src.slice(lt + 1, gt).trim();
    i = gt + 1;

    if (!inside) continue;

    // Closing tag
    if (inside.startsWith('/')) {
      const closeTag = inside.slice(1).trim();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === closeTag || stack[s].local === stripNs(closeTag)) {
          stack.length = s;
          break;
        }
      }
      continue;
    }

    const selfClosing = inside.endsWith('/');
    const body = selfClosing ? inside.slice(0, -1).trim() : inside;
    const spaceIdx = body.search(/[\s\t\r\n]/);
    const tag = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
    const attrStr = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1);

    const node = {
      tag,
      local: stripNs(tag),
      attrs: parseAttributes(attrStr),
      children: [],
    };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  return root;
}

export function findAllByLocal(node, localName, acc = []) {
  if (!node || !node.children) return acc;
  for (const child of node.children) {
    if (child.local === localName) acc.push(child);
    if (child.children && child.children.length > 0) {
      findAllByLocal(child, localName, acc);
    }
  }
  return acc;
}

export function findFirstByLocal(node, localName) {
  if (!node || !node.children) return null;
  for (const child of node.children) {
    if (child.local === localName) return child;
    const found = findFirstByLocal(child, localName);
    if (found) return found;
  }
  return null;
}

export function getTextContent(node) {
  if (!node) return '';
  if (node.local === '#text') return node.text || '';
  if (!node.children) return '';
  return node.children.map(getTextContent).join('');
}
