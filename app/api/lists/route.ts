import { NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"

// Guest lists (2026-12-04): call-down lists Ryan works from his phone,
// page /lists/<key>. Table guest_list_people
// (supabase/migrations/2026-12-04_guest_lists.sql). Session-gated by middleware.
//   GET    ?list=<key>                       → { people }
//   POST   { list, name, is_sub? }           → add a person at the end
//   PATCH  { id, called?, confirmed?, is_out?, note? }
//   DELETE ?id=<uuid>
export const dynamic = "force-dynamic"
export const revalidate = 0

const COLS = "id,list_key,name,is_sub,sort,called,confirmed,is_out,note,updated_at"
const KEY_RE = /^[a-z0-9-]{1,40}$/
const ID_RE = /^[0-9a-f-]{36}$/i

export async function GET(req: Request) {
  const list = new URL(req.url).searchParams.get("list") ?? ""
  if (!KEY_RE.test(list)) return NextResponse.json({ error: "bad list" }, { status: 400 })
  const { data, error } = await getLeadsClient()
    .from("guest_list_people").select(COLS).eq("list_key", list)
    .order("is_sub").order("sort").order("created_at").limit(200)
  if (error) {
    console.error("[lists] load failed:", error.message)
    return NextResponse.json({ error: "Couldn't load the list." }, { status: 503 })
  }
  return NextResponse.json({ people: data ?? [] })
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null)
  const list = typeof body?.list === "string" ? body.list : ""
  const name = typeof body?.name === "string" ? body.name.trim().slice(0, 80) : ""
  if (!KEY_RE.test(list) || !name) return NextResponse.json({ error: "Need a list and a name." }, { status: 400 })
  const isSub = body?.is_sub === true
  const sb = getLeadsClient()
  const last = await sb.from("guest_list_people").select("sort").eq("list_key", list).eq("is_sub", isSub)
    .order("sort", { ascending: false }).limit(1)
  const sort = (last.data?.[0]?.sort ?? 0) + 1
  const { data, error } = await sb.from("guest_list_people")
    .insert({ list_key: list, name, is_sub: isSub, sort }).select(COLS).single()
  if (error) {
    console.error("[lists] add failed:", error.message)
    return NextResponse.json({ error: "Couldn't add them." }, { status: 503 })
  }
  return NextResponse.json({ person: data })
}

export async function PATCH(req: Request) {
  const body = await req.json().catch(() => null)
  const id = typeof body?.id === "string" ? body.id : ""
  if (!ID_RE.test(id)) return NextResponse.json({ error: "bad id" }, { status: 400 })
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
  for (const k of ["called", "confirmed", "is_out", "is_sub"] as const) {
    if (typeof body?.[k] === "boolean") patch[k] = body[k]
  }
  if (body?.note === null || typeof body?.note === "string") {
    patch.note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 300) : null
  }
  // Confirmed and out can't both be on: the newer tap wins.
  if (patch.confirmed === true) patch.is_out = false
  if (patch.is_out === true) patch.confirmed = false
  const { data, error } = await getLeadsClient().from("guest_list_people").update(patch).eq("id", id).select(COLS).single()
  if (error) {
    console.error("[lists] update failed:", error.message)
    return NextResponse.json({ error: "Couldn't save that." }, { status: 503 })
  }
  return NextResponse.json({ person: data })
}

export async function DELETE(req: Request) {
  const id = new URL(req.url).searchParams.get("id") ?? ""
  if (!ID_RE.test(id)) return NextResponse.json({ error: "bad id" }, { status: 400 })
  const { error } = await getLeadsClient().from("guest_list_people").delete().eq("id", id)
  if (error) {
    console.error("[lists] delete failed:", error.message)
    return NextResponse.json({ error: "Couldn't remove them." }, { status: 503 })
  }
  return NextResponse.json({ ok: true })
}
