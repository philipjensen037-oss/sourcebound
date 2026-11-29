/**
 * Builds public/mark.svg — the Sourcebound mark.
 * Circuit hexagon, stippled ribbon S, sharp check. Transparent outside the badge
 * so it can sit on the navy page; the interior is filled so background traces
 * do not show through the letter.
 */
import { writeFileSync } from "node:fs";

const CX = 256;
const CY = 256;

function hexPoints(r) {
  return Array.from({ length: 6 }, (_, i) => {
    const a = -Math.PI / 2 + (i * Math.PI) / 3;
    return [CX + r * Math.cos(a), CY + r * Math.sin(a)];
  });
}

function fmt(n) {
  return Number(n.toFixed(2)).toString();
}

function poly(points) {
  return points.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
}

function pathFrom(points, close = false) {
  const d = points.map(([x, y], i) => `${i === 0 ? "M" : "L"}${fmt(x)} ${fmt(y)}`).join(" ");
  return close ? `${d} Z` : d;
}

/** Outer circuit edge: a straight run with a rectangular jog and a pad. */
function jogEdge(p1, p2, jog = 15) {
  const vx = p2[0] - p1[0];
  const vy = p2[1] - p1[1];
  const mx = (p1[0] + p2[0]) / 2;
  const my = (p1[1] + p2[1]) / 2;
  let nx = mx - CX;
  let ny = my - CY;
  const nl = Math.hypot(nx, ny) || 1;
  nx /= nl;
  ny /= nl;
  const pt = (t, off = 0) => [p1[0] + vx * t + nx * off, p1[1] + vy * t + ny * off];
  const a = 0.3;
  const d = 0.7;
  const A = pt(a);
  const B = pt(a, jog);
  const C = pt(d, jog);
  const D = pt(d);
  const pad = pt(0.5, jog + 9);
  const stub = pt(0.5, jog);
  return {
    d: `M${fmt(p1[0])} ${fmt(p1[1])} L${fmt(A[0])} ${fmt(A[1])} L${fmt(B[0])} ${fmt(B[1])} L${fmt(C[0])} ${fmt(C[1])} L${fmt(D[0])} ${fmt(D[1])} L${fmt(p2[0])} ${fmt(p2[1])}`,
    pad,
    stub,
  };
}

function sampleCubic(p0, p1, p2, p3, n = 48) {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    pts.push([
      u ** 3 * p0[0] + 3 * u ** 2 * t * p1[0] + 3 * u * t ** 2 * p2[0] + t ** 3 * p3[0],
      u ** 3 * p0[1] + 3 * u ** 2 * t * p1[1] + 3 * u * t ** 2 * p2[1] + t ** 3 * p3[1],
    ]);
  }
  return pts;
}

function ribbon(curves, widthAt) {
  const pts = [];
  curves.forEach((c, idx) => {
    const part = sampleCubic(c[0], c[1], c[2], c[3], 36);
    if (idx > 0) part.shift();
    pts.push(...part);
  });
  const left = [];
  const right = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    let tx = next[0] - prev[0];
    let ty = next[1] - prev[1];
    const len = Math.hypot(tx, ty) || 1;
    tx /= len;
    ty /= len;
    const nx = -ty;
    const ny = tx;
    const w = widthAt(i / (pts.length - 1));
    left.push([pts[i][0] + nx * w, pts[i][1] + ny * w]);
    right.push([pts[i][0] - nx * w, pts[i][1] - ny * w]);
  }
  return pathFrom([...left, ...right.reverse()], true);
}

function lineIntersect(a, b, c, d) {
  const den = (a[0] - b[0]) * (c[1] - d[1]) - (a[1] - b[1]) * (c[0] - d[0]);
  if (Math.abs(den) < 1e-6) return [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2];
  const t = ((a[0] - c[0]) * (c[1] - d[1]) - (a[1] - c[1]) * (c[0] - d[0])) / den;
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
}

/** Non-self-intersecting outline of a polyline with a width at each vertex. */
function strokeOutline(points, widths) {
  const segs = [];
  for (let i = 0; i < points.length - 1; i++) {
    const p = points[i];
    const q = points[i + 1];
    let tx = q[0] - p[0];
    let ty = q[1] - p[1];
    const len = Math.hypot(tx, ty) || 1;
    tx /= len;
    ty /= len;
    const nx = -ty;
    const ny = tx;
    const w0 = widths[i];
    const w1 = widths[i + 1];
    segs.push({
      l0: [p[0] + nx * w0, p[1] + ny * w0],
      l1: [q[0] + nx * w1, q[1] + ny * w1],
      r0: [p[0] - nx * w0, p[1] - ny * w0],
      r1: [q[0] - nx * w1, q[1] - ny * w1],
    });
  }
  const left = [segs[0].l0];
  const right = [segs[0].r0];
  for (let i = 0; i < segs.length - 1; i++) {
    const l = lineIntersect(segs[i].l0, segs[i].l1, segs[i + 1].l0, segs[i + 1].l1);
    const r = lineIntersect(segs[i].r0, segs[i].r1, segs[i + 1].r0, segs[i + 1].r1);
    // Bevel a miter that runs away from the corner.
    const corner = points[i + 1];
    const clamp = (hit, fallback) => {
      if (Math.hypot(hit[0] - corner[0], hit[1] - corner[1]) > widths[i + 1] * 2.4) return fallback;
      return hit;
    };
    left.push(clamp(l, segs[i].l1), clamp(l, segs[i + 1].l0));
    right.push(clamp(r, segs[i].r1), clamp(r, segs[i + 1].r0));
  }
  left.push(segs.at(-1).l1);
  right.push(segs.at(-1).r1);
  return pathFrom([...left, ...right.reverse()], true);
}

// Tip points right. Body is a loose S so the thick ribbon stays smooth.
// The lower-right of the bowl is where the check's root is buried.
const curves = [
  [
    [372, 168],
    [318, 156],
    [220, 112],
    [172, 172],
  ],
  [
    [172, 172],
    [136, 226],
    [198, 236],
    [262, 254],
  ],
  [
    [262, 254],
    [334, 274],
    [338, 328],
    [262, 348],
  ],
  [
    [262, 342],
    [210, 378],
    [140, 366],
    [128, 348],
  ],
];

function widthAt(t) {
  if (t < 0.16) return (t / 0.16) ** 0.85 * 28;
  if (t > 0.88) return 28 - ((t - 0.88) / 0.12) * 8;
  return 28;
}

const sPath = ribbon(curves, widthAt);
// Root sits inside the lower bowl; only the arms read as a check.
const checkPath = strokeOutline(
  [
    [312, 308],
    [334, 356],
    [396, 258],
  ],
  [24, 13, 0.6],
);

const outer = hexPoints(198);
const inner = hexPoints(176);
const edges = outer.map((p, i) => jogEdge(p, outer[(i + 1) % outer.length], i % 2 === 0 ? 11 : 9));
const vertexRings = outer
  .map(
    ([x, y]) =>
      `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="5" fill="#070b16" stroke="url(#brand)" stroke-width="1.6"/>`,
  )
  .join("");
const pads = edges
  .map(({ pad, stub }) => {
    return `<line x1="${fmt(stub[0])}" y1="${fmt(stub[1])}" x2="${fmt(pad[0])}" y2="${fmt(pad[1])}" stroke="url(#brand)" stroke-width="1.5"/>
    <circle cx="${fmt(pad[0])}" cy="${fmt(pad[1])}" r="4.4" fill="#070b16" stroke="url(#brand)" stroke-width="1.5"/>`;
  })
  .join("");

const edgePaths = edges.map((e) => `<path d="${e.d}" fill="none" stroke="url(#brand)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`).join("");
const innerPath = pathFrom(inner, true);

const fillHex = pathFrom(hexPoints(214), true);

const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-labelledby="title desc">
  <title id="title">Sourcebound</title>
  <desc id="desc">A glowing S and check mark inside a circuit hexagon.</desc>
  <defs>
    <linearGradient id="brand" gradientUnits="userSpaceOnUse" x1="120" y1="96" x2="400" y2="430">
      <stop offset="0" stop-color="#d7b4ff"/>
      <stop offset="0.28" stop-color="#8b6cff"/>
      <stop offset="0.58" stop-color="#3d8bff"/>
      <stop offset="0.82" stop-color="#2ec8e6"/>
      <stop offset="1" stop-color="#5ef2e0"/>
    </linearGradient>
    <linearGradient id="sheen" gradientUnits="userSpaceOnUse" x1="160" y1="120" x2="340" y2="300">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.55"/>
      <stop offset="0.45" stop-color="#ffffff" stop-opacity="0.08"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <pattern id="dots" width="6.5" height="6.5" patternUnits="userSpaceOnUse">
      <circle cx="1.35" cy="1.35" r="1.02" fill="#ffffff"/>
    </pattern>
    <filter id="glow" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur stdDeviation="5" result="blur"/>
      <feMerge>
        <feMergeNode in="blur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <filter id="checkglow" x="-40%" y="-40%" width="180%" height="180%">
      <feGaussianBlur stdDeviation="3.2" result="blur"/>
      <feMerge>
        <feMergeNode in="blur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <mask id="letter" maskUnits="userSpaceOnUse">
      <rect width="512" height="512" fill="black"/>
      <g transform="translate(256 256) scale(0.9) translate(-256 -256)">
        <path d="${sPath}" fill="white"/>
        <path d="${checkPath}" fill="white"/>
      </g>
    </mask>
  </defs>
  <path d="${fillHex}" fill="#070b16"/>
  <path d="${innerPath}" fill="none" stroke="url(#brand)" stroke-width="1.25" opacity="0.85"/>
  ${edgePaths}
  ${vertexRings}
  ${pads}
  <g filter="url(#glow)" opacity="0.85" transform="translate(256 256) scale(0.9) translate(-256 -256)">
    <path d="${sPath}" fill="url(#brand)"/>
    <path d="${checkPath}" fill="url(#brand)"/>
  </g>
  <g mask="url(#letter)">
    <rect x="90" y="80" width="360" height="380" fill="url(#brand)"/>
    <rect x="90" y="80" width="360" height="380" fill="url(#sheen)"/>
    <rect x="90" y="80" width="360" height="380" fill="url(#dots)" opacity="0.4"/>
  </g>
</svg>
`;

const out = new URL("../public/mark.svg", import.meta.url);
writeFileSync(out, svg);
writeFileSync(new URL("../public/favicon.svg", import.meta.url), svg);
console.log("wrote public/mark.svg and public/favicon.svg", svg.length);
