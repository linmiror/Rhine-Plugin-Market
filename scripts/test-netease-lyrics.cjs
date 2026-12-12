'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const panelRoot = path.resolve(
    process.env.RHINE_PANEL_ROOT || path.join(__dirname, '..', '..', 'RhineMusicPanel'),
);
const { validate } = require(path.join(panelRoot, 'MusicBridge/plugins/sdk/models.cjs'));
const manifest = require('../plugins/netease/manifest.json');

// 使用兼容基底的测试钩子，在 HTTP 边界提供网易云原始响应。
let transport;
process.env.RHINE_TEST_BRIDGE = '1';
globalThis.__rhinePluginTestSetup = ({ axios }) => {
    transport = axios;
};
const { create } = require('../plugins/netease/plugin.cjs');
delete globalThis.__rhinePluginTestSetup;
delete process.env.RHINE_TEST_BRIDGE;
assert.ok(transport, '网易云请求测试钩子不可用');

const track = { provider: 'netease', kind: 'song', id: '1', title: '注音测试', artist: 'fixture' };
const lrc = { lyric: '[00:01.000]今日\n[00:03.000]明日' };
const tlyric = { lyric: '[00:01.000]今天\n[00:03.000]明天' };
const romalrc = { lyric: '[offset:180]\n[00:01.030]kyou\n[00:03.100]ashita' };

async function fetchLyrics(respond) {
    const requests = [];
    transport.defaults.adapter = async (config) => {
        const route = new URL(config.url).pathname;
        requests.push(route);
        const data = respond(route);
        return { status: 200, statusText: 'OK', headers: {}, config, data };
    };
    const host = {
        manifest,
        cookies: () => ({ NMTID: 'fixture' }),
        acceptCookies() {},
        secretState: () => ({}),
        env: () => ({}),
    };
    const document = await create(host).dispatchNative('lyrics', [track]);
    assert.equal(validate('lyrics', document), true);
    return { document, requests };
}

test('逐字与按行罗马音各自保留时间，原词和翻译照常返回', async () => {
    const { document, requests } = await fetchLyrics(() => ({
        code: 200,
        lrc,
        tlyric,
        yrc: { lyric: '[1000,400](1000,400,0)今日\n[3000,500](3000,500,0)明日' },
        romalrc,
        yromalrc: { lyric: '[offset:-20]\n[1030,400](1030,140,0)kyo(1170,260,0)u' },
    }));
    assert.equal(requests.length, 1);
    assert.match(requests[0], /\/song\/lyric\/v1$/);
    assert.equal(document.timing, 'word');
    assert.deepEqual(document.lines[0], {
        startMs: 1000,
        endMs: 1400,
        text: '今日',
        translation: '今天',
        words: [{ startMs: 1000, endMs: 1400, text: '今日' }],
    });
    assert.deepEqual(document.romanization, {
        line: {
            offsetMs: 180,
            lines: [
                { startMs: 1030, endMs: null, text: 'kyou', words: [] },
                { startMs: 3100, endMs: null, text: 'ashita', words: [] },
            ],
        },
        word: {
            offsetMs: -20,
            lines: [
                {
                    startMs: 1030,
                    endMs: 1430,
                    text: 'kyou',
                    words: [
                        { startMs: 1030, endMs: 1170, text: 'kyo' },
                        { startMs: 1170, endMs: 1430, text: 'u' },
                    ],
                },
            ],
        },
    });
});

test('与原文对齐的 LRC 整行罗马音优先，保留没有整行数据的旧轨道读音', async () => {
    const { document } = await fetchLyrics(() => ({
        code: 200,
        lrc,
        yrc: {
            lyric: '[offset:200]\n[1200,2000](1200,2000,0)今日は晴れです\n[4200,2000](4200,2000,0)明日も晴れです',
        },
        romalrc: { lyric: '[offset:150]\n[00:01.150]kyou wa\n[00:02.750]hare desu\n[00:04.150]ashita mo hare desu' },
        yromalrc: { lyric: '[offset:-100]\n[00:00.900]kyou wa hare desu' },
    }));
    const { line, word } = document.romanization;
    assert.equal(word, undefined);
    assert.deepEqual(line.lines.map(({ startMs, text }) => [startMs - line.offsetMs, text]), [
        [1000, 'kyou wa hare desu'],
        [2600, 'hare desu'],
        [4000, 'ashita mo hare desu'],
    ]);
});

test('与原文对齐的逐字罗马音可提供整行读音并保留逐字时间', async () => {
    const { document } = await fetchLyrics(() => ({
        code: 200,
        lrc,
        yrc: { lyric: '[1000,800](1000,800,0)今日は晴れ\n[3000,500](3000,500,0)明日' },
        romalrc: { lyric: '[00:01.000]kyou wa\n[00:03.000]ashita' },
        yromalrc: { lyric: '[1000,800](1000,400,0)kyou wa (1400,400,0)hare' },
    }));
    assert.equal(document.romanization.line.lines[0].text, 'kyou wa hare');
    assert.equal(document.romanization.line.lines[1].text, 'ashita');
    assert.equal(document.romanization.word.lines[0].words[1].startMs, 1400);
});

test('没有 romalrc 时仍保留 LRC 格式的 yromalrc', async () => {
    const { document } = await fetchLyrics(() => ({
        code: 200,
        lrc,
        yromalrc: { lyric: '[offset:30]\n[00:01.030]kyou' },
    }));
    assert.deepEqual(document.romanization, {
        line: { offsetMs: 30, lines: [{ startMs: 1030, endMs: null, text: 'kyou', words: [] }] },
    });
});

test('新版歌词接口失败时保留旧版返回的按行罗马音', async () => {
    const { document, requests } = await fetchLyrics((route) =>
        route.endsWith('/v1') ? { code: 503 } : { code: 200, lrc, tlyric, romalrc },
    );
    assert.equal(requests.length, 2);
    assert.match(requests[0], /\/song\/lyric\/v1$/);
    assert.match(requests[1], /\/song\/lyric$/);
    assert.equal(document.timing, 'line');
    assert.equal(document.romanization.line.lines[0].text, 'kyou');
    assert.equal(document.romanization.word, undefined);
});

test('缺失或无法解析的罗马音字段不影响原文与翻译', async () => {
    const raw = { code: 200, lrc, tlyric };
    const { document: baseline } = await fetchLyrics(() => raw);
    const { document } = await fetchLyrics(() => ({
        ...raw,
        romalrc: { lyric: { unexpected: true } },
        yromalrc: { lyric: '无法解析的时间戳' },
    }));
    assert.equal(baseline.romanization, undefined);
    assert.deepEqual(document, baseline);
    assert.equal(document.lines[0].translation, '今天');
});
