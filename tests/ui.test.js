/*
 * Polar CNC — test suite
 *
 * Copyright (c) 2026 Marioskiv
 * https://github.com/Marioskiv/polar-cnc-converter
 * SPDX-License-Identifier: MIT
 */
'use strict';
// Loads index.html with all its scripts in jsdom (Three.js stubbed: no WebGL
// here), clicks Convert like a user, and checks the page wiring end to end.
// Also guards that the form's default values match DEFAULT_OPTIONS.
const assert = require('assert');
const path = require('path');
const { JSDOM, ResourceLoader, VirtualConsole } = require('jsdom');
const { convert, DEFAULT_OPTIONS } = require('../src/core/converter.js');
const THREE_STUB = "window.THREE=(function(){function m(){var f=function(){};return new Proxy(f,{get:function(t,p){if(p==='domElement')return document.createElement('canvas');if(p===Symbol.toPrimitive)return function(){return 0};if(p==='then')return undefined;if(!(p in t))t[p]=m();return t[p]},set:function(t,p,v){t[p]=v;return true},apply:function(){return m()},construct:function(){return m()}})}return m()})();";
class Loader extends ResourceLoader {
  fetch(url, o) { if (/cdn\.jsdelivr\.net|\/lib\/three\//.test(url)) return Promise.resolve(Buffer.from(/three\.min/.test(url) ? THREE_STUB : '')); return super.fetch(url, o); }
}
const PAGE = path.join(__dirname, '..', 'index.html');
const PROG = 'G21 G90\nG0 X50 Y0 Z2\nG1 Z-1 F300\nG1 X-50 Y0 F500\nG1 X-50 Y3\nG1 X50 Y3 F500\nG0 Z5\nM30';
const M = { xMin: 0, xMax: 113 };   // the machine filled in by run()
async function run(setup, machine = true) {
  const errors = [];
  const vc = new VirtualConsole(); vc.on('jsdomError', e => errors.push(e.message));
  const dom = await JSDOM.fromFile(PAGE, { runScripts: 'dangerously', resources: new Loader(), pretendToBeVisual: true, virtualConsole: vc });
  await new Promise(r => dom.window.addEventListener('load', r));
  const d = dom.window.document;
  const v = id => d.getElementById(id).value, c = id => d.getElementById(id).checked;
  const defaults = {
    chordTol: v('inpChordTol'), threshold: v('inpThreshold'), xMax: v('inpXMax'),
    // 2.10.0: cutting side is a choice with no default -> xMin null
    xMin: c('radCutOne') ? '0' : (c('radCutBoth') ? '-' + v('inpXBeyond') : ''),
    rotaryAxis: v('selRotaryAxis'), xDiameter: v('selXMode') === 'diameter', invertC: c('chkInvertC'), invertX: c('chkInvertX'),
  };
  // Removed from the page: machine dynamics (2.2.0) and, 2026-10-04, the inert G93 button,
  // centre-crossing buttons and pocket-fill details (automatic / defaults now).
  const removed = ['inpMaxAngVel', 'inpMaxCRpm', 'inpCAccel', 'inpCornerMult', 'btnModeG93',
    'btnCenterSignedX', 'btnCenterAuto', 'btnCenterPocket', 'btnCenterIndex',
    'inpCenterStep', 'inpCenterRetract', 'chkAutoStep'].filter(id => d.getElementById(id));
  d.getElementById('cartInput').value = PROG;
  // a user's machine (2.10.0: required, no defaults) - setups below may change it
  if (machine) { d.getElementById('radCutOne').checked = true; d.getElementById('inpXMax').value = '113'; }
  if (setup) setup(d);
  d.getElementById('btnConvert').click();
  await new Promise(r => setTimeout(r, 300));
  const res = { out: d.getElementById('polarOutput').value, info: d.getElementById('parseInfo').textContent, errors, defaults, removed };
  dom.window.close();
  return res;
}
(async () => {
  // 2.11.1: the version shown on the page and every "?v=" cache-buster match package.json
  const fs0 = require('fs');
  const html = fs0.readFileSync(PAGE, 'utf8'), ver = require('../package.json').version;
  const tags = html.match(/\?v=[\d.]+/g) || [];
  assert.ok(tags.length >= 12 && tags.every(t => t === '?v=' + ver), 'every script/css ?v= must be ' + ver);
  assert.ok(html.includes('id="appVersion"') && html.includes('>v' + ver + '</span>'), 'page must show v' + ver);
  const a = await run();
  assert.deepStrictEqual(a.errors, [], 'page raised script errors');
  for (const [k, val] of Object.entries(a.defaults)) {
    const got = (typeof val === 'boolean' || k === 'rotaryAxis') ? val : (val === '' ? null : parseFloat(val));
    assert.strictEqual(got, DEFAULT_OPTIONS[k], `form default for ${k} differs from DEFAULT_OPTIONS`);
  }
  assert.deepStrictEqual(a.removed, [], 'removed controls must be gone from the page');
  assert.ok(!/C-vel/.test(a.info), 'no velocity check on the page');
  assert.strictEqual(a.out, convert(PROG, M), 'Convert button output != converter output');
  assert.ok(/pts/.test(a.info), 'simulator did not parse the toolpath');
  const b = await run(d => { d.getElementById('radCutBoth').checked = true; d.getElementById('inpXBeyond').value = '18'; });
  assert.strictEqual(b.out, convert(PROG, { xMin: -18, xMax: 113 }), 'cutting side "both sides" not wired through');
  // 2.10.0: nothing filled in -> refused with a clear message, no output
  const e = await run(null, false);
  assert.ok(/Cutting side is not set/.test(e.info) && !/^G1 /m.test(e.out), 'missing cutting side must be refused on the page');
  const e2 = await run(d => { d.getElementById('inpXMax').value = ''; });
  assert.ok(/X Axis Max is not set/.test(e2.info), 'missing X Axis Max must be refused on the page');
  const e3 = await run(d => { d.getElementById('radCutBoth').checked = true; d.getElementById('inpXBeyond').value = ''; });
  assert.ok(/Cutting side is not set/.test(e3.info), '"both sides" without a distance must be refused');
  // A profile that sets options with NO control on the page must still be honoured.
  const hidden = { centerMode: 'fill', centerStep: 0, centerRetract: 0, autoStepover: false, xMin: -10, xMax: 113 };
  const hp = await run(d => d.defaultView.applyProfile({ format: 'polar-cnc-profile', version: 1, name: 't', options: hidden }));
  assert.strictEqual(hp.out, convert(PROG, hidden), 'profile options without a control on the page were lost');
  const pr = await run(d => { d.getElementById('selRotaryAxis').value = 'A'; d.getElementById('chkInvertC').checked = true; });
  assert.strictEqual(pr.out, convert(PROG, Object.assign({ rotaryAxis: 'A', invertC: true }, M)), 'profile settings not wired through the page');
  // Machine profiles: every shipped profile loads into the form through applyProfile.
  const fs = require('fs');
  const profDir = path.join(__dirname, '..', 'profiles');
  for (const f of fs.readdirSync(profDir)) {
    const prof = JSON.parse(fs.readFileSync(path.join(profDir, f), 'utf8'));
    const p = await run(d => {
      d.defaultView.applyProfile(prof);
      d.getElementById('cartInput').value = 'G21 G90\nG0 X20 Y0 Z2\nG1 Z-1 F300\nG1 X30 F500\nG0 Z5\nM30';
    });
    assert.deepStrictEqual(p.errors, [], `profile ${f}: page errors`);
    // 2.10.0: a generic profile has no X travel - it blanks the fields and the page asks for them
    if (!('xMax' in prof.options)) { assert.ok(/is not set/.test(p.info), `profile ${f}: must ask for the X travel`); continue; }
    assert.strictEqual(p.out, convert('G21 G90\nG0 X20 Y0 Z2\nG1 Z-1 F300\nG1 X30 F500\nG0 Z5\nM30', prof.options),
                       `profile ${f}: the form did not reproduce the profile's options`);
  }
  const c = await run(d => { d.getElementById('cartInput').value = 'G21 G90\nG0 X20 Y0 Z5\nG0 Z-1\nG0 X35 Y10\nG0 Z5\nM30'; });
  assert.deepStrictEqual(c.errors, [], 'page raised script errors with the material map');
  assert.ok(/RAPID CUTS MATERIAL/.test(c.info), 'rapid-cut collision warning must be shown on the page');
  assert.ok(/depth -1\.00 mm/.test(c.info), 'machined depth shown on the page');
  // 2.29.0: a 4th-axis program through the page's fields, with the material map of the Wrap view
  const G4 = 'G21 G90\n(T1 D=6.0)\nT1 M6\nG0 X0 Z40 A0\nG1 Z23 F300\nG1 A360 F800\nG0 X20\nG0 Z40\nM30';
  const w = await run(d => {
    const set = (id, v) => { d.getElementById(id).value = v; };
    set('selLayout', 'wrap'); set('inpWrapRadius', '25'); set('selWrapInput', '4axis'); set('selFourthZ', 'axis'); set('selFourthFeed', 'surface');
    set('cartInput', G4);
    d.getElementById('selWrapInput').dispatchEvent(new d.defaultView.Event('change'));
    assert.ok(d.getElementById('wrapFourth').style.display === '' && d.getElementById('wrapFlatHelp').style.display === 'none', '4th-axis fields shown');
  });
  assert.deepStrictEqual(w.errors, [], 'page errors in the Wrap view');
  assert.strictEqual(w.out, convert(G4, { layout: 'wrap', wrapRadius: 25, wrapInput: '4axis', fourthZ: 'axis', fourthFeed: 'surface', xMax: 113, xMin: 0 }), '4th-axis settings not wired through the page');
  assert.ok(/smallest radius 23\.00 mm/.test(w.info) && /RAPID CUTS MATERIAL/.test(w.info), 'Wrap view: material result shown: ' + w.info);
  console.log('ui: page loads cleanly, form defaults match, buttons wired, material warnings shown, every profile loads');
})().catch(e => { console.error(e.message); process.exit(1); });
