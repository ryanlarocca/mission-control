"use client"

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import maplibregl from "maplibre-gl"
import "maplibre-gl/dist/maplibre-gl.css"
import type { CampaignZip } from "@/app/api/campaigns/[id]/zips/route"

// Map view of the zip cut (ZipCutTab renders it; the list is the table view of
// the same rows). Every zip on the list is drawn over a street map, shaded by
// how many letters it holds and labelled with the count. Tap a zip to drop it
// from the list, tap again to put it back — same save as a row tap in the list.
//
// Shapes: public/geo/bay-area-zips.json (scripts/build-zip-shapes.mjs, Census
// ZCTAs). Base map: OpenFreeMap (free, no key). A zip can sit in two counties
// (two rows, one shape): the tap moves both rows, the strip under the map lets
// him move one.

const SHAPES_URL = "/geo/bay-area-zips.json"
const BASE_STYLE = "https://tiles.openfreemap.org/styles/positron"

// One hue, light → dark, by letters (square-root scale: a few zips hold far more than the rest).
const RAMP = ["#cce3fd", "#84b9f3", "#338ced", "#0f4a96"]
const DROPPED_FILL = "#a1a1aa"
const SRC = "zc-zips"
const SRC_PTS = "zc-points"
// Room for the legend (top) and the strip (bottom) when the map frames a set of zips.
const FRAME = { top: 40, bottom: 62, left: 14, right: 14 }

type Ring = number[][]
type Shape = {
  type: "Feature"
  properties: { zip: string; lat: number; lon: number }
  geometry: { type: "Polygon"; coordinates: Ring[] } | { type: "MultiPolygon"; coordinates: Ring[][] }
}
type Box = [number, number, number, number]

function boxOf(shapes: Shape[]): Box | null {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity
  for (const sh of shapes) {
    const polys = sh.geometry.type === "Polygon" ? [sh.geometry.coordinates] : sh.geometry.coordinates
    for (const poly of polys) for (const [x, y] of poly[0]) {
      if (x < w) w = x
      if (x > e) e = x
      if (y < s) s = y
      if (y > n) n = y
    }
  }
  return Number.isFinite(w) ? [w, s, e, n] : null
}

/** Diagonal stripes drawn over a dropped zip, so "dropped" never rests on colour alone. */
function hatchImage(): ImageData | null {
  const c = document.createElement("canvas")
  c.width = c.height = 16
  const g = c.getContext("2d")
  if (!g) return null
  g.strokeStyle = "rgba(63,63,70,0.6)"
  g.lineWidth = 2
  for (const o of [-16, 0, 16]) {
    g.beginPath()
    g.moveTo(o, 16)
    g.lineTo(o + 16, 0)
    g.stroke()
  }
  return g.getImageData(0, 0, 16, 16)
}

export function ZipCutMap({
  zips,
  saving,
  county,
  onFlipZip,
  onFlipRow,
}: {
  zips: CampaignZip[]
  saving: Set<string>
  /** "all" or a county name — the map zooms to it. */
  county: string
  /** Drop the whole zip (every row), or put it all back when it is already fully dropped. */
  onFlipZip: (zip: string) => void
  onFlipRow: (row: CampaignZip) => void
}) {
  const box = useRef<HTMLDivElement | null>(null)
  const holder = useRef<HTMLDivElement | null>(null)
  const map = useRef<maplibregl.Map | null>(null)
  const [shapes, setShapes] = useState<Shape[] | null>(null)
  const [ready, setReady] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [height, setHeight] = useState(420)

  // Rows by zip — the list stays the source of truth.
  const byZip = useMemo(() => {
    const m = new Map<string, CampaignZip[]>()
    for (const z of zips) m.set(z.zip, [...(m.get(z.zip) ?? []), z])
    return m
  }, [zips])
  const zipKey = useMemo(() => Array.from(byZip.keys()).sort().join(","), [byZip])
  const maxLetters = useMemo(() => Math.max(1, ...Array.from(byZip.values()).map(rs => rs.reduce((a, r) => a + r.rows, 0))), [byZip])

  // Latest props for the map's own event handlers (registered once).
  const live = useRef({ byZip, saving, onFlipZip })
  live.current = { byZip, saving, onFlipZip }

  // Fill the screen between the header and the phone's tab bar.
  useLayoutEffect(() => {
    const fit = () => {
      const el = box.current
      if (!el) return
      const main = el.closest("main")
      const pad = main ? parseFloat(getComputedStyle(main).paddingBottom) || 0 : 0
      setHeight(Math.max(320, Math.round(window.innerHeight - el.getBoundingClientRect().top - window.scrollY - pad - 4)))
    }
    fit()
    window.addEventListener("resize", fit)
    window.addEventListener("orientationchange", fit)
    return () => {
      window.removeEventListener("resize", fit)
      window.removeEventListener("orientationchange", fit)
    }
  }, [])
  useEffect(() => {
    map.current?.resize()
  }, [height])

  // Shapes for the zips on this list.
  useEffect(() => {
    let off = false
    fetch(SHAPES_URL)
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(`zip shapes: HTTP ${r.status}`))))
      .then((j: { features: Shape[] }) => {
        if (!off) setShapes(j.features)
      })
      .catch(e => {
        if (!off) setProblem(`The map could not load (${e instanceof Error ? e.message : String(e)}). The list still works.`)
      })
    return () => {
      off = true
    }
  }, [])

  const drawn = useMemo(() => (shapes ? shapes.filter(s => byZip.has(s.properties.zip)) : []), [shapes, zipKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const offMap = useMemo(() => {
    if (!shapes) return []
    const have = new Set(shapes.map(s => s.properties.zip))
    return Array.from(byZip.keys()).filter(z => !have.has(z)).sort()
  }, [shapes, zipKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // Build the map once the shapes are in.
  useEffect(() => {
    if (!shapes || !holder.current || map.current) return
    if (drawn.length === 0) {
      setProblem("None of this list's zips has a shape on file. Use the list.")
      return
    }
    const letters = (zip: string) => (live.current.byZip.get(zip) ?? []).reduce((a, r) => a + r.rows, 0)
    const cityOf = (zip: string) => Array.from(new Set((live.current.byZip.get(zip) ?? []).map(r => r.city).filter(Boolean))).join(" / ")

    let m: maplibregl.Map
    try {
      m = new maplibregl.Map({
        container: holder.current,
        style: BASE_STYLE,
        bounds: boxOf(drawn) ?? undefined,
        fitBoundsOptions: { padding: FRAME },
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        attributionControl: false,
      })
    } catch (e) {
      setProblem(`This browser could not start the map (${e instanceof Error ? e.message : String(e)}). Use the list.`)
      return
    }
    map.current = m
    m.touchZoomRotate.disableRotation()
    m.keyboard.disableRotation()
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right")
    // Credit line as a small "i" under the zoom buttons (the bottom edge belongs to the strip).
    m.addControl(new maplibregl.AttributionControl({ compact: true }), "top-right")

    let loaded = false
    m.on("error", ev => {
      // Before the first draw an error means the base map never arrived; later ones are single tiles.
      if (!loaded) setProblem(`The base map did not load (${ev.error?.message ?? "network"}). The list still works.`)
    })

    m.on("load", () => {
      loaded = true
      // The credit opens itself on first draw; fold it so it does not sit on the map.
      const credit = holder.current?.querySelector(".maplibregl-ctrl-attrib")
      credit?.classList.remove("maplibregl-compact-show")
      credit?.removeAttribute("open")
      const fc = {
        type: "FeatureCollection",
        features: drawn.map(s => ({ ...s, properties: { zip: s.properties.zip, rows: letters(s.properties.zip) } })),
      }
      const pts = {
        type: "FeatureCollection",
        features: drawn.map(s => ({
          type: "Feature",
          properties: { zip: s.properties.zip, rows: letters(s.properties.zip), label: letters(s.properties.zip).toLocaleString() },
          geometry: { type: "Point", coordinates: [s.properties.lon, s.properties.lat] },
        })),
      }
      type Data = maplibregl.GeoJSONSourceSpecification["data"]
      m.addSource(SRC, { type: "geojson", data: fc as unknown as Data, promoteId: "zip" })
      m.addSource(SRC_PTS, { type: "geojson", data: pts as unknown as Data, promoteId: "zip" })

      const top = Math.sqrt(Math.max(1, ...drawn.map(s => letters(s.properties.zip))))
      const drop: maplibregl.ExpressionSpecification = ["coalesce", ["feature-state", "drop"], 0]
      // Where our layers sit in the base map: shading under the roads (freeways stay visible for
      // bearings), outlines under every label, counts under the town names but over the road names.
      const base = m.getStyle().layers
      const underRoads = base.find(l => l.type === "line")?.id
      const under = base.find(l => l.type === "symbol")?.id
      const underTowns = base.find(l => l.type === "symbol" && l.id.startsWith("label_"))?.id

      m.addLayer(
        {
          id: "zc-fill",
          type: "fill",
          source: SRC,
          paint: {
            "fill-color": [
              "case",
              [">=", drop, 1],
              DROPPED_FILL,
              ["interpolate", ["linear"], ["sqrt", ["get", "rows"]], 0, RAMP[0], top * 0.33, RAMP[1], top * 0.66, RAMP[2], top, RAMP[3]],
            ],
            "fill-opacity": ["case", [">=", drop, 1], 0.55, [">", drop, 0], 0.5, 0.72],
          },
        },
        underRoads
      )
      const hatch = hatchImage()
      if (hatch) {
        m.addImage("zc-hatch", hatch, { pixelRatio: 2 })
        m.addLayer(
          { id: "zc-hatch", type: "fill", source: SRC, paint: { "fill-pattern": "zc-hatch", "fill-opacity": ["case", [">=", drop, 1], 0.9, [">", drop, 0], 0.45, 0] } },
          underRoads
        )
      }
      m.addLayer(
        {
          id: "zc-line",
          type: "line",
          source: SRC,
          paint: {
            "line-color": ["case", [">=", drop, 1], "#52525b", "#1757ac"],
            "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.6, 12, 1.4],
            "line-opacity": 0.8,
          },
        },
        under
      )
      m.addLayer(
        {
          id: "zc-picked",
          type: "line",
          source: SRC,
          // The zip he last tapped: an amber ring, so "picked" never reads as "dropped".
          paint: { "line-color": "#d97706", "line-width": 2.5, "line-opacity": ["case", ["boolean", ["feature-state", "picked"], false], 1, 0] },
        },
        under
      )
      // Count on every zip; bigger zips win the space when zoomed out, the rest appear on the way in.
      m.addLayer(
        {
        id: "zc-label",
        type: "symbol",
        source: SRC_PTS,
        layout: {
          "text-field": [
            "step",
            ["zoom"],
            ["get", "label"],
            10.4,
            ["format", ["get", "zip"], { "font-scale": 0.78 }, "\n", {}, ["get", "label"], {}],
          ],
          "text-font": ["Noto Sans Bold"],
          "text-size": ["interpolate", ["linear"], ["zoom"], 8, 10.5, 11, 13, 13, 15],
          "text-line-height": 1.1,
          "text-padding": 3,
          "symbol-sort-key": ["-", 0, ["get", "rows"]],
        },
        paint: {
          "text-color": ["case", [">=", drop, 1], "#71717a", "#0b1f3a"],
          "text-halo-color": "rgba(255,255,255,0.92)",
          "text-halo-width": 1.6,
        },
        },
        underTowns
      )

      // A tap drops the zip a beat later, so the second tap of a double-tap (zoom in) can call it
      // off — otherwise zooming with two taps would quietly drop whatever was under the finger.
      let waiting: { timer: ReturnType<typeof setTimeout>; at: number; x: number; y: number } | null = null
      m.on("click", "zc-fill", ev => {
        const zip = ev.features?.[0]?.properties?.zip as string | undefined
        if (!zip) return
        const now = Date.now()
        if (waiting && now - waiting.at < 350 && Math.hypot(ev.point.x - waiting.x, ev.point.y - waiting.y) < 40) {
          clearTimeout(waiting.timer)
          waiting = null
          return
        }
        setSelected(zip)
        const timer = setTimeout(() => {
          if (waiting?.timer === timer) waiting = null
          // A tap while that zip's last change is still saving is ignored, like a disabled row in the list.
          const rows = live.current.byZip.get(zip) ?? []
          if (rows.some(r => live.current.saving.has(r.id))) return
          live.current.onFlipZip(zip)
        }, 300)
        waiting = { timer, at: now, x: ev.point.x, y: ev.point.y }
      })

      // Desktop: name + count under the pointer.
      if (window.matchMedia("(hover: hover)").matches) {
        const tip = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 14 })
        // Own node with its own ink: the popup is white and would otherwise inherit the page's light text.
        const tipText = document.createElement("div")
        tipText.style.cssText = "color:#18181b;font-size:12px;line-height:1.3;white-space:nowrap"
        tip.setDOMContent(tipText)
        m.on("mousemove", "zc-fill", ev => {
          const zip = ev.features?.[0]?.properties?.zip as string | undefined
          if (!zip) return
          m.getCanvas().style.cursor = "pointer"
          tipText.textContent = `${zip} ${cityOf(zip)} · ${letters(zip).toLocaleString()} letters`
          tip.setLngLat(ev.lngLat).addTo(m)
        })
        m.on("mouseleave", "zc-fill", () => {
          m.getCanvas().style.cursor = ""
          tip.remove()
        })
      }
      setReady(true)
    })

    return () => {
      map.current = null
      setReady(false)
      m.remove()
    }
  }, [shapes, drawn])

  // Dropped / kept → the shapes. 1 = every row of the zip dropped, 0.5 = one county's half.
  useEffect(() => {
    const m = map.current
    if (!m || !ready) return
    for (const s of drawn) {
      const rows = byZip.get(s.properties.zip) ?? []
      const out = rows.filter(r => r.exclude).length
      const drop = rows.length === 0 || out === 0 ? 0 : out === rows.length ? 1 : 0.5
      const picked = s.properties.zip === selected
      m.setFeatureState({ source: SRC, id: s.properties.zip }, { drop, picked })
      m.setFeatureState({ source: SRC_PTS, id: s.properties.zip }, { drop })
    }
  }, [ready, drawn, byZip, selected])

  // County buttons zoom the map.
  useEffect(() => {
    const m = map.current
    if (!m || !ready) return
    const inCounty = county === "all" ? drawn : drawn.filter(s => (byZip.get(s.properties.zip) ?? []).some(r => (r.county ?? "—") === county))
    const b = boxOf(inCounty)
    if (b) m.fitBounds(b, { padding: FRAME, duration: 600 })
  }, [ready, county, drawn]) // eslint-disable-line react-hooks/exhaustive-deps

  const picked = selected ? byZip.get(selected) ?? [] : []

  return (
    <div ref={box} className="relative rounded-md border border-zinc-800 overflow-hidden bg-zinc-900" style={{ height }}>
      {/* Explicit size: the map library's own CSS makes this box position: relative, so inset-0 would collapse it. */}
      <div ref={holder} className="w-full" style={{ height }} />

      {!ready && !problem && <div className="absolute inset-0 flex items-center justify-center text-sm text-zinc-400">Loading the map…</div>}
      {problem && <div className="absolute inset-x-2 top-2 rounded bg-red-950/95 border border-red-800 px-3 py-2 text-[12px] text-red-200">{problem}</div>}

      {ready && (
        <div className="absolute left-2 top-2 flex items-center gap-1.5 rounded bg-white/90 px-2 py-1 text-[10px] leading-none text-zinc-700 shadow pointer-events-none">
          <span className="font-semibold text-zinc-900">Letters</span>
          <span>1</span>
          <span className="h-2 w-12 rounded-sm" style={{ background: `linear-gradient(to right, ${RAMP.join(", ")})` }} />
          <span>{maxLetters.toLocaleString()}</span>
          <span
            className="ml-1 h-2.5 w-4 rounded-sm border border-zinc-500"
            style={{ background: "repeating-linear-gradient(135deg, #d4d4d8 0 2px, #52525b 2px 3.5px)" }}
          />
          <span>dropped</span>
        </div>
      )}

      {ready && (
        <div className="absolute inset-x-2 bottom-2 rounded-md bg-zinc-950 border border-zinc-700 px-3 py-2 text-[13px] text-zinc-100 shadow-lg">
          {picked.length === 0 ? (
            <span className="text-zinc-400">Tap a zip to drop it. Tap it again to put it back.</span>
          ) : (
            <div className="space-y-1.5">
              {picked.map(r => (
                <div key={r.id} className="flex items-center justify-between gap-2">
                  <span className={`min-w-0 truncate ${r.exclude ? "text-zinc-500 line-through decoration-red-700" : ""}`}>
                    <b className="font-mono">{r.zip}</b> {r.city}
                    {picked.length > 1 && <span className="text-zinc-400"> ({r.county})</span>} · <b>{r.rows.toLocaleString()}</b> letters
                  </span>
                  <button
                    onClick={() => onFlipRow(r)}
                    disabled={saving.has(r.id)}
                    className={`shrink-0 rounded-full border px-3 py-1 text-[12px] ${
                      r.exclude ? "border-emerald-700 text-emerald-300" : "border-red-800 text-red-300"
                    } disabled:opacity-50`}
                  >
                    {saving.has(r.id) ? "Saving…" : r.exclude ? "Put back" : "Drop"}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {offMap.length > 0 && (
        <div className="absolute right-2 top-24 max-w-[45%] rounded bg-amber-950/95 border border-amber-800 px-2 py-1.5 text-[11px] text-amber-200">
          Not on the map (use the list): {offMap.join(", ")}
        </div>
      )}
    </div>
  )
}
