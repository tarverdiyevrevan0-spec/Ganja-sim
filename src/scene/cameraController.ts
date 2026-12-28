import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ElevationSampler } from '../geo/elevation';

export type CameraMode = 'orbit' | 'explore';

interface FlyAnim {
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startTarget: THREE.Vector3;
  endTarget: THREE.Vector3;
  elapsed: number;
  duration: number;
}

export class CameraController {
  readonly controls: OrbitControls;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly domElement: HTMLElement;
  private readonly elevation: ElevationSampler;

  private mode: CameraMode = 'orbit';
  private readonly keys = new Set<string>();
  private flyAnim: FlyAnim | null = null;

  // Explore mode orientation
  private yaw = 0;
  private pitch = -0.18;
  private isDraggingLook = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private pointerDownPos = { x: 0, y: 0 };
  private didDragRecently = false;

  private readonly forward = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly moveDelta = new THREE.Vector3();
  private readonly upVec = new THREE.Vector3(0, 1, 0);

  private readonly onKeyDownBound: (e: KeyboardEvent) => void;
  private readonly onKeyUpBound: (e: KeyboardEvent) => void;
  private readonly onBlurBound: () => void;
  private readonly onPointerDownBound: (e: PointerEvent) => void;
  private readonly onPointerMoveBound: (e: PointerEvent) => void;
  private readonly onPointerUpBound: () => void;
  private readonly onWheelBound: (e: WheelEvent) => void;

  constructor(
    camera: THREE.PerspectiveCamera,
    domElement: HTMLElement,
    elevation: ElevationSampler
  ) {
    this.camera = camera;
    this.domElement = domElement;
    this.elevation = elevation;

    this.controls = new OrbitControls(camera, domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.065;
    this.controls.screenSpacePanning = false;
    this.controls.maxPolarAngle = Math.PI * 0.485;
    this.controls.minPolarAngle = 0.08;
    this.controls.minDistance = 18;
    this.controls.maxDistance = 1900;
    this.controls.rotateSpeed = 0.72;
    this.controls.panSpeed = 0.85;
    this.controls.zoomSpeed = 1.05;

    // Right-drag pans, left-drag rotates, middle-drag zooms (standard 3D map feel)
    this.controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.PAN,
    };

    this.onKeyDownBound = (e) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      this.keys.add(e.code);
      if (e.code === 'Space' && this.mode === 'explore') {
        e.preventDefault();
      }
      if (
        e.code === 'ArrowUp' ||
        e.code === 'ArrowDown' ||
        e.code === 'ArrowLeft' ||
        e.code === 'ArrowRight'
      ) {
        e.preventDefault();
      }
      // Cancel fly animation on manual movement
      if (
        e.code === 'KeyW' ||
        e.code === 'KeyA' ||
        e.code === 'KeyS' ||
        e.code === 'KeyD' ||
        e.code === 'ArrowUp' ||
        e.code === 'ArrowDown'
      ) {
        this.flyAnim = null;
      }
    };

    this.onKeyUpBound = (e) => {
      this.keys.delete(e.code);
    };

    this.onBlurBound = () => {
      this.keys.clear();
      this.isDraggingLook = false;
    };

    this.onPointerDownBound = (e) => {
      this.pointerDownPos = { x: e.clientX, y: e.clientY };
      this.didDragRecently = false;
      this.flyAnim = null;
      if (this.mode === 'explore') {
        this.isDraggingLook = true;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
        this.syncYawPitchFromCamera();
      }
    };

    this.onPointerMoveBound = (e) => {
      if (Math.hypot(e.clientX - this.pointerDownPos.x, e.clientY - this.pointerDownPos.y) > 6) {
        this.didDragRecently = true;
      }
      if (this.mode === 'explore' && this.isDraggingLook) {
        const dx = e.clientX - this.lastPointerX;
        const dy = e.clientY - this.lastPointerY;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
        this.yaw -= dx * 0.0042;
        this.pitch = Math.max(-1.42, Math.min(1.42, this.pitch - dy * 0.0042));
      }
    };

    this.onPointerUpBound = () => {
      this.isDraggingLook = false;
    };

    this.onWheelBound = (e) => {
      if (this.mode === 'explore') {
        this.camera.getWorldDirection(this.forward);
        const step = -Math.sign(e.deltaY) * 18;
        this.camera.position.addScaledVector(this.forward, step);
        this.clampAboveTerrain(2.2);
      } else {
        this.flyAnim = null;
      }
    };

    window.addEventListener('keydown', this.onKeyDownBound);
    window.addEventListener('keyup', this.onKeyUpBound);
    window.addEventListener('blur', this.onBlurBound);
    domElement.addEventListener('pointerdown', this.onPointerDownBound);
    window.addEventListener('pointermove', this.onPointerMoveBound);
    window.addEventListener('pointerup', this.onPointerUpBound);
    domElement.addEventListener('wheel', this.onWheelBound, { passive: true });
  }

  getMode(): CameraMode {
    return this.mode;
  }

  wasDrag(): boolean {
    return this.didDragRecently;
  }

  setMode(mode: CameraMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.flyAnim = null;
    this.isDraggingLook = false;

    if (mode === 'explore') {
      this.controls.enabled = false;
      this.syncYawPitchFromCamera();
      // Gently bring down to comfortable drone/street altitude if very high
      const groundY = this.elevation.sampleLocalY(this.camera.position.x, this.camera.position.z);
      if (this.camera.position.y - groundY > 120) {
        this.camera.position.y = groundY + 42;
      }
      this.pitch = Math.max(-0.55, Math.min(0.25, this.pitch));
    } else {
      // Transition cleanly back to OrbitControls looking forward from current eye
      this.controls.enabled = true;
      this.camera.getWorldDirection(this.forward);
      const dist = 220;
      const tx = this.camera.position.x + this.forward.x * dist;
      const tz = this.camera.position.z + this.forward.z * dist;
      const ty = this.elevation.sampleLocalY(tx, tz);
      this.controls.target.set(tx, ty, tz);
      this.controls.update();
    }
  }

  getFocusPoint(): THREE.Vector3 {
    if (this.mode === 'orbit') {
      return this.controls.target;
    }
    return this.camera.position;
  }

  getHeadingDegrees(): number {
    this.camera.getWorldDirection(this.forward);
    const angle = Math.atan2(this.forward.x, -this.forward.z) * (180 / Math.PI);
    return (angle + 360) % 360;
  }

  setViewImmediate(x: number, z: number, distance = 320, azimuthDeg = 28, pitchDeg = 34): void {
    this.flyAnim = null;
    const groundY = this.elevation.sampleLocalY(x, z);
    const az = (azimuthDeg * Math.PI) / 180;
    const el = (pitchDeg * Math.PI) / 180;
    const target = new THREE.Vector3(x, groundY + 4, z);
    const pos = new THREE.Vector3(
      x + Math.sin(az) * Math.cos(el) * distance,
      groundY + Math.sin(el) * distance + 6,
      z + Math.cos(az) * Math.cos(el) * distance
    );
    this.camera.position.copy(pos);
    this.controls.target.copy(target);
    this.controls.update();
    this.syncYawPitchFromCamera();
  }

  flyTo(x: number, z: number, distance = 220, duration = 1.05): void {
    const groundY = this.elevation.sampleLocalY(x, z);
    if (this.mode === 'explore') {
      this.setMode('orbit');
    }
    const endTarget = new THREE.Vector3(x, groundY + 4, z);
    // Preserve friendly oblique angle while moving to landmark
    const curOffset = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
    const horizLen = Math.hypot(curOffset.x, curOffset.z) || 1;
    const az = Math.atan2(curOffset.x / horizLen, curOffset.z / horizLen);
    const el = 0.56; // ~32 deg crisp architectural angle
    const endPos = new THREE.Vector3(
      x + Math.sin(az) * Math.cos(el) * distance,
      groundY + Math.sin(el) * distance + 8,
      z + Math.cos(az) * Math.cos(el) * distance
    );

    this.flyAnim = {
      startPos: this.camera.position.clone(),
      endPos,
      startTarget: this.controls.target.clone(),
      endTarget,
      elapsed: 0,
      duration,
    };
  }

  private syncYawPitchFromCamera(): void {
    this.camera.getWorldDirection(this.forward);
    this.yaw = Math.atan2(-this.forward.x, -this.forward.z);
    this.pitch = Math.asin(Math.max(-0.99, Math.min(0.99, this.forward.y)));
  }

  private clampAboveTerrain(minClearance: number): void {
    const g = this.elevation.sampleLocalY(this.camera.position.x, this.camera.position.z);
    if (this.camera.position.y < g + minClearance) {
      this.camera.position.y = g + minClearance;
    }
  }

  update(dt: number): void {
    if (this.flyAnim) {
      this.flyAnim.elapsed += dt;
      const rawT = Math.min(1, this.flyAnim.elapsed / this.flyAnim.duration);
      // Smooth cubic ease-out
      const t = 1 - Math.pow(1 - rawT, 3);
      this.camera.position.lerpVectors(this.flyAnim.startPos, this.flyAnim.endPos, t);
      this.controls.target.lerpVectors(this.flyAnim.startTarget, this.flyAnim.endTarget, t);
      if (rawT >= 1) this.flyAnim = null;
    }

    const boost = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') ? 2.6 : 1.0;

    if (this.mode === 'orbit') {
      const dist = this.camera.position.distanceTo(this.controls.target);
      const panSpeed = Math.max(40, Math.min(420, dist * 0.85)) * boost * dt;

      this.camera.getWorldDirection(this.forward);
      this.forward.y = 0;
      if (this.forward.lengthSq() > 1e-6) this.forward.normalize();
      this.right.crossVectors(this.forward, this.upVec).normalize();

      this.moveDelta.set(0, 0, 0);
      if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) this.moveDelta.addScaledVector(this.forward, panSpeed);
      if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) this.moveDelta.addScaledVector(this.forward, -panSpeed);
      if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) this.moveDelta.addScaledVector(this.right, panSpeed);
      if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) this.moveDelta.addScaledVector(this.right, -panSpeed);
      if (this.keys.has('KeyE')) this.moveDelta.y += panSpeed * 0.55;
      if (this.keys.has('KeyQ')) this.moveDelta.y -= panSpeed * 0.55;

      if (this.moveDelta.lengthSq() > 0) {
        this.camera.position.add(this.moveDelta);
        this.controls.target.add(this.moveDelta);
      }

      // Soft terrain follow on target height so panning stays grounded
      const targetGround = this.elevation.sampleLocalY(this.controls.target.x, this.controls.target.z);
      if (this.controls.target.y < targetGround) {
        const lift = targetGround - this.controls.target.y;
        this.controls.target.y += lift;
        this.camera.position.y += lift;
      }

      this.clampAboveTerrain(6.0);
      this.controls.update();
    } else {
      // Explore (Free-Fly / Street) mode
      const euler = new THREE.Euler(this.pitch, this.yaw, 0, 'YXZ');
      this.camera.quaternion.setFromEuler(euler);

      const moveSpeed = 38 * boost * dt;
      this.camera.getWorldDirection(this.forward);
      this.forward.normalize();
      this.right.crossVectors(this.forward, this.upVec).normalize();

      this.moveDelta.set(0, 0, 0);
      if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) this.moveDelta.addScaledVector(this.forward, moveSpeed);
      if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) this.moveDelta.addScaledVector(this.forward, -moveSpeed);
      if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) this.moveDelta.addScaledVector(this.right, moveSpeed);
      if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) this.moveDelta.addScaledVector(this.right, -moveSpeed);
      if (this.keys.has('Space') || this.keys.has('KeyE')) this.moveDelta.y += moveSpeed * 0.7;
      if (this.keys.has('KeyC') || this.keys.has('KeyQ')) this.moveDelta.y -= moveSpeed * 0.7;

      if (this.moveDelta.lengthSq() > 0) {
        this.camera.position.add(this.moveDelta);
      }
      this.clampAboveTerrain(2.0);
    }
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDownBound);
    window.removeEventListener('keyup', this.onKeyUpBound);
    window.removeEventListener('blur', this.onBlurBound);
    this.domElement.removeEventListener('pointerdown', this.onPointerDownBound);
    window.removeEventListener('pointermove', this.onPointerMoveBound);
    window.removeEventListener('pointerup', this.onPointerUpBound);
    this.domElement.removeEventListener('wheel', this.onWheelBound);
    this.controls.dispose();
  }
}
