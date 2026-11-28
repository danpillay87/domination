// Attract-screen globe: real coastlines (Natural Earth 110m land, public domain)
// baked by scripts/bake-coast.mjs into public/globe/coast-110m.json.
// Loaded after first paint; the lat/long wireframe in render.ts is the placeholder
// and the fallback if the fetch or parse fails.

import * as THREE from 'three';

interface CoastData { q: number; rings: number[][] }

export interface GlobeColors { coast: number; graticule: number }

function sphere(lonDeg: number, latDeg: number, R: number, out: number[]): void {
  const lon = (lonDeg * Math.PI) / 180;
  const lat = (latDeg * Math.PI) / 180;
  const c = Math.cos(lat);
  out.push(R * c * Math.sin(lon), R * Math.sin(lat), R * c * Math.cos(lon));
}

function coastSegments(data: CoastData, R: number): Float32Array {
  const v: number[] = [];
  for (const r of data.rings) {
    let lon = r[0];
    let lat = r[1];
    for (let i = 2; i < r.length; i += 2) {
      const nlon = lon + r[i];
      const nlat = lat + r[i + 1];
      // Skip antimeridian wraps (none in 110m land, but cheap to guard).
      if (Math.abs(r[i]) < 1800) {
        sphere(lon / data.q, lat / data.q, R, v);
        sphere(nlon / data.q, nlat / data.q, R, v);
      }
      lon = nlon;
      lat = nlat;
    }
  }
  return new Float32Array(v);
}

function graticuleSegments(R: number): Float32Array {
  const v: number[] = [];
  for (let lat = -60; lat <= 60; lat += 30) {
    for (let lon = -180; lon < 180; lon += 6) {
      sphere(lon, lat, R, v);
      sphere(lon + 6, lat, R, v);
    }
  }
  for (let lon = -180; lon < 180; lon += 30) {
    for (let lat = -90; lat < 90; lat += 6) {
      sphere(lon, lat, R, v);
      sphere(lon, lat + 6, R, v);
    }
  }
  return new Float32Array(v);
}

function lines(pos: Float32Array, color: number, opacity: number): THREE.LineSegments {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const m = new THREE.LineBasicMaterial({ color, transparent: true, opacity });
  const l = new THREE.LineSegments(g, m);
  l.frustumCulled = false;
  return l;
}

/** Fetch and build the coastline globe. Resolves null on any failure (keep the placeholder). */
export async function loadCoastGlobe(R: number, colors: GlobeColors): Promise<THREE.Group | null> {
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}globe/coast-110m.json`);
    if (!res.ok) return null;
    const data = (await res.json()) as CoastData;
    if (!data || !Array.isArray(data.rings) || !(data.q > 0)) return null;
    const g = new THREE.Group();
    g.add(lines(graticuleSegments(R), colors.graticule, 0.9));
    g.add(lines(coastSegments(data, R * 1.002), colors.coast, 0.95));
    return g;
  } catch {
    return null;
  }
}
