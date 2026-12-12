'use strict';
/**
 * burble_synth.js - overrun pops and crackles from real cars' recordings, as they sound inside the car.
 *
 *   const synth = new BurbleSynth({ rate: 48000, seed: 1, length: 1, density: 1, bass: 0, grains: loadGrains(json) });
 *   synth.start({ rpm, strength })  a lift-off: pops for a time that grows with rpm, louder and denser with strength
 *   synth.rpm(rpm)                  the engine slows down: the pops follow its exhaust pulses (rpm > 0)
 *   synth.stop()                    back on the throttle: no new pops, the ones sounding fade out (RELEASE_MS)
 *   synth.render(left, right)       fills two Float32Arrays with -GAIN..GAIN; exact zeros when idle
 *   synth.length, synth.density     the settings' scale of the time and the number of pops (1 = as tuned)
 *   synth.bass                      the setting's tilt in dB towards the lows, at the same loudness (0 = a real car's cabin)
 *
 * When: the lift-off pops at once and starts a cluster; then each exhaust pulse (CYLINDERS / 2 per turn) may light,
 * in clusters, as many pops a second as the recordings have at the start, staying dense for most of the burble and
 * rarer only towards its end; a light lift-off still pops, a loaded one more and louder.
 * What: a recorded pop (grains.js), never the one just played, a little slower or faster, louder or softer; a bang
 * is one of the big ones.
 * Where: outside, behind the car's body. A panel lets 6 dB less through each octave up (the mass law), so the mix is
 * low-passed from MASS_LAW_HZ, its top cut at SEAL_HZ and its rumble below RUMBLE_HZ dropped; the closed cabin, smaller
 * than half a wavelength of its boom, is pressurised by it: up to CABIN_GAIN_DB more below CABIN_GAIN_HZ (Cabin). A panel
 * radiates it from its whole surface, so each channel hears it through its own allpass filters (Diffuser): wide and
 * from no one speaker. The bass setting tilts it further towards the lows, which no one can place in front.
 * How loud: POP_LEVEL leaves the pops their punch (crest as recorded); GAIN * tanh(DRIVE * x) only tames the peaks of
 * the densest bursts. Louder is the volume setting's job, past full scale through ring.js' knee.
 *
 * Node 8.16.2 (the car's): no optional chaining, no ??.
 */

const SYNTH = {
    CYLINDERS: 4,                       // the 330e's B48: 2 exhaust pulses per turn
    LENGTH_MS: [1500, 5000],            // how long a lift-off pops: at SHARE_RPM[0] and below, at SHARE_RPM[1] and above
    SHARE_RPM: [2000, 6500],
    ENVELOPE_POWER: 0.8,                // how fast the pops thin out over that time: below 1 they stay dense, then end
    P_CLUSTER: 0.18,                    // chance an exhaust pulse pops inside a cluster ...
    P_SPARSE: 0.05,                     // ... and between clusters
    ENTER_CLUSTER: [0.06, 0.15],        // chance per pulse a cluster begins: as it dies away, at the start
    LEAVE_CLUSTER: 0.06,                // chance per pulse a cluster ends
    DENSITY_AT_NO_LOAD: 0.6,            // share of the pops a lift-off at strength 0 makes ...
    LEVEL_AT_NO_LOAD: 0.5,              // ... and how loud, of a lift-off at strength 1
    AMP_SPREAD: 0.4,                    // log-normal spread of each pop's loudness
    PITCH: [0.9, 1.1],                  // each pop played this much slower or faster
    BANG_P: 0.15,                       // chance a pop is a bang, at strength 1
    BANG_GAIN: 2,
    POP_LEVEL: 0.25,
    RUMBLE_HZ: 25,                      // below: infrasound no car woofer plays
    CABIN_GAIN_HZ: 60,
    CABIN_GAIN_DB: 12,
    MASS_LAW_HZ: 300,
    SEAL_HZ: 5000,
    BASS_HZ: 120,                       // the bass setting tilts around here: below it no one hears where a sound comes from
    MAKEUP: 2.2,                        // the cabin takes off a pop's crack: its level back
    LEFT_MS: [1.7, 3.1, 4.9],           // each channel's allpass delays: different, so the two decorrelate
    RIGHT_MS: [2.3, 3.7, 5.5],
    ALLPASS_GAIN: 0.5,
    DRIVE: 1.4,
    GAIN: 0.9,
    VOICES: 24,                         // pops at once; the oldest gives way
    RELEASE_MS: 30,                     // back on the throttle: the pops still sounding fade out this fast
    RINGOUT_MS: 300,                    // after the last pop the filters ring this long (all below -300 dB), then exact silence
};

const MS_PER_S = 1000;
const TWO_PI = 2 * Math.PI;

/** mulberry32: a small seeded PRNG, uniform in [0, 1). */
function seeded(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), a | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const lerp = (range, share) => range[0] + share * (range[1] - range[0]);
const clamp01 = (x) => Math.min(1, Math.max(0, x));
/** A one-pole low-pass's coefficient for corner hz. */
const pole = (hz, rate) => 1 - Math.exp(-TWO_PI * hz / rate);

/**
 * The car's body between the exhaust and the cabin: rumble cut (two poles), cabin gain, mass-law low-pass, seal cut
 * (two poles); then the bass setting: a tilt around BASS_HZ, the lows up by half of bass dB and the rest down by half,
 * so the pops get no louder and the limiter no busier. Changeable while it plays.
 */
class Cabin {
    constructor(rate, bass) {
        this.rate = rate;
        this.rumble = pole(SYNTH.RUMBLE_HZ, rate);
        this.cabinGain = pole(SYNTH.CABIN_GAIN_HZ, rate);
        this.boost = Math.pow(10, SYNTH.CABIN_GAIN_DB / 20) - 1;
        this.massLaw = pole(SYNTH.MASS_LAW_HZ, rate);
        this.seal = pole(SYNTH.SEAL_HZ, rate);
        this.bass = bass;
        this.low1 = this.low2 = this.boom = this.mass = this.seal1 = this.seal2 = this.lows = 0;
    }
    get bass() { return this.bassDb; }
    set bass(db) {
        const lift = Math.pow(10, db / 20);
        this.bassDb = db;
        this.bassPole = pole(SYNTH.BASS_HZ / Math.sqrt(lift), this.rate);
        this.bassBoost = lift - 1;
        this.bassLevel = 1 / Math.sqrt(lift);
    }
    process(x) {
        this.low1 += this.rumble * (x - this.low1);
        const once = x - this.low1;
        this.low2 += this.rumble * (once - this.low2);
        const passed = once - this.low2;
        this.boom += this.cabinGain * (passed - this.boom);
        this.mass += this.massLaw * (passed + this.boost * this.boom - this.mass);
        this.seal1 += this.seal * (this.mass - this.seal1);
        this.seal2 += this.seal * (this.seal1 - this.seal2);
        this.lows += this.bassPole * (this.seal2 - this.lows);
        return this.bassLevel * (this.seal2 + this.bassBoost * this.lows);
    }
}

/** Schroeder allpasses in series: every frequency through at its level, its phase scattered. */
class Diffuser {
    constructor(delaysMs, rate) {
        this.lines = delaysMs.map((ms) => ({ buf: new Float32Array(Math.round(ms * rate / MS_PER_S)), at: 0 }));
    }
    process(x) {
        let y = x;
        for (let k = 0; k < this.lines.length; k++) {
            const l = this.lines[k], delayed = l.buf[l.at];
            const out = delayed - SYNTH.ALLPASS_GAIN * y;
            l.buf[l.at] = y + SYNTH.ALLPASS_GAIN * out;
            l.at = (l.at + 1) % l.buf.length;
            y = out;
        }
        return y;
    }
}

class BurbleSynth {
    constructor(o) {
        this.rate = o.rate;
        this.random = seeded(o.seed);
        this.length = o.length;
        this.density = o.density;
        this.grains = o.grains;
        this.step = o.grains.rate / o.rate;
        this.voices = [];
        for (let i = 0; i < SYNTH.VOICES; i++) this.voices.push({ active: false, pos: 0, step: 0, gain: 0, fade: 0, samples: null });
        this.next = 0;
        this.last = null;
        this.event = false;
        this.t = 0;
        this.duration = 0;
        this.strength = 0;
        this.cluster = false;
        this.phase = 0;
        this.perSample = 0;
        this.cabin = new Cabin(o.rate, o.bass);
        this.left = new Diffuser(SYNTH.LEFT_MS, o.rate);
        this.right = new Diffuser(SYNTH.RIGHT_MS, o.rate);
        this.release = Math.round(SYNTH.RELEASE_MS * o.rate / MS_PER_S);
        this.ringout = Math.round(SYNTH.RINGOUT_MS * o.rate / MS_PER_S);
        this.quiet = this.ringout;
    }

    get bass() { return this.cabin.bass; }
    set bass(db) { this.cabin.bass = db; }

    start(o) {
        const share = clamp01((o.rpm - SYNTH.SHARE_RPM[0]) / (SYNTH.SHARE_RPM[1] - SYNTH.SHARE_RPM[0]));
        this.event = true;
        this.t = 0;
        this.duration = Math.round(lerp(SYNTH.LENGTH_MS, share) * this.length * this.rate / MS_PER_S);
        this.strength = o.strength;
        this.rpm(o.rpm);
        this.phase = 0;
        this.cluster = true;
        this._pop(1);
    }

    rpm(rpm) { this.perSample = rpm / 60 * SYNTH.CYLINDERS / 2 / this.rate; }

    stop() {
        if (!this.event) return;
        this.duration = this.t;
        this.voices.forEach((v) => { if (v.active) v.fade = this.release; });
    }

    render(left, right) {
        for (let i = 0; i < left.length; i++) {
            if (this.event && this.t >= this.duration) this.event = false;
            if (this.event) {
                this.phase += this.perSample;
                if (this.phase >= 1) {
                    this.phase -= 1;
                    this._pulse();
                }
                this.t++;
            }
            let s = 0, playing = false;
            for (let k = 0; k < SYNTH.VOICES; k++) {
                const v = this.voices[k];
                if (!v.active) continue;
                playing = true;
                let gain = v.gain;
                if (v.fade > 0) {
                    gain *= v.fade / this.release;
                    if (--v.fade === 0) v.active = false;
                }
                const at = Math.floor(v.pos), frac = v.pos - at;
                s += gain * (v.samples[at] + frac * (v.samples[at + 1] - v.samples[at]));
                v.pos += v.step;
                if (v.pos >= v.samples.length - 1) v.active = false;
            }
            this.quiet = playing || this.event ? 0 : this.quiet + 1;
            if (this.quiet > this.ringout) {
                left[i] = right[i] = 0;
                continue;
            }
            const inside = SYNTH.MAKEUP * this.cabin.process(s);
            left[i] = SYNTH.GAIN * Math.tanh(SYNTH.DRIVE * this.left.process(inside));
            right[i] = SYNTH.GAIN * Math.tanh(SYNTH.DRIVE * this.right.process(inside));
        }
    }

    _envelope() { return Math.pow(1 - this.t / this.duration, SYNTH.ENVELOPE_POWER); }

    _gauss() { return Math.sqrt(-2 * Math.log(1 - this.random())) * Math.cos(TWO_PI * this.random()); }

    _pulse() {
        const envelope = this._envelope();
        if (this.cluster) this.cluster = this.random() >= SYNTH.LEAVE_CLUSTER;
        else this.cluster = this.random() < lerp(SYNTH.ENTER_CLUSTER, envelope);
        const load = SYNTH.DENSITY_AT_NO_LOAD + (1 - SYNTH.DENSITY_AT_NO_LOAD) * this.strength;
        const p = (this.cluster ? SYNTH.P_CLUSTER : SYNTH.P_SPARSE) * envelope * this.density * load;
        if (this.random() < p) this._pop(envelope);
    }

    _pop(envelope) {
        const bang = this.random() < SYNTH.BANG_P * this.strength;
        const pool = bang ? this.grains.big : this.grains.small;
        let pick = pool[Math.floor(this.random() * pool.length)];
        if (pick === this.last && pool.length > 1) pick = pool[(pool.indexOf(pick) + 1) % pool.length];
        this.last = pick;
        const v = this.voices[this.next];
        this.next = (this.next + 1) % SYNTH.VOICES;
        v.active = true;
        v.fade = 0;
        v.pos = 0;
        v.samples = pick;
        v.step = this.step * lerp(SYNTH.PITCH, this.random());
        const load = SYNTH.LEVEL_AT_NO_LOAD + (1 - SYNTH.LEVEL_AT_NO_LOAD) * this.strength;
        v.gain = SYNTH.POP_LEVEL * load * Math.sqrt(envelope) * Math.exp(SYNTH.AMP_SPREAD * this._gauss()) * (bang ? SYNTH.BANG_GAIN : 1);
    }
}

module.exports = { BurbleSynth, Cabin, Diffuser, SYNTH };
