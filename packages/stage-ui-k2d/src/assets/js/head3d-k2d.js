// Copyright (c) 2026 live2d-skill contributors. MIT license, see LICENSE.txt.
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const sstep = (a, b, v) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
export const DEG = Math.PI / 180;
export const TAU = Math.PI * 2;
export const smoother = (t) => t * t * t * (t * (t * 6 - 15) + 10);

export function createHead3D(model, layers, tune, q = new URLSearchParams()) {
  const FACE_ROWS = model.curves.face;
  const HX = FACE_ROWS.cx;
  const FACE_TOP = FACE_ROWS.y0;
  const FACE_H = FACE_ROWS.R.length;
  const CHIN_Y = FACE_TOP + FACE_H - 1;
  const R0 = Math.max(...FACE_ROWS.R);
  const S = FACE_H / 1056;

  const fy = (refY) => FACE_TOP + ((refY - 111) / 1056) * FACE_H;
  const eyeMidY = model.curves.eyeR && model.curves.eyeL
    ? 0.5 * (model.curves.eyeR.iris[1] + model.curves.eyeL.iris[1])
    : fy(778);
  const PY = eyeMidY + 0.04 * FACE_H;
  const CHIN_X = typeof FACE_ROWS.chinX === 'number' ? FACE_ROWS.chinX : HX;
  const PIV = [CHIN_X, CHIN_Y - 0.025 * FACE_H];
  const BODY_BOTTOM = model.yMax || (model.size ? model.size[1] : CHIN_Y + 1.2 * FACE_H);
  const BODY_SPAN = Math.max(200 * S, BODY_BOTTOM - CHIN_Y);
  const EDGE_BAND = 44 * S;

  const initCr = Math.cos((model.headRestRoll || 0) * DEG);
  const initSr = Math.sin((model.headRestRoll || 0) * DEG);
  const pose = {
    sinY: 0, cosY: 1, sinP: 0, cosP: 1, sr: initSr, cr: initCr,
    clumpC1: initCr, clumpS1: initSr, hairC1: initCr, hairS1: initSr, neckCr: 1, neckSr: 0,
    ox: 0, oy: 0, down: 0, tiltT: 0, restRoll: (model.headRestRoll || 0) * DEG, headRollDelta: 0, anchorDx: 0, anchorDy: 0,
  };
  const body = {
    breath: 0, sway: 0, roll: 0, cr: 1, sr: 0, act: 0, tw: 0, sh: 0,
    sv: 0, sx: null, rv: 0, rx: null, tv: 0, hb: 0,
    bounceY: 0, bounceV: 0, hemPhi: 0, hemW: 0,
  };

  const knots = (pts) => (y) => {
    if (y <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      if (y <= pts[i][0]) return lerp(pts[i - 1][1], pts[i][1], sstep(pts[i - 1][0], pts[i][0], y));
    }
    return pts[pts.length - 1][1];
  };

  const MP = model.pitch || {};
  const PITCH = {
    top: q.has('pTop') ? +q.get('pTop') : (typeof MP.top === 'number' ? MP.top : 0.0),
    upK: q.has('pUpK') ? +q.get('pUpK') : (typeof MP.upK === 'number' ? MP.upK : 1.3),
    downK: q.has('pDownK') ? +q.get('pDownK') : (typeof MP.downK === 'number' ? MP.downK : 1.35),
    chinUp: q.has('pChin') ? +q.get('pChin') : (typeof MP.chinUp === 'number' ? MP.chinUp : 0.35),
    jawUpZ: typeof MP.jawUpZ === 'number' ? MP.jawUpZ : -0.75,
    cheekUpZ: typeof MP.cheekUpZ === 'number' ? MP.cheekUpZ : -0.6,
  };
  const FD = {
    a: q.has('fdA') ? +q.get('fdA') : 0.5,
    b: q.has('fdB') ? +q.get('fdB') : 0.72,
    k: q.has('fdK') ? +q.get('fdK') : 0.8,
    g: q.has('fdG') ? +q.get('fdG') : 0.14,
    s: q.has('fdS') ? +q.get('fdS') : 0.25,
  };
  const TILT_K = q.has('tiltK') ? +q.get('tiltK') : 0.6;
  const TILT_Y0 = CHIN_Y;

  let z0pFn = null;
  const sampleRow = (arr, y) => {
    const f = clamp(y - FACE_ROWS.y0, 0, arr.length - 1);
    const i = Math.min(Math.floor(f), arr.length - 2);
    return Math.max(lerp(arr[i], arr[i + 1], f - i) - EDGE_BAND, 6 * S);
  };
  const hasAsymR = Array.isArray(FACE_ROWS.RL) && Array.isArray(FACE_ROWS.RR);
  const y880 = fy(880), y1167 = CHIN_Y, y600 = fy(600), y760 = fy(760), y980 = fy(980), y1120 = fy(1120), y960 = fy(960);
  const SKIN = {
    R: (y) => sampleRow(FACE_ROWS.R, y),
    RL: hasAsymR ? (y) => sampleRow(FACE_ROWS.RL, y) : null,
    RR: hasAsymR ? (y) => sampleRow(FACE_ROWS.RR, y) : null,
    R_side: hasAsymR
      ? (y, dx) => lerp(sampleRow(FACE_ROWS.RL, y), sampleRow(FACE_ROWS.RR, y), sstep(-0.35 * R0, 0.35 * R0, dx))
      : null,
    Zc: knots([
      [FACE_TOP, 0],
      [fy(300), 0.8 * R0],
      [fy(582), 1.02 * R0],
      [fy(820), 0.98 * R0],
      [fy(945), 1.15 * R0],
      [fy(1020), 1.0 * R0],
      [CHIN_Y, 0.8 * R0],
    ]),
    Z0: (y) => 0.8 * R0 * Math.pow(clamp((y - y880) / Math.max(1, y1167 - y880), 0, 1), 1.3),
    Z0P: (y) => (z0pFn || (z0pFn = knots([
      [fy(586), 0],
      [fy(745), PITCH.cheekUpZ * R0],
      [fy(871), PITCH.jawUpZ * R0],
      [fy(1019), 0],
      [CHIN_Y, PITCH.chinUp * R0],
    ])))(y),
    Z0D: knots([[fy(745), 0], [y880, 0.1 * R0], [y980, 0.85 * R0], [CHIN_Y, 0.95 * R0]]),
    Z0D2: knots([[y600, 0], [fy(745), FD.a * R0], [y880, FD.b * R0], [y980, 0.85 * R0], [CHIN_Y, 0.95 * R0]]),
    crown: true,
    band: EDGE_BAND,
    k: 1,
    bulge: (y) => (typeof model.cheekBulge === 'number' ? model.cheekBulge : 1) * (0.17 + 0.1 * Math.exp(-(((y - y960) / (170 * S)) ** 2))),
  };
  const SHADE = Object.assign({}, SKIN, { Z0P: (y) => 0.85 * SKIN.Zc(y), Z0D: null });

  const crown = (r) => (y) => {
    const y300 = fy(300), span = 262 * S;
    return y < y300 ? r * Math.sqrt(Math.max(0.04, 1 - ((y300 - y) / span) ** 2)) : r;
  };
  const zero = () => 0;
  const shell = (rMul, zc, k) => ({
    R: crown(rMul * R0),
    Zc: (y) => zc * R0 * sstep(fy(40), fy(420), y),
    Z0: zero,
    band: 0,
    k,
    bulge: () => 0.1,
  });

  const HAT_L = (() => {
    const a = layers.filter((L) => L.path === '頭/帽子');
    if (!Array.isArray(model.hatParts) || a.length < 2) return a[0];
    const b = a.filter((L) => L.name === '帽子' || model.hatParts.includes(L.name));
    if (b.length < 2) return a[0];
    const y0 = Math.min(...b.map((L) => L.y)), y1 = Math.max(...b.map((L) => L.y + L.h));
    return { y: y0, h: y1 - y0 };
  })();
  const HD = (() => {
    const d = q.has('hatDome') ? (+q.get('hatDome') ? {} : null) : model.hatDome === true ? {} : (model.hatDome || null);
    if (!d || !HAT_L) return null;
    const num = (k, def) => (q.has('hd_' + k) ? +q.get('hd_' + k) : typeof d[k] === 'number' ? d[k] : def);
    const o = {
      top: num('top', 0.12), brim: num('brim', 1.0),
      upTop: num('upTop', 0.6), upBrim: num('upBrim', 0.95),
      yawTop: num('yawTop', 0.3), yawBrim: num('yawBrim', 0.78),
      p: num('p', 1.8),
    };
    o.y0 = HAT_L.y;
    o.h = Math.max(1, HAT_L.h * num('at', 0.75));
    o.f = (y) => 1 - Math.pow(1 - clamp((y - o.y0) / o.h, 0, 1), o.p);
    return o;
  })();

  const y40 = fy(40), y620 = fy(620);
  const backZ = Array.isArray(model.backShellZ) ? model.backShellZ : [-0.22, -0.46];
  const SHELL = {
    bangs: shell(1.091, 1.1, 1),
    side: shell(1.26, 1.1, 0.2),
    cap: shell(1.26, -0.1, 1),
    back1: shell(1.26, -0.3, 1),
    back2: shell(1.26, -0.5, 1),
    bun: shell(1.26, -0.25, 1),
    clumpFront: { R: () => 1.587 * R0, Zc: (y) => lerp(0.55, 0.90, sstep(y40, y620, y)) * R0, Z0: zero, band: 0, k: 1, bulge: () => 0.08 },
    clumpBack: { R: () => 1.686 * R0, Zc: (y) => lerp(backZ[0], backZ[1], sstep(y40, y620, y)) * R0, Z0: zero, band: 0, k: 1, bulge: () => 0.08 },
    hat: HD
      ? {
          R: () => 2.38 * R0,
          Zc: (y) => lerp(HD.yawTop, HD.yawBrim, HD.f(y)) * R0,
          Z0: zero,
          band: 0,
          k: 1,
          bulge: () => 0.05,
          ZP: (y) => {
            const f = HD.f(y);
            return lerp(lerp(HD.top, HD.brim, f), lerp(HD.upTop, HD.upBrim, f), sstep(-0.07, 0.07, pose.sinP)) * R0;
          },
        }
      : { R: () => 2.38 * R0, Zc: () => 0.50 * R0, Z0: zero, band: 0, k: 1, bulge: () => 0.05 },
  };

  function pitchY(y, z1) {
    if (pose.down > 0 && z1 < 0) z1 = 0;
    const topDrop = pose.down * PITCH.top * FACE_H * (1 - sstep(FACE_TOP, FACE_TOP + 0.3 * FACE_H, y));
    return PY + (y - PY) * pose.cosP - z1 * pose.sinP + topDrop;
  }

  const isTrue3D = model.head3dMode === 'true3d';
  const yMid3D = eyeMidY + 0.08 * FACE_H;
  const fLens = 11.0 * R0;
  const zMaxFace = 0.56 * R0;
  const tmp3D = [0, 0, 0];

  function faceDepth3D(x, y) {
    const dx = x - HX;
    // Smooth rigid convex skull ellipsoid: never divide by V-chin silhouette Rloc(y) or ramp lowerJawT,
    // so the mandible jawline remains geometrically rigid and never forms a rubber S-curve on yaw.
    const Rskull = 1.22 * (R0 + EDGE_BAND);
    const u = clamp(dx / Math.max(Rskull, 8 * S), -1, 1);
    const v = clamp((y - yMid3D) / Math.max(1, 0.78 * FACE_H), -1, 1);
    const horiz = Math.cos(Math.PI * 0.5 * u);
    const vert = 0.72 + 0.28 * Math.cos(Math.PI * 0.5 * v);
    return zMaxFace * tune.depth * horiz * vert;
  }

  function project3DPoint(x, y, z0, out) {
    const x0 = x - HX;
    const y0 = y - PY;
    const x1 = x0 * pose.cosY + z0 * pose.sinY;
    const z1 = -x0 * pose.sinY + z0 * pose.cosY;
    const y2 = y0 * pose.cosP - z1 * pose.sinP;
    const z2 = y0 * pose.sinP + z1 * pose.cosP;
    const persp = fLens / Math.max(fLens * 0.4, fLens - (z2 - z0));
    out[0] = HX + x1 * persp - pose.anchorDx;
    out[1] = PY + y2 * persp - pose.anchorDy;
  }

  function surfMap(Sh, x, y, out) {
    if (isTrue3D) {
      let z0;
      if (Sh === SKIN || Sh === SHADE) {
        z0 = faceDepth3D(x, y);
      } else if (Sh === SHELL.clumpBack || Sh === SHELL.back1 || Sh === SHELL.back2 || Sh === SHELL.cap || Sh === SHELL.bun) {
        const dx = x - HX;
        const u = clamp(dx / (1.85 * R0), -1, 1);
        z0 = -0.24 * R0 * tune.depth * (0.45 + 0.55 * Math.cos(Math.PI * 0.5 * u));
      } else {
        const dx = x - HX;
        const fz = faceDepth3D(x, y);
        const u = clamp(dx / (1.65 * R0), -1, 1);
        const v = clamp((y - yMid3D) / Math.max(1, 0.75 * FACE_H), -1, 1);
        const outerZ = (0.08 + 0.34 * Math.cos(Math.PI * 0.5 * u) * (0.45 + 0.55 * Math.cos(Math.PI * 0.5 * v))) * R0 * tune.depth;
        const innerW = 1 - sstep(0.75 * R0, 1.35 * R0, Math.abs(dx));
        z0 = lerp(outerZ, fz + 0.045 * R0 * tune.depth, innerW);
      }
      project3DPoint(x, y, z0, out);
      return;
    }
    const dx = x - HX;
    const R = Sh.R_side ? Sh.R_side(y, dx) : Sh.R(y);
    const u = clamp(dx / R, -1, 1), over = dx - u * R;
    const sY = pose.sinY, as = Math.abs(sY), sg = sY < 0 ? -1 : 1, us = u * sg;
    const z0 = Sh.Z0(y) * Sh.k * tune.depth;
    let A = (Sh.Zc(y) - Sh.Z0(y)) * Sh.k * tune.depth;
    const lim = Math.min((0.8 * R) / (1.5 * Math.max(as, 1e-4)), 1.2 * R);
    if (A > lim) A = lim;
    else if (A < -lim) A = -lim;
    const bell = 1 - Math.pow(Math.abs(u), 1.5);
    const z = z0 + A * bell;
    const near = Math.pow((1 - us) / 2, 1.5), far = ((1 + us) / 2) ** 2;
    let zP = z, fdG = 0;
    if (Sh.Z0P) {
      let e = pose.down > 0 && Sh.Z0D ? Sh.Z0D(y) : Sh.Z0P(y);
      if (tune.faceDown > 0 && pose.down > 0 && Sh.Z0D && Sh.Z0D2) {
        const fw = sstep(y600, y760, y) * (1 - sstep(y980, y1120, y)) * far;
        const asF = 0.5 * Math.tanh(as / FD.s) / Math.tanh(0.5 / FD.s);
        e = lerp(e, Sh.Z0D2(y), Math.min(tune.faceDown, 1)) + tune.faceDown * FD.k * R0 * asF * fw;
        fdG = tune.faceDown * FD.g * -pose.sinP * fw * asF;
      }
      e *= tune.depth;
      const Ap = clamp(Sh.Zc(y) * tune.depth - e, -1.2 * R, Math.max(1.2 * R, A));
      zP = e + Ap * bell;
    }
    if (Sh.ZP) zP = Sh.ZP(y) * Sh.k * tune.depth * bell;
    const topW = Sh.crown ? 1 - sstep(FACE_TOP + 0.06 * FACE_H, FACE_TOP + 0.41 * FACE_H, y) : 0;
    const crownX = sg * as * R0 * topW * 0.2;
    out[0] = HX + u * R + over + z * sY + sg * (R + Sh.band) * ((1 - pose.cosY) * near + Sh.bulge(y) * as * far * (1 - topW) + fdG * (1 - topW)) + crownX + pose.tiltT * (y - TILT_Y0);
    out[1] = pitchY(y, zP * pose.cosY);
  }

  function rotMap(x, y, z, out) {
    const dx = x - HX;
    out[0] = HX + dx * pose.cosY + z * pose.sinY + pose.tiltT * (y - TILT_Y0);
    out[1] = pitchY(y, z * pose.cosY * (pose.sinP > 0 ? PITCH.upK : PITCH.downK));
  }

  function headPose(out) {
    const rx = out[0] - PIV[0], ry = out[1] - PIV[1];
    out[0] = PIV[0] + rx * pose.cr - ry * pose.sr + pose.ox;
    out[1] = PIV[1] + rx * pose.sr + ry * pose.cr + pose.oy;
  }

  const waistY = model.waistY || (CHIN_Y + 0.45 * BODY_SPAN);
  function bodyT(x, y, out) {
    const k = clamp((BODY_BOTTOM - y) / Math.max(1, BODY_SPAN), 0, 1.3);
    const dx = x - HX, dy = y - BODY_BOTTOM;
    const cr = body.cr, sr = body.sr;
    const sx = body.sway * 0.18 * S * Math.min(k, 1);
    // Rigid torso/belly: vertical bounce translates whole upper body cleanly from anchored feet.
    const bounceLift = body.bounceY * Math.min(k, 1);
    const breathLift = body.breath * 6 * S * k;
    out[0] = HX + dx * cr - dy * sr + sx + dx * 0.003 * body.breath * k;
    out[1] = BODY_BOTTOM + dx * sr + dy * cr - breathLift - body.act * S * Math.min(k, 1) - bounceLift - body.sh * S * Math.min(Math.abs(dx) / (600 * S), 1.0) * Math.min(k, 1) * 0.5;
  }

  function dressHemT(x, y, out) {
    bodyT(x, y, out);
    const hemT = clamp((y - waistY) / Math.max(1, BODY_BOTTOM - waistY), 0, 1);
    if (hemT > 0.001) {
      const w2 = hemT * hemT;
      const sideU = clamp((x - HX) / Math.max(1, 1.6 * R0), -1.5, 1.5);
      out[0] += body.hemPhi * (BODY_BOTTOM - waistY) * 0.14 * w2 * body.clothGain;
      out[1] += Math.abs(body.hemPhi) * (BODY_BOTTOM - waistY) * 0.018 * w2 * Math.abs(sideU) * body.clothGain;
    }
  }

  const FIT_Z = 0.75 * R0;
  const MOUTH_ROUND = (q.has('mRound') ? +q.get('mRound') : 0.75) * R0;
  const EYE_XZ = (q.has('eyeXz') ? +q.get('eyeXz') : 0.154) * R0;
  const MOUTH_LEAD_FIT = q.has('mLead') ? +q.get('mLead') : 0.077;

  function makeGroup(ax, ay, z, zx, zPitch, opt) {
    if (isTrue3D) {
      const zRel = typeof z === 'number' ? clamp(z / Math.max(R0, 1), 0.3, 1.3) : 1.0;
      const g = { ax, ay, p: [0, 0], J: [1, 0, 0, 1], sx: 1, sy: 1 };
      const p0 = [0, 0], px1 = [0, 0], py1 = [0, 0];
      const eps = 6 * S;
      const sampleZ = (x, y) => {
        const base = faceDepth3D(x, y);
        const extra = opt && opt.isNose ? 0.14 * R0 * tune.depth : 0.03 * R0 * tune.depth * clamp(zRel - 0.65, -0.2, 0.35);
        return base + extra;
      };
      g.update = () => {
        const zc = sampleZ(ax, ay);
        project3DPoint(ax, ay, zc, p0);
        project3DPoint(ax + eps, ay, sampleZ(ax + eps, ay), px1);
        project3DPoint(ax, ay + eps, sampleZ(ax, ay + eps), py1);
        g.p[0] = p0[0]; g.p[1] = p0[1];
        // Blend exact tangent Jacobian slightly toward uniform scale so rigid features (eyes/mouth/nose) stay clean & un-sheared.
        const j00 = (px1[0] - p0[0]) / eps;
        const j10 = (px1[1] - p0[1]) / eps;
        const j01 = (py1[0] - p0[0]) / eps;
        const j11 = (py1[1] - p0[1]) / eps;
        g.J[0] = clamp(j00, 0.55, 1.25);
        g.J[1] = j01 * 0.45;
        g.J[2] = j10 * 0.45;
        g.J[3] = clamp(j11, 0.65, 1.2);
        g.sx = g.J[0];
        g.sy = g.J[3];
      };
      g.apply = (x, y, out) => {
        const lx = x - ax, ly = y - ay;
        out[0] = g.p[0] + g.J[0] * lx + g.J[1] * ly;
        out[1] = g.p[1] + g.J[2] * lx + g.J[3] * ly;
        headPose(out);
      };
      return g;
    }
    const g = {
      ax, ay, p: [0, 0], sx: 1, sy: 1, sh: 0, A: 0, Q: 0, qk: 0, ql: 0, mb: 0,
      aw: (opt && opt.aw) || 1,
      px: opt && typeof opt.px === 'number' ? opt.px : ax,
    };
    const side = ax < HX - 20 * S ? -1 : ax > HX + 20 * S ? 1 : 0;
    g.update = () => {
      if (typeof z === 'number') {
        rotMap(ax, ay, z * tune.depth, g.p);
        if (opt && opt.lead) {
          g.p[0] += z * tune.depth * (typeof opt.leadFit === 'number' ? lerp(opt.lead, opt.leadFit, clamp(tune.mouthFit, 0, 1)) : opt.lead) * tune.solid * pose.sinY;
        }
        if (opt && opt.xz && tune.eyeFit > 0) g.p[0] += opt.xz * tune.eyeFit * tune.depth * pose.sinY;
      } else {
        surfMap(z, ax, ay, g.p);
      }
      if (zPitch) g.p[1] = pitchY(ay, zPitch * tune.depth * pose.cosY * (pose.sinP > 0 ? 1 : PITCH.downK));
      if (opt && opt.fit && tune.faceFit > 0) {
        g.p[1] = lerp(g.p[1], pitchY(ay, opt.fit[pose.sinP > 0 ? 0 : 1] * tune.depth * pose.cosY * (pose.sinP > 0 ? 1 : PITCH.downK)), Math.min(tune.faceFit, 1));
      }
      g.sx = Math.max(0.35, pose.cosY - zx * side * pose.sinY);
      g.sy = pose.cosP;
      if (opt && opt.mouthPitch) {
        const ms = Math.max(0.5, 1 - tune.mouthDownSize * Math.max(0, -pose.sinP));
        g.sx *= ms;
        g.sy *= ms;
        g.mb = tune.mouthPitchBend * pose.sinP * opt.mouthPitch;
      }
      g.sh = 0.25 * pose.sinY * pose.sinP;
      g.A = opt && opt.asym ? clamp(opt.asym * tune.solid * pose.sinY, -0.7 * g.sx, 0.7 * g.sx) : 0;
      if (opt && typeof opt.pxR === 'number') g.px = pose.sinY > 0 ? opt.pxR : opt.px;
      g.qk = opt && opt.round ? clamp(tune.mouthFit, 0, 1) : 0;
      g.Q = g.qk > 0 ? tune.solid * pose.sinY / (2 * opt.round) : 0;
      g.ql = 0.3 * g.sx / Math.max(Math.abs(g.Q), 1e-9);
    };
    g.apply = (x, y, out) => {
      const lx = x - ax, ly = y - ay;
      let bx = 0;
      if (g.A) {
        const la = x - g.px;
        bx = g.A * la * la / Math.sqrt(la * la + g.aw * g.aw);
      }
      if (g.qk > 0) {
        const la = Math.abs(x - g.px), l2 = Math.min(la, g.ql);
        bx = lerp(bx, g.Q * l2 * (2 * la - l2), g.qk);
      }
      out[0] = g.p[0] + g.sx * lx - bx + pose.tiltT * ly;
      out[1] = g.p[1] + g.sh * lx + g.sy * ly;
      if (g.mb) {
        const u = lx / opt.mouthPitch;
        out[1] += g.mb * u * u;
      }
      headPose(out);
    };
    return g;
  }

  const tmpEar = [0, 0];
  function earDeform(x, y, out) {
    if (isTrue3D) {
      const sgn = x < HX ? -1 : 1;
      const Rf = (sgn < 0 && SKIN.RL ? SKIN.RL(y) : sgn > 0 && SKIN.RR ? SKIN.RR(y) : SKIN.R(y)) + EDGE_BAND;
      const xe = HX + sgn * Rf;
      // Couple ear/earring Z to the local cheek silhouette depth so turning to expose that side never
      // tears open a gap against the jawline, while turning away smoothly tucks it behind the cheek.
      const tuck = sstep(0, 0.35, sgn * pose.sinY);
      const zEar = faceDepth3D(xe, y) - 0.14 * R0 * tune.depth * tuck;
      project3DPoint(x, y, zEar, out);
      headPose(out);
      return;
    }
    const sgn = x < HX ? -1 : 1;
    const Rf = (sgn < 0 && SKIN.RL ? SKIN.RL(y) : sgn > 0 && SKIN.RR ? SKIN.RR(y) : SKIN.R(y)) + EDGE_BAND;
    const xe = HX + sgn * Rf;
    surfMap(SKIN, xe, y, tmpEar);
    const tl = pose.tiltT * (y - TILT_Y0);
    const D = tmpEar[0] - xe - tl, as = Math.abs(pose.sinY);
    if (sgn * pose.sinY > 0) out[0] = x + D - sgn * 150 * S * clamp(as / 0.42, 0, 1) + tl;
    else out[0] = x + D * lerp(1, 0.25, clamp((Math.abs(x - HX) - Rf) / (80 * S), 0, 1)) + tl;
    out[1] = pitchY(y, -0.79 * R0 * pose.cosY);
    headPose(out);
  }

  const tmpPose = [0, 0];
  const hairPoseY0 = CHIN_Y - 0.11 * FACE_H, hairPoseY1 = CHIN_Y + 0.41 * FACE_H;
  const clumpPoseY0 = CHIN_Y + 0.09 * FACE_H, clumpPoseY1 = CHIN_Y + 0.55 * FACE_H;
  function hairPose(x, y, out) {
    const h = sstep(hairPoseY0, hairPoseY1, y) * 0.8;
    let ca, sa;
    if (y <= hairPoseY0 || Math.abs(pose.headRollDelta) < 1e-4) {
      ca = pose.cr; sa = pose.sr;
    } else if (y >= hairPoseY1) {
      ca = pose.hairC1; sa = pose.hairS1;
    } else {
      const a = pose.restRoll + pose.headRollDelta * (1 - h) + body.roll;
      ca = Math.cos(a); sa = Math.sin(a);
    }
    const rx = out[0] - PIV[0], ry = out[1] - PIV[1];
    bodyT(x, y, tmpPose);
    out[0] = PIV[0] + rx * ca - ry * sa + lerp(pose.ox, tmpPose[0] - x, h);
    out[1] = PIV[1] + rx * sa + ry * ca + lerp(pose.oy, tmpPose[1] - y, h);
  }

  function clumpPose(x, y, out) {
    const h = sstep(clumpPoseY0, clumpPoseY1, y) * 0.7;
    let ca, sa;
    if (y <= clumpPoseY0 || Math.abs(pose.headRollDelta) < 1e-4) {
      ca = pose.cr; sa = pose.sr;
    } else if (y >= clumpPoseY1) {
      ca = pose.clumpC1; sa = pose.clumpS1;
    } else {
      const a = pose.restRoll + pose.headRollDelta * (1 - h) + body.roll;
      ca = Math.cos(a); sa = Math.sin(a);
    }
    const rx = out[0] - PIV[0], ry = out[1] - PIV[1];
    bodyT(x, y, tmpPose);
    out[0] = PIV[0] + rx * ca - ry * sa + lerp(pose.ox, tmpPose[0] - x, h);
    out[1] = PIV[1] + rx * sa + ry * ca + lerp(pose.oy, tmpPose[1] - y, h);
  }

  const SAFE_N = 36;
  const safeEnv = new Float32Array(SAFE_N).fill(1.0);
  let safeEnvReport = null;
  const lastClamp = { rawYaw: 0, rawPitch: 0, safeYaw: 0, safePitch: 0, effYawDeg: 0, effPitchDeg: 0, clamped: false };

  function evaluatePoseInvariants(yawDeg, pitchDeg) {
    const yaw = (yawDeg / 30) * tune.yawMax * DEG;
    const pitch = (pitchDeg / 25) * (pitchDeg > 0 ? tune.upMax : tune.downMax) * DEG;
    const saved = {
      sinY: pose.sinY, cosY: pose.cosY, sinP: pose.sinP, cosP: pose.cosP,
      tiltT: pose.tiltT, down: pose.down, anchorDx: pose.anchorDx, anchorDy: pose.anchorDy,
    };
    pose.sinY = Math.sin(yaw); pose.cosY = Math.cos(yaw);
    pose.sinP = Math.sin(pitch); pose.cosP = Math.cos(pitch);
    pose.tiltT = tune.headTilt * TILT_K * pose.sinP * pose.sinY;
    pose.down = clamp((-pitchDeg / 25) * tune.downMax / 31, 0, 1);
    pose.anchorDx = 0; pose.anchorDy = 0;
    if (isTrue3D) {
      const zN = faceDepth3D(PIV[0], PIV[1]) * 0.45;
      project3DPoint(PIV[0], PIV[1], zN, tmpPose);
      pose.anchorDx = (tmpPose[0] - PIV[0]) * 0.42;
      pose.anchorDy = (tmpPose[1] - PIV[1]) * 0.42;
    }

    const pA = [0, 0], pB = [0, 0], pMid = [0, 0];
    const mapSkin = (x, y, o) => surfMap(SKIN, x, y, o);
    const mapFeat = (x, y, zMul, o, isNose = false) => {
      if (isTrue3D) {
        const z = faceDepth3D(x, y) + (isNose ? 0.14 * R0 * tune.depth : 0.02 * R0 * tune.depth);
        project3DPoint(x, y, z, o);
      } else {
        rotMap(x, y, zMul * R0 * tune.depth, o);
      }
    };

    const eR = model.curves.eyeR, eL = model.curves.eyeL, mC = model.curves.mouth;
    const eyeY = 0.5 * (eR.iris[1] + eL.iris[1]);
    const rlEye = (SKIN.RL ? SKIN.RL(eyeY) : SKIN.R(eyeY)) + EDGE_BAND;
    const rrEye = (SKIN.RR ? SKIN.RR(eyeY) : SKIN.R(eyeY)) + EDGE_BAND;
    const restMarginL = eR.xa - (HX - rlEye);
    const restMarginR = (HX + rrEye) - eL.xb;
    const restEyeRW = Math.max(1, eR.xb - eR.xa);
    const restEyeLW = Math.max(1, eL.xb - eL.xa);

    mapSkin(HX - rlEye, eyeY, pA);
    mapSkin(HX + rrEye, eyeY, pB);
    mapSkin(HX, eyeY, pMid);
    const eyeROut = [0, 0], eyeLOut = [0, 0], eyeRIn = [0, 0], eyeLIn = [0, 0];
    const mapEyeCorner = (ec, side, xCorner, out) => {
      const ax = ec.iris[0], ay = ec.iris[1];
      if (isTrue3D) {
        const zc = faceDepth3D(ax, ay) + 0.03 * R0 * tune.depth * 0.25;
        const p0 = [0, 0], px1 = [0, 0];
        const h = 6 * S;
        project3DPoint(ax, ay, zc, p0);
        project3DPoint(ax + h, ay, faceDepth3D(ax + h, ay) + 0.03 * R0 * tune.depth * 0.25, px1);
        const j00 = clamp((px1[0] - p0[0]) / h, 0.55, 1.25);
        const j10 = ((px1[1] - p0[1]) / h) * 0.45;
        out[0] = p0[0] + j00 * (xCorner - ax);
        out[1] = p0[1] + j10 * (xCorner - ax);
      } else {
        const p0 = [0, 0];
        rotMap(ax, ay, 0.90 * R0 * tune.depth, p0);
        if (tune.eyeFit > 0) p0[0] += EYE_XZ * tune.eyeFit * tune.depth * pose.sinY;
        const sx = Math.max(0.35, pose.cosY - 0.5 * side * pose.sinY);
        out[0] = p0[0] + sx * (xCorner - ax);
        out[1] = p0[1] + 0.25 * pose.sinY * pose.sinP * (xCorner - ax);
      }
    };
    mapEyeCorner(eR, -1, eR.xa, eyeROut);
    mapEyeCorner(eR, -1, eR.xb, eyeRIn);
    mapEyeCorner(eL, 1, eL.xa, eyeLIn);
    mapEyeCorner(eL, 1, eL.xb, eyeLOut);
    const irisR = [0, 0], irisL = [0, 0];
    mapEyeCorner(eR, -1, eR.iris[0], irisR);
    mapEyeCorner(eL, 1, eL.iris[0], irisL);

    const curMarginL = eyeROut[0] - pA[0];
    const curMarginR = pB[0] - eyeLOut[0];
    const eyeRW = (eyeRIn[0] - eyeROut[0]) / restEyeRW;
    const eyeLW = (eyeLOut[0] - eyeLIn[0]) / restEyeLW;
    const eyeWMinRatio = Math.min(eyeRW, eyeLW);
    const eyeWMaxRatio = Math.max(eyeRW, eyeLW);
    const eyeMarginOk = isTrue3D
      ? (curMarginL >= Math.max(restMarginL * 0.62, 0.045 * R0)
        && curMarginR >= Math.max(restMarginR * 0.62, 0.045 * R0)
        && eyeWMinRatio >= 0.80
        && eyeWMaxRatio <= 1.115)
      : ((irisR[0] - pA[0]) >= 0.14 * R0
        && (pB[0] - irisL[0]) >= 0.14 * R0
        && eyeWMinRatio >= 0.52);

    const noseX = model.noseSpec && typeof model.noseSpec.ax === 'number' ? model.noseSpec.ax : HX;
    const noseY = eyeY + 0.14 * FACE_H;
    const mouthX = mC ? 0.5 * (mC.xa + mC.xb) : HX;
    const mouthY = mC ? 0.5 * (mC.Y[0] + mC.Y[mC.Y.length - 1]) : eyeY + 0.28 * FACE_H;
    const pNose = [0, 0], pMouth = [0, 0], pMouthL = [0, 0], pMouthR = [0, 0], pChin = [0, 0], pJawL = [0, 0], pJawR = [0, 0];
    mapFeat(noseX, noseY, 1.0, pNose, true);
    mapFeat(mouthX, mouthY, 0.9, pMouth);
    mapFeat(mC ? mC.xa : HX - 0.18 * R0, mouthY, 0.9, pMouthL);
    mapFeat(mC ? mC.xb : HX + 0.18 * R0, mouthY, 0.9, pMouthR);
    mapSkin(CHIN_X, CHIN_Y, pChin);
    const jawY = lerp(mouthY, CHIN_Y, 0.35);
    const rlMouth = (SKIN.RL ? SKIN.RL(mouthY) : SKIN.R(mouthY)) + EDGE_BAND;
    const rrMouth = (SKIN.RR ? SKIN.RR(mouthY) : SKIN.R(mouthY)) + EDGE_BAND;
    const pCheekML = [0, 0], pCheekMR = [0, 0];
    mapSkin(HX - rlMouth, mouthY, pCheekML);
    mapSkin(HX + rrMouth, mouthY, pCheekMR);
    const rlJaw = (SKIN.RL ? SKIN.RL(jawY) : SKIN.R(jawY)) + EDGE_BAND;
    const rrJaw = (SKIN.RR ? SKIN.RR(jawY) : SKIN.R(jawY)) + EDGE_BAND;
    mapSkin(HX - rlJaw, jawY, pJawL);
    mapSkin(HX + rrJaw, jawY, pJawR);

    const noseOk = pNose[0] > pA[0] + 0.20 * R0 && pNose[0] < pB[0] - 0.20 * R0
      && pNose[0] > eyeROut[0] + 0.06 * R0 && pNose[0] < eyeLOut[0] - 0.06 * R0;

    const restEyeMouth = Math.max(1, mouthY - eyeY);
    const restMouthChin = Math.max(1, CHIN_Y - mouthY);
    const curEyeY = 0.5 * (eyeRIn[1] + eyeLIn[1]);
    const eyeMouthRatio = (pMouth[1] - curEyeY) / restEyeMouth;
    const mouthChinRatio = (pChin[1] - pMouth[1]) / restMouthChin;
    const spacingOk = eyeMouthRatio >= 0.78 && eyeMouthRatio <= 1.22 && mouthChinRatio >= 0.72;

    const restChinDrop = Math.max(1, CHIN_Y - jawY);
    const curChinDrop = pChin[1] - Math.max(pJawL[1], pJawR[1]);
    const restJawW = rlJaw + rrJaw;
    const restFaceH = Math.max(1, CHIN_Y - eyeY);
    const curJawW = pJawR[0] - pJawL[0];
    const curFaceH = Math.max(1, pChin[1] - curEyeY);
    const aspectRatio = (curJawW / curFaceH) / (restJawW / restFaceH);
    const restMcAng = Math.atan2(CHIN_X - mouthX, Math.max(1, CHIN_Y - mouthY));
    const curMcAng = Math.atan2(pChin[0] - pMouth[0], Math.max(1, pChin[1] - pMouth[1]));
    const chinSkewDeg = Math.abs(curMcAng - restMcAng) / DEG;
    const restMouthMarginL = (mC ? mC.xa : HX - 0.18 * R0) - (HX - rlMouth);
    const restMouthMarginR = (HX + rrMouth) - (mC ? mC.xb : HX + 0.18 * R0);
    const mouthMarginOk = !isTrue3D || (
      (pMouthL[0] - pCheekML[0]) >= Math.max(restMouthMarginL * 0.66, 0.08 * R0)
      && (pCheekMR[0] - pMouthR[0]) >= Math.max(restMouthMarginR * 0.66, 0.08 * R0)
    );
    const restChinPos = (CHIN_X - (HX - rlJaw)) / Math.max(1, restJawW);
    const curChinPos = (pChin[0] - pJawL[0]) / Math.max(1, curJawW);
    const chinAlignOk = !isTrue3D || (chinSkewDeg <= 4.2 && Math.abs(curChinPos - restChinPos) <= 0.065 && mouthMarginOk);
    const chinOk = (curChinDrop / restChinDrop) >= (isTrue3D ? 0.66 : 0.45)
      && aspectRatio >= 0.84 && aspectRatio <= (isTrue3D ? 1.12 : 1.22)
      && chinAlignOk;

    // Projected midline-to-cheek symmetry: catches over-turning a 3/4 portrait's narrow side automatically.
    const restSym = rlEye / Math.max(rrEye, 1);
    const curSym = Math.max(1, pMid[0] - pA[0]) / Math.max(1, pB[0] - pMid[0]);
    const symRatio = curSym / Math.max(0.25, restSym);
    const symOk = isTrue3D
      ? (curSym >= 0.48 && curSym <= 2.08 && symRatio >= 0.66 && symRatio <= 1.72)
      : (curSym >= 0.34 && curSym <= 2.95 && symRatio >= 0.40 && symRatio <= 2.50);

    let minJac = 1e9, maxKappa = 1.0, maxSigma = 1.0, minSigma = 1e9;
    const eps = 6 * S;
    const p0 = [0, 0], px = [0, 0], py = [0, 0];
    for (let iy = 0; iy < 6; iy++) {
      const y = lerp(FACE_TOP + 0.22 * FACE_H, CHIN_Y - 0.08 * FACE_H, iy / 5);
      const rL = SKIN.RL ? SKIN.RL(y) : SKIN.R(y);
      const rR = SKIN.RR ? SKIN.RR(y) : SKIN.R(y);
      for (let ix = 0; ix < 7; ix++) {
        const u = -0.88 + 1.76 * (ix / 6);
        const x = HX + u * (u < 0 ? rL : rR);
        mapSkin(x, y, p0); mapSkin(x + eps, y, px); mapSkin(x, y + eps, py);
        const j00 = (px[0] - p0[0]) / eps, j10 = (px[1] - p0[1]) / eps;
        const j01 = (py[0] - p0[0]) / eps, j11 = (py[1] - p0[1]) / eps;
        const det = j00 * j11 - j01 * j10;
        if (det < minJac) minJac = det;
        const frob2 = j00 * j00 + j01 * j01 + j10 * j10 + j11 * j11;
        const sPlus = Math.sqrt(Math.max(0, frob2 + 2 * det));
        const sMinus = Math.sqrt(Math.max(0, frob2 - 2 * det));
        const sMax = 0.5 * (sPlus + sMinus);
        const sMin = Math.max(1e-4, 0.5 * (sPlus - sMinus));
        if (sMax > maxSigma) maxSigma = sMax;
        if (sMin < minSigma) minSigma = sMin;
        if (Math.abs(u) <= 0.62) {
          const kappa = sMax / sMin;
          if (kappa > maxKappa) maxKappa = kappa;
        }
      }
    }
    // Rotation-invariant singular-value bounds (maxSigma catches cheek inflation/texture stretch on 3/4 narrow side;
    // minSigma & minJac catch compression/folding; kappa guards interior shear).
    const minJacLim = isTrue3D ? 0.66 : 0.34;
    const maxKappaLim = isTrue3D ? 1.32 : 1.95;
    const jacOk = isTrue3D
      ? (minJac >= minJacLim && maxKappa <= maxKappaLim && maxSigma <= 1.155 && minSigma >= 0.77)
      : (minJac >= minJacLim && maxKappa <= maxKappaLim);

    const baseYawEst = Math.atan2(rlEye - rrEye, rlEye + rrEye) / DEG * 1.45;
    const dYaw = yaw / DEG;
    const effYaw = baseYawEst + dYaw;
    const effPitch = pitch / DEG;
    const budgetOk = !isTrue3D || (
      Math.hypot(effYaw / 24.0, effPitch / 12.5) <= 1.0
      && Math.hypot(dYaw / 11.0, effPitch / 10.5) <= 1.0
    );

    Object.assign(pose, saved);
    return {
      ok: eyeMarginOk && noseOk && spacingOk && chinOk && symOk && jacOk && budgetOk,
      eyeMarginOk, noseOk, spacingOk, chinOk, chinAlignOk, symOk, jacOk, budgetOk,
      minJac: +minJac.toFixed(3), maxKappa: +maxKappa.toFixed(3),
      maxSigma: +maxSigma.toFixed(3), minSigma: +minSigma.toFixed(3),
      eyeWMax: +eyeWMaxRatio.toFixed(3), aspectRatio: +aspectRatio.toFixed(3),
      chinSkewDeg: +chinSkewDeg.toFixed(2), curSym: +curSym.toFixed(3), symRatio: +symRatio.toFixed(3),
      baseYawEst: +baseYawEst.toFixed(1),
    };
  }

  function solveSafeEnvelope() {
    if (model.autoSafeEnvelope === false) {
      safeEnv.fill(1.0);
      safeEnvReport = { enabled: false };
      return;
    }
    const raw = new Float32Array(SAFE_N);
    for (let i = 0; i < SAFE_N; i++) {
      const ang = (i / SAFE_N) * TAU;
      const dx = Math.cos(ang), dy = Math.sin(ang);
      const rBox = Math.min(1.0 / Math.max(Math.abs(dx), 1e-4), 1.0 / Math.max(Math.abs(dy), 1e-4));
      let lo = 0.0, hi = rBox;
      for (let it = 0; it < 13; it++) {
        const mid = 0.5 * (lo + hi);
        const res = evaluatePoseInvariants(dx * mid * 30, dy * mid * 25);
        if (res.ok) lo = mid;
        else hi = mid;
      }
      raw[i] = clamp(lo * 0.95, 0.20, rBox);
    }
    for (let i = 0; i < SAFE_N; i++) {
      const a = raw[(i - 2 + SAFE_N) % SAFE_N];
      const b = raw[(i - 1 + SAFE_N) % SAFE_N];
      const c = raw[i];
      const d = raw[(i + 1) % SAFE_N];
      const e = raw[(i + 2) % SAFE_N];
      safeEnv[i] = Math.min(c, 0.12 * a + 0.22 * b + 0.32 * c + 0.22 * d + 0.12 * e);
    }
    const at = (angDeg) => {
      const f = (((angDeg % 360) + 360) % 360) / 360 * SAFE_N;
      const i0 = Math.floor(f) % SAFE_N, i1 = (i0 + 1) % SAFE_N;
      return lerp(safeEnv[i0], safeEnv[i1], f - Math.floor(f));
    };
    const diagR = Math.SQRT1_2;
    const probe0 = evaluatePoseInvariants(0, 0);
    safeEnvReport = {
      enabled: true,
      mode: isTrue3D ? 'true3d' : 'surfMap',
      detectedBaseYawDeg: probe0.baseYawEst,
      cardinalDeg: {
        left: +(-at(180) * tune.yawMax).toFixed(1),
        right: +(at(0) * tune.yawMax).toFixed(1),
        up: +(at(90) * tune.upMax).toFixed(1),
        down: +(-at(270) * tune.downMax).toFixed(1),
      },
      cornersDeg: {
        UL: [+(-at(135) * diagR * tune.yawMax).toFixed(1), +(at(135) * diagR * tune.upMax).toFixed(1)],
        UR: [+(at(45) * diagR * tune.yawMax).toFixed(1), +(at(45) * diagR * tune.upMax).toFixed(1)],
        DL: [+(-at(225) * diagR * tune.yawMax).toFixed(1), +(-at(225) * diagR * tune.downMax).toFixed(1)],
        DR: [+(at(315) * diagR * tune.yawMax).toFixed(1), +(-at(315) * diagR * tune.downMax).toFixed(1)],
      },
      polar: Array.from(safeEnv, (v) => +v.toFixed(3)),
    };
  }

  function clampPoseToSafeEnvelope(yawDeg, pitchDeg) {
    if (model.autoSafeEnvelope === false) return [yawDeg, pitchDeg];
    const nx = yawDeg / 30, ny = pitchDeg / 25;
    const r = Math.hypot(nx, ny);
    if (r < 1e-4) return [yawDeg, pitchDeg];
    const ang = ((Math.atan2(ny, nx) % TAU) + TAU) % TAU;
    const f = (ang / TAU) * SAFE_N;
    const i0 = Math.floor(f) % SAFE_N, i1 = (i0 + 1) % SAFE_N;
    const rMax = lerp(safeEnv[i0], safeEnv[i1], f - Math.floor(f));
    const knee = rMax * 0.78;
    const rSafe = r <= knee ? r : knee + (rMax - knee) * Math.tanh((r - knee) / Math.max(0.05, rMax - knee));
    const sc = rSafe / r;
    return [yawDeg * sc, pitchDeg * sc];
  }

  solveSafeEnvelope();

  function updateHeadPose(yawDeg, pitchDeg, rollDeg, idle, timeMs, dt, F, userBody, breathGain = 1, clothGain = 1) {
    const [safeYawDeg, safePitchDeg] = clampPoseToSafeEnvelope(yawDeg, pitchDeg);
    const bm = tune.bodyMove * userBody;
    const bm1 = Math.min(bm, 1);
    const bp = timeMs * 0.0018;
    const breath = idle
      ? (typeof F._actingBreath === 'number' ? F._actingBreath : Math.sin(bp + 0.45 * bm1 * Math.sin(bp)))
      : 0;
    body.clothGain = clothGain;
    body.breath = (breath * 0.5 + 0.5) * (1 + 0.25 * bm1) * userBody * breathGain;
    body.sh = idle ? (breath * 0.5 + 0.5) * 3.2 * bm * breathGain : 0;
    body.hb = idle ? Math.sin(bp - 0.5 * bm1 + 0.45 * bm1 * Math.sin(bp - 0.5 * bm1)) * userBody * breathGain : 0;

    const swayT = F.bodyX * 46 + safeYawDeg * 0.55 + (idle ? Math.sin(timeMs * 0.0007) * 4 * userBody : 0);
    const rollT = F.roll * DEG * 0.12 + F.bodyX * 0.02;
    const twT = Math.sin((safeYawDeg / 30) * tune.yawMax * DEG) * 0.1 * bm;

    if (body.sx === null || bm <= 0) {
      body.sx = swayT; body.rx = rollT; body.tw = twT;
      body.sv = body.rv = body.tv = 0;
    } else if (dt > 1e-5) {
      const om = TAU * 1.5, d = 0.62;
      const nS = Math.max(1, Math.ceil(dt / (1 / 240))), hS = dt / nS;
      for (let i = 0; i < nS; i++) {
        body.sv += (om * om * (swayT - body.sx) - 2 * d * om * body.sv) * hS;
        body.sx += body.sv * hS;
        body.rv += (om * om * (rollT - body.rx) - 2 * d * om * body.rv) * hS;
        body.rx += body.rv * hS;
        body.tv += (om * om * (twT - body.tw) - 2 * d * om * body.tv) * hS;
        body.tw += body.tv * hS;
      }
    }
    body.sway = lerp(swayT, body.sx, bm1);
    body.roll = lerp(rollT, body.rx, bm1);
    body.cr = Math.cos(body.roll);
    body.sr = Math.sin(body.roll);

    const yawMaxSide = safeYawDeg < 0
      ? (typeof tune.yawLeftMax === 'number' ? tune.yawLeftMax : tune.yawMax)
      : (typeof tune.yawRightMax === 'number' ? tune.yawRightMax : tune.yawMax);
    const yaw = (safeYawDeg / 30) * yawMaxSide * DEG;
    const pitch = (safePitchDeg / 25) * (safePitchDeg > 0 ? tune.upMax : tune.downMax) * DEG;
    lastClamp.rawYaw = +(yawDeg / 30 * tune.yawMax).toFixed(1);
    lastClamp.rawPitch = +(pitchDeg / 25 * (pitchDeg > 0 ? tune.upMax : tune.downMax)).toFixed(1);
    lastClamp.safeYaw = +safeYawDeg.toFixed(1);
    lastClamp.safePitch = +safePitchDeg.toFixed(1);
    lastClamp.effYawDeg = +(yaw / DEG).toFixed(1);
    lastClamp.effPitchDeg = +(pitch / DEG).toFixed(1);
    lastClamp.clamped = Math.hypot(yawDeg - safeYawDeg, pitchDeg - safePitchDeg) > 0.6;
    const yawScale = Math.abs(yawDeg) > 1e-3 ? Math.abs(safeYawDeg / yawDeg) : 1;
    let headRollDelta = (rollDeg * clamp(yawScale, 0.45, 1) / 25) * tune.rollMax * DEG;
    // Prevent compounding roll on portraits that already carry a natural rest head tilt.
    if (Math.abs(pose.restRoll) > 0.02 && headRollDelta * pose.restRoll > 0) {
      const maxSameRoll = Math.max(0.02, 10.5 * DEG - Math.abs(pose.restRoll));
      const sgn = headRollDelta < 0 ? -1 : 1;
      headRollDelta = sgn * maxSameRoll * Math.tanh(Math.abs(headRollDelta) / Math.max(0.03, maxSameRoll));
    }
    const roll = pose.restRoll + headRollDelta + body.roll;
    pose.headRollDelta = headRollDelta;
    pose.sinY = Math.sin(yaw); pose.cosY = Math.cos(yaw);
    pose.sinP = Math.sin(pitch); pose.cosP = Math.cos(pitch);
    pose.tiltT = tune.headTilt * TILT_K * pose.sinP * pose.sinY;
    pose.sr = Math.sin(roll); pose.cr = Math.cos(roll);
    const clumpRoll1 = pose.restRoll + headRollDelta * 0.3 + body.roll;
    pose.clumpC1 = Math.cos(clumpRoll1); pose.clumpS1 = Math.sin(clumpRoll1);
    const hairRoll1 = pose.restRoll + headRollDelta * 0.2 + body.roll;
    pose.hairC1 = Math.cos(hairRoll1); pose.hairS1 = Math.sin(hairRoll1);
    const neckRoll = headRollDelta + body.roll;
    pose.neckCr = Math.cos(neckRoll); pose.neckSr = Math.sin(neckRoll);
    pose.down = clamp((-safePitchDeg / 25) * tune.downMax / 31, 0, 1);

    pose.anchorDx = 0;
    pose.anchorDy = 0;
    if (isTrue3D) {
      const zNeck = faceDepth3D(PIV[0], PIV[1]) * 0.45;
      project3DPoint(PIV[0], PIV[1], zNeck, tmpPose);
      pose.anchorDx = (tmpPose[0] - PIV[0]) * 0.42;
      pose.anchorDy = (tmpPose[1] - PIV[1]) * 0.42;
    }

    bodyT(PIV[0], PIV[1], tmpPose);
    pose.ox = tmpPose[0] - PIV[0];
    pose.oy = tmpPose[1] - PIV[1] + (idle ? body.hb * 1.5 * S : 0);
  }

  function reset() {
    pose.sinY = 0; pose.cosY = 1;
    pose.sinP = 0; pose.cosP = 1;
    pose.sr = Math.sin(pose.restRoll); pose.cr = Math.cos(pose.restRoll);
    pose.clumpC1 = pose.cr; pose.clumpS1 = pose.sr;
    pose.hairC1 = pose.cr; pose.hairS1 = pose.sr;
    pose.neckCr = 1; pose.neckSr = 0;
    pose.ox = 0; pose.oy = 0; pose.down = 0; pose.tiltT = 0;
    pose.headRollDelta = 0; pose.anchorDx = 0; pose.anchorDy = 0;
    body.breath = 0; body.sway = 0; body.roll = 0; body.cr = 1; body.sr = 0; body.act = 0; body.tw = 0; body.sh = 0;
    body.sv = 0; body.sx = null; body.rv = 0; body.rx = null; body.tv = 0; body.hb = 0;
    body.bounceY = 0; body.bounceV = 0; body.hemPhi = 0; body.hemW = 0;
  }

  return {
    HX, PY, FACE_TOP, FACE_H, CHIN_Y, R0, S, PIV, BODY_BOTTOM, EDGE_BAND, TILT_Y0,
    FIT_Z, MOUTH_ROUND, EYE_XZ, MOUTH_LEAD_FIT, fy,
    SKIN, SHADE, SHELL, pose, body,
    surfMap, pitchY, rotMap, headPose, bodyT, dressHemT, makeGroup, earDeform, hairPose, clumpPose, updateHeadPose,
    reset,
    solveSafeEnvelope, clampPoseToSafeEnvelope, evaluatePoseInvariants,
    getSafeEnvelope: () => safeEnvReport,
    getLastClamp: () => lastClamp,
  };
}
