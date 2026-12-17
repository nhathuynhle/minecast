import { createPublicClient, fallback, getAddress, http, type Address, type Chain } from "viem"
import { base, baseSepolia } from "viem/chains"
import { distributorAbi, tokenAbi } from "../../src/lib/v4/abi"
import { parseV4Config, type V4Config } from "../../src/lib/v4/config"
import { readV4Network } from "../../src/lib/v4/read"
import { DAY, monthAt, monthDays, rankMiners, type V4Session } from "../../src/lib/v4/state"
import { supabase } from "./backend"

export function serverV4Config() {
  const env = Object.fromEntries(["CHAIN_ID", "TOKEN_ADDRESS", "DISTRIBUTOR_ADDRESS", "STAKING_ADDRESS", "DAO_ADDRESS", "REGISTRY_ADDRESS"].map(key => [`VITE_V4_${key}`, process.env[`V4_${key}`]]))
  const result = parseV4Config(env)
  if (!result.config) throw Error(result.error)
  return result.config
}
export function serverV4Client(config: V4Config) {
  const chain = config.chainId === 84532 ? baseSepolia : base
  const urls = [process.env.V4_RPC_URL, config.chainId === 84532 ? "https://base-sepolia-rpc.publicnode.com" : "https://base-rpc.publicnode.com"].filter(Boolean) as string[]
  return createPublicClient({ chain: chain as Chain, batch: { multicall: true }, transport: fallback(urls.map(url => http(url, { timeout: 10000, retryCount: 1 }))) })
}
export function scopeV4(config: V4Config) { return `chain_id=eq.${config.chainId}&distributor=eq.${config.distributor.toLowerCase()}` }
export const sessionColumns = "id,fid,wallet_address,cast_hash,day,started_at,ends_at,follower_count,estimated_weight,follower_observed_at"
export async function sessionsV4(config: V4Config, fid: number) {
  const result = await supabase(`v4_mining_sessions?${scopeV4(config)}&fid=eq.${fid}&select=${sessionColumns}&order=day.desc&limit=50`)
  return await result.json() as V4Session[]
}
export async function gateV4(config: V4Config, sessions: V4Session[]) {
  const client = serverV4Client(config)
  const network = await readV4Network(client, config)
  if (network.timestamp < network.launch) return { eligible: false, reason: "V4 mining has not launched yet.", network }
  if (network.pool === 0n) return { eligible: false, reason: "The mining emission schedule has ended.", network }
  const noValidator = network.totalBond < 1000000n * 10n ** 18n
  // shortcut: Base Sepolia lets people try the flow before the first validator is active; those days can never pay.
  if (noValidator && config.chainId !== 84532) return { eligible: false, reason: "Waiting for an active validator bond before starting mining.", network }
  const latest = sessions[0]
  if (latest) {
    if (BigInt(latest.day) === network.day) return { eligible: false, reason: "This account already has a session in today's cohort. The next one opens at 00:00 UTC.", network }
    // Earlier rewards stay claimable for 7 days after activation; they never block the next day's session.
  }
  return { eligible: true, reason: noValidator ? "Testnet trial: no validator is active yet, so today's session is recorded but earns nothing." : "Ready to cast.", network }
}
// The distributor decides who invited whom and whether it counted; stored inviters only index the lookup.
export async function inviteStatusV4(config: V4Config, rows: { fid: number; wallet_address: string }[]) {
  const client = serverV4Client(config), distributor = { address: config.distributor, abi: distributorAbi } as const
  return Promise.all(rows.map(async r => ({
    inviter: String(await client.readContract({ ...distributor, functionName: "inviterOf", args: [getAddress(r.wallet_address)] })),
    counted: Boolean(await client.readContract({ ...distributor, functionName: "inviteCounted", args: [BigInt(r.fid)] })),
  })))
}
export function identityV4(config: V4Config) { return { protocol: "open-v4-quorum-1", chainId: config.chainId, distributor: config.distributor } }
// CAST the distributor published for each session (zero until its day is published).
export async function sessionRewardsV4(config: V4Config, sessions: V4Session[]) {
  if (!sessions.length) return []
  const client = serverV4Client(config), d = { address: config.distributor, abi: distributorAbi } as const
  const rows = await client.multicall({ allowFailure: false, batchSize: 32_768,
    contracts: sessions.map(s => ({ ...d, functionName: "allocations", args: [BigInt(s.day), getAddress(s.wallet_address)] })) as never }) as unknown as (readonly [bigint, bigint, boolean])[]
  return rows.map(r => r[1])
}
// This month's miners ranked by the CAST the distributor published for them, claimed or not.
// shortcut: reads every session of the month on each cache miss (three multicalls); move to an event index past ~5,000 sessions a month.
export async function topMinersV4(config: V4Config) {
  const client = serverV4Client(config), d = { address: config.distributor, abi: distributorAbi } as const
  const read = async (contracts: object[]) => contracts.length ? await client.multicall({ contracts: contracts as never, allowFailure: false, batchSize: 32_768 }) as unknown[] : []
  const [block, launch] = await Promise.all([client.getBlock(), client.readContract({ address: config.token, abi: tokenAbi, functionName: "launchTime" })])
  const month = monthAt(block.timestamp)
  const days = block.timestamp < launch ? [] : monthDays(launch, month, (block.timestamp - launch) / DAY)
  const counts = await read(days.map(day => ({ ...d, functionName: "sessionCount", args: [day] }))) as bigint[]
  const slots = days.flatMap((day, i) => Array.from({ length: Number(counts[i]) }, (_, j) => [day, BigInt(j)] as const))
  const wallets = await read(slots.map(([day, j]) => ({ ...d, functionName: "sessionWallet", args: [day, j] }))) as Address[]
  const rows = await read(slots.map(([day], k) => ({ ...d, functionName: "allocations", args: [day, wallets[k]] }))) as (readonly [bigint, bigint, boolean])[]
  return { month, ranked: rankMiners(rows.map(([fid, amount]) => ({ fid, amount }))) }
}
