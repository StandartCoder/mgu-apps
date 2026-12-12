'use strict';
/**
 * run_tests.js - Burbles' tests:  node test/burbles/run_tests.js
 *
 *   drive_mode.js     every wire number and enum name the car sends, and when it pops
 *   overrun.js        lift-offs that pop and the ones that must not (slow roll-off, low rpm, slow car, wrong mode),
 *                     and every way a burble ends (throttle, rpm, engine off, speed, mode, lost signal)
 *   grains.js         the recorded pops: licences and credits, fades, level, both kinds; decoding and what it refuses
 *   burble_synth.js   read from the audio it makes (test/burbles/audio_check.js): the cabin's gain, rumble cut, mass law,
 *                     the bass tilt and the diffuser's flat, decorrelating allpasses; silence when idle and no work
 *                     then, a pop at once on a lift-off, as many pops a second as real cars through the same cabin,
 *                     longer and denser with rpm, following it down, louder and more with load yet a light lift-off
 *                     still popping, softer as it dies, never the same pop twice
 *                     in a row, each its own speed and loudness, pitch-shifted cleanly, bangs only under load and
 *                     louder, ending by itself and on stop, the same in blocks as in one go, bounded, no DC, both
 *                     channels alike and decorrelated
 *   ring.js           CarPlay's ring buffer: the one header found wherever it sits and nothing that does not fit, S16
 *                     stereo only, its offsets and a changed header, the frames to mix ahead of SmartX's guard, the pops
 *                     added into both planes across the ring's end and nothing else touched, the soft knee, a new channel
 *   audiod.js         the app's messages and what it refuses, app.json's settings among what it takes; where the pops
 *                     go; settings reaching the pops at once; the pops in CarPlay's music ahead of SmartX and music
 *                     left alone; what reached the music, logged every MIX_LOG_MS; no music after MUSIC_GONE_MS; the
 *                     centre speaker through a stand-in player (S16 mono, what it asks for, bent above full scale); a
 *                     failing player rests, then starts again; no CarPlay is no error, an unknown ring is; disarmed it
 *                     lets go; the socket: status at once, lines in, bad lines out, the app's going resets;
 *                     component.json ships every file it needs
 *   player.py         test/burbles/test_player.py, run from here
 *   link.js           the app's line to the service: not there said once, lines out, statuses in, null when it goes,
 *                     connected again; the same socket and outputs as audiod.js
 *   overlay_route.js  against a fake AudioManager that flags overlapping calls: an earlier run's connection goes
 *                     first, connected at CS_CONNECTED (names or wire numbers), not connected before disconnecting,
 *                     the car dropping it, a refused connect, a car without the source; when it is wanted
 *   status.js         every text the screen shows
 *   Node 8            the app's and the service's sources use nothing newer than the car's Node 8.16.2 parses
 *
 * Verbose on purpose: every step says what went in and what came out. Listen and compare with test/burbles/preview.js.
 */
const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const APP_DIR = path.join(__dirname, '..', '..', 'apps', 'burbles');
const TOOL_DIR = path.join(__dirname, '..', '..', 'tools', 'burbles-audiod');
const { DRIVE_MODE, ACTIVE_IN, driveModeOf, isActiveIn } = require(path.join(APP_DIR, 'drive_mode'));
const { Overrun, OVERRUN, STOP } = require(path.join(APP_DIR, 'overrun'));
const { BurbleSynth, Cabin, Diffuser, SYNTH } = require(path.join(TOOL_DIR, 'burble_synth'));
const { loadGrains } = require(path.join(TOOL_DIR, 'grains'));
const { Ring, RingError, headerAt, headersIn, spans, mixSample, FIELD, HEADER, KNEE, FULL_SCALE, S16, STEREO } = require(path.join(TOOL_DIR, 'ring'));
const audiod = require(path.join(TOOL_DIR, 'audiod'));
const { Link, LINK, OUTPUT } = require(path.join(APP_DIR, 'link'));
const { OverlayRoute, overlayWanted, ROUTE, AM_ERROR, CONNECTION_STATE } = require(path.join(APP_DIR, 'overlay_route'));
const { statusText, modeText, TEXT } = require(path.join(APP_DIR, 'status'));
const { onsets, toneGain, correlation, bandShares, BANDS } = require('./audio_check');

const GRAINS_JSON = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'grains.json'), 'utf8'));
const NOTICE = fs.readFileSync(path.join(TOOL_DIR, 'NOTICE'), 'utf8');
const GRAINS = loadGrains(GRAINS_JSON);

const RATE = 48000;
const MS_PER_S = 1000;
const SAMPLE_MS = 20;
const CRUISE_KMH = 80;
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const STAT_SEEDS = SEEDS.concat(SEEDS.map((s) => s + 10), SEEDS.map((s) => s + 20), SEEDS.map((s) => s + 30));   // a lift-off's pop count varies a lot: means need 40
const PREROLL_MS = 100;             // idle before a lift-off, so the onset detector has silence to rise from
const TAIL_MS = 1000;               // after the last pulse: longer than the longest pop played slowest, plus RINGOUT_MS
const POP_RING_MS = 40;             // RELEASE_MS and the detector's 1 ms steps: onsets this soon after stop() are the pops fading
const FIRST_POP_MS = 20;            // the car's signals come every SAMPLE_MS: sooner is at once
const DENSE_MS = 500;               // the start of a lift-off, where it pops most
const HELD_ENVELOPE = 100;          // a length setting that keeps the envelope at 1 over DENSE_MS: pops compare as drawn
const LICENSES = ['CC0 1.0', 'CC BY 4.0'];
// The recordings (873008, 659548, 828733, 457733) heard inside, through Cabin and Diffuser: node test/burbles/preview.js
const REAL_POPS_PER_S = [23.8, 38.8];
const REAL_GAP_P90_MS = [28, 47];
const GAP_P90_TOLERANCE_MS = 3;     // the shortest recording (1.5 s, about 55 gaps) pins its p90 only this closely
const REAL_BAND_PERCENT = {         // each audio_check.js BANDS band's share of the energy
    873008: [15, 22, 27, 31, 4, 1, 0, 0],
    659548: [0, 43, 53, 4, 0, 0, 0, 0],
    828733: [11, 60, 22, 6, 1, 0, 0, 0],
    457733: [21, 25, 41, 10, 3, 0, 0, 0],
};
const PERCENT = 100;

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const say = (s) => console.log(s);

/* ---------------- drive_mode.js ---------------- */

// [wire number, enum name, mode]: cauliflowermossgrape/idrive7-apps live_data (1-10) and ambient_config (15-28)
const MODES_SENT = [
    [1, 'SPORT_DYNAMIC', DRIVE_MODE.SPORT], [2, 'SPORT_EXPERT', DRIVE_MODE.SPORT], [3, 'SPORT_INDIVIDUAL', DRIVE_MODE.SPORT],
    [4, 'COMFORT', DRIVE_MODE.OTHER], [5, 'COMFORT_PLUS', DRIVE_MODE.OTHER], [6, 'COMFORT_INDIVIDUAL', DRIVE_MODE.OTHER],
    [7, 'ECO_PRO_EFFICIENT', DRIVE_MODE.OTHER], [8, 'ECO_PRO_PLUS', DRIVE_MODE.OTHER], [9, 'ECO_PRO_INDIVIDUAL', DRIVE_MODE.OTHER],
    [10, 'ADAPTIVE', DRIVE_MODE.OTHER],
    [15, 'PHEV_SPORT_STANDARD', DRIVE_MODE.SPORT], [16, 'PHEV_SPORT_INDIVIDUAL', DRIVE_MODE.SPORT],
    [17, 'PHEV_HYBRID_STANDARD', DRIVE_MODE.OTHER], [18, 'PHEV_HYBRID_ECO', DRIVE_MODE.OTHER], [19, 'PHEV_HYBRID_COMFORT', DRIVE_MODE.OTHER],
    [20, 'PHEV_ELECTRIC_STANDARD', DRIVE_MODE.OTHER], [21, 'PHEV_ELECTRIC_INDIVIDUAL', DRIVE_MODE.OTHER],
    [23, 'PHEV_SPORT_PLUS', DRIVE_MODE.SPORT], [28, 'BOOST', DRIVE_MODE.BOOST],
];
const BATTERY_CONTROL_WIRE = 22;    // plug-in hybrid battery control: a number only in the tables

test('driveModeOf: each mode the car sends, as wire number, numeric string and enum name', () => {
    MODES_SENT.forEach((m) => {
        const wire = m[0], name = m[1], want = m[2];
        const got = [driveModeOf(wire), driveModeOf(String(wire)), driveModeOf(' ' + wire + ' '), driveModeOf(name), driveModeOf(name.toLowerCase())];
        say('    ' + wire + ' / ' + name + ' -> ' + got.join(', ') + ' (want ' + want + ')');
        got.forEach((g) => assert.strictEqual(g, want, wire + ' / ' + name));
    });
    assert.strictEqual(driveModeOf(BATTERY_CONTROL_WIRE), DRIVE_MODE.OTHER, 'wire 22');
});

test('driveModeOf: start-up values, numbers outside the tables and unknown names are unknown (null)', () => {
    const known = MODES_SENT.map((m) => m[0]).concat([BATTERY_CONTROL_WIRE]);
    const unknownWires = [];
    for (let n = 0; n <= 63; n++) if (known.indexOf(n) < 0) unknownWires.push(n);
    unknownWires.forEach((n) => assert.strictEqual(driveModeOf(n), null, 'wire ' + n));
    say('    unknown wires: ' + unknownWires.join(' '));
    [undefined, null, '', '  ', 'SIGNAL_UNGUELTIG', 'INITIALISIERUNG', 'NOT_DEFINED', -1, 1.5].forEach((raw) => {
        say('    ' + JSON.stringify(raw) + ' -> ' + driveModeOf(raw));
        assert.strictEqual(driveModeOf(raw), null, JSON.stringify(raw));
    });
});

test('isActiveIn: Sport and XtraBoost, or XtraBoost only', () => {
    const table = [
        [DRIVE_MODE.SPORT, ACTIVE_IN.SPORT_AND_BOOST, true], [DRIVE_MODE.BOOST, ACTIVE_IN.SPORT_AND_BOOST, true],
        [DRIVE_MODE.OTHER, ACTIVE_IN.SPORT_AND_BOOST, false], [null, ACTIVE_IN.SPORT_AND_BOOST, false],
        [DRIVE_MODE.SPORT, ACTIVE_IN.BOOST_ONLY, false], [DRIVE_MODE.BOOST, ACTIVE_IN.BOOST_ONLY, true],
        [DRIVE_MODE.OTHER, ACTIVE_IN.BOOST_ONLY, false], [null, ACTIVE_IN.BOOST_ONLY, false],
    ];
    table.forEach((t) => {
        say('    mode ' + t[0] + ', activeIn ' + t[1] + ' -> ' + isActiveIn(t[0], t[1]));
        assert.strictEqual(isActiveIn(t[0], t[1]), t[2]);
    });
});

/* ---------------- overrun.js ---------------- */

/**
 * Feeds overrun one car sample every SAMPLE_MS through segments
 * { ms, torque: [from, to], rpm: [from, to], speed?, allowed?, missing? } (linear within each; speed CRUISE_KMH and
 * allowed true unless given; missing: the named input is null, or undefined with unset: car.js before its first value)
 * and returns every event with its time.
 */
function drive(segments) {
    const overrun = new Overrun();
    const events = [];
    let t = 0;
    segments.forEach((seg) => {
        for (let ms = 0; ms < seg.ms; ms += SAMPLE_MS, t += SAMPLE_MS) {
            const share = ms / seg.ms;
            const s = {
                t,
                rpm: seg.rpm[0] + (seg.rpm[1] - seg.rpm[0]) * share,
                torque: seg.torque[0] + (seg.torque[1] - seg.torque[0]) * share,
                speed: seg.speed === undefined ? CRUISE_KMH : seg.speed,
                allowed: seg.allowed === undefined ? true : seg.allowed,
            };
            if (seg.missing) s[seg.missing] = seg.unset ? undefined : null;
            const e = overrun.sample(s);
            if (e) events.push(Object.assign({ t }, e));
        }
    });
    const shown = events.filter((e) => e.type !== 'rpm');
    say('    events: ' + (shown.length ? shown.map((e) => e.t + ' ms ' + e.type + (e.why ? ' (' + e.why + ')' : '') +
        (e.strength !== undefined ? ' rpm ' + Math.round(e.rpm) + ' strength ' + e.strength.toFixed(2) : '')).join(', ') : 'none') +
        ' (+' + (events.length - shown.length) + ' rpm updates)');
    return events;
}
const starts = (events) => events.filter((e) => e.type === 'start');
const stops = (events) => events.filter((e) => e.type === 'stop');
const PULL = { ms: 1000, torque: [250, 250], rpm: [3500, 5000] };
const LIFT = (ms, rpmFrom, rpmTo) => ({ ms, torque: [0, 0], rpm: [rpmFrom, rpmTo] });
const THROTTLE = { ms: 500, torque: [60, 60], rpm: [3500, 3500] };

test('overrun: a sharp lift-off at 5000 rpm starts, follows the rpm down, and the throttle ends it', () => {
    const events = drive([PULL, LIFT(1500, 5000, 3500), THROTTLE]);
    assert.strictEqual(starts(events).length, 1, 'one start');
    const s = starts(events)[0];
    assert.strictEqual(s.t, PULL.ms, 'at the first sample off the throttle');
    assert.strictEqual(s.rpm, 5000);
    assert.ok(Math.abs(s.strength - 250 / OVERRUN.FULL_LOAD_NM) < 1e-9, 'strength = load / FULL_LOAD_NM: ' + s.strength);
    const rpms = events.filter((e) => e.type === 'rpm').map((e) => e.rpm);
    assert.strictEqual(rpms.length, 1500 / SAMPLE_MS - 1, 'an rpm update every sample while lifted');
    assert.ok(rpms.every((r, i) => i === 0 || r < rpms[i - 1]), 'rpm updates follow the engine down');
    assert.deepStrictEqual(stops(events).map((e) => [e.t, e.why]), [[PULL.ms + 1500, STOP.THROTTLE]]);
});

test('overrun: full load at 6000 rpm is strength 1; more torque than FULL_LOAD_NM does not go above it', () => {
    const events = drive([{ ms: 600, torque: [OVERRUN.FULL_LOAD_NM * 1.5, OVERRUN.FULL_LOAD_NM * 1.5], rpm: [5500, 6000] }, LIFT(200, 6000, 5800)]);
    assert.strictEqual(starts(events)[0].rpm, 6000);
    assert.strictEqual(starts(events)[0].strength, 1);
});

test('overrun: no pops on a slow roll-off, a low-rpm lift-off, below MIN_SPEED_KMH or when not allowed', () => {
    say('  slow roll-off (250 -> 0 Nm over 2 s):');
    assert.strictEqual(starts(drive([PULL, { ms: 2000, torque: [250, 0], rpm: [5000, 4000] }, LIFT(500, 5000, 3800)])).length, 0);
    say('  lift-off at 2000 rpm:');
    assert.strictEqual(starts(drive([{ ms: 1000, torque: [250, 250], rpm: [1500, 2000] }, LIFT(500, 2000, 1800)])).length, 0);
    say('  lift-off at 15 km/h:');
    assert.strictEqual(starts(drive([Object.assign({}, PULL, { speed: 15 }), Object.assign(LIFT(500, 5000, 4000), { speed: 15 })])).length, 0);
    say('  lift-off in a mode that does not pop:');
    assert.strictEqual(starts(drive([Object.assign({}, PULL, { allowed: false }), Object.assign(LIFT(500, 5000, 4000), { allowed: false })])).length, 0);
    say('  throttle held at cruise, never lifted:');
    assert.strictEqual(starts(drive([PULL, THROTTLE, THROTTLE])).length, 0);
});

test('overrun: a lift-off just inside LIFT_WINDOW_MS pops, just outside does not', () => {
    const inside = OVERRUN.LIFT_WINDOW_MS - SAMPLE_MS, outside = OVERRUN.LIFT_WINDOW_MS + 2 * SAMPLE_MS;
    say('  ' + inside + ' ms from the last ' + OVERRUN.LOAD_NM + ' Nm to off:');
    assert.strictEqual(starts(drive([PULL, { ms: inside, torque: [60, 60], rpm: [5000, 5000] }, LIFT(300, 5000, 4800)])).length, 1);
    say('  ' + outside + ' ms:');
    assert.strictEqual(starts(drive([PULL, { ms: outside, torque: [60, 60], rpm: [5000, 5000] }, LIFT(300, 5000, 4800)])).length, 0);
});

test('overrun: every way a burble ends', () => {
    const cases = [
        ['the rpm falls below END_RPM', [PULL, { ms: 2000, torque: [0, 0], rpm: [5000, 1000] }], STOP.RPM],
        ['the engine stops (a plug-in hybrid: rpm 0)', [PULL, LIFT(200, 5000, 4500), { ms: 200, torque: [0, 0], rpm: [0, 0] }], STOP.RPM],
        ['the car slows below MIN_SPEED_KMH', [PULL, LIFT(200, 5000, 4500), Object.assign(LIFT(200, 4500, 4000), { speed: 10 })], STOP.SPEED],
        ['the drive mode changes', [PULL, LIFT(200, 5000, 4500), Object.assign(LIFT(200, 4500, 4000), { allowed: false })], STOP.MODE],
        ['the torque signal is lost', [PULL, LIFT(200, 5000, 4500), Object.assign(LIFT(200, 4500, 4000), { missing: 'torque' })], STOP.NO_DATA],
        ['the rpm signal is lost', [PULL, LIFT(200, 5000, 4500), Object.assign(LIFT(200, 4500, 4000), { missing: 'rpm' })], STOP.NO_DATA],
        ['the speed signal is lost', [PULL, LIFT(200, 5000, 4500), Object.assign(LIFT(200, 4500, 4000), { missing: 'speed' })], STOP.NO_DATA],
        ['the torque not sent yet (car.js: undefined)', [PULL, LIFT(200, 5000, 4500), Object.assign(LIFT(200, 4500, 4000), { missing: 'torque', unset: true })], STOP.NO_DATA],
    ];
    cases.forEach((c) => {
        say('  ' + c[0] + ':');
        const events = drive(c[1]);
        assert.strictEqual(starts(events).length, 1, c[0] + ': one start');
        assert.deepStrictEqual(stops(events).map((e) => e.why), [c[2]], c[0]);
    });
});

test('overrun: a gearshift torque cut under load is a short burble; staying off the throttle never restarts', () => {
    say('  upshift: 280 Nm, 140 ms cut, 280 Nm:');
    const shift = drive([PULL, { ms: 140, torque: [0, 0], rpm: [5000, 4000] }, { ms: 500, torque: [280, 280], rpm: [4000, 4500] }]);
    assert.strictEqual(starts(shift).length, 1);
    assert.strictEqual(stops(shift)[0].t - starts(shift)[0].t, 140, 'ends as the torque comes back');
    say('  a long lift-off, then still off after the rpm left the window:');
    assert.strictEqual(starts(drive([PULL, LIFT(3000, 5000, 3000)])).length, 1);
    say('  a lift-off, the throttle back below LOAD_NM, off again:');
    assert.strictEqual(starts(drive([PULL, LIFT(300, 5000, 4800), THROTTLE, LIFT(300, 3500, 3400)])).length, 1, 'no load in between: no second start');
});

/* ---------------- grains.js ---------------- */

const PCM_FULL = 32768;
/** A grains.json grain of 16-bit samples. */
function grainOf(samples, big) {
    const b = Buffer.alloc(samples.length * 2);
    samples.forEach((s, i) => b.writeInt16LE(s, i * 2));
    return { big, pcm: b.toString('base64') };
}

test('grains.json: every source free to use (CC0 or CC BY) and credited in NOTICE with its author, title, link, licence', () => {
    const ids = GRAINS_JSON.sources.map((s) => s.id);
    GRAINS_JSON.sources.forEach((s) => {
        const grains = GRAINS_JSON.grains.filter((g) => g.source === s.id).length;
        say('    ' + s.id + ' ' + s.author + ' (' + s.license + '): ' + grains + ' grains');
        assert.ok(LICENSES.indexOf(s.license) >= 0, s.id + ': licence ' + s.license);
        [s.author, s.title, s.url, s.license].forEach((field) => assert.ok(NOTICE.indexOf(field) >= 0, s.id + ': NOTICE lacks ' + field));
        assert.ok(grains > 0, s.id + ': listed but unused');
    });
    GRAINS_JSON.grains.forEach((g, i) => assert.ok(ids.indexOf(g.source) >= 0, 'grain ' + i + ': source ' + g.source + ' not listed'));
});

test('grains.json: each pop faded in and out to exact zero and level-matched to full scale; small pops and bangs', () => {
    const all = GRAINS.small.concat(GRAINS.big);
    all.forEach((g, i) => {
        const peak = g.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
        assert.strictEqual(g[0], 0, 'grain ' + i + ' starts at 0');
        assert.strictEqual(g[g.length - 1], 0, 'grain ' + i + ' ends at 0');
        assert.ok(peak > 0.99, 'grain ' + i + ' peak ' + peak);
    });
    const msOf = (g) => g.length / GRAINS.rate * MS_PER_S;
    say('    ' + GRAINS.small.length + ' small, ' + GRAINS.big.length + ' big at ' + GRAINS.rate + ' Hz; ' +
        Math.round(Math.min.apply(null, all.map(msOf))) + '-' + Math.round(Math.max.apply(null, all.map(msOf))) + ' ms');
    assert.ok(GRAINS.small.length > GRAINS.big.length, 'bangs are the exception');
});

test('loadGrains: decodes 16-bit PCM to -1..1, splits small from big; refuses a file without a rate or either kind', () => {
    const got = loadGrains({ rate: RATE, grains: [grainOf([0, 16384, -32768], false), grainOf([32767, -16384], true)] });
    say('    small ' + JSON.stringify(Array.from(got.small[0])) + ', big ' + JSON.stringify(Array.from(got.big[0])));
    assert.strictEqual(got.rate, RATE);
    assert.deepStrictEqual(Array.from(got.small[0]), [0, 0.5, -1]);
    assert.deepStrictEqual(Array.from(got.big[0]), [32767 / PCM_FULL, -0.5]);
    const refused = [
        ['no rate', { grains: [grainOf([1], false), grainOf([1], true)] }, /needs a rate/],
        ['no grains', { rate: RATE }, /0 small, 0 big/],
        ['no bangs', { rate: RATE, grains: [grainOf([1], false)] }, /1 small, 0 big/],
        ['no small pops', { rate: RATE, grains: [grainOf([1], true)] }, /0 small, 1 big/],
    ];
    refused.forEach((r) => {
        assert.throws(() => loadGrains(r[1]), r[2], r[0]);
        say('    ' + r[0] + ': refused');
    });
});

/* ---------------- burble_synth.js ---------------- */

const ms = (samples) => samples * MS_PER_S / RATE;
const samplesOf = (msLong) => Math.round(RATE * msLong / MS_PER_S);
const rms = (a) => Math.sqrt(a.reduce((m, x) => m + x * x, 0) / a.length);
const mean = (xs) => xs.reduce((m, x) => m + x, 0) / xs.length;
const peakOf = (a) => a.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
const p90 = (xs) => xs.slice().sort((p, q) => p - q)[Math.floor(xs.length * 0.9)];
const db = (ratio) => 20 * Math.log10(ratio);

function synthOf(seed, o) { return new BurbleSynth(Object.assign({ rate: RATE, seed, length: 1, density: 1, bass: 0, grains: GRAINS }, o || {})); }
/** ms of output: { left, right }. */
function render(synth, msLong) {
    const left = new Float32Array(samplesOf(msLong)), right = new Float32Array(samplesOf(msLong));
    synth.render(left, right);
    return { left, right };
}
/**
 * Counts the pops synth fires from now on ({ n }). The audio can't tell: each recorded pop carries its own crackle,
 * and pops closer than the onset detector's REFRACTORY_MS count once.
 */
function countPops(synth) {
    const fired = { n: 0 }, pop = synth._pop.bind(synth);
    synth._pop = (envelope) => { fired.n++; pop(envelope); };
    return fired;
}
/** A lift-off at rpm (held there) after PREROLL_MS idle, rendered for msLong: both channels, onsets (ms after it), pops fired. */
function lift(seed, rpm, strength, msLong, o) {
    const synth = synthOf(seed, o);
    const idle = render(synth, PREROLL_MS);
    const fired = countPops(synth);
    synth.start({ rpm, strength });
    const out = render(synth, msLong);
    const left = new Float32Array(idle.left.length + out.left.length);
    left.set(idle.left);
    left.set(out.left, idle.left.length);
    return { synth, idle, left: out.left, right: out.right, at: onsets(left, RATE).map((i) => ms(i) - PREROLL_MS), pops: fired.n };
}

test('Cabin: the closed cabin lifts the boom, no infrasound, the mass law (6 dB less each octave up), the seal cuts the top', () => {
    const gain = (hz) => { const c = new Cabin(RATE, 0); return toneGain((x) => c.process(x), hz, RATE); };
    const g = {};
    [10, 50, 400, 1000, 2000, 5000, 10000].forEach((hz) => { g[hz] = gain(hz); say('    ' + hz + ' Hz: ' + g[hz].toFixed(1) + ' dB'); });
    const boom = g[50] - g[400];
    say('    50 Hz over 400 Hz: ' + boom.toFixed(1) + ' dB (CABIN_GAIN_DB ' + SYNTH.CABIN_GAIN_DB + '); 10 Hz under 50 Hz: ' + (g[50] - g[10]).toFixed(1) + ' dB');
    assert.ok(boom > SYNTH.CABIN_GAIN_DB / 2, 'cabin gain: the boom over the body');
    assert.ok(g[10] < g[50] - 10, 'infrasound below RUMBLE_HZ cut');
    const massLaw = g[2000] - g[1000], seal = g[10000] - g[5000];
    say('    1-2 kHz: ' + massLaw.toFixed(1) + ' dB/octave, 5-10 kHz: ' + seal.toFixed(1) + ' dB/octave');
    assert.ok(massLaw < -5 && massLaw > -7, 'mass law: about 6 dB per octave');
    assert.ok(seal < -10, 'the seal: steeper above SEAL_HZ');
});

test('Cabin: bass tilts around BASS_HZ, the lows up by half of it and the rest down by half; the pops no louder; changeable while it plays', () => {
    const BASSIEST = audiod.MESSAGES.config.bass[1], OCTAVES = 3;
    const SHELF_SHORT_DB = 1;           // a one-pole shelf OCTAVES from its middle is this far from its plateau
    const tone = (cabin, hz) => toneGain((x) => cabin.process(x), hz, RATE);
    const tilt = (hz) => tone(new Cabin(RATE, BASSIEST), hz) - tone(new Cabin(RATE, 0), hz);
    const low = tilt(SYNTH.BASS_HZ / Math.pow(2, OCTAVES)), middle = tilt(SYNTH.BASS_HZ), high = tilt(SYNTH.BASS_HZ * Math.pow(2, OCTAVES));
    say('    bass ' + BASSIEST + ' dB over bass 0: ' + low.toFixed(1) + ' dB at ' + SYNTH.BASS_HZ / Math.pow(2, OCTAVES) + ' Hz, ' + middle.toFixed(1) +
        ' dB at ' + SYNTH.BASS_HZ + ' Hz, ' + high.toFixed(1) + ' dB at ' + SYNTH.BASS_HZ * Math.pow(2, OCTAVES) + ' Hz');
    assert.ok(Math.abs(middle) < SHELF_SHORT_DB, 'it tilts around BASS_HZ');
    assert.ok(low > BASSIEST / 2 - SHELF_SHORT_DB && low <= BASSIEST / 2, 'the lows up by half');
    assert.ok(high < -BASSIEST / 2 + SHELF_SHORT_DB && high >= -BASSIEST / 2, 'the rest down by half');
    const peak = (bass) => mean(GRAINS.small.concat(GRAINS.big).map((g) => {
        const c = new Cabin(GRAINS.rate, bass);
        return peakOf(Float32Array.from(g, (x) => c.process(x)));
    }));
    say('    the recorded pops\' mean peak: bass 0 ' + peak(0).toFixed(3) + ', bass ' + BASSIEST + ' ' + peak(BASSIEST).toFixed(3));
    assert.ok(peak(BASSIEST) <= peak(0), 'no louder: the limiter no busier');
    const live = new Cabin(RATE, 0);
    live.bass = BASSIEST;
    say('    set while it plays: ' + tone(live, SYNTH.BASS_HZ / Math.pow(2, OCTAVES)).toFixed(2) + ' dB, made so: ' +
        tone(new Cabin(RATE, BASSIEST), SYNTH.BASS_HZ / Math.pow(2, OCTAVES)).toFixed(2) + ' dB');
    assert.ok(Math.abs(tone(live, SYNTH.BASS_HZ / Math.pow(2, OCTAVES)) - tone(new Cabin(RATE, BASSIEST), SYNTH.BASS_HZ / Math.pow(2, OCTAVES))) < 0.01,
        'set while it plays, as if made so');
});

test('Diffuser: every frequency through at its level; left and right hear the same pop differently', () => {
    [SYNTH.LEFT_MS, SYNTH.RIGHT_MS].forEach((delays) => {
        const gains = [80, 300, 1000, 3000, 8000].map((hz) => { const d = new Diffuser(delays, RATE); return toneGain((x) => d.process(x), hz, RATE); });
        say('    ' + JSON.stringify(delays) + ' ms: ' + gains.map((x) => x.toFixed(2)).join(', ') + ' dB');
        gains.forEach((x) => assert.ok(Math.abs(x) < 0.1, 'allpass: ' + x + ' dB'));
    });
    const pop = GRAINS.small[0], left = new Diffuser(SYNTH.LEFT_MS, RATE), right = new Diffuser(SYNTH.RIGHT_MS, RATE);
    const l = Float32Array.from(pop, (x) => left.process(x)), r = Float32Array.from(pop, (x) => right.process(x));
    say('    one pop: left/right correlation ' + correlation(l, r).toFixed(2) + ', level ' + db(rms(l) / rms(r)).toFixed(2) + ' dB apart');
    assert.ok(Math.abs(correlation(l, r)) < 0.5, 'decorrelated');
    assert.ok(Math.abs(db(rms(l) / rms(r))) < 1, 'equally loud');
});

test('burble_synth: idle is exact silence in both channels, before a start and long after one ended', () => {
    const longestMs = Math.max.apply(null, GRAINS.small.concat(GRAINS.big).map((g) => g.length)) / GRAINS.rate / SYNTH.PITCH[0] * MS_PER_S;
    say('    longest pop played slowest ' + longestMs.toFixed(0) + ' ms + RINGOUT_MS ' + SYNTH.RINGOUT_MS + ' (TAIL_MS ' + TAIL_MS + ')');
    assert.ok(longestMs + SYNTH.RINGOUT_MS < TAIL_MS, 'TAIL_MS covers it');
    const synth = synthOf(1);
    const before = render(synth, 1000);
    assert.ok(before.left.every((x) => x === 0) && before.right.every((x) => x === 0), 'idle: zeros');
    synth.start({ rpm: 6000, strength: 1 });
    const during = render(synth, SYNTH.LENGTH_MS[1] + TAIL_MS);
    const after = render(synth, 500);
    say('    during: rms ' + rms(during.left).toFixed(4) + ' / ' + rms(during.right).toFixed(4) + '; after LENGTH_MS + TAIL_MS: ' +
        (after.left.filter((x) => x !== 0).length + after.right.filter((x) => x !== 0).length) + ' non-zero samples');
    assert.ok(rms(during.left) > 0.01 && rms(during.right) > 0.01, 'it made sound in both');
    assert.ok(after.left.every((x) => x === 0) && after.right.every((x) => x === 0), 'silent again: zeros, nothing left ringing');
});

test('burble_synth: a lift-off pops at once; output bounded by GAIN, finite, no DC; both channels alike, decorrelated', () => {
    SEEDS.forEach((seed) => {
        const l = lift(seed, 4500, 0.8, 1500);
        const corr = correlation(l.left, l.right), apart = db(rms(l.left) / rms(l.right));
        say('    seed ' + seed + ': first pop ' + (l.at.length ? l.at[0].toFixed(1) + ' ms' : 'none') + ', ' + l.at.length + ' onsets, peak ' +
            peakOf(l.left).toFixed(3) + ' / ' + peakOf(l.right).toFixed(3) + ', mean ' + mean(l.left).toExponential(1) +
            ', left/right correlation ' + corr.toFixed(2) + ', ' + apart.toFixed(2) + ' dB apart');
        assert.ok(l.at.length && l.at[0] >= 0 && l.at[0] < FIRST_POP_MS, 'seed ' + seed + ': a pop within ' + FIRST_POP_MS + ' ms');
        [l.left, l.right].forEach((ch) => {
            assert.ok(ch.every((x) => isFinite(x) && Math.abs(x) <= SYNTH.GAIN), 'seed ' + seed + ': finite, within GAIN');
            assert.ok(Math.abs(mean(ch)) < 0.005, 'seed ' + seed + ': no DC');
        });
        assert.ok(Math.abs(corr) < 0.5, 'seed ' + seed + ': from no one speaker');
        assert.ok(Math.abs(apart) < 1.5, 'seed ' + seed + ': as loud left as right');
    });
});

test('burble_synth: as many pops a second, as evenly, as real cars heard through the same cabin', () => {
    [3000, 4500, 6000].forEach((rpm) => {
        const ls = STAT_SEEDS.map((seed) => lift(seed, rpm, 1, DENSE_MS));
        const perS = mean(ls.map((l) => l.at.length)) / (DENSE_MS / MS_PER_S);
        const iois = [].concat.apply([], ls.map((l) => l.at.slice(1).map((t, i) => t - l.at[i])));
        say('    ' + rpm + ' rpm, first ' + DENSE_MS + ' ms: ' + perS.toFixed(1) + ' pops/s (real ' + REAL_POPS_PER_S.join('-') +
            '), gaps p90 ' + p90(iois).toFixed(0) + ' ms (real ' + REAL_GAP_P90_MS.join('-') + ' +-' + GAP_P90_TOLERANCE_MS + ')');
        assert.ok(perS >= REAL_POPS_PER_S[0] && perS <= REAL_POPS_PER_S[1], rpm + ' rpm: pops/s');
        assert.ok(p90(iois) >= REAL_GAP_P90_MS[0] - GAP_P90_TOLERANCE_MS && p90(iois) <= REAL_GAP_P90_MS[1] + GAP_P90_TOLERANCE_MS, rpm + ' rpm: gaps');
    });
});

test('burble_synth: its energy over the bands as close to a real car\'s as the two likest real cars are to each other', () => {
    const apart = (a, b) => a.reduce((m, x, i) => m + Math.abs(x - b[i]), 0);
    const ids = Object.keys(REAL_BAND_PERCENT), real = ids.map((id) => REAL_BAND_PERCENT[id]);
    let likest = Infinity;
    real.forEach((a, i) => real.slice(i + 1).forEach((b) => { likest = Math.min(likest, apart(a, b)); }));
    say('    the two likest recordings are ' + likest + ' points apart (summed over the bands)');
    [3000, 4500, 6000].forEach((rpm) => {
        const shares = STAT_SEEDS.map((seed) => bandShares(lift(seed, rpm, 1, SYNTH.LENGTH_MS[1]).left, RATE));
        const fake = shares[0].map((_, i) => PERCENT * mean(shares.map((s) => s[i])));
        const distances = real.map((r) => apart(fake, r)), nearest = distances.indexOf(Math.min.apply(null, distances));
        say('    ' + rpm + ' rpm: ' + fake.map((p) => p.toFixed(0)).join(' ') + ' %, nearest ' + ids[nearest] + ' (' + real[nearest].join(' ') + ') ' +
            distances[nearest].toFixed(0) + ' points apart');
        assert.ok(distances[nearest] <= likest, rpm + ' rpm: as real as the recordings');
    });
});

test('burble_synth: high rpm pops longer and denser than low rpm; more load is louder and pops more; a light lift-off still pops', () => {
    const LIGHT = 0.25;
    const at = (rpm, strength) => STAT_SEEDS.map((seed) => lift(seed, rpm, strength, SYNTH.LENGTH_MS[1] + TAIL_MS));
    const low = at(2500, 1), high = at(6000, 1), light = at(4500, LIGHT), heavy = at(4500, 1);
    const lightGain = SYNTH.LEVEL_AT_NO_LOAD + (1 - SYNTH.LEVEL_AT_NO_LOAD) * LIGHT;
    const lastPop = (ls) => mean(ls.map((l) => (l.at.length ? l.at[l.at.length - 1] : 0)));
    const early = (ls) => mean(ls.map((l) => l.at.filter((t) => t < DENSE_MS).length));
    const fired = (ls) => mean(ls.map((l) => l.pops));
    const level = (ls) => mean(ls.map((l) => rms(l.left)));
    say('    2500 rpm: last pop ' + lastPop(low).toFixed(0) + ' ms, ' + early(low).toFixed(1) + ' onsets in the first ' + DENSE_MS + ' ms');
    say('    6000 rpm: last pop ' + lastPop(high).toFixed(0) + ' ms, ' + early(high).toFixed(1) + ' onsets in the first ' + DENSE_MS + ' ms');
    say('    4500 rpm: strength ' + LIGHT + ' rms ' + level(light).toFixed(4) + ', ' + fired(light).toFixed(1) + ' pops fired; strength 1 rms ' +
        level(heavy).toFixed(4) + ', ' + fired(heavy).toFixed(1) + ' pops fired (each pop ' + (1 / lightGain).toFixed(2) + 'x louder)');
    assert.ok(lastPop(high) > lastPop(low) * 1.5, 'longer at high rpm');
    assert.ok(early(high) > early(low), 'denser at high rpm');
    assert.ok(level(heavy) > level(light) / lightGain, 'louder with load: each pop by its gain, and more of them');
    assert.ok(fired(light) < fired(heavy) * 0.75, 'more pops with load');
    assert.ok(level(light) > level(heavy) * SYNTH.LEVEL_AT_NO_LOAD * SYNTH.DENSITY_AT_NO_LOAD, 'a light lift-off still pops: not much softer, not much sparser');
});

test('burble_synth: rpm() follows the engine: falling from 6000 to 2000 rpm thins the pops out', () => {
    const FALL_MS = 1500, FROM_RPM = 6000, TO_RPM = 2000;
    const count = (falling) => mean(STAT_SEEDS.map((seed) => {
        const synth = synthOf(seed), block = samplesOf(SAMPLE_MS), left = new Float32Array(samplesOf(FALL_MS)), right = new Float32Array(left.length);
        const fired = countPops(synth), half = block * Math.floor(left.length / block / 2);
        let firstHalf = 0;
        synth.start({ rpm: FROM_RPM, strength: 1 });
        for (let at = 0; at < left.length; at += block) {
            if (at === half) firstHalf = fired.n;
            if (falling) synth.rpm(FROM_RPM + (TO_RPM - FROM_RPM) * at / left.length);
            synth.render(left.subarray(at, at + block), right.subarray(at, at + block));
        }
        return fired.n - firstHalf;
    }));
    const held = count(false), fell = count(true);
    say('    pops fired in the second half of ' + FALL_MS + ' ms: held at ' + FROM_RPM + ' rpm ' + held.toFixed(1) + ', falling to ' + TO_RPM + ' rpm ' + fell.toFixed(1));
    assert.ok(fell < held * 0.7, 'fewer exhaust pulses, fewer pops');
});

test('burble_synth: the pops soften as the burble dies away', () => {
    const POP_PEAK_MS = 10, LAST = 0.25;                                // the burble's last quarter
    const loudestLate = Math.sqrt(Math.pow(LAST, SYNTH.ENVELOPE_POWER)); // a pop's gain there at most, of one at the start
    const early = [], late = [];
    let lateFrom = 0;
    SEEDS.forEach((seed) => {
        const l = lift(seed, 6000, 1, SYNTH.LENGTH_MS[1]);
        lateFrom = ms(l.synth.duration) * (1 - LAST);
        l.at.forEach((t) => {
            const from = samplesOf(t), peak = peakOf(l.left.subarray(from, from + samplesOf(POP_PEAK_MS)));
            if (t < DENSE_MS) early.push(peak);
            else if (t > lateFrom) late.push(peak);
        });
    });
    say('    6000 rpm: mean pop peak in the first ' + DENSE_MS + ' ms ' + mean(early).toFixed(3) + ' (' + early.length + ' pops), after ' +
        lateFrom.toFixed(0) + ' ms ' + mean(late).toFixed(3) + ' (' + late.length + ' pops); played at most ' + loudestLate.toFixed(2) + ' of the start');
    assert.ok(late.length > 0, 'it still pops in its last quarter');
    assert.ok(mean(late) < mean(early) * loudestLate, 'softer late');
});

test('burble_synth: never the same pop twice in a row; bangs only under load, and louder', () => {
    const two = { rate: GRAINS.rate, small: [GRAINS.small[0], GRAINS.small[1]], big: GRAINS.big };
    const played = (seed, strength, o) => {
        const synth = synthOf(seed, Object.assign({ grains: two }, o));
        synth.start({ rpm: 6000, strength });
        render(synth, DENSE_MS);
        return synth.voices.filter((v) => v.samples).map((v) => ({ gain: v.gain, kind: v.samples === two.small[0] ? 'a' : v.samples === two.small[1] ? 'b' : 'BANG' }));
    };
    const calm = SEEDS.map((seed) => played(seed, 0).map((p) => p.kind));
    const calmPops = calm.reduce((m, c) => m + c.length, 0);
    say('    strength 0, two small pops: ' + calm.map((c) => c.join('')).join(' ') + ' (' + calmPops + ')');
    assert.ok(calmPops > 3 * SEEDS.length, 'enough pops to tell');
    calm.forEach((c, k) => {
        assert.ok(c.length < SYNTH.VOICES, 'seed ' + SEEDS[k] + ': every pop still in a voice, in order');
        assert.ok(c.every((p, i) => i === 0 || p !== c[i - 1]), 'seed ' + SEEDS[k] + ': alternating');
        assert.strictEqual(c.indexOf('BANG'), -1, 'seed ' + SEEDS[k] + ': no bang without load');
    });
    const loaded = [].concat.apply([], STAT_SEEDS.map((seed) => played(seed, 1, { length: HELD_ENVELOPE })));
    const bangs = loaded.filter((p) => p.kind === 'BANG').map((p) => p.gain), pops = loaded.filter((p) => p.kind !== 'BANG').map((p) => p.gain);
    say('    strength 1: ' + bangs.length + ' bangs in ' + loaded.length + ' pops (BANG_P ' + SYNTH.BANG_P + '), mean gain ' +
        mean(bangs).toFixed(3) + ' vs ' + mean(pops).toFixed(3));
    assert.ok(bangs.length > 0, 'bangs under load');
    assert.ok(mean(bangs) > mean(pops) * 1.25, 'a bang is louder');
});

test('burble_synth: each pop its own speed (within PITCH) and loudness (log-normal, AMP_SPREAD)', () => {
    const pops = [].concat.apply([], SEEDS.map((seed) => {
        const synth = synthOf(seed, { length: HELD_ENVELOPE });
        synth.start({ rpm: 6000, strength: 1 });
        render(synth, DENSE_MS);
        return synth.voices.filter((v) => v.samples && GRAINS.small.indexOf(v.samples) >= 0);
    }));
    const speeds = pops.map((v) => v.step / (GRAINS.rate / RATE)), logGains = pops.map((v) => Math.log(v.gain / SYNTH.POP_LEVEL));
    const sd = (xs) => Math.sqrt(mean(xs.map((x) => (x - mean(xs)) * (x - mean(xs)))));
    say('    ' + pops.length + ' pops: speed ' + Math.min.apply(null, speeds).toFixed(3) + '-' + Math.max.apply(null, speeds).toFixed(3) +
        ', log-gain mean ' + mean(logGains).toFixed(2) + ' sd ' + sd(logGains).toFixed(2) + ' (AMP_SPREAD ' + SYNTH.AMP_SPREAD + ')');
    assert.ok(speeds.every((s) => s >= SYNTH.PITCH[0] && s <= SYNTH.PITCH[1]), 'within PITCH');
    assert.ok(Math.max.apply(null, speeds) - Math.min.apply(null, speeds) > (SYNTH.PITCH[1] - SYNTH.PITCH[0]) * 0.8, 'across PITCH');
    assert.ok(Math.abs(mean(logGains)) < 0.15, 'centred on POP_LEVEL');
    assert.ok(Math.abs(sd(logGains) - SYNTH.AMP_SPREAD) < 0.1, 'spread by AMP_SPREAD');
});

test('burble_synth: playing a pop slower or faster adds nothing: a 3 kHz pop stays 3 kHz, the rest 30 dB down', () => {
    const TONE_HZ = 3000, TONE_MS = 200, FADE_SAMPLES = 24, CLEAN_DB = -30;
    const tone = new Float32Array(samplesOf(TONE_MS) * GRAINS.rate / RATE);
    for (let i = 0; i < tone.length; i++) tone[i] = Math.sin(2 * Math.PI * TONE_HZ * i / GRAINS.rate) * Math.min(1, i / FADE_SAMPLES, (tone.length - 1 - i) / FADE_SAMPLES);
    const synth = synthOf(1, { grains: { rate: GRAINS.rate, small: [tone, tone], big: [tone] } });
    synth.start({ rpm: 4500, strength: 0.3 });
    const out = render(synth, MS_PER_S);
    const shares = bandShares(out.left, RATE), toneBand = BANDS.findIndex((b) => b[0] <= TONE_HZ && TONE_HZ < b[1]);
    say('    dB per band: ' + shares.map((v, i) => BANDS[i][0] + '-' + BANDS[i][1] + ' ' + (10 * Math.log10(v)).toFixed(0)).join(', '));
    shares.forEach((v, i) => { if (i !== toneBand) assert.ok(10 * Math.log10(v) < CLEAN_DB, BANDS[i].join('-') + ' Hz: ' + (10 * Math.log10(v)).toFixed(1) + ' dB'); });
});

test('burble_synth: idle does no filter work (it runs all the time on the head unit): before a start, and once rung out', () => {
    const synth = synthOf(5);
    let calls = 0;
    [synth.cabin, synth.left, synth.right].forEach((f) => { const process = f.process.bind(f); f.process = (x) => { calls++; return process(x); }; });
    render(synth, MS_PER_S);
    const before = calls;
    synth.start({ rpm: 5000, strength: 1 });
    render(synth, DENSE_MS);
    synth.stop();
    render(synth, TAIL_MS);
    const busy = calls;
    render(synth, MS_PER_S);
    say('    filter calls: idle before ' + before + ', lift-off and ring-out ' + busy + ', idle after ' + (calls - busy));
    assert.strictEqual(before, 0, 'idle before');
    assert.ok(busy > 0, 'working while it sounds');
    assert.strictEqual(calls - busy, 0, 'idle after');
});

test('burble_synth: stop() fades the pops out at once and rings out to exact silence by RELEASE_MS + RINGOUT_MS', () => {
    const silentFrom = samplesOf(SYNTH.RELEASE_MS + SYNTH.RINGOUT_MS) + 1;
    const fading = SEEDS.map((seed) => {
        const synth = synthOf(seed);
        synth.start({ rpm: 5500, strength: 1 });
        render(synth, 300);
        const sounding = synth.voices.filter((v) => v.active).length;
        synth.stop();
        const after = render(synth, TAIL_MS);
        const late = onsets(after.left, RATE).map(ms).filter((t) => t > POP_RING_MS);
        const end = after.left.subarray(silentFrom);
        say('    seed ' + seed + ': ' + sounding + ' pops sounding at stop; after: ' + late.length + ' onsets later than ' + POP_RING_MS +
            ' ms, ' + end.filter((x) => x !== 0).length + ' non-zero samples after ' + ms(silentFrom).toFixed(0) + ' ms');
        assert.strictEqual(late.length, 0, 'seed ' + seed + ': no crack after the throttle is back');
        assert.ok(end.every((x) => x === 0), 'seed ' + seed + ': silent');
        return sounding;
    });
    assert.ok(fading.filter((n) => n > 0).length > SEEDS.length / 2, 'most stops had pops sounding to fade');
});

test('burble_synth: stop() fades a pop down over RELEASE_MS, no click: a held tone falls smoothly to nothing', () => {
    const TONE_HZ = 200, TONE_MS = 2000, PLAY_MS = 300, SLICE_MS = 10, GONE_MS = [40, 60];
    const QUIET = 0.15;                 // strength that keeps the pop below the limiter: its fade, not tanh's, is measured
    const sum = (xs) => xs.reduce((m, x) => m + x, 0);
    const lagMs = Math.max(sum(SYNTH.LEFT_MS), sum(SYNTH.RIGHT_MS));   // the diffuser's allpasses delay what they pass
    const tone = new Float32Array(samplesOf(TONE_MS) * GRAINS.rate / RATE);
    for (let i = 0; i < tone.length; i++) tone[i] = Math.sin(2 * Math.PI * TONE_HZ * i / GRAINS.rate);
    const synth = synthOf(1, { grains: { rate: GRAINS.rate, small: [tone, tone.slice()], big: [tone.slice()] }, density: 0 });
    synth.start({ rpm: 5000, strength: QUIET });
    const held = render(synth, PLAY_MS).left;
    synth.stop();
    const after = render(synth, lagMs + GONE_MS[1]).left;
    const level = (a, fromMs, toMs) => rms(a.subarray(samplesOf(fromMs), samplesOf(toMs)));
    const before = level(held, PLAY_MS - 2 * SLICE_MS, PLAY_MS);
    const slices = [0, 1, 2].map((k) => level(after, lagMs + k * SLICE_MS, lagMs + (k + 1) * SLICE_MS) / before);
    const gone = level(after, lagMs + GONE_MS[0], lagMs + GONE_MS[1]) / before;
    say('    level after stop (+' + lagMs.toFixed(1) + ' ms through the diffuser), share of before: ' +
        slices.map((s, k) => k * SLICE_MS + '-' + (k + 1) * SLICE_MS + ' ms ' + s.toFixed(2)).join(', ') + ', ' + GONE_MS.join('-') + ' ms ' + gone.toFixed(3));
    assert.ok(slices[0] > 0.7, 'no cut at stop');
    assert.ok(slices[0] > slices[1] && slices[1] > slices[2], 'falling');
    assert.ok(gone < 0.05, 'gone after RELEASE_MS');
});

test('burble_synth: a lift-off right after stop() pops in full, even in a voice that was fading', () => {
    const LONG_POP_MS = 2000, BUSY_MS = 3000, AFTER_MS = 100;
    const long = new Float32Array(samplesOf(LONG_POP_MS) * GRAINS.rate / RATE).fill(0.5);
    const synth = synthOf(2, { grains: { rate: GRAINS.rate, small: [long, long.slice()], big: [long.slice()] }, length: 10 });
    synth.start({ rpm: 6000, strength: 1 });
    render(synth, BUSY_MS);
    const busy = synth.voices.filter((v) => v.active).length;
    synth.stop();
    synth.start({ rpm: 6000, strength: 1 });
    const popVoice = synth.voices[(synth.next + SYNTH.VOICES - 1) % SYNTH.VOICES];
    render(synth, AFTER_MS);
    say('    before stop ' + busy + ' of ' + SYNTH.VOICES + ' voices sounding; ' + AFTER_MS + ' ms after the new lift-off its pop is ' + (popVoice.active ? 'sounding' : 'gone'));
    assert.strictEqual(busy, SYNTH.VOICES, 'every voice was sounding (and so fading)');
    assert.ok(popVoice.active, 'the new pop is not faded with the old ones');
});

test('burble_synth: the settings: length 2 pops longer, density 0.5 fewer, density 0 only the lift-off\'s own pop', () => {
    const lastPop = (o) => mean(SEEDS.map((seed) => { const l = lift(seed, 4500, 1, 2 * SYNTH.LENGTH_MS[1], o); return l.at.length ? l.at[l.at.length - 1] : 0; }));
    const normal = lastPop({ length: 1 }), long = lastPop({ length: 2 });
    say('    last pop: length 1 ' + normal.toFixed(0) + ' ms, length 2 ' + long.toFixed(0) + ' ms');
    assert.ok(long > normal * 1.5);
    const count = (density) => mean(STAT_SEEDS.map((seed) => lift(seed, 4500, 1, SYNTH.LENGTH_MS[1] + TAIL_MS, { density }).pops));
    const full = count(1), half = count(0.5);
    say('    pops fired in a whole lift-off: density 1 ' + full.toFixed(1) + ', density 0.5 ' + half.toFixed(1));
    assert.ok(half < full * 0.65, 'about half the pops');
    const alone = lift(1, 6000, 1, SYNTH.LENGTH_MS[1], { density: 0 });
    const rest = alone.left.subarray(samplesOf(TAIL_MS));
    say('    density 0: first pop ' + alone.at[0].toFixed(1) + ' ms, rms after ' + TAIL_MS + ' ms ' + rms(rest).toExponential(1) + ' (the lift-off still running)');
    assert.ok(alone.at[0] < FIRST_POP_MS, 'the lift-off pops');
    assert.ok(rms(rest) < 1e-6, 'nothing after it');
});

test('burble_synth: rendering in 20 ms blocks equals one go; the seed decides the pops', () => {
    const block = samplesOf(SAMPLE_MS), total = 100;
    const whole = synthOf(9), parts = synthOf(9);
    whole.start({ rpm: 5000, strength: 0.9 });
    parts.start({ rpm: 5000, strength: 0.9 });
    const a = render(whole, total * SAMPLE_MS);
    const left = new Float32Array(total * block), right = new Float32Array(total * block);
    for (let i = 0; i < total; i++) parts.render(left.subarray(i * block, (i + 1) * block), right.subarray(i * block, (i + 1) * block));
    const differ = a.left.findIndex((x, i) => x !== left[i]), differRight = a.right.findIndex((x, i) => x !== right[i]);
    say('    ' + total + ' blocks of ' + block + ' samples: first difference at ' + differ + ' / ' + differRight);
    assert.strictEqual(differ, -1);
    assert.strictEqual(differRight, -1);
    const other = synthOf(10);
    other.start({ rpm: 5000, strength: 0.9 });
    const c = render(other, total * SAMPLE_MS);
    say('    seed 9 vs seed 10: onsets ' + onsets(a.left, RATE).length + ' vs ' + onsets(c.left, RATE).length);
    assert.ok(a.left.some((x, i) => x !== c.left[i]), 'another seed, other pops');
});

/* ---------------- shared ---------------- */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'burbles-'));
const UNTIL_MS = 4000;
const UNTIL_STEP_MS = 5;
const TEST_POLL_MS = 5;             // overlay_route.js' and link.js' waits, short for the tests

/** Waits until cond() holds; fails after UNTIL_MS saying what it waited for. */
function until(cond, what) {
    const end = Date.now() + UNTIL_MS;
    return new Promise((resolve, reject) => {
        (function look() {
            if (cond()) return resolve();
            if (Date.now() > end) return reject(new Error('waited ' + UNTIL_MS + ' ms for ' + what));
            setTimeout(look, UNTIL_STEP_MS);
        })();
    });
}

/* ---------------- ring.js ---------------- */

// a ring like CarPlay's: 16 periods of 256 frames, S16 stereo, the header at byte 64 after the class name, the
// samples GAP bytes after it, TAIL bytes after them
const RING = { period: 256, periods: 16, channels: STEREO, format: S16, sampleBytes: 2, at: 64, gap: 16, tail: 0, read: 0, write: 0, level: 0 };
const FLOAT32 = 1;
const MUSIC = 1000;                 // CarPlay's music in the tests: a constant, so any change shows
const MIX_FRAMES = 1024;
const GUARD_FRAMES = 512;           // RING's guard: its period is shorter than GUARD.MIN_FRAMES

/** A ring file laid out as SmartX does, with o's fields over RING's: { file, frames, data, l }. */
function ringFile(name, o) {
    const l = Object.assign({}, RING, o), frames = l.period * l.periods;
    const data = l.at + HEADER.BYTES + l.gap, file = path.join(TMP, name);
    const b = Buffer.alloc(data + frames * l.channels * l.sampleBytes + l.tail);
    b.write('IasAudio' + HEADER.NAME, 0);
    [[FIELD.PERIOD, l.period], [FIELD.PERIODS, l.periods], [FIELD.CHANNELS, l.channels], [FIELD.READ, l.read],
        [FIELD.WRITE, l.write], [FIELD.FORMAT, l.format], [FIELD.SAMPLE_BYTES, l.sampleBytes], [FIELD.LEVEL, l.level],
        [FIELD.DATA, data - l.at - FIELD.DATA]].forEach((f) => b.writeUInt32LE(f[1], l.at + f[0]));
    b[l.at + FIELD.SHARED] = b[l.at + FIELD.INITIALISED] = 1;
    fs.writeFileSync(file, b);
    return { file, frames, data, l };
}

/** Changes ring file r in place (the same inode, as CarPlay and SmartX do): fn(bytes). */
function edit(r, fn) {
    const b = fs.readFileSync(r.file);
    fn(b);
    const fd = fs.openSync(r.file, 'r+');
    fs.writeSync(fd, b, 0, b.length, 0);
    fs.closeSync(fd);
}

const sampleAt = (r, plane, frame) => r.data + (plane * r.frames + frame) * r.l.sampleBytes;
const head = (b, r, field) => b.readUInt32LE(r.l.at + field);

/** CarPlay writes n frames of value into both planes at its write offset and moves it and the level on. */
function carplay(r, n, value) {
    edit(r, (b) => {
        const w = head(b, r, FIELD.WRITE);
        for (let plane = 0; plane < STEREO; plane++) for (let i = 0; i < n; i++) b.writeInt16LE(value, sampleAt(r, plane, (w + i) % r.frames));
        b.writeUInt32LE((w + n) % r.frames, r.l.at + FIELD.WRITE);
        b.writeUInt32LE(head(b, r, FIELD.LEVEL) + n, r.l.at + FIELD.LEVEL);
    });
}

/** SmartX reads n frames: its read offset on, the level down. */
function smartx(r, n) {
    edit(r, (b) => {
        b.writeUInt32LE((head(b, r, FIELD.READ) + n) % r.frames, r.l.at + FIELD.READ);
        b.writeUInt32LE(head(b, r, FIELD.LEVEL) - n, r.l.at + FIELD.LEVEL);
    });
}

/** n samples of a plane from frame from on. */
function samples(r, plane, from, n) {
    const b = fs.readFileSync(r.file), out = [];
    for (let i = 0; i < n; i++) out.push(b.readInt16LE(sampleAt(r, plane, (from + i) % r.frames)));
    return out;
}

test('headersIn: the one header in a ring file as SmartX lays it out, wherever it sits', () => {
    [64, 136, 1024].forEach((at) => {
        const r = ringFile('at' + at, { at, read: 100, write: 400, level: 300 });
        const found = headersIn(fs.readFileSync(r.file));
        say('    header at ' + at + ': found at ' + found.map((f) => f.at + ' (' + f.header.periods + ' x ' + f.header.period + ', samples at ' + f.header.data + ')').join(', '));
        assert.strictEqual(found.length, 1);
        assert.strictEqual(found[0].at, at);
        assert.deepStrictEqual([found[0].header.read, found[0].header.write, found[0].header.level, found[0].header.frames, found[0].header.data],
            [100, 400, 300, RING.period * RING.periods, r.data]);
    });
});

test('headerAt: nothing fits unless everything does: flags, sizes, format, offsets, the samples inside the file', () => {
    const r = ringFile('fit', { write: 100, level: 100 }), good = fs.readFileSync(r.file), at = r.l.at;
    assert.ok(headerAt(good, at, good.length), 'the ring as laid out fits');
    const u32 = (field, v) => (b) => b.writeUInt32LE(v, at + field);
    const breaks = [
        ['not shared', (b) => { b[at + FIELD.SHARED] = 0; }],
        ['not initialised', (b) => { b[at + FIELD.INITIALISED] = 0; }],
        ['a reading flag of 2', (b) => { b[at + FIELD.READING] = 2; }],
        ['a writing flag of 2', (b) => { b[at + FIELD.WRITING] = 2; }],
        ['a period of 8 frames', u32(FIELD.PERIOD, 8)],
        ['a period of 32768 frames', u32(FIELD.PERIOD, 32768)],
        ['1 period', u32(FIELD.PERIODS, 1)],
        ['0 channels', u32(FIELD.CHANNELS, 0)],
        ['33 channels', u32(FIELD.CHANNELS, 33)],
        ['a limit of 65', u32(FIELD.LIMIT, 65)],
        ['format 4', u32(FIELD.FORMAT, 4)],
        ['S16 with 4 bytes a sample', u32(FIELD.SAMPLE_BYTES, 4)],
        ['the read offset at the ring\'s end', u32(FIELD.READ, r.frames)],
        ['the write offset at the ring\'s end', u32(FIELD.WRITE, r.frames)],
        ['a level over the ring\'s size', u32(FIELD.LEVEL, r.frames + 1)],
        ['the samples before the file', (b) => b.writeInt32LE(-1, at + FIELD.DATA + 4)],
        ['the samples past its end', u32(FIELD.DATA, r.data - at - FIELD.DATA + 4)],
        ['the samples not 4-aligned', u32(FIELD.DATA, r.data - at - FIELD.DATA + 2)],
    ];
    breaks.forEach((c) => {
        const b = Buffer.from(good);
        c[1](b);
        say('    ' + c[0] + ': ' + headerAt(b, at, b.length));
        assert.strictEqual(headerAt(b, at, b.length), null, c[0]);
    });
});

test('Ring.open: takes S16 stereo with exactly one header; says why it refuses anything else', () => {
    const r = ringFile('open', { period: 1024, periods: 4 }), ring = Ring.open(r.file);
    say('    ' + ring.layout.periods + ' x ' + ring.layout.period + ' frames: guard ' + ring.guard);
    assert.strictEqual(ring.frames, 4096);
    assert.strictEqual(ring.guard, 1024, 'a period longer than GUARD.MIN_FRAMES is the guard');
    ring.close();
    const small = Ring.open(ringFile('small', { period: 128, periods: 4 }).file);
    say('    4 x 128 frames: guard ' + small.guard);
    assert.strictEqual(small.guard, 256, 'never more than half the ring');
    small.close();
    const tiny = path.join(TMP, 'tiny');
    fs.writeFileSync(tiny, Buffer.alloc(512));
    const unnamed = ringFile('unnamed');
    edit(unnamed, (b) => b.fill(0x20, 0, unnamed.l.at));
    const twice = ringFile('twice', { tail: 256 });
    edit(twice, (b) => {
        b.copy(b, twice.l.at + 64, twice.l.at, twice.l.at + HEADER.BYTES);
    });
    const refused = [
        ['a file of 512 bytes', tiny, 'bytes'],
        ['no class name in it', unnamed.file, HEADER.NAME],
        ['two places that fit', twice.file, '2 places'],
        ['float32 samples', ringFile('float', { format: FLOAT32, sampleBytes: 4 }).file, 'not S16'],
        ['mono', ringFile('mono', { channels: 1 }).file, '1 channels'],
    ];
    refused.forEach((c) => assert.throws(() => Ring.open(c[1]), (e) => {
        say('    ' + c[0] + ': ' + e.message);
        return e instanceof RingError && e.message.indexOf(c[2]) >= 0;
    }, c[0]));
    assert.throws(() => Ring.open(path.join(TMP, 'no-such-ring')), (e) => {
        say('    no file (CarPlay not connected): ' + e.code);
        return e.code === 'ENOENT';
    });
});

test('Ring.state: CarPlay\'s and SmartX\'s offsets; a header that changed or offsets outside the ring are errors', () => {
    const r = ringFile('state', { read: 100, write: 600, level: 500 }), ring = Ring.open(r.file);
    assert.deepStrictEqual(ring.state(), { read: 100, write: 600, level: 500 });
    carplay(r, 256, MUSIC);
    smartx(r, 200);
    say('    CarPlay wrote 256, SmartX read 200: ' + JSON.stringify(ring.state()));
    assert.deepStrictEqual(ring.state(), { read: 300, write: 856, level: 556 });
    edit(r, (b) => b.writeUInt32LE(10, r.l.at + FIELD.LEVEL));
    say('    a level that does not add up (read while it was updated, every time): ' + JSON.stringify(ring.state()));
    assert.deepStrictEqual(ring.state(), { read: 300, write: 856, level: 10 });
    edit(r, (b) => b.writeUInt32LE(RING.period * 2, r.l.at + FIELD.PERIOD));
    assert.throws(() => ring.state(), (e) => e instanceof RingError && /header changed/.test(e.message) && say('    ' + e.message) === undefined);
    edit(r, (b) => {
        b.writeUInt32LE(RING.period, r.l.at + FIELD.PERIOD);
        b.writeUInt32LE(r.frames, r.l.at + FIELD.WRITE);
    });
    assert.throws(() => ring.state(), (e) => e instanceof RingError && /outside the ring/.test(e.message) && say('    ' + e.message) === undefined);
    ring.close();
});

test('Ring.toMix: the frames CarPlay wrote since the last look, but none SmartX may be reading (the guard)', () => {
    const r = ringFile('tomix'), ring = Ring.open(r.file);
    assert.strictEqual(ring.guard, GUARD_FRAMES);
    const cases = [
        ['1024 written, 2048 unread', { read: 0, write: 2048, level: 2048 }, 1024, { late: 0, start: 1024, count: 1024 }],
        ['1024 written, SmartX 700 behind', { read: 1348, write: 2048, level: 700 }, 1024, { late: 836, start: 1860, count: 188 }],
        ['1024 written, SmartX within the guard', { read: 1648, write: 2048, level: 400 }, 1024, { late: 1024, start: 2048, count: 0 }],
        ['nothing new', { read: 0, write: 2048, level: 2048 }, 2048, { late: 0, start: 2048, count: 0 }],
        ['across the ring\'s end', { read: 3000, write: 200, level: 1296 }, 3800, { late: 0, start: 3800, count: 496 }],
    ];
    cases.forEach((c) => {
        const got = ring.toMix(c[1], c[2]);
        say('    ' + c[0] + ': ' + JSON.stringify(got));
        assert.deepStrictEqual(got, c[3], c[0]);
    });
    ring.close();
});

test('spans: a stretch of the ring as the parts that do not wrap', () => {
    assert.deepStrictEqual(spans(100, 50, 4096), [{ from: 100, offset: 0, count: 50 }]);
    assert.deepStrictEqual(spans(4046, 50, 4096), [{ from: 4046, offset: 0, count: 50 }]);
    assert.deepStrictEqual(spans(4056, 100, 4096), [{ from: 4056, offset: 0, count: 40 }, { from: 0, offset: 40, count: 60 }]);
    say('    4056 + 100 of 4096: ' + JSON.stringify(spans(4056, 100, 4096)));
});

test('mixSample: music and pops add up exactly below KNEE; above it they bend softly into full scale, never past it', () => {
    assert.strictEqual(mixSample(MUSIC, 0.1), Math.round(MUSIC + 0.1 * FULL_SCALE));
    assert.strictEqual(mixSample(-MUSIC, -0.1), -Math.round(MUSIC + 0.1 * FULL_SCALE));
    assert.strictEqual(mixSample(0, KNEE), Math.round(KNEE * FULL_SCALE));
    let last = mixSample(0, KNEE);
    const shown = [];
    for (let x = KNEE + 0.05; x <= 3; x += 0.05) {
        const y = mixSample(0, x);
        assert.ok(y >= last && y <= FULL_SCALE, x.toFixed(2) + ' -> ' + y);
        assert.strictEqual(mixSample(0, -x), -y, 'symmetric');
        shown.push(x.toFixed(2) + ':' + y);
        last = y;
    }
    say('    0.90:' + mixSample(0, KNEE) + ' ' + shown.filter((s, i) => i % 6 === 0).join(' '));
    assert.ok(mixSample(0, KNEE + 1e-6) - mixSample(0, KNEE) <= 1, 'no step at the knee');
    assert.ok(mixSample(FULL_SCALE, 1) <= FULL_SCALE && mixSample(-FULL_SCALE - 1, -1) >= -FULL_SCALE, 'full-scale music and a full pop');
});

test('Ring.add: the pops go into both planes from start on, across the ring\'s end; nothing else changes', () => {
    const r = ringFile('add');
    carplay(r, r.frames, MUSIC);
    const ring = Ring.open(r.file), before = fs.readFileSync(r.file);
    const n = 100, start = r.frames - 40;
    const left = new Float32Array(n).fill(0.25), right = new Float32Array(n).fill(-0.25);
    ring.add(start, left, right);
    ring.close();
    const after = fs.readFileSync(r.file);
    const mixed = new Set();
    for (let plane = 0; plane < STEREO; plane++) for (let i = 0; i < n; i++) {
        const at = sampleAt(r, plane, (start + i) % r.frames);
        assert.strictEqual(after.readInt16LE(at), mixSample(MUSIC, plane ? -0.25 : 0.25), 'plane ' + plane + ' frame ' + (start + i) % r.frames);
        mixed.add(at).add(at + 1);
    }
    let changed = 0;
    for (let i = 0; i < after.length; i++) if (!mixed.has(i) && after[i] !== before[i]) changed++;
    say('    frames ' + start + '..' + (start + n - 1 - r.frames) + ' (wrapped): left ' + samples(r, 0, start, 3) + '..., right ' + samples(r, 1, start, 3) + '...; other bytes changed: ' + changed);
    assert.strictEqual(changed, 0);
});

test('Ring.replaced: not for its own file; once the channel is set up anew (another file at the path) or gone', () => {
    const r = ringFile('replaced'), ring = Ring.open(r.file);
    assert.strictEqual(ring.replaced(), false);
    const anew = ringFile('replaced-new');
    fs.renameSync(anew.file, r.file);
    say('    set up anew: ' + ring.replaced());
    assert.strictEqual(ring.replaced(), true);
    fs.unlinkSync(r.file);
    say('    gone: ' + ring.replaced());
    assert.strictEqual(ring.replaced(), true);
    ring.close();
});

/* ---------------- audiod.js ---------------- */

const { Audiod, AUDIOD } = audiod;
const CONFIG = (armed, more) => Object.assign({ op: 'config', armed, volume: 1, length: 1, density: 1, bass: 0 }, more);
const LIFT_OFF = { op: 'start', rpm: 5000, strength: 1 };
const OVERLAY_FRAMES = 480;
// player.py's side of the pipe: asks for argv[3] frames twice and saves what came to argv[2]
const FAKE_PLAYER = path.join(TMP, 'fake_player.js');
fs.writeFileSync(FAKE_PLAYER, [
    '\'use strict\';',
    'const fs = require(\'fs\');',
    'const frames = Number(process.argv[3]);',
    'let got = Buffer.alloc(0);',
    'process.stdout.write(\'need \' + frames + \'\\nneed \' + frames + \'\\n\');',
    'process.stdin.on(\'data\', (d) => { got = Buffer.concat([got, d]); if (got.length >= frames * 4) fs.writeFileSync(process.argv[2], got); });',
].join('\n'));
const FAILING_PLAYER_EXIT = 3;

/** An Audiod on ringPath with player command, on a clock the test moves; what it logs said and kept in logs. */
function audiodOn(ringPath, player, clock, logs = []) {
    const log = (t) => {
        logs.push(t);
        say('      audiod: ' + t);
    };
    return new Audiod({ ringFile: ringPath, player: player || [process.execPath, '-e', ''], grains: GRAINS, log, now: () => clock.now });
}

test('parseMessage: the app\'s five messages; anything else refused, saying why', () => {
    const LOUDEST = audiod.MESSAGES.config.volume[1], BASSIEST = audiod.MESSAGES.config.bass[1];
    const good = [CONFIG(true), CONFIG(false, { volume: 0.25, length: 2, density: 0 }), CONFIG(true, { volume: LOUDEST, bass: BASSIEST }), LIFT_OFF,
        { op: 'rpm', rpm: 3000 }, { op: 'stop', why: 'throttle' }, { op: 'overlay', connected: true }];
    good.forEach((m) => assert.deepStrictEqual(audiod.parseMessage(JSON.stringify(m)), m));
    const bad = ['{"op":"play"}', '{"op":"hasOwnProperty"}', 'null', '5', JSON.stringify(CONFIG('yes')), JSON.stringify(CONFIG(true, { volume: LOUDEST + 1 })),
        JSON.stringify(CONFIG(true, { bass: BASSIEST + 1 })), JSON.stringify(CONFIG(true, { bass: undefined })),
        JSON.stringify({ op: 'start', rpm: 5000 }), JSON.stringify({ op: 'start', rpm: 5000, strength: 2 }), JSON.stringify({ op: 'rpm', rpm: -1 }),
        JSON.stringify({ op: 'overlay', connected: 1 })];
    bad.forEach((line) => assert.throws(() => audiod.parseMessage(line), (e) => {
        say('    ' + e.message);
        return e instanceof audiod.ProtocolError;
    }, line));
    assert.throws(() => audiod.parseMessage('{"op":'), SyntaxError);
    assert.deepStrictEqual(Object.keys(audiod.MESSAGES).sort(), ['config', 'overlay', 'rpm', 'start', 'stop']);
});

test('chooseOutput: CarPlay music first, the centre speaker without it when connected and not resting, else nothing', () => {
    const O = audiod.OUTPUT;
    const cases = [
        [{ armed: false, music: true, overlay: true, playerResting: false }, O.NONE],
        [{ armed: true, music: true, overlay: true, playerResting: false }, O.MIX],
        [{ armed: true, music: false, overlay: true, playerResting: false }, O.OVERLAY],
        [{ armed: true, music: false, overlay: true, playerResting: true }, O.NONE],
        [{ armed: true, music: false, overlay: false, playerResting: false }, O.NONE],
    ];
    cases.forEach((c) => {
        say('    ' + JSON.stringify(c[0]) + ' -> ' + c[1]);
        assert.strictEqual(audiod.chooseOutput(c[0]), c[1]);
    });
});

test('s16: -1..1 times the volume as S16LE, rounded; above KNEE (volume over 1) bent softly into full scale, never wrapped', () => {
    const b = audiod.s16(Float32Array.from([0, 0.5, -0.5, 0.9]), 0.5);
    const got = [0, 1, 2, 3].map((i) => b.readInt16LE(i * 2));
    say('    [0, 0.5, -0.5, 0.9] x 0.5 -> ' + got);
    assert.deepStrictEqual(got, [0, Math.round(0.25 * FULL_SCALE), Math.round(-0.25 * FULL_SCALE), Math.round(0.45 * FULL_SCALE)]);
    const LOUDEST = audiod.MESSAGES.config.volume[1], samples = [0.4, 0.5, 0.55, 0.6, -0.6];
    const loud = audiod.s16(Float32Array.from(samples), LOUDEST), bent = samples.map((_, i) => loud.readInt16LE(i * 2));
    say('    ' + JSON.stringify(samples) + ' x ' + LOUDEST + ' -> ' + bent + ' (KNEE ' + Math.round(KNEE * FULL_SCALE) + ')');
    assert.strictEqual(bent[0], Math.round(samples[0] * LOUDEST * FULL_SCALE), 'below KNEE: as it is');
    assert.ok(bent[1] > KNEE * FULL_SCALE && bent[1] < bent[2] && bent[2] < bent[3] && bent[3] <= FULL_SCALE, 'above: louder is still louder, up to full scale');
    assert.strictEqual(bent[4], -bent[3], 'both ways alike');
});

test('app.json\'s settings are what audiod takes: every step and default of volume (in %), bass, length and density', () => {
    const PERCENT = 100;                // app.json's "%": main.js sends volume / PERCENT
    const settings = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8')).settings;
    ['volume', 'bass', 'length', 'density'].forEach((key) => {
        const s = settings.find((x) => x.key === key), scale = s.unit === '%' ? PERCENT : 1;
        say('    ' + key + ': ' + s.steps.join(', ') + ' ' + s.unit + ', default ' + s.default + '; audiod takes ' + audiod.MESSAGES.config[key].join('..'));
        assert.ok(s.steps.indexOf(s.default) >= 0, key + ': its default is one of its steps');
        s.steps.forEach((v) => {
            const m = CONFIG(true, { [key]: v / scale });
            assert.deepStrictEqual(audiod.parseMessage(JSON.stringify(m)), m, key + ' ' + v);
        });
    });
});

test('Audiod: CarPlay playing: the pops go into its music ahead of SmartX; music before them or within the guard stays', () => {
    const r = ringFile('audiod-mix'), clock = { now: 0 }, d = audiodOn(r.file, null, clock), statuses = [];
    d.onStatus((s) => statuses.push(s));
    d.message(CONFIG(true));
    clock.now += AUDIOD.TICK_MS;
    carplay(r, MIX_FRAMES, MUSIC);
    d.tick();
    say('    CarPlay plays: ' + JSON.stringify(statuses[statuses.length - 1]));
    assert.deepStrictEqual(statuses[statuses.length - 1], { op: 'status', music: true, output: audiod.OUTPUT.MIX, error: null });
    d.message(LIFT_OFF);
    clock.now += AUDIOD.TICK_MS;
    carplay(r, MIX_FRAMES, MUSIC);
    d.tick();
    const before = samples(r, 0, 0, MIX_FRAMES), left = samples(r, 0, MIX_FRAMES, MIX_FRAMES), right = samples(r, 1, MIX_FRAMES, MIX_FRAMES);
    const popped = left.filter((v) => v !== MUSIC).length;
    say('    before the lift-off: ' + before.filter((v) => v !== MUSIC).length + ' samples changed; after: ' + popped + ' of ' + MIX_FRAMES +
        ', left ' + Math.min.apply(null, left) + '..' + Math.max.apply(null, left));
    assert.ok(before.every((v) => v === MUSIC), 'music written before the lift-off is untouched');
    assert.ok(popped > 0, 'a lift-off pops at once');
    assert.ok(left.some((v, i) => v !== right[i]), 'left and right differ');
    assert.ok(left.concat(right).every((v) => Math.abs(v) <= FULL_SCALE));
    smartx(r, 2 * MIX_FRAMES - 100);
    carplay(r, 256, MUSIC);
    clock.now += AUDIOD.TICK_MS;
    d.tick();
    const guarded = samples(r, 0, 2 * MIX_FRAMES, 256);
    say('    SmartX 356 frames behind CarPlay (guard ' + GUARD_FRAMES + '): changed ' + guarded.filter((v) => v !== MUSIC).length);
    assert.ok(guarded.every((v) => v === MUSIC));
    d.close();
});

test('Audiod: mixing logs every MIX_LOG_MS what CarPlay wrote, its lead on SmartX, what was reachable, too late, popped', () => {
    const r = ringFile('audiod-mixlog'), clock = { now: 0 }, logs = [], d = audiodOn(r.file, null, clock, logs);
    const LOOKS = 4, STEP_MS = AUDIOD.MIX_LOG_MS / LOOKS, BLOCK = 256, AHEAD = 1024, WITHIN_GUARD = 300;
    const mixLines = () => logs.filter((l) => /^mix: /.test(l));
    const line = (o) => 'mix: CarPlay wrote ' + o.wrote + ' frames, ' + o.level + '..' + o.level + ' ahead of SmartX (guard ' + GUARD_FRAMES + '); ' +
        o.reachable + ' reachable, ' + o.late + ' too late, ' + o.popped + ' with pops; looks up to ' + o.gap + ' ms apart';
    const steadySecond = () => {
        for (let i = 0; i < LOOKS; i++) {
            clock.now += STEP_MS;
            carplay(r, BLOCK, MUSIC);
            smartx(r, BLOCK);
            d.tick();
        }
    };
    d.message(CONFIG(true));
    clock.now += AUDIOD.TICK_MS;
    carplay(r, AHEAD, MUSIC);
    d.tick();
    assert.strictEqual(d.output, audiod.OUTPUT.MIX);
    steadySecond();
    assert.strictEqual(mixLines().length, 1, 'one line after MIX_LOG_MS');
    say('    no lift-off: ' + mixLines()[0]);
    assert.strictEqual(mixLines()[0], line({ wrote: LOOKS * BLOCK, level: AHEAD, reachable: LOOKS * BLOCK, late: 0, popped: 0, gap: STEP_MS }));
    d.message(LIFT_OFF);
    steadySecond();
    const from = AHEAD + LOOKS * BLOCK;
    const changedBlocks = [0, 1, 2, 3].filter((b) => [0, 1].some((plane) => samples(r, plane, from + b * BLOCK, BLOCK).some((v) => v !== MUSIC))).length;
    const popped = Number(/(\d+) with pops/.exec(mixLines()[1])[1]);
    say('    a lift-off, CarPlay ' + AHEAD + ' ahead: ' + mixLines()[1] + ' (blocks changed in the ring: ' + changedBlocks + ')');
    assert.ok(popped >= changedBlocks * BLOCK && popped <= LOOKS * BLOCK && changedBlocks > 0, 'with pops: every block changed, none beyond what was reachable');
    assert.strictEqual(mixLines()[1], line({ wrote: LOOKS * BLOCK, level: AHEAD, reachable: LOOKS * BLOCK, late: 0, popped, gap: STEP_MS }));
    smartx(r, AHEAD - WITHIN_GUARD);
    steadySecond();
    say('    CarPlay ' + WITHIN_GUARD + ' ahead, within the guard: ' + mixLines()[2]);
    assert.strictEqual(mixLines()[2], line({ wrote: LOOKS * BLOCK, level: WITHIN_GUARD, reachable: 0, late: LOOKS * BLOCK, popped: 0, gap: STEP_MS }));
    clock.now += AUDIOD.MUSIC_GONE_MS;
    d.tick();
    say('    CarPlay stopped: ' + mixLines()[3] + '; output ' + d.output);
    assert.strictEqual(mixLines()[3], line({ wrote: 0, level: WITHIN_GUARD, reachable: 0, late: 0, popped: 0, gap: AUDIOD.MUSIC_GONE_MS }));
    assert.strictEqual(d.output, audiod.OUTPUT.NONE);
    clock.now += AUDIOD.MIX_LOG_MS;
    d.tick();
    assert.strictEqual(mixLines().length, 4, 'nothing logged once it no longer mixes');
    clock.now += STEP_MS;
    carplay(r, AHEAD - WITHIN_GUARD, MUSIC);
    d.tick();
    assert.strictEqual(d.output, audiod.OUTPUT.MIX, 'CarPlay plays again');
    steadySecond();
    say('    CarPlay again: ' + mixLines()[4]);
    assert.strictEqual(mixLines()[4], line({ wrote: LOOKS * BLOCK, level: AHEAD, reachable: LOOKS * BLOCK, late: 0, popped: 0, gap: STEP_MS }),
        'a new window: nothing from before it stopped');
    d.close();
});

test('Audiod: a settings change reaches the pops playing at once, and the next ones start with it', () => {
    const r = ringFile('audiod-settings'), clock = { now: 0 }, d = audiodOn(r.file, null, clock);
    const changed = { length: 2, density: 0.5, bass: audiod.MESSAGES.config.bass[1] };
    const of = (synth) => ({ length: synth.length, density: synth.density, bass: synth.bass });
    d.message(CONFIG(true));
    clock.now += AUDIOD.TICK_MS;
    carplay(r, MIX_FRAMES, MUSIC);
    d.tick();
    const playing = d.synth;
    d.message(CONFIG(true, changed));
    say('    while it plays: ' + JSON.stringify(of(playing)));
    assert.strictEqual(d.synth, playing, 'the same pops, not started anew');
    assert.deepStrictEqual(of(playing), changed);
    clock.now += AUDIOD.MUSIC_GONE_MS;
    d.tick();
    assert.strictEqual(d.synth, null, 'CarPlay stopped: no pops');
    clock.now += AUDIOD.TICK_MS;
    carplay(r, MIX_FRAMES, MUSIC);
    d.tick();
    say('    CarPlay again, new pops: ' + JSON.stringify(of(d.synth)));
    assert.notStrictEqual(d.synth, playing);
    assert.deepStrictEqual(of(d.synth), changed);
    d.close();
});

test('Audiod: CarPlay stops: no music after MUSIC_GONE_MS; the centre speaker once the app has it connected; S16 mono as asked', async () => {
    const r = ringFile('audiod-overlay'), clock = { now: 0 }, got = path.join(TMP, 'overlay.pcm');
    const d = audiodOn(r.file, [process.execPath, FAKE_PLAYER, got, String(OVERLAY_FRAMES)], clock), statuses = [];
    d.onStatus((s) => statuses.push(s));
    d.message(CONFIG(true, { volume: 0.5 }));
    carplay(r, MIX_FRAMES, MUSIC);
    clock.now += AUDIOD.TICK_MS;
    d.tick();
    assert.strictEqual(d.output, audiod.OUTPUT.MIX);
    clock.now += AUDIOD.MUSIC_GONE_MS - 1;
    d.tick();
    assert.strictEqual(d.output, audiod.OUTPUT.MIX, 'a gap shorter than MUSIC_GONE_MS is still music');
    clock.now += 1;
    d.tick();
    say('    ' + AUDIOD.MUSIC_GONE_MS + ' ms without CarPlay writing: ' + JSON.stringify(statuses[statuses.length - 1]));
    assert.deepStrictEqual(statuses[statuses.length - 1], { op: 'status', music: false, output: audiod.OUTPUT.NONE, error: null });
    d.message({ op: 'overlay', connected: true });
    assert.strictEqual(d.output, audiod.OUTPUT.OVERLAY);
    d.message(LIFT_OFF);
    await until(() => fs.existsSync(got), 'the player to get its frames');
    const pcm = fs.readFileSync(got), values = [];
    for (let i = 0; i < pcm.length; i += 2) values.push(pcm.readInt16LE(i));
    const peak = Math.max.apply(null, values.map(Math.abs));
    say('    the player asked for 2 x ' + OVERLAY_FRAMES + ' frames, got ' + pcm.length + ' bytes; peak ' + peak + ', nonzero ' + values.filter((v) => v).length);
    assert.strictEqual(pcm.length, 2 * OVERLAY_FRAMES * 2);
    assert.ok(peak > 0, 'the lift-off pops at once');
    assert.ok(peak <= Math.round(0.5 * FULL_SCALE), 'volume 0.5: no sample beyond half scale');
    const child = d.player.child, exited = new Promise((resolve) => child.on('exit', resolve));
    d.message({ op: 'overlay', connected: false });
    assert.strictEqual(d.output, audiod.OUTPUT.NONE);
    say('    disconnected: the player stopped by ' + await exited);
    d.close();
});

test('Audiod: an overlay player that fails is in the status, rests PLAYER_RETRY_MS, then starts again', async () => {
    const clock = { now: 0 }, statuses = [];
    const d = audiodOn(path.join(TMP, 'no-ring'), [process.execPath, '-e', 'process.exit(' + FAILING_PLAYER_EXIT + ')'], clock);
    d.onStatus((s) => statuses.push(s));
    d.message(CONFIG(true));
    d.message({ op: 'overlay', connected: true });
    assert.strictEqual(d.output, audiod.OUTPUT.OVERLAY);
    await until(() => d.status().error, 'the player to fail');
    say('    ' + JSON.stringify(d.status()));
    assert.deepStrictEqual(d.status(), { op: 'status', music: false, output: audiod.OUTPUT.NONE, error: 'the overlay player ended: exit code ' + FAILING_PLAYER_EXIT });
    clock.now += AUDIOD.PLAYER_RETRY_MS - 1;
    d.tick();
    assert.strictEqual(d.output, audiod.OUTPUT.NONE, 'resting');
    clock.now += 1;
    d.tick();
    say('    after ' + AUDIOD.PLAYER_RETRY_MS + ' ms: ' + JSON.stringify(d.status()));
    assert.deepStrictEqual(d.status(), { op: 'status', music: false, output: audiod.OUTPUT.OVERLAY, error: null });
    await until(() => d.status().error, 'the second player to fail');
    d.close();
});

test('Audiod: no CarPlay (no ring file) is no error; a ring it does not know is, until a good one shows up', () => {
    const clock = { now: 0 }, file = path.join(TMP, 'audiod-ring');
    const d = audiodOn(file, null, clock);
    d.message(CONFIG(true));
    say('    no ring file: ' + JSON.stringify(d.status()));
    assert.deepStrictEqual(d.status(), { op: 'status', music: false, output: audiod.OUTPUT.NONE, error: null });
    fs.renameSync(ringFile('audiod-ring-mono', { channels: 1 }).file, file);
    clock.now += AUDIOD.RING_RETRY_MS;
    d.tick();
    say('    a mono ring: ' + d.status().error);
    assert.ok(/1 channels/.test(d.status().error));
    const good = ringFile('audiod-ring-good');
    fs.renameSync(good.file, file);
    good.file = file;
    clock.now += AUDIOD.RING_RETRY_MS - 1;
    d.tick();
    assert.ok(d.status().error, 'looked at again only after RING_RETRY_MS');
    clock.now += 1;
    d.tick();
    carplay(good, MIX_FRAMES, MUSIC);
    clock.now += AUDIOD.TICK_MS;
    d.tick();
    say('    a good ring: ' + JSON.stringify(d.status()));
    assert.deepStrictEqual(d.status(), { op: 'status', music: true, output: audiod.OUTPUT.MIX, error: null });
    d.close();
});

test('Audiod: disarmed it lets go of the ring and plays nothing; the app gone (reset) disarms and forgets the overlay', () => {
    const r = ringFile('audiod-disarm'), clock = { now: 0 }, d = audiodOn(r.file, null, clock);
    d.message(CONFIG(true));
    carplay(r, MIX_FRAMES, MUSIC);
    clock.now += AUDIOD.TICK_MS;
    d.tick();
    assert.strictEqual(d.output, audiod.OUTPUT.MIX);
    d.message(CONFIG(false));
    say('    disarmed: output ' + d.output + ', ring ' + (d.ring ? 'open' : 'closed') + ', timer ' + (d.timer ? 'on' : 'off'));
    assert.deepStrictEqual([d.output, d.ring, d.timer], [audiod.OUTPUT.NONE, null, null]);
    d.message(CONFIG(true, { volume: 0.5 }));
    d.message({ op: 'overlay', connected: true });
    d.reset();
    say('    reset: armed ' + d.config.armed + ', overlay ' + d.overlay + ', volume kept ' + d.config.volume);
    assert.deepStrictEqual([d.config.armed, d.overlay, d.config.volume, d.output], [false, false, 0.5, audiod.OUTPUT.NONE]);
    d.close();
});

test('serve: the app gets the status at once, its lines reach Audiod, bad lines are said and dropped, its going resets', async () => {
    const sock = path.join(TMP, 'serve.sock'), clock = { now: 0 }, d = audiodOn(path.join(TMP, 'no-ring'), null, clock), logs = [], clients = new Set();
    d.onStatus((s) => clients.forEach((c) => c.write(JSON.stringify(s) + '\n')));
    const server = net.createServer((c) => audiod.serve(c, d, clients, (t) => logs.push(t)));
    await new Promise((resolve) => server.listen(sock, resolve));
    const lines = [], app = net.createConnection(sock);
    app.setEncoding('utf8');
    app.on('data', (x) => x.split('\n').filter((l) => l).forEach((l) => lines.push(JSON.parse(l))));
    await until(() => lines.length, 'the first status');
    say('    at once: ' + JSON.stringify(lines[0]));
    assert.deepStrictEqual(lines[0], d.status());
    app.write(JSON.stringify(CONFIG(true)) + '\nnot json\n{"op":"play"}\n' + JSON.stringify({ op: 'overlay', connected: true }).slice(0, 10));
    app.write(JSON.stringify({ op: 'overlay', connected: true }).slice(10) + '\n');
    await until(() => d.overlay && logs.length === 2, 'the lines');
    say('    said: ' + logs.join(' | '));
    assert.ok(d.config.armed && d.overlay, 'config and a message split over two writes arrived');
    assert.ok(/^app: /.test(logs[0]) && /unknown message/.test(logs[1]));
    app.end();
    await until(() => !d.config.armed && !d.overlay, 'the reset');
    say('    the app gone: armed ' + d.config.armed + ', overlay ' + d.overlay);
    server.close();
    d.close();
});

test('burbles-audiod ships what it runs: component.json lists every file audiod.js loads, the unit starts it from there', () => {
    const component = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'component.json'), 'utf8'));
    const files = component.files.map((f) => f.path);
    const loaded = [];
    const walk = (file) => {
        if (loaded.indexOf(file) >= 0) return;
        loaded.push(file);
        const src = fs.readFileSync(path.join(TOOL_DIR, file), 'utf8'), local = /require\('\.\/([\w-]+)'\)/g;
        let m;
        while ((m = local.exec(src))) walk(m[1] + '.js');
    };
    walk('audiod.js');
    const needed = loaded.concat(['grains.json', 'player.py', 'NOTICE']);
    say('    needed: ' + needed.join(', ') + '; listed: ' + files.join(', '));
    needed.forEach((f) => assert.ok(files.indexOf(f) >= 0, f + ' is not in component.json'));
    files.forEach((f) => assert.ok(fs.existsSync(path.join(TOOL_DIR, f)), f + ' is listed but not there'));
    const unit = fs.readFileSync(path.join(TOOL_DIR, component.units[0].name), 'utf8');
    assert.ok(unit.indexOf('ExecStart=/usr/bin/node /var/opt/' + component.id + '/current/audiod.js') >= 0, 'ExecStart');
    assert.ok(unit.indexOf('RuntimeDirectory=' + path.basename(path.dirname(AUDIOD.SOCKET))) >= 0, 'the socket\'s folder');
    const repo = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, '..', '..', 'mgu-repo.json'), 'utf8'));
    const app = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
    assert.strictEqual(repo.tools.find((t) => t.id === component.id).path, 'tools/' + component.id);
    assert.strictEqual(app.requires[component.id], component.version, 'the app requires this version of the service');
});

test('player.py: its own tests (test/burbles/test_player.py)', () => {
    const r = childProcess.spawnSync('python3', ['-I', path.join(__dirname, 'test_player.py')], { encoding: 'utf8' });
    say((r.stdout + r.stderr).trim().split('\n').map((l) => '    ' + l).join('\n'));
    assert.strictEqual(r.status, 0, 'test_player.py failed');
});

/* ---------------- link.js ---------------- */

test('link.js and audiod.js agree: the socket and the outputs', () => {
    say('    ' + LINK.SOCKET + '; ' + JSON.stringify(OUTPUT));
    assert.strictEqual(LINK.SOCKET, AUDIOD.SOCKET);
    assert.deepStrictEqual(OUTPUT, audiod.OUTPUT);
});

test('Link: not there yet is said once; then lines out, statuses in, null when the service goes, connected again', async () => {
    const retry = LINK.RETRY_MS, sock = path.join(TMP, 'link.sock'), warnings = [], statuses = [], received = [];
    LINK.RETRY_MS = TEST_POLL_MS;
    let ups = 0, conn = null;
    const link = new Link(sock, { info: () => {}, warn: (t) => warnings.push(t) });
    link.onUp(() => { ups++; });
    link.onStatus((s) => statuses.push(s));
    await new Promise((resolve) => setTimeout(resolve, TEST_POLL_MS * 10));
    say('    10 tries without the service: ' + warnings.length + ' warning: ' + warnings[0]);
    assert.strictEqual(warnings.length, 1);
    assert.strictEqual(link.up, false);
    link.send({ op: 'stop' });
    const server = net.createServer((c) => {
        conn = c;
        c.setEncoding('utf8');
        c.on('data', (x) => x.split('\n').filter((l) => l).forEach((l) => received.push(l)));
    });
    await new Promise((resolve) => server.listen(sock, resolve));
    await until(() => ups === 1 && conn, 'the link up');
    link.send({ op: 'stop' });
    conn.write('{"op":"status","music":true,"output":"mix","error":null}\n');
    await until(() => received.length && statuses.length, 'a line each way');
    say('    service got ' + received + '; app got ' + JSON.stringify(statuses));
    assert.deepStrictEqual(received, ['{"op":"stop"}'], 'nothing sent before it was up');
    assert.deepStrictEqual(statuses, [{ op: 'status', music: true, output: 'mix', error: null }]);
    conn.destroy();
    await until(() => ups === 2, 'connected again');
    say('    the service gone and back: statuses ' + JSON.stringify(statuses.slice(1)) + ', ups ' + ups);
    assert.deepStrictEqual(statuses.slice(1), [null]);
    link.close();
    server.close();
    LINK.RETRY_MS = retry;
});

/* ---------------- overlay_route.js ---------------- */

const OVERLAY_SOURCE_ID = 1048;
const FRONT_SINK_ID = 1024;
const LEFTOVER_ID = 7;
const FIRST_ID = 40;

/**
 * The AudioManager as ctx.signals shows it to the route: sources, a sink, its connections (a new one CS_CONNECTING,
 * CS_CONNECTED once looked at connectAfter times, as a wire number); errors by name, or by number with numeric. Every
 * call and the route's connected() in .log; .overlap when a call starts while one runs.
 */
function fakeAudioManager(o) {
    o = Object.assign({ sources: [[OVERLAY_SOURCE_ID, ROUTE.SOURCE], [1, 'FmDABCombined']], connections: [], connectAfter: 2, numeric: false }, o);
    const am = { log: [], connections: o.connections, nextId: FIRST_ID, running: false, overlap: false, refuse: false, proxies: 0 };
    const error = (name) => (o.numeric ? AM_ERROR[name] : name);
    const answer = (method, params) => {
        if (method === 'getListMainSources') return { listMainSources: o.sources.map((s) => ({ sourceID: s[0], name: s[1] })), amError: error('E_OK') };
        if (method === 'getListMainSinks') return { listMainSinks: [{ sinkID: FRONT_SINK_ID, name: ROUTE.SINK }], amError: error('E_OK') };
        if (method === 'getListMainConnections') {
            am.connections.forEach((c) => { if (++c.looks >= o.connectAfter) c.state = CONNECTION_STATE.CS_CONNECTED; });
            return { listConnections: am.connections.map((c) => ({ mainConnectionID: c.id, sourceID: c.source, sinkID: FRONT_SINK_ID, connectionState: c.state })), amError: error('E_OK') };
        }
        if (method === 'connect') {
            if (am.refuse) return { mainConnectionID: 0, amError: 'E_NOT_POSSIBLE' };
            am.connections.push({ id: am.nextId, source: params.sourceID, looks: 0, state: 'CS_CONNECTING' });
            return { mainConnectionID: am.nextId++, amError: error('E_OK') };
        }
        if (method === 'disconnect') {
            am.connections = am.connections.filter((c) => c.id !== params.mainConnectionID);
            return { amError: error('E_OK') };
        }
        throw new Error('the fake AudioManager has no ' + method);
    };
    am.signals = {
        proxy: (iface, instance) => {
            am.proxies++;
            return Promise.resolve({ iface, instance });
        },
        call: (proxy, method, params) => {
            if (am.running) am.overlap = true;
            am.running = true;
            return new Promise((resolve) => setImmediate(resolve)).then(() => {
                am.running = false;
                am.log.push(method + (Object.keys(params).length ? ' ' + JSON.stringify(params) : ''));
                return answer(method, params);
            });
        },
    };
    return am;
}

/** A route on am at TEST_POLL_MS; what it logs in logs (warnings marked). */
function routeOn(am, logs) {
    return new OverlayRoute(am.signals, { info: (t) => logs.push(t), warn: (t) => logs.push('WARN ' + t) }, (on) => am.log.push('connected ' + on));
}

const routeIdle = (route) => !route.busy && !route.wanted && route.id === null;

/** Runs fn with ROUTE.POLL_MS at TEST_POLL_MS. */
async function quickRoute(fn) {
    const poll = ROUTE.POLL_MS;
    ROUTE.POLL_MS = TEST_POLL_MS;
    try {
        await fn();
    } finally {
        ROUTE.POLL_MS = poll;
    }
}

test('OverlayRoute: an earlier run\'s connection goes first; connected at CS_CONNECTED; not connected before disconnecting', () => quickRoute(async () => {
    const am = fakeAudioManager({ connections: [{ id: LEFTOVER_ID, source: OVERLAY_SOURCE_ID, looks: 0, state: CONNECTION_STATE.CS_CONNECTED }] });
    const logs = [], route = routeOn(am, logs);
    route.want(true);
    await until(() => route.isConnected, 'connected');
    route.want(false);
    await until(() => routeIdle(route), 'disconnected');
    say('    ' + am.log.join('\n    '));
    const at = (line) => am.log.indexOf(line);
    const connect = 'connect {"sourceID":' + OVERLAY_SOURCE_ID + ',"sinkID":' + FRONT_SINK_ID + '}';
    assert.ok(at('disconnect {"mainConnectionID":' + LEFTOVER_ID + '}') >= 0 && at('disconnect {"mainConnectionID":' + LEFTOVER_ID + '}') < at(connect), 'the leftover goes before connecting');
    assert.ok(at('connected true') > at(connect));
    assert.ok(at('connected false') >= 0 && at('connected false') < at('disconnect {"mainConnectionID":' + FIRST_ID + '}'), 'not connected before disconnecting');
    assert.deepStrictEqual(am.log.filter((l) => /^connected/.test(l)), ['connected true', 'connected false']);
    assert.deepStrictEqual([am.connections.length, am.overlap, am.proxies], [0, false, 1]);
}));

test('OverlayRoute: the car dropping it says not connected and connects again; a refused connect is tried again', () => quickRoute(async () => {
    const am = fakeAudioManager({ connectAfter: 1, numeric: true }), logs = [], route = routeOn(am, logs);
    am.refuse = true;
    route.want(true);
    await until(() => logs.some((l) => /connect refused/.test(l)), 'the refusal');
    say('    ' + logs.filter((l) => /WARN/.test(l))[0]);
    am.refuse = false;
    await until(() => route.isConnected, 'connected after the refusal');
    am.connections = [];
    await until(() => !route.isConnected, 'not connected once dropped');
    await until(() => route.isConnected, 'connected again');
    say('    ' + am.log.filter((l) => /^connect|^disconnect/.test(l)).join(' | '));
    assert.deepStrictEqual(am.log.filter((l) => /^connected/.test(l)), ['connected true', 'connected false', 'connected true']);
    assert.strictEqual(route.id, FIRST_ID + 1);
    route.close();
    await until(() => routeIdle(route), 'closed');
    assert.deepStrictEqual([am.connections.length, am.overlap], [0, false]);
}));

test('OverlayRoute: a car without the overlay source connects nothing and says so; one proxy however often it looks', () => quickRoute(async () => {
    const am = fakeAudioManager({ sources: [[1, 'FmDABCombined']] }), logs = [], route = routeOn(am, logs);
    route.want(true);
    await until(() => logs.filter((l) => /WARN/.test(l)).length >= 3, 'three looks');
    say('    ' + logs[0] + ' (x' + logs.length + ')');
    assert.ok(/this car has no OAPGenericOverlay/.test(logs[0]));
    assert.ok(!am.log.some((l) => /^connect /.test(l)));
    assert.strictEqual(am.proxies, 1);
    route.want(false);
    await until(() => routeIdle(route), 'idle');
}));

test('overlayWanted: armed, the setting on, the service there and CarPlay playing no music', () => {
    const on = { armed: true, fallback: true, daemon: { music: false } };
    assert.strictEqual(overlayWanted(on), true);
    [['not armed', { armed: false }], ['the setting off', { fallback: false }], ['no service', { daemon: null }],
        ['CarPlay music', { daemon: { music: true } }]].forEach((c) => {
        say('    ' + c[0] + ': ' + overlayWanted(Object.assign({}, on, c[1])));
        assert.strictEqual(overlayWanted(Object.assign({}, on, c[1])), false, c[0]);
    });
});

/* ---------------- status.js ---------------- */

test('statusText: where the pops go now, or why none play', () => {
    const base = { enabled: true, armed: true, activeIn: ACTIVE_IN.SPORT_AND_BOOST, fallback: true, daemon: { music: false, output: OUTPUT.NONE, error: null } };
    const service = (more) => ({ daemon: Object.assign({}, base.daemon, more) });
    const cases = [
        ['off', { enabled: false }, TEXT.OFF],
        ['no service', { daemon: null }, TEXT.NO_SERVICE],
        ['the service\'s error', service({ error: 'the overlay player ended: exit code 2' }), 'the overlay player ended: exit code 2'],
        ['in CarPlay\'s music', service({ music: true, output: OUTPUT.MIX }), TEXT.MIX],
        ['on the centre speaker', service({ output: OUTPUT.OVERLAY }), TEXT.OVERLAY],
        ['not in Sport', { armed: false }, TEXT.WAIT_SPORT],
        ['not in XtraBoost', { armed: false, activeIn: ACTIVE_IN.BOOST_ONLY }, TEXT.WAIT_BOOST],
        ['no music, the centre speaker off', { fallback: false }, TEXT.NO_MUSIC],
        ['no music, the centre speaker connecting', {}, TEXT.CONNECTING],
    ];
    cases.forEach((c) => {
        const got = statusText(Object.assign({}, base, c[1]));
        say('    ' + c[0] + ': ' + got);
        assert.strictEqual(got, c[2], c[0]);
    });
});

test('modeText: each drive mode, and unknown', () => {
    const got = [DRIVE_MODE.SPORT, DRIVE_MODE.BOOST, DRIVE_MODE.OTHER, null].map(modeText);
    say('    ' + got.join(', '));
    assert.deepStrictEqual(got, ['Sport', 'XtraBoost', 'Not Sport', 'Unknown']);
});

/* ---------------- Node 8 ---------------- */

/** JS source without its comments (block, and line comments that start a line or follow whitespace). */
function jsCode(js) { return js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1'); }

test('Node 8.16.2: the app\'s and the service\'s sources use no syntax or API newer than ES2017', () => {
    const NEWER = [
        [/\?\./, 'optional chaining'], [/\?\?/, 'nullish coalescing'], [/catch\s*\{/, 'optional catch binding'],
        [/\.flat(Map)?\(/, 'Array.prototype.flat'], [/Object\.fromEntries/, 'Object.fromEntries'],
        [/\.matchAll\(/, 'String.prototype.matchAll'], [/\.replaceAll\(/, 'String.prototype.replaceAll'],
        [/for\s+await/, 'async iteration'], [/\b\d+n\b/, 'BigInt literal'], [/#\w+\s*[=;(]/, 'private class field'],
    ];
    [APP_DIR, TOOL_DIR].forEach((dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.js')).forEach((f) => {
        const src = jsCode(fs.readFileSync(path.join(dir, f), 'utf8'));
        NEWER.forEach((n) => assert.ok(!n[0].test(src), f + ' uses ' + n[1]));
        say('    ' + path.basename(dir) + '/' + f + ': ok');
    }));
});

/* ---------------- run ---------------- */

(async () => {
    let failed = 0;
    for (const t of tests) {
        say('\n[TEST] ' + t.name);
        try {
            await t.fn();
            say('[PASS] ' + t.name);
        } catch (e) {
            failed++;
            say('[FAIL] ' + t.name + '\n' + (e && e.stack || e));
        }
    }
    say('\n' + (tests.length - failed) + ' of ' + tests.length + ' tests passed');
    process.exit(failed ? 1 : 0);
})();
