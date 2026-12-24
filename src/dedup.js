'use strict';

// 去重核心：URL 规范化 + 标题规范化 + 标题相似度(Jaccard)
// 标题提取：og:title / twitter:title / JSON-LD headline / <title>，并做站点名清洗；
//           抓不到或抓到的是站点名时，用 URL 路径 slug 兜底。
// 契约见 CONTRACT v1。

const { readPage } = require('./safe-fetch');

const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'msclkid', 'yclid', 'igshid',
  'ref', 'ref_src', 'spm', 'scm', 'mc_cid', 'mc_eid', '_ga',
  'wt_mc', 'share_token', 'from', 'share_source', 'ocid', 'cvid', 'ei', 'pc'
]);

const SIMILAR_THRESHOLD = 0.6;

// 抓网页、搜索、取推文共用的浏览器标识
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * 规范化 URL：统一 https、小写主机、去 fragment、去跟踪参数、排序参数、去尾斜杠
 * 返回 null 表示不是合法 http(s) URL。
 */
function normalizeUrl(input) {
  if (!input || typeof input !== 'string') return null;
  let s = input.trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z0-9.-]+\.[a-z]{2,}(?:[/?#]|$)/i.test(s)) s = 'https://' + s;
    else return null;
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

  const host = u.hostname.toLowerCase();
  const port = u.port ? ':' + u.port : '';
  const params = [];
  for (const [k, v] of u.searchParams.entries()) {
    const lk = k.toLowerCase();
    if (lk.startsWith('utm_') || TRACKING_PARAMS.has(lk)) continue;
    params.push([lk, v]);
  }
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));

  let path = u.pathname || '/';
  if (path.length > 1) path = path.replace(/\/+$/, '');

  const query = params
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

  return `https://${host}${port}${path}${query ? '?' + query : ''}`;
}

/** 标题规范化：NFKC + 小写 + 去掉所有空白与标点 */
function normalizeTitle(input) {
  if (!input || typeof input !== 'string') return '';
  let s = input.normalize('NFKC').toLowerCase();
  s = s.replace(/\s+/gu, '');
  s = s.replace(/[\p{P}\p{S}]/gu, '');
  return s;
}

/** 标题分词：按非字母数字切分 */
function tokenizeTitle(input) {
  if (!input || typeof input !== 'string') return [];
  const s = input.normalize('NFKC').toLowerCase();
  return s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** Jaccard 相似度 0..1 */
function jaccard(a, b) {
  if (!a || !b || !a.length || !b.length) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  const uni = sa.size + sb.size - inter;
  return uni === 0 ? 0 : inter / uni;
}

/** 字符二元组（中文无空格，按字符切 bigram 才能比较相似度） */
function charBigrams(input) {
  const t = normalizeTitle(input);
  const out = [];
  for (let i = 0; i + 1 < t.length; i++) out.push(t.slice(i, i + 2));
  return out;
}

/**
 * 标题相似度 0..1：分词 Jaccard 与 字符二元组 Jaccard 取较大者。
 * 这样既适配英文分词，也能处理中文（中文没有空格，分词会退化成整段）。
 */
function similarity(a, b) {
  const tj = jaccard(tokenizeTitle(a), tokenizeTitle(b));
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  let bj = 0;
  if (na.length >= 4 && nb.length >= 4) bj = jaccard(charBigrams(a), charBigrams(b));
  return Math.max(tj, bj);
}

const REASON_RANK = { verify: 4, url: 3, title: 2, similar: 1 };

/** 条目的核查结果里是否出现了这个（规范化后的）链接 */
function verifyMentionsUrl(json, urlNorm) {
  if (!json || !urlNorm) return false;
  let v;
  try { v = JSON.parse(json); } catch { return false; }
  const results = (v && v.results) || [];
  for (const r of results) {
    if (r && r.url && normalizeUrl(r.url) === urlNorm) return true;
  }
  return false;
}

/** 标题整个就是一个链接（没抓到标题时的兜底）；「链接 + 文字」仍算正常标题 */
function isUrlTitle(title) {
  return /^(?:https?:\/\/|www\.|[a-z0-9.-]+\.[a-z]{2,}[/?#])\S*$/i.test(String(title || '').trim());
}

/** 粘贴的网址常常没写协议头，补全后才能抓标题、才能点开；不是网址的原样返回 */
function completeUrl(url) {
  return !/^https?:\/\//i.test(url) && normalizeUrl(url) ? 'https://' + url : url;
}

/** 在池内查找重复项。 */
function findDuplicates(db, opts) {
  const urlNorm = opts.urlNorm || null;
  const titleNorm = opts.titleNorm || '';

  const rows = db
    .prepare('SELECT id, title, url_norm, title_norm, added_by_name, status, verify_json FROM news_items')
    .all();

  const matches = [];
  for (const row of rows) {
    let best = null;

    if (urlNorm && row.url_norm && row.url_norm === urlNorm) {
      best = { reason: 'url', score: 1 };
    } else if (urlNorm && verifyMentionsUrl(row.verify_json, urlNorm)) {
      // 候选链接出现在该条目的"核查结果"里 → 很可能是同一件事
      best = { reason: 'verify', score: 1 };
    } else if (titleNorm && row.title_norm && row.title_norm === titleNorm) {
      best = { reason: 'title', score: 1 };
    } else if (/* 同一网站的链接彼此很像，不能比相似度 */ !isUrlTitle(opts.title) && !isUrlTitle(row.title)) {
      const score = similarity(opts.title || '', row.title);
      if (score >= SIMILAR_THRESHOLD) best = { reason: 'similar', score };
    }

    if (best) {
      matches.push({
        id: row.id,
        title: row.title,
        added_by_name: row.added_by_name,
        status: row.status,
        reason: best.reason,
        score: Math.round(best.score * 100) / 100
      });
    }
  }

  matches.sort((a, b) => {
    if (a.status === 'done' && b.status !== 'done') return -1;
    if (b.status === 'done' && a.status !== 'done') return 1;
    return (REASON_RANK[b.reason] || 0) - (REASON_RANK[a.reason] || 0);
  });
  return matches;
}

// ---------------- 标题提取 ----------------

function decodeHtmlEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => {
      try { return String.fromCodePoint(Number(d)); } catch { return ''; }
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; }
    })
    .replace(/&amp;/g, '&'); // 必须最后处理，否则 &amp;lt; 会被还原两次
}

// 网页内容由对方决定，且解析是同步的（超时管不到）：先按位置切出标签再用正则，避免对整页反复回溯

/** 依次取出每个 <meta ...> 标签；最后一个可能没写完（没有 >） */
function* metaTags(html) {
  const open = /<meta/gi;
  for (let m; (m = open.exec(html));) {
    const end = html.indexOf('>', m.index);
    if (end < 0) return yield html.slice(m.index);
    yield html.slice(m.index, end + 1);
    open.lastIndex = end + 1;
  }
}

/** 第一个 <title> 的内容（未还原实体） */
function titleTagText(html) {
  const start = html.search(/<title/i);
  const open = start < 0 ? -1 : html.indexOf('>', start);
  if (open < 0) return '';
  const rest = html.slice(open + 1);
  const end = rest.search(/<\/title>/i);
  return end < 0 ? '' : rest.slice(0, end);
}

/** 取 <meta property/name="key" content="...">，不依赖属性顺序 */
function metaContent(html, key) {
  const re = new RegExp('(?:property|name)\\s*=\\s*["\']' + key + '["\']', 'i');
  let tag = null;
  for (const t of metaTags(html)) if (t.endsWith('>') && re.test(t)) { tag = t; break; }
  if (!tag) return null;
  const c = tag.match(/content\s*=\s*(["'])([\s\S]*?)\1/i); // 值里可能含另一种引号
  return c ? decodeHtmlEntities(c[2]) : null;
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function brandOf(host) {
  return String(host || '').split('.')[0].toLowerCase();
}

/** JSON-LD 里的标题带 JSON 转义（\uXXXX、\"），还原失败时返回 null */
function jsonLdHeadline(html) {
  const m = html.match(/"headline"\s*:\s*("(?:[^"\\]|\\.)*")/i);
  if (!m) return null;
  try { return decodeHtmlEntities(JSON.parse(m[1])); } catch { return null; }
}

/** <meta> 里声明的编码 */
function metaCharset(html) {
  for (const tag of metaTags(html)) {
    const m = /^<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(tag);
    if (m) return m;
  }
  return null;
}

/** 按响应头 / <meta> 声明的编码解码（不少中文站仍是 GBK），默认 UTF-8 */
function decodeHtml(buf, contentType) {
  const declared = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || '') ||
    metaCharset(buf.toString('latin1'));
  try {
    return new TextDecoder(declared ? declared[1] : 'utf-8').decode(buf);
  } catch {
    return new TextDecoder().decode(buf); // 声明了不认识的编码
  }
}

/** 清洗标题：去空白，并去掉尾部「 - 站点名」 */
function cleanTitle(raw, opts = {}) {
  let t = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const siteName = (opts.siteName || '').trim().toLowerCase();
  const brand = brandOf(opts.host || '');
  const seps = [' - ', ' | ', ' – ', ' — ', ' _ ', ' » ', ' · ', ' :: '];
  for (const sep of seps) {
    const idx = t.lastIndexOf(sep);
    if (idx <= 0) continue;
    const tail = t.slice(idx + sep.length).trim().toLowerCase();
    const isBrand = (brand && (tail === brand || tail === brand + '.com')) ||
      (siteName && tail === siteName);
    if (isBrand) t = t.slice(0, idx).trim();
    break;
  }
  return t;
}

/** 判断抓到的标题是否为无效/站点名 */
function isJunkTitle(title, url) {
  const t = String(title || '').trim();
  if (t.length < 4) return true;
  const host = hostOf(url);
  const brand = brandOf(host);
  const tl = t.toLowerCase();
  if (brand && (tl === brand || tl === brand + '.com' || tl === host || tl === 'www.' + host)) return true;
  return false;
}

/** 单个路径段 -> 标题（无法判断时返回 null） */
function slugToTitle(seg) {
  let s = String(seg || '');
  try { s = decodeURIComponent(s); } catch { /* 保留原样 */ }
  s = s.replace(/\.(html?|php|aspx?|jsp|htm)$/i, '');
  let spaced = s.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!spaced) return null;
  if (spaced.length > 300) spaced = spaced.slice(0, 300);
  const hasCJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(spaced);
  if (hasCJK) return spaced.length >= 4 ? spaced : null;
  const words = spaced.split(' ').filter(Boolean);
  if (words.length >= 3) return spaced; // 英文 slug 至少 3 个词
  return null;
}

/** 从 URL 路径兜底提取标题（从后往前找第一个有意义的路径段） */
function titleFromUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const segs = u.pathname.split('/').filter(Boolean);
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = slugToTitle(segs[i]);
    if (s) return s;
  }
  return null;
}

/** 抓取网页标题；失败（含内网地址被拦）返回 null，绝不抛错 */
async function fetchTitle(url, timeoutMs = 6000, maxBytes = 1024 * 1024) {
  try {
    const page = await readPage(url, {
      timeoutMs,
      headers: {
        'user-agent': USER_AGENT,
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      // 标题都在 <head> 里，读到这里就够了
      enough: (buf) => buf.length >= maxBytes || /<\/head\s*>/i.test(buf.toString('latin1'))
    });
    if (!page) return null;
    const html = decodeHtml(page.body, page.contentType);

    const host = hostOf(url);
    const ogTitle = metaContent(html, 'og:title');
    const twTitle = metaContent(html, 'twitter:title');
    const siteName = metaContent(html, 'og:site_name') || metaContent(html, 'application-name');

    const raw = ogTitle || twTitle || jsonLdHeadline(html) || decodeHtmlEntities(titleTagText(html));
    const cleaned = cleanTitle(raw, { siteName, host });
    return cleaned ? cleaned.slice(0, 300) : null;
  } catch {
    return null;
  }
}

module.exports = {
  normalizeUrl,
  normalizeTitle,
  similarity,
  findDuplicates,
  decodeHtmlEntities,
  isJunkTitle,
  isUrlTitle,
  completeUrl,
  titleFromUrl,
  fetchTitle,
  hostOf,
  USER_AGENT
};
