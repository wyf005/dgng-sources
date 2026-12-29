/**
 * 体育分类发现
 *
 * 采集站（maccms 系）的分类编号无法从 `?ac=list` 稳定拿到：
 * 部分站的分类列表与 `?ac=videolist&t=<id>` 的过滤编号并不一致
 * （实测 huyazy 的 ac=list 体育赛事=21，但 t=29 才返回体育赛事条目）。
 *
 * 因此改用「关键词搜索 → 读条目里的 type_id/type_name → 用 t=<id> 回测确认」的方式发现分类：
 *   1. 依次用体育关键词搜索，从结果条目里取 type_name 属于白名单的 type_id；
 *   2. 用 t=<id> 再拉一次，要求返回条目全部落在体育白名单内，才认为该编号可信。
 *
 * 无第三方依赖，Node 18+。
 */

/** 源站分类名 → 站内标准分类 key */
export const SPORTS_TYPE_NAME_TO_KEY = {
  体育赛事: 'sports',
  体育: 'sports',
  足球: 'football',
  篮球: 'basketball',
  台球: 'table_tennis',
  乒乓球: 'table_tennis',
  网球: 'tennis',
  斯诺克: 'snooker',
  羽毛球: 'badminton',
  其他赛事: 'other',
};

/** 允许出现在体育栏目里的源站分类名（严格白名单，挡住忽略过滤参数的站） */
export const SPORTS_TYPE_NAMES = Object.keys(SPORTS_TYPE_NAME_TO_KEY);

/** 发现体育分类用的关键词（命中即能反查该分类的 type_id） */
export const SPORTS_DISCOVERY_KEYWORDS = ['足球', '篮球', '体育赛事', '台球'];

const DEFAULT_TIMEOUT_MS = 9000;

/** 判断一个分类名是否属于体育白名单 */
export function isSportsTypeName(name) {
  return typeof name === 'string' && SPORTS_TYPE_NAMES.includes(name);
}

/**
 * 发现某个源的体育分类编号。
 * @param {string} api 源站 API 地址（形如 https://x/api.php/provide/vod）
 * @param {{request?: Function, keywords?: string[], timeoutMs?: number}} options
 * @returns {Promise<Array<{name: string, id: number}>>}
 */
export async function discoverSportsTypes(api, options = {}) {
  const request = options.request || defaultRequest;
  const keywords = options.keywords || SPORTS_DISCOVERY_KEYWORDS;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;

  const candidates = new Map(); // name -> id

  for (const keyword of keywords) {
    const url = api + '?ac=videolist&wd=' + encodeURIComponent(keyword);
    const res = await request(url, timeoutMs);
    if (!res.ok) continue;
    const data = parseJson(res.text);
    const list = Array.isArray(data?.list) ? data.list : [];
    for (const item of list) {
      const name = item?.type_name;
      const id = item?.type_id;
      if (!isSportsTypeName(name)) continue;
      if (id === undefined || id === null || id === '') continue;
      const num = Number(id);
      if (!Number.isFinite(num)) continue;
      if (!candidates.has(name)) candidates.set(name, num);
    }
  }

  if (candidates.size === 0) return [];

  // 回测：t=<id> 返回的条目必须全部是体育分类，且包含目标分类
  const verified = [];
  for (const [name, id] of candidates) {
    const res = await request(api + '?ac=videolist&t=' + id + '&pg=1', timeoutMs);
    if (!res.ok) continue;
    const data = parseJson(res.text);
    const list = Array.isArray(data?.list) ? data.list : [];
    if (list.length === 0) continue;
    const names = list.map((item) => item?.type_name);
    const allSports = names.every(isSportsTypeName);
    const hit = names.includes(name);
    if (allSports && hit) verified.push({ name, id });
  }
  return verified;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function defaultRequest(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Accept: 'application/json, text/plain, */*',
      },
      signal: controller.signal,
      redirect: 'follow',
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch (e) {
    return { ok: false, status: 0, text: '', error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

// ── CLI：node scripts/sports-types.mjs [sources.json] ────────────────────
// 输出每个源的体育分类映射，供主站内置兜底表使用。
if (process.argv[1] && process.argv[1].endsWith('sports-types.mjs')) {
  const { readFile } = await import('node:fs/promises');
  const { resolve, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');

  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const file = process.argv[2] || resolve(ROOT, 'docs/sources.json');
  const raw = JSON.parse(await readFile(file, 'utf-8'));
  const sources = Array.isArray(raw?.sources) ? raw.sources : [];

  const out = {};
  const limit = 4;
  let cursor = 0;
  async function worker() {
    while (cursor < sources.length) {
      const s = sources[cursor++];
      try {
        const types = await discoverSportsTypes(s.api);
        out[s.key] = types;
        console.error(
          '[' + s.key + '] ' + (types.length ? types.map((t) => t.name + '=' + t.id).join(', ') : '无体育分类')
        );
      } catch (e) {
        out[s.key] = [];
        console.error('[' + s.key + '] ERR ' + String(e?.message || e).slice(0, 60));
      }
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()));

  console.log(JSON.stringify(out, null, 2));
}
