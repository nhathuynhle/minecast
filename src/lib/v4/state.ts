export const DAY = 86400n
export type V4Session = { id: string; fid: number; wallet_address: string; cast_hash: string; day: number; started_at: string; ends_at: string;
  follower_count?: number | null; estimated_weight?: number | null; follower_observed_at?: string | null }
export type MiningDay = {
  day: bigint; digest: string; allocated: bigint; published: bigint; leafCount: bigint; totalWeight: bigint;
  certifiedAt: bigint; claimEnd: bigint; contested: boolean; fid: bigint; amount: bigint; claimed: boolean; started?: boolean;
  pool: bigint; end: bigint; reviewPeriod: bigint; resultWindow: bigint; commitWindow: bigint
}
export type MiningPhase = "mining" | "unconfirmed" | "waiting" | "publishing" | "review" | "activate" | "claimable" | "claimed" | "expired" | "excluded" | "contested" | "missed"
export function miningPhase(d: MiningDay, timestamp: bigint, session?: V4Session): MiningPhase {
  if (d.claimed) return "claimed"
  if (d.claimEnd > 0n) {
    if (timestamp >= d.claimEnd) return "expired"
    return d.amount > 0n ? "claimable" : "excluded"
  }
  if (d.contested) return "contested"
  if (timestamp >= d.end + d.resultWindow) return "missed"
  // The intake server records the cast first; only the onchain session counts, so say so until it exists.
  if (session && timestamp < BigInt(Math.floor(Date.parse(session.ends_at) / 1000))) return d.started === false ? "unconfirmed" : "mining"
  if (d.certifiedAt === 0n) return "waiting"
  if (d.published < d.leafCount) return "publishing"
  return timestamp < d.certifiedAt + d.reviewPeriod ? "review" : "activate"
}
export function phaseDeadline(d: MiningDay, phase: MiningPhase, session?: V4Session) {
  if (phase === "mining" && session) return BigInt(Math.floor(Date.parse(session.ends_at) / 1000))
  if (phase === "review") return d.certifiedAt + d.reviewPeriod
  if (phase === "claimable") return d.claimEnd
  return 0n
}
export function monthAt(timestamp: bigint): bigint {
  const d = new Date(Number(timestamp) * 1000)
  return BigInt(d.getUTCFullYear() * 100 + d.getUTCMonth() + 1)
}
export function previousMonth(month: bigint): bigint { return month % 100n === 1n ? (month / 100n - 1n) * 100n + 12n : month - 1n }
export function monthStart(month: bigint): bigint { return BigInt(Date.UTC(Number(month / 100n), Number(month % 100n) - 1, 1) / 1000) }
/** Mining days that start in `month` (UTC), as the distributor files them, up to `today`. */
export function monthDays(launch: bigint, month: bigint, today: bigint): bigint[] {
  const start = monthStart(month), next = monthStart(month % 100n === 12n ? month + 89n : month + 1n)
  const days: bigint[] = []
  for (let day = start > launch ? (start - launch + DAY - 1n) / DAY : 0n; day <= today && launch + day * DAY < next; day++) days.push(day)
  return days
}
/** Published allocations summed per FID, largest first; zero rows (no reward) are left out. */
export function rankMiners(rows: readonly { fid: bigint; amount: bigint }[]) {
  const byFid = new Map<number, { fid: number; amount: bigint; days: number }>()
  for (const r of rows) {
    if (r.amount === 0n) continue
    const e = byFid.get(Number(r.fid)) ?? { fid: Number(r.fid), amount: 0n, days: 0 }
    e.amount += r.amount; e.days++; byFid.set(e.fid, e)
  }
  return [...byFid.values()].sort((a, b) => a.amount === b.amount ? a.fid - b.fid : a.amount > b.amount ? -1 : 1)
}
export function validMonth(value: string): boolean { return /^\d{6}$/.test(value) && Number(value.slice(4)) >= 1 && Number(value.slice(4)) <= 12 }
export function tokens(value: bigint, decimals = 2): string {
  const whole = value / 10n ** 18n
  const fraction = (value % 10n ** 18n).toString().padStart(18, "0").slice(0, decimals).replace(/0+$/, "")
  return whole.toLocaleString("en-US") + (fraction ? `.${fraction}` : "")
}
export function countdown(deadline: bigint, now: bigint): string {
  const seconds = deadline > now ? deadline - now : 0n
  return [seconds / 3600n, seconds / 60n % 60n, seconds % 60n].map(x => x.toString().padStart(2, "0")).join(":")
}
