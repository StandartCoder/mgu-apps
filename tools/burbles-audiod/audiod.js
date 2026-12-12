'use strict';
/**
 * audiod.js - burbles-audiod: Burbles' pops on the car's speakers. A root service (component.json) on the car's
 * Node 8; the app (apps/burbles) has no audio of its own and tells it when the car pops.
 *
 *   app --JSON lines over AUDIOD.SOCKET--> Audiod --> OUTPUT.MIX: added into CarPlay's music (ring.js): every
 *       <--status--------------------------           speaker, the volume knob, nothing lowered
 *                                                 --> OUTPUT.OVERLAY: player.py on the announcement channel, while
 *                                                     CarPlay plays no music and the app has the channel connected
 *
 * App -> daemon, a JSON object a line (MESSAGES):
 *   { op: 'config', armed, volume, length, density, bass }    armed: the drive mode and the settings let it pop;
 *                                                       volume above 1 presses the pops into full scale (soft knee)
 *   { op: 'start', rpm, strength } | { op: 'rpm', rpm } | { op: 'stop' }    overrun.js' events
 *   { op: 'overlay', connected }                        the app's AudioManager connection of the overlay channel
 * Daemon -> app, on every change: { op: 'status', music, output, error }: music: CarPlay is playing; output: one of
 *   OUTPUT; error: why it cannot play, or null.
 *
 * Node 8.16.2 (the car's): no optional chaining, no ??.
 */
const childProcess = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { BurbleSynth } = require('./burble_synth');
const { loadGrains } = require('./grains');
const { Ring, RingError, mixSample } = require('./ring');

const AUDIOD = {
    SOCKET: '/run/burbles-audiod/audiod.sock',
    SOCKET_MODE: 0o660,         // the unit's group (tm_oap_app, the apps') gets in, nobody else
    RING_FILE: '/dev/shm/smartx_CarPlayMain_CF_48_STEREO_p_ringbuffer',
    MIX_RATE: 48000,
    OVERLAY_DEVICE: 'plug:smartx:Media_Overlay_Converter_Source_CF_24_MONO',
    OVERLAY_RATE: 24000,
    PYTHON: '/var/opt/mgu-python/current/bin/python3',
    TICK_MS: 4,                 // CarPlay's ring is looked at this often while armed: SmartX reads it 10-20 ms late
    RING_RETRY_MS: 1000,        // no ring (CarPlay not connected) or one that does not fit: tried again after this
    MUSIC_GONE_MS: 2000,        // CarPlay wrote nothing for this long: no music (longer than a gap between songs)
    PLAYER_RETRY_MS: 3000,      // the overlay player failed: started again after this
    MIX_LOG_MS: 1000,           // while mixing, what reached CarPlay's music is logged this often
};
const OUTPUT = { MIX: 'mix', OVERLAY: 'overlay', NONE: 'none' };
const BOOLEAN = 'boolean';
const MAX_RPM = 10000;
const MAX_VOLUME = 2;
const MAX_BASS_DB = 12;
const MESSAGES = {
    config: { armed: BOOLEAN, volume: [0, MAX_VOLUME], length: [0.1, 10], density: [0, 10], bass: [0, MAX_BASS_DB] },
    start: { rpm: [0, MAX_RPM], strength: [0, 1] },
    rpm: { rpm: [0, MAX_RPM] },
    stop: {},
    overlay: { connected: BOOLEAN },
};
const NEED = /^need (\d+)$/;
const S16_BYTES = 2;

class ProtocolError extends Error {}

/** One line from the app -> its message; throws ProtocolError (or SyntaxError) for anything not in MESSAGES. */
function parseMessage(line) {
    const m = JSON.parse(line);
    const fields = m && MESSAGES.hasOwnProperty(m.op) ? MESSAGES[m.op] : null;
    if (!fields) throw new ProtocolError('unknown message: ' + line);
    Object.keys(fields).forEach((k) => {
        const want = fields[k], v = m[k];
        const ok = want === BOOLEAN ? typeof v === BOOLEAN : typeof v === 'number' && v >= want[0] && v <= want[1];
        if (!ok) throw new ProtocolError(m.op + '.' + k + ' must be ' + (want === BOOLEAN ? 'true or false' : want[0] + '..' + want[1]) + ': ' + line);
    });
    return m;
}

/** Where the pops go: o = { armed, music, overlay (the app has the channel connected), playerResting (it failed lately) }. */
function chooseOutput(o) {
    if (!o.armed) return OUTPUT.NONE;
    if (o.music) return OUTPUT.MIX;
    if (o.overlay && !o.playerResting) return OUTPUT.OVERLAY;
    return OUTPUT.NONE;
}

const silent = (samples) => samples.every((v) => v === 0);

/** What reached CarPlay's music since now, frames and ms: logged every AUDIOD.MIX_LOG_MS while mixing. */
const newMixLog = (now) => ({ since: now, lookedAt: now, gap: 0, levelMin: Infinity, levelMax: 0, wrote: 0, reachable: 0, late: 0, popped: 0 });

/** samples (-1..1) times volume as S16LE, bent into full scale above ring.js' KNEE as in CarPlay's music. */
function s16(samples, volume) {
    const b = Buffer.alloc(samples.length * S16_BYTES);
    for (let i = 0; i < samples.length; i++) b.writeInt16LE(mixSample(0, samples[i] * volume), i * S16_BYTES);
    return b;
}

/** player.py as a child: command = [program, ...args]; pcm(frames) -> what to send it; onExit(code, signal) unless stopped. */
class Player {
    constructor(command, pcm, onExit) {
        this.stopped = false;
        this.child = childProcess.spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] });
        let rest = '';
        this.child.stdout.setEncoding('utf8');
        this.child.stdout.on('data', (d) => {
            // asked before it was stopped: the pops it would get belong to the next output
            if (this.stopped) return;
            const lines = (rest + d).split('\n');
            rest = lines.pop();
            lines.forEach((line) => {
                const need = NEED.exec(line);
                if (!need) throw new ProtocolError('player.py said: ' + line);
                this.child.stdin.write(pcm(Number(need[1])));
            });
        });
        // it ended between asking and getting: 'exit' tells why
        this.child.stdin.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });
        this.child.on('exit', (code, signal) => { if (!this.stopped) onExit(code, signal); });
    }

    stop() {
        this.stopped = true;
        this.child.stdin.end();
        this.child.kill('SIGTERM');
    }
}

class Audiod {
    /** o = { ringFile, player: [program, ...args], grains, log(text), now() -> ms } */
    constructor(o) {
        this.o = o;
        this.config = { armed: false, volume: 1, length: 1, density: 1, bass: 0 };
        this.overlay = false;
        this.ring = null;
        this.ringTriedAt = -Infinity;
        this.ringError = null;
        this.lastWrite = null;
        this.movedAt = -Infinity;
        this.mixLog = null;
        this.output = OUTPUT.NONE;
        this.synth = null;
        this.player = null;
        this.playerError = null;
        this.playerFailedAt = -Infinity;
        this.timer = null;
        this.listeners = [];
        this.reported = null;
    }

    onStatus(fn) { this.listeners.push(fn); }

    status() {
        return { op: 'status', music: this._music(this.o.now()), output: this.output, error: this.ringError || this.playerError };
    }

    /** A message from parseMessage. */
    message(m) {
        if (m.op === 'config') {
            this.config = { armed: m.armed, volume: m.volume, length: m.length, density: m.density, bass: m.bass };
            if (this.synth) Object.assign(this.synth, { length: m.length, density: m.density, bass: m.bass });
            if (m.armed && !this.timer) this.timer = setInterval(() => this.tick(), AUDIOD.TICK_MS);
            if (!m.armed && this.timer) this._stopTimer();
        } else if (m.op === 'overlay') this.overlay = m.connected;
        else if (this.synth && m.op === 'start') this.synth.start({ rpm: m.rpm, strength: m.strength });
        else if (this.synth && m.op === 'rpm') this.synth.rpm(m.rpm);
        else if (this.synth && m.op === 'stop') this.synth.stop();
        this.tick();
    }

    /** The app went away: nothing it asked for stays on. */
    reset() {
        this.message({ op: 'overlay', connected: false });
        this.message(Object.assign({ op: 'config' }, this.config, { armed: false }));
    }

    tick() {
        const now = this.o.now();
        if (this.config.armed) this._watchRing(now);
        else if (this.ring) this._closeRing();
        const want = chooseOutput({ armed: this.config.armed, music: this._music(now), overlay: this.overlay,
            playerResting: now - this.playerFailedAt < AUDIOD.PLAYER_RETRY_MS });
        if (want !== this.output) this._switch(want);
        this._report();
    }

    close() {
        this._stopTimer();
        if (this.player) this.player.stop();
        if (this.ring) this._closeRing();
    }

    _stopTimer() {
        clearInterval(this.timer);
        this.timer = null;
    }

    _music(now) { return now - this.movedAt < AUDIOD.MUSIC_GONE_MS; }

    _watchRing(now) {
        if (!this.ring && now - this.ringTriedAt >= AUDIOD.RING_RETRY_MS) {
            this.ringTriedAt = now;
            this.ring = this._openRing();
        }
        if (!this.ring) return;
        let s;
        try {
            s = this.ring.state();
            if (this.ring.replaced()) throw new RingError(this.o.ringFile + ': set up anew');
        } catch (e) {
            if (!(e instanceof RingError)) throw e;
            this.o.log(e.message);
            this._closeRing();
            return;
        }
        if (this.lastWrite !== null) {
            const part = this.ring.toMix(s, this.lastWrite);
            if (part.late + part.count > 0) this.movedAt = now;
            if (this.output === OUTPUT.MIX) this._logMix(now, s.level, part, this._mix(part));
        }
        this.lastWrite = s.write;
    }

    _openRing() {
        try {
            const ring = Ring.open(this.o.ringFile);
            this.ringError = null;
            this.lastWrite = null;
            this.o.log('CarPlay ring: ' + ring.layout.periods + ' x ' + ring.layout.period + ' frames, guard ' + ring.guard);
            return ring;
        } catch (e) {
            if (e.code === 'ENOENT') {          // CarPlay is not connected
                this.ringError = null;
                return null;
            }
            if (!(e instanceof RingError)) throw e;
            if (e.message !== this.ringError) this.o.log(e.message);
            this.ringError = e.message;
            return null;
        }
    }

    _closeRing() {
        this.ring.close();
        this.ring = null;
        this.lastWrite = null;
    }

    /** Adds the pops into part (ring.toMix's) of CarPlay's music; returns how many of its frames got pops. */
    _mix(part) {
        // late frames' time has passed: rendered and dropped, so the pops stay in time with the music
        if (part.late) this._render(part.late);
        if (!part.count) return 0;
        const pops = this._render(part.count);
        if (silent(pops.left) && silent(pops.right)) return 0;
        const v = this.config.volume;
        for (let i = 0; i < part.count; i++) {
            pops.left[i] *= v;
            pops.right[i] *= v;
        }
        this.ring.add(part.start, pops.left, pops.right);
        return part.count;
    }

    /** One look while mixing: level, CarPlay's unread frames; part and popped, _mix's. Logs every MIX_LOG_MS. */
    _logMix(now, level, part, popped) {
        const m = this.mixLog;
        m.gap = Math.max(m.gap, now - m.lookedAt);
        m.lookedAt = now;
        m.levelMin = Math.min(m.levelMin, level);
        m.levelMax = Math.max(m.levelMax, level);
        m.wrote += part.late + part.count;
        m.reachable += part.count;
        m.late += part.late;
        m.popped += popped;
        if (now - m.since < AUDIOD.MIX_LOG_MS) return;
        this.o.log('mix: CarPlay wrote ' + m.wrote + ' frames, ' + m.levelMin + '..' + m.levelMax + ' ahead of SmartX (guard ' + this.ring.guard +
            '); ' + m.reachable + ' reachable, ' + m.late + ' too late, ' + m.popped + ' with pops; looks up to ' + m.gap + ' ms apart');
        this.mixLog = newMixLog(now);
    }

    _render(frames) {
        const pops = { left: new Float32Array(frames), right: new Float32Array(frames) };
        this.synth.render(pops.left, pops.right);
        return pops;
    }

    _switch(output) {
        if (this.player) {
            this.player.stop();
            this.player = null;
        }
        this.output = output;
        this.mixLog = output === OUTPUT.MIX ? newMixLog(this.o.now()) : null;
        this.synth = output === OUTPUT.NONE ? null : new BurbleSynth({ rate: output === OUTPUT.MIX ? AUDIOD.MIX_RATE : AUDIOD.OVERLAY_RATE,
            seed: this.o.now(), length: this.config.length, density: this.config.density, bass: this.config.bass, grains: this.o.grains });
        if (output === OUTPUT.OVERLAY) {
            this.playerError = null;
            // the announcement channel is mono: the left ear's pops
            this.player = new Player(this.o.player, (frames) => s16(this._render(frames).left, this.config.volume), (code, signal) => {
                this.playerError = 'the overlay player ended: ' + (signal || 'exit code ' + code);
                this.playerFailedAt = this.o.now();
                this.player = null;
                this.o.log(this.playerError);
                this.tick();
            });
        }
        this.o.log('output: ' + output);
    }

    _report() {
        const s = this.status(), text = JSON.stringify(s);
        if (text === this.reported) return;
        this.reported = text;
        this.listeners.forEach((fn) => fn(s));
    }
}

/** One app connection: its lines into audiod, audiod's status out to it. */
function serve(sock, audiod, clients, log) {
    clients.add(sock);
    sock.write(JSON.stringify(audiod.status()) + '\n');
    let rest = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
        const lines = (rest + d).split('\n');
        rest = lines.pop();
        lines.filter((line) => line).forEach((line) => {
            let m;
            try {
                m = parseMessage(line);
            } catch (e) {
                if (!(e instanceof ProtocolError || e instanceof SyntaxError)) throw e;
                log('app: ' + e.message);
                return;
            }
            audiod.message(m);
        });
    });
    sock.on('error', (e) => log('app connection: ' + e.message));
    sock.on('close', () => {
        clients.delete(sock);
        if (!clients.size) audiod.reset();
    });
}

function main() {
    const log = (text) => console.log('burbles-audiod: ' + text);
    const grains = loadGrains(JSON.parse(fs.readFileSync(path.join(__dirname, 'grains.json'), 'utf8')));
    const audiod = new Audiod({ ringFile: AUDIOD.RING_FILE, grains, log, now: Date.now,
        player: [AUDIOD.PYTHON, '-I', path.join(__dirname, 'player.py'), AUDIOD.OVERLAY_DEVICE, String(AUDIOD.OVERLAY_RATE)] });
    const clients = new Set();
    audiod.onStatus((s) => clients.forEach((c) => c.write(JSON.stringify(s) + '\n')));
    try {
        fs.unlinkSync(AUDIOD.SOCKET);
    } catch (e) {
        if (e.code !== 'ENOENT') throw e;
    }
    const server = net.createServer((sock) => serve(sock, audiod, clients, log));
    server.listen(AUDIOD.SOCKET, () => {
        fs.chmodSync(AUDIOD.SOCKET, AUDIOD.SOCKET_MODE);
        log('listening on ' + AUDIOD.SOCKET);
    });
    process.on('SIGTERM', () => {
        audiod.close();
        server.close();
        process.exit(0);
    });
}

if (require.main === module) main();

module.exports = { Audiod, Player, parseMessage, chooseOutput, s16, serve, ProtocolError, AUDIOD, OUTPUT, MESSAGES };
