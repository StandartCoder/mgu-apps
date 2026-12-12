'use strict';
/**
 * make_grains.js - cuts the pops Burbles plays out of real cars' recordings:  node test/burbles/make_grains.js
 *
 * Downloads each SOURCES preview from Freesound (CC0 1.0 or CC BY 4.0) into dist/burbles-sources/ (once), decodes it
 * with ffmpeg to GRAIN_RATE mono, finds the pops in its listed time ranges (audio_check.js onsets) and keeps the ones
 * that stand out from what is around them (its `isolation`: a pop's peak over the median of the PAST_MS before it; a
 * dense crackle stands out less than a lone backfire): each from just before its onset to where it fades below
 * END_DB or MAX_MS (a smaller pop right after stays in: the crackle's own texture; a louder one ends it, a grain of
 * its own, so every grain is loudest at its onset and a lift-off pops at once), with short fades,
 * peak-normalised; a source's `keep` most isolated. A grain is big (a bang) when it is within BIG_DB of the loudest
 * its source kept.
 * Writes tools/burbles-audiod/grains.json and tools/burbles-audiod/NOTICE (the sources, CC BY's credit).
 */
const fs = require('fs');
const https = require('https');
const path = require('path');
const { onsets, envelope, decode } = require('./audio_check');

const ROOT = path.join(__dirname, '..', '..');
const TOOL_DIR = path.join(ROOT, 'tools', 'burbles-audiod');
const GRAINS = path.join(TOOL_DIR, 'grains.json');
const NOTICE = path.join(TOOL_DIR, 'NOTICE');
const DOWNLOADS = path.join(ROOT, 'dist', 'burbles-sources');

const GRAIN_RATE = 24000;           // the car's cabin passes nothing near 12 kHz: half the size of 48 kHz
const PAST_MS = 30;
const PRE_MS = 2;
const PEAK_SEARCH_MS = 10;
const END_DB = -30;
const BIG_DB = -3;
const MIN_MS = 30;
const MAX_MS = 250;
const FADE_IN_MS = 1;
const FADE_OUT_MS = 12;
const PCM_MAX = 32767;
const MS_PER_S = 1000;
const HTTP_OK = 200;
const FREESOUND = 'https://freesound.org/s/';

const SOURCES = [
    { id: 873008, author: 'klankbeeld', license: 'CC BY 4.0',
        title: 'car pass by - afterfire crackle-tune crackle map anti-lag street - Chr. Huygensweg ‘s-Hertogenbosch -Netherlands 1025 am 261002_00036',
        preview: 'https://cdn.freesound.org/previews/873/873008_1648170-hq.mp3', ranges: [[3.5, 5.8]], isolation: 2, keep: 14 },
    { id: 659548, author: 'EwanPenman11', title: 'Car driving past 12 (with revs)', license: 'CC0 1.0',
        preview: 'https://cdn.freesound.org/previews/659/659548_13241413-hq.mp3', ranges: [[4, 5.5], [6.6, 7.1]], isolation: 2.5, keep: 16 },
    { id: 828733, author: 'inspire153', title: 'Wildcards Drag Race 2025', license: 'CC0 1.0',
        preview: 'https://cdn.freesound.org/previews/828/828733_16094772-hq.mp3', ranges: [[3.4, 6]], isolation: 3, keep: 9 },
    { id: 675723, author: 'craigsmith', title: 'S41-25 Car backfires; reverberant.wav', license: 'CC0 1.0',
        preview: 'https://cdn.freesound.org/previews/675/675723_2524442-hq.mp3', ranges: [[0, 7.9]], isolation: 10, keep: 5 },
    { id: 457733, author: 'Jonas_Jocys', title: 'Audi R8 Idling Reving Backfire.wav', license: 'CC BY 4.0',
        preview: 'https://cdn.freesound.org/previews/457/457733_1900571-hq.mp3', ranges: [[2.7, 3.4], [5.8, 6.4], [27.4, 28], [59.4, 88]], isolation: 4, keep: 12 },
];
const LICENSE_URL = { 'CC0 1.0': 'https://creativecommons.org/publicdomain/zero/1.0/', 'CC BY 4.0': 'https://creativecommons.org/licenses/by/4.0/' };

function download(url, file) {
    return new Promise((resolve, reject) => {
        https.get(url, (res) => {
            if (res.statusCode !== HTTP_OK) { res.resume(); return reject(new Error(url + ': HTTP ' + res.statusCode)); }
            const out = fs.createWriteStream(file + '.part');
            res.pipe(out);
            out.on('finish', () => { fs.renameSync(file + '.part', file); resolve(); });
            out.on('error', reject);
        }).on('error', reject);
    });
}

const ms = (n) => Math.round(n * GRAIN_RATE / MS_PER_S);
const median = (a) => a.slice().sort((p, q) => p - q)[Math.floor(a.length / 2)];

/** The pops of x in [from, to) s that stand isolation times over what is before them: { at (s), isolation, samples, peak }. */
function pops(x, from, to, isolation) {
    const part = x.subarray(Math.round(from * GRAIN_RATE), Math.round(to * GRAIN_RATE));
    const e = envelope(part, GRAIN_RATE), env = e.env, hop = e.hop;
    const found = onsets(part, GRAIN_RATE);
    const peaks = found.map((at) => {
        const i = at / hop;
        let peak = i;
        for (let k = i; k < Math.min(env.length, i + PEAK_SEARCH_MS); k++) if (env[k] > env[peak]) peak = k;
        return peak;
    });
    return found.map((at, n) => {
        const i = at / hop, peak = peaks[n];
        const louder = found.find((later, m) => m > n && env[peaks[m]] > env[peak]);
        const stop = louder === undefined ? env.length : louder / hop - PRE_MS;
        const before = env.slice(Math.max(0, i - PAST_MS), i);
        let end = peak;
        while (end < stop && end - i < MAX_MS && env[end] > env[peak] * Math.pow(10, END_DB / 20)) end++;
        const samples = Float32Array.from(part.subarray(Math.max(0, at - ms(PRE_MS)), end * hop));
        return { at: from + at / GRAIN_RATE, isolation: before.length ? env[peak] / median(before) : 0, samples, peak: env[peak] };
    }).filter((p) => p.isolation >= isolation && p.samples.length >= ms(MIN_MS));
}

function shape(samples) {
    const n = samples.length, fin = ms(FADE_IN_MS), fout = ms(FADE_OUT_MS);
    let peak = 0;
    for (let i = 0; i < n; i++) {
        if (i < fin) samples[i] *= i / fin;
        if (i >= n - fout) samples[i] *= (n - 1 - i) / fout;
        peak = Math.max(peak, Math.abs(samples[i]));
    }
    const pcm = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(samples[i] / peak * PCM_MAX), i * 2);
    return pcm.toString('base64');
}

(async () => {
    fs.mkdirSync(DOWNLOADS, { recursive: true });
    fs.mkdirSync(path.dirname(GRAINS), { recursive: true });
    const grains = [];
    for (const s of SOURCES) {
        const file = path.join(DOWNLOADS, s.id + '.mp3');
        if (!fs.existsSync(file)) await download(s.preview, file);
        const x = decode(file, GRAIN_RATE);
        const found = [].concat.apply([], s.ranges.map((r) => pops(x, r[0], r[1], s.isolation)));
        const kept = found.sort((a, b) => b.isolation - a.isolation).slice(0, s.keep).sort((a, b) => a.at - b.at);
        const loudest = kept.reduce((m, p) => Math.max(m, p.peak), 0);
        kept.forEach((p) => grains.push({ source: s.id, at: Number(p.at.toFixed(3)), big: p.peak >= loudest * Math.pow(10, BIG_DB / 20), pcm: shape(p.samples) }));
        console.log(s.id + ' ' + s.author + ': ' + found.length + ' isolated pops, kept ' + kept.length + ' (' +
            kept.map((p) => p.at.toFixed(2) + 's ' + Math.round(p.samples.length / GRAIN_RATE * MS_PER_S) + 'ms x' + p.isolation.toFixed(0)).join(', ') + ')');
    }
    const sources = SOURCES.map((s) => ({ id: s.id, author: s.author, title: s.title, license: s.license, url: FREESOUND + s.id + '/' }));
    fs.writeFileSync(GRAINS, JSON.stringify({ rate: GRAIN_RATE, sources, grains }) + '\n');
    fs.writeFileSync(NOTICE, 'Burbles plays short pops cut from these recordings (cut, faded and level-matched by\n' +
        'test/burbles/make_grains.js):\n\n' + sources.map((s) => '"' + s.title + '" by ' + s.author + ', ' + s.url + ',\nlicensed ' + s.license + ' (' + LICENSE_URL[s.license] + ').').join('\n\n') + '\n');
    const big = grains.filter((g) => g.big).length;
    console.log('\n' + grains.length + ' grains (' + big + ' big) -> ' + path.relative(ROOT, GRAINS) + ' (' + (fs.statSync(GRAINS).size / 1024).toFixed(0) + ' KiB), ' + path.relative(ROOT, NOTICE));
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
