import { NextResponse } from "next/server"
import { timingSafeEqual } from "node:crypto"
import { addCard, boardText, historyText, setDone, updateCard } from "@/lib/boardChat"

// Mission Control connector for the Claude chat app (2026-11-29).
// A remote MCP server (Streamable HTTP, JSON responses, no streaming) that Ryan
// added in Claude → Settings → Plugins → Connectors → Add custom connector, so
// chat Claude can use the Board from any chat or voice call, phone included.
// (The chat app's own command runner can't reach Supabase — network allowlist —
// but connector traffic comes straight here.)
//
// AUTH (interim, before real sign-in):
//   • READ  — the URL carries a long secret (/api/mcp/<MC_MCP_SECRET>); the
//     path is public in middleware.
//   • WRITE — the change tools exist only when the request also carries the
//     write key (header "x-project-key: <MC_MCP_WRITE_KEY>" — a name the
//     connector dialog offers without approval; x-mc-key / Authorization: Bearer
//     also work), which Ryan pastes into the connector's "Request headers" box.
//     Without it they aren't listed and can't be called.
// Board logic + the same-card guard live in lib/boardChat.ts.
export const dynamic = "force-dynamic"
export const revalidate = 0

const SERVER_INFO = { name: "mission-control", version: "0.2.0" }
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]

const KEY_ARG = { type: "string", description: "The card's key from board_list (e.g. bieber-flip)." }
const CARD_FIELDS = {
  status_line: { type: "string", description: "One line: where the project stands · the next step. Rewrite the whole line (keep what's still true)." },
  lane: { type: "string", enum: ["you", "waiting", "me"], description: "you = Ryan's move · waiting = waiting on someone · me = Claude is handling it." },
  waiting_on: { type: "string", description: "Who the ball is with when lane = waiting (e.g. 'Chicago Title')." },
  check_in: { type: "string", description: "Next check-in date YYYY-MM-DD (every card keeps one)." },
  hold_until: { type: "string", description: "Put the card on hold until this date YYYY-MM-DD (nothing needed from Ryan till then; it comes back by itself)." },
  tag: { type: "string", description: "Optional chip: Deal, Mail, Taxes, Video, Admin, Money, Subs, Build, Email, Legal, Health, Personal." },
}

const READ_TOOLS = [
  {
    name: "board_list",
    title: "Show the Board",
    description:
      "Ryan's project Board from Mission Control, live: one card per project (a deal, a dispute, a build), " +
      "grouped by whose move it is (Your move / Waiting on someone / I'm handling), then On hold and Done this week. " +
      "Each card: title, status line + next step, next check-in date, who changed it last (Code, Chat or Ryan), and its key.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "board_history",
    title: "A card's history",
    description: "One card as it is now plus its dated change history (who changed what). Use it before rewriting a status line.",
    inputSchema: { type: "object", properties: { key: KEY_ARG }, required: ["key"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]

const WRITE_TOOLS = [
  {
    name: "board_update",
    title: "Update a Board card",
    description:
      "Change a card when a project moves: status line, lane, waiting-on, check-in date, hold / unhold, title, tag. " +
      "Only pass the fields that change. Read the card first (board_list or board_history). " +
      "If it answers NOT SAVED, Claude Code or Ryan changed that card in the last 30 minutes: write ONE status line that keeps " +
      "their news and yours, then call again with confirm: true. Never use confirm without merging. Tell Ryan in one line what you changed.",
    inputSchema: {
      type: "object",
      properties: {
        key: KEY_ARG,
        ...CARD_FIELDS,
        unhold: { type: "boolean", description: "Take the card off hold (keeps its date)." },
        title: { type: "string", description: "Rename the card (rarely needed)." },
        confirm: { type: "boolean", description: "Only after a NOT SAVED answer, once your status line merges both updates." },
      },
      required: ["key"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "board_add",
    title: "Add a Board card",
    description:
      "Add a NEW project card — ONLY when Ryan explicitly asks for a new card. The Board is one card per project " +
      "(a deal, a dispute, a build), never a to-do list: tasks like 'pay X' or 'call Y' are iPhone Reminders, not cards. " +
      "Check board_list first so you don't duplicate a project. Needs key, title, status_line and check_in (or hold_until).",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Short slug for the project, e.g. amex-swap (letters, numbers, dashes)." },
        title: { type: "string", description: "Project name." },
        ...CARD_FIELDS,
      },
      required: ["key", "title", "status_line"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "board_done",
    title: "Mark a card done",
    description: "Mark a project done — ONLY when Ryan says it's done in this conversation. It shows under Done this week; board_reopen undoes it.",
    inputSchema: { type: "object", properties: { key: KEY_ARG }, required: ["key"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "board_reopen",
    title: "Reopen a done card",
    description: "Undo a done mark (when Ryan says it isn't finished after all).",
    inputSchema: { type: "object", properties: { key: KEY_ARG }, required: ["key"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
]

function same(given: string, want: string | undefined): boolean {
  if (!want || want.length < 32) return false
  const a = Buffer.from(given)
  const b = Buffer.from(want)
  return a.length === b.length && timingSafeEqual(a, b)
}

function writeKeyOk(req: Request): boolean {
  // x-project-key = one of the header names the Claude connector dialog offers
  // without Anthropic approval (custom names like x-mc-key need approval).
  const h =
    req.headers.get("x-project-key") ??
    req.headers.get("x-mc-key") ??
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
    ""
  return same(h.trim(), process.env.MC_MCP_WRITE_KEY)
}

type RpcMsg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

async function runTool(name: unknown, args: Record<string, unknown>, canWrite: boolean): Promise<string> {
  switch (name) {
    case "board_list":
      return boardText()
    case "board_history":
      return historyText(String(args.key ?? ""))
  }
  const isWrite = WRITE_TOOLS.some((t) => t.name === name)
  if (!isWrite) throw new RangeError(`Unknown tool: ${String(name)}`)
  if (!canWrite) return "This connector is read-only right now (no write key). Ryan adds the key in the connector's Request headers to allow Board changes."
  switch (name) {
    case "board_update":
      return updateCard(args)
    case "board_add":
      return addCard(args)
    case "board_done":
      return setDone(args, true)
    default:
      return setDone(args, false)
  }
}

async function handle(msg: RpcMsg, canWrite: boolean): Promise<Record<string, unknown> | null> {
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
        instructions:
          "Mission Control (Ryan's CRMS). Use board_list whenever Ryan asks about his Board, his projects, or what's on his plate. " +
          (canWrite
            ? "When a project moves, update its card (board_update): status line, whose move, next check-in. Add a card only when Ryan asks; mark done only when he says so. Changes are signed 'Chat' and shared live with Claude Code."
            : "Read-only."),
      })
    }
    case "ping":
      return ok({})
    case "tools/list":
      return ok({ tools: canWrite ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS })
    case "tools/call": {
      const name = msg.params?.name
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>
      try {
        return ok({ content: [{ type: "text", text: await runTool(name, args, canWrite) }] })
      } catch (e) {
        if (e instanceof RangeError) return fail(-32602, e.message)
        console.error(`[mcp] ${String(name)} failed:`, e)
        return ok({ content: [{ type: "text", text: "Mission Control couldn't do that right now (database error). Try again in a minute." }], isError: true })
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
  if (!same(secret, process.env.MC_MCP_SECRET)) return NextResponse.json({ error: "not found" }, { status: 404 })
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 })
  }
  const canWrite = writeKeyOk(req)
  const msgs: unknown[] = Array.isArray(body) ? body : [body]
  const replies = (await Promise.all(msgs.map((m) => handle(m as RpcMsg, canWrite)))).filter(Boolean)
  if (!replies.length) return new NextResponse(null, { status: 202 })
  return NextResponse.json(Array.isArray(body) ? replies : replies[0])
}

// No server-to-client stream and no sessions.
export async function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } })
}
export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } })
}
