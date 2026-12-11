'use strict';
/**
 * grains.js - the recorded pops Burbles plays: grains.json, cut from real cars' recordings by
 * test/burbles/make_grains.js (sources and licences in NOTICE). Each grain is 16-bit mono PCM, base64, at the
 * file's rate.
 *
 *   const grains = loadGrains(json)  -> { rate, small: [Float32Array], big: [Float32Array] }, samples in -1..1
 *   in audiod.js: loadGrains(JSON.parse(fs.readFileSync(path.join(__dirname, 'grains.json'), 'utf8')))
 *
 * Node 8.16.2 (the car's): no optional chaining, no ??.
 */

const PCM_FULL = 32768;

function decode(base64) {
    const b = Buffer.from(base64, 'base64');
    const samples = new Float32Array(b.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = b.readInt16LE(i * 2) / PCM_FULL;
    return samples;
}

function loadGrains(json) {
    const list = json.grains || [];
    const small = list.filter((g) => !g.big).map((g) => decode(g.pcm));
    const big = list.filter((g) => g.big).map((g) => decode(g.pcm));
    if (!json.rate || !small.length || !big.length) throw new Error('grains.json: needs a rate and both small and big grains (' + small.length + ' small, ' + big.length + ' big)');
    return { rate: json.rate, small, big };
}

module.exports = { loadGrains };
