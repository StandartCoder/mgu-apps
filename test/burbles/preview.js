'use strict';
/**
 * preview.js - Burbles next to real cars, to listen to before the car:  node test/burbles/preview.js
 *
 * Writes 48 kHz stereo WAVs to dist/burbles-preview/:
 *   real-outside-<id>.wav   a REFERENCES recording as recorded (make_grains.js downloads them to dist/burbles-sources/)
 *   real-inside-<id>.wav    the same through burble_synth.js' Cabin and Diffusers: a real car's pops from inside
 *   fake-<lift-off>.wav     single lift-offs at a few rpm, at the app's default settings (app.json)
 *   fake-drive.wav          a scripted drive (pulls, a gearshift, lift-offs, a gentle roll-off that must stay quiet)
 *                           run through overrun.js into burble_synth.js the way the app does, a car sample every
 *                           SAMPLE_MS
 * and prints, for each, how many pops a second (audio_check.js onsets of the left channel, as heard inside), how
 * evenly (the 90th percentile gap) and where the energy is. The real-inside numbers are run_tests.js' REAL_ ranges.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const APP_DIR = path.join(ROOT, 'apps', 'burbles');
const TOOL_DIR = path.join(ROOT, 'tools', 'burbles-audiod');
const { BurbleSynth, Cabin, Diffuser, SYNTH } = require(path.join(TOOL_DIR, 'burble_synth'));
const { Overrun } = require(path.join(APP_DIR, 'overrun'));
const { loadGrains } = require(path.join(TOOL_DIR, 'grains'));
const { onsets, bandShares, decode, BANDS } = require('./audio_check');

const OUT = path.join(ROOT, 'dist', 'burbles-preview');
const DOWNLOADS = path.join(ROOT, 'dist', 'burbles-sources');
const GRAINS = loadGrains(JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'grains.json'), 'utf8')));
const SETTINGS = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8')).settings;
const DEFAULT = (key) => SETTINGS.find((s) => s.key === key).default;
const RATE = 48000;
const SEED = 7;
const SAMPLE_MS = 20;
const CRUISE_KMH = 80;
const PCM_MAX = 32767;
const MS_PER_S = 1000;
const CHANNELS = 2;
const PERCENT = 100;
const GAP_PERCENTILE = 0.9;

/** Real pops: [from, to] s of a recording that make_grains.js cut grains from. */
const REFERENCES = [
    { id: 873008, what: 'crackle tune, passing by', from: 3.5, to: 5.8 },
    { id: 659548, what: 'exhaust bangs, passing by', from: 4, to: 5.5 },
    { id: 828733, what: 'drag race exhaust pops', from: 3.4, to: 6 },
    { id: 457733, what: 'Audi R8 backfires', from: 59.4, to: 88 },
];

/** A lift-off at rpm: the engine braking down to fallRpm over fallMs. */
const LIFTS = [
    { name: 'lift-off-3000rpm', rpm: 3000, fallRpm: 1800, fallMs: 2500, strength: 0.6 },
    { name: 'lift-off-4500rpm', rpm: 4500, fallRpm: 2400, fallMs: 3000, strength: 0.8 },
    { name: 'lift-off-6200rpm', rpm: 6200, fallRpm: 3000, fallMs: 3500, strength: 1 },
];

/** The drive: [ms, torque from, torque to, rpm from, rpm to], linear within each. */
const DRIVE = [
    [1500, 40, 40, 2200, 2300],         // cruise
    [2000, 280, 280, 3000, 6000],       // pull in 2nd
    [140, 0, 0, 6000, 4300],            // upshift: the torque cut
    [2300, 290, 290, 4300, 6300],       // pull in 3rd
    [3500, 0, 0, 6300, 3200],           // lift-off: engine braking
    [2000, 60, 60, 3200, 3000],         // cruise
    [1500, 250, 250, 3000, 4500],       // pull
    [2500, 0, 0, 4500, 2500],           // lift-off
    [1500, 200, 0, 2500, 2400],         // a gentle roll-off: no pops
    [1500, 0, 0, 2400, 2000],
];

function wav(file, left, right) {
    const data = Buffer.alloc(left.length * CHANNELS * 2);
    const pcm = (s) => Math.round(Math.max(-1, Math.min(1, s)) * PCM_MAX);
    for (let i = 0; i < left.length; i++) {
        data.writeInt16LE(pcm(left[i]), i * 4);
        data.writeInt16LE(pcm(right[i]), i * 4 + 2);
    }
    const head = Buffer.alloc(44);
    head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8);
    head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(CHANNELS, 22);
    head.writeUInt32LE(RATE, 24); head.writeUInt32LE(RATE * CHANNELS * 2, 28); head.writeUInt16LE(CHANNELS * 2, 32); head.writeUInt16LE(16, 34);
    head.write('data', 36); head.writeUInt32LE(data.length, 40);
    fs.writeFileSync(file, Buffer.concat([head, data]));
}

/** Writes name.wav and prints its length, level, pops a second and gaps (heard inside) and band shares. */
function report(name, left, right, inside) {
    const peak = left.reduce((m, s) => Math.max(m, Math.abs(s)), 0);
    const rms = Math.sqrt(left.reduce((m, s) => m + s * s, 0) / left.length);
    const at = onsets(inside, RATE).map((i) => i / RATE * MS_PER_S);
    const gaps = at.slice(1).map((t, i) => t - at[i]).sort((a, b) => a - b);
    const secs = left.length / RATE;
    console.log(name + '.wav: ' + secs.toFixed(1) + ' s, peak ' + peak.toFixed(3) + ', rms ' + rms.toFixed(4) +
        '; inside: ' + (at.length / secs).toFixed(1) + ' pops/s, gaps p90 ' + (gaps.length ? gaps[Math.floor(gaps.length * GAP_PERCENTILE)].toFixed(0) : '-') + ' ms');
    console.log('    energy %: ' + bandShares(left, RATE).map((v, i) => BANDS[i][0] + '-' + BANDS[i][1] + ' Hz ' + (PERCENT * v).toFixed(0)).join(', '));
    wav(path.join(OUT, name + '.wav'), left, right);
}

/** A recording as a real car's cabin lets it in (no bass added): Cabin, then each channel's Diffuser, peak at SYNTH.GAIN. */
function inside(x) {
    const cabin = new Cabin(RATE, 0), l = new Diffuser(SYNTH.LEFT_MS, RATE), r = new Diffuser(SYNTH.RIGHT_MS, RATE);
    const through = Float32Array.from(x, (v) => cabin.process(v));
    const left = Float32Array.from(through, (v) => l.process(v)), right = Float32Array.from(through, (v) => r.process(v));
    const peak = left.reduce((m, s) => Math.max(m, Math.abs(s)), 0);
    return { left: left.map((v) => v / peak * SYNTH.GAIN), right: right.map((v) => v / peak * SYNTH.GAIN) };
}

/** Renders in SAMPLE_MS blocks, calling each(synth, tMs) before each block. */
function run(totalMs, each) {
    const synth = new BurbleSynth({ rate: RATE, seed: SEED, length: DEFAULT('length'), density: DEFAULT('density'), bass: DEFAULT('bass'), grains: GRAINS });
    const block = RATE * SAMPLE_MS / MS_PER_S, n = Math.ceil(totalMs / SAMPLE_MS) * block;
    const left = new Float32Array(n), right = new Float32Array(n);
    for (let at = 0, t = 0; at < n; at += block, t += SAMPLE_MS) {
        each(synth, t);
        synth.render(left.subarray(at, at + block), right.subarray(at, at + block));
    }
    return { left, right };
}

fs.mkdirSync(OUT, { recursive: true });

REFERENCES.forEach((r) => {
    const file = path.join(DOWNLOADS, r.id + '.mp3');
    if (!fs.existsSync(file)) throw new Error(file + ' missing: node test/burbles/make_grains.js downloads it');
    const x = decode(file, RATE).subarray(Math.round(r.from * RATE), Math.round(r.to * RATE));
    const peak = x.reduce((m, s) => Math.max(m, Math.abs(s)), 0);
    const outside = x.map((v) => v / peak * SYNTH.GAIN), heard = inside(x);
    console.log('\n' + r.id + ' (' + r.what + ', ' + r.from + '-' + r.to + ' s):');
    report('real-outside-' + r.id, outside, outside, heard.left);
    report('real-inside-' + r.id, heard.left, heard.right, heard.left);
});

console.log('');
LIFTS.forEach((l) => {
    const out = run(l.fallMs + MS_PER_S, (synth, t) => {
        if (t === 0) synth.start({ rpm: l.rpm, strength: l.strength });
        else synth.rpm(l.rpm + (l.fallRpm - l.rpm) * Math.min(1, t / l.fallMs));
    });
    report('fake-' + l.name, out.left, out.right, out.left);
});

console.log('');
const overrun = new Overrun();
const driveMs = DRIVE.reduce((m, d) => m + d[0], 0);
const drove = run(driveMs + MS_PER_S, (synth, t) => {
    let from = 0, seg = DRIVE[DRIVE.length - 1], share = 1;
    for (const d of DRIVE) {
        if (t < from + d[0]) { seg = d; share = (t - from) / d[0]; break; }
        from += d[0];
    }
    const torque = seg[1] + (seg[2] - seg[1]) * share, rpm = seg[3] + (seg[4] - seg[3]) * share;
    const e = overrun.sample({ t, rpm, torque, speed: CRUISE_KMH, allowed: true });
    if (!e) return;
    if (e.type === 'rpm') return synth.rpm(e.rpm);
    console.log('  ' + (t / MS_PER_S).toFixed(2) + ' s ' + JSON.stringify(e));
    if (e.type === 'start') synth.start(e);
    else synth.stop();
});
report('fake-drive', drove.left, drove.right, drove.left);
console.log('\nListen: ' + OUT);
