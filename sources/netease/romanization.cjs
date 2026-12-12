'use strict';

const MAX_ROMANIZATION_LINES = 5000;

function validTiming({ startMs, endMs }) {
    return (
        Number.isSafeInteger(startMs) &&
        startMs >= 0 &&
        (endMs === null || (Number.isSafeInteger(endMs) && endMs >= startMs))
    );
}

function readTrack(content, parse, parseTags) {
    if (typeof content !== 'string' || !content) {
        return undefined;
    }
    const lines = parse(content)
        .filter((line) => line.text && validTiming(line) && line.words.every(validTiming))
        .map(({ startMs, endMs, text, words }) => ({ startMs, endMs, text, words }));
    if (lines.length === 0) {
        return undefined;
    }
    const offset = Number(parseTags(content).offset || 0);
    return {
        offsetMs: Number.isFinite(offset) && Math.abs(offset) <= 10000 ? offset : 0,
        lines,
    };
}

// The host reads the line track first. Put exact matches there and retain split
// readings as a fallback, using one offset for the two sets of timestamps.
function preferAlignedLines(document, preferred, fallback) {
    const lyricTimes = new Set(
        document.lines.filter(({ text }) => text).map(({ startMs }) => startMs - document.offsetMs),
    );
    const aligned = new Map();
    for (const { startMs, text } of preferred.lines) {
        const time = startMs - preferred.offsetMs;
        if (lyricTimes.has(time)) {
            aligned.set(time, aligned.has(time) ? null : text);
        }
    }

    const offsetMs = Math.max(preferred.offsetMs, fallback.offsetMs);
    const lines = [];
    for (const [time, text] of aligned) {
        if (text) {
            lines.push({ startMs: time + offsetMs, endMs: null, text, words: [] });
        }
    }
    if (lines.length === 0) {
        return fallback;
    }
    for (const line of fallback.lines) {
        const time = line.startMs - fallback.offsetMs;
        if (!aligned.get(time) && lines.length < MAX_ROMANIZATION_LINES) {
            lines.push({ ...line, startMs: time + offsetMs });
        }
    }
    return {
        offsetMs,
        lines: lines.slice(0, MAX_ROMANIZATION_LINES).sort((a, b) => a.startMs - b.startMs),
    };
}

/** 保留各自的时间轴，罗马音分段不一定与原文的逐字分段对应。 */
function withRomanization(normalizeLyrics, { parseLrc, parseWordLyrics, parseTags }) {
    return function normalize(provider, body, metadata) {
        const result = normalizeLyrics(provider, body, metadata);
        if (provider !== 'netease' || !result.document) {
            return result;
        }
        const raw = body.response || body;
        const fallback = readTrack(raw.romalrc?.lyric, parseLrc, parseTags);
        const word = readTrack(
            raw.yromalrc?.lyric,
            (content) => parseWordLyrics(content, 'yrc'),
            parseTags,
        );
        // NetEase also sends yromalrc as LRC, aligned to the original YRC rows.
        const fullLine = word ? undefined : readTrack(raw.yromalrc?.lyric, parseLrc, parseTags);
        const preferred = fullLine || word;
        const line =
            preferred && fallback && result.document.timing === 'word'
                ? preferAlignedLines(result.document, preferred, fallback)
                : fallback || fullLine;
        if (line || word) {
            result.document.romanization = {
                ...(line && { line }),
                ...(word && { word }),
            };
        }
        return result;
    };
}

module.exports = { withRomanization };
