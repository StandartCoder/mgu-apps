'use strict';
/**
 * ring.js - CarPlay's music on its way to the speakers, where Burbles adds its pops: the SmartX ring buffer of the
 * channel CarPlay plays into.
 *
 *   const ring = Ring.open(file)        the ring in file; throws RingError when not exactly one header fits, or it is
 *                                       not S16 stereo (and fs errors: ENOENT while CarPlay is not connected)
 *   ring.state()                        -> { read, write, level } in frames; throws RingError when the header changed
 *   ring.toMix(state, lastWrite)        -> { late, start, count }: of the frames CarPlay wrote since lastWrite, the
 *                                       count from frame start get the pops; the late ones SmartX may be reading already
 *   ring.add(start, left, right)        adds the pops (Float32Array, -1..1) into the music from frame start on
 *   ring.replaced()                     the channel was set up anew: another file at the path, or none
 *   ring.close()
 *
 * CarPlay writes its music, S16LE 48 kHz stereo, into /dev/shm/smartx_CarPlayMain_CF_48_STEREO_p_ringbuffer and
 * SmartX reads it 10 to 20 ms later. Added in between, the pops go wherever the music goes: every speaker, the
 * volume knob turns both, nothing is lowered or interrupted. Found and measured in cars by pnda420/sounds (MIT,
 * docs/AUDIO_ROUTING.md and alsa_play.py), as is the header: Intel's IasAudioRingBufferReal, nine uint32 (FIELD) -
 * period, periods, channels, a limit, read and write offset, format, bytes per sample, fill level -, four flag
 * bytes, then the int64 offset of the samples from the DATA field. Each channel is a plane of its own. Where the
 * header sits in the file is not fixed: every ALIGN bytes is tried, and the ring is taken only when exactly one
 * place fits it all.
 *
 * Read and written with pread / pwrite: /dev/shm is tmpfs, and its pages are the ones CarPlay and SmartX map.
 *
 * Node 8.16.2 (the car's): no optional chaining, no ??.
 */
const fs = require('fs');

const FIELD = { PERIOD: 0, PERIODS: 4, CHANNELS: 8, LIMIT: 12, READ: 16, WRITE: 20, FORMAT: 24, SAMPLE_BYTES: 28,
    LEVEL: 32, SHARED: 36, INITIALISED: 37, READING: 38, WRITING: 39, DATA: 40 };
const HEADER = { BYTES: 48, ALIGN: 8, NAME: '_ringBufferReal' };
const SAMPLE_BYTES = { 1: 4, 2: 2, 3: 4 };      // format -> bytes: float32, S16, S32
const S16 = 2;
const STEREO = 2;
const FITS = { PERIOD: [16, 16384], PERIODS: [2, 256], CHANNELS: [1, 32], LIMIT: 64, FLAG_ON: 1, FLAG_MAX: 1,
    DATA_ALIGN: 4, FILE_BYTES: [1024, 1 << 24] };
// SmartX reads a period at once (also one longer than the ring's) and moves its read offset after it: frames closer
// than this to the read offset may be being read (pnda420/sounds' measure)
const GUARD = { MIN_FRAMES: 512, MAX_SHARE: 0.5 };
const STATE_READS = 8;          // a header read while CarPlay or SmartX updates it does not add up: read again
const FULL_SCALE = 32767;
const KNEE = 0.9;               // music and pops together above this are bent softly into full scale, never clipped
const HIGH_WORD = 4294967296;

class RingError extends Error {}

const within = (v, range) => v >= range[0] && v <= range[1];

/** The header at byte at of b, the first fileBytes of a ring file: its fields, or null when anything does not fit. */
function headerAt(b, at, fileBytes) {
    if (b[at + FIELD.SHARED] !== FITS.FLAG_ON || b[at + FIELD.INITIALISED] !== FITS.FLAG_ON) return null;
    if (b[at + FIELD.READING] > FITS.FLAG_MAX || b[at + FIELD.WRITING] > FITS.FLAG_MAX) return null;
    const u = (field) => b.readUInt32LE(at + field);
    const h = { period: u(FIELD.PERIOD), periods: u(FIELD.PERIODS), channels: u(FIELD.CHANNELS), read: u(FIELD.READ),
        write: u(FIELD.WRITE), format: u(FIELD.FORMAT), sampleBytes: u(FIELD.SAMPLE_BYTES), level: u(FIELD.LEVEL) };
    if (!within(h.period, FITS.PERIOD) || !within(h.periods, FITS.PERIODS) || !within(h.channels, FITS.CHANNELS)) return null;
    if (u(FIELD.LIMIT) > FITS.LIMIT || SAMPLE_BYTES[h.format] !== h.sampleBytes) return null;
    h.frames = h.period * h.periods;
    if (h.read >= h.frames || h.write >= h.frames || h.level > h.frames) return null;
    h.data = at + FIELD.DATA + b.readInt32LE(at + FIELD.DATA + 4) * HIGH_WORD + u(FIELD.DATA);
    if (h.data <= 0 || h.data % FITS.DATA_ALIGN !== 0 || h.data + h.frames * h.channels * h.sampleBytes > fileBytes) return null;
    return h;
}

/** Every place in b (a whole ring file) where a header fits: [{ at, header }]. */
function headersIn(b) {
    const found = [];
    for (let at = 0; at + HEADER.BYTES <= b.length; at += HEADER.ALIGN) {
        const header = headerAt(b, at, b.length);
        if (header) found.push({ at, header });
    }
    return found;
}

/** count frames from frame start of a ring of frames, as the parts that do not wrap: [{ from, offset, count }]. */
function spans(start, count, frames) {
    const first = Math.min(count, frames - start);
    if (first === count) return [{ from: start, offset: 0, count }];
    return [{ from: start, offset: 0, count: first }, { from: 0, offset: first, count: count - first }];
}

/** A music sample (S16) plus a pop (-1..1), as S16: the sum, bent softly into full scale above KNEE. */
function mixSample(music, pop) {
    const x = music / FULL_SCALE + pop, size = Math.abs(x);
    const y = size <= KNEE ? x : Math.sign(x) * (KNEE + (1 - KNEE) * Math.tanh((size - KNEE) / (1 - KNEE)));
    return Math.round(y * FULL_SCALE);
}

class Ring {
    static open(file) {
        const fd = fs.openSync(file, 'r+');
        try {
            const st = fs.fstatSync(fd);
            if (!within(st.size, FITS.FILE_BYTES)) throw new RingError(file + ': ' + st.size + ' bytes');
            const all = Buffer.alloc(st.size);
            fs.readSync(fd, all, 0, st.size, 0);
            if (all.indexOf(HEADER.NAME) < 0) throw new RingError(file + ': no ' + HEADER.NAME + ' in it');
            const found = headersIn(all);
            if (found.length !== 1) throw new RingError(file + ': ' + found.length + ' places fit a header, not one');
            const h = found[0].header;
            if (h.format !== S16 || h.channels !== STEREO) {
                throw new RingError(file + ': format ' + h.format + ' with ' + h.channels + ' channels, not S16 (' + S16 + ') stereo');
            }
            return new Ring(fd, file, st.ino, found[0].at, h);
        } catch (e) {
            fs.closeSync(fd);
            throw e;
        }
    }

    constructor(fd, file, ino, at, layout) {
        this.fd = fd;
        this.file = file;
        this.ino = ino;
        this.at = at;
        this.layout = layout;
        this.frames = layout.frames;
        this.guard = Math.min(Math.max(layout.period, GUARD.MIN_FRAMES), Math.floor(layout.frames * GUARD.MAX_SHARE));
        this.head = Buffer.alloc(HEADER.BYTES);
        this.music = Buffer.alloc(layout.frames * layout.sampleBytes);
    }

    state() {
        const l = this.layout;
        let s = null;
        for (let i = 0; i < STATE_READS; i++) {
            fs.readSync(this.fd, this.head, 0, HEADER.BYTES, this.at);
            const u = (field) => this.head.readUInt32LE(field);
            if (u(FIELD.PERIOD) !== l.period || u(FIELD.PERIODS) !== l.periods || u(FIELD.CHANNELS) !== l.channels || u(FIELD.FORMAT) !== l.format) {
                throw new RingError(this.file + ': the header changed');
            }
            s = { read: u(FIELD.READ), write: u(FIELD.WRITE), level: u(FIELD.LEVEL) };
            if (s.read >= l.frames || s.write >= l.frames || s.level > l.frames) throw new RingError(this.file + ': offsets outside the ring');
            if ((s.write - s.read - s.level) % l.frames === 0) break;
        }
        return s;
    }

    toMix(s, lastWrite) {
        const fresh = (s.write - lastWrite + this.frames) % this.frames;
        const count = Math.min(fresh, Math.max(0, s.level - this.guard));
        return { late: fresh - count, start: (s.write - count + this.frames) % this.frames, count };
    }

    add(start, left, right) {
        const l = this.layout, planeBytes = l.frames * l.sampleBytes;
        [left, right].forEach((pops, plane) => spans(start, pops.length, l.frames).forEach((part) => {
            const bytes = part.count * l.sampleBytes, at = l.data + plane * planeBytes + part.from * l.sampleBytes;
            fs.readSync(this.fd, this.music, 0, bytes, at);
            for (let i = 0; i < part.count; i++) {
                this.music.writeInt16LE(mixSample(this.music.readInt16LE(i * l.sampleBytes), pops[part.offset + i]), i * l.sampleBytes);
            }
            fs.writeSync(this.fd, this.music, 0, bytes, at);
        }));
    }

    replaced() {
        try {
            return fs.statSync(this.file).ino !== this.ino;
        } catch (e) {
            if (e.code === 'ENOENT') return true;
            throw e;
        }
    }

    close() { fs.closeSync(this.fd); }
}

module.exports = { Ring, RingError, headerAt, headersIn, spans, mixSample, FIELD, HEADER, GUARD, KNEE, FULL_SCALE, S16, STEREO };
