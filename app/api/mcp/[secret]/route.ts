import { NextResponse } from "next/server"
import { timingSafeEqual } from "node:crypto"
import { getLeadsClient } from "@/lib/leads"
import {
  BOARD_COLS,
  BOARD_DONE_DAYS,
  BOARD_LANE_LABEL,
  BOARD_LANES,
  type BoardItem,
  isBackFromHold,
  isHeld,
  pacificToday,
  sortOpen,
} from "@/lib/boardItems"

// Mission Control connector for the Claude chat app (2026-11-29, MVP / dry run).
// A remote MCP server (Streamable HTTP, JSON responses, no streaming) that Ryan
// adds in Claude → Settings → Connectors → Add custom connector, so chat Claude
// can read the Board from any chat or voice call, phone included, with the Mac
// mini off. The chat app's own command runner can't reach Supabase (network
// allowlist), but connector traffic comes straight here.
//
// AUTH (MVP ONLY): the URL carries a long secret (/api/mcp/<MC_MCP_SECRET>);
// the path is public in middleware. Read-only on purpose. Before any write
// action is added, replace this with a real sign-in (OAuth) — see the
// lead-pipeline / bridge memo.
export const dynamic = "force-dynamic"
export const revalidate = 0

const SERVER_INFO = { name: "mission-control", version: "0.1.0" }
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]

const TOOLS = [
  {
    name: "board_list",
    title: "Show the Board",
    description:
      "Ryan's project Board from Mission Control, live: one card per project (a deal, a dispute, a build), " +
      "grouped by whose move it is (Your move / Waiting on someone / I'm handling), then On hold and Done this week. " +
      "Each card: title, status line + next step, next check-in date, who changed it last. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]

function secretOk(given: string): boolean {
  const want = process.env.MC_MCP_SECRET
  if (!want || want.length < 32) return false
  const a = Buffer.from(given)
  const b = Buffer.from(want)
  return a.length === b.length && timingSafeEqual(a, b)
}

function card(c: BoardItem, today: string): string {
  const bits = [`• ${c.title}${c.tag ? ` [${c.tag}]` : ""}`]
  if (c.next_step) bits.push(`  status: ${c.next_step}`)
  if (c.waiting_on) bits.push(`  waiting on: ${c.waiting_on}`)
  if (c.due_date) {
    const when = c.on_hold ? `on hold until ${c.due_date}` : `next check-in ${c.due_date}${c.due_date < today ? " (PASSED)" : c.due_date === today ? " (today)" : ""}`
    bits.push(`  ${when}${c.due_note ? ` ${c.due_note}` : ""}`)
  } else bits.push("  needs a date")
  if (isBackFromHold(c, today)) bits.push("  BACK FROM HOLD — needs a refresh")
  const by = c.updated_by === "Claude" ? "Code" : c.updated_by
  bits.push(`  last changed ${c.updated_at.slice(0, 10)}${by ? ` by ${by}` : ""} · key: ${c.key ?? c.id}`)
  return bits.join("\n")
}

async function boardText(): Promise<string> {
  const sb = getLeadsClient()
  const since = new Date(Date.now() - BOARD_DONE_DAYS * 86_400_000).toISOString()
  const [open, done] = await Promise.all([
    sb.from("board_items").select(BOARD_COLS).eq("status", "open").limit(1000),
    sb.from("board_items").select(BOARD_COLS).eq("status", "done").gte("done_at", since).order("done_at", { ascending: false }).limit(50),
  ])
  const err = open.error ?? done.error
  if (err) throw new Error(err.message)
  const today = pacificToday()
  const cards = ((open.data ?? []) as BoardItem[]).sort(sortOpen)
  const held = cards.filter((c) => isHeld(c, today))
  const active = cards.filter((c) => !isHeld(c, today))
  const out = [`The Board — ${active.length} open · ${held.length} on hold (today ${today}, Pacific)`]
  for (const lane of BOARD_LANES) {
    const inLane = active.filter((c) => c.lane === lane)
    if (!inLane.length) continue
    out.push("", `${BOARD_LANE_LABEL[lane]} (${inLane.length})`, ...inLane.map((c) => card(c, today)))
  }
  if (held.length) out.push("", `On hold (${held.length})`, ...held.map((c) => card(c, today)))
  const doneCards = (done.data ?? []) as BoardItem[]
  if (doneCards.length) out.push("", `Done this week (${doneCards.length})`, ...doneCards.map((c) => `• ${c.title} (done ${String(c.done_at).slice(0, 10)})`))
  return out.join("\n")
}

type RpcMsg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

async function handle(msg: RpcMsg): Promise<Record<string, unknown> | null> {
  const id = msg.id ?? null
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result })
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } })
  // Notifications (no id) get no reply.
  if (msg.id === undefined || msg.id === null) return null
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "")
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: "Mission Control (Ryan's CRMS). Use board_list whenever Ryan asks about his Board, his projects, or what's on his plate.",
      })
    }
    case "ping":
      return ok({})
    case "tools/list":
      return ok({ tools: TOOLS })
    case "tools/call": {
      const name = msg.params?.name
      if (name !== "board_list") return fail(-32602, `Unknown tool: ${String(name)}`)
      try {
        return ok({ content: [{ type: "text", text: await boardText() }] })
      } catch (e) {
        console.error("[mcp] board_list failed:", e)
        return ok({ content: [{ type: "text", text: "Couldn't load the Board right now." }], isError: true })
      }
    }
    case "resources/list":
      return ok({ resources: [] })
    case "prompts/list":
      return ok({ prompts: [] })
    default:
      return fail(-32601, `Method not found: ${String(msg.method)}`)
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ secret: string }> }) {
  const { secret } = await ctx.params
  if (!secretOk(secret)) return NextResponse.json({ error: "not found" }, { status: 404 })
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 })
  }
  const batch = Array.isArray(body)
  const msgs: unknown[] = Array.isArray(body) ? body : [body]
  const replies = (await Promise.all(msgs.map((m) => handle(m as RpcMsg)))).filter(Boolean)
  if (!replies.length) return new NextResponse(null, { status: 202 })
  return NextResponse.json(batch ? replies : replies[0])
}

// No server-to-client stream and no sessions in this MVP.
export async function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } })
}
export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } })
}
