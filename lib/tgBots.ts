// Two Telegram bots post into Ryan's chat (2026-12-09, Ryan: "The Marketing
// bot is for marketing only. Anything that doesn't have to do with leads and
// marketing goes to the helper bot"):
//
//   • marketing — @Marketing6677bot (CAMPAIGN_BOT_TOKEN). Webhook →
//     /api/campaign/telegram.
//   • helper    — @LRGHelperBot (OPS_BOT_TOKEN). Long-polled by the side agent
//     on the Mac mini (~/Projects/side-agent); button taps and replies the
//     side agent doesn't handle itself are forwarded to the same route with
//     `x-lrg-bot: helper`.
//
// A bot can only edit / answer / reply to its OWN messages, and each bot's
// chat with Ryan numbers its messages separately (message 512 in one is not
// message 512 in the other). So anything that stores a message id to edit or
// match it later must also know which bot sent it — tgMessageKey() for text
// keys, a `tg_bot` column ('helper' | null) on inbox_loops / inbox_events.

export type TgBot = "marketing" | "helper"

export function tgBotToken(bot: TgBot): string | undefined {
  return bot === "helper"
    ? process.env.OPS_BOT_TOKEN || process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
    : process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
}

/** The bot a message meant for `bot` really goes out on: the helper only
 *  once OPS_BOT_TOKEN is set (until then everything falls back to the
 *  Marketing bot, so the stored bot must say so). */
export function sendingBot(bot: TgBot): TgBot {
  return bot === "helper" && process.env.OPS_BOT_TOKEN ? "helper" : "marketing"
}

/** Text key for a message id that can't collide across the two chats.
 *  Marketing keys stay the bare number, as they always were. */
export function tgMessageKey(bot: TgBot, messageId: number): string {
  return bot === "helper" ? `h:${messageId}` : String(messageId)
}
