'use strict';
/**
 * audio_check.js - what the tests, the preview and make_grains.js read from audio, without knowing how it was made.
 *
 *   envelope(samples, rate)      -> { env: the RMS of each HOP_MS, hop: samples per value }
 *   onsets(samples, rate)        -> sample indices where a pop starts: the 1 ms RMS envelope rising RISE times over
 *                                   its lowest in the PAST_MS before, above FLOOR of the loudest, REFRACTORY_MS apart
 *                                   (pops closer than that count once)
 *   bandShares(samples, rate)    -> each BANDS band's share of the energy (Hann-windowed FFTs, half overlap)
 *   toneGain(process, hz, rate)  -> dB gain of a sample-by-sample process(x) -> y at hz (a settled sine in and out)
 *   correlation(a, b)            -> Pearson correlation of two equally long signals
 *   decode(file, rate)           -> any audio file as mono samples in -1..1 at rate (ffmpeg)
 */
const childProcess = require('child_process');

const RISE = 2.8;                   // 9 dB
const FLOOR = 0.05;                 // -26 dB
const PAST_MS = 20;
const REFRACTORY_MS = 25;
const HOP_MS = 1;
const MS_PER_S = 1000;
const FFT_SIZE = 4096;
const BANDS = [[20, 80], [80, 160], [160, 315], [315, 630], [630, 1250], [1250, 2500], [2500, 5000], [5000, 10000]];
const TONE_SETTLE_S = 0.2;
const TONE_MEASURE_S = 0.2;
const PCM_FULL = 32768;
const FFMPEG_MAX_BYTES = 1 << 28;

function envelope(samples, rate) {
    const hop = Math.round(rate * HOP_MS / MS_PER_S), env = [];
    for (let i = 0; i + hop <= samples.length; i += hop) {
        let s = 0;
        for (let k = 0; k < hop; k++) s += samples[i + k] * samples[i + k];
        env.push(Math.sqrt(s / hop));
    }
    return { env, hop };
}

function onsets(samples, rate) {
    const e = envelope(samples, rate), env = e.env;
    const loudest = env.reduce((m, v) => Math.max(m, v), 0);
    const past = PAST_MS / HOP_MS, gap = REFRACTORY_MS / HOP_MS, found = [];
    for (let i = past; i < env.length; i++) {
        let low = Infinity;
        for (let k = i - past; k < i - 2; k++) low = Math.min(low, env[k]);
        if (env[i] > loudest * FLOOR && env[i] > low * RISE && (!found.length || i - found[found.length - 1] >= gap)) found.push(i);
    }
    return found.map((i) => i * e.hop);
}

function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a), half = len / 2;
        for (let i = 0; i < n; i += len) {
            let cr = 1, ci = 0;
            for (let k = 0; k < half; k++) {
                const p = i + k, q = p + half;
                const vr = re[q] * cr - im[q] * ci, vi = re[q] * ci + im[q] * cr;
                re[q] = re[p] - vr; im[q] = im[p] - vi; re[p] += vr; im[p] += vi;
                const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
            }
        }
    }
}

function bandShares(samples, rate) {
    const power = new Float64Array(FFT_SIZE / 2), re = new Float64Array(FFT_SIZE), im = new Float64Array(FFT_SIZE);
    for (let at = 0; at + FFT_SIZE <= samples.length; at += FFT_SIZE / 2) {
        for (let i = 0; i < FFT_SIZE; i++) { re[i] = samples[at + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / FFT_SIZE)); im[i] = 0; }
        fft(re, im);
        for (let k = 0; k < power.length; k++) power[k] += re[k] * re[k] + im[k] * im[k];
    }
    const energy = BANDS.map((b) => {
        let s = 0;
        for (let k = Math.ceil(b[0] * FFT_SIZE / rate); k < b[1] * FFT_SIZE / rate; k++) s += power[k];
        return s;
    });
    const total = energy.reduce((m, v) => m + v, 0);
    return energy.map((v) => v / total);
}

function toneGain(process, hz, rate) {
    const settle = Math.round(TONE_SETTLE_S * rate), n = settle + Math.round(TONE_MEASURE_S * rate);
    let inPow = 0, outPow = 0;
    for (let i = 0; i < n; i++) {
        const x = Math.sin(2 * Math.PI * hz * i / rate), y = process(x);
        if (i >= settle) { inPow += x * x; outPow += y * y; }
    }
    return 10 * Math.log10(outPow / inPow);
}

function correlation(a, b) {
    const n = a.length;
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let ab = 0, aa = 0, bb = 0;
    for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; ab += x * y; aa += x * x; bb += y * y; }
    return ab / Math.sqrt(aa * bb);
}

function decode(file, rate) {
    const pcm = childProcess.execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { maxBuffer: FFMPEG_MAX_BYTES });
    const samples = new Float32Array(pcm.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / PCM_FULL;
    return samples;
}

module.exports = { envelope, onsets, bandShares, toneGain, correlation, decode, BANDS };
