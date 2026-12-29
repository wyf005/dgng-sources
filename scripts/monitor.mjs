#!/usr/bin/env node
/**
 * DGNG 源监控 / 订阅生成脚本
 *
 * 流程：抓社区清单 + 本地 candidates.json → 按 API 去重 → 并发探测
 *      → 生成 docs/sources.json（给 DGNG 后台订阅）与 docs/data/health.json（给看板）
 * 无第三方依赖，Node 20+。
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverSportsTypes } from './sports-types.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const P = (...p) => resolve(ROOT, ...p);

// ── 配置 ─────────────────────────────────────────────────────────────
const KEYWORD = '三体'; // 探测搜索词
const TIMEOUT_MS = 9000; // 单请求超时
const CONCURRENCY = 8; // 探测并发
const SUBSCRIBE_LIMIT = 24; // 写进订阅文件的最大源数
const NEW_SOURCE_PENALTY_MS = 250; // 新源排序惩罚（延迟差 250ms 内才替换已订阅源）
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
};

// 社区清单（自动发现候选源）；TVBox 配置 / 资源站监测列表
const COMMUNITY_LISTS = [
  { url: 'https://zoe.im/tvbox/tvbox.json', kind: 'tvbox' },
  {
    url: 'https://raw.githubusercontent.com/WDXwang/maccms-source-checker/main/output/tvbox.json',
    kind: 'tvbox',
  },
  {
    url: 'https://raw.githubusercontent.com/mylazily/ziyuanzhan/main/docs/data/online.json',
    kind: 'ziyuanzhan',
  },
];
// raw.githubusercontent 不通时的镜像前缀
const RAW_MIRRORS = ['https://gh-proxy.com/', 'https://ghfast.top/'];

// 明显成人内容的源直接不纳入（名字或域名命中即跳过）
const BLOCK_RE =
  /(番号|成人|色情|黄色|黄av|av资源|搜av|老色|色猫|美少女|湿乐园|裸|人妻|午夜|福利|伦理|偷拍|三级|写真|18禁|禁片|情色|杏吧|xingba)/i;

// ── 小工具 ───────────────────────────────────────────────────────────
function log(...a) {
  console.log('[monitor]', ...a);
}

function cleanName(raw = '') {
  return String(raw)
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}]/gu, '')
    .replace(/[┃│｜]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeApi(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    // 去掉末尾多余斜杠（保留根路径 `/` 也没有意义）
    let href = u.href.replace(/\/+$/, '');
    // 统一 host 小写
    const hostLower = u.host.toLowerCase();
    href = href.replace(`//${u.host}`, `//${hostLower}`);
    return href;
  } catch {
    return null;
  }
}

function hostOf(api) {
  try {
    return new URL(api).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function detailOf(api) {
  try {
    const u = new URL(api);
    return `${u.protocol}//${u.host}`;
  } catch {
    return undefined;
  }
}

function slugKey(s) {
  if (!s || typeof s !== 'string') return '';
  const k = s
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 16);
  if (!k || /^s\d+$/.test(k)) return '';
  return k;
}

function hostToKey(host) {
  const parts = host.split('.').filter(Boolean);
  let core = parts.length >= 2 ? parts[parts.length - 2] : host;
  core = core
    .toLowerCase()
    .replace(/^(caiji|cj|api|www|zy|vod)/, '')
    .replace(/[^a-z0-9]/g, '');
  if (!core) core = 'src';
  return core.slice(0, 10);
}

function joinApi(api, query) {
  return api + (api.includes('?') ? '&' : '?') + query;
}

// ── HTTP ─────────────────────────────────────────────────────────────
async function request(url, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: HEADERS,
      signal: controller.signal,
      redirect: 'follow',
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, ms: Date.now() - started };
  } catch (e) {
    const isTimeout = e?.name === 'AbortError' || e?.name === 'TimeoutError';
    return {
      ok: false,
      status: 0,
      text: '',
      ms: Date.now() - started,
      error: isTimeout
        ? '超时'
        : e?.cause?.code || e?.cause?.message || e?.message || '网络错误',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonFrom(url) {
  const urls = [url];
  if (/raw\.githubusercontent\.com/.test(url)) {
    for (const m of RAW_MIRRORS) urls.push(m + url);
  }
  let lastErr = '';
  for (const u of urls) {
    const r = await request(u, 15000);
    if (!r.ok) {
      lastErr = r.error || `HTTP ${r.status}`;
      continue;
    }
    try {
      return JSON.parse(r.text);
    } catch {
      lastErr = '非 JSON';
    }
  }
  throw new Error(lastErr || '请求失败');
}

// ── 候选源收集 ───────────────────────────────────────────────────────
function addCandidate(map, raw) {
  const api = normalizeApi(raw.api);
  if (!api) return;
  const name = cleanName(raw.name || hostOf(api));
  if (!name) return;
  if (BLOCK_RE.test(name) || BLOCK_RE.test(api)) return;
  const existing = map.get(api);
  if (!existing) {
    map.set(api, {
      api,
      name,
      detail: raw.detail || detailOf(api),
      hintKey: raw.hintKey || '',
      from: new Set([raw.from || 'local']),
    });
  } else {
    // 名称取更短、更干净的
    if (name.length && name.length < existing.name.length) existing.name = name;
    if (raw.detail && !existing.detail) existing.detail = raw.detail;
    if (raw.hintKey && !existing.hintKey) existing.hintKey = raw.hintKey;
    if (raw.from) existing.from.add(raw.from);
  }
}

function parseTvbox(d, from) {
  const sites = Array.isArray(d?.sites) ? d.sites : [];
  const out = [];
  for (const s of sites) {
    if (!s || typeof s !== 'object') continue;
    const api = s.api || '';
    if (typeof api !== 'string') continue;
    // 只要 maccms 采集接口（type=1 或缺省且 api 像采集接口）；排除 spider js / 直播
    const looksMac = /\/provide\/vod|\/api\.php/i.test(api);
    if (!looksMac) continue;
    if (s.type !== undefined && s.type !== 1) continue;
    out.push({
      name: s.name,
      api,
      hintKey: slugKey(s.key),
      from,
    });
  }
  return out;
}

function parseZiyuanzhan(d, from) {
  const list = Array.isArray(d?.data) ? d.data : Array.isArray(d) ? d : [];
  const out = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    if (!s.api) continue;
    out.push({
      name: s.name,
      api: s.api,
      detail: s.link,
      from,
    });
  }
  return out;
}

async function loadCandidates() {
  const map = new Map();

  // 1) 本地手工清单
  const localPath = P('candidates.json');
  if (existsSync(localPath)) {
    try {
      const local = JSON.parse(await readFile(localPath, 'utf-8'));
      for (const s of local.sources || []) {
        addCandidate(map, {
          name: s.name,
          api: s.api,
          detail: s.detail,
          hintKey: s.key || '',
          from: 'local',
        });
      }
      log(`本地 candidates.json: ${(local.sources || []).length} 条`);
    } catch (e) {
      console.warn('[monitor] candidates.json 解析失败:', e.message);
    }
  }

  // 2) 社区清单
  const listResults = await Promise.allSettled(
    COMMUNITY_LISTS.map(async (l) => {
      const data = await fetchJsonFrom(l.url);
      const items =
        l.kind === 'tvbox'
          ? parseTvbox(data, l.url)
          : parseZiyuanzhan(data, l.url);
      return { url: l.url, count: items.length, items };
    })
  );
  for (let i = 0; i < listResults.length; i++) {
    const r = listResults[i];
    const src = COMMUNITY_LISTS[i].url;
    if (r.status === 'fulfilled') {
      log(`社区清单 ${src}: ${r.value.count} 条`);
      for (const it of r.value.items) addCandidate(map, it);
    } else {
      console.warn(`[monitor] 社区清单失败 ${src}: ${r.reason?.message}`);
    }
  }

  return [...map.values()];
}

// ── 探测 ─────────────────────────────────────────────────────────────
function evaluateSearch(text) {
  if (/暂不支持搜索/.test(text)) return { kind: 'nosearch' };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    const snip = (text || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return { kind: 'invalid', detail: snip || '空响应' };
  }
  const list = data?.list;
  if (!Array.isArray(list) || list.length === 0) return { kind: 'empty' };
  const hasM3u8 = list.some((it) => /\.m3u8/i.test(it?.vod_play_url || ''));
  if (!hasM3u8) return { kind: 'nom3u8' };
  const sample = cleanName(list[0]?.vod_name || '');
  return { kind: 'online', sample };
}

async function probe(api) {
  // 1) 搜「三体」
  const searchUrl = joinApi(
    api,
    `ac=videolist&wd=${encodeURIComponent(KEYWORD)}&pg=1`
  );
  const r = await request(searchUrl);

  if (r.status !== 200) {
    return {
      status: 'offline',
      latencyMs: r.ms,
      error: r.error || `HTTP ${r.status}`,
    };
  }

  const ev = evaluateSearch(r.text);
  if (ev.kind === 'online') {
    return { status: 'online', latencyMs: r.ms, sample: ev.sample };
  }
  if (ev.kind === 'nosearch') {
    // 2) 禁搜：确认接口是否还活着（取最新列表）
    const listUrl = joinApi(api, 'ac=detail&pg=1');
    const lr = await request(listUrl);
    if (lr.status === 200) {
      try {
        const d = JSON.parse(lr.text);
        if (Array.isArray(d?.list) && d.list.length > 0) {
          return {
            status: 'nosearch',
            latencyMs: lr.ms,
            sample: cleanName(d.list[0]?.vod_name || ''),
          };
        }
      } catch {
        /* fallthrough */
      }
    }
    return {
      status: 'offline',
      latencyMs: r.ms,
      error: '禁搜且列表接口不可用',
    };
  }

  return {
    status: 'offline',
    latencyMs: r.ms,
    error:
      ev.kind === 'invalid'
        ? `非 JSON：${ev.detail}`
        : ev.kind === 'nom3u8'
          ? '结果无 m3u8 播放链'
          : '搜索无结果',
  };
}

async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        results[i] = { _error: e?.message || String(e) };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

// ── 状态读写 ─────────────────────────────────────────────────────────
async function loadState() {
  const p = P('data/state.json');
  if (!existsSync(p)) return { keys: {}, failStreak: {}, lastOkAt: {}, subscribed: [] };
  try {
    const s = JSON.parse(await readFile(p, 'utf-8'));
    return {
      keys: s.keys || {},
      failStreak: s.failStreak || {},
      lastOkAt: s.lastOkAt || {},
      subscribed: Array.isArray(s.subscribed) ? s.subscribed : [],
    };
  } catch {
    return { keys: {}, failStreak: {}, lastOkAt: {}, subscribed: [] };
  }
}

// ── 主流程 ───────────────────────────────────────────────────────────
async function main() {
  const startedAt = new Date().toISOString();
  const state = await loadState();
  const candidates = await loadCandidates();
  log(`候选源合计（去重后）: ${candidates.length}`);

  // 分配稳定 key：优先上次映射 → 清单提示 key → host 推导
  const usedKeys = new Set();
  const normKeyOf = (api) => api.toLowerCase();
  for (const c of candidates) {
    const prev = state.keys[normKeyOf(c.api)];
    if (prev && !usedKeys.has(prev)) {
      c.key = prev;
    } else {
      let key = '';
      if (c.hintKey && !usedKeys.has(c.hintKey)) key = c.hintKey;
      if (!key) {
        const base = hostToKey(hostOf(c.api));
        key = base;
        let n = 2;
        while (usedKeys.has(key)) key = `${base}${n++}`;
      } else if (usedKeys.has(key)) {
        let n = 2;
        const base = key;
        while (usedKeys.has(key)) key = `${base}${n++}`;
      }
      c.key = key;
    }
    usedKeys.add(c.key);
  }
  const newKeys = {};
  for (const c of candidates) newKeys[normKeyOf(c.api)] = c.key;

  // 并发探测
  const probes = await mapPool(candidates, CONCURRENCY, async (c) => {
    const res = await probe(c.api);
    return res;
  });

  const nowIso = startedAt;
  const failStreak = {};
  const lastOkAt = {};
  const results = candidates.map((c, i) => {
    const pr = probes[i] || { status: 'offline', error: '探测异常' };
    const prevFail = state.failStreak[c.key] || 0;
    const ok = pr.status === 'online';
    const streak = ok ? 0 : prevFail + 1;
    failStreak[c.key] = streak;
    lastOkAt[c.key] = ok ? nowIso : state.lastOkAt[c.key] || null;
    return {
      key: c.key,
      name: c.name,
      api: c.api,
      detail: c.detail,
      from: [...c.from],
      status: pr.status,
      latencyMs: pr.latencyMs ?? null,
      error: pr.error || null,
      sample: pr.sample || null,
      failStreak: streak,
      lastOkAt: lastOkAt[c.key],
    };
  });

  // 状态排序：online 按延迟 → nosearch → offline
  const rank = { online: 0, nosearch: 1, offline: 2 };
  results.sort((a, b) => {
    if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
    if (a.status === 'online') return (a.latencyMs ?? 1e9) - (b.latencyMs ?? 1e9);
    return a.name.localeCompare(b.name, 'zh');
  });

  // 同一域名只保留一个（排序在前的优先，即在线更快的）
  {
    const seenHost = new Set();
    const deduped = [];
    for (const r of results) {
      const h = hostOf(r.api);
      if (seenHost.has(h)) continue;
      seenHost.add(h);
      deduped.push(r);
    }
    results.length = 0;
    results.push(...deduped);
  }

  // 订阅选择：已订阅的优先（有惩罚），再按延迟；只取 online
  const wasSubscribed = new Set(state.subscribed);
  const online = results.filter((r) => r.status === 'online');
  const picked = [...online]
    .sort((a, b) => {
      const sa = (a.latencyMs ?? 1e9) + (wasSubscribed.has(a.key) ? 0 : NEW_SOURCE_PENALTY_MS);
      const sb = (b.latencyMs ?? 1e9) + (wasSubscribed.has(b.key) ? 0 : NEW_SOURCE_PENALTY_MS);
      return sa - sb;
    })
    .slice(0, SUBSCRIBE_LIMIT);

  const counts = {
    total: results.length,
    online: results.filter((r) => r.status === 'online').length,
    nosearch: results.filter((r) => r.status === 'nosearch').length,
    offline: results.filter((r) => r.status === 'offline').length,
  };

  // 体育分类编号发现（只对收录进订阅的源做，编号会随源站调整变化）
  const sportsTypesMap = new Map();
  {
    let cursor = 0;
    const worker = async () => {
      while (cursor < picked.length) {
        const source = picked[cursor++];
        try {
          const types = await discoverSportsTypes(source.api, { request });
          sportsTypesMap.set(source.key, types);
          if (types.length) {
            log(
              `体育分类 ${source.key}: ${types
                .map((t) => `${t.name}=${t.id}`)
                .join(', ')}`
            );
          }
        } catch (e) {
          sportsTypesMap.set(source.key, []);
          log(`体育分类 ${source.key}: 探测失败 ${e?.message || e}`);
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, () => worker()));
  }

  // docs/sources.json（DGNG 订阅）
  const subscription = {
    version: 1,
    updatedAt: nowIso,
    stats: counts,
    sources: picked.map((r) => ({
      key: r.key,
      name: r.name,
      api: r.api,
      ...(r.detail ? { detail: r.detail } : {}),
      latencyMs: r.latencyMs,
      ...(sportsTypesMap.get(r.key)?.length
        ? { sportsTypes: sportsTypesMap.get(r.key) }
        : {}),
    })),
  };

  // docs/data/health.json（看板）
  const health = {
    updatedAt: nowIso,
    stats: counts,
    subscribed: picked.map((r) => r.key),
    sources: results.map((r) => ({
      key: r.key,
      name: r.name,
      api: r.api,
      detail: r.detail,
      status: r.status,
      latencyMs: r.latencyMs,
      error: r.error,
      sample: r.sample,
      failStreak: r.failStreak,
      lastOkAt: r.lastOkAt,
      from: r.from,
      subscribed: picked.some((p) => p.key === r.key),
    })),
  };

  const nextState = {
    updatedAt: nowIso,
    keys: newKeys,
    failStreak,
    lastOkAt,
    subscribed: picked.map((r) => r.key),
  };

  await mkdir(P('docs/data'), { recursive: true });
  await mkdir(P('data'), { recursive: true });
  await writeFile(P('docs/sources.json'), JSON.stringify(subscription, null, 2) + '\n');
  await writeFile(P('docs/data/health.json'), JSON.stringify(health, null, 2) + '\n');
  await writeFile(P('data/state.json'), JSON.stringify(nextState, null, 2) + '\n');

  log(
    `完成：候选 ${counts.total}，在线 ${counts.online}，禁搜 ${counts.nosearch}，离线 ${counts.offline}；订阅收录 ${picked.length}`
  );
  log(`订阅源: ${picked.map((p) => `${p.key}(${p.latencyMs}ms)`).join(', ')}`);
}

main().catch((e) => {
  console.error('[monitor] 失败:', e);
  process.exit(1);
});
