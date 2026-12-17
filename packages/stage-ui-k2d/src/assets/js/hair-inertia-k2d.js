// Copyright (c) 2026 live2d-skill contributors. MIT license, see LICENSE.txt.
import { clamp, lerp, sstep, DEG, TAU, smoother } from './head3d-k2d';

export const FIXED_DT = 1 / 240;

export function puruXY(dt, out) {
  out[0] = out[1] = 0;
  if (dt < 0 || dt > 0.95) return;
  const ANT = 0.04, SWELL = 0.082;
  if (dt < ANT) { out[0] = out[1] = -smoother(dt / ANT) * 0.16; return; }
  if (dt < ANT + SWELL) {
    const e = smoother((dt - ANT) / SWELL);
    out[0] = lerp(-0.16, 0.22, e);
    out[1] = lerp(-0.16, 0.42, e);
    return;
  }
  const bt = dt - (ANT + SWELL), decay = Math.exp(-bt * 4.2);
  out[0] = decay * (Math.cos(TAU * bt * 4.0) * 0.78 + Math.sin(TAU * bt * 6.9 + 0.25) * 0.22) * 0.21;
  out[1] = decay * (Math.cos(TAU * bt * 5.0 + 0.08) * 0.8 + Math.sin(TAU * bt * 8.3 + 0.65) * 0.2) * 0.39;
}

export function createHairInertiaPhysics(model, byName, head, tune, eyeTune, user, q = new URLSearchParams()) {
  const { HX, R0, S, TILT_Y0, SKIN, SHELL, pose, body, surfMap, pitchY, headPose, bodyT, clumpPose, hairPose } = head;

  // Weighty silk-curtain multi-clump profiles (zeta ~ 0.36-0.44) for fluid sweeping hair waves without stiff stick whipping.
  const SWAY = {
    bangs: { k: 210, c: 13.0, gain: 0.50, grav: 0.10, z: 1.0, turn: 0.90, drag: 0.32 },
    side: { k: 108, c: 8.6, gain: 0.78, grav: 0.24, z: 0.75, turn: 1.20, drag: 0.65 },
    back: { k: 72, c: 7.0, gain: 0.92, grav: 0.30, z: -0.8, turn: 1.28, drag: 0.76 },
    tail: { k: 56, c: 5.8, gain: 1.08, grav: 0.38, z: -0.9, turn: 1.35, drag: 0.85 },
    ahoge: { k: 150, c: 6.2, gain: 1.30, grav: 0.14, z: 0.5, turn: 1.10, drag: 0.55 },
    ribbon: { k: 120, c: 9.2, gain: 0.72, grav: 0.22, z: -0.6, turn: 1.05, drag: 0.55 },
  };
  const CLUMP_SWAY = {
    bangs: { k: 210, c: 12.5, gain: 0.52, grav: 0.09, z: 0.90, turn: 0.92, drag: 0.32, seed: 1.1, tipK: 0.78, tipC: 0.72, tipMul: 1.18 },
    side: { k: 118, c: 8.8, gain: 0.78, grav: 0.22, z: 0.72, turn: 1.18, drag: 0.62, seed: 2.7, tipK: 0.72, tipC: 0.68, tipMul: 1.24 },
    back: { k: 82, c: 7.4, gain: 0.88, grav: 0.28, z: -0.80, turn: 1.25, drag: 0.72, seed: 4.3, tipK: 0.68, tipC: 0.66, tipMul: 1.28 },
  };
  for (const k in SWAY) {
    Object.assign(SWAY[k], { phi: 0, w: 0, phi2: 0, w2: 0, by: 0, wy: 0, seed: 1.7 + Object.keys(SWAY).indexOf(k) * 1.9, yv: 0, ys: 0, lenScale: 1 });
  }

  const SWAY_INST = [];
  const swayByLayer = {};
  const CLUMP_DEF = {};
  const clumpResetters = [];

  function swayInst(grp, clump = false, lenPx = 0, groupId = null) {
    const g = (clump && CLUMP_SWAY[grp]) || SWAY[grp];
    const i = SWAY_INST.length;
    const refLen = (grp === 'bangs' ? 420 : grp === 'side' ? 760 : 960) * S;
    const lenScale = lenPx > 1 ? clamp(Math.sqrt(refLen / lenPx), 0.72, 1.26) : 1;
    const s = {
      g, grp, clump, lenScale, groupId,
      phi: 0, w: 0, phi2: 0, w2: 0, by: 0, wy: 0, yv: 0, ys: 0,
      vk: Math.sin(i * 2.4 + 0.5),
      vc: Math.sin(i * 4.1 + 1.1),
      vg: Math.sin(i * 1.3 + 2.0),
      ds: i * 1.9,
      maxPeakDeg: 0,
    };
    SWAY_INST.push(s);
    return s;
  }

  const PHYS_DEF = {
    jelly: { k: 120, c: 6, gain: 1, grav: 0, tip: 1.6, squash: 1, pulse: 0, max: 0.35 },
    cloth: { k: 96, c: 6.2, gain: 1.15, grav: 0.32, tip: 1.7, squash: 1, pulse: 0, max: 0.58 },
    pendulum: { k: 72, c: 5.2, gain: 0.72, grav: 1, tip: 1.18, squash: 0, pulse: 0, max: 0.38 },
    rigid: { k: 160, c: 9, gain: 0.5, grav: 0, tip: 1, squash: 0, pulse: 0, max: 0.08 },
    sprout: { k: 90, c: 6.2, gain: 1.35, grav: 0.16, tip: 1.28, squash: 2.5, pulse: 0, max: 0.36 },
  };
  const PHYS = [];
  const PHYS_BY_ID = {};
  const PHYS_BY_LAYER = {};
  for (const spec of model.physics || []) {
    const base = byName[(spec.layers || [])[0]];
    if (!base || !PHYS_DEF[spec.type]) continue;
    const s = Object.assign({}, PHYS_DEF[spec.type], spec, { phi: 0, w: 0, phi2: 0, w2: 0, by: 0, wy: 0, seed: PHYS.length * 1.7, ug: 1 });
    if (s.type === 'pendulum') {
      s.c = Math.max(s.c, 4.8);
      s.gain = Math.min(s.gain, 0.78);
      s.max = Math.min(s.max, 0.40);
      s.tip = Math.min(s.tip, 1.22);
    }
    const pv = spec.pivot || [0.5, 0];
    s.px = base.x + pv[0] * base.w;
    s.py = base.y + pv[1] * base.h;
    s.len = Math.max(8 * S, (typeof spec.len === 'number' ? spec.len : 1 - pv[1]) * base.h);
    s.up = Math.max(8 * S, s.py - base.y);
    s.hw = Math.max(8 * S, base.w / 2);
    s.rad = Math.max(s.up, 0.9 * Math.max(s.px - base.x, base.x + base.w - s.px));
    PHYS.push(s);
    PHYS_BY_ID[s.id] = s;
    for (const n of spec.layers) PHYS_BY_LAYER[n] = s;
  }

  const forcedSway = q.has('sway') ? +q.get('sway') : null;
  const swaySpread = q.has('swaySpread') ? +q.get('swaySpread') : 0;
  const forcedPhys = q.has('physPhi') ? +q.get('physPhi') : null;
  const forcedPhysBy = q.has('physBy') ? +q.get('physBy') : 0;
  const forcedPuru = q.has('puruT') ? +q.get('puruT') : null;
  const HAIR_BEND = q.has('hairBend') ? +q.get('hairBend') : 1;
  const HAIR_WRAP = clamp(q.has('hairWrap') ? +q.get('hairWrap') : (typeof model.hairWrap === 'number' ? model.hairWrap : 0), 0, 1);
  const HAIR_FLOW = clamp(q.has('hairFlow') ? +q.get('hairFlow') : 1, 0, 2);

  function sampleFlow(flow, x, y, outF) {
    const gw = flow.w, gh = flow.h;
    const fx = clamp(((x - flow.x) / Math.max(1, flow.bw)) * gw - 0.5, 0, gw - 1.001);
    const fy = clamp(((y - flow.y) / Math.max(1, flow.bh)) * gh - 0.5, 0, gh - 1.001);
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
    const ux = fx - x0, uy = fy - y0;
    const i00 = y0 * gw + x0, i10 = y0 * gw + x1, i01 = y1 * gw + x0, i11 = y1 * gw + x1;
    const tx = lerp(lerp(flow.tx[i00], flow.tx[i10], ux), lerp(flow.tx[i01], flow.tx[i11], ux), uy) * 0.01;
    const ty = lerp(lerp(flow.ty[i00], flow.ty[i10], ux), lerp(flow.ty[i01], flow.ty[i11], ux), uy) * 0.01;
    const nrm = Math.hypot(tx, ty) || 1;
    outF[0] = tx / nrm;
    outF[1] = ty / nrm;
    outF[2] = lerp(lerp(flow.k[i00], flow.k[i10], ux), lerp(flow.k[i01], flow.k[i11], ux), uy) * 0.01;
  }

  let accum = 0;
  let simTimeMs = 0;
  let windX = 0, windY = 0;
  let prevHx = null, prevHy = null, prevYawS = null, prevBx = null, prevBy = null;
  let frameKinPrev = null;
  let headVX = 0, headVY = 0, bodyVX = 0, bodyVY = 0;
  let physPulse = 0;
  let pendingKickX = 0, pendingKickY = 0;
  const puruTmp = [0, 0];

  function injectImpulse(kickX = 0, kickY = 0, bounceVel = 0) {
    pendingKickX += kickX;
    pendingKickY += kickY;
    if (bounceVel !== 0) {
      body.bounceV += bounceVel * S;
      body.hemW += bounceVel * 0.0007;
    }
  }

  function stepSub(h, state, kin) {
    simTimeMs += h * 1000;
    const { eyes, eyeRest, idle, exprName, dragAccX = 0, dragAccY = 0 } = state;
    const inertia = typeof tune.inertia === 'number' ? tune.inertia : 1;
    const swayGain = tune.sway * user.sway * inertia;

    // Normalize kinematic displacements to reference coordinates so inertia gain is identical across canvas resolutions.
    const invS = 1 / Math.max(S, 1e-4);
    const hx = kin.hx;
    const hy = kin.hy;
    const yawS = kin.yawS;

    const vx = prevHx === null ? 0 : (hx - prevHx) / h;
    prevHx = hx;
    const dv = (vx - headVX) + dragAccX * h + pendingKickX;
    headVX = vx;

    const vy = prevHy === null ? 0 : (hy - prevHy) / h;
    prevHy = hy;
    const dvy = (vy - headVY) + dragAccY * h + pendingKickY;
    headVY = vy;

    const yawV = prevYawS === null ? 0 : (yawS - prevYawS) / h;
    prevYawS = yawS;

    pendingKickX = 0;
    pendingKickY = 0;

    // Grounded vertical body bounce + gown hem wave (underdamped elastic feel, zero belly warp).
    body.bounceV += (-165 * body.bounceY - 11.5 * body.bounceV) * h;
    body.bounceY = clamp(body.bounceY + body.bounceV * h, -52 * S, 64 * S);
    body.hemW += (-58 * body.hemPhi - 3.6 * body.hemW - dv * 0.0011 * inertia) * h;
    body.hemPhi = clamp(body.hemPhi + body.hemW * h, -0.55, 0.55);

    const roll = kin.roll;
    const ts = simTimeMs / 1000;
    const follow = 1 - Math.exp(-h * 38);
    const amt = swayGain / 1.5;

    for (const key of ['R', 'L']) {
      const e = eyes[key];
      if (!e) continue;
      const j = e.jig, late = key === 'L';
      const op = Math.min(e.open, 1);
      if (op < 0.4 * eyeRest) j.armed = true;
      else if (j.armed && op >= 0.94 * eyeRest) { j.armed = false; j.t0 = ts + (late ? 0.026 : 0); }
      if (forcedPuru !== null) {
        puruXY(forcedPuru, puruTmp);
        j.px = puruTmp[0]; j.py = puruTmp[1]; j.sh = 0;
      } else {
        puruXY(ts - j.t0, puruTmp);
        j.px += (puruTmp[0] * (late ? 0.96 : 1) - j.px) * follow;
        j.py += (puruTmp[1] * (late ? 0.96 : 1) - j.py) * follow;
        const idx = late ? 1 : 0;
        j.sh = idle ? Math.sin(TAU * (ts * 1.45 + idx * 0.17)) * 0.006 + Math.sin(TAU * (ts * 2.35 + idx * 0.31)) * 0.003 : 0;
      }
      if (forcedSway !== null) {
        j.jx = j.jy = 0; j.pgx = e.gx; j.pgy = e.gy;
      } else {
        j.vx += (-(e.gx - j.pgx) * 20 * 9 - dv * 0.004) * amt;
        j.vy += (-(e.gy - j.pgy) * 13 * 9 - dvy * 0.004) * amt;
        j.pgx = e.gx; j.pgy = e.gy;
        j.vx += (-260 * j.jx - 13 * j.vx) * h; j.jx += j.vx * h;
        j.vy += (-260 * j.jy - 13 * j.vy) * h; j.jy += j.vy * h;
        j.jx = clamp(j.jx, -9, 9);
        j.jy = clamp(j.jy, -7, 7);
      }
    }

    const bx = kin.bx, bvx = prevBx === null ? 0 : (bx - prevBx) / h;
    prevBx = bx;
    const dvB = bvx - bodyVX; bodyVX = bvx;
    const byy = kin.byy - body.bounceY * invS, bvy = prevBy === null ? 0 : (byy - prevBy) / h;
    prevBy = byy;
    const dvyB = bvy - bodyVY; bodyVY = bvy;
    physPulse = idle ? Math.sin(simTimeMs * 0.0023) : 0;

    for (const s of PHYS) {
      if (forcedPhys !== null || forcedSway !== null) {
        s.phi = s.phi2 = forcedPhys !== null ? forcedPhys : forcedSway;
        s.by = forcedPhysBy;
        continue;
      }
      const onBody = s.attach === 'body';
      const rawA = onBody ? dvB : dv;
      const rawAy = onBody ? dvyB : dvy;
      const a = 3200 * Math.tanh(rawA / 3200);
      const ay = 2800 * Math.tanh(rawAy / 2800);
      const exA = s.expr ? (s.expr[exprName] || 0) * DEG : 0;
      const rest = -(onBody ? body.roll : roll) * s.grav * (s.type === 'pendulum' || s.type === 'sprout' ? -1 : 1) + 0.004 * Math.sin(simTimeMs * 0.0013 + s.seed) * (idle ? 1 : 0) + exA;
      const sg = s.gain * user.sway * s.ug * inertia;
      s.w -= (a * sg) / (s.type === 'pendulum' ? 920 : 520);
      if (s.twitch && idle) {
        const tw = s.twitch, ev = tw.every || [4, 9];
        const rnd = (i) => { const v = Math.sin((s.seed + 1) * 12.9898 + i * 78.233) * 43758.5453; return v - Math.floor(v); };
        if (s.twT === undefined) { s.twI = 0; s.twL = 0; s.twT = ev[0] + (ev[1] - ev[0]) * rnd(0); }
        s.twT -= h;
        if (s.twT <= 0) {
          s.w += tw.kick; s.w2 += tw.kick * 1.3;
          if (++s.twL < (tw.n || 1)) s.twT = tw.gap || 0.13;
          else { s.twL = 0; s.twT = ev[0] + (ev[1] - ev[0]) * rnd(++s.twI); }
        }
      }
      s.wy -= (ay * sg) / 1050 + (Math.abs(a) * sg) / 8500;
      const sprout = s.type === 'sprout';
      s.w += (-s.k * (s.phi - rest) - s.c * s.w) * h;
      s.phi += s.w * h;
      if (sprout) {
        s.w2 += (-s.k * 1.8 * (s.phi2 - (rest + (s.phi - rest) * s.tip)) - s.c * 1.3 * s.w2) * h;
        s.phi2 += s.w2 * h;
        s.wy += (-s.k * 1.3 * s.by - s.c * 1.2 * s.wy) * h;
      } else {
        s.w2 += (-s.k * 0.55 * (s.phi2 - (rest + (s.phi - rest) * s.tip)) - s.c * 0.42 * s.w2) * h;
        s.phi2 += s.w2 * h;
        s.wy += (-s.k * 1.3 * s.by - s.c * 0.48 * s.wy) * h;
      }
      s.by += s.wy * h;
      s.phi = clamp(s.phi, exA - s.max, exA + s.max);
      const tipCap = s.type === 'pendulum' ? s.max * 1.22 : s.max * 1.6;
      s.phi2 = clamp(s.phi2, exA - tipCap, exA + tipCap);
      s.by = clamp(s.by, -0.11, 0.11);
      if (s.stiff) { s.phi2 = s.phi; s.w2 = s.w; }
    }

    const oneSway = (s, g, K, C, G, seed) => {
      if (forcedSway !== null) {
        s.phi = s.phi2 = forcedSway;
        s.by = q.has('swayBy') ? +q.get('swayBy') : 0;
        return;
      }
      const refR0 = R0 * invS;
      const yv = yawV * (g.z * g.turn - 150 / Math.max(refR0, 1)) * tune.turn * user.sway * inertia;
      const dyv = yv - s.yv;
      s.yv = yv;
      s.ys += (yv - s.ys) * (1 - Math.exp(-h * 12));
      const flow = clamp(s.ys * 0.00022 * g.drag * swayGain / 1.5, -0.18, 0.18);
      const rest = -roll * g.grav - flow + windX * 0.010 * g.drag * user.sway + 0.006 * Math.sin(simTimeMs * 0.0011 + seed) * (idle ? 1 : 0);

      // Soft-limit violent mouse-drag velocity spikes so fast flicks produce silky sweeps rather than rubber-stick whips.
      const impX = 4200 * Math.tanh((dv + dyv) / 4200);
      const impY = 3600 * Math.tanh(dvy / 3600);
      s.w -= (impX * G * swayGain) / 960;
      s.wy -= (impY * G * swayGain) / 1500;

      s.w += (-K * (s.phi - rest) - C * s.w) * h;
      s.phi += s.w * h;
      if (s.clump) {
        const tK = g.tipK || 0.70, tC = g.tipC || 0.66, tM = g.tipMul || 1.24;
        s.w2 += (-K * tK * (s.phi2 - s.phi * tM) - C * tC * s.w2) * h;
      } else {
        s.w2 += (-K * 0.58 * (s.phi2 - s.phi * 1.42) - C * 0.54 * s.w2) * h;
      }
      s.phi2 += s.w2 * h;
      s.wy += (-K * 1.25 * s.by - C * 0.56 * s.wy) * h;
      s.by += s.wy * h;

      s.phi = clamp(s.phi, -0.34, 0.34);
      s.phi2 = clamp(s.phi2, -0.48, 0.48);
      s.by = clamp(s.by, -0.10, 0.10);
    };

    for (const key in SWAY) {
      const s = SWAY[key];
      oneSway(s, s, s.k, s.c * user.damping, s.gain, s.seed);
    }
    const sv = tune.strand;
    const dampScale = clamp(1 / Math.sqrt(Math.max(0.5, inertia)), 0.78, 1.3);
    for (const s of SWAY_INST) {
      const g = s.g, v = s.field ? sv * 0.35 : sv * 0.65;
      const K = g.k * s.lenScale * (1 + 0.08 * s.vk * v);
      const C = g.c * user.damping * dampScale * (1 + 0.07 * s.vc * v);
      const G = g.gain * (1 + 0.08 * s.vg * v);
      oneSway(s, g, K, C, G, g.seed + s.ds * sv);
    }
    // Strong elastic cohesion among neighboring ribbons keeps hair flowing as one silky curtain rather than separate sticks.
    const coh = {};
    for (const s of SWAY_INST) {
      if (!s.groupId) continue;
      const e = coh[s.groupId] || (coh[s.groupId] = { n: 0, phi: 0, phi2: 0, by: 0 });
      e.n++; e.phi += s.phi; e.phi2 += s.phi2; e.by += s.by;
    }
    const cohPull = 1 - Math.exp(-h * 34);
    for (const s of SWAY_INST) {
      const e = s.groupId && coh[s.groupId];
      if (!e || e.n < 2) continue;
      s.phi += (e.phi / e.n - s.phi) * cohPull * 0.88;
      s.phi2 += (e.phi2 / e.n - s.phi2) * cohPull * 0.82;
      s.by += (e.by / e.n - s.by) * cohPull * 0.80;
    }
  }

  function sampleKin() {
    const invS = 1 / Math.max(S, 1e-4);
    const roll = pose.headRollDelta + body.roll;
    const srDyn = Math.sin(roll);
    return {
      hx: (pose.sinY * 150 * S + pose.ox - srDyn * 420 * S) * invS,
      hy: (pose.oy + pose.sinP * 260 * S + Math.abs(srDyn) * 60 * S) * invS,
      yawS: pose.sinY * (R0 * invS),
      bx: body.sway,
      byy: -body.breath * 7,
      roll,
    };
  }

  function step(dt, state) {
    if (dt <= 0) return;
    const curK = sampleKin();
    const prevK = frameKinPrev || curK;
    accum += Math.min(dt, 0.1);
    const nSub = Math.floor((accum + 1e-9) / FIXED_DT);
    if (nSub <= 0) {
      frameKinPrev = curK;
      return;
    }
    // Interpolate frame-level head/body kinematics across 240Hz substeps so 30-240Hz head turns produce identical hair momentum.
    const kin = { hx: 0, hy: 0, yawS: 0, bx: 0, byy: 0, roll: 0 };
    for (let i = 1; i <= nSub; i++) {
      const f = i / nSub;
      kin.hx = lerp(prevK.hx, curK.hx, f);
      kin.hy = lerp(prevK.hy, curK.hy, f);
      kin.yawS = lerp(prevK.yawS, curK.yawS, f);
      kin.bx = lerp(prevK.bx, curK.bx, f);
      kin.byy = lerp(prevK.byy, curK.byy, f);
      kin.roll = lerp(prevK.roll, curK.roll, f);
      stepSub(FIXED_DT, state, kin);
      accum -= FIXED_DT;
    }
    frameKinPrev = curK;
  }

  const CL_N = 24;
  function makeStrandCurve(st) {
    const back = st.g === 'back';
    const rx = st.root[0], ry = st.root[1];
    const tx = st.tip[0], ty = st.tip[1];
    const dx0 = tx - rx, dy0 = ty - ry;
    const len = Math.max(40 * S, Math.hypot(dx0, dy0));
    const ux = dx0 / len, uy = dy0 / len, wx = uy, wy = -ux;
    const grp = SWAY[st.g] ? st.g : 'bangs';
    const s = st.shared ? SWAY[grp] : swayInst(grp, true, len, st.groupId || null);
    const u = clamp((tx - HX) / (1.15 * R0), -1, 1);
    const t0 = back ? 0.07 : 0.18;
    const ph = SWAY_INST.length * 1.3;
    const span = len * 1.35, stepLen = span / CL_N;
    const AMAX = st.g === 'bangs' ? 0.20 : st.g === 'side' ? 0.30 : 0.35;
    const IN_MAX = 0.09;
    const sgIn = st.g === 'side' ? (u < 0 ? -1 : 1) : 0;
    const tab = new Float32Array((CL_N + 1) * 5);
    const ttP1 = new Float32Array(CL_N + 1);
    const ttP2 = new Float32Array(CL_N + 1);
    const ttSq = new Float32Array(CL_N + 1);
    for (let i = 1; i <= CL_N; i++) {
      const tt = clamp((i * stepLen / len - t0) / (1 - t0), 0, 1.3);
      ttP1[i] = Math.pow(tt, 1.55);
      ttP2[i] = 0.68 * Math.pow(tt, 2.35);
      ttSq[i] = tt * tt;
    }
    const nCap = Math.max(1, 110 * S);
    let lastTipDeg = 0;

    const update = (frameT, idle) => {
      const f = tune.fluff;
      const sp = forcedSway !== null ? 1 + swaySpread * (s.vk || 0) : 1;
      const lag = 0.018 * u * (1 + 0.35 * f);
      const wind = forcedSway !== null ? 0 : f * (idle ? 1 : 0.35) * 0.008 * Math.sin(frameT * 0.00125 + u * 2.2 + ph);
      const phi = (s.phi - s.w * lag) * sp + wind;
      const phi2 = (s.phi2 - s.w2 * lag * 1.35) * sp + wind * 1.35;
      const by = s.by * u * 1.15;
      let X = 0, Y = 0, a0 = 0;
      tab[0] = 0; tab[1] = 0; tab[2] = 0; tab[3] = 1; tab[4] = 0;
      for (let i = 1; i <= CL_N; i++) {
        let a = HAIR_BEND * (phi * ttP1[i] + phi2 * ttP2[i] + by * ttSq[i]);
        a = AMAX * Math.tanh(a / AMAX);
        if (sgIn && a * sgIn < 0) a = -sgIn * IN_MAX * Math.tanh(-a * sgIn / IN_MAX);
        const am = (a + a0) * 0.5;
        X += Math.cos(am) * stepLen;
        Y += Math.sin(am) * stepLen;
        a0 = a;
        const j = i * 5;
        tab[j] = X; tab[j + 1] = Y; tab[j + 2] = a; tab[j + 3] = Math.cos(a); tab[j + 4] = Math.sin(a);
      }
      lastTipDeg = Math.abs(tab[CL_N * 5 + 2]) / DEG;
      if (lastTipDeg > s.maxPeakDeg) s.maxPeakDeg = lastTipDeg;
    };

    const disp = (x, y, outD) => {
      const a = (x - rx) * ux + (y - ry) * uy;
      if (a <= 0) { outD[0] = 0; outD[1] = 0; return; }
      const n = (x - rx) * wx + (y - ry) * wy;
      const fi = Math.min(a / stepLen, CL_N - 1e-3), i = fi | 0, fr = fi - i, j = i * 5;
      const c = tab[j + 3] + (tab[j + 8] - tab[j + 3]) * fr;
      const sn = tab[j + 4] + (tab[j + 9] - tab[j + 4]) * fr;
      const ex = a - Math.min(a, span);
      const nSoft58 = nCap * Math.tanh(n / nCap) * 0.58;
      const X = tab[j] + (tab[j + 5] - tab[j]) * fr + ex * c - nSoft58 * sn;
      const Y = tab[j + 1] + (tab[j + 6] - tab[j + 1]) * fr + ex * sn + n + nSoft58 * (c - 1);
      outD[0] = (rx + ux * X + wx * Y) - x;
      outD[1] = (ry + uy * X + wy * Y) - y;
    };

    return { rx, ry, tx, ty, ux, uy, wx, wy, span, stepLen, nCap, tab, len, s, update, disp, getTipDeg: () => lastTipDeg };
  }

  function clumpPart(L, k, getFrameT) {
    const back = k.g === 'back';
    const Sh = back ? SHELL.clumpBack : SHELL.clumpFront;
    const wcx = L.x + L.w / 2 - HX;
    const wz = -0.5 * R0 * Math.sqrt(Math.max(0, 1 - (wcx / (1.75 * R0)) ** 2));
    const wrap = back && !k.shared ? HAIR_WRAP : 0;
    const tmpD = [0, 0];

    if (k.field && Array.isArray(k.strands) && k.strands.length) {
      const strands = k.strands.map((st) => makeStrandCurve(st));
      swayByLayer[L.name] = strands[Math.floor(strands.length / 2)].s;
      const rxs = strands.map((st) => st.rx).sort((a, b) => a - b);
      let avgSp = Math.max(80 * S, L.w / Math.max(1, strands.length));
      if (rxs.length >= 2) {
        let sumSp = 0;
        for (let i = 1; i < rxs.length; i++) sumSp += rxs[i] - rxs[i - 1];
        avgSp = Math.max(54 * S, sumSp / (rxs.length - 1));
      }
      const sigmaX = Math.max(88 * S, avgSp * 1.48);
      const sigmaY = 180 * S;
      const flow = k.flow && k.flow.w > 1 && Array.isArray(k.flow.tx) ? k.flow : null;
      const topRootY = Math.min(...strands.map((st) => st.ry));
      const avgLen = strands.reduce((acc, st) => acc + st.len, 0) / strands.length;
      const tmpF = [0, 1, 0];
      const tmpOut = [0, 0];
      let stamp = -1;
      let meshCache = null;
      clumpResetters.push(() => { stamp = -1; });
      const ensureCache = (mesh) => {
        if (meshCache && meshCache.n === mesh.n) return meshCache;
        const nv = mesh.n, M = strands.length, rest = mesh.rest;
        const vW = new Float32Array(nv * M);
        const vJ = new Int32Array(nv * M);
        const vFr = new Float32Array(nv * M);
        const vEx = new Float32Array(nv * M);
        const vN = new Float32Array(nv * M);
        const vNS58 = new Float32Array(nv * M);
        const vFlow = flow ? new Float32Array(nv * 6) : null;
        const lenDen = Math.max(60 * S, avgLen);
        const arcDen = Math.max(90 * S, avgLen * 0.45);
        for (let vi = 0; vi < nv; vi++) {
          const x = rest[vi * 2], y = rest[vi * 2 + 1];
          let sumW = 0;
          const base = vi * M;
          for (let i = 0; i < M; i++) {
            const st = strands[i];
            const fracY = clamp((y - st.ry) / Math.max(1, st.ty - st.ry), 0, 1);
            const cx = lerp(st.rx, st.tx, fracY);
            const dx = (x - cx) / sigmaX;
            const overY = Math.max(0, y - (st.ty + 48 * S)) / sigmaY;
            const w = Math.exp(-(dx * dx + overY * overY)) + 1e-6;
            vW[base + i] = w;
            sumW += w;
            const a = (x - st.rx) * st.ux + (y - st.ry) * st.uy;
            if (a <= 0) {
              vJ[base + i] = -1;
            } else {
              const n = (x - st.rx) * st.wx + (y - st.ry) * st.wy;
              const fi = Math.min(a / st.stepLen, CL_N - 1e-3);
              const idx = fi | 0;
              vJ[base + i] = idx * 5;
              vFr[base + i] = fi - idx;
              vEx[base + i] = a - Math.min(a, st.span);
              vN[base + i] = n;
              vNS58[base + i] = st.nCap * Math.tanh(n / st.nCap) * 0.58;
            }
          }
          const invSum = 1 / sumW;
          for (let i = 0; i < M; i++) vW[base + i] *= invSum;
          if (vFlow) {
            const rootFade = sstep(0.08, 0.34, clamp((y - topRootY) / lenDen, 0, 1));
            const fb = vi * 6;
            if (rootFade > 0.001) {
              sampleFlow(flow, x, y, tmpF);
              vFlow[fb] = tmpF[0];
              vFlow[fb + 1] = tmpF[1];
              vFlow[fb + 2] = tmpF[2];
              vFlow[fb + 3] = rootFade;
              vFlow[fb + 4] = ((y - topRootY) / arcDen) * Math.PI;
              vFlow[fb + 5] = x < HX ? -1 : 1;
            } else {
              vFlow[fb + 3] = 0;
            }
          }
        }
        meshCache = { n: nv, M, vW, vJ, vFr, vEx, vN, vNS58, vFlow };
        return meshCache;
      };
      const part = {
        cell: Math.max(12, Math.round(22 * S)),
        maxDiv: 40,
        clump: strands[0].s,
        getTipDeg: () => Math.max(...strands.map((st) => st.getTipDeg())),
        deformMesh: (mesh) => {
          const stF = getFrameT();
          if (stamp !== stF.time) {
            stamp = stF.time;
            for (let i = 0; i < strands.length; i++) strands[i].update(stF.time, stF.idle);
          }
          const cache = ensureCache(mesh);
          const { n: nv, M, vW, vJ, vFr, vEx, vN, vNS58, vFlow } = cache;
          const rest = mesh.rest, dst = mesh.pos;
          const useFlow = vFlow !== null && HAIR_FLOW > 0.001;
          const flowBlendBase = 0.36 * Math.min(HAIR_FLOW, 1.4);
          const zWrap = wrap > 0 ? wz * tune.depth : 0;
          const wrapCosY = pose.cosY, wrapSinY = pose.sinY, wrapTilt = pose.tiltT;
          for (let vi = 0; vi < nv; vi++) {
            const x = rest[vi * 2], y = rest[vi * 2 + 1];
            const base = vi * M;
            let dx0 = 0, dy0 = 0, avgPhi = 0, avgPhi2 = 0, avgW = 0;
            for (let i = 0; i < M; i++) {
              const w = vW[base + i];
              const st = strands[i];
              const j = vJ[base + i];
              if (j >= 0) {
                const tab = st.tab;
                const fr = vFr[base + i];
                const c = tab[j + 3] + (tab[j + 8] - tab[j + 3]) * fr;
                const sn = tab[j + 4] + (tab[j + 9] - tab[j + 4]) * fr;
                const ex = vEx[base + i];
                const ns58 = vNS58[base + i];
                const X = tab[j] + (tab[j + 5] - tab[j]) * fr + ex * c - ns58 * sn;
                const Y = tab[j + 1] + (tab[j + 6] - tab[j + 1]) * fr + ex * sn + vN[base + i] + ns58 * (c - 1);
                dx0 += w * ((st.rx + st.ux * X + st.wx * Y) - x);
                dy0 += w * ((st.ry + st.uy * X + st.wy * Y) - y);
              }
              if (useFlow) {
                avgPhi += w * st.s.phi;
                avgPhi2 += w * st.s.phi2;
                avgW += w * st.s.w;
              }
            }
            if (useFlow) {
              const fb = vi * 6;
              const rootFade = vFlow[fb + 3];
              if (rootFade > 0.001) {
                const ftx = vFlow[fb], fty = vFlow[fb + 1], fkap = vFlow[fb + 2];
                const fnx = -fty, fny = ftx;
                const mag = Math.hypot(dx0, dy0);
                if (mag > 0.05) {
                  const sgnN = (dx0 * fnx + dy0 * fny) >= 0 ? 1 : -1;
                  const blendN = flowBlendBase * rootFade;
                  dx0 += (sgnN * mag * fnx - dx0) * blendN;
                  dy0 += (sgnN * mag * fny - dy0) * blendN;
                }
                const curlDrive = clamp((avgPhi2 * 0.95 + avgW * 0.038) * fkap, -0.55, 0.55) * rootFade * HAIR_FLOW;
                if (Math.abs(curlDrive) > 1e-4) {
                  const absC = Math.abs(curlDrive);
                  dx0 += ftx * curlDrive * 44 * S + fnx * absC * 16 * S * vFlow[fb + 5];
                  dy0 += fty * curlDrive * 44 * S + fny * absC * 12 * S;
                }
                const rip = Math.sin(vFlow[fb + 4] - avgPhi * 4.2) * fkap * (avgPhi2 - avgPhi * 0.85) * 34 * S * rootFade * HAIR_FLOW;
                dx0 += fnx * rip;
                dy0 += fny * rip * 0.55;
              }
            }
            const sx = x + dx0, sy = y + dy0;
            surfMap(Sh, sx, sy, tmpOut);
            if (wrap > 0) {
              tmpOut[0] = lerp(tmpOut[0], sx + wcx * (wrapCosY - 1) + zWrap * wrapSinY + wrapTilt * (sy - TILT_Y0), wrap);
              tmpOut[1] = lerp(tmpOut[1], pitchY(sy, zWrap * wrapCosY), wrap);
            }
            clumpPose(sx, sy, tmpOut);
            dst[vi * 2] = tmpOut[0];
            dst[vi * 2 + 1] = tmpOut[1];
          }
        },
        deform: (x, y, out) => {
          const stF = getFrameT();
          if (stamp !== stF.time) {
            stamp = stF.time;
            for (let i = 0; i < strands.length; i++) strands[i].update(stF.time, stF.idle);
          }
          let sumW = 0, accX = 0, accY = 0, accPhi = 0, accPhi2 = 0, accW = 0;
          for (let i = 0; i < strands.length; i++) {
            const st = strands[i];
            const fracY = clamp((y - st.ry) / Math.max(1, st.ty - st.ry), 0, 1);
            const cx = lerp(st.rx, st.tx, fracY);
            const dx = (x - cx) / sigmaX;
            const overY = Math.max(0, y - (st.ty + 48 * S)) / sigmaY;
            const w = Math.exp(-(dx * dx + overY * overY)) + 1e-6;
            st.disp(x, y, tmpD);
            sumW += w;
            accX += w * tmpD[0];
            accY += w * tmpD[1];
            accPhi += w * st.s.phi;
            accPhi2 += w * st.s.phi2;
            accW += w * st.s.w;
          }
          let dx0 = accX / sumW;
          let dy0 = accY / sumW;
          if (flow && HAIR_FLOW > 0.001) {
            const rootFade = sstep(0.08, 0.34, clamp((y - topRootY) / Math.max(60 * S, avgLen), 0, 1));
            if (rootFade > 0.001) {
              sampleFlow(flow, x, y, tmpF);
              const ftx = tmpF[0], fty = tmpF[1], fkap = tmpF[2];
              const fnx = -fty, fny = ftx;
              const avgPhi = accPhi / sumW;
              const avgPhi2 = accPhi2 / sumW;
              const avgW = accW / sumW;
              // 1. Flow-aligned lateral sweep: redirect 36% of horizontal rod push along real brushstroke normal.
              const mag = Math.hypot(dx0, dy0);
              if (mag > 0.05) {
                const dotN = dx0 * fnx + dy0 * fny;
                const sgnN = dotN >= 0 ? 1 : -1;
                const blendN = 0.36 * rootFade * Math.min(HAIR_FLOW, 1.4);
                dx0 = lerp(dx0, sgnN * mag * fnx, blendN);
                dy0 = lerp(dy0, sgnN * mag * fny, blendN);
              }
              // 2. Curvature-coupled curl breathing: S-wave ringlets uncoil along tangent on whip & recoil on return.
              const curlDrive = clamp((avgPhi2 * 0.95 + avgW * 0.038) * fkap, -0.55, 0.55) * rootFade * HAIR_FLOW;
              if (Math.abs(curlDrive) > 1e-4) {
                const sideS = x < HX ? -1 : 1;
                dx0 += ftx * curlDrive * 44 * S + fnx * Math.abs(curlDrive) * 16 * S * sideS;
                dy0 += fty * curlDrive * 44 * S + fny * Math.abs(curlDrive) * 12 * S;
              }
              // 3. Traveling S-wave ripple along painted lock curvature.
              const arcP = ((y - topRootY) / Math.max(90 * S, avgLen * 0.45)) * Math.PI;
              const rip = Math.sin(arcP - avgPhi * 4.2) * fkap * (avgPhi2 - avgPhi * 0.85) * 34 * S * rootFade * HAIR_FLOW;
              dx0 += fnx * rip;
              dy0 += fny * rip * 0.55;
            }
          }
          const sx = x + dx0;
          const sy = y + dy0;
          surfMap(Sh, sx, sy, out);
          if (wrap > 0) {
            const z = wz * tune.depth;
            out[0] = lerp(out[0], sx + wcx * (pose.cosY - 1) + z * pose.sinY + pose.tiltT * (sy - TILT_Y0), wrap);
            out[1] = lerp(out[1], pitchY(sy, z * pose.cosY), wrap);
          }
          clumpPose(sx, sy, out);
        },
      };
      CLUMP_DEF[L.name] = part.deform;
      return part;
    }

    const sc = makeStrandCurve(k);
    swayByLayer[L.name] = sc.s;
    let stamp = -1;
    clumpResetters.push(() => { stamp = -1; });
    const part = {
      cell: Math.max(12, Math.round(24 * S)),
      maxDiv: 32,
      clump: sc.s,
      getTipDeg: () => sc.getTipDeg(),
      deform: (x, y, out) => {
        const st = getFrameT();
        if (stamp !== st.time) { stamp = st.time; sc.update(st.time, st.idle); }
        sc.disp(x, y, tmpD);
        const sx = x + tmpD[0], sy = y + tmpD[1];
        surfMap(Sh, sx, sy, out);
        if (wrap > 0) {
          const z = wz * tune.depth;
          out[0] = lerp(out[0], sx + wcx * (pose.cosY - 1) + z * pose.sinY + pose.tiltT * (sy - TILT_Y0), wrap);
          out[1] = lerp(out[1], pitchY(sy, z * pose.cosY), wrap);
        }
        clumpPose(sx, sy, out);
      },
    };
    CLUMP_DEF[L.name] = part.deform;
    return part;
  }

  function hairPart(L, grp, Sh, root, len, amp = 1) {
    let s = !SWAY[grp] ? null : grp === 'bangs' ? (swayByLayer['#bangs'] || (swayByLayer['#bangs'] = swayInst(grp))) : swayInst(grp, false, Math.abs(len));
    if (s && L.w > 900 * S && (grp === 'back' || grp === 'tail')) {
      const a = s, b = swayInst(grp, false, Math.abs(len)), m = { phi: 0, w: 0, phi2: 0, w2: 0, by: 0 };
      s = { at(x) { const t = sstep(HX - 300 * S, HX + 300 * S, x); for (const k in m) m[k] = lerp(a[k], b[k], t); return m; } };
    }
    if (s) swayByLayer[L.name] = s;
    const cxL = (L.x + L.w / 2 - HX) / R0;
    const lagL = 0.035 * Math.sin(cxL * 2.3 + L.y * 0.004 / S) + 0.02 * cxL;
    const ampL = 1 + 0.18 * Math.sin(cxL * 3.1 + 1.3);
    return {
      cell: Math.max(16, Math.round(40 * S)),
      maxDiv: 28,
      deform: (x, y, out) => {
        const t = clamp((y - root) / Math.max(1, Math.abs(len)), 0, 1);
        let sx = x;
        const sc = s && s.at ? s.at(x) : s;
        if (sc) {
          const phiE = (sc.phi - sc.w * lagL) * ampL;
          const phi2E = (sc.phi2 - sc.w2 * lagL * 1.5) * ampL + (sc.phi2 - 1.7 * sc.phi) * 0.25 * t;
          sx = x + amp * Math.abs(len) * (phiE * 0.7 * Math.pow(t, 1.6) + phi2E * 0.5 * t * t * t);
        }
        surfMap(Sh, sx, y, out);
        hairPose(sx, y, out);
        if (sc) out[1] += amp * Math.abs(len) * sc.by * Math.pow(t, 1.3);
      },
    };
  }

  function physShift(s, x, y, out) {
    if (s.type === 'rigid') {
      const c = Math.cos(s.phi), sn = Math.sin(s.phi), dx = x - s.px, dy = y - s.py;
      out[0] = s.px + dx * c - dy * sn; out[1] = s.py + dx * sn + dy * c;
      return;
    }
    if (s.type === 'pendulum') {
      const d = y - s.py, l = x - s.px;
      if (d <= 0) { out[0] = x; out[1] = y; return; }
      const dd = Math.min(d, s.len), kap = (s.phi2 - s.phi) / s.len, a = s.phi + kap * dd;
      let X, Y;
      if (Math.abs(kap * dd) < 1e-4) { X = dd * Math.sin(s.phi); Y = dd * Math.cos(s.phi); }
      else { X = (Math.cos(s.phi) - Math.cos(a)) / kap; Y = (Math.sin(a) - Math.sin(s.phi)) / kap; }
      const ex = d - dd, ca = Math.cos(a), sa = Math.sin(a);
      out[0] = s.px + X + ex * sa + l * ca; out[1] = s.py + Y + ex * ca - l * sa;
      return;
    }
    if (s.type === 'sprout') {
      const dx = x - s.px, dy = y - s.py;
      const qv = 0.07 * Math.tanh(s.by * s.squash / 0.07);
      const a = s.phi + (s.phi2 - s.phi) * Math.min(Math.hypot(dx, dy) / s.rad, 1);
      const ca = Math.cos(a), sa = Math.sin(a);
      const X = dx * (1 - 0.5 * qv), Y = dy * (1 + qv);
      out[0] = s.px + X * ca - Y * sa; out[1] = s.py + X * sa + Y * ca;
      return;
    }
    if (s.type === 'cloth') {
      const t = clamp((y - s.py) / s.len, 0, 1);
      out[0] = x + s.len * (s.phi * 0.7 * Math.pow(t, 1.6) + s.phi2 * 0.5 * t * t * t) * user.ribbon;
      out[1] = y + s.len * s.by * s.squash * Math.pow(t, 1.3) * user.ribbon;
      return;
    }
    const sq = s.by * s.squash - 0.010 * s.pulse * physPulse, u = (x - s.px) / s.hw;
    const baseScale = 1 - 0.20 * sq + 0.012 * s.pulse * physPulse;
    if (y <= s.py) {
      const t = Math.min((s.py - y) / s.up, 1.2);
      out[0] = s.px + (x - s.px) * (baseScale - 0.25 * sq * t - 0.012 * s.pulse * physPulse * t)
        + s.up * (s.phi * 0.35 * Math.pow(t, 1.6) + (s.phi2 - s.phi * s.tip) * 0.10 * Math.sin(Math.PI * Math.min(t, 1)));
      out[1] = s.py - (s.py - y) * (1 + sq * 0.85);
    } else {
      const r = Math.min((y - s.py) / s.len, 1), r2 = r * r;
      out[0] = s.px + (x - s.px) * baseScale + s.len * (s.phi2 * 0.65 * r2) + s.hw * u * (0.04 * r2) * s.pulse * physPulse;
      out[1] = y + s.len * (s.by * s.squash * 1.1 + 0.018 * s.pulse * physPulse) * r2 * (0.6 + 0.4 * u * u);
    }
  }

  const tmpP = [0, 0];
  function physPart(L, s, makeFrame, pinFrame, pinGroup) {
    const chain = [s];
    for (let p = PHYS_BY_ID[s.parent]; p && chain.length < 4; p = PHYS_BY_ID[p.parent]) chain.push(p);
    const att = s.attach || 'hat';
    let fo = null;
    for (const c of chain) if (c.frame) fo = c;
    const fr = fo ? (fo.frameObj || (fo.frameObj = (fo.frame.pin && pinFrame(fo.frame.pin)) || makeFrame(fo.frame, fo.px, fo.py, fo.type === 'sprout'))) : null;
    const hang = !!(s.hang && fr);
    return {
      cell: s.cell || Math.max(8, Math.round((s.type === 'pendulum' || s.type === 'sprout' ? 14 : s.type === 'cloth' ? 24 : 40) * S)),
      phys: s,
      deform: (x, y, out) => {
        if (hang) {
          physShift(s, x, y, tmpP);
          const lx = tmpP[0] - s.px, ly = tmpP[1] - s.py;
          let qx = s.px, qy = s.py;
          for (let i = 1; i < chain.length; i++) { physShift(chain[i], qx, qy, tmpP); qx = tmpP[0]; qy = tmpP[1]; }
          fr.apply(qx, qy, out);
          const a = Math.atan2(pose.sr, pose.cr), ca = Math.cos(a), sa = Math.sin(a);
          out[0] += lx * ca - ly * sa;
          out[1] += lx * sa + ly * ca;
          return;
        }
        tmpP[0] = x; tmpP[1] = y;
        for (const c of chain) physShift(c, tmpP[0], tmpP[1], tmpP);
        const sx = tmpP[0], sy = tmpP[1];
        if (fr) fr.apply(sx, sy, out);
        else if (att === 'body') bodyT(sx, sy, out);
        else if (att === 'skin') { surfMap(SKIN, sx, sy, out); headPose(out); }
        else if (att === 'pin') pinGroup.apply(sx, sy, out);
        else { surfMap(SHELL.hat, sx, sy, out); hairPose(sx, sy, out); }
      },
    };
  }

  function getTelemetry() {
    let maxCurDeg = 0, maxTipPhi2Deg = 0, maxPeakDeg = 0;
    const byGroup = { bangs: 0, side: 0, back: 0 };
    for (const s of SWAY_INST) {
      const a1 = Math.abs(s.phi) / DEG;
      const a2 = Math.abs(s.phi2) / DEG;
      if (a1 > maxCurDeg) maxCurDeg = a1;
      if (a2 > maxTipPhi2Deg) maxTipPhi2Deg = a2;
      if (s.maxPeakDeg > maxPeakDeg) maxPeakDeg = s.maxPeakDeg;
      if (s.grp in byGroup && a2 > byGroup[s.grp]) byGroup[s.grp] = a2;
    }
    return {
      clumpCount: SWAY_INST.length,
      maxPhiDeg: +maxCurDeg.toFixed(2),
      maxPhi2Deg: +maxTipPhi2Deg.toFixed(2),
      maxPeakTipDeg: +maxPeakDeg.toFixed(2),
      byGroup: {
        bangs: +byGroup.bangs.toFixed(2),
        side: +byGroup.side.toFixed(2),
        back: +byGroup.back.toFixed(2),
      },
      bounceY: +(body.bounceY / Math.max(S, 1e-4)).toFixed(2),
      hemDeg: +(body.hemPhi / DEG).toFixed(2),
    };
  }

  function resetPeaks() {
    for (const s of SWAY_INST) s.maxPeakDeg = 0;
  }

  function reset(eyes = null) {
    accum = 0;
    simTimeMs = 0;
    windX = 0; windY = 0;
    prevHx = prevHy = prevYawS = prevBx = prevBy = null;
    frameKinPrev = null;
    headVX = headVY = bodyVX = bodyVY = 0;
    physPulse = 0;
    pendingKickX = pendingKickY = 0;
    for (const k in SWAY) {
      const s = SWAY[k];
      s.phi = s.w = s.phi2 = s.w2 = s.by = s.wy = s.yv = s.ys = 0;
    }
    for (const s of SWAY_INST) {
      s.phi = s.w = s.phi2 = s.w2 = s.by = s.wy = s.yv = s.ys = 0;
      s.maxPeakDeg = 0;
    }
    for (const s of PHYS) {
      s.phi = s.w = s.phi2 = s.w2 = s.by = s.wy = 0;
      delete s.twT; delete s.twI; delete s.twL;
    }
    for (const fn of clumpResetters) fn();
    if (eyes) {
      for (const key of ['R', 'L']) {
        const e = eyes[key];
        if (!e) continue;
        e.open = 1; e.smile = 0; e.gx = 0; e.gy = 0;
        if (!e.jig) continue;
        const j = e.jig;
        j.jx = j.jy = j.vx = j.vy = j.pgx = j.pgy = j.px = j.py = j.sh = 0;
        j.armed = false; j.t0 = -9;
      }
    }
  }

  return {
    SWAY, SWAY_INST, swayByLayer, CLUMP_DEF, PHYS, PHYS_BY_LAYER,
    swayInst, clumpPart, hairPart, physPart, step, injectImpulse, getTelemetry, resetPeaks, reset,
    setWind: (vx, vy) => { windX = vx || 0; windY = vy || 0; },
  };
}
