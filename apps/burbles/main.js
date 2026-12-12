'use strict';
/**
 * main.js - Burbles: exhaust pops (overrun burbles) on the car's speakers over BMW's Active Sound Design when the
 * driver lifts off in Sport or XtraBoost; no burble map, so the catalytic converter never sees one.
 *
 * The car's rpm, speed and torque (kit/runtime/car.js) and its driving mode (FES) go through overrun.js, and its
 * events go to burbles-audiod (link.js), the root service that renders the pops and plays them: added into CarPlay's
 * music while CarPlay plays, else on the centre speaker, the announcement channel this app connects through the
 * AudioManager (overlay_route.js) when the setting "fallback" is on.
 *
 * Node 8.16.2 (the car's): no optional chaining, no ??.
 */
const mgu = require('./kit/mgu');
const Car = require('./kit/car');
const { driveModeOf, isActiveIn } = require('./drive_mode');
const { Overrun } = require('./overrun');
const { Link, LINK } = require('./link');
const { OverlayRoute, overlayWanted } = require('./overlay_route');
const { statusText, modeText } = require('./status');

const FES = 'de.bmw.infotainment.drivingexcitement.FES';
const PERCENT = 100;

mgu.run({
    async start(ctx) {
        const settings = ctx.settings;
        let mode = null, daemon = null;
        const link = new Link(LINK.SOCKET, ctx.log);
        const route = new OverlayRoute(ctx.signals, ctx.log, (connected) => {
            link.send({ op: 'overlay', connected });
            show();
        });
        const overrun = new Overrun();
        const armed = () => !!settings.get('enabled') && isActiveIn(mode, settings.get('activeIn'));

        function show() {
            ctx.ui.cells('ROW_SOUND', 0, { Text2ndCol: statusText({ enabled: settings.get('enabled'), armed: armed(),
                activeIn: settings.get('activeIn'), fallback: settings.get('fallback'), daemon }) });
            ctx.ui.cells('ROW_MODE', 0, { Text2ndCol: modeText(mode) });
        }

        function update() {
            link.send({ op: 'config', armed: armed(), volume: settings.get('volume') / PERCENT, length: settings.get('length'),
                density: settings.get('density'), bass: settings.get('bass') });
            route.want(overlayWanted({ armed: armed(), fallback: settings.get('fallback'), daemon }));
            show();
        }

        const car = new Car(ctx, ['rpm', 'speed', 'torque'], { [FES]: { statusFESVehicleDynamicSwitchHMI: (v) => {
            mode = driveModeOf(v.actualValueModeDrivingExperience);
            update();
        } } });
        car.onSample((d, t) => {
            const e = overrun.sample({ t, rpm: d.rpm, torque: d.torque, speed: d.speed, allowed: armed() });
            if (e) link.send(Object.assign({ op: e.type }, e));
        });
        link.onUp(() => {
            update();
            link.send({ op: 'overlay', connected: route.isConnected });
        });
        link.onStatus((s) => {
            daemon = s;
            update();
        });
        settings.onChange(update);
        ctx.app.on('shutdown', () => route.close());
        update();
    },
});
