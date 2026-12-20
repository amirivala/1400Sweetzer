// Converts a news post body (HTML saved by the Quill editor) into HTML that
// is safe and legible in an email, plus a plain-text twin.
//
// Nothing is passed through. The source is tokenized and every tag is
// re-emitted from the allowlist below with its attributes written from
// scratch, so the output can only ever contain these elements, whatever is
// stored in the database. Spacing is inlined because email clients drop
// stylesheets; the sp-* classes exist only so the layout's dark-mode block
// can recolor headings, links and quotes.
//
// Dependency-free so it behaves identically under Deno (the edge function)
// and Node (local previews).

import { escapeHtml, LINK_ATTRS } from './email_layout.ts';

export interface RichTextOptions {
  /** Maps an <img src> to the URL the email should load, or null to drop
   *  the image. The default keeps http(s) URLs and drops everything else. */
  resolveImage?: (src: string) => string | null;
}

export interface RichText {
  html: string;
  text: string;
}

export interface DataImage {
  src: string;                       // the whole data: URI, as resolveImage sees it
  mime: 'image/png' | 'image/jpeg';
  base64: string;
}

interface Tag {
  name: string;      // lower-cased
  closing: boolean;
  attrs: string;     // raw text between the tag name and ">"
}

const TAG_OPEN = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)/y;
const BLOCK_END = /^<\/(?:p|h2|h3|blockquote|pre|li|ul|ol)>$/;
const ATTR  = /([a-zA-Z_:][-\w:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const DATA_IMAGE = /^data:(image\/(?:png|jpe?g));base64,([A-Za-z0-9+/=\s]+)$/i;

const MONO = 'ui-monospace,SFMono-Regular,Menlo,Consolas,monospace';

const BLOCKS: Record<string, string> = {
  p:  '<p style="margin:0 0 16px;">',
  h2: '<h2 class="sp-ink" style="margin:28px 0 12px;color:#000000;font-size:20px;line-height:28px;font-weight:600;letter-spacing:-0.01em;">',
  h3: '<h3 class="sp-ink" style="margin:24px 0 8px;color:#000000;font-size:16px;line-height:24px;font-weight:600;">',
  blockquote: '<blockquote class="sp-quote" style="margin:0 0 16px;padding:0 0 0 16px;border-left:2px solid #eaeaea;color:#666666;">',
  pre: `<pre style="margin:0 0 16px;white-space:pre-wrap;font-family:${MONO};font-size:14px;line-height:21px;">`,
};

const INLINE: Record<string, string> = {
  strong: '<strong style="font-weight:600;">',
  em: '<em>',
  u: '<u>',
  s: '<s>',
  code: `<code style="font-family:${MONO};font-size:14px;">`,
};

const ALIAS: Record<string, string> = {
  b: 'strong', i: 'em', strike: 's', del: 's',
  h1: 'h2', h4: 'h3', h5: 'h3', h6: 'h3',
};

// Elements whose contents are dropped along with the tag. Everything else
// that isn't listed above (span, div, …) is transparent: text kept, tag not.
const DROPPED = new Set([
  'script', 'style', 'head', 'title', 'iframe', 'object', 'svg', 'math', 'template',
  'noscript', 'textarea', 'select', 'button', 'form', 'audio', 'video', 'canvas',
]);

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
};

function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g,
    (whole, dec, hex, name) => {
      if (name) return NAMED[name.toLowerCase()] ?? whole;
      const code = dec ? Number(dec) : parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

// Text between tags: keep entities the author's editor wrote, escape the rest.
function escapeText(s: string): string {
  return s
    .replace(/&(?!(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});)/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Splits the source into text runs and tags in one forward pass; comments
// are skipped. Hand-written rather than a single regex so malformed input —
// an unclosed quote or comment repeated thousands of times — can't burn the
// function's CPU allowance: every failed look-ahead draws on a budget, and
// once that is spent the remainder is handed back as plain text.
function* tokenize(src: string): Generator<string | Tag> {
  let budget = src.length * 4 + 100_000;
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1 || budget < 0) { yield src.slice(i); return; }
    if (lt > i) yield src.slice(i, lt);
    i = lt + 1;

    if (src.startsWith('<!--', lt)) {
      const close = src.indexOf('-->', lt + 4);
      if (close !== -1) { i = close + 3; continue; }
      budget -= src.length - lt;
    } else {
      TAG_OPEN.lastIndex = lt;
      const m = TAG_OPEN.exec(src);
      if (m) {
        const attrsAt = TAG_OPEN.lastIndex;
        let j = attrsAt;
        while (j < src.length && src[j] !== '>' && src[j] !== '<') {
          if (src[j] === '"' || src[j] === "'") {
            const close = src.indexOf(src[j], j + 1);
            j = close === -1 ? src.length : close + 1;
          } else {
            j++;
          }
        }
        if (src[j] === '>') {
          yield { name: m[2].toLowerCase(), closing: m[1] === '/', attrs: src.slice(attrsAt, j) };
          i = j + 1;
          continue;
        }
        budget -= j - lt;
      }
    }
    yield '<';   // not markup after all
  }
}

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(ATTR)) {
    const key = m[1].toLowerCase();
    if (!(key in out)) out[key] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

function safeHref(value: string): string | null {
  const url = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return /^(?:https?:\/\/|mailto:|tel:)/i.test(url) ? url.replace(/ /g, '%20') : null;
}

const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

/** Images pasted into the editor, which Quill stores inside the body as
 *  data: URIs. Most mail clients refuse to show those, so the sender hosts
 *  each one and hands the resulting URL back through resolveImage. */
export function findDataImages(source: string): DataImage[] {
  const found = new Map<string, DataImage>();
  for (const token of tokenize(String(source ?? ''))) {
    if (typeof token === 'string' || token.closing || token.name !== 'img') continue;
    const src = parseAttrs(token.attrs).src ?? '';
    const data = DATA_IMAGE.exec(src);
    if (!data || found.has(src)) continue;
    found.set(src, {
      src,
      mime: data[1].toLowerCase() === 'image/png' ? 'image/png' : 'image/jpeg',
      base64: data[2],
    });
  }
  return [...found.values()];
}

export function richTextToEmail(source: string, opts: RichTextOptions = {}): RichText {
  const resolveImage = opts.resolveImage ?? ((src: string) => (isWebUrl(src) ? src : null));

  const html: string[] = [];
  const text: string[] = [];
  const open: string[] = [];        // emitted tags still waiting for their close
  const srcLists: string[] = [];    // <ul>/<ol> containers open in the source
  const links: { href: string; textAt: number }[] = [];
  let skip: string | null = null;   // inside a DROPPED element: ignore until it closes

  // The block being written. Blocks never nest here — opening one closes
  // whatever came before — and one that ends up empty is removed, which is
  // how the blank "<p><br></p>" lines Quill uses as spacers disappear (the
  // paragraph margin already provides the gap).
  // (`as`, not an annotation: both are reassigned from the closures below,
  // which the compiler can't see, so it would otherwise narrow them to null.)
  let block = null as { htmlAt: number; textAt: number; hasContent: boolean } | null;

  // Quill 2 writes bullets and numbers as <li data-list="…"> inside a single
  // <ol>, so the list in the output is opened per run of matching items.
  let list = null as { tag: 'ul' | 'ol'; htmlAt: number; count: number } | null;

  const pop = () => {
    const tag = open.pop()!;
    html.push(`</${tag}>`);
    if (tag === 'a') {
      const link = links.pop()!;
      const shown = link.href.replace(/^(?:mailto|tel):/i, '');
      if (!text.slice(link.textAt).join('').includes(shown)) text.push(` (${shown})`);
    }
    if (!(tag in BLOCKS) && tag !== 'li') return;
    if (block && !block.hasContent) {
      html.length = block.htmlAt;
      text.length = block.textAt;
    } else {
      text.push(tag === 'li' ? '\n' : '\n\n');
    }
    block = null;
  };
  const closeAll = () => { while (open.length) pop(); };
  const closeTo = (tag: string) => {
    if (!open.includes(tag)) return;
    while (open[open.length - 1] !== tag) pop();
    pop();
  };
  const closeList = () => {
    if (!list) return;
    closeAll();
    if (html.length === list.htmlAt + 1) html.length = list.htmlAt;   // every item was empty
    else { html.push(`</${list.tag}>`); text.push('\n'); }
    list = null;
  };
  const startBlock = (tag: string, openTag: string) => {
    block = { htmlAt: html.length, textAt: text.length, hasContent: false };
    html.push(openTag);
    open.push(tag);
  };

  for (const token of tokenize(String(source ?? ''))) {
    if (typeof token === 'string') {
      if (skip) continue;
      const decoded = decodeEntities(token);
      const blank = decoded.trim() === '';
      // Whitespace between blocks (the newline after a </p>) isn't content.
      if (blank && !open.length && (!html.length || BLOCK_END.test(html[html.length - 1]))) continue;
      html.push(escapeText(token));
      text.push(open.includes('pre') ? decoded : decoded.replace(/\s+/g, ' '));
      if (block && !blank) block.hasContent = true;
      continue;
    }

    const { name, closing, attrs: rawAttrs } = token;

    if (skip) {
      if (closing && name === skip) skip = null;
      continue;
    }

    if (DROPPED.has(name)) {
      if (!closing) skip = name;
      continue;
    }

    const tag = ALIAS[name] ?? name;

    if (closing) {
      if (tag === 'ul' || tag === 'ol') {
        srcLists.pop();
        if (!srcLists.length) closeList();
      } else {
        closeTo(tag);
      }
      continue;
    }

    if (tag === 'br') {
      html.push('<br />');
      text.push('\n');
    } else if (tag === 'img') {
      const attrs = parseAttrs(rawAttrs);
      const url = resolveImage(attrs.src ?? '');
      if (!url || !isWebUrl(url)) continue;
      html.push(`<img src="${escapeHtml(url)}" alt="${escapeHtml(attrs.alt ?? '')}" style="display:block;max-width:100%;height:auto;border:0;border-radius:8px;margin:8px 0;" />`);
      if (block) block.hasContent = true;
    } else if (tag === 'ul' || tag === 'ol') {
      srcLists.push(tag);
    } else if (tag === 'li') {
      const attrs = parseAttrs(rawAttrs);
      const kind = attrs['data-list'] === 'ordered' ? 'ol'
        : attrs['data-list'] ? 'ul'
        : srcLists[srcLists.length - 1] === 'ol' ? 'ol' : 'ul';
      closeAll();
      if (list?.tag !== kind) {
        closeList();
        list = { tag: kind, htmlAt: html.length, count: 0 };
        html.push(`<${kind} style="margin:0 0 16px;padding:0 0 0 24px;">`);
      }
      const indent = Math.min(
        Number(/\bql-indent-(\d)\b/.exec(attrs.class ?? '')?.[1] ?? 0) + Math.max(srcLists.length - 1, 0), 6);
      startBlock('li', `<li style="margin:0 0 4px ${indent * 24}px;">`);
      text.push('  '.repeat(indent) + (kind === 'ol' ? `${++list!.count}. ` : '- '));
    } else if (tag === 'a') {
      const href = safeHref(parseAttrs(rawAttrs).href ?? '');
      if (!href) continue;                            // keep the words, drop the link
      closeTo('a');
      links.push({ href, textAt: text.length });
      html.push(`<a href="${escapeHtml(href)}" ${LINK_ATTRS}>`);
      open.push('a');
    } else if (tag in BLOCKS) {
      if (open.includes('li')) continue;              // <li><p>…</p></li>: the item is the block
      closeAll();
      closeList();
      startBlock(tag, BLOCKS[tag]);
      if (tag === 'blockquote') text.push('> ');
    } else if (tag in INLINE) {
      html.push(INLINE[tag]);
      open.push(tag);
    }
  }

  closeAll();
  closeList();

  return {
    html: html.join(''),
    text: text.join('')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  };
}
