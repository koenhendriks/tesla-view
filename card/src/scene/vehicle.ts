import * as THREE from 'three';
import { fetchJson, loadGltf, loadObj } from './assets';
import { MaterialFactory, type MaterialDesc } from './materials';
import { ClimateController } from './climate';
import { resolveCable, resolveWheel, type CableDef, type InteriorSwatch, type LightGroup, type ModelDef, type PackManifest } from '../pack';
import type { ChargingState } from '../types';

/** `*.overrides.json` written by tesla-view-extractor for a Godot scene */
export interface SceneOverrides {
  nodes: Record<string, {
    parent?: string | null; type?: string; visible?: boolean; matrix?: number[];
    mesh?: string; primitive?: { type: 'quad' | 'plane'; size?: [number, number] };
    materials?: Record<string, string>; name?: string;
  }>;
  materials: Record<string, MaterialDesc>;
  materials_by_name?: Record<string, string>;
}
interface AnimKey { time: number; position?: number[]; quaternion?: number[]; scale?: number[] }
interface AnimJson { name: string; length: number; tracks: { nodePath: string; keys: AnimKey[] }[] }

const meshesOf = (o: THREE.Object3D): THREE.Mesh[] => (o as THREE.Mesh).isMesh ? [o as THREE.Mesh] : o.children.filter(c => (c as THREE.Mesh).isMesh) as THREE.Mesh[];

/** Loads a Godot scene GLB and applies its overrides (transforms, visibility, per-surface materials). */
export function applyOverrides(
  root: THREE.Object3D,
  ov: SceneOverrides,
  byName: Record<string, THREE.Object3D>,
  factory: MaterialFactory,
  allByName?: Record<string, THREE.Object3D[]>,
) {
  root.traverse(o => {
    if (!o.name) return;
    byName[o.name] = o;
    if (allByName) (allByName[o.name] ||= []).push(o);
  });
  const pos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3();
  const overridden = new Set<THREE.Mesh>();
  for (const [name, n] of Object.entries(ov.nodes)) {
    const o = byName[name]; if (!o) continue;
    if (n.matrix) { new THREE.Matrix4().fromArray(n.matrix).decompose(pos, quat, scl); o.position.copy(pos); o.quaternion.copy(quat); o.scale.copy(scl); }
    if (n.visible !== undefined) o.visible = n.visible;
    if (n.materials) {
      const ms = meshesOf(o);
      for (const [slot, key] of Object.entries(n.materials)) {
        const mesh = ms[+slot]; if (!mesh) continue;
        mesh.material = factory.build(ov.materials[key], key); mesh.renderOrder = (mesh.material as any).userData.renderPriority; overridden.add(mesh);
      }
    }
  }
  if (ov.materials_by_name) root.traverse(o => {      // importer materials for surfaces the .tscn leaves alone
    const mesh = o as THREE.Mesh; if (!mesh.isMesh || overridden.has(mesh)) return;
    const key = ov.materials_by_name![(mesh.material as THREE.Material).name]; if (!key) return;
    mesh.material = factory.build(ov.materials[key], key); mesh.renderOrder = (mesh.material as any).userData.renderPriority;
  });
}

/** Nodes that exist only in the .tscn (the app's Marker hotspots, Spatials group, corner Position3Ds…) are not in the
 *  GLB: create them with their .tscn transform under the right parent so they can be used as 3D anchors. */
export function createTscnNodes(
  ov: SceneOverrides,
  glbRoot: THREE.Object3D,
  byName: Record<string, THREE.Object3D>,
  allByName?: Record<string, THREE.Object3D[]>,
) {
  const ensure = (name: string): THREE.Object3D | null => {
    if (byName[name]) return byName[name];
    const v = ov.nodes[name]; if (!v) return null;
    const parent = (!v.parent || v.parent === '.') ? glbRoot : ensure(v.parent.split('/').pop()!) || glbRoot;
    const o = new THREE.Object3D(); o.name = v.name || name;
    if (v.matrix) new THREE.Matrix4().fromArray(v.matrix).decompose(o.position, o.quaternion, o.scale);
    if (v.visible !== undefined) o.visible = v.visible;
    parent.add(o); byName[name] = o;
    if (allByName) (allByName[o.name] ||= []).push(o);
    return o;
  };
  for (const [name, v] of Object.entries(ov.nodes)) if (!byName[name] && v.matrix && /^(Spatial|Position3D)$/.test(v.type || '')) ensure(name);
  return ensure;
}

/** Instantiate MeshInstance nodes from `.overrides.json` that are not in the GLB (`.obj` or `quad`/`plane` primitives, e.g. climate overlays). */
async function loadTscnMeshes(
  ov: SceneOverrides,
  glbRoot: THREE.Object3D,
  byName: Record<string, THREE.Object3D>,
  allByName: Record<string, THREE.Object3D[]>,
  ensureParent: (name: string) => THREE.Object3D | null,
  factory: MaterialFactory,
  base: string,
) {
  const entries = Object.entries(ov.nodes).filter(([name, v]) => !byName[name] && (v.mesh || v.primitive));
  await Promise.all(entries.map(async ([name, v]) => {
    try {
      let o: THREE.Object3D;
      if (v.mesh) {
        o = await loadObj(v.mesh, base);
      } else {
        const [w, h] = v.primitive!.size || [1, 1];
        const geom = new THREE.PlaneGeometry(w, h);
        if (v.primitive!.type === 'plane') geom.rotateX(-Math.PI / 2);
        o = new THREE.Mesh(geom);
      }
      o.name = v.name || name;
      const meshes: THREE.Mesh[] = [];
      o.traverse(c => {
        if ((c as THREE.Mesh).isMesh) {
          if (v.mesh) c.userData.isObj = true;
          meshes.push(c as THREE.Mesh);
        }
      });
      for (const [slot, key] of Object.entries(v.materials || {})) {
        const desc = ov.materials[key]; const mesh = meshes[+slot] || meshes[0];
        if (mesh && desc) {
          mesh.material = factory.build(desc, key);
          mesh.renderOrder = (mesh.material as any).userData.renderPriority || 0;
        }
      }
      if (v.matrix) new THREE.Matrix4().fromArray(v.matrix).decompose(o.position, o.quaternion, o.scale);
      if (v.visible !== undefined) o.visible = v.visible;
      const parent = (!v.parent || v.parent === '.') ? glbRoot : ensureParent(v.parent.split('/').pop()!) || glbRoot;
      parent.add(o);
      byName[name] = o;
      (allByName[o.name] ||= []).push(o);
    } catch (e) {
      console.warn(`tesla-view-card: failed to load node ${name}`, e);
    }
  }));
}

/** Instantiates an .obj-based Godot scene (brakes, charge cable) from its overrides JSON. */
async function loadObjScene(ov: SceneOverrides, factory: MaterialFactory, base: string, materialFor?: (node: string, key: string, desc: MaterialDesc) => THREE.Material | undefined) {
  const root = new THREE.Group(); const byName: Record<string, THREE.Object3D> = {};
  const names = Object.keys(ov.nodes).sort((a, b) => (ov.nodes[a].parent || '').split('/').length - (ov.nodes[b].parent || '').split('/').length);
  for (const name of names) {
    const v = ov.nodes[name];
    const parent = (!v.parent || v.parent === '.') ? root : byName[v.parent.split('/').pop()!] || root;
    let o: THREE.Object3D;
    if (v.mesh) {
      o = await loadObj(v.mesh, base); o.name = name;
      const meshes: THREE.Mesh[] = []; o.traverse(c => { if ((c as THREE.Mesh).isMesh) meshes.push(c as THREE.Mesh); });
      for (const [slot, key] of Object.entries(v.materials || {})) {
        const desc = ov.materials[key]; const mesh = meshes[+slot] || meshes[0]; if (!mesh) continue;
        mesh.material = materialFor?.(name, key, desc) || factory.build(desc, key);
      }
    } else { o = new THREE.Object3D(); o.name = name; }
    if (v.matrix) new THREE.Matrix4().fromArray(v.matrix).decompose(o.position, o.quaternion, o.scale);
    if (v.visible !== undefined) o.visible = v.visible;
    parent.add(o); byName[name] = o;
  }
  return { root, byName };
}

/** three.js port of mobile/materials/PowerflowSingle.shader: travelling pulse of emission along the cable's U. */
export class FlowMaterial extends THREE.MeshStandardMaterial {
  flow = { uFlowState: { value: 0 }, uFlowColor: { value: new THREE.Color(0.18, 0.8, 0.44) }, uTime: { value: 0 },
           uPulseLength: { value: 1.5 }, uPulseFreq: { value: 1.5 }, uSnakeFraction: { value: 1.0 }, uSnakeExponent: { value: 2.0 } };
  constructor(bc: THREE.Texture | null, roughness: THREE.Texture | null, params: Record<string, any> = {}) {
    super({ map: bc, roughnessMap: roughness, roughness: 1, metalness: 0 });
    if (typeof params.pulse_length === 'number') this.flow.uPulseLength.value = params.pulse_length;
    if (typeof params.pulse_frequency === 'number') this.flow.uPulseFreq.value = params.pulse_frequency;
    if (typeof params.snake_fraction === 'number') this.flow.uSnakeFraction.value = params.snake_fraction;
    if (typeof params.snake_exponent === 'number') this.flow.uSnakeExponent.value = params.snake_exponent;
    this.customProgramCacheKey = () => 'tesla-view-flow';
    this.onBeforeCompile = shader => {
      Object.assign(shader.uniforms, this.flow);
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'varying vec2 vFlowUv;\nvoid main() {')
        .replace('#include <uv_vertex>', '#include <uv_vertex>\n vFlowUv = uv;');
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', `uniform int uFlowState; uniform vec3 uFlowColor; uniform float uTime, uPulseLength, uPulseFreq, uSnakeFraction, uSnakeExponent;
varying vec2 vFlowUv;
void main() {`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
  { float t = uTime / uPulseFreq; float flow = 0.0;
    if (uFlowState == 1) flow = pow(max(1.0 - fract(t - vFlowUv.x / uPulseLength) / uSnakeFraction, 0.0), uSnakeExponent);
    if (uFlowState == 5) flow = pow(max(1.0 - fract(t + vFlowUv.x / uPulseLength) / uSnakeFraction, 0.0), uSnakeExponent);
    if (uFlowState == 1 || uFlowState == 5) { diffuseColor.rgb *= (1.0 - flow) * 0.2; totalEmissiveRadiance += uFlowColor * flow; }
    else if (uFlowState == 2) { diffuseColor.rgb *= 0.2; totalEmissiveRadiance += uFlowColor * abs(sin(3.14159265 * t)) * 0.7; }
    else if (uFlowState == 3) { diffuseColor.rgb *= 0.2; totalEmissiveRadiance += uFlowColor * 0.5; }
    else { diffuseColor.rgb *= 0.2; } }`);
    };
  }
}

interface Player { t: number; dir: number; json: AnimJson }

export interface LoadOptions {
  manifest: PackManifest; modelId: string; base: string; factory: MaterialFactory;
  performance?: boolean; rhd?: boolean; plate?: 'eu' | 'us'; seats7?: boolean; wheels?: string | null; cable?: string;
  interior?: string | null; wrap?: string | null; gamma?: boolean;
}

interface InteriorMatRecord {
  mat: THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial | THREE.MeshBasicMaterial;
  slot: 'trim' | 'seats' | 'decor';
  origColor: THREE.Color;
  origMetalness: number;
  origRoughness: number;
  origMap: THREE.Texture | null;
}

interface MatMapRecord {
  mat: THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial | THREE.MeshBasicMaterial;
  origColor: THREE.Color;
  origMap: THREE.Texture | null;
}

export class Vehicle {
  root!: THREE.Group;                 // GLTF scene
  glbRoot!: THREE.Object3D;           // GODOT_single_root node
  nodes: Record<string, THREE.Object3D> = {};
  nodesByName: Record<string, THREE.Object3D[]> = {};
  markers: Record<string, THREE.Object3D> = {};   // hotspot anchors by marker name (frunk, trunk, charge_port, lock, lights …)
  lights: Record<string, LightGroup>;
  anims: Record<string, AnimJson> = {};
  wheelName: string | null = null;
  climate?: ClimateController;
  private interiorMats: InteriorMatRecord[] = [];
  private paintMats: MatMapRecord[] = [];
  private wrapTex?: THREE.Texture;
  private wrapToken = 0;
  private players: Record<string, Player> = {};
  private lightState: Record<string, boolean> = {};
  private flash?: { until: number; timer: any };
  cable?: { group: THREE.Group; flow: FlowMaterial; state: ChargingState };
  private cablePending?: Promise<void>;
  private cableDef: CableDef | null;

  constructor(public readonly def: ModelDef, public readonly manifest: PackManifest, public readonly base: string,
              public readonly factory: MaterialFactory, private readonly opts: LoadOptions) {
    this.lights = opts.plate === 'eu' && def.lights_eu ? def.lights_eu : def.lights;
    this.cableDef = resolveCable(manifest, opts.cable, opts.plate);
  }

  static async load(opts: LoadOptions) {
    const def = opts.manifest.models[opts.modelId];
    if (!def) throw new Error(`model ${opts.modelId} is not in this asset pack`);
    if (def.kind !== 'glb' || !def.glb) throw new Error(`${def.name}: only GLB-based vehicles are supported by this card version`);
    const v = new Vehicle(def, opts.manifest, opts.base, opts.factory, opts);
    const [gltf, ov] = await Promise.all([loadGltf(def.glb, opts.base), fetchJson<SceneOverrides>(def.overrides, opts.base)]);
    v.root = gltf.scene; v.glbRoot = v.root.children[0] || v.root;
    applyOverrides(v.root, ov, v.nodes, opts.factory, v.nodesByName);
    const ensureParent = createTscnNodes(ov, v.glbRoot, v.nodes, v.nodesByName);
    await loadTscnMeshes(ov, v.glbRoot, v.nodes, v.nodesByName, ensureParent, opts.factory, opts.base);
    v.setVisible(def.show, true); v.setVisible(def.hide, false);
    const activeVariants = new Set<string>();
    if (opts.performance) activeVariants.add('performance');
    if (opts.rhd) activeVariants.add('rhd');
    activeVariants.add(opts.plate === 'us' ? 'plate_us' : 'plate_eu');
    if (opts.seats7) activeVariants.add('seats_7');
    for (const [name, vr] of Object.entries(def.variants || {})) {
      if (!vr || activeVariants.has(name)) continue;
      v.setVisible(vr.show, false); v.setVisible(vr.hide, true);
    }
    let hasPlateVariant = false;
    for (const name of activeVariants) {
      const vr = def.variants?.[name];
      if (!vr) continue;
      if (name === 'plate_eu' || name === 'plate_us') hasPlateVariant = true;
      v.setVisible(vr.hide, false); v.setVisible(vr.show, true);
    }
    if (!hasPlateVariant) { v.setVisible(['Plate_EU'], opts.plate !== 'us'); v.setVisible(['Plate_US'], opts.plate === 'us'); }
    v.collectInteriors();
    v.collectPaintMaterials();
    if (opts.interior) v.setInterior(opts.interior);
    if (opts.wrap) v.setWrap(opts.wrap);
    v.climate = new ClimateController(opts.manifest.climate, def.climate, opts.factory.textures, opts.gamma ?? true, v.root);
    v.buildMarkers();
    await Promise.all([v.loadWheels(opts.wheels), v.loadBrakes(!!opts.performance), v.loadAnimations()]);
    for (const group of Object.values(v.lights)) { group.on.forEach(n => v.setVisible([n], false)); (group.off || []).forEach(n => v.setVisible([n], true)); }
    return v;
  }

  setVisible(names: string[], on: boolean) {
    for (const n of names) {
      const hits = this.nodesByName[n];
      if (hits?.length) hits.forEach(o => { o.visible = on; });
      else if (this.nodes[n]) this.nodes[n].visible = on;
    }
  }

  private collectInteriors() {
    const seen = new Set<THREE.Material>();
    this.root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (!m || seen.has(m)) continue;
        const name = m.name || '';
        const gd = (m.userData as any)?.godot || {};
        const slot: InteriorMatRecord['slot'] | null = gd.interior_slot || (
          name === 'InteriorSeats' || /^InteriorSeats_/i.test(name) ? 'seats'
          : name === 'Decor' || name === 'Wood_Walnut' || /^Decor_/i.test(name) ? 'decor'
          : (gd.interior || name === 'Interior' || (/^Interior_/i.test(name) && !/^Interior_Fade/i.test(name))) ? 'trim'
          : null
        );
        if (!slot) continue;
        seen.add(m);
        const mm = m as InteriorMatRecord['mat'];
        if ('aoMap' in mm && mm.aoMap && !mm.userData._interiorAoPatched) {
          mm.userData._interiorAoPatched = true;
          mm.aoMapIntensity = 1.0;
          mm.customProgramCacheKey = () => 'tesla-view-interior-ao';
          mm.onBeforeCompile = (shader) => {
            shader.fragmentShader = shader.fragmentShader.replace(
              '#include <aomap_fragment>',
              `#ifdef USE_AOMAP
                float teslaAo = texture2D( aoMap, vAoMapUv ).r;
                float teslaAoCurve = mix(0.25, 1.0, pow(clamp(teslaAo, 0.0, 1.0), 1.35));
                reflectedLight.directDiffuse *= teslaAoCurve;
                reflectedLight.indirectDiffuse *= teslaAoCurve;
              #endif
              #include <aomap_fragment>`,
            );
          };
          mm.needsUpdate = true;
        }
        this.interiorMats.push({
          mat: mm,
          slot,
          origColor: mm.color.clone(),
          origMetalness: 'metalness' in mm ? mm.metalness : 0,
          origRoughness: 'roughness' in mm ? mm.roughness : 1,
          origMap: mm.map || null,
        });
      }
    });
  }

  /** Apply an interior swatch from `model.interiors` (or restore baked materials when unset/empty). */
  setInterior(name?: string | null) {
    const entry = name ? this.def.interiors?.[name] : undefined;
    for (const item of this.interiorMats) {
      const swatch: InteriorSwatch | null = !entry
        ? null
        : item.slot === 'seats'
          ? (entry.seats || entry)
          : item.slot === 'decor'
            ? (entry.decor || null)
            : entry;
      if (!swatch) {
        item.mat.color.copy(item.origColor);
        if ('metalness' in item.mat) item.mat.metalness = item.origMetalness;
        if ('roughness' in item.mat) item.mat.roughness = item.origRoughness;
        if (item.mat.map !== item.origMap) item.mat.map = item.origMap;
      } else {
        item.mat.color.copy(this.factory.color(swatch.albedo || [0.1, 0.1, 0.1]));
        if ('metalness' in item.mat) item.mat.metalness = swatch.metallic ?? item.origMetalness;
        if ('roughness' in item.mat) item.mat.roughness = swatch.roughness ?? item.origRoughness;
        if (item.mat.map) item.mat.map = null;
      }
      item.mat.needsUpdate = true;
    }
  }

  private collectPaintMaterials() {
    const seen = new Set<THREE.Material>();
    this.root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (!m || seen.has(m)) continue;
        const gd = (m.userData as any)?.godot || {};
        const name = m.name || '';
        const isPaint = !!(m.userData as any)?.isPaint || gd.kind === 'car_paint' || /^Paint(?:Skybox|_Rough|_Fade|$|_)/i.test(name);
        if (!isPaint || !('color' in m)) continue;
        seen.add(m);
        const mm = m as MatMapRecord['mat'];
        this.paintMats.push({ mat: mm, origColor: mm.color.clone(), origMap: mm.map || null });
      }
    });
  }

  /** Apply a custom wrap texture URL (or restore the configured paint color when cleared). */
  setWrap(url?: string | null, onLoad?: () => void) {
    const tok = ++this.wrapToken;
    if (this.wrapTex) { this.wrapTex.dispose(); this.wrapTex = undefined; }
    if (!url) {
      for (const item of this.paintMats) {
        item.mat.map = item.origMap;
        item.mat.color.copy(item.origColor);
        item.mat.needsUpdate = true;
      }
      return;
    }
    new THREE.TextureLoader().load(url, (tex) => {
      if (tok !== this.wrapToken) { tex.dispose(); return; }
      let hasUv1 = false;
      this.root.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh || !mesh.geometry?.attributes?.uv1) return;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        if (mats.some(m => this.paintMats.some(p => p.mat === m))) hasUv1 = true;
      });
      tex.flipY = false;
      tex.channel = hasUv1 ? 1 : 0;
      tex.colorSpace = (this.opts.gamma ?? true) ? THREE.NoColorSpace : THREE.SRGBColorSpace;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      this.wrapTex = tex;
      for (const item of this.paintMats) {
        item.mat.map = tex;
        // Studio env_energy (~4) + LightProbe amplify diffuse by ~4-5x; scale albedo like the paint table so wraps don't clip.
        item.mat.color.setScalar(0.18);
        item.mat.needsUpdate = true;
      }
      onLoad?.();
    }, undefined, (err) => console.warn(`tesla-view-card: wrap "${url}" failed to load`, err));
  }

  /** Marker nodes → anchors. The app's own tap targets (kind "marker") win over the root locators. */
  private buildMarkers() {
    const rank = (k: string) => k === 'marker' ? 0 : 1;
    for (const m of [...(this.def.markers || [])].sort((a, b) => rank(a.kind) - rank(b.kind))) {
      if (this.markers[m.name]) continue;
      let o = this.nodes[m.node];
      if (!o) {
        o = new THREE.Object3D(); o.name = m.node; o.position.fromArray(m.position);
        (m.parent && this.nodes[m.parent.split('/').pop()!]) || this.glbRoot;
        ((m.parent && this.nodes[m.parent.split('/').pop()!]) || this.glbRoot).add(o);
        this.nodes[m.node] = o;
      }
      this.markers[m.name] = o;
    }
    if (!this.markers.lights) {   // front light bar: derived from the body's bounding box (nose = −Z)
      const box = new THREE.Box3().setFromObject(this.glbRoot);
      const o = new THREE.Object3D(); o.name = 'LightsAnchor';
      o.position.set(0, box.min.y + 0.45 * (box.max.y - box.min.y), box.min.z + 0.1);
      this.glbRoot.add(o); this.nodes.LightsAnchor = o; this.markers.lights = o;
    }
  }

  private async loadWheels(want?: string | null) {
    const pick = resolveWheel(this.manifest, this.def, want);
    if (!pick) { console.warn('tesla-view-card: asset pack has no usable wheel'); return; }
    this.wheelName = pick.name;
    const w = pick.def;
    let scene: THREE.Object3D;
    if (w.kind === 'glb' && w.glb) {
      const [gltf, ov] = await Promise.all([loadGltf(w.glb, this.base), w.overrides ? fetchJson<SceneOverrides>(w.overrides, this.base).catch(() => null) : Promise.resolve(null)]);
      scene = gltf.scene;
      if (ov) {
        const byName: Record<string, THREE.Object3D> = {};
        applyOverrides(scene, ov, byName, this.factory);
        // the .tscn overrides the single mesh child by its Godot name; GDRE renames it in the GLB (e.g. GeminiDark → GeminiDark2)
        const mesh = scene.getObjectByProperty('isMesh', true) as THREE.Mesh | undefined;
        const slots = (Object.values(ov.nodes) as SceneOverrides['nodes'][string][]).find(n => n.materials)?.materials;
        if (mesh && slots) { const ms = meshesOf(mesh.parent!.children.length > 1 ? mesh.parent! : mesh); for (const [slot, key] of Object.entries(slots)) if (ms[+slot] && ov.materials[key]) ms[+slot].material = this.factory.build(ov.materials[key], key); }
      }
    } else if (w.kind === 'obj' && w.overrides) {
      scene = (await loadObjScene(await fetchJson<SceneOverrides>(w.overrides, this.base), this.factory, this.base)).root;
    } else return;
    if (w.root_matrix) new THREE.Matrix4().fromArray(w.root_matrix).decompose(scene.position, scene.quaternion, scene.scale);
    for (const n of this.def.pivots.wheels) this.nodes[n]?.add(scene.clone(true));
  }

  private async loadBrakes(performance: boolean) {
    const sets = this.def.brakes || {};
    const set = (performance && sets.performance) || sets[this.def.brakes_default || 'standard'] || Object.values(sets)[0];
    if (!set) return;
    const pivots = this.def.pivots.brakes || [];
    const [f, r] = await Promise.all([set.front ? fetchJson<SceneOverrides>(set.front, this.base) : null, set.rear ? fetchJson<SceneOverrides>(set.rear, this.base) : null]);
    for (const [i, pivot] of pivots.entries()) {
      const ov = i < 2 ? f : r; if (!ov) continue;
      const { root } = await loadObjScene(ov, this.factory, this.base);
      const p = this.nodes[pivot]; if (p) { p.add(root); p.visible = true; }
    }
  }

  private async loadAnimations() {
    const names = [...new Set(Object.values(this.def.closures || {}).flat())];
    await Promise.all(names.map(async n => {
      const path = this.def.animations?.[n]; if (!path) return;
      try { this.anims[n] = await fetchJson<AnimJson>(path, this.base); } catch (e) { console.warn(`tesla-view-card: animation ${n} failed`, e); }
    }));
  }

  // ---------- closures ----------
  /** open/close a closure; animate=false seeks to the end state immediately (initial sync) */
  setClosure(channel: string, open: boolean, animate = true) {
    for (const name of this.def.closures?.[channel] || []) {
      const json = this.anims[name]; if (!json) continue;
      const p = this.players[name] || (this.players[name] = { t: 0, dir: 0, json });
      if (animate) p.dir = open ? 1 : -1;
      else { p.t = open ? json.length : 0; p.dir = 0; this.applyAnim(json, p.t); }
    }
  }
  hasClosure(channel: string) { return (this.def.closures?.[channel] || []).some(n => this.anims[n]); }

  private applyAnim(j: AnimJson, t: number) {
    const P = new THREE.Vector3(), Q = new THREE.Quaternion(), P2 = new THREE.Vector3(), Q2 = new THREE.Quaternion();
    for (const tr of j.tracks) {
      const node = this.nodes[tr.nodePath.split('/').pop()!]; if (!node || !tr.keys.length) continue;
      const k = tr.keys; let a: AnimKey, b: AnimKey, f = 0;
      if (t <= k[0].time) a = b = k[0]; else if (t >= k[k.length - 1].time) a = b = k[k.length - 1];
      else { let i = 1; while (k[i].time < t) i++; a = k[i - 1]; b = k[i]; f = (t - a.time) / (b.time - a.time); }
      if (a.position && b.position) node.position.copy(P.fromArray(a.position).lerp(P2.fromArray(b.position), f));
      if (a.quaternion && b.quaternion) node.quaternion.copy(Q.fromArray(a.quaternion).slerp(Q2.fromArray(b.quaternion), f));
      if (a.scale && b.scale) node.scale.copy(P.fromArray(a.scale).lerp(P2.fromArray(b.scale), f));
    }
  }

  // ---------- lights ----------
  setLights(states: Record<string, boolean>) {
    Object.assign(this.lightState, states);
    this.applyLights();
  }
  private applyLights() {
    const on = new Set<string>(), offHide = new Set<string>();
    const flashing = this.flash && performance.now() < this.flash.until;
    for (const [name, g] of Object.entries(this.lights)) {
      const active = this.lightState[name] || (flashing && (name === 'headlights' || name === 'drl'));
      if (active) { g.on.forEach(n => on.add(n)); (g.off || []).forEach(n => offHide.add(n)); }
    }
    for (const g of Object.values(this.lights)) { g.on.forEach(n => this.setVisible([n], on.has(n))); (g.off || []).forEach(n => this.setVisible([n], !offHide.has(n))); }
  }
  /** VehicleManager.on_flash_headlights (timing from the pack's environment.flash) */
  flashLights(count = 1, onChange?: () => void) {
    if (this.flash) clearTimeout(this.flash.timer);
    const dur = (this.manifest.environment?.flash?.duration_s ?? 1.5) * 1000, gap = (this.manifest.environment?.flash?.interval_s ?? 1) * 1000;
    let i = 0;
    const step = () => {
      if (i++ >= count) { this.flash = undefined; this.applyLights(); onChange?.(); return; }
      this.flash = { until: performance.now() + dur, timer: setTimeout(() => { this.applyLights(); onChange?.(); this.flash!.timer = setTimeout(step, gap); }, dur) };
      this.applyLights(); onChange?.();
    };
    step();
  }

  // ---------- charge cable ----------
  /** plugged → cable in the port (Vehicle.gd::update_charge_state); state drives PowerflowSingle */
  setCable(plugged: boolean, state: ChargingState) {
    if (!plugged) { if (this.cable) this.cable.group.visible = false; return; }
    if (!this.cable) {
      if (!this.cableDef) return;
      if (!this.cablePending) this.cablePending = this.loadCable(this.cableDef);
      this.cablePending.then(() => this.setCable(true, state));
      return;
    }
    this.cable.group.visible = true;
    this.cable.state = state;
    const f = this.cable.flow.flow;
    // port LED colours: green flowing while charging, solid green when complete, amber pulse when stopped / no power
    if (state === 'charging') { f.uFlowState.value = 1; f.uFlowColor.value.setRGB(0.18, 0.8, 0.44); }
    else if (state === 'complete') { f.uFlowState.value = 3; f.uFlowColor.value.setRGB(0.18, 0.8, 0.44); }
    else if (state === 'stopped') { f.uFlowState.value = 2; f.uFlowColor.value.setRGB(1.0, 0.69, 0.0); }
    else { f.uFlowState.value = 0; }
  }
  private async loadCable(cable: CableDef) {
    const ov = await fetchJson<SceneOverrides>(cable.overrides, this.base);
    const T = this.factory.textures;
    // the flow node's PowerflowSingle ShaderMaterial carries the textures as params
    const flowNode = cable.flow_node && ov.nodes[cable.flow_node];
    const flowKey = flowNode?.materials ? Object.values(flowNode.materials)[0] : undefined;
    const desc = flowKey ? ov.materials[flowKey] : undefined;
    const bc = desc?.params?.texture_bc, mra = desc?.params?.texture_mra;
    const flow = new FlowMaterial(bc ? T.texture(bc, { color: true }) : null, mra ? T.packed(mra, 1, 1) : null, desc?.params || {});
    flow.transparent = true;
    const { root } = await loadObjScene(ov, this.factory, this.base, (node) => node === cable.flow_node ? flow : undefined);
    root.name = 'ChargeCable';
    ((this.def.pivots.charge_port && this.nodes[this.def.pivots.charge_port]) || this.glbRoot).add(root);
    this.cable = { group: root, flow, state: 'unknown' };
  }

  /** advance animations; returns true while something is still moving (caller keeps rendering) */
  update(dt: number): boolean {
    let busy = false;
    for (const p of Object.values(this.players)) {
      if (p.dir === 0) continue;
      p.t = THREE.MathUtils.clamp(p.t + dt * p.dir, 0, p.json.length); this.applyAnim(p.json, p.t);
      if ((p.dir > 0 && p.t >= p.json.length) || (p.dir < 0 && p.t <= 0)) p.dir = 0; else busy = true;
    }
    if (this.cable?.group.visible && this.cable.flow.flow.uFlowState.value !== 0) {
      const u = this.cable.flow.flow; u.uTime.value = (u.uTime.value + dt) % u.uPulseFreq.value; busy = true;
    }
    if (this.climate?.update(dt)) busy = true;
    if (this.flash) busy = true;
    return busy;
  }

  dispose() {
    this.climate?.dispose();
    this.wrapTex?.dispose();
    this.root?.traverse(o => { const m = o as THREE.Mesh; if (m.isMesh) m.geometry.dispose(); });
  }
}
