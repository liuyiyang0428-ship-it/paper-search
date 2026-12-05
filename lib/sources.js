'use strict';

const { XMLParser } = require('fast-xml-parser');
const { cleanText } = require('./match');

const UA = 'PaperFinder/1.0 (academic search; mailto:2932414472@qq.com)';
const MAILTO = '2932414472@qq.com';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: true,
  trimValues: true,
});

const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);

function flattenXML(x) {
  if (x == null) return '';
  if (typeof x === 'string' || typeof x === 'number') return String(x);
  if (Array.isArray(x)) return x.map(flattenXML).join(' ');
  if (typeof x === 'object') {
    return Object.entries(x)
      .filter(([k]) => !k.startsWith('@_'))
      .map(([, v]) => flattenXML(v))
      .join(' ');
  }
  return '';
}
const textOf = (x) => cleanText(flattenXML(x));

async function request(url, { timeout = 12000, accept = '*/*' } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Accept: accept },
    });
    if (!res.ok) {
      const err = new Error('HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function getJSON(url, opts) {
  const res = await request(url, { accept: 'application/json', ...opts });
  return res.json();
}

// Crossref 并发稍多就 429，做两次退避重试
async function getCrossref(url) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      return await getJSON(url);
    } catch (e) {
      last = e;
      if (e.status !== 429 && e.status !== 503) throw e;
      await new Promise((r) => setTimeout(r, 700 * (i + 1)));
    }
  }
  throw last;
}

async function getText(url, opts) {
  const res = await request(url, opts);
  return res.text();
}

const enc = encodeURIComponent;

function item(o) {
  return {
    title: cleanText(o.title || ''),
    abstract: cleanText(o.abstract || ''),
    authors: (o.authors || []).filter(Boolean).map((a) => cleanText(a)),
    year: Number(o.year) || null,
    venue: cleanText(o.venue || ''),
    doi: (o.doi || '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim(),
    url: o.url || '',
    pdfUrl: o.pdfUrl || '',
    citations: Number(o.citations) || 0,
    type: o.type || '',
    keywords: (o.keywords || []).filter(Boolean).map(cleanText),
    language: o.language || '',
    source: o.source,
    sourceId: o.sourceId || '',
  };
}

/* ---------------- OpenAlex ---------------- */
function openalexAbstract(inv) {
  if (!inv || typeof inv !== 'object') return '';
  const arrOut = [];
  for (const [word, positions] of Object.entries(inv)) {
    for (const p of positions || []) arrOut[p] = word;
  }
  return arrOut.filter(Boolean).join(' ');
}

// 自然生物/生命科学领域：农业生物 11、生化遗传 13、免疫微生物 24、神经科学 28、药理毒理 30（不含临床医学 27）
const OPENALEX_BIO_FILTER = enc('primary_topic.field.id:11|13|24|28|30');

async function searchOpenAlexWorks(q, limit, filter, source, typeOverride) {
  const OA_KEY = process.env.OPENALEX_KEY || '6CKKMNzEZD0WTHfKALfFIo';
  const key = OA_KEY ? `&api_key=${enc(OA_KEY)}` : '';
  const base = `https://api.openalex.org/works?search=${enc(q)}&filter=${filter}&per-page=${limit}&mailto=${enc(MAILTO)}${key}`;
  const select = 'id,doi,title,display_name,publication_year,publication_date,authorships,primary_location,best_oa_location,open_access,cited_by_count,abstract_inverted_index,keywords,concepts,type,language';
  let data;
  try {
    data = await getJSON(`${base}&select=${select}`);
  } catch (e) {
    if (e.status === 400 || e.status === 403) {
      data = await getJSON(base); // select 不被支持时退回完整字段
    } else if (e.status === 429) {
      await new Promise((r) => setTimeout(r, 1500));
      data = await getJSON(base);
    } else throw e;
  }
  return (data.results || []).map((w) => {
    const doi = (w.doi || '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
    const venueRaw = (w.primary_location && w.primary_location.source && w.primary_location.source.display_name) || '';
    const venue = venueRaw.replace(/\s*\(Cold Spring Harbor Laboratory\)/i, '');
    return item({
      title: w.display_name || w.title,
      abstract: openalexAbstract(w.abstract_inverted_index),
      authors: (w.authorships || []).map((a) => a.author && a.author.display_name).filter(Boolean),
      year: w.publication_year,
      venue,
      doi,
      url: doi ? `https://doi.org/${doi}` : (w.primary_location && w.primary_location.landing_page_url) || w.id,
      pdfUrl: (w.best_oa_location && w.best_oa_location.pdf_url) || (w.primary_location && w.primary_location.pdf_url) || '',
      citations: w.cited_by_count,
      type: typeOverride || w.type,
      keywords: [
        ...(w.keywords || []).map((k) => k.display_name),
        ...(w.concepts || []).filter((c) => c.score > 0.4).slice(0, 5).map((c) => c.display_name),
      ],
      language: w.language,
      source,
      sourceId: w.id,
    });
  });
}

async function searchOpenAlex(q, limit) {
  return searchOpenAlexWorks(q, limit, OPENALEX_BIO_FILTER, 'openalex');
}

/* ---------------- bioRxiv / medRxiv（OpenAlex 源过滤） ---------------- */
const BIORXIV_SOURCES = enc('primary_location.source.id:S4306402567');

async function searchBiorxiv(q, limit) {
  return searchOpenAlexWorks(q, limit, BIORXIV_SOURCES, 'biorxiv', 'preprint');
}

/* ---------------- Nature Portfolio ---------------- */
// Nature 站点检索有 F5 反爬（/search 返回 Client Challenge），
// 改用 Crossref 官方登记数据，同时用 ISSN 白名单限定到 Nature Portfolio 的生命科学/生物医学子刊。
const NATURE_BIOL_ISSN = [
  '0028-0836', '1476-4687', // Nature
  '2041-1723', // Nature Communications
  '1465-7392', // Nature Cell Biology
  '1061-4036', // Nature Genetics
  '1097-6256', // Nature Neuroscience
  '1529-2908', // Nature Immunology
  '2058-5276', // Nature Microbiology
  '1545-9985', // Nature Structural & Molecular Biology
  '2397-334X', // Nature Ecology & Evolution
  '2055-0278', // Nature Plants
  '1552-4450', // Nature Chemical Biology
  '1087-0156', // Nature Biotechnology
  '1548-7091', // Nature Methods
  '2522-5812', // Nature Metabolism
  '2662-8465', // Nature Aging
  '2399-3642', // Communications Biology
];

async function searchNature(q, limit) {
  if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(q)) return [];
  const select = 'DOI,title,author,issued,published,abstract,container-title,type,is-referenced-by-count,URL,link,subject';
  const issnFilter = NATURE_BIOL_ISSN.map((i) => 'issn:' + i).join(',');
  const url = `https://api.crossref.org/works?query=${enc(q)}&rows=${limit}&filter=prefix:10.1038,${issnFilter}&mailto=${enc(MAILTO)}&select=${select}`;
  const data = await getCrossref(url);
  const items = (data.message && data.message.items) || [];
  return items.map((it) => {
    const year =
      (it.issued && it.issued['date-parts'] && it.issued['date-parts'][0] && it.issued['date-parts'][0][0]) ||
      (it.published && it.published['date-parts'] && it.published['date-parts'][0] && it.published['date-parts'][0][0]) ||
      null;
    const pdf = (it.link || []).find((l) => /pdf/i.test(l['content-type'] || '')) || null;
    const doi = it.DOI || '';
    return item({
      title: (it.title || [])[0],
      abstract: it.abstract || '',
      authors: (it.author || []).map((a) => [a.given, a.family].filter(Boolean).join(' ') || a.name),
      year,
      venue: (it['container-title'] || [])[0] || 'Nature Portfolio',
      doi,
      url: it.URL || (doi ? `https://doi.org/${doi}` : ''),
      pdfUrl: pdf ? pdf.URL : '',
      citations: it['is-referenced-by-count'],
      type: it.type,
      keywords: it.subject || [],
      source: 'nature',
      sourceId: doi,
    });
  });
}

/* ---------------- PubMed ---------------- */
async function searchPubMed(q, limit) {
  if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(q)) return []; // 中文查询交给英译后的批次
  const term = `${q} NOT ("Clinical Trial"[pt] OR "Randomized Controlled Trial"[pt] OR "Case Reports"[pt])`;
  const es = await getJSON(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${enc(term)}&retmax=${limit}&retmode=json&sort=relevance`
  );
  const ids = (es.esearchresult && es.esearchresult.idlist) || [];
  if (!ids.length) return [];
  const xml = await getText(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${ids.join(',')}&retmode=xml&rettype=abstract`,
    { accept: 'application/xml,text/xml' }
  );
  const root = xmlParser.parse(xml);
  const articles = arr(root && root.PubmedArticleSet && root.PubmedArticleSet.PubmedArticle);

  return articles.map((a) => {
    const mc = a.MedlineCitation || {};
    const art = mc.Article || {};
    const journal = art.Journal || {};
    const pubDate = (journal.JournalIssue && journal.JournalIssue.PubDate) || {};
    let year = Number(pubDate.Year) || null;
    if (!year && pubDate.MedlineDate) {
      const m = String(pubDate.MedlineDate).match(/\d{4}/);
      if (m) year = Number(m[0]);
    }
    const idList = arr(a.PubmedData && a.PubmedData.ArticleIdList && a.PubmedData.ArticleIdList.ArticleId);
    const getId = (type) => {
      const hit = idList.find((x) => x && x['@_IdType'] === type);
      return hit ? textOf(hit) : '';
    };
    const pmid = textOf(mc.PMID) || getId('pubmed');
    const doi = getId('doi');
    const abstract = arr(art.Abstract && art.Abstract.AbstractText)
      .map((x) => textOf(x))
      .filter(Boolean)
      .join(' ');
    return item({
      title: textOf(art.ArticleTitle),
      abstract,
      authors: arr(art.AuthorList && art.AuthorList.Author).map(
        (au) => textOf(au.CollectiveName) || [textOf(au.ForeName), textOf(au.LastName)].filter(Boolean).join(' ')
      ),
      year,
      venue: textOf(journal.Title),
      doi,
      url: pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : '',
      pdfUrl: '',
      citations: 0,
      type: 'journal-article',
      keywords: arr(mc.KeywordList && mc.KeywordList.Keyword).map(textOf),
      source: 'pubmed',
      sourceId: pmid,
    });
  });
}

/* ---------------- Europe PMC + 预印本 ---------------- */
function mapEpmc(r, source) {
  const urlList = arr(r.fullTextUrlList && r.fullTextUrlList.fullTextUrl);
  const pdfEntry = urlList.find((u) => /pdf/i.test(u.documentStyle || '') || /\.pdf$/i.test(u.url || ''));
  const doi = r.doi || '';
  const venue =
    (r.journalInfo && r.journalInfo.journal && r.journalInfo.journal.title) ||
    (r.bookOrReportDetails && r.bookOrReportDetails.publisher) ||
    '';
  return item({
    title: r.title,
    abstract: r.abstractText,
    authors: (r.authorString || '').split(/,\s*/).filter(Boolean),
    year: r.pubYear,
    venue,
    doi,
    url: doi ? `https://doi.org/${doi}` : `https://europepmc.org/article/${r.source || 'MED'}/${r.id}`,
    pdfUrl: pdfEntry ? pdfEntry.url : '',
    citations: r.citedByCount,
    type: r.pubType ? String(r.pubType).toLowerCase() : 'journal-article',
    keywords: [],
    language: r.language,
    source,
    sourceId: r.id,
  });
}

async function fetchEpmc(query, limit) {
  const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${enc(query)}&format=json&pageSize=${limit}&resultType=core`;
  const data = await getJSON(url, { timeout: 11000 });
  return (data.resultList && data.resultList.result) || [];
}

async function searchEuropePMC(q, limit) {
  if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(q)) return [];
  return (await fetchEpmc(q, limit)).map((r) => mapEpmc(r, 'epmc'));
}

/* ---------------- arXiv ---------------- */
const ARXIV_BIO_CATS = ['q-bio.BM', 'q-bio.CB', 'q-bio.GN', 'q-bio.MN', 'q-bio.NC', 'q-bio.OT', 'q-bio.PE', 'q-bio.QM', 'q-bio.SC', 'q-bio.TO'];

async function searchArxiv(q, limit) {
  if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(q)) return [];
  const words = q.split(/\s+/).filter(Boolean).slice(0, 8).map((w) => w.replace(/["']/g, ''));
  const catPart = '(' + ARXIV_BIO_CATS.map((c) => `cat:${c}`).join('+OR+') + ')';
  const wordPart = words.length ? words.map((w) => `all:${enc(w)}`).join('+AND+') : 'all:biology';
  const query = `${catPart}+AND+${wordPart}`;
  const url = `https://export.arxiv.org/api/query?search_query=${query}&start=0&max_results=${limit}&sortBy=relevance`;
  const xml = await getText(url, { accept: 'application/atom+xml' });
  const root = xmlParser.parse(xml);
  const entries = arr(root && root.feed && root.feed.entry);
  return entries.map((e) => {
    const links = arr(e.link);
    const pdf = links.find((l) => l['@_title'] === 'pdf' || l['@_type'] === 'application/pdf');
    const abs = links.find((l) => l['@_rel'] === 'alternate');
    const idUrl = textOf(e.id);
    const doi = textOf(e.doi) || (e['arxiv:doi'] ? textOf(e['arxiv:doi']) : '');
    return item({
      title: textOf(e.title),
      abstract: textOf(e.summary),
      authors: arr(e.author).map((a) => textOf(a.name)),
      year: (textOf(e.published) || '').slice(0, 4),
      venue: 'arXiv',
      doi,
      url: abs ? abs['@_href'] : idUrl,
      pdfUrl: pdf ? pdf['@_href'] : '',
      citations: 0,
      type: 'preprint',
      keywords: e.primary_category ? [e.primary_category['@_term']] : [],
      source: 'arxiv',
      sourceId: idUrl.split('/').pop(),
    });
  });
}

/* ---------------- Semantic Scholar ---------------- */
async function searchS2(q, limit) {
  const fields = 'title,abstract,year,authors,venue,externalIds,openAccessPdf,citationCount,fieldsOfStudy,url,publicationTypes';
  const url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${enc(q)}&limit=${limit}&fields=${fields}&fieldsOfStudy=Biology`;
  const data = await getJSON(url, { timeout: 9000 });
  return (data.data || []).map((p) => {
    const ext = p.externalIds || {};
    const doi = ext.DOI || '';
    return item({
      title: p.title,
      abstract: p.abstract,
      authors: (p.authors || []).map((a) => a.name),
      year: p.year,
      venue: p.venue,
      doi,
      url: doi ? `https://doi.org/${doi}` : p.url,
      pdfUrl: (p.openAccessPdf && p.openAccessPdf.url) || '',
      citations: p.citationCount,
      type: (p.publicationTypes || [])[0] || '',
      keywords: p.fieldsOfStudy || [],
      source: 's2',
      sourceId: p.paperId,
    });
  });
}

/* ---------------- 聚合 ---------------- */
const ADAPTERS = {
  pubmed: { name: 'PubMed', run: searchPubMed, timeout: 12000 },
  biorxiv: { name: 'bioRxiv', run: searchBiorxiv, timeout: 9000 },
  openalex: { name: 'OpenAlex 生物', run: searchOpenAlex, timeout: 12000 },
  epmc: { name: 'Europe PMC', run: searchEuropePMC, timeout: 8000 },
  arxiv: { name: 'arXiv q-bio', run: searchArxiv, timeout: 10000 },
  nature: { name: 'Nature 子刊', run: searchNature, timeout: 11000 },
  s2: { name: 'Semantic Scholar', run: searchS2, timeout: 7000 },
};

const SOURCE_HINTS = {
  pubmed: '美国国家医学图书馆生物医学文献库',
  biorxiv: 'bioRxiv / medRxiv 生命科学预印本（Crossref 索引，DOI 前缀 10.1101）',
  epmc: 'Europe PMC：生命科学全文与文摘；接口有时很慢，默认关闭',
  openalex: 'OpenAlex 生命科学领域：农业生物、生化遗传、免疫微生物、医学、神经科学、药理毒理',
  arxiv: 'arXiv 定量生物学（q-bio）分类下的预印本',
  nature: 'Nature Portfolio 生物医学与生命科学子刊：Nature、Nature Communications、Nature Medicine、Nature Genetics 等',
  s2: 'Semantic Scholar 免费池经常限流，默认关闭',
};

const SOURCE_META = Object.entries(ADAPTERS).map(([id, a]) => ({
  id,
  name: a.name,
  hint: SOURCE_HINTS[id] || '',
}));

function normTitle(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim().slice(0, 120);
}

function dedupe(papers) {
  const map = new Map();
  for (const p of papers) {
    if (!p.title || p.title.length < 4) continue;
    const key = p.doi ? 'doi:' + p.doi.toLowerCase() : 't:' + normTitle(p.title);
    const cur = map.get(key);
    if (!cur) {
      map.set(key, { ...p, sources: [p.source] });
      continue;
    }
    if (!cur.sources.includes(p.source)) cur.sources.push(p.source);
    if ((p.abstract || '').length > (cur.abstract || '').length) cur.abstract = p.abstract;
    if (!cur.doi && p.doi) cur.doi = p.doi;
    if (!cur.pdfUrl && p.pdfUrl) cur.pdfUrl = p.pdfUrl;
    if (!cur.url && p.url) cur.url = p.url;
    if (!cur.venue && p.venue) cur.venue = p.venue;
    if (!cur.year && p.year) cur.year = p.year;
    if ((p.citations || 0) > (cur.citations || 0)) cur.citations = p.citations;
    if (p.keywords && p.keywords.length) cur.keywords = [...new Set([...(cur.keywords || []), ...p.keywords])].slice(0, 20);
    if (!cur.abstract && p.abstract) cur.abstract = p.abstract;
  }
  return [...map.values()];
}

function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(label + ' 超时');
      e.name = 'TimeoutError';
      reject(e);
    }, ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

async function searchAll({ q, sources, limit = 25, deadline = 5000, softDeadline = 3200 }) {
  const ids = sources.filter((id) => ADAPTERS[id]);
  const startedAt = Date.now();

  const tasks = ids.map((id) =>
    (async () => {
      const t0 = Date.now();
      try {
        const items = await withTimeout(ADAPTERS[id].run(q, limit), ADAPTERS[id].timeout, ADAPTERS[id].name);
        return { id, name: ADAPTERS[id].name, items, ms: Date.now() - t0, error: null };
      } catch (e) {
        return {
          id,
          name: ADAPTERS[id].name,
          items: [],
          ms: Date.now() - t0,
          error: e.name === 'AbortError' || e.name === 'TimeoutError' ? '超时' : e.status === 429 ? '限流' : e.message || '失败',
        };
      }
    })()
  );

  const results = new Array(ids.length).fill(null);
  let pending = ids.length;

  // 多数平台已返回就不再等慢的：最快路径优先
  await new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearInterval(tick);
      resolve();
    };
    const tick = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      const settled = ids.length - pending;
      if (pending === 0) return finish();
      if (elapsed >= deadline) return finish();
      if (elapsed >= softDeadline && settled >= Math.min(4, ids.length - 1)) return finish();
    }, 150);

    tasks.forEach((p, i) =>
      p.then((r) => {
        results[i] = r;
        pending--;
      })
    );
  });

  const sourcesStats = ids.map((id, i) =>
    results[i] || { id, name: ADAPTERS[id].name, items: [], ms: Date.now() - startedAt, error: '未返回' }
  );

  const all = sourcesStats.flatMap((s) => s.items);
  const merged = dedupe(all);
  return { papers: merged, sources: sourcesStats.map((s) => ({ id: s.id, name: s.name, count: s.items.length, ms: s.ms, error: s.error })) };
}

module.exports = { searchAll, SOURCE_META, ADAPTERS, dedupe, normTitle };
