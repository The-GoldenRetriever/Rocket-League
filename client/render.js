// Three.js renderer: arena, cars, ball, pads, particles, camera. World is z-up, units = uu.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { ARENA, arenaSDF, arenaNormal } from '../shared/arena.js';
import { PHYS, WHEEL_LAYOUT } from '../shared/physics.js';
import { V3 } from '../shared/math.js';

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

export const TEAM_HEX = ['#19e3c4', '#ffa41b'];
// Jump thruster outlets on the car's underside (car frame, relative to the origin).
const THRUSTERS = [[40, 18], [40, -18], [-22, 20], [-22, -20]];
export const TEAM_COLORS = [new THREE.Color(0x19e3c4), new THREE.Color(0xffa41b)];
const BODY_COLORS = [0x0c8c7c, 0xd97a06];
const PAD_COLOR = new THREE.Color(0xb6ff3b);

const { HX, HY, H, CORNER_R, EDGE_R, GOAL_HW, GOAL_H, GOAL_D } = ARENA;
const CORE_HX = HX - EDGE_R, CORE_HY = HY - EDGE_R, CORE_RC = CORNER_R - EDGE_R;

// ─────────────────────────────── Helpers ───────────────────────────────

// Additive cone material that fades from the nozzle (v = 0) to the tip (v = 1).
function flameMaterial(core, edge, opacity) {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    uniforms: { uCore: { value: new THREE.Color(core) }, uEdge: { value: new THREE.Color(edge) }, uOpacity: { value: opacity }, uTime: { value: 0 } },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `uniform vec3 uCore; uniform vec3 uEdge; uniform float uOpacity; uniform float uTime; varying vec2 vUv;
      void main(){
        float along = vUv.y;
        float flicker = 0.8 + 0.2 * sin(uTime * 55.0 + along * 18.0 + vUv.x * 30.0);
        float a = pow(1.0 - along, 1.0) * uOpacity * flicker;
        vec3 c = mix(uCore, uEdge, smoothstep(0.0, 0.65, along));
        gl_FragColor = vec4(c * a * 1.3, a);
      }`,
  });
}

let glowTexCache = null;
function glowSprite() {
  if (glowTexCache) return glowTexCache;
  glowTexCache = canvasTex(64, 64, (ctx, w, h) => {
    const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.3, 'rgba(255,255,255,0.5)'); g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  });
  return glowTexCache;
}

// Boost trail: a camera-facing ribbon through recent exhaust positions that tapers and fades.
class Trail {
  constructor(scene, color, width = 22, life = 0.55, max = 80) {
    this.scene = scene;
    this.width = width;
    this.life = life;
    this.max = max;
    this.pts = [];
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(max * 2 * 3);
    this.alpha = new Float32Array(max * 2);
    const side = new Float32Array(max * 2);
    for (let i = 0; i < max; i++) { side[i * 2] = -1; side[i * 2 + 1] = 1; }
    const idx = [];
    for (let i = 0; i < max - 1; i++) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAlpha', new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
    g.setIndex(idx);
    g.setDrawRange(0, 0);
    this.geo = g;
    this.mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      uniforms: { uColor: { value: color.clone() } },
      vertexShader: `attribute float aAlpha; attribute float aSide; varying float vA; varying float vS;
        void main(){ vA = aAlpha; vS = aSide; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `uniform vec3 uColor; varying float vA; varying float vS;
        void main(){
          float edge = 1.0 - abs(vS);
          float a = vA * smoothstep(0.0, 0.8, edge);
          vec3 c = mix(uColor, vec3(1.0), pow(edge, 6.0) * 0.45);
          gl_FragColor = vec4(c * a, a);
        }`,
    }));
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    scene.add(this.mesh);
  }

  update(dt, head, active, camPos) {
    for (const p of this.pts) p.age += dt;
    while (this.pts.length && this.pts[0].age > this.life) this.pts.shift();
    if (active) {
      const last = this.pts[this.pts.length - 1];
      if (!last || last.pos.distanceToSquared(head) > 9) this.pts.push({ pos: head.clone(), age: 0 });
      else last.pos.copy(head);
      if (this.pts.length > this.max) this.pts.shift();
    }
    const n = this.pts.length;
    if (n < 2) { this.geo.setDrawRange(0, 0); return; }
    const tan = new THREE.Vector3(), view = new THREE.Vector3(), side = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const p = this.pts[i].pos;
      const a = this.pts[Math.min(i + 1, n - 1)].pos, b = this.pts[Math.max(i - 1, 0)].pos;
      tan.subVectors(a, b);
      view.subVectors(camPos, p);
      side.crossVectors(tan, view);
      if (side.lengthSq() < 1e-6) side.set(0, 0, 1);
      const life = 1 - this.pts[i].age / this.life;
      side.normalize().multiplyScalar(this.width * (0.35 + 0.65 * life));
      this.pos.set([p.x - side.x, p.y - side.y, p.z - side.z, p.x + side.x, p.y + side.y, p.z + side.z], i * 6);
      const al = Math.pow(Math.max(life, 0), 1.4) * 0.6;
      this.alpha[i * 2] = al; this.alpha[i * 2 + 1] = al;
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.aAlpha.needsUpdate = true;
    this.geo.setDrawRange(0, (n - 1) * 6);
  }

  clear() { this.pts.length = 0; this.geo.setDrawRange(0, 0); }

  dispose() { this.scene.remove(this.mesh); this.geo.dispose(); this.mesh.material.dispose(); }
}

// Signed angle from a to b around axis (all roughly perpendicular to axis).
function signedAngle(a, b, axis) {
  const c = new THREE.Vector3().crossVectors(a, b);
  return Math.atan2(c.dot(axis), a.dot(b));
}

// Rounded-rectangle outline (CCW) with outward normals and running length.
function contour(hx, hy, r, cornerSegs = 14, edgeStep = 500) {
  const pts = [];
  const centers = [[hx - r, hy - r, 0], [-(hx - r), hy - r, Math.PI / 2], [-(hx - r), -(hy - r), Math.PI], [hx - r, -(hy - r), Math.PI * 1.5]];
  for (let c = 0; c < 4; c++) {
    const [cx, cy, a0] = centers[c];
    for (let i = 0; i <= cornerSegs; i++) {
      const a = a0 + (i / cornerSegs) * Math.PI / 2;
      pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r, nx: Math.cos(a), ny: Math.sin(a) });
    }
    // Straight edge to the next corner, subdivided.
    const [ncx, ncy, na0] = centers[(c + 1) % 4];
    const ax = cx + Math.cos(a0 + Math.PI / 2) * r, ay = cy + Math.sin(a0 + Math.PI / 2) * r;
    const bx = ncx + Math.cos(na0) * r, by = ncy + Math.sin(na0) * r;
    const len = Math.hypot(bx - ax, by - ay), n = Math.max(1, Math.round(len / edgeStep));
    for (let i = 1; i < n; i++) {
      const t = i / n;
      pts.push({ x: ax + (bx - ax) * t, y: ay + (by - ay) * t, nx: Math.cos(a0 + Math.PI / 2), ny: Math.sin(a0 + Math.PI / 2) });
    }
  }
  pts.push({ ...pts[0] });
  let s = 0;
  pts.forEach((p, i) => { if (i) s += Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y); p.s = s; });
  return pts;
}

function roundedRectShape(hx, hy, r) {
  const s = new THREE.Shape();
  s.moveTo(-hx + r, -hy);
  s.lineTo(hx - r, -hy); s.absarc(hx - r, -hy + r, r, -Math.PI / 2, 0, false);
  s.lineTo(hx, hy - r); s.absarc(hx - r, hy - r, r, 0, Math.PI / 2, false);
  s.lineTo(-hx + r, hy); s.absarc(-hx + r, hy - r, r, Math.PI / 2, Math.PI, false);
  s.lineTo(-hx, -hy + r); s.absarc(-hx + r, -hy + r, r, Math.PI, Math.PI * 1.5, false);
  return s;
}

// Sweep a 2D profile [{off, z, v}] along a contour into a surface.
function sweep(cont, profile) {
  const pos = [], uv = [], idx = [];
  const cols = profile.length;
  for (const c of cont) {
    for (const p of profile) {
      pos.push(c.x + c.nx * p.off, c.y + c.ny * p.off, p.z);
      uv.push(c.s, p.v);
    }
  }
  for (let i = 0; i < cont.length - 1; i++) {
    for (let j = 0; j < cols - 1; j++) {
      const a = i * cols + j, b = (i + 1) * cols + j;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function canvasTex(w, h, draw) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// ─────────────────────────────── Particles ───────────────────────────────

class Particles {
  constructor(scene, max = 9000) {
    this.max = max;
    this.next = 0;
    this.pos = new Float32Array(max * 3);
    this.vel = new Float32Array(max * 3);
    this.col = new Float32Array(max * 3);
    this.size = new Float32Array(max);
    this.alpha = new Float32Array(max);
    this.life = new Float32Array(max);
    this.maxLife = new Float32Array(max);
    this.drag = new Float32Array(max);
    this.grav = new Float32Array(max);
    this.grow = new Float32Array(max);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('color', new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('size', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('alpha', new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage));
    this.geo = g;
    this.mat = new THREE.ShaderMaterial({
      uniforms: { uScale: { value: 800 } },
      vertexShader: `
        attribute float size; attribute float alpha; attribute vec3 color;
        varying vec3 vColor; varying float vAlpha; uniform float uScale;
        void main() {
          vColor = color; vAlpha = alpha;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = alpha > 0.0 ? size * uScale / max(-mv.z, 1.0) : 0.0;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        varying vec3 vColor; varying float vAlpha;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          float a = smoothstep(0.5, 0.0, d) * vAlpha;
          gl_FragColor = vec4(vColor * a, a);
        }`,
      blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
    });
    this.points = new THREE.Points(g, this.mat);
    this.points.frustumCulled = false;
    scene.add(this.points);
  }

  emit(x, y, z, vx, vy, vz, color, size, life, drag = 0, grav = 0, grow = 0) {
    const i = this.next;
    this.next = (this.next + 1) % this.max;
    const i3 = i * 3;
    this.pos[i3] = x; this.pos[i3 + 1] = y; this.pos[i3 + 2] = z;
    this.vel[i3] = vx; this.vel[i3 + 1] = vy; this.vel[i3 + 2] = vz;
    this.col[i3] = color.r; this.col[i3 + 1] = color.g; this.col[i3 + 2] = color.b;
    this.size[i] = size; this.life[i] = life; this.maxLife[i] = life;
    this.drag[i] = drag; this.grav[i] = grav; this.grow[i] = grow;
    this.alpha[i] = 1;
  }

  burst(x, y, z, n, speed, color, size, life, opts = {}) {
    for (let k = 0; k < n; k++) {
      const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, r = Math.sqrt(1 - u * u);
      const s = speed * (opts.even ? 1 : 0.3 + Math.random() * 0.7);
      let vx = r * Math.cos(th) * s, vy = r * Math.sin(th) * s, vz = u * s;
      if (opts.up) vz = Math.abs(vz) * opts.up;
      const c = opts.colors ? opts.colors[k % opts.colors.length] : color;
      this.emit(x, y, z, vx, vy, vz, c, size * (0.6 + Math.random() * 0.8), life * (0.5 + Math.random() * 0.5), opts.drag ?? 1.5, opts.grav ?? 0, opts.grow ?? 0);
    }
  }

  update(dt) {
    for (let i = 0; i < this.max; i++) {
      if (this.life[i] <= 0) { if (this.alpha[i] !== 0) this.alpha[i] = 0; continue; }
      this.life[i] -= dt;
      const i3 = i * 3, k = Math.exp(-this.drag[i] * dt);
      this.vel[i3] *= k; this.vel[i3 + 1] *= k; this.vel[i3 + 2] = this.vel[i3 + 2] * k - this.grav[i] * dt;
      this.pos[i3] += this.vel[i3] * dt; this.pos[i3 + 1] += this.vel[i3 + 1] * dt; this.pos[i3 + 2] += this.vel[i3 + 2] * dt;
      this.size[i] += this.grow[i] * dt;
      this.alpha[i] = Math.max(0, this.life[i] / this.maxLife[i]);
    }
    const a = this.geo.attributes;
    a.position.needsUpdate = a.color.needsUpdate = a.size.needsUpdate = a.alpha.needsUpdate = true;
  }
}

// ─────────────────────────────── Car model ───────────────────────────────

function extrude(points, depth, bevel = 2) {
  const s = new THREE.Shape();
  s.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) s.lineTo(points[i][0], points[i][1]);
  s.closePath();
  const g = new THREE.ExtrudeGeometry(s, { depth, bevelEnabled: bevel > 0, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 2, curveSegments: 4 });
  g.rotateX(Math.PI / 2);
  g.translate(0, depth / 2, 0);
  return g;
}

function buildCar(team) {
  const root = new THREE.Group();
  const accent = TEAM_COLORS[team];
  // Clearcoated metallic paint picks up the stadium reflections.
  // Roughness stays ≥ ~0.12: mirror-smooth highlights overflow the HDR buffer on some GPUs.
  const bodyMat = new THREE.MeshPhysicalMaterial({ color: BODY_COLORS[team], metalness: 0.6, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.14, envMapIntensity: 1.3 });
  const darkMat = new THREE.MeshPhysicalMaterial({ color: 0x15171d, metalness: 0.5, roughness: 0.45, clearcoat: 0.4, clearcoatRoughness: 0.2, envMapIntensity: 0.8 });
  const glassMat = new THREE.MeshPhysicalMaterial({ color: 0x08111e, metalness: 0.3, roughness: 0.14, clearcoat: 1, clearcoatRoughness: 0.12, envMapIntensity: 1.8, emissive: accent, emissiveIntensity: 0.06 });
  const glowMat = new THREE.MeshStandardMaterial({ color: accent, emissive: accent, emissiveIntensity: 1.6 });
  const headMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xeaf6ff, emissiveIntensity: 2.2 });
  const tailMat = new THREE.MeshStandardMaterial({ color: 0xff2040, emissive: 0xff2040, emissiveIntensity: 1.8 });

  // Wedge body (side profile: x = length, y = height).
  const body = new THREE.Mesh(extrude([[-60, -14], [54, -14], [64, -6], [60, 0], [40, 5], [-56, 9], [-62, 2]], 80), bodyMat);
  body.castShadow = true;
  root.add(body);
  // Cabin.
  const cabin = new THREE.Mesh(extrude([[24, 4], [2, 19], [-30, 20], [-50, 8]], 62, 3), glassMat);
  cabin.castShadow = true;
  root.add(cabin);
  // Roof scoop and side pods.
  const scoop = new THREE.Mesh(new THREE.BoxGeometry(22, 26, 5), bodyMat);
  scoop.position.set(-14, 0, 22.5);
  root.add(scoop);
  for (const s of [-1, 1]) {
    const pod = new THREE.Mesh(extrude([[30, -12], [-48, -12], [-52, 0], [20, 0]], 8, 1), darkMat);
    pod.position.y = s * 43;
    root.add(pod);
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(84, 1.5, 3), glowMat);
    stripe.position.set(-6, s * 44.5, -3);
    root.add(stripe);
    const head = new THREE.Mesh(new THREE.BoxGeometry(3, 12, 3), headMat);
    head.position.set(61, s * 27, -3);
    root.add(head);
    const tail = new THREE.Mesh(new THREE.BoxGeometry(2, 16, 3), tailMat);
    tail.position.set(-63, s * 26, 3);
    root.add(tail);
    const strut = new THREE.Mesh(new THREE.BoxGeometry(4, 3, 12), darkMat);
    strut.position.set(-56, s * 24, 14);
    root.add(strut);
  }
  // Rear wing and front splitter.
  const wing = new THREE.Mesh(new THREE.BoxGeometry(14, 90, 2.5), bodyMat);
  wing.position.set(-58, 0, 21);
  wing.castShadow = true;
  root.add(wing);
  const wingEdge = new THREE.Mesh(new THREE.BoxGeometry(2, 90, 3), glowMat);
  wingEdge.position.set(-65, 0, 21);
  root.add(wingEdge);
  const splitter = new THREE.Mesh(new THREE.BoxGeometry(14, 88, 2), darkMat);
  splitter.position.set(58, 0, -15);
  root.add(splitter);
  // Exhaust and boost flame.
  const nozzle = new THREE.Mesh(new THREE.CylinderGeometry(7, 9, 10, 14, 1, true), darkMat);
  nozzle.rotation.z = Math.PI / 2;
  nozzle.position.set(-64, 0, -3);
  root.add(nozzle);
  // Boost flame: layered additive cones (white-hot core → team colour), fading to the tip.
  const flame = new THREE.Group();
  flame.visible = false;
  root.add(flame);
  const flameMats = [];
  const warm = accent.clone().lerp(new THREE.Color(0xffffff), 0.45).getHex();
  for (const [radius, length, core, opacity] of [[10, 95, 0xffffff, 0.95], [17, 165, warm, 0.75], [27, 240, accent.getHex(), 0.55]]) {
    const mat = flameMaterial(core, accent, opacity);
    const cone = new THREE.Mesh(new THREE.ConeGeometry(radius, length, 16, 1, true), mat);
    cone.rotation.z = Math.PI / 2;
    cone.position.set(-64 - length / 2, 0, -3);
    flame.add(cone);
    flameMats.push(mat);
  }
  const nozzleGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowSprite(), color: accent.clone().lerp(new THREE.Color(0xffffff), 0.4), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
  nozzleGlow.position.set(-68, 0, -3);
  nozzleGlow.scale.set(66, 66, 1);
  flame.add(nozzleGlow);

  // Wheels.
  // Rounded tyres (torus), spoked rims and a glowing hub.
  const tireGeo = new THREE.TorusGeometry(11, 5.5, 12, 28).rotateX(Math.PI / 2);
  const rimGeo = new THREE.CylinderGeometry(10.5, 10.5, 9, 5);
  const hubGeo = new THREE.CylinderGeometry(3.5, 3.5, 10, 12);
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x0c0c0f, roughness: 0.85, envMapIntensity: 0.3 });
  const rimMat = new THREE.MeshPhysicalMaterial({ color: 0xb8c2d6, metalness: 1, roughness: 0.2, clearcoat: 0.6, clearcoatRoughness: 0.18, envMapIntensity: 1.6 });
  const hubMat = new THREE.MeshStandardMaterial({ color: accent, emissive: accent, emissiveIntensity: 1.6 });
  const archGeo = new THREE.TorusGeometry(19.5, 3.2, 6, 18, Math.PI).rotateX(Math.PI / 2);
  // Everything built so far is modelled around the hitbox centre; shift it onto the offset hitbox.
  const shell = new THREE.Group();
  const ho = PHYS.HITBOX_OFFSET;
  shell.position.set(ho.x, ho.y, ho.z);
  for (const ch of [...root.children]) shell.add(ch);
  root.add(shell);
  const wheels = [];
  WHEEL_LAYOUT.forEach((wl, i) => {
    const x = wl.x, y = wl.y + Math.sign(wl.y) * (i < 2 ? 10 : 7.5);
    const steer = new THREE.Group();
    steer.position.set(x, y, wl.z - 26.755);
    steer.scale.setScalar(wl.radius / 16.5);
    const spin = new THREE.Group();
    const tire = new THREE.Mesh(tireGeo, tireMat);
    const rim = new THREE.Mesh(rimGeo, rimMat);
    tire.castShadow = true;
    spin.add(tire, rim, new THREE.Mesh(hubGeo, hubMat));
    steer.add(spin);
    root.add(steer);
    wheels.push({ steer, spin, front: i < 2, radius: wl.radius, hardZ: wl.z });
  });
  // Wheel arches over each wheel.
  for (const w of wheels) {
    const arch = new THREE.Mesh(archGeo, darkMat);
    arch.position.copy(w.steer.position);
    arch.scale.setScalar(w.radius / 15);
    arch.position.y += Math.sign(arch.position.y) * 3;
    root.add(arch);
  }
  // Team-coloured underglow on the ground beneath the car.
  const glowTex = canvasTex(128, 128, (ctx, w, h) => {
    const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    g.addColorStop(0, 'rgba(255,255,255,0.9)'); g.addColorStop(0.45, 'rgba(255,255,255,0.35)'); g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  });
  const under = new THREE.Mesh(new THREE.PlaneGeometry(190, 130), new THREE.MeshBasicMaterial({
    map: glowTex, color: accent, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  under.position.set(8, 0, 1.5 - PHYS.RIDE);
  under.renderOrder = 2;
  root.add(under);
  return { root, wheels, flame, flameMats, under, spinAngle: 0 };
}

// ─────────────────────────────── Renderer ───────────────────────────────

export class Renderer {
  constructor(canvas, settings) {
    this.settings = settings;
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.localClippingEnabled = true;
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0x0a0716, 14000, 40000);
    this.camera = new THREE.PerspectiveCamera(100, 1, 10, 60000);
    this.camera.position.set(0, -7000, 2200);
    this.camera.lookAt(0, 0, 0);
    this.time = 0;
    this.cars = new Map();        // id -> { mesh, prevPos, prevQuat, team }
    this.prevBall = new THREE.Vector3();
    this.corr = new Map();        // id -> { p: Vector3, q: Quaternion }
    this.shake = 0;
    this.camState = { offset: null, up: new THREE.Vector3(0, 0, 1), ballCamBlend: 1, look: new THREE.Vector3() };
    this.goalFx = [];

    this.buildLights();
    this.buildSky();
    this.buildArena();
    this.buildGoals();
    this.buildStands();
    this.buildBall();
    this.buildPads();
    this.buildSkyline();
    this.buildBeams();
    this.buildDust();
    this.buildEnvironment();
    this.particles = new Particles(this.scene);

    // Post: HDR scene (multisampled) → bloom → vignette/grade → tone map.
    this.sceneTarget = new THREE.WebGLRenderTarget(16, 16, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(this.renderer, this.sceneTarget);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    // Guard: cap extreme HDR values and drop NaN/Inf before bloom can smear them over the screen.
    this.composer.addPass(new ShaderPass({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv;
        void main(){
          vec4 c = texture2D(tDiffuse, vUv);
          if (any(isnan(c))) c = vec4(0.0, 0.0, 0.0, 1.0);
          gl_FragColor = clamp(c, 0.0, 48.0);
        }`,
    }));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.6, 0.5, 0.8);
    this.composer.addPass(this.bloom);
    this.grade = new ShaderPass({
      uniforms: { tDiffuse: { value: null }, uVignette: { value: 0.32 }, uSat: { value: 1.12 } },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `uniform sampler2D tDiffuse; uniform float uVignette; uniform float uSat; varying vec2 vUv;
        void main(){
          vec4 c = texture2D(tDiffuse, vUv);
          float l = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
          c.rgb = mix(vec3(l), c.rgb, uSat);
          vec2 d = vUv - 0.5;
          c.rgb *= 1.0 - uVignette * smoothstep(0.25, 0.75, length(d * vec2(1.15, 1.0)));
          gl_FragColor = c;
        }`,
    });
    this.composer.addPass(this.grade);
    this.composer.addPass(new OutputPass());

    this.applyQuality();
    window.addEventListener('resize', () => this.resize());
    this.resize();
  }

  applyQuality() {
    const q = this.settings.quality;
    this.pixelRatio = Math.min(window.devicePixelRatio || 1, q === 'high' ? 1.75 : q === 'medium' ? 1.25 : 0.85);
    this.useBloom = q !== 'low';
    this.sceneTarget.samples = q === 'high' ? 4 : q === 'medium' ? 2 : 0;
    this.sun.castShadow = q !== 'low';
    this.renderer.shadowMap.enabled = q !== 'low';
    const size = q === 'high' ? 4096 : 2048;
    if (this.sun.shadow.mapSize.x !== size) {
      this.sun.shadow.mapSize.set(size, size);
      if (this.sun.shadow.map) { this.sun.shadow.map.dispose(); this.sun.shadow.map = null; }
    }
    this.crowd.visible = q !== 'low';
    this.dust.visible = q !== 'low';
    for (const b of this.beams) b.visible = q !== 'low';
    this.resize();
  }

  resize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setPixelRatio(this.pixelRatio || 1);
    this.renderer.setSize(w, h, false);
    this.composer.setPixelRatio(this.pixelRatio || 1);
    this.composer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    this.particles.mat.uniforms.uScale.value = (h * this.pixelRatio) / (2 * Math.tan(fovRad / 2));
  }

  buildLights() {
    this.scene.add(new THREE.HemisphereLight(0x8fb4ff, 0x1a1030, 0.9));
    const sun = new THREE.DirectionalLight(0xfff1e0, 2.0);
    sun.position.set(800, -1200, 6000);
    sun.target.position.set(0, 0, 0);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera;
    sc.left = -HX - 200; sc.right = HX + 200; sc.top = HY + 1200; sc.bottom = -HY - 1200;
    sc.near = 100; sc.far = 9000;
    sun.shadow.bias = -0.0005;
    sun.shadow.normalBias = 2;
    this.scene.add(sun, sun.target);
    this.sun = sun;
    // Goal glow lights.
    for (const team of [0, 1]) {
      const l = new THREE.PointLight(TEAM_COLORS[team], 2.2, 2600, 1.6);
      l.position.set(0, (team === 0 ? -1 : 1) * (HY + GOAL_D * 0.5), GOAL_H * 0.6);
      this.scene.add(l);
    }
  }

  // Reflections: a small night scene (sky, stadium lamps, team glows) baked into a PMREM map.
  buildEnvironment() {
    const env = new THREE.Scene();
    env.add(new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), new THREE.ShaderMaterial({
      side: THREE.BackSide,
      vertexShader: `varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `varying vec3 vDir;
        void main(){
          float h = vDir.z;
          vec3 c = mix(vec3(0.5, 0.16, 0.32), vec3(0.06, 0.04, 0.16), smoothstep(-0.05, 0.3, h));
          c = mix(c, vec3(0.01, 0.015, 0.05), smoothstep(0.3, 0.9, h));
          c = mix(c, vec3(0.03, 0.03, 0.05), smoothstep(0.0, -0.4, h));
          gl_FragColor = vec4(c, 1.0);
        }`,
    })));
    const lamp = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xfff2dd).multiplyScalar(14) });
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(16, 4, 7), lamp);
      m.position.set(sx * 40, sy * 46, 55);
      m.lookAt(0, 0, 0);
      env.add(m);
    }
    for (const team of [0, 1]) {
      const glow = new THREE.Mesh(new THREE.BoxGeometry(70, 3, 6), new THREE.MeshBasicMaterial({ color: TEAM_COLORS[team].clone().multiplyScalar(3) }));
      glow.position.set(0, team === 0 ? -60 : 60, 4);
      env.add(glow);
    }
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(env, 0.03).texture;
    pmrem.dispose();
  }

  // Distant city skyline with lit windows, and a moon.
  buildSkyline() {
    const win = canvasTex(64, 128, (ctx, w, h) => {
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
      for (let y = 4; y < h - 4; y += 6) for (let x = 3; x < w - 3; x += 5) {
        if (Math.random() < 0.38) {
          const warm = Math.random() < 0.7;
          ctx.fillStyle = warm ? `rgba(255,${190 + Math.random() * 50},${110 + Math.random() * 60},${0.5 + Math.random() * 0.5})` : 'rgba(150,200,255,0.8)';
          ctx.fillRect(x, y, 3, 3);
        }
      }
    });
    win.wrapS = win.wrapT = THREE.RepeatWrapping;
    const n = 220;
    const mat = new THREE.MeshStandardMaterial({ color: 0x07070f, roughness: 0.9, emissive: 0xffffff, emissiveMap: win, emissiveIntensity: 0.9, fog: false });
    const city = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), mat, n);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), p = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.02;
      const r = 26000 + Math.random() * 9000;
      const hgt = 1500 + Math.pow(Math.random(), 2.2) * 9000;
      sc.set(900 + Math.random() * 1600, 900 + Math.random() * 1600, hgt);
      p.set(Math.cos(a) * r, Math.sin(a) * r, hgt / 2 - 60);
      q.setFromAxisAngle(new THREE.Vector3(0, 0, 1), a + Math.random());
      city.setMatrixAt(i, m.compose(p, q, sc));
    }
    this.scene.add(city);
    const moonTex = canvasTex(256, 256, (ctx, w, h) => {
      const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
      g.addColorStop(0, 'rgba(255,250,235,1)'); g.addColorStop(0.18, 'rgba(255,245,225,1)');
      g.addColorStop(0.22, 'rgba(200,190,255,0.35)'); g.addColorStop(1, 'rgba(120,100,200,0)');
      ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    });
    const moon = new THREE.Sprite(new THREE.SpriteMaterial({ map: moonTex, fog: false, depthWrite: false, blending: THREE.AdditiveBlending }));
    moon.position.set(-22000, 30000, 17000);
    moon.scale.set(9000, 9000, 1);
    this.scene.add(moon);
  }

  // Soft volumetric beams from the four light towers onto the pitch.
  buildBeams() {
    this.beams = [];
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `varying vec2 vUv;
        void main(){
          float along = vUv.y;                 // 1 at the lamp, 0 at the pitch
          float edge = sin(vUv.x * 3.14159);
          float a = pow(along, 1.6) * edge * 0.05;
          gl_FragColor = vec4(vec3(1.0, 0.95, 0.85) * a, a);
        }`,
    });
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      const from = new THREE.Vector3(sx * (HX + 3600), sy * (HY + 3800), 6100);
      const to = new THREE.Vector3(sx * 900, sy * 1600, 0);
      const len = from.distanceTo(to);
      const geo = new THREE.CylinderGeometry(260, 2600, len, 24, 1, true);
      const beam = new THREE.Mesh(geo, mat);
      beam.position.copy(from).add(to).multiplyScalar(0.5);
      beam.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), from.clone().sub(to).normalize());
      beam.renderOrder = 3;
      this.scene.add(beam);
      this.beams.push(beam);
    }
  }

  // Slowly drifting motes in the arena air, catching the light.
  buildDust() {
    const n = 900, pos = new Float32Array(n * 3), seed = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      pos[i * 3] = (Math.random() * 2 - 1) * (HX - 200);
      pos[i * 3 + 1] = (Math.random() * 2 - 1) * (HY - 200);
      pos[i * 3 + 2] = 80 + Math.random() * (H - 200);
      seed[i] = Math.random() * 100;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('seed', new THREE.BufferAttribute(seed, 1));
    this.dustMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 } },
      vertexShader: `attribute float seed; uniform float uTime; varying float vA;
        void main(){
          vec3 p = position + vec3(sin(uTime * 0.13 + seed) * 120.0, cos(uTime * 0.11 + seed * 1.3) * 120.0, sin(uTime * 0.2 + seed * 0.7) * 60.0);
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          vA = 0.35 + 0.35 * sin(uTime * 1.7 + seed * 5.0);
          gl_PointSize = clamp(9000.0 / -mv.z, 1.0, 6.0);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `varying float vA;
        void main(){ float d = length(gl_PointCoord - 0.5); float a = smoothstep(0.5, 0.0, d) * vA * 0.5; gl_FragColor = vec4(vec3(0.75, 0.85, 1.0) * a, a); }`,
    });
    this.dust = new THREE.Points(g, this.dustMat);
    this.dust.frustumCulled = false;
    this.scene.add(this.dust);
  }

  buildSky() {
    const geo = new THREE.SphereGeometry(50000, 32, 16);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: {},
      vertexShader: `varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `varying vec3 vDir;
        void main(){
          float h = vDir.z;
          vec3 top = vec3(0.012, 0.02, 0.07), mid = vec3(0.09, 0.04, 0.2), hor = vec3(0.55, 0.18, 0.35);
          vec3 c = mix(hor, mid, smoothstep(-0.02, 0.18, h));
          c = mix(c, top, smoothstep(0.18, 0.7, h));
          gl_FragColor = vec4(c, 1.0);
        }`,
    });
    this.scene.add(new THREE.Mesh(geo, mat));
    // Stars.
    const n = 1500, pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const th = Math.random() * Math.PI * 2, z = 0.15 + Math.random() * 0.85, r = Math.sqrt(1 - z * z);
      pos.set([Math.cos(th) * r * 45000, Math.sin(th) * r * 45000, z * 45000], i * 3);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.scene.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0xdfe8ff, size: 2, sizeAttenuation: false, fog: false })));
    // Ground outside the stadium.
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(120000, 120000), new THREE.MeshStandardMaterial({ color: 0x07060d, roughness: 1 }));
    ground.position.z = -60;
    this.scene.add(ground);
  }

  buildArena() {
    // Floor with procedural markings.
    const W = 1024, Hc = Math.round(W * CORE_HY / CORE_HX);
    const toC = (x, y) => [(x + CORE_HX) / (2 * CORE_HX) * W, (1 - (y + CORE_HY) / (2 * CORE_HY)) * Hc];
    const sc = W / (2 * CORE_HX);
    const drawLines = (ctx, glow) => {
      ctx.lineCap = 'round';
      const line = (w, color) => { ctx.strokeStyle = color; ctx.lineWidth = w * sc; };
      const white = glow ? 'rgba(255,255,255,0.95)' : 'rgba(220,235,255,0.6)';
      // Centre line + hexagon.
      line(16, white);
      ctx.beginPath(); let [x0, y0] = toC(-CORE_HX, 0), [x1, y1] = toC(CORE_HX, 0); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
      ctx.beginPath();
      for (let i = 0; i <= 6; i++) {
        const a = Math.PI / 6 + i * Math.PI / 3;
        const [px, py] = toC(Math.cos(a) * 900, Math.sin(a) * 900);
        i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
      }
      ctx.stroke();
      // Team zones: arcs and chevrons.
      for (const team of [0, 1]) {
        const sgn = team === 0 ? -1 : 1;
        const col = TEAM_HEX[team];
        line(20, glow ? col : col + '99');
        const [cx, cy] = toC(0, sgn * CORE_HY);
        ctx.beginPath(); ctx.arc(cx, cy, 2000 * sc, 0, Math.PI * 2); ctx.stroke();
        line(12, glow ? col : col + '77');
        ctx.beginPath(); ctx.arc(cx, cy, 1150 * sc, 0, Math.PI * 2); ctx.stroke();
        for (let k = 0; k < 3; k++) {
          const yy = sgn * (1600 + k * 260);
          const [ax, ay] = toC(-420, yy - sgn * 200), [bx, by] = toC(0, yy), [ccx, ccy] = toC(420, yy - sgn * 200);
          ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.lineTo(ccx, ccy); ctx.stroke();
        }
      }
      // Boundary.
      line(10, glow ? 'rgba(255,255,255,0.5)' : 'rgba(200,220,255,0.3)');
      ctx.beginPath();
      const m = 140 * sc, rr = CORE_RC * sc;
      ctx.roundRect(m, m, W - 2 * m, Hc - 2 * m, rr);
      ctx.stroke();
    };
    const map = canvasTex(W, Hc, (ctx, w, h) => {
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, '#2a1a0c'); g.addColorStop(0.42, '#121520'); g.addColorStop(0.58, '#121520'); g.addColorStop(1, '#0a2422');
      ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
      // Hex tiles.
      ctx.strokeStyle = 'rgba(255,255,255,0.045)'; ctx.lineWidth = 1.2;
      const R = 18;
      for (let row = 0; row * R * 1.5 < h + R; row++) {
        for (let col = 0; col * R * Math.sqrt(3) < w + R; col++) {
          const cx = col * R * Math.sqrt(3) + (row % 2) * R * Math.sqrt(3) / 2, cy = row * R * 1.5;
          ctx.beginPath();
          for (let i = 0; i <= 6; i++) { const a = Math.PI / 6 + i * Math.PI / 3; const px = cx + Math.cos(a) * R, py = cy + Math.sin(a) * R; i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); }
          ctx.stroke();
        }
      }
      drawLines(ctx, false);
      ctx.save();
      ctx.translate(w / 2, h / 2);
      ctx.fillStyle = 'rgba(255,255,255,0.07)';
      ctx.font = `bold ${Math.round(w * 0.05)}px sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('BOOSTER BALL', 0, 0);
      ctx.restore();
    });
    const emissive = canvasTex(W, Hc, (ctx, w, h) => { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h); drawLines(ctx, true); });
    const floorGeo = new THREE.ShapeGeometry(roundedRectShape(CORE_HX, CORE_HY, CORE_RC), 24);
    const p = floorGeo.attributes.position, uv = floorGeo.attributes.uv;
    for (let i = 0; i < p.count; i++) uv.setXY(i, (p.getX(i) + CORE_HX) / (2 * CORE_HX), (p.getY(i) + CORE_HY) / (2 * CORE_HY));
    const floor = new THREE.Mesh(floorGeo, new THREE.MeshStandardMaterial({
      map, emissiveMap: emissive, emissive: 0xffffff, emissiveIntensity: 0.55, roughness: 0.34, metalness: 0.35, envMapIntensity: 0.75,
    }));
    floor.receiveShadow = true;
    this.scene.add(floor);

    // Walls + ceiling: one swept surface with a force-field shader.
    const cont = contour(CORE_HX, CORE_HY, CORE_RC);
    const prof = [];
    const segs = 10;
    let v = 0, last = null;
    const pushP = (off, z) => { if (last) v += Math.hypot(off - last[0], z - last[1]); prof.push({ off, z, v }); last = [off, z]; };
    for (let i = 0; i <= segs; i++) { const t = (i / segs) * Math.PI / 2; pushP(EDGE_R * Math.sin(t), EDGE_R - EDGE_R * Math.cos(t)); }
    for (let i = 1; i <= 4; i++) pushP(EDGE_R, EDGE_R + (H - 2 * EDGE_R) * i / 4);
    for (let i = 1; i <= segs; i++) { const t = (i / segs) * Math.PI / 2; pushP(EDGE_R * Math.cos(t), H - EDGE_R + EDGE_R * Math.sin(t)); }
    this.wallMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      uniforms: { uTeal: { value: TEAM_COLORS[0] }, uAmber: { value: TEAM_COLORS[1] }, uTime: { value: 0 } },
      vertexShader: `varying vec3 vW; varying vec2 vUv;
        void main(){ vUv = uv; vec4 w = modelMatrix * vec4(position,1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: `uniform vec3 uTeal; uniform vec3 uAmber; uniform float uTime; varying vec3 vW; varying vec2 vUv;
        void main(){
          if (abs(vW.x) < ${GOAL_HW.toFixed(1)} && vW.z < ${GOAL_H.toFixed(1)} && abs(vW.y) > ${(HY - EDGE_R - 4).toFixed(1)}) discard;
          vec3 team = mix(uTeal, uAmber, smoothstep(-1800.0, 1800.0, vW.y));
          float h = clamp(vW.z / ${H.toFixed(1)}, 0.0, 1.0);
          vec2 g = abs(fract(vUv / vec2(400.0, 200.0)) - 0.5);
          float line = smoothstep(0.475, 0.5, max(g.x, g.y));
          float scan = 0.5 + 0.5 * sin(vUv.y * 0.03 - uTime * 2.0);
          vec3 col = vec3(0.015, 0.02, 0.045) + team * 0.10 * (1.0 - h);
          col += team * line * (0.55 - 0.35 * h) * (0.8 + 0.2 * scan);
          float stripe = smoothstep(10.0, 0.0, abs(vW.z - 330.0));
          col += team * stripe * 1.4;
          float a = mix(0.95, 0.18, smoothstep(0.12, 0.75, h)) + line * 0.25;
          gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
        }`,
    });
    const walls = new THREE.Mesh(sweep(cont, prof), this.wallMat);
    walls.renderOrder = 1;
    this.scene.add(walls);
    const ceil = new THREE.Mesh(new THREE.ShapeGeometry(roundedRectShape(CORE_HX, CORE_HY, CORE_RC), 16), this.wallMat);
    ceil.position.z = H;
    ceil.renderOrder = 1;
    this.scene.add(ceil);
  }

  // Goal interior surface (same shape the physics uses): straight floor, sides and roof from
  // the mouth, curving into the back wall as mitred quarter-pipes. Built for the +y goal.
  goalInteriorGeometry() {
    const r = ARENA.GOAL_ROUND, W = GOAL_HW, G = GOAL_H, back = HY + GOAL_D;
    const center = new THREE.Vector3(0, (HY + back) / 2, G / 2);
    // Rectangle edges in the (x, z) plane with inward normals: floor, right, roof, left.
    const pts = [[-W, 0], [W, 0], [W, G], [-W, G]];
    const nrm = [[0, 1], [-1, 0], [0, -1], [1, 0]];
    const ARC = 12, U = 10;
    const parts = { floor: [], net: [] };
    const tri = (out, a, b, c) => {
      // Wind every triangle so its normal faces into the goal.
      const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
      if (n.dot(new THREE.Vector3().subVectors(center, a)) < 0) out.push(a, c, b); else out.push(a, b, c);
    };
    for (let e = 0; e < 4; e++) {
      const A = pts[e], B = pts[(e + 1) % 4], m = nrm[e], mA = nrm[(e + 3) % 4], mB = nrm[(e + 1) % 4];
      // Profile stations (inset s, depth y). The floor also runs forward through the goal mouth.
      const st = [{ s: 0, y: e === 0 ? HY - EDGE_R - 4 : HY }, { s: 0, y: back - r }];
      for (let k = 1; k <= ARC; k++) {
        const th = (k / ARC) * Math.PI / 2;
        st.push({ s: r - r * Math.cos(th), y: back - r + r * Math.sin(th) });
      }
      const at = (u, { s, y }) => {
        const ax = A[0] + (m[0] + mA[0]) * s, az = A[1] + (m[1] + mA[1]) * s;
        const bx = B[0] + (m[0] + mB[0]) * s, bz = B[1] + (m[1] + mB[1]) * s;
        return new THREE.Vector3(ax + (bx - ax) * u, y, az + (bz - az) * u);
      };
      const out = e === 0 ? parts.floor : parts.net;
      for (let j = 0; j < st.length - 1; j++) {
        for (let i = 0; i < U; i++) {
          const a = at(i / U, st[j]), b = at((i + 1) / U, st[j]), c = at((i + 1) / U, st[j + 1]), d = at(i / U, st[j + 1]);
          tri(out, a, b, c); tri(out, a, c, d);
        }
      }
    }
    // Flat back panel inside the curves.
    const bp = [[-W + r, r], [W - r, r], [W - r, G - r], [-W + r, G - r]].map(([x, z]) => new THREE.Vector3(x, back, z));
    tri(parts.net, bp[0], bp[1], bp[2]); tri(parts.net, bp[0], bp[2], bp[3]);
    const make = (list, tile = 0) => {
      const g = new THREE.BufferGeometry().setFromPoints(list);
      g.computeVertexNormals();
      // World-space UVs so a tiling texture lines up across the curves.
      if (tile) g.setAttribute('uv', new THREE.Float32BufferAttribute(list.flatMap((v) => [v.x / tile, (v.y + v.z) / tile]), 2));
      return g;
    };
    // Side panels beside the mouth, where the arena's floor curve meets the opening.
    const cheek = [];
    for (const sx of [-1, 1]) {
      const N = 16, ring = [];
      for (let k = 0; k <= N; k++) {
        const ph = (k / N) * Math.PI / 2;
        ring.push(new THREE.Vector3(sx * W, HY - EDGE_R + EDGE_R * Math.sin(ph), EDGE_R - EDGE_R * Math.cos(ph)));
      }
      const corner = new THREE.Vector3(sx * W, HY, 0);
      for (let k = 0; k < N; k++) cheek.push(corner, ring[k], ring[k + 1]);
    }
    return { floor: make(parts.floor, 360), net: make(parts.net), cheek: make(cheek) };
  }

  buildGoals() {
    const geo = this.goalInteriorGeometry();
    const hexTex = canvasTex(256, 222, (ctx, w, h) => {
      ctx.fillStyle = '#161b27'; ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = 'rgba(255,255,255,0.09)'; ctx.lineWidth = 3;
      const R = 64;
      for (const [cx, cy] of [[0, 0], [w, 0], [w / 2, h / 2], [0, h], [w, h]]) {
        ctx.beginPath();
        for (let i = 0; i <= 6; i++) { const a = i * Math.PI / 3; const px = cx + Math.cos(a) * R, py = cy + Math.sin(a) * R; i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); }
        ctx.stroke();
      }
    });
    hexTex.wrapS = hexTex.wrapT = THREE.RepeatWrapping;
    for (const team of [0, 1]) {
      const sgn = team === 0 ? -1 : 1;
      const col = TEAM_COLORS[team];
      const grp = new THREE.Group();
      // Solid curved floor (fades into the field at the goal mouth).
      const floorMat = new THREE.MeshStandardMaterial({
        map: hexTex, color: 0x9aa4b8, emissive: col, emissiveIntensity: 0.04, roughness: 0.45, metalness: 0.2, envMapIntensity: 0.45, side: THREE.DoubleSide,
      });
      const floor = new THREE.Mesh(geo.floor, floorMat);
      floor.scale.y = sgn;
      floor.receiveShadow = true;
      grp.add(floor);
      // Curved net shell: hex mesh glow that brightens toward the back of the goal.
      const netMat = new THREE.ShaderMaterial({
        transparent: true, side: THREE.DoubleSide, depthWrite: false,
        uniforms: { uCol: { value: col }, uTime: { value: 0 } },
        vertexShader: `varying vec3 vW; varying vec3 vN;
          void main(){ vec4 w = modelMatrix * vec4(position,1.0); vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal);
            gl_Position = projectionMatrix * viewMatrix * w; }`,
        fragmentShader: `uniform vec3 uCol; uniform float uTime; varying vec3 vW; varying vec3 vN;
          float hexLine(vec2 p) {
            p /= 46.0;
            vec2 r = vec2(1.0, 1.7320508);
            vec2 h = r * 0.5;
            vec2 a = mod(p, r) - h, b = mod(p - h, r) - h;
            vec2 g = dot(a, a) < dot(b, b) ? a : b;
            vec2 ag = abs(g);
            float d = max(dot(ag, normalize(vec2(1.0, 1.7320508))), ag.x);
            return smoothstep(0.42, 0.5, d);
          }
          void main(){
            vec3 n = abs(vN);
            // Triplanar hex pattern so it wraps cleanly around the curves.
            float l = hexLine(vW.yz) * n.x + hexLine(vW.xz) * n.y + hexLine(vW.xy) * n.z;
            float depth = clamp((abs(vW.y) - ${HY.toFixed(1)}) / ${GOAL_D.toFixed(1)}, 0.0, 1.0);
            float pulse = 0.85 + 0.15 * sin(uTime * 2.5 - depth * 6.0);
            vec3 c = uCol * (0.12 + depth * 0.25 + l * (1.1 + depth) * pulse);
            gl_FragColor = vec4(c, 0.18 + depth * 0.2 + l * 0.6);
          }`,
      });
      const net = new THREE.Mesh(geo.net, netMat);
      net.scale.y = sgn;
      net.renderOrder = 2;
      grp.add(net);
      const cheek = new THREE.Mesh(geo.cheek, new THREE.MeshStandardMaterial({ color: 0x0a0d16, emissive: col, emissiveIntensity: 0.25, roughness: 0.6, side: THREE.DoubleSide }));
      cheek.scale.y = sgn;
      grp.add(cheek);
      this.netMats = this.netMats || [];
      this.netMats.push(netMat);
      // Frame.
      const frameMat = new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 1.3, metalness: 0.5, roughness: 0.3 });
      for (const sx of [-1, 1]) {
        const post = new THREE.Mesh(new THREE.CylinderGeometry(20, 20, GOAL_H, 20).rotateX(Math.PI / 2), frameMat);
        post.position.set(sx * (GOAL_HW + 18), sgn * (HY - 6), GOAL_H / 2);
        grp.add(post);
      }
      const bar = new THREE.Mesh(new THREE.CylinderGeometry(20, 20, GOAL_HW * 2 + 76, 20).rotateZ(Math.PI / 2), frameMat);
      bar.position.set(0, sgn * (HY - 6), GOAL_H + 18);
      grp.add(bar);
      // Wall surround around the goal (fills the arena wall outside the mouth on the outer side).
      this.scene.add(grp);
    }
  }

  buildStands() {
    const grp = new THREE.Group();
    const standMat = new THREE.MeshStandardMaterial({ color: 0x141224, roughness: 0.9, metalness: 0.1 });
    const crowdPos = [], crowdCol = [];
    const palette = [TEAM_COLORS[0], TEAM_COLORS[1], new THREE.Color(0xffffff), new THREE.Color(0x9c7bff)];
    for (let k = 0; k < 7; k++) {
      const off = 380 + k * 420, z0 = 200 + k * 300;
      const cont = contour(HX + off, HY + off + 500, CORNER_R + off, 10, 400);
      const prof = [{ off: 0, z: z0 - 300, v: 0 }, { off: 0, z: z0, v: 300 }, { off: 420, z: z0, v: 720 }];
      const g = sweep(cont, prof);
      grp.add(new THREE.Mesh(g, standMat));
      for (let i = 0; i < cont.length - 1; i++) {
        const c = cont[i], n = cont[i + 1];
        const len = Math.hypot(n.x - c.x, n.y - c.y), cnt = Math.floor(len / 55);
        for (let j = 0; j < cnt; j++) {
          if (Math.random() < 0.25) continue;
          const t = j / cnt, o = 80 + Math.random() * 300;
          const x = c.x + (n.x - c.x) * t + c.nx * o, y = c.y + (n.y - c.y) * t + c.ny * o;
          crowdPos.push(x, y, z0 + 30 + Math.random() * 20);
          const team = y < -1500 ? 0 : y > 1500 ? 1 : Math.random() < 0.5 ? 0 : 1;
          const col = Math.random() < 0.7 ? TEAM_COLORS[team] : palette[2 + (Math.random() < 0.5 ? 0 : 1)];
          crowdCol.push(col.r, col.g, col.b);
        }
      }
    }
    // Light towers.
    const towerMat = new THREE.MeshStandardMaterial({ color: 0x1a1a26, metalness: 0.6, roughness: 0.4 });
    const lampMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xfff4dd, emissiveIntensity: 3 });
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      const x = sx * (HX + 3600), y = sy * (HY + 3800);
      const pole = new THREE.Mesh(new THREE.BoxGeometry(160, 160, 6000), towerMat);
      pole.position.set(x, y, 3000);
      const lamp = new THREE.Mesh(new THREE.BoxGeometry(900, 120, 500), lampMat);
      lamp.position.set(x, y, 6100);
      lamp.lookAt(0, 0, 0);
      grp.add(pole, lamp);
    }
    this.scene.add(grp);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(crowdPos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(crowdCol, 3));
    const seed = new Float32Array(crowdPos.length / 3).map(() => Math.random() * 100);
    g.setAttribute('seed', new THREE.BufferAttribute(seed, 1));
    this.crowdMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uHype: { value: 0 } },
      vertexShader: `attribute vec3 color; attribute float seed; uniform float uTime; uniform float uHype; varying vec3 vC; varying float vB;
        void main(){
          vC = color;
          float jump = max(0.0, sin(uTime * (6.0 + uHype * 6.0) + seed)) * (8.0 + uHype * 60.0);
          vec4 mv = modelViewMatrix * vec4(position + vec3(0.0, 0.0, jump), 1.0);
          vB = 0.35 + 0.25 * sin(uTime * 3.0 + seed * 7.0) + uHype * 0.6;
          gl_PointSize = min(70000.0 / max(-mv.z, 1.0), 12.0);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `varying vec3 vC; varying float vB;
        void main(){ vec2 d = gl_PointCoord - 0.5; if (dot(d,d) > 0.25) discard; gl_FragColor = vec4(vC * vB, 1.0); }`,
    });
    this.crowd = new THREE.Points(g, this.crowdMat);
    this.scene.add(this.crowd);
  }

  buildBall() {
    const R = PHYS.BALL_R;
    const pattern = (glow) => canvasTex(1024, 512, (ctx, w, h) => {
      ctx.fillStyle = glow ? '#000' : '#cfd6e4'; ctx.fillRect(0, 0, w, h);
      // Panelled pattern: offset bands of rounded tiles with glowing seams.
      const rows = 8;
      for (let r = 0; r < rows; r++) {
        const y = (r / rows) * h, rh = h / rows;
        const cols = Math.max(3, Math.round(16 * Math.sin(((r + 0.5) / rows) * Math.PI)));
        for (let c = 0; c < cols; c++) {
          const x = ((c + (r % 2) * 0.5) / cols) * w, cw = w / cols;
          ctx.beginPath(); ctx.roundRect(x + 3, y + 3, cw - 6, rh - 6, 10);
          if (glow) { ctx.strokeStyle = '#7fe9ff'; ctx.lineWidth = 3; ctx.stroke(); }
          else { ctx.fillStyle = (r + c) % 5 === 0 ? '#2b3242' : '#e9edf5'; ctx.fill(); ctx.strokeStyle = '#3b4456'; ctx.lineWidth = 5; ctx.stroke(); }
        }
      }
    });
    const mat = new THREE.MeshPhysicalMaterial({
      map: pattern(false), emissiveMap: pattern(true), emissive: 0xffffff, emissiveIntensity: 0.9,
      roughness: 0.3, metalness: 0.25, clearcoat: 1, clearcoatRoughness: 0.16, envMapIntensity: 1.2,
    });
    this.ball = new THREE.Mesh(new THREE.SphereGeometry(R, 48, 32), mat);
    this.ball.castShadow = true;
    this.scene.add(this.ball);
    this.ballShadow = new THREE.Mesh(new THREE.CircleGeometry(R * 1.1, 32), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.5, depthWrite: false }));
    this.ballShadow.renderOrder = 2;
    this.scene.add(this.ballShadow);
    this.ballRot = new THREE.Quaternion();
  }

  buildPads() {
    this.padMeshes = [];
    const baseMat = new THREE.MeshStandardMaterial({ color: 0x1c2026, metalness: 0.6, roughness: 0.4 });
    for (const big of [true, false]) void big;
    this.padGlowOn = new THREE.MeshStandardMaterial({ color: PAD_COLOR, emissive: PAD_COLOR, emissiveIntensity: 1.8 });
    this.padGlowOff = new THREE.MeshStandardMaterial({ color: 0x2a3320, emissive: 0x0, roughness: 0.8 });
    const orbMat = new THREE.MeshStandardMaterial({ color: PAD_COLOR, emissive: PAD_COLOR, emissiveIntensity: 2.4, transparent: true, opacity: 0.92 });
    this.pendingPads = { baseMat, orbMat };
  }

  ensurePads(game) {
    if (this.padMeshes.length) return;
    const { baseMat, orbMat } = this.pendingPads;
    for (const pad of game.pads) {
      const g = new THREE.Group();
      g.position.set(pad.x, pad.y, 0);
      const r = pad.big ? 110 : 62;
      const base = new THREE.Mesh(new THREE.CylinderGeometry(r, r + 8, 8, 24), baseMat);
      base.rotation.x = Math.PI / 2;
      base.position.z = 4;
      const ring = new THREE.Mesh(new THREE.TorusGeometry(r - 14, pad.big ? 8 : 6, 8, 32), this.padGlowOn);
      ring.position.z = 9;
      g.add(base, ring);
      let orb = null;
      if (pad.big) {
        orb = new THREE.Mesh(new THREE.OctahedronGeometry(42, 0), orbMat);
        orb.position.z = 80;
        g.add(orb);
      }
      this.scene.add(g);
      this.padMeshes.push({ g, ring, orb, active: true });
    }
  }

  // ─── Players ───
  syncCars(game) {
    const ids = new Set(game.players.map((p) => p.id));
    for (const [id, c] of this.cars) {
      if (!ids.has(id)) { this.scene.remove(c.model.root); if (c.trail) c.trail.dispose(); this.cars.delete(id); }
    }
    for (const p of game.players) {
      let c = this.cars.get(p.id);
      if (c && c.team !== p.team) { this.scene.remove(c.model.root); if (c.trail) c.trail.dispose(); this.cars.delete(p.id); c = null; }
      if (!c) {
        const model = buildCar(p.team);
        this.scene.add(model.root);
        c = { model, team: p.team, prevPos: new THREE.Vector3().copy(p.car.pos), prevQuat: new THREE.Quaternion().copy(p.car.quat), rPos: new THREE.Vector3(), rQuat: new THREE.Quaternion() };
        this.cars.set(p.id, c);
      }
    }
  }

  // Record transforms before a simulation tick (for interpolation).
  capturePrev(game) {
    for (const p of game.players) {
      const c = this.cars.get(p.id);
      if (c) { c.prevPos.copy(p.car.pos); c.prevQuat.copy(p.car.quat); }
    }
    this.prevBall.copy(game.ball.pos);
  }

  snapshotState(game) {
    const m = new Map();
    for (const p of game.players) m.set(p.id, { pos: p.car.pos.clone(), quat: p.car.quat.clone() });
    m.set('__ball', { pos: game.ball.pos.clone() });
    return m;
  }

  // Smooth over rollback corrections: offset = before - after, decays to zero.
  applyCorrection(before, after) {
    for (const [id, b] of before) {
      const a = after.get(id);
      if (!a) continue;
      let c = this.corr.get(id);
      if (!c) { c = { p: new THREE.Vector3(), q: new THREE.Quaternion() }; this.corr.set(id, c); }
      const dx = b.pos.x - a.pos.x, dy = b.pos.y - a.pos.y, dz = b.pos.z - a.pos.z;
      if (dx * dx + dy * dy + dz * dz > 450 * 450) { c.p.set(0, 0, 0); c.q.identity(); continue; }
      c.p.x += dx; c.p.y += dy; c.p.z += dz;
      if (b.quat) {
        const qb = new THREE.Quaternion(b.quat.x, b.quat.y, b.quat.z, b.quat.w);
        const qa = new THREE.Quaternion(a.quat.x, a.quat.y, a.quat.z, a.quat.w);
        c.q.premultiply(qb.multiply(qa.invert()));
      }
    }
    // Keep interpolation sane after a rewind.
    for (const [id, c] of this.cars) {
      const a = after.get(id);
      if (a) { c.prevPos.copy(a.pos); c.prevQuat.copy(a.quat); }
    }
    const ab = after.get('__ball');
    if (ab) this.prevBall.copy(ab.pos);
  }

  // Jump thrusters: little boost jets firing out of the car's underside.
  emitThrusters(p, c, count, speed, sizeScale = 1) {
    const q = c.rQuat, base = c.rPos;
    const down = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
    const col = TEAM_COLORS[p.team], hot = new THREE.Color(0xffffff), mid = col.clone().lerp(hot, 0.5);
    const car = p.car;
    for (const [lx, ly] of THRUSTERS) {
      const o = new THREE.Vector3(lx, ly, 14).applyQuaternion(q).add(base);
      for (let k = 0; k < count; k++) {
        const s = speed * (0.6 + Math.random() * 0.6);
        const spread = 110;
        this.particles.emit(o.x, o.y, o.z,
          car.vel.x * 0.35 + down.x * s + (Math.random() - 0.5) * spread,
          car.vel.y * 0.35 + down.y * s + (Math.random() - 0.5) * spread,
          car.vel.z * 0.35 + down.z * s + (Math.random() - 0.5) * spread,
          k % 3 === 0 ? hot : k % 3 === 1 ? col : mid, (22 + Math.random() * 14) * sizeScale, 0.28 + Math.random() * 0.22, 3.2);
      }
    }
  }

  // ─── Effects ───
  fx(e, game) {
    const P = this.particles;
    switch (e.type) {
      case 'jump': {
        const p = game.getPlayer(e.id), c = this.cars.get(e.id);
        if (!p || !c) break;
        this.emitThrusters(p, c, e.double ? 16 : 11, e.double ? 1150 : 800, e.double ? 1.3 : 1);
        if (e.double) {
          // A thrust pulse ring under the car.
          const ring = new THREE.Mesh(new THREE.RingGeometry(0.9, 1, 48), new THREE.MeshBasicMaterial({
            color: TEAM_COLORS[p.team], transparent: true, opacity: 0.5, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false,
          }));
          ring.position.copy(c.rPos).addScaledVector(new THREE.Vector3(0, 0, 1).applyQuaternion(c.rQuat), -10);
          ring.quaternion.copy(c.rQuat);
          this.scene.add(ring);
          this.goalFx.push({ ring, light: null, t: 0, pulse: true });
        }
        break;
      }
      case 'hit': {
        const k = Math.min(e.strength / 3000, 1);
        P.burst(e.x, e.y, e.z, 10 + k * 40, 300 + k * 900, new THREE.Color(0xdff6ff), 18 + k * 14, 0.35, { drag: 4 });
        if (k > 0.5) this.shake = Math.max(this.shake, k * 6);
        break;
      }
      case 'goal': {
        const col = TEAM_COLORS[e.team];
        const colors = [col, col.clone().lerp(new THREE.Color(0xffffff), 0.5), new THREE.Color(0xffffff)];
        P.burst(e.x, e.y, e.z, 1400, 3200, col, 60, 2.2, { colors, drag: 1.6, grav: 300 });
        P.burst(e.x, e.y, e.z, 400, 900, col, 110, 2.5, { colors, drag: 1, grav: -60 });
        const ring = new THREE.Mesh(new THREE.RingGeometry(0.8, 1, 64), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 1, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false }));
        ring.position.set(e.x, e.y, e.z);
        ring.rotation.x = Math.PI / 2;
        this.scene.add(ring);
        const light = new THREE.PointLight(col, 40, 9000, 1.2);
        light.position.set(e.x, e.y - Math.sign(e.y) * 300, e.z);
        this.scene.add(light);
        this.goalFx.push({ ring, light, t: 0 });
        this.shake = 22;
        this.crowdHype = 1;
        break;
      }
      case 'demo': {
        const orange = new THREE.Color(0xff6a1a), dark = new THREE.Color(0x553322);
        const victim = game.getPlayer(e.victim);
        const tc = victim ? TEAM_COLORS[victim.team] : orange;
        P.burst(e.x, e.y, e.z, 420, 1900, orange, 55, 1.1, { colors: [orange, new THREE.Color(0xffd36a), dark, tc], drag: 2, grav: 200 });
        P.burst(e.x, e.y, e.z, 120, 900, tc, 26, 1.6, { drag: 0.8, grav: 900 });           // body debris
        P.burst(e.x, e.y, e.z, 70, 300, dark, 150, 1.8, { drag: 1, grav: -120, grow: 90 });   // smoke
        const ring = new THREE.Mesh(new THREE.RingGeometry(0.8, 1, 48), new THREE.MeshBasicMaterial({ color: 0xffa040, transparent: true, opacity: 1, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false }));
        ring.position.set(e.x, e.y, Math.max(e.z - 20, 4));
        this.scene.add(ring);
        const light = new THREE.PointLight(0xff7a30, 30, 3500, 1.4);
        light.position.set(e.x, e.y, e.z + 60);
        this.scene.add(light);
        this.goalFx.push({ ring, light, t: 0, small: true });
        this.shake = Math.max(this.shake, 12);
        break;
      }
      case 'pad': {
        P.burst(e.x, e.y, 40, e.big ? 60 : 14, e.big ? 500 : 250, PAD_COLOR, e.big ? 30 : 18, 0.6, { up: 1.5, drag: 2 });
        break;
      }
      case 'bump': {
        P.burst(e.x, e.y, e.z, 30, 700, new THREE.Color(0xfff0c0), 20, 0.4, { drag: 4 });
        this.shake = Math.max(this.shake, 4);
        break;
      }
      case 'land': {
        const p = game.getPlayer(e.id);
        if (p && e.speed > 500) P.burst(p.car.pos.x, p.car.pos.y, p.car.pos.z - 30, 12, 300, new THREE.Color(0x8899aa), 30, 0.5, { drag: 3, up: 0.3 });
        break;
      }
      case 'dodge': {
        const p = game.getPlayer(e.id);
        if (p) P.burst(p.car.pos.x, p.car.pos.y, p.car.pos.z, 14, 250, new THREE.Color(0xbfefff), 20, 0.35, { drag: 3 });
        break;
      }
    }
  }

  // ─── Frame ───
  render(game, alpha, dt, view) {
    this.time += dt;
    this.ensurePads(game);
    this.syncCars(game);
    const decay = 1 - Math.exp(-dt * 9);
    this.wallMat.uniforms.uTime.value = this.time;
    for (const m of this.netMats) m.uniforms.uTime.value = this.time;
    this.dustMat.uniforms.uTime.value = this.time;
    this.crowdHype = Math.max(0, (this.crowdHype || 0) - dt * 0.25);
    this.crowdMat.uniforms.uTime.value = this.time;
    this.crowdMat.uniforms.uHype.value = this.crowdHype;

    const tmpV = new THREE.Vector3();
    for (const p of game.players) {
      const c = this.cars.get(p.id);
      const car = p.car;
      const m = c.model;
      m.root.visible = !car.demolished;
      if (car.demolished) { if (c.trail) c.trail.clear(); continue; }
      c.rPos.lerpVectors(c.prevPos, tmpV.copy(car.pos), alpha);
      c.rQuat.slerpQuaternions(c.prevQuat, new THREE.Quaternion(car.quat.x, car.quat.y, car.quat.z, car.quat.w), alpha);
      const corr = this.corr.get(p.id);
      if (corr) {
        corr.p.multiplyScalar(1 - decay);
        corr.q.slerp(new THREE.Quaternion(), decay);
        c.rPos.add(corr.p);
        c.rQuat.premultiply(corr.q);
      }
      m.root.position.copy(c.rPos);
      m.root.quaternion.copy(c.rQuat);
      // Wheels: spin with forward speed, front wheels steer.
      const fwdSpeed = car.vel.dot(car.fwd);
      m.spinAngle += (fwdSpeed / 16) * dt;
      for (const w of m.wheels) {
        w.spin.rotation.y = m.spinAngle;
        if (w.front) w.steer.rotation.z = -car.steerAngle;
        // Wheels ride on the suspension.
        const sw = car.wheels[m.wheels.indexOf(w)];
        if (sw) w.steer.position.z = THREE.MathUtils.lerp(w.steer.position.z, w.hardZ - sw.susLen, 0.5);
      }
      // Boost flame + particles.
      // Thrusters keep firing while the jump button holds the jump.
      if (car.isJumping) this.emitThrusters(p, c, 2, 700, 0.9);
      // Underglow fades out as the car leaves the surface.
      const glowTarget = car.onGround ? 0.55 : 0;
      m.under.material.opacity += (glowTarget - m.under.material.opacity) * (1 - Math.exp(-dt * 12));
      m.under.visible = m.under.material.opacity > 0.02;
      m.flame.visible = car.boosting;
      const nozzle = new THREE.Vector3(-70 + PHYS.HITBOX_OFFSET.x, 0, -3 + PHYS.HITBOX_OFFSET.z).applyQuaternion(c.rQuat).add(c.rPos);
      if (!c.trail) c.trail = new Trail(this.scene, TEAM_COLORS[p.team]);
      c.trail.update(dt, nozzle, car.boosting, this.camera.position);
      if (car.boosting) {
        // Flame length flickers and stretches when supersonic.
        const f = (0.88 + Math.random() * 0.24) * (car.supersonic ? 1.35 : 1);
        m.flame.scale.set(f, 1, 1);
        for (const mat of m.flameMats) mat.uniforms.uTime.value = this.time;
        const ex = tmpV.copy(nozzle);
        const back = new THREE.Vector3(-1, 0, 0).applyQuaternion(c.rQuat);
        const col = TEAM_COLORS[p.team];
        for (let k = 0; k < 5; k++) {
          const s = 350 + Math.random() * 450;
          this.particles.emit(ex.x, ex.y, ex.z, car.vel.x + back.x * s + (Math.random() - 0.5) * 150, car.vel.y + back.y * s + (Math.random() - 0.5) * 150,
            car.vel.z + back.z * s + (Math.random() - 0.5) * 150, k === 0 ? new THREE.Color(0xffffff) : col, 26 + Math.random() * 16, 0.34, 3);
        }
      }
      if (car.supersonic && Math.random() < 0.8) {
        for (const sy of [-30, 30]) {
          const pt = tmpV.set(-55 + PHYS.HITBOX_OFFSET.x, sy, 18 + PHYS.HITBOX_OFFSET.z).applyQuaternion(c.rQuat).add(c.rPos);
          this.particles.emit(pt.x, pt.y, pt.z, 0, 0, 0, new THREE.Color(0xffffff), 12, 0.35, 0);
        }
      }
    }

    // Ball.
    const bp = this.ball.position;
    bp.lerpVectors(this.prevBall, tmpV.copy(game.ball.pos), alpha);
    const bc = this.corr.get('__ball');
    if (bc) { bc.p.multiplyScalar(1 - decay); bp.add(bc.p); }
    const ballVisible = game.state !== 'goal' && game.ball.pos.z > -500;
    this.ball.visible = ballVisible;
    const w = game.ball.ang;
    const wl = Math.hypot(w.x, w.y, w.z);
    if (wl > 1e-4) this.ballRot.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(w.x / wl, w.y / wl, w.z / wl), wl * dt));
    this.ball.quaternion.copy(this.ballRot);
    // Seams glow brighter the faster the ball travels.
    this.ball.material.emissiveIntensity = 0.75 + Math.min(game.ball.vel.len() / 4000, 1) * 1.1;
    this.ballShadow.visible = ballVisible && bp.z < 1800;
    this.ballShadow.position.set(bp.x, bp.y, 1.5);
    const sh = 1 + bp.z / 1600;
    this.ballShadow.scale.set(sh, sh, 1);
    this.ballShadow.material.opacity = 0.55 / sh;
    const bs = game.ball.vel.len();
    if (ballVisible && bs > 2600) {
      this.particles.emit(bp.x, bp.y, bp.z, 0, 0, 0, new THREE.Color(0xbfeeff), 70 * Math.min(bs / 5000, 1), 0.3, 0);
    }

    // Pads.
    game.pads.forEach((pad, i) => {
      const pm = this.padMeshes[i];
      const active = pad.timer <= 0;
      if (active !== pm.active) {
        pm.active = active;
        pm.ring.material = active ? this.padGlowOn : this.padGlowOff;
        if (pm.orb) pm.orb.visible = active;
      }
      if (pm.orb && active) {
        pm.orb.rotation.z += dt * 1.5;
        pm.orb.position.z = 80 + Math.sin(this.time * 2 + i) * 10;
      }
    });

    // Goal explosions.
    for (const g of this.goalFx) {
      g.t += dt;
      if (g.pulse) {
        const s = 50 + g.t * 420;
        g.ring.scale.set(s, s, s);
        g.ring.material.opacity = Math.max(0, 0.5 * (1 - g.t / 0.3));
        continue;
      }
      const s = 50 + g.t * (g.small ? 2200 : 5000);
      g.ring.scale.set(s, s, s);
      g.ring.material.opacity = Math.max(0, 1 - g.t / (g.small ? 0.7 : 1.2));
      g.light.intensity = Math.max(0, (g.small ? 30 : 40) * (1 - g.t / (g.small ? 0.8 : 1.5)));
    }
    this.goalFx = this.goalFx.filter((g) => {
      if (g.t < (g.pulse ? 0.3 : 1.6)) return true;
      this.scene.remove(g.ring);
      if (g.light) this.scene.remove(g.light);
      g.ring.geometry.dispose();
      return false;
    });

    this.particles.update(dt);
    this.updateCamera(game, dt, view);
    if (this.useBloom) this.composer.render(dt);
    else this.renderer.render(this.scene, this.camera);
  }

  // ─── Camera ───
  updateCamera(game, dt, view) {
    const s = this.settings.camera;
    const cam = this.camera;
    if (cam.fov !== s.fov) { cam.fov = s.fov; this.resize(); }
    const me = view.meId && game.getPlayer(view.meId);
    const c = me && this.cars.get(me.id);
    const ballPos = this.ball.position;
    const st = this.camState;

    if (!me || !c || view.spectate) {
      // Spectator: high sideline view tracking the ball.
      const desired = new THREE.Vector3(-3300 + ballPos.x * 0.25, ballPos.y * 0.75, 1350);
      cam.position.lerp(desired, 1 - Math.exp(-dt * 2));
      st.look.lerp(new THREE.Vector3(ballPos.x, ballPos.y, ballPos.z * 0.5), 1 - Math.exp(-dt * 4));
      cam.up.set(0, 0, 1);
      cam.lookAt(st.look);
      return;
    }
    const car = me.car;
    const carPos = c.rPos;
    const carQ = c.rQuat;
    const fwd = new THREE.Vector3(1, 0, 0).applyQuaternion(carQ);
    const carUp = new THREE.Vector3(0, 0, 1).applyQuaternion(carQ);

    // Reference "up": follow the surface while driving on walls, world up otherwise.
    const wantUp = car.onGround && carUp.z < 0.9 ? carUp.clone().lerp(new THREE.Vector3(0, 0, 1), 0.25).normalize() : new THREE.Vector3(0, 0, 1);
    st.up.lerp(wantUp, 1 - Math.exp(-dt * 5)).normalize();
    const up = st.up;

    st.ballCamBlend += ((view.ballCam && !car.demolished ? 1 : 0) - st.ballCamBlend) * (1 - Math.exp(-dt * 6));
    // Car cam heading: the car's nose flattened onto the reference plane. While flipping,
    // self-righting, or with the nose pointed steeply up/down, the flattened nose swings
    // around wildly (a front flip points it backwards), so hold the last stable heading.
    const flatFwd = fwd.clone().addScaledVector(up, -fwd.dot(up));
    // Follow the flip for ~1.2s after it starts (or until landing), independent of flip resets.
    if (car.isFlipping) st.flipTrack = Math.max(st.flipTrack || 0, 1.2 - car.flipTime);
    else if (st.flipTrack > 0) st.flipTrack -= dt;
    if (car.onGround) st.flipTrack = 0;
    const flipTracking = st.flipTrack > 0;
    const unstable = !car.onGround && (car.dodging || flipTracking || car.rightTime > 0 || flatFwd.lengthSq() < 0.25);
    if (!st.heading) st.heading = flatFwd.lengthSq() > 1e-4 ? flatFwd.clone().normalize() : new THREE.Vector3(0, 1, 0);
    if (!unstable && flatFwd.lengthSq() > 1e-4) st.heading.copy(flatFwd).normalize();
    const dirCar = st.heading.clone().addScaledVector(up, -st.heading.dot(up));
    if (dirCar.lengthSq() < 1e-6) dirCar.copy(flatFwd.lengthSq() > 1e-6 ? flatFwd : new THREE.Vector3(0, 1, 0));
    dirCar.normalize();
    // Ball cam heading. With the ball almost straight overhead its flattened direction is
    // meaningless (it spins as the ball passes over), so it eases back to the car heading.
    const carToBall = new THREE.Vector3().subVectors(ballPos, carPos);
    const ballDist = carToBall.length();
    const dirBall = carToBall.clone().addScaledVector(up, -carToBall.dot(up));
    const flatDist = dirBall.length();
    if (flatDist > 1e-3) dirBall.multiplyScalar(1 / flatDist); else dirBall.copy(dirCar);
    const ballWeight = st.ballCamBlend * THREE.MathUtils.smoothstep(flatDist, 120, 450);
    // Blend headings by angle around `up`, never by lerping vectors through zero.
    const target = dirCar.clone().applyAxisAngle(up, signedAngle(dirCar, dirBall, up) * ballWeight);

    // The camera orbits the car at a constant distance, swinging toward the target heading
    // (stiffness = how quickly it swings). It can never cut through the car.
    if (!st.camDir) st.camDir = target.clone();
    st.camDir.addScaledVector(up, -st.camDir.dot(up));
    if (st.camDir.lengthSq() < 1e-6) st.camDir.copy(target);
    st.camDir.normalize();
    const k = 1 - Math.exp(-dt * (4 + s.stiffness * 18));
    // Cap the swing rate (faster than any car turn) so big turnarounds glide instead of snapping.
    const maxSwing = 4.5 * dt;
    const swing = THREE.MathUtils.clamp(signedAngle(st.camDir, target, up) * k, -maxSwing, maxSwing);
    st.camDir.applyAxisAngle(up, swing).normalize();
    const dir = st.camDir;
    const pos = carPos.clone().addScaledVector(dir, -s.distance).addScaledVector(up, s.height);
    const lookCar = carPos.clone().addScaledVector(up, s.height * 0.55).addScaledVector(dir, 120);
    // Ball cam: look at the ball but keep the car framed in the lower third.
    const toBall = new THREE.Vector3().subVectors(ballPos, pos);
    const lookBall = pos.clone().add(toBall.normalize().multiplyScalar(Math.max(400, Math.min(ballDist, 3000))));
    const lookTarget = lookCar.clone().lerp(lookBall, st.ballCamBlend * 0.85);
    const camUp = up.clone();

    // Flip cam: with ball cam off, the whole rig turns with the car while it flips.
    const flipRot = this.flipRotation(flipTracking, carQ, dt);
    if (flipRot) {
      pos.sub(carPos).applyQuaternion(flipRot).add(carPos);
      lookTarget.sub(carPos).applyQuaternion(flipRot).add(carPos);
      camUp.applyQuaternion(flipRot);
    }

    // Keep the camera inside the arena.
    const d = arenaSDF(pos.x, pos.y, pos.z);
    if (d < 40) {
      const n = arenaNormal(pos.x, pos.y, pos.z, new V3());
      pos.x += n.x * (40 - d); pos.y += n.y * (40 - d); pos.z += n.z * (40 - d);
    }
    cam.position.copy(pos);
    cam.up.copy(camUp);
    // Never tilt so far that the car leaves the frame.
    const lookDir = lookTarget.clone().sub(pos).normalize();
    const carDir = carPos.clone().sub(pos).normalize();
    const maxAng = THREE.MathUtils.degToRad(cam.fov * 0.5 * 0.8);
    const ang = lookDir.angleTo(carDir);
    if (ang > maxAng) {
      const axis = new THREE.Vector3().crossVectors(carDir, lookDir).normalize();
      lookDir.copy(carDir).applyAxisAngle(axis, maxAng);
      lookTarget.copy(pos).addScaledVector(lookDir, 1000);
    }
    cam.lookAt(lookTarget);
    cam.rotateX(THREE.MathUtils.degToRad(s.angle));

    if (this.shake > 0.05) {
      cam.position.x += (Math.random() - 0.5) * this.shake;
      cam.position.y += (Math.random() - 0.5) * this.shake;
      cam.position.z += (Math.random() - 0.5) * this.shake;
      this.shake *= Math.exp(-dt * 6);
    }
  }

  // How far the car has rotated since its flip began (ball cam off), or null.
  // Follows the car until the flip has played out, then eases back to normal.
  flipRotation(tracking, carQ, dt) {
    const st = this.camState;
    const weight = this.settings.flipCam === false ? 0 : 1 - st.ballCamBlend;
    if (tracking && weight > 0.01) {
      if (!st.flipQ0) {
        // Start from any rotation still easing out, so a quick second flip doesn't jump.
        const residual = st.flipRot ? st.flipRot.clone() : new THREE.Quaternion();
        st.flipQ0 = residual.invert().multiply(carQ);
      }
      st.flipRot = carQ.clone().multiply(st.flipQ0.clone().invert());
    } else {
      st.flipQ0 = null;
      if (st.flipRot) {
        st.flipRot.slerp(new THREE.Quaternion(), 1 - Math.exp(-dt * 7));
        if (st.flipRot.angleTo(new THREE.Quaternion()) < 0.01) st.flipRot = null;
      }
    }
    if (!st.flipRot) return null;
    return new THREE.Quaternion().slerp(st.flipRot, weight);
  }

  // World → screen (CSS pixels); returns null if behind the camera.
  project(x, y, z) {
    const v = new THREE.Vector3(x, y, z).project(this.camera);
    if (v.z > 1) return null;
    return { x: (v.x * 0.5 + 0.5) * window.innerWidth, y: (-v.y * 0.5 + 0.5) * window.innerHeight, behind: false };
  }

  carScreenPos(id) {
    const c = this.cars.get(id);
    if (!c || !c.model.root.visible) return null;
    return this.project(c.rPos.x, c.rPos.y, c.rPos.z + 90);
  }
}
