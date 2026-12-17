// Copyright (c) 2026 live2d-skill contributors. MIT license, see LICENSE.txt.
import { clamp, lerp, sstep, TAU, createHead3D } from './head3d-k2d';
import { createHairInertiaPhysics } from './hair-inertia-k2d';
import { createActingDirector } from './acting-director';

const PARAMS = [
  { key: 'yaw', min: -30, max: 30, def: 0, k: 9 },
  { key: 'pitch', min: -25, max: 25, def: 0, k: 9 },
  { key: 'roll', min: -45, max: 45, def: 0, k: 9 },
  { key: 'bodyX', min: -1, max: 1, def: 0, k: 5 },
  { key: 'eyeR', min: 0, max: 1.2, def: 1, k: 45 },
  { key: 'eyeL', min: 0, max: 1.2, def: 1, k: 45 },
  { key: 'eyeSmile', min: 0, max: 1, def: 0, k: 18 },
  { key: 'gazeX', min: -1, max: 1, def: 0, k: 24 },
  { key: 'gazeY', min: -1, max: 1, def: 0, k: 24 },
  { key: 'browY', min: -1, max: 1, def: 0, k: 16 },
  { key: 'browAngle', min: -1, max: 1, def: 0, k: 16 },
  { key: 'browShow', min: 0, max: 1, def: 0, k: 12 },
  { key: 'eyeTilt', min: -1, max: 1, def: 0, k: 18 },
  { key: 'eyeJito', min: 0, max: 1, def: 0, k: 18 },
  { key: 'eyeShut', min: 0, max: 1, def: 0, k: 18 },
  { key: 'irisSize', min: -1, max: 1, def: 0, k: 18 },
  { key: 'cheek', min: 0, max: 1, def: 0, k: 10 },
  { key: 'browForm', min: -1, max: 1, def: 0, k: 16 },
  { key: 'mouthOpen', min: 0, max: 1, def: 0, k: 32 },
  { key: 'mouthForm', min: -1, max: 1, def: 0, k: 16 },
  { key: 'mouthWidth', min: 0.4, max: 1.3, def: 1, k: 20 },
  { key: 'mouthRound', min: 0, max: 1, def: 0, k: 22 },
  { key: 'mouthTeeth', min: 0, max: 1, def: 0, k: 22 },
  { key: 'mouthWave', min: 0, max: 1, def: 0, k: 14 },
  { key: 'mouthFang', min: 0, max: 1, def: 0, k: 14 },
  { key: 'mouthTongue', min: 0, max: 1, def: 0, k: 14 },
  { key: 'mouthY', min: -1, max: 1, def: 0, k: 22 },
  { key: 'mouthTop', min: -1, max: 1, def: 0, k: 22 },
  { key: 'mouthPoint', min: 0, max: 1, def: 0, k: 22 },
  { key: 'mouthLift', min: 0, max: 1, def: 0.15, k: 22 },
];

const TUNE_DEF = {
  yawMax: 28, upMax: 16, downMax: 28, rollMax: 25,
  depth: 0.9, sway: 1.8, inertia: 1.0, solid: 1,
  faceFit: 1, mouthFit: 1, mouthDownSize: 0, mouthPitchBend: 0,
  eyeFit: 1, headTilt: 1, faceDown: 0.85, turn: 1.0,
  strand: 1, fluff: 1, exprLive: 1, link: 1,
  browBounce: 1, bodyMove: 1, lash: 0.8,
};

const EYE_TUNE_DEF = { puru: 1, lens: 1, shimmer: 1, gazeBounce: 1 };

const EX_KEYS = [
  'eyeSmile', 'eyeNarrow', 'browY', 'browAngle', 'browShow',
  'mouthOpen', 'mouthForm', 'mouthWave', 'mouthTongue',
  'eyeTilt', 'eyeJito', 'eyeShut', 'irisSize', 'cheek', 'browForm',
];

const EX_DYN = {
  eyeSmile: { t: 0, f: 5, d: 0.9 },
  browShow: { t: 0, f: 5, d: 1 },
  mouthOpen: { t: 0.06, f: 4, d: 0.8 },
  browY: { t: 0.035, f: 4.2, d: 0.5 },
  browAngle: { t: 0.035, f: 4.2, d: 0.55 },
  mouthForm: { t: 0.09, f: 3.6, d: 0.5 },
};

const BASE_EXPR = {
  '通常': {},
  'にこ': { eyeSmile: 1, cheek: 0.35, browY: 0.15, mouth: { closed: 1 } },
  '笑顔': { eyeSmile: 1, eyeMul: 0, cheek: 0.5, browY: 0.3, browForm: 0.3, mouth: { laugh: 1 } },
  'わーい': { eyeMul: 1.15, browY: 0.55, cheek: 0.45, mouth: { tri: 1, laugh: 0.5 } },
  'にやり': { eyeMul: 0.68, eyeTilt: 0.35, browAngle: 0.35, browY: -0.15, cheek: 0.25, mouth: { smug: 1, closed: 0.3 } },
  'ウインク': { eyeMulR: 0, eyeSmile: 1, cheek: 0.4, browY: 0.2, mouth: { grin: 1, laugh: 0.5 } },
  '閉じ目': { eyeMul: 0, mouth: { closed: 1 } },
  'びっくり': { eyeMul: 1.2, irisSize: -0.55, browY: 0.8, mouth: { round: 1, o: 0.5 } },
  'ジト目': { eyeJito: 1, browY: -0.3, browAngle: 0.2, mouth: { pout: 1, closed: 0.3 } },
  '怒り': { eyeTilt: 1, browAngle: 1, browY: -0.45, browShow: 0.9, mouth: { he: 1 } },
  '困り': { eyeTilt: -1, browAngle: -0.9, browY: 0.1, cheek: 0.2, mouth: { wavy: 1, he: 0.4 } },
  '照れ': { diffs: ['赤面'], eyeSmile: 0.7, cheek: 0.75, browAngle: -0.3, mouth: { omega: 1, small: 0.3 } },
  '青ざめ': { diffs: ['青ざめ', '涙'], eyeTilt: -0.8, browAngle: -0.8, mouth: { wavy: 1, he: 0.5 } },
  'ぎゅっ': { eyeMul: 0, eyeShut: 1, browAngle: -0.5, browY: -0.2, mouth: { he: 1 } },
};

const FACE = [1, 0, 0, 0];
const EYE_R = [0, 1, 0, 0];
const EYE_L = [0, 0, 1, 0];
const NONE = [0, 0, 0, 0];
const ONE = () => 1;

export function createK2DEngine(canvas, gpu, model, bindings) {
  const q = new URLSearchParams();
  const LAYERS = model.layers;
  const byName = Object.create(null);
  for (const layer of LAYERS) byName[layer.name] = layer;

  function bakeClip(L, base) {
    if (!L || !base) return;
    const c = document.createElement('canvas');
    c.width = L.w; c.height = L.h;
    const x = c.getContext('2d');
    x.drawImage(L.img, 0, 0);
    x.globalCompositeOperation = 'destination-in';
    x.drawImage(base.img, base.x - L.x, base.y - L.y);
    L.img = c;
  }
  bakeClip(byName['カーディガン影R'], byName['シャツ']);
  bakeClip(byName['カーディガン影L'], byName['シャツ']);

  const target = {}, cur = {}, F = {};
  const P_OF = {};
  for (const p of PARAMS) {
    const def = model.params && typeof model.params[p.key] === 'number'
      ? clamp(model.params[p.key], p.min, p.max)
      : p.def;
    P_OF[p.key] = Object.assign({}, p, { def });
    target[p.key] = cur[p.key] = F[p.key] = def;
  }

  const tune = Object.assign({}, TUNE_DEF, model.tune || {});
  if (q.has('inertia')) tune.inertia = +q.get('inertia');
  if (q.has('swayGain')) tune.sway = +q.get('swayGain');
  const eyeTune = Object.assign({}, EYE_TUNE_DEF, model.eyeTune || {});
  const user = { sway: 1, body: 1, puru: 1, breath: 1, cloth: 1, ribbon: 1, damping: 1 };

  const EXPR = Object.assign({}, BASE_EXPR);
  if (model.expr) Object.assign(EXPR, model.expr);

  const ex = { eyeMul: 1, mouthWidth: 1, eyeMulR: 1, eyeMulL: 1 };
  for (const k of EX_KEYS) ex[k] = 0;
  const exV = {}, exFrom = {};
  const diffW = {};
  let exprName = '通常';
  let exprT0 = -1e9;
  let nowT = 0;

  const head = createHead3D(model, LAYERS, tune, q);
  const { HX, R0, S, PIV, BODY_BOTTOM, FACE_TOP, FACE_H, CHIN_Y, EYE_XZ, FIT_Z, MOUTH_ROUND, MOUTH_LEAD_FIT, SKIN, SHADE, SHELL, pose, body, surfMap, headPose, bodyT, dressHemT, makeGroup, earDeform, hairPose, clumpPose, updateHeadPose } = head;

  const phys = createHairInertiaPhysics(model, byName, head, tune, eyeTune, user, q);
  const { SWAY, CLUMP_DEF, PHYS_BY_LAYER, swayByLayer, clumpPart, hairPart, physPart } = phys;

  const limbDrive = {
    active: false, breathRaw: 0.5, dragNormX: 0, velYaw: 0,
    bodyX: 0, bodyZ: 0, headTilt: 0, mouthOpen: 0,
    handLX: 0, handLY: 0, handRX: 0, handRY: 0,
    isJelly: false, jellySqVel: 0, jellyBend: 0,
    tapW: 0, patW: 0, tapSide: 1, outYaw: 0,
  };
  const waistY = (model.limbs && model.limbs.legs && model.limbs.legs.waistY) || model.waistY || (CHIN_Y + 0.45 * (BODY_BOTTOM - CHIN_Y));
  const limbs = (() => {
    const rawArms = (model.limbs && Array.isArray(model.limbs.arms)) ? model.limbs.arms : [];
    const twL = byName['上衣'] || LAYERS.find((L) => L.bustTarget || (L.path === '上半身' && L.name !== '首'));
    const arms = rawArms.map((sp) => {
      const shX = sp.sh[0], shY = sp.sh[1];
      const elX = sp.el[0], elY = sp.el[1];
      const tipX = sp.tip[0], tipY = sp.tip[1];
      const d1x = elX - shX, d1y = elY - shY;
      const L1 = Math.max(20 * S, Math.hypot(d1x, d1y));
      const u1x = d1x / L1, u1y = d1y / L1;
      const d2x = tipX - elX, d2y = tipY - elY;
      const L2 = Math.max(20 * S, Math.hypot(d2x, d2y));
      const u2x = d2x / L2, u2y = d2y / L2;
      const dax = tipX - shX, day = tipY - shY;
      const Ltot = Math.max(36 * S, Math.hypot(dax, day));
      const uax = dax / Ltot, uay = day / Ltot;
      const side = sp.side < 0 ? -1 : 1;
      let handAnchored = !!sp.handAnchored;
      if (sp.handAnchored === undefined && twL) {
        const out1 = side * d1x / L1;
        const in2 = side * d2x / L2;
        const tipInTorso = tipX >= twL.x - 40 && tipX <= twL.x + twL.w + 40 && tipY >= twL.y && tipY <= twL.y + twL.h + 120;
        handAnchored = tipInTorso && ((out1 > 0.18 && in2 < -0.22) || in2 < -0.35);
      }
      const sleeveExitS = sp.sleeveExit && typeof sp.sleeveExit.s === 'number' ? clamp(sp.sleeveExit.s, 0, 0.85) : 0;
      const pivX = sp.sleeveExit && Array.isArray(sp.sleeveExit.pt) ? sp.sleeveExit.pt[0] : shX;
      const pivY = sp.sleeveExit && Array.isArray(sp.sleeveExit.pt) ? sp.sleeveExit.pt[1] : shY;
      return {
        side,
        layer: sp.layer || (side < 0 ? '腕R' : '腕L'),
        shX, shY, elX, elY, tipX, tipY,
        L1, u1x, u1y, L2, u2x, u2y, Ltot, uax, uay,
        poseGain: typeof sp.poseGain === 'number' ? sp.poseGain : (handAnchored ? 0.50 : 1.0),
        handAnchored,
        sleeveExitS, pivX, pivY,
        theta1: 0, omega1: 0, prevOmega1: 0,
        theta2: 0, omega2: 0, liftY: 0,
        c1: 1, s1: 0, c2: 1, s2: 0,
        lastWristDx: 0, lastWristDy: 0,
      };
    });
    const bySide = {};
    for (const a of arms) bySide[a.side] = a;
    const legs = { theta: 0, omega: 0, c: 1, s: 0, spread: 0, weightY: 0, waistY };
    return { arms, bySide, legs };
  })();

  const bust = (() => {
    const bc = model.bustCups;
    if (!bc || !Array.isArray(bc.r) || !Array.isArray(bc.l)) return null;
    const sc = ((model.size && model.size[0]) || 2048) / Math.max(256, bc.canvas || 2048);
    const mapCup = (c) => ({
      cx: c[0] * sc, cy: c[1] * sc,
      rx: Math.max(24 * S, c[2] * sc),
      ry: Math.max(24 * S, c[3] * sc),
    });
    return {
      r: mapCup(bc.r),
      l: mapCup(bc.l),
      shoulderY: (typeof bc.shoulderY === 'number' ? bc.shoulderY * sc : CHIN_Y + 0.18 * FACE_H),
      chestCy: (typeof bc.chestCy === 'number' ? bc.chestCy * sc : CHIN_Y + 0.52 * FACE_H),
      rx: 0, ry: 0, rvx: 0, rvy: 0,
      lx: 0, ly: 0, lvx: 0, lvy: 0,
      prevBounceY: 0, prevSway: 0, prevBreath: 0,
    };
  })();

  function stepBust(dt) {
    if (!bust) return;
    const totalDt = Math.min(Math.max(dt, 0), 0.12);
    if (totalDt <= 1e-6) return;
    const active = user.body > 0.01 && (idle || limbDrive.active);
    const kOn = active ? user.body : 0;
    const dBounce = (body.bounceY - bust.prevBounceY) / totalDt;
    const dSway = (body.sway - bust.prevSway) / totalDt;
    bust.prevBounceY = body.bounceY;
    bust.prevSway = body.sway;
    bust.prevBreath = body.breath;
    const isJ = limbDrive.active && limbDrive.isJelly;
    const maxPx = (isJ ? 6.5 : 4.2) * S;
    const tgtY = kOn * clamp(-body.breath * 1.6 * S + dBounce * 0.018 + (isJ ? limbDrive.jellySqVel * 12 * S : 0), -maxPx, maxPx);
    const tgtX = kOn * clamp(-dSway * 0.008 - body.roll * 14 * S + (isJ ? -limbDrive.jellyBend * 10 * S : 0), -maxPx * 0.75, maxPx * 0.75);
    const nSub = Math.max(1, Math.ceil(totalDt / (1 / 120)));
    const h = totalDt / nSub;
    const wR = TAU * 1.12, zR = 0.68;
    const wL = TAU * 1.18, zL = 0.70;
    for (let i = 0; i < nSub; i++) {
      bust.rvx += (wR * wR * (tgtX - bust.rx) - 2 * zR * wR * bust.rvx) * h;
      bust.rvy += (wR * wR * (tgtY - bust.ry) - 2 * zR * wR * bust.rvy) * h;
      bust.rx += bust.rvx * h;
      bust.ry += bust.rvy * h;
      bust.lvx += (wL * wL * (tgtX - bust.lx) - 2 * zL * wL * bust.lvx) * h;
      bust.lvy += (wL * wL * (tgtY - bust.ly) - 2 * zL * wL * bust.lvy) * h;
      bust.lx += bust.lvx * h;
      bust.ly += bust.lvy * h;
    }
    bust.rx = clamp(bust.rx, -maxPx, maxPx);
    bust.ry = clamp(bust.ry, -maxPx, maxPx);
    bust.lx = clamp(bust.lx, -maxPx, maxPx);
    bust.ly = clamp(bust.ly, -maxPx, maxPx);
  }

  let prevYawForLimbs = 0;
  function stepLimbs(dt, timeMs) {
    const totalDt = Math.min(Math.max(dt, 0), 0.12);
    const nSub = totalDt > 1e-6 ? Math.max(1, Math.ceil(totalDt / (1 / 120))) : 1;
    const stepDt = totalDt > 1e-6 ? totalDt / nSub : 0;
    const tEnd = timeMs * 0.001;
    const active = user.body > 0.01 && (idle || limbDrive.active);
    const kOn = active ? user.body : 0;
    const cs = S;
    const extOn = limbDrive.active;
    const breathRaw = extOn ? limbDrive.breathRaw : (0.5 + 0.5 * body.breath);
    const dragNormX = extOn ? limbDrive.dragNormX : clamp(dragAccX / 12000, -1, 1);
    const velYaw = extOn ? limbDrive.velYaw : (totalDt > 1e-4 ? clamp((F.yaw - prevYawForLimbs) / totalDt, -180, 180) : 0);
    prevYawForLimbs = F.yaw;
    const bodyX = extOn ? limbDrive.bodyX : F.bodyX * 10;
    const bodyZ = extOn ? limbDrive.bodyZ : F.roll * 0.35;
    const headTilt = extOn ? limbDrive.headTilt : F.roll * 0.5;
    const mouthOpen = extOn ? limbDrive.mouthOpen : clamp(F.mouthOpen, 0, 1);
    const handLX = extOn ? limbDrive.handLX : 0;
    const handLY = extOn ? limbDrive.handLY : 0;
    const handRX = extOn ? limbDrive.handRX : 0;
    const handRY = extOn ? limbDrive.handRY : 0;
    const isJelly = extOn ? limbDrive.isJelly : false;
    const jAmp = isJelly ? 1.32 : 1.0;
    const jSqNorm = isJelly ? clamp(limbDrive.jellySqVel * 4.2, -1, 1) : clamp(body.bounceY / Math.max(12 * S, 1), -1, 1) * 0.65;
    const jellyBend = extOn ? limbDrive.jellyBend : 0;
    const tapW = extOn ? limbDrive.tapW : 0;
    const patW = extOn ? limbDrive.patW : 0;
    const tapSide = extOn ? limbDrive.tapSide : 1;
    const outYaw = extOn ? limbDrive.outYaw : F.yaw;

    for (let sub = 0; sub < nSub; sub++) {
      const t = tEnd - (nSub - 1 - sub) * stepDt;
      for (let i = 0; i < limbs.arms.length; i++) {
        const a = limbs.arms[i];
        const side = a.side;
        const phase = side < 0 ? 0.0 : 2.15;
        const breathFloat = side * (
          0.036 * (breathRaw - 0.5) +
          0.028 * Math.sin(t * 0.54 + phase) +
          0.018 * Math.sin(t * 0.91 + phase * 1.7 + 0.6) +
          0.011 * Math.cos(t * 0.31 + (side < 0 ? 0.2 : 2.8))
        );
        const hX = side < 0 ? handRX : handLX;
        const hY = side < 0 ? handRY : handLY;
        const speakDrive = hX * 0.085 + side * mouthOpen * (0.044 * Math.sin(t * 1.62 + phase) + 0.022 * Math.cos(t * 2.45 + phase));
        const turnCounter = -bodyZ * 0.0105 - bodyX * 0.0052 - outYaw * 0.0024 - headTilt * 0.0032 - velYaw * 0.0018;
        const dragTrail = -dragNormX * 0.115;
        const isTappedSide = (side * tapSide) > 0 ? 1.0 : 0.45;
        const gestureArm1 = tapW * (side * 0.062 * isTappedSide) + patW * (-side * 0.042);
        const jellyFlare = isJelly ? (side * jSqNorm * 0.068 - jellyBend * 0.52) : (side * jSqNorm * 0.036);
        const rawT1 = kOn * a.poseGain * ((breathFloat + speakDrive + turnCounter + dragTrail + gestureArm1) * jAmp + jellyFlare);
        const max1 = isJelly ? 0.125 : 0.088;
        const tgt1 = max1 * Math.tanh(rawT1 / max1);

        a.prevOmega1 = a.omega1;
        const w1 = isJelly ? 4.3 : 4.0, z1 = isJelly ? 0.52 : 0.78;
        if (stepDt > 1e-6) {
          const acc1 = w1 * w1 * (tgt1 - a.theta1) - 2 * z1 * w1 * a.omega1;
          a.omega1 += acc1 * stepDt;
          a.theta1 += a.omega1 * stepDt;
        }

        const alpha1 = stepDt > 1e-6 ? clamp((a.omega1 - a.prevOmega1) / Math.max(stepDt, 1e-4), -14, 14) : 0;
        const whip2 = -Math.tanh(alpha1 * 0.20) * (isJelly ? 0.072 : 0.048);
        const gestureArm2 = tapW * (side * 0.078 * isTappedSide) + patW * (-side * 0.056);
        const rawT2 = kOn * a.poseGain * (
          a.theta1 * 0.42 + whip2 + gestureArm2 +
          side * (
            0.036 * Math.sin(t * 0.72 - 0.85 + phase) +
            0.022 * Math.cos(t * 1.18 + phase * 1.4) +
            hY * 0.088 +
            mouthOpen * 0.046 * Math.cos(t * 1.72 + phase) +
            (isJelly ? jSqNorm * 0.052 : 0)
          )
        );
        const max2 = isJelly ? 0.155 : 0.105;
        const tgt2 = max2 * Math.tanh(rawT2 / max2);
        const w2 = isJelly ? 3.8 : 3.4, z2 = isJelly ? 0.48 : 0.74;
        if (stepDt > 1e-6) {
          const acc2 = w2 * w2 * (tgt2 - a.theta2) - 2 * z2 * w2 * a.omega2;
          a.omega2 += acc2 * stepDt;
          a.theta2 += a.omega2 * stepDt;
        }

        a.liftY = kOn * a.poseGain * (
          -5.8 * cs * (breathRaw - 0.5) -
          hY * 7.5 * cs +
          3.4 * cs * Math.sin(t * 0.62 + phase) -
          tapW * 5.2 * cs * isTappedSide -
          patW * 3.0 * cs -
          (isJelly ? jSqNorm * 7.8 * cs : 0)
        );
      }

      const lg = limbs.legs;
      const rawLegT = kOn * (
        0.015 * Math.sin(t * 0.43 + 0.40) +
        bodyX * 0.0045 + bodyZ * 0.0040 -
        dragNormX * 0.048 +
        (isJelly ? jellyBend * 0.22 : 0)
      );
      const maxLeg = isJelly ? 0.052 : 0.040;
      const tgtLeg = maxLeg * Math.tanh(rawLegT / maxLeg);
      const wL = isJelly ? 4.2 : 3.6, zL = isJelly ? 0.52 : 0.84;
      if (stepDt > 1e-6) {
        const accL = wL * wL * (tgtLeg - lg.theta) - 2 * zL * wL * lg.omega;
        lg.omega += accL * stepDt;
        lg.theta += lg.omega * stepDt;
      }
      lg.spread = kOn * (0.008 * (breathRaw - 0.5) + 0.006 * Math.sin(t * 0.55 + 1.1) + (isJelly ? Math.abs(jSqNorm) * 0.018 : 0));
      lg.weightY = kOn * (2.4 * cs * Math.sin(t * 0.43 + 0.40) + bodyZ * 0.38 * cs);
    }
    for (let i = 0; i < limbs.arms.length; i++) {
      const a = limbs.arms[i];
      a.c1 = Math.cos(a.theta1);
      a.s1 = Math.sin(a.theta1);
      const thTot = a.theta1 + a.theta2;
      a.c2 = Math.cos(thTot);
      a.s2 = Math.sin(thTot);
    }
    limbs.legs.c = Math.cos(limbs.legs.theta);
    limbs.legs.s = Math.sin(limbs.legs.theta);
  }

  function armDeform(a, x, y, out) {
    const th1 = a.theta1, th2 = a.theta2, ly = a.liftY;
    if (Math.abs(th1) < 1e-5 && Math.abs(th2) < 1e-5 && Math.abs(ly) < 1e-4) {
      bodyT(x, y, out);
      return;
    }
    const ox = x - a.shX, oy = y - a.shY;
    if (a.handAnchored) {
      const rawP1 = (ox * a.u1x + oy * a.u1y) / a.L1;
      const p1 = clamp(rawP1, 0, 1);
      const d1 = Math.hypot(x - (a.shX + p1 * a.L1 * a.u1x), y - (a.shY + p1 * a.L1 * a.u1y));
      const ex = x - a.elX, ey = y - a.elY;
      const p2 = clamp((ex * a.u2x + ey * a.u2y) / a.L2, 0, 1);
      const d2 = Math.hypot(x - (a.elX + p2 * a.L2 * a.u2x), y - (a.elY + p2 * a.L2 * a.u2y));
      const fB = sstep(-22 * S, 22 * S, d1 - d2);
      const sArc = (fB < 0.5 && rawP1 < 0) ? 0 : lerp(p1 * 0.5, 0.5 + p2 * 0.5, fB);
      const rootStart = Math.max(0.05, a.sleeveExitS * 0.50);
      const rootEnd = Math.min(0.50, rootStart + 0.16);
      const rootW = sstep(rootStart, rootEnd, sArc);
      const endW = 1 - 0.90 * sstep(0.58, 0.95, sArc);
      const bellW = rootW * endW;
      if (bellW <= 1e-4) {
        bodyT(x, y, out);
        return;
      }
      const px = x - a.pivX, py = y - a.pivY;
      const c1 = a.c1, s1 = a.s1;
      const tx1 = a.pivX + (px * c1 + py * s1);
      const ty1 = a.pivY + (-px * s1 + py * c1);
      bodyT(x + (tx1 - x) * bellW, y + (ty1 - y) * bellW, out);
      return;
    }
    if (a.sleeveExitS > 0) {
      const proj1 = (ox * a.u1x + oy * a.u1y) / a.L1;
      if (proj1 <= a.sleeveExitS) {
        bodyT(x, y, out);
        return;
      }
      const px = x - a.pivX, py = y - a.pivY;
      const remLen = Math.max(40 * S, a.Ltot - a.sleeveExitS * a.L1);
      const sFromPiv = (px * a.u1x + py * a.u1y) / remLen;
      const pinW = sstep(0.0, 0.20, sFromPiv);
      if (pinW <= 1e-4) {
        bodyT(x, y, out);
        return;
      }
      const c1 = a.c1, s1 = a.s1;
      const tx1 = a.pivX + (px * c1 + py * s1);
      const ty1 = a.pivY + (-px * s1 + py * c1);
      let tx = tx1, ty = ty1;
      const forearmW = sstep(0.78, 1.24, proj1);
      if (forearmW > 1e-4) {
        const elDx = a.elX - a.pivX, elDy = a.elY - a.pivY;
        const rotElX = a.pivX + (elDx * c1 + elDy * s1);
        const rotElY = a.pivY + (-elDx * s1 + elDy * c1);
        const c2 = a.c2, s2 = a.s2;
        const ex = x - a.elX, ey = y - a.elY;
        const tx2 = rotElX + (ex * c2 + ey * s2);
        const ty2 = rotElY + (-ex * s2 + ey * c2);
        tx = tx1 + (tx2 - tx1) * forearmW;
        ty = ty1 + (ty2 - ty1) * forearmW;
      }
      bodyT(x + (tx - x) * pinW, y + (ty - y) * pinW, out);
      return;
    }
    const projAll = (ox * a.uax + oy * a.uay) / a.Ltot;
    const pinW = sstep(0.06, 0.24, projAll);
    if (pinW <= 1e-4) {
      bodyT(x, y, out);
      return;
    }
    const c1 = a.c1, s1 = a.s1;
    const tx1 = a.shX + (ox * c1 + oy * s1);
    const ty1 = a.shY + (-ox * s1 + oy * c1);
    let tx = tx1, ty = ty1;
    const projEl = (ox * a.u1x + oy * a.u1y) / a.L1;
    const forearmW = sstep(0.75, 1.25, projEl);
    if (forearmW > 1e-4) {
      const elDx = a.elX - a.shX, elDy = a.elY - a.shY;
      const rotElX = a.shX + (elDx * c1 + elDy * s1);
      const rotElY = a.shY + (-elDx * s1 + elDy * c1);
      const c2 = a.c2, s2 = a.s2;
      const ex = x - a.elX, ey = y - a.elY;
      const tx2 = rotElX + (ex * c2 + ey * s2);
      const ty2 = rotElY + (-ex * s2 + ey * c2);
      tx = tx1 + (tx2 - tx1) * forearmW;
      ty = ty1 + (ty2 - ty1) * forearmW;
    }
    bodyT(x + (tx - x) * pinW, y + (ty - y) * pinW, out);
  }

  function topwearDeform(x, y, out) {
    bodyT(x, y, out);
    if (bust) {
      const colTop = bust.shoulderY + 0.18 * Math.max(20 * S, bust.chestCy - bust.shoulderY);
      const colW = sstep(colTop, bust.chestCy - 0.15 * Math.max(bust.r.ry, bust.l.ry), y);
      if (colW > 1e-4) {
        const drx = (x - bust.r.cx) / (1.35 * bust.r.rx);
        const dry = (y - bust.r.cy) / (1.35 * bust.r.ry);
        const r2R = drx * drx + dry * dry;
        if (r2R < 1) {
          const wR = Math.pow(1 - r2R, 1.5) * colW;
          out[0] += bust.rx * wR;
          out[1] += bust.ry * wR;
        }
        const dlx = (x - bust.l.cx) / (1.35 * bust.l.rx);
        const dly = (y - bust.l.cy) / (1.35 * bust.l.ry);
        const r2L = dlx * dlx + dly * dly;
        if (r2L < 1) {
          const wL = Math.pow(1 - r2L, 1.5) * colW;
          out[0] += bust.lx * wL;
          out[1] += bust.ly * wL;
        }
      }
    }
  }

  function lowerLimbDeform(x, y, out) {
    dressHemT(x, y, out);
    const lg = limbs.legs;
    const span = Math.max(1, BODY_BOTTOM - waistY);
    const sY = clamp((y - waistY) / span, 0, 1);
    const w = sstep(0.06, 0.42, sY);
    if (w > 1e-4) {
      const dx = x - HX;
      const dy = y - waistY;
      const c = lg.c, s = lg.s;
      const rx = HX + (dx * c + dy * s) * (1 + lg.spread * w);
      const ry = waistY + (-dx * s + dy * c) + lg.weightY * (dx >= 0 ? 1 : -1) * w * 0.35;
      out[0] += (rx - x) * w;
      out[1] += (ry - y) * w;
    }
  }

  const EYE_KEYS = [0.86, 0.68, 0.48, 0.22, 0];
  function makeEye(c, key) {
    const n = c.U.length;
    const e = {
      key, xa: c.xa, xb: c.xb, n,
      U: Float32Array.from(c.U), L: Float32Array.from(c.L),
      Ut: new Float32Array(n), Lt: new Float32Array(n),
      Cc: new Float32Array(n), Cs: new Float32Array(n),
      open: 1, smile: 0, gx: 0, gy: 0, lift: 0, ob: 1, cb: 0, nw: 0,
      lowOpen: 1, close: 0,
      fw: new Float32Array(EYE_KEYS.length),
      ke: null,
    };
    const yT = Math.min(...c.U), yB = Math.max(...c.L), H = yB - yT;
    const y0 = (c.U[0] + c.L[0]) / 2, y1 = (c.U[n - 1] + c.L[n - 1]) / 2;
    const bc = byName[key === 'R' ? '閉じ目R' : '閉じ目L'];
    const bs = byName[key === 'R' ? '笑い目R' : '笑い目L'];
    const closedY = (u, smile) => {
      const base = lerp(y0, y1, (u + 1) / 2), arch = 1 - u * u;
      if (bc) {
        const yc = bc.y + bc.h * (0.36 + 0.3 * arch);
        const ys = bs ? bs.y + bs.h * (0.95 - 0.8 * arch) : base + H * (0.28 - 0.26 * arch);
        return lerp(yc, ys, smile);
      }
      const idx = clamp(Math.round((u + 1) * 0.5 * (n - 1)), 0, n - 1);
      const restLow = lerp(c.U[idx], c.L[idx], 0.72);
      return lerp(restLow + H * 0.04 * arch, restLow - H * 0.14 * arch, smile);
    };
    for (let i = 0; i < n; i++) {
      const u = (i / (n - 1)) * 2 - 1;
      e.Cc[i] = closedY(u, 0);
      e.Cs[i] = closedY(u, 1);
    }
    const lash = c.lash, xm = (c.xa + c.xb) / 2, xh = Math.max(1, (c.xb - c.xa) / 2);
    e.lineDy = (x) => {
      if (bc || !lash) { const j = clamp(Math.round(x - e.xa), 0, n - 1); return e.Ut[j] - e.U[j]; }
      const i = clamp(Math.round(x - lash.xa), 0, lash.Y.length - 1);
      return (closedY(clamp((x - xm) / xh, -1.45, 1.45), e.smile) - lash.Y[i]) * (1 - e.open);
    };
    e.H = H;
    e.hasClosed = !!bc;
    e.hasSmile = !!bs;
    e.hasFrames = e.hasClosed && [2, 3, 4].every((k) => !!byName['目コマ' + k + key]);
    e.hasNarrow = e.hasFrames && !!byName['目コマ6' + key];
    e.group = makeGroup(c.iris[0], c.iris[1], 0.65 * R0, 0.55, 0.75 * R0, { xz: EYE_XZ });
    e.cx = c.iris[0]; e.cy = c.iris[1];
    e.side = c.iris[0] < HX ? -1 : 1;
    e.lashX = (x) => {
      if (!tune.lash) return x;
      const far = clamp(e.side * pose.sinY, 0, 1);
      if (far <= 0) return x;
      const corner = e.side < 0 ? e.xa + 0.12 * n : e.xa + 0.88 * n, d = (x - corner) * e.side;
      if (d <= 0) return x;
      const k = lerp(1, 1 / Math.max(e.group.sx, 0.35), Math.min(tune.lash, 1.5) * sstep(0, 0.25, far));
      return corner + e.side * d * k;
    };
    e.jig = { jx: 0, jy: 0, vx: 0, vy: 0, pgx: 0, pgy: 0, armed: false, t0: -9, px: 0, py: 0, sh: 0 };
    const bIris = byName[key === 'R' ? '瞳ベースR' : '瞳ベースL'];
    e.lrx = (bIris ? bIris.w / 2 : 78 * S) * 1.12;
    e.lry = (bIris ? bIris.h / 2 : 78 * S) * 1.12;
    const irisX0 = bIris ? bIris.x : (e.cx - e.lrx * 0.85);
    const irisX1 = bIris ? (bIris.x + bIris.w) : (e.cx + e.lrx * 0.85);
    const visXa = typeof c.visXa === 'number' ? c.visXa : c.xa;
    const visXb = typeof c.visXb === 'number' ? c.visXb : c.xb;
    const visW = Math.max(12 * S, visXb - visXa);
    const roomL = Math.max(0, irisX0 - visXa);
    const roomR = Math.max(0, visXb - irisX1);
    e.visW = visW;
    // Outward (abduction) moves freely; inward (adduction) preserves inner-canthus cushion to prevent cross-eye.
    if (key === 'R') {
      e.gxNeg = Math.min(13.5 * S, Math.max(2.5 * S, roomL * 0.56), visW * 0.145);
      e.gxPos = Math.min(10.0 * S, Math.max(1.0 * S, (roomR - 1.8 * S) * 0.50), visW * 0.105);
    } else {
      e.gxNeg = Math.min(10.0 * S, Math.max(1.0 * S, (roomL - 1.8 * S) * 0.50), visW * 0.105);
      e.gxPos = Math.min(13.5 * S, Math.max(2.5 * S, roomR * 0.56), visW * 0.145);
    }
    e.gyMax = Math.min(11 * S, Math.max(3.2 * S, e.H * 0.22));
    e.update = (open, smile, gx, gy) => {
      e.open = open; e.smile = smile; e.gx = gx; e.gy = gy;
      const o1 = Math.min(1, open * 3);
      e.lowOpen = o1;
      e.close = 1 - Math.min(open, 1);
      e.cb = e.hasClosed ? 1 - sstep(0.04, 0.12, open) : 0;
      if (e.hasFrames) {
        const K = EYE_KEYS, o = Math.min(open, 1), W = e.fw;
        W.fill(0);
        if (o >= K[0]) W[0] = 1;
        else if (o <= 0) W[K.length - 1] = 1;
        else for (let i = 0; i < K.length - 1; i++) if (o <= K[i] && o >= K[i + 1]) {
          const t = (K[i] - o) / (K[i] - K[i + 1]);
          W[i] = 1 - sstep(0.5, 0.62, t); W[i + 1] = sstep(0.38, 0.5, t); break;
        }
        e.nw = e.hasNarrow ? clamp(ex.eyeNarrow || 0, 0, 1) * sstep(0.4, 0.6, o) : 0;
        if (e.nw > 0) { const r = 1 - sstep(0.5, 1, e.nw); for (let i = 0; i < W.length; i++) W[i] *= r; }
        e.ob = W[0]; e.cb = W[K.length - 1];
      } else {
        e.ob = 1 - e.cb;
      }
      for (let i = 0; i < n; i++) {
        const u = (i / (n - 1)) * 2 - 1;
        const C = lerp(e.Cc[i], e.Cs[i], smile);
        e.Ut[i] = C + (e.U[i] - C) * open;
        const raised = e.L[i] - (smile * 0.05 + (e.lift || 0)) * H * (1 - u * u);
        e.Lt[i] = C + (raised - C) * o1;
      }
      if (e.ke) {
        e.ke.update(open, smile, F.eyeTilt || 0, F.eyeJito || 0, F.eyeShut || 0);
        e.ob = 1; e.cb = 0;
      }
      e.group.update();
    };
    e.lidDy = (x, y) => {
      const i = clamp(Math.round(x - e.xa), 0, n - 1);
      const Uy = e.U[i], Ly = e.L[i];
      const t = e.ke ? clamp((y - Uy) / Math.max(Ly - Uy, 1), 0, 1) : sstep(0, 1, (y - Uy) / Math.max(Ly - Uy, 24 * S));
      return lerp(e.Ut[i] - Uy, e.Lt[i] - Ly, t);
    };
    return e;
  }

  const eyes = {
    R: makeEye(model.curves.eyeR, 'R'),
    L: makeEye(model.curves.eyeL, 'L'),
  };
  {
    eyes.L.gxNeg = Math.min(eyes.L.gxNeg, eyes.R.gxNeg * 0.78);
    eyes.R.gxNeg = Math.min(eyes.R.gxNeg, eyes.L.gxNeg + eyes.R.visW * 0.085);
    eyes.R.gxPos = Math.min(eyes.R.gxPos, eyes.L.gxPos * 0.78);
    eyes.L.gxPos = Math.min(eyes.L.gxPos, eyes.R.gxPos + eyes.L.visW * 0.085);
    eyes.R.gyMax = eyes.L.gyMax = Math.min(eyes.R.gyMax, eyes.L.gyMax);
  }
  const brows = {
    R: makeGroup(model.curves.browR[0], model.curves.browR[1], 0.94 * R0, 0.5, 0, { xz: EYE_XZ }),
    L: makeGroup(model.curves.browL[0], model.curves.browL[1], 0.94 * R0, 0.5, 0, { xz: EYE_XZ }),
  };

  const noseL = LAYERS.find((L) => L.path === '頭/顔/鼻');
  const NA_ = model.noseAxis;
  const noseSpec = model.noseSpec || {};
  const noseAx0 = noseL ? clamp(HX, noseL.x, noseL.x + noseL.w) : HX;
  const noseAx = typeof noseSpec.ax === 'number' ? noseSpec.ax : (noseL ? noseL.x + noseL.w * 0.5 : HX);
  const noseAy = noseL ? noseL.y + noseL.h * 0.5 : head.fy(940);
  const nose = makeGroup(noseAx, noseAy, (typeof noseSpec.z === 'number' ? noseSpec.z : 1.25) * R0, 0, 0, {
    isNose: true,
    lead: typeof noseSpec.lead === 'number' ? noseSpec.lead : 0.1,
    asym: typeof noseSpec.asym === 'number' ? noseSpec.asym : 1.85,
    aw: 8 * S, fit: [FIT_Z, FIT_Z],
    px: Array.isArray(NA_) ? NA_[0] : typeof NA_ === 'number' ? NA_ : noseAx0,
    pxR: Array.isArray(NA_) ? NA_[1] : undefined,
  });
  const cheeks = [
    makeGroup(HX - 0.43 * R0, head.fy(952), SKIN, 0.4),
    makeGroup(HX + 0.43 * R0, head.fy(952), SKIN, 0.4),
  ];
  const pinGroup = makeGroup(HX + 0.84 * R0, head.fy(535), SHELL.bangs, 0.5);

  const mouthC = model.curves.mouth;
  const mouthCx = (mouthC.xa + mouthC.xb) / 2;
  const mouthHw0 = Math.max(10 * S, (mouthC.xb - mouthC.xa) / 2);
  const mouthYc0 = (mouthC.Y[0] + mouthC.Y[mouthC.Y.length - 1]) / 2;
  const mouthGroup = makeGroup(mouthCx, mouthYc0, 0.92 * R0, 0, 0, {
    lead: 0.2, leadFit: MOUTH_LEAD_FIT, asym: 1.0, aw: mouthHw0 * 0.5,
    fit: [FIT_Z, FIT_Z], round: MOUTH_ROUND, mouthPitch: mouthHw0,
  });

  const mouthRig = (() => {
    const mo = model.curves.mouthOpen;
    if (!mo || !mo.U0 || !mo.L0 || !mo.C0) return null;
    const N = mo.U0.length;
    const xa = mo.xa, xb = mo.xb, span = Math.max(4, xb - xa), cx = 0.5 * (xa + xb);
    const U0 = Float32Array.from(mo.U0);
    const L0 = Float32Array.from(mo.L0);
    const C0 = Float32Array.from(mo.C0);
    const Ut = new Float32Array(N);
    const Lt = new Float32Array(N);
    const Ct = new Float32Array(N);
    let maxH = 8 * S;
    for (let i = 0; i < N; i++) maxH = Math.max(maxH, L0[i] - U0[i]);
    const st = { N, xa, xb, span, cx, U0, L0, C0, Ut, Lt, Ct, maxH, sx: 1, open: 0, form: 0, round: 0 };
    const sample = (arr, u) => {
      const f = clamp(u, 0, 1) * (N - 1);
      const i0 = Math.min(Math.floor(f), N - 2);
      return lerp(arr[i0], arr[i0 + 1], f - i0);
    };
    st.sample = sample;
    st.mapX = (x) => {
      const dxC = (st.sx - 1) * (0.5 * span);
      if (x >= xa && x <= xb) return cx + (x - cx) * st.sx;
      if (x < xa) {
        const w = 1 - sstep(0, 18 * S, xa - x);
        return x - dxC * w;
      }
      const w = 1 - sstep(0, 18 * S, x - xb);
      return x + dxC * w;
    };
    st.cornerWeight = (x) => {
      if (x >= xa && x <= xb) return 1;
      const dist = x < xa ? xa - x : x - xb;
      return 1 - sstep(0, 16 * S, dist);
    };
    st.update = () => {
      const O = clamp(F.mouthOpen, 0, 1);
      const form = clamp(F.mouthForm || 0, -1, 1);
      const wIn = clamp(F.mouthWidth || 1, 0.78, 1.12);
      const rnd = clamp(F.mouthRound || 0, 0, 1);
      st.open = O; st.form = form; st.round = rnd;
      // Gentle P2L-matched width modulation (NEVER crushes mouth into a sharp bird beak!)
      st.sx = clamp(wIn * (1 + form * 0.04 - rnd * 0.12), 0.76, 1.12);
      // Exact P2L linear-staged opening: upper lip stays calm and straight; lower lip drops cleanly.
      const oU = sstep(0.06, 0.96, O);
      const oL = Math.pow(O, 0.92);
      for (let i = 0; i < N; i++) {
        const u = i / (N - 1);
        const du = u * 2 - 1;
        const u2 = du * du;
        // Subtle smile/frown corner nuance only when opening (rest closed mouth stays 100% true to painting!)
        const formShift = -form * 2.2 * S * (u2 - 0.35) * sstep(0.08, 0.55, O);
        Ct[i] = C0[i] + formShift;
        const hU = Math.max(0, C0[i] - U0[i]);
        const hL = Math.max(0, L0[i] - C0[i]);
        Ut[i] = Ct[i] - hU * oU;
        Lt[i] = Ct[i] + hL * oL;
      }
    };
    st.update();
    return st;
  })();

  let frameT = 0;
  let idle = q.get('idle') !== '0';
  let showHair = q.get('hair') !== '0';
  const getFrameState = () => ({ time: frameT, idle });

  const FRAME_H = 12 * S;
  function makeFrame(spec, ax0, ay0, standDef = false) {
    const ax = spec.anchor ? spec.anchor[0] : ax0;
    const ay = spec.anchor ? spec.anchor[1] : ay0;
    const stand = typeof spec.stand === 'boolean' ? spec.stand : standDef;
    const f = { ax, ay, stamp: -1, p: [0, 0], J: [1, 0, 0, 1] };
    const o0 = [0, 0], o1 = [0, 0], o2 = [0, 0];
    let Ffn = null, g = null;
    const resolve = () => {
      if (spec.follow && CLUMP_DEF[spec.follow]) Ffn = CLUMP_DEF[spec.follow];
      else if (spec.surf === 'skin') Ffn = (x, y, o) => { surfMap(SKIN, x, y, o); headPose(o); };
      else if (spec.surf === 'ear') Ffn = earDeform;
      else if (spec.surf === 'side') {
        g = makeGroup(ax, ay, (typeof spec.z === 'number' ? spec.z : 0.3) * R0, typeof spec.zx === 'number' ? spec.zx : 1, 0);
        Ffn = (x, y, o) => g.apply(x, y, o);
      } else if (model.hairClumps) Ffn = (x, y, o) => { surfMap(SHELL.clumpFront, x, y, o); clumpPose(x, y, o); };
      else Ffn = (x, y, o) => { surfMap(SHELL.bangs, x, y, o); hairPose(x, y, o); };
    };
    f.update = () => {
      if (f.stamp === frameT) return;
      f.stamp = frameT;
      if (!Ffn) resolve();
      if (g) g.update();
      if (stand) {
        Ffn(ax, ay, o0);
        f.p[0] = o0[0]; f.p[1] = o0[1];
        const a = Math.atan2(pose.sr, pose.cr), ca = Math.cos(a), sa = Math.sin(a);
        f.J[0] = ca; f.J[1] = -sa; f.J[2] = sa; f.J[3] = ca;
        return;
      }
      Ffn(ax, ay, o0); Ffn(ax + FRAME_H, ay, o1); Ffn(ax, ay + FRAME_H, o2);
      f.p[0] = o0[0]; f.p[1] = o0[1];
      f.J[0] = (o1[0] - o0[0]) / FRAME_H; f.J[1] = (o2[0] - o0[0]) / FRAME_H;
      f.J[2] = (o1[1] - o0[1]) / FRAME_H; f.J[3] = (o2[1] - o0[1]) / FRAME_H;
    };
    f.apply = (x, y, out) => {
      f.update();
      const lx = x - ax, ly = y - ay;
      out[0] = f.p[0] + f.J[0] * lx + f.J[1] * ly;
      out[1] = f.p[1] + f.J[2] * lx + f.J[3] * ly;
    };
    return f;
  }

  const PIN_FRAMES = {};
  function pinFrame(n) {
    const sp = model.rigidPins && model.rigidPins[n], L = byName[n];
    if (!sp || !L) return null;
    return PIN_FRAMES[n] || (PIN_FRAMES[n] = makeFrame(sp, L.x + L.w / 2, L.y + L.h / 2));
  }

  const HAIR_SHELL = {
    '後頭部': SHELL.cap, '後ろ髪2': SHELL.back2, '後ろ髪1R': SHELL.back1, '後ろ髪1L': SHELL.back1,
    '横髪R': SHELL.side, '横髪L': SHELL.side, '下髪': SHELL.bun, 'お団子': SHELL.bun, 'アホ毛': SHELL.bun,
  };
  const NECK_COMPLETE = !!(model.neck && model.neck.complete);
  const BROW_AMP = typeof model.browAmp === 'number' ? model.browAmp : 16 * S;
  const HAT_SWAY = model.hat && typeof model.hat.sway === 'number' ? model.hat.sway : 0.25;
  const CLUMPS = model.hairClumps || null;
  const bangsGroup = (name) => (/前髪[67]|エアインテーク/.test(name) ? 'side' : 'bangs');
  const tmpNeck = [0, 0], tmpNeck2 = [0, 0];

  function eyeFollowPart(sel) {
    const gR = eyes.R.group, gL = eyes.L.group, oa = [0, 0], ob = [0, 0];
    return {
      cell: Math.max(10, Math.round(20 * S)),
      sel1: sel,
      deform: (x, y, out) => {
        const w = sstep(HX - 50 * S, HX + 50 * S, x);
        gR.apply(x, y, oa); gL.apply(x, y, ob);
        out[0] = lerp(oa[0], ob[0], w); out[1] = lerp(oa[1], ob[1], w);
      },
    };
  }

  function eyePart(L, key) {
    const e = eyes[key], sel = key === 'R' ? EYE_R : EYE_L, n = L.name;
    const isIris = /瞳ベース|瞳孔|^ハイライト|ハート|しいたけ|ぐるぐる|闇/.test(n);
    const p = { cell: Math.max(6, Math.round(12 * S)), sel1: FACE, sel2: NONE };
    if (isIris) {
      p.sel2 = sel;
      const hl = /^ハイライト/.test(n) ? 0.8 : 1;
      p.cell = Math.max(5, Math.round(8 * S));
      const isHl = /^ハイライト/.test(n);
      p.deform = (x, y, out) => {
        const j = e.jig, k = isHl ? 1.4 : 1;
        const dx = x - e.cx, dy = y - e.cy;
        const r2 = (dx * dx) / (e.lrx * e.lrx) + (dy * dy) / (e.lry * e.lry);
        const m = r2 < 1 ? Math.pow(1 - r2, 2.2) : 0;
        const P = eyeTune.puru * user.puru, Lm = eyeTune.lens * user.puru * m * 4;
        const sx = 1 + P * j.px * (0.15 + Lm * 0.32) + eyeTune.shimmer * user.puru * 4 * m * j.sh;
        const sy = 1 + P * j.py * (0.15 + Lm * 0.28) - eyeTune.shimmer * user.puru * 4 * m * j.sh * 0.45;
        const ik = 1 + 0.2 * (F.irisSize || 0);
        const px = e.cx + dx * sx * ik + j.jx * S * k;
        const py = e.cy + dy * sy * ik + j.jy * S * k;
        const partner = eyes[key === 'R' ? 'L' : 'R'];
        const inward = (key === 'R' && e.gx > 0) || (key === 'L' && e.gx < 0);
        const foreshort = inward ? clamp(partner.group.sx / Math.max(e.group.sx, 0.5), 0.55, 1.0) : 1.0;
        const gxPx = (e.gx < 0 ? e.gx * e.gxNeg : e.gx * e.gxPos) * foreshort * hl;
        const gyPx = e.gy * e.gyMax * hl;
        e.group.apply(px + gxPx, py + gyPx + (1 - Math.min(e.open, 1)) * 10 * S, out);
      };
      if (n.startsWith('瞳孔')) {
        p.alpha = () => 1 - Math.max(diffW['ハート'] || 0, diffW['しいたけ'] || 0, diffW['ぐるぐる'] || 0);
      }
      if (isHl) {
        const a0 = p.alpha || ONE;
        p.alpha = () => a0() * (e.ke ? (e.ke.apert <= 0.16 ? 0 : sstep(0.16, 0.32, e.ke.apert)) : (e.open <= 0.14 ? 0 : sstep(0.14, 0.30, e.open)));
      }
    } else if (n.startsWith('目コマ')) {
      const k = +n.charAt(3) - 1;
      p.deform = (x, y, out) => e.group.apply(x, y, out);
      p.alpha = k === 5 ? () => e.nw : () => e.fw[k] || 0;
    } else if (/^(閉じ目|笑い目)/.test(n)) {
      p.lashFree = true;
      const sm = n.startsWith('笑い目');
      p.deform = (x, y, out) => e.group.apply(e.lashX(x), y - Math.min(e.open, 0.3) * e.H * 0.5, out);
      p.alpha = () => e.cb * (e.hasSmile ? (sm ? e.smile : 1 - e.smile) : 1);
    } else if (n.startsWith('上まぶた肌')) {
      p.cell = Math.max(4, Math.round(7 * S));
      const lidTop = L.y + L.h * 0.12;
      p.deform = (x, y, out) => {
        const j = clamp(Math.round(x - e.xa), 0, e.n - 1);
        const uY = e.U[j];
        const dyMax = e.Ut[j] - uY;
        const w = sstep(lidTop, uY, y);
        e.group.apply(x, y + dyMax * w, out);
      };
      p.alpha = () => sstep(0.12, 0.34, e.close);
    } else if (n.startsWith('上まつ毛')) {
      p.lashFree = true;
      p.cell = Math.max(4, Math.round(7 * S));
      p.deform = (x, y, out) => e.group.apply(e.lashX(x), y + e.lineDy(x), out);
    } else if (n.startsWith('下まつ毛')) {
      p.cell = Math.max(4, Math.round(7 * S));
      p.deform = (x, y, out) => {
        const j = clamp(Math.round(x - e.xa), 0, e.n - 1);
        e.group.apply(x, y + (e.Lt[j] - e.L[j]), out);
      };
      p.alpha = () => sstep(0.05, 0.35, e.open);
    } else {
      if (/^(アイライン線|アイラインハイライト|まつげ|二重)/.test(n)) {
        if (!n.startsWith('二重')) p.lashFree = true;
        const follow = n.startsWith('二重') ? 0.62 : 1;
        p.deform = (x, y, out) => e.group.apply(e.lashX(x), y + e.lineDy(x) * follow, out);
      } else {
        p.deform = (x, y, out) => e.group.apply(x, y + e.lidDy(x, y), out);
      }
      if (n.startsWith('白目影')) p.sel2 = sel;
      if (n.startsWith('アイラインハイライト')) p.alpha = () => sstep(0.55, 0.9, e.open);
      if (/下まつげ|くま/.test(n)) p.alpha = () => sstep(0.3, 1, e.lowOpen) * (1 - e.smile * 0.6);
      if (/^まつげ2|^アイライン下/.test(n)) {
        const side = key === 'R' ? -1 : 1;
        p.alpha = () => 1 - sstep(0.25, 0.5, pose.sinY * side) * sstep(0.3, 0.8, e.close);
      }
      if (n.startsWith('白目')) {
        const a0 = p.alpha || ONE;
        p.alpha = () => a0() * (e.ke ? sstep(0.05, 0.16, e.ke.apert) : sstep(0.01, 0.08, e.open));
      }
      if (e.hasClosed) { const a1 = p.alpha || ONE; p.alpha = () => a1() * e.ob; }
    }
    return p;
  }

  function browPart(L, key) {
    const g = brows[key], side = key === 'R' ? 1 : -1;
    return {
      cell: Math.max(8, Math.round(14 * S)),
      deform: (x, y, out) => {
        const a = F.browAngle * side * 0.3, lx = x - g.ax, ly = y - g.ay;
        const ca = Math.cos(a), sa = Math.sin(a);
        const bend = F.browForm ? -F.browForm * 11 * S * (1 - Math.min(1, (lx / Math.max(1, 0.5 * L.w)) ** 2)) : 0;
        g.apply(g.ax + lx * ca - ly * sa, g.ay + lx * sa + ly * ca - F.browY * BROW_AMP + bend, out);
      },
    };
  }

  function skinPart(sel) {
    const Sh = sel === FACE ? SHADE : SKIN;
    return { cell: Math.max(12, Math.round(28 * S)), maxDiv: 32, sel1: sel || NONE, deform: (x, y, out) => { surfMap(Sh, x, y, out); headPose(out); } };
  }

  const { liveBangs, fringeShade } = bindings;
  function classify(L) {
    if (bindings.suppressed.has(L.name)) return null;
    const attachment = bindings.attachments.get(L.name);
    if (attachment) {
      const arm = limbs.bySide[attachment.side];
      return { cell: Math.max(14, Math.round(32*S)), maxDiv: 28,
        deform: (x,y,out) => attachment.dress ? lowerLimbDeform(x,y,out) : armDeform(arm,x,y,out) };
    }
    const n = L.name, path = L.path;
    if (PHYS_BY_LAYER[n]) return physPart(L, PHYS_BY_LAYER[n], makeFrame, pinFrame, pinGroup);
    if ((model.eyeAttach || []).includes(n)) return eyeFollowPart(FACE);
    if (model.rigidPins && model.rigidPins[n]) {
      const f = pinFrame(n);
      return { cell: Math.max(14, Math.round(32 * S)), maxDiv: 24, deform: (x, y, out) => f.apply(x, y, out) };
    }
    if (CLUMPS && CLUMPS[n]) return clumpPart(L, CLUMPS[n], getFrameState);
    if (path === '結び髪') {
      const grp = n === '下髪' ? 'tail' : n === 'アホ毛' ? 'ahoge' : null;
      return hairPart(L, grp, HAIR_SHELL[n] || SHELL.bun, L.y + (n === 'アホ毛' ? L.h : 0), n === 'アホ毛' ? -L.h : L.h);
    }
    if (path === '後ろ髪') {
      const rigid = n === '後頭部' || !!CLUMPS || (model.hairRigid || []).includes(n);
      const rootY = head.fy(560);
      return hairPart(L, rigid ? null : 'back', (CLUMPS && n === '後頭部' ? SHELL.clumpBack : HAIR_SHELL[n]) || SHELL.back2, rootY, Math.max(40 * S, L.y + L.h - rootY));
    }
    if (n === '首') {
      const y985 = head.fy(985), y1130 = head.fy(1130), y1060 = head.fy(1060), y1300 = head.fy(1300), y1045 = head.fy(1045);
      return {
        cell: Math.max(14, Math.round(40 * S)),
        maxDiv: 28,
        deform: (x0, y, out) => {
          const x = NECK_COMPLETE ? x0 : HX + (x0 - HX) * lerp(0.3, 1, sstep(y985, y1130, y));
          bodyT(x, y, out);
          const w = (1 - sstep(y1060, y1300, y)) * 0.55;
          if (w > 0) {
            const ca = pose.neckCr, sa = pose.neckSr;
            const rx = x - PIV[0], ry = y - PIV[1];
            tmpNeck[0] = PIV[0] + rx * ca - ry * sa + pose.ox;
            tmpNeck[1] = PIV[1] + rx * sa + ry * ca + pose.oy;
            out[0] = lerp(out[0], tmpNeck[0], w); out[1] = lerp(out[1], tmpNeck[1], w);
          }
          const hide = NECK_COMPLETE ? 0 : 1 - sstep(y985, y1045, y);
          if (hide > 0) {
            surfMap(SKIN, x, y, tmpNeck2); headPose(tmpNeck2);
            out[0] = lerp(out[0], tmpNeck2[0], hide); out[1] = lerp(out[1], tmpNeck2[1], hide);
          }
        },
      };
    }
    if (L.dressHem || path === '下装' || n === '下装') {
      return { cell: Math.max(18, Math.round(38 * S)), maxDiv: 28, deform: lowerLimbDeform };
    }
    if ((path === '上半身/腕' || typeof L.limbSide === 'number') && limbs.bySide[L.limbSide]) {
      const arm = limbs.bySide[L.limbSide];
      return { cell: Math.max(14, Math.round(32 * S)), maxDiv: 28, deform: (x, y, out) => armDeform(arm, x, y, out) };
    }
    if (path.startsWith('カーディガン') || path.startsWith('上半身') || path === '体') {
      if (/^リボン[12]/.test(n) || n === 'リボン1 影R' || n === 'リボン1 影L') {
        const s = SWAY.ribbon, root = head.fy(1500), len = 260 * S, isTail = /リボン2/.test(n);
        return {
          cell: Math.max(16, Math.round(40 * S)),
          maxDiv: 24,
          deform: (x, y, out) => {
            const t = clamp((y - root) / len, 0, 1);
            bodyT(x + (isTail ? len * s.phi * 0.5 * t * t * user.ribbon : 0), y, out);
          },
        };
      }
      if (L.bustTarget || n === '上衣' || n === '上衣2' || n === '上衣_後' || n === '外套前襟') {
        if (bust) {
          return { cell: Math.max(16, Math.round(32 * S)), maxDiv: 28, deform: topwearDeform };
        }
      }
      return { cell: Math.max(20, Math.round(52 * S)), maxDiv: 20, deform: bodyT };
    }
    if (path === '頭/耳') return { cell: Math.max(10, Math.round(24 * S)), deform: earDeform };
    if (path === '頭/顔/輪郭/前髪影') {
      const src = byName[n.replace('影', '')] || L, root = src.y, len = src.h;
      let s = SWAY[bangsGroup(n)];
      return {
        cell: Math.max(16, Math.round(40 * S)), sel1: FACE,
        deform: (x, y, out) => {
          s = swayByLayer[src.name] || s;
          const t = clamp((y - root) / Math.max(1, len), 0, 1);
          const sx = x + len * (s.phi * 0.7 * Math.pow(t, 1.6) + s.phi2 * 0.5 * t * t * t);
          surfMap(SHELL.bangs, sx, y, out); headPose(out);
        },
      };
    }
    if (path === '頭/顔/輪郭') {
      const isLine = n === '輪郭線';
      const p = skinPart(n === '輪郭ベース' || isLine ? NONE : FACE);
      p.cell = Math.max(10, Math.round((isLine ? 20 : 24) * S));
      const Sh = n === '頬' ? SHADE : SKIN;
      const isBase = n === '輪郭ベース' || isLine;
      p.deform = (x, y, out) => {
        let yy = y;
        if (isBase && mouthRig && mouthRig.open > 0.005 && y > mouthYc0) {
          // Rigid mandible hinge: strictly linear in (y - mouthYc0) and uniform across jaw width,
          // so straight/convex jawlines never bend into rubber S-waves when speaking.
          const jawDrop = mouthRig.open * Math.min(3.2 * S, mouthRig.maxH * 0.11);
          const span = Math.max(12 * S, CHIN_Y - mouthYc0);
          yy += jawDrop * ((y - mouthYc0) / span);
        }
        surfMap(Sh, x, yy, out);
        headPose(out);
      };
      return p;
    }
    if (path === '頭/顔/鼻') return { cell: Math.max(4, Math.round(6 * S)), deform: (x, y, out) => nose.apply(x, y, out) };
    if (n === 'ほくろ') return { cell: Math.max(10, Math.round(20 * S)), sel1: FACE, deform: (x, y, out) => eyes.L.group.apply(x, y, out) };
    if (n === '頬斜線') return { cell: Math.max(12, Math.round(24 * S)), sel1: FACE, deform: (x, y, out) => cheeks[x < HX ? 0 : 1].apply(x, y, out) };
    if (path === '頭/顔') return skinPart(NONE);
    if (path.startsWith('頭/顔/瞳R')) return eyePart(L, 'R');
    if (path.startsWith('頭/顔/瞳L')) return eyePart(L, 'L');
    if (path === '頭/顔/眉毛') return browPart(L, n.endsWith('R') ? 'R' : 'L');
    if (path.startsWith('頭/顔/口')) {
      const mOpenFn = () => clamp(F.mouthOpen, 0, 1);
      if (mouthRig) {
        const mr = mouthRig;
        if (n === '閉口') {
          return {
            cell: Math.max(3, Math.round(5 * S)),
            sel1: FACE,
            deform: (x, y, out) => {
              mouthGroup.apply(x, y, out);
            },
            alpha: () => 1 - sstep(0.025, 0.06, mOpenFn()),
          };
        }
        if (n === '口腔') {
          return {
            cell: Math.max(3, Math.round(5 * S)),
            sel1: FACE,
            deform: (x, y, out) => {
              const u = clamp((x - mr.xa) / mr.span, 0, 1);
              const u0 = mr.sample(mr.U0, u), l0 = mr.sample(mr.L0, u);
              const ut = mr.sample(mr.Ut, u), lt = mr.sample(mr.Lt, u);
              const h0 = Math.max(2, l0 - u0);
              // Tuck upper-teeth edge gently behind 上唇 at small openings so small speech frames show warm cavity instead of a stark white slit.
              const topTuck = (1 - sstep(0.18, 0.72, mr.open)) * Math.min(4.5 * S, h0 * 0.24);
              const utEff = ut - topTuck;
              let yy;
              if (y < u0) {
                yy = utEff + (y - u0) * 0.35;
              } else if (y > l0) {
                yy = lt + (y - l0) * 0.35;
              } else {
                const v = (y - u0) / h0;
                yy = lerp(utEff, lt, v);
              }
              yy = clamp(yy, utEff - 1.5 * S, lt + 1.5 * S);
              mouthGroup.apply(mr.mapX(x), yy, out);
            },
            alpha: () => sstep(0.025, 0.06, mOpenFn()),
          };
        }
        if (n === '下唇') {
          const yBot = L.y + L.h;
          return {
            cell: Math.max(3, Math.round(5 * S)),
            sel1: FACE,
            deform: (x, y, out) => {
              const u = clamp((x - mr.xa) / mr.span, 0, 1);
              const l0 = mr.sample(mr.L0, u), lt = mr.sample(mr.Lt, u);
              const dL = (lt - l0) * mr.cornerWeight(x);
              const w = 1 - sstep(l0, yBot, y);
              mouthGroup.apply(x, y + dL * w, out);
            },
            alpha: () => sstep(0.025, 0.06, mOpenFn()),
          };
        }
        if (n === '上唇') {
          const yTop = L.y;
          return {
            cell: Math.max(3, Math.round(5 * S)),
            sel1: FACE,
            deform: (x, y, out) => {
              const u = clamp((x - mr.xa) / mr.span, 0, 1);
              const u0 = mr.sample(mr.U0, u), ut = mr.sample(mr.Ut, u);
              const dU = (ut - u0) * mr.cornerWeight(x);
              const w = sstep(yTop, Math.max(yTop + 2, u0), y);
              mouthGroup.apply(x, y + dU * w, out);
            },
            alpha: () => sstep(0.025, 0.06, mOpenFn()),
          };
        }
      }
      if (n === '閉口') {
        return {
          cell: Math.max(4, Math.round(7 * S)),
          sel1: FACE,
          deform: (x, y, out) => mouthGroup.apply(x, y, out),
          alpha: () => 1 - sstep(0.03, 0.14, mOpenFn()),
        };
      }
      if (n === '口腔') {
        const openCx = L.x + L.w * 0.5;
        const dxAlign = Math.abs(openCx - mouthCx) > 10 * S ? (mouthCx - openCx) : 0;
        const openTopY = L.y + L.h * 0.22;
        const anchorY = mouthYc0 - L.h * 0.12;
        return {
          cell: Math.max(4, Math.round(7 * S)),
          sel1: FACE,
          deform: (x, y, out) => {
            const O = clamp(mOpenFn(), 0, 1);
            const sx = clamp(F.mouthWidth || 1, 0.62, 1.18);
            const sy = lerp(0.18, 0.98, O);
            mouthGroup.apply(openCx + dxAlign + (x - openCx) * sx, anchorY + (y - openTopY) * sy, out);
          },
          alpha: () => sstep(0.02, 0.14, mOpenFn()),
        };
      }
      if (n === '上唇' || n === '下唇') return null;
    }
    if (path === '頭/前髪') return hairPart(L, (model.hairRigid || []).includes(n) ? null : bangsGroup(n), CLUMPS ? SHELL.clumpFront : SHELL.bangs, L.y, L.h);
    if (path === '頭/ピン留め') {
      return model.pinAttach === 'skin'
        ? { cell: Math.max(12, Math.round(30 * S)), deform: (x, y, out) => { surfMap(SKIN, x, y, out); headPose(out); } }
        : { cell: Math.max(12, Math.round(28 * S)), deform: (x, y, out) => { surfMap(SHELL.clumpFront, x, y, out); headPose(out); } };
    }
    if (path === '頭/帽子') return hairPart(L, 'bangs', SHELL.hat, L.y, L.h, HAT_SWAY);
    if (path.startsWith('表情差分')) {
      const key = n.replace(/[RL]$/, '');
      let p;
      if (/ハート|しいたけ|ぐるぐる|闇/.test(n)) p = eyePart(L, L.x + L.w / 2 < HX ? 'R' : 'L');
      else if ((model.diffAttach || {})[key] === 'eye') p = eyeFollowPart(NONE);
      else p = skinPart(/汗|涙/.test(n) ? NONE : FACE);
      const a0 = p.alpha || ONE;
      p.alpha = key === '赤面' ? () => a0() * Math.max(diffW[key] || 0, F.cheek || 0) : () => a0() * (diffW[key] || 0);
      p.diff = key;
      return p;
    }
    return null;
  }

  const draws = [];
  const parts = [];
  function addPart(L) {
    const p = classify(L);
    if (!p) return null;
    p.L = L;
    p.mesh = gpu.gridMesh(L, p.cell, p.maxDiv || 0);
    p.tex = gpu.makeTexture(L.img);
    p.alpha = p.alpha || ONE;
    p.sel1 = p.sel1 || NONE;
    p.sel2 = p.sel2 || NONE;
    parts.push(p);
    return p;
  }

  const enableCornealGloss = model.cornealGloss === true || (model.cornealGloss !== false && !byName['ハイライト1R']);
  const glossMeshes = {
    R: [gpu.makeMesh(new Float32Array(8), new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), new Uint16Array([0, 1, 2, 1, 3, 2])),
        gpu.makeMesh(new Float32Array(8), new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), new Uint16Array([0, 1, 2, 1, 3, 2]))],
    L: [gpu.makeMesh(new Float32Array(8), new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), new Uint16Array([0, 1, 2, 1, 3, 2])),
        gpu.makeMesh(new Float32Array(8), new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), new Uint16Array([0, 1, 2, 1, 3, 2]))],
  };

  function drawCornealGloss(key, opacity) {
    if (!enableCornealGloss) return;
    const e = eyes[key];
    const ap = e.ke ? e.ke.apert : e.open;
    if (ap <= 0.16) return;
    const alpha = sstep(0.16, 0.34, ap) * (typeof model.cornealGlossAlpha === 'number' ? model.cornealGlossAlpha : 0.85);
    if (alpha <= 0.005) return;
    const rx = e.lrx * 0.16, ry = e.lry * 0.15;
    const j = e.jig;
    const gx = e.gx * 16 * S + j.jx * 1.35 * S;
    const gy = e.gy * 10 * S + j.jy * 1.35 * S + (1 - Math.min(e.open, 1)) * 6 * S;
    const spots = [
      { cx: e.cx - e.lrx * 0.28 + gx, cy: e.cy - e.lry * 0.26 + gy, rx, ry, a: alpha },
      { cx: e.cx + e.lrx * 0.24 + gx * 0.8, cy: e.cy + e.lry * 0.28 + gy * 0.8, rx: rx * 0.52, ry: ry * 0.48, a: alpha * 0.65 },
    ];
    const sel = key === 'R' ? EYE_R : EYE_L;
    const tmp = [0, 0];
    for (let si = 0; si < 2; si++) {
      const sp = spots[si], m = glossMeshes[key][si];
      const corners = [
        [sp.cx - sp.rx, sp.cy - sp.ry],
        [sp.cx + sp.rx, sp.cy - sp.ry],
        [sp.cx - sp.rx, sp.cy + sp.ry],
        [sp.cx + sp.rx, sp.cy + sp.ry],
      ];
      for (let ci = 0; ci < 4; ci++) {
        e.group.apply(corners[ci][0], corners[ci][1], tmp);
        m.pos[ci * 2] = tmp[0];
        m.pos[ci * 2 + 1] = tmp[1];
      }
      gpu.uploadPos(m);
      gpu.drawMesh(m, gpu.GLOSS_TEX, sp.a * opacity, { sel1: FACE, sel2: sel });
    }
  }

  {
    const diffs = LAYERS.filter((L) => L.path.startsWith('表情差分')).map(addPart).filter(Boolean);
    const irisDiff = (key) => diffs.filter((p) => p.sel2 !== NONE && (key === 'R' ? p.sel2 === EYE_R : p.sel2 === EYE_L));
    const faceDiff = diffs.filter((p) => p.sel2 === NONE);
    let diffDone = false;
    const browParts = [];
    const glossDone = {};
    for (const L of LAYERS) {
      if (L.path.startsWith('表情差分')) continue;
      if (L.path === '頭/前髪' && !diffDone) {
        diffDone = true;
        for (const p of faceDiff) draws.push({ p });
      }
      const p = addPart(L);
      if (!p) continue;
      draws.push({ p });
      if (L.name === '瞳ベースR' && enableCornealGloss && !glossDone.R) { glossDone.R = true; draws.push({ cornealGloss: 'R' }); }
      if (L.name === '瞳ベースL' && enableCornealGloss && !glossDone.L) { glossDone.L = true; draws.push({ cornealGloss: 'L' }); }
      if (L.name === 'ハイライト1R') for (const d of irisDiff('R')) draws.push({ p: d });
      if (L.name === 'ハイライト1L') for (const d of irisDiff('L')) draws.push({ p: d });
      if (L.path === '頭/顔/眉毛') browParts.push(p);
    }
    for (const p of browParts) {
      draws.push({ p, alpha: () => F.browShow * 0.92, tint: Array.isArray(model.browTint) ? model.browTint : null });
    }
  }

  if (!draws.length) throw new Error('K2D_NO_RENDERABLE_LAYERS');
  const pFace = parts.find((p) => p.L.name === '輪郭ベース');
  const casters = liveBangs ? parts.filter(p => bindings.casters.has(p.L.name)) : [];
  const pWhiteR = parts.find((p) => p.L.name === '白目R');
  const pWhiteL = parts.find((p) => p.L.name === '白目L');

  // Each gloss entry draws two spots. Reserve the face and eye masks, shadow and outline even when hidden.
  const glossExtras = draws.filter(d => d.cornealGloss).length;
  const masks = 3 + casters.length;
  gpu.reserveFrame(draws.length + glossExtras + masks + 2);

  const MV = model.view || {};
  const VIEW = {
    cx: +(q.get('cx') || MV.cx || HX),
    cy: +(q.get('cy') || MV.cy || (FACE_TOP + FACE_H * 0.85)),
    half: (MV.half || 1060 * S) / +(q.get('zoom') || MV.zoom || 1),
  };
  const VIEW0 = Object.assign({}, VIEW);

  let eyeRest = 1;
  const smileSide = { R: 1, L: 1 };
  const browSp = { x: null, v: 0 };
  let dragAccX = 0, dragAccY = 0;
  const actingEnabled = q.get('acting') !== '0';
  const dynOutlineEnabled = q.get('dynOutline') !== '0';
  const faceInk = Array.isArray(model.faceInk) && model.faceInk.length >= 3 ? model.faceInk : [0.24, 0.19, 0.18];
  const acting = createActingDirector({ enabled: actingEnabled, seed: 2026 });
  let extActingOn = false;

  function stepExpr(dt, immediate = false) {
    const E = EXPR[exprName] || {};
    const live = tune.exprLive;
    const kFade = immediate || dt <= 1e-5 ? 1 : 1 - Math.exp(-dt * 14);
    const activeDiffs = new Set(E.diffs || []);
    for (const p of parts) {
      if (!p.diff) continue;
      const tg = activeDiffs.has(p.diff) ? 1 : 0;
      diffW[p.diff] = (diffW[p.diff] || 0) + (tg - (diffW[p.diff] || 0)) * kFade;
    }
    const em = typeof E.eyeMul === 'number' ? E.eyeMul : 1;
    const emR = typeof E.eyeMulR === 'number' ? E.eyeMulR : 1;
    const emL = typeof E.eyeMulL === 'number' ? E.eyeMulL : 1;
    const mw = typeof E.mouthWidth === 'number' ? E.mouthWidth : 1;
    ex.eyeMul += (em - ex.eyeMul) * kFade;
    ex.eyeMulR += (emR - ex.eyeMulR) * kFade;
    ex.eyeMulL += (emL - ex.eyeMulL) * kFade;
    ex.mouthWidth += (mw - ex.mouthWidth) * kFade;

    const elapsed = (nowT - exprT0) / 1000;
    for (const k of EX_KEYS) {
      const tg = typeof E[k] === 'number' ? E[k] : 0;
      if (immediate || dt <= 1e-5 || live <= 0 || !EX_DYN[k]) {
        ex[k] += (tg - ex[k]) * kFade;
        exV[k] = 0;
      } else {
        const dyn = EX_DYN[k];
        if (elapsed < dyn.t) continue;
        const om = TAU * dyn.f;
        const damp = lerp(1, dyn.d, Math.min(live, 1));
        const nS = Math.max(1, Math.ceil(dt / 0.008)), hS = dt / nS;
        for (let i = 0; i < nS; i++) {
          exV[k] = (exV[k] || 0) + (om * om * (tg - ex[k]) - 2 * damp * om * (exV[k] || 0)) * hS;
          ex[k] += exV[k] * hS;
        }
      }
    }
  }

  function renderFrame(timeMs, dt, speaking, pointerActive, autoDrive) {
    frameT = timeMs;
    for (const p of PARAMS) F[p.key] = cur[p.key];
    F._actingBreath = undefined;
    if (actingEnabled && extActingOn) {
      const act = acting.step(dt, timeMs, {
        idle,
        pointerActive,
        breathGain: user.breath,
        speaking,
      });
      F._actingBreath = act.breath;
      F.yaw = clamp(F.yaw + act.yaw, -30, 30);
      F.pitch = clamp(F.pitch + act.pitch, -25, 25);
      F.roll = clamp(F.roll + act.roll, -45, 45);
      F.gazeX = clamp(F.gazeX + act.gazeX, -1, 1);
      F.gazeY = clamp(F.gazeY + act.gazeY, -1, 1);
      F.irisSize = clamp(F.irisSize + act.irisSize, -1, 1);
      F.eyeR *= act.eyeMul;
      F.eyeL *= act.eyeMul;
      F.eyeSmile = clamp(F.eyeSmile + act.eyeSmile, 0, 1);
      F.eyeTilt = clamp(F.eyeTilt + act.eyeTilt, -1, 1);
      F.browY = clamp(F.browY + act.browY, -1.2, 1.2);
      F.browAngle = clamp(F.browAngle + act.browAngle, -1.2, 1.2);
      F.cheek = clamp(F.cheek + act.cheek, 0, 1);
      F.mouthForm = clamp(F.mouthForm + act.mouthForm, -1.2, 1.2);
      F.mouthOpen = clamp(F.mouthOpen + act.mouthOpen, 0, 1);
    }
    const lookDown = 1 - 0.05 * clamp((-cur.pitch / 25) * tune.downMax / 31, 0, 1)
      - 0.07 * clamp(cur.gazeY, 0, 1)
      - 0.045 * Math.abs(clamp(cur.gazeX, -1, 1));
    F.eyeR *= ex.eyeMul * ex.eyeMulR * lookDown;
    F.eyeL *= ex.eyeMul * ex.eyeMulL * lookDown;
    eyeRest = ex.eyeMul * lookDown;
    F.eyeSmile = clamp(F.eyeSmile + ex.eyeSmile, 0, 1);

    const eo = (cur.eyeR + cur.eyeL) / 2;
    const eyeLinkT = -0.2 * clamp(1 - eo, 0, 1) + 1.6 * Math.max(eo - 1, 0);
    let eyeLink = eyeLinkT;
    const bb = tune.browBounce;
    if (bb > 0) {
      const tg = eyeLinkT * (1 + 0.5 * Math.min(bb, 1));
      if (browSp.x === null) { browSp.x = tg; browSp.v = 0; }
      if (dt > 1e-5) {
        const om = TAU * 4.6, d = bb <= 1 ? lerp(1, 0.42, bb) : lerp(0.42, 0.28, bb - 1);
        const nS = Math.max(1, Math.ceil(dt / 0.008)), hS = dt / nS;
        for (let i = 0; i < nS; i++) {
          browSp.v += (om * om * (tg - browSp.x) - 2 * d * om * browSp.v) * hS;
          browSp.x += browSp.v * hS;
        }
      }
      eyeLink = browSp.x;
    } else {
      browSp.x = null;
    }
    const browLink = tune.link * (0.22 * Math.max(-F.gazeY, 0) - 0.1 * Math.max(F.gazeY, 0) + eyeLink);
    F.browY = clamp(F.browY + ex.browY + browLink, -1.2, 1.2);
    F.browAngle = clamp(F.browAngle + ex.browAngle, -1.2, 1.2);
    F.browShow = clamp(F.browShow + ex.browShow, 0, 1);
    F.eyeTilt = clamp(F.eyeTilt + ex.eyeTilt, -1, 1);
    F.eyeJito = clamp(F.eyeJito + ex.eyeJito, 0, 1);
    F.eyeShut = clamp(F.eyeShut + ex.eyeShut, 0, 1);
    F.irisSize = clamp(F.irisSize + ex.irisSize, -1, 1);
    F.cheek = clamp(F.cheek + ex.cheek, 0, 1);
    F.browForm = clamp(F.browForm + ex.browForm, -1.2, 1.2);
    F.mouthOpen = speaking ? cur.mouthOpen : clamp(F.mouthOpen + ex.mouthOpen, 0, 1);
    F.mouthForm = clamp(F.mouthForm + ex.mouthForm, -1.2, 1.2);
    F.mouthWidth = F.mouthWidth * ex.mouthWidth;

    updateHeadPose(F.yaw, F.pitch, F.roll, idle, timeMs, dt, F, user.body, user.breath, user.cloth);
    if (autoDrive) {
      limbDrive.breathRaw = (F._actingBreath ?? 0) * 0.5 * user.breath + 0.5;
      limbDrive.mouthOpen = F.mouthOpen;
      limbDrive.outYaw = F.yaw;
      limbDrive.headTilt = F.roll * 0.5;
      limbDrive.bodyZ = F.roll * 0.35;
    }
    phys.step(dt, { eyes, eyeRest, idle, exprName, dragAccX, dragAccY });
    stepLimbs(dt, timeMs);
    stepBust(dt);
    dragAccX *= Math.exp(-dt * 18);
    dragAccY *= Math.exp(-dt * 18);


    eyes.R.lift = eyes.L.lift = tune.link * (0.03 * clamp(F.mouthForm, 0, 1) + 0.022 * clamp(F.mouthOpen, 0, 1));
    eyes.R.update(F.eyeR, F.eyeSmile * smileSide.R, F.gazeX, F.gazeY);
    eyes.L.update(F.eyeL, F.eyeSmile * smileSide.L, F.gazeX, F.gazeY);
    brows.R.update(); brows.L.update(); nose.update(); pinGroup.update(); cheeks[0].update(); cheeks[1].update();
    mouthGroup.update();
    if (mouthRig) mouthRig.update();

    paint();
  }

  function paint() {
    const aspect = Math.max(1, canvas.width) / Math.max(1, canvas.height);
    const view4 = [VIEW.cx, VIEW.cy, 1 / (VIEW.half * aspect), 1 / VIEW.half];
    gpu.beginFrame(view4);

    const o = [0, 0];
    for (const p of parts) {
      if (p !== pFace && p !== pWhiteR && p !== pWhiteL) {
        if ((p.L.hidden && !p.diff) || (p.diff && p.alpha() <= 0.003)) continue;
      }
      const m = p.mesh;
      if (p.deformMesh) {
        p.deformMesh(m);
      } else {
        const r = m.rest, d = m.pos;
        for (let k = 0; k < m.n; k++) {
          p.deform(r[k * 2], r[k * 2 + 1], o);
          d[k * 2] = o[0];
          d[k * 2 + 1] = o[1];
        }
      }
      const crop = bindings.crops.get(p.L.name);
      if (crop) {
        const edge = p.L.y + p.L.h;
        for (let j=1; j<m.pos.length; j+=2) {
          const v = m.rest[j];
          m.pos[j] += sstep(edge-crop.band, edge, v) * (crop.bottom + (v-edge) - m.pos[j]);
        }
      }
      gpu.uploadPos(m);
    }

    gpu.beginMaskPass();
    if (pFace) gpu.drawMask(0, pFace.mesh, pFace.tex, 1);
    if (pWhiteR) gpu.drawMask(1, pWhiteR.mesh, pWhiteR.tex, pWhiteR.alpha());
    if (pWhiteL) gpu.drawMask(2, pWhiteL.mesh, pWhiteL.tex, pWhiteL.alpha());
    const cast=liveBangs && showHair && pFace && !pFace.L.hidden && fringeShade.strength>0;
    if(cast) for(const p of casters) {
      if(!p.L.hidden) gpu.drawMask(3,p.mesh,p.tex,p.alpha()*(p.L.opacity??1));
    }
    gpu.endMaskPass();

    for (const d of draws) {
      if (d.cornealGloss) {
        const iris = byName['瞳ベース' + d.cornealGloss];
        if (iris && !iris.hidden) drawCornealGloss(d.cornealGloss, iris.opacity);
        continue;
      }
      const p = d.p, L = p.L;
      if (!showHair && /^(結び髪|後ろ髪|頭\/前髪|頭\/帽子|頭\/ピン留め|頭\/顔\/輪郭\/前髪影)/.test(L.path)) continue;
      if (L.hidden && !p.diff) continue;
      const a = (d.alpha ? d.alpha() : p.alpha()) * (L.opacity ?? 1);
      if (a <= 0.003) continue;
      gpu.drawMesh(p.mesh, p.tex, a, {
        multiply: L.blend === 'multiply',
        sel1: p.lashFree && tune.lash > 0 ? NONE : p.sel1,
        sel2: p.sel2,
        excludeFace: L.path === '頭/耳飾',
        tint: d.tint || null,
      });
      if(cast && p===pFace) {
        const dx=view4[2]*.5,dy=view4[3]*.5;
        const r=fringeShade.softness;
        gpu.drawMesh(p.mesh,p.tex,a*fringeShade.strength*.01,{
          fringeShadow:true, tint:[.60,.335,.47],
          sel1:[1.6*dx,6.0*dy,r*dx,r*dy]
        });
      }
      if (dynOutlineEnabled && L.name === '輪郭ベース') {
        const ptEye = [0, 0], ptChin = [0, 0];
        surfMap(SKIN, HX, head.PY, ptEye); headPose(ptEye);
        surfMap(SKIN, HX, CHIN_Y, ptChin); headPose(ptChin);
        const toScrY = (wy) => 0.5 - (-(wy - view4[1]) * view4[3]) * 0.5;
        const scrEyeY = toScrY(ptEye[1]);
        const scrChinY = toScrY(ptChin[1]);
        const jawStart = clamp(scrEyeY + 0.08 * (scrChinY - scrEyeY), 0, 1);
        const jawEnd = clamp(scrEyeY + 0.36 * (scrChinY - scrEyeY), jawStart + 0.01, 1);
        const yawRatio = clamp(Math.abs(pose.sinY) / 0.24, 0, 1);
        const outAlpha = 0.14 + 0.56 * yawRatio;
        const strokePx = Math.max(1.2, 1.55 * (canvas.height / 1080));
        const fPos = p.mesh.pos;
        let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
        for (let i = 0; i < fPos.length; i += 2) {
          const fx = fPos[i], fy = fPos[i + 1];
          if (fx < minX) minX = fx;
          if (fx > maxX) maxX = fx;
          if (fy < minY) minY = fy;
          if (fy > maxY) maxY = fy;
        }
        const padX = (strokePx * 4) / Math.max(2, canvas.width) * 2;
        const padY = (strokePx * 4) / Math.max(2, canvas.height) * 2;
        const x0 = clamp((minX - view4[0]) * view4[2] - padX, -1, 1);
        const x1 = clamp((maxX - view4[0]) * view4[2] + padX, -1, 1);
        const y0 = clamp((minY - view4[1]) * view4[3] - padY, -1, 1);
        const y1 = clamp((maxY - view4[1]) * view4[3] + padY, -1, 1);
        if (x1 > x0 && y1 > y0) {
          gpu.drawFaceOutline(faceInk, outAlpha, strokePx, jawStart, jawEnd, [x0, y0, x1, y1]);
        }
      }
    }

    gpu.endFrame();
  }

  function faceAnchor(y) {
    const point = [0, 0];
    surfMap(SKIN, HX, y, point);
    headPose(point);
    return { x: point[0], y: point[1] };
  }
  function faceGeometry() {
    return { eye: faceAnchor(head.PY), chin: faceAnchor(CHIN_Y), radius: R0 };
  }

  function triggerActing(zone, side = 1) {
    acting.triggerReaction(zone, nowT, side);
    if (zone === 'pat') phys.injectImpulse(0, -140, 190);
    else if (zone === 'cheek') phys.injectImpulse(-side * 160, -60, 90);
    else if (zone === 'shoulder') phys.injectImpulse(side * 220, -180, 260);
  }
  function applyDragDelta(dxPx, dyPx, dtSec = 1 / 60) {
    const scale = 12 / Math.max(dtSec, 0.008);
    dragAccX = clamp(dxPx * scale, -16000, 16000);
    dragAccY = clamp(dyPx * scale, -12000, 12000);
    phys.injectImpulse(dxPx * 18, dyPx * 14, 0);
  }

  function stepExternal(dt, timeMs, ext) {
    nowT = timeMs;
    extActingOn = ext.acting;
    idle = ext.idle;
    if (ext.limbDrive) Object.assign(limbDrive, ext.limbDrive);
    else limbDrive.active = false;
    for (const pr of PARAMS) {
      if (typeof ext[pr.key] === 'number') cur[pr.key] = clamp(ext[pr.key], pr.min, pr.max);
    }
    stepExpr(dt, true);
    renderFrame(timeMs, dt, ext.speaking, ext.pointerActive, ext.autoDrive);
  }
  function reset() {
    nowT = 0;
    frameT = 0;
    exprName = '通常';
    exprT0 = -1e9;
    ex.eyeMul = 1; ex.mouthWidth = 1; ex.eyeMulR = 1; ex.eyeMulL = 1;
    for (const k of EX_KEYS) { ex[k] = 0; exV[k] = 0; exFrom[k] = 0; }
    for (const k in diffW) diffW[k] = 0;
    for (const p of PARAMS) target[p.key] = cur[p.key] = F[p.key] = P_OF[p.key].def;
    eyeRest = 1;
    browSp.x = null; browSp.v = 0;
    dragAccX = 0; dragAccY = 0;
    prevYawForLimbs = 0;
    Object.assign(limbDrive, {
      active: false, breathRaw: 0.5, dragNormX: 0, velYaw: 0,
      bodyX: 0, bodyZ: 0, headTilt: 0, mouthOpen: 0,
      handLX: 0, handLY: 0, handRX: 0, handRY: 0,
      isJelly: false, jellySqVel: 0, jellyBend: 0,
      tapW: 0, patW: 0, tapSide: 1, outYaw: 0,
    });
    for (const a of limbs.arms) {
      a.theta1 = a.omega1 = a.prevOmega1 = 0;
      a.theta2 = a.omega2 = a.liftY = 0;
      a.c1 = 1; a.s1 = 0; a.c2 = 1; a.s2 = 0;
      a.lastWristDx = a.lastWristDy = 0;
    }
    limbs.legs.theta = limbs.legs.omega = limbs.legs.spread = limbs.legs.weightY = 0;
    limbs.legs.c = 1; limbs.legs.s = 0;
    if (bust) {
      bust.rx = bust.ry = bust.rvx = bust.rvy = 0;
      bust.lx = bust.ly = bust.lvx = bust.lvy = 0;
      bust.prevBounceY = bust.prevSway = bust.prevBreath = 0;
    }
    head.reset();
    phys.reset(eyes);
    acting.reset();
    extActingOn = false;
  }
  return { VIEW, VIEW0, faceGeometry, paint, stepExternal, reset, phys, tune, user, fringeShade, applyDragDelta, triggerActing };
}
