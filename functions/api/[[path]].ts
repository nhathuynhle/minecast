// Cloudflare Pages entry for /api/*: routes each path to the edge handler in api/ that Vercel used to run.
// The handlers read process.env, which nodejs_compat fills from the project's variables and secrets.
// GET responses that set s-maxage are kept in the edge cache for that long, as Vercel's CDN did.
import claim from "../../api/claim"
import claimConfirm from "../../api/claim/confirm"
import claimLogin from "../../api/claim/login"
import mineEligibility from "../../api/mine/eligibility"
import mineSession from "../../api/mine/session"
import mineSettle from "../../api/mine/settle"
import mineStart from "../../api/mine/start"
import adminAuth from "../../api/admin/auth"
import adminChallenge from "../../api/admin/challenge"
import adminOverview from "../../api/admin/overview"
import v4Mining from "../../api/v4/mining"

type Handler = (request: Request) => Promise<Response>
type Context = { request: Request; params: { path?: string | string[] }; waitUntil(promise: Promise<unknown>): void }

export const routes: Record<string, Handler> = {
  claim, "claim/confirm": claimConfirm, "claim/login": claimLogin,
  "mine/eligibility": mineEligibility, "mine/session": mineSession, "mine/settle": mineSettle, "mine/start": mineStart,
  "admin/auth": adminAuth, "admin/challenge": adminChallenge, "admin/overview": adminOverview,
  "v4/mining": v4Mining,
}

export async function onRequest({ request, params, waitUntil }: Context): Promise<Response> {
  const handler = routes[[params.path ?? []].flat().join("/")]
  if (!handler) return Response.json({ error: "Not found" }, { status: 404 })
  if (request.method !== "GET") return handler(request)

  const cache = (caches as unknown as { default: Cache }).default
  const hit = await cache.match(request)
  if (hit) {
    const response = new Response(hit.body, hit)
    response.headers.set("Cache-Control", "public, max-age=0") // the edge copy is shared; browsers still ask again
    return response
  }
  const response = await handler(request)
  const seconds = Number(/s-maxage=(\d+)/.exec(response.headers.get("Cache-Control") ?? "")?.[1] ?? 0)
  if (response.ok && seconds > 0) {
    const stored = new Response(response.clone().body, response)
    stored.headers.set("Cache-Control", `public, max-age=${seconds}`)
    waitUntil(cache.put(request, stored))
  }
  return response
}
