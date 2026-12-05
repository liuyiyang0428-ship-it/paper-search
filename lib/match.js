'use strict';

/**
 * 关键词—论文匹配度计算
 *
 * 思路：把查询拆成词项（英文按词 + 轻量词干；中文按整段子串匹配），
 * 每个词项按在论文不同字段中的命中给分：
 *   标题 1.00 / 关键词 0.85 / 摘要 0.55 / 作者·期刊 0.22
 * 词项权重用结果集内的 IDF 加权（稀有词更重要），全部词项命中标题 ≈ 100%。
 * 整句原样出现在标题额外 +6，出现在摘要 +3，上限 99。
 */

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

const STOPWORDS = new Set(`
a an the of for and or nor in on at to with by from as is are was were be been being this that these those
it its their our we us you your they he she his her them i me my
using used use based via study studies analysis research paper article review approach method methods result results
conclusion introduction discussion towards toward into between among across through during about above under over
can could may might will would should do does did not no more most such other than then there here what which who whom whose when where why how
`.trim().split(/\s+/));

const FIELD_WEIGHTS = [
  ['title', 1.0],
  ['keywords', 0.85],
  ['abstract', 0.55],
  ['venue', 0.22],
];

function cleanText(s) {
  return String(s == null ? '' : s)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;[^&]*?&gt;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasCJK(s) {
  return CJK.test(s);
}

function stem(w) {
  if (!w || w.length <= 3) return w;
  if (/(ss|us|is|sis|ses|ics)$/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 5) return w.slice(0, -3) + 'y';
  if (w.endsWith('ing') && w.length > 6) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 5) return w.slice(0, -2);
  if (w.endsWith('s') && w.length > 3) return w.slice(0, -1);
  return w;
}

function tokenizeWords(s) {
  const m = String(s).toLowerCase().match(/[a-z0-9][a-z0-9'\-]*/g);
  if (!m) return [];
  return m.map(stem);
}

/** 拆查询关键词 */
function buildQueryTerms(query) {
  const raw = cleanText(query).toLowerCase();
  const terms = new Map();
  const phrases = [];

  const phraseRe = /"([^"]+)"/g;
  let pm;
  while ((pm = phraseRe.exec(raw))) {
    const p = pm[1].trim();
    if (p) phrases.push(p);
  }
  const rest = raw.replace(/"[^"]*"/g, ' ');

  const add = (text, type) => {
    if (!text) return;
    const key = type + ':' + text;
    if (!terms.has(key)) terms.set(key, { text, type, idf: 0, df: 0 });
  };

  const addLatin = (w) => {
    const c = w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
    if (!c || c.length < 2) return;
    if (STOPWORDS.has(c)) return;
    const st = stem(c);
    if (STOPWORDS.has(st)) return;
    add(st, 'word');
  };

  for (const part of rest.split(/[\s,;，；、。\/|()（）\[\]【】]+/).filter(Boolean)) {
    if (!hasCJK(part)) {
      addLatin(part);
      continue;
    }
    const segments = part.match(/[\u3400-\u9fff]+|[a-z0-9][a-z0-9'\-]*/g) || [];
    for (const seg of segments) {
      if (!CJK.test(seg)) {
        addLatin(seg);
        continue;
      }
      const chars = [...seg];
      if (chars.length >= 2) {
        if (chars.length <= 10) {
          add(seg, 'cjk');
        } else {
          for (let i = 0; i < chars.length - 1; i++) add(chars[i] + chars[i + 1], 'cjk');
        }
      } else {
        add(seg, 'cjk');
      }
    }
  }

  // 兜底：全是停用词或特殊符号时，把整个查询当作子串匹配
  if (!terms.size && raw) {
    const fallback = raw.replace(/"/g, '').trim();
    if (fallback.length >= 2) terms.set('cjk:' + fallback, { text: fallback, type: 'cjk', idf: 0, df: 0 });
  }

  return { terms: [...terms.values()], phrases, raw };
}

function fieldsOf(p) {
  const title = cleanText(p.title);
  const keywords = Array.isArray(p.keywords) ? p.keywords.map(cleanText).join('; ') : cleanText(p.keywords);
  const abstract = cleanText(p.abstract);
  const venue = [p.venue, ...(Array.isArray(p.authors) ? p.authors : [])].map(cleanText).join('; ');
  return {
    title,
    keywords,
    abstract,
    venue,
    titleLower: title.toLowerCase(),
    keywordsLower: keywords.toLowerCase(),
    abstractLower: abstract.toLowerCase(),
    venueLower: venue.toLowerCase(),
    titleTokens: tokenizeWords(title),
    keywordsTokens: tokenizeWords(keywords),
    abstractTokens: tokenizeWords(abstract),
    venueTokens: tokenizeWords(venue),
  };
}

function countTerm(fieldObj, t) {
  if (!fieldObj) return 0;
  if (t.type === 'cjk') {
    const hay = fieldObj._lower;
    if (!hay) return 0;
    let idx = 0, n = 0;
    while (true) {
      idx = hay.indexOf(t.text, idx);
      if (idx === -1) break;
      n++;
      idx += t.text.length;
    }
    return n;
  }
  const toks = fieldObj._tokens;
  if (!toks || !toks.length) return 0;
  let n = 0;
  for (let i = 0; i < toks.length; i++) if (toks[i] === t.text) n++;
  return n;
}

function prepFields(f) {
  f.title = { _lower: f.titleLower, _tokens: f.titleTokens };
  f.keywords = { _lower: f.keywordsLower, _tokens: f.keywordsTokens };
  f.abstract = { _lower: f.abstractLower, _tokens: f.abstractTokens };
  f.venue = { _lower: f.venueLower, _tokens: f.venueTokens };
  return f;
}

function countInDoc(f, t) {
  return (
    countTerm(f.title, t) + countTerm(f.keywords, t) + countTerm(f.abstract, t) + countTerm(f.venue, t)
  );
}

function scorePapers(query, papers) {
  const { terms, phrases, raw } = buildQueryTerms(query);

  if (!terms.length) {
    return { terms: [], papers: papers.map((p) => ({ ...p, match: 0, breakdown: null, hitTerms: [] })) };
  }

  for (const p of papers) p._f = prepFields(fieldsOf(p));

  // 结果集内 IDF
  for (const t of terms) {
    let df = 0;
    for (const p of papers) if (countInDoc(p._f, t) > 0) df++;
    t.df = df;
    t.idf = df > 0 ? Math.log(1 + (papers.length + 0.5) / (df + 0.5)) : 0;
  }
  const usable = terms.filter((t) => t.idf > 0);
  const maxIdf = usable.length ? Math.max(...usable.map((t) => t.idf)) : 1;

  const phrase = raw.replace(/"/g, ' ').replace(/\s+/g, ' ').trim();

  const scored = papers.map((p) => {
    const b = { title: 0, keywords: 0, abstract: 0, venue: 0 };
    let num = 0, den = 0;

    for (const t of usable) {
      const w = t.idf / maxIdf;
      den += w;
      let best = 0, bestField = null;
      for (const [field, fw] of FIELD_WEIGHTS) {
        const c = countTerm(p._f[field], t);
        if (c > 0) {
          const v = fw * (1 + 0.08 * Math.min(c - 1, 3));
          if (v > best) { best = v; bestField = field; }
        }
      }
      if (bestField) b[bestField]++;
      num += w * Math.min(1, best);
    }

    let pct = den > 0 ? (num / den) * 100 : 0;

    // 摘要佐证：关键词在摘要里也出现时更接近满分
    if (den > 0) {
      if (p._f.abstractLower) {
        const inAbs = usable.filter((t) => countTerm(p._f.abstract, t) > 0).length;
        const ratio = usable.length ? inAbs / usable.length : 0;
        pct *= 0.88 + 0.11 * ratio;
      } else {
        pct *= 0.96;
      }
    }

    // 整句加成（查询本身是短语时）
    if (usable.length > 1 || phrases.length) {
      if (phrase && p._f.titleLower.includes(phrase)) pct += 6;
      else if (phrase && p._f.abstractLower.includes(phrase)) pct += 3;
    }

    pct = Math.max(0, Math.min(99, Math.round(pct)));

    const hitTerms = usable
      .filter((t) => countInDoc(p._f, t) > 0)
      .sort((a, b2) => b2.text.length - a.text.length)
      .map((t) => t.text);

    const out = { ...p, match: pct, hitTerms, breakdown: { ...b, total: usable.length, hit: hitTerms.length } };
    delete out._f;
    return out;
  });

  return {
    terms: usable.map((t) => t.text),
    papers: scored.sort((a, b) => b.match - a.match || (b.citations || 0) - (a.citations || 0)),
  };
}

module.exports = { scorePapers, buildQueryTerms, cleanText };
