// Three.js vector-wireframe renderer: ortho camera, additive lines, bloom + CRT post.
// All per-frame dynamic objects (targets, missiles, beams, shields, explosions,
// reticle) are POOLED — geometry buffers are allocated once and mutated in place.
// Nothing is created or disposed during a duel frame.

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { loadCoastGlobe } from './globe';
import {
  BASE, SHIELD_HALF, SHIELD_R, TARGET_R, forward, shieldPoint,
  type DuelState, type Side,
} from './sim';

// Raw hex values are shown as-is (no colour-space conversion), so the palette below
// is what the player sees. Bloom is selective by luminance: only things pushed above
// the threshold with hdr() glow (projectiles, target tops, shield edge, country inlay,
// pedestal tops). Felt, brass, pillar bodies and the void stay under it.
THREE.ColorManagement.enabled = false;

const PAL = {
  p1: 0x5fe6d9,    // cyan, round-top pedestal, bright
  p2: 0xf2793b,    // amber-coral, flat-top pedestal, darker
  accent: 0xf2e9d0, // cream: country inlay, target tops
  felt: 0x12303a,
  feltHi: 0x184050,
  brass: 0xa8884f, // matte, never bloomed
  pillar: 0x7d786b,
  grid: 0x1d4a58,
  danger: 0xff2e63, // reserved: shock, loss
  voidTitle: ['#2b1a3f', '#07060d'],
  voidPlay: ['#120b1c', '#050409'],
};

export const COL = {
  p: PAL.p1,
  l: PAL.p2,
  accent: PAL.accent,
  grid: PAL.grid,
  white: 0xffffff,
  shock: PAL.danger,
};

const BLOOM_THRESHOLD = 0.7;
const hdr = (hex: number, k: number): THREE.Color => new THREE.Color(hex).multiplyScalar(k);

const VIEW_Y = 1.6;
// Playable content, world units: the country spans x +-1.05, bases reach y +-1.25.
// The felt slab is exactly this box, so the brass lip is the edge of the field.
const CONTENT_HX = 1.2;
const CONTENT_HY = 1.42;
// ?roll=1 forces the 90 degree view roll (testing the pointer inverse-mapping).
// ?notier freezes auto-tier at full quality (screenshots on software GL).
const NO_TIER = typeof location !== 'undefined' && location.search.includes('notier');
const FORCE_ROLL = typeof location !== 'undefined' && location.search.includes('roll=1');
const POOL = { targets: 4, missiles: 4, beams: 6, explosions: 8 };
const TRAIL_MAX = 26;
const SHIELD_SEGS = 17;
const CAM_D = 5;
const TILT = 0.47; // ~27 degrees, establishing shot only; play is always exactly flat

let renderer: THREE.WebGLRenderer;
let scene: THREE.Scene;
let camera: THREE.OrthographicCamera;
let composer: EffectComposer;
let crtPass: ShaderPass;
let bloom: UnrealBloomPass;
let bgTitle: THREE.CanvasTexture;
let bgPlay: THREE.CanvasTexture;
let flashEl: HTMLDivElement | null = null;

let attractGroup: THREE.Group;
let duelGroup: THREE.Group;
let staticGroup: THREE.Group; // country fill + inlay, rebuilt per round
let stageGroup: THREE.Group; // felt slab, lip, blob shadow: never scales or hides
let globe: THREE.Group;

let shakeT = 0;
let shakeMag = 0;
// Half extents of the view in world units (view axes, i.e. after any roll) and
// the view roll about the camera axis. See fitView().
let viewX = VIEW_Y * 1.5;
let viewY = VIEW_Y;
let roll = 0;
let fitInfo = { w: 0, h: 0, pr: 1, scale: 0, rolled: false };
let introP: number | null = null;

// Establishing-shot tilt. Zero whenever the duel is live (see stageTilt()).
type Stage = 'attract' | 'intro' | 'duel' | 'shock' | 'offer' | 'over';
let stage: Stage = 'attract';
let tilt = 0;
const REDUCED_MOTION =
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// Hit juice: render-only. The sim and lockstep clock never see any of this.
let hitStopT = 0;
let nudgeX = 0;
let nudgeY = 0;
let nudgeT = 0;
let flashA = 0;

// Shared materials, one per colour, reused by every pooled object.
const mat = {
  p: new THREE.LineBasicMaterial({ color: hdr(PAL.p1, 1.25) }),
  l: new THREE.LineBasicMaterial({ color: hdr(PAL.p2, 1.3) }),
  accent: new THREE.LineBasicMaterial({ color: hdr(PAL.accent, 1.3) }),
  white: new THREE.LineBasicMaterial({ color: new THREE.Color(1.3, 1.3, 1.3) }),
  grid: new THREE.LineBasicMaterial({ color: PAL.grid }),
};

const over = { depthTest: false, depthWrite: false, transparent: true, side: THREE.DoubleSide } as const;
const solid = {
  felt: new THREE.MeshLambertMaterial({ color: PAL.felt }),
  feltHi: new THREE.MeshLambertMaterial({ color: PAL.feltHi }),
  brass: new THREE.MeshLambertMaterial({ color: PAL.brass }),
  pillar: new THREE.MeshLambertMaterial({ color: PAL.pillar }),
  p1Body: new THREE.MeshLambertMaterial({ color: new THREE.Color(PAL.p1).multiplyScalar(0.55) }),
  p2Body: new THREE.MeshLambertMaterial({ color: new THREE.Color(PAL.p2).multiplyScalar(0.45) }),
  topP: new THREE.MeshBasicMaterial({ color: hdr(PAL.p1, 1.25), side: THREE.DoubleSide }),
  topL: new THREE.MeshBasicMaterial({ color: hdr(PAL.p2, 1.3), side: THREE.DoubleSide }),
  topT: new THREE.MeshBasicMaterial({ color: 0x4b4764, side: THREE.DoubleSide }), // dim cap: ring + pip glow, so a target never reads as a solid missile blob
  ringT: new THREE.MeshBasicMaterial({ color: new THREE.Color(1.5, 1.5, 1.5), side: THREE.DoubleSide }),
  shadow: new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.4, depthWrite: false }),
  inlay: new THREE.MeshBasicMaterial({ color: hdr(PAL.accent, 1.3), side: THREE.DoubleSide }),
  coreP: new THREE.MeshBasicMaterial({ color: new THREE.Color(0.85, 1.25, 1.2), ...over }),
  coreL: new THREE.MeshBasicMaterial({ color: new THREE.Color(1.3, 0.95, 0.6), ...over }),
  wedgeP: new THREE.MeshBasicMaterial({ color: PAL.p1, opacity: 0.2, ...over }),
  wedgeL: new THREE.MeshBasicMaterial({ color: PAL.p2, opacity: 0.2, ...over }),
  edgeP: new THREE.MeshBasicMaterial({ color: hdr(PAL.p1, 1.4), ...over }),
  edgeL: new THREE.MeshBasicMaterial({ color: hdr(PAL.p2, 1.5), ...over }),
};

interface MissileSlot {
  group: THREE.Group;
  coreP: THREE.Mesh; coreL: THREE.Mesh;
  haloP: THREE.Mesh; haloL: THREE.Mesh;
  trail: THREE.Mesh; trailPos: THREE.BufferAttribute; trailCol: THREE.BufferAttribute;
}
interface ShieldSlot {
  wedge: THREE.Mesh; wPos: THREE.BufferAttribute;
  edge: THREE.Mesh; ePos: THREE.BufferAttribute;
}
interface BeamSlot { line: THREE.Line; pos: THREE.BufferAttribute }
interface TargetSlot { group: THREE.Group; ring: THREE.Mesh; top: THREE.Mesh }

const pool = {
  targets: [] as TargetSlot[],
  missiles: [] as MissileSlot[],
  beams: [] as BeamSlot[],
  explosions: [] as THREE.LineLoop[],
  shields: {} as Record<Side, ShieldSlot>,
  reticle: null as THREE.Group | null,
};

function easeOutCubic(x: number): number {
  return 1 - Math.pow(1 - x, 3);
}
function smooth(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
}

// Round intro: the world recedes as the target country resolves out of it.
export function setIntro(p: number | null): void {
  introP = p;
}

/** Tell the renderer which game phase is showing; it picks tilted vs flat camera. */
export function setStage(s: Stage): void {
  stage = s;
}

/** Current camera tilt in radians (0 = exactly flat, as required while aiming). */
export function stageTilt(): number {
  return tilt;
}

/** Hit juice: ~60ms render freeze, small deterministic camera nudge, brief edge flash. */
export function hitJuice(dx = 0, dy = -1): void {
  if (REDUCED_MOTION) return;
  hitStopT = 0.06;
  const l = Math.hypot(dx, dy) || 1;
  nudgeX = (dx / l) * 0.026;
  nudgeY = (dy / l) * 0.026;
  nudgeT = 0.2;
  flashA = 0.55;
}

const CRTShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    time: { value: 0 },
    res: { value: new THREE.Vector2(1024, 768) },
  },
  vertexShader: `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform float time;
    uniform vec2 res;
    varying vec2 vUv;
    void main() {
      vec2 c = vUv - 0.5;
      float r2 = dot(c, c);
      vec2 uv = 0.5 + c * (1.0 + 0.07 * r2);
      if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
      vec3 col;
      col.r = texture2D(tDiffuse, uv + vec2(0.0009, 0.0)).r;
      col.g = texture2D(tDiffuse, uv).g;
      col.b = texture2D(tDiffuse, uv - vec2(0.0009, 0.0)).b;
      col *= 0.9 + 0.1 * sin(uv.y * res.y * 3.14159 + time * 8.0);
      col *= 1.0 - 0.55 * r2 * 1.6;
      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

function unitCircleGeo(segs: number): THREE.BufferGeometry {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    pts.push(new THREE.Vector3(Math.cos(a), Math.sin(a), 0));
  }
  return new THREE.BufferGeometry().setFromPoints(pts);
}

function dynamicBuffer(points: number): { geo: THREE.BufferGeometry; pos: THREE.BufferAttribute } {
  const pos = new THREE.BufferAttribute(new Float32Array(points * 3), 3);
  pos.setUsage(THREE.DynamicDrawUsage);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', pos);
  return { geo, pos };
}

function radialTexture(stops: [number, string][]): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  for (const [o, col] of stops) gr.addColorStop(o, col);
  g.fillStyle = gr;
  g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.NoColorSpace;
  return t;
}

function backgroundTexture(cols: string[]): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(128, 150, 0, 128, 150, 190);
  gr.addColorStop(0, cols[0]);
  gr.addColorStop(1, cols[1]);
  g.fillStyle = gr;
  g.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.NoColorSpace;
  return t;
}

// Static ribbon (thick line) along a polyline, flat in the xy plane.
function ribbonGeo(pts: [number, number][], w: number, closed: boolean, z: number): THREE.BufferGeometry {
  const n = pts.length;
  const pos: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < n; i++) {
    const p0 = pts[closed ? (i + n - 1) % n : Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];
    let tx = p2[0] - p0[0];
    let ty = p2[1] - p0[1];
    const l = Math.hypot(tx, ty) || 1;
    tx /= l; ty /= l;
    pos.push(p1[0] - ty * w / 2, p1[1] + tx * w / 2, z, p1[0] + ty * w / 2, p1[1] - tx * w / 2, z);
    const last = i === n - 1;
    if (!last || closed) {
      const j = last ? 0 : i + 1;
      idx.push(2 * i, 2 * i + 1, 2 * j, 2 * i + 1, 2 * j + 1, 2 * j);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

function ribbonIndex(n: number): number[] {
  const idx: number[] = [];
  for (let k = 0; k < n - 1; k++) idx.push(2 * k, 2 * k + 1, 2 * k + 2, 2 * k + 1, 2 * k + 3, 2 * k + 2);
  return idx;
}

function roundedRect(hx: number, hy: number, r: number): THREE.Shape {
  const s = new THREE.Shape();
  s.moveTo(-hx + r, -hy);
  s.lineTo(hx - r, -hy);
  s.quadraticCurveTo(hx, -hy, hx, -hy + r);
  s.lineTo(hx, hy - r);
  s.quadraticCurveTo(hx, hy, hx - r, hy);
  s.lineTo(-hx + r, hy);
  s.quadraticCurveTo(-hx, hy, -hx, hy - r);
  s.lineTo(-hx, -hy + r);
  s.quadraticCurveTo(-hx, -hy, -hx + r, -hy);
  return s;
}

function buildStage(parent: THREE.Group): void {
  // Felt slab: top face at z = 0, sides drop away for the tilted shot.
  const slabGeo = new THREE.ExtrudeGeometry(roundedRect(CONTENT_HX, CONTENT_HY, 0.09), { depth: 0.14, bevelEnabled: false });
  slabGeo.translate(0, 0, -0.14);
  parent.add(new THREE.Mesh(slabGeo, solid.felt));

  // Matte brass lip: a raised ring on the slab edge (Lambert, never emissive).
  const lip = roundedRect(CONTENT_HX, CONTENT_HY, 0.09);
  lip.holes.push(roundedRect(CONTENT_HX - 0.05, CONTENT_HY - 0.05, 0.05));
  const lipGeo = new THREE.ExtrudeGeometry(lip, { depth: 0.035, bevelEnabled: false });
  const lipMesh = new THREE.Mesh(lipGeo, solid.brass);
  lipMesh.position.z = 0.001;
  parent.add(lipMesh);

  // Faint map grid inlaid in the felt.
  const gridPts: THREE.Vector3[] = [];
  const GW = 1.1, GH = 1.3, STEP = 0.21;
  for (let x = -GW; x <= GW + 0.001; x += STEP) gridPts.push(new THREE.Vector3(x, -GH, 0.004), new THREE.Vector3(x, GH, 0.004));
  for (let y = -GH; y <= GH + 0.001; y += STEP) gridPts.push(new THREE.Vector3(-GW, y, 0.004), new THREE.Vector3(GW, y, 0.004));
  parent.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(gridPts), mat.grid));

  // Unlit blob shadow far below, so the slab floats.
  const shTex = radialTexture([[0, 'rgba(0,0,0,0.75)'], [0.55, 'rgba(0,0,0,0.35)'], [1, 'rgba(0,0,0,0)']]);
  const sh = new THREE.Mesh(
    new THREE.PlaneGeometry(CONTENT_HX * 2 + 1.1, CONTENT_HY * 2 + 1.1),
    new THREE.MeshBasicMaterial({ map: shTex, transparent: true, depthWrite: false }),
  );
  sh.position.set(0, -0.16, -0.7);
  parent.add(sh);
}

function buildBases(parent: THREE.Group): void {
  for (const side of ['p', 'l'] as Side[]) {
    const b = BASE[side];
    const g = new THREE.Group();
    g.position.set(b.x, b.y, 0);
    if (side === 'p') {
      // Round-top pedestal.
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 0.08, 28), solid.p1Body);
      body.rotation.x = Math.PI / 2;
      body.position.z = 0.04;
      const top = new THREE.Mesh(new THREE.CircleGeometry(0.1, 28), solid.topP);
      top.position.z = 0.082;
      g.add(body, top);
    } else {
      // Flat square-top block, a different silhouette and a darker body.
      const body = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.26, 0.08), solid.p2Body);
      body.position.z = 0.04;
      const top = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), solid.topL);
      top.position.z = 0.082;
      g.add(body, top);
    }
    parent.add(g);
  }
}

function buildPools(parent: THREE.Group): void {
  const circle12 = new THREE.CircleGeometry(1, 28);
  const diamond = new THREE.CircleGeometry(1.2, 4); // 4-sided "circle" = diamond
  const quad = new THREE.PlaneGeometry(1, 1);
  const ringGeo = new THREE.RingGeometry(0.86, 1, 40);
  const haloTex = radialTexture([[0, 'rgba(255,255,255,0.95)'], [0.3, 'rgba(255,255,255,0.4)'], [1, 'rgba(255,255,255,0)']]);
  const haloMatP = new THREE.MeshBasicMaterial({ map: haloTex, color: hdr(PAL.p1, 1.0), blending: THREE.AdditiveBlending, ...over });
  const haloMatL = new THREE.MeshBasicMaterial({ map: haloTex, color: hdr(PAL.p2, 1.0), blending: THREE.AdditiveBlending, ...over });
  const trailMat = new THREE.MeshBasicMaterial({ vertexColors: true, blending: THREE.AdditiveBlending, ...over });
  const pillarGeo = new THREE.CylinderGeometry(1, 1, 1, 24);

  for (let i = 0; i < POOL.targets; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const shadow = new THREE.Mesh(circle12, solid.shadow);
    shadow.scale.setScalar(TARGET_R * 1.0);
    shadow.position.set(0.02, -0.03, 0.006);
    const body = new THREE.Mesh(pillarGeo, solid.pillar);
    body.rotation.x = Math.PI / 2;
    body.scale.set(TARGET_R * 0.78, 0.07, TARGET_R * 0.78);
    body.position.z = 0.035;
    const top = new THREE.Mesh(circle12, solid.topT);
    top.scale.setScalar(TARGET_R * 0.8);
    top.position.z = 0.072;
    const pip = new THREE.Mesh(circle12, solid.ringT);
    pip.scale.setScalar(TARGET_R * 0.2);
    pip.position.z = 0.075;
    const ring = new THREE.Mesh(ringGeo, solid.ringT);
    ring.scale.setScalar(TARGET_R);
    ring.position.z = 0.074;
    group.add(shadow, body, top, pip, ring);
    parent.add(group);
    pool.targets.push({ group, ring, top });
  }

  for (let i = 0; i < POOL.missiles; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const t = dynamicBuffer(TRAIL_MAX * 2);
    const col = new THREE.BufferAttribute(new Float32Array(TRAIL_MAX * 2 * 3), 3);
    col.setUsage(THREE.DynamicDrawUsage);
    t.geo.setAttribute('color', col);
    t.geo.setIndex(ribbonIndex(TRAIL_MAX));
    const trail = new THREE.Mesh(t.geo, trailMat);
    trail.frustumCulled = false;
    trail.renderOrder = 8;
    const haloP = new THREE.Mesh(quad, haloMatP);
    const haloL = new THREE.Mesh(quad, haloMatL);
    for (const h of [haloP, haloL]) { h.scale.setScalar(0.34); h.renderOrder = 9; }
    const coreP = new THREE.Mesh(circle12, solid.coreP);
    coreP.scale.setScalar(0.052);
    const coreL = new THREE.Mesh(diamond, solid.coreL);
    coreL.scale.setScalar(0.06);
    for (const c of [coreP, coreL]) c.renderOrder = 10;
    group.add(haloP, haloL, coreP, coreL);
    parent.add(trail, group);
    pool.missiles.push({ group, coreP, coreL, haloP, haloL, trail, trailPos: t.pos, trailCol: col });
  }

  for (let i = 0; i < POOL.beams; i++) {
    const b = dynamicBuffer(2);
    const l = new THREE.Line(b.geo, mat.white);
    l.visible = false;
    l.frustumCulled = false;
    parent.add(l);
    pool.beams.push({ line: l, pos: b.pos });
  }

  const circle32 = unitCircleGeo(32);
  for (let i = 0; i < POOL.explosions; i++) {
    const e = new THREE.LineLoop(circle32, mat.white);
    e.visible = false;
    e.frustumCulled = false;
    parent.add(e);
    pool.explosions.push(e);
  }

  for (const side of ['p', 'l'] as Side[]) {
    const w = dynamicBuffer(SHIELD_SEGS + 1);
    const fan: number[] = [];
    for (let k = 1; k < SHIELD_SEGS; k++) fan.push(0, k, k + 1);
    w.geo.setIndex(fan);
    const wedge = new THREE.Mesh(w.geo, side === 'p' ? solid.wedgeP : solid.wedgeL);
    const e = dynamicBuffer(SHIELD_SEGS * 2);
    e.geo.setIndex(ribbonIndex(SHIELD_SEGS));
    const edge = new THREE.Mesh(e.geo, side === 'p' ? solid.edgeP : solid.edgeL);
    for (const o of [wedge, edge]) { o.visible = false; o.frustumCulled = false; parent.add(o); }
    wedge.renderOrder = 5;
    edge.renderOrder = 6;
    pool.shields[side] = { wedge, wPos: w.pos, edge, ePos: e.pos };
  }

  const ret = new THREE.Group();
  const r = 0.05;
  const ring = new THREE.LineLoop(unitCircleGeo(16), mat.p);
  ring.scale.setScalar(r);
  const ticks = new THREE.LineSegments(
    new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-r * 1.8, 0, 0), new THREE.Vector3(-r * 0.6, 0, 0),
      new THREE.Vector3(r * 0.6, 0, 0), new THREE.Vector3(r * 1.8, 0, 0),
      new THREE.Vector3(0, -r * 1.8, 0), new THREE.Vector3(0, -r * 0.6, 0),
      new THREE.Vector3(0, r * 0.6, 0), new THREE.Vector3(0, r * 1.8, 0),
    ]),
    mat.p,
  );
  for (const m of [mat.p]) { m.depthTest = false; m.transparent = true; }
  ring.renderOrder = ticks.renderOrder = 11;
  ret.add(ring, ticks);
  ret.visible = false;
  for (const o of [ring, ticks]) o.frustumCulled = false;
  parent.add(ret);
  pool.reticle = ret;
}

export function initRender(canvas: HTMLCanvasElement): void {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio));
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // palette hex shown as-is
  scene = new THREE.Scene();
  bgTitle = backgroundTexture(PAL.voidTitle);
  bgPlay = backgroundTexture(PAL.voidPlay);
  scene.background = bgTitle;
  camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 14);
  camera.position.z = CAM_D;

  // Flat Lambert: top-facing surfaces come out at ~their nominal colour.
  scene.add(new THREE.AmbientLight(0xffffff, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(-0.35, 0.5, 1);
  scene.add(sun);

  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  bloom = new UnrealBloomPass(new THREE.Vector2(1024, 768), BLOOM_STRENGTH, 0.55, BLOOM_THRESHOLD);
  composer.addPass(bloom);
  crtPass = new ShaderPass(CRTShader);
  composer.addPass(crtPass);

  attractGroup = new THREE.Group();
  duelGroup = new THREE.Group();
  staticGroup = new THREE.Group();
  stageGroup = new THREE.Group();
  const dynamicGroup = new THREE.Group();
  const baseGroup = new THREE.Group();
  duelGroup.add(baseGroup, staticGroup, dynamicGroup);
  scene.add(stageGroup, attractGroup, duelGroup);
  buildStage(stageGroup);
  buildBases(baseGroup);
  buildPools(dynamicGroup);

  // Attract globe: floats above the felt slab, laser-lit, with a blob shadow.
  globe = new THREE.Group();
  const R = 0.85;
  for (let lat = -60; lat <= 60; lat += 30) {
    const phi = (lat * Math.PI) / 180;
    const ring = new THREE.LineLoop(unitCircleGeo(48), new THREE.LineBasicMaterial({
      color: COL.accent, transparent: true, opacity: 0.65,
    }));
    ring.scale.setScalar(R * Math.cos(phi));
    ring.rotation.x = Math.PI / 2;
    ring.position.y = R * Math.sin(phi);
    globe.add(ring);
  }
  for (let i = 0; i < 9; i++) {
    const ring = new THREE.LineLoop(unitCircleGeo(48), new THREE.LineBasicMaterial({
      color: COL.l, transparent: true, opacity: 0.5,
    }));
    ring.scale.setScalar(R);
    ring.rotation.y = (i / 9) * Math.PI;
    globe.add(ring);
  }
  globe.rotation.z = 0.28;
  globe.position.set(0, 0, 0.95);
  const gShadow = new THREE.Mesh(
    new THREE.PlaneGeometry(R * 2.3, R * 2.3),
    new THREE.MeshBasicMaterial({
      map: radialTexture([[0, 'rgba(0,0,0,0.65)'], [0.6, 'rgba(0,0,0,0.3)'], [1, 'rgba(0,0,0,0)']]),
      transparent: true, depthWrite: false,
    }),
  );
  gShadow.position.set(0.05, -0.05, 0.007);
  attractGroup.add(gShadow, globe);

  // Edge flash for hits: a DOM vignette over the canvas, so it survives auto-tier.
  flashEl = document.createElement('div');
  flashEl.style.cssText =
    'position:absolute;inset:0;pointer-events:none;opacity:0;box-shadow:inset 0 0 44px 8px rgba(242,233,208,0.9);';
  canvas.parentElement?.insertBefore(flashEl, canvas.nextSibling);

  resize();
  // Coastlines load after first paint; the wireframe above is the placeholder/fallback.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    void loadCoastGlobe(R, { coast: PAL.accent, graticule: 0x3b2d5c }).then((coast) => {
      if (!coast) return;
      clearGroup(globe);
      globe.add(coast);
    });
  }));
  // Layout settles a frame after any of these fire, so every trigger is deferred
  // one rAF and coalesced; the drawing buffer is then read from the settled layout.
  window.addEventListener('resize', scheduleResize);
  window.addEventListener('orientationchange', scheduleResize);
  window.visualViewport?.addEventListener('resize', scheduleResize);
  if (typeof ResizeObserver === 'function') new ResizeObserver(scheduleResize).observe(canvas);
}

// Auto-tier on slow frames, cheapest visual loss first. Never steps back up.
//   1: CRT pass off and bloom at half resolution (quarter of the buffer)
//   2: bloom strength halved
//   3: bloom off
const BLOOM_STRENGTH = 0.95;
let bloomLevel = 0;
let crtUser = true;
let perfWindowStart = 0;
let perfFrames = 0;
let perfWarm = 0;
let lastFrameT = 0;

function applyBloomLevel(): void {
  if (!bloom) return;
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const k = bloomLevel >= 1 ? 0.5 : 1;
  bloom.setSize(Math.max(2, Math.round(size.x * k)), Math.max(2, Math.round(size.y * k)));
  bloom.strength = bloomLevel >= 2 ? BLOOM_STRENGTH * 0.5 : BLOOM_STRENGTH;
  bloom.enabled = bloomLevel < 3;
  crtPass.enabled = crtUser && bloomLevel < 1;
}

function watchFrameTime(): void {
  const now = performance.now();
  const dtMs = now - lastFrameT;
  lastFrameT = now;
  if (NO_TIER || bloomLevel >= 3 || document.hidden || dtMs > 250) { perfWindowStart = 0; return; }
  if (perfWarm < 30) { perfWarm++; return; } // skip shader-compile warm-up
  if (!perfWindowStart) { perfWindowStart = now; perfFrames = 0; return; }
  perfFrames++;
  if (now - perfWindowStart >= 2000) {
    if ((now - perfWindowStart) / perfFrames > 20) {
      bloomLevel++;
      applyBloomLevel();
    }
    perfWindowStart = 0;
  }
}

let resizePending = false;
function scheduleResize(): void {
  if (resizePending) return;
  resizePending = true;
  requestAnimationFrame(() => {
    resizePending = false;
    resize();
  });
}

// Pick the view roll and zoom that make the play area as large as possible in a
// w x h box. Portrait boxes may roll the view 90 degrees (presentation only) if
// that enlarges the field by more than 5%; the play area is taller than it is
// wide, so in practice portrait stays unrolled. Landscape never rolls.
function fitView(w: number, h: number): void {
  const fitScale = (r: boolean) =>
    Math.min(w / (2 * (r ? CONTENT_HY : CONTENT_HX)), h / (2 * (r ? CONTENT_HX : CONTENT_HY)));
  const plain = fitScale(false);
  const rolled = w < h && (FORCE_ROLL || fitScale(true) > plain * 1.05);
  const scale = rolled ? fitScale(true) : plain;
  roll = rolled ? Math.PI / 2 : 0;
  viewX = w / (2 * scale);
  viewY = h / (2 * scale);
  fitInfo = { w, h, pr: 0, scale, rolled };
}

const AX_X = new THREE.Vector3(1, 0, 0);
const AX_Z = new THREE.Vector3(0, 0, 1);
const qTilt = new THREE.Quaternion();
const qRoll = new THREE.Quaternion();

// Camera orbits the origin: tilt about the x axis, then the view roll about its own axis.
// At tilt 0 this is exactly the original flat camera (position (ox, oy, 5), rotation.z = roll).
let zoom = 1;
function updateCamera(ox: number, oy: number): void {
  const t = tilt < 1e-4 ? 0 : tilt;
  // Pull back while tilted so the slab edge, its shadow and the void are in shot.
  const z = 1 + 0.8 * (t / TILT);
  if (z !== zoom) {
    zoom = z;
    camera.left = -viewX * z;
    camera.right = viewX * z;
    camera.top = viewY * z;
    camera.bottom = -viewY * z;
    camera.updateProjectionMatrix();
  }
  qTilt.setFromAxisAngle(AX_X, t);
  qRoll.setFromAxisAngle(AX_Z, roll);
  camera.quaternion.copy(qTilt).multiply(qRoll);
  // Title shot: drop the slab below the DOMINATION logotype + tagline so the brass lip never crosses them.
  const titleDrop = (t / TILT) * 0.42 * viewY * z;
  camera.position.set(ox, -Math.sin(t) * CAM_D + oy + titleDrop, Math.cos(t) * CAM_D);
  camera.updateMatrixWorld();
}

export function resize(): void {
  const rect = renderer.domElement.getBoundingClientRect();
  const w = Math.round(rect.width);
  const h = Math.round(rect.height);
  if (w < 2 || h < 2) return;
  const pr = Math.min(1.5, window.devicePixelRatio || 1);
  renderer.setPixelRatio(pr);
  composer.setPixelRatio(pr);
  renderer.setSize(w, h, false);
  composer.setSize(w, h);
  applyBloomLevel();
  fitView(w, h);
  fitInfo.pr = pr;
  zoom = -1; // force updateCamera to rebuild the projection for the new view size
  updateCamera(0, 0);
  crtPass.uniforms.res.value.set(w, h);
}

export function viewInfo(): { css: [number, number]; buffer: [number, number]; pr: number; rolled: boolean; pxPerUnit: number; tilt: number; bloomLevel: number } {
  const b = renderer.getDrawingBufferSize(new THREE.Vector2());
  return { css: [fitInfo.w, fitInfo.h], buffer: [b.x, b.y], pr: fitInfo.pr, rolled: fitInfo.rolled, pxPerUnit: fitInfo.scale, tilt, bloomLevel };
}

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();

// Screen NDC (x right, y up) -> world point on the play plane (z = 0). Exact for any
// tilt (ortho rays are parallel, so intersect the view ray with z = 0); while the duel
// is live tilt is 0 and this reduces to the plain roll rotation.
export function ndcToWorld(nx: number, ny: number): { x: number; y: number } {
  if (tilt === 0) {
    const vx = nx * viewX;
    const vy = ny * viewY;
    const c = Math.cos(roll);
    const s = Math.sin(roll);
    return { x: vx * c - vy * s, y: vx * s + vy * c };
  }
  _o.set(nx * viewX * zoom, ny * viewY * zoom, 0).applyQuaternion(camera.quaternion).add(camera.position);
  _d.set(0, 0, -1).applyQuaternion(camera.quaternion);
  const k = -_o.z / _d.z;
  return { x: _o.x + _d.x * k, y: _o.y + _d.y * k };
}

export function showAttract(on: boolean): void {
  attractGroup.visible = on;
  duelGroup.visible = !on;
}

function clearGroup(g: THREE.Group): void {
  for (const child of [...g.children]) {
    g.remove(child);
    const obj = child as THREE.Line;
    obj.geometry?.dispose();
    (obj.material as THREE.Material)?.dispose();
  }
}

export function buildRound(outline: [number, number][]): void {
  // Round content owns only its geometry; materials are shared, never disposed here.
  for (const child of [...staticGroup.children]) {
    staticGroup.remove(child);
    (child as THREE.Mesh).geometry?.dispose();
  }
  // Country: a slightly lighter felt inlay with a glowing line along its edge.
  try {
    const shape = new THREE.Shape(outline.map(([x, y]) => new THREE.Vector2(x, y)));
    const fill = new THREE.Mesh(new THREE.ShapeGeometry(shape), solid.feltHi);
    fill.position.z = 0.006;
    staticGroup.add(fill);
  } catch { /* leave the felt plain */ }
  const inlay = new THREE.Mesh(ribbonGeo(outline, 0.016, true, 0.011), solid.inlay);
  staticGroup.add(inlay);
}

function writeTrail(slot: MissileSlot, trail: [number, number][], rgb: THREE.Color): void {
  const n = Math.min(trail.length, TRAIL_MAX);
  const off = trail.length - n;
  for (let k = 0; k < n; k++) {
    const p0 = trail[off + Math.max(0, k - 1)];
    const p1 = trail[off + k];
    const p2 = trail[off + Math.min(n - 1, k + 1)];
    let tx = p2[0] - p0[0];
    let ty = p2[1] - p0[1];
    const l = Math.hypot(tx, ty) || 1;
    tx /= l; ty /= l;
    const f = n > 1 ? k / (n - 1) : 1;
    const hw = 0.004 + 0.03 * f;
    slot.trailPos.setXYZ(2 * k, p1[0] - ty * hw, p1[1] + tx * hw, 0.3);
    slot.trailPos.setXYZ(2 * k + 1, p1[0] + ty * hw, p1[1] - tx * hw, 0.3);
    const fade = f * f * 0.9;
    slot.trailCol.setXYZ(2 * k, rgb.r * fade, rgb.g * fade, rgb.b * fade);
    slot.trailCol.setXYZ(2 * k + 1, rgb.r * fade, rgb.g * fade, rgb.b * fade);
  }
  slot.trail.geometry.setDrawRange(0, Math.max(0, n - 1) * 6);
  slot.trailPos.needsUpdate = true;
  slot.trailCol.needsUpdate = true;
}

const cP = new THREE.Color(PAL.p1);
const cL = new THREE.Color(PAL.p2);

function updateTilt(dt: number): void {
  let target = 0;
  if (!REDUCED_MOTION) {
    if (stage === 'attract' || stage === 'offer' || stage === 'over') target = TILT;
    else if (stage === 'intro' && introP !== null) target = TILT * (1 - smooth(introP / 0.8));
  }
  if (stage === 'duel' || stage === 'shock') {
    tilt = 0; // aim / ndcToWorld only ever run flat
  } else if (stage === 'intro') {
    tilt = target; // driven directly by the intro clock
  } else {
    tilt += (target - tilt) * (1 - Math.exp(-dt * 3.5));
    if (Math.abs(target - tilt) < 1e-3) tilt = target;
  }
}

export function drawFrame(s: DuelState | null, reticle: { x: number; y: number } | null, dt: number): void {
  crtPass.uniforms.time.value += dt;

  // Hit-stop: freeze what is DRAWN. The sim keeps ticking in main.ts regardless.
  if (hitStopT > 0 && !document.hidden) {
    hitStopT -= dt;
    perfWindowStart = 0;
    return;
  }

  updateTilt(dt);
  scene.background = stage === 'duel' || stage === 'shock' || (stage === 'intro' && tilt < 0.1) ? bgPlay : bgTitle;

  if (introP !== null) {
    // Zoom past the globe while the country resolves to full size.
    attractGroup.visible = introP < 0.62;
    globe.scale.setScalar(1 + introP * 2.2);
    duelGroup.visible = true;
    const e = easeOutCubic(Math.min(1, introP * 1.25));
    duelGroup.scale.setScalar(0.18 + 0.82 * e);
  } else if (duelGroup.visible) {
    duelGroup.scale.setScalar(1);
    globe.scale.setScalar(1);
  }

  if (attractGroup.visible) {
    globe.rotation.y += dt * 0.45;
  }

  if (s && duelGroup.visible) {
    // Targets: short pillars with bright ringed tops, pulsing ring
    for (let i = 0; i < pool.targets.length; i++) {
      const slot = pool.targets[i];
      const t = s.targets[i];
      slot.group.visible = !!t;
      if (t) {
        slot.group.position.set(t.x, t.y, 0);
        slot.ring.scale.setScalar(TARGET_R * (1 + 0.14 * Math.sin(t.age * 7)));
      }
    }

    // Shields: filled translucent wedge with a bright edge band
    for (const side of ['p', 'l'] as Side[]) {
      const slot = pool.shields[side];
      slot.wedge.visible = slot.edge.visible = true;
      const b = BASE[side];
      slot.wPos.setXYZ(0, b.x, b.y, 0.12);
      for (let i = 0; i < SHIELD_SEGS; i++) {
        const a = s.shield[side] + ((i - 8) / 8) * SHIELD_HALF;
        const [x, y] = shieldPoint(side, a, SHIELD_R);
        slot.wPos.setXYZ(i + 1, x, y, 0.12);
        const [x0, y0] = shieldPoint(side, a, SHIELD_R - 0.014);
        const [x1, y1] = shieldPoint(side, a, SHIELD_R + 0.014);
        slot.ePos.setXYZ(2 * i, x0, y0, 0.13);
        slot.ePos.setXYZ(2 * i + 1, x1, y1, 0.13);
      }
      slot.wPos.needsUpdate = true;
      slot.ePos.needsUpdate = true;
    }

    // Missiles: thick unlit core + halo + ribbon trail, drawn on top
    for (let i = 0; i < pool.missiles.length; i++) {
      const slot = pool.missiles[i];
      const m = s.missiles[i];
      slot.group.visible = slot.trail.visible = !!m;
      if (m) {
        const isP = m.owner === 'p';
        slot.group.position.set(m.x, m.y, 0.3);
        slot.coreP.visible = slot.haloP.visible = isP;
        slot.coreL.visible = slot.haloL.visible = !isP;
        writeTrail(slot, m.trail, isP ? cP : cL);
      }
    }

    // Laser beams
    for (let i = 0; i < pool.beams.length; i++) {
      const slot = pool.beams[i];
      const b = s.beams[i];
      slot.line.visible = !!b;
      if (b) {
        const from = BASE[b.side];
        slot.line.material = b.hit ? mat.white : b.side === 'p' ? mat.p : mat.l;
        slot.pos.setXYZ(0, from.x, from.y, 0.15);
        slot.pos.setXYZ(1, b.x, b.y, 0.15);
        slot.pos.needsUpdate = true;
      }
    }

    // Explosions: expanding rings
    for (let i = 0; i < pool.explosions.length; i++) {
      const obj = pool.explosions[i];
      const e = s.explosions[i];
      obj.visible = !!e;
      if (e) {
        obj.material = e.big ? mat.l : mat.white;
        obj.position.set(e.x, e.y, 0.2);
        obj.scale.setScalar((e.big ? 0.3 : 0.14) * (e.age / 0.5) + 0.02);
      }
    }

    // Player reticle
    if (pool.reticle) {
      pool.reticle.visible = !!reticle;
      if (reticle) pool.reticle.position.set(reticle.x, reticle.y, 0.35);
    }
  } else {
    if (pool.reticle) pool.reticle.visible = false;
    for (const side of ['p', 'l'] as Side[]) pool.shields[side].wedge.visible = pool.shields[side].edge.visible = false;
    for (const t of pool.targets) t.group.visible = false;
    for (const m of pool.missiles) m.group.visible = m.trail.visible = false;
    for (const b of pool.beams) b.line.visible = false;
    for (const e of pool.explosions) e.visible = false;
  }

  // Camera offsets: shock shake (random, existing) + deterministic hit nudge.
  let ox = 0;
  let oy = 0;
  if (shakeT > 0) {
    shakeT -= dt;
    ox = (Math.random() * 2 - 1) * shakeMag * shakeT;
    oy = (Math.random() * 2 - 1) * shakeMag * shakeT;
  }
  if (nudgeT > 0) {
    nudgeT -= dt;
    const k = Math.max(0, nudgeT / 0.2);
    ox += nudgeX * k * k;
    oy += nudgeY * k * k;
  }
  updateCamera(ox, oy);

  if (flashEl) {
    flashEl.style.opacity = flashA > 0.01 ? String(flashA) : '0';
    flashA *= Math.exp(-dt * 14);
  }

  // Don't burn GPU on a hidden window; the sim keeps ticking regardless.
  if (!document.hidden) {
    composer.render();
    watchFrameTime();
  } else {
    perfWindowStart = 0;
  }
}

export function shake(mag: number, dur = 0.6): void {
  shakeMag = mag;
  shakeT = dur;
}

export function setCrt(on: boolean): void {
  crtUser = on;
  crtPass.enabled = crtUser && bloomLevel < 1;
}

export function renderStats(): { geometries: number; textures: number } {
  return {
    geometries: renderer.info.memory.geometries,
    textures: renderer.info.memory.textures,
  };
}
