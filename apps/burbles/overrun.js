'use strict';
/**
 * overrun.js - spots the moment a tuned car pops: a sharp lift-off with the engine pulling, then the overrun.
 *
 *   const overrun = new Overrun();
 *   overrun.sample({ t, rpm, torque, speed, allowed })
 *     -> null                                   nothing to do
 *      | { type: 'start', rpm, strength }        a lift-off: pops begin (strength 0-1, from the load before it)
 *      | { type: 'rpm', rpm }                    still on the overrun, the engine at rpm
 *      | { type: 'stop', why }                   over: why is one of STOP
 *
 * Inputs, as kit/runtime/car.js's data() gives them (null or undefined = no value yet): t in ms, rpm (0 with the engine off; a
 * plug-in hybrid's engine may stop on the overrun), torque at the crankshaft in Nm (car.js clamps engine braking to
 * 0, so off the throttle reads as 0), speed in km/h. allowed: the drive mode and the settings let it pop.
 *
 * A lift-off is torque from at least LOAD_NM to at most LIFT_NM within LIFT_WINDOW_MS with the engine at MIN_RPM or
 * more: a slow roll-off (cruising, coasting gently) pops nothing. A gearshift's torque cut under load is a short
 * lift-off of its own: a start, then a stop as the torque comes back.
 *
 * Node 8.16.2 (the car's): no optional chaining, no ??.
 */

const OVERRUN = {
    LOAD_NM: 120,           // torque that counts as pulling
    LIFT_NM: 5,             // torque at or below this: off the throttle
    LIFT_WINDOW_MS: 600,    // pulling to off within this is a lift-off
    MIN_RPM: 2500,          // a lift-off below this pops nothing
    END_RPM: 1500,          // the overrun ends below this
    MIN_SPEED_KMH: 20,
    FULL_LOAD_NM: 300,      // the 330e's B48: strength 1 at this load
};

const STOP = { THROTTLE: 'throttle', RPM: 'rpm', SPEED: 'speed', MODE: 'mode', NO_DATA: 'no data' };

class Overrun {
    constructor() {
        this.loads = [];
        this.on = false;
    }

    sample(s) {
        if (s.rpm == null || s.torque == null || s.speed == null) return this._end(STOP.NO_DATA);
        if (s.torque >= OVERRUN.LOAD_NM) this.loads.push({ t: s.t, nm: s.torque });
        this.loads = this.loads.filter((l) => s.t - l.t <= OVERRUN.LIFT_WINDOW_MS);
        const lifted = s.torque <= OVERRUN.LIFT_NM;
        if (this.on) {
            if (!s.allowed) return this._end(STOP.MODE);
            if (s.speed < OVERRUN.MIN_SPEED_KMH) return this._end(STOP.SPEED);
            if (s.rpm < OVERRUN.END_RPM) return this._end(STOP.RPM);
            if (!lifted) return this._end(STOP.THROTTLE);
            return { type: 'rpm', rpm: s.rpm };
        }
        if (!lifted || !this.loads.length || !s.allowed || s.speed < OVERRUN.MIN_SPEED_KMH || s.rpm < OVERRUN.MIN_RPM) return null;
        const peak = Math.max.apply(null, this.loads.map((l) => l.nm));
        this.loads = [];
        this.on = true;
        return { type: 'start', rpm: s.rpm, strength: Math.min(1, peak / OVERRUN.FULL_LOAD_NM) };
    }

    _end(why) {
        if (!this.on) return null;
        this.on = false;
        return { type: 'stop', why };
    }
}

module.exports = { Overrun, OVERRUN, STOP };
