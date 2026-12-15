// Daily push notifications to everyone who added MineCast with notifications on, through Neynar's managed
// mini app notifications (the manifest's webhookUrl points at Neynar, which keeps the tokens).
// Cron on the node host, UTC:  5 0 * * *  ... notify.mjs open      (the new day's pool, yesterday's miners)
//                              0 14 * * * ... notify.mjs evening   (miners so far, hours until 00:00 UTC)
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
const APP_URL = 'https://minecastfc.xyz/' // must be the manifest's domain

const millions = wei => `${(Number(wei / 10n ** 18n) / 1e6).toFixed(1)}M`
const plural = (n, word) => `${n} ${word}${n === 1n ? '' : 's'}`

/** Title (32 characters at most) and body (128 at most) for one kind of daily notification. */
export function message(kind, { day, pool, miners, yesterday, hoursLeft }) {
  if (kind === 'open') return { title: `Day ${day} is open ⛏️`,
    body: `Today's pool: ${millions(pool)} CAST. ${plural(yesterday, 'miner')} took part yesterday. Cast now to take your share.` }
  return { title: `${plural(miners, 'miner')} today`,
    body: `Day ${day} closes at 00:00 UTC, in ${hoursLeft}h. Cast and open your session to share ${millions(pool)} CAST.` }
}

/** A stable UUID per chain, day and kind, so a cron that fires twice cannot notify twice. */
export function uuidFor(text) {
  const h = createHash('sha256').update(text).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** Empty target_fids: everyone with MineCast notifications enabled. */
export async function send(apiKey, note, fetchImpl = fetch) {
  const r = await fetchImpl('https://api.neynar.com/v2/farcaster/frame/notifications/', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ target_fids: [], notification: { title: note.title, body: note.body, target_url: APP_URL, uuid: note.uuid } }) })
  if (!r.ok) throw Error(`Neynar ${r.status}: ${await r.text()}`)
  return r.json()
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { createPublicClient, getAddress, http, parseAbi } = await import('viem') // loaded here so the message tests need no viem
  const { base, baseSepolia } = await import('viem/chains')
  const abi = parseAbi(['function token() view returns (address)', 'function sessionCount(uint256 day) view returns (uint256)',
    'function currentDay() view returns (uint256)', 'function dailyEmissionForDay(uint256 day) view returns (uint256)'])
  const kind = process.argv[2]
  if (kind !== 'open' && kind !== 'evening') throw Error('Usage: notify.mjs open|evening')
  const env = name => { if (!process.env[name]) throw Error('Missing ' + name); return process.env[name] }
  const chain = { [base.id]: base, [baseSepolia.id]: baseSepolia }[Number(env('V4_CHAIN_ID'))]
  const client = createPublicClient({ chain, transport: http(env('V4_RPC_URL')) })
  const distributor = getAddress(env('V4_DISTRIBUTOR_ADDRESS'))
  const read = (address, functionName, args = []) => client.readContract({ address, abi, functionName, args })
  const token = await read(distributor, 'token')
  const day = await read(token, 'currentDay')
  const [pool, miners, yesterday] = await Promise.all([read(token, 'dailyEmissionForDay', [day]),
    read(distributor, 'sessionCount', [day]), day > 0n ? read(distributor, 'sessionCount', [day - 1n]) : 0n])
  const note = { ...message(kind, { day, pool, miners, yesterday, hoursLeft: 24 - new Date().getUTCHours() }), uuid: uuidFor(`${chain.id}:${day}:${kind}`) }
  // shortcut: falls back to the Snapchain key, which is a Neynar key while the node reads Neynar's hub; set NEYNAR_API_KEY otherwise.
  const key = process.env.NEYNAR_API_KEY || env('SNAPCHAIN_API_KEY')
  console.log(new Date().toISOString(), kind, JSON.stringify(note), JSON.stringify(await send(key, note)))
}
