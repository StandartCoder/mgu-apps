'use strict';
/**
 * status.js - what the app's screen says about the pops.
 *
 *   statusText({ enabled, armed, activeIn, fallback, daemon })   where the pops go now, or why none play. daemon:
 *                                                                the service's last status, null while it is not there
 *   modeText(mode)                                               a drive_mode.js DRIVE_MODE (or null) for people
 *
 * Node 8.16.2 (the car's): no optional chaining, no ??.
 */
const { DRIVE_MODE, ACTIVE_IN } = require('./drive_mode');
const { OUTPUT } = require('./link');

const TEXT = {
    OFF: 'Off',
    NO_SERVICE: 'Audio service not running',
    MIX: 'In the CarPlay music',
    OVERLAY: 'On the centre speaker',
    WAIT_SPORT: 'Waiting for Sport or XtraBoost',
    WAIT_BOOST: 'Waiting for XtraBoost',
    NO_MUSIC: 'Silent: no CarPlay music',
    CONNECTING: 'Connecting the centre speaker',
};
const MODE_TEXT = { [DRIVE_MODE.SPORT]: 'Sport', [DRIVE_MODE.BOOST]: 'XtraBoost', [DRIVE_MODE.OTHER]: 'Not Sport' };
const UNKNOWN_MODE = 'Unknown';

function statusText(o) {
    if (!o.enabled) return TEXT.OFF;
    if (!o.daemon) return TEXT.NO_SERVICE;
    if (o.daemon.error) return o.daemon.error;
    if (o.daemon.output === OUTPUT.MIX) return TEXT.MIX;
    if (o.daemon.output === OUTPUT.OVERLAY) return TEXT.OVERLAY;
    if (!o.armed) return o.activeIn === ACTIVE_IN.BOOST_ONLY ? TEXT.WAIT_BOOST : TEXT.WAIT_SPORT;
    if (!o.fallback) return TEXT.NO_MUSIC;
    return TEXT.CONNECTING;
}

function modeText(mode) { return MODE_TEXT[mode] || UNKNOWN_MODE; }

module.exports = { statusText, modeText, TEXT };
