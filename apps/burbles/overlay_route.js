'use strict';
/**
 * overlay_route.js - the car's announcement channel for the pops while CarPlay plays no music: the GENIVI
 * AudioManager connects the overlay source (ROUTE.SOURCE) to the front speakers (ROUTE.SINK), and SmartX plays what
 * burbles-audiod's player.py writes into it.
 *
 *   const route = new OverlayRoute(ctx.signals, log, (connected) => ...)
 *   route.want(on)              connect (on) or disconnect it; connected(true) once the car has it CS_CONNECTED (about
 *                               6 s after connect, measured by pnda420/sounds), connected(false) before it is
 *                               disconnected and when the car drops it
 *   route.close()               disconnect, at the app's end
 *   overlayWanted({ armed, fallback, daemon })    whether to want it: armed, the setting on, the service there and
 *                               CarPlay playing no music (the car lowers all other audio while it is connected)
 *
 * One step at a time (the SOME/IP calls in order); while wanted or connected, looked at again every POLL_MS. Source
 * and sink are looked up by name: 1048 and 1024 in the cars pnda420/sounds and NamelsMissing/mgu-apps measured, but
 * IDs differ between cars. A connection of the source left by an earlier run (a crash, a power cut) is disconnected
 * first. Enums arrive as names or wire numbers (GENIVI am_Error_e, am_ConnectionState_e).
 *
 * Node 8.16.2 (the car's): no optional chaining, no ??.
 */
const ROUTE = {
    IFACE: 'org.genivi.am.commandinterface.CommandControl',
    INSTANCE: '1',
    SOURCE: 'OAPGenericOverlay',
    SINK: 'MediaSink_Front',
    POLL_MS: 1000,
};
const AM_ERROR = { E_OK: 0, E_ALREADY_EXISTS: 5 };
const CONNECTION_STATE = { CS_CONNECTED: 2 };

class RouteError extends Error {}

/** An enum value as the binding hands it over (name or wire number) is name. */
const isEnum = (value, name, table) => value === name || value === table[name];

function overlayWanted(o) {
    return !!(o.armed && o.fallback && o.daemon && !o.daemon.music);
}

class OverlayRoute {
    constructor(signals, log, connected) {
        this.signals = signals;
        this.log = log;
        this.connected = connected;
        this.wanted = false;
        this.isConnected = false;
        this.id = null;
        this.proxy = null;
        this.source = null;
        this.sink = null;
        this.busy = false;
        this.again = false;
        this.timer = null;
    }

    want(on) {
        if (on === this.wanted) return;
        this.wanted = on;
        this._kick();
    }

    close() { this.want(false); }

    _kick() {
        clearTimeout(this.timer);
        if (this.busy) {
            this.again = true;
            return;
        }
        this.busy = true;
        // a failed SOME/IP call (the AudioManager not up yet, a timeout) is tried again at the next look
        this._step().catch((e) => this.log.warn('overlay route: ' + (e instanceof RouteError ? e.message : e.stack || e))).then(() => {
            this.busy = false;
            if (this.again) {
                this.again = false;
                this._kick();
            } else if (this.wanted || this.id !== null) this.timer = setTimeout(() => this._kick(), ROUTE.POLL_MS);
        });
    }

    async _step() {
        if (!this.proxy) this.proxy = await this.signals.proxy(ROUTE.IFACE, ROUTE.INSTANCE);
        if (this.source === null) await this._lookUp();
        if (this.wanted && this.id === null) await this._connect();
        else if (!this.wanted && this.id !== null) await this._disconnect();
        else if (this.id !== null) await this._check();
    }

    async _lookUp() {
        const sources = (await this.signals.call(this.proxy, 'getListMainSources', {})).listMainSources;
        const sinks = (await this.signals.call(this.proxy, 'getListMainSinks', {})).listMainSinks;
        const source = sources.find((s) => s.name === ROUTE.SOURCE), sink = sinks.find((s) => s.name === ROUTE.SINK);
        if (!source || !sink) throw new RouteError('this car has no ' + (source ? ROUTE.SINK : ROUTE.SOURCE));
        this.log.info('overlay route: ' + ROUTE.SOURCE + ' ' + source.sourceID + ' -> ' + ROUTE.SINK + ' ' + sink.sinkID);
        for (const c of await this._connections(source.sourceID)) {
            const r = await this.signals.call(this.proxy, 'disconnect', { mainConnectionID: c.mainConnectionID });
            this.log.info('overlay route: an earlier run\'s connection ' + c.mainConnectionID + ' disconnected: ' + JSON.stringify(r));
        }
        this.source = source.sourceID;
        this.sink = sink.sinkID;
    }

    async _connections(sourceID) {
        const r = await this.signals.call(this.proxy, 'getListMainConnections', {});
        return r.listConnections.filter((c) => c.sourceID === sourceID);
    }

    async _connect() {
        const r = await this.signals.call(this.proxy, 'connect', { sourceID: this.source, sinkID: this.sink });
        if (!isEnum(r.amError, 'E_OK', AM_ERROR) && !isEnum(r.amError, 'E_ALREADY_EXISTS', AM_ERROR)) {
            throw new RouteError('connect refused: ' + JSON.stringify(r));
        }
        this.id = r.mainConnectionID;
        this.log.info('overlay route: connecting, connection ' + this.id);
    }

    async _check() {
        const c = (await this._connections(this.source)).find((x) => x.mainConnectionID === this.id);
        if (!c) {
            this.log.info('overlay route: the car dropped connection ' + this.id);
            this.id = null;
        }
        this._set(!!c && isEnum(c.connectionState, 'CS_CONNECTED', CONNECTION_STATE));
    }

    async _disconnect() {
        // the service stops writing first: a channel nobody reads blocks its writer
        this._set(false);
        const r = await this.signals.call(this.proxy, 'disconnect', { mainConnectionID: this.id });
        this.log.info('overlay route: disconnected ' + this.id + ': ' + JSON.stringify(r));
        this.id = null;
    }

    _set(on) {
        if (on === this.isConnected) return;
        this.isConnected = on;
        this.connected(on);
    }
}

module.exports = { OverlayRoute, overlayWanted, RouteError, ROUTE, AM_ERROR, CONNECTION_STATE };
