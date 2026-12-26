'use strict';

const { createApp, ref, computed, watch, nextTick, onMounted } = Vue;

// ─── PlantUML encoding ────────────────────────────────────────────────────────

function encodePlantUML(code) {
  if (typeof pako === 'undefined') return '';
  const data = new TextEncoder().encode(code);
  const compressed = pako.deflate(data, { level: 9 });
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
  let result = '';
  for (let i = 0; i < compressed.length; i += 3) {
    const b0 = compressed[i], b1 = compressed[i + 1] ?? 0, b2 = compressed[i + 2] ?? 0;
    result += chars[(b0 >> 2) & 0x3f];
    result += chars[((b0 << 4) | (b1 >> 4)) & 0x3f];
    result += chars[((b1 << 2) | (b2 >> 6)) & 0x3f];
    result += chars[b2 & 0x3f];
  }
  return result;
}

// ─── Markdown rendering ───────────────────────────────────────────────────────

// content文字列 → 描画済みinnerHTML（mermaidのSVG化まで完了した状態）のキャッシュ。
// Markdownタブは再訪のたびにmarked/KaTeX/mermaidを再実行すると重いため、同じ内容は
// 一度描画したHTMLを使い回す。mermaidはSVGとして確定済みなので再実行不要。
const markdownRenderCache = new Map();

// コード（``` と ~~~ のブロックと ` `）を避けて、ほかのところだけを fn で書き換える。
// コードの中の $ や ** を数式・太字にしないため。
const MD_CODE = /(^|\n)([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\3[`~]*[ \t]*(?=\n|$)|$)|(?<!`)(`+)(?!`)(?:(?!\n\n)[\s\S])*?[^`]\4(?!`)/g;
function outsideCode(src, fn) {
  let out = '', last = 0;
  for (const m of src.matchAll(MD_CODE)) {
    out += fn(src.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + fn(src.slice(last));
}

// 「**…（TWFE）**を」のように、記号で始まる・終わる太字が文字と隣り合うと、CommonMark では
// 太字にならず ** が残る。日本語に多いので、その場合だけ <strong> にする（ほかは marked に任せる）。
// 有意水準の星（0.05**）を表のセルをまたいで組にしないよう、| は含めない。
const MD_SYM = /[\p{P}\p{S}]/u, MD_WORD = /[^\s\p{P}\p{S}]/u;
function strongNextToWord(t) {
  return t.replace(/(?<![\\*])\*\*(?=[^\s*|])([^*\n|]*?[^\s*|])\*\*(?!\*)/g, (m, x, i, all) => {
    const before = all[i - 1] || ' ', after = all[i + m.length] || ' ';
    return (MD_SYM.test(x.at(-1)) && MD_WORD.test(after)) || (MD_SYM.test(x[0]) && MD_WORD.test(before))
      ? `<strong>${x}</strong>` : m;
  });
}

// 行内の数式 ($...$) を hold(中身) に置き換える。金額の $ と見分けるため、開いた $ のすぐ後と
// 閉じる $ のすぐ前に空白がなく、閉じた後に数字が続かないものを数式とみなす。
// 「$|t| = $2.05」「$COUNT$1.38」のような書き方は、英字だけか、数字で始まらず記号
// (\ = < > ^ _) があって日本語を (\text{} の外に) 含まなければ、数式とみなす。\$ はいつもドル記号 (数式の中でも)。
function replaceInlineMath(t, hold) {
  const re = /(?<!\\)\$((?:\\.|[^\n$\\])+)\$/g;
  let out = '', last = 0, m;
  while ((m = re.exec(t))) {
    const x = m[1], next = t[m.index + m[0].length] || '';
    const strict = !/^\s|(?<!\\)\s$/.test(x) && !/\d/.test(next);
    const loose = /^\s*[A-Za-z]\w*\s*$/.test(x) || (!/^\s*\d/.test(x) && /[\\=<>^_]/.test(x)
      && !/[　-ヿ一-鿿＀-￯]/.test(x.replace(/\\text\w*\{[^{}]*\}/g, '')));
    if (strict || loose) {
      out += t.slice(last, m.index) + hold(x);
      last = re.lastIndex;
    } else {
      re.lastIndex = m.index + 1;  // この $ は金額。次の $ から見直す
    }
  }
  return out + t.slice(last);
}

async function renderMarkdown(text, container) {
  if (!text || !container) return;

  marked.setOptions({ gfm: true, breaks: true });

  const mermaidBlocks = [];
  const mathBlocks = [];   // display math  $$...$$
  const mathInlines = [];  // inline math   $...$

  // Extract fenced code blocks and mermaid/plantuml first to avoid touching their content.
  // Then extract math blocks before marked.js can mangle them.

  let src = text.replace(/```mermaid\n([\s\S]*?)```/g, (_, code) => {
    const idx = mermaidBlocks.length;
    mermaidBlocks.push(code.trim());
    return `<div class="mermaid-placeholder" data-idx="${idx}"></div>`;
  });

  src = src.replace(/```plantuml\n([\s\S]*?)```/g, (_, code) => {
    const encoded = encodePlantUML(code.trim());
    return `<img src="https://www.plantuml.com/plantuml/svg/${encoded}" class="plantuml-img" alt="PlantUML diagram">`;
  });

  // Protect display math ($$...$$) from marked.js — must come before inline math.
  src = outsideCode(src, t => t.replace(/\$\$([\s\S]*?)\$\$/g, (_, math) => {
    const idx = mathBlocks.length;
    mathBlocks.push(math);
    return `<span class="math-display-placeholder" data-idx="${idx}"></span>`;
  }));

  // Protect inline math ($...$), leaving currency like $1,234 alone.
  src = outsideCode(src, t => replaceInlineMath(t, math => {
    const idx = mathInlines.length;
    mathInlines.push(math);
    return `<span class="math-inline-placeholder" data-idx="${idx}"></span>`;
  }));
  src = outsideCode(src, strongNextToWord);

  container.innerHTML = marked.parse(src);

  // 幅を超える表は、その表だけを横にスクロールする（枠の端の影は fitTable が付ける）
  container.querySelectorAll('table').forEach(table => {
    const frame = document.createElement('div');
    frame.className = 'table-frame';
    frame.innerHTML = '<div class="table-scroll"></div>';
    table.replaceWith(frame);
    frame.firstChild.append(table);
  });

  // Restore math placeholders and render with KaTeX directly.
  if (typeof katex !== 'undefined') {
    container.querySelectorAll('.math-display-placeholder').forEach(el => {
      const idx = parseInt(el.dataset.idx, 10);
      try {
        el.outerHTML = katex.renderToString(mathBlocks[idx], { displayMode: true, throwOnError: false });
      } catch (e) {
        el.outerHTML = `<code>$$${mathBlocks[idx]}$$</code>`;
      }
    });
    container.querySelectorAll('.math-inline-placeholder').forEach(el => {
      const idx = parseInt(el.dataset.idx, 10);
      try {
        el.outerHTML = katex.renderToString(mathInlines[idx], { displayMode: false, throwOnError: false });
      } catch (e) {
        el.outerHTML = `<code>$${mathInlines[idx]}$</code>`;
      }
    });
  } else if (typeof renderMathInElement !== 'undefined') {
    // Fallback: restore placeholders as raw delimiters and let auto-render handle them.
    container.querySelectorAll('.math-display-placeholder').forEach(el => {
      const idx = parseInt(el.dataset.idx, 10);
      const span = document.createElement('span');
      span.textContent = `$$${mathBlocks[idx]}$$`;
      el.replaceWith(span);
    });
    container.querySelectorAll('.math-inline-placeholder').forEach(el => {
      const idx = parseInt(el.dataset.idx, 10);
      const span = document.createElement('span');
      span.textContent = `$${mathInlines[idx]}$`;
      el.replaceWith(span);
    });
    try {
      renderMathInElement(container, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '$', right: '$', display: false },
        ],
        throwOnError: false,
      });
    } catch (e) {
      console.warn('KaTeX:', e);
    }
  }

  if (typeof mermaid !== 'undefined' && mermaidBlocks.length > 0) {
    mermaid.initialize({ startOnLoad: false, theme: 'default' });
    container.querySelectorAll('.mermaid-placeholder').forEach(placeholder => {
      const idx = parseInt(placeholder.dataset.idx, 10);
      const div = document.createElement('div');
      div.className = 'mermaid';
      div.textContent = mermaidBlocks[idx];
      placeholder.replaceWith(div);
    });
    await mermaid.run({ nodes: container.querySelectorAll('.mermaid') }).catch(() => {});
  }
}

// ─── Markdown renderer component ──────────────────────────────────────────────

// 式番号 (\tag) は KaTeX が枠の右端に置く (position: absolute; right: 0)。枠より長い式を
// 横スクロールにすると、番号が画面の幅の位置に残って式に重なる。枠にぎりぎり収まる式でも、
// 中央に置いた式の右端に番号が重なる。そこで、番号付きの式で「式の幅 + 両側に番号の分」が
// 枠を超えるものにだけ math-wide を付け、CSS で右に番号の場所を取る (はみ出す式は枠を式の
// 長さまで広げ、番号は式の後ろ = スクロールした先に出る)。
// 幅は表示されてから決まる (隠れたタブでは 0) ので、ResizeObserver で大きさが変わるたびに
// 測り直す。測れないとき (幅 0) は何もしない = 印なしの見え方に戻るだけ。
const MATH_TAG_SPACE_EM = 3.5;   // style.css の .math-wide の padding-right と揃える
function fitWideMath(el) {
  if (!el.isConnected || el.clientWidth === 0) return;
  const html = el.querySelector('.katex-html');
  if (!html || !html.querySelector(':scope > .tag')) return;
  let left = Infinity, right = -Infinity;
  for (const child of html.children) {
    if (child.classList.contains('tag')) continue;
    const r = child.getBoundingClientRect();
    if (r.width === 0) continue;
    left = Math.min(left, r.left);
    right = Math.max(right, r.right);
  }
  if (right < left) return;
  const tagSpace = parseFloat(getComputedStyle(html).fontSize) * MATH_TAG_SPACE_EM;
  el.classList.toggle('math-wide', (right - left) + 2 * tagSpace > el.clientWidth);
}

// 幅を超えた表の、続きのある側の端に影を出す印を付ける。数式のように背景で影を描くと、
// 見出しの行や縞の行の色に隠れるので、枠 (.table-frame) の端に重ねる。
function fitTable(scroller) {
  const rest = scroller.scrollWidth - scroller.clientWidth;
  scroller.parentElement.classList.toggle('more-left', rest > 1 && scroller.scrollLeft > 1);
  scroller.parentElement.classList.toggle('more-right', rest > 1 && scroller.scrollLeft < rest - 1);
}

const MarkdownRenderer = {
  template: '#tpl-markdown-renderer',
  props: { content: { type: String, default: '' } },
  mounted() { this.render(); },
  unmounted() { this.widthObserver?.disconnect(); },
  watch: {
    content() { nextTick(() => this.render()); },
  },
  methods: {
    async render() {
      const container = this.$refs.container;
      if (!container) return;
      if (!this.content) { container.innerHTML = ''; this.watchWidth(container); return; }
      const cached = markdownRenderCache.get(this.content);
      if (cached !== undefined) {
        container.innerHTML = cached;
      } else {
        await renderMarkdown(this.content, container);
        markdownRenderCache.set(this.content, container.innerHTML);
      }
      this.watchWidth(container);
    },
    watchWidth(container) {
      this.widthObserver?.disconnect();
      this.widthObserver = null;
      const tables = [...container.querySelectorAll('.table-scroll')];
      tables.forEach(el => el.addEventListener('scroll', () => fitTable(el), { passive: true }));
      if (typeof ResizeObserver === 'undefined') return;
      const displays = [...container.querySelectorAll('.katex-display')]
        .filter(el => el.querySelector('.katex-html > .tag'));
      if (!displays.length && !tables.length) return;
      // 印の付け外しで高さ (スクロールバー) が変わり、また呼ばれることがあるので、次の描画の前にまとめて測る。
      let pending = false;
      this.widthObserver = new ResizeObserver(() => {
        if (pending) return;
        pending = true;
        requestAnimationFrame(() => {
          pending = false;
          displays.forEach(fitWideMath);
          tables.forEach(fitTable);
        });
      });
      [...displays, ...tables].forEach(el => this.widthObserver.observe(el));
    },
  },
};

// ─── API ─────────────────────────────────────────────────────────────────────

// bibweb は起動ごとに instance ID を変え、全レスポンスの X-Bibweb-Instance ヘッダーに載せる。
// 最初に受け取った ID を以後のリクエストに付けて送り、違う ID が返ってきたら（= サーバーが
// 再起動され、別の DB を開いているかもしれない）再読み込みを促す画面を出す。
// 古い ID の付いたリクエストはサーバー側が 409 で拒むので、書き込みが別の DB に入ることはない。
let serverInstance = null;
const serverRestarted = ref(false);
const reloadPage = () => location.reload();

// 静的モード（GitHub Pages など。static-backend.js）では、/api/... をブラウザの中の
// SQLite で処理する。サーバーはないので instance ID の確かめもしない。
const STATIC = window.BIBWEB_STATIC || null;

async function apiFetch(url, opts = {}) {
  if (STATIC) return STATIC.fetch(url, opts);
  const headers = new Headers(opts.headers || {});
  if (serverInstance) headers.set('X-Bibweb-Instance', serverInstance);
  const r = await fetch(url, { ...opts, headers });
  const id = r.headers.get('X-Bibweb-Instance');
  if (id) {
    if (!serverInstance) serverInstance = id;
    else if (id !== serverInstance) serverRestarted.value = true;
  }
  return r;
}

// タブに戻ってきたときにも確かめる（操作する前に気づけるように）
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && serverInstance && !serverRestarted.value) {
    apiFetch('/api/whoami').catch(() => {});
  }
});

const api = {
  async getEntries() {
    return (await apiFetch('/api/entries')).json();
  },
  async getEntry(key) {
    return (await apiFetch(`/api/entries/${encodeURIComponent(key)}`)).json();
  },
  async getEntrySummary(key) {
    return (await apiFetch(`/api/entries/${encodeURIComponent(key)}/summary`)).json();
  },
  async getDb() {
    return (await apiFetch('/api/db')).json();
  },
  async exportBib(keys) {
    const r = await apiFetch('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys }),
    });
    return r.text();
  },
  async exportDb(keys) {
    const r = await apiFetch('/api/export/db', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys }),
    });
    return r.blob();
  },
  async updateField(citeKey, fieldKey, value) {
    return apiFetch(`/api/entries/${encodeURIComponent(citeKey)}/fields/${encodeURIComponent(fieldKey)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ field_value: value }),
    });
  },
  async deleteField(citeKey, fieldKey) {
    return apiFetch(`/api/entries/${encodeURIComponent(citeKey)}/fields/${encodeURIComponent(fieldKey)}`, {
      method: 'DELETE',
    });
  },
  async addField(citeKey, fieldKey, value) {
    const r = await apiFetch(`/api/entries/${encodeURIComponent(citeKey)}/fields`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ field_key: fieldKey, field_value: value }),
    });
    return r.json();
  },
  async updateExtra(id, value, note = null) {
    return apiFetch(`/api/extras/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extra_value: value, note }),
    });
  },
  async deleteExtra(id) {
    return apiFetch(`/api/extras/${id}`, { method: 'DELETE' });
  },
  async addExtra(citeKey, extraKey, value, note = null) {
    return apiFetch(`/api/entries/${encodeURIComponent(citeKey)}/extras`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extra_key: extraKey, extra_value: value, note }),
    });
  },
  async getTags() {
    return (await apiFetch('/api/tags')).json();
  },
  async addTag(citeKey, name) {
    return apiFetch(`/api/entries/${encodeURIComponent(citeKey)}/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  },
  async deleteTag(citeKey, name) {
    return apiFetch(`/api/entries/${encodeURIComponent(citeKey)}/tags/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
  },
  async getFigures(citeKey) {
    return (await apiFetch(`/api/entries/${encodeURIComponent(citeKey)}/figures`)).json();
  },
  async addFigure(citeKey, { label, memo, image_base64, image_mime }) {
    const r = await apiFetch(`/api/entries/${encodeURIComponent(citeKey)}/figures`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, memo, image_base64, image_mime }),
    });
    return r.json();
  },
  async updateFigure(id, label, memo) {
    return apiFetch(`/api/figures/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, memo }),
    });
  },
  async deleteFigure(id) {
    return apiFetch(`/api/figures/${id}`, { method: 'DELETE' });
  },
  async addFigureImage(id, { image_base64, image_mime }) {
    const r = await apiFetch(`/api/figures/${id}/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_base64, image_mime }),
    });
    return r.json();
  },
  async deleteFigureImage(imageId) {
    return apiFetch(`/api/figure-images/${imageId}`, { method: 'DELETE' });
  },
  async reorderFigures(citeKey, ids) {
    return apiFetch(`/api/entries/${encodeURIComponent(citeKey)}/figures/order`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
  },
  async bulkAddTag(keys, name) {
    return apiFetch('/api/tags/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys, name }),
    });
  },
  async setPriority(keys, priority) {
    return apiFetch('/api/priority', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys, priority }),
    });
  },
  async createEntry(citeKey, entryType, fields) {
    const r = await apiFetch('/api/entries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cite_key: citeKey, entry_type: entryType, fields }),
    });
    let body = {};
    try { body = await r.json(); } catch (_) { /* no body */ }
    return { status: r.status, body };
  },
};

// ─── BibTeX parsing (dependency-free; single entry) ───────────────────────────
// 元は ingest-paper (ingest_paper.html) の同種ロジックを移植・拡張したもの。
// bibweb は SQLite に直接書き込む設計のため、パースはここで完結させ bibtexparser には依存しない。

function stripTex(s) {
  return (s || '').replace(/\\[a-zA-Z]+/g, '').replace(/[{}\\~]/g, '').replace(/\s+/g, ' ').trim();
}

function foldAscii(s) {
  return (s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]/g, '');
}

const CJK_RE = /[぀-ヿ㐀-鿿･-ﾟ]/;

const CITEKEY_STOPWORDS = new Set(('a an the on of and or in for with to from at by into über under is are was were be been ' +
  'do does did can could should would what when why how which who whom whose this that these those toward towards ' +
  'some any all no not new note notes essay essays study studies evidence analysis approach').split(/\s+/));

function splitBibFields(body) {
  // "field = {...}, field2 = {...}" を波括弧の深さ・クォートを考慮してトップレベルのカンマで分割する
  const pairs = [];
  let depth = 0, inStr = false, start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"') inStr = !inStr;
    else if (!inStr && c === '{') depth++;
    else if (!inStr && c === '}') depth--;
    else if (!inStr && depth === 0 && c === ',') {
      pairs.push(body.slice(start, i));
      start = i + 1;
    }
  }
  const last = body.slice(start).trim();
  if (last) pairs.push(last);
  return pairs;
}

function parseBibValue(raw) {
  const s = raw.trim();
  if (s.startsWith('{')) {
    let depth = 0, end = -1;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '{') depth++;
      else if (s[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    return end >= 0 ? s.slice(1, end) : s;
  }
  if (s.startsWith('"')) {
    const end = s.lastIndexOf('"');
    return end > 0 ? s.slice(1, end) : s;
  }
  return s;
}

// 1エントリのみをパースする。先頭の @type{ から対応する閉じ波括弧までを見て、
// それ以降に残ったテキストは tail として返す（複数エントリ貼り付けの検出用）。
function parseBibEntry(text) {
  const s = text.trim();
  const head = /^@([a-zA-Z]+)\s*\{/.exec(s);
  if (!head) return null;
  const openIdx = head[0].length - 1;
  let depth = 0, endIdx = -1;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') { depth--; if (depth === 0) { endIdx = i; break; } }
  }
  if (endIdx < 0) return null;
  const inner = s.slice(openIdx + 1, endIdx);
  const commaIdx = inner.indexOf(',');
  if (commaIdx < 0) return null;
  const citeKey = inner.slice(0, commaIdx).trim();
  if (!citeKey) return null;
  const fields = {};
  for (const pair of splitBibFields(inner.slice(commaIdx + 1))) {
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    const key = pair.slice(0, eq).trim().toLowerCase();
    if (!key) continue;
    fields[key] = parseBibValue(pair.slice(eq + 1)).trim();
  }
  return { entry_type: head[1].toLowerCase(), cite_key: citeKey, fields, tail: s.slice(endIdx + 1) };
}

// ─── Title Case ────────────────────────────────────────────────────────────────

const TITLECASE_MINOR = new Set([
  'a', 'an', 'the', 'and', 'but', 'or', 'nor', 'as', 'at', 'by', 'for', 'from',
  'in', 'into', 'near', 'of', 'on', 'onto', 'per', 'to', 'with', 'up', 'via', 'vs',
]);

function capitalizeWord(w) {
  return w.split('-').map(part =>
    part.length ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase() : part
  ).join('-');
}

// "McDonald"・"O'Brien"のような姓は、CrossrefがALL CAPS/全部小文字で返すと大文字小文字の
// 混在情報が失われ、capitalizeWordで"Mcdonald"/"O'brien"のように潰れてしまう（mixed_case
// 判定は単語内の大文字小文字混在に依存するため、単語全体が単一の大文字小文字だと機能しない）。
// authorフィールド専用の後処理として、Mc/O'の直後の文字を再度大文字化する。
// Mac(Mackenzie等)は正当な非分割表記のバリエーションも多く誤検知のリスクが高いため対象外
// （titleフィールドの一般英単語を壊すリスクを避けるため、この関数はtitleには適用しない）。
const NAME_PREFIX_RE = /\b(Mc|O')([a-z])/g;

function fixNamePrefixCasing(s) {
  if (!s) return s;
  return s.replace(NAME_PREFIX_RE, (_, prefix, c) => prefix + c.toUpperCase());
}

// 単語ごとに先頭を大文字化する（冠詞・短い前置詞・等位接続詞は先頭/末尾以外なら小文字のまま）。
// {...} で囲まれた区間（BibTeXの大文字小文字保護）は中身に触れずそのまま残す。
// protectInitials=true の場合、1文字語（人名のミドルネーム等のイニシャル）は冠詞 'a' 等との
// 衝突による誤った小文字化の対象にしない（author フィールド向け）。
//
// {...} 保護区間の外にある単語について、大文字小文字の組みから2段階で判断する
// （辞書を使わずに "PCAOB" のような頭字語や "McDonald" のような固有名詞を壊さないための
// 措置）。
// 1. 全部小文字・全部大文字の入力は大文字小文字の情報が失われているため区別できず、
//    従来通り reflow（位置ベースの大文字化・冠詞小文字化）する。
// 2. それ以外（大文字小文字が混在）で、かつ先頭・末尾・冠詞類を除く語がほぼ全部大文字
//    始まりなら「すでに Title Case 化済み」とみなし、reflow を一切行わず元の表記を
//    そのまま尊重する。
// 3. 上記に該当しない混在ケース（センテンスケース等）は reflow するが、個々の単語が
//    「位置ベースの大文字化では再現できない組み」（capitalizeWord を適用すると変わって
//    しまう組み）を持つ場合は、その単語だけ reflow 対象から外して元の表記を保護する。
function toTitleCase(title, protectInitials) {
  if (!title) return title;
  const parts = title.split(/(\{[^{}]*\})/g);
  const wordRe = /[A-Za-z][A-Za-z'’]*/g;
  const words = [];
  for (const part of parts) {
    if (part.startsWith('{')) continue;
    words.push(...(part.match(wordRe) || []));
  }
  const totalWords = words.length;
  const allUpper = totalWords > 0 && words.every(w => w === w.toUpperCase());
  const allLower = totalWords > 0 && words.every(w => w === w.toLowerCase());
  const mixedCase = totalWords > 0 && !allUpper && !allLower;

  const contentIdxs = [];
  words.forEach((w, i) => {
    if (i !== 0 && i !== totalWords - 1 && !TITLECASE_MINOR.has(w.toLowerCase())) {
      contentIdxs.push(i);
    }
  });
  const looksTitleCased = mixedCase && contentIdxs.length > 0 &&
    contentIdxs.every(i => /[A-Z]/.test(words[i].charAt(0)));

  let seen = 0;
  return parts.map(part => {
    if (part.startsWith('{')) return part;
    return part.replace(wordRe, (w) => {
      seen++;
      if (looksTitleCased) return w;
      const lower = w.toLowerCase();
      if (mixedCase && w !== lower && w !== capitalizeWord(w)) return w;
      if (protectInitials && w.length === 1) return capitalizeWord(w);
      if (seen !== 1 && seen !== totalWords && TITLECASE_MINOR.has(lower)) return lower;
      return capitalizeWord(w);
    });
  }).join('');
}

// Crossref由来のtitle等には、XML由来の実体参照（&amp; 等）がデコードされないまま
// 残っていることがある。デコードしないと "M&amp;A" の "&" が単語境界として扱われ、
// "amp" が独立した単語として大文字化されて "M&Amp;A" のように壊れる。
const HTML_ENTITY_RE = /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g;
const HTML_NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeHtmlEntitiesOnce(s) {
  return s.replace(HTML_ENTITY_RE, (m, ent) => {
    if (ent[0] === '#') {
      const code = (ent[1] === 'x' || ent[1] === 'X')
        ? parseInt(ent.slice(2), 16)
        : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return HTML_NAMED_ENTITIES[ent] ?? m;
  });
}

// 一部の古いCrossrefレコード（例: 1940年代のTAR誌）は "&amp;amp;" のように二重エスケープ
// されているため、変化がなくなるまで繰り返しデコードする。
function decodeHtmlEntities(s, maxPasses = 5) {
  if (!s) return s;
  for (let i = 0; i < maxPasses; i++) {
    const next = decodeHtmlEntitiesOnce(s);
    if (next === s) break;
    s = next;
  }
  return s;
}

// Crossref由来のtitle等に混入するJATS系タグを処理してからタイトルケース化する。
// <scp>ACRONYM</scp> は大文字を維持すべき頭字語のマーカーなので {ACRONYM}（toTitleCaseの
// 大文字保護記法）に変換する。<i>/<sup>/<sub>/<b> 等の純粋な装飾タグは、除去時に単語が
// 連結しないよう空白に置換して除去する。
const SCP_TAG_RE = /<scp>([\s\S]*?)<\/scp>/gi;
const DECOR_TAG_RE = /<[^>]+>/g;

// "M&A"・"AT&T"・"R&D" のような、"&" で直接連結された略語は元の大文字小文字のまま保護する。
// 保護しないと "M&A" の "A" が単語境界（"&"）で独立した1単語とみなされ、冠詞 "a" と
// 衝突して誤って小文字化されてしまう（"M&a"）。既に {...} で保護済みの区間（<scp>由来など）
// は toTitleCase と同じ分割ロジックで除外し、二重に括弧を被せないようにする。
const AMP_ABBR_RE = /\b[A-Za-z]+&[A-Za-z]+\b/g;

function protectAmpAbbreviations(s) {
  return s.split(/(\{[^{}]*\})/g).map(part =>
    part.startsWith('{') ? part : part.replace(AMP_ABBR_RE, (m) => '{' + m + '}')
  ).join('');
}

// LaTeX上 "&" は表組みの列区切りに使う予約文字のため、実際にBibTeX/LaTeXでタイプセット
// する前提でここでエスケープしてDBに格納する（表示・エクスポートのどちらでもそのまま
// 使える値にする）。既に "\&" とエスケープ済みの箇所（手入力等）は二重エスケープしない
// よう対象外にする。
const UNESCAPED_AMP_RE = /(?<!\\)&/g;

function escapeAmpersand(s) {
  return s.replace(UNESCAPED_AMP_RE, '\\&');
}

function cleanText(raw) {
  if (!raw) return raw;
  let s = decodeHtmlEntities(raw);
  s = s.replace(SCP_TAG_RE, (_, inner) => '{' + inner + '}');
  s = protectAmpAbbreviations(s);
  s = escapeAmpersand(s);
  s = s.replace(DECOR_TAG_RE, ' ').replace(/\s+/g, ' ').trim();
  return s;
}

function cleanAndTitleCase(raw, protectInitials) {
  if (!raw) return raw;
  return toTitleCase(cleanText(raw), protectInitials);
}

// Crossrefの生データ自体の誤記を人手で確認・修正した例外リスト（DOI小文字→正しいauthor値）。
// 辞書ベースで姓を一般的に正規化する運用は誤検知リスクが高いため不採用（DECISIONS.md参照）だが、
// 個別に人手で確認済みのケースはDOIをキーにピンポイントで上書きする。scripts/titlecase.py の
// MANUAL_AUTHOR_OVERRIDESと同一内容、同期して保守すること。
const MANUAL_AUTHOR_OVERRIDES = {
  '10.2308/tar-4488012': "Hendrickson, Harvey S. and McIntyre, Edward V.", // Crossref生データは"MCLNTYRE"(lとIの誤字)。2026-08-20確認
  '10.1093/rfs/hhz132': "Jayaraman, Sudarshan and Wu, Joanna Shuang", // Crossref生データは姓"Shuang Wu"・名"Joanna"（ほかの論文は姓Wu）。2026-11-10確認
  // 2026-12-16 追加: CAR 2019〜2021 の会議論文で Crossref の著者に討論者が入っている 22 本（討論者を外した値。
  // 石川さんの調べ journal_feedback/docs/for_ohsu/2026-12-06_discussant_authors/、ヒトが修正を決定）。cite_key は変えない
  '10.1111/1911-3846.12490': "Bauer, Tim D. and Estep, Cassandra",
  '10.1111/1911-3846.12479': "Cade, Nicole L. and Koonce, Lisa and Mendoza, Kim I.",
  '10.1111/1911-3846.12489': "Garrett, Jace B. and Livingston, Jeffrey A. and Tayler, William B.",
  '10.1111/1911-3846.12480': "Glover, Steven M. and Taylor, Mark H. and Wu, Yi‐Jing",
  '10.1111/1911-3846.12482': "Hannan, R. Lynn and McPhee, Gregory P. and Newman, Andrew H. and Tafkov, Ivo D.",
  '10.1111/1911-3846.12485': "Kallunki, Jenni and Kallunki, Juha‐Pekka and Niemi, Lasse and Nilsson, Henrik",
  '10.1111/1911-3846.12481': "Kim, Jaewoo and McGuire, Sean T. and Savoy, Steven and Wilson, Ryan",
  '10.1111/1911-3846.12475': "Lin, Steve and Riccardi, William N. and Wang, Changjiang",
  '10.1111/1911-3846.12484': "Lynch, Daniel and Romney, Miles and Stomberg, Bridget and Wangerin, Daniel",
  '10.1111/1911-3846.12486': "Reid, Lauren C. and Carcello, Joseph V. and Li, Chan and Neal, Terry L.",
  '10.1111/1911-3846.12525': "Wahid, Aida Sijamic and Welch, Kyle",
  '10.1111/1911-3846.12572': "Badia, Marc and Duro, Miguel and Jorgensen, Bjorn N. and Ormazabal, Gaizka",
  '10.1111/1911-3846.12585': "Barker, Richard and Penman, Stephen",
  '10.1111/1911-3846.12581': "Drymiotes, George and Lin, Haijin",
  '10.1111/1911-3846.12524': "Elliott, W. Brooke and Grant, Stephanie M. and Hobson, Jessen L.",
  '10.1111/1911-3846.12530': "Ge, Weili and Matsumoto, Dawn and Wang, Emily Jing and Zhang, Jenny Li",
  '10.1111/1911-3846.12586': "Guggenmos, Ryan D.",
  '10.1111/1911-3846.12601': "Joshi, Preetika and Outslay, Edmund and Persson, Anh",
  '10.1111/1911-3846.12569': "Maksymov, Eldar and Pickerd, Jeffrey and Lowe, D. Jordan and Peecher, Mark E. and Reffett, Andrew",
  '10.1111/1911-3846.12624': "Biggerstaff, Lee E. and Cicero, David C. and Goldie, Brad and Reid, Lauren C.",
  '10.1111/1911-3846.12625': "Bills, Kenneth L. and Hayne, Christie and Stein, Sarah E.",
  '10.1111/1911-3846.12638': "Li, Bin and Siciliano, Gianfranco and Venkatachalam, Mohan",
  // 2026-12-16 追加: Crossref 生データの姓 "Watanabel" は誤記（ヒトが確認）
  '10.1016/j.pacfin.2020.101298': "Sakawa, Hideaki and Watanabe, Naoki and Yamada, Akihiro and Duppati, Geeta",
  '10.1111/j.1540-6261.2009.01447.x': "DellaVigna, Stefano and Pollet, Joshua M.", // Crossref生データは全部大文字"DELLAVIGNA"でtitle case化すると"Dellavigna"になる。2026-12-17確認
};

function applyManualAuthorOverride(doi, authorField) {
  if (!doi) return authorField;
  const override = MANUAL_AUTHOR_OVERRIDES[doi.trim().toLowerCase()];
  return override || authorField;
}

// author フィールド("Family, Given and Family, Given...")は、著者ごとに
// family/given を個別にtitle case化してから結合する。全体を1つの文字列として
// toTitleCase に通すと、Crossref由来のデータでfamily nameだけALL CAPSに
// なっているケース(例: "STUBER, Sarah B.")が、他の著者の混在ケースの影響で
// 「既にTitle Case済み」と誤判定され、ALL CAPSのfamily nameがそのまま
// 素通りしてしまう(かえって悪化する)。著者・family/given単位で判定すれば、
// 単独のALL CAPS語は正しくreflow対象になる。
function formatAuthorField(raw) {
  if (!raw) return raw;
  const cleaned = cleanText(raw);
  const authors = cleaned.split(/\s+and\s+/).map(entry => {
    const idx = entry.indexOf(', ');
    if (idx === -1) return fixNamePrefixCasing(toTitleCase(entry, true));
    const family = entry.slice(0, idx);
    const given = entry.slice(idx + 2);
    return `${fixNamePrefixCasing(toTitleCase(family, false))}, ${fixNamePrefixCasing(toTitleCase(given, true))}`;
  });
  return authors.join(' and ');
}

// ─── citekey 生成 ────────────────────────────────────────────────────────────────
// 形式: {姓1}_{姓2}_..._{姓N}_{年}_{タイトル要約語}
// 5名以上の共著は「第一著者_EtAl」に短縮。yomi があれば著者部分としてそれを優先使用
// （bibweb の yomi はひらがな。無ければ author の生の文字＝漢字等をそのまま使う）。

function authorSurname(name) {
  const n = stripTex(name).trim();
  if (!n) return '';
  if (n.includes(',')) return n.split(',')[0].trim();
  const parts = n.split(/\s+/);
  return parts[parts.length - 1];
}

function citekeyAuthorSegment(fields) {
  const yomi = (fields.yomi || '').trim();
  if (yomi) return yomi.replace(/\s+/g, '');
  const authorField = fields.author || '';
  const authors = stripTex(authorField).split(/\s+and\s+/i).map(a => a.trim()).filter(Boolean);
  if (!authors.length) return 'anon';
  const surnames = authors.map(authorSurname).filter(Boolean);
  if (!surnames.length) return 'anon';
  const cleaned = surnames.map(s => CJK_RE.test(s) ? s : foldAscii(s)).filter(Boolean);
  if (!cleaned.length) return 'anon';
  if (cleaned.length > 4) return cleaned[0] + '_EtAl';
  return cleaned.join('_');
}

function citekeyTitleWord(titleField) {
  const raw = stripTex(titleField);
  if (CJK_RE.test(raw)) {
    return raw.replace(/[^぀-ヿ㐀-鿿･-ﾟA-Za-z0-9]+/g, '').slice(0, 8);
  }
  const words = raw.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (const w of words) {
    if (w.length < 2) continue;
    if (/^\d+$/.test(w)) continue;
    if (CITEKEY_STOPWORDS.has(w)) continue;
    return foldAscii(w);
  }
  return words.length ? foldAscii(words[0]) : '';
}

function makeCitekey(fields, existingKeys) {
  const author = citekeyAuthorSegment(fields);
  const yearRaw = stripTex(fields.year || '');
  const year = (/\d{4}/.exec(yearRaw) || ['nd'])[0];
  const word = citekeyTitleWord(fields.title || '');
  const base = [author, year, word].filter(Boolean).join('_');
  if (!existingKeys.has(base)) return base;
  for (const c of 'abcdefghijklmnopqrstuvwxyz') {
    const candidate = base + '_' + c;
    if (!existingKeys.has(candidate)) return candidate;
  }
  return base + '_dup';
}

// ─── 類似エントリ検出 ─────────────────────────────────────────────────────────────
// bibdb の `dedup`（DOI完全一致 or 正規化タイトルの SequenceMatcher 類似度）と同じ基準を採用。
// 著者名・年度は表記揺れに弱いためスコアには使わず、候補の付随情報としてのみ表示する。

function findLongestMatch(a, b, aLo, aHi, bLo, bHi) {
  let bestI = aLo, bestJ = bLo, bestSize = 0;
  let j2len = new Map();
  for (let i = aLo; i < aHi; i++) {
    const newJ2len = new Map();
    for (let j = bLo; j < bHi; j++) {
      if (a[i] === b[j]) {
        const k = (j2len.get(j - 1) || 0) + 1;
        newJ2len.set(j, k);
        if (k > bestSize) {
          bestI = i - k + 1;
          bestJ = j - k + 1;
          bestSize = k;
        }
      }
    }
    j2len = newJ2len;
  }
  return [bestI, bestJ, bestSize];
}

function collectMatchingBlocks(a, b, aLo, aHi, bLo, bHi, out) {
  const [i, j, k] = findLongestMatch(a, b, aLo, aHi, bLo, bHi);
  if (k === 0) return;
  if (aLo < i && bLo < j) collectMatchingBlocks(a, b, aLo, i, bLo, j, out);
  out.push(k);
  if (i + k < aHi && j + k < bHi) collectMatchingBlocks(a, b, i + k, aHi, j + k, bHi, out);
}

// Python の difflib.SequenceMatcher(None, a, b).ratio() と同じ定義（autojunk判定は省略）
function sequenceRatio(a, b) {
  if (!a.length && !b.length) return 1;
  const blocks = [];
  collectMatchingBlocks(a, b, 0, a.length, 0, b.length, blocks);
  const matches = blocks.reduce((sum, k) => sum + k, 0);
  return (2 * matches) / (a.length + b.length);
}

function normalizeForSimilarity(text) {
  return (text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function normalizeDoi(doi) {
  const t = trimDoi(doi || '');
  return t ? t.toLowerCase() : '';
}

const SIMILARITY_THRESHOLD = 0.9; // bibdb dedup の既定閾値と揃える

function findSimilarEntries(fields, existingEntries) {
  const doi = normalizeDoi(fields.doi);
  const normTitle = normalizeForSimilarity(fields.title || '');
  const candidates = [];
  for (const e of existingEntries) {
    const eDoi = normalizeDoi(e.doi);
    if (doi && eDoi && doi === eDoi) {
      candidates.push({ entry: e, reason: 'DOI一致', score: 1 });
      continue;
    }
    if (normTitle && e.title) {
      const sim = sequenceRatio(normTitle, normalizeForSimilarity(e.title));
      if (sim >= SIMILARITY_THRESHOLD) {
        candidates.push({ entry: e, reason: `タイトル類似度 ${sim.toFixed(2)}`, score: sim });
      }
    }
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 5);
}

// ─── DOI / Crossref ─────────────────────────────────────────────────────────────

function trimDoi(d) {
  return (d || '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/[.,;:)\]'"]+$/, '').trim();
}

// ─── 手で入力して登録（DOI も BibTeX もない文献） ──────────────────────────────────
// 項目を埋めるだけで、BibTeX からの登録と同じ形（entry_type・fields）を作る。
// 著者・編者は 1 行に 1 人で受け、" and " でつなぐ。名前は BibTeX の読み方のまま
// 書き換えない（カンマがあれば前が姓、なければ最後の語が姓。「太郎 田中」と
// 「田中, 太郎」は同じ人）。日本語の「姓 名」を勝手に直すと、正しく書いた名前が
// 化けるため。代わりに入力欄の下に、どう読み取ったか（姓・名）を出す。

const MANUAL_FIELDS = {
  author:       { label: '著者', multiline: true, hint: '1 行に 1 人。「姓, 名」の形（例: 田中, 太郎 / Smith, John）。カンマがないと最後の語を姓とみなします' },
  title:        { label: 'タイトル', required: true },
  year:         { label: '年', hint: '例: 2024' },
  journal:      { label: '雑誌名' },
  volume:       { label: '巻' },
  number:       { label: '号' },
  pages:        { label: 'ページ', hint: '例: 1--20' },
  booktitle:    { label: '書名' },
  editor:       { label: '編者', multiline: true, hint: '1 行に 1 人。「姓, 名」の形' },
  publisher:    { label: '出版社' },
  school:       { label: '大学' },
  institution:  { label: '発行機関' },
  howpublished: { label: '媒体・発行元' },
  url:          { label: 'URL' },
  doi:          { label: 'DOI', hint: 'あれば' },
};

// fields: [key] か [key, その種類での呼び名]
const MANUAL_ENTRY_TYPES = [
  { value: 'article',       label: '雑誌論文・紀要 (article)',        fields: [['journal'], ['volume'], ['number'], ['pages']] },
  { value: 'book',          label: '本 (book)',                       fields: [['publisher']] },
  { value: 'incollection',  label: '本の中の章 (incollection)',       fields: [['booktitle'], ['editor'], ['publisher'], ['pages']] },
  { value: 'inproceedings', label: '学会の予稿 (inproceedings)',      fields: [['booktitle', '予稿集・学会名'], ['pages']] },
  { value: 'phdthesis',     label: '博士論文 (phdthesis)',            fields: [['school']] },
  { value: 'mastersthesis', label: '修士論文 (mastersthesis)',        fields: [['school']] },
  { value: 'techreport',    label: '報告書・ワーキングペーパー (techreport)', fields: [['institution'], ['number', '番号']] },
  { value: 'misc',          label: 'その他・Web ページ (misc)',        fields: [['howpublished']] },
];

function manualFieldList(entryType) {
  const def = MANUAL_ENTRY_TYPES.find(t => t.value === entryType) || MANUAL_ENTRY_TYPES[MANUAL_ENTRY_TYPES.length - 1];
  const keys = [['author'], ['title'], ['year'], ...def.fields, ['url'], ['doi']];
  return keys.map(([key, label]) => ({ key, ...MANUAL_FIELDS[key], label: label || MANUAL_FIELDS[key].label }));
}

function emptyManualForm(entryType = 'article') {
  const form = { entry_type: entryType };
  for (const key of Object.keys(MANUAL_FIELDS)) form[key] = '';
  return form;
}

function splitManualNames(text) {
  // 全角のカンマ・空白は半角にそろえる（読み方は変えない）
  return (text || '').split(/\n|;|；/).map(n => n.replace(/，/g, ',').replace(/　/g, ' ').trim()).filter(Boolean)
    .map(n => n.replace(/\s*,\s*/, ', ').replace(/\s+/g, ' '));
}

function joinManualNames(text) {
  return splitManualNames(text).join(' and ');
}

// BibTeX の読み方で、1 人ごとの姓と名を返す（入力欄の下に出す確認用）
function readManualNames(text) {
  return splitManualNames(text).map(n => {
    const idx = n.indexOf(',');
    if (idx >= 0) return { family: n.slice(0, idx).trim(), given: n.slice(idx + 1).trim(), comma: true };
    const parts = n.split(' ');
    return { family: parts[parts.length - 1], given: parts.slice(0, -1).join(' '), comma: false };
  });
}

function manualFormToFields(form) {
  const fields = {};
  for (const { key } of manualFieldList(form.entry_type)) {
    let v = (form[key] || '').trim();
    if (!v) continue;
    if (key === 'author' || key === 'editor') v = joinManualNames(v);
    if (key === 'doi') v = trimDoi(v);
    if (v) fields[key] = v;
  }
  return fields;
}

async function fetchCrossrefBibtex(doiOrUrl) {
  const doi = trimDoi(doiOrUrl);
  if (!doi) throw new Error('DOI が空です');
  const url = 'https://api.crossref.org/works/' + encodeURIComponent(doi) + '/transform/application/x-bibtex';
  const r = await fetch(url);
  if (!r.ok) throw new Error('Crossref HTTP ' + r.status + (r.status === 404 ? '（DOI が見つかりません）' : ''));
  return (await r.text()).trim();
}

// ─── Fuzzy search (fzf-style) ────────────────────────────────────────────────

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// str・pattern がすでに小文字化済みの場合のコア実装。18,000件規模のリストを
// 1キー入力ごとに全走査する searchResults computed から使う場合、entry側の
// toLowerCase() をここで毎回やり直すと重いため、事前計算済みの文字列を渡せるようにする
// （decorateEntryForSearch 参照）。
function fuzzyMatchLower(patLower, strLower) {
  const positions = [];
  let pi = 0, score = 0, consecutive = 0, lastSi = -1;

  for (let si = 0; si < strLower.length && pi < patLower.length; si++) {
    if (strLower[si] === patLower[pi]) {
      consecutive = (lastSi === si - 1) ? consecutive + 1 : 1;
      const wordStart = si === 0 || /[\s\-_\/\.]/.test(strLower[si - 1]);
      score += consecutive * 2 + (wordStart ? 8 : 1);
      positions.push(si);
      lastSi = si;
      pi++;
    }
  }
  return pi === patLower.length ? { score, positions } : null;
}

function fuzzyMatch(pattern, str) {
  return fuzzyMatchLower(pattern.toLowerCase(), str.toLowerCase());
}

function highlight(str, positions) {
  const posSet = new Set(positions);
  return [...str].map((ch, i) => {
    const e = escapeHtml(ch);
    return posSet.has(i) ? `<mark>${e}</mark>` : e;
  }).join('');
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const MD_KEY_LABELS = {
  'md.full':    'フル論文',
  'md.full.ja': 'フル論文（日本語）',
  'md.digest':  'ダイジェスト',
};

// local_extras（DBファイルの置き場所に紐づくローカル限定データ。extrasには入れない）の
// extra_key ごとの表示ラベル。未知の key はそのまま表示する。
const LOCAL_FILE_KEY_LABELS = {
  'pdf_path': 'PDFを開く',
};

function localFileLabel(key) {
  return LOCAL_FILE_KEY_LABELS[key] ?? key;
}

function localFileUrl(citeKey, extraKey) {
  return `/api/entries/${encodeURIComponent(citeKey)}/local-file/${encodeURIComponent(extraKey)}`;
}

function mdKeyLabel(key) {
  return MD_KEY_LABELS[key] ?? key;
}

function fileLabel(url) {
  try {
    const pathname = new URL(url).pathname;
    const last = pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : url;
  } catch {
    return url;
  }
}

function firstAuthor(author) {
  if (!author) return '';
  return author.split(/\s+and\s+/i)[0].trim();
}

// searchResults computed はキー入力のたびに全エントリを曖昧検索で走査するため、
// entry.title.toLowerCase() 等を都度呼ぶコストがそのまま毎回乗ってしまう。
// エントリ取得・更新のタイミングで一度だけ小文字化しておき、検索時は使い回す。
function decorateEntryForSearch(e) {
  e._lcCiteKey = (e.cite_key || '').toLowerCase();
  e._lcTitle   = (e.title    || '').toLowerCase();
  e._lcAuthor  = (e.author   || '').toLowerCase();
  e._lcYomi    = (e.yomi     || '').toLowerCase();
  return e;
}

function downloadBlob(content, filename, type = 'text/plain') {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ─── App ─────────────────────────────────────────────────────────────────────

const app = createApp({
  components: { MarkdownRenderer },

  setup() {
    // ── State ──────────────────────────────────────────────────────────────
    const entries       = ref([]);
    const selectedEntry = ref(null);
    const searchQuery   = ref('');
    // 曖昧検索は18,000件規模だと1文字ごとの全走査が体感できるほど重いため、
    // 検索ボックス自体は即時反映（v-model）にしたまま、実際に走査する側だけ
    // わずかにデバウンスする（入力の遅延感は出ないが、走査回数は大きく減る）。
    const debouncedSearchQuery = ref('');
    let searchDebounceTimer = null;
    watch(searchQuery, (val) => {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => { debouncedSearchQuery.value = val; }, 120);
    });
    const checkedKeys   = ref(new Set());
    const activeTab     = ref('info');
    const activeMdKey   = ref(null);
    const dbPath        = ref('');

    // Sort mode
    const sortMode      = ref('author');  // 'author' | 'added_at'

    // Scroll position memory
    const digestScrollMap = new Map(); // cite_key → scrollTop
    const digestPanelRef  = ref(null);

    // 選択中のみ表示（サイドバーツールバー）: タグ・検索・詳細検索を切り替えながら
    // チェックを積み重ねたあと、18,000件の中からチェック済みだけを見つけ直すのが
    // 大変なため、母集団をチェック済みだけに絞るトグル。チェックが0件になったら
    // 自動でOFFに戻す（空リストのままONが残るのを避ける）。
    const showCheckedOnly = ref(false);

    // Tag filter (sidebar)
    const allTags       = ref([]);   // [{name, count}]
    const tagFilterOpen = ref(false);
    const selectedTags  = ref(new Set());

    // 優先度（extras の priority。-1 以上の整数で、何も付けていなければ 0）。一覧は
    // 下限〜上限の範囲で絞る。既定は 0 以上で、-1 の文献は出さない。
    const signed = n => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
    const PRIORITY_CHOICES  = [-1, 0, 1, 2];
    const priorityMin       = ref(0);
    const priorityMax       = ref(null);  // null = 上限なし（選択欄にはいちばん大きい値を出す）
    const bulkPriorityInput = ref('');

    // スマホの画面: 詳細検索・タグ・優先度・並び順を 1 行に畳み、一覧を広く見せる。
    // 畳んでいても、効いている条件は行の中に出す（絞ったまま忘れないように）。
    const mobileFiltersOpen = ref(false);

    // 詳細検索（sidebar、既定は折りたたみ）: title/author/year/journal を個別指定して
    // 絞り込む。フィールドをまたぐ組み合わせは常にAND、フィールド内の記法（|=OR、
    // 半角スペース=AND）は matchesAdvancedFilters 側のコメント参照。ここで母集団を
    // 絞ってから通常の曖昧検索をかけられるようにする。
    const advSearchOpen = ref(false);
    const advFilters     = ref({ title: '', author: '', year: '', journal: '' });

    // 一覧の仮想スクロール: 18,000件規模だと全件をDOMに描画するのが体感で一番重いため、
    // スクロール中に見えている範囲＋オーバースキャン分だけ <li> を描画する。
    // 行の高さはタグの有無等で可変なので、実測してキャッシュし、以後はキャッシュ値
    // （未計測なら DEFAULT_ROW_HEIGHT）を使ってオフセットを計算する。
    const listViewportRef = ref(null);
    const scrollTop       = ref(0);
    const viewportHeight  = ref(0);
    const rowHeights      = new Map();  // cite_key → 実測高さ(px)。描画には使うがVueリアクティブ対象外。
    const heightsVersion  = ref(0);     // rowHeights 更新をcomputedに伝えるためのトリガ
    const DEFAULT_ROW_HEIGHT = 76;
    const ROW_OVERSCAN = 10;
    let heightsBumpScheduled = false;
    let listResizeObserver = null;

    // Tag editing (Tags tab)
    const newTagInput   = ref('');

    // Bulk tag (sidebar footer)
    const bulkTagInput  = ref('');

    // Fields edit mode
    const fieldsEditMode   = ref(false);

    // Editing: fields
    const editingFieldKey  = ref(null);
    const editingFieldVal  = ref('');
    const showNewField     = ref(false);
    const newFieldKey      = ref('');
    const newFieldVal      = ref('');

    // Editing: extras
    const editingExtraId   = ref(null);
    const editingExtraVal  = ref('');
    const editingExtraNote = ref('');
    const showNewExtra     = ref(false);
    const newExtraKey      = ref('');
    const newExtraVal      = ref('');
    const newExtraNote     = ref('');

    // Info タブ: md.* クイック追加
    const showMdAdd  = ref(false);
    const mdAddKey   = ref('md.digest');
    const mdAddVal   = ref('');
    const mdAddNote  = ref('');
    const mdAddBusy  = ref(false);

    // Info タブ: ファイルリンク追加・備考編集
    const newFileUrl        = ref('');
    const newFileNote       = ref('');
    const editingFileNoteId  = ref(null);
    const editingFileNoteVal = ref('');

    // 図表メモ (Figures タブ)
    const figures             = ref([]);   // 選択中エントリの図表メモ一覧（sort_order順）
    const figureBusy          = ref(false);
    const figuresPanelRef     = ref(null);
    const editingFigureId     = ref(null);
    const editingFigureLabel  = ref('');
    const editingFigureMemo   = ref('');
    const lightboxFigureId    = ref(null);

    // カスタムビュー（外部HTMLを別タブで表示）
    const customViewFileInputRef = ref(null);

    // Add entry (新規登録)
    const showAddEntry      = ref(false);
    const addDoiInput       = ref('');
    const addBibText        = ref('');
    const addParsed         = ref(null);   // { entry_type, cite_key, fields: {...} }
    const addBusy           = ref(false);
    const addError          = ref('');
    const addMultiWarn      = ref(false);
    const addCitekeyTouched = ref(false);
    const newAddFieldKey    = ref('');
    const newAddFieldVal    = ref('');
    const addManual         = ref(false);  // 項目を手で入力する画面か
    const manualForm        = ref(emptyManualForm());
    const manualFieldDefs   = computed(() => manualFieldList(manualForm.value.entry_type));
    const manualNameReads   = computed(() => ({
      author: readManualNames(manualForm.value.author),
      editor: readManualNames(manualForm.value.editor),
    }));

    // スマホ（静的モードだけ）: 一覧と文献の画面を切り替える 1 列の画面にする
    const isMobile = ref(false);
    if (STATIC && window.matchMedia) {
      const mq = window.matchMedia('(max-width: 760px)');
      isMobile.value = mq.matches;
      mq.addEventListener('change', (e) => { isMobile.value = e.matches; });
    }

    // DB の読み直し（サーバーモード。ほかから DB を書いたとき用）
    const reloading = ref(false);

    // ── Computed ───────────────────────────────────────────────────────────

    // 詳細検索の記法: フィールドをまたぐ組み合わせは常にAND（トグルなし）。
    // 各フィールド内は「|」でOR、半角スペースでAND（例: 著者欄 "Smith | Tanaka" は
    // どちらか、"Smith Tanaka" は共著）。author フィールドは "姓, 名" 形式でカンマを
    // 使っているため、区切り文字はカンマではなく「|」を採用している。
    function matchesTextField(filterRaw, lcHaystack) {
      const groups = filterRaw.split('|').map(g => g.trim().toLowerCase()).filter(Boolean);
      return groups.some(group =>
        group.split(/\s+/).filter(Boolean).every(term => lcHaystack.includes(term))
      );
    }

    // year は共著のような「両方」があり得ないため、フィールド内もスペースAND扱いはせず
    // 「|」区切りのOR（各要素は単発値 or "2015-2020" 範囲、前後どちらかを省略した
    // "2020-"（以降すべて）・"-2020"（以前すべて）も可）のみを受け付ける。
    function matchesYearGroup(yf, entryYear) {
      const rangeMatch = /^(\d{4})?\s*-\s*(\d{4})?$/.exec(yf);
      if (rangeMatch) {
        const ey = parseInt((entryYear || '').match(/\d+/)?.[0] ?? '', 10);
        if (!Number.isFinite(ey)) return false;
        const [, fromS, toS] = rangeMatch;
        if (fromS && ey < parseInt(fromS, 10)) return false;
        if (toS && ey > parseInt(toS, 10)) return false;
        return true;
      }
      return (entryYear || '').includes(yf);
    }

    function matchesYearFilter(yearFilterRaw, entryYear) {
      const groups = yearFilterRaw.split('|').map(g => g.trim()).filter(Boolean);
      return groups.some(g => matchesYearGroup(g, entryYear));
    }

    const advActiveCount = computed(() =>
      Object.values(advFilters.value).filter(v => v.trim()).length
    );

    function matchesAdvancedFilters(e) {
      const f = advFilters.value;
      const checks = [];
      if (f.title.trim())   checks.push(matchesTextField(f.title, e._lcTitle));
      if (f.author.trim())  checks.push(matchesTextField(f.author, e._lcAuthor));
      if (f.journal.trim()) checks.push(matchesTextField(f.journal, (e.journal || '').toLowerCase()));
      if (f.year.trim())    checks.push(matchesYearFilter(f.year, e.year));
      return checks.every(Boolean);
    }

    function clearAdvFilters() {
      advFilters.value = { title: '', author: '', year: '', journal: '' };
    }

    // 優先度以外の条件に合う文献。優先度の絞り込みで外れた件数を出せるように分けてある。
    const matchedResults = computed(() => {
      // 0. 選択中のみ表示
      let pool = entries.value;
      if (showCheckedOnly.value) {
        pool = pool.filter(e => checkedKeys.value.has(e.cite_key));
      }

      // 1. Tag filter (AND)
      if (selectedTags.value.size > 0) {
        pool = pool.filter(e => {
          const etags = new Set(e.tags ?? []);
          return [...selectedTags.value].every(t => etags.has(t));
        });
      }

      // 2. 詳細検索（title/author/year/journal・AND/OR）で母集団を絞る。
      //    ここで絞ってから曖昧検索をかけるので、詳細検索を使うほど3の走査コストも下がる。
      if (advActiveCount.value > 0) {
        pool = pool.filter(matchesAdvancedFilters);
      }

      // 3. Fuzzy search（デバウンス済みクエリを使用。事前計算済みの小文字化文字列で走査する）
      const q = debouncedSearchQuery.value.trim();
      if (!q) {
        const sorted = sortMode.value === 'added_at'
          ? [...pool].sort((a, b) => (b.added_at || '').localeCompare(a.added_at || ''))
          : pool;  // 'author': サーバー返却順（著者アルファベット順）をそのまま使う
        return sorted.map(e => ({
          entry: e,
          score: 0,
          hl: {
            cite_key: escapeHtml(e.cite_key || ''),
            title:    escapeHtml(e.title    || ''),
            author:   escapeHtml(firstAuthor(e.author || '')),
          },
        }));
      }

      const patLower = q.toLowerCase();
      return pool
        .map(e => {
          const km = fuzzyMatchLower(patLower, e._lcCiteKey);
          const tm = fuzzyMatchLower(patLower, e._lcTitle);
          const am = fuzzyMatchLower(patLower, e._lcAuthor);
          const ym = fuzzyMatchLower(patLower, e._lcYomi);
          const score =
            (km?.score ?? 0) * 3 +
            (tm?.score ?? 0) * 2 +
            (am?.score ?? 0) +
            (ym?.score ?? 0);
          if (score === 0) return null;

          const fa      = firstAuthor(e.author || '');
          const faMatch = fuzzyMatch(q, fa);
          return {
            entry: e,
            score,
            hl: {
              cite_key: km      ? highlight(e.cite_key || '', km.positions)   : escapeHtml(e.cite_key || ''),
              title:    tm      ? highlight(e.title    || '', tm.positions)    : escapeHtml(e.title    || ''),
              author:   faMatch ? highlight(fa, faMatch.positions)             : escapeHtml(fa),
            },
          };
        })
        .filter(Boolean)
        .sort((a, b) => b.score - a.score);
    });

    // 4. 優先度。+3 以上は画面からは付けないが、DB に入っていれば選択肢に足す
    const priorityValues = computed(() =>
      [...new Set([...PRIORITY_CHOICES, ...entries.value.map(e => e.priority ?? 0)])].sort((a, b) => a - b)
    );
    const priorityIsDefault = computed(() => priorityMin.value === 0 && priorityMax.value === null);

    // 数直線の上の位置（priorityValues の番号）。目盛りは値の差によらず等間隔に置く
    const priorityLo = computed(() => {
      const i = priorityValues.value.findIndex(v => v >= priorityMin.value);
      return i < 0 ? priorityValues.value.length - 1 : i;
    });
    const priorityHi = computed(() => {
      const vs = priorityValues.value;
      if (priorityMax.value === null) return vs.length - 1;
      return Math.max(priorityLo.value, vs.filter(v => v <= priorityMax.value).length - 1);
    });
    const priorityRangeText = computed(() => {
      const [lo, hi] = [priorityLo.value, priorityHi.value].map(i => signed(priorityValues.value[i]));
      return lo === hi ? lo : `${lo}〜${hi}`;
    });
    const priorityPos = i => `${(i / (priorityValues.value.length - 1)) * 100}%`;

    function setPriorityRange(lo, hi) {
      const vs = priorityValues.value;
      priorityMin.value = vs[lo];
      priorityMax.value = hi === vs.length - 1 ? null : vs[hi];
    }

    // 点を i へ動かす。もう一方を追い越すなら、押して一緒に動かす
    function movePriorityHandle(handle, i, lo = priorityLo.value, hi = priorityHi.value) {
      if (handle === 'lo') setPriorityRange(i, Math.max(hi, i));
      else setPriorityRange(Math.min(lo, i), i);
    }

    // 数直線の操作: 引けば近いほうの点が動き、動かさずに離せば（押すだけなら）その値だけにする。
    // 2 つの点が重なっているときは、動かし始めた向きで決める（左なら下限、右なら上限）。
    const PRIORITY_DRAG_PX = 6;
    const priorityTrackRef = ref(null);
    let priorityDrag = null;

    function priorityIndexAt(x) {
      const r = priorityTrackRef.value.getBoundingClientRect();
      const n = priorityValues.value.length - 1;
      return Math.min(n, Math.max(0, Math.round(((x - r.left) / r.width) * n)));
    }

    function onPriorityDown(ev) {
      if (priorityDrag || ev.button !== 0) return;
      const r = priorityTrackRef.value.getBoundingClientRect();
      const [lo, hi] = [priorityLo.value, priorityHi.value];
      const at = i => r.left + (i / (priorityValues.value.length - 1)) * r.width;
      const d = Math.abs(ev.clientX - at(lo)) - Math.abs(ev.clientX - at(hi));
      priorityDrag = {
        id: ev.pointerId, x: ev.clientX, lo, hi, moved: false,
        min: priorityMin.value, max: priorityMax.value,
        handle: lo === hi || d === 0 ? null : d < 0 ? 'lo' : 'hi',
      };
      ev.currentTarget.setPointerCapture(ev.pointerId);
    }

    function onPriorityMove(ev) {
      const g = priorityDrag;
      if (!g || ev.pointerId !== g.id) return;
      const dx = ev.clientX - g.x;
      if (!g.moved && Math.abs(dx) < PRIORITY_DRAG_PX) return;
      g.moved = true;
      if (!g.handle) g.handle = dx < 0 ? 'lo' : 'hi';
      // 押した相手は、引いたまま戻せば元の位置に戻る（始めの位置から計算する）
      movePriorityHandle(g.handle, priorityIndexAt(ev.clientX), g.lo, g.hi);
    }

    function onPriorityUp(ev) {
      const g = priorityDrag;
      if (!g || ev.pointerId !== g.id) return;
      priorityDrag = null;
      if (!g.moved) {
        const i = priorityIndexAt(ev.clientX);
        setPriorityRange(i, i);
      }
    }

    // 縦に画面を送る動きに変わったときなど: 始めの範囲に戻す
    function onPriorityCancel(ev) {
      const g = priorityDrag;
      if (!g || ev.pointerId !== g.id) return;
      priorityDrag = null;
      priorityMin.value = g.min;
      priorityMax.value = g.max;
    }

    function onPriorityKey(handle, ev) {
      const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[ev.key];
      if (!step) return;
      ev.preventDefault();
      const i = (handle === 'lo' ? priorityLo.value : priorityHi.value) + step;
      if (i >= 0 && i < priorityValues.value.length) movePriorityHandle(handle, i);
    }

    function resetPriorityRange() {
      priorityMin.value = 0;
      priorityMax.value = null;
    }

    function showAllPriorities() {
      priorityMin.value = -1;
      priorityMax.value = null;
    }

    const searchResults = computed(() => matchedResults.value.filter(r => {
      const p = r.entry.priority ?? 0;
      return p >= priorityMin.value && (priorityMax.value === null || p <= priorityMax.value);
    }));

    const activeFilterLabels = computed(() => {
      const labels = [];
      if (!priorityIsDefault.value) labels.push(`優先度 ${priorityRangeText.value}`);
      labels.push(...selectedTags.value);
      if (advActiveCount.value > 0) labels.push(`詳細検索 ${advActiveCount.value}`);
      return labels;
    });

    function clearAllFilters() {
      resetPriorityRange();
      clearTagFilter();
      clearAdvFilters();
    }

    // 優先度の絞り込みだけが理由で出ていない件数
    const priorityHiddenCount = computed(() => matchedResults.value.length - searchResults.value.length);

    const filteredEntries = computed(() => searchResults.value.map(r => r.entry));

    // ── Computed: 一覧の仮想スクロール ─────────────────────────────────────
    function findRowIndexAtOffset(offsets, target) {
      // offsets[i] <= target を満たす最大の i を二分探索で求める
      let lo = 0, hi = offsets.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (offsets[mid] <= target) lo = mid; else hi = mid - 1;
      }
      return lo;
    }

    const rowOffsets = computed(() => {
      heightsVersion.value; // rowHeights の更新を検知するための依存
      const list = searchResults.value;
      const offsets = new Array(list.length + 1);
      offsets[0] = 0;
      for (let i = 0; i < list.length; i++) {
        offsets[i + 1] = offsets[i] + (rowHeights.get(list[i].entry.cite_key) ?? DEFAULT_ROW_HEIGHT);
      }
      return offsets;
    });

    const totalListHeight = computed(() => rowOffsets.value[rowOffsets.value.length - 1] || 0);

    const listInnerHeight = computed(() =>
      searchResults.value.length === 0 ? 'auto' : totalListHeight.value + 'px'
    );

    const visibleRows = computed(() => {
      const offsets = rowOffsets.value;
      const n = offsets.length - 1;
      if (n === 0) return [];
      const top    = Math.max(0, Math.min(scrollTop.value, offsets[n]));
      const bottom = top + (viewportHeight.value || 600);
      let start = findRowIndexAtOffset(offsets, top);
      let end   = findRowIndexAtOffset(offsets, bottom) + 1;
      start = Math.max(0, start - ROW_OVERSCAN);
      end   = Math.min(n, end + ROW_OVERSCAN);
      const list = searchResults.value;
      const rows = [];
      for (let i = start; i < end; i++) {
        rows.push({ r: list[i], top: offsets[i] });
      }
      return rows;
    });

    const mdExtras = computed(() =>
      (selectedEntry.value?.extras ?? []).filter(x => x.extra_key.startsWith('md.'))
    );

    // Extras タブ: tags・md.* を含む全行を表示（編集・削除の手段を残す）
    const otherExtras = computed(() =>
      selectedEntry.value?.extras ?? []
    );

    // Tags タブ用: このエントリのタグ一覧
    const entryTags = computed(() =>
      (selectedEntry.value?.extras ?? [])
        .filter(x => x.extra_key === 'tags')
        .map(x => x.extra_value)
        .sort()
    );

    const entryPriority = computed(() =>
      entries.value.find(e => e.cite_key === selectedEntry.value?.cite_key)?.priority ?? 0
    );

    const entryPriorityChoices = computed(() =>
      PRIORITY_CHOICES.includes(entryPriority.value) ? PRIORITY_CHOICES : [...PRIORITY_CHOICES, entryPriority.value]
    );

    // datalist 用: まだ付いていないグローバルタグのみ
    const availableTags = computed(() =>
      allTags.value.filter(t => !entryTags.value.includes(t.name))
    );

    const allChecked = computed(() =>
      filteredEntries.value.length > 0 &&
      filteredEntries.value.every(e => checkedKeys.value.has(e.cite_key))
    );

    const digestExtra = computed(() => {
      const extras = selectedEntry.value?.extras ?? [];
      // md.digest を優先し、なければ先頭の md.* にフォールバック
      return extras.find(x => x.extra_key === 'md.digest')
          ?? extras.find(x => x.extra_key.startsWith('md.'))
          ?? null;
    });

    const fileExtras = computed(() =>
      (selectedEntry.value?.extras ?? []).filter(x => x.extra_key === 'file')
    );

    // local_extras: このDBファイルの置き場所に紐づくローカル限定パス（例: pdf_path）。
    // extras とは別テーブルで管理しており、GUIからの追加・編集・削除はサポートしない
    // （設定はスクリプト/直接SQL経由の運用を想定。当面は表示専用）。
    const localFileExtras = computed(() =>
      selectedEntry.value?.local_extras ?? []
    );

    const addCitekeyStatus = computed(() => {
      if (!addParsed.value) return null;
      const key = (addParsed.value.cite_key || '').trim();
      if (!key) return null;
      return entries.value.some(e => e.cite_key === key) ? 'dup' : 'ok';
    });

    const similarEntries = computed(() => {
      if (!addParsed.value) return [];
      return findSimilarEntries(addParsed.value.fields, entries.value);
    });

    // ── Watchers ───────────────────────────────────────────────────────────
    watch(activeTab, (tab) => {
      if (tab === 'markdown' && !activeMdKey.value && mdExtras.value.length > 0) {
        activeMdKey.value = mdExtras.value[0].id;
      }
      if (tab === 'figures') {
        // ペーストゾーンにフォーカスして、タブを開いたらすぐ Ctrl+V できるようにする
        nextTick(() => figuresPanelRef.value?.focus());
      }
    });

    // ── Methods: 一覧の仮想スクロール ──────────────────────────────────────
    function scheduleHeightsVersionBump() {
      if (heightsBumpScheduled) return;
      heightsBumpScheduled = true;
      nextTick(() => {
        heightsBumpScheduled = false;
        heightsVersion.value++;
      });
    }

    // 描画された <li> の実測高さをキャッシュする（タグ有無・タイトルの折返し等で
    // 行の高さが一定でないため、推定値 DEFAULT_ROW_HEIGHT を実測値で補正していく）。
    function measureRowHeight(el, key) {
      if (!el) return;
      const h = el.offsetHeight;
      if (h > 0 && rowHeights.get(key) !== h) {
        rowHeights.set(key, h);
        scheduleHeightsVersionBump();
      }
    }

    // タグの追加・削除など、行の高さが変わりうる更新のあとに呼び、再計測させる。
    function invalidateRowHeight(key) {
      if (rowHeights.delete(key)) scheduleHeightsVersionBump();
    }

    let scrollRaf = null;
    function onListScroll(e) {
      const el = e.target;
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollTop.value = el.scrollTop;
        scrollRaf = null;
      });
    }

    function resetListScroll() {
      scrollTop.value = 0;
      if (listViewportRef.value) listViewportRef.value.scrollTop = 0;
    }

    // 詳細検索条件のオブジェクト全体を watch すると深い比較コストがかかるため、
    // 文字列に畳んでから比較する。
    const advFilterSignature = computed(() =>
      `${advFilters.value.title}|${advFilters.value.author}|${advFilters.value.year}|${advFilters.value.journal}`
    );
    // 検索条件が変わったときだけ一覧の先頭にスクロールし直す（entries 自体の更新
    // ―フィールド編集などーでは動かさない。selectedEntry の閲覧位置を保つため）。
    watch([debouncedSearchQuery, sortMode, advFilterSignature, showCheckedOnly], resetListScroll);
    watch(selectedTags, resetListScroll);

    // 「選択のみ」表示中にチェックが0件になったら、空リストのまま残さず自動でOFFに戻す。
    watch(checkedKeys, (keys) => {
      if (showCheckedOnly.value && keys.size === 0) showCheckedOnly.value = false;
    });

    // ── Methods: navigation ────────────────────────────────────────────────
    async function loadEntries() {
      entries.value = (await api.getEntries()).map(decorateEntryForSearch);
    }

    async function loadTags() {
      allTags.value = await api.getTags();
    }

    async function selectEntry(key) {
      if (selectedEntry.value && digestPanelRef.value) {
        digestScrollMap.set(selectedEntry.value.cite_key, digestPanelRef.value.scrollTop);
      }
      selectedEntry.value = await api.getEntry(key);
      activeTab.value = 'info';
      resetEditing();
      cancelFigureEdit();
      if (mdExtras.value.length > 0) {
        activeMdKey.value = mdExtras.value[0].id;
      } else {
        activeMdKey.value = null;
      }
      await loadFigures();
      await nextTick();
      if (digestPanelRef.value) {
        digestPanelRef.value.scrollTop = digestScrollMap.get(key) ?? 0;
      }
    }

    async function refreshEntry() {
      if (!selectedEntry.value) return;
      const key = selectedEntry.value.cite_key;
      selectedEntry.value = await api.getEntry(key);
      // 18,000件規模だと1件の編集のたびに一覧を全件再取得・再ソートするのは重いため、
      // 更新後のこの1行だけをサーバーから取り直して差し替える（並び順は次回の一覧
      // 再取得まで追従しない。title/author/yomi の編集で並び順が変わりうるケースは
      // 稀なため許容している）。
      const idx = entries.value.findIndex(e => e.cite_key === key);
      if (idx >= 0) {
        const summary = await api.getEntrySummary(key);
        if (summary) {
          entries.value[idx] = decorateEntryForSearch(summary);
          invalidateRowHeight(key);  // タグ・md.* 有無等で行の高さが変わりうるため再計測させる
        }
      }
    }

    function resetEditing() {
      fieldsEditMode.value   = false;
      editingFieldKey.value  = null;
      editingFieldVal.value  = '';
      showNewField.value     = false;
      newFieldKey.value      = '';
      newFieldVal.value      = '';
      editingExtraId.value   = null;
      editingExtraVal.value  = '';
      editingExtraNote.value = '';
      showNewExtra.value     = false;
      newExtraKey.value      = '';
      newExtraVal.value      = '';
      newExtraNote.value     = '';
      showMdAdd.value        = false;
      mdAddKey.value         = 'md.digest';
      mdAddVal.value         = '';
      mdAddNote.value        = '';
      newFileUrl.value       = '';
      newFileNote.value      = '';
      editingFileNoteId.value  = null;
      editingFileNoteVal.value = '';
    }

    function toggleFieldsEditMode() {
      fieldsEditMode.value = !fieldsEditMode.value;
      if (!fieldsEditMode.value) {
        cancelEditField();
        showNewField.value = false;
        newFieldKey.value  = '';
        newFieldVal.value  = '';
      }
    }

    // ── Methods: tag filter ────────────────────────────────────────────────
    function toggleTagFilter(tagName) {
      const s = new Set(selectedTags.value);
      s.has(tagName) ? s.delete(tagName) : s.add(tagName);
      selectedTags.value = s;
    }

    function clearTagFilter() {
      selectedTags.value = new Set();
    }

    // ── Methods: tag CRUD ──────────────────────────────────────────────────
    async function addTag() {
      const name = newTagInput.value.trim();
      if (!name) return;
      const r = await api.addTag(selectedEntry.value.cite_key, name);
      const result = await r.json();
      if (result.error) { alert(result.error); return; }
      newTagInput.value = '';
      await refreshEntry();
      await loadTags();
    }

    async function removeTag(tagName) {
      await api.deleteTag(selectedEntry.value.cite_key, tagName);
      await refreshEntry();
      await loadTags();
    }

    async function bulkAddTag() {
      const name = bulkTagInput.value.trim();
      const keys = [...checkedKeys.value];
      if (!name || !keys.length) return;
      const r = await api.bulkAddTag(keys, name);
      const result = await r.json();
      if (result.error) { alert(result.error); return; }
      bulkTagInput.value = '';
      // 選択件数が多いと一覧の全件再取得は重いため、サーバー側と同じロジック
      // （すでに付いていれば何もしない）でローカルの entries に直接タグを反映する。
      const keySet = new Set(keys);
      for (const e of entries.value) {
        if (keySet.has(e.cite_key) && !(e.tags ?? []).includes(name)) {
          e.tags = [...(e.tags ?? []), name].sort();
          invalidateRowHeight(e.cite_key);
        }
      }
      await loadTags();
      if (selectedEntry.value && checkedKeys.value.has(selectedEntry.value.cite_key)) {
        selectedEntry.value = await api.getEntry(selectedEntry.value.cite_key);
      }
    }

    // ── Methods: priority ──────────────────────────────────────────────────
    async function setEntryPriority(value) {
      if (value === entryPriority.value) return;
      const r = await api.setPriority([selectedEntry.value.cite_key], value);
      const result = await r.json();
      if (result.error) { alert(result.error); return; }
      await refreshEntry();
    }

    async function bulkSetPriority() {
      const keys = [...checkedKeys.value];
      if (bulkPriorityInput.value === '' || !keys.length) return;
      const value = Number(bulkPriorityInput.value);
      if (value < 0 && !confirm(
        `${keys.length} 件の優先度を ${signed(value)} にしますか？\nふだんの一覧には出なくなります（優先度の下限を ${signed(value)} にすると見られます）。`)) return;
      const r = await api.setPriority(keys, value);
      const result = await r.json();
      if (result.error) { alert(result.error); return; }
      bulkPriorityInput.value = '';
      const keySet = new Set(keys);
      for (const e of entries.value) {
        if (keySet.has(e.cite_key)) e.priority = value;
      }
      if (selectedEntry.value && keySet.has(selectedEntry.value.cite_key)) {
        selectedEntry.value = await api.getEntry(selectedEntry.value.cite_key);
      }
    }

    // ── Methods: checkboxes & export ───────────────────────────────────────
    function toggleCheck(key, event) {
      event.stopPropagation();
      const s = new Set(checkedKeys.value);
      s.has(key) ? s.delete(key) : s.add(key);
      checkedKeys.value = s;
    }

    function toggleAll() {
      if (allChecked.value) {
        checkedKeys.value = new Set();
      } else {
        checkedKeys.value = new Set(filteredEntries.value.map(e => e.cite_key));
      }
    }

    async function exportSelected() {
      const keys = [...checkedKeys.value];
      if (!keys.length) { alert('エントリを選択してください'); return; }
      const bib = await api.exportBib(keys);
      downloadBlob(bib, 'export.bib');
    }

    async function exportSelectedDb() {
      const keys = [...checkedKeys.value];
      if (!keys.length) { alert('エントリを選択してください'); return; }
      const blob = await api.exportDb(keys);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'export.db';
      a.click();
      URL.revokeObjectURL(url);
    }

    // ── Methods: field CRUD ────────────────────────────────────────────────
    function startEditField(field) {
      editingFieldKey.value = field.field_key;
      editingFieldVal.value = field.field_value;
    }

    function cancelEditField() {
      editingFieldKey.value = null;
      editingFieldVal.value = '';
    }

    async function saveField() {
      await api.updateField(
        selectedEntry.value.cite_key,
        editingFieldKey.value,
        editingFieldVal.value
      );
      cancelEditField();
      await refreshEntry();
    }

    async function deleteField(fieldKey) {
      if (!confirm(`フィールド "${fieldKey}" を削除しますか？`)) return;
      await api.deleteField(selectedEntry.value.cite_key, fieldKey);
      await refreshEntry();
    }

    async function addField() {
      const key = newFieldKey.value.trim();
      if (!key) return;
      const result = await api.addField(selectedEntry.value.cite_key, key, newFieldVal.value);
      if (result.error) { alert(result.error); return; }
      newFieldKey.value  = '';
      newFieldVal.value  = '';
      showNewField.value = false;
      await refreshEntry();
    }

    // ── Methods: extra CRUD ────────────────────────────────────────────────
    function startEditExtra(extra) {
      editingExtraId.value   = extra.id;
      editingExtraVal.value  = extra.extra_value;
      editingExtraNote.value = extra.note || '';
    }

    function cancelEditExtra() {
      editingExtraId.value   = null;
      editingExtraVal.value  = '';
      editingExtraNote.value = '';
    }

    async function saveExtra() {
      await api.updateExtra(editingExtraId.value, editingExtraVal.value, editingExtraNote.value.trim() || null);
      cancelEditExtra();
      await refreshEntry();
    }

    async function deleteExtra(id, key) {
      if (!confirm(`"${key}" を削除しますか？`)) return;
      await api.deleteExtra(id);
      const deleted = mdExtras.value.find(x => x.id === id);
      if (deleted && activeMdKey.value === deleted.id) {
        activeMdKey.value = null;
      }
      await refreshEntry();
    }

    async function addExtra() {
      const key = newExtraKey.value.trim();
      if (!key) return;
      await api.addExtra(selectedEntry.value.cite_key, key, newExtraVal.value, newExtraNote.value.trim() || null);
      newExtraKey.value  = '';
      newExtraVal.value  = '';
      newExtraNote.value = '';
      showNewExtra.value = false;
      await refreshEntry();
    }

    // ── Methods: Info タブ md.* クイック追加 ───────────────────────────────
    // md.* は「同じ key は1つだけ」という運用を前提にしたUIなので、既存行が
    // あれば常に上書き（update）する。tags/file のように複数値を持たせたい
    // 場合は Extras タブから直接編集する。
    function existingMdExtra(key) {
      return (selectedEntry.value?.extras ?? []).find(x => x.extra_key === key);
    }

    function startMdAdd() {
      showMdAdd.value = true;
      mdAddKey.value   = 'md.digest';
      mdAddVal.value   = '';
      mdAddNote.value  = '';
    }

    function cancelMdAdd() {
      showMdAdd.value = false;
      mdAddKey.value   = 'md.digest';
      mdAddVal.value   = '';
      mdAddNote.value  = '';
    }

    function readTextFile(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload  = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsText(file);
      });
    }

    async function handleMdFileInput(event) {
      const file = event.target.files?.[0];
      event.target.value = '';  // 同じファイルを選び直せるようにする
      if (!file) return;
      mdAddVal.value = await readTextFile(file);
    }

    async function saveMdExtra() {
      const key = mdAddKey.value.trim();
      if (!key.startsWith('md.')) {
        alert('extra_key は "md." で始まる必要があります（例: md.digest）。');
        return;
      }
      if (!mdAddVal.value) return;
      mdAddBusy.value = true;
      try {
        const note = mdAddNote.value.trim() || null;
        const existing = existingMdExtra(key);
        if (existing) {
          await api.updateExtra(existing.id, mdAddVal.value, note);
        } else {
          await api.addExtra(selectedEntry.value.cite_key, key, mdAddVal.value, note);
        }
        cancelMdAdd();
        await refreshEntry();
      } finally {
        mdAddBusy.value = false;
      }
    }

    // ── Methods: Info タブ ファイルリンク追加/削除 ─────────────────────────
    // file は md.* と逆に「複数値を持たせたい」キーなので、常に追加のみ行う
    // （既存リンクの書き換えは Extras タブから行う）。
    async function addFileLink() {
      const url = newFileUrl.value.trim();
      if (!url) return;
      if (!/^https?:\/\//i.test(url)) {
        alert('ファイルリンクは http:// または https:// で始まる URL を指定してください。');
        return;
      }
      await api.addExtra(selectedEntry.value.cite_key, 'file', url, newFileNote.value.trim() || null);
      newFileUrl.value  = '';
      newFileNote.value = '';
      await refreshEntry();
    }

    async function removeFileLink(id) {
      if (!confirm('このファイルリンクを削除しますか？')) return;
      await api.deleteExtra(id);
      await refreshEntry();
    }

    function startEditFileNote(x) {
      editingFileNoteId.value  = x.id;
      editingFileNoteVal.value = x.note || '';
    }

    function cancelEditFileNote() {
      editingFileNoteId.value  = null;
      editingFileNoteVal.value = '';
    }

    async function saveFileNote(x) {
      await api.updateExtra(x.id, x.extra_value, editingFileNoteVal.value.trim() || null);
      cancelEditFileNote();
      await refreshEntry();
    }

    // ── Methods: 図表メモ (Figures タブ) ───────────────────────────────────
    // 画像は figure_images の行ごと（1 つの図表メモに 0 枚以上）。id は画像の id
    function figureImageUrl(imageId) {
      if (STATIC) return STATIC.figureImageUrl(imageId);
      return `/api/figure-images/${imageId}`;
    }

    async function loadFigures() {
      figures.value = selectedEntry.value
        ? await api.getFigures(selectedEntry.value.cite_key)
        : [];
    }

    function blobToBase64(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload  = () => resolve(reader.result.split(',')[1]);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    }

    // fig を渡すとその図表メモに画像を足し、渡さなければ新しい図表メモを作る
    async function uploadFigureBlob(blob, fig = null) {
      if (!selectedEntry.value || !blob) return;
      figureBusy.value = true;
      try {
        const image_base64 = await blobToBase64(blob);
        const image_mime = blob.type || 'application/octet-stream';
        if (fig) {
          await api.addFigureImage(fig.id, { image_base64, image_mime });
        } else {
          await api.addFigure(selectedEntry.value.cite_key, {
            label: '', memo: '', image_base64, image_mime,
          });
        }
        await loadFigures();
      } finally {
        figureBusy.value = false;
      }
    }

    function pastedImage(event) {
      for (const item of event.clipboardData?.items ?? []) {
        if (item.type && item.type.startsWith('image/')) return item.getAsFile();
      }
      return null;
    }

    function droppedImage(event) {
      const file = event.dataTransfer?.files?.[0];
      return file && file.type.startsWith('image/') ? file : null;
    }

    // パネル全体: 新しい図表メモ。カードの上: そのメモに画像を足す（カード側で伝播を止める）
    function handleFigurePaste(event, fig = null) {
      const file = pastedImage(event);
      if (!file) return;
      event.preventDefault();
      uploadFigureBlob(file, fig);
    }

    function handleFigureDrop(event, fig = null) {
      const file = droppedImage(event);
      if (file) uploadFigureBlob(file, fig);
    }

    function handleFigureFileInput(event, fig = null) {
      const file = event.target.files?.[0];
      if (file) uploadFigureBlob(file, fig);
      event.target.value = '';
    }

    // 画像なしの図表メモ（表の読み・回帰式だけ）を作って、そのまま編集を始める
    async function addTextFigure() {
      if (!selectedEntry.value) return;
      const r = await api.addFigure(selectedEntry.value.cite_key, { label: '', memo: '' });
      await loadFigures();
      const fig = figures.value.find(f => f.id === r.id);
      if (fig) startEditFigure(fig);
    }

    async function deleteFigureImage(imageId) {
      if (!confirm('この画像を削除しますか？')) return;
      await api.deleteFigureImage(imageId);
      if (lightboxFigureId.value === imageId) lightboxFigureId.value = null;
      await loadFigures();
    }

    function startEditFigure(fig) {
      editingFigureId.value    = fig.id;
      editingFigureLabel.value = fig.label || '';
      editingFigureMemo.value  = fig.memo || '';
    }

    function cancelFigureEdit() {
      editingFigureId.value    = null;
      editingFigureLabel.value = '';
      editingFigureMemo.value  = '';
    }

    async function saveFigureEdit() {
      await api.updateFigure(editingFigureId.value, editingFigureLabel.value, editingFigureMemo.value);
      cancelFigureEdit();
      await loadFigures();
    }

    async function deleteFigureNote(id) {
      if (!confirm('この図表メモを削除しますか？')) return;
      await api.deleteFigure(id);
      lightboxFigureId.value = null;
      await loadFigures();
    }

    async function moveFigure(idx, dir) {
      const newIdx = idx + dir;
      if (newIdx < 0 || newIdx >= figures.value.length) return;
      const arr = [...figures.value];
      [arr[idx], arr[newIdx]] = [arr[newIdx], arr[idx]];
      figures.value = arr;
      await api.reorderFigures(selectedEntry.value.cite_key, arr.map(f => f.id));
    }

    function openFigureLightbox(id) {
      lightboxFigureId.value = id;
    }

    function closeFigureLightbox() {
      lightboxFigureId.value = null;
    }

    // ── Methods: カスタムビュー（外部HTMLを別タブで表示） ──────────────────
    // 文献横断的な分析ページ（マインドマップ・ダッシュボード等）を、各プロジェクト側で
    // 自己完結の単一HTMLとして生成してもらい、ここではその中身を解釈せずに表示するだけ。
    // <input type=file> でユーザーが選んだファイルをブラウザ内で読むだけなので、
    // サーバー側が任意のファイルパスを読みにいく実装（パストラバーサル等のリスク）を
    // 増やさずに済む。
    //
    // 表示は同一タブ内の iframe ではなく window.open + Blob URL による別タブとした
    // （書誌が多い bibweb では、選んだ論文を毎回 /?entry=... へのフルページ遷移で
    // 開くと loadEntries() のやり直し等で重く、固まったように見えるため）。Blob URL は
    // 生成元（bibweb自身）と同一オリジン扱いになるので、window.opener 経由で
    // postMessage を送れる。カスタムビュー側は postMessage で「このエントリを選んで」と
    // 伝えるだけで、bibweb本体はページ遷移せずに selectEntry() を直接呼べる。
    function openCustomViewPicker() {
      customViewFileInputRef.value?.click();
    }

    async function handleCustomViewFileInput(event) {
      const file = event.target.files?.[0];
      event.target.value = '';  // 同じファイルを選び直せるようにする
      if (!file) return;
      const html = await readTextFile(file);
      const blob = new Blob([html], { type: 'text/html' });
      const url = URL.createObjectURL(blob);
      // 同じ名前のターゲットを指定することで、開きっぱなしのタブがあれば使い回す
      // （タブが積み上がらない）。
      window.open(url, 'bibweb-custom-view');
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }

    // カスタムビュー（window.openで開いた別タブ）からの postMessage を受けて、
    // ページ遷移なしで該当エントリを選択する。
    function handleCustomViewMessage(event) {
      if (event.origin !== location.origin) return;
      if (event.data?.type !== 'bibweb:select-entry') return;
      const key = event.data.cite_key;
      if (key && entries.value.some(e => e.cite_key === key)) {
        selectEntry(key);
      }
    }

    // ── Methods: add entry (新規登録) ──────────────────────────────────────
    function existingKeySet() {
      return new Set(entries.value.map(e => e.cite_key));
    }

    function openAddEntry() {
      showAddEntry.value = true;
      addDoiInput.value = '';
      addBibText.value = '';
      addParsed.value = null;
      addBusy.value = false;
      addError.value = '';
      addMultiWarn.value = false;
      addCitekeyTouched.value = false;
      newAddFieldKey.value = '';
      newAddFieldVal.value = '';
      addManual.value = false;
      manualForm.value = emptyManualForm();
    }

    function openManualEntry() {
      addManual.value = true;
      addError.value = '';
      addMultiWarn.value = false;
      addCitekeyTouched.value = false;
      addParsed.value = null;
      syncManualEntry();
    }

    function closeManualEntry() {
      addManual.value = false;
      addCitekeyTouched.value = false;
      addParsed.value = null;
      parseAddBibText();
    }

    // 入力欄から登録の中身（addParsed）を作る。タイトルがあるときだけ登録できる。
    function syncManualEntry() {
      const fields = manualFormToFields(manualForm.value);
      if (!fields.title) { addParsed.value = null; return; }
      const citeKey = (addCitekeyTouched.value && addParsed.value)
        ? addParsed.value.cite_key
        : makeCitekey(fields, existingKeySet());
      addParsed.value = { entry_type: manualForm.value.entry_type, cite_key: citeKey, fields };
    }

    watch(manualForm, () => { if (addManual.value) syncManualEntry(); }, { deep: true });

    function closeAddEntry() {
      showAddEntry.value = false;
    }

    function parseAddBibText() {
      addError.value = '';
      addMultiWarn.value = false;
      const text = addBibText.value;
      if (!text.trim()) { addParsed.value = null; return; }
      const parsed = parseBibEntry(text);
      if (!parsed) {
        addError.value = 'BibTeX として解釈できませんでした（@type{key, ... } の形式で貼り付けてください）';
        addParsed.value = null;
        return;
      }
      if (parsed.tail && parsed.tail.trim()) {
        addMultiWarn.value = true;
      }
      const fields = { ...parsed.fields };
      if (fields.title) fields.title = cleanAndTitleCase(fields.title);
      if (fields.author) fields.author = formatAuthorField(fields.author);
      if (fields.journal) fields.journal = cleanAndTitleCase(fields.journal);
      if (fields.author && fields.doi) fields.author = applyManualAuthorOverride(fields.doi, fields.author);
      const citeKey = (addCitekeyTouched.value && addParsed.value)
        ? addParsed.value.cite_key
        : makeCitekey(fields, existingKeySet());
      addParsed.value = { entry_type: parsed.entry_type || 'misc', cite_key: citeKey, fields };
    }

    async function fetchDoiIntoBib() {
      const doi = addDoiInput.value.trim();
      if (!doi) return;
      addBusy.value = true;
      addError.value = '';
      try {
        addBibText.value = await fetchCrossrefBibtex(doi);
        parseAddBibText();
      } catch (e) {
        addError.value = e.message;
      } finally {
        addBusy.value = false;
      }
    }

    function regenAddCitekey() {
      if (!addParsed.value) return;
      addParsed.value.cite_key = makeCitekey(addParsed.value.fields, existingKeySet());
      addCitekeyTouched.value = false;
    }

    function removeAddField(key) {
      if (!addParsed.value) return;
      delete addParsed.value.fields[key];
    }

    function addAddField() {
      const key = newAddFieldKey.value.trim().toLowerCase();
      if (!key || !addParsed.value) return;
      addParsed.value.fields[key] = newAddFieldVal.value;
      newAddFieldKey.value = '';
      newAddFieldVal.value = '';
    }

    async function submitAddEntry() {
      if (!addParsed.value) return;
      const citeKey = (addParsed.value.cite_key || '').trim();
      if (!citeKey) { addError.value = 'citekey を入力してください'; return; }
      addBusy.value = true;
      addError.value = '';
      const { status, body } = await api.createEntry(citeKey, addParsed.value.entry_type || 'misc', addParsed.value.fields);
      addBusy.value = false;
      if (status >= 300 || body.error) {
        addError.value = body.error || `登録に失敗しました (HTTP ${status})`;
        return;
      }
      showAddEntry.value = false;
      await loadEntries();
      await selectEntry(citeKey);
    }

    // スマホ: 文献の画面から一覧に戻る。一覧は隠している間に位置を失うので戻す。
    function backToList() {
      selectedEntry.value = null;
      nextTick(() => {
        if (listViewportRef.value) listViewportRef.value.scrollTop = scrollTop.value;
      });
    }

    // 見ている文献・チェック・絞り込み・読んでいる位置はそのままで、DB の中身だけ読み直す。
    async function reloadData() {
      if (reloading.value) return;
      reloading.value = true;
      try {
        await loadEntries();
        await loadTags();
        if (selectedEntry.value) {
          const key = selectedEntry.value.cite_key;
          if (entries.value.some(e => e.cite_key === key)) {
            selectedEntry.value = await api.getEntry(key);
            await loadFigures();
          } else {
            selectedEntry.value = null;
          }
        }
      } finally {
        reloading.value = false;
      }
    }

    // ── bibweb の一覧と停止（bibweb --list / --stop と同じ） ──────────────────
    const instancesOpen  = ref(false);
    const instances      = ref([]);
    const instancesError = ref('');
    const serverStopped  = ref(false);

    async function openInstances() {
      instancesOpen.value = true;
      instancesError.value = '';
      instances.value = [];
      try {
        const r = await apiFetch('/api/instances');
        const body = await r.json();
        if (!r.ok) { instancesError.value = body.error || `HTTP ${r.status}`; return; }
        instances.value = body;
      } catch (e) {
        instancesError.value = String(e);
      }
    }

    async function stopInstance(inst) {
      const label = inst.self ? 'このタブの bibweb' : `port ${inst.port} の bibweb`;
      if (!confirm(`${label}を止めますか？`)) return;
      try {
        const r = await apiFetch(`/api/instances/${inst.port}/stop`, { method: 'POST' });
        const body = await r.json();
        if (!r.ok) { instancesError.value = body.error || `HTTP ${r.status}`; return; }
        if (body.self) {
          instancesOpen.value = false;
          serverStopped.value = true;
          return;
        }
        await openInstances();
      } catch (e) {
        instancesError.value = String(e);
      }
    }

    // ── Init ───────────────────────────────────────────────────────────────
    onMounted(async () => {
      const db = await api.getDb();
      dbPath.value = db.path;
      await loadEntries();
      await loadTags();

      // ディープリンク: /?entry=<cite_key> で起動された場合、そのエントリを自動選択する。
      // カスタムビューがwindow.openで開けなかった場合のフォールバック等、bibwebが
      // まだ開いていない状態から特定の論文へ直接リンクするための入口。
      const entryParam = new URLSearchParams(location.search).get('entry');
      if (entryParam && entries.value.some(e => e.cite_key === entryParam)) {
        await selectEntry(entryParam);
      }

      // カスタムビュー（別タブ）からの postMessage を受け取る。
      window.addEventListener('message', handleCustomViewMessage);

      // 一覧の仮想スクロール: 表示領域の高さをサイドバーのレイアウトから実測する
      // （ウィンドウリサイズにも追従させる）。
      await nextTick();
      if (listViewportRef.value) {
        viewportHeight.value = listViewportRef.value.clientHeight;
        listResizeObserver = new ResizeObserver(() => {
          if (listViewportRef.value) viewportHeight.value = listViewportRef.value.clientHeight;
        });
        listResizeObserver.observe(listViewportRef.value);
      }
    });

    return {
      // state
      entries, selectedEntry, searchQuery, checkedKeys,
      activeTab, activeMdKey, dbPath, serverRestarted, reloadPage,
      STATIC, staticState: STATIC && STATIC.state, staticDirty: STATIC && STATIC.dirty,
      instancesOpen, instances, instancesError, serverStopped, openInstances, stopInstance,
      sortMode,
      allTags, tagFilterOpen, selectedTags, newTagInput, bulkTagInput,
      showCheckedOnly,
      mobileFiltersOpen, activeFilterLabels, clearAllFilters,
      PRIORITY_CHOICES, signed, priorityValues, priorityIsDefault,
      priorityLo, priorityHi, priorityPos, priorityTrackRef, setPriorityRange,
      onPriorityDown, onPriorityMove, onPriorityUp, onPriorityCancel, onPriorityKey, resetPriorityRange, showAllPriorities, priorityHiddenCount, bulkPriorityInput,
      entryPriority, entryPriorityChoices, setEntryPriority, bulkSetPriority,
      advSearchOpen, advFilters, advActiveCount, clearAdvFilters,
      listViewportRef, visibleRows, listInnerHeight, onListScroll, measureRowHeight,
      editingFieldKey, editingFieldVal, showNewField, newFieldKey, newFieldVal,
      editingExtraId, editingExtraVal, editingExtraNote, showNewExtra, newExtraKey, newExtraVal, newExtraNote,
      showMdAdd, mdAddKey, mdAddVal, mdAddNote, mdAddBusy,
      newFileUrl, newFileNote, editingFileNoteId, editingFileNoteVal,
      customViewFileInputRef,
      showAddEntry, addDoiInput, addBibText, addParsed, addBusy, addError,
      addMultiWarn, addCitekeyTouched, newAddFieldKey, newAddFieldVal,
      figures, figureBusy, editingFigureId, editingFigureLabel, editingFigureMemo,
      lightboxFigureId,
      // computed
      searchResults, filteredEntries, mdExtras, otherExtras, allChecked, digestExtra,
      fileExtras, localFileExtras, addCitekeyStatus, similarEntries,
      entryTags, availableTags,
      // methods
      selectEntry, toggleCheck, toggleAll, exportSelected,
      toggleFieldsEditMode, fieldsEditMode,
      startEditField, cancelEditField, saveField, deleteField, addField,
      startEditExtra, cancelEditExtra, saveExtra, deleteExtra, addExtra,
      existingMdExtra, startMdAdd, cancelMdAdd, handleMdFileInput, saveMdExtra,
      addFileLink, removeFileLink, startEditFileNote, cancelEditFileNote, saveFileNote,
      exportSelectedDb,
      toggleTagFilter, clearTagFilter, addTag, removeTag, bulkAddTag,
      openAddEntry, closeAddEntry, parseAddBibText, fetchDoiIntoBib,
      addManual, manualForm, manualFieldDefs, manualNameReads, MANUAL_ENTRY_TYPES, openManualEntry, closeManualEntry,
      isMobile, backToList, reloading, reloadData,
      regenAddCitekey, removeAddField, addAddField, submitAddEntry,
      openCustomViewPicker, handleCustomViewFileInput,
      figureImageUrl, handleFigurePaste, handleFigureDrop, handleFigureFileInput,
      addTextFigure, deleteFigureImage, startEditFigure, cancelFigureEdit, saveFigureEdit, deleteFigureNote, moveFigure,
      openFigureLightbox, closeFigureLightbox,
      // helpers exposed to template
      mdKeyLabel, fileLabel, localFileLabel, localFileUrl, firstAuthor, MD_KEY_LABELS,
      // scroll memory refs
      digestPanelRef, figuresPanelRef,
    };
  },

  template: `
<div class="app" :class="{ 'app-mobile': isMobile, 'mobile-detail-open': isMobile && selectedEntry }">

  <!-- Header -->
  <header class="header">
    <div class="header-left">
      <span class="header-title">bibweb</span>
      <button class="btn-add-entry" @click="openAddEntry">＋ 新規登録</button>
      <button v-if="!isMobile" class="btn-add-entry" @click="openCustomViewPicker">📄 カスタムビューを開く</button>
      <button v-if="!STATIC" class="btn-add-entry" @click="reloadData" :disabled="reloading"
              title="DB を読み直します（見ている文献・チェック・絞り込みはそのまま）">
        {{ reloading ? '読み込み中…' : '🔄 再読み込み' }}</button>
      <input ref="customViewFileInputRef" type="file" accept=".html,.htm" style="display:none"
             @change="handleCustomViewFileInput">
      <button v-if="!STATIC" class="btn-add-entry" @click="openInstances">⏻ bibweb を止める</button>
      <template v-if="STATIC">
        <button class="btn-add-entry" @click="STATIC.openFilePicker()"
                title=".db ファイルを開きます（このページに落としても開けます）">📂 DB を開く</button>
        <button class="btn-add-entry" @click="STATIC.saveDb()"
                title="いまの DB を .db ファイルとしてダウンロードします">💾 DB を保存</button>
        <button class="btn-add-entry" @click="STATIC.newDb()">空の DB</button>
      </template>
    </div>
    <span v-if="!STATIC" class="header-db" :title="dbPath">{{ dbPath }}</span>
    <span v-else class="header-db static-db-status"
          :title="'DB はこのブラウザの中にだけ保存されています。ほかの PC やブラウザで使うとき、履歴を消す前には「DB を保存」してください。'">
      {{ staticState.name || '新しい DB' }}
      <span v-if="staticState.persistError" class="static-db-warn">
        · ブラウザへの保存に失敗: {{ staticState.persistError }}</span>
      <span v-else-if="staticDirty" class="static-db-warn">
        · ファイルに保存していない変更あり{{ staticState.savedAt ? '（前回の保存 ' + STATIC.formatTime(staticState.savedAt) + '）' : '' }}</span>
      <span v-else-if="staticState.savedAt" class="static-db-ok">
        · 保存済み（{{ STATIC.formatTime(staticState.savedAt) }}）</span>
    </span>
  </header>

  <div v-if="STATIC && staticState.stale" class="restarted-overlay">
    <div class="restarted-box">
      <p>別のタブで DB が変わりました。</p>
      <p class="restarted-sub">このタブは古い DB を見ています。このまま編集すると、別のタブの変更が消えます。再読み込みしてください。</p>
      <button class="btn-restarted-reload" @click="STATIC.reload()">再読み込み</button>
    </div>
  </div>

  <div v-if="serverRestarted" class="restarted-overlay">
    <div class="restarted-box">
      <p>bibweb が再起動されました。</p>
      <p class="restarted-sub">このタブは再起動前のサーバーを見ています（開いている DB が変わっている可能性があります）。再読み込みしてください。</p>
      <button class="btn-restarted-reload" @click="reloadPage">再読み込み</button>
    </div>
  </div>

  <!-- bibweb の一覧と停止（bibweb --list / --stop と同じ） -->
  <div v-if="instancesOpen" class="restarted-overlay" @click.self="instancesOpen = false">
    <div class="restarted-box instances-box">
      <p>動いている bibweb</p>
      <p v-if="instancesError" class="restarted-sub instances-error">{{ instancesError }}</p>
      <table v-else-if="instances.length" class="instances-table">
        <tr><th>PORT</th><th>起動</th><th>DB</th><th></th></tr>
        <tr v-for="inst in instances" :key="inst.port">
          <td>{{ inst.port }}<span v-if="inst.self" class="instances-self">（このタブ）</span></td>
          <td>{{ (inst.started || '?').replace('T', ' ') }}</td>
          <td class="instances-db" :title="inst.db">{{ inst.db || '?（古い bibweb）' }}</td>
          <td><button class="btn-restarted-reload" @click="stopInstance(inst)">止める</button></td>
        </tr>
      </table>
      <p v-else class="restarted-sub">読み込み中…</p>
      <button class="btn-instances-close" @click="instancesOpen = false">閉じる</button>
    </div>
  </div>

  <div v-if="serverStopped" class="restarted-overlay">
    <div class="restarted-box">
      <p>bibweb を止めました。</p>
      <p class="restarted-sub">このタブは閉じてかまいません。また使うときは、端末から bibweb を起動してください。</p>
    </div>
  </div>

  <div class="main">

    <!-- ── Sidebar ── -->
    <aside class="sidebar">
      <div class="sidebar-top">
        <input v-model="searchQuery" type="search" placeholder="検索 (CiteKey / タイトル / 著者)"
               class="search-input">

        <button v-if="isMobile" class="tag-filter-header mobile-filter-toggle"
                :aria-expanded="mobileFiltersOpen" @click="mobileFiltersOpen = !mobileFiltersOpen">
          <span class="mobile-filter-label">絞り込み・並び順</span>
          <span v-if="activeFilterLabels.length > 0" class="mobile-filter-active">{{ activeFilterLabels.join('・') }}</span>
          <span class="tag-filter-actions">
            <span v-if="activeFilterLabels.length > 0" class="tag-clear-btn"
                  @click.stop="clearAllFilters()" title="絞り込みをすべて外す">✕</span>
            <span class="tag-filter-chevron" :class="{ open: mobileFiltersOpen }">›</span>
          </span>
        </button>

        <div v-show="!isMobile || mobileFiltersOpen">
        <!-- 詳細検索アコーディオン: title/author/year/journal を個別指定してAND/OR絞り込み。
             ここで母集団を絞ってから上の検索ボックスで曖昧検索をかけられる。 -->
        <div class="tag-filter">
          <button class="tag-filter-header" @click="advSearchOpen = !advSearchOpen">
            <span class="tag-filter-label">
              詳細検索
              <span v-if="advActiveCount > 0" class="tag-active-count">{{ advActiveCount }}</span>
            </span>
            <span class="tag-filter-actions">
              <span v-if="advActiveCount > 0" class="tag-clear-btn"
                    @click.stop="clearAdvFilters()" title="条件をクリア">✕</span>
              <span class="tag-filter-chevron" :class="{ open: advSearchOpen }">›</span>
            </span>
          </button>
          <div v-show="advSearchOpen" class="adv-search-body">
            <label class="adv-field-row">
              <span class="adv-field-label">タイトル</span>
              <input v-model="advFilters.title" type="search" class="adv-field-input">
              <span class="adv-field-hint">例: disclosure | transparency（OR） / governance disclosure（AND）</span>
            </label>
            <label class="adv-field-row">
              <span class="adv-field-label">著者</span>
              <input v-model="advFilters.author" type="search" class="adv-field-input">
              <span class="adv-field-hint">例: Smith | Tanaka（OR） / Smith Tanaka（共著=AND）</span>
            </label>
            <label class="adv-field-row">
              <span class="adv-field-label">年</span>
              <input v-model="advFilters.year" type="search" class="adv-field-input">
              <span class="adv-field-hint">例: 2020 / 2015-2020 / 2020-（以降） / -2020（以前） / 2020|2023（OR）</span>
            </label>
            <label class="adv-field-row">
              <span class="adv-field-label">誌名</span>
              <input v-model="advFilters.journal" type="search" class="adv-field-input">
              <span class="adv-field-hint">例: Accounting Review | Journal of Finance（OR）</span>
            </label>
          </div>
        </div>

        <!-- Tag filter accordion -->
        <div v-if="allTags.length > 0" class="tag-filter">
          <button class="tag-filter-header" @click="tagFilterOpen = !tagFilterOpen">
            <span class="tag-filter-label">
              タグ
              <span v-if="selectedTags.size > 0" class="tag-active-count">{{ selectedTags.size }}</span>
            </span>
            <span class="tag-filter-actions">
              <span v-if="selectedTags.size > 0" class="tag-clear-btn"
                    @click.stop="clearTagFilter()" title="フィルタ解除">✕</span>
              <span class="tag-filter-chevron" :class="{ open: tagFilterOpen }">›</span>
            </span>
          </button>
          <div v-show="tagFilterOpen" class="tag-filter-body">
            <label v-for="t in allTags" :key="t.name" class="tag-filter-item">
              <input type="checkbox"
                     :checked="selectedTags.has(t.name)"
                     @change="toggleTagFilter(t.name)">
              <span class="tag-filter-name">{{ t.name }}</span>
              <span class="tag-filter-count">{{ t.count }}</span>
            </label>
          </div>
        </div>

        <div class="sort-selector priority-filter">
          <span class="sort-selector-label">優先度</span>
          <!-- 数直線: 点を引いて範囲を、数字を押してその値だけを選ぶ -->
          <div class="priority-line" :class="{ active: !priorityIsDefault }"
               @pointerdown="onPriorityDown" @pointermove="onPriorityMove"
               @pointerup="onPriorityUp" @pointercancel="onPriorityCancel">
            <div class="priority-track" ref="priorityTrackRef">
              <div class="priority-fill"
                   :style="{ left: priorityPos(priorityLo), right: 'calc(100% - ' + priorityPos(priorityHi) + ')' }"></div>
              <template v-for="(v, i) in priorityValues" :key="v">
                <span class="priority-tick" :style="{ left: priorityPos(i) }"></span>
                <button type="button" class="priority-num" :class="{ in: i >= priorityLo && i <= priorityHi }"
                        :style="{ left: priorityPos(i) }" :title="signed(v) + ' だけにする'"
                        @click="$event.detail === 0 && setPriorityRange(i, i)">{{ signed(v) }}</button>
              </template>
              <span v-for="h in ['lo', 'hi']" :key="h" class="priority-handle" role="slider" tabindex="0"
                    :aria-label="h === 'lo' ? '優先度の下限' : '優先度の上限'"
                    :aria-valuemin="priorityValues[0]" :aria-valuemax="priorityValues[priorityValues.length - 1]"
                    :aria-valuenow="priorityValues[h === 'lo' ? priorityLo : priorityHi]"
                    :style="{ left: priorityPos(h === 'lo' ? priorityLo : priorityHi) }"
                    @keydown="onPriorityKey(h, $event)"></span>
            </div>
          </div>
          <button class="deselect-btn" :style="{ visibility: priorityIsDefault ? 'hidden' : 'visible' }"
                  @click="resetPriorityRange()" title="初めの範囲 (0 以上) に戻す">✕</button>
        </div>

        <div class="sort-selector">
          <span class="sort-selector-label">並び順</span>
          <label class="sort-option" :class="{ active: sortMode === 'author' }">
            <input type="radio" v-model="sortMode" value="author">著者順
          </label>
          <label class="sort-option" :class="{ active: sortMode === 'added_at' }">
            <input type="radio" v-model="sortMode" value="added_at">追加順
          </label>
        </div>

        </div>

        <div class="sidebar-toolbar">
          <label class="check-all-label">
            <input type="checkbox" :checked="allChecked" @change="toggleAll">
            全選択
          </label>
          <label class="check-all-label" v-if="checkedKeys.size > 0">
            <input type="checkbox" v-model="showCheckedOnly">
            選択のみ
          </label>
          <button v-if="checkedKeys.size > 0" @click="checkedKeys = new Set()"
                  class="deselect-btn" title="選択解除">✕</button>
          <span class="entry-count">{{ filteredEntries.length }} 件<template
            v-if="priorityHiddenCount > 0"> (<button
            class="priority-hidden-btn" @click="showAllPriorities()"
            title="優先度の範囲の外にある文献も出す">ほか {{ priorityHiddenCount }} 件</button>)</template></span>
        </div>
      </div>

      <!-- 仮想スクロール: 検索結果全件ではなく、見えている範囲＋オーバースキャン分だけ
           <li> を描画する（18,000件規模だとDOM描画そのものが最大のボトルネックのため）。
           <ul> 自体の高さは全件分の高さに固定し、各行は実測高さの累積オフセットで
           絶対配置する。行の高さは measureRowHeight で実測してキャッシュに反映する。 -->
      <ul class="entry-list" ref="listViewportRef" @scroll="onListScroll"
          :style="{ position: 'relative', height: listInnerHeight }">
        <li v-for="row in visibleRows" :key="row.r.entry.cite_key"
            class="entry-item"
            :class="{ selected: selectedEntry && selectedEntry.cite_key === row.r.entry.cite_key,
                      later: row.r.entry.priority < 0 }"
            :style="{ position: 'absolute', top: row.top + 'px', left: 0, right: 0 }"
            :ref="el => measureRowHeight(el, row.r.entry.cite_key)"
            @click="selectEntry(row.r.entry.cite_key)">
          <input type="checkbox" class="entry-check"
                 :checked="checkedKeys.has(row.r.entry.cite_key)"
                 @click="toggleCheck(row.r.entry.cite_key, $event)">
          <div class="entry-info">
            <div class="entry-key" :class="{ marked: row.r.entry.priority }">
              <span v-html="row.r.hl.cite_key"></span>
              <span v-if="row.r.entry.priority > 0" class="entry-star">{{ signed(row.r.entry.priority) }}</span>
              <span v-else-if="row.r.entry.priority < 0" class="entry-later">{{ signed(row.r.entry.priority) }}</span>
              <span class="entry-type-pill">{{ row.r.entry.entry_type }}</span>
            </div>
            <div class="entry-title" v-html="row.r.hl.title || '(no title)'"></div>
            <div class="entry-meta">
              <span v-html="row.r.hl.author"></span>
              <template v-if="row.r.entry.year"> · {{ row.r.entry.year }}</template>
            </div>
            <div class="entry-tags" v-if="row.r.entry.tags && row.r.entry.tags.length > 0">
              <span v-for="tag in row.r.entry.tags" :key="tag"
                    class="entry-tag-pill"
                    @click.stop="toggleTagFilter(tag)">{{ tag }}</span>
            </div>
          </div>
        </li>
        <li v-if="searchResults.length === 0" class="entry-empty">
          一致するエントリがありません
          <div v-if="priorityHiddenCount > 0" class="entry-empty-hidden">
            優先度の範囲の外に {{ priorityHiddenCount }} 件あります
            <button class="btn btn-cancel" @click="showAllPriorities()">表示する</button>
          </div>
        </li>
      </ul>

      <!-- スマホでは、チェックするまで出さない（それまでは押せないボタンだけなので） -->
      <div class="sidebar-footer" v-show="!isMobile || checkedKeys.size > 0">
        <div class="export-row">
          <button @click="exportSelected" class="btn btn-export"
                  :disabled="checkedKeys.size === 0">
            .bib
            <span v-if="checkedKeys.size > 0" class="export-count">({{ checkedKeys.size }})</span>
          </button>
          <button @click="exportSelectedDb" class="btn btn-export"
                  :disabled="checkedKeys.size === 0">
            .db
            <span v-if="checkedKeys.size > 0" class="export-count">({{ checkedKeys.size }})</span>
          </button>
        </div>
        <div v-if="checkedKeys.size > 0" class="bulk-tag-row">
          <input v-model="bulkTagInput"
                 list="bulk-tag-datalist"
                 placeholder="タグを一括追加..."
                 class="bulk-tag-input"
                 @keydown.enter.prevent="bulkAddTag">
          <datalist id="bulk-tag-datalist">
            <option v-for="t in allTags" :key="t.name" :value="t.name"></option>
          </datalist>
          <button @click="bulkAddTag" class="btn btn-save"
                  :disabled="!bulkTagInput.trim()">追加</button>
        </div>
        <div v-if="checkedKeys.size > 0" class="bulk-tag-row">
          <select v-model="bulkPriorityInput" class="bulk-tag-input" aria-label="優先度を一括変更">
            <option value="">優先度を一括変更...</option>
            <option v-for="v in PRIORITY_CHOICES" :key="v" :value="String(v)">{{ signed(v) }}</option>
          </select>
          <button @click="bulkSetPriority" class="btn btn-save"
                  :disabled="bulkPriorityInput === ''">変更</button>
        </div>
      </div>
    </aside>

    <!-- ── Detail ── -->
    <main class="detail" v-if="selectedEntry">

      <div class="detail-header">
        <button v-if="isMobile" class="btn-back-list" @click="backToList">← 一覧</button>
        <h1 class="detail-key">{{ selectedEntry.cite_key }}</h1>
        <span class="detail-type-badge">{{ selectedEntry.entry_type }}</span>
      </div>

      <!-- Tab bar -->
      <nav class="tab-bar">
        <button class="tab-btn" :class="{ active: activeTab === 'info' }"
                @click="activeTab = 'info'">
          Info
          <span class="tab-count">{{ selectedEntry.fields.length }}</span>
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'figures' }"
                @click="activeTab = 'figures'">
          Exhibits
          <span class="tab-count">{{ figures.length }}</span>
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'markdown' }"
                @click="activeTab = 'markdown'"
                v-if="mdExtras.length > 0">
          Markdown
          <span class="tab-count">{{ mdExtras.length }}</span>
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'extras' }"
                @click="activeTab = 'extras'">
          Extras
          <span class="tab-count">{{ otherExtras.length }}</span>
        </button>
      </nav>

      <!-- ── Info tab ── -->
      <div v-show="activeTab === 'info'" class="tab-content"
           :class="{ 'tab-content-split': digestExtra }">

        <div class="fields-panel">
          <div class="fields-toolbar">
            <button @click="toggleFieldsEditMode" class="btn-edit-mode"
                    :class="{ active: fieldsEditMode }">
              {{ fieldsEditMode ? '編集モード終了' : '編集' }}
            </button>
          </div>

          <table class="kv-table">
            <tbody>
              <tr v-for="f in selectedEntry.fields" :key="f.field_key">
                <td class="kv-key">{{ f.field_key }}</td>
                <td class="kv-value">
                  <template v-if="editingFieldKey === f.field_key">
                    <textarea v-model="editingFieldVal" class="edit-textarea" rows="3"
                              @keydown.ctrl.enter="saveField" @keydown.meta.enter="saveField"></textarea>
                    <div class="edit-actions">
                      <button @click="saveField" class="btn btn-save">保存</button>
                      <button @click="cancelEditField" class="btn btn-cancel">キャンセル</button>
                    </div>
                  </template>
                  <template v-else>
                    <span class="kv-text">{{ f.field_value }}</span>
                    <div class="row-actions" v-if="fieldsEditMode">
                      <button @click="startEditField(f)" class="icon-btn" title="編集">✏️</button>
                      <button @click="deleteField(f.field_key)" class="icon-btn" title="削除">🗑️</button>
                    </div>
                  </template>
                </td>
              </tr>
            </tbody>
          </table>

          <template v-if="fieldsEditMode">
            <div v-if="showNewField" class="add-form">
              <input v-model="newFieldKey" placeholder="field_key" class="add-key-input"
                     @keydown.enter.prevent="addField">
              <textarea v-model="newFieldVal" placeholder="値" class="add-value-input" rows="2"
                        @keydown.ctrl.enter="addField" @keydown.meta.enter="addField"></textarea>
              <div class="edit-actions">
                <button @click="addField" class="btn btn-save">追加</button>
                <button @click="showNewField = false; newFieldKey = ''; newFieldVal = ''"
                        class="btn btn-cancel">キャンセル</button>
              </div>
            </div>
            <button v-else @click="showNewField = true" class="btn btn-add">+ フィールド追加</button>
          </template>

          <!-- Priority section -->
          <div class="info-section">
            <div class="info-section-label">優先度</div>
            <div class="priority-choices">
              <button v-for="v in entryPriorityChoices" :key="v"
                      class="priority-choice" :class="{ active: entryPriority === v }"
                      :aria-pressed="entryPriority === v"
                      @click="setEntryPriority(v)">{{ signed(v) }}</button>
            </div>
          </div>

          <!-- Tags section -->
          <div class="info-section">
            <div class="info-section-label">タグ</div>
            <div class="tags-pills">
              <span v-for="tag in entryTags" :key="tag" class="tag-pill">
                {{ tag }}
                <button class="tag-pill-remove" @click="removeTag(tag)" title="削除">×</button>
              </span>
              <span v-if="entryTags.length === 0" class="empty-hint">タグはまだありません。</span>
            </div>
            <div class="tag-add-row">
              <input v-model="newTagInput"
                     list="tag-datalist"
                     placeholder="タグを追加..."
                     class="tag-add-input"
                     @keydown.enter.prevent="addTag">
              <datalist id="tag-datalist">
                <option v-for="t in availableTags" :key="t.name" :value="t.name"></option>
              </datalist>
              <button @click="addTag" class="btn btn-save">追加</button>
            </div>
          </div>

          <!-- File links section -->
          <div class="info-section">
            <div class="info-section-label">ファイル</div>
            <ul class="file-list" v-if="fileExtras.length > 0">
              <li v-for="x in fileExtras" :key="x.id" class="file-list-item">
                <div class="file-list-main">
                  <a :href="x.extra_value" target="_blank" rel="noopener" class="file-link">
                    {{ fileLabel(x.extra_value) }}
                  </a>
                  <template v-if="editingFileNoteId === x.id">
                    <input v-model="editingFileNoteVal" placeholder="備考"
                           class="note-input"
                           @keydown.enter.prevent="saveFileNote(x)">
                    <div class="edit-actions">
                      <button @click="saveFileNote(x)" class="btn btn-save">保存</button>
                      <button @click="cancelEditFileNote" class="btn btn-cancel">キャンセル</button>
                    </div>
                  </template>
                  <div v-else-if="x.note" class="file-note" @click="startEditFileNote(x)"
                       title="クリックして編集">{{ x.note }}</div>
                </div>
                <div class="file-list-actions">
                  <button v-if="editingFileNoteId !== x.id" class="icon-btn" title="備考を編集"
                          @click="startEditFileNote(x)">📝</button>
                  <button class="icon-btn" title="削除" @click="removeFileLink(x.id)">🗑️</button>
                </div>
              </li>
            </ul>
            <span v-else class="empty-hint">ファイルリンクはまだありません。</span>

            <!-- ローカル限定パス（local_extras; 例: pdf_path）。表示専用、追加/編集/削除はGUI外で行う -->
            <template v-if="localFileExtras.length > 0">
              <div class="local-file-label">ローカルファイル</div>
              <ul class="file-list">
                <li v-for="x in localFileExtras" :key="x.id" class="file-list-item">
                  <div class="file-list-main">
                    <a :href="localFileUrl(selectedEntry.cite_key, x.extra_key)"
                       target="_blank" rel="noopener" class="file-link">
                      {{ localFileLabel(x.extra_key) }}
                    </a>
                    <div class="file-note-static">{{ x.extra_value }}</div>
                    <div v-if="x.note" class="file-note-static">{{ x.note }}</div>
                  </div>
                </li>
              </ul>
            </template>

            <div class="file-add-row">
              <div class="tag-add-row">
                <input v-model="newFileUrl" placeholder="https://... のURLを追加"
                       class="tag-add-input" @keydown.enter.prevent="addFileLink">
              </div>
              <div class="tag-add-row file-add-note-row">
                <input v-model="newFileNote" placeholder="備考（任意）例: 元論文 / アノテーションあり"
                       class="note-input file-add-note-input" @keydown.enter.prevent="addFileLink">
                <button @click="addFileLink" class="btn btn-save">追加</button>
              </div>
            </div>
          </div>

          <!-- Markdown (md.*) quick-add section -->
          <div class="info-section">
            <div class="info-section-label">Markdown</div>
            <div v-if="showMdAdd" class="add-form">
              <input v-model="mdAddKey" list="md-key-datalist"
                     placeholder="extra_key 例: md.digest" class="add-key-input">
              <datalist id="md-key-datalist">
                <option v-for="k in Object.keys(MD_KEY_LABELS)" :key="k" :value="k"></option>
              </datalist>
              <input v-model="mdAddNote" placeholder="備考（任意）例: 研究会報告資料"
                     class="note-input">
              <textarea v-model="mdAddVal" placeholder="内容を貼り付け、または下のボタンでファイルから読み込み"
                        class="add-value-input" rows="6"
                        @keydown.ctrl.enter="saveMdExtra" @keydown.meta.enter="saveMdExtra"></textarea>
              <label class="btn btn-add figure-file-label" style="align-self: flex-start;">
                ファイルから読み込む
                <input type="file" accept=".md,.markdown,.txt,text/*" class="figure-file-input"
                       @change="handleMdFileInput">
              </label>
              <div class="edit-actions">
                <button @click="saveMdExtra" class="btn btn-save" :disabled="mdAddBusy">
                  {{ existingMdExtra(mdAddKey.trim()) ? '上書き保存' : '追加' }}
                </button>
                <button @click="cancelMdAdd" class="btn btn-cancel">キャンセル</button>
              </div>
              <p v-if="existingMdExtra(mdAddKey.trim())" class="md-overwrite-hint">
                "{{ mdAddKey.trim() }}" は既に登録済みです。保存すると内容が上書きされます。
              </p>
            </div>
            <button v-else @click="startMdAdd" class="btn btn-add">+ md.* 追加</button>
          </div>
        </div>

        <div class="digest-panel" v-if="digestExtra" ref="digestPanelRef">
          <div v-if="digestExtra.extra_key !== 'md.digest'" class="digest-fallback-label">
            {{ mdKeyLabel(digestExtra.extra_key) }} を表示中
          </div>
          <div v-if="digestExtra.note" class="digest-note">{{ digestExtra.note }}</div>
          <markdown-renderer :content="digestExtra.extra_value"></markdown-renderer>
        </div>
      </div>

      <!-- ── Figures tab (図表メモ) ── -->
      <div v-show="activeTab === 'figures'" class="tab-content tab-content-figures"
           tabindex="0" ref="figuresPanelRef"
           @paste="handleFigurePaste" @dragover.prevent @drop.prevent="handleFigureDrop">

        <div class="figure-paste-zone">
          <span>画像をペースト (Ctrl+V) またはドラッグ&ドロップで新しい図表メモ。
                カードを選んでペースト・ドロップすると、そのメモに画像を足す</span>
          <label class="btn btn-add figure-file-label">
            ファイルを選択
            <input type="file" accept="image/*" class="figure-file-input"
                   @change="handleFigureFileInput($event)">
          </label>
          <button class="btn btn-add" @click="addTextFigure">+ テキストで追加</button>
          <span v-if="figureBusy" class="figure-uploading">アップロード中…</span>
        </div>

        <div class="figure-list" v-if="figures.length > 0">
          <div class="figure-card" v-for="(fig, idx) in figures" :key="fig.id"
               tabindex="0"
               @paste.stop="handleFigurePaste($event, fig)"
               @dragover.prevent @drop.stop.prevent="handleFigureDrop($event, fig)">
            <div class="figure-image" v-for="img in fig.images" :key="img.id">
              <img :src="figureImageUrl(img.id)" class="figure-thumb"
                   @click="openFigureLightbox(img.id)" alt="">
              <button class="icon-btn figure-image-remove" title="この画像を削除"
                      @click="deleteFigureImage(img.id)">✕</button>
            </div>
            <div class="figure-body">
              <template v-if="editingFigureId === fig.id">
                <input v-model="editingFigureLabel" class="add-key-input"
                       placeholder="ラベル 例: Fig. 3 / Table 2">
                <textarea v-model="editingFigureMemo" class="edit-textarea" rows="8"
                          placeholder="メモ (Markdown。数式は $...$ / $$...$$)"
                          @keydown.ctrl.enter="saveFigureEdit" @keydown.meta.enter="saveFigureEdit"></textarea>
                <div class="edit-actions">
                  <button @click="saveFigureEdit" class="btn btn-save">保存</button>
                  <button @click="cancelFigureEdit" class="btn btn-cancel">キャンセル</button>
                </div>
              </template>
              <template v-else>
                <div class="figure-label">{{ fig.label || '(ラベルなし)' }}</div>
                <markdown-renderer v-if="fig.memo" class="figure-memo"
                                   :content="fig.memo"></markdown-renderer>
              </template>
            </div>
            <div class="figure-actions" v-if="editingFigureId !== fig.id">
              <button class="icon-btn" title="上へ" :disabled="idx === 0"
                      @click="moveFigure(idx, -1)">↑</button>
              <button class="icon-btn" title="下へ" :disabled="idx === figures.length - 1"
                      @click="moveFigure(idx, 1)">↓</button>
              <button class="icon-btn" title="編集" @click="startEditFigure(fig)">✏️</button>
              <button class="icon-btn" title="削除" @click="deleteFigureNote(fig.id)">🗑️</button>
              <label class="btn btn-add figure-file-label figure-add-image" title="このメモに画像を足す">
                + 画像
                <input type="file" accept="image/*" class="figure-file-input"
                       @change="handleFigureFileInput($event, fig)">
              </label>
            </div>
          </div>
        </div>
        <p v-else class="empty-hint">まだ図表メモがありません。上の枠に画像をペーストするか、テキストで追加してください。</p>
      </div>

      <!-- ── Extras tab ── -->
      <div v-show="activeTab === 'extras'" class="tab-content">
        <table class="kv-table" v-if="otherExtras.length > 0">
          <tbody>
            <tr v-for="x in otherExtras" :key="x.id">
              <td class="kv-key">
                <span :class="x.extra_key.startsWith('md.') ? 'md-key-badge' : ''">
                  {{ x.extra_key }}
                </span>
              </td>
              <td class="kv-value">
                <template v-if="editingExtraId === x.id">
                  <textarea v-model="editingExtraVal" class="edit-textarea"
                            :rows="x.extra_key.startsWith('md.') ? 14 : 3"
                            @keydown.ctrl.enter="saveExtra" @keydown.meta.enter="saveExtra"></textarea>
                  <input v-model="editingExtraNote" placeholder="備考（任意）" class="note-input extra-note-input">
                  <div class="edit-actions">
                    <button @click="saveExtra" class="btn btn-save">保存</button>
                    <button @click="cancelEditExtra" class="btn btn-cancel">キャンセル</button>
                  </div>
                </template>
                <template v-else>
                  <span class="kv-text kv-truncate">{{ x.extra_value }}</span>
                  <div v-if="x.note" class="kv-note">📝 {{ x.note }}</div>
                  <div class="row-actions">
                    <button @click="startEditExtra(x)" class="icon-btn" title="編集">✏️</button>
                    <button @click="deleteExtra(x.id, x.extra_key)" class="icon-btn" title="削除">🗑️</button>
                  </div>
                </template>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="empty-hint">extras はまだありません。</p>

        <div v-if="showNewExtra" class="add-form">
          <input v-model="newExtraKey"
                 placeholder="extra_key  例: md.digest, memo, file"
                 class="add-key-input"
                 @keydown.enter.prevent="addExtra">
          <textarea v-model="newExtraVal" placeholder="値" class="add-value-input" rows="3"
                    @keydown.ctrl.enter="addExtra" @keydown.meta.enter="addExtra"></textarea>
          <input v-model="newExtraNote" placeholder="備考（任意）" class="note-input">
          <div class="edit-actions">
            <button @click="addExtra" class="btn btn-save">追加</button>
            <button @click="showNewExtra = false; newExtraKey = ''; newExtraVal = ''; newExtraNote = ''"
                    class="btn btn-cancel">キャンセル</button>
          </div>
        </div>
        <button v-else @click="showNewExtra = true" class="btn btn-add">+ extras 追加</button>
      </div>

      <!-- ── Markdown tab ── -->
      <div v-if="activeTab === 'markdown'" class="tab-content tab-content-md">
        <nav class="md-tab-bar" v-if="mdExtras.length > 1">
          <button v-for="x in mdExtras" :key="x.id"
                  class="md-tab-btn" :class="{ active: activeMdKey === x.id }"
                  :title="x.note || ''"
                  @click="activeMdKey = x.id">
            {{ mdKeyLabel(x.extra_key) }}
          </button>
        </nav>

        <template v-for="x in mdExtras" :key="x.id">
          <div v-if="activeMdKey === x.id" class="md-viewer">
            <div v-if="x.note" class="md-note">{{ x.note }}</div>
            <markdown-renderer :content="x.extra_value"></markdown-renderer>
          </div>
        </template>
      </div>

    </main>

    <!-- Empty state -->
    <main class="detail detail-empty" v-else>
      <div class="empty-message">← エントリを選択してください</div>
    </main>

  </div>

  <!-- ── Figure lightbox ── -->
  <div v-if="lightboxFigureId" class="modal-overlay figure-lightbox-overlay" @click.self="closeFigureLightbox">
    <img :src="figureImageUrl(lightboxFigureId)" class="figure-lightbox-img" alt="">
    <button class="modal-close figure-lightbox-close" @click="closeFigureLightbox" title="閉じる">✕</button>
  </div>


  <!-- ── Add entry modal ── -->
  <div v-if="showAddEntry" class="modal-overlay" @click.self="closeAddEntry">
    <div class="modal-panel">
      <div class="modal-header">
        <h2>新規文献の登録</h2>
        <button class="modal-close" @click="closeAddEntry" title="閉じる">✕</button>
      </div>

      <div class="modal-body">
        <div v-if="!addManual" class="add-entry-section manual-entry-switch">
          <button class="btn btn-manual-entry" @click="openManualEntry">✍ 項目を手で入力する</button>
          <span class="manual-entry-hint">DOI がなく、BibTeX も手元にない文献（和書・紀要など）はこちら</span>
        </div>

        <div v-if="addManual" class="add-entry-section">
          <div class="manual-entry-head">
            <div class="info-section-label">項目を入力</div>
            <button class="btn btn-cancel" @click="closeManualEntry">← DOI・BibTeX から登録に戻る</button>
          </div>
          <div class="manual-form">
            <label class="manual-row">
              <span class="manual-label">種類</span>
              <select v-model="manualForm.entry_type" class="manual-input">
                <option v-for="t in MANUAL_ENTRY_TYPES" :key="t.value" :value="t.value">{{ t.label }}</option>
              </select>
            </label>
            <label v-for="f in manualFieldDefs" :key="f.key" class="manual-row">
              <span class="manual-label">{{ f.label }}<span v-if="f.required" class="manual-required">*</span></span>
              <textarea v-if="f.multiline" v-model="manualForm[f.key]" class="manual-input" rows="2"></textarea>
              <input v-else v-model="manualForm[f.key]" class="manual-input">
              <span v-if="f.hint" class="manual-hint">{{ f.hint }}</span>
              <span v-if="manualNameReads[f.key] && manualNameReads[f.key].length" class="manual-name-read">
                <span v-for="(nm, i) in manualNameReads[f.key]" :key="i" class="manual-name-item"
                      :class="{ 'manual-name-nocomma': !nm.comma && nm.given }">
                  姓「{{ nm.family }}」<template v-if="nm.given"> 名「{{ nm.given }}」</template>
                </span>
              </span>
            </label>
          </div>
          <p class="manual-hint">タイトルを入れると citekey ができ、登録できます。空の項目は登録しません。</p>
        </div>

        <div v-if="!addManual" class="add-entry-section">
          <div class="info-section-label">DOI から取得</div>
          <div class="doi-fetch-row">
            <input v-model="addDoiInput" class="doi-input"
                   placeholder="DOI または https://doi.org/... を貼り付け"
                   @keydown.enter.prevent="fetchDoiIntoBib">
            <button class="btn btn-save" :disabled="addBusy || !addDoiInput.trim()"
                    @click="fetchDoiIntoBib">
              {{ addBusy ? '取得中…' : 'Crossref から取得' }}
            </button>
          </div>
        </div>

        <div v-if="!addManual" class="add-entry-section">
          <div class="info-section-label">BibTeX（1件のみ）</div>
          <textarea v-model="addBibText" class="edit-textarea add-bib-textarea" rows="8"
                    placeholder="@article{key, title={...}, author={Last, First and ...}, year={2026}, ...}"
                    @input="parseAddBibText"></textarea>
          <p v-if="addMultiWarn" class="warn-hint">
            複数エントリが検出されました。最初の1件のみ使用します（複数登録は bibdb を使ってください）。
          </p>
        </div>

        <p v-if="addError" class="error-hint">{{ addError }}</p>

        <div class="add-entry-section" v-if="addParsed">
          <div class="info-section-label">プレビュー</div>

          <div class="citekey-row">
            <span class="kv-key">citekey</span>
            <input v-model="addParsed.cite_key" class="add-key-input citekey-input"
                   @input="addCitekeyTouched = true">
            <button class="icon-btn" title="自動生成し直す" @click="regenAddCitekey">🔄</button>
            <span v-if="addCitekeyStatus === 'dup'" class="badge-dup">既存キーと衝突</span>
            <span v-else-if="addCitekeyStatus === 'ok'" class="badge-ok">OK（新規）</span>
          </div>

          <div class="similar-warning" v-if="similarEntries.length > 0">
            <div class="similar-warning-label">
              類似の登録が見つかりました（誤検出の可能性もあります。登録はブロックされません）
            </div>
            <div class="similar-item" v-for="c in similarEntries" :key="c.entry.cite_key">
              <span class="similar-key">{{ c.entry.cite_key }}</span>
              <span class="similar-title">{{ c.entry.title || '(no title)' }}</span>
              <span class="similar-meta">
                <template v-if="c.entry.author">{{ firstAuthor(c.entry.author) }}</template>
                <template v-if="c.entry.year"> · {{ c.entry.year }}</template>
              </span>
              <span class="similar-reason">{{ c.reason }}</span>
            </div>
          </div>

          <table v-if="!addManual" class="kv-table">
            <tbody>
              <tr>
                <td class="kv-key">entry_type</td>
                <td class="kv-value"><input v-model="addParsed.entry_type" class="add-key-input"></td>
              </tr>
              <tr v-for="(val, key) in addParsed.fields" :key="key">
                <td class="kv-key">{{ key }}</td>
                <td class="kv-value">
                  <textarea v-model="addParsed.fields[key]" class="edit-textarea" rows="2"></textarea>
                  <div class="row-actions">
                    <button class="icon-btn" title="削除" @click="removeAddField(key)">🗑️</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>

          <div v-if="!addManual" class="add-form">
            <input v-model="newAddFieldKey" placeholder="field_key" class="add-key-input"
                   @keydown.enter.prevent="addAddField">
            <textarea v-model="newAddFieldVal" placeholder="値" class="add-value-input" rows="2"
                      @keydown.ctrl.enter="addAddField" @keydown.meta.enter="addAddField"></textarea>
            <button @click="addAddField" class="btn btn-save">フィールド追加</button>
          </div>
        </div>
      </div>

      <div class="modal-footer">
        <button class="btn btn-cancel" @click="closeAddEntry">キャンセル</button>
        <button class="btn btn-save"
                :disabled="!addParsed || addBusy || addCitekeyStatus === 'dup' || !addParsed.cite_key.trim()"
                @click="submitAddEntry">
          {{ addBusy ? '登録中…' : '登録' }}
        </button>
      </div>
    </div>
  </div>
</div>
`,
});

if (STATIC) {
  STATIC.ready.then(() => app.mount('#app')).catch((e) => {
    document.getElementById('app').textContent = 'bibweb を始められませんでした: ' + (e && e.message || e);
  });
} else {
  app.mount('#app');
}
