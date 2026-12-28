/** Exact, orientation- and start-point-independent fingerprint of an outer ring. */
export function canonicalRing(flat: number[]): string {
  const points: string[] = [];
  for (let i = 0; i < flat.length; i += 2) points.push(`${flat[i]},${flat[i + 1]}`);
  if (points.length > 1 && points[0] === points[points.length - 1]) points.pop();
  if (!points.length) return '';
  let best: string | undefined;
  for (const ring of [points, [...points].reverse()]) {
    for (let i = 0; i < ring.length; i++) {
      const candidate = [...ring.slice(i), ...ring.slice(0, i)].join(';');
      if (best === undefined || candidate < best) best = candidate;
    }
  }
  return best!;
}

export function ringArea(flat: number[]): number {
  let sum = 0;
  for (let i = 0; i < flat.length; i += 2) {
    const j = (i + 2) % flat.length;
    sum += flat[i] * flat[j + 1] - flat[j] * flat[i + 1];
  }
  return Math.abs(sum) / 2;
}

export function osmSourceId(id: string): string {
  return id.replace(/^(r\d+)_\d+$/, '$1');
}
