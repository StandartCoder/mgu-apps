'use strict';
/**
 * link.js - the app's line to burbles-audiod (tools/burbles-audiod/audiod.js), the root service that plays the pops.
 *
 *   const link = new Link(LINK.SOCKET, log)
 *   link.send(message)     one JSON line (audiod.js' MESSAGES); dropped while not connected: onUp sends the state again
 *   link.onUp(fn)          fn() on every (re)connect
 *   link.onStatus(fn)      fn(status) for each status the service sends ({ music, output, error }), fn(null) when it is
 *                          gone
 *   link.up                connected
 *   link.close()
 *
 * While the service is not there (not installed yet, restarting) it is tried again every RETRY_MS.
 *
 * Node 8.16.2 (the car's): no optional chaining, no ??.
 */
const net = require('net');

const LINK = { SOCKET: '/run/burbles-audiod/audiod.sock', RETRY_MS: 3000 };
/** The service's outputs, as audiod.js' OUTPUT. */
const OUTPUT = { MIX: 'mix', OVERLAY: 'overlay', NONE: 'none' };

class Link {
    constructor(socketPath, log) {
        this.socketPath = socketPath;
        this.log = log;
        this.up = false;
        this.closed = false;
        this.sock = null;
        this.timer = null;
        this.lastError = null;
        this.upFns = [];
        this.statusFns = [];
        this._connect();
    }

    onUp(fn) { this.upFns.push(fn); }

    onStatus(fn) { this.statusFns.push(fn); }

    send(message) {
        if (this.up) this.sock.write(JSON.stringify(message) + '\n');
    }

    close() {
        this.closed = true;
        clearTimeout(this.timer);
        this.sock.destroy();
    }

    _connect() {
        let rest = '';
        const sock = net.createConnection(this.socketPath);
        this.sock = sock;
        sock.setEncoding('utf8');
        sock.on('connect', () => {
            this.up = true;
            this.lastError = null;
            this.log.info('audio service connected');
            this.upFns.forEach((fn) => fn());
        });
        sock.on('data', (d) => {
            const lines = (rest + d).split('\n');
            rest = lines.pop();
            lines.filter((line) => line).forEach((line) => {
                const status = JSON.parse(line);
                this.statusFns.forEach((fn) => fn(status));
            });
        });
        // not there yet: said once, not every RETRY_MS
        sock.on('error', (e) => {
            if (e.code !== this.lastError) this.log.warn('audio service: ' + e.message);
            this.lastError = e.code;
        });
        sock.on('close', () => {
            const was = this.up;
            this.up = false;
            if (was) this.statusFns.forEach((fn) => fn(null));
            if (!this.closed) this.timer = setTimeout(() => this._connect(), LINK.RETRY_MS);
        });
    }
}

module.exports = { Link, LINK, OUTPUT };
