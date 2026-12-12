'use strict';

// Bilibili music source adapter for Rhine Music Database.
// Playback goes through a loopback proxy because the Bilibili CDN requires a
// Referer header that the host's media pipeline does not send.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

const PROVIDER = 'bilibili';
const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const MOBILE_UA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const API = 'https://api.bilibili.com';
const PASSPORT = 'https://passport.bilibili.com';
const PAGE_SIZE = 20;

const MIXIN_TABLE = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
    28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25,
    54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

const ERROR_MESSAGES = {
    '-101': 'B 站账号未登录或登录已过期',
    '-400': 'B 站接口拒绝了该请求',
    '-403': 'B 站拒绝访问该内容',
    '-404': '视频不存在或已失效',
    '-352': 'B 站风控校验未通过，请稍后重试',
    '-412': '请求过于频繁，已被 B 站拦截，请稍后重试',
    '-10403': '当前账号无权访问该内容（地区或会员限制）',
    62002: '该视频不可见或已失效',
    62003: '该视频不可见或已失效',
    62004: '该视频正在审核中',
    87007: '该视频为充电专属内容，暂不可播放',
    87008: '该视频为付费内容，暂不可播放',
    '-111': '登录凭据校验失败，请重新扫码登录',
    10003: '视频不存在或已被删除',
    11201: '已经收藏过了',
    11202: '已经取消收藏了',
    11203: '收藏夹已达上限，请清理后再试',
};

// 上游业务码 → 宿主可识别的结构化错误。429 会让宿主按 retryAfterMs 退避，避免继续触发风控。
const UPSTREAM_FAILURES = {
    '-101': { code: 401, errorKey: 'bilibili.auth-expired', authExpired: true },
    '-352': { code: 429, errorKey: 'bilibili.rate-limited', retryable: true, retryAfterMs: 120000 },
    '-412': { code: 429, errorKey: 'bilibili.rate-limited', retryable: true, retryAfterMs: 120000 },
    '-404': { code: 404, errorKey: 'bilibili.not-found' },
    '-111': { code: 403, errorKey: 'bilibili.csrf-invalid' },
    10003: { code: 404, errorKey: 'bilibili.not-found' },
    11201: { code: 400, errorKey: 'bilibili.fav-duplicate' },
    11202: { code: 400, errorKey: 'bilibili.fav-missing' },
    11203: { code: 403, errorKey: 'bilibili.fav-limit' },
    62002: { code: 404, errorKey: 'bilibili.not-found' },
    62003: { code: 404, errorKey: 'bilibili.not-found' },
    62004: { code: 404, errorKey: 'bilibili.not-found' },
    '-10403': { code: 403, errorKey: 'bilibili.forbidden' },
    87007: { code: 403, errorKey: 'bilibili.forbidden' },
    87008: { code: 403, errorKey: 'bilibili.forbidden' },
};

class BiliError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = 'BiliError';
        this.code = Number.isFinite(options.code) ? options.code : 400;
        this.errorKey = options.errorKey || 'bilibili.upstream';
        this.failureStage = 'provider';
        // 宿主按 failureReason 查 manifest.login.failureMessages，缺省会退化成笼统文案。
        this.failureReason = options.failureReason || this.errorKey;
        if (Number.isFinite(options.retryAfterMs)) this.retryAfterMs = options.retryAfterMs;
        if (options.authExpired) this.authExpired = true;
        if (options.retryable) this.retryable = true;
        // transient 只用于插件内部立即重试，不会传给宿主。
        if (options.transient) this.transient = true;
    }
}

/** 上游报文里的文案可能夹带链接或标识，只保留可展示的短摘要。 */
function upstreamSummary(json) {
    return String(json?.message || json?.msg || '')
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
}

function apiError(json) {
    const code = json && typeof json.code === 'number' ? json.code : 0;
    const upstream = upstreamSummary(json);
    const message =
        ERROR_MESSAGES[String(code)] || (upstream ? `B 站接口错误：${upstream}` : `B 站接口错误（${code}）`);
    return new BiliError(message, UPSTREAM_FAILURES[String(code)] || { code: 400 });
}

/** 兜底成结构化错误：绝不把 URL、Cookie 或堆栈透给宿主。 */
function toProviderError(error, fallback = 'B 站插件内部错误') {
    if (error instanceof BiliError) return error;
    const raw = typeof error?.message === 'string' ? error.message : '';
    const safe = raw && !/https?:\/\//i.test(raw) && raw.length <= 200 ? raw : fallback;
    return new BiliError(safe, { code: 500, errorKey: 'bilibili.internal' });
}

/** 只有确定需要用户处理（重新登录、稍后重试）的失败才值得打断界面。 */
function shouldSurface(error) {
    return Boolean(error?.authExpired || error?.retryable);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let rateQueue = Promise.resolve();
let lastRequestAt = 0;
function limited(task) {
    const run = rateQueue.then(async () => {
        const wait = 300 - (Date.now() - lastRequestAt);
        if (wait > 0) await sleep(wait);
        lastRequestAt = Date.now();
        return task();
    });
    rateQueue = run.catch(() => {});
    return run;
}

function cookieHeader(host) {
    let cookies = {};
    try {
        cookies = host.cookies() || {};
    } catch {
        cookies = {};
    }
    const pairs = [];
    for (const [name, value] of Object.entries(cookies)) {
        if (typeof value === 'string' && value) pairs.push(`${name}=${value}`);
    }
    return pairs.join('; ');
}

function captureCookies(host, response) {
    try {
        const lines = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
        if (lines.length) host.acceptCookies(JSON.stringify(lines));
    } catch {
        // Cookie capture is best effort.
    }
}

async function requestOnce(
    url,
    {
        host,
        acceptCodes,
        userAgent,
        referer,
        cookie,
        capture,
        method = 'GET',
        body = '',
        contentType = '',
    },
) {
    let response;
    try {
        response = await fetch(url, {
            method,
            headers: {
                'User-Agent': userAgent,
                Referer: referer,
                Cookie: cookie || cookieHeader(host),
                Accept: 'application/json, text/plain, */*',
                'Accept-Language': 'zh-CN,zh;q=0.9',
                ...(contentType ? { 'Content-Type': contentType, Origin: 'https://www.bilibili.com' } : {}),
            },
            ...(method === 'GET' ? {} : { body }),
            signal: AbortSignal.timeout(15000),
        });
    } catch (error) {
        const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
        throw new BiliError(timeout ? '连接 B 站接口超时，请检查网络后重试' : '无法连接 B 站接口，请检查网络后重试', {
            code: timeout ? 504 : 503,
            errorKey: timeout ? 'bilibili.timeout' : 'bilibili.network',
            retryable: true,
            transient: true,
        });
    }
    if (capture) captureCookies(host, response);
    if (response.status === 412) {
        throw new BiliError(ERROR_MESSAGES['-412'], {
            code: 429,
            errorKey: 'bilibili.rate-limited',
            retryable: true,
            retryAfterMs: 120000,
        });
    }
    if (response.status === 403) {
        throw new BiliError(ERROR_MESSAGES['-403'], { code: 403, errorKey: 'bilibili.forbidden' });
    }
    if (response.status >= 500) {
        throw new BiliError('B 站接口暂时不可用，请稍后重试', {
            code: 503,
            errorKey: 'bilibili.upstream-unavailable',
            retryable: true,
            transient: true,
        });
    }
    const text = await response.text();
    let json;
    try {
        json = JSON.parse(text);
    } catch {
        throw new BiliError('B 站接口返回异常（可能触发风控），请稍后重试', {
            code: 502,
            errorKey: 'bilibili.invalid-response',
            retryable: true,
            transient: true,
        });
    }
    if (json && typeof json.code === 'number' && json.code !== 0 && !acceptCodes.includes(json.code)) {
        throw apiError(json);
    }
    return json;
}

/** 只对瞬时网络/解析失败立即重试；风控与鉴权失败交给宿主退避，避免加重封禁。 */
async function requestJson(
    url,
    { host, acceptCodes = [0], userAgent = UA, referer = REFERER, cookie = '', capture = true, retries = 1 } = {},
) {
    return limited(async () => {
        let lastError = null;
        for (let attempt = 0; attempt <= retries; attempt += 1) {
            if (attempt) await sleep(800 * attempt);
            try {
                return await requestOnce(url, { host, acceptCodes, userAgent, referer, cookie, capture });
            } catch (error) {
                lastError = toProviderError(error);
                if (!lastError.transient || attempt === retries) throw lastError;
            }
        }
        throw lastError;
    });
}

/** 写接口需要 csrf token；没有直接返回未登录，避免发出必然失败的请求。 */
function requireCsrf(host) {
    let csrf = '';
    try {
        csrf = String(host.cookies()?.bili_jct || '');
    } catch {
        csrf = '';
    }
    if (!csrf) {
        throw new BiliError('请先扫码登录 B 站后再收藏或编辑收藏夹', {
            code: 401,
            errorKey: 'bilibili.auth-required',
        });
    }
    return csrf;
}

/** 收藏类写接口：表单 POST，不自动重试，避免重复写入。 */
async function postForm(host, endpoint, params = {}, acceptCodes = [0]) {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') form.set(key, String(value));
    }
    form.set('csrf', requireCsrf(host));
    const cookie = await requestCookie(host);
    return limited(() =>
        requestOnce(`${API}${endpoint}`, {
            host,
            acceptCodes,
            cookie,
            referer: 'https://www.bilibili.com/',
            method: 'POST',
            body: form.toString(),
            contentType: 'application/x-www-form-urlencoded',
        }),
    );
}

let wbi = { key: '', at: 0 };
let navCache = { at: 0, data: null };

async function navInfo(host) {
    if (navCache.data && Date.now() - navCache.at < 60 * 1000) return navCache.data;
    const json = await requestJson(`${API}/x/web-interface/nav`, {
        host,
        acceptCodes: [0, -101],
        cookie: await requestCookie(host),
    });
    navCache = { at: Date.now(), data: json };
    return json;
}

function mixinKey(raw) {
    let result = '';
    for (const index of MIXIN_TABLE) result += raw[index] || '';
    return result.slice(0, 32);
}

function md5(text) {
    return crypto.createHash('md5').update(text).digest('hex');
}

async function ensureWbi(host) {
    if (wbi.key && Date.now() - wbi.at < 10 * 60 * 1000) return wbi.key;
    const json = await navInfo(host);
    const img = json?.data?.wbi_img?.img_url || '';
    const sub = json?.data?.wbi_img?.sub_url || '';
    if (!img || !sub) throw new BiliError('无法取得 B 站请求签名密钥，请稍后重试', { code: 502, errorKey: 'bilibili.wbi-unavailable' });
    const basename = (url) => url.split('/').pop().split('.')[0];
    wbi = { key: mixinKey(basename(img) + basename(sub)), at: Date.now() };
    return wbi.key;
}

function signedQuery(params) {
    const all = { ...params, wts: Math.floor(Date.now() / 1000) };
    const query = Object.keys(all)
        .sort()
        .map(
            (key) =>
                `${encodeURIComponent(key)}=${encodeURIComponent(
                    String(all[key]).replace(/[!'()*]/g, ''),
                )}`,
        )
        .join('&');
    return `${query}&w_rid=${md5(query + wbi.key)}`;
}

function plainQuery(params) {
    return Object.keys(params)
        .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]))}`)
        .join('&');
}

async function api(host, endpoint, params = {}, { wbi: useWbi = true, acceptCodes = [0], retries = 1, cookie = '' } = {}) {
    const attempt = async () => {
        let query;
        if (useWbi) {
            await ensureWbi(host);
            query = signedQuery(params);
        } else {
            query = plainQuery(params);
        }
        return requestJson(`${API}${endpoint}${query ? '?' + query : ''}`, {
            host,
            acceptCodes,
            retries,
            cookie: cookie || (await requestCookie(host)),
        });
    };
    try {
        return await attempt();
    } catch (error) {
        // 签名密钥过期时 B 站会返回非 JSON 页面；刷新一次密钥再试。
        if (useWbi && error?.errorKey === 'bilibili.invalid-response') {
            wbi = { key: '', at: 0 };
            navCache = { at: 0, data: null };
            return attempt();
        }
        throw error;
    }
}

function clean(text) {
    return String(text ?? '')
        .replace(/<[^>]*>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .trim();
}

function normalizeUrl(url) {
    const value = String(url || '');
    if (!value) return '';
    if (value.startsWith('//')) return `https:${value}`;
    if (value.startsWith('http://')) return `https://${value.slice(7)}`;
    return value;
}

function parseDuration(value) {
    if (typeof value === 'number') return Math.max(0, Math.round(value * 1000));
    const parts = String(value || '')
        .split(':')
        .map((part) => Number(part));
    if (!parts.length || parts.some((part) => !Number.isFinite(part))) return 0;
    let seconds = 0;
    for (const part of parts) seconds = seconds * 60 + part;
    return Math.max(0, Math.round(seconds * 1000));
}

function dateFrom(timestamp) {
    if (!timestamp) return '';
    const date = new Date(Number(timestamp) * 1000);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function trackFromSearch(item) {
    const aid = item?.aid;
    const bvid = item?.bvid;
    const title = clean(item?.title);
    if (!aid || !bvid || !title) return null;
    const artistName = clean(item?.author || item?.uname || '');
    const artistID = String(item?.mid || item?.uid || '');
    return {
        provider: PROVIDER,
        kind: 'song',
        id: String(aid),
        key: `${PROVIDER}:song:${aid}`,
        title,
        artist: artistName,
        artists: artistName ? [{ id: artistID, name: artistName }] : [],
        creatorID: artistID,
        album: '',
        cover: normalizeUrl(item?.pic || item?.cover),
        description: clean(item?.description || item?.desc).slice(0, 2000),
        date: dateFrom(item?.pubdate),
        duration: parseDuration(item?.duration),
        mediaId: bvid,
        songID: Number(aid),
        extensions: {
            bvid,
            aid: Number(aid),
            views: Number(item?.play ?? item?.stat?.view ?? 0),
            danmaku: Number(item?.video_review ?? item?.danmaku ?? item?.stat?.danmaku ?? 0),
        },
    };
}

function trackFromRanking(item) {
    const aid = item?.aid;
    const bvid = item?.bvid;
    const title = clean(item?.title);
    if (!aid || !bvid || !title) return null;
    const owner = item?.owner || {};
    const artistName = clean(owner.name || '');
    const artistID = String(owner.mid || '');
    return {
        provider: PROVIDER,
        kind: 'song',
        id: String(aid),
        key: `${PROVIDER}:song:${aid}`,
        title,
        artist: artistName,
        artists: artistName ? [{ id: artistID, name: artistName }] : [],
        creatorID: artistID,
        album: '',
        cover: normalizeUrl(item?.pic),
        description: clean(item?.desc).slice(0, 2000),
        date: dateFrom(item?.pubdate),
        duration: parseDuration(Number(item?.duration || 0)),
        mediaId: bvid,
        songID: Number(aid),
        extensions: {
            bvid,
            aid: Number(aid),
            views: Number(item?.stat?.view ?? 0),
            danmaku: Number(item?.stat?.danmaku ?? 0),
        },
    };
}

function trackFromView(data) {
    const aid = data?.aid;
    const bvid = data?.bvid;
    if (!aid || !bvid) throw new BiliError('视频信息不完整', { code: 502, errorKey: 'bilibili.invalid-response' });
    const owner = data?.owner || {};
    const artistName = clean(owner.name || '');
    const artistID = String(owner.mid || '');
    return {
        provider: PROVIDER,
        kind: 'song',
        id: String(aid),
        key: `${PROVIDER}:song:${aid}`,
        title: clean(data?.title) || `视频 ${bvid}`,
        artist: artistName,
        artists: artistName ? [{ id: artistID, name: artistName }] : [],
        creatorID: artistID,
        album: '',
        cover: normalizeUrl(data?.pic),
        description: clean(data?.desc).slice(0, 2000),
        date: dateFrom(data?.pubdate),
        duration: parseDuration(Number(data?.duration || 0)),
        mediaId: bvid,
        songID: Number(aid),
        extensions: {
            bvid,
            aid: Number(aid),
            cid: data?.pages?.[0]?.cid || 0,
            pages: (data?.pages || []).length,
            views: Number(data?.stat?.view || 0),
            danmaku: Number(data?.stat?.danmaku || 0),
        },
    };
}

const artistMetaCache = new Map();

function rememberArtist(meta) {
    if (!meta?.id) return meta;
    artistMetaCache.set(String(meta.id), {
        id: String(meta.id),
        name: clean(meta.name || meta.title || meta.artist || ''),
        cover: normalizeUrl(meta.cover),
        description: clean(meta.description || ''),
        at: Date.now(),
    });
    return meta;
}

function artistFromUser(user) {
    const id = String(user?.mid || '');
    const name = clean(user?.uname);
    if (!id || !name) return null;
    rememberArtist({ id, name, cover: user?.upic, description: user?.usign });
    return {
        provider: PROVIDER,
        kind: 'artist',
        id,
        key: `${PROVIDER}:artist:${id}`,
        title: name,
        artist: name,
        artists: [{ id, name }],
        creatorID: id,
        cover: normalizeUrl(user?.upic),
        description: clean(user?.usign).slice(0, 500),
        trackCount: Number(user?.videos || 0),
    };
}

function emptyPage(offset = 0, notice = '') {
    return { items: [], rawCount: 0, total: 0, more: false, ...(notice ? { notice } : {}) };
}

// 宿主按 rawCount 推进 offset，而上游按页取数；两者不一定对齐（过滤、上游返回不足一页）。
// 记录“下一个 offset 对应上游第几页”，避免重复页或跳页。
const pageCursors = new Map();

function resolveCursor(key, offset, size) {
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const saved = pageCursors.get(key);
    if (saved && saved.offset === start) return { start, page: saved.page };
    return { start, page: Math.floor(start / size) + 1 };
}

function advanceCursor(key, start, page, rawCount, more) {
    if (more && rawCount > 0) {
        if (pageCursors.size > 200) pageCursors.clear();
        pageCursors.set(key, { offset: start + rawCount, page: page + 1 });
    } else {
        pageCursors.delete(key);
    }
}

/** 上游还有内容才允许继续翻页；空页必须终止，否则宿主会空转。 */
function hasMore(rawCount, consumed, total, pageSize) {
    if (rawCount <= 0) return false;
    if (total > 0) return consumed < total;
    return rawCount >= pageSize;
}

// 音乐内容优先：音乐分区、无损/纯享/合集等关键词加权；教程、录屏、直播回放等降权。
const AUTHOR_MUSIC_HINTS = [/音乐/i, /电台/i, /唱片/i, /歌单/i, /records?/i, /music/i, /歌曲?/i, /乐台/i];
const LOSSLESS_HINTS = [/无损/i, /hi[-_\s]?res/i, /hifi/i, /高音质/i, /flac/i, /dsd/i, /母带/i, /黑胶/i, /全景声/i, /dolby/i];
const STREAM_HINTS = [/纯享/i, /完整版/i, /合集/i, /歌单/i, /循环/i, /动态歌词/i, /歌词版/i, /伴奏/i, /纯音乐/i, /全曲/i, /小时/i];
const DEMOTED_HINTS = [
    /教程/i, /教学/i, /课程/i, /课堂/i, /网课/i, /解析/i, /讲解/i, /测评/i, /解说/i,
    /reaction/i, /直播回放/i, /录屏/i, /采访/i, /闲聊/i, /vlog/i, /钢琴课/i, /吉他课/i,
];

function hintHits(text, hints) {
    let hits = 0;
    for (const hint of hints) if (hint.test(text)) hits += 1;
    return hits;
}

function musicVideoScore(item) {
    const title = clean(item?.title);
    const tag = String(item?.tag || '');
    const description = clean(item?.description || item?.desc);
    const author = String(item?.author || item?.uname || '');
    const typename = String(item?.typename || '');
    let score = 0;
    if (typename.includes('音乐')) score += 60;
    score += Math.min(90, hintHits(`${title} ${tag}`, LOSSLESS_HINTS) * 45);
    score += Math.min(60, hintHits(description, LOSSLESS_HINTS) * 10);
    score += Math.min(75, hintHits(`${title} ${tag}`, STREAM_HINTS) * 25);
    score += Math.min(60, hintHits(author, AUTHOR_MUSIC_HINTS) * 60);
    score -= Math.min(360, hintHits(`${title} ${tag}`, DEMOTED_HINTS) * 180);
    score -= Math.min(120, hintHits(description, DEMOTED_HINTS) * 60);
    score -= Math.min(120, hintHits(author, DEMOTED_HINTS) * 120);
    if (/直播|录屏/.test(tag)) score -= 80;
    const seconds = parseDuration(item?.duration) / 1000;
    if (seconds >= 1800) score += 25;
    else if (seconds >= 600) score += 10;
    score += Math.min(20, Math.log10(Number(item?.play || 0) + 1) * 4);
    return score;
}

function musicUserScore(user) {
    const name = clean(user?.uname);
    const sign = clean(user?.usign);
    let score = 0;
    score += Math.min(80, hintHits(name, AUTHOR_MUSIC_HINTS) * 80);
    score += Math.min(50, hintHits(sign, AUTHOR_MUSIC_HINTS) * 50);
    score -= Math.min(200, hintHits(`${name} ${sign}`, DEMOTED_HINTS) * 100);
    score += Math.min(15, Math.log10(Number(user?.videos || 0) + 1) * 5);
    return score;
}

function rankByScore(items, scorer) {
    return items
        .map((item, index) => ({ item, index, score: scorer(item) }))
        .sort((left, right) => right.score - left.score || left.index - right.index)
        .map((entry) => entry.item);
}

async function search(host, text, kind, offset = 0) {
    const keyword = String(text || '').trim().slice(0, 80);
    if (!keyword) return emptyPage(offset, '请输入搜索关键词');

    if (kind === 'album' || kind === 'playlist') {
        return emptyPage(
            offset,
            kind === 'album'
                ? 'B 站音乐以视频形式提供，请搜索歌曲（视频）或 UP 主'
                : 'B 站歌单无法直接检索，请搜索视频或使用收藏夹',
        );
    }

    const key = `search:${kind === 'artist' ? 'artist' : 'song'}:${keyword}`;
    const { start, page } = resolveCursor(key, offset, PAGE_SIZE);

    if (kind === 'artist') {
        const json = await api(host, '/x/web-interface/wbi/search/type', {
            search_type: 'bili_user',
            keyword,
            page,
            page_size: PAGE_SIZE,
        });
        const raw = Array.isArray(json?.data?.result) ? json.data.result : [];
        const items = rankByScore(raw, musicUserScore).map(artistFromUser).filter(Boolean);
        const total = Math.max(0, Number(json?.data?.numResults || 0));
        const more = hasMore(raw.length, start + raw.length, total, PAGE_SIZE);
        advanceCursor(key, start, page, raw.length, more);
        return {
            items,
            rawCount: raw.length,
            total,
            more,
            ...(items.length ? {} : { notice: '没有找到相关 UP 主' }),
        };
    }

    const params = {
        search_type: 'video',
        keyword,
        page,
        page_size: PAGE_SIZE,
        order: 'totalrank',
    };
    // 默认限定 B 站音乐分区，排除日常、游戏等无关分区；结果过少时退回全站检索。
    let json = await api(host, '/x/web-interface/wbi/search/type', { ...params, tids: 3 });
    let raw = Array.isArray(json?.data?.result) ? json.data.result : [];
    if (!raw.length) {
        json = await api(host, '/x/web-interface/wbi/search/type', params);
        raw = Array.isArray(json?.data?.result) ? json.data.result : [];
    }
    const items = rankByScore(raw, musicVideoScore).map(trackFromSearch).filter(Boolean);
    const total = Math.max(0, Number(json?.data?.numResults || 0));
    const more = hasMore(raw.length, start + raw.length, total, PAGE_SIZE);
    advanceCursor(key, start, page, raw.length, more);
    return {
        items,
        rawCount: raw.length,
        total,
        more,
        ...(items.length ? {} : { notice: '没有找到相关视频，试试其他关键词' }),
    };
}

const viewCache = new Map();

async function videoInfo(host, id) {
    const key = String(id || '').trim();
    if (!key) throw new BiliError('请先选择一首歌曲', { code: 400, errorKey: 'bilibili.invalid-request' });
    const hit = viewCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;
    const numeric = /^\d+$/.test(key);
    const json = await api(host, '/x/web-interface/view', numeric ? { aid: key } : { bvid: key }, { wbi: false });
    const data = json?.data;
    if (!data || !data.bvid) throw new BiliError('视频不存在或已失效', { code: 404, errorKey: 'bilibili.not-found' });
    const entry = { at: Date.now(), data };
    viewCache.set(key, entry);
    viewCache.set(data.bvid, entry);
    viewCache.set(String(data.aid), entry);
    return data;
}

const favTrackCache = new Map();
const MAX_FAV_TRACKS = 300;

async function songs(host, ids) {
    const list = Array.isArray(ids) ? ids.map((id) => String(id || '')).filter(Boolean).slice(0, 100) : [];
    if (!list.length) return [];
    const tracks = [];
    const failures = [];
    let fetched = 0;
    for (const id of list) {
        const cached = favTrackCache.get(id);
        if (cached) {
            tracks.push(cached.track);
            continue;
        }
        if (fetched >= 20) continue;
        try {
            tracks.push(trackFromView(await videoInfo(host, id)));
            fetched += 1;
        } catch (error) {
            failures.push(toProviderError(error));
        }
    }
    // 全部失败且原因是登录/风控/网络时才上报；单个视频失效只跳过，不影响整批。
    if (!tracks.length) {
        const fatal = failures.find((error) => shouldSurface(error));
        if (fatal) throw fatal;
    }
    return tracks;
}

function musicFolderRank(title) {
    let score = 0;
    if (/音乐|歌单|热歌|无损|Hi-?Res/i.test(title)) score += 2;
    if (/收藏|歌/i.test(title)) score += 1;
    return score;
}

function playlistFromFolder(folder, uid) {
    const id = String(folder?.id ?? folder?.media_id ?? folder?.fid ?? '');
    if (!/^\d+$/.test(id)) return null;
    const title = clean(folder?.title) || '收藏夹';
    const mid = String(folder?.mid ?? uid ?? '');
    return {
        provider: PROVIDER,
        kind: 'playlist',
        id,
        key: `${PROVIDER}:playlist:${id}`,
        title,
        artist: 'B 站收藏夹',
        artists: [],
        creatorID: mid,
        cover: normalizeUrl(folder?.cover),
        trackCount: Number(folder?.media_count || 0),
        owned: true,
    };
}

function trackFromFav(media) {
    const aid = media?.id ?? media?.media_id;
    const bvid = media?.bv_id || media?.bvid;
    const title = clean(media?.title);
    if (!aid || !bvid || !title) return null;
    const type = Number(media?.type);
    if (Number.isFinite(type) && type !== 2) return null;
    const upper = media?.upper || {};
    const artistName = clean(upper.name || '');
    const artistID = String(upper.mid || '');
    return {
        provider: PROVIDER,
        kind: 'song',
        id: String(aid),
        key: `${PROVIDER}:song:${aid}`,
        title,
        artist: artistName,
        artists: artistName ? [{ id: artistID, name: artistName }] : [],
        creatorID: artistID,
        album: '',
        cover: normalizeUrl(media?.cover),
        description: clean(media?.intro).slice(0, 2000),
        date: dateFrom(media?.pubtime || media?.ctime),
        duration: parseDuration(Number(media?.duration || 0)),
        mediaId: bvid,
        songID: Number(aid),
        extensions: {
            bvid,
            aid: Number(aid),
            views: Number(media?.cnt_info?.play || 0),
            danmaku: Number(media?.cnt_info?.danmaku || 0),
        },
    };
}

/** 我的收藏夹：读取 B 站当前账号创建的全部收藏夹。 */
async function userPlaylists(host, uid) {
    let mid = String(uid || '').trim();
    if (!mid) {
        const nav = await navInfo(host);
        mid = String(nav?.data?.mid || '');
    }
    if (!mid) return emptyPage(0, '请先扫码登录 B 站后查看收藏夹');
    let folders = [];
    let incomplete = false;
    const all = await zoneRequest(host, '/x/v3/fav/folder/created/list-all', { up_mid: mid });
    folders = Array.isArray(all?.data?.list) ? all.data.list : [];
    if (!folders.length) {
        const paged = await zoneRequest(host, '/x/v3/fav/folder/created/list', {
            up_mid: mid,
            pn: 1,
            ps: 50,
        });
        folders = Array.isArray(paged?.data?.list) ? paged.data.list : [];
        incomplete = Boolean(paged?.data?.has_more);
    }
    const items = folders
        .map((folder) => playlistFromFolder(folder, mid))
        .filter(Boolean)
        .sort((left, right) => musicFolderRank(right.title) - musicFolderRank(left.title));
    const notice = incomplete
        ? '收藏夹较多，仅显示前 50 个'
        : items.length
          ? ''
          : '没有读取到收藏夹；若 B 站登录已过期，请重新扫码登录';
    return {
        items,
        rawCount: folders.length,
        total: folders.length,
        more: false,
        ...(incomplete ? { incomplete: true } : {}),
        ...(notice ? { notice } : {}),
    };
}

/** 打开收藏夹：读取全部视频（最多 300 条），供目录分页直接复用。 */
async function favoriteDetail(host, ref) {
    const folderId = String(ref?.id || '').trim();
    if (!/^\d+$/.test(folderId)) throw new BiliError('收藏夹 ID 无效', { code: 400, errorKey: 'bilibili.invalid-request' });
    let info = null;
    const tracks = [];
    const seen = new Set();
    let page = 1;
    let hasMore = true;
    while (page <= 15 && hasMore && tracks.length < MAX_FAV_TRACKS) {
        const json = await zoneRequest(host, '/x/v3/fav/resource/list', {
            media_id: folderId,
            pn: page,
            ps: PAGE_SIZE,
            platform: 'web',
            keyword: '',
            order: 'mtime',
            type: 0,
            tid: 0,
        });
        const data = json?.data;
        if (!data) break;
        if (!info) info = data.info || null;
        const medias = data.medias || [];
        for (const media of medias) {
            const track = trackFromFav(media);
            if (track && !seen.has(track.id)) {
                seen.add(track.id);
                tracks.push(track);
                favTrackCache.set(track.id, { at: Date.now(), track });
            }
        }
        hasMore = !!data.has_more && medias.length > 0;
        page += 1;
    }
    if (!tracks.length && !info) {
        throw new BiliError('收藏夹读取失败，请确认 B 站登录有效后重试', { code: 401, errorKey: 'bilibili.auth-expired', authExpired: true });
    }
    const entity = playlistFromFolder(
        {
            id: folderId,
            mid: info?.mid ?? ref?.creatorID,
            title: info?.title || ref?.title,
            cover: info?.cover || ref?.cover,
            media_count: info?.media_count ?? tracks.length,
        },
        String(ref?.creatorID || ''),
    );
    if (!entity) throw new BiliError('收藏夹信息无效', { code: 502, errorKey: 'bilibili.invalid-response' });
    if (!entity.cover && tracks[0]?.cover) entity.cover = tracks[0].cover;
    entity.trackCount = Number(info?.media_count ?? tracks.length);
    return [entity, tracks, tracks.map((track) => track.id)];
}

/** 当前登录账号的 mid；未登录时返回空串。 */
async function currentMid(host) {
    const nav = await navInfo(host);
    return String(nav?.data?.mid || '');
}

const favFolderCache = new Map();
const likedStateCache = new Map();

/** 默认收藏夹：attr 最低位为 1；兼容标题与最早创建的收藏夹。 */
function pickDefaultFolder(folders) {
    const list = Array.isArray(folders) ? folders : [];
    return (
        list.find((folder) => Number(folder?.attr || 0) & 1) ||
        list.find((folder) => /默认收藏/.test(String(folder?.title || ''))) ||
        list.slice().sort((left, right) => Number(left?.id || 0) - Number(right?.id || 0))[0] ||
        null
    );
}

async function favoriteFolders(host, mid, { fresh = false, rid = '' } = {}) {
    if (!rid && !fresh) {
        const hit = favFolderCache.get(mid);
        if (hit && Date.now() - hit.at < 30 * 1000) return hit.list;
    }
    const params = { up_mid: mid };
    if (rid) {
        params.type = 2;
        params.rid = rid;
    }
    const json = await zoneRequest(host, '/x/v3/fav/folder/created/list-all', params);
    const list = Array.isArray(json?.data?.list) ? json.data.list : [];
    if (!rid && list.length) favFolderCache.set(mid, { at: Date.now(), list });
    return list;
}

/** 歌曲收藏状态：任一收藏夹包含即视为已收藏。 */
async function likedState(host, ids) {
    const list = (Array.isArray(ids) ? ids : []).map((id) => String(id ?? '').trim()).filter(Boolean);
    const result = {};
    if (!list.length) return result;
    const mid = await currentMid(host);
    if (!mid) return result;
    for (const id of list.slice(0, 20)) {
        if (!/^\d+$/.test(id)) {
            result[id] = 'unknown';
            continue;
        }
        const cacheKey = `${mid}:${id}`;
        const hit = likedStateCache.get(cacheKey);
        if (hit && Date.now() - hit.at < 60 * 1000) {
            result[id] = hit.state;
            continue;
        }
        try {
            const folders = await favoriteFolders(host, mid, { rid: id });
            const state = folders.some((folder) => Number(folder?.fav_state) === 1)
                ? 'subscribed'
                : 'not-subscribed';
            likedStateCache.set(cacheKey, { at: Date.now(), state });
            result[id] = state;
        } catch (error) {
            const failure = toProviderError(error);
            if (shouldSurface(failure)) throw failure;
            result[id] = 'unknown';
        }
    }
    return result;
}

/** “我喜欢的音乐”= 默认收藏夹内容，按收藏时间倒序。 */
async function likedSongs(host, offset = 0) {
    const start = Math.max(0, Number(offset) || 0);
    const mid = await currentMid(host);
    if (!mid) return emptyPage(start, '请先扫码登录 B 站后查看“我喜欢的音乐”');
    const folders = await favoriteFolders(host, mid);
    const folder = pickDefaultFolder(folders);
    if (!folder) return emptyPage(start, '还没有收藏夹，收藏歌曲后会自动创建');
    const pageNo = Math.floor(start / PAGE_SIZE) + 1;
    const json = await zoneRequest(host, '/x/v3/fav/resource/list', {
        media_id: String(folder.id),
        pn: pageNo,
        ps: PAGE_SIZE,
        platform: 'web',
        keyword: '',
        order: 'mtime',
        type: 0,
        tid: 0,
    });
    const data = json?.data || {};
    const medias = Array.isArray(data.medias) ? data.medias : [];
    const items = medias.map(trackFromFav).filter(Boolean);
    const total = Number(data.info?.media_count ?? folder.media_count ?? 0);
    return {
        items,
        rawCount: medias.length,
        total,
        more: Boolean(data.has_more) && medias.length > 0,
        ...(items.length ? {} : { notice: '默认收藏夹还没有歌曲' }),
    };
}

let guestCookies = { value: '', at: 0 };

async function guestBuvidCookie() {
    if (guestCookies.value && Date.now() - guestCookies.at < 30 * 60 * 1000) return guestCookies.value;
    const json = await requestJson(`${API}/x/frontend/finger/spi`, { host: null, capture: false });
    const data = json?.data || {};
    if (!data.b_3 || !data.b_4) {
        throw new BiliError('无法取得 B 站设备标识', { code: 502, errorKey: 'bilibili.invalid-response', retryable: true });
    }
    guestCookies = {
        value: `buvid3=${data.b_3}; buvid4=${data.b_4}; b_nut=${Math.floor(Date.now() / 1000)}`,
        at: Date.now(),
    };
    return guestCookies.value;
}

/** 未登录时也要带上设备标识，否则多数接口会直接触发风控。 */
async function requestCookie(host) {
    let guest = '';
    try {
        guest = await guestBuvidCookie();
    } catch {
        guest = '';
    }
    return [cookieHeader(host), guest].filter(Boolean).join('; ');
}

let lastSpaceAt = 0;

async function spaceVideoPage(host, mid, pageNo) {
    const wait = 1200 - (Date.now() - lastSpaceAt);
    if (wait > 0) await sleep(wait);
    lastSpaceAt = Date.now();
    const attempt = async () => {
        await ensureWbi(host);
        const query = signedQuery({
            mid,
            pn: pageNo,
            ps: PAGE_SIZE,
            order: 'pubdate',
            keyword: '',
            tid: 0,
            platform: 'h5',
            web_location: 1280305,
            gaia_source: 'm_station',
        });
        const guest = await guestBuvidCookie();
        const cookie = [cookieHeader(host), guest].filter(Boolean).join('; ');
        const json = await requestJson(`${API}/x/space/wbi/arc/search?${query}`, {
            host,
            userAgent: MOBILE_UA,
            referer: `https://space.bilibili.com/${mid}`,
            cookie,
            capture: false,
        });
        return {
            vlist: json?.data?.list?.vlist || [],
            count: Number(json?.data?.page?.count || 0),
        };
    };
    let lastError = null;
    for (const delay of [0, 3000, 7000]) {
        if (delay) await sleep(delay);
        try {
            return await attempt();
        } catch (error) {
            const failure = toProviderError(error);
            lastError = failure;
            if (!failure.retryable && !failure.transient) throw failure;
            wbi = { key: '', at: 0 };
            lastSpaceAt = Date.now();
        }
    }
    throw lastError || new BiliError('B 站空间接口暂时不可用，请稍后重试', { code: 503, errorKey: 'bilibili.upstream-unavailable', retryable: true });
}

function trackFromSpace(item, ref) {
    const aid = item?.aid;
    const bvid = item?.bvid;
    const title = clean(item?.title);
    if (!aid || !bvid || !title) return null;
    const artistName = clean(item?.author || ref?.title || ref?.artist || '');
    const artistID = String(item?.mid || ref?.id || '');
    return {
        provider: PROVIDER,
        kind: 'song',
        id: String(aid),
        key: `${PROVIDER}:song:${aid}`,
        title,
        artist: artistName,
        artists: artistName ? [{ id: artistID, name: artistName }] : [],
        creatorID: artistID,
        album: '',
        cover: normalizeUrl(item?.pic),
        description: clean(item?.description).slice(0, 2000),
        date: dateFrom(item?.pubdate || item?.created),
        duration: parseDuration(item?.length || Number(item?.duration || 0)),
        mediaId: bvid,
        songID: Number(aid),
        extensions: {
            bvid,
            aid: Number(aid),
            views: Number(item?.play || item?.stat?.view || 0),
            danmaku: Number(item?.video_review || item?.stat?.danmaku || 0),
        },
    };
}

function trackFromArchive(item, ref) {
    const aid = item?.aid;
    const bvid = item?.bvid;
    const title = clean(item?.title);
    if (!aid || !bvid || !title) return null;
    const artistName = clean(ref?.title || ref?.artist || '');
    const artistID = String(ref?.id || '');
    return {
        provider: PROVIDER,
        kind: 'song',
        id: String(aid),
        key: `${PROVIDER}:song:${aid}`,
        title,
        artist: artistName,
        artists: artistName ? [{ id: artistID, name: artistName }] : [],
        creatorID: artistID,
        album: '',
        cover: normalizeUrl(item?.pic),
        date: dateFrom(item?.pubdate || item?.ctime),
        duration: parseDuration(Number(item?.duration || 0)),
        mediaId: bvid,
        songID: Number(aid),
        extensions: {
            bvid,
            aid: Number(aid),
            views: Number(item?.stat?.view || 0),
            danmaku: Number(item?.stat?.danmaku || 0),
        },
    };
}

// 空间接口被风控时，退回合集内容，再退回按 UP 主名搜索并校验 mid。
async function spaceFallback(host, mid, name) {
    try {
        const json = await api(
            host,
            '/x/polymer/web-space/seasons_series_list',
            { mid, page_num: 1, page_size: 20 },
            { wbi: false },
        );
        const lists = json?.data?.items_lists || {};
        const seen = new Set();
        const archives = [];
        for (const group of [...(lists.seasons_list || []), ...(lists.series_list || [])]) {
            for (const archive of group?.archives || []) {
                if (!archive?.bvid || seen.has(archive.bvid)) continue;
                seen.add(archive.bvid);
                archives.push(archive);
            }
        }
        const items = archives.map((archive) => trackFromArchive(archive, { id: mid, title: name })).filter(Boolean);
        if (items.length) {
            return { items, notice: 'B 站空间接口受限，已改为读取该 UP 主的合集内容' };
        }
    } catch {
        // Try the next fallback.
    }
    try {
        const json = await api(host, '/x/web-interface/wbi/search/type', {
            search_type: 'video',
            keyword: name,
            page: 1,
            page_size: 50,
            order: 'pubdate',
        });
        const results = (json?.data?.result || []).filter(
            (item) => String(item?.mid || '') === String(mid) && item?.bvid,
        );
        const items = results.map(trackFromSearch).filter(Boolean);
        if (items.length) {
            return { items, notice: 'B 站空间接口受限，已改为关键词检索到的该 UP 主视频' };
        }
    } catch {
        // Fall through to empty.
    }
    return { items: [], notice: '未能读取该 UP 主的投稿，请稍后重试' };
}

/** 歌手页曲目：读取 UP 主空间全部投稿，按发布时间分页。 */
async function trackPage(host, ref, offset = 0) {
    const mid = String(ref?.id || ref?.creatorID || '').trim();
    if (!mid) throw new BiliError('无法确定该 UP 主', { code: 400, errorKey: 'bilibili.invalid-request' });
    const name = clean(ref?.title || ref?.artist || '');
    const key = `trackPage:${mid}`;
    const { start, page } = resolveCursor(key, offset, PAGE_SIZE);
    try {
        const { vlist, count } = await spaceVideoPage(host, mid, page);
        const raw = Array.isArray(vlist) ? vlist : [];
        const items = raw.map((item) => trackFromSpace(item, ref)).filter(Boolean);
        const total = Math.max(0, Number(count || 0));
        const more = hasMore(raw.length, start + raw.length, total, PAGE_SIZE);
        advanceCursor(key, start, page, raw.length, more);
        return {
            items,
            rawCount: raw.length,
            total,
            more,
            ...(items.length ? {} : { notice: '该 UP 主暂无可读取的投稿' }),
        };
    } catch (error) {
        // 续页失败不能悄悄换成别的数据源，否则列表会出现无法解释的跳变。
        if (start > 0) throw error;
        const fallback = await spaceFallback(host, mid, name);
        pageCursors.delete(key);
        return {
            items: fallback.items,
            rawCount: fallback.items.length,
            total: fallback.items.length,
            more: false,
            incomplete: true,
            notice: fallback.notice,
        };
    }
}

async function detail(host, ref) {
    const kind = ref?.kind;
    if (kind === 'playlist') {
        return favoriteDetail(host, ref);
    }
    if (kind === 'song') {
        const data = await videoInfo(host, ref.id || ref.mediaId);
        return [trackFromView(data), [], []];
    }
    if (kind === 'artist') {
        const id = String(ref.id || '');
        const name = clean(ref.title || ref.artist || '') || 'B 站 UP 主';
        return [
            {
                provider: PROVIDER,
                kind: 'artist',
                id,
                key: `${PROVIDER}:artist:${id}`,
                title: name,
                artist: name,
                artists: [{ id, name }],
                creatorID: id,
                cover: normalizeUrl(ref.cover),
                description: clean(ref.description).slice(0, 500),
            },
            [],
            [],
        ];
    }
    throw new BiliError('B 站不支持该条目类型', { code: 400, errorKey: 'bilibili.unsupported' });
}

let proxyState = null;
let proxyPromise = null;
let proxySeq = 0;
const proxyEntries = new Map();

async function ensureProxy() {
    if (proxyState) return proxyState;
    if (proxyPromise) return proxyPromise;
    proxyPromise = new Promise((resolve, reject) => {
        const token = crypto.randomBytes(16).toString('hex');
        const server = http.createServer((request, response) => handleProxy(token, request, response));
        server.once('error', (error) => {
            proxyPromise = null;
            reject(new BiliError('无法启动本机音频代理', { code: 500, errorKey: 'bilibili.internal' }));
        });
        server.listen(0, '127.0.0.1', () => {
            server.unref();
            proxyState = { server, token, port: server.address().port };
            resolve(proxyState);
        });
    });
    return proxyPromise;
}

function allowedCdn(hostname) {
    const host = String(hostname || '').toLowerCase();
    return (
        host === 'bilivideo.com' ||
        host.endsWith('.bilivideo.com') ||
        host.endsWith('.bilivideo.cn') ||
        host.endsWith('.akamaized.net') ||
        host.endsWith('.szbdyd.com')
    );
}

function handleProxy(token, request, response) {
    const prefix = `/stream/${token}/`;
    let url;
    try {
        url = new URL(request.url, 'http://127.0.0.1');
    } catch {
        response.writeHead(400);
        response.end();
        return;
    }
    if (!url.pathname.startsWith(prefix)) {
        response.writeHead(403);
        response.end();
        return;
    }
    const name = url.pathname.slice(prefix.length);
    const id = name.split('.')[0];
    const entry = proxyEntries.get(id);
    if (!entry) {
        response.writeHead(404);
        response.end();
        return;
    }
    let target;
    try {
        target = new URL(entry.url);
    } catch {
        response.writeHead(404);
        response.end();
        return;
    }
    if (target.protocol !== 'https:' || !allowedCdn(target.hostname)) {
        response.writeHead(403);
        response.end();
        return;
    }
    const headers = {
        'User-Agent': UA,
        Referer: REFERER,
        Accept: '*/*',
        'Accept-Encoding': 'identity',
    };
    if (request.headers.range) headers.Range = request.headers.range;
    const upstream = https.request(
        target,
        { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers, timeout: 20000 },
        (remote) => {
            const outgoing = {};
            for (const key of [
                'content-type',
                'content-length',
                'content-range',
                'accept-ranges',
                'etag',
                'last-modified',
                'cache-control',
            ]) {
                if (remote.headers[key]) outgoing[key] = remote.headers[key];
            }
            response.writeHead(remote.statusCode || 502, outgoing);
            if (request.method === 'HEAD') {
                remote.resume();
                response.end();
            } else {
                remote.pipe(response);
            }
        },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => {
        if (!response.headersSent) response.writeHead(502);
        response.end();
    });
    request.on('close', () => {
        if (!response.writableEnded) upstream.destroy();
    });
    upstream.end();
}

async function proxyUrl(targetUrl, kind) {
    const proxy = await ensureProxy();
    if (proxyEntries.size > 200) {
        const cutoff = Date.now() - 6 * 60 * 60 * 1000;
        for (const [key, value] of proxyEntries) {
            if (value.at < cutoff) proxyEntries.delete(key);
        }
    }
    const id = `${(++proxySeq).toString(36)}${crypto.randomBytes(4).toString('hex')}`;
    proxyEntries.set(id, { url: targetUrl, at: Date.now() });
    const extension = ['flac', 'ec3', 'm4a', 'mp4'].includes(kind) ? kind : 'm4a';
    return `http://127.0.0.1:${proxy.port}/stream/${proxy.token}/${id}.${extension}`;
}

// B 站 DASH 音频流 id 与 manifest 音质档位一一对应；id 缺失时按码率推断。
const AUDIO_STREAMS = new Map([
    [30216, { option: '64', tier: 'standard', format: 'm4a', label: '流畅 64K' }],
    [30232, { option: '132', tier: 'standard', format: 'm4a', label: '标准 132K' }],
    [30280, { option: '192', tier: 'hq', format: 'm4a', label: '高品 192K' }],
    [30250, { option: 'dolby', tier: 'hires', format: 'ec3', label: '杜比全景声' }],
    [30251, { option: 'flac', tier: 'lossless', format: 'flac', label: 'Hi-Res 无损' }],
]);
const OPTION_ORDER = ['64', '132', '192', 'dolby', 'flac'];
const OPTION_STREAM_IDS = { 64: 30216, 132: 30232, 192: 30280, dolby: 30250, flac: 30251 };
const QUALITY_LABELS = {
    auto: '自动',
    64: '流畅 64K',
    132: '标准 132K',
    192: '高品 192K',
    dolby: '杜比全景声',
    flac: 'Hi-Res 无损',
};

function qualityLabel(host, option) {
    try {
        const label = host?.manifest?.quality?.labels?.[option];
        if (typeof label === 'string' && label) return label;
    } catch {
        // 清单不可读时使用内置文案。
    }
    return QUALITY_LABELS[option] || String(option);
}

function describeStream(stream) {
    const id = Number(stream?.id || 0);
    const known = AUDIO_STREAMS.get(id);
    if (known) return { ...known, id };
    const bandwidth = Number(stream?.bandwidth || 0);
    const option = bandwidth >= 170000 ? '192' : bandwidth >= 110000 ? '132' : '64';
    return { ...AUDIO_STREAMS.get(OPTION_STREAM_IDS[option]), id: id || OPTION_STREAM_IDS[option] };
}

function collectStreams(dash) {
    const streams = [];
    const push = (stream) => {
        if (stream && (stream.baseUrl || stream.base_url)) streams.push(stream);
    };
    for (const audio of Array.isArray(dash?.audio) ? dash.audio : []) push(audio);
    push(dash?.flac?.audio);
    const dolby = dash?.dolby?.audio;
    for (const audio of Array.isArray(dolby) ? dolby : dolby ? [dolby] : []) push(audio);
    const seen = new Set();
    return streams.filter((stream) => {
        const key = `${Number(stream.id || 0)}|${stream.baseUrl || stream.base_url}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** 选中流：精确命中优先；否则向下取最接近的可用档位，再不行取最低档。 */
function pickStream(streams, requested) {
    const ranked = streams
        .map((stream) => ({ stream, info: describeStream(stream) }))
        .sort((left, right) => OPTION_ORDER.indexOf(right.info.option) - OPTION_ORDER.indexOf(left.info.option));
    if (!ranked.length) return null;
    if (requested === 'auto') return ranked[0];
    const exact = ranked.find((entry) => entry.info.option === requested);
    if (exact) return exact;
    const wanted = OPTION_ORDER.indexOf(requested);
    return ranked.find((entry) => OPTION_ORDER.indexOf(entry.info.option) < wanted) || ranked[ranked.length - 1];
}

function normalizeQuality(qualityId) {
    const value = String(qualityId || '').trim();
    if (value === 'auto' || Object.hasOwn(OPTION_STREAM_IDS, value)) return value;
    const upstream = AUDIO_STREAMS.get(Number(value));
    return upstream ? upstream.option : 'auto';
}

function fallbackReason(requested, delivered) {
    const wanted = QUALITY_LABELS[requested] || requested;
    const got = QUALITY_LABELS[delivered] || delivered;
    if (requested === 'flac' || requested === 'dolby') {
        return `该视频未提供${wanted}，或当前账号没有大会员权限，已自动回退到${got}`;
    }
    return `该视频不提供${wanted}，已自动回退到${got}`;
}

const playurlCache = new Map();
const PLAYURL_TTL = 60 * 1000;

async function playurlPayload(host, data, cid) {
    const key = `${data.bvid}:${cid}`;
    const hit = playurlCache.get(key);
    if (hit && Date.now() - hit.at < PLAYURL_TTL) return hit.payload;
    const json = await api(host, '/x/player/wbi/playurl', {
        bvid: data.bvid,
        cid,
        fnval: 4048,
        fnver: 0,
        fourk: 1,
        qn: 127,
        platform: 'pc',
    });
    const payload = json?.data;
    if (!payload) throw new BiliError('B 站没有返回播放信息', { code: 502, errorKey: 'bilibili.invalid-response' });
    if (playurlCache.size > 50) playurlCache.clear();
    playurlCache.set(key, { at: Date.now(), payload });
    return payload;
}

async function playback(host, ref, qualityId) {
    const data = await videoInfo(host, ref?.id || ref?.mediaId || ref?.extensions?.bvid);
    const cid = data?.pages?.[0]?.cid;
    if (!cid) throw new BiliError('该视频没有可用的播放分片', { code: 404, errorKey: 'bilibili.not-found' });
    const requested = normalizeQuality(qualityId);
    // 连续切换音质复用同一份播放信息，避免触发 B 站风控。
    const payload = await playurlPayload(host, data, cid);

    const picked = pickStream(collectStreams(payload.dash), requested);
    if (!picked) {
        // 少数老视频只有 MP4 音视频流，没有 DASH 音频。
        const entry = Array.isArray(payload.durl) ? payload.durl[0] : null;
        const direct = entry?.url || (Array.isArray(entry?.backup_url) ? entry.backup_url[0] : '');
        if (!direct) throw new BiliError('该视频没有可播放的音频流', { code: 404, errorKey: 'bilibili.not-found' });
        const url = await proxyUrl(direct, 'mp4');
        return {
            url,
            format: 'mp4',
            tier: 'standard',
            providerTier: '132',
            qualityId: '132',
            restriction: '该视频只提供 MP4 音视频流，已按标准音质播放',
            ...(requested !== 'auto' && requested !== '132'
                ? { qualityFallback: qualityLabel(host, '132') }
                : {}),
        };
    }

    const { stream, info } = picked;
    const sourceUrl = stream.baseUrl || stream.base_url;
    const url = await proxyUrl(sourceUrl, info.format);
    const delivered = info.option;
    const fallback = requested !== 'auto' && delivered !== requested;
    return {
        url,
        format: info.format,
        tier: info.tier,
        // 宿主用 providerTier 查 manifest 的标签与徽章，必须是实际交付的档位 id。
        providerTier: delivered,
        qualityId: delivered,
        bitrate: Math.max(0, Number(stream.bandwidth || 0)),
        ...(fallback ? { qualityFallback: qualityLabel(host, delivered), restriction: fallbackReason(requested, delivered) } : {}),
    };
}

const VIDEO_HEIGHTS = {
    6: 240,
    16: 360,
    32: 480,
    64: 720,
    74: 720,
    80: 1080,
    112: 1080,
    116: 1080,
    120: 2160,
    125: 1080,
    126: 2160,
    127: 4320,
};

function videoHeight(stream) {
    const height = Number(stream?.height);
    if (Number.isFinite(height) && height > 0) return height;
    return VIDEO_HEIGHTS[Number(stream?.id)] || 0;
}

/** QMediaPlayer 对 AVC 支持最稳，优先 avc，其次 hevc，最后其他编码。 */
function videoCodecRank(stream) {
    const codecs = String(stream?.codecs || '').toLowerCase();
    if (codecs.startsWith('avc')) return 0;
    if (codecs.startsWith('hvc') || codecs.startsWith('hev')) return 1;
    return 2;
}

function pickVideoStream(streams, wanted) {
    const ranked = (Array.isArray(streams) ? streams : [])
        .filter((stream) => stream && (stream.baseUrl || stream.base_url))
        .map((stream) => ({ stream, height: videoHeight(stream), rank: videoCodecRank(stream) }))
        .sort((left, right) => right.height - left.height || left.rank - right.rank);
    if (!ranked.length) return null;
    const limit = Number(wanted) > 0 ? Number(wanted) : 1080;
    const eligible = ranked.filter((entry) => entry.height > 0 && entry.height <= limit);
    return eligible[0] || ranked[0];
}

/** 通过 MV 播放 B 站画面：返回静音视频流，音频仍由音乐播放器负责。 */
async function mv(host, track) {
    const ref = track && typeof track === 'object' ? track : {};
    const target = String(ref.videoID || ref.id || ref.mediaId || '').trim();
    if (!target) return null;
    const data = await videoInfo(host, target);
    const bvid = data?.bvid;
    const cid = data?.pages?.[0]?.cid;
    if (!bvid || !cid) throw new BiliError('该视频没有可播放的画面', { code: 404, errorKey: 'bilibili.not-found' });
    const payload = await playurlPayload(host, data, cid);
    const streams = Array.isArray(payload?.dash?.video) ? payload.dash.video : [];
    const chosen = pickVideoStream(streams, ref.videoResolution);
    if (!chosen) return null;
    const url = await proxyUrl(chosen.stream.baseUrl || chosen.stream.base_url, 'mp4');
    const heights = [...new Set(streams.map(videoHeight).filter((height) => height > 0))].sort(
        (left, right) => right - left,
    );
    return {
        url,
        id: String(bvid),
        title: clean(data.title) || clean(ref.title) || 'MV',
        ...(chosen.height ? { resolution: chosen.height } : {}),
        ...(heights.length ? { availableResolutions: heights } : {}),
    };
}

/** 相关视频作为可切换版本；当前视频排第一并标记 associated，避免宿主自动切换。 */
async function mvVersions(host, track) {
    const ref = track && typeof track === 'object' ? track : {};
    const target = String(ref.videoID || ref.id || ref.mediaId || '').trim();
    if (!target) return { versions: [] };
    const data = await videoInfo(host, target);
    const bvid = String(data?.bvid || '');
    const versions = [];
    if (bvid) versions.push({ id: bvid, title: clean(data.title) || '当前视频', associated: true });
    try {
        const json = await api(host, '/x/web-interface/archive/relation', { bvid }, { wbi: false });
        const related = Array.isArray(json?.data) ? json.data : [];
        for (const item of related.slice(0, 12)) {
            const id = String(item?.bvid || '');
            const title = clean(item?.title);
            if (!/^BV/.test(id) || !title || versions.some((version) => version.id === id)) continue;
            versions.push({ id, title, associated: false });
        }
    } catch {
        // 相关视频不可用时仍保留当前视频。
    }
    return { versions };
}

async function playerSubtitleEntries(host, data, cid) {
    const guest = await guestBuvidCookie();
    const cookie = [cookieHeader(host), guest].filter(Boolean).join('; ');
    const attempts = [];
    try {
        await ensureWbi(host);
        attempts.push(`${API}/x/player/wbi/v2?${signedQuery({ aid: data.aid, bvid: data.bvid, cid })}`);
    } catch {
        // Fall through to the legacy endpoint.
    }
    attempts.push(`${API}/x/player/v2?aid=${encodeURIComponent(String(data.aid))}&bvid=${encodeURIComponent(
        data.bvid,
    )}&cid=${encodeURIComponent(String(cid))}`);
    for (const url of attempts) {
        try {
            const json = await requestJson(url, {
                host,
                userAgent: UA,
                referer: REFERER,
                cookie,
                capture: false,
            });
            const subtitles = json?.data?.subtitle?.subtitles;
            if (Array.isArray(subtitles) && subtitles.length) return subtitles;
        } catch {
            // Try the next endpoint.
        }
    }
    return [];
}

function pickSubtitle(entries) {
    const rank = (entry) => {
        const lan = String(entry?.lan || '').toLowerCase();
        if (lan === 'zh-cn' || lan === 'zh-hans' || lan === 'zh') return 0;
        if (lan.startsWith('ai')) return 1;
        if (lan.startsWith('zh')) return 2;
        return 3;
    };
    return (
        entries
            .filter((entry) => entry?.subtitle_url)
            .sort((left, right) => rank(left) - rank(right))[0] || null
    );
}

async function subtitleBody(url) {
    const target = normalizeUrl(url);
    for (const headers of [
        { 'User-Agent': UA, Referer: REFERER },
        { 'User-Agent': UA },
    ]) {
        try {
            const response = await fetch(target, { headers, signal: AbortSignal.timeout(15000) });
            if (!response.ok) continue;
            const document = await response.json();
            if (Array.isArray(document?.body)) return document.body;
            if (Array.isArray(document?.lines)) return document.lines;
        } catch {
            // Try without Referer once.
        }
    }
    return null;
}

const lyricLookupCache = new Map();

function normalizeForMatch(text) {
    return String(text || '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\s\u3000]+/g, '')
        .replace(/[《》【】\[\]（）()「」『』“”"'‘’·,，.。!！?？:：;；\-–—_~～]/g, '');
}

function cleanSongSegment(text) {
    return String(text || '')
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .replace(/【[^】]*】|\[[^\]]*\]|（[^）]*）|\([^)]*\)/g, ' ')
        .replace(
            /(hi[-\s_]?res|hires|无损音质|无损|高解析|高音质|hifi|2160p|1440p|1080p\d*|720p|4k|8k|60fps|修复版?|高清版?|画质|典藏|经典|收藏级|动态歌词|歌词版|歌词|纯享版|纯享|完整版|试听|百万级|豪华装备|录音棚|耳机|沉浸式?|官方mv|官方|中英字幕|中文字幕|字幕|现场版|live|翻唱|cover|翻自|纯音乐|伴奏|mv)/gi,
            ' ',
        )
        .replace(/[|｜/]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function looksLikeCompilation(title, durationMs) {
    return (
        durationMs > 15 * 60 * 1000 ||
        /(合集|歌单|循环|串烧|精选|小时版|小时|full\s*album|playlist|百首|\d{2,}首)/i.test(title) ||
        /(纯音乐|纯享音乐|伴奏|instrumental|钢琴曲|吉他曲|bgm)/i.test(title)
    );
}

function buildLyricQueries(title, artist, durationMs) {
    const raw = String(title || '').replace(/[\u200b-\u200d\ufeff]/g, '');
    if (looksLikeCompilation(raw, durationMs)) return [];
    const queries = [];
    const angle = raw.match(/《([^》]{1,80})》/);
    if (angle) {
        const song = cleanSongSegment(angle[1]);
        if (song) {
            const after = cleanSongSegment(raw.replace(angle[0], ' '));
            const parts = after
                .split(/\s*[-–—]\s*/)
                .map((part) => part.trim())
                .filter(Boolean);
            const noise =
                /(试听|装备|录音棚|耳机|沉浸|百万|官方|频道|音乐台|推荐|合集|歌单|循环|字幕|赛事|主题曲|mv)/i;
            const artistPart =
                parts.find(
                    (part) =>
                        part.length >= 2 &&
                        part.length <= 24 &&
                        !noise.test(part) &&
                        !/^(用|在|听|看|和|与)$/.test(part),
                ) || '';
            if (artistPart) {
                queries.push({ song, artist: artistPart, strictArtist: true });
            }
            queries.push({ song, artist: '', strictArtist: false });
        }
    }
    if (!queries.length) {
        const cleaned = cleanSongSegment(raw);
        if (cleaned) {
            const parts = cleaned
                .split(/\s*[-–—]\s*/)
                .map((part) => part.trim())
                .filter(Boolean);
            if (parts.length >= 2) {
                queries.push({ song: parts[0], artist: parts.slice(1).join(' '), strictArtist: true });
                queries.push({ song: parts[1], artist: parts[0], strictArtist: true });
            } else {
                queries.push({ song: cleaned, artist: '', strictArtist: false });
            }
        }
    }
    return queries.filter((query) => query.song && query.song.length >= 1).slice(0, 3);
}

function scoreLyricCandidate(candidate, query, videoDurationMs) {
    const title = normalizeForMatch(candidate.trackName);
    const wanted = normalizeForMatch(query.song);
    if (!title || !wanted) return -1;
    let score = title === wanted ? 40 : wanted.length >= 2 && (title.includes(wanted) || wanted.includes(title)) ? 25 : 0;
    if (!score) return -1;
    const artist = normalizeForMatch(candidate.artistName);
    const wantedArtist = normalizeForMatch(query.artist);
    if (wantedArtist) {
        const artistMatches = Boolean(artist) && (artist.includes(wantedArtist) || wantedArtist.includes(artist));
        if (query.strictArtist && !artistMatches) return -1;
        if (artistMatches) score += 20;
    }
    if (videoDurationMs > 0 && candidate.durationMs > 0) {
        const diff = Math.abs(candidate.durationMs - videoDurationMs);
        if (diff > 25000) return -1;
        score += Math.max(0, 10 - diff / 2500);
    }
    return score;
}

function pickLyricCandidate(candidates, query, videoDurationMs) {
    let best = null;
    let bestScore = 0;
    for (const candidate of candidates) {
        const score = scoreLyricCandidate(candidate, query, videoDurationMs);
        if (score > bestScore) {
            best = candidate;
            bestScore = score;
        }
    }
    return bestScore >= 25 ? best : null;
}

async function externalJson(url, headers) {
    const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    return response.json();
}

async function lrclibCandidates(query) {
    const q = encodeURIComponent([query.song, query.artist].filter(Boolean).join(' '));
    const json = await externalJson(`https://lrclib.net/api/search?q=${q}`, {
        'User-Agent': 'RhineMusicDatabase/1.8.0 (bilibili lyrics fallback)',
    });
    return (Array.isArray(json) ? json : [])?.map((entry) => ({
        source: 'lrclib',
        trackName: entry.trackName,
        artistName: entry.artistName,
        durationMs: Number(entry.duration || 0) * 1000,
        synced: entry.syncedLyrics || '',
        instrumental: Boolean(entry.instrumental),
    }));
}

async function neteaseCandidates(query) {
    const q = encodeURIComponent([query.song, query.artist].filter(Boolean).join(' '));
    const json = await externalJson(
        `https://music.163.com/api/search/get/web?s=${q}&type=1&limit=10&offset=0`,
        { 'User-Agent': UA, Referer: 'https://music.163.com/' },
    );
    return (json?.result?.songs || []).map((song) => ({
        source: 'netease',
        id: song.id,
        trackName: song.name,
        artistName: (song.artists || []).map((item) => item.name).filter(Boolean).join('/'),
        durationMs: Number(song.duration || 0),
    }));
}

async function neteaseLyric(id) {
    const json = await externalJson(`https://music.163.com/api/song/lyric?id=${id}&lv=-1&kv=-1&tv=-1`, {
        'User-Agent': UA,
        Referer: 'https://music.163.com/',
    });
    return json?.lrc?.lyric || '';
}

function parseLrc(text) {
    if (!text) return null;
    const rawLines = String(text).split(/\r?\n/);
    let offsetMs = 0;
    const collected = [];
    const tagPattern = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    for (const raw of rawLines) {
        const offset = raw.match(/^\[offset:([+-]?\d+)\]/i);
        if (offset) {
            offsetMs = Number(offset[1]);
            continue;
        }
        const tags = [...raw.matchAll(tagPattern)];
        if (!tags.length) continue;
        const content = raw
            .replace(tagPattern, '')
            .replace(/<\d{1,2}:\d{1,2}(?:[.:]\d{1,3})?>/g, '')
            .trim();
        if (!content) continue;
        if (/^(作词|作曲|编曲|制作人|吉他|和声|混音|母带|录音|监制|出品|统筹|发行|词|曲)\s*[:：]/.test(content)) continue;
        for (const tag of tags) {
            const minutes = Number(tag[1]);
            const seconds = Number(tag[2]);
            const fraction = tag[3] ? Number(tag[3]) / (tag[3].length === 3 ? 1000 : tag[3].length === 2 ? 100 : 10) : 0;
            const startMs = Math.round((minutes * 60 + seconds + fraction) * 1000);
            collected.push({ startMs, text: content });
        }
    }
    if (!collected.length) return null;
    collected.sort((left, right) => left.startMs - right.startMs);
    const lines = [];
    for (const line of collected) {
        const previous = lines[lines.length - 1];
        if (previous && previous.startMs === line.startMs && previous.text === line.text) continue;
        lines.push(line);
    }
    for (let index = 0; index < lines.length; index += 1) {
        const next = lines[index + 1];
        if (next && next.startMs > lines[index].startMs) lines[index].endMs = next.startMs;
    }
    return {
        version: 1,
        source: 'bilibili',
        timing: 'line',
        offsetMs: Number.isFinite(offsetMs) ? offsetMs : 0,
        plainText: lines.map((line) => line.text).join('\n'),
        lines,
    };
}

const videoTagCache = new Map();
const GENERIC_TAG =
    /^(音乐|歌曲|mv|无损|hi[-\s_]?res|hifi|高音质|4k|8k|1080p|动态歌词|歌词|纯享|完整版|现场|live|翻唱|cover|原创|合集|歌单|循环|推荐|热歌|华语|流行|经典|怀旧|宝藏|耳机|试听|好听|神仙|每日推荐|私藏|二次元|动漫|游戏|纯音乐|伴奏|演奏|钢琴|吉他|dj|remix|音乐推荐|我的日推歌单安利|flac)$/i;

async function videoTags(host, data) {
    const bvid = String(data?.bvid || '');
    if (!bvid) return [];
    const cached = videoTagCache.get(bvid);
    if (cached && Date.now() - cached.at < 24 * 60 * 60 * 1000) return cached.tags;
    try {
        const json = await api(host, '/x/tag/archive/tags', { bvid }, { wbi: false });
        const tags = (json?.data || []).map((tag) => clean(tag?.tag_name)).filter(Boolean);
        if (videoTagCache.size > 200) videoTagCache.clear();
        videoTagCache.set(bvid, { at: Date.now(), tags });
        return tags;
    } catch {
        return [];
    }
}

function addLyricCandidate(list, value) {
    const text = clean(value)
        .replace(/^[《》“”"'‘’\s]+|[》\s]+$/g, '')
        .trim();
    if (
        text.length >= 2 &&
        text.length <= 40 &&
        !GENERIC_TAG.test(text) &&
        !/^\d+$/.test(text) &&
        !list.includes(text)
    ) {
        list.push(text);
    }
}

/** 标题看不出歌名时，从视频简介和标签里提取候选歌名。 */
async function lyricCandidatesFromVideo(host, data) {
    const list = [];
    const description = clean(data?.desc || '').slice(0, 2000);
    for (const match of description.matchAll(/《([^》]{1,40})》/g)) addLyricCandidate(list, match[1]);
    for (const match of description.matchAll(
        /(?:歌名|歌曲|曲名|原曲|BGM|背景音乐)[:：]\s*([^\n，,。；;]{2,40})/gi,
    )) {
        addLyricCandidate(list, match[1]);
    }
    for (const tag of await videoTags(host, data)) addLyricCandidate(list, tag);
    return list.slice(0, 4);
}

async function externalLyrics(ref, data, { songCandidates = null, budgetMs = 18000 } = {}) {
    const title = String(ref?.title || data?.title || '');
    const artist = String(ref?.artist || data?.owner?.name || '');
    const durationMs = Number(ref?.duration || Number(data?.duration || 0) * 1000) || 0;
    const queries = Array.isArray(songCandidates) && songCandidates.length
        ? songCandidates.map((song) => ({ song, artist: '', strictArtist: false }))
        : buildLyricQueries(title, artist, durationMs);
    if (!queries.length) return null;
    const cacheKey = `${normalizeForMatch(title)}|${normalizeForMatch(artist)}|${Math.round(
        durationMs / 1000,
    )}|${normalizeForMatch(queries.map((query) => query.song).join('|'))}`;
    const cached = lyricLookupCache.get(cacheKey);
    if (cached) {
        // 命中结果长期缓存；未命中只短暂缓存，避免一次网络抖动让歌词空白六小时。
        const ttl = cached.document ? 6 * 60 * 60 * 1000 : 5 * 60 * 1000;
        if (Date.now() - cached.at < ttl) return cached.document;
    }
    let document = null;
    const preferNetease = /[\u3400-\u9fff]/.test(`${title} ${queries.map((query) => query.song).join('')}`);
    const order = preferNetease ? ['netease', 'lrclib'] : ['lrclib', 'netease'];
    const deadline = Date.now() + budgetMs;
    for (const query of queries) {
        if (Date.now() >= deadline) break;
        for (const source of order) {
            if (Date.now() >= deadline) break;
            try {
                if (source === 'netease') {
                    const candidates = await neteaseCandidates(query);
                    const best = pickLyricCandidate(candidates, query, durationMs);
                    if (best) document = parseLrc(await neteaseLyric(best.id));
                } else {
                    const candidates = (await lrclibCandidates(query)).filter(
                        (candidate) => candidate.synced && !candidate.instrumental,
                    );
                    const best = pickLyricCandidate(candidates, query, durationMs);
                    if (best) document = parseLrc(best.synced);
                }
                if (document) break;
            } catch {
                // Try the next source.
            }
        }
        if (document) break;
    }
    if (lyricLookupCache.size > 100) lyricLookupCache.clear();
    lyricLookupCache.set(cacheKey, { at: Date.now(), document });
    return document;
}

/** 歌词：先按歌曲元数据查歌词库，再看简介/标签候选，最后用视频 CC/AI 字幕兜底。 */
async function lyrics(host, ref) {
    // 第三方歌词库不可达不算失败：继续走 B 站自身的字幕兜底。
    try {
        const found = await externalLyrics(ref, null, { budgetMs: 12000 });
        if (found) return found;
    } catch {
        // Fall through.
    }
    let data = null;
    try {
        data = await videoInfo(host, ref?.id || ref?.mediaId);
    } catch (error) {
        // 视频已失效视为“没有歌词”；登录/风控/网络问题要让宿主显示原因并稍后重试。
        if (shouldSurface(toProviderError(error))) throw toProviderError(error);
        return null;
    }
    // 标题看不出歌名时，用简介和标签里的候选歌名再查一次。
    try {
        const candidates = await lyricCandidatesFromVideo(host, data);
        if (candidates.length) {
            const found = await externalLyrics(ref, data, { songCandidates: candidates, budgetMs: 8000 });
            if (found) return found;
        }
    } catch {
        // Continue to the subtitle fallback.
    }
    // 歌词库没有时，再把视频的 CC/AI 字幕作为最后兜底。
    try {
        const cid = data?.pages?.[0]?.cid;
        if (!cid) return null;
        const subtitles = await playerSubtitleEntries(host, data, cid);
        const picked = pickSubtitle(subtitles);
        if (!picked) return null;
        const body = await subtitleBody(picked.subtitle_url);
        if (!body) return null;
        const lines = body
            .map((line) => {
                const text = String(line?.content ?? line?.text ?? '').trim();
                if (!text) return null;
                const startMs = Math.max(0, Math.round(Number(line?.from ?? line?.startMs ?? 0) * 1000));
                const endMs = Math.max(0, Math.round(Number(line?.to ?? line?.endMs ?? 0) * 1000));
                return {
                    startMs,
                    ...(endMs > startMs ? { endMs } : {}),
                    text,
                };
            })
            .filter(Boolean)
            .sort((left, right) => left.startMs - right.startMs);
        if (!lines.length) return null;
        return {
            version: 1,
            source: PROVIDER,
            timing: 'line',
            offsetMs: 0,
            plainText: lines.map((line) => line.text).join('\n'),
            lines,
        };
    } catch (error) {
        if (shouldSurface(toProviderError(error))) throw toProviderError(error);
        return null;
    }
}

function durationText(seconds) {
    const total = Math.max(0, Math.round(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const rest = total % 60;
    const pad = (value) => String(value).padStart(2, '0');
    return hours ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
}

const PARTITION_NAMES = {
    130: '音乐综合',
    131: '音乐现场',
    132: '演奏',
    193: 'MV',
    243: '乐评盘点',
};

function partitionName(data) {
    const named = clean(data.tname || data.tname_v2);
    if (named) return named;
    const tid = Number(data.tid || 0);
    if (PARTITION_NAMES[tid]) return PARTITION_NAMES[tid];
    if ((tid >= 130 && tid <= 199) || (tid >= 240 && tid <= 249)) return '音乐区';
    return '未知';
}

/** 歌曲百科：B 站视频简介与投稿信息，对应应用详情页的“歌曲百科”。 */
async function wiki(host, id) {
    // 读取失败直接抛给宿主，由界面显示“百科暂不可读取：<原因>”。
    const data = await videoInfo(host, id);
    let tags = [];
    try {
        const json = await api(host, '/x/tag/archive/tags', { bvid: data.bvid }, { wbi: false });
        tags = (json?.data || []).map((tag) => clean(tag?.tag_name)).filter(Boolean).slice(0, 12);
    } catch {
        // Tag lookup is optional.
    }
    const stats = data.stat || {};
    const description = clean(data.desc) || '暂无视频简介';
    const lines = [
        description,
        '',
        '【视频信息】',
        `UP 主：${clean(data.owner?.name) || '未知'}`,
        `发布时间：${dateFrom(data.pubdate) || '未知'}`,
        `分区：${partitionName(data)}`,
        `时长：${durationText(Number(data.duration || 0))}`,
        `播放：${Number(stats.view || 0)}　弹幕：${Number(stats.danmaku || 0)}　点赞：${Number(
            stats.like || 0,
        )}　投币：${Number(stats.coin || 0)}　收藏：${Number(stats.favorite || 0)}`,
        ...(tags.length ? [`标签：${tags.join('、')}`] : []),
        `BV 号：${data.bvid}`,
        `链接：https://www.bilibili.com/video/${data.bvid}`,
    ];
    return lines.join('\n').slice(0, 19000);
}

// 自定义音乐 UP 主列表：发现页「我的音乐UP主」与「UP主更新」。
let upListState = { path: '', at: 0, items: [] };
let uploadsCache = { key: '', at: 0, list: [] };

function upListPath(host) {
    try {
        const env = host.env() || {};
        if (env.RHINE_BILI_UP_PATH) return env.RHINE_BILI_UP_PATH;
    } catch {
        // Fall through to the temp location.
    }
    return path.join(process.env.TEMP || process.cwd(), 'bilibili-up-list.json');
}

function loadUpList(host) {
    const file = upListPath(host);
    if (upListState.path === file && Date.now() - upListState.at < 3000) return upListState.items;
    let items = [];
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(parsed.items)) {
            items = parsed.items.filter((item) => /^\d+$/.test(String(item?.id || '')));
        }
    } catch {
        items = [];
    }
    upListState = { path: file, at: Date.now(), items };
    return items;
}

function saveUpList(host, items) {
    const file = upListPath(host);
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temporary = `${file}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify({ version: 1, items }, null, 2));
        fs.renameSync(temporary, file);
    } catch {
        // Keep the in-memory list when the disk write fails.
    }
    upListState = { path: file, at: Date.now(), items };
    uploadsCache = { key: '', at: 0, list: [] };
}

function artistFromSaved(item) {
    const id = String(item.id);
    const name = clean(item.name) || `UP 主 ${id}`;
    return {
        provider: PROVIDER,
        kind: 'artist',
        id,
        key: `${PROVIDER}:artist:${id}`,
        title: name,
        artist: name,
        artists: [{ id, name }],
        creatorID: id,
        cover: normalizeUrl(item.cover),
        description: clean(item.description),
    };
}

async function artistCard(host, mid) {
    const cached = artistMetaCache.get(String(mid));
    if (cached && Date.now() - cached.at < 24 * 60 * 60 * 1000) return cached;
    const json = await api(host, '/x/web-interface/card', { mid }, { wbi: false });
    const card = json?.data?.card || {};
    rememberArtist({ id: String(mid), name: card.name, cover: card.face, description: card.sign });
    return artistMetaCache.get(String(mid));
}

async function mutate(host, route, values) {
    const value = values && typeof values === 'object' ? values : {};
    if (route === '/like') {
        const id = String(value.id || '').trim();
        if (!/^\d+$/.test(id)) throw new BiliError('歌曲 ID 无效', { code: 400, errorKey: 'bilibili.invalid-request' });
        const like = value.like !== false;
        const mid = await currentMid(host);
        if (!mid) throw new BiliError('请先扫码登录 B 站后再收藏', { code: 401, errorKey: 'bilibili.auth-required' });
        const folder = pickDefaultFolder(await favoriteFolders(host, mid, { fresh: true }));
        if (!folder) throw new BiliError('没有可用的收藏夹，请先在 B 站创建收藏夹', { code: 404, errorKey: 'bilibili.not-found' });
        // 11201/11202：已经处于目标状态，按成功处理。
        await postForm(
            host,
            '/x/v3/fav/resource/deal',
            { rid: id, type: 2, ...(like ? { add_media_ids: folder.id } : { del_media_ids: folder.id }) },
            [0, 11201, 11202],
        );
        likedStateCache.delete(`${mid}:${id}`);
        favFolderCache.delete(mid);
        return { applied: true, state: like ? 'subscribed' : 'not-subscribed' };
    }
    if (route === '/playlist/tracks') {
        const pid = String(value.pid || '').trim();
        const trackId = String(value.tracks || '').trim();
        if (!/^\d+$/.test(pid) || !/^\d+$/.test(trackId)) {
            throw new BiliError('收藏夹或歌曲 ID 无效', { code: 400, errorKey: 'bilibili.invalid-request' });
        }
        const remove = value.op === 'del';
        await postForm(
            host,
            '/x/v3/fav/resource/deal',
            {
                rid: trackId,
                type: 2,
                ...(remove ? { del_media_ids: pid } : { add_media_ids: pid }),
            },
            [0, 11201, 11202],
        );
        const mid = await currentMid(host);
        if (mid) {
            likedStateCache.delete(`${mid}:${trackId}`);
            favFolderCache.delete(mid);
        }
        return { applied: true, countDelta: remove ? -1 : 1 };
    }
    if (route === '/playlist/create') {
        const name = String(value.name || '').trim().slice(0, 40);
        if (!name) throw new BiliError('收藏夹名称不能为空', { code: 400, errorKey: 'bilibili.invalid-request' });
        const json = await postForm(host, '/x/v3/fav/folder/add', { title: name, privacy: 0 });
        const mid = await currentMid(host);
        if (!mid) throw new BiliError('请先扫码登录 B 站', { code: 401, errorKey: 'bilibili.auth-required' });
        favFolderCache.delete(mid);
        let folderId = String(json?.data?.id ?? json?.data?.mlid ?? '');
        if (!folderId) {
            // 部分账号的创建接口不回 id，回读列表按标题定位。
            const folders = await favoriteFolders(host, mid, { fresh: true });
            const created =
                folders.find((folder) => String(folder?.title || '') === name) ||
                folders[folders.length - 1];
            folderId = String(created?.id || '');
        }
        const entity = playlistFromFolder({ id: folderId, mid, title: name, media_count: 0 }, mid);
        if (!entity) throw new BiliError('收藏夹已创建，但未能读取新建收藏夹', { code: 502, errorKey: 'bilibili.invalid-response' });
        return { applied: true, item: entity, name };
    }
    if (route === '/playlist/name/update') {
        const id = String(value.id || '').trim();
        const name = String(value.name || '').trim().slice(0, 40);
        if (!/^\d+$/.test(id) || !name) throw new BiliError('收藏夹参数无效', { code: 400, errorKey: 'bilibili.invalid-request' });
        await postForm(host, '/x/v3/fav/folder/edit', { media_id: id, title: name, privacy: 0 });
        const mid = await currentMid(host);
        if (mid) favFolderCache.delete(mid);
        return { applied: true, name };
    }
    if (route === '/playlist/delete') {
        const id = String(value.id || '').trim();
        if (!/^\d+$/.test(id)) throw new BiliError('收藏夹 ID 无效', { code: 400, errorKey: 'bilibili.invalid-request' });
        await postForm(host, '/x/v3/fav/folder/del', { media_ids: id });
        const mid = await currentMid(host);
        if (mid) favFolderCache.delete(mid);
        return { applied: true };
    }
    if (route === '/artist/sub') {
        const id = String(value.id || '').trim();
        if (!/^\d+$/.test(id)) throw new BiliError('UP 主 ID 无效', { code: 400, errorKey: 'bilibili.invalid-request' });
        const remove = Number(value.t) === 2;
        let items = loadUpList(host).slice();
        const exists = items.some((item) => String(item.id) === id);
        if (remove) {
            if (exists) saveUpList(host, items.filter((item) => String(item.id) !== id));
            return { applied: true, state: 'not-subscribed' };
        }
        if (!exists) {
            let meta = artistMetaCache.get(id);
            if (!meta) {
                try {
                    meta = await artistCard(host, id);
                } catch {
                    meta = null;
                }
            }
            items.push({
                id,
                name: meta?.name || `UP 主 ${id}`,
                cover: meta?.cover || '',
                description: meta?.description || '',
                addedAt: Date.now(),
            });
            saveUpList(host, items);
        }
        return { applied: true, state: 'subscribed' };
    }
    throw new BiliError(`暂不支持的操作：${route}`, { code: 400, errorKey: 'bilibili.unsupported' });
}

async function uploadsFeed(host, start) {
    const saved = loadUpList(host);
    if (!saved.length) {
        return emptyPage(start, '还没有添加 UP 主：在音乐 UP 主主页点“收藏歌手”即可加入');
    }
    const key = saved.map((item) => String(item.id)).join(',');
    if (uploadsCache.key !== key || Date.now() - uploadsCache.at > 5 * 60 * 1000) {
        const merged = [];
        const failures = [];
        for (const up of saved.slice(0, 8)) {
            try {
                const { vlist } = await spaceVideoPage(host, String(up.id), 1);
                for (const video of vlist) merged.push({ video, up });
            } catch (error) {
                failures.push(toProviderError(error));
            }
        }
        if (!merged.length) {
            const fatal = failures.find((error) => shouldSurface(error));
            if (fatal) throw fatal;
        }
        merged.sort(
            (left, right) =>
                Number(right.video.pubdate || right.video.created || 0) -
                Number(left.video.pubdate || left.video.created || 0),
        );
        const seen = new Set();
        const list = [];
        for (const { video, up } of merged) {
            if (!video?.bvid || seen.has(video.bvid)) continue;
            seen.add(video.bvid);
            const track = trackFromSpace(video, { id: String(up.id), title: up.name });
            if (track) list.push(track);
        }
        uploadsCache = { key, at: Date.now(), list };
    }
    const list = uploadsCache.list || [];
    const slice = list.slice(start, start + PAGE_SIZE);
    return {
        items: slice,
        rawCount: slice.length,
        total: list.length,
        more: start + PAGE_SIZE < list.length,
        ...(slice.length ? {} : { notice: '这些 UP 主暂时没有可读取的投稿' }),
    };
}

// B 站音乐专区：热门榜 + 音乐分区，对应应用的“音乐专区”入口。
const ZONE_CATEGORIES = [
    { id: '3', name: '全部音乐' },
    { id: '130', name: '音乐综合' },
    { id: '131', name: '音乐现场' },
    { id: '132', name: '演奏' },
    { id: '193', name: 'MV' },
    { id: '243', name: '乐评盘点' },
];

async function zoneRequest(host, endpoint, params) {
    const query = Object.keys(params)
        .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]))}`)
        .join('&');
    const guest = await guestBuvidCookie();
    const cookie = [cookieHeader(host), guest].filter(Boolean).join('; ');
    return requestJson(`${API}${endpoint}${query ? '?' + query : ''}`, {
        host,
        userAgent: UA,
        referer: REFERER,
        cookie,
        capture: false,
    });
}

const rankingCache = new Map();

async function rankingList(host, rid) {
    const cached = rankingCache.get(String(rid));
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.list;
    const attempt = async () => {
        const json = await zoneRequest(host, '/x/web-interface/ranking/v2', { rid, type: 'all' });
        return json?.data?.list || [];
    };
    const legacy = async () => {
        const json = await zoneRequest(host, '/x/web-interface/ranking', { rid: 3, day: 3 });
        return json?.data?.list || [];
    };
    const remember = (list) => {
        rankingCache.set(String(rid), { at: Date.now(), list });
        return list;
    };
    try {
        return remember(await attempt());
    } catch (error) {
        const failure = toProviderError(error);
        if (!failure.retryable) throw failure;
        await sleep(2500);
        try {
            return remember(await attempt());
        } catch (retryError) {
            if (rid !== 3) throw toProviderError(retryError);
            return remember(await legacy());
        }
    }
}

async function newlistPage(host, rid, page) {
    const json = await zoneRequest(host, '/x/web-interface/newlist', {
        rid,
        pn: page,
        ps: PAGE_SIZE,
        type: 0,
    });
    return {
        archives: json?.data?.archives || [],
        count: Number(json?.data?.page?.count || 0),
    };
}

async function categories() {
    return ZONE_CATEGORIES;
}

async function discover(host, tab, offset = 0, category) {
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    if (tab === 'artists') {
        const saved = loadUpList(host);
        const slice = saved.slice(start, start + PAGE_SIZE);
        return {
            items: slice.map(artistFromSaved),
            rawCount: slice.length,
            total: saved.length,
            more: start + PAGE_SIZE < saved.length,
            ...(saved.length ? {} : { notice: '还没有添加 UP 主：在音乐 UP 主主页点“收藏歌手”即可加入' }),
        };
    }
    if (tab === 'uploads') {
        return uploadsFeed(host, start);
    }
    const categoryId = Number(category) || 3;
    const isCategories = tab === 'categories';
    const rid = isCategories ? categoryId : 3;
    const withCategory = isCategories ? { category: String(rid) } : {};

    // 分区榜接口不支持子分区，分区内容直接取音乐总榜并按分区筛选。
    if (rid !== 3) {
        let main = null;
        try {
            main = await rankingList(host, 3);
        } catch {
            main = null;
        }
        if (main) {
            const filtered = main.filter((item) => Number(item?.tid) === rid);
            const slice = filtered.slice(start, start + PAGE_SIZE);
            return {
                items: slice.map(trackFromRanking).filter(Boolean),
                rawCount: slice.length,
                total: filtered.length,
                more: start + PAGE_SIZE < filtered.length,
                ...withCategory,
                ...(slice.length ? {} : { notice: '该分区暂无热门内容' }),
            };
        }
        const latest = await newlistPage(host, 3, resolveCursor(`newlist:${rid}`, start, PAGE_SIZE).page);
        const raw = latest.archives;
        const items = raw.filter((item) => Number(item?.tid) === rid).map(trackFromRanking).filter(Boolean);
        return {
            items,
            rawCount: raw.length,
            total: latest.count,
            more: false,
            incomplete: true,
            ...withCategory,
            notice: '排行榜暂时受限，已改用最新投稿',
        };
    }

    let list = null;
    try {
        list = await rankingList(host, 3);
    } catch {
        list = null;
    }
    if (list) {
        const slice = list.slice(start, start + PAGE_SIZE);
        return {
            items: slice.map(trackFromRanking).filter(Boolean),
            rawCount: slice.length,
            total: list.length,
            more: start + PAGE_SIZE < list.length,
        };
    }
    const key = 'newlist:3';
    const { page } = resolveCursor(key, start, PAGE_SIZE);
    const latest = await newlistPage(host, 3, page);
    const raw = latest.archives;
    const items = raw.map(trackFromRanking).filter(Boolean);
    const more = hasMore(raw.length, start + raw.length, latest.count, PAGE_SIZE);
    advanceCursor(key, start, page, raw.length, more);
    return {
        items,
        rawCount: raw.length,
        total: latest.count,
        more,
        incomplete: true,
        notice: '排行榜暂时受限，已改用最新投稿',
    };
}

async function account(host) {
    const json = await navInfo(host);
    const data = json?.data;
    if (!data?.isLogin) return null;
    return { uid: String(data.mid || ''), nickname: clean(data.uname) || 'B 站用户' };
}

async function vip(host) {
    const json = await navInfo(host);
    const data = json?.data || {};
    const status = Number(data.vipStatus || 0);
    const type = Number(data.vipType || 0);
    const member = status > 0 || type > 0;
    let vipLevel = 'free';
    if (member) vipLevel = type === 2 ? 'super' : 'green';
    else if (Number(data.isLogin || 0) === 0 || data.isLogin === false) vipLevel = 'unknown';
    return { isVip: member, vipLevel };
}

const loginSessions = new Map();
const LOGIN_SESSION_TTL = 5 * 60 * 1000;

async function loginBegin(host, method) {
    if (method && method !== 'qr') {
        throw new BiliError('不支持的登录方式', { code: 400, errorKey: 'bilibili.unsupported' });
    }
    const json = await requestJson(`${PASSPORT}/x/passport-login/web/qrcode/generate`, { host });
    const key = json?.data?.qrcode_key;
    const url = json?.data?.url;
    if (!key || !url) throw new BiliError('二维码生成失败，请稍后重试', { code: 502, errorKey: 'bilibili.invalid-response' });
    const token = crypto.randomBytes(16).toString('hex');
    loginSessions.set(token, { key, at: Date.now() });
    return { token, qrText: url, pollIntervalMs: 2000 };
}

/** 登录成功后必须覆盖旧 Cookie：残留的过期 SESSDATA 会让登录看起来成功但仍然未登录。 */
function fillCookiesFromRedirect(host, target) {
    try {
        const url = new URL(target);
        const names = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'];
        const lines = [];
        for (const name of names) {
            const value = url.searchParams.get(name);
            if (value) lines.push(`${name}=${value}; Path=/; Domain=.bilibili.com; Max-Age=2592000`);
        }
        if (lines.length) host.acceptCookies(JSON.stringify(lines));
        return lines.length > 0;
    } catch {
        return false;
    }
}

/** B 站也可能只通过 Set-Cookie 下发凭据，这时 URL 里没有参数。 */
function hasSessionCookie(host) {
    try {
        const value = host.cookies()?.SESSDATA;
        return typeof value === 'string' && value.length > 0;
    } catch {
        return false;
    }
}

async function loginPoll(host, token) {
    const id = String(token || '');
    const session = loginSessions.get(id);
    if (!session) throw new BiliError('登录会话已失效，请重新生成二维码', { code: 400, errorKey: 'bilibili.login-expired' });
    if (Date.now() - session.at > LOGIN_SESSION_TTL) {
        loginSessions.delete(id);
        return { code: 86038, status: 'expired', message: '二维码已过期，请重新生成' };
    }
    const query = new URLSearchParams({
        qrcode_key: session.key,
        source: 'main-fe-header',
    }).toString();
    let json;
    try {
        json = await requestJson(`${PASSPORT}/x/passport-login/web/qrcode/poll?${query}`, { host, retries: 0 });
    } catch (error) {
        // 轮询期间的网络抖动不算登录失败，继续等待即可。
        if (shouldSurface(toProviderError(error))) {
            return { code: -1, status: 'waiting', message: '网络不稳定，正在重试…' };
        }
        throw toProviderError(error);
    }
    const code = Number(json?.data?.code);
    if (code === 0) {
        loginSessions.delete(id);
        const wrote = fillCookiesFromRedirect(host, json?.data?.url || '');
        if (!wrote && !hasSessionCookie(host)) {
            throw new BiliError('登录成功但没有取得凭据，请重新扫码', { code: 502, errorKey: 'bilibili.login-incomplete' });
        }
        navCache = { at: 0, data: null };
        wbi = { key: '', at: 0 };
        let profile = null;
        let verified = false;
        try {
            profile = await account(host);
            verified = true;
        } catch {
            // 校验请求本身失败（风控/网络）不代表凭据无效，交给宿主再确认一次。
            verified = false;
        }
        if (verified && !profile) {
            throw new BiliError('登录成功但凭据未生效，请重新扫码', {
                code: 502,
                errorKey: 'bilibili.login-incomplete',
            });
        }
        return { code: 0, status: 'confirmed', ...(profile ? { account: profile } : {}) };
    }
    if (code === 86090) return { code, status: 'scanned' };
    if (code === 86038 || code === 86039) {
        loginSessions.delete(id);
        return { code, status: 'expired', message: '二维码已过期，请重新生成' };
    }
    return { code: Number.isFinite(code) ? code : -1, status: 'waiting' };
}

async function resolveLink(host, text) {
    const value = String(text || '');
    const bv = value.match(/BV[0-9A-Za-z]{10}/);
    if (bv) return { provider: PROVIDER, kind: 'song', id: bv[0] };
    const av = value.match(/av(\d+)/i);
    if (av) return { provider: PROVIDER, kind: 'song', id: av[1] };
    const short = value.match(/b23\.tv\/([0-9A-Za-z]+)/);
    if (!short) return null;
    try {
        const response = await fetch(`https://b23.tv/${short[1]}`, {
            redirect: 'follow',
            headers: { 'User-Agent': UA },
            signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) return null;
        const match = String(response.url || '').match(/BV[0-9A-Za-z]{10}/);
        return match ? { provider: PROVIDER, kind: 'song', id: match[0] } : null;
    } catch {
        // 短链解析失败时按“无法识别”处理，不影响其他来源。
        return null;
    }
}

function createRuntime(host) {
    return {
        async dispatchNative(operation, args) {
            const values = Array.isArray(args) ? args : [];
            try {
                switch (operation) {
                    case 'search':
                        return await search(host, values[0], values[1], values[2]);
                    case 'songs':
                        return await songs(host, values[0]);
                    case 'trackPage':
                        return await trackPage(host, values[0], values[1]);
                    case 'detail':
                        return await detail(host, values[0]);
                    case 'playback':
                        return await playback(host, values[0], values[1], values[2]);
                    case 'lyrics':
                        return await lyrics(host, values[0]);
                    case 'wiki':
                        return await wiki(host, values[0]);
                    case 'discover':
                        return await discover(host, values[0], values[1], values[2]);
                    case 'categories':
                        return categories();
                    case 'likedSongs':
                        return await likedSongs(host, values[0] || 0);
                    case 'likedState':
                        return await likedState(host, values[0]);
                    case 'userPlaylists':
                        return await userPlaylists(host, values[0]);
                    case 'mutate':
                        return await mutate(host, values[0], values[1]);
                    case 'mv':
                        return await mv(host, values[0]);
                    case 'mvVersions':
                        return await mvVersions(host, values[0]);
                    case 'account':
                        return await account(host);
                    case 'vip':
                        return await vip(host);
                    case 'loginBegin':
                        return await loginBegin(host, values[0]);
                    case 'loginPoll':
                        return await loginPoll(host, values[0]);
                    case 'loginCancel':
                        loginSessions.delete(String(values[0] || ''));
                        return {};
                    case 'resolveLink':
                        return await resolveLink(host, values[0]);
                    case 'capabilities':
                        return host.manifest?.capabilities || {};
                    default:
                        throw new BiliError(`暂不支持的操作：${operation}`, {
                            code: 400,
                            errorKey: 'bilibili.unsupported',
                        });
                }
            } catch (error) {
                // 任何未预期异常都收敛成结构化错误，避免把堆栈或内部地址透给宿主。
                throw toProviderError(error);
            }
        },
        async capabilities() {
            return host.manifest?.capabilities || {};
        },
        async dispose() {
            // The proxy is shared by the worker; keep it alive across requests.
        },
    };
}

module.exports = { create: createRuntime };