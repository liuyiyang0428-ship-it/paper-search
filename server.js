'use strict';

const express = require('express');
const path = require('path');
const { searchAll, SOURCE_META, dedupe } = require('./lib/sources');
const { scorePapers } = require('./lib/match');
const { translateText, googleTranslate, bingTranslate, myMemoryTranslate } = require('./lib/translate');

const PORT = Number(process.env.PORT) || 8022;
const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '200kb' }));

// 公开部署后的简单限流：每个 IP 10 分钟最多 60 次检索
const rateMap = new Map();
app.use('/api/search', (req, res, next) => {
  const now = Date.now();
  const ip = req.ip || 'unknown';
  let rec = rateMap.get(ip);
  if (!rec || now - rec.start > 10 * 60 * 1000) {
    rec = { start: now, n: 0 };
    rateMap.set(ip, rec);
  }
  rec.n++;
  if (rateMap.size > 5000) rateMap.clear();
  if (rec.n > 60) return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '10m' }));

const cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;
const MAX_PER_SOURCE = 40;

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}
function cacheSet(key, value) {
  if (cache.size > 300) cache.clear();
  cache.set(key, { ts: Date.now(), value });
}

function keyOf(p) {
  if (p.doi) return 'doi:' + String(p.doi).toLowerCase();
  return 't:' + String(p.title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim().slice(0, 120);
}

function mergeSourceStats(batches) {
  const map = new Map();
  for (const b of batches) {
    for (const s of b.sources) {
      const cur = map.get(s.id);
      if (!cur) {
        map.set(s.id, { ...s });
      } else {
        cur.count += s.count;
        cur.ms = Math.max(cur.ms, s.ms);
        cur.error = cur.error && s.error ? cur.error : null;
      }
    }
  }
  const order = SOURCE_META.map((s) => s.id);
  return [...map.values()].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
}

app.get('/api/sources', (req, res) => res.json({ sources: SOURCE_META }));

app.get('/api/search', async (req, res) => {
  const started = Date.now();
  const q = String(req.query.q || '').trim().slice(0, 300);
  if (!q) return res.status(400).json({ error: '请输入关键词' });

  const allIds = SOURCE_META.map((s) => s.id);
  const requested = String(req.query.sources || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => allIds.includes(s));
  if (req.query.sources !== undefined && requested.length === 0) {
    return res.status(400).json({ error: '请至少选择一个检索平台' });
  }
  const sources = (requested.length ? requested : allIds).slice().sort();
  const limit = Math.min(MAX_PER_SOURCE, Math.max(5, Number(req.query.limit) || 25));
  const translateOn = String(req.query.translate == null ? '1' : req.query.translate) !== '0';

  const cacheKey = [q.toLowerCase(), sources.join(','), limit, translateOn ? 1 : 0].join('|');
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, cached: true, tookMs: Date.now() - started });

  try {
    // 中文关键词自动译为英文，中英双语同时检索
    let queryEn = '';
    if (translateOn && /[\u3400-\u4dbf\u4e00-\u9fff]/.test(q)) {
      try {
        const r = await translateText(q, 'en');
        const t = (r.text || '').trim();
        const valid = t.length >= 2 && /[a-z]/i.test(t) && !/MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(t);
        if (valid && t.toLowerCase() !== q.toLowerCase()) queryEn = t;
      } catch (e) {
        console.error('[translate query]', e.message);
      }
    }

    const queries = queryEn ? [q, queryEn] : [q];
    const batches = await Promise.all(queries.map((qq) => searchAll({ q: qq, sources, limit })));
    const papers = dedupe(batches.flatMap((b) => b.papers));

    const base = scorePapers(q, papers);
    let scored = base.papers;
    if (queryEn) {
      const alt = scorePapers(queryEn, papers);
      const altMap = new Map(alt.papers.map((p) => [keyOf(p), p]));
      scored = scored.map((p) => {
        const a = altMap.get(keyOf(p));
        if (a && a.match > p.match) {
          return { ...p, match: a.match, breakdown: a.breakdown, hitTerms: a.hitTerms };
        }
        return p;
      });
      scored.sort((a, b) => b.match - a.match || (b.citations || 0) - (a.citations || 0));
    }

    const results = scored
      .filter((p) => p.match > 0)
      .map((p) => ({
        title: p.title,
        abstract: p.abstract ? p.abstract.slice(0, 1800) : '',
        authors: (p.authors || []).slice(0, 12),
        year: p.year,
        venue: p.venue,
        doi: p.doi,
        url: p.url,
        pdfUrl: p.pdfUrl,
        citations: p.citations,
        type: p.type,
        keywords: (p.keywords || []).slice(0, 8),
        sources: p.sources || [p.source],
        match: p.match,
        breakdown: p.breakdown,
        hitTerms: p.hitTerms,
        language: p.language,
      }));

    const payload = {
      query: q,
      queryEn,
      translated: Boolean(queryEn),
      terms: base.terms,
      results,
      sources: mergeSourceStats(batches),
      total: results.length,
      tookMs: Date.now() - started,
      cached: false,
    };
    cacheSet(cacheKey, payload);
    res.json(payload);
  } catch (e) {
    console.error('[search]', e);
    res.status(500).json({ error: '检索失败：' + (e.message || '未知错误') });
  }
});

app.post('/api/translate', async (req, res) => {
  const text = String((req.body && req.body.text) || '').trim();
  const to = req.body && req.body.to === 'en' ? 'en' : 'zh';
  if (!text) return res.status(400).json({ error: '没有要翻译的文本' });
  try {
    const out = await translateText(text.slice(0, 6000), to);
    res.json(out);
  } catch (e) {
    console.error('[translate]', e.message);
    res.status(502).json({ error: '翻译服务暂不可用：' + e.message });
  }
});

app.get('/api/health', (req, res) => res.json({ ok: true, uptime: process.uptime() }));

app.get('/api/diag', async (req, res) => {
  const out = {};
  const probe = async (name, fn) => {
    const t0 = Date.now();
    try {
      const v = await fn();
      out[name] = { ok: true, ms: Date.now() - t0, sample: String(v).slice(0, 80) };
    } catch (e) {
      out[name] = { ok: false, ms: Date.now() - t0, error: e.message };
    }
  };
  await probe('google', () => googleTranslate('植物抗旱基因', 'zh-Hans', 'en'));
  await probe('bing', () => bingTranslate('植物抗旱基因', 'zh-Hans', 'en'));
  await probe('mymemory', () => myMemoryTranslate('植物抗旱基因', 'zh-Hans', 'en'));
  await probe('openalex', async () => {
    const r = await fetch('https://api.openalex.org/works?search=cancer&per-page=1');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return 'ok';
  });
  await probe('crossref', async () => {
    const r = await fetch('https://api.crossref.org/works?query=cancer&rows=1');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return 'ok';
  });
  await probe('pubmed', async () => {
    const r = await fetch('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=cancer&retmax=1&retmode=json');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return 'ok';
  });
  res.json(out);
});

app.get('/api/info', (req, res) => {
  const nets = require('os').networkInterfaces();
  let lan = '';
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal && !n.address.startsWith('169.254.')) {
        lan = n.address;
        break;
      }
    }
    if (lan) break;
  }
  const host = req.hostname || '';
  const isLocal = host === 'localhost' || host === '127.0.0.1' || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(host);
  res.json({ port: PORT, lan: isLocal ? lan : '', host });
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`PaperFinder (biology) running at http://localhost:${PORT}`);
});
