'use strict';

const SOURCES = [
  { id: 'pubmed', name: 'PubMed', on: true, hint: '美国国家医学图书馆文献库（仅取生物学相关，排除临床试验/病例报告）' },
  { id: 'biorxiv', name: 'bioRxiv', on: true, hint: 'bioRxiv 生命科学预印本（OpenAlex 索引）' },
  { id: 'openalex', name: 'OpenAlex 生物', on: true, hint: 'OpenAlex 生物学领域：农业生物、生化遗传、免疫微生物、神经科学、药理毒理' },
  { id: 'arxiv', name: 'arXiv q-bio', on: true, hint: 'arXiv 定量生物学（q-bio）分类下的预印本' },
  { id: 'nature', name: 'Nature 子刊', on: true, hint: 'Nature Portfolio 生物学子刊：Nature、Nature Communications、Nature Genetics、Nature Ecology & Evolution 等' },
  { id: 'epmc', name: 'Europe PMC', on: false, hint: 'Europe PMC：生命科学全文与文摘；接口有时很慢，默认关闭' },
  { id: 's2', name: 'Semantic Scholar', on: false, hint: '免费池经常限流，默认关闭' },
];

const TYPE_LABEL = {
  'journal-article': '期刊论文',
  'proceedings-article': '会议论文',
  'book-chapter': '图书章节',
  'posted-content': '预印本',
  preprint: '预印本',
  dissertation: '学位论文',
  article: '论文',
  review: '综述',
  book: '图书',
  dataset: '数据集',
  report: '报告',
  'peer-review': '同行评议',
};

const $ = (sel) => document.querySelector(sel);
const state = {
  q: '',
  data: null,
  enabled: new Set(SOURCES.filter((s) => s.on).map((s) => s.id)),
  minMatch: 0,
  sort: 'match',
  yearFrom: null,
  yearTo: null,
  loading: false,
  visible: [],
  translate: localStorage.getItem('pf.translate') !== '0',
};

const HISTORY_KEY = 'pf.history';

/* ---------------- 基础工具 ---------------- */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeUrl(u) {
  const s = String(u || '').trim();
  return /^https?:\/\//i.test(s) ? s : '';
}

function escRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlight(text, terms, maxMarks) {
  const safe = esc(text);
  const list = (terms || []).filter((t) => t && t.length >= 2).sort((a, b) => b.length - a.length);
  if (!list.length) return safe;
  const re = new RegExp('(' + list.map(escRe).join('|') + ')', 'gi');
  let count = 0;
  return safe.replace(re, (m) => {
    if (maxMarks && count >= maxMarks) return m;
    count++;
    return '<mark>' + m + '</mark>';
  });
}

function fmtNum(n) {
  const v = Number(n) || 0;
  return v >= 10000 ? (v / 1000).toFixed(1) + 'k' : String(v);
}

function truncateAuthors(authors) {
  const list = (authors || []).filter(Boolean);
  if (!list.length) return '作者信息缺失';
  if (list.length <= 3) return list.join('、');
  return list.slice(0, 3).join('、') + ' 等';
}

/* ---------------- 渲染控件 ---------------- */
function renderSources() {
  const box = $('#sources');
  box.innerHTML = SOURCES.map((s) => {
    const on = state.enabled.has(s.id);
    return `<button type="button" class="src" data-src="${s.id}" aria-pressed="${on}"${s.hint ? ` title="${esc(s.hint)}"` : ''}>${esc(s.name)}<span class="n" data-count="${s.id}"></span></button>`;
  }).join('');
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('.src');
    if (!btn) return;
    const id = btn.dataset.src;
    if (state.enabled.has(id)) state.enabled.delete(id);
    else state.enabled.add(id);
    btn.setAttribute('aria-pressed', state.enabled.has(id));
  });
}

function renderHistory() {
  let items = [];
  try { items = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch (e) { items = []; }
  const box = $('#history');
  if (!items.length) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = '<span>最近检索</span>' + items
    .map((q) => `<button type="button" data-hist="${esc(q)}">${esc(q)}</button>`)
    .join('');
}

function pushHistory(q) {
  let items = [];
  try { items = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch (e) { items = []; }
  items = [q, ...items.filter((x) => x !== q)].slice(0, 6);
  localStorage.setItem(HISTORY_KEY, JSON.stringify(items));
  renderHistory();
}

function setLoading(on) {
  state.loading = on;
  $('#go').disabled = on;
  $('#go').textContent = on ? '检索中' : '检 索';
  if (on) {
    $('#results').innerHTML = Array.from({ length: 4 })
      .map(() => `<div class="skeleton"><div class="sk-ring"></div><div class="sk-lines">
        <div class="sk-line w1"></div><div class="sk-line w2"></div><div class="sk-line w3"></div></div></div>`)
      .join('');
    $('#status').innerHTML = '<div class="line"><strong>正在检索所选平台…</strong><span class="src-stat">各平台接口响应速度不同，通常 1–6 秒</span></div>';
  }
}

/* ---------------- 检索 ---------------- */
const CJK_RE = /[\u3400-\u9fff]/;
const isBadTranslation = (t) => !t || /MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID|TOO MANY REQUESTS/i.test(t);

// 服务器翻译在部分机房 IP 上会被限流；浏览器端用访问者自己的 IP 兜底
async function clientTranslateToEn(text) {
  const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) + '&langpair=zh-CN%7Cen';
  const res = await fetch(url, { signal: AbortSignal.timeout(9000) });
  if (!res.ok) throw new Error('mymemory ' + res.status);
  const j = await res.json();
  const t = j && j.responseData && j.responseData.translatedText;
  if (isBadTranslation(t)) throw new Error('mymemory 返回异常');
  return t.trim();
}

async function runSearch(rawQ) {
  const q = String(rawQ || '').trim();
  if (!q || state.loading) return;
  if (!state.enabled.size) {
    $('#status').innerHTML = '<div class="line warn">请至少选择一个检索平台</div>';
    return;
  }
  state.q = q;
  $('#q').value = q;
  $('#examples').hidden = true;
  location.hash = '';
  history.replaceState(null, '', '?q=' + encodeURIComponent(q));
  setLoading(true);

  let searchQ = q;
  let clientEn = '';
  if (state.translate && CJK_RE.test(q)) {
    try {
      const r = await fetch('/api/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: q, to: 'en' }),
      });
      const j = await r.json();
      if (r.ok && j.text && !isBadTranslation(j.text)) clientEn = j.text;
    } catch (e) {
      /* 服务器翻译不可用时走浏览器兜底 */
    }
    if (!clientEn) {
      try {
        clientEn = await clientTranslateToEn(q);
      } catch (e) {
        clientEn = '';
      }
    }
    if (clientEn && clientEn.toLowerCase() !== q.toLowerCase()) searchQ = clientEn;
  }

  const params = new URLSearchParams({
    q: searchQ,
    sources: [...state.enabled].join(','),
    limit: '30',
    translate: state.translate ? '1' : '0',
  });

  try {
    const res = await fetch('/api/search?' + params.toString());
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '检索失败');
    if (clientEn) {
      data.query = q;
      data.queryEn = clientEn;
    }
    state.data = data;
    $('#export').disabled = false;
    $('#cnLinks').hidden = false;
    updateCnLinks(q);
    renderStatus(data);
    applyAndRender();
    pushHistory(q);
  } catch (e) {
    state.data = null;
    $('#status').innerHTML = `<div class="line warn">检索失败：${esc(e.message)}</div>`;
    $('#results').innerHTML = '';
  } finally {
    setLoading(false);
  }
}

function renderStatus(data) {
  const stats = (data.sources || [])
    .map((s) => {
      const cls = s.error && s.error !== '未返回' ? 'warn' : '';
      const val = s.error ? esc(s.error) : `${s.count} 篇 · ${(s.ms / 1000).toFixed(1)}s`;
      return `<span class="src-stat ${cls}">${esc(s.name)} ${val}</span>`;
    })
    .join('');
  $('#status').innerHTML = `
    <div class="line">
      <strong>${esc(data.query)}</strong>
      <span>共 <b>${data.total}</b> 篇（跨平台去重后）</span>
      <span>用时 ${(data.tookMs / 1000).toFixed(1)}s${data.cached ? ' · 缓存' : ''}</span>
      <span>解析词项 ${(data.terms || []).length} 个</span>
      ${data.queryEn ? `<span class="src-stat">译作 <b>${esc(data.queryEn)}</b></span>` : ''}
    </div>
    <div class="line" style="margin-top:6px">${stats}</div>`;
  for (const s of data.sources || []) {
    const el = document.querySelector(`[data-count="${s.id}"]`);
    if (el) el.textContent = s.error ? ' ×' : ' ' + s.count;
  }
}

function filtered() {
  const rows = (state.data ? state.data.results : []).filter((r) => {
    if (r.match < state.minMatch) return false;
    if (state.yearFrom && (!r.year || r.year < state.yearFrom)) return false;
    if (state.yearTo && (!r.year || r.year > state.yearTo)) return false;
    return true;
  });
  const sorted = rows.slice().sort((a, b) => {
    if (state.sort === 'cites') return (b.citations || 0) - (a.citations || 0) || b.match - a.match;
    if (state.sort === 'year') return (b.year || 0) - (a.year || 0) || b.match - a.match;
    return b.match - a.match || (b.citations || 0) - (a.citations || 0);
  });
  return sorted;
}

function ring(pct) {
  const c = 2 * Math.PI * 26;
  const len = (Math.max(0, Math.min(100, pct)) / 100) * c;
  return `<svg viewBox="0 0 62 62" role="img" aria-label="匹配度 ${pct}%">
    <circle class="track" cx="31" cy="31" r="26"></circle>
    <circle class="bar" cx="31" cy="31" r="26" stroke-dasharray="${len.toFixed(1)} ${c.toFixed(1)}"></circle>
    <text class="pct" x="31" y="30" text-anchor="middle" dominant-baseline="central">${pct}</text>
    <text class="unit" x="31" y="44" text-anchor="middle">%</text>
  </svg>`;
}

function paperHTML(r, idx) {
  const terms = r.hitTerms && r.hitTerms.length ? r.hitTerms : state.data.terms;
  const b = r.breakdown || {};
  const tip = `标题命中 ${b.title || 0}/${b.total || 0} · 关键词 ${b.keywords || 0} · 摘要 ${b.abstract || 0} · 作者/期刊 ${b.venue || 0}`;
  const url = safeUrl(r.url) || (r.doi ? 'https://doi.org/' + r.doi : '');
  const isEnglish = !/[\u3400-\u9fff]/.test(r.title || '');
  const typeLabel = TYPE_LABEL[String(r.type).toLowerCase()] || r.type || '';
  const venue = r.venue ? `<em>${esc(r.venue)}</em>` : '';
  const metaBits = [
    esc(truncateAuthors(r.authors)),
    venue,
    r.year ? String(r.year) : '',
    typeLabel ? esc(typeLabel) : '',
  ].filter(Boolean);

  const srcTags = (r.sources || []).map((s) => {
    const name = (SOURCES.find((x) => x.id === s) || {}).name || s;
    return `<span class="tag">${esc(name)}</span>`;
  }).join('');

  const links = [
    r.pdfUrl ? `<a class="pdf" href="${esc(safeUrl(r.pdfUrl))}" target="_blank" rel="noopener">开放 PDF ↗</a>` : '',
    r.doi ? `<a href="https://doi.org/${esc(r.doi)}" target="_blank" rel="noopener">DOI ↗</a>` : '',
    url ? `<a href="${esc(url)}" target="_blank" rel="noopener">原文 ↗</a>` : '',
  ].filter(Boolean).join('');

  return `<article class="paper" data-i="${idx}">
    <div class="match" title="${esc(tip)}">${ring(r.match)}<span class="cap">匹配度</span></div>
    <div class="body">
      <h3 class="title"><a href="${esc(url || '#')}" target="_blank" rel="noopener">${highlight(r.title, terms)}</a></h3>
      <div class="zh-title" hidden></div>
      <div class="meta">${metaBits.join(' · ')}</div>
      <div class="tags">${srcTags}${r.citations ? `<span class="cites">被引 ${fmtNum(r.citations)}</span>` : ''}${(r.keywords || []).slice(0, 3).map((k) => `<span class="tag hot">${esc(k)}</span>`).join('')}</div>
      <div class="actions">
        ${r.abstract ? `<button type="button" class="t-abs">展开摘要</button>` : ''}
        ${isEnglish ? `<button type="button" class="t-zh">译成中文</button>` : ''}
        ${links}
        <button type="button" class="bib">复制引用</button>
        <button type="button" class="cnki" data-doi="${esc(r.doi || '')}">在知网查这篇</button>
      </div>
      ${r.abstract ? `<div class="abstract" hidden><span class="lab">ABSTRACT</span>${highlight(r.abstract, terms, 12)}</div>` : ''}
      <div class="zh-abstract" hidden><span class="lab">中文摘要 · 机器翻译</span><div class="zh-abs-body"></div></div>
    </div>
  </article>`;
}

function applyAndRender() {
  if (!state.data) return;
  const rows = filtered();
  state.visible = rows;
  const box = $('#results');
  const total = state.data.results.length;

  if (!rows.length) {
    box.innerHTML = `<div class="empty"><h3>${total ? '当前筛选条件下没有结果' : '没有找到相关论文'}</h3>
      <p>${total ? '试着降低最低匹配度或放宽年份范围。' : '换个更宽泛的关键词，或减少限定词再试。'}</p></div>`;
    return;
  }

  box.innerHTML = rows
    .map((r, i) => paperHTML(r, i))
    .join('') + `<div class="status"><div class="line">显示 ${rows.length} / ${total} 篇${rows.length < total ? '（已按筛选条件过滤）' : ''}</div></div>`;

  bindResultActions();
}

function bindResultActions() {
  const box = $('#results');
  box.onclick = async (e) => {
    const card = e.target.closest('.paper');
    if (!card) return;
    const r = state.visible[Number(card.dataset.i)];
    if (!r) return;

    if (e.target.closest('.t-abs')) {
      const abs = card.querySelector('.abstract');
      if (abs) {
        abs.hidden = !abs.hidden;
        e.target.closest('.t-abs').textContent = abs.hidden ? '展开摘要' : '收起摘要';
      }
      return;
    }

    if (e.target.closest('.t-zh')) {
      const btn = e.target.closest('.t-zh');
      const zhTitle = card.querySelector('.zh-title');
      const zhAbs = card.querySelector('.zh-abstract');
      if (btn.dataset.done === '1') {
        const hide = !zhTitle.hidden;
        zhTitle.hidden = hide;
        zhAbs.hidden = true;
        btn.textContent = hide ? '译成中文' : '收起译文';
        return;
      }
      btn.disabled = true;
      btn.textContent = '翻译中…';
      try {
        const [titleZh, absZh] = await Promise.all([
          translateText(r.title, 'zh'),
          r.abstract ? translateText(r.abstract, 'zh') : Promise.resolve(''),
        ]);
        zhTitle.textContent = titleZh;
        zhTitle.hidden = false;
        if (absZh) {
          zhAbs.querySelector('.zh-abs-body').textContent = absZh;
          zhAbs.hidden = false;
        }
        btn.dataset.done = '1';
        btn.textContent = '收起译文';
        btn.disabled = false;
        btn.classList.add('translated');
      } catch (err) {
        btn.textContent = '翻译失败，重试';
        btn.disabled = false;
      }
      return;
    }

    if (e.target.closest('.bib')) {
      const btn = e.target.closest('.bib');
      const bib = toBibtex(r);
      try {
        await navigator.clipboard.writeText(bib);
        btn.textContent = '已复制';
        btn.classList.add('copied');
        setTimeout(() => { btn.textContent = '复制引用'; btn.classList.remove('copied'); }, 1600);
      } catch (err) {
        window.prompt('复制下面的 BibTeX：', bib);
      }
      return;
    }

    if (e.target.closest('.cnki')) {
      const term = r.title || r.doi || state.q;
      window.open('https://kns.cnki.net/kns8s/defaultresult/index?kw=' + encodeURIComponent(term), '_blank', 'noopener');
    }
  };
}

async function translateText(text, to) {
  const res = await fetch('/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, to }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '翻译失败');
  return data.text;
}

/* ---------------- BibTeX / CSV ---------------- */
function toBibtex(r) {
  const first = (r.authors && r.authors[0]) || 'Anonymous';
  const surname = first.split(/\s+/).pop().toLowerCase().replace(/[^a-z]/g, '') || 'anon';
  const word = (r.title || 'untitled').split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9]/g, '');
  const key = surname + (r.year || '') + word;
  const isConf = /proceedings|conference/i.test(r.type || '');
  const fields = [
    ['title', (r.title || '').replace(/[{}]/g, '')],
    ['author', (r.authors || []).join(' and ')],
    ['year', r.year || ''],
    [isConf ? 'booktitle' : 'journal', r.venue || ''],
    ['doi', r.doi || ''],
    ['url', r.url || (r.doi ? 'https://doi.org/' + r.doi : '')],
  ].filter(([, v]) => v);
  return `@${isConf ? 'inproceedings' : 'article'}{${key},\n` +
    fields.map(([k, v]) => `  ${k} = {${v}}`).join(',\n') + '\n}';
}

function exportCSV() {
  const rows = state.visible;
  if (!rows.length) return;
  const head = ['匹配度%', '标题', '作者', '期刊/会议', '年份', '类型', '平台', '被引', 'DOI', '链接'];
  const q = (s) => '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"';
  const lines = [head.map(q).join(',')];
  for (const r of rows) {
    lines.push([
      r.match,
      r.title,
      (r.authors || []).join('; '),
      r.venue,
      r.year || '',
      r.type || '',
      (r.sources || []).join(' / '),
      r.citations || 0,
      r.doi || '',
      r.url || (r.doi ? 'https://doi.org/' + r.doi : ''),
    ].map(q).join(','));
  }
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `papers_${state.q.replace(/[^\w\u4e00-\u9fff]+/g, '_').slice(0, 40)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

/* ---------------- 事件绑定 ---------------- */
$('#search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  runSearch($('#q').value);
});

$('#toggle-all').addEventListener('click', () => {
  const allOn = state.enabled.size === SOURCES.length;
  state.enabled = new Set(allOn ? [] : SOURCES.map((s) => s.id));
  document.querySelectorAll('.src').forEach((b) => b.setAttribute('aria-pressed', state.enabled.has(b.dataset.src)));
});

$('#minMatch').addEventListener('input', (e) => {
  state.minMatch = Number(e.target.value);
  $('#minMatchVal').textContent = state.minMatch + '%';
  applyAndRender();
});

const transToggle = $('#transToggle');
transToggle.checked = state.translate;
transToggle.addEventListener('change', (e) => {
  state.translate = e.target.checked;
  localStorage.setItem('pf.translate', state.translate ? '1' : '0');
});

$('#sort').addEventListener('change', (e) => {
  state.sort = e.target.value;
  applyAndRender();
});

const readYear = (el) => (el.value ? Number(el.value) : null);
$('#yearFrom').addEventListener('input', () => { state.yearFrom = readYear($('#yearFrom')); applyAndRender(); });
$('#yearTo').addEventListener('input', () => { state.yearTo = readYear($('#yearTo')); applyAndRender(); });
$('#export').addEventListener('click', exportCSV);

$('#examples').addEventListener('click', (e) => {
  const b = e.target.closest('[data-q]');
  if (b) runSearch(b.dataset.q);
});

$('#history').addEventListener('click', (e) => {
  const b = e.target.closest('[data-hist]');
  if (b) runSearch(b.dataset.hist);
});

document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement !== $('#q')) {
    e.preventDefault();
    $('#q').focus();
  }
});

function updateCnLinks(q) {
  const e = encodeURIComponent(q);
  $('#linkCnki').href = 'https://kns.cnki.net/kns8s/defaultresult/index?kw=' + e;
  $('#linkWanfang').href = 'https://s.wanfangdata.com.cn/paper?q=' + e;
  $('#linkBaidu').href = 'https://xueshu.baidu.com/s?wd=' + e;
  $('#linkCqvip').href = 'https://qikan.cqvip.com/Qikan/Search/Index?key=' + e;
}

let cnTimer = null;
$('#q').addEventListener('input', (e) => {
  clearTimeout(cnTimer);
  cnTimer = setTimeout(() => { if (e.target.value.trim()) updateCnLinks(e.target.value.trim()); }, 300);
});

/* ---------------- 初始化 ---------------- */
renderSources();
renderHistory();

fetch('/api/info')
  .then((r) => r.json())
  .then((info) => {
    if (info && info.lan) {
      const url = `http://${info.lan}:${info.port}`;
      $('#lanLine').innerHTML = `同一 Wi-Fi 下手机访问：<b>${esc(url)}</b>`;
    }
  })
  .catch(() => {});

const initialQ = new URLSearchParams(location.search).get('q');
if (initialQ) runSearch(initialQ);

// autoDeployProbe
