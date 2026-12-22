/*
 * Polar CNC — Three.js 3D simulator: scene setup, scene builder,
 * per-frame updater and the feedrate-based animation loop.
 * Uses the shared state declared in ui/state.js.
 *
 * Copyright (c) 2026 Marioskiv
 * https://github.com/Marioskiv/polar-cnc-converter
 * SPDX-License-Identifier: MIT
 */
'use strict';

// ============================================================
// SECTION 3 - THREE.JS INIT
// ============================================================
function initThree() {
  var canvas = document.getElementById('c3d');
  renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x1a2028);
  var w = canvas.clientWidth, h = canvas.clientHeight || 1;
  camera = new THREE.PerspectiveCamera(50, w / h, 0.01, 100000);
  camera.position.set(60, 60, 200);
  camera.lookAt(0, 0, 0);
  controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping      = true;
  controls.dampingFactor      = 0.08;
  controls.screenSpacePanning = true;
  controls.minDistance        = 1;
  controls.maxDistance        = 50000;
  // 2.29.0: soft light from all round, a key light low from the side (so that steps in the metal
  // throw a visible shade), and a light that goes with the camera
  scene.add(new THREE.HemisphereLight(0xe8eef6, 0x39424e, 0.55));
  var dl1 = new THREE.DirectionalLight(0xfff4e6, 0.60);
  dl1.position.set(180, 120, 110); scene.add(dl1);
  var dl2 = new THREE.DirectionalLight(0x9db8dc, 0.22);
  dl2.position.set(-150, -120, -60); scene.add(dl2);
  camera.add(new THREE.DirectionalLight(0xffffff, 0.22)); scene.add(camera);
  viewRoot = new THREE.Group(); scene.add(viewRoot);   // 2.14.1: see state.js
  window.addEventListener('resize', onResize);
  onResize();
  requestAnimationFrame(animLoop);
}

function onResize() {
  var c = renderer.domElement;
  var w = c.clientWidth, h = c.clientHeight || 1;
  if (c.width !== w || c.height !== h) {
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
}

// ============================================================
// SECTION 4 - SCENE BUILDER (called once per Convert)
// ============================================================
function clearScene() {
  sceneObjects.forEach(function(obj) {
    viewRoot.remove(obj);
    obj.traverse(function(child) {
      if (child.geometry) child.geometry.dispose();
      if (child.material) {
        var mats = Array.isArray(child.material) ? child.material : [child.material];
        mats.forEach(function(m) { m.dispose(); });
      }
    });
  });
  sceneObjects   = [];
  workpieceGroup = null;
  toolGroup      = null;
  g1LineObj      = null;
  g0LineObj      = null;
  segTimeCum     = null;
}

function reg(obj) { viewRoot.add(obj); sceneObjects.push(obj); return obj; }

var simHasTilt = false;   // the program uses the tilt axis (shows the Tilt telemetry row)
function buildScene(pts) {
  clearScene();
  simHasTilt = pts.some(function (p) { return Math.abs(p.tilt || 0) > 1e-6; });
  if (window._wrapR > 0) return buildWrapScene(pts, window._wrapR);
  simWrap = false;

  // Bounds from toolpath
  var maxR = 1, zMin = Infinity, zMax = -Infinity;
  var g1ZMax = -Infinity;  // highest Z of G1 cutting moves = workpiece top surface
  pts.forEach(function(p) {
    if (Math.abs(p.r) > maxR) maxR = Math.abs(p.r);   // Signed-X can make r negative
    if (p.z < zMin) zMin = p.z;
    if (p.z > zMax) zMax = p.z;
    if (p.type === 'G1' && p.z > g1ZMax) g1ZMax = p.z;
  });
  sceneMaxR = maxR;
  if (!isFinite(zMin))   zMin   = 0;
  if (!isFinite(zMax))   zMax   = 0;
  if (!isFinite(g1ZMax)) g1ZMax = zMin;

  // Stock sized from Cartesian G-code scan; fall back to toolpath bounds if not set
  var cylR       = (window._gcodeStockR > 0) ? window._gcodeStockR : Math.max(maxR, 1);
  var stockDepth = (window._gcodeStockH > 0) ? window._gcodeStockH : Math.max(Math.abs(g1ZMax), Math.abs(zMin), 1);

  // surfaceZ: Z of the workpiece TOP FACE (where the tool first touches the material).
  //   = max Z of G1 cutting moves (not G0 rapids which are above the surface).
  //   FreeCAD convention (Z=30 surface, Z=35 retract): g1ZMax=30 → surfaceZ=30.
  //   Standard CNC (Z=0 surface, Z=-5 depth): g1ZMax=0 → surfaceZ=0.
  var surfaceZ = Math.max(g1ZMax, 0);
  sceneFaceZ = surfaceZ;

  // Workpiece group - rotation.z drives spindle in Rotary Mill Mode
  workpieceGroup = reg(new THREE.Group());

  // 2.29.0: solid metal: the face is the material map below, the side and the bottom are drawn here
  // (until 2.28.0 a transparent blue cylinder with lines). The side's upper edge follows the map, so
  // a cut that runs over the edge is open there too.
  addChuck(cylR, surfaceZ - stockDepth, Math.min(stockDepth * 0.35, cylR * 0.5));

  // ── Material removal depth map (2026-10-01) ─────────────────────────────
  // A height grid fixed to the part (inside workpieceGroup, so it turns with
  // the chuck). It replaces the plain top face. One full run gives the
  // program-wide result (e.g. rapids that cut material); a second instance is
  // advanced in step with the animation.
  matSim = null; materialStats = null;
  if (window.PolarCNC && PolarCNC.material) {
    var matCfg = { stockR: cylR, surfaceZ: surfaceZ, toolDia: simToolDia, maxCells: 420 };
    var fullRun = PolarCNC.material.createMaterial(matCfg);
    fullRun.advanceTo(pts, pts.length - 1);
    materialStats = fullRun.stats();
    matSim = PolarCNC.material.createMaterial(matCfg);
    buildMaterialMesh(matSim);
  } else {
    var faceMesh = new THREE.Mesh(new THREE.CircleGeometry(cylR, 96), metal());
    faceMesh.position.z = surfaceZ;
    workpieceGroup.add(faceMesh);
  }
  buildStockSide(cylR, surfaceZ, stockDepth, matSim);

  buildPathLines(pts);

  // Fixed scene elements (not in workpieceGroup - do not rotate)
  var axv = new Float32Array([0, 0, stockDepth * 0.55,  0, 0, -stockDepth * 1.55]);
  var axGeo = new THREE.BufferGeometry();
  axGeo.setAttribute('position', new THREE.BufferAttribute(axv, 3));
  reg(new THREE.LineSegments(axGeo,
    new THREE.LineBasicMaterial({ color: 0x3a3a3a, transparent: true, opacity: 0.55 })));

  reg(new THREE.AxesHelper(maxR * 0.22));

  buildTool(Math.max(cylR * 0.12, 3));

  // Camera: position depends on active view mode.
  // Both position and target account for surfaceZ so the camera always
  // looks at the actual workpiece face, not at world origin.
  var camDist   = Math.max(cylR * 3.9, 60);
  var centerZ   = surfaceZ - stockDepth / 2;   // centre of the workpiece cylinder
  if (viewMode === 'rotary') {
    // Rotary Mill mode: seen from the cutter's side, a little from below, so that depth is visible
    faceCamera(camDist, surfaceZ);
  } else {
    // Static 3D mode: slightly off-axis perspective centred on the workpiece
    camera.up.set(0, 1, 0);
    camera.position.set(camDist * 0.22, camDist * 0.22, surfaceZ + camDist);
    controls.target.set(0, 0, centerZ);
  }
  camera.near = camDist * 0.001;
  camera.far  = camDist * 45;
  camera.updateProjectionMatrix();
  controls.update();
}

function faceCamera(dist, z) {
  camera.up.set(0, 1, 0);
  camera.position.set(dist * 0.10, -dist * 0.50, z + dist * 0.86);
  controls.target.set(0, 0, z);
}

// ── 2.29.0: the parts both views share ──────────────────────────────────────
var METAL = 0xb4bac2;
function metal(extra) {
  var m = { color: METAL, specular: 0x4a4f55, shininess: 38, side: THREE.DoubleSide };
  Object.keys(extra || {}).forEach(function (k) { m[k] = extra[k]; });
  return new THREE.MeshPhongMaterial(m);
}

// The program's path: cuts and rapids as two line sets with draw counts per point (the trail grows
// with the animation), and the running time of every point.
var showPaths = true;
function buildPathLines(pts) {
  var g1v = [], g0v = [], c1 = 0, c0 = 0;
  g1Counts = new Int32Array(pts.length);
  g0Counts = new Int32Array(pts.length);
  segTimeCum = new Float64Array(pts.length);
  for (var i = 1; i < pts.length; i++) {
    var a = pts[i - 1], b = pts[i];
    if (b.type === 'G1') { g1v.push(a.x3, a.y3, a.z3, b.x3, b.y3, b.z3); c1++; }
    else { g0v.push(a.x3, a.y3, a.z3, b.x3, b.y3, b.z3); c0++; }
    g1Counts[i] = c1; g0Counts[i] = c0;
    segTimeCum[i] = segTimeCum[i - 1] + b.segDurNom;
  }
  function lines(v, color, opacity) {
    if (!v.length) return null;
    var g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(v), 3));
    g.setDrawRange(0, 0);
    var o = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: color, transparent: true, opacity: opacity }));
    o.visible = showPaths;
    workpieceGroup.add(o);
    return o;
  }
  g1LineObj = lines(g1v, 0x00a9bd, 0.8);
  g0LineObj = lines(g0v, 0xff8a3d, 0.45);
}
function setShowPaths(on) {
  showPaths = on;
  if (g1LineObj) g1LineObj.visible = on;
  if (g0LineObj) g0LineObj.visible = on;
}

// The chuck behind the part, with its three jaws (their size is only indicative). It turns with the part.
function addChuck(R, zBack, grip) {
  var body = new THREE.MeshPhongMaterial({ color: 0x4d555f, specular: 0x33383f, shininess: 30 });
  var jaw = new THREE.MeshPhongMaterial({ color: 0x77808b, specular: 0x444a52, shininess: 40 });
  var Rc = Math.max(R * 1.75, R + 18), depth = Math.max(R * 0.7, 14);
  var disk = new THREE.Mesh(new THREE.CylinderGeometry(Rc, Rc, depth, 72), body);
  disk.rotation.x = Math.PI / 2;
  disk.position.z = zBack - depth / 2 - 0.5;
  workpieceGroup.add(disk);
  for (var k = 0; k < 3; k++) {
    var w = Math.max(R * 0.32, 5), l = Rc - R, g = new THREE.Group();
    var m = new THREE.Mesh(new THREE.BoxGeometry(l, w, grip), jaw);
    m.position.set(R + l / 2, 0, zBack + grip / 2 - 0.5);
    g.add(m);
    g.rotation.z = Math.PI / 6 + k * Math.PI * 2 / 3;
    workpieceGroup.add(g);
  }
}

// The cutter at its real diameter (the program's tool comments; updateScene scales it), its holder and the
// router's nose. Tip at the origin, body along +Z. fallback: the diameter drawn when the program states none.
var toolFallbackD = 6, toolShownD = 0, toolCutter = null, toolHead = null, toolParts = {};
function buildTool(fallback) {
  toolFallbackD = fallback;
  toolShownD = 0;
  toolGroup = reg(new THREE.Group());
  toolCutter = new THREE.Group();
  toolHead = new THREE.Group();
  toolGroup.add(toolCutter); toolGroup.add(toolHead);
  // two flutes twisted round the core (unit diameter, unit length)
  var fl = new THREE.CylinderGeometry(0.5, 0.5, 1, 28, 40), p = fl.attributes.position;
  for (var i = 0; i < p.count; i++) {
    var x = p.getX(i), y = p.getY(i), z = p.getZ(i), r = Math.hypot(x, z);
    if (r < 1e-6) continue;
    var a = Math.atan2(z, x), k = 0.70 + 0.30 * Math.pow(Math.abs(Math.cos(a - y * 5.5)), 0.6);
    p.setX(i, x * k); p.setZ(i, z * k);
  }
  fl.computeVertexNormals();
  var flutes = new THREE.Mesh(fl, new THREE.MeshPhongMaterial({ color: 0xd9b45a, specular: 0x8a7444, shininess: 80, side: THREE.DoubleSide }));
  flutes.rotation.x = Math.PI / 2; flutes.position.z = 0.5;
  var shank = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 1, 28),
                             new THREE.MeshPhongMaterial({ color: 0xc3c9d1, specular: 0x8a9099, shininess: 90 }));
  shank.rotation.x = Math.PI / 2;
  toolCutter.add(flutes); toolCutter.add(shank);
  var nut = new THREE.Mesh(new THREE.CylinderGeometry(1, 0.72, 1, 6), new THREE.MeshPhongMaterial({ color: 0x343a42, specular: 0x555c66, shininess: 50 }));
  nut.rotation.x = Math.PI / 2;
  var nose = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 40), new THREE.MeshPhongMaterial({ color: 0x5d6670, specular: 0x444a52, shininess: 40 }));
  nose.rotation.x = Math.PI / 2;
  toolHead.add(nut); toolHead.add(nose);
  toolParts = { flutes: flutes, shank: shank, nut: nut, nose: nose };
  sizeTool(fallback);
}
function sizeTool(d) {
  if (!toolCutter || d === toolShownD) return;
  toolShownD = d;
  var fluteL = Math.max(3 * d, 8), out = fluteL + Math.max(1.5 * d, 6), by = toolParts;
  by.flutes.scale.set(d, fluteL, d); by.flutes.position.z = fluteL / 2;
  by.shank.scale.set(d, out - fluteL, d); by.shank.position.z = (out + fluteL) / 2;
  var rn = Math.max(d * 1.1, 7), ln = rn * 1.3, lb = rn * 2.6;
  by.nut.scale.set(rn, ln, rn); by.nut.position.z = out + ln / 2;
  by.nose.scale.set(rn * 1.35, lb, rn * 1.35); by.nose.position.z = out + ln + lb / 2;
}

// ── layout Wrap (2.15.0; 2.29.0: with material removal) ─────────────────────
// The outside of a cylinder (radius R0, the wrap radius) along the chuck axis, cut by a router that looks at it
// radially. The material is a map of radii (core/material-wrap.js), fixed to the part, so it turns with the chuck.
var simWrap = false;
function buildWrapScene(pts, R0) {
  simWrap = true;
  matSim = null; materialStats = null;
  var zLo = Infinity, zHi = -Infinity, dMax = 0;
  pts.forEach(function (p) {
    if (p.type === 'G1') { zLo = Math.min(zLo, p.z); zHi = Math.max(zHi, p.z); }
    if (p.toolD > dMax) dMax = p.toolD;
  });
  if (!isFinite(zLo)) { zLo = 0; zHi = 1; }
  var margin = Math.max((zHi - zLo) * 0.08, R0 * 0.25, dMax, 3);
  var z0 = zLo - margin, z1 = zHi + margin, len = z1 - z0, zMid = (z0 + z1) / 2;
  sceneMaxR = R0;
  workpieceGroup = reg(new THREE.Group());
  addChuck(R0, z0 - R0 * 0.35, R0 * 0.35);

  if (window.PolarCNC && PolarCNC.materialWrap) {
    var cfg = { stockR: R0, zMin: z0, zMax: z1, toolDia: simToolDia };
    var full = PolarCNC.materialWrap.createWrapMaterial(cfg);
    full.advanceTo(pts, pts.length - 1);
    materialStats = full.stats();
    matSim = PolarCNC.materialWrap.createWrapMaterial(cfg);
    buildWrapMesh(matSim);
  }
  // the piece of the bar the jaws hold
  var stub = new THREE.Mesh(new THREE.CylinderGeometry(R0, R0, R0 * 0.35, 96, 1, true), metal());
  stub.rotation.x = Math.PI / 2; stub.position.z = z0 - R0 * 0.175;
  workpieceGroup.add(stub);
  buildPathLines(pts);

  var axv = new Float32Array([0, 0, z0 - len * 0.3, 0, 0, z1 + len * 0.3]);
  var axGeo = new THREE.BufferGeometry();
  axGeo.setAttribute('position', new THREE.BufferAttribute(axv, 3));
  reg(new THREE.LineSegments(axGeo, new THREE.LineBasicMaterial({ color: 0x8894a3, transparent: true, opacity: 0.5 })));
  buildTool(Math.max(R0 * 0.2, 3));
  wrapView = { zMid: zMid, dist: Math.max(len * 1.7, R0 * 5.4, 70) };
  wrapCamera();
}
var wrapView = null;
// from the side, the chuck axis across the screen, the router coming from above
function wrapCamera() {
  var v = wrapView;
  camera.up.set(1, 0, 0);
  camera.position.set(v.dist * 0.62, -v.dist * 0.86, v.zMid + v.dist * 0.32);
  controls.target.set(0, 0, v.zMid);
  camera.near = v.dist * 0.001;
  camera.far = v.dist * 45;
  camera.updateProjectionMatrix();
  controls.update();
}

// ============================================================
// SECTION 5 - SCENE UPDATER (O(1) per frame)
// ============================================================
function updateScene() {
  // 2.14.1: machine view (Rotary Mill) shows the cutter on its real side; Static 3D stays as the CAM drew it.
  if (viewRoot) viewRoot.rotation.z = viewMode === 'rotary' ? cutterSideDeg * Math.PI / 180 : 0;
  if (!toolpath.length || !toolGroup) return;

  var idx  = Math.min(currentIdx, toolpath.length - 1);
  var pt   = toolpath[idx];

  // Interpolate continuously between toolpath[idx] and toolpath[idx+1] using
  // currentFrac (0..1, set by animLoop from elapsed time within this segment).
  // Without this the tool would sit still at pt for the whole segment duration
  // and then jump instantly to the next vertex — this reproduces smooth,
  // real feedrate-based motion instead of discrete point-to-point teleports.
  var pt2 = (currentFrac > 0 && idx + 1 < toolpath.length) ? toolpath[idx + 1] : null;
  var r, theta, z, x3, y3, z3, dispPt, tilt;
  if (pt2) {
    var fr = currentFrac;
    tilt  = (pt.tilt || 0) + ((pt2.tilt || 0) - (pt.tilt || 0)) * fr;
    r     = pt.r     + (pt2.r     - pt.r)     * fr;
    theta = pt.theta + (pt2.theta - pt.theta) * fr;
    z     = pt.z     + (pt2.z     - pt.z)     * fr;
    var rad = theta * Math.PI / 180;
    x3 = r * Math.cos(rad);
    y3 = r * Math.sin(rad);
    z3 = z;
    dispPt = pt2;   // telemetry (F/type/line#) reflects the move currently in progress
  } else {
    r = pt.r; theta = pt.theta; z = pt.z; tilt = pt.tilt || 0;
    x3 = pt.x3; y3 = pt.y3; z3 = pt.z3;
    dispPt = pt;
  }
  var cRad = theta * Math.PI / 180;
  sizeTool(dispPt.toolD > 0 ? dispPt.toolD : toolFallbackD);
  // Advance the material depth map with the animation (redraw only on change;
  // seeking backwards restarts it).
  // Throttled to ~10 redraws/s while playing: a full-size grid is ~90k
  // vertices, too many to rebuild on every animation frame.
  if (matSim) {
    if (matSim.advanceTo(toolpath, idx)) matDirty = true;
    var nowMs = (typeof performance !== 'undefined') ? performance.now() : Date.now();
    if (matDirty && (!isPlaying || nowMs - matLastRefresh > 100)) {
      if (simWrap) refreshWrapMesh(matSim); else refreshMaterialMesh(matSim);
      matDirty = false;  matLastRefresh = nowMs;
    }
  }
  if (g1LineObj) g1LineObj.geometry.setDrawRange(0, g1Counts[idx] * 2);
  if (g0LineObj) g0LineObj.geometry.setDrawRange(0, g0Counts[idx] * 2);

  // Extend whichever trail (G1 cut / G0 rapid) is currently in progress so its
  // last drawn vertex tracks the interpolated tool position — the trail line
  // grows smoothly in sync with the tool instead of jumping in whole segments.
  if (pt2) {
    if (pt2.type === 'G1' && g1LineObj) {
      var segIdx1 = g1Counts[idx];
      var arr1 = g1LineObj.geometry.attributes.position.array;
      var base1 = segIdx1 * 6;
      arr1[base1 + 3] = x3; arr1[base1 + 4] = y3; arr1[base1 + 5] = z3;
      g1LineObj.geometry.attributes.position.needsUpdate = true;
      g1LineObj.geometry.setDrawRange(0, (segIdx1 + 1) * 2);
    } else if (pt2.type === 'G0' && g0LineObj) {
      var segIdx0 = g0Counts[idx];
      var arr0 = g0LineObj.geometry.attributes.position.array;
      var base0 = segIdx0 * 6;
      arr0[base0 + 3] = x3; arr0[base0 + 4] = y3; arr0[base0 + 5] = z3;
      g0LineObj.geometry.attributes.position.needsUpdate = true;
      g0LineObj.geometry.setDrawRange(0, (segIdx0 + 1) * 2);
    }
  }

  // 2.15.0: Wrap - the router is radial (its body outward from the tip, along X)
  var lie = simWrap ? Math.PI / 2 : 0;
  if (viewMode === 'rotary') {
    // ROTARY MILL MODE
    // Workpiece rotates around Z (spindle axis).
    // Tool cross-slide moves along X only - Y STRICTLY LOCKED TO 0.
    workpieceGroup.rotation.set(0, 0, -cRad);
    toolGroup.position.set(r, 0, z);
    toolGroup.position.y = 0;           // hard guard - Y must always be 0
    // 2.7.0: tilting router (XZC + B): the tool leans in the X-Z plane about
    // its tip; + = tip toward the chuck axis (the top of the tool outward).
    toolGroup.rotation.set(0, tilt * Math.PI / 180 + lie, 0);
  } else {
    // STATIC 3D MODE - workpiece fixed, tool traces Cartesian shape
    workpieceGroup.rotation.set(0, 0, 0);
    toolGroup.position.set(x3, y3, z3);
    // lean in the radial plane first, then turn to the point's angle
    toolGroup.rotation.set(0, tilt * Math.PI / 180 + lie, Math.atan2(y3, x3), 'ZYX');
  }

  // Telemetry overlay
  tLine.textContent = dispPt.lineNum;
  tMode.textContent = dispPt.type;
  tMode.style.color = dispPt.type === 'G0' ? '#ff6b35' : '#00c8d4';
  tX.textContent    = r.toFixed(4);
  tC.textContent    = theta.toFixed(2);
  tZ.textContent    = z.toFixed(4);
  if (tTilt) { tTilt.textContent = tilt.toFixed(1); tTiltRow.style.display = simHasTilt ? '' : 'none'; }
  var fMode = dispPt.feedMode || 'G93';
  tF.textContent    = dispPt.f > 0
    ? (fMode === 'G93'
        ? dispPt.f.toFixed(4) + '\u2009inv/min\u2009(\u2009' + (60 / dispPt.f).toFixed(2) + 's\u2009)'
        : dispPt.f.toFixed(3) + '\u2009mm/min')
    : '\u2014';
}

// ============================================================
// SECTION 6 - ANIMATION LOOP (feedrate-based real-time kinematics)
//
// simTime advances at: dt * overrideMultiplier * speedMultiplier
//
// overrideMultiplier = feedrateSlider / 100  (0.1 - 3.0)
//   100% => machine runs at nominal G94 feed timing (1:1 real time)
//   200% => twice as fast as G-code specifies
//
// speedMultiplier = speedSlider (1 - 200)
//   Additional fast-forward on top of override
//
// Current index found via O(log n) binary search on segTimeCum[].
// ============================================================
function animLoop(ts) {
  requestAnimationFrame(animLoop);
  var dt = lastTs > 0 ? Math.min((ts - lastTs) / 1000, 0.15) : 0;
  lastTs = ts;

  if (isPlaying && toolpath.length > 0 && segTimeCum) {
    var overrideMult = parseFloat(elOverride.value) / 100;
    var speedMult    = parseFloat(elSpeed.value);
    simTime += dt * overrideMult * speedMult;

    var totalTime = segTimeCum[segTimeCum.length - 1];
    if (simTime >= totalTime) {
      currentIdx  = toolpath.length - 1;
      currentFrac = 0;
      simTime     = totalTime;
      isPlaying   = false;
      btnPP.textContent = '\u25B6\u2009Play';
    } else {
      // Binary search: find lo such that segTimeCum[lo] <= simTime < segTimeCum[lo+1]
      var lo = 0, hi = toolpath.length - 1;
      while (hi - lo > 1) {
        var mid = (lo + hi) >> 1;
        if (segTimeCum[mid] <= simTime) lo = mid; else hi = mid;
      }
      currentIdx = lo;
      // Fraction of progress through the CURRENT segment (lo -> lo+1), used by
      // updateScene() to interpolate a smooth in-between position/telemetry.
      var segSpan = segTimeCum[lo + 1] - segTimeCum[lo];
      currentFrac = segSpan > 1e-9 ? (simTime - segTimeCum[lo]) / segSpan : 0;
    }
    elTL.value = currentIdx;
    updateProgress();
  }

  updateScene();
  controls.update();
  renderer.render(scene, camera);
}

// ─── Material removal mesh (2026-10-01) ─────────────────────────────────────
// One vertex per depth-map cell. Triangles are only built where all corners
// are inside the stock disc. Colour encodes depth; cells cut by a RAPID are red.
function buildMaterialMesh(m) {
  var n = m.n, cnt = n * n;
  matPos = new Float32Array(cnt * 3);
  matCol = new Float32Array(cnt * 3);
  var idx = [];
  for (var j = 0; j < n; j++) {
    for (var i = 0; i < n; i++) {
      var k = j * n + i;
      matPos[k * 3]     = m.x0 + i * m.cell;
      matPos[k * 3 + 1] = m.x0 + j * m.cell;
      if (i < n - 1 && j < n - 1) {
        var a = k, b = k + 1, c = k + n, d = k + n + 1;
        if (m.inside[a] && m.inside[b] && m.inside[c] && m.inside[d]) idx.push(a, b, d, a, d, c);
      }
    }
  }
  matGeo = new THREE.BufferGeometry();
  matGeo.setAttribute('position', new THREE.BufferAttribute(matPos, 3));
  matGeo.setAttribute('color', new THREE.BufferAttribute(matCol, 3));
  matGeo.setIndex(idx);
  var mesh = new THREE.Mesh(matGeo, metal({ color: 0xffffff, vertexColors: true }));
  workpieceGroup.add(mesh);
  refreshMaterialMesh(m);
}

function refreshMaterialMesh(m) {
  if (!matPos || !matGeo) return;
  var n = m.n, cnt = n * n, top = m.surfaceZ;
  var span = Math.max(top - m.stats().minZ, 0.5);
  for (var k = 0; k < cnt; k++) {
    var zc = m.z[k];
    matPos[k * 3 + 2] = zc;
    paintCell(k, m.rapidHit[k], top - zc, span);
  }
  refreshStockSide(m);
  matGeo.attributes.position.needsUpdate = true;
  matGeo.attributes.color.needsUpdate = true;
  if (matGeo.computeVertexNormals) matGeo.computeVertexNormals();
}

// 2.29.0: raw stock = dull metal; machined = bright, a little bluer and darker with depth; cut by a rapid = red
function paintCell(k, hit, depth, span) {
  var r, g, b;
  if (hit) { r = 0.95; g = 0.16; b = 0.14; }
  else if (depth <= 0.005) { r = 0.60; g = 0.62; b = 0.65; }
  else {
    var t = Math.min(depth / span, 1);
    r = 0.93 - 0.40 * t; g = 0.95 - 0.30 * t; b = 0.98 - 0.16 * t;
  }
  matCol[k * 3] = r; matCol[k * 3 + 1] = g; matCol[k * 3 + 2] = b;
}

// The side of the round stock (face view): a band whose upper edge follows the material at the rim.
var sideGeo = null, SIDE_N = 240, sideR = 0, sideTop = 0;
function buildStockSide(R, top, depth, m) {
  var v = new Float32Array((SIDE_N + 1) * 6), idx = [];
  sideR = R; sideTop = top;
  for (var i = 0; i <= SIDE_N; i++) {
    var a = i / SIDE_N * Math.PI * 2, x = R * Math.cos(a), y = R * Math.sin(a);
    v.set([x, y, top, x, y, top - depth], i * 6);
    if (i < SIDE_N) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
  }
  sideGeo = new THREE.BufferGeometry();
  sideGeo.setAttribute('position', new THREE.BufferAttribute(v, 3));
  sideGeo.setIndex(idx);
  sideGeo.computeVertexNormals();
  workpieceGroup.add(new THREE.Mesh(sideGeo, metal({ color: 0x9aa1aa })));
  // one mark on the side, so that the turning is seen on a plain part too
  var mk = new THREE.Mesh(new THREE.BoxGeometry(R * 0.02 + 0.2, Math.max(R * 0.05, 0.8), depth * 0.7),
                          new THREE.MeshPhongMaterial({ color: 0xe0912f }));
  mk.position.set(R, 0, top - depth / 2);
  workpieceGroup.add(mk);
  if (m) refreshStockSide(m);
}
function refreshStockSide(m) {
  if (!sideGeo) return;
  var p = sideGeo.attributes.position, r = Math.max(sideR - 1.5 * m.cell, 0);
  for (var i = 0; i <= SIDE_N; i++) {
    var a = i / SIDE_N * Math.PI * 2;
    var ci = Math.round((r * Math.cos(a) - m.x0) / m.cell), cj = Math.round((r * Math.sin(a) - m.x0) / m.cell);
    var k = Math.max(0, Math.min(m.n - 1, cj)) * m.n + Math.max(0, Math.min(m.n - 1, ci));
    p.setZ(i * 2, m.inside[k] ? m.z[k] : sideTop);
  }
  p.needsUpdate = true;
}

// The round part of the Wrap view: one vertex per cell of the map of radii, closed round the axis, with end faces.
var capGeo = null;
function buildWrapMesh(m) {
  var cnt = m.na * m.nz, idx = [];
  matPos = new Float32Array(cnt * 3);
  matCol = new Float32Array(cnt * 3);
  for (var iz = 0; iz < m.nz - 1; iz++) for (var ia = 0; ia < m.na; ia++) {
    var n = (ia + 1) % m.na, a = iz * m.na + ia, b = iz * m.na + n, c = a + m.na, d = b + m.na;
    idx.push(a, b, d, a, d, c);
  }
  matGeo = new THREE.BufferGeometry();
  matGeo.setAttribute('position', new THREE.BufferAttribute(matPos, 3));
  matGeo.setAttribute('color', new THREE.BufferAttribute(matCol, 3));
  matGeo.setIndex(idx);
  workpieceGroup.add(new THREE.Mesh(matGeo, metal({ color: 0xffffff, vertexColors: true })));
  // the free end: a fan whose rim follows the last ring
  var ci = [];
  for (var k = 0; k < m.na; k++) ci.push(m.na, k, (k + 1) % m.na);
  capGeo = new THREE.BufferGeometry();
  capGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array((m.na + 1) * 3), 3));
  capGeo.setIndex(ci);
  workpieceGroup.add(new THREE.Mesh(capGeo, metal({ color: 0x9aa1aa })));
  var mk = new THREE.Mesh(new THREE.BoxGeometry(m.stockR * 0.5, Math.max(m.stockR * 0.05, 0.6), 0.3),
                          new THREE.MeshPhongMaterial({ color: 0xe0912f }));
  mk.position.set(m.stockR * 0.6, 0, m.zMin + (m.nz - 1) * m.cellZ + 0.1);
  workpieceGroup.add(mk);
  refreshWrapMesh(m);
}
function refreshWrapMesh(m) {
  if (!matPos || !matGeo) return;
  var span = Math.max(m.stockR - (materialStats ? materialStats.minR : m.stats().minR), 0.5);
  var last = (m.nz - 1) * m.na, cap = capGeo.attributes.position;
  for (var ia = 0; ia < m.na; ia++) {
    var cs = Math.cos(ia * m.cellA), sn = Math.sin(ia * m.cellA);
    for (var iz = 0; iz < m.nz; iz++) {
      var k = iz * m.na + ia, r = m.rho[k];
      matPos[k * 3] = r * cs; matPos[k * 3 + 1] = r * sn; matPos[k * 3 + 2] = m.zMin + iz * m.cellZ;
      paintCell(k, m.rapidHit[k], m.stockR - r, span);
    }
    cap.setXYZ(ia, m.rho[last + ia] * cs, m.rho[last + ia] * sn, m.zMin + (m.nz - 1) * m.cellZ);
  }
  cap.setXYZ(m.na, 0, 0, m.zMin + (m.nz - 1) * m.cellZ);
  cap.needsUpdate = true;
  capGeo.computeVertexNormals();
  matGeo.attributes.position.needsUpdate = true;
  matGeo.attributes.color.needsUpdate = true;
  matGeo.computeVertexNormals();
  matGeo.computeBoundingSphere();
  capGeo.computeBoundingSphere();
}
