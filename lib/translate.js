'use strict';

/**
 * 免费机器翻译：Bing 网页翻译（质量好、免 key）为主，MyMemory 兜底。
 * 只用于检索词与论文标题/摘要的中英互译，结果缓存 24 小时。
 */

const CACHE = new Map();
const CACHE_TTL = 24 * 60 * 60 * 1000;
const CACHE_MAX = 800;

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/;

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

let bingAuth = null;

function cacheGet(key) {
  const hit = CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL) {
    CACHE.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  if (CACHE.size >= CACHE_MAX) CACHE.delete(CACHE.keys().next().value);
  CACHE.set(key, { ts: Date.now(), value });
}

function splitChunks(text, max) {
  const out = [];
  let rest = String(text || '').trim();
  while (rest.length > max) {
    let cut = -1;
    for (const sep of ['\n\n', '\n', '。', '！', '？', '. ', '; ', '；', '，', ', ']) {
      const idx = rest.lastIndexOf(sep, max);
      if (idx > max * 0.45) {
        cut = idx + sep.length;
        break;
      }
    }
    if (cut < 0) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

async function getBingAuth(force) {
  if (!force && bingAuth && Date.now() < bingAuth.expires) return bingAuth;
  const res = await fetch('https://www.bing.com/translator', {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error('bing page ' + res.status);
  const html = await res.text();
  const params = html.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)",(\d+)\]/);
  const ig = html.match(/IG:"([A-F0-9]+)"/);
  const iid = html.match(/data-iid="(translator\.\d+)"/);
  if (!params || !ig || !iid) throw new Error('bing token 解析失败');
  bingAuth = {
    key: params[1],
    token: params[2],
    ig: ig[1],
    iid: iid[1],
    expires: Date.now() + Math.min(Number(params[3]) || 3600000, 1800000) - 60000,
  };
  return bingAuth;
}

async function bingOnce(text, from, to) {
  const auth = await getBingAuth(false);
  const url = `https://www.bing.com/ttranslatev3?isVertical=1&&IG=${auth.ig}&IID=${auth.iid}.1`;
  const body = new URLSearchParams({ fromLang: from, to, text, token: auth.token, key: auth.key });
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: 'https://www.bing.com/translator',
      Origin: 'https://www.bing.com',
    },
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('bing http ' + res.status);
  const data = await res.json();
  const out = Array.isArray(data) && data[0] && data[0].translations && data[0].translations[0] && data[0].translations[0].text;
  if (!out) throw new Error('bing 返回为空');
  return out;
}

async function bingTranslate(text, from, to) {
  const chunks = splitChunks(text, 900);
  const out = [];
  for (const c of chunks) {
    if (!c.trim()) continue;
    try {
      out.push(await bingOnce(c, from, to));
    } catch (e) {
      if (/http (400|401|403|429)/.test(e.message)) await getBingAuth(true);
      out.push(await bingOnce(c, from, to));
    }
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

async function googleTranslate(text, from, to) {
  const chunks = splitChunks(text, 1500);
  const out = [];
  const sl = from === 'zh-Hans' ? 'zh-CN' : 'en';
  const tl = to === 'zh-Hans' ? 'zh-CN' : 'en';
  for (const c of chunks) {
    if (!c.trim()) continue;
    let t = '';
    let lastErr = null;
    const endpoints = [
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${tl}&dt=t&q=${encodeURIComponent(c)}`,
      `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${sl}&tl=${tl}&q=${encodeURIComponent(c)}`,
    ];
    for (const url of endpoints) {
      try {
        const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
        if (!res.ok) throw new Error('http ' + res.status);
        const data = await res.json();
        if (Array.isArray(data) && Array.isArray(data[0]) && Array.isArray(data[0][0])) {
          t = data[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).filter(Boolean).join('');
        } else if (Array.isArray(data) && typeof data[0] === 'string') {
          t = data.join(' ');
        } else if (Array.isArray(data) && Array.isArray(data[0])) {
          t = data[0].filter((x) => typeof x === 'string').join(' ');
        }
        if (t) break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!t) throw lastErr || new Error('google 返回为空');
    out.push(t);
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

function badTranslation(t) {
  return !t || /MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID|TOO MANY REQUESTS|PLEASE USE A VALID/i.test(t);
}

async function myMemoryTranslate(text, from, to) {
  const chunks = splitChunks(text, 450);
  const out = [];
  for (const c of chunks) {
    if (!c.trim()) continue;
    const pair = from === 'zh-Hans' ? 'zh-CN|en' : 'en|zh-CN';
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(c)}&langpair=${encodeURIComponent(pair)}&de=${encodeURIComponent('2932414472@qq.com')}`;
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
    const data = await res.json();
    const t = data && data.responseData && data.responseData.translatedText;
    if (badTranslation(t)) throw new Error('mymemory 配额或返回异常');
    out.push(t);
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * @param {string} text
 * @param {'zh'|'en'} target
 * @returns {Promise<{text:string, provider:string, cached:boolean}>}
 */
async function translateText(text, target) {
  const src = String(text || '').trim();
  if (!src) return { text: '', provider: 'none', cached: false };
  if (src.length > 6000) throw new Error('文本过长（上限 6000 字符）');

  const from = CJK.test(src) ? 'zh-Hans' : 'en';
  const to = target === 'en' ? 'en' : 'zh-Hans';
  if (from === to) return { text: src, provider: 'none', cached: false };

  const key = from + '>' + to + '|' + src;
  const hit = cacheGet(key);
  if (hit) return { ...hit, cached: true };

  let result = null;
  let provider = '';
  for (const [name, fn] of [['bing', bingTranslate], ['google', googleTranslate], ['mymemory', myMemoryTranslate]]) {
    try {
      const t = await fn(src, from, to);
      if (badTranslation(t)) throw new Error(name + ' 返回异常');
      result = t;
      provider = name;
      break;
    } catch (e) {
      // 换下一个供应商
    }
  }
  if (!result) throw new Error('所有翻译服务均不可用');

  const value = { text: result, provider };
  cacheSet(key, value);
  return { ...value, cached: false };
}

module.exports = { translateText, googleTranslate, bingTranslate, myMemoryTranslate };
