/*
 * Polar CNC — test suite: a 4th-axis program (X Y Z A) as the input of layout "Wrap", and the material
 * removal on a cylinder (material-wrap.js).
 *
 * Copyright (c) 2026 Marioskiv
 * https://github.com/Marioskiv/polar-cnc-converter
 * SPDX-License-Identifier: MIT
 */
'use strict';
// The CAM's tool tip on the part (x, angle A, radius) is worked out from the input by itself here, and
// compared with where the output puts it (Z, C, X), block by block; and the time of every cutting block.
const assert = require('assert');
const { convert } = require('../src/core/converter.js');
const { createWrapMaterial } = require('../src/core/material-wrap.js');
let checks = 0;
function ok(c, m) { checks++; assert.ok(c, m); }
function near(a, b, tol, m) { ok(Math.abs(a - b) <= tol, m + ': ' + a + ' / ' + b); }
const BASE = { layout: 'wrap', wrapInput: '4axis', wrapRadius: 25, xMax: 200, fourthZ: 'axis', fourthFeed: 'surface' };
const opt = o => Object.assign({}, BASE, o);

function blocks(out) {               // positions after every G0 / G1 of the output
  const res = []; let p = { X: null, Z: null, C: null };
  for (const l of out.split('\n')) {
    if (!/^G[01]\s/.test(l)) continue;
    const q = Object.assign({}, p); let F = null;
    l.replace(/([XZCF])(-?[\d.]+)/g, (m, k, v) => { if (k === 'F') F = +v; else q[k] = +v; });
    res.push({ g: l.slice(0, 2), from: p, to: q, F }); p = q;
  }
  return res;
}

// 1. random cutting moves: one block each, the tip where the CAM has it, the time = the tip's way at F
let seed = 7; const rnd = (a, b) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return a + (b - a) * seed / 0x7fffffff; };
for (const unit of [1, 25.4]) for (const o of [{}, { fourthReverse: true }, { fourthZ: 'surface' }, { invertC: true }, { xDiameter: true }]) {
  const O = opt(o), zero = O.fourthZ === 'axis' ? 0 : 25;
  let g = (unit === 1 ? 'G21' : 'G20') + ' G90\nG0 Z' + ((40 - zero) / unit).toFixed(5) + '\nG0 X0 A0\nG1 Z' + ((24 - zero) / unit).toFixed(5) + ' F' + 200 / unit + '\n';
  const pts = [{ x: 0, a: 0, r: 24 }];
  for (let i = 0; i < 40; i++) {
    const p = { x: rnd(-20, 60), a: rnd(-900, 900), r: rnd(15, 25) };
    pts.push(p);
    g += 'X' + (p.x / unit).toFixed(6) + ' A' + p.a.toFixed(4) + ' Z' + ((p.r - zero) / unit).toFixed(6) + ' F' + (700 / unit).toFixed(4) + '\n';
  }
  const cut = blocks(convert(g + 'G0 Z' + (40 - zero) / unit + '\nM30', O)).filter(b => b.g === 'G1');
  ok(cut.length === pts.length, 'one output block for one input block');
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i], q = pts[i - 1], b = cut[i].to, sx = O.xDiameter ? 2 : 1;
    const sign = (O.fourthReverse ? 1 : -1) * (O.invertC ? -1 : 1);
    near(b.X / sx, p.r, 2e-3, 'radius'); near(b.Z, p.x, 2e-3, 'along'); near(b.C, sign * p.a, 2e-3, 'angle');
    let L = 0; const N = 400;
    for (let k = 0; k < N; k++) {
      const r = q.r + (p.r - q.r) * (k + 0.5) / N;
      L += Math.hypot((p.x - q.x) / N, (p.r - q.r) / N, r * (p.a - q.a) * Math.PI / 180 / N);
    }
    near(1 / cut[i].F, L / 700, L / 700 * 0.004, 'time of the block');
  }
}

// 2. F as a 4th-axis control runs it: over X and Z only; A alone = degrees per minute (also in inches)
{
  const g = 'G21 G90\nG0 X0 Z40 A0\nG1 Z20 F200\nG1 A90 F360\nG1 X10 A180 F500\nM30';
  const c = blocks(convert(g, opt({ fourthFeed: 'control' }))).filter(b => b.g === 'G1');
  near(1 / c[1].F, 90 / 360, 1e-4, 'A alone: deg/min'); near(1 / c[2].F, 10 / 500, 1e-4, 'X with A: mm/min over X');
  const i = blocks(convert(g.replace('G21', 'G20').replace('Z40', 'Z1.5').replace('Z20 F200', 'Z0.8 F8').replace('X10 A180 F500', 'X1 A180 F20'),
    opt({ fourthFeed: 'control' }))).filter(b => b.g === 'G1');
  near(1 / i[1].F, 90 / 360, 1e-4, 'inch program: A alone still deg/min'); near(1 / i[2].F, 1 / 20, 1e-4, 'inch program: X with A');
}
// 3. a program in G93: its own times; back to G94 needs a new F, as in LinuxCNC
{
  const g = 'G21 G90\nG0 X0 Z40 A0\nG1 Z20 F200\nG93\nG1 X5 A90 F2\nX9 A200 F4\nG94 G1 Z30 F500\nM30';
  const c = blocks(convert(g, opt({ fourthFeed: null }))).filter(b => b.g === 'G1');
  near(c[1].F, 2, 1e-3, 'G93 time kept'); near(c[2].F, 4, 1e-3, 'G93 time kept (modal G1)');
  near(1 / c[3].F, 10 / 500, 1e-4, 'G94 again');
  assert.throws(() => convert(g.replace('Z30 F500', 'Z30'), opt()), /without a feed rate/); checks++;
  assert.throws(() => convert(g.replace('A200 F4', 'A200'), opt()), /needs its own F/); checks++;
}
// 4. incremental, A never stated, and the ends of real programs
{
  const c = blocks(convert('G21 G90\nG0 X0 Z40 A10\nG91 G1 Z-20 F200\nG1 A90 F500\nG90 G0 Z40\nM30', opt()));
  near(c[c.length - 1].to.C, -100, 1e-3, 'G91 A adds to the angle'); near(c[c.length - 1].to.X, 40, 1e-3, 'back out');
  ok(/G0 Z0\.0000 C0\.0000/.test(convert('G21 G90\nG0 X0 Z40\nG1 Z24 F100\nG1 X10\nM30', opt())), 'A never stated: C 0 is written');
  const kiri = 'G21 G90\nG0 X0 Y0 Z40\nG1 Z24 F100\nG1 A-360 F500\nG0 Z40\nG92.4 A0 R0\nM30';
  ok(/A reset removed/.test(convert(kiri, opt())), 'Kiri: G92.4 at the end');
  ok(!/^[^(]*\bA-?\d/m.test(convert(kiri, opt())), 'no A word is left in the output');
  assert.throws(() => convert(kiri.replace('M30', 'G1 A5 F100\nM30'), opt()), /more A moves after it/); checks++;
}
// 5. refused with a reason
for (const [g, o, re] of [
  ['G0 X0 Z40 A0\nG1 Z24 F100\nG1 A90', { fourthFeed: null }, /choose what it means/],
  ['G0 X0 Z40 A0', { fourthZ: null }, /choose where its Z0 is/],
  ['G0 X0 Y5 Z40 A0', {}, /no Y axis/],
  ['G0 X0 Z40 A0\nG1 Z24 F100\nG2 X10 I5 J0', {}, /arcs in a 4th-axis/],
  ['G0 X0 Z40 A0\nG81 X5 Z20 R30 F100', {}, /canned cycles/],
  ['G0 X0 Z40 A0\nG1 Z-1 F100', {}, /past the chuck axis/],
  ['G0 X0 Z40 B10', {}, /B axis word/],
  ['G0 X0 Z40 A0', { wrapInput: 'flat' }, /4th axis can be converted too/],
]) { assert.throws(() => convert('G21 G90\n' + g + '\nM30', opt(o)), re); checks++; }

// 6. material on the cylinder: a ring groove and a slot along the part, by their geometry
const P = (r, theta, z, type, line) => ({ r, theta, z, type, lineNum: line || 1, toolD: 6 });
{
  const m = createWrapMaterial({ stockR: 20, zMin: -10, zMax: 30, toolDia: null });
  m.advanceTo([P(25, 0, 10, 'G0'), P(18, 0, 10, 'G1'), P(18, -360, 10, 'G1'), P(25, -360, 10, 'G0')], 3);
  let lo = 1e9, hi = -1e9, worst = 0;
  for (let i = 0; i < m.nz; i++) for (let a = 0; a < m.na; a++) if (m.rho[i * m.na + a] < 19.9) { const z = m.zMin + i * m.cellZ; lo = Math.min(lo, z); hi = Math.max(hi, z); }
  near(hi - lo, 6, 2 * m.cellZ, 'ring groove as wide as the tool'); near((hi + lo) / 2, 10, m.cellZ, 'where it was cut');
  const mid = Math.round((10 - m.zMin) / m.cellZ) * m.na;
  for (let a = 0; a < m.na; a++) worst = Math.max(worst, Math.abs(m.rho[mid + a] - 18));
  near(worst, 0, 0.02, 'its floor is round, at the depth'); ok(m.stats().rapidCutCells === 0, 'no rapid in material');
  // the slot: a flat floor (a radial end mill), walls parallel to the tool
  const s = createWrapMaterial({ stockR: 20, zMin: -10, zMax: 30, toolDia: null });
  s.advanceTo([P(25, 0, 0, 'G0'), P(15, 0, 0, 'G1'), P(15, 0, 20, 'G1')], 2);
  const row = Math.round(20 / s.cellZ) * s.na; let half = 0;
  for (let a = -60; a <= 60; a++) { const r = s.rho[row + (a + s.na) % s.na], f = a * s.cellA; if (r < 19.9) { near(r * Math.cos(f), 15, 0.01, 'flat floor'); half = Math.max(half, f); } }
  near(20 * Math.sin(half), 3, 20 * s.cellA, 'half width at the surface');
  // a rapid through the part is marked, with its line; going back in time restores the stock
  const h = createWrapMaterial({ stockR: 20, zMin: -10, zMax: 30, toolDia: null });
  const pts = [P(25, 0, 0, 'G0', 1), P(19, 0, 0, 'G1', 2), P(19, 0, 15, 'G0', 3)];
  h.advanceTo(pts, 2); ok(h.stats().rapidCutCells > 0 && h.stats().rapidLines.join() === '3', 'rapid in material: line 3');
  h.advanceTo(pts, 0); ok(h.rho.every(r => r === 20), 'back at the start: whole stock');
}
console.log('4th axis: ' + checks + ' checks passed');
