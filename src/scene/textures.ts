import * as THREE from 'three';

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  return [canvas, ctx];
}

function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Generates lightweight procedural facade texture with subtle repeating windows
 * and masonry grain. Designed to be multiplied by per-building vertex colors.
 * Tile covers ~16m wide x 16m tall (about 5 floors).
 */
export function createFacadeTexture(): THREE.CanvasTexture {
  const size = 512;
  const [canvas, ctx] = makeCanvas(size, size);
  const rand = seededRand(406828);

  // Neutral bright base so vertex color tints accurately
  ctx.fillStyle = '#ece9e2';
  ctx.fillRect(0, 0, size, size);

  // Subtle stucco/stone horizontal coursing & noise
  for (let y = 0; y < size; y += 2) {
    const shade = 230 + Math.floor((rand() - 0.5) * 18);
    ctx.fillStyle = `rgb(${shade},${shade - 2},${shade - 5})`;
    ctx.fillRect(0, y, size, 2);
  }

  // 5 horizontal floors x 4 window bays per tile
  const cols = 4;
  const rows = 5;
  const cellW = size / cols;
  const cellH = size / rows;

  for (let r = 0; r < rows; r++) {
    // Subtle floor slab band
    ctx.fillStyle = 'rgba(130, 122, 110, 0.14)';
    ctx.fillRect(0, r * cellH, size, 3);

    for (let c = 0; c < cols; c++) {
      const wx = c * cellW + cellW * 0.27;
      const wy = r * cellH + cellH * 0.25;
      const ww = cellW * 0.46;
      const wh = cellH * 0.50;

      // Subtle window recess shadow
      ctx.fillStyle = 'rgba(72, 68, 62, 0.16)';
      ctx.fillRect(wx - 2, wy - 2, ww + 4, wh + 4);

      // Glass pane (refined lower-contrast slate with subtle warm sky reflection)
      const tone = rand();
      if (tone > 0.84) {
        ctx.fillStyle = '#7794a1';
      } else if (tone > 0.42) {
        ctx.fillStyle = '#406070';
      } else {
        ctx.fillStyle = '#253947';
      }
      ctx.fillRect(wx, wy, ww, wh);

      // Sky reflection diagonal glint
      ctx.fillStyle = 'rgba(225, 234, 242, 0.20)';
      ctx.beginPath();
      ctx.moveTo(wx, wy);
      ctx.lineTo(wx + ww * 0.65, wy);
      ctx.lineTo(wx, wy + wh * 0.65);
      ctx.closePath();
      ctx.fill();

      // Mullion frame
      ctx.strokeStyle = 'rgba(238, 235, 228, 0.62)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(wx + ww * 0.5, wy);
      ctx.lineTo(wx + ww * 0.5, wy + wh);
      ctx.stroke();

      // Window sill
      ctx.fillStyle = 'rgba(205, 198, 188, 0.55)';
      ctx.fillRect(wx - 2, wy + wh, ww + 4, 2.5);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Generates subtle matte roof texture so flat/hipped rooftops look weathered
 * and textured instead of flat plastic.
 */
export function createRoofTexture(): THREE.CanvasTexture {
  const size = 512;
  const [canvas, ctx] = makeCanvas(size, size);
  const rand = seededRand(9001);

  ctx.fillStyle = '#e5e2dc';
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < 650; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const s = 2 + rand() * 8;
    const v = 212 + Math.floor((rand() - 0.5) * 32);
    ctx.fillStyle = `rgba(${v},${v - 2},${v - 5},0.35)`;
    ctx.fillRect(x, y, s, s);
  }

  // Subtle seam lines reminiscent of tiled/metal roofs common in Ganja
  ctx.strokeStyle = 'rgba(110, 102, 95, 0.12)';
  ctx.lineWidth = 1;
  for (let y = 0; y < size; y += 16) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(size, y);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 2;
  return tex;
}

/**
 * Subtle grainy asphalt/pavement texture multiplied by road vertex colors.
 */
export function createRoadTexture(): THREE.CanvasTexture {
  const size = 512;
  const [canvas, ctx] = makeCanvas(size, size);
  const rand = seededRand(777);

  ctx.fillStyle = '#b3b6ba';
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < 54000; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const shade = 185 + Math.floor((rand() - 0.5) * 125);
    ctx.fillStyle = `rgba(${shade},${shade},${shade},0.28)`;
    ctx.fillRect(x, y, 2, 2);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Subtle ground earth/urban soil texture for DEM terrain surface.
 */
export function createGroundTexture(): THREE.CanvasTexture {
  const size = 512;
  const [canvas, ctx] = makeCanvas(size, size);
  const rand = seededRand(12345);

  ctx.fillStyle = '#d9d5c8';
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < 1400; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 3 + rand() * 14;
    const tint = rand();
    if (tint > 0.5) {
      ctx.fillStyle = `rgba(182, 178, 158, 0.14)`;
    } else {
      ctx.fillStyle = `rgba(218, 210, 192, 0.16)`;
    }
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(60, 60);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

export function canopy(){
  const [canvas,c]=makeCanvas(512,512),rnd=seededRand(321)
  for(let k=0;k<135;k++){
    const a=rnd()*6.283,d=Math.sqrt(rnd()),x=256+Math.cos(a)*d*175,y=254+Math.sin(a)*d*186
    c.strokeStyle='#493728';c.lineWidth=5*(1-d)+1
    c.beginPath();c.moveTo(256,416);c.quadraticCurveTo(256,320,x,y);c.stroke()
  }
  for(let k=0;k<165;k++){
    const a=rnd()*6.283,d=Math.sqrt(rnd()),x=256+Math.cos(a)*d*179,y=254+Math.sin(a)*d*188,R=25+rnd()*42
    const light=.36+(.95-y/512)*.63+rnd()*.24
    for(let i=0;i<260;i++){
      const angle=rnd()*6.283,r=Math.sqrt(rnd())*R,dy=Math.sin(angle)*r
      const v=light-dy/R*.21+rnd()*.26
      c.fillStyle='rgb('+Math.round(v*209)+','+Math.round(v*210)+','+Math.round(v*158)+')'
      c.beginPath();c.ellipse(x+Math.cos(angle)*r,y+dy,2+rnd()*5,1+rnd()*2,rnd()*3,0,Math.PI*2);c.fill()
    }
  }
  const tex=new THREE.CanvasTexture(canvas)
  tex.colorSpace=THREE.SRGBColorSpace
  return tex
}
