// ReadEasy 渲染层：Markdown → HTML，并通过 webkit.messageHandlers.bridge 与原生层通信。
(() => {
  'use strict';

  const APP_BASE = document.baseURI;
  const content = document.getElementById('content');
  const baseEl = document.createElement('base');
  document.head.appendChild(baseEl);

  const post = (type, data = {}) => {
    try { window.webkit.messageHandlers.bridge.postMessage({ type, ...data }); } catch (_) { /* 非 App 环境 */ }
  };

  const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const slugify = (s) => s.trim().toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s/g, '-');

  // —— Markdown 引擎 ——

  const md = window.markdownit({
    html: true,
    linkify: true,
    highlight(code, lang) {
      if (lang && hljs.getLanguage(lang)) {
        try { return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value; } catch (_) { /* 退回纯文本 */ }
      }
      return '';
    },
  });
  md.use(window.markdownitFootnote);
  md.use(window.texmath, {
    engine: window.katex,
    delimiters: ['dollars', 'brackets'],
    katexOptions: { throwOnError: false, strict: 'ignore' },
  });

  const inlineText = (inline) => (inline && inline.children ? inline.children : [])
    .filter((t) => t.type === 'text' || t.type === 'code_inline' || t.type === 'math_inline')
    .map((t) => t.content)
    .join('');

  // 标题加 id，同时收集大纲
  md.core.ruler.push('heading_ids', (state) => {
    const used = Object.create(null);
    const headings = [];
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.type !== 'heading_open') continue;
      const text = inlineText(tokens[i + 1]);
      let id = slugify(text) || 'section';
      if (id in used) id = `${id}-${++used[id]}`;
      else used[id] = 0;
      t.attrSet('id', id);
      headings.push({ id, level: Number(t.tag.slice(1)), text });
    }
    state.env.headings = headings;
  });

  // GFM 任务列表：- [ ] / - [x]
  md.core.ruler.push('task_lists', (state) => {
    const tokens = state.tokens;
    for (let i = 2; i < tokens.length; i++) {
      const inline = tokens[i];
      if (inline.type !== 'inline' || tokens[i - 1].type !== 'paragraph_open' || tokens[i - 2].type !== 'list_item_open') continue;
      const first = inline.children[0];
      if (!first || first.type !== 'text') continue;
      const m = /^\[([ xX])\](?:\s+|$)/.exec(first.content);
      if (!m) continue;
      first.content = first.content.slice(m[0].length);
      const box = new state.Token('html_inline', '', 0);
      box.content = `<input type="checkbox" class="task" disabled${m[1] === ' ' ? '' : ' checked'}>`;
      inline.children.unshift(box);
      tokens[i - 2].attrJoin('class', 'task-item');
    }
  });

  // GitHub 提示块：> [!NOTE]
  const ALERTS = { NOTE: '说明', TIP: '提示', IMPORTANT: '重要', WARNING: '警告', CAUTION: '注意' };
  md.core.ruler.push('alerts', (state) => {
    const tokens = state.tokens;
    for (let i = 0; i + 2 < tokens.length; i++) {
      if (tokens[i].type !== 'blockquote_open' || tokens[i + 1].type !== 'paragraph_open' || tokens[i + 2].type !== 'inline') continue;
      const inline = tokens[i + 2];
      const first = inline.children[0];
      const m = first && first.type === 'text' && /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(first.content);
      if (!m) continue;
      const kind = m[1].toUpperCase();
      inline.children.shift();
      const next = inline.children[0];
      if (next && (next.type === 'softbreak' || next.type === 'hardbreak')) inline.children.shift();
      if (!inline.children.length) {
        tokens[i + 1].hidden = true;
        tokens[i + 3].hidden = true;
      }
      tokens[i].attrJoin('class', `alert alert-${kind.toLowerCase()}`);
      const title = new state.Token('html_block', '', 0);
      title.content = `<p class="alert-title">${ALERTS[kind]}</p>\n`;
      tokens.splice(i + 1, 0, title);
    }
  });

  const defaultFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const lang = token.info.trim().split(/\s+/)[0].toLowerCase();
    if (lang === 'mermaid') {
      env.mermaid = true;
      return `<div class="mermaid-block" data-src="${escapeHtml(token.content)}"></div>\n`;
    }
    if (lang === 'math') {
      return katex.renderToString(token.content, { displayMode: true, throwOnError: false, strict: 'ignore' });
    }
    const label = lang ? `<span class="code-lang">${escapeHtml(lang)}</span>` : '';
    return `<div class="code-block"><div class="code-tools">${label}<button class="code-copy" type="button">复制</button></div>${defaultFence(tokens, idx, options, env, self)}</div>\n`;
  };

  md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';

  // —— Front matter ——

  const FRONT_MATTER = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

  function splitFrontMatter(src) {
    const m = FRONT_MATTER.exec(src);
    return m ? [m[1], src.slice(m[0].length)] : [null, src];
  }

  const frontMatterHtml = (yaml) =>
    `<details class="front-matter"><summary>Front Matter</summary><pre><code>${hljs.highlight(yaml, { language: 'yaml', ignoreIllegals: true }).value}</code></pre></details>`;

  // —— Mermaid（按需加载）——

  const darkQuery = matchMedia('(prefers-color-scheme: dark)');
  const mermaidCache = new Map();
  let mermaidLoading = null;
  let mermaidTheme = null;
  let mermaidSeq = 0;

  // —— 配色 ——
  // 浅色、深色外观各选一款，系统切换深浅色时跟着换；light、dark 即默认配色，不设置 data-theme

  let themes = { light: 'light', dark: 'dark' };
  const currentTheme = () => (darkQuery.matches ? themes.dark : themes.light);

  function applyTheme() {
    const theme = currentTheme();
    if (theme === 'light' || theme === 'dark') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }

  async function setTheme(light, dark) {
    const before = currentTheme();
    themes = { light, dark };
    applyTheme();
    if (currentTheme() !== before) await refreshMermaid();
  }

  // 默认配色用 Mermaid 自带主题；护眼配色用 base 主题，颜色取自 reader.css 里的 --mm-* 变量
  function mermaidConfig(theme) {
    const config = {
      startOnLoad: false,
      securityLevel: 'strict',
      fontFamily: '-apple-system, "PingFang SC", sans-serif',
    };
    if (theme === 'light' || theme === 'dark') return { ...config, theme: theme === 'dark' ? 'dark' : 'default' };
    const css = getComputedStyle(document.documentElement);
    const v = (name) => css.getPropertyValue(name).trim();
    return {
      ...config,
      theme: 'base',
      themeVariables: {
        darkMode: darkQuery.matches,
        fontFamily: config.fontFamily,
        background: v('--bg'),
        primaryColor: v('--mm-node'),
        primaryTextColor: v('--fg'),
        primaryBorderColor: v('--mm-border'),
        secondaryColor: v('--mm-alt'),
        secondaryTextColor: v('--fg'),
        secondaryBorderColor: v('--mm-border'),
        tertiaryColor: v('--mm-cluster'),
        tertiaryTextColor: v('--fg'),
        tertiaryBorderColor: v('--mm-border'),
        lineColor: v('--mm-line'),
        textColor: v('--fg'),
        edgeLabelBackground: v('--code-bg'),
        clusterBkg: v('--mm-cluster'),
        clusterBorder: v('--mm-border'),
        noteBkgColor: v('--card-bg'),
        noteTextColor: v('--fg'),
        noteBorderColor: v('--note-line'),
      },
    };
  }

  function loadMermaid() {
    if (window.mermaid) return Promise.resolve();
    if (!mermaidLoading) {
      mermaidLoading = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = new URL('vendor/mermaid.min.js', APP_BASE).href;
        s.onload = resolve;
        s.onerror = () => { mermaidLoading = null; reject(new Error('Mermaid 加载失败')); };
        document.head.appendChild(s);
      });
    }
    return mermaidLoading;
  }

  function showError(block, message) {
    block.innerHTML = `<pre class="render-error">${escapeHtml(message)}</pre>`;
  }

  async function renderMermaid(root) {
    const blocks = root.querySelectorAll('.mermaid-block');
    if (!blocks.length) return;
    try {
      await loadMermaid();
    } catch (e) {
      blocks.forEach((b) => showError(b, e.message));
      return;
    }
    const theme = currentTheme();
    if (mermaidTheme !== theme) {
      mermaid.initialize(mermaidConfig(theme));
      mermaidTheme = theme;
    }
    for (const block of blocks) {
      const src = block.dataset.src;
      const key = `${theme}\u0000${src}`;
      let svg = mermaidCache.get(key);
      if (!svg) {
        const id = `mermaid-${++mermaidSeq}`;
        try {
          ({ svg } = await mermaid.render(id, src));
          mermaidCache.set(key, svg);
        } catch (e) {
          document.getElementById(`d${id}`)?.remove();
          showError(block, `Mermaid 语法错误\n${e && e.message ? e.message : e}`);
          continue;
        }
      }
      block.innerHTML = svg;
    }
  }

  // 配色变了重画图表，预览打开着的话跟着更新
  async function refreshMermaid() {
    const viewing = viewerIndex();
    await renderMermaid(content);
    if (viewing >= 0) syncViewer(viewing);
  }

  darkQuery.addEventListener('change', () => {
    applyTheme();
    refreshMermaid();
  });

  // —— 渲染 ——

  let renderSeq = 0;
  let headingEls = [];

  async function render(p) {
    const seq = ++renderSeq;
    if (p.base) baseEl.href = p.base;
    if (Array.isArray(p.notes)) notes = p.notes;
    // 切换文件时关掉备注卡片；自动刷新时保留，写了一半的备注不会丢
    if (!p.keepScroll) {
      pendingNote = null;
      closeCard();
      lastPlacement = '';
    }
    hideNoteButton();
    const [frontMatter, body] = splitFrontMatter(p.markdown || '');
    const env = {};
    let html = md.render(body, env);
    if (frontMatter !== null) html = frontMatterHtml(frontMatter) + html;

    const staging = document.createElement('div');
    staging.innerHTML = html;
    if (env.mermaid) await renderMermaid(staging);
    if (seq !== renderSeq) return false;

    const prevY = window.scrollY;
    const viewing = p.keepScroll ? viewerIndex() : -1;
    content.replaceChildren(...staging.childNodes);
    headingEls = [...content.querySelectorAll('h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]')];
    markNotes();
    // 自动刷新时预览跟着更新；切换文件则关闭预览
    if (viewing >= 0) syncViewer(viewing);
    else closeViewer(false);

    if (p.anchor) settleScroll(() => scrollToId(p.anchor, false));
    else if (p.keepScroll) settleScroll(() => window.scrollTo(0, prevY));
    else settleScroll(() => window.scrollTo(0, p.scrollY || 0));

    positionCard();
    captureAnchor();
    post('headings', { headings: env.headings || [] });
    lastActive = undefined;
    updateActive();
    if (findQuery) refreshFind();
    return true;
  }

  // 图片加载会撑开页面，等图片就绪后再校正一次滚动位置（期间用户自己滚动过就不动）
  function settleScroll(apply) {
    apply();
    const pending = [...content.querySelectorAll('img')].filter((img) => !img.complete);
    if (!pending.length) return;
    const y0 = window.scrollY;
    const loaded = Promise.all(pending.map((img) => new Promise((r) => {
      img.addEventListener('load', r, { once: true });
      img.addEventListener('error', r, { once: true });
    })));
    Promise.race([loaded, new Promise((r) => setTimeout(r, 1500))]).then(() => {
      if (Math.abs(window.scrollY - y0) < 2) apply();
    });
  }

  function scrollToId(id, smooth) {
    const el = document.getElementById(id) || document.getElementById(slugify(id)) || document.getElementsByName(id)[0];
    if (el) el.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
  }

  // —— 当前阅读位置（大纲高亮）——

  let lastActive;
  let ticking = false;
  let scrollTimer = null;
  const reportScroll = () => post('scroll', { y: window.scrollY });

  function updateActive() {
    let active = headingEls.length ? headingEls[0].id : null;
    const atBottom = window.scrollY > 0
      && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
    const limit = atBottom ? window.innerHeight : 90;
    for (const h of headingEls) {
      if (h.getBoundingClientRect().top <= limit) active = h.id;
      else break;
    }
    if (active !== lastActive) {
      lastActive = active;
      post('active', { id: active });
    }
  }

  window.addEventListener('scroll', () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(reportScroll, 120);
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      updateActive();
      captureAnchor();
    });
  }, { passive: true });

  // —— 重新排版时保持阅读位置 ——
  // 字号、正文宽度、窗口大小变化都会让内容重新换行，以视口顶部所在的段落为锚点恢复位置

  let anchor = null;

  function captureAnchor() {
    const blocks = content.children;
    let lo = 0;
    let hi = blocks.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (blocks[mid].getBoundingClientRect().bottom > 0) {
        found = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (found < 0 || window.scrollY <= 0) {
      anchor = null;
      return;
    }
    const r = blocks[found].getBoundingClientRect();
    anchor = { el: blocks[found], ratio: r.height ? -r.top / r.height : 0 };
  }

  function restoreAnchor() {
    if (!anchor || !anchor.el.isConnected) return;
    const r = anchor.el.getBoundingClientRect();
    window.scrollBy(0, r.top + anchor.ratio * r.height);
  }

  function setWidth(width) {
    if (getComputedStyle(content).getPropertyValue('--content-width').trim() === width) return;
    document.documentElement.style.setProperty('--content-width', width);
    restoreAnchor();
    positionCard();
    requestAnimationFrame(updateActive);
  }

  // 窗口尺寸变化（包括原生层调整字号、开关侧边栏和大纲）会改变排版和标题位置
  window.addEventListener('resize', () => {
    restoreAnchor();
    hideNoteButton();
    positionCard();
    requestAnimationFrame(updateActive);
  });

  // —— 图片 / 图表预览 ——

  const VIEWER_PAD = 28;
  const VIEWER_BAR = 60; // 底部工具条占用的高度
  const VIEWER_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4, 5, 6, 8];
  const icon = (d) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;

  const viewerEl = document.createElement('div');
  viewerEl.className = 'viewer';
  viewerEl.innerHTML = '<div class="viewer-bar">'
    + `<button type="button" data-act="out" title="缩小">${icon('M3.5 8h9')}</button>`
    + '<button type="button" data-act="toggle" class="viewer-scale"></button>'
    + `<button type="button" data-act="in" title="放大">${icon('M3.5 8h9M8 3.5v9')}</button>`
    + '<span class="viewer-sep"></span>'
    + `<button type="button" data-act="close" title="关闭">${icon('M4.5 4.5l7 7M11.5 4.5l-7 7')}</button>`
    + '</div>';
  document.body.appendChild(viewerEl);
  const viewerScale = viewerEl.querySelector('.viewer-scale');

  // 当前预览：source 是页面里的原图，w/h 是原始尺寸，x/y/scale 是显示位置和倍率
  let view = null;
  let animTimer = null;
  let drag = null;

  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const areaW = () => innerWidth - VIEWER_PAD * 2;
  const areaH = () => innerHeight - VIEWER_PAD * 2 - VIEWER_BAR;
  const centerY = () => VIEWER_PAD + areaH() / 2;

  // 可以点开预览的元素：Mermaid 图表、没有被链接包住的图片
  const zoomables = () => [...content.querySelectorAll('.mermaid-block > svg, img')].filter((el) => !el.closest('a[href]'));
  const viewerIndex = () => (view ? zoomables().indexOf(view.source) : -1);

  function zoomableAt(target) {
    if (target.closest('a[href]')) return null;
    const svg = target.closest('.mermaid-block > svg');
    if (svg) return svg;
    const img = target.closest('img');
    return img && content.contains(img) && img.complete && img.naturalWidth ? img : null;
  }

  function viewerItem(source) {
    const rect = source.getBoundingClientRect();
    if (source instanceof SVGSVGElement) {
      const box = source.viewBox.baseVal;
      const w = box && box.width ? box.width : rect.width;
      const h = box && box.height ? box.height : rect.height;
      const item = source.cloneNode(true);
      ['width', 'height', 'style'].forEach((a) => item.removeAttribute(a));
      if (!item.hasAttribute('viewBox')) item.setAttribute('viewBox', `0 0 ${w} ${h}`);
      item.classList.add('viewer-item');
      return { item, w, h };
    }
    const item = new Image();
    item.src = source.currentSrc || source.src;
    item.alt = source.alt;
    item.draggable = false;
    item.className = 'viewer-item';
    return { item, w: source.naturalWidth || rect.width, h: source.naturalHeight || rect.height };
  }

  function fitScale() {
    return clamp(Math.min(areaW() / view.w, areaH() / view.h), 0.05, view.maxFit);
  }

  function setAnimating(on) {
    clearTimeout(animTimer);
    viewerEl.classList.toggle('animating', !!on);
    if (on) animTimer = setTimeout(() => viewerEl.classList.remove('animating'), 260);
  }

  function placeItem(x, y, w, h) {
    const s = view.item.style;
    s.width = `${w}px`;
    s.height = `${h}px`;
    s.transform = `translate(${x}px, ${y}px)`;
  }

  // 比可视区域小时居中；比可视区域大时限制拖动范围，图片边缘不会被拖进视野内部
  function layoutViewer() {
    const w = view.w * view.scale;
    const h = view.h * view.scale;
    view.x = w <= areaW() ? (innerWidth - w) / 2 : clamp(view.x, innerWidth - VIEWER_PAD - w, VIEWER_PAD);
    view.y = h <= areaH() ? VIEWER_PAD + (areaH() - h) / 2 : clamp(view.y, VIEWER_PAD + areaH() - h, VIEWER_PAD);
    placeItem(view.x, view.y, w, h);
    viewerEl.classList.toggle('pannable', w > areaW() || h > areaH());
    viewerScale.textContent = `${Math.round(view.scale * 100)}%`;
    viewerScale.title = view.fitted ? '实际大小' : '适合窗口';
  }

  function openViewer(source) {
    closeViewer(false);
    const { item, w, h } = viewerItem(source);
    if (!w || !h) return;
    const inline = source instanceof SVGSVGElement;
    // 矢量图放大不会糊，适合窗口时最多放大到 2 倍；位图最多显示到原始大小
    const maxFit = inline || /\.svg(?:[?#]|$)/i.test(source.src) ? 2 : 1;
    view = { source, item, w, h, inline, maxFit, src: inline ? '' : source.src, scale: 1, x: 0, y: 0, fitted: true };
    hideNoteButton();
    viewerEl.prepend(item);
    viewerEl.classList.add('visible');
    // 先放在原图的位置，再过渡到适合窗口的大小
    const from = source.getBoundingClientRect();
    placeItem(from.left, from.top, from.width, from.height);
    viewerEl.getBoundingClientRect();
    view.scale = fitScale();
    setAnimating(true);
    layoutViewer();
    viewerEl.classList.add('open');
    post('viewer', { open: true });
  }

  function closeViewer(animated) {
    if (!view) return;
    const { item, source } = view;
    const to = animated && source.isConnected ? source.getBoundingClientRect() : null;
    if (to && to.bottom > 0 && to.top < innerHeight) {
      setAnimating(true);
      placeItem(to.left, to.top, to.width, to.height);
    } else {
      item.style.opacity = 0;
    }
    view = null;
    drag = null;
    viewerEl.classList.remove('open', 'dragging');
    const finish = () => {
      item.remove();
      if (!view) viewerEl.classList.remove('visible');
    };
    if (animated) setTimeout(finish, 220);
    else finish();
    post('viewer', { open: false });
  }

  // 内容重新渲染后（自动刷新、切换深浅色）换成新的同一张图，保持缩放和位置
  function syncViewer(index) {
    if (!view) return;
    const next = zoomables()[index];
    if (!next || (next instanceof SVGSVGElement) !== view.inline || (!view.inline && next.src !== view.src)) {
      closeViewer(false);
      return;
    }
    view.source = next;
    if (!view.inline) return;
    const { item, w, h } = viewerItem(next);
    view.item.replaceWith(item);
    Object.assign(view, { item, w, h });
    if (view.fitted) view.scale = fitScale();
    layoutViewer();
  }

  function zoomAt(scale, cx, cy, animated) {
    const s = clamp(scale, Math.min(fitScale(), 1) / 2, VIEWER_STEPS[VIEWER_STEPS.length - 1]);
    view.x = cx - (cx - view.x) * (s / view.scale);
    view.y = cy - (cy - view.y) * (s / view.scale);
    view.scale = s;
    view.fitted = false;
    setAnimating(animated);
    layoutViewer();
  }

  function fitViewer() {
    view.scale = fitScale();
    view.fitted = true;
    setAnimating(true);
    layoutViewer();
  }

  function panBy(dx, dy, animated) {
    view.x += dx;
    view.y += dy;
    setAnimating(animated);
    layoutViewer();
  }

  // step：1 放大一档，-1 缩小一档，0 在「适合窗口」和「实际大小」之间切换
  function viewerZoom(step) {
    if (!view) return;
    if (step === 0) {
      if (view.fitted) zoomAt(1, innerWidth / 2, centerY(), true);
      else fitViewer();
      return;
    }
    const next = step > 0
      ? VIEWER_STEPS.find((v) => v > view.scale + 0.001)
      : [...VIEWER_STEPS].reverse().find((v) => v < view.scale - 0.001);
    zoomAt(next ?? view.scale, innerWidth / 2, centerY(), true);
  }

  viewerEl.querySelector('.viewer-bar').addEventListener('click', (e) => {
    const act = e.target.closest('button')?.dataset.act;
    if (act === 'in') viewerZoom(1);
    else if (act === 'out') viewerZoom(-1);
    else if (act === 'toggle') viewerZoom(0);
    else if (act === 'close') closeViewer(true);
  });

  // 拖动平移；在图片外单击（没有拖动）关闭预览
  viewerEl.addEventListener('pointerdown', (e) => {
    if (!view || e.button !== 0 || e.target.closest('.viewer-bar')) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, onItem: !!e.target.closest('.viewer-item') };
    viewerEl.setPointerCapture(e.pointerId);
  });

  viewerEl.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 3) return;
      drag.moved = true;
      viewerEl.classList.add('dragging');
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    panBy(dx, dy, false);
  });

  viewerEl.addEventListener('pointerup', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { moved, onItem } = drag;
    drag = null;
    viewerEl.classList.remove('dragging');
    if (!moved && !onItem) closeViewer(true);
  });

  viewerEl.addEventListener('pointercancel', () => {
    drag = null;
    viewerEl.classList.remove('dragging');
  });

  // 双击：适合窗口时放大到至少实际大小，否则恢复适合窗口
  viewerEl.addEventListener('dblclick', (e) => {
    if (!view || !e.target.closest('.viewer-item')) return;
    if (view.fitted) zoomAt(Math.max(1, view.scale * 2), e.clientX, e.clientY, true);
    else fitViewer();
  });

  // 触控板双指滑动平移；按住 ⌘ 滚动缩放（捏合由原生层转发给 viewerPinch）
  viewerEl.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!view) return;
    if (e.ctrlKey || e.metaKey) {
      zoomAt(view.scale * clamp(Math.exp(-e.deltaY * 0.01), 0.8, 1.25), e.clientX, e.clientY, false);
    } else {
      const k = e.deltaMode === 1 ? 16 : 1;
      panBy(-e.deltaX * k, -e.deltaY * k, false);
    }
  }, { passive: false });

  document.addEventListener('keydown', (e) => {
    if (!view || e.metaKey || e.ctrlKey) return;
    const pan = { ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] }[e.key];
    if (e.key === 'Escape') closeViewer(true);
    else if (pan) panBy(pan[0], pan[1], true);
    else if (![' ', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) return;
    // 预览打开时不让底下的页面跟着滚动
    e.preventDefault();
  });

  window.addEventListener('resize', () => {
    if (!view) return;
    if (view.fitted) view.scale = fitScale();
    layoutViewer();
  });


  // —— 备注 ——
  // 备注由原生层保存（不写回 Markdown 文件），页面负责划词、在正文里标出来、查看和编辑。
  // 定位靠「原文 + 前后文 + 位置」：每次渲染都在当前内容里重新查找原文，前后文最吻合、离原位置最近的一处胜出；
  // 文件改动后找不到原文的备注报告给原生层，在边栏里单独列出。

  const NOTE_CONTEXT = 32;
  const SPACE = /\s/;
  let notes = [];
  let pendingNote = null; // 正在新建的备注：{ quote, prefix, suffix, start, saving }
  let card = null; // 打开着的备注卡片：{ id, editing, initial, side, top, left }，id 为空表示新建
  let lastPlacement = '';

  // 正文的纯文字，跳过 Mermaid 图、公式的 MathML 副本和代码块工具条，空白合并成一个空格。
  // toNorm：原始位置 → 合并空白后的位置；toRaw 反过来
  function textModel() {
    const nodes = [];
    const starts = [];
    const index = new Map();
    let raw = '';
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        return !p || p.closest('svg, .katex-mathml, .code-tools, style, script, textarea')
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    while (walker.nextNode()) {
      const node = walker.currentNode;
      index.set(node, nodes.length);
      nodes.push(node);
      starts.push(raw.length);
      raw += node.nodeValue;
    }
    const chars = [];
    const toRaw = [];
    const toNorm = new Int32Array(raw.length + 1);
    let space = true;
    for (let i = 0; i < raw.length; i++) {
      toNorm[i] = chars.length;
      const c = raw[i];
      if (SPACE.test(c)) {
        if (space) continue;
        space = true;
        chars.push(' ');
      } else {
        space = false;
        chars.push(c);
      }
      toRaw.push(i);
    }
    toNorm[raw.length] = chars.length;
    toRaw.push(raw.length);
    return { nodes, starts, index, length: raw.length, norm: chars.join(''), toRaw, toNorm };
  }

  // 选区边界 → 原始文字里的位置。边界落在元素上时取它后面第一个文字节点的开头
  function rawOffset(m, container, offset) {
    const i = container.nodeType === Node.TEXT_NODE ? m.index.get(container) : undefined;
    if (i !== undefined) return m.starts[i] + Math.min(offset, container.length);
    const probe = document.createRange();
    probe.setStart(container, offset);
    let lo = 0;
    let hi = m.nodes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (probe.comparePoint(m.nodes[mid], 0) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo < m.nodes.length ? m.starts[lo] : m.length;
  }

  function contentSelection() {
    const sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    if (!range.intersectsNode(content) || cardEl.contains(range.commonAncestorContainer)) return null;
    return range;
  }

  function anchorFor(range) {
    const m = textModel();
    let s = m.toNorm[rawOffset(m, range.startContainer, range.startOffset)];
    let e = m.toNorm[rawOffset(m, range.endContainer, range.endOffset)];
    while (s < e && m.norm[s] === ' ') s++;
    while (e > s && m.norm[e - 1] === ' ') e--;
    if (e <= s) return null;
    return {
      quote: m.norm.slice(s, e),
      prefix: m.norm.slice(Math.max(0, s - NOTE_CONTEXT), s),
      suffix: m.norm.slice(e, e + NOTE_CONTEXT),
      start: s,
    };
  }

  const sharedTail = (a, b) => {
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    return n;
  };
  const sharedHead = (a, b) => {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
  };

  // 原文出现多处时，前后文吻合的字数多者胜，一样多取离原位置近的；找不到返回 -1
  function locate(m, note) {
    const q = note.quote;
    if (!q) return -1;
    let best = -1;
    let bestScore = -1;
    let bestDist = Infinity;
    for (let at = m.norm.indexOf(q); at !== -1; at = m.norm.indexOf(q, at + 1)) {
      const end = at + q.length;
      const score = sharedTail(m.norm.slice(Math.max(0, at - note.prefix.length), at), note.prefix)
        + sharedHead(m.norm.slice(end, end + note.suffix.length), note.suffix);
      const dist = Math.abs(at - note.start);
      if (score > bestScore || (score === bestScore && dist < bestDist)) {
        best = at;
        bestScore = score;
        bestDist = dist;
      }
    }
    return best;
  }

  function noteMark(note, child) {
    const mark = document.createElement('mark');
    mark.className = 'note-mark';
    if (note.id) {
      mark.dataset.note = note.id;
      if (card && card.id === note.id) mark.classList.add('active');
    } else {
      mark.classList.add('pending');
    }
    mark.append(child);
    return mark;
  }

  const isInline = (n) => !!n && (n.nodeType === Node.TEXT_NODE
    || (n.nodeType === Node.ELEMENT_NODE && getComputedStyle(n).display.startsWith('inline')));

  // 把一个文字节点按备注边界切开，被备注覆盖的片段包进 <mark>；几条备注重叠时嵌套
  function wrapText(node, segs) {
    const text = node.nodeValue;
    // 只有空白的节点夹在行内内容之间才包（下划线不断开）；块与块之间的换行不包，免得影响表格、列表排版
    if (!text.trim() && !(isInline(node.previousSibling) && isInline(node.nextSibling))) return;
    const cuts = [...new Set([0, text.length, ...segs.flatMap((g) => [g.s, g.e])])].sort((a, b) => a - b);
    const frag = document.createDocumentFragment();
    for (let k = 1; k < cuts.length; k++) {
      const a = cuts[k - 1];
      const b = cuts[k];
      let piece = document.createTextNode(text.slice(a, b));
      for (let j = segs.length - 1; j >= 0; j--) {
        if (segs[j].s <= a && segs[j].e >= b) piece = noteMark(segs[j].note, piece);
      }
      frag.append(piece);
    }
    node.replaceWith(frag);
  }

  function markNotes() {
    const list = pendingNote ? [...notes, pendingNote] : notes;
    const placed = [];
    const missing = [];
    if (list.length) {
      const m = textModel();
      const segments = new Map();
      for (const note of list) {
        const at = locate(m, note);
        if (at < 0) {
          if (note.id) missing.push(note.id);
          continue;
        }
        if (note.id) placed.push([note.id, at]);
        const rs = m.toRaw[at];
        const re = m.toRaw[at + note.quote.length - 1] + 1;
        // 从包含起点的文字节点开始
        let lo = 0;
        let hi = m.starts.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (m.starts[mid] <= rs) lo = mid + 1;
          else hi = mid;
        }
        for (let i = Math.max(lo - 1, 0); i < m.nodes.length && m.starts[i] < re; i++) {
          const s = Math.max(rs - m.starts[i], 0);
          const e = Math.min(re - m.starts[i], m.nodes[i].length);
          if (e <= s) continue;
          if (!segments.has(i)) segments.set(i, []);
          segments.get(i).push({ s, e, note });
        }
      }
      segments.forEach((segs, i) => wrapText(m.nodes[i], segs));
    }
    placed.sort((a, b) => a[1] - b[1]);
    const ids = placed.map((p) => p[0]);
    const key = JSON.stringify([ids, missing]);
    if (key !== lastPlacement) {
      lastPlacement = key;
      post('notes', { placed: ids, missing });
    }
  }

  function unwrapNotes() {
    const marks = content.querySelectorAll('mark.note-mark');
    if (!marks.length) return;
    const parents = new Set();
    for (const mark of marks) {
      parents.add(mark.parentNode);
      mark.replaceWith(...mark.childNodes);
    }
    parents.forEach((p) => p.normalize());
  }

  function applyNotes() {
    unwrapNotes();
    markNotes();
    positionCard();
  }

  function setNotes(list) {
    notes = Array.isArray(list) ? list : [];
    if (pendingNote && pendingNote.saving) pendingNote = null;
    if (card && card.id) {
      const note = notes.find((n) => n.id === card.id);
      if (!note) closeCard();
      else if (!card.editing) fillCard(note); // 其他窗口改了这条备注
    }
    applyNotes();
  }

  // —— 备注卡片：查看 / 编辑 ——

  const cardEl = document.createElement('div');
  cardEl.className = 'note-card';
  document.body.appendChild(cardEl);

  const noteFor = (id) => (id ? notes.find((n) => n.id === id) : pendingNote);
  const marksOf = (id) => [...content.querySelectorAll(
    id ? `mark.note-mark[data-note="${CSS.escape(id)}"]` : 'mark.note-mark.pending')];
  const cardInput = () => (card && card.editing ? cardEl.querySelector('textarea') : null);
  const cardDirty = () => {
    const input = cardInput();
    return !!input && input.value.trim() !== card.initial.trim();
  };

  function formatTime(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}年`;
    return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fitInput(input) {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight + 2, 240)}px`;
  }

  function syncSave() {
    const input = cardInput();
    const save = cardEl.querySelector('[data-act="save"]');
    if (input && save) save.disabled = !input.value.trim();
  }

  function fillCard(note) {
    if (card.editing) {
      cardEl.innerHTML = '<div class="note-quote"></div>'
        + '<textarea rows="3" placeholder="写下备注…"></textarea>'
        + '<div class="note-actions"><span class="note-hint">⌘↩ 保存</span>'
        + '<button type="button" data-act="cancel">取消</button>'
        + '<button type="button" data-act="save" class="primary">保存</button></div>';
      cardEl.querySelector('.note-quote').textContent = note.quote;
      const input = cardEl.querySelector('textarea');
      input.value = note.text || '';
      fitInput(input);
      syncSave();
    } else {
      cardEl.innerHTML = '<div class="note-text"></div>'
        + '<div class="note-actions"><span class="note-meta"></span>'
        + '<button type="button" data-act="edit">编辑</button>'
        + '<button type="button" data-act="delete">删除</button></div>';
      cardEl.querySelector('.note-text').textContent = note.text;
      cardEl.querySelector('.note-meta').textContent = formatTime(note.modified);
    }
  }

  function openCard(id, editing) {
    const input = cardInput();
    if (input && card.id === id && editing) {
      input.focus();
      return true;
    }
    if (card && card.id !== id) closeCard();
    const note = noteFor(id);
    if (!note) return false;
    hideNoteButton();
    card = { id, editing, initial: editing ? note.text || '' : '' };
    content.querySelectorAll('mark.note-mark.active').forEach((m) => m.classList.remove('active'));
    if (id) marksOf(id).forEach((m) => m.classList.add('active'));
    cardEl.classList.add('open');
    fillCard(note);
    positionCard(true);
    const field = cardInput();
    if (field) {
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    }
    return true;
  }

  function closeCard() {
    if (!card) return;
    const wasNew = !card.id;
    card = null;
    cardEl.classList.remove('open');
    cardEl.replaceChildren();
    content.querySelectorAll('mark.note-mark.active').forEach((m) => m.classList.remove('active'));
    if (wasNew && pendingNote && !pendingNote.saving) {
      pendingNote = null;
      applyNotes();
    }
  }

  // 卡片放在备注文字下方，下方放不下且上方更宽裕时放上方；choose 为 false 时沿用上次的方向，打字时不来回跳
  function positionCard(choose) {
    if (!card) return;
    const w = cardEl.offsetWidth;
    const h = cardEl.offsetHeight;
    const rects = marksOf(card.id).flatMap((m) => [...m.getClientRects()]).filter((r) => r.width || r.height);
    if (rects.length) {
      const top = rects.reduce((v, r) => Math.min(v, r.top), Infinity);
      const bottom = rects.reduce((v, r) => Math.max(v, r.bottom), -Infinity);
      if (choose || !card.side) {
        const below = innerHeight - bottom - 12;
        card.side = h + 8 <= below || below >= top - 12 ? 'below' : 'above';
      }
      const y = card.side === 'below' ? bottom + 8 : top - 8 - h;
      card.top = Math.max(8, y + scrollY);
      card.left = clamp(rects[0].left - 12, 16, Math.max(16, innerWidth - w - 16)) + scrollX;
    } else if (card.top == null) {
      // 找不到对应的文字（原文已经不在了）时放在视口里
      card.top = scrollY + Math.max(16, (innerHeight - h) / 3);
      card.left = scrollX + Math.max(16, (innerWidth - w) / 2);
    }
    cardEl.style.top = `${card.top}px`;
    cardEl.style.left = `${card.left}px`;
  }

  function saveCard() {
    const input = cardInput();
    const text = input ? input.value.trim() : '';
    if (!text) return;
    if (card.id) {
      if (text !== card.initial.trim()) post('noteUpdate', { id: card.id, text });
    } else if (pendingNote) {
      // 原生层保存后会下发新的备注列表，到时再去掉临时高亮，中间不闪
      const { quote, prefix, suffix, start } = pendingNote;
      pendingNote.saving = true;
      post('noteAdd', { quote, prefix, suffix, start, text });
    }
    closeCard();
  }

  cardEl.addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (!button || !card) return;
    const act = button.dataset.act;
    if (act === 'save') saveCard();
    else if (act === 'cancel') closeCard();
    else if (act === 'edit') openCard(card.id, true);
    else if (act === 'delete') {
      // 点两次才删，免得误触
      if (!button.classList.contains('confirm')) {
        button.classList.add('confirm');
        button.textContent = '确认删除';
        return;
      }
      post('noteDelete', { id: card.id });
      closeCard();
    }
  });

  cardEl.addEventListener('input', (e) => {
    if (e.target.tagName !== 'TEXTAREA') return;
    fitInput(e.target);
    syncSave();
    positionCard();
  });

  document.addEventListener('keydown', (e) => {
    if (!card || view || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') closeCard();
    else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && card.editing) saveCard();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  // 点到卡片外面关闭卡片；写了一半的备注要点「取消」或按 esc 才关
  document.addEventListener('mousedown', (e) => {
    if (!card || cardEl.contains(e.target) || viewerEl.contains(e.target) || cardDirty()) return;
    if (e.target.closest('mark.note-mark[data-note]')) return; // 交给 click 切换到那条备注
    closeCard();
  });

  // —— 划词：选中正文后在选区上方显示「备注」按钮 ——

  const noteBtn = document.createElement('button');
  noteBtn.type = 'button';
  noteBtn.className = 'note-add';
  noteBtn.innerHTML = `${icon('M10.6 2.9l2.5 2.5-7.4 7.4-3.2.7.7-3.2zM9.2 4.3l2.5 2.5')}<span>备注</span>`;
  document.body.appendChild(noteBtn);

  let pressing = false;
  let selectionTimer = null;

  function hideNoteButton() {
    clearTimeout(selectionTimer);
    noteBtn.classList.remove('visible');
  }

  function updateNoteButton() {
    const range = card || view ? null : contentSelection();
    const rects = range && range.toString().trim()
      ? [...range.getClientRects()].filter((r) => r.width && r.height) : [];
    if (!rects.length) return hideNoteButton();
    noteBtn.classList.add('visible');
    const w = noteBtn.offsetWidth;
    const h = noteBtn.offsetHeight;
    const first = rects[0];
    let y = first.top - h - 8;
    if (y < 8) y = rects[rects.length - 1].bottom + 8;
    const x = clamp(first.left + first.width / 2 - w / 2, 8, Math.max(8, innerWidth - w - 8));
    noteBtn.style.left = `${x + scrollX}px`;
    noteBtn.style.top = `${y + scrollY}px`;
  }

  // 拖选过程中不显示，松开鼠标后再出现；键盘调整选区时稍等一下再显示
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || noteBtn.contains(e.target)) return;
    pressing = true;
    hideNoteButton();
  }, true);
  document.addEventListener('mouseup', () => {
    if (!pressing) return;
    pressing = false;
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(updateNoteButton, 10);
  }, true);
  document.addEventListener('selectionchange', () => {
    if (pressing) return;
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(updateNoteButton, 150);
  });

  // 按下按钮时不让选区消失
  noteBtn.addEventListener('mousedown', (e) => e.preventDefault());
  noteBtn.addEventListener('click', () => {
    if (!noteFromSelection()) hideNoteButton();
  });

  function noteFromSelection() {
    if (view) return false;
    const range = contentSelection();
    const anchor = range && anchorFor(range);
    if (!anchor) return false;
    if (card) closeCard();
    pendingNote = anchor;
    // 编辑框拿到焦点后选区会消失，用临时高亮标出正在备注的文字
    getSelection().removeAllRanges();
    applyNotes();
    return openCard('', true);
  }

  // 从边栏跳到某条备注：滚到文字所在位置，闪一下，打开卡片
  function noteReveal(id, edit) {
    if (!marksOf(id).length) return false;
    closeViewer(false);
    const first = marksOf(id)[0];
    const r = first.getBoundingClientRect();
    if (r.top < 60 || r.bottom > innerHeight - 60) first.scrollIntoView({ block: 'center' });
    // 正在写另一条备注时不切走，只标出位置
    if (!(card && card.id !== id && cardDirty())) openCard(id, !!edit);
    const marks = marksOf(id);
    marks.forEach((m) => {
      m.classList.remove('flash');
      void m.offsetWidth;
      m.classList.add('flash');
    });
    setTimeout(() => marks.forEach((m) => m.classList.remove('flash')), 1000);
    return true;
  }

  // —— 点击：链接、复制代码、图片预览、备注 ——

  document.addEventListener('click', (e) => {
    if (viewerEl.contains(e.target) || cardEl.contains(e.target) || noteBtn.contains(e.target)) return;
    const zoomable = zoomableAt(e.target);
    if (zoomable) {
      openViewer(zoomable);
      return;
    }
    const copy = e.target.closest('.code-copy');
    if (copy) {
      const code = copy.closest('.code-block').querySelector('pre');
      post('copy', { text: code.textContent });
      copy.textContent = '已复制';
      copy.classList.add('done');
      setTimeout(() => { copy.textContent = '复制'; copy.classList.remove('done'); }, 1400);
      return;
    }
    // 点击划过备注的文字查看备注（拖选文字、点在链接上时不算）
    const mark = e.target.closest('mark.note-mark[data-note]');
    if (mark && !e.target.closest('a[href]') && getSelection().isCollapsed) {
      if (card && card.id === mark.dataset.note && !card.editing) closeCard();
      else if (!cardDirty()) openCard(mark.dataset.note, false);
      return;
    }
    const a = e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    const raw = a.getAttribute('href');
    if (raw.startsWith('#')) {
      scrollToId(decodeURIComponent(raw.slice(1)), true);
      return;
    }
    post('link', { href: a.href, newTab: e.metaKey });
  });

  // —— 文内查找 ——

  let findQuery = '';
  let hits = [];
  let hitIndex = -1;

  function clearHits() {
    const parents = new Set();
    for (const m of hits) {
      const parent = m.parentNode;
      if (!parent) continue;
      // 保留里面嵌套的备注标记
      m.replaceWith(...m.childNodes);
      parents.add(parent);
    }
    parents.forEach((p) => p.normalize());
    hits = [];
    hitIndex = -1;
  }

  function collectHits(query) {
    // 备注标记会把文字切成好几段，先拆掉，查找时才能跨过标记边界匹配；查完重新标上
    unwrapNotes();
    const q = query.toLowerCase();
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || p.closest('svg, .katex-mathml, .code-tools')) return NodeFilter.FILTER_REJECT;
        return node.nodeValue.toLowerCase().includes(q) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const text = node.nodeValue;
      const lower = text.toLowerCase();
      const frag = document.createDocumentFragment();
      let start = 0;
      let idx;
      while ((idx = lower.indexOf(q, start)) !== -1) {
        if (idx > start) frag.append(text.slice(start, idx));
        const mark = document.createElement('mark');
        mark.className = 'find-hit';
        mark.textContent = text.slice(idx, idx + q.length);
        frag.append(mark);
        hits.push(mark);
        start = idx + q.length;
      }
      if (start < text.length) frag.append(text.slice(start));
      node.parentNode.replaceChild(frag, node);
    }
    markNotes();
  }

  function markCurrent(scroll) {
    hits.forEach((m, i) => m.classList.toggle('current', i === hitIndex));
    const cur = hits[hitIndex];
    if (!cur || !scroll) return;
    const r = cur.getBoundingClientRect();
    if (r.top < 60 || r.bottom > window.innerHeight - 40) cur.scrollIntoView({ block: 'center' });
  }

  const findResult = () => ({ current: hits.length ? hitIndex + 1 : 0, total: hits.length });

  function find(query, backwards) {
    closeViewer(false);
    if (query !== findQuery || !hits.length) {
      clearHits();
      findQuery = query;
      if (!query) return findResult();
      collectHits(query);
      if (!hits.length) return findResult();
      hitIndex = hits.findIndex((m) => m.getBoundingClientRect().top >= 0);
      if (hitIndex < 0) hitIndex = 0;
    } else {
      hitIndex = (hitIndex + (backwards ? -1 : 1) + hits.length) % hits.length;
    }
    markCurrent(true);
    return findResult();
  }

  // 文件刷新后重新标记，保持当前序号
  function refreshFind() {
    const keep = hitIndex;
    hits = [];
    collectHits(findQuery);
    hitIndex = hits.length ? Math.min(Math.max(keep, 0), hits.length - 1) : -1;
    markCurrent(false);
    post('find', findResult());
  }

  function findClear() {
    clearHits();
    findQuery = '';
  }

  window.ReadEasy = {
    render,
    find,
    findClear,
    scrollToId: (id) => {
      closeViewer(false);
      scrollToId(id, true);
    },
    viewerZoom,
    viewerPinch: (factor, x, y) => {
      if (view) zoomAt(view.scale * factor, x, y, false);
    },
    viewerClose: () => closeViewer(true),
    setWidth,
    setAccent: (color) => document.documentElement.style.setProperty('--accent', color),
    setTheme,
    setNotes,
    noteFromSelection,
    noteReveal,
  };

  post('ready');
})();
