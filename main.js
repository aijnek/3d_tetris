import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

// ============================================================ constants
// 3D well: W x D footprint, H tall. y=0 is the floor, gravity pulls y down.

const W = 5, D = 5, H = 10;
const GARBAGE = 8;

const COLORS = [
  null,
  0x00f0ff, // 1 I cyan
  0x2d6cff, // 2 J blue
  0xff9500, // 3 L orange
  0xffe600, // 4 O yellow
  0x00ff9d, // 5 S green
  0xd000ff, // 6 T magenta
  0xff2d55, // 7 Z red
  0x676f7a, // 8 garbage gray
];
const COLOR_HEX = COLORS.map(c => c === null ? null : '#' + c.toString(16).padStart(6, '0'));

// flat tetrominoes (footprint matrices); they fall into the well and can be
// rotated around all three axes
const PIECES = {
  I: { c: 1, m: [[1, 1, 1, 1]] },
  J: { c: 2, m: [[1, 0, 0], [1, 1, 1]] },
  L: { c: 3, m: [[0, 0, 1], [1, 1, 1]] },
  O: { c: 4, m: [[1, 1], [1, 1]] },
  S: { c: 5, m: [[0, 1, 1], [1, 1, 0]] },
  T: { c: 6, m: [[0, 1, 0], [1, 1, 1]] },
  Z: { c: 7, m: [[1, 1, 0], [0, 1, 1]] },
};
const TYPES = Object.keys(PIECES);

function footprintCells(type) {
  const m = PIECES[type].m, cells = [];
  for (let z = 0; z < m.length; z++)
    for (let x = 0; x < m[z].length; x++)
      if (m[z][x]) cells.push([x, 0, z]);
  return cells;
}

// rotation ops on cell offsets (90 degrees around each axis)
const ROTS = {
  q: ([x, y, z]) => [z, y, -x],   // yaw
  e: ([x, y, z]) => [-z, y, x],
  w: ([x, y, z]) => [x, z, -y],   // pitch
  s: ([x, y, z]) => [x, -z, y],
  a: ([x, y, z]) => [y, -x, z],   // roll
  d: ([x, y, z]) => [-y, x, z],
};
const ROT_OPS = Object.keys(ROTS);

function bbox(cells) {
  let mx = 99, my = 99, mz = 99, Mx = -99, My = -99, Mz = -99;
  for (const [x, y, z] of cells) {
    mx = Math.min(mx, x); my = Math.min(my, y); mz = Math.min(mz, z);
    Mx = Math.max(Mx, x); My = Math.max(My, y); Mz = Math.max(Mz, z);
  }
  return { mx, my, mz, Mx, My, Mz, w: Mx - mx + 1, h: My - my + 1, d: Mz - mz + 1 };
}

function normalize(cells) {
  const b = bbox(cells);
  return cells.map(([x, y, z]) => [x - b.mx, y - b.my, z - b.mz]);
}

function rotated(cells, op) {
  return normalize(cells.map(ROTS[op]));
}

function signature(cells) {
  return cells.map(c => c.join(',')).sort().join(';');
}

const KICKS = [
  [0, 0, 0],
  [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1],
  [0, 1, 0],
  [-2, 0, 0], [2, 0, 0], [0, 0, -2], [0, 0, 2],
  [0, 2, 0],
];

// one "op" is a single key press (move/rotate); delays emulate human APM in 3D
const AI_LEVELS = {
  easy:   { name: 'ROOKIE',   moveDelay: 800, err: 0.50, useHold: false },
  normal: { name: 'AGENT',    moveDelay: 500, err: 0.20, useHold: false },
  hard:   { name: 'ELITE',    moveDelay: 300, err: 0.06, useHold: true },
  master: { name: 'OVERMIND', moveDelay: 150, err: 0.00, useHold: true },
};

// ============================================================ sound

const SFX = {
  ctx: null, muted: false,
  init() { if (!this.ctx) try { this.ctx = new AudioContext(); } catch (e) {} },
  blip(freq, dur = 0.06, type = 'square', gain = 0.04, slide = 0) {
    if (!this.ctx || this.muted) return;
    const t = this.ctx.currentTime;
    const o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.type = type; o.frequency.setValueAtTime(freq, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(30, freq + slide), t + dur);
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(this.ctx.destination);
    o.start(t); o.stop(t + dur + 0.02);
  },
  move()    { this.blip(220, 0.04, 'triangle', 0.03); },
  rotate()  { this.blip(340, 0.05, 'triangle', 0.035); },
  drop()    { this.blip(140, 0.09, 'sawtooth', 0.05, -80); },
  hold()    { this.blip(500, 0.06, 'sine', 0.035); },
  clear(n)  {
    for (let i = 0; i < n * 2 + 2; i++)
      setTimeout(() => this.blip(440 + i * 140, 0.09, 'square', 0.04), i * 55);
  },
  garbage() { this.blip(80, 0.18, 'sawtooth', 0.06, -30); },
  win()     { [523, 659, 784, 1047].forEach((f, i) => setTimeout(() => this.blip(f, 0.16, 'square', 0.05), i * 120)); },
  lose()    { [392, 330, 262, 196].forEach((f, i) => setTimeout(() => this.blip(f, 0.2, 'sawtooth', 0.05), i * 150)); },
};

// ============================================================ game core

class Bag {
  constructor() { this.items = []; }
  next() {
    if (this.items.length === 0) {
      this.items = TYPES.slice();
      for (let i = this.items.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [this.items[i], this.items[j]] = [this.items[j], this.items[i]];
      }
    }
    return this.items.pop();
  }
}

class Game {
  constructor(label) {
    this.label = label;
    // grid[y][z][x], y=0 bottom
    this.grid = Array.from({ length: H }, () =>
      Array.from({ length: D }, () => Array(W).fill(0)));
    this.bag = new Bag();
    this.queue = [];
    while (this.queue.length < 5) this.queue.push(this.bag.next());
    this.hold = null;
    this.canHold = true;
    this.score = 0; this.planes = 0; this.combo = -1;
    this.lastWasBig = false;
    this.pending = 0;
    this.alive = true;
    this.softDrop = false;
    this.dropAcc = 0;
    this.lockTimer = 0; this.lockResets = 0;
    this.pieceId = 0;
    this.opponent = null;
    this.onClear = null;
    this.onLockCb = null;
    this.piece = null;
    this.spawn();
  }

  get level() { return 1 + Math.floor(this.planes / 3); }
  gravity() { return Math.max(150, 1100 - (this.level - 1) * 100); }

  spawn() {
    const type = this.queue.shift();
    this.queue.push(this.bag.next());
    const cells = footprintCells(type);
    const b = bbox(cells);
    const p = {
      type, cells, color: PIECES[type].c,
      x: Math.floor((W - b.w) / 2),
      y: H - b.h,
      z: Math.floor((D - b.d) / 2),
    };
    if (this.collides(p.cells, p.x, p.y, p.z)) { this.alive = false; return; }
    this.piece = p;
    this.pieceId++;
    this.dropAcc = 0; this.lockTimer = 0; this.lockResets = 0;
  }

  collides(cells, px, py, pz) {
    for (const [cx, cy, cz] of cells) {
      const x = px + cx, y = py + cy, z = pz + cz;
      if (x < 0 || x >= W || z < 0 || z >= D || y < 0) return true;
      if (y < H && this.grid[y][z][x]) return true;
    }
    return false;
  }

  resting() {
    const p = this.piece;
    return this.collides(p.cells, p.x, p.y - 1, p.z);
  }

  resetLock() {
    if (this.resting() && this.lockResets < 20) { this.lockTimer = 0; this.lockResets++; }
  }

  tryMove(dx, dy, dz) {
    if (!this.alive) return false;
    const p = this.piece;
    if (this.collides(p.cells, p.x + dx, p.y + dy, p.z + dz)) return false;
    p.x += dx; p.y += dy; p.z += dz;
    if (dx !== 0 || dz !== 0) this.resetLock();
    return true;
  }

  tryRotate(op) {
    if (!this.alive) return false;
    const p = this.piece;
    const oldB = bbox(p.cells);
    const cells = rotated(p.cells, op);
    const newB = bbox(cells);
    // keep the visual center roughly in place
    const adjX = Math.round((oldB.w - newB.w) / 2);
    const adjY = Math.round((oldB.h - newB.h) / 2);
    const adjZ = Math.round((oldB.d - newB.d) / 2);
    for (const [kx, ky, kz] of KICKS) {
      const nx = p.x + adjX + kx, ny = p.y + adjY + ky, nz = p.z + adjZ + kz;
      if (!this.collides(cells, nx, ny, nz)) {
        p.cells = cells; p.x = nx; p.y = ny; p.z = nz;
        this.resetLock();
        return true;
      }
    }
    return false;
  }

  dropDist() {
    const p = this.piece;
    let d = 0;
    while (!this.collides(p.cells, p.x, p.y - d - 1, p.z)) d++;
    return d;
  }

  hardDrop() {
    if (!this.alive) return;
    const d = this.dropDist();
    this.piece.y -= d;
    this.score += d * 2;
    this.lock();
  }

  holdPiece() {
    if (!this.alive || !this.canHold) return false;
    const cur = this.piece.type;
    if (this.hold) this.queue.unshift(this.hold);
    this.hold = cur;
    this.canHold = false;
    this.spawn();
    return true;
  }

  step(dt) {
    if (!this.alive) return;
    if (this.resting()) {
      this.lockTimer += dt;
      if (this.lockTimer > 500) this.lock();
      return;
    }
    this.lockTimer = 0;
    this.dropAcc += dt;
    const interval = this.softDrop ? Math.min(45, this.gravity()) : this.gravity();
    while (this.dropAcc > interval) {
      this.dropAcc -= interval;
      if (!this.tryMove(0, -1, 0)) break;
      if (this.softDrop) this.score += 1;
    }
  }

  lock() {
    const p = this.piece;
    for (const [cx, cy, cz] of p.cells) {
      const y = p.y + cy;
      if (y >= H) { this.alive = false; return; } // locked above the rim
      this.grid[y][p.z + cz][p.x + cx] = p.color;
    }
    // full horizontal planes clear
    const full = [];
    for (let y = 0; y < H; y++) {
      let ok = true;
      outer: for (let z = 0; z < D; z++) for (let x = 0; x < W; x++)
        if (!this.grid[y][z][x]) { ok = false; break outer; }
      if (ok) full.push(y);
    }
    if (full.length) {
      for (let i = full.length - 1; i >= 0; i--) {
        this.grid.splice(full[i], 1);
        this.grid.push(Array.from({ length: D }, () => Array(W).fill(0)));
      }
      const n = full.length;
      this.planes += n;
      this.combo++;
      this.score += [500, 1500, 3000, 5000][Math.min(n, 4) - 1] * this.level;
      let atk = [1, 2, 4, 6][Math.min(n, 4) - 1];
      if (n >= 2 && this.lastWasBig) atk += 1;
      if (this.combo >= 2) atk += 1;
      this.lastWasBig = n >= 2;
      const cancel = Math.min(this.pending, atk);
      this.pending -= cancel; atk -= cancel;
      if (atk > 0 && this.opponent && this.opponent.alive) this.opponent.pending += atk;
      if (this.onClear) this.onClear(full);
    } else {
      this.combo = -1;
      if (this.pending > 0) {
        this.addGarbage(this.pending);
        this.pending = 0;
      }
    }
    this.canHold = true;
    if (this.onLockCb) this.onLockCb(full.length);
    if (this.alive) this.spawn();
  }

  addGarbage(n) {
    n = Math.min(n, H - 1);
    // same hole pattern for the whole attack so it stays clearable
    const holes = new Set();
    while (holes.size < 8) holes.add(Math.floor(Math.random() * W * D));
    for (let i = 0; i < n; i++) {
      const top = this.grid.pop(); // remove topmost layer
      for (let z = 0; z < D; z++) for (let x = 0; x < W; x++)
        if (top[z][x]) { this.alive = false; return; } // pushed over the rim
      const layer = Array.from({ length: D }, (_, z) =>
        Array.from({ length: W }, (_, x) => holes.has(z * W + x) ? 0 : GARBAGE));
      this.grid.unshift(layer);
    }
    const p = this.piece;
    if (p) { let g = 0; while (this.collides(p.cells, p.x, p.y, p.z) && g++ < H) p.y++; }
  }
}

// ============================================================ AI

class AI {
  constructor(game, cfg) {
    this.game = game;
    this.cfg = cfg;
    this.rotOps = [];
    this.target = null;
    this.timer = cfg.moveDelay;
    this.plannedFor = -1;
    this.stuck = 0;
  }

  tick(dt) {
    const g = this.game;
    if (!g.alive || !g.piece) return;
    if (g.pieceId !== this.plannedFor) this.plan();
    this.timer -= dt;
    if (this.timer > 0) return;
    this.timer = this.cfg.moveDelay * (0.75 + Math.random() * 0.5);

    if (this.holdNow) { this.holdNow = false; g.holdPiece(); return; }
    if (!this.target) { g.hardDrop(); return; }

    if (this.rotOps.length) {
      const op = this.rotOps[0];
      if (g.tryRotate(op)) { this.rotOps.shift(); this.stuck = 0; }
      else if (++this.stuck > 3) this.rotOps = [];
      else g.tryMove(g.piece.x < W / 2 ? 1 : -1, 0, 0);
      return;
    }
    const p = g.piece;
    if (p.x !== this.target.x) {
      if (!g.tryMove(Math.sign(this.target.x - p.x), 0, 0) && ++this.stuck > 3) g.hardDrop();
      return;
    }
    if (p.z !== this.target.z) {
      if (!g.tryMove(0, 0, Math.sign(this.target.z - p.z)) && ++this.stuck > 3) g.hardDrop();
      return;
    }
    g.hardDrop();
  }

  plan() {
    const g = this.game;
    this.plannedFor = g.pieceId;
    this.rotOps = [];
    this.target = null;
    this.holdNow = false;
    this.stuck = 0;

    const current = this.bestFor(g.piece.cells);
    if (this.cfg.useHold && g.canHold) {
      const altType = g.hold ? g.hold : g.queue[0];
      if (altType && altType !== g.piece.type) {
        const alt = this.bestFor(footprintCells(altType));
        if (alt && (!current || alt.best.score > current.best.score + 0.3)) {
          this.holdNow = true;
          this.plannedFor = -2; // replan after the swap
          return;
        }
      }
    }
    if (!current) return;

    let pick = current.best;
    if (Math.random() < this.cfg.err && current.list.length > 1) {
      pick = current.list[1 + Math.floor(Math.random() * Math.min(6, current.list.length - 1))];
    }
    this.rotOps = pick.ops.slice();
    this.target = { x: pick.x, z: pick.z };
  }

  // BFS over orientations reachable by single-axis rotations, remembering the
  // op sequence, then score every (orientation, x, z) drop position
  bestFor(startCells) {
    const g = this.game;
    const seen = new Map();
    const start = normalize(startCells);
    seen.set(signature(start), { cells: start, ops: [] });
    const bfs = [seen.get(signature(start))];
    while (bfs.length) {
      const node = bfs.shift();
      if (node.ops.length >= 3) continue;
      for (const op of ROT_OPS) {
        const cells = rotated(node.cells, op);
        const sig = signature(cells);
        if (!seen.has(sig)) {
          const nn = { cells, ops: [...node.ops, op] };
          seen.set(sig, nn);
          bfs.push(nn);
        }
      }
    }
    const list = [];
    for (const { cells, ops } of seen.values()) {
      const b = bbox(cells);
      for (let x = 0; x <= W - b.w; x++) for (let z = 0; z <= D - b.d; z++) {
        let y = H - b.h;
        if (this.collidesGrid(cells, x, y, z)) continue;
        while (!this.collidesGrid(cells, x, y - 1, z)) y--;
        list.push({ ops, x, z, score: this.evaluate(cells, x, y, z) });
      }
    }
    if (!list.length) return null;
    list.sort((a, b) => b.score - a.score);
    return { best: list[0], list };
  }

  collidesGrid(cells, px, py, pz) {
    const g = this.game;
    for (const [cx, cy, cz] of cells) {
      const x = px + cx, y = py + cy, z = pz + cz;
      if (x < 0 || x >= W || z < 0 || z >= D || y < 0) return true;
      if (y < H && g.grid[y][z][x]) return true;
    }
    return false;
  }

  evaluate(cells, px, py, pz) {
    const grid = this.game.grid.map(layer => layer.map(r => r.slice()));
    let dead = false;
    for (const [cx, cy, cz] of cells) {
      const y = py + cy;
      if (y >= H) { dead = true; continue; }
      grid[y][pz + cz][px + cx] = 1;
    }
    let planes = 0;
    for (let y = H - 1; y >= 0; y--) {
      let ok = true;
      outer: for (let z = 0; z < D; z++) for (let x = 0; x < W; x++)
        if (!grid[y][z][x]) { ok = false; break outer; }
      if (ok) {
        grid.splice(y, 1);
        grid.push(Array.from({ length: D }, () => Array(W).fill(0)));
        planes++;
      }
    }
    let agg = 0, holes = 0, maxH = 0, bump = 0;
    const hm = Array.from({ length: D }, () => Array(W).fill(0));
    for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
      let top = -1;
      for (let y = H - 1; y >= 0; y--) if (grid[y][z][x]) { top = y; break; }
      const h = top + 1;
      hm[z][x] = h;
      agg += h; maxH = Math.max(maxH, h);
      for (let y = 0; y < top; y++) if (!grid[y][z][x]) holes++;
    }
    for (let z = 0; z < D; z++) for (let x = 0; x < W - 1; x++)
      bump += Math.abs(hm[z][x] - hm[z][x + 1]);
    for (let z = 0; z < D - 1; z++) for (let x = 0; x < W; x++)
      bump += Math.abs(hm[z][x] - hm[z + 1][x]);

    let score = 7.0 * planes - 2.2 * holes - 0.35 * agg - 0.16 * bump - 0.5 * maxH;
    if (maxH > H - 3) score -= (maxH - (H - 3)) * 3;
    if (dead) score -= 9999;
    return score;
  }
}

// ============================================================ 3D rendering

const canvas = document.getElementById('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x05060a);
scene.fog = new THREE.Fog(0x05060a, 55, 150);

const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 300);

scene.add(new THREE.AmbientLight(0x8899bb, 0.75));
const dir = new THREE.DirectionalLight(0xffffff, 1.15);
dir.position.set(8, 30, 20);
scene.add(dir);
const glowL = new THREE.PointLight(0x00f0ff, 50, 50); glowL.position.set(-11, 13, 6); scene.add(glowL);
const glowR = new THREE.PointLight(0xd000ff, 50, 50); glowR.position.set(11, 13, 6); scene.add(glowR);

const floorGrid = new THREE.GridHelper(240, 80, 0x0f3a4d, 0x081b2b);
floorGrid.position.y = -0.03;
scene.add(floorGrid);

{
  const N = 900, pos = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    pos[i * 3] = (Math.random() - 0.5) * 260;
    pos[i * 3 + 1] = Math.random() * 120 - 10;
    pos[i * 3 + 2] = -40 - Math.random() * 180;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  scene.add(new THREE.Points(geo, new THREE.PointsMaterial({
    color: 0x5fd7ff, size: 0.35, transparent: true, opacity: 0.7, sizeAttenuation: true,
  })));
}

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
composer.addPass(new UnrealBloomPass(new THREE.Vector2(1, 1), 0.8, 0.55, 0.34));
composer.addPass(new OutputPass());

const cubeGeo = new THREE.BoxGeometry(0.92, 0.92, 0.92);
const beamGeo = new THREE.BoxGeometry(0.3, 1, 0.3);
const footGeo = new THREE.PlaneGeometry(0.9, 0.9);

// grid lines for the well interior: bright floor grid + faint wall grids
function wellLines(accent) {
  const g = new THREE.Group();
  const hw = W / 2, hd = D / 2;
  const floor = [], walls = [];
  for (let x = 0; x <= W; x++) floor.push(x - hw, 0, -hd, x - hw, 0, hd);
  for (let z = 0; z <= D; z++) floor.push(-hw, 0, z - hd, hw, 0, z - hd);
  for (let y = 0; y <= H; y++) {
    walls.push(-hw, y, -hd, hw, y, -hd);       // back wall rings
    walls.push(-hw, y, -hd, -hw, y, hd);       // left
    walls.push(hw, y, -hd, hw, y, hd);         // right
  }
  for (let x = 0; x <= W; x++) walls.push(x - hw, 0, -hd, x - hw, H, -hd);
  for (let z = 0; z <= D; z++) {
    walls.push(-hw, 0, z - hd, -hw, H, z - hd);
    walls.push(hw, 0, z - hd, hw, H, z - hd);
  }
  const mk = (pts, opacity) => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    return new THREE.LineSegments(geo,
      new THREE.LineBasicMaterial({ color: accent, transparent: true, opacity }));
  };
  g.add(mk(floor, 0.35));
  g.add(mk(walls, 0.09));
  return g;
}

class BoardView {
  constructor(offsetX, accent) {
    this.group = new THREE.Group();
    this.group.position.x = offsetX;
    scene.add(this.group);

    const frame = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(W + 0.12, H + 0.12, D + 0.12)),
      new THREE.LineBasicMaterial({ color: accent }));
    frame.position.y = H / 2;
    this.group.add(frame);
    this.group.add(wellLines(accent));

    const white = new THREE.Color(0xffffff);

    this.cells = new THREE.InstancedMesh(cubeGeo,
      new THREE.MeshLambertMaterial(), W * D * H + 8);
    this.cells.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < this.cells.count; i++) this.cells.setColorAt(i, white);
    this.group.add(this.cells);

    this.ghost = new THREE.InstancedMesh(cubeGeo,
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.22 }), 8);
    this.ghost.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < 8; i++) this.ghost.setColorAt(i, white);
    this.group.add(this.ghost);

    this.beams = new THREE.InstancedMesh(beamGeo,
      new THREE.MeshBasicMaterial({
        transparent: true, opacity: 0.10,
        blending: THREE.AdditiveBlending, depthWrite: false,
      }), 8);
    this.beams.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < 8; i++) this.beams.setColorAt(i, white);
    this.group.add(this.beams);

    this.feet = new THREE.InstancedMesh(footGeo,
      new THREE.MeshBasicMaterial({
        transparent: true, opacity: 0.35, side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending, depthWrite: false,
      }), 8);
    this.feet.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < 8; i++) this.feet.setColorAt(i, white);
    this.group.add(this.feet);

    this.dummy = new THREE.Object3D();
    this.tmpColor = new THREE.Color();
    this.fx = [];
  }

  cellPos(x, y, z) { return [x - W / 2 + 0.5, y + 0.5, z - D / 2 + 0.5]; }

  update(game) {
    const d = this.dummy, c = this.tmpColor;
    let i = 0;
    for (let y = 0; y < H; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
      const v = game.grid[y][z][x];
      if (!v) continue;
      const [wx, wy, wz] = this.cellPos(x, y, z);
      d.position.set(wx, wy, wz); d.rotation.set(0, 0, 0); d.scale.setScalar(1); d.updateMatrix();
      this.cells.setMatrixAt(i, d.matrix);
      // deeper cells are darker so stack height reads at a glance
      const bright = 0.45 + 0.55 * (y + 1) / H;
      this.cells.setColorAt(i, c.setHex(COLORS[v]).multiplyScalar(bright));
      i++;
    }
    const p = game.piece;
    let gi = 0, bi = 0, fi = 0;
    if (p && game.alive) {
      const drop = game.dropDist();
      for (const [cx, cy, cz] of p.cells) {
        const x = p.x + cx, y = p.y + cy, z = p.z + cz;
        if (y < H) {
          const [wx, wy, wz] = this.cellPos(x, y, z);
          d.position.set(wx, wy, wz); d.rotation.set(0, 0, 0); d.scale.setScalar(1); d.updateMatrix();
          this.cells.setMatrixAt(i, d.matrix);
          this.cells.setColorAt(i, c.setHex(COLORS[p.color]).multiplyScalar(1.4));
          i++;
        }
        // ghost at landing height
        const [gx, gy, gz] = this.cellPos(x, y - drop, z);
        d.position.set(gx, gy, gz); d.rotation.set(0, 0, 0); d.scale.setScalar(1); d.updateMatrix();
        this.ghost.setMatrixAt(gi, d.matrix);
        this.ghost.setColorAt(gi, c.setHex(COLORS[p.color]));
        gi++;
        // light beam from piece down to ghost
        if (drop > 0) {
          d.position.set(gx, y - drop + 0.5 + drop / 2, gz);
          d.rotation.set(0, 0, 0); d.scale.set(1, drop, 1); d.updateMatrix();
          this.beams.setMatrixAt(bi, d.matrix);
          this.beams.setColorAt(bi, c.setHex(COLORS[p.color]));
          bi++;
        }
        // footprint marker on the floor
        d.position.set(gx, 0.03, gz);
        d.rotation.set(-Math.PI / 2, 0, 0); d.scale.setScalar(1); d.updateMatrix();
        this.feet.setMatrixAt(fi, d.matrix);
        this.feet.setColorAt(fi, c.setHex(COLORS[p.color]));
        fi++;
      }
    }
    this.cells.count = i;
    this.ghost.count = gi;
    this.beams.count = bi;
    this.feet.count = fi;
    for (const m of [this.cells, this.ghost, this.beams, this.feet]) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
  }

  flashPlanes(ys) {
    for (const y of ys) {
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(W, 0.9, D),
        new THREE.MeshBasicMaterial({
          color: 0xffffff, transparent: true, opacity: 0.85,
          blending: THREE.AdditiveBlending, depthWrite: false,
        }));
      mesh.position.set(0, y + 0.5, 0);
      this.group.add(mesh);
      this.fx.push({ mesh, t: 0 });
    }
  }

  tickFx(dt) {
    for (let i = this.fx.length - 1; i >= 0; i--) {
      const f = this.fx[i];
      f.t += dt;
      const k = f.t / 300;
      f.mesh.material.opacity = 0.85 * (1 - k);
      f.mesh.scale.set(1 + k * 0.5, 1, 1 + k * 0.5);
      if (k >= 1) {
        this.group.remove(f.mesh);
        f.mesh.geometry.dispose(); f.mesh.material.dispose();
        this.fx.splice(i, 1);
      }
    }
  }
}

const BOARD_GAP = 6.8;
const viewP = new BoardView(-BOARD_GAP, 0x00f0ff);
const viewC = new BoardView(BOARD_GAP, 0xd000ff);
// base tilt angles each well slightly toward the camera
const BASE_TILT = 0.20;

// ---------------- free view: drag to orbit, wheel to zoom ----------------
// yaw spins both wells in place; height tilts the camera; dist zooms
const view = {
  yaw: 0, height: 14.5, dist: 1,
  tyaw: 0, theight: 14.5, tdist: 1,
  reset() { this.tyaw = 0; this.theight = 14.5; this.tdist = 1; },
};

// snap the current yaw to the nearest quarter turn for input remapping
function snapK() {
  return ((Math.round(view.yaw / (Math.PI / 2)) % 4) + 4) % 4;
}
// screen-relative direction -> well-local direction
function mapDir(sx, sz) {
  const k = snapK();
  const c = Math.round(Math.cos(k * Math.PI / 2)), s = Math.round(Math.sin(k * Math.PI / 2));
  return [sx * c - sz * s, sx * s + sz * c];
}
// screen-relative rotation key -> well-local rotation op
function mapRotOp(op) {
  if (op === 'q' || op === 'e') return op; // vertical axis is view-invariant
  const defs = { w: ['x', 1], s: ['x', -1], d: ['z', 1], a: ['z', -1] };
  const inv = { 'x,1': 'w', 'x,-1': 's', 'z,1': 'd', 'z,-1': 'a' };
  const [axis, sign] = defs[op];
  const [lx, lz] = mapDir(axis === 'x' ? 1 : 0, axis === 'z' ? 1 : 0);
  if (lx === 1) return inv['x,' + sign];
  if (lx === -1) return inv['x,' + -sign];
  if (lz === 1) return inv['z,' + sign];
  return inv['z,' + -sign];
}

let dragging = false, lastPX = 0, lastPY = 0;
canvas.addEventListener('pointerdown', e => {
  dragging = true; lastPX = e.clientX; lastPY = e.clientY;
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', e => {
  if (!dragging) return;
  view.tyaw += (e.clientX - lastPX) * 0.007;
  view.theight = Math.min(34, Math.max(3.5, view.theight + (e.clientY - lastPY) * 0.06));
  lastPX = e.clientX; lastPY = e.clientY;
});
canvas.addEventListener('pointerup', () => { dragging = false; });
canvas.addEventListener('pointercancel', () => { dragging = false; });
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  view.tdist = Math.min(2.0, Math.max(0.65, view.tdist * (1 + e.deltaY * 0.001)));
}, { passive: false });
canvas.addEventListener('dblclick', () => view.reset());

let shake = 0;
const LOOK = new THREE.Vector3(0, 2.6, 0);
const EYE = new THREE.Vector3(0, 14.5, 14.5);
function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h);
  composer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

// ============================================================ HUD

const $ = id => document.getElementById(id);
const holdCtx = $('holdCanvas').getContext('2d');
const queueCtx = $('queueCanvas').getContext('2d');

function drawMini(ctx, type, cx, cy, cell) {
  if (!type) return;
  const def = PIECES[type];
  const m = def.m;
  const w = m[0].length * cell, h = m.length * cell;
  const ox = cx - w / 2, oy = cy - h / 2;
  ctx.shadowColor = COLOR_HEX[def.c];
  ctx.shadowBlur = 8;
  ctx.fillStyle = COLOR_HEX[def.c];
  for (let z = 0; z < m.length; z++) for (let x = 0; x < m[z].length; x++) {
    if (!m[z][x]) continue;
    ctx.fillRect(ox + x * cell + 1, oy + z * cell + 1, cell - 2, cell - 2);
  }
  ctx.shadowBlur = 0;
}

function updateHud(pg, cg) {
  $('pScore').textContent = pg.score;
  $('pLines').textContent = pg.planes;
  $('pLevel').textContent = pg.level;
  $('cScore').textContent = cg.score;
  $('cLines').textContent = cg.planes;
  $('cLevel').textContent = cg.level;
  $('pIncoming').innerHTML = '<span></span>'.repeat(Math.min(pg.pending, 12));
  $('cIncoming').innerHTML = '<span></span>'.repeat(Math.min(cg.pending, 12));

  holdCtx.clearRect(0, 0, 96, 96);
  drawMini(holdCtx, pg.hold, 48, 48, 18);
  queueCtx.clearRect(0, 0, 96, 300);
  for (let i = 0; i < 5; i++) drawMini(queueCtx, pg.queue[i], 48, 32 + i * 58, 15);
}

// ============================================================ match control

let player = null, cpu = null, cpuAI = null;
let running = false, paused = false, over = false;
let matchTime = 0;
let currentLevel = 'normal';

function startMatch(levelKey) {
  currentLevel = levelKey;
  const cfg = AI_LEVELS[levelKey];
  player = new Game('YOU');
  cpu = new Game('CPU');
  player.opponent = cpu;
  cpu.opponent = player;
  cpuAI = new AI(cpu, cfg);

  player.onClear = ys => { viewP.flashPlanes(ys); SFX.clear(ys.length); shake = Math.min(1, 0.25 * ys.length + 0.1); };
  cpu.onClear = ys => { viewC.flashPlanes(ys); };
  player.onLockCb = () => { SFX.drop(); };

  matchTime = 0; running = true; paused = false; over = false;
  view.reset();
  window.NG = {
    get player() { return player; }, get cpu() { return cpu; }, view,
    get state() { return { running, paused, over }; },
  };
  $('aiName').textContent = cfg.name;
  $('cpuTag').textContent = cfg.name;
  $('menu').classList.add('hidden');
  $('gameover').classList.add('hidden');
  $('pauseOverlay').classList.add('hidden');
  $('hud').classList.remove('hidden');
}

function endMatch(playerWon) {
  over = true; running = false;
  playerWon ? SFX.win() : SFX.lose();
  setTimeout(() => {
    const t = $('resultTitle');
    t.textContent = playerWon ? 'VICTORY' : 'DEFEAT';
    t.className = 'big ' + (playerWon ? 'win' : 'lose');
    const mm = Math.floor(matchTime / 60000), ss = Math.floor(matchTime / 1000) % 60;
    $('resultStats').innerHTML =
      `TIME&nbsp;&nbsp;${mm}:${String(ss).padStart(2, '0')}<br>` +
      `SCORE&nbsp;${player.score} <span style="color:#5c7392">/ cpu ${cpu.score}</span><br>` +
      `PLANES&nbsp;${player.planes} <span style="color:#5c7392">/ cpu ${cpu.planes}</span>`;
    $('gameover').classList.remove('hidden');
  }, 900);
}

// ============================================================ input

document.addEventListener('keydown', e => {
  if (['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', ' '].includes(e.key)) e.preventDefault();
  const k = e.key.toLowerCase();
  if (!e.repeat && k === 'm') { SFX.muted = !SFX.muted; return; }
  if (!running || over) return;
  if (!e.repeat && (k === 'p' || e.key === 'Escape')) {
    paused = !paused;
    $('pauseOverlay').classList.toggle('hidden', !paused);
    return;
  }
  if (paused || !player.alive) return;
  // arrows repeat with the OS key-repeat; everything else fires once
  // directions are screen-relative: remapped by the current view rotation
  const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (ARROWS[e.key]) {
    const [dx, dz] = mapDir(...ARROWS[e.key]);
    if (player.tryMove(dx, 0, dz)) SFX.move();
    return;
  }
  if (e.repeat) return;
  switch (k) {
    case 'q': case 'e': case 'w': case 's': case 'a': case 'd':
      if (player.tryRotate(mapRotOp(k))) SFX.rotate();
      break;
    case 'x': player.softDrop = true; break;
    case ' ': player.hardDrop(); break;
    case 'c': case 'shift': if (player.holdPiece()) SFX.hold(); break;
  }
});

document.addEventListener('keyup', e => {
  if (e.key.toLowerCase() === 'x' && player) player.softDrop = false;
});

// ============================================================ menu wiring

document.querySelectorAll('.levelBtn').forEach(btn => {
  btn.addEventListener('click', () => { SFX.init(); startMatch(btn.dataset.level); });
});
$('rematchBtn').addEventListener('click', () => startMatch(currentLevel));
$('menuBtn').addEventListener('click', () => {
  $('gameover').classList.add('hidden');
  $('hud').classList.add('hidden');
  $('menu').classList.remove('hidden');
});

// ============================================================ main loop

let last = performance.now();
let garbageWasPending = 0;
const eye = new THREE.Vector3();

function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(50, now - last);
  last = now;
  const t = now / 1000;

  if (running && !paused && !over) {
    matchTime += dt;
    player.step(dt);
    cpu.step(dt);
    cpuAI.tick(dt);

    if (player.pending > garbageWasPending) SFX.garbage();
    garbageWasPending = player.pending;

    if (!player.alive || !cpu.alive) endMatch(!cpu.alive && player.alive);

    const mm = Math.floor(matchTime / 60000), ss = Math.floor(matchTime / 1000) % 60;
    $('matchTime').textContent = `${mm}:${String(ss).padStart(2, '0')}`;
    updateHud(player, cpu);
  }

  if (player) { viewP.update(player); viewC.update(cpu); }
  viewP.tickFx(dt); viewC.tickFx(dt);

  // smooth the user view controls and spin the wells in place
  const lerp = 1 - Math.pow(0.0015, dt / 1000);
  view.yaw += (view.tyaw - view.yaw) * lerp;
  view.height += (view.theight - view.height) * lerp;
  view.dist += (view.tdist - view.dist) * lerp;
  viewP.group.rotation.y = BASE_TILT + view.yaw;
  viewC.group.rotation.y = -BASE_TILT + view.yaw;

  // camera: pull back on narrow windows, gentle drift, shake on clears
  shake = Math.max(0, shake - dt / 400);
  const kDist = Math.max(1, 2.0 / camera.aspect) * view.dist;
  eye.set(0, view.height, EYE.z).sub(LOOK).multiplyScalar(kDist).add(LOOK);
  eye.x += Math.sin(t * 0.28) * 0.7 + (Math.random() - 0.5) * shake;
  eye.y += Math.sin(t * 0.45) * 0.4 + (Math.random() - 0.5) * shake;
  camera.position.copy(eye);
  camera.lookAt(LOOK);

  glowL.intensity = 45 + Math.sin(t * 2.1) * 10;
  glowR.intensity = 45 + Math.cos(t * 1.7) * 10;

  composer.render();
}
requestAnimationFrame(frame);
