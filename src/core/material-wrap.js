/*
 * Polar CNC — material removal on the OUTSIDE of a cylinder (layout Wrap, router radial).
 * Pure: no DOM, no globals. Browser: PolarCNC.materialWrap   Node: require('./material-wrap.js')
 *
 * The round part is a map of radii: for every place along the part (z) and every angle round it,
 * how far the material reaches from the chuck axis. A radial end mill whose tip stands at radius r
 * covers a flat disk of its own radius across its axis: at the angle phi from the tool's axis its
 * end is at r / cos(phi) from the chuck axis, as long as the surface there is still inside the
 * tool's width (rho sin(phi) <= half chord of the disk). The radius of the map can only go down.
 * What a map of radii cannot show is an undercut (material above air); a radial end mill makes
 * only very small ones, at the foot of deep walls.
 *
 * The same interface as material.js: advanceTo(points, index), stats(), and rapids that cut
 * material (a collision) are marked.
 *
 * Copyright (c) 2026 Marioskiv
 * https://github.com/Marioskiv/polar-cnc-converter
 * SPDX-License-Identifier: MIT
 */
(function (root, factory) {
  'use strict';
  var isNode = typeof module === 'object' && module.exports;
  var api = factory();
  if (isNode) module.exports = api;
  else { root.PolarCNC = root.PolarCNC || {}; root.PolarCNC.materialWrap = api; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var EPS = 0.01;   // mm: changes smaller than this are not counted as cutting

  // cfg: { stockR, zMin, zMax, toolDia, maxAngles (default 480), maxZ (default 400) }
  function createWrapMaterial(cfg) {
    var R = cfg.stockR;
    var len = Math.max(cfg.zMax - cfg.zMin, 0.1);
    var na = Math.max(72, Math.min(cfg.maxAngles || 480, Math.ceil(2 * Math.PI * R / 0.25)));
    var cellA = 2 * Math.PI / na;
    var nz = Math.max(8, Math.min(cfg.maxZ || 400, Math.ceil(len / 0.25))) + 1;
    var cellZ = len / (nz - 1);
    var defaultToolR = cfg.toolDia > 0 ? cfg.toolDia / 2 : null;

    var rho = new Float32Array(na * nz);        // index = iz * na + ia
    var rapidHit = new Uint8Array(na * nz);
    var done = -1, stats, changed = false;

    function reset() {
      rho.fill(R);
      rapidHit.fill(0);
      done = -1;
      changed = true;
      stats = { cutCells: 0, rapidCutCells: 0, rapidLines: [], minR: R, unknownToolSegs: 0 };
    }

    function stamp(r, ang, z, isRapid, lineNum, tr) {
      if (r >= R - EPS || r <= 0) return;
      var i0 = Math.max(0, Math.ceil((z - tr - cfg.zMin) / cellZ - 1e-9));
      var i1 = Math.min(nz - 1, Math.floor((z + tr - cfg.zMin) / cellZ + 1e-9));
      var hit = false, mid = Math.round(ang / cellA);
      for (var iz = i0; iz <= i1; iz++) {
        var dz = cfg.zMin + iz * cellZ - z, half = Math.sqrt(Math.max(tr * tr - dz * dz, 0));
        // the angle at which the end of the tool leaves its own width
        var span = Math.min(Math.atan2(half, r), Math.PI / 2 - 0.01), n = Math.ceil(span / cellA);
        for (var k = -n; k <= n; k++) {
          var phi = (mid + k) * cellA - ang, c = Math.cos(phi);
          if (c < 0.01) continue;
          var ia = ((mid + k) % na + na) % na, idx = iz * na + ia, now = rho[idx], to = r / c;
          if (to > now - EPS || now * Math.abs(Math.sin(phi)) > half + 1e-9) continue;
          if (now >= R - EPS) stats.cutCells++;
          if (isRapid) {
            if (!rapidHit[idx]) { rapidHit[idx] = 1; stats.rapidCutCells++; }
            hit = true;
          }
          rho[idx] = to;
          changed = true;
          if (to < stats.minR) stats.minR = to;
        }
      }
      if (hit && stats.rapidLines.indexOf(lineNum) < 0 && stats.rapidLines.length < 50) stats.rapidLines.push(lineNum);
    }

    // one block between two points { r, theta (deg), z }, linear in joint space as the machine moves
    function stampSegment(a, b) {
      var tr = b.toolD > 0 ? b.toolD / 2 : defaultToolR;
      if (tr === null) { tr = Math.max(cellZ, R * cellA) * 0.5; stats.unknownToolSegs++; }
      if (a.r >= R - EPS && b.r >= R - EPS) return;
      var da = (b.theta - a.theta) * Math.PI / 180, dz = b.z - a.z, dr = b.r - a.r;
      var way = Math.sqrt(dz * dz + dr * dr + R * R * da * da);
      // a step no longer than a quarter of the tool, nor than two cells: no scallops of the drawing's own
      var step = Math.max(Math.min(tr * 0.25, 2 * Math.min(cellZ, R * cellA)), 0.02);
      var steps = Math.max(1, Math.ceil(way / step));
      for (var s = 1; s <= steps; s++) {
        var t = s / steps;
        stamp(a.r + dr * t, (a.theta * Math.PI / 180) + da * t, a.z + dz * t, b.type === 'G0', b.lineNum, tr);
      }
    }

    function advanceTo(points, idx) {
      changed = false;
      idx = Math.min(idx, points.length - 1);
      if (idx < done) reset();
      if (done < 0) done = 0;
      for (var p = done + 1; p <= idx; p++) stampSegment(points[p - 1], points[p]);
      if (idx > done) done = idx;
      return changed;
    }

    reset();
    return {
      na: na, nz: nz, cellA: cellA, cellZ: cellZ, zMin: cfg.zMin, stockR: R,
      rho: rho, rapidHit: rapidHit, reset: reset, advanceTo: advanceTo,
      stats: function () { return stats; }
    };
  }

  return { createWrapMaterial: createWrapMaterial };
});
