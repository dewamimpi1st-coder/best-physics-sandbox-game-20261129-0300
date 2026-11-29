// Momentum Sandbox — a tiny 2D physics playground, written for the make.fun
// "Make the best physics sandbox game" bounty. Drop balls, boxes and planks,
// stack them, knock the golden stars off their perches. All art is drawn on
// canvas; no network, no downloaded assets, no images at runtime.
// A small physics engine (circles + oriented boxes, SAT, sequential impulses)
// lives below, written from scratch for this game.

'use strict';

const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const W = 1280;
const H = 720;
const GROUND_Y = 660;
const MAX_BODIES = 150;
const FIXED_DT = 1 / 120;
const SOLVER_ITERATIONS = 10;

/** Deterministic pseudo-random from a seed (stable preset layouts). */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- state

const state = {
  tool: 'ball',
  gravity: 980,
  timeScale: 1,
  paused: false,
  score: 0,
  best: 0,
  combo: 1,
  comboEndsAt: 0,
  lastImpactAt: 0,
  starsCollected: 0,
  starsTotal: 0,
  winBonusPaid: false,
  bodies: [],
  constraints: [],
  particles: [],
  trails: new Map(),
  nextId: 1,
  time: 0,
  fps: 60,
  mouse: { x: 0, y: 0, down: false, px: 0, py: 0 },
  grabbed: null,
  banner: '',
  bannerUntil: 0,
};

// ---------------------------------------------------------------- bodies

function makeBody(kind, opts) {
  const b = {
    id: state.nextId++,
    kind: kind, // 'circle' | 'box'
    role: opts.role || kind, // 'ball' | 'bouncy' | 'box' | 'plank' | 'star' | 'wall'
    x: opts.x, y: opts.y,
    vx: opts.vx || 0, vy: opts.vy || 0,
    angle: opts.angle || 0, va: opts.va || 0,
    static: !!opts.static,
    rest: opts.rest !== undefined ? opts.rest : 0.25,
    fric: opts.fric !== undefined ? opts.fric : 0.45,
    color: opts.color || '#e4572e',
    r: opts.r || 0,
    w: opts.w || 0, h: opts.h || 0,
    homeX: opts.x, homeY: opts.y,
    collected: false,
    bornAt: state.time,
  };
  if (b.static) { b.invMass = 0; b.invI = 0; }
  else if (kind === 'circle') {
    const m = Math.PI * b.r * b.r * 0.0012;
    b.invMass = 1 / m;
    b.invI = 1 / (0.5 * m * b.r * b.r);
  } else {
    const m = b.w * b.h * 0.0012;
    b.invMass = 1 / m;
    b.invI = 1 / (m * (b.w * b.w + b.h * b.h) / 12);
  }
  return b;
}

const PALETTE = ['#e4572e', '#17a398', '#f2a541', '#5b7fff', '#c65df0', '#e85d75', '#3fa34d'];

function addBody(b) {
  state.bodies.push(b);
  if (state.bodies.filter((x) => !x.static).length > MAX_BODIES) {
    const i = state.bodies.findIndex((x) => !x.static && x.role !== 'star');
    if (i >= 0) state.bodies.splice(i, 1);
  }
  if (b.role === 'star') state.starsTotal++;
  return b;
}

function removeBody(b) {
  const i = state.bodies.indexOf(b);
  if (i >= 0) state.bodies.splice(i, 1);
  if (b.role === 'star' && !b.collected) state.starsTotal--;
  state.constraints = state.constraints.filter((c) => c.body !== b);
  state.trails.delete(b.id);
}

function boxCorners(b) {
  const c = Math.cos(b.angle), s = Math.sin(b.angle);
  const hw = b.w / 2, hh = b.h / 2;
  return [
    { x: b.x + (-hw * c - -hh * s), y: b.y + (-hw * s + -hh * c) },
    { x: b.x + (hw * c - -hh * s), y: b.y + (hw * s + -hh * c) },
    { x: b.x + (hw * c - hh * s), y: b.y + (hw * s + hh * c) },
    { x: b.x + (-hw * c - hh * s), y: b.y + (-hw * s + hh * c) },
  ];
}

function pointInBox(p, b) {
  const c = Math.cos(-b.angle), s = Math.sin(-b.angle);
  const dx = p.x - b.x, dy = p.y - b.y;
  const lx = dx * c - dy * s, ly = dx * s + dy * c;
  return Math.abs(lx) <= b.w / 2 && Math.abs(ly) <= b.h / 2;
}

function bodyAt(x, y) {
  for (let i = state.bodies.length - 1; i >= 0; i--) {
    const b = state.bodies[i];
    if (b.static && b.role === 'wall') continue;
    if (b.kind === 'circle') {
      const dx = x - b.x, dy = y - b.y;
      if (dx * dx + dy * dy <= b.r * b.r) return b;
    } else if (pointInBox({ x: x, y: y }, b)) {
      return b;
    }
  }
  return null;
}

// ---------------------------------------------------------------- physics

function cross2(ax, ay, bx, by) { return ax * by - ay * bx; }

function applyImpulse(b, jx, jy, px, py) {
  if (b.static) return;
  b.vx += jx * b.invMass;
  b.vy += jy * b.invMass;
  const rx = px - b.x, ry = py - b.y;
  b.va += cross2(rx, ry, jx, jy) * b.invI;
}

function solveContact(a, b, px, py, nx, ny, pen, scoreIt) {
  const rx1 = px - a.x, ry1 = py - a.y;
  const rx2 = px - b.x, ry2 = py - b.y;
  const vax = a.vx - a.va * ry1, vay = a.vy + a.va * rx1;
  const vbx = b.vx - b.va * ry2, vby = b.vy + b.va * rx2;
  const rvx = vbx - vax, rvy = vby - vay;
  const vn = rvx * nx + rvy * ny;
  const e = vn < -60 ? Math.min(a.rest, b.rest) : 0;
  const rn1 = cross2(rx1, ry1, nx, ny);
  const rn2 = cross2(rx2, ry2, nx, ny);
  const kn = a.invMass + b.invMass + a.invI * rn1 * rn1 + b.invI * rn2 * rn2;
  if (kn === 0) return;
  let jn = -(vn * (1 + e)) / kn;
  if (jn < 0) jn = 0;
  const jx = jn * nx, jy = jn * ny;
  applyImpulse(a, -jx, -jy, px, py);
  applyImpulse(b, jx, jy, px, py);
  // Friction, clamped by the normal impulse.
  const tx = -ny, ty = nx;
  const vax2 = a.vx - a.va * ry1, vay2 = a.vy + a.va * rx1;
  const vbx2 = b.vx - b.va * ry2, vby2 = b.vy + b.va * rx2;
  const vt = (vbx2 - vax2) * tx + (vby2 - vay2) * ty;
  const mu = Math.sqrt(a.fric * b.fric);
  let jt = -vt / kn;
  const maxF = mu * jn;
  if (jt > maxF) jt = maxF;
  if (jt < -maxF) jt = -maxF;
  applyImpulse(a, -jt * tx, -jt * ty, px, py);
  applyImpulse(b, jt * tx, jt * ty, px, py);
  // Score the hit: hard impacts feed the chaos combo. Only the first
  // solver pass scores — later passes re-solve the same contact.
  if (scoreIt && vn < -180) onImpact(-vn, px, py);
}

function positionalCorrection(a, b, nx, ny, pen) {
  const total = a.invMass + b.invMass;
  if (total === 0) return;
  const slop = 0.5;
  const corr = Math.max(pen - slop, 0) * 0.4 / total;
  a.x -= nx * corr * a.invMass;
  a.y -= ny * corr * a.invMass;
  b.x += nx * corr * b.invMass;
  b.y += ny * corr * b.invMass;
}

function circleCircle(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const d2 = dx * dx + dy * dy;
  const r = a.r + b.r;
  if (d2 >= r * r || d2 === 0) return null;
  const d = Math.sqrt(d2);
  return { nx: dx / d, ny: dy / d, pen: r - d, px: a.x + (dx / d) * a.r, py: a.y + (dy / d) * a.r };
}

function circleBox(c, b) {
  const cos = Math.cos(-b.angle), sin = Math.sin(-b.angle);
  const dx = c.x - b.x, dy = c.y - b.y;
  const lx = dx * cos - dy * sin, ly = dx * sin + dy * cos;
  const hw = b.w / 2, hh = b.h / 2;
  const qx = Math.max(-hw, Math.min(hw, lx));
  const qy = Math.max(-hh, Math.min(hh, ly));
  let nx, ny, pen, px, py;
  if (qx === lx && qy === ly) {
    // Centre inside the box: push out along the least-penetration face.
    const dxl = hw - Math.abs(lx), dyl = hh - Math.abs(ly);
    if (dxl < dyl) { nx = lx >= 0 ? 1 : -1; ny = 0; pen = dxl + c.r; }
    else { nx = 0; ny = ly >= 0 ? 1 : -1; pen = dyl + c.r; }
    const c2 = Math.cos(b.angle), s2 = Math.sin(b.angle);
    const wx = nx * c2 - ny * s2, wy = nx * s2 + ny * c2;
    return { nx: wx, ny: wy, pen: pen, px: c.x, py: c.y };
  }
  const ddx = lx - qx, ddy = ly - qy;
  const d = Math.sqrt(ddx * ddx + ddy * ddy);
  if (d >= c.r) return null;
  const c2 = Math.cos(b.angle), s2 = Math.sin(b.angle);
  nx = (ddx / d) * c2 - (ddy / d) * s2;
  ny = (ddx / d) * s2 + (ddy / d) * c2;
  px = b.x + (qx * c2 - qy * s2);
  py = b.y + (qx * s2 + qy * c2);
  return { nx: nx, ny: ny, pen: c.r - d, px: px, py: py };
}

function boxBox(a, b) {
  const axes = [];
  for (const body of [a, b]) {
    const c = Math.cos(body.angle), s = Math.sin(body.angle);
    axes.push({ x: c, y: s });
    axes.push({ x: -s, y: c });
  }
  const ca = boxCorners(a), cb = boxCorners(b);
  let best = null;
  for (const ax of axes) {
    let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
    for (const p of ca) { const d = p.x * ax.x + p.y * ax.y; minA = Math.min(minA, d); maxA = Math.max(maxA, d); }
    for (const p of cb) { const d = p.x * ax.x + p.y * ax.y; minB = Math.min(minB, d); maxB = Math.max(maxB, d); }
    const overlap = Math.min(maxA, maxB) - Math.max(minA, minB);
    if (overlap <= 0) return null;
    if (best === null || overlap < best.pen) best = { pen: overlap, ax: ax };
  }
  let nx = best.ax.x, ny = best.ax.y;
  if ((b.x - a.x) * nx + (b.y - a.y) * ny < 0) { nx = -nx; ny = -ny; }
  // Contact points: vertices of each box inside the other (deepest two).
  const pts = [];
  for (const p of ca) if (pointInBox(p, b)) pts.push(p);
  for (const p of cb) if (pointInBox(p, a)) pts.push(p);
  if (pts.length === 0) pts.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  pts.sort((p, q) => (p.x * nx + p.y * ny) - (q.x * nx + q.y * ny));
  return { nx: nx, ny: ny, pen: best.pen, pts: pts.slice(0, 2) };
}

function collide(a, b) {
  if (a.static && b.static) return null;
  if (a.kind === 'circle' && b.kind === 'circle') {
    const c = circleCircle(a, b);
    return c ? [{ px: c.px, py: c.py, nx: c.nx, ny: c.ny, pen: c.pen }] : null;
  }
  if (a.kind === 'circle' && b.kind === 'box') {
    const c = circleBox(a, b);
    return c ? [{ px: c.px, py: c.py, nx: -c.nx, ny: -c.ny, pen: c.pen }] : null;
  }
  if (a.kind === 'box' && b.kind === 'circle') {
    const c = circleBox(b, a);
    return c ? [{ px: c.px, py: c.py, nx: c.nx, ny: c.ny, pen: c.pen }] : null;
  }
  const c = boxBox(a, b);
  if (!c) return null;
  return c.pts.map((p) => ({ px: p.x, py: p.y, nx: c.nx, ny: c.ny, pen: c.pen }));
}

function stepPhysics(dt) {
  const g = state.gravity;
  for (const b of state.bodies) {
    if (b.static) continue;
    b.vy += g * dt;
    // Gentle air drag, plus a settle damp so stacks come to rest.
    b.vx *= 0.999; b.vy *= 0.999; b.va *= 0.995;
    const sp2 = b.vx * b.vx + b.vy * b.vy;
    if (sp2 < 16) { b.vx *= 0.92; b.vy *= 0.92; }
    if (Math.abs(b.va) < 0.02) b.va *= 0.9;
    b.x += b.vx * dt;
    b.y += b.vy * dt;
    b.angle += b.va * dt;
  }
  // Pendulum / rope constraints (a wrecking ball on a rod).
  for (let it = 0; it < 5; it++) {
    for (const c of state.constraints) {
      const b = c.body;
      const cos = Math.cos(b.angle), sin = Math.sin(b.angle);
      const wx = b.x + c.lx * cos - c.ly * sin;
      const wy = b.y + c.lx * sin + c.ly * cos;
      let dx = wx - c.ax, dy = wy - c.ay;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d === 0) continue;
      const diff = (d - c.len) / d;
      b.x -= dx * diff;
      b.y -= dy * diff;
      // Kill the radial velocity so the ball swings instead of stretching.
      const nx = dx / d, ny = dy / d;
      const rvx = b.vx - b.va * (wy - b.y), rvy = b.vy + b.va * (wx - b.x);
      const vn = rvx * nx + rvy * ny;
      b.vx -= vn * nx;
      b.vy -= vn * ny;
    }
  }
  // Narrow phase + impulse iterations.
  const contacts = [];
  const list = state.bodies;
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      // Cheap broad phase: bounding circles.
      const dx = b.x - a.x, dy = b.y - a.y;
      const ra = a.kind === 'circle' ? a.r : Math.hypot(a.w, a.h) / 2;
      const rb = b.kind === 'circle' ? b.r : Math.hypot(b.w, b.h) / 2;
      if (dx * dx + dy * dy > (ra + rb) * (ra + rb)) continue;
      const found = collide(a, b);
      if (found) for (const c of found) contacts.push({ a: a, b: b, px: c.px, py: c.py, nx: c.nx, ny: c.ny, pen: c.pen });
    }
  }
  for (let it = 0; it < SOLVER_ITERATIONS; it++) {
    for (const c of contacts) solveContact(c.a, c.b, c.px, c.py, c.nx, c.ny, c.pen, it === 0);
  }
  for (const c of contacts) positionalCorrection(c.a, c.b, c.nx, c.ny, c.pen);
}

// ---------------------------------------------------------------- scoring

function onImpact(speed, x, y) {
  const now = state.time;
  if (now - state.lastImpactAt < 0.6) {
    state.combo = Math.min(8, state.combo + 1);
  } else if (now > state.comboEndsAt) {
    state.combo = 1;
  }
  state.lastImpactAt = now;
  state.comboEndsAt = now + 1.2;
  const pts = Math.round(speed / 12) * state.combo;
  state.score += pts;
  if (state.score > state.best) state.best = state.score;
  spawnParticles(x, y, Math.min(10, 3 + Math.floor(speed / 120)), '#ffd166');
}

function checkStars() {
  for (const b of state.bodies) {
    if (b.role !== 'star' || b.collected || b.static) continue;
    const moved = Math.hypot(b.x - b.homeX, b.y - b.homeY);
    if (moved > 140 || b.y > GROUND_Y - 24) {
      b.collected = true;
      state.starsCollected++;
      state.score += 500 * state.combo;
      if (state.score > state.best) state.best = state.score;
      spawnParticles(b.x, b.y, 22, '#ffd166');
      showBanner('Star down! +500  —  ' + state.starsCollected + ' / ' + state.starsTotal + ' stars');
      if (state.starsTotal > 0 && state.starsCollected >= state.starsTotal && !state.winBonusPaid) {
        state.winBonusPaid = true;
        state.score += 1000;
        if (state.score > state.best) state.best = state.score;
        showBanner('SANDBOX CLEARED! Every star is down. +1000 bonus!', 5000);
        spawnParticles(W / 2, 300, 60, '#ffd166');
      }
    }
  }
}

function spawnParticles(x, y, n, color) {
  for (let i = 0; i < n; i++) {
    if (state.particles.length > 240) return;
    const a = Math.random() * Math.PI * 2;
    const sp = 60 + Math.random() * 260;
    state.particles.push({
      x: x, y: y,
      vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 80,
      life: 0.5 + Math.random() * 0.5, age: 0,
      size: 2 + Math.random() * 4, color: color,
    });
  }
}

function showBanner(text, ms) {
  state.banner = text;
  state.bannerUntil = state.time + (ms || 2600) / 1000;
  document.getElementById('banner').textContent = text;
}

// ---------------------------------------------------------------- scenes & presets

function addGround() {
  addBody(makeBody('box', { role: 'wall', x: W / 2, y: GROUND_Y + 30, w: W + 80, h: 60, static: true, color: '#5d4037', fric: 0.8 }));
  addBody(makeBody('box', { role: 'wall', x: -30, y: H / 2, w: 60, h: H * 2, static: true, color: '#5d4037' }));
  addBody(makeBody('box', { role: 'wall', x: W + 30, y: H / 2, w: 60, h: H * 2, static: true, color: '#5d4037' }));
}

function addStarPerch(x, y) {
  addBody(makeBody('box', { role: 'wall', x: x, y: y + 26, w: 70, h: 12, static: true, color: '#8d6e63', fric: 0.6 }));
  const star = makeBody('circle', { role: 'star', x: x, y: y, r: 20, rest: 0.35, fric: 0.3, color: '#ffd166' });
  addBody(star);
  return star;
}

function starterScene() {
  state.bodies = [];
  state.constraints = [];
  state.particles = [];
  state.trails = new Map();
  state.starsCollected = 0;
  state.starsTotal = 0;
  state.winBonusPaid = false;
  state.score = 0;
  state.combo = 1;
  addGround();
  const rng = mulberry32(20261129);
  // A little tower of boxes, left.
  for (let i = 0; i < 3; i++) {
    addBody(makeBody('box', { role: 'box', x: 300, y: GROUND_Y - 25 - i * 52, w: 52, h: 52, color: '#b08954', fric: 0.6 }));
  }
  addBody(makeBody('box', { role: 'plank', x: 300, y: GROUND_Y - 25 - 3 * 52 - 8, w: 170, h: 16, angle: 0.06, color: '#a9713f', fric: 0.6 }));
  // A pyramid of balls, right.
  const cols = ['#e4572e', '#17a398', '#f2a541', '#5b7fff'];
  for (let row = 0; row < 3; row++) {
    for (let i = 0; i < 3 - row; i++) {
      addBody(makeBody('circle', {
        role: 'ball', x: 950 + (i - (2 - row) / 2) * 46 + row * 4, y: GROUND_Y - 20 - row * 42,
        r: 21, color: cols[(row * 3 + i) % cols.length], rest: 0.35,
      }));
    }
  }
  // A plank leaning on a ball, middle.
  addBody(makeBody('circle', { role: 'ball', x: 620, y: GROUND_Y - 22, r: 22, color: '#c65df0', rest: 0.4 }));
  addBody(makeBody('box', { role: 'plank', x: 640, y: GROUND_Y - 90, w: 220, h: 14, angle: -0.28, color: '#a9713f', fric: 0.6 }));
  // A few loose balls with a little jitter, so the first frame is alive.
  for (let i = 0; i < 3; i++) {
    addBody(makeBody('circle', {
      role: 'ball', x: 120 + i * 60 + rng() * 10, y: 120 + i * 40,
      r: 18 + rng() * 8, color: PALETTE[i % PALETTE.length], rest: 0.45,
    }));
  }
  // Five golden stars on perches across the scene.
  addStarPerch(180, 470);
  addStarPerch(480, 380);
  addStarPerch(760, 430);
  addStarPerch(1060, 380);
  addStarPerch(1220, 500);
}

function clearScene(keepStars) {
  state.bodies = state.bodies.filter((b) => b.static && b.role === 'wall');
  state.constraints = [];
  state.particles = [];
  state.trails = new Map();
  state.starsCollected = 0;
  state.starsTotal = 0;
  state.winBonusPaid = false;
  if (state.bodies.length === 0) addGround();
  if (!keepStars) { state.score = 0; state.combo = 1; }
}

function runPreset(name) {
  const rng = mulberry32(1000 + name.length * 77 + state.nextId);
  if (name === 'tower') {
    const x = 560 + rng() * 160;
    for (let i = 0; i < 6; i++) {
      addBody(makeBody('box', { role: 'box', x: x + (rng() - 0.5) * 6, y: GROUND_Y - 26 - i * 54, w: 54, h: 54, color: i % 2 ? '#b08954' : '#8d6e63', fric: 0.6 }));
    }
    addBody(makeBody('circle', { role: 'ball', x: x, y: GROUND_Y - 26 - 6 * 54 - 30, r: 24, color: '#e4572e', rest: 0.4 }));
    showBanner('Tower built — knock it down!');
  } else if (name === 'pyramid') {
    const bx = 640;
    for (let row = 0; row < 4; row++) {
      for (let i = 0; i < 4 - row; i++) {
        addBody(makeBody('circle', {
          role: 'ball', x: bx + (i - (3 - row) / 2) * 46, y: GROUND_Y - 21 - row * 42,
          r: 21, color: PALETTE[(row + i) % PALETTE.length], rest: 0.35,
        }));
      }
    }
    showBanner('Pyramid stacked — one good shove will do it.');
  } else if (name === 'domino') {
    for (let i = 0; i < 9; i++) {
      addBody(makeBody('box', { role: 'plank', x: 260 + i * 78, y: GROUND_Y - 42, w: 14, h: 84, color: i % 2 ? '#5b7fff' : '#e85d75', fric: 0.5 }));
    }
    const ball = makeBody('circle', { role: 'ball', x: 170, y: GROUND_Y - 24, r: 24, color: '#e4572e', rest: 0.3 });
    ball.vx = 420;
    addBody(ball);
    showBanner('Domino run! The ball is already rolling…');
  } else if (name === 'wrecking') {
    const x = 880;
    for (let i = 0; i < 4; i++) {
      addBody(makeBody('box', { role: 'box', x: x, y: GROUND_Y - 26 - i * 54, w: 54, h: 54, color: '#b08954', fric: 0.6 }));
    }
    const ball = makeBody('circle', { role: 'ball', x: 560, y: 300, r: 34, color: '#3a2e2e', rest: 0.25 });
    ball.vx = 0;
    addBody(ball);
    state.constraints.push({ ax: 560, ay: 60, body: ball, lx: 0, ly: 0, len: 240 });
    showBanner('Wrecking ball! Grab it, pull it back, let go.');
  } else if (name === 'rain') {
    for (let i = 0; i < 20; i++) {
      addBody(makeBody('circle', {
        role: i % 4 === 0 ? 'bouncy' : 'ball',
        x: 120 + rng() * (W - 240), y: 40 + rng() * 120,
        r: 14 + rng() * 16,
        color: PALETTE[i % PALETTE.length],
        rest: i % 4 === 0 ? 0.92 : 0.4,
      }));
    }
    showBanner('Ball rain! Watch the chaos score climb.');
  }
}

// ---------------------------------------------------------------- spawning & tools

function spawnAt(tool, x, y) {
  const px = Math.max(30, Math.min(W - 30, x));
  const py = Math.max(30, Math.min(GROUND_Y - 30, y));
  if (tool === 'ball') {
    addBody(makeBody('circle', { role: 'ball', x: px, y: py, r: 20, color: PALETTE[state.nextId % PALETTE.length], rest: 0.4 }));
  } else if (tool === 'bouncy') {
    addBody(makeBody('circle', { role: 'bouncy', x: px, y: py, r: 18, color: '#ff5d8f', rest: 0.92, fric: 0.2 }));
  } else if (tool === 'box') {
    addBody(makeBody('box', { role: 'box', x: px, y: py, w: 52, h: 52, color: '#b08954', fric: 0.6 }));
  } else if (tool === 'plank') {
    addBody(makeBody('box', { role: 'plank', x: px, y: py, w: 170, h: 16, color: '#a9713f', fric: 0.6 }));
  } else if (tool === 'star') {
    addStarPerch(px, py);
    showBanner('Star placed — knock it off its perch for +500!');
  } else if (tool === 'wall') {
    addBody(makeBody('box', { role: 'wall', x: px, y: py, w: 64, h: 64, static: true, color: '#8d6e63', fric: 0.7 }));
  }
}

function setTool(tool) {
  state.tool = tool;
  state.grabbed = null;
  document.querySelectorAll('#tools .tool').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });
  canvas.style.cursor = tool === 'grab' ? 'grab' : tool === 'erase' ? 'not-allowed' : 'crosshair';
}

// ---------------------------------------------------------------- input

function canvasPos(e) {
  const rect = canvas.getBoundingClientRect();
  const cx = (e.clientX - rect.left) * (W / rect.width);
  const cy = (e.clientY - rect.top) * (H / rect.height);
  return { x: cx, y: cy };
}

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  const p = canvasPos(e);
  state.mouse.down = true;
  state.mouse.x = p.x; state.mouse.y = p.y;
  state.mouse.px = p.x; state.mouse.py = p.y;
  if (state.tool === 'grab') {
    const b = bodyAt(p.x, p.y);
    if (b && !b.static) state.grabbed = b;
  } else if (state.tool === 'erase') {
    const b = bodyAt(p.x, p.y);
    if (b && !b.static) removeBody(b);
  } else {
    spawnAt(state.tool, p.x, p.y);
  }
});

canvas.addEventListener('pointermove', (e) => {
  const p = canvasPos(e);
  state.mouse.px = state.mouse.x; state.mouse.py = state.mouse.y;
  state.mouse.x = p.x; state.mouse.y = p.y;
  if (state.mouse.down && state.tool === 'erase') {
    const b = bodyAt(p.x, p.y);
    if (b && !b.static) removeBody(b);
  }
});

canvas.addEventListener('pointerup', () => {
  if (state.grabbed) {
    // Throw: keep the hand's velocity.
    const b = state.grabbed;
    b.vx = (state.mouse.x - state.mouse.px) * 22;
    b.vy = (state.mouse.y - state.mouse.py) * 22;
    state.grabbed = null;
  }
  state.mouse.down = false;
});

document.querySelectorAll('#tools .tool').forEach((btn) => {
  btn.addEventListener('click', () => setTool(btn.dataset.tool));
});
document.querySelectorAll('#presets button').forEach((btn) => {
  btn.addEventListener('click', () => runPreset(btn.dataset.preset));
});

document.getElementById('gravity').addEventListener('input', (e) => {
  state.gravity = Number(e.target.value);
  document.getElementById('gravityVal').textContent = String(state.gravity);
});
document.getElementById('timescale').addEventListener('input', (e) => {
  state.timeScale = Number(e.target.value) / 100;
  document.getElementById('timescaleVal').textContent = state.timeScale.toFixed(2) + '×';
});

function togglePause() {
  state.paused = !state.paused;
  document.getElementById('pauseBtn').innerHTML = state.paused ? '&#9654; Resume' : '&#10074;&#10074; Pause';
}
document.getElementById('pauseBtn').addEventListener('click', togglePause);
document.getElementById('resetBtn').addEventListener('click', () => {
  starterScene();
  showBanner('Fresh scene — five stars are waiting.');
});
document.getElementById('clearBtn').addEventListener('click', () => {
  clearScene(false);
  showBanner('Sandbox cleared — build something new.');
});

window.addEventListener('keydown', (e) => {
  const tools = ['ball', 'bouncy', 'box', 'plank', 'star', 'wall', 'grab', 'erase'];
  if (e.key >= '1' && e.key <= '8') setTool(tools[Number(e.key) - 1]);
  else if (e.key === ' ') { e.preventDefault(); togglePause(); }
  else if (e.key === 'r' || e.key === 'R') { starterScene(); showBanner('Fresh scene — five stars are waiting.'); }
  else if (e.key === 'c' || e.key === 'C') { clearScene(false); showBanner('Sandbox cleared — build something new.'); }
});

// ---------------------------------------------------------------- rendering

const clouds = [
  { x: 120, y: 90, s: 1.0, v: 6 },
  { x: 480, y: 60, s: 0.7, v: 9 },
  { x: 820, y: 120, s: 1.2, v: 5 },
  { x: 1120, y: 70, s: 0.8, v: 8 },
];

function drawSky() {
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#6fb1e8');
  g.addColorStop(0.55, '#a8d0f0');
  g.addColorStop(0.85, '#f7e8c8');
  g.addColorStop(1, '#f7e8c8');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  // Sun.
  ctx.fillStyle = '#ffd94d';
  ctx.beginPath(); ctx.arc(1120, 90, 44, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = 'rgba(255, 217, 77, 0.25)';
  ctx.beginPath(); ctx.arc(1120, 90, 66, 0, Math.PI * 2); ctx.fill();
  // Clouds.
  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
  for (const c of clouds) {
    ctx.beginPath();
    ctx.arc(c.x, c.y, 26 * c.s, 0, Math.PI * 2);
    ctx.arc(c.x + 30 * c.s, c.y + 6 * c.s, 20 * c.s, 0, Math.PI * 2);
    ctx.arc(c.x - 30 * c.s, c.y + 8 * c.s, 18 * c.s, 0, Math.PI * 2);
    ctx.fill();
  }
  // Distant hills.
  ctx.fillStyle = '#7fae7a';
  ctx.beginPath();
  ctx.moveTo(0, GROUND_Y);
  for (let x = 0; x <= W; x += 40) {
    ctx.lineTo(x, GROUND_Y - 60 - 40 * Math.sin(x * 0.006 + 1.2) - 18 * Math.sin(x * 0.017));
  }
  ctx.lineTo(W, GROUND_Y);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#6a9a68';
  ctx.beginPath();
  ctx.moveTo(0, GROUND_Y);
  for (let x = 0; x <= W; x += 40) {
    ctx.lineTo(x, GROUND_Y - 26 - 22 * Math.sin(x * 0.009 + 4.0));
  }
  ctx.lineTo(W, GROUND_Y);
  ctx.closePath();
  ctx.fill();
  // Ground.
  ctx.fillStyle = '#7a5230';
  ctx.fillRect(0, GROUND_Y, W, H - GROUND_Y);
  ctx.fillStyle = '#5da24a';
  ctx.fillRect(0, GROUND_Y, W, 12);
  ctx.fillStyle = '#4c8a3e';
  for (let x = 8; x < W; x += 26) {
    ctx.fillRect(x, GROUND_Y - 4, 3, 8);
  }
}

function drawStarPath(x, y, r, rot) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rr = i % 2 === 0 ? r : r * 0.45;
    const a = rot + (i * Math.PI) / 5 - Math.PI / 2;
    const px = x + Math.cos(a) * rr, py = y + Math.sin(a) * rr;
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function drawBody(b) {
  ctx.save();
  ctx.translate(b.x, b.y);
  // Soft shadow on the ground.
  if (!b.static) {
    const hgt = Math.max(0, GROUND_Y - b.y);
    const alpha = Math.max(0, 0.22 - hgt * 0.00035);
    if (alpha > 0.01) {
      ctx.fillStyle = 'rgba(0, 0, 0, ' + alpha.toFixed(3) + ')';
      ctx.beginPath();
      ctx.ellipse(0, GROUND_Y - b.y + (b.kind === 'circle' ? b.r * 0.4 : b.h * 0.3), (b.kind === 'circle' ? b.r : b.w / 2) * 0.9, 7, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.rotate(b.angle);
  if (b.kind === 'circle') {
    if (b.role === 'star') {
      ctx.fillStyle = '#ffd166';
      drawStarPath(0, 0, b.r + 6, 0);
      ctx.fill();
      ctx.strokeStyle = '#b8860b';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#fff3c4';
      drawStarPath(0, -2, b.r * 0.45, 0);
      ctx.fill();
    } else {
      const g = ctx.createRadialGradient(-b.r * 0.35, -b.r * 0.35, b.r * 0.1, 0, 0, b.r);
      g.addColorStop(0, '#ffffff');
      g.addColorStop(0.25, b.color);
      g.addColorStop(1, shade(b.color, -40));
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(0, 0, b.r, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.25)';
      ctx.lineWidth = 2;
      ctx.stroke();
      if (b.role === 'bouncy') {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
        ctx.beginPath(); ctx.arc(0, 0, b.r * 0.45, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#ff5d8f';
        ctx.beginPath(); ctx.arc(0, 0, b.r * 0.22, 0, Math.PI * 2); ctx.fill();
      }
    }
  } else {
    ctx.fillStyle = b.color;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.3)';
    ctx.lineWidth = 2;
    roundRect(-b.w / 2, -b.h / 2, b.w, b.h, Math.min(6, b.h / 2));
    ctx.fill();
    ctx.stroke();
    if (b.role === 'box' || b.role === 'plank') {
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.18)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(-b.w / 2 + 5, 0); ctx.lineTo(b.w / 2 - 5, 0);
      ctx.stroke();
    }
    if (b.role === 'wall' && !b.static) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
      ctx.fillRect(-b.w / 2 + 4, -b.h / 2 + 4, b.w - 8, 6);
    }
  }
  ctx.restore();
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.max(0, Math.min(255, (n >> 16) + amt));
  const g = Math.max(0, Math.min(255, ((n >> 8) & 0xff) + amt));
  const b = Math.max(0, Math.min(255, (n & 0xff) + amt));
  return 'rgb(' + r + ',' + g + ',' + b + ')';
}

function render() {
  drawSky();
  // Wrecking-ball rod.
  ctx.strokeStyle = '#3a2e2e';
  ctx.lineWidth = 4;
  for (const c of state.constraints) {
    ctx.beginPath();
    ctx.moveTo(c.ax, c.ay);
    ctx.lineTo(c.body.x, c.body.y);
    ctx.stroke();
    ctx.fillStyle = '#3a2e2e';
    ctx.beginPath(); ctx.arc(c.ax, c.ay, 7, 0, Math.PI * 2); ctx.fill();
  }
  // Motion trails for fast balls.
  for (const b of state.bodies) {
    if (b.kind !== 'circle' || b.static) continue;
    const sp = Math.hypot(b.vx, b.vy);
    if (sp > 420) {
      if (!state.trails.has(b.id)) state.trails.set(b.id, []);
      const t = state.trails.get(b.id);
      t.push({ x: b.x, y: b.y, a: 0.35 });
      if (t.length > 10) t.shift();
      for (const p of t) {
        ctx.fillStyle = b.color;
        ctx.globalAlpha = p.a * 0.5;
        ctx.beginPath(); ctx.arc(p.x, p.y, b.r * 0.55, 0, Math.PI * 2); ctx.fill();
        p.a *= 0.82;
      }
      ctx.globalAlpha = 1;
    }
  }
  for (const b of state.bodies) {
    if (b.role === 'wall' && b.static && (b.x < 0 || b.x > W)) continue; // side walls are invisible
    if (b.static && b.y > GROUND_Y) continue; // the floor is drawn as ground
    drawBody(b);
  }
  // Grab line.
  if (state.grabbed) {
    ctx.strokeStyle = 'rgba(255, 209, 102, 0.9)';
    ctx.lineWidth = 3;
    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.moveTo(state.mouse.x, state.mouse.y);
    ctx.lineTo(state.grabbed.x, state.grabbed.y);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  // Particles.
  for (const p of state.particles) {
    ctx.globalAlpha = Math.max(0, 1 - p.age / p.life);
    ctx.fillStyle = p.color;
    ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalAlpha = 1;
  // Spawn ghost: where the next body will land.
  if (state.mouse.down === false && state.tool !== 'grab' && state.tool !== 'erase') {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 5]);
    ctx.beginPath(); ctx.arc(state.mouse.x, state.mouse.y, 20, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
  }
  if (state.paused) {
    ctx.fillStyle = 'rgba(16, 28, 46, 0.55)';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#ffd166';
    ctx.font = 'bold 64px "Segoe UI", Verdana, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('PAUSED', W / 2, H / 2);
    ctx.font = '22px "Segoe UI", Verdana, sans-serif';
    ctx.fillStyle = '#eaf2ff';
    ctx.fillText('Press Space to resume', W / 2, H / 2 + 44);
  }
}

// ---------------------------------------------------------------- HUD & loop

let hudLast = 0;
function updateHud() {
  document.getElementById('score').textContent = String(state.score);
  document.getElementById('best').textContent = String(state.best);
  document.getElementById('combo').textContent = '×' + state.combo;
  document.getElementById('stars').textContent = '★ ' + state.starsCollected + ' / ' + state.starsTotal;
  document.getElementById('bodies').textContent = String(state.bodies.filter((b) => !b.static).length);
  document.getElementById('fps').textContent = String(Math.round(state.fps));
  if (state.banner && state.time > state.bannerUntil) {
    state.banner = '';
    document.getElementById('banner').textContent = '';
  }
}

let lastT = performance.now();
let acc = 0;
let frames = 0;
let fpsT = lastT;

function frame(now) {
  requestAnimationFrame(frame);
  let dt = (now - lastT) / 1000;
  lastT = now;
  if (dt > 0.1) dt = 0.1;
  frames++;
  if (now - fpsT >= 500) {
    state.fps = (frames * 1000) / (now - fpsT);
    frames = 0;
    fpsT = now;
  }
  if (!state.paused) {
    state.time += dt;
    // Grabbed body follows the hand.
    if (state.grabbed) {
      const b = state.grabbed;
      const tx = state.mouse.x, ty = state.mouse.y;
      b.vx = (tx - b.x) * 14;
      b.vy = (ty - b.y) * 14;
      b.va *= 0.8;
    }
    acc += dt * state.timeScale;
    let guard = 0;
    while (acc >= FIXED_DT && guard < 40) {
      stepPhysics(FIXED_DT);
      acc -= FIXED_DT;
      guard++;
    }
    if (guard >= 40) acc = 0;
    // Clouds drift; particles age.
    for (const c of clouds) {
      c.x += c.v * dt;
      if (c.x - 60 > W) c.x = -60;
    }
    for (const p of state.particles) {
      p.age += dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 500 * dt;
    }
    state.particles = state.particles.filter((p) => p.age < p.life);
    checkStars();
  }
  render();
  if (now - hudLast > 150) {
    hudLast = now;
    updateHud();
  }
}

// ---------------------------------------------------------------- boot

starterScene();
showBanner('Welcome! Click the sand to spawn — knock all 5 stars down.');
requestAnimationFrame(frame);

// Hooks for automated play-testing (screenshots, control checks).
window.__sandbox = {
  state: state,
  spawnAt: spawnAt,
  preset: runPreset,
  reset: starterScene,
  setTool: setTool,
  pause: function (p) { if (p !== state.paused) togglePause(); },
};
