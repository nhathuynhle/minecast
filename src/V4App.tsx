import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { getAddress, isAddress, parseUnits, zeroAddress, type Address } from "viem"
import { base, baseSepolia } from "viem/chains"
import { Layers, Radio, Wallet, Vote, RefreshCw, ExternalLink, Check, Loader2, ArrowDownToLine, Send, BookOpen, Info } from "lucide-react"
import { addMiniApp, bootFarcaster, composeOnFarcaster, connectFarcasterWallet, ethereumProviderForChain, farcasterFetch, type FarcasterIdentity, type EthereumProvider } from "./lib/farcaster"
import { createV4Client } from "./lib/v4/client"
import { deploymentKey, parseV4Config, type V4Config } from "./lib/v4/config"
import { amountsOf, castOnlyRange, quoteEth, quoteSwap, readV4Pool, sqrtPriceFor, withSlippage, TICK_LOWER, type V4Pool } from "./lib/v4/liquidity"
import { readV4Network, readV4Day, readV4Stake, readV4Dao, readV4Governance, readV4Node, readV4Nodes, claimableDays, readClaimable, type V4Network, type V4Stake, type V4Dao, type V4Governance, type V4Node, type V4NodeRow, type V4Proposal } from "./lib/v4/read"
import { executeV4Action, confirmV4Transaction, friendlyV4Error, isRejection, type PendingV4Tx, type TxProgress, type V4Action } from "./lib/v4/transactions"
import { countdown, miningPhase, phaseDeadline, monthAt, monthStart, previousMonth, tokens, validMonth, DAY, type V4Session, type MiningDay, type MiningPhase } from "./lib/v4/state"
import { useLiveStats } from "./lib/v4/use-live-stats"
import { drawShareCard } from "./lib/v4/share-card"
import { V4Guide, type GuideSection } from "./V4Guide"
import "./v4.css"

const configuration = parseV4Config(import.meta.env)
const labels: Record<MiningPhase, string> = {
  mining: "Mining · your session ends at 00:00 UTC", unconfirmed: "Not started onchain yet", waiting: "Waiting for daily report", publishing: "Publishing rewards", review: "Report under review",
  activate: "Ready to claim", claimable: "Ready to claim", claimed: "Reward claimed", expired: "Claim window ended",
  excluded: "No allocation for this wallet", contested: "Report disputed", missed: "Daily report deadline passed",
}
const date = (seconds: bigint) => seconds > 0n ? new Date(Number(seconds) * 1000).toLocaleString() : "—"
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`
const span = (seconds: bigint) => seconds < 2n * DAY ? `${String((seconds + 1799n) / 3600n)} hours` : `${String((seconds + DAY / 2n) / DAY)} days`
const calls = (p: V4Proposal) => ({ targets: p.targets, values: p.values, calldatas: p.calldatas, descriptionHash: p.descriptionHash })
function load<T>(key: string): T | null { try { return JSON.parse(localStorage.getItem(key) ?? "null") } catch { return null } }
function save(key: string, value: unknown) { try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)) } catch { /* Chain remains authoritative. */ } }
function FarcasterIcon() { return <svg viewBox="10 11 34 34" fill="currentColor" aria-hidden="true"><path d="M12 15h30v3.5h-4v3.5h4v19h-6l-2.4-12.5C32.8 24.2 30.3 22 27 22s-5.8 2.2-6.6 6.5L18 41h-6V22h4v-3.5h-4Z" /></svg> }
function Card({ title, help, children }: { title: string; help?: () => void; children: ReactNode }) {
  return <section className="v4-card"><h2>{title}{help && <button type="button" className="v4-help" aria-label={`How ${title.toLowerCase()} works`} onClick={help}><Info size={17} /></button>}</h2>{children}</section>
}
function Stat({ label, children }: { label: string; children: ReactNode }) { return <div><dt>{label}</dt><dd>{children}</dd></div> }
function Button({ children, onClick, disabled, secondary = false }: { children: ReactNode; onClick: () => void; disabled?: boolean; secondary?: boolean }) {
  return <button type="button" className={secondary ? "v4-button secondary" : "v4-button"} onClick={onClick} disabled={disabled}>{children}</button>
}

const AMOUNT = /^\d+(\.\d{1,18})?$/ // a token amount with up to 18 decimals
export default function V4App() {
  // Tell the host we are ready even while deployment configuration is incomplete.
  useEffect(() => { void bootFarcaster() }, [])
  return configuration.config ? <ConnectedV4 config={configuration.config} /> : <div className="minecast-app v4-app"><div className="v4-shell">
    <Brand network="V4" /><Card title="V4 is getting ready"><p>{configuration.error}</p><p>Deployment addresses will be published before mining opens.</p></Card>
  </div></div>
}
function Brand({ network }: { network: string }) { return <header className="v4-brand"><div><img src="/minecast-logo.png" alt="" /><h1>MineCast <small>V4</small></h1></div><span className="mc-network"><span className="v4-base" />{network}</span></header> }

function ConnectedV4({ config }: { config: V4Config }) {
  const chain = config.chainId === 84532 ? baseSepolia : base
  const [client] = useState(() => createV4Client(config, import.meta.env.VITE_V4_RPC_URL))
  const scope = `minecast:v4:${deploymentKey(config)}`
  const [tab, setTab] = useState("mine")
  const [guide, setGuide] = useState<GuideSection | "top" | null>(null)
  const [identity, setIdentity] = useState<FarcasterIdentity | null>(null)
  const [addHidden, setAddHidden] = useState(false)
  // The connected wallet is kept per chain, not per deployment, so a redeploy does not silently disconnect it.
  const accountKey = `minecast:v4:${config.chainId}:account`
  const [account, setAccount] = useState<Address | undefined>(() => { const a = load<string>(accountKey) ?? load<string>(`${scope}:account`); return a && isAddress(a) ? getAddress(a) : undefined })
  const [provider, setProvider] = useState<EthereumProvider | null>(null)
  const [network, setNetwork] = useState<V4Network | null>(null)
  const [dayData, setDayData] = useState<MiningDay | null>(null)
  const [stake, setStake] = useState<V4Stake | null>(null)
  const [dao, setDao] = useState<V4Dao | null>(null)
  const [gov, setGov] = useState<V4Governance | null>(null)
  const [node, setNode] = useState<V4Node | null>(null)
  const [pool, setPool] = useState<V4Pool | null>(null)
  const [lpToken, setLpToken] = useState("")
  const [lpOnly, setLpOnly] = useState("")
  const [lpEth, setLpEth] = useState("")
  const [swapBuy, setSwapBuy] = useState(true)
  const [swapIn, setSwapIn] = useState("")
  const [swapQuote, setSwapQuote] = useState<bigint | null>(null)
  const [nodes, setNodes] = useState<V4NodeRow[] | null>(null)
  const [bondAmount, setBondAmount] = useState("")
  const [confirmStop, setConfirmStop] = useState(false)
  const [nodeKey, setNodeKey] = useState("")
  const [govError, setGovError] = useState("")
  const [sessions, setSessions] = useState<V4Session[]>([])
  const [eligible, setEligible] = useState(false)
  const [ready, setReady] = useState<{ day: bigint; amount: bigint }[]>([]) // earlier rewards this wallet can claim now
  const [sessionMessage, setSessionMessage] = useState("")
  const [dayInput, setDayInput] = useState("")
  const [epochInput, setEpochInput] = useState("")
  const [monthInput, setMonthInput] = useState("")
  const [stakeAmount, setStakeAmount] = useState("")
  const [invitees, setInvitees] = useState<{ fid: number; username: string | null; wallet: string; counted: boolean }[]>([])
  const [top, setTop] = useState<{ month: number; miners: number; top: { fid: number; username: string | null; amount: string; days: number }[] } | null>(null)
  const [castLink, setCastLink] = useState("")
  // ?ref=<wallet> from an invite cast; kept until the first session records it onchain.
  const [invitedBy] = useState<Address | null>(() => {
    const ref = new URLSearchParams(window.location.search).get("ref")
    if (ref && isAddress(ref)) save(`${scope}:ref`, getAddress(ref))
    return load<Address>(`${scope}:ref`)
  })
  const [inviteNote, setInviteNote] = useState("")
  const [castText, setCastText] = useState("") // each cast must be the miner's own words: copies of an earlier cast today do not count
  const [error, setError] = useState("")
  const [sessionError, setSessionError] = useState("")
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [tx, setTx] = useState<TxProgress>({ status: "idle", message: "" })
  const [pending, setPending] = useState<PendingV4Tx | null>(null)
  const [updated, setUpdated] = useState(0)
  const [clock, setClock] = useState(Date.now())
  const sequence = useRef(0), actionBusy = useRef(false)
  const accountRef = useRef(account)
  accountRef.current = account
  const sessionsRef = useRef<V4Session[]>([])
  const explorer = chain.blockExplorers.default.url
  const pendingKey = `${scope}:${account?.toLowerCase()}:tx`
  const castKey = `${scope}:${identity?.fid}:${account?.toLowerCase()}:cast`
  useEffect(() => { void bootFarcaster().then(setIdentity) }, [])
  useEffect(() => { sessionsRef.current = []; setSessions([]) }, [identity?.fid])
  useEffect(() => { const id = window.setInterval(() => setClock(Date.now()), 1000); return () => clearInterval(id) }, [])
  useEffect(() => {
    save(accountKey, account ?? null)
    const stored = load<PendingV4Tx>(pendingKey)
    const valid = stored && /^0x[0-9a-f]{64}$/i.test(stored.hash) && typeof stored.account === "string" && stored.account.toLowerCase() === account?.toLowerCase()
      && isAddress(stored.to) && /^0x[0-9a-f]*$/i.test(stored.data) && typeof stored.label === "string"
    setPending(valid ? stored : null)
    setTx(valid ? { status: "pending", hash: stored.hash, message: "A previous transaction is awaiting confirmation. Check its status." } : { status: "idle", message: "" })
    setNetwork(null); setDayData(null); setStake(null); setDao(null); setNode(null); setPool(null); setUpdated(0)
    return () => { sequence.current++ }
  }, [account, pendingKey, scope])
  useEffect(() => { setCastLink(load<string>(castKey) ?? "") }, [castKey])
  // Live swap quote, 400 ms after the last keystroke; the swap itself takes a fresh one.
  useEffect(() => {
    setSwapQuote(null)
    const amountIn = AMOUNT.test(swapIn.trim()) ? parseUnits(swapIn.trim(), 18) : 0n
    if (!pool?.pool || amountIn === 0n) return
    let current = true
    const timer = window.setTimeout(() => void quoteSwap(client, config.token, pool, swapBuy, amountIn).then(q => { if (current) setSwapQuote(q) }, () => {}), 400)
    return () => { current = false; clearTimeout(timer) }
  }, [swapIn, swapBuy, pool, client, config.token])
  // Public list of the people this wallet invited; reloads when its counted total changes.
  useEffect(() => {
    setInvitees([])
    if (!account) return
    let live = true
    fetch(`/api/v4/mining?action=invites&inviter=${account}`).then(r => r.ok ? r.json() : null)
      .then(b => { if (live && Array.isArray(b?.invitees)) setInvitees(b.invitees) }).catch(() => {})
    return () => { live = false }
  }, [account, network?.invites])
  // Public monthly ranking, cached ten minutes at the edge; loads once when the Mine tab opens.
  useEffect(() => {
    if (tab !== "mine" || top) return
    let live = true
    fetch("/api/v4/mining?action=top").then(r => r.ok ? r.json() : null)
      .then(b => { if (live && Array.isArray(b?.top)) setTop(b) }).catch(() => {})
    return () => { live = false }
  }, [tab, top])
  useEffect(() => {
    const p = provider as EthereumProvider & { on?: (event: string, fn: (...args: any[]) => void) => void; removeListener?: (event: string, fn: (...args: any[]) => void) => void } | null
    const changed = (accounts: string[]) => { sequence.current++; setAccount(accounts[0] && isAddress(accounts[0]) ? getAddress(accounts[0]) : undefined) }
    const chainChanged = () => { setUpdated(0); setError("Wallet network changed. Connect again to confirm the network.") }
    p?.on?.("accountsChanged", changed); p?.on?.("chainChanged", chainChanged)
    return () => { p?.removeListener?.("accountsChanged", changed); p?.removeListener?.("chainChanged", chainChanged) }
  }, [provider])

  const refresh = useCallback(async () => {
    const current = ++sequence.current
    setRefreshing(true)
    try {
      if ((dayInput && !/^\d{1,8}$/.test(dayInput)) || (epochInput && !/^\d{1,8}$/.test(epochInput)) || (monthInput && !validMonth(monthInput))) throw Error("Enter a valid day/epoch number or UTC month in YYYYMM format.")
      const n = await readV4Network(client, config, account)
      const readAt = Date.now()
      let rows: V4Session[] = [], canCast = false, reason = "Open inside Farcaster to start a session.", intakeError = ""
      if (identity) {
        try {
          const response = await farcasterFetch("/api/v4/mining", { signal: AbortSignal.timeout(12000) })
          const body = await response.json()
          if (!response.ok) throw Error(body.error || "Session service unavailable.")
          if (body.protocol !== "open-v4-quorum-1" || body.chainId !== config.chainId || body.distributor?.toLowerCase() !== config.distributor.toLowerCase() || body.fid !== identity.fid) throw Error("Session server does not match this V4 deployment or identity.")
          rows = body.sessions.filter((s: V4Session) => Number.isSafeInteger(s.day) && s.day >= 0 && Number.isFinite(Date.parse(s.ends_at)))
          canCast = body.eligible === true; reason = body.reason
        } catch (e) { rows = sessionsRef.current; intakeError = friendlyV4Error(e); reason = "Session verification is temporarily unavailable." }
      }
      const selectedDay = /^\d{1,8}$/.test(dayInput) ? BigInt(dayInput) : n.day // the card shows today; earlier rewards sit in Ready to claim
      const selectedEpoch = /^\d{1,8}$/.test(epochInput) ? BigInt(epochInput) : (n.timestamp > n.launch + 30n * DAY ? (n.timestamp - n.launch) / (30n * DAY) - 1n : 0n)
      const month = validMonth(monthInput) ? BigInt(monthInput) : monthAt(n.timestamp)
      const [d, st, gov, claimable] = await Promise.all([readV4Day(client, config, n, selectedDay, account), readV4Stake(client, config, n, selectedEpoch, account), readV4Dao(client, config, n, month, account),
        account ? readClaimable(client, config, n, account).catch(() => []) : []])
      if (current !== sequence.current) return
      sessionsRef.current = rows
      setNetwork(n); setDayData(d); setStake(st); setDao(gov); setSessions(rows); setEligible(canCast); setReady(claimable)
      // The operator's own node is read only on the Network tab.
      if (tab === "network" && account) await readV4Node(client, config, account).then(v => { if (current === sequence.current) setNode(v) }).catch(() => {})
      if (tab === "token") await readV4Pool(client, config, account).then(v => { if (current === sequence.current) setPool(v) }).catch(() => {})
      if (tab === "network") await readV4Nodes(client, config).then(v => { if (current === sequence.current) setNodes(v) }).catch(() => {})
      // Stake governance is read only while the DAO tab is open: it is the heaviest set of calls.
      if (tab === "dao" && config.governor) await readV4Governance(client, config, n, account)
        .then(g => { if (current === sequence.current) { setGov(g); setGovError("") } })
        .catch(e => { if (current === sequence.current) setGovError(friendlyV4Error(e)) })
      setSessionMessage(reason); setSessionError(intakeError); setUpdated(readAt); setError("")
    } catch (e) { if (current === sequence.current) { setError(friendlyV4Error(e)); setUpdated(0); setEligible(false) } }
    finally { if (current === sequence.current) setRefreshing(false) }
  }, [client, config, account, identity, dayInput, epochInput, monthInput, tab])
  useEffect(() => {
    void refresh()
    const visible = () => { if (document.visibilityState === "visible") void refresh() }
    const timer = window.setInterval(visible, 20000)
    window.addEventListener("focus", visible); window.addEventListener("pageshow", visible); document.addEventListener("visibilitychange", visible)
    return () => { clearInterval(timer); sequence.current++; window.removeEventListener("focus", visible); window.removeEventListener("pageshow", visible); document.removeEventListener("visibilitychange", visible) }
  }, [refresh])

  const timestamp = network ? network.timestamp + BigInt(updated ? Math.max(0, Math.floor((clock - updated) / 1000)) : 0) : 0n
  const session = sessions.find(s => BigInt(s.day) === dayData?.day)
  const castToday = network ? sessions.find(s => BigInt(s.day) === network.day) : undefined
  const phase = dayData ? miningPhase(dayData, timestamp, session) : null
  const claimTotal = ready.reduce((sum, r) => sum + r.amount, 0n)
  const live = useLiveStats(config, tab === "mine" ? dayData?.day : undefined)
  const statsFresh = live.receivedAt > 0 && clock - live.receivedAt < 45000 && !live.unavailable
  const deadline = dayData && phase ? phaseDeadline(dayData, phase, session) : 0n
  const fresh = updated > 0 && clock - updated < 45000 && !error
  const locked = busy || Boolean(pending) || !fresh || !account
  // Spot output at the pool price, to show how far a quote (fee included) falls below it in a thin pool.
  const swapAmount = AMOUNT.test(swapIn.trim()) ? parseUnits(swapIn.trim(), 18) : 0n
  const swapSpot = !pool?.pool || swapAmount === 0n ? 0n : swapBuy ? swapAmount * 10n ** 18n / (quoteEth(10n ** 18n, pool) || 1n) : quoteEth(swapAmount, pool)
  const swapImpact = swapQuote !== null && swapSpot > 0n ? Number((swapSpot - swapQuote) * 10000n / swapSpot) / 100 : null
  // Say why "Post cast" is off; identity, eligibility and a moved distributor already show their own message.
  const postBlocker = !identity || !eligible || network?.moved || busy ? ""
    : !account ? "Connect your Farcaster wallet to start."
    : pending ? "A transaction is still waiting above: finish or check it first."
    : !fresh ? "Data is out of date. Tap Retry above, or close and reopen MineCast."
    : castLink ? "A cast is waiting below: verify it, or clear the box to post a new one."
    : !/[\p{L}\p{N}]/u.test(castText) ? "Write a few words first." : ""
  const remember = (value: PendingV4Tx | null) => { save(pendingKey, value); if (accountRef.current === account) setPending(value) }
  const updateTransaction = (value: TxProgress) => { if (accountRef.current === account) setTx(value) }

  async function connect() {
    if (actionBusy.current) return
    actionBusy.current = true; setBusy(true)
    try { setAccount(getAddress(await connectFarcasterWallet(config.chainId))); setProvider(await ethereumProviderForChain(config.chainId)); setError("") }
    catch (e) { if (!isRejection(e)) setError(friendlyV4Error(e)) }
    finally { actionBusy.current = false; setBusy(false) }
  }
  async function transact(action: V4Action): Promise<boolean> {
    if (locked || !account || actionBusy.current) return false
    actionBusy.current = true; setBusy(true)
    try { const ok = await executeV4Action(client, config, account, action, updateTransaction, remember); if (accountRef.current === account) await refresh(); return ok }
    finally { actionBusy.current = false; setBusy(false) }
  }
  async function checkPending() {
    if (!pending || actionBusy.current) return
    actionBusy.current = true; setBusy(true)
    try { await confirmV4Transaction(client, pending, updateTransaction, remember); if (accountRef.current === account) await refresh() }
    finally { actionBusy.current = false; setBusy(false) }
  }
  async function bondAction(key: Address) {
    try {
      if (!/^\d+(\.\d{1,18})?$/.test(bondAmount.trim())) throw Error("Enter a token amount, using up to 18 decimal places.")
      if (await transact({ kind: "addBond", key, amount: parseUnits(bondAmount.trim(), 18) })) setBondAmount("")
    } catch (e) { setTx({ status: "error", message: friendlyV4Error(e) }) }
  }
  async function registerAction() {
    try {
      if (!isAddress(nodeKey.trim())) throw Error("Enter the signing address your node software shows.")
      if (account && getAddress(nodeKey.trim()) === getAddress(account)) throw Error("Use a separate signing key for the node, not this wallet.")
      if (!/^\d+(\.\d{1,18})?$/.test(bondAmount.trim())) throw Error("Enter a token amount, using up to 18 decimal places.")
      if (await transact({ kind: "registerNode", key: getAddress(nodeKey.trim()), amount: parseUnits(bondAmount.trim(), 18) })) { setNodeKey(""); setBondAmount("") }
    } catch (e) { setTx({ status: "error", message: friendlyV4Error(e) }) }
  }
  // Adds a full-range Uniswap V3 position at the pool price; the first deposit opens the pool at the price its two amounts set.
  async function liquidityAction(p: V4Pool) {
    try {
      const parse = (v: string) => { if (!/^\d+(\.\d{1,18})?$/.test(v.trim())) throw Error("Enter an amount, using up to 18 decimal places."); return parseUnits(v.trim(), 18) }
      const amountToken = parse(lpToken), amountEth = p.pool ? quoteEth(amountToken, p) : parse(lpEth)
      if (await transact({ kind: "addLiquidity", positions: p.positions, weth: p.weth, castFirst: p.castFirst, to: account!, amountToken, amountEth,
        ...(p.pool ? {} : { sqrtPriceX96: sqrtPriceFor(amountToken, amountEth, p.castFirst) }) })) { setLpToken(""); setLpEth("") }
    } catch (e) { setTx({ status: "error", message: friendlyV4Error(e) }) }
  }
  // The 1% minimum comes from a quote taken at the moment of the swap, never from the one shown a while ago.
  async function swapAction(p: V4Pool) {
    try {
      if (!AMOUNT.test(swapIn.trim())) throw Error("Enter an amount, using up to 18 decimal places.")
      const amountIn = parseUnits(swapIn.trim(), 18)
      const minOut = withSlippage(await quoteSwap(client, config.token, p, swapBuy, amountIn))
      if (await transact({ kind: "swap", router: p.router, weth: p.weth, buy: swapBuy, to: account!, amountIn, minOut })) setSwapIn("")
    } catch (e) { setTx({ status: "error", message: friendlyV4Error(e) }) }
  }
  async function amountAction(kind: "stake" | "withdraw") {
    try {
      if (!/^\d+(\.\d{1,18})?$/.test(stakeAmount.trim())) throw Error("Enter a token amount, using up to 18 decimal places.")
      const amount = parseUnits(stakeAmount.trim(), 18)
      if (amount <= 0n) throw Error("Enter an amount greater than zero.")
      await transact({ kind, amount })
    } catch (e) { setTx({ status: "error", message: friendlyV4Error(e) }) }
  }
  // Shares the miner's results as a card that opens MineCast with their invite; with no reward yet, the plain invite.
  async function shareResults() {
    if (!account) return
    const link = `${window.location.origin}/?ref=${account}`
    let text = "No reason to cast lately? Here's one: your casts can mine $CAST.\n\nThe more real people react to a cast, the more it earns, every day on Base. Good posts get rewarded and Farcaster gets better for everyone.\n\nCome mine with me 👇", embed = link
    if (identity) try {
      setInviteNote("Drawing your card…")
      const stats = await (await farcasterFetch("/api/v4/mining?action=card", { signal: AbortSignal.timeout(20000) })).json()
      const amount = BigInt(stats?.amount ?? 0), reactions = Number(stats.likes) + Number(stats.recasts)
      if (amount > 0n) {
        const rank = top?.top.findIndex(m => m.fid === identity.fid) ?? -1
        const png = await drawShareCard({ username: identity.username, amount, casts: stats.casts, reactions, rank: rank >= 0 ? rank + 1 : undefined,
          month: top ? new Date(Date.UTC(Math.floor(top.month / 100), top.month % 100 - 1)).toLocaleString("en", { month: "long", timeZone: "UTC" }) : undefined })
        const saved = await farcasterFetch("/api/v4/mining?action=card", { method: "POST", headers: { "Content-Type": "image/png" }, body: png, signal: AbortSignal.timeout(20000) })
        const { card } = await saved.json()
        if (saved.ok && typeof card === "string") {
          text = `My casts have mined ${tokens(amount, 0)} $CAST so far, from ${reactions.toLocaleString("en-US")} likes and recasts on ${stats.casts} ${stats.casts === 1 ? "cast" : "casts"}.\n\nGood posts earn on MineCast. Come mine with me 👇`
          embed = `${window.location.origin}/api/v4/mining?action=embed&card=${card}&ref=${account}`
        }
      }
    } catch { /* the plain invite still goes out */ }
    setInviteNote("")
    const shared = await composeOnFarcaster(text, embed)
    if (shared.status === "posted") return setInviteNote("Shared")
    if (shared.status !== "unavailable") return
    try { await navigator.clipboard.writeText(link); setInviteNote("Invite link copied") } catch { setInviteNote(link) }
  }

  async function postCast(recover: boolean, cast?: string) {
    if (!identity || !account || actionBusy.current || locked) return
    actionBusy.current = true; setBusy(true); setSessionError("")
    try {
      let identifier = recover ? (cast ?? castLink).trim() : ""
      if (!identifier) {
        // The intake server is an optional helper; the contract itself enforces one session per wallet per UTC day.
        const gateResponse = await farcasterFetch("/api/v4/mining", { signal: AbortSignal.timeout(12000) }).catch(() => null)
        const gate = gateResponse?.ok ? await gateResponse.json() : null
        if (gate && (gate.protocol !== "open-v4-quorum-1" || gate.chainId !== config.chainId || gate.distributor?.toLowerCase() !== config.distributor.toLowerCase() || gate.fid !== identity.fid)) throw Error("Session server does not match this V4 deployment or identity.")
        if (gate && !gate.eligible) throw Error(gate.reason || "A new session is not available yet.")
        const posted = await composeOnFarcaster(castText)
        if (!posted.hash) throw Error("If your cast was posted, paste its link below to verify it. You do not need to publish again.")
        identifier = posted.hash
      }
      setCastLink(identifier); save(castKey, identifier)
      let castHash = /^0x[0-9a-f]{40}$/i.test(identifier) ? identifier.toLowerCase() : "", day = ""
      // An invite link is recorded once, at the invitee's own session; the contract ignores it after that.
      const inviter = invitedBy && network?.inviter === zeroAddress && invitedBy.toLowerCase() !== account.toLowerCase() ? invitedBy : undefined
      try { // Resolves cast links and refuses copied casts; with a cast hash the session can start without it.
        const response = await farcasterFetch("/api/v4/mining", { method: "POST", signal: AbortSignal.timeout(25000), headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chainId: config.chainId, distributor: config.distributor, walletAddress: account, inviter,
            ...(castHash ? { castHash } : { castUrl: identifier }) }) })
        const body = await response.json()
        if (response.status === 409) { save(castKey, null); setCastLink("") } // this cast can never open a session: let the miner post a new one
        if (response.status >= 400 && response.status < 500) { castHash = ""; throw Error(body.error || "Could not verify this cast.") }
        if (!response.ok) throw Error(body.error || "Cast verification is temporarily unavailable.")
        if (body.chainId !== config.chainId || body.distributor?.toLowerCase() !== config.distributor.toLowerCase() || body.session?.fid !== identity.fid) throw Error("Unexpected session response. Refresh to reconcile your session.")
        castHash = body.session.cast_hash; day = String(body.session.day)
      } catch (e) { if (!castHash) throw e }
      // Nodes verify and reward only the onchain session; Base sets its start time.
      // Rewards from earlier days ride along in the same transaction, so a daily miner pays gas once a day.
      const claimDays = network ? await claimableDays(client, config, network, account, true).catch(() => []) : []
      // shortcut: assumes the wallet pays its own gas (the Farcaster wallet does); drop this if a paymaster is added.
      if (await client.getBalance({ address: account }) === 0n) throw Error(`Your wallet has no ETH on ${chain.name} to pay the fee. Add a little, then tap Start session onchain.`)
      if (!await executeV4Action(client, config, account, { kind: "startMining", fid: BigInt(identity.fid), castHash: castHash as `0x${string}`, claimDays, inviter }, updateTransaction, remember)) return
      save(castKey, null); setCastLink(""); if (day) setDayInput(day); await refresh()
    } catch (e) { await refresh(); setSessionError(friendlyV4Error(e)) }
    finally { actionBusy.current = false; setBusy(false) }
  }

  return <div className="minecast-app v4-app"><div className="v4-shell">
    <Brand network={chain.name} />
    <div className="v4-toolbar"><button type="button" className="v4-wallet" onClick={() => void connect()} disabled={busy || Boolean(pending)}><Wallet size={17} />{account ? short(account) : "Connect Farcaster wallet"}</button>
      <div className="v4-actions"><button type="button" className="v4-icon-button" onClick={() => setGuide("top")} aria-label="Whitepaper"><BookOpen size={18} /></button>
        <button type="button" className="v4-icon-button" onClick={() => void refresh()} disabled={refreshing} aria-label="Refresh chain data"><RefreshCw size={18} className={refreshing ? "animate-spin" : ""} /></button></div></div>
    {identity && !identity.added && !addHidden && <div className="v4-message"><span>Add MineCast to your Farcaster apps so mining is one tap away.</span>
      <Button onClick={() => void addMiniApp().finally(() => setAddHidden(true))}>Add MineCast</Button><button type="button" onClick={() => setAddHidden(true)}>Not now</button></div>}
    {error && <div role="alert" className="v4-message error">{error}<button onClick={() => void refresh()}>Retry</button></div>}
    {!network && !error && <p role="status" className="v4-muted">Reading V4 contracts…</p>}
    {tx.message && <div role="status" aria-live="polite" className={`v4-message ${tx.status === "error" ? "error" : ""}`}>
      {tx.status === "confirmed" ? <Check size={17} /> : busy && <Loader2 size={17} className="animate-spin" />}<span>{tx.message}</span>
      {tx.hash && <a href={`${explorer}/tx/${tx.hash}`} target="_blank" rel="noreferrer">View transaction <ExternalLink size={13} /></a>}
      {pending && <button disabled={busy} onClick={() => void checkPending()}>Check confirmation</button>}
    </div>}
    {guide ? <V4Guide section={guide} onClose={() => setGuide(null)} /> : network && <main>
      {tab === "mine" && <>
        <Card title="Mining session" help={() => setGuide("mining")}><div className="v4-row"><span className="v4-muted">{identity ? `@${identity.username}` : "Open in Farcaster to cast"}</span><span className="mc-era">Day {String(dayData?.day ?? network.day)}</span></div>
          {timestamp < network.launch ? <div className="v4-countdown"><FarcasterIcon /><strong>{countdown(network.launch, timestamp)}</strong><span>Until launch</span></div>
            : <div className="v4-countdown"><FarcasterIcon />{!session && dayData?.day === network.day
              ? <><strong>Not mining</strong><span>Cast below to mine today · closes in {countdown(network.launch + (network.day + 1n) * DAY, timestamp)}</span></>
              : <><strong>{deadline ? countdown(deadline, timestamp) : phase === "claimed" ? "Claimed" : "—"}</strong><span>{phase ? labels[phase] : "Choose a mining day"}</span></>}</div>}
          {session && account && session.wallet_address.toLowerCase() !== account.toLowerCase() && <p className="v4-muted">This session pays {short(session.wallet_address)}. Connect that wallet to claim its reward.</p>}
          {phase === "claimable" && dayData && <><div className="v4-reward">{tokens(dayData.amount)} <small>CAST</small></div><Button disabled={locked} onClick={() => void transact({ kind: "claim", day: dayData.day })}><ArrowDownToLine size={18} />Claim reward</Button><p className="v4-muted">Claim by {date(dayData.claimEnd)}</p></>}
          {phase === "unconfirmed" && session && <><p className="v4-muted">Your cast is recorded, but nodes only count a session opened onchain. Open it within 30 minutes of posting.</p><Button disabled={locked || busy} onClick={() => void postCast(true, session.cast_hash)}>Start session onchain</Button></>}
          {phase === "claimed" && dayData && <p className="v4-success">{tokens(dayData.amount)} CAST claimed onchain.</p>}
          {phase === "activate" && dayData && (dayData.amount > 0n // the first claim opens the day's claim window
            ? <><div className="v4-reward">{tokens(dayData.amount)} <small>CAST</small></div><Button disabled={locked} onClick={() => void transact({ kind: "claim", day: dayData.day })}><ArrowDownToLine size={18} />Claim reward</Button></>
            : <p className="v4-muted">No allocation for this wallet.</p>)}
          {phase === "publishing" && dayData && <p className="v4-muted">{String(dayData.published)} / {String(dayData.leafCount)} allocations published.</p>}
          {dayData && !dayData.certifiedAt && session && ["mining", "waiting"].includes(phase ?? "") && <div className="v4-estimate" aria-live="polite">
            <span className="v4-muted">{network.totalBond < 10n ** 24n ? "Trial day, no reward" : "Likes and recasts from accounts 30+ days old count until 00:00 UTC"}</span>
          </div>}
          <dl className="v4-stats"><Stat label={`Pool · day ${String(dayData?.day ?? network.day)}`}>{tokens(dayData?.pool ?? network.pool, 0)}</Stat><Stat label="Your daily cap">{tokens((dayData?.pool ?? network.pool) * BigInt(5 + network.boostLevel) / 500n, 0)}</Stat></dl>
          {account && <><dl className="v4-stats"><Stat label="Ready to claim">{tokens(claimTotal)} CAST</Stat><Stat label="From days">{ready.length ? ready.map(r => String(r.day)).join(", ") : "—"}</Stat></dl>
            {ready.length > 0 && <Button disabled={locked} onClick={() => void transact(ready.length === 1 ? { kind: "claim", day: ready[0].day } : { kind: "claimMany", days: ready.map(r => r.day) })}>
              <ArrowDownToLine size={18} />Claim {tokens(claimTotal)} CAST</Button>}</>}
          <div className="v4-live" data-testid="live-mining-stats"><dl className="v4-stats"><Stat label="Active miners">{live.data ? live.data.activeMiners.toLocaleString("en-US") : "—"}</Stat><Stat label="Miners in this cohort">{live.data ? live.data.cohortMiners.toLocaleString("en-US") : "—"}</Stat></dl>
            <p className="v4-muted">{live.data ? `${statsFresh ? "Updated" : "Last known"} ${new Date(live.data.observedAt).toLocaleTimeString()}` : live.unavailable ? "Live counts unavailable" : "Loading live counts…"}</p>
          </div>
          <details><summary>My mining days</summary><label>Day number<input aria-label="Mining day" inputMode="numeric" value={dayInput} placeholder={String(dayData?.day ?? network.day)} onChange={e => setDayInput(e.target.value)} /></label>
            <div className="v4-chips">{sessions.slice(0, 12).map(s => <button key={s.id} type="button" onClick={() => setDayInput(String(s.day))}>Day {s.day}</button>)}</div></details>
        </Card>
        <Card title="Cast to mine" help={() => setGuide("claims")}>{castToday
          // One cast per UTC day: once today's is in, say so instead of offering a form that can only refuse.
          ? <p className="v4-success">{castToday.day === Number(dayData?.day) && phase === "unconfirmed" ? "Today's cast is recorded. Open the session onchain in Mining session above." : `Today's cast is in (${new Date(castToday.started_at).toLocaleTimeString()}). The next one opens at 00:00 UTC.`}</p>
          : <>{sessionMessage && sessionMessage !== "Ready to cast." && <p className="v4-muted">{sessionMessage}</p>}
          {sessionError && <p role="alert" className="v4-error">{sessionError}</p>}
          <label className="sr-only" htmlFor="v4-cast">Suggested cast</label><textarea id="v4-cast" value={castText} maxLength={1024} onChange={e => setCastText(e.target.value)} rows={3} placeholder="Write today's cast in your own words" />
          {network.moved && <p className="v4-muted">Stake governance moved mining to a new contract ({network.currentDistributor}). This app version still settles earlier days; update the app to keep mining.</p>}
          <Button disabled={locked || !identity || !eligible || !!castLink || network.moved || !/[\p{L}\p{N}]/u.test(castText)} onClick={() => void postCast(false)}><Send size={17} />Post cast & start today's session</Button>
          {postBlocker && <p className="v4-muted">{postBlocker}</p>}
          <details open={!!castLink}><summary>Already posted? Verify your cast</summary><label>Cast link or hash<input value={castLink} onChange={e => { setCastLink(e.target.value); save(castKey, e.target.value) }} placeholder="https://farcaster.xyz/…" /></label>
            <Button disabled={locked || !identity || !castLink.trim() || network.moved} secondary onClick={() => void postCast(true)}>Verify this cast</Button></details></>}
        </Card>
        <Card title="Invite friends" help={() => setGuide("invites")}><dl className="v4-stats"><Stat label="Counted invites">{network.invites} of 10</Stat><Stat label="Invite boost">×{(1 + network.invites * 0.1).toFixed(1)}</Stat></dl>
          {invitees.length > 0 && <ul className="v4-list">{invitees.map(i => <li key={i.wallet}><span>{i.username ? `@${i.username}` : `FID ${i.fid}`}</span>
            <span className="v4-muted">{i.counted ? "Counted" : "Not counted yet"}</span></li>)}</ul>}
          {network.inviter !== zeroAddress && <p className="v4-muted">Invited by {short(network.inviter)}</p>}
          <Button secondary disabled={!account || inviteNote === "Drawing your card…"} onClick={() => void shareResults()}><Send size={17} />{inviteNote || "Share my mining"}</Button>
        </Card>
        <Card title="Burn boost" help={() => setGuide("boost")}><dl className="v4-stats"><Stat label="Level">{network.boostLevel} of 9</Stat><Stat label="Weight and cap">×{(1 + network.boostLevel * 0.2).toFixed(1)}</Stat></dl>
          {network.boostLevel < 9 && <>{network.boostLevel >= network.boostUnlocked && <p className="v4-muted">Level {network.boostLevel + 1} unlocks at {(network.boostLevel + 1) * 10}% of mining released</p>}
            <Button secondary disabled={locked || !account || network.boostLevel >= network.boostUnlocked || network.balance < 10n ** 24n} onClick={() => void transact({ kind: "buyBoost" })}>Burn 1,000,000 for level {network.boostLevel + 1}</Button></>}
        </Card>
        <Card title="Top miners this month">{!top ? <p className="v4-muted">Loading…</p> : top.top.length === 0 ? <p className="v4-muted">No rewards published this month yet.</p> : <>
          <ol className="v4-list">{top.top.map((m, i) => <li key={m.fid} aria-current={m.fid === identity?.fid ? "true" : undefined}>
            <span>{i + 1}. {m.username ? `@${m.username}` : `FID ${m.fid}`} <small className="v4-muted">{m.days} {m.days === 1 ? "day" : "days"}</small></span><span>{tokens(BigInt(m.amount), 0)}</span></li>)}</ol>
          <p className="v4-muted">{top.miners} {top.miners === 1 ? "miner has" : "miners have"} earned CAST in {new Date(Date.UTC(Math.floor(top.month / 100), top.month % 100 - 1)).toLocaleString("en", { month: "long", timeZone: "UTC" })}, claimed or not.</p></>}
        </Card>
      </>}
      {tab === "network" && <>
        <Card title="Validators" help={() => setGuide("network")}><dl className="v4-stats"><Stat label="Active validator bond">{tokens(network.totalBond, 0)}</Stat><Stat label="Minimum network bond">1,000,000</Stat><Stat label="Certificate threshold">More than ⅔</Stat><Stat label="Current day">{String(network.day)}</Stat></dl>

          {nodes && nodes.length > 0 && <ul className="v4-list">{nodes.map(n => <li key={n.key}>
            <span>{short(n.key)}<br /><small className="v4-muted">Operator {short(n.operator)}{n.operator.toLowerCase() === account?.toLowerCase() ? " (you)" : ""}</small></span>
            <span>{tokens(n.bond, 0)}<br /><small className="v4-muted">{n.status}{n.counted > 0n && network.totalBond > 0n ? ` · ${(Number(n.counted * 1000n / network.totalBond) / 10).toFixed(1)}%` : ""}</small></span></li>)}</ul>}
        </Card>
        {node && <Card title="Your node"><dl className="v4-stats"><Stat label="Bond">{tokens(node.weight + node.pending, 0)}</Stat>
          <Stat label="Waiting to count">{tokens(node.pending, 0)}</Stat></dl>
          {node.withdrawAt > 0n ? (BigInt(timestamp) >= node.withdrawAt
            ? <Button disabled={locked} onClick={() => void transact({ kind: "withdrawNode", key: node.key })}>Withdraw {tokens(node.weight + node.pending, 0)} CAST</Button>
            : <p className="v4-muted">Stopped. The bond can be withdrawn from {new Date(Number(node.withdrawAt) * 1000).toLocaleString()}.</p>)
          : <>{!node.activated && <p className="v4-muted">Starts counting after {new Date(Number(node.startsAt) * 1000).toLocaleString()}, from the next 00:00 UTC.</p>}
            {node.pending > 0n && <p className="v4-muted">{BigInt(timestamp) < node.readyAt ? `The addition counts after ${new Date(Number(node.readyAt) * 1000).toLocaleString()}, from the next 00:00 UTC.` : "Ready: your node worker counts the addition within 10 minutes, from the next 00:00 UTC."}</p>}
            {node.activated && <><label>Add CAST to your node<input inputMode="decimal" placeholder="0.00" value={bondAmount} onChange={e => setBondAmount(e.target.value.replace(",", "."))} /></label>
              <p className="v4-muted">In your wallet: {tokens(network.balance)} CAST. An addition waits 3 days like a new node; each addition restarts that wait.</p>
              <Button disabled={locked || !bondAmount} onClick={() => void bondAction(node.key)}>Add to node bond</Button></>}
            {!confirmStop ? <Button secondary disabled={locked} onClick={() => setConfirmStop(true)}>Stop this node</Button>
              : <><p className="v4-error">The node stops counting from the next 00:00 UTC. The whole bond stays locked for 30 more days, then you withdraw it.{node.weight >= network.totalBond && node.activated ? " This is the only active node: mining stops for everyone until another node is active." : ""}</p>
                <div className="v4-actions"><Button secondary onClick={() => setConfirmStop(false)}>Keep running</Button>
                  <Button disabled={locked} onClick={() => { setConfirmStop(false); void transact({ kind: "exitNode", key: node.key }) }}>Stop node</Button></div></>}</>}
        </Card>}
        {!node && account && <Card title="Run a node" help={() => setGuide("network")}>
          <label>Node signing address<input placeholder="0x…" value={nodeKey} onChange={e => setNodeKey(e.target.value)} /></label>
          <label>Bond<input inputMode="decimal" placeholder="1000000" value={bondAmount} onChange={e => setBondAmount(e.target.value.replace(",", "."))} /></label>
          <p className="v4-muted">In your wallet: {tokens(network.balance)} CAST. The minimum is 1,000,000. The node starts counting 3 days after you register, from the next 00:00 UTC; its software activates itself. Set up the node server first (see the guide).</p>
          <Button disabled={locked || !nodeKey || !bondAmount} onClick={() => void registerAction()}>Register node</Button>
        </Card>}
        <Card title="Rewards" help={() => setGuide("rewards")}><dl className="v4-stats"><Stat label="Followers">×1 to ×10</Stat><Stat label="Likes and recasts">×0 to ×10</Stat><Stat label="Node">×3</Stat><Stat label="Invites">Up to ×2</Stat><Stat label="Burn boost">Up to ×200 total</Stat><Stat label="Wallet cap">1% of the pool</Stat><Stat label="Unshared pool">95% DAO, 5% stakers</Stat></dl></Card>
      </>}
      {tab === "token" && <>
        <Card title="TOKENCAST ($CAST)" help={() => setGuide("token")}><div className="v4-reward">{account ? tokens(network.balance) : "—"} <small>in your wallet</small></div>
          <dl className="v4-stats"><Stat label="Total supply">{tokens(network.totalSupply, 0)}</Stat><Stat label="Lifetime minted">{tokens(network.cumulativeMinted, 0)}</Stat><Stat label="Lifetime maximum">21,000,000,000</Stat><Stat label="Dev premine">21,000,000</Stat></dl>
          <a href={`${explorer}/token/${config.token}${account ? `?a=${account}` : ""}`} target="_blank" rel="noreferrer">View token on explorer <ExternalLink size={14} /></a></Card>
        {pool?.pool && <Card title="Swap">
          <div className="v4-actions"><Button secondary={!swapBuy} onClick={() => setSwapBuy(true)}>Buy CAST</Button><Button secondary={swapBuy} onClick={() => setSwapBuy(false)}>Sell CAST</Button></div>
          <label>{swapBuy ? "ETH to spend" : "CAST to sell"}<input inputMode="decimal" placeholder="0.00" value={swapIn} onChange={e => setSwapIn(e.target.value.replace(",", "."))} /></label>
          {swapQuote !== null && <p className="v4-muted">You get about {tokens(swapQuote, swapBuy ? 0 : 6)} {swapBuy ? "CAST" : "ETH"}, at least {tokens(withSlippage(swapQuote), swapBuy ? 0 : 6)}.
            {swapImpact !== null && swapImpact >= 2 ? ` Price impact ${swapImpact.toFixed(1)}%: the pool is small, so this trade moves the price.` : ""}</p>}
          {!swapBuy && <p className="v4-muted">In your wallet: {tokens(network.balance)} CAST.</p>}
          <Button disabled={locked || swapQuote === null} onClick={() => void swapAction(pool)}>{swapBuy ? "Buy CAST" : "Sell CAST"}</Button>
          <p className="v4-muted">Trades go through the CAST/ETH pool on Uniswap v3 and pay its 1% fee. A trade fails rather than fill more than 1% below the quote.</p></Card>}
        {/* Anyone may add liquidity once the pool exists; only the dev wallet sees the form that opens it and sets the first price. */}
        {pool && (pool.pool || account?.toLowerCase() === pool.devWallet.toLowerCase()) && <Card title="Liquidity (Uniswap v3)">{pool.pool ? <>
          <dl className="v4-stats"><Stat label="Pool CAST">{tokens(pool.poolToken, 0)}</Stat><Stat label="Pool ETH">{tokens(pool.poolEth, 4)}</Stat>
            <Stat label="ETH per 1M CAST">{tokens(quoteEth(10n ** 24n, pool), 6)}</Stat>
            <Stat label="Your share">{pool.liquidity > 0n ? (Number(pool.mine.reduce((sum, m) => m.tickLower <= pool.tick && pool.tick < m.tickUpper ? sum + m.liquidity : sum, 0n) * 100000n / pool.liquidity) / 1000).toFixed(3) : "0"}%</Stat></dl>
          {pool.mine.length > 0 && <ul className="v4-list">{pool.mine.map(m => <li key={String(m.id)}>
            <span>#{String(m.id)}{m.tickLower !== TICK_LOWER ? " (CAST-only range)" : ""}<br /><small className="v4-muted">{tokens(m.token, 0)} CAST + {tokens(m.eth, 5)} ETH</small></span>
            <Button secondary disabled={locked} onClick={() => { const held = amountsOf(m.liquidity, pool, m); void transact({ kind: "removeLiquidity", positions: pool.positions, castFirst: pool.castFirst,
              to: account!, id: m.id, liquidity: m.liquidity, minToken: withSlippage(held.token), minEth: withSlippage(held.eth) }) }}>Withdraw</Button></li>)}</ul>}
          <label>CAST to add<input inputMode="decimal" placeholder="0.00" value={lpToken} onChange={e => setLpToken(e.target.value.replace(",", "."))} /></label>
          <p className="v4-muted">{AMOUNT.test(lpToken.trim()) ? `Needs ${tokens(quoteEth(parseUnits(lpToken.trim(), 18), pool), 6)} ETH at the current price. ` : ""}In your wallet: {tokens(network.balance)} CAST.</p>
          <Button disabled={locked || !account || !lpToken} onClick={() => void liquidityAction(pool)}>Add liquidity</Button>
          <p className="v4-muted">Each deposit is a full-range position you own (an NFT in your wallet); withdraw it any time with its earned fees. Swaps pay a 1% fee into the pool. If the price moves, you get back a different mix of CAST and ETH.</p>
          {account?.toLowerCase() === pool.devWallet.toLowerCase() && <details><summary>Add CAST only</summary>
            <label>CAST to add<input inputMode="decimal" placeholder="0.00" value={lpOnly} onChange={e => setLpOnly(e.target.value.replace(",", "."))} /></label>
            <Button secondary disabled={locked || !AMOUNT.test(lpOnly.trim())} onClick={() => void transact({ kind: "addCastOnly", positions: pool.positions, weth: pool.weth, castFirst: pool.castFirst,
              to: account!, amountToken: parseUnits(lpOnly.trim(), 18), ...castOnlyRange(pool.tick, pool.castFirst) }).then(done => { if (done) setLpOnly("") })}>Add CAST only</Button>
            <p className="v4-muted">Places CAST alone from just above today's price up to about 100 times it. Buyers take it as the price rises and the ETH they pay stays in the position, so it needs no ETH from you. Withdraw it any time from the list above.</p></details>}
        </> : <>
          {/* Uniswap pools are permissionless, so gating this button would protect nothing; the first deposit sets the price. */}
          <p className="v4-muted">The CAST/ETH pool is not open yet. The first deposit opens it and sets the starting price.</p>
          <label>CAST<input inputMode="decimal" placeholder="0.00" value={lpToken} onChange={e => setLpToken(e.target.value.replace(",", "."))} /></label>
          <label>ETH<input inputMode="decimal" placeholder="0.00" value={lpEth} onChange={e => setLpEth(e.target.value.replace(",", "."))} /></label>
          {AMOUNT.test(lpToken.trim()) && AMOUNT.test(lpEth.trim()) && parseUnits(lpToken.trim(), 18) > 0n &&
            <p className="v4-muted">Starting price: {tokens(parseUnits(lpEth.trim(), 18) * 10n ** 24n / parseUnits(lpToken.trim(), 18), 6)} ETH per 1M CAST.</p>}
          <Button disabled={locked || !account || !lpToken || !lpEth} onClick={() => void liquidityAction(pool)}>Open the pool</Button>
        </>}
        </Card>}
        <Card title="V4 contracts"><div className="v4-addresses">{(["token", "distributor", "staking", "dao", "registry"] as const).map(key => <a key={key} href={`${explorer}/address/${config[key]}`} target="_blank" rel="noreferrer"><span>{key}</span><code>{short(config[key])}</code><ExternalLink size={14} /></a>)}</div><p className="v4-muted">{chain.name}, block {String(network.blockNumber)}</p></Card>
      </>}
      {tab === "dao" && <>
        <Card title="Stake" help={() => setGuide("staking")}><dl className="v4-stats"><Stat label="Total staked">{tokens(network.totalStaked)}</Stat><Stat label="Your stake">{tokens(stake?.balance ?? 0n)}</Stat><Stat label="Your voting power">{tokens(stake?.votingPower ?? 0n)}</Stat><Stat label="Staking reward pool">{tokens(network.rewardLiability)}</Stat></dl>
          <label>Amount (CAST)<input inputMode="decimal" placeholder="0.00" value={stakeAmount} onChange={e => setStakeAmount(e.target.value.replace(",", "."))} /></label>
          {account && <p className="v4-muted">In your wallet: {tokens(network.balance)} CAST{network.balance > 0n && <button type="button" className="v4-max" disabled={locked} onClick={() => void transact({ kind: "stake", amount: network.balance })}>Stake all</button>}</p>}
          <div className="v4-actions"><Button disabled={locked || !stakeAmount} onClick={() => void amountAction("stake")}>Stake</Button><Button disabled={locked || !stakeAmount || !stake || timestamp < stake.lockedUntil} secondary onClick={() => void amountAction("withdraw")}>Withdraw</Button></div>
          <p className="v4-muted">Each top-up locks your whole stake for 30 days. Staked tokens vote once they are 30 days old.</p>
          {stake && stake.balance > 0n && <p className="v4-muted">{timestamp < stake.lockedUntil ? `Locked until ${date(stake.lockedUntil)}` : "Your stake is unlocked."}</p>}
          <details><summary>Staking rewards</summary><label>Reward epoch<input inputMode="numeric" value={epochInput} placeholder={String(stake?.epoch ?? 0)} onChange={e => setEpochInput(e.target.value)} /></label>
            <p>Available: {tokens(stake?.claimable ?? 0n)} CAST</p><Button disabled={locked || !stake || stake.claimable === 0n} onClick={() => stake && void transact({ kind: "claimStake", epoch: stake.epoch })}>Claim staking reward</Button>
            {stake && <Button secondary disabled={locked || timestamp < network.launch + (stake.nextEpoch + 1n) * 30n * DAY} onClick={() => void transact({ kind: "finalizeEpoch", epoch: stake.nextEpoch })}>Prepare epoch {String(stake.nextEpoch)} rewards</Button>}
            {stake?.canSweep && <Button secondary disabled={locked} onClick={() => void transact({ kind: "sweepEpoch", epoch: stake.epoch })}>Roll expired rewards forward</Button>}
            <Button secondary disabled={locked} onClick={() => void transact({ kind: "revokeApproval" })}>Remove staking approval</Button></details>
        </Card>
        <Card title="Monthly vote" help={() => setGuide("votes")}>
          <div className="v4-chips">{[monthAt(timestamp), previousMonth(monthAt(timestamp)), previousMonth(previousMonth(monthAt(timestamp)))].map(m => <button key={String(m)} type="button" aria-pressed={(dao?.month ?? monthAt(timestamp)) === m} onClick={() => setMonthInput(String(m))}>{String(m).slice(4)}/{String(m).slice(0, 4)}</button>)}</div>
          {dao && <><div className="v4-row"><h3>{dao.airdrop ? "Miner airdrop" : "Treasury burn"}</h3><span className="mc-era">{dao.settled ? "Settled" : dao.voteEnd === 0n ? "Not opened" : timestamp < dao.voteEnd ? "Voting open" : "Voting closed"}</span></div>
            <dl className="v4-stats"><Stat label="Yes">{tokens(dao.yes, 0)}</Stat><Stat label="No">{tokens(dao.no, 0)}</Stat><Stat label="Your snapshot power">{tokens(dao.power, 0)}</Stat><Stat label="Round budget">{tokens(dao.budget, 0)}</Stat></dl>
            <div className="v4-actions"><Button disabled={locked || dao.voted || dao.power === 0n || timestamp >= dao.voteEnd} onClick={() => void transact({ kind: "vote", month: dao.month, yes: true })}>{dao.voted ? "Vote recorded" : "Yes"}</Button><Button secondary disabled={locked || dao.voted || dao.power === 0n || timestamp >= dao.voteEnd} onClick={() => void transact({ kind: "vote", month: dao.month, yes: false })}>No</Button></div>
            {dao.voteEnd > 0n && <p className="v4-muted">Voting ends {date(dao.voteEnd)}</p>}
            {dao.claimable > 0n && <Button disabled={locked} onClick={() => void transact({ kind: "claimAirdrop", month: dao.month })}>Claim {tokens(dao.claimable)} airdrop</Button>}
            {dao.airdrop && dao.voteEnd > 0n && dao.mined > 0n && !dao.eligible && <p className="v4-muted">Not eligible: less than {tokens(dao.mined / 3n)} was staked when this round opened.</p>}
            {dao.canSettle && <Button secondary disabled={locked} onClick={() => void transact({ kind: "settleVote", month: dao.month })}>Execute vote result</Button>}
            {dao.canOpen && <Button secondary disabled={locked} onClick={() => void transact({ kind: "openVote" })}>Open this month's vote</Button>}
            {dao.claimEnd > 0n && <p className="v4-muted">Airdrop claims end {date(dao.claimEnd)}</p>}
            {dao.claimEnd > 0n && timestamp >= dao.claimEnd && dao.remaining > 0n && <Button secondary disabled={locked} onClick={() => void transact({ kind: "releaseAirdrop", month: dao.month })}>Release expired airdrop reserve</Button>}
          </>}
        </Card>
        {config.governor && <Card title="Treasury" help={() => setGuide("treasury")}>
          {gov ? <><dl className="v4-stats"><Stat label="Balance">{tokens(gov.treasury.balance, 0)}</Stat><Stat label="Reserved for monthly votes">{tokens(gov.treasury.reserved, 0)}</Stat>
</dl>
            <p className="v4-muted">Only the monthly airdrop and burn votes move these tokens. No proposal can spend them.</p></>
            : <p className="v4-muted">{govError || "Reading the treasury…"}</p>}
        </Card>}
        {gov && <Card title="Proposals">
          {gov.proposals.length === 0 && <p className="v4-muted">No proposals yet.</p>}
          {gov.proposals.map(p => {
            const open = p.state === "Active"
            const when = p.state === "Pending" ? `Voting starts ${date(p.snapshot)}` : open ? `Voting ends ${date(p.deadline)}`
              : p.state === "Queued" ? `Executable from ${date(p.eta)}` : ""
            return <div key={String(p.id)} className="v4-proposal">
              <div className="v4-row"><h3>{p.description.split("\n")[0].slice(0, 120)}</h3><span className="mc-era">{p.state}</span></div>
              <ul className="v4-muted">{p.actions.map((a, i) => <li key={i}>{`Contract call ${a.label} on ${short(a.target)}`}</li>)}</ul>
              <dl className="v4-stats"><Stat label="For">{tokens(p.forVotes, 0)}</Stat><Stat label="Against">{tokens(p.againstVotes, 0)}</Stat>
                <Stat label="Quorum (for + abstain)">{p.state === "Pending" ? "—" : tokens(p.quorum, 0)}</Stat><Stat label="To pass">Two thirds</Stat></dl>
              {when && <p className="v4-muted">{when}</p>}
              {open && p.voted && <p className="v4-success">Your vote is recorded.</p>}
              {open && !p.voted && <div className="v4-actions">{([1, 0, 2] as const).map(support => <Button key={support} secondary={support !== 1} disabled={locked || p.power === 0n}
                onClick={() => void transact({ kind: "castVote", proposalId: p.id, support })}>{["Against", "For", "Abstain"][support]}</Button>)}</div>}
              {open && !p.voted && account && p.power === 0n && <p className="v4-muted">You had no voting power when this vote started.</p>}
              {open && p.power > 0n && <p className="v4-muted">Your voting power: {tokens(p.power, 0)}</p>}
              {p.state === "Succeeded" && <Button disabled={locked} onClick={() => void transact({ kind: "queueProposal", ...calls(p) })}>Queue for execution</Button>}
              {p.state === "Queued" && <Button disabled={locked || timestamp < p.eta} onClick={() => void transact({ kind: "executeProposal", ...calls(p) })}>Execute</Button>}
              <details><summary>Full proposal</summary><p className="v4-pre">{p.description}</p><p className="v4-muted">Proposed by {short(p.proposer)}</p></details>
            </div>
          })}
        </Card>}
      </>}
    </main>}
    <footer className="v4-muted v4-footer">Contact: <a href="mailto:contact@minecastfc.xyz">contact@minecastfc.xyz</a></footer>
    <nav className="v4-nav" aria-label="Main navigation">{[["mine", "Mine", FarcasterIcon], ["network", "Network", Radio], ["token", "Token", Layers], ["dao", "DAO", Vote]].map(([key, label, Icon]) => {
      const Glyph = Icon as typeof FarcasterIcon
      return <button key={String(key)} type="button" aria-current={!guide && tab === key ? "page" : undefined} onClick={() => { setTab(String(key)); setGuide(null); window.scrollTo(0, 0) }}><Glyph /><span>{String(label)}</span></button>
    })}</nav>
  </div></div>
}
