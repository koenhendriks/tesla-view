import * as THREE from 'three';
import type { ModelClimateDef, PackClimate } from '../pack';
import type { ClimateMode } from '../types';
import type { TextureCache } from './assets';

const AIRFLOW_VERT = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// Port of Godot mobile/materials/airflow_shader.tres + airflow_above_shader.tres
const AIRFLOW_FRAG = `
  uniform sampler2D uNoise;
  uniform vec3 uColor;
  uniform float uTime;
  uniform vec2 uUvScale;
  uniform vec2 uScrollSpeed;
  uniform float uHasNoise;
  varying vec2 vUv;
  void main() {
    vec2 sampleUv = vUv * uUvScale - uTime * uScrollSpeed;
    float noiseVal = 0.55;
    if (uHasNoise > 0.5) {
      vec3 n = texture2D(uNoise, sampleUv).rgb;
      noiseVal = dot(n, vec3(0.333333));
    }
    float y = 1.0 - vUv.y;
    float ampX = max(0.0, 1.0 - abs(vUv.x - 0.5) * 2.0);
    float ampY = clamp(y / 0.05, 0.0, 1.0);
    float alpha = clamp(noiseVal * (1.0 - y) * ampY * ampX * 3.0, 0.0, 1.0);
    gl_FragColor = vec4(uColor, alpha);
  }
`;

// Port of Godot mobile/materials/defrost_front_shader.tres + defrost_front_above_shader.tres
const DEFROST_FRONT_FRAG = `
  uniform sampler2D uNoise;
  uniform vec3 uColor;
  uniform float uTime;
  uniform vec2 uUvScale;
  uniform vec2 uScrollSpeed;
  uniform float uShowAbove;
  uniform float uHasNoise;
  varying vec2 vUv;
  void main() {
    vec2 sampleUv = vec2(vUv.x * uUvScale.x + uTime * uScrollSpeed.x, vUv.y * uUvScale.y + uTime * uScrollSpeed.y);
    float noiseVal = 0.65;
    if (uHasNoise > 0.5) {
      noiseVal = texture2D(uNoise, sampleUv).r;
    }
    float mask = uShowAbove > 0.5 ? vUv.x : fract(vUv.x);
    float alpha = clamp(noiseVal * mask, 0.0, 1.0);
    gl_FragColor = vec4(uColor, alpha);
  }
`;

// Port of Godot mobile/materials/defrost_rear_shader.tres + defrost_rear_above_shader.tres
const DEFROST_REAR_FRAG = `
  uniform vec3 uColor;
  uniform float uAmplitude;
  uniform float uShowAbove;
  varying vec2 vUv;
  void main() {
    float mask = uShowAbove > 0.5 ? vUv.x : fract(vUv.x);
    float alpha = clamp(1.0 - mask * uAmplitude, 0.0, 1.0);
    gl_FragColor = vec4(uColor, alpha);
  }
`;

interface RoofMatRecord {
  mat: THREE.Material;
  origOpacity: number;
  origTransparent: boolean;
  origDepthWrite: boolean;
}

export interface ClimateStateInput {
  mode: ClimateMode;
  defrostFront: boolean;
  defrostRear: boolean;
  climateView: boolean;
}

/** Manages climate airflow/defrost shaders and roof-fade materials on a loaded vehicle. */
export class ClimateController {
  private airflowMeshes: THREE.Object3D[] = [];
  private defrostFrontMeshes: THREE.Object3D[] = [];
  private defrostRearMeshes: THREE.Object3D[] = [];
  private airflowChildMeshes: THREE.Mesh[] = [];
  private dfChildMeshes: THREE.Mesh[] = [];
  private drChildMeshes: THREE.Mesh[] = [];
  private airflowMaterials: THREE.ShaderMaterial[] = [];
  private defrostFrontMaterials: THREE.ShaderMaterial[] = [];
  private defrostRearMaterials: THREE.ShaderMaterial[] = [];
  private roofMaterials: RoofMatRecord[] = [];
  private noiseTex: THREE.Texture | null = null;

  private state: ClimateStateInput = { mode: 'off', defrostFront: false, defrostRear: false, climateView: false };
  private roofAlpha = 1.0;
  private roofTarget = 1.0;

  constructor(
    private readonly packClimate: PackClimate | undefined,
    modelClimate: ModelClimateDef | undefined,
    textures: TextureCache,
    private readonly gamma: boolean,
    private readonly root: THREE.Object3D,
  ) {
    const airCfg = packClimate?.airflow || {};
    const dfCfg = packClimate?.defrost_front || {};
    const drCfg = packClimate?.defrost_rear || {};

    const noisePath = packClimate?.noise_texture || airCfg.noise_texture || dfCfg.noise_texture;
    const noiseTex = noisePath ? textures.texture(noisePath, { color: false }) : null;
    this.noiseTex = noiseTex;
    const hasNoise = noiseTex?.image ? 1.0 : 0.0;

    const airflowSet = new Set((modelClimate?.airflow || ['Airflow_left', 'Airflow_right']).map(n => n.toLowerCase()));
    const dfSet = new Set((modelClimate?.defrost_front || ['Defrost_Front']).map(n => n.toLowerCase()));
    const drSet = new Set((modelClimate?.defrost_rear || ['Defrost_Rear']).map(n => n.toLowerCase()));
    const roofFadeSet = new Set(modelClimate?.roof_fade_materials || []);
    const seenRoof = new Set<THREE.Material>();
    const seenClimateMesh = new Set<THREE.Mesh>();

    const makeAirflowMat = () => {
      const mat = new THREE.ShaderMaterial({
        vertexShader: AIRFLOW_VERT,
        fragmentShader: AIRFLOW_FRAG,
        uniforms: {
          uNoise: { value: noiseTex },
          uHasNoise: { value: hasNoise },
          uColor: { value: this.hexToVec3(airCfg.colors?.cold, '#FFFFFF') },
          uTime: { value: Math.random() * (airCfg.loop ?? 10.0) },
          uUvScale: { value: new THREE.Vector2(...(airCfg.uv_scale || [1.5, 0.35])) },
          uScrollSpeed: { value: new THREE.Vector2(...(airCfg.scroll_speed || [0.0, -0.8])) },
        },
        transparent: true,
        blending: airCfg.blend_mode === 'normal' ? THREE.NormalBlending : THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      this.airflowMaterials.push(mat);
      return mat;
    };

    const makeDefrostFrontMat = () => {
      const mat = new THREE.ShaderMaterial({
        vertexShader: AIRFLOW_VERT,
        fragmentShader: DEFROST_FRONT_FRAG,
        uniforms: {
          uNoise: { value: noiseTex },
          uHasNoise: { value: hasNoise },
          uColor: { value: this.hexToVec3(dfCfg.color, '#ED4E3B') },
          uTime: { value: Math.random() * (dfCfg.loop ?? 10.0) },
          uUvScale: { value: new THREE.Vector2(...(dfCfg.uv_scale || [0.2, 1.0])) },
          uScrollSpeed: { value: new THREE.Vector2(...(dfCfg.scroll_speed || [0.5, 0.0])) },
          uShowAbove: { value: 1.0 },
        },
        transparent: true,
        depthWrite: false,
        side: dfCfg.cull_disabled === false ? THREE.FrontSide : THREE.DoubleSide,
      });
      this.defrostFrontMaterials.push(mat);
      return mat;
    };

    const makeDefrostRearMat = () => {
      const mat = new THREE.ShaderMaterial({
        vertexShader: AIRFLOW_VERT,
        fragmentShader: DEFROST_REAR_FRAG,
        uniforms: {
          uColor: { value: this.hexToVec3(drCfg.color, '#ED4E3B') },
          uAmplitude: { value: drCfg.amplitude ?? 1.0 },
          uShowAbove: { value: 1.0 },
        },
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      this.defrostRearMaterials.push(mat);
      return mat;
    };

    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh) {
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const mat of mats) {
          if (!mat || seenRoof.has(mat)) continue;
          const baseName = (mat.name || '').replace(/_uv\d+$/, '');
          if (roofFadeSet.has(mat.name) || roofFadeSet.has(baseName)) {
            seenRoof.add(mat);
            this.roofMaterials.push({
              mat,
              origOpacity: mat.opacity ?? 1.0,
              origTransparent: !!mat.transparent,
              origDepthWrite: !!mat.depthWrite,
            });
          }
        }
      }

      const nameLower = (obj.name || '').toLowerCase();
      const registerMesh = (m: THREE.Mesh, kind: 'airflow' | 'defrost_front' | 'defrost_rear') => {
        if (seenClimateMesh.has(m)) return;
        seenClimateMesh.add(m);
        if (kind === 'airflow') { m.material = makeAirflowMat(); this.airflowChildMeshes.push(m); this.airflowMeshes.push(m); }
        else if (kind === 'defrost_front') { m.material = makeDefrostFrontMat(); this.dfChildMeshes.push(m); this.defrostFrontMeshes.push(m); }
        else { m.material = makeDefrostRearMat(); this.drChildMeshes.push(m); this.defrostRearMeshes.push(m); }
      };

      if (airflowSet.has(nameLower)) {
        obj.traverse((child) => { if ((child as THREE.Mesh).isMesh) registerMesh(child as THREE.Mesh, 'airflow'); });
        this.airflowMeshes.push(obj);
      } else if (dfSet.has(nameLower)) {
        obj.traverse((child) => { if ((child as THREE.Mesh).isMesh) registerMesh(child as THREE.Mesh, 'defrost_front'); });
        this.defrostFrontMeshes.push(obj);
      } else if (drSet.has(nameLower)) {
        obj.traverse((child) => { if ((child as THREE.Mesh).isMesh) registerMesh(child as THREE.Mesh, 'defrost_rear'); });
        this.defrostRearMeshes.push(obj);
      } else if (mesh.isMesh) {
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const kind = mats.map(m => (m?.userData as any)?.climateKind).find(Boolean);
        if (kind === 'airflow' || kind === 'defrost_front' || kind === 'defrost_rear') registerMesh(mesh, kind);
      }
    });

    console.debug(
      `tesla-view-card: climate init (airflow=${this.airflowChildMeshes.length}, df=${this.dfChildMeshes.length}, dr=${this.drChildMeshes.length}, roof=${this.roofMaterials.length})`,
    );
    this.sync();
  }

  private hexToVec3(hex: string | undefined, fallback: string): THREE.Vector3 {
    const c = new THREE.Color().setStyle(hex || fallback, this.gamma ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace);
    return new THREE.Vector3(c.r, c.g, c.b);
  }

  setState(next: Partial<ClimateStateInput>) {
    Object.assign(this.state, next);
    this.sync();
  }

  setView(climateView: boolean) {
    if (this.state.climateView === climateView) return;
    this.state.climateView = climateView;
    this.sync();
  }

  private sync() {
    const airCfg = this.packClimate?.airflow || {};
    const airflowOn = this.state.mode !== 'off';
    const showAbove = this.state.climateView;

    const cols = showAbove ? (airCfg.colors_above || airCfg.colors || {}) : (airCfg.colors || {});
    const waveHex = this.state.mode === 'heat' ? (cols.heat || '#EA4040') : (cols.cold || '#FFFFFF');
    const waveVec = this.hexToVec3(waveHex, '#FFFFFF');

    const setOverlayVisible = (objs: THREE.Object3D[], on: boolean) => {
      for (const m of objs) {
        m.visible = on;
        if (on) {
          for (let p = m.parent; p && p !== this.root; p = p.parent) p.visible = true;
        }
      }
    };
    setOverlayVisible(this.airflowMeshes, airflowOn);
    setOverlayVisible(this.defrostFrontMeshes, this.state.defrostFront);
    setOverlayVisible(this.defrostRearMeshes, this.state.defrostRear);

    for (const m of this.airflowChildMeshes) m.renderOrder = showAbove ? 10 : 2;
    for (const m of this.dfChildMeshes) m.renderOrder = showAbove ? 11 : 3;
    for (const m of this.drChildMeshes) m.renderOrder = showAbove ? 11 : 3;

    for (const mat of this.airflowMaterials) {
      mat.uniforms.uColor.value.copy(waveVec);
      mat.depthTest = !showAbove;
      mat.needsUpdate = true;
    }
    for (const mat of this.defrostFrontMaterials) {
      mat.uniforms.uShowAbove.value = showAbove ? 1.0 : 0.0;
      mat.depthTest = !showAbove;
      mat.needsUpdate = true;
    }
    for (const mat of this.defrostRearMaterials) {
      mat.uniforms.uShowAbove.value = showAbove ? 1.0 : 0.0;
      mat.side = showAbove ? THREE.DoubleSide : THREE.FrontSide;
      mat.needsUpdate = true;
    }

    this.roofTarget = this.state.climateView ? 0.0 : 1.0;
  }

  update(dt: number): boolean {
    let busy = false;
    const hasNoise = this.noiseTex?.image ? 1.0 : 0.0;
    const airflowOn = this.state.mode !== 'off' && this.airflowMaterials.length > 0;
    const dfOn = this.state.defrostFront && this.defrostFrontMaterials.length > 0;

    if (airflowOn) {
      const airSpeed = this.packClimate?.airflow?.speed ?? 0.5;
      const airLoop = this.packClimate?.airflow?.loop ?? 10.0;
      for (const mat of this.airflowMaterials) {
        mat.uniforms.uHasNoise.value = hasNoise;
        mat.uniforms.uTime.value = (mat.uniforms.uTime.value + dt * airSpeed) % airLoop;
      }
      busy = true;
    }
    if (dfOn) {
      const dfSpeed = this.packClimate?.defrost_front?.speed ?? 0.5;
      const dfLoop = this.packClimate?.defrost_front?.loop ?? 10.0;
      for (const mat of this.defrostFrontMaterials) {
        mat.uniforms.uHasNoise.value = hasNoise;
        mat.uniforms.uTime.value = (mat.uniforms.uTime.value + dt * dfSpeed) % dfLoop;
      }
      busy = true;
    }

    const fadeDur = this.packClimate?.roof_fade_duration_s || 0.75;
    if (Math.abs(this.roofAlpha - this.roofTarget) > 0.001) {
      const step = dt / fadeDur;
      if (this.roofAlpha < this.roofTarget) this.roofAlpha = Math.min(this.roofTarget, this.roofAlpha + step);
      else this.roofAlpha = Math.max(this.roofTarget, this.roofAlpha - step);
      const eased = this.roofAlpha * this.roofAlpha * (3.0 - 2.0 * this.roofAlpha);
      for (const r of this.roofMaterials) {
        r.mat.opacity = r.origOpacity * eased;
        r.mat.transparent = eased < 0.999 || r.origTransparent;
        r.mat.depthWrite = eased > 0.99 ? r.origDepthWrite : false;
      }
      busy = true;
    }

    return busy;
  }

  dispose() {
    for (const m of this.airflowMaterials) m.dispose();
    for (const m of this.defrostFrontMaterials) m.dispose();
    for (const m of this.defrostRearMaterials) m.dispose();
  }
}
