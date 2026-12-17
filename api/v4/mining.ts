import { cardUrl, json, requireFarcasterUser, requireWallet, storeCard, supabase } from "../_lib/backend"
import { CastLookupError, castTextKey, lookupMiningCast, requireRecentCast } from "../_lib/mining-cast"
import { serverV4Config, gateV4, scopeV4, sessionsV4, sessionColumns, identityV4, inviteStatusV4, sessionRewardsV4, topMinersV4 } from "../_lib/v4"

export const config = { runtime: "edge" }
const respond = (body: unknown, status = 200) => {
  const response = json(body, status)
  response.headers.set("Cache-Control", "no-store")
  return response
}
// Usernames are cosmetic: a failed lookup lists FIDs instead.
async function usernames(fids: number[]) {
  const key = process.env.NEYNAR_API_KEY, names = new Map<number, string>()
  if (!key || !fids.length) return names
  try {
    const response = await fetch(`https://api.neynar.com/v2/farcaster/user/bulk?fids=${fids.slice(0, 100).join(",")}`, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(6000) })
    if (response.ok) for (const user of (await response.json()).users ?? []) names.set(Number(user.fid), String(user.username))
  } catch { /* keep FIDs */ }
  return names
}
// Likes and recasts on these casts, as Neynar counts them now (every reaction, not only those a node counted).
async function reactionTotals(hashes: string[]) {
  const key = process.env.NEYNAR_API_KEY
  let likes = 0, recasts = 0
  if (!key) return { likes, recasts }
  for (let i = 0; i < hashes.length; i += 25) {
    const response = await fetch(`https://api.neynar.com/v2/farcaster/casts?casts=${hashes.slice(i, i + 25).join(",")}`, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(8000) })
    if (!response.ok) throw Error(`Neynar ${response.status}`)
    const body = await response.json() as { result?: { casts?: unknown[] }; casts?: unknown[] }
    for (const cast of (body.result?.casts ?? body.casts ?? []) as { reactions?: { likes_count?: number; recasts_count?: number } }[]) {
      likes += Number(cast.reactions?.likes_count) || 0; recasts += Number(cast.reactions?.recasts_count) || 0
    }
  }
  return { likes, recasts }
}
// A share card the caller drew: a 1200×800 PNG (the 3:2 a mini app embed needs) under 800 KB.
function isCardPng(png: Uint8Array) {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return png.length > 33 && png.length <= 800_000 && [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => png[i] === b)
    && view.getUint32(16) === 1200 && view.getUint32(20) === 800
}
const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
export default async function handler(request: Request) {
  try {
    const deployment = serverV4Config()
    const url = new URL(request.url)
    if (request.method === "GET" && url.searchParams.get("action") === "stats") {
      const day = url.searchParams.get("day") ?? ""
      if (!/^\d{1,8}$/.test(day)) return respond({ error: "Invalid mining day." }, 400)
      const result = await supabase("rpc/get_v4_mining_stats", { method: "POST", body: JSON.stringify({
        p_chain_id: deployment.chainId, p_distributor: deployment.distributor.toLowerCase(), p_day: Number(day),
      }) })
      const [stats] = await result.json()
      if (!stats) throw Error("get_v4_mining_stats unavailable")
      const response = respond({ ...identityV4(deployment), day: Number(day), scope: "minecast-intake",
        estimateBasis: "follower-only", authoritativeRewards: false, ...stats })
      // This response contains only public aggregate data, never a user's auth/session.
      response.headers.set("Cache-Control", "public, max-age=0, s-maxage=10")
      return response
    }
    // Public, bounded, paginated observations. Nodes MUST independently verify every entry.
    if (request.method === "GET" && url.searchParams.get("action") === "cohort") {
      const day = url.searchParams.get("day") ?? "", offset = url.searchParams.get("offset") ?? "0"
      if (!/^\d{1,8}$/.test(day) || !/^\d{1,8}$/.test(offset)) return respond({ error: "Invalid cohort page." }, 400)
      const result = await supabase(`v4_mining_sessions?${scopeV4(deployment)}&day=eq.${Number(day)}&select=${sessionColumns}&order=fid.asc&limit=100&offset=${Number(offset)}`)
      const entries = await result.json()
      return respond({ ...identityV4(deployment), day: Number(day), entries, nextOffset: entries.length === 100 ? Number(offset) + 100 : null, authoritativeRewards: false })
    }
    // Public: the people a wallet invited, as the distributor records them.
    if (request.method === "GET" && url.searchParams.get("action") === "invites") {
      const inviter = (url.searchParams.get("inviter") ?? "").toLowerCase()
      if (!/^0x[0-9a-f]{40}$/.test(inviter)) return respond({ error: "Invalid inviter wallet." }, 400)
      const result = await supabase(`v4_mining_sessions?${scopeV4(deployment)}&inviter_wallet=eq.${inviter}&select=fid,wallet_address&limit=200`)
      const rows = [...new Map((await result.json() as { fid: number; wallet_address: string }[]).map(r => [r.wallet_address.toLowerCase(), r])).values()]
      const status = await inviteStatusV4(deployment, rows)
      const invited = rows.map((r, i) => ({ ...r, ...status[i] })).filter(r => r.inviter.toLowerCase() === inviter)
      const names = await usernames(invited.map(r => r.fid))
      const response = respond({ ...identityV4(deployment), invitees: invited.map(r => ({ fid: r.fid, username: names.get(r.fid) ?? null, wallet: r.wallet_address, counted: r.counted })) })
      response.headers.set("Cache-Control", "public, max-age=0, s-maxage=60")
      return response
    }
    // Public: this month's top ten miners and how many earned a reward.
    if (request.method === "GET" && url.searchParams.get("action") === "top") {
      const { month, ranked } = await topMinersV4(deployment), top = ranked.slice(0, 10)
      const names = await usernames(top.map(m => m.fid))
      const response = respond({ ...identityV4(deployment), month: Number(month), miners: ranked.length,
        top: top.map(m => ({ fid: m.fid, username: names.get(m.fid) ?? null, amount: m.amount.toString(), days: m.days })) })
      response.headers.set("Cache-Control", "public, max-age=0, s-maxage=600")
      return response
    }
    // Public: the page a shared card links to; Farcaster shows its image with a button that opens MineCast with the invite.
    if (request.method === "GET" && url.searchParams.get("action") === "embed") {
      const card = url.searchParams.get("card") ?? "", ref = url.searchParams.get("ref") ?? ""
      if (!/^\d{1,12}\/\d{1,8}$/.test(card) || !/^0x[0-9a-fA-F]{40}$/.test(ref)) return respond({ error: "Invalid share card." }, 400)
      const app = `${url.origin}/?ref=${ref}`, image = cardUrl(card)
      const embed = (type: string) => escapeHtml(JSON.stringify({ version: "1", imageUrl: image, button: { title: "Mine with me", action: {
        type, name: "MineCast", url: app, splashImageUrl: `${url.origin}/minecast-logo.png`, splashBackgroundColor: "#0b0f17" } } }))
      return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>MineCast</title>
<meta name="fc:miniapp" content="${embed("launch_miniapp")}"><meta name="fc:frame" content="${embed("launch_frame")}">
<meta property="og:title" content="Mining $CAST on MineCast"><meta property="og:image" content="${escapeHtml(image)}">
<meta http-equiv="refresh" content="0;url=${escapeHtml(app)}"></head><body><a href="${escapeHtml(app)}">Open MineCast</a></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300, s-maxage=86400" } })
    }
    // Signed-in miner: GET returns the totals a share card shows, POST stores the card the app drew from them.
    if (url.searchParams.get("action") === "card") {
      const fid = await requireFarcasterUser(request)
      if (request.method === "POST") {
        const png = new Uint8Array(await request.arrayBuffer())
        if (!isCardPng(png)) return respond({ error: "A share card must be a 1200×800 PNG under 800 KB." }, 400)
        const card = `${fid}/${Math.floor(Date.now() / 86_400_000)}` // one card per miner per UTC day
        await storeCard(card, png)
        return respond({ card })
      }
      // shortcut: covers the latest 50 sessions (sessionsV4's page); page through older ones once miners pass that.
      const sessions = await sessionsV4(deployment, fid), rewards = await sessionRewardsV4(deployment, sessions)
      const rewarded = sessions.filter((_, i) => rewards[i] > 0n)
      const { likes, recasts } = await reactionTotals(rewarded.map(s => s.cast_hash))
      return respond({ ...identityV4(deployment), fid, amount: rewards.reduce((a, b) => a + b, 0n).toString(), casts: rewarded.length, likes, recasts })
    }
    // Public dashboard: one day's mining casts, newest first; no day means the latest day with casts.
    if (request.method === "GET" && url.searchParams.get("action") === "casts") {
      let day = url.searchParams.get("day") ?? ""
      const offset = url.searchParams.get("offset") ?? "0"
      if (!/^\d{0,8}$/.test(day) || !/^\d{1,8}$/.test(offset)) return respond({ error: "Invalid casts page." }, 400)
      if (!day) {
        const [latest] = await (await supabase(`v4_mining_sessions?${scopeV4(deployment)}&select=day&order=day.desc&limit=1`)).json() as { day: number }[]
        if (!latest) return respond({ ...identityV4(deployment), day: null, entries: [], nextOffset: null })
        day = String(latest.day)
      }
      const result = await supabase(`v4_mining_sessions?${scopeV4(deployment)}&day=eq.${Number(day)}&select=fid,wallet_address,cast_hash,started_at,follower_count,estimated_weight,inviter_wallet&order=started_at.desc&limit=100&offset=${Number(offset)}`)
      const rows = await result.json() as { fid: number }[]
      const names = await usernames(rows.map(r => r.fid))
      const response = respond({ ...identityV4(deployment), day: Number(day), entries: rows.map(r => ({ ...r, username: names.get(r.fid) ?? null })), nextOffset: rows.length === 100 ? Number(offset) + 100 : null })
      response.headers.set("Cache-Control", "public, max-age=0, s-maxage=30")
      return response
    }
    // Public dashboard: inviters ranked by invitees recorded at session start; the distributor decides which count.
    if (request.method === "GET" && url.searchParams.get("action") === "inviters") {
      const byInviter = new Map<string, { wallets: Set<string>; lastDay: number }>()
      for (let page = 0; page < 20; page++) { // shortcut: reads at most 20,000 invited sessions; move to a SQL view past that
        const rows = await (await supabase(`v4_mining_sessions?${scopeV4(deployment)}&inviter_wallet=not.is.null&select=inviter_wallet,wallet_address,day&order=id.asc&limit=1000&offset=${page * 1000}`)).json() as { inviter_wallet: string; wallet_address: string; day: number }[]
        for (const r of rows) {
          const entry = byInviter.get(r.inviter_wallet) ?? { wallets: new Set<string>(), lastDay: 0 }
          entry.wallets.add(r.wallet_address.toLowerCase()); entry.lastDay = Math.max(entry.lastDay, Number(r.day))
          byInviter.set(r.inviter_wallet, entry)
        }
        if (rows.length < 1000) break
      }
      const inviters = [...byInviter].map(([wallet, e]) => ({ wallet, invites: e.wallets.size, lastDay: e.lastDay }))
        .sort((a, b) => b.invites - a.invites || b.lastDay - a.lastDay).slice(0, 100)
      const response = respond({ ...identityV4(deployment), inviters })
      response.headers.set("Cache-Control", "public, max-age=0, s-maxage=60")
      return response
    }
    if (request.method !== "GET" && request.method !== "POST") return respond({ error: "Method not allowed" }, 405)
    const fid = await requireFarcasterUser(request)
    const sessions = await sessionsV4(deployment, fid)
    if (request.method === "GET") {
      const gate = await gateV4(deployment, sessions)
      return respond({ ...identityV4(deployment), fid, sessions, eligible: gate.eligible, reason: gate.reason })
    }
    let input: Record<string, unknown>
    try {
      const body = await request.json()
      if (!body || typeof body !== "object" || Array.isArray(body)) throw Error()
      input = body
    } catch { return respond({ error: "Invalid mining session request." }, 400) }
    if (input.chainId !== deployment.chainId || typeof input.distributor !== "string" || input.distributor.toLowerCase() !== deployment.distributor.toLowerCase()) return respond({ error: "App and session server use different V4 deployments." }, 409)
    let wallet: `0x${string}`
    try { wallet = requireWallet(input.walletAddress) } catch { return respond({ error: "Connect a valid Ethereum wallet." }, 400) }
    const key = process.env.NEYNAR_API_KEY
    if (!key) return respond({ error: "Farcaster verification is not configured." }, 503)
    const cast = await lookupMiningCast(input.castHash ?? input.castUrl, key)
    if (Number(cast.author?.fid) !== fid) return respond({ error: "The cast does not belong to your Farcaster account." }, 403)
    if (!(cast.author.verified_addresses?.eth_addresses ?? []).some(a => a.toLowerCase() === wallet.toLowerCase())) return respond({ error: "Connect an Ethereum wallet verified on your Farcaster profile." }, 403)
    const prior = sessions.find(s => s.cast_hash === cast.hash.toLowerCase())
    if (prior) {
      if (prior.wallet_address.toLowerCase() !== wallet.toLowerCase()) return respond({ error: "This cast already uses another payout wallet." }, 409)
      // The distributor refuses a cast on a second cohort day, so only resume today's session.
      const { network } = await gateV4(deployment, sessions)
      if (BigInt(prior.day) !== network.day) return respond({ error: "This cast was used for an earlier day. Post a new cast for today." }, 409)
      return respond({ ...identityV4(deployment), session: prior, resumed: true })
    }
    const gate = await gateV4(deployment, sessions)
    if (!gate.eligible) return respond({ error: gate.reason }, 409)
    requireRecentCast(cast, Number(gate.network.timestamp) * 1000, 30) // nodes reward a cast posted at most 30 minutes before its session
    // The server chooses time and cohort from Base, never a browser reward/day/timer.
    const followers = cast.author.follower_count ?? cast.author.followerCount
    // A cast whose first 10 letters or digits repeat an earlier cast today is refused here; nodes drop it anyway.
    const result = await supabase("rpc/start_v4_mining_session_with_text", { method: "POST", body: JSON.stringify({
      p_chain_id: deployment.chainId, p_distributor: deployment.distributor.toLowerCase(), p_fid: fid,
      p_wallet: wallet.toLowerCase(), p_cast_hash: cast.hash.toLowerCase(), p_day: Number(gate.network.day),
      p_started_at: new Date(Number(gate.network.timestamp) * 1000).toISOString(),
      p_follower_count: Number.isSafeInteger(followers) && followers! >= 0 ? followers : null, p_text_key: castTextKey(cast.text),
    }) })
    const row = await result.json(), session = Array.isArray(row) ? row[0] : row
    const inviter = typeof input.inviter === "string" && /^0x[0-9a-fA-F]{40}$/.test(input.inviter) && input.inviter.toLowerCase() !== wallet.toLowerCase() ? input.inviter.toLowerCase() : null
    // Indexes the inviter's list only; a failure never blocks the session.
    if (inviter && session?.id) await supabase(`v4_mining_sessions?id=eq.${session.id}`, { method: "PATCH", body: JSON.stringify({ inviter_wallet: inviter }) }).catch(() => {})
    return respond({ ...identityV4(deployment), session }, 201)
  } catch (error) {
    if (error instanceof CastLookupError) return respond({ error: error.message }, error.status)
    const message = error instanceof Error ? error.message : "Session verification unavailable."
    if (/authenticat|token is invalid/i.test(message)) return respond({ error: message }, 401)
    if (/repeats an earlier cast/i.test(message)) return respond({ error: "Your cast repeats one posted earlier today. Post a new cast in your own words." }, 409)
    if (/active session|already|wallet is linked|23505/i.test(message)) return respond({ error: "A session already exists or this payout wallet is linked to another miner. Refresh your session before retrying." }, 409)
    if (/v4_mining_sessions|start_v4_mining_session|get_v4_mining_stats|schema cache|does not exist/i.test(message)) return respond({ error: "V4 session storage needs its latest migrations. Claims and DAO remain available directly onchain." }, 503)
    return respond({ error: "V4 session verification is temporarily unavailable. Retry this cast in a moment." }, 503)
  }
}
