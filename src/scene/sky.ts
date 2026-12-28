import * as THREE from 'three';

export interface SkySystem {
  mesh: THREE.Mesh;
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  ambientLight: THREE.AmbientLight;
  update(timeOfDayHours: number, focusTarget: THREE.Vector3): void;
  getSunDirection(): THREE.Vector3;
  dispose(): void;
}

const VERT_SHADER = /* glsl */ `
  varying vec3 vWorldPosition;
  void main() {
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    vWorldPosition = worldPosition.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
  }
`;

const FRAG_SHADER = /* glsl */ `
  uniform vec3 uTopColor;
  uniform vec3 uHorizonColor;
  uniform vec3 uGroundColor;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uSunIntensity;
  varying vec3 vWorldPosition;

  void main() {
    vec3 dir = normalize(vWorldPosition);
    float h = dir.y;

    // Sky gradient above horizon
    float skyMix = pow(clamp(h, 0.0, 1.0), 0.55);
    vec3 sky = mix(uHorizonColor, uTopColor, skyMix);

    // Subtle ground haze below horizon
    float groundMix = pow(clamp(-h, 0.0, 1.0), 0.65);
    vec3 col = h >= 0.0 ? sky : mix(uHorizonColor, uGroundColor, groundMix);

    // Mie-like sun glow
    float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
    float sunHalo = pow(sunDot, 12.0) * 0.35 * uSunIntensity;
    float sunDisc = smoothstep(0.9992, 0.99975, sunDot) * 2.2 * uSunIntensity;
    col += uSunColor * (sunHalo + sunDisc);

    // Extra warmth near horizon toward the sun
    float horizonBand = exp(-abs(h) * 6.0);
    col += uSunColor * pow(sunDot, 4.0) * horizonBand * 0.25 * uSunIntensity;

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export function createSkySystem(scene: THREE.Scene): SkySystem {
  const uniforms = {
    uTopColor: { value: new THREE.Color('#3b73b9') },
    uHorizonColor: { value: new THREE.Color('#dbe8f2') },
    uGroundColor: { value: new THREE.Color('#b6aa94') },
    uSunDir: { value: new THREE.Vector3(0.5, 0.5, 0.5).normalize() },
    uSunColor: { value: new THREE.Color('#fff2d6') },
    uSunIntensity: { value: 1.0 },
  };

  const skyGeo = new THREE.SphereGeometry(36000, 32, 20);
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
  const topDay = new THREE.Color('#3572be');
  const topGolden = new THREE.Color('#2d5082');
  const topDawn = new THREE.Color('#25365a');
  const horDay = new THREE.Color('#d7e5f2');
  const horGolden = new THREE.Color('#f0c89f');
  const horDawn = new THREE.Color('#d79476');
  const sunDay = new THREE.Color('#fff7e8');
  const sunGolden = new THREE.Color('#ffc47d');
  const fogColor = new THREE.Color();

  function update(timeOfDayHours: number, focusTarget: THREE.Vector3) {
    // Map hours [5.5 .. 19.5] to realistic sun arc over Ganja (approx. lat 40.7°N)
    const dayProgress = Math.max(0, Math.min(1, (timeOfDayHours - 5.5) / 14.0));
    const azimuth = (dayProgress - 0.5) * Math.PI * 1.15; // East -> South -> West
    const elevAngle = Math.sin(dayProgress * Math.PI) * (54 * (Math.PI / 180)) + 0.04;

    const cosE = Math.cos(elevAngle);
    sunDir.set(
      Math.sin(azimuth) * cosE,
      Math.sin(elevAngle),
      Math.cos(azimuth) * cosE * 0.85
    ).normalize();

    const sunElev = sunDir.y;
    const goldenT = 1 - Math.max(0, Math.min(1, (sunElev - 0.12) / 0.42));
    const dawnT = 1 - Math.max(0, Math.min(1, (sunElev - 0.04) / 0.18));

    uniforms.uSunDir.value.copy(sunDir);
    uniforms.uTopColor.value
      .copy(topDay)
      .lerp(topGolden, goldenT * 0.85)
      .lerp(topDawn, dawnT * 0.7);
    uniforms.uHorizonColor.value
      .copy(horDay)
      .lerp(horGolden, goldenT * 0.9)
      .lerp(horDawn, dawnT * 0.65);
    uniforms.uGroundColor.value.copy(uniforms.uHorizonColor.value).multiplyScalar(0.88);
    uniforms.uSunColor.value.copy(sunDay).lerp(sunGolden, goldenT * 0.9);
    uniforms.uSunIntensity.value = Math.max(0.2, Math.min(1.0, sunElev * 4.5));

    // Keep shadow frustum centered cleanly around camera focus target (snapped to avoid shadow swimming)
    const snap = 16;
    const tx = Math.round(focusTarget.x / snap) * snap;
    const tz = Math.round(focusTarget.z / snap) * snap;
    const ty = focusTarget.y;

    sunLight.target.position.set(tx, ty, tz);
    sunLight.position.set(
      tx + sunDir.x * 1100,
      ty + sunDir.y * 1100,
      tz + sunDir.z * 1100
    );
    sunLight.color.copy(sunDay).lerp(sunGolden, goldenT * 0.85);
    sunLight.intensity = 1.35 + Math.max(0, sunElev) * 2.5;

    hemiLight.color.copy(uniforms.uTopColor.value).lerp(new THREE.Color('#eef4fa'), 0.45);
    hemiLight.groundColor.set('#86745e').lerp(new THREE.Color('#5a4e42'), dawnT * 0.5);
    hemiLight.intensity = 0.48 + Math.max(0, sunElev) * 0.52;

    ambientLight.intensity = 0.16 + Math.max(0, sunElev) * 0.12;

    // Sync scene fog with horizon color
    fogColor.copy(uniforms.uHorizonColor.value);
    if (scene.fog instanceof THREE.FogExp2) {
      scene.fog.color.copy(fogColor);
    }

    // Center sky dome around camera target so it never clips
    mesh.position.set(focusTarget.x, 0, focusTarget.z);
  }

  return {
    mesh,
    sunLight,
    hemiLight,
    ambientLight,
    update,
    getSunDirection: () => sunDir.clone(),
    dispose() {
      skyGeo.dispose();
      skyMat.dispose();
    },
  };
}
