import * as THREE from 'three';

export interface SkySystem {
  mesh: THREE.Mesh;
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  ambientLight: THREE.AmbientLight;
  update(timeOfDayHours: number, focusTarget: THREE.Vector3): void;
  getSunDirection(): THREE.Vector3;
  /** Rebuilds the image-based lighting from the current sky. Call when the sun moves. */
  buildEnvironment(renderer: THREE.WebGLRenderer): void;
  environmentStale(): boolean;
  /** Changes whenever the snapped shadow centre moves, so the shadow pass can be skipped. */
  shadowEpoch(): number;
  dispose(): void;
}

// Rayleigh + Mie single scattering with a sun disc, evaluated in view direction.
// Constants: Earth Rayleigh coefficients (680/550/440 nm), scale heights 8 km and 1.2 km.
const VERT_SHADER = /* glsl */ `
  varying vec3 vWorldPosition;
  void main() {
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    vWorldPosition = worldPosition.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
  }
`;

const FRAG_SHADER = /* glsl */ `
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uSunE;
  uniform float uTurbidity;
  varying vec3 vWorldPosition;

  const float PI = 3.141592653589793;
  // Rayleigh scattering coefficients per metre at 680/550/440 nm and scale heights of air and aerosol.
  const vec3 BETA_R = vec3(5.8e-6, 13.5e-6, 33.1e-6);
  const float H_R = 8000.0;
  const float H_M = 1200.0;

  // Relative optical air mass, Kasten & Young style.
  float airMass(float c) {
    float a = degrees(acos(clamp(c, 0.0, 1.0)));
    return 1.0 / (max(c, 0.015) + 0.50572 * pow(max(96.07995 - a, 0.05), -1.6364));
  }

  void main() {
    vec3 dir = normalize(vWorldPosition - cameraPosition);
    vec3 sun = normalize(uSunDir);
    float cosT = dot(dir, sun);
    float betaM = 21e-6 * uTurbidity;
    vec3 ext = BETA_R * H_R + vec3(betaM * H_M);
    vec3 sunT = exp(-ext * airMass(sun.y) * 0.9);
    float mV = airMass(max(dir.y, 0.002));
    vec3 viewT = exp(-ext * mV);
    float pR = (3.0 / (16.0 * PI)) * (1.0 + cosT * cosT);
    float g = 0.76;
    float pM = (1.0 - g * g) / (4.0 * PI) * pow(max(1.0 + g * g - 2.0 * g * cosT, 1e-3), -1.5) * (g < 0.0 ? 1.0 : 1.0);
    // Single scattering along the view ray (1 - T_view) times the sun's transmittance.
    vec3 scatter = (BETA_R * H_R * pR + vec3(betaM * H_M) * pM) * 2.0;
    vec3 L = uSunE * uSunColor * sunT * scatter * (1.0 - viewT) * 16.0;
    // Warmer, thicker air near the horizon.
    float horizon = exp(-max(dir.y, 0.0) * 9.0);
    L += uSunColor * uSunE * sunT * horizon * (0.05 + 0.12 * pow(max(cosT, 0.0), 2.0));
    // Aureole and the disc itself (kept below the bloom threshold of the tonemapper).
    L += uSunColor * uSunE * sunT * (pow(max(cosT, 0.0), 180.0) * 1.6 + pow(max(cosT, 0.0), 14.0) * 0.12);
    L += uSunColor * uSunE * sunT * smoothstep(0.99980, 0.99996, cosT) * 22.0;
    // Below the horizon the dome fades into a dim, warm ground so reflections stay coherent.
    float ground = smoothstep(0.012, -0.06, dir.y);
    vec3 groundCol = vec3(0.17, 0.15, 0.125) * (0.25 + 0.75 * max(sun.y, 0.0));
    L = mix(L, max(groundCol, L * 0.18), ground);
    gl_FragColor = vec4(L, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export function createSkySystem(scene: THREE.Scene): SkySystem {
  const uniforms = {
    uSunDir: { value: new THREE.Vector3(0.5, 0.5, 0.5).normalize() },
    uSunColor: { value: new THREE.Color('#fff4e2') },
    uSunE: { value: 3.2 },
    uTurbidity: { value: 2.4 },
  };

  const skyGeo = new THREE.SphereGeometry(36000, 48, 28);
  const skyMat = new THREE.ShaderMaterial({
    vertexShader: VERT_SHADER,
    fragmentShader: FRAG_SHADER,
    uniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });

  const mesh = new THREE.Mesh(skyGeo, skyMat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -10;
  scene.add(mesh);

  // Small copy of the dome used only to bake image-based lighting.
  const envScene = new THREE.Scene();
  const envDome = new THREE.Mesh(skyGeo, skyMat);
  envDome.frustumCulled = false;
  envScene.add(envDome);
  let envTarget: THREE.WebGLRenderTarget | null = null;
  let stale = true;

  const sunLight = new THREE.DirectionalLight('#fff2da', 2.4);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.near = 50;
  sunLight.shadow.camera.far = 2600;
  const shadowExtent = 185;
  sunLight.shadow.camera.left = -shadowExtent;
  sunLight.shadow.camera.right = shadowExtent;
  sunLight.shadow.camera.top = shadowExtent;
  sunLight.shadow.camera.bottom = -shadowExtent;
  sunLight.shadow.bias = -0.00006;
  sunLight.shadow.normalBias = 0.12;
  scene.add(sunLight);
  scene.add(sunLight.target);

  const hemiLight = new THREE.HemisphereLight('#b5d4f7', '#8b7b66', 0.85);
  scene.add(hemiLight);
  const ambientLight = new THREE.AmbientLight('#d4dce8', 0.22);
  scene.add(ambientLight);

  const sunDir = new THREE.Vector3();
  const lastBaked = new THREE.Vector3(9, 9, 9);
  const topDay = new THREE.Color('#3572be');
  const horDay = new THREE.Color('#d7e5f2');
  const horGolden = new THREE.Color('#f0c89f');
  const sunDay = new THREE.Color('#fff7e8');
  const sunGolden = new THREE.Color('#ffc47d');
  const fogColor = new THREE.Color();
  let epoch = 0;
  let lastSnap = '';

  function update(timeOfDayHours: number, focusTarget: THREE.Vector3) {
    const dayProgress = Math.max(0, Math.min(1, (timeOfDayHours - 5.5) / 14.0));
    const azimuth = (dayProgress - 0.5) * Math.PI * 1.15; // East -> South -> West
    const elevAngle = Math.sin(dayProgress * Math.PI) * (54 * (Math.PI / 180)) + 0.04;
    const cosE = Math.cos(elevAngle);
    sunDir.set(Math.sin(azimuth) * cosE, Math.sin(elevAngle), Math.cos(azimuth) * cosE * 0.85).normalize();
    const sunElev = sunDir.y;
    const goldenT = 1 - Math.max(0, Math.min(1, (sunElev - 0.12) / 0.42));
    const lowSun = Math.max(0.06, Math.min(1, sunElev * 4.2));

    // Scattering strength and haze: bright and clear at noon, warm and thicker near the horizon.
    uniforms.uSunDir.value.copy(sunDir);
    uniforms.uSunColor.value.copy(sunDay).lerp(sunGolden, goldenT * 0.85);
    uniforms.uSunE.value = (0.35 + 3.1 * lowSun) * (1 + goldenT * 0.35);
    uniforms.uTurbidity.value = 2.1 + goldenT * 2.6;

    const snap = 16;
    const tx = Math.round(focusTarget.x / snap) * snap;
    const tz = Math.round(focusTarget.z / snap) * snap;
    const ty = focusTarget.y;
    const key = `${tx}|${ty}|${tz}`;
    if (key !== lastSnap) { lastSnap = key; epoch++; }
    sunLight.target.position.set(tx, ty, tz);
    sunLight.position.set(tx + sunDir.x * 1100, ty + sunDir.y * 1100, tz + sunDir.z * 1100);
    sunLight.color.copy(sunDay).lerp(sunGolden, goldenT * 0.85);
    sunLight.intensity = 1.1 + Math.max(0, sunElev) * 2.1;

    hemiLight.color.copy(topDay).lerp(new THREE.Color('#eef4fa'), 0.45).lerp(horGolden, goldenT * 0.35);
    hemiLight.groundColor.set('#86745e').lerp(new THREE.Color('#5a4e42'), goldenT * 0.5);
    hemiLight.intensity = 0.22 + Math.max(0, sunElev) * 0.3;
    ambientLight.intensity = 0.08 + Math.max(0, sunElev) * 0.06;

    fogColor.copy(horDay).lerp(horGolden, goldenT * 0.85);
    if (scene.fog instanceof THREE.FogExp2) scene.fog.color.copy(fogColor);
    mesh.position.set(tx, 0, tz);

    if (sunDir.distanceToSquared(lastBaked) > 0.00004) stale = true;
  }

  function buildEnvironment(renderer: THREE.WebGLRenderer) {
    const generator = new THREE.PMREMGenerator(renderer);
    const target = generator.fromScene(envScene, 0.02, 1, 100000);
    generator.dispose();
    envTarget?.dispose();
    envTarget = target;
    scene.environment = target.texture;
    scene.environmentIntensity = 0.62;
    lastBaked.copy(sunDir);
    stale = false;
  }

  return {
    mesh,
    sunLight,
    hemiLight,
    ambientLight,
    update,
    getSunDirection: () => sunDir.clone(),
    buildEnvironment,
    environmentStale: () => stale,
    shadowEpoch: () => epoch,
    dispose() {
      skyGeo.dispose();
      skyMat.dispose();
      envTarget?.dispose();
    },
  };
}
