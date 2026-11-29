// Bakes Natural Earth 110m land (public domain) into a compact quantised coastline.
// Usage: node scripts/bake-coast.mjs [path/to/ne_110m_land.geojson]
// Output: public/globe/coast-110m.json  { q, rings: [[lon0,lat0,dLon,dLat,...], ...] }
// Coordinates are ints in units of 1/q degrees; first pair absolute, rest delta-encoded.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = process.argv[2] ?? 'C:/Users/DanPillay/lg-p2-dist/src-data/ne_110m_land.geojson';
const out = resolve(here, '../public/globe/coast-110m.json');
const Q = 10; // 0.1 degree

const gj = JSON.parse(readFileSync(src, 'utf8'));
const rings = [];
for (const f of gj.features) {
  const g = f.geometry;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  for (const poly of polys) {
    for (const ring of poly) {
      const pts = [];
      for (const [lon, lat] of ring) {
        const p = [Math.round(lon * Q), Math.round(lat * Q)];
        const last = pts[pts.length - 1];
        if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p);
      }
      if (pts.length < 4) continue;
      const flat = [pts[0][0], pts[0][1]];
      for (let i = 1; i < pts.length; i++) flat.push(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      rings.push(flat);
    }
  }
}
mkdirSync(dirname(out), { recursive: true });
const json = JSON.stringify({ q: Q, rings });
writeFileSync(out, json);
console.log(`rings=${rings.length} points=${rings.reduce((n, r) => n + r.length / 2, 0)} bytes=${json.length}`);
