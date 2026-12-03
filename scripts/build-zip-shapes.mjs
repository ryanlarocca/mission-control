#!/usr/bin/env node
// Builds public/geo/bay-area-zips.json — the zip outlines the zip-cut map draws
// (components/widgets/ZipCutMap.tsx).
//
// Source: US Census TIGERweb, 2020 ZIP Code Tabulation Areas (public, no key).
// One request for every zip area touching the box below (the nine Bay Area
// counties plus Santa Cruz, San Benito and north Monterey), already thinned by
// the server to ~30 m, which is plenty for a tap target.
//
// Re-run only when a list needs a zip outside the box (widen BOX) or after a
// new census vintage:   node scripts/build-zip-shapes.mjs
//
// Each feature: { zip, lat, lon } where lat/lon is the Census "internal point"
// (always inside the shape) — the map puts the count label there.

import { writeFileSync, mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const BOX = [-123.2, 36.4, -121.0, 38.6] // west, south, east, north
const LAYER = "https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1/query"
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), "../public/geo/bay-area-zips.json")

const qs = new URLSearchParams({
  where: "1=1",
  geometry: BOX.join(","),
  geometryType: "esriGeometryEnvelope",
  inSR: "4326",
  spatialRel: "esriSpatialRelIntersects",
  outFields: "ZCTA5,INTPTLAT,INTPTLON",
  outSR: "4326",
  maxAllowableOffset: "0.0003",
  geometryPrecision: "4",
  f: "geojson",
})

const res = await fetch(`${LAYER}?${qs}`)
if (!res.ok) throw new Error(`TIGERweb HTTP ${res.status}`)
const raw = await res.json()
if (raw.exceededTransferLimit) throw new Error("TIGERweb cut the answer short — shrink BOX or page the request")
if (!Array.isArray(raw.features) || raw.features.length === 0) throw new Error("TIGERweb returned no shapes")

const features = raw.features
  .filter(f => f.geometry && (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon"))
  .map(f => ({
    type: "Feature",
    properties: {
      zip: String(f.properties.ZCTA5),
      lat: Math.round(Number(f.properties.INTPTLAT) * 1e5) / 1e5,
      lon: Math.round(Number(f.properties.INTPTLON) * 1e5) / 1e5,
    },
    geometry: f.geometry,
  }))
  .sort((a, b) => a.properties.zip.localeCompare(b.properties.zip))

const bad = features.filter(f => !/^\d{5}$/.test(f.properties.zip) || !Number.isFinite(f.properties.lat) || !Number.isFinite(f.properties.lon))
if (bad.length) throw new Error(`${bad.length} shapes with a bad zip or label point`)

mkdirSync(dirname(OUT), { recursive: true })
const body = JSON.stringify({ type: "FeatureCollection", source: "US Census TIGERweb, 2020 ZCTA", built: new Date().toISOString().slice(0, 10), features })
writeFileSync(OUT, body)
console.log(`${features.length} zip shapes → ${OUT} (${(body.length / 1024).toFixed(0)} KB)`)
