import { NextRequest, NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"
import { normalizeScanCode } from "@/lib/scan"
import { photoAvailable, streetViewLocation, streetViewLookup, streetViewUrls, supabaseScanStore, websiteSecretOk } from "@/lib/scanServer"

// GET /api/scan/photo?code=<code> — the building's Street View photo for the
// letter page (JPEG 640x360), or 404. Off until GOOGLE_MAPS_API_KEY is set.
// The free metadata call decides first (answer cached in scan_photo_checks);
// the paid image is fetched once and kept in the private Storage bucket
// `scan-photos` as <record id>.jpg. Public path; auth = x-website-secret.
export const dynamic = "force-dynamic"

const BUCKET = "scan-photos"
const NOT_FOUND = () => NextResponse.json({ ok: false }, { status: 404 })

function jpeg(bytes: ArrayBuffer): NextResponse {
  return new NextResponse(bytes, {
    status: 200,
    headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=2592000, immutable" },
  })
}

export async function GET(request: NextRequest) {
  if (!websiteSecretOk(request.headers)) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  const key = process.env.GOOGLE_MAPS_API_KEY?.trim()
  if (!key) return NOT_FOUND()
  const code = normalizeScanCode(request.nextUrl.searchParams.get("code"))
  if (!code) return NOT_FOUND()
  try {
    const sb = getLeadsClient()
    const store = supabaseScanStore(sb)
    const record = await store.recordByCode(code)
    if (!record) return NOT_FOUND()
    if (!(await photoAvailable(store, record, streetViewLookup(key)))) return NOT_FOUND()

    const path = `${record.id}.jpg`
    const cached = await sb.storage.from(BUCKET).download(path)
    if (cached.data) return jpeg(await cached.data.arrayBuffer())

    const location = streetViewLocation(record)
    if (!location) return NOT_FOUND()
    const res = await fetch(streetViewUrls(location, key).image, { cache: "no-store" })
    if (!res.ok || !(res.headers.get("content-type") ?? "").startsWith("image/")) {
      await store.savePhotoStatus(record.id, "none", false)
      return NOT_FOUND()
    }
    const bytes = await res.arrayBuffer()
    const up = await sb.storage.from(BUCKET).upload(path, bytes, { contentType: "image/jpeg", upsert: true })
    if (up.error) console.warn("[scan/photo] cache upload failed:", up.error.message)
    else await store.savePhotoStatus(record.id, "ok", true)
    return jpeg(bytes)
  } catch (e) {
    console.error("[scan/photo] failed:", e instanceof Error ? e.message : String(e))
    return NOT_FOUND()
  }
}
