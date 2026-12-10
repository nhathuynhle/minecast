import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import ReactDOM from "react-dom/client";
import { ChevronLeft, ChevronRight, ExternalLink, Loader2 } from "lucide-react";
import "./index.css";

type Cast = { fid: number; username: string | null; wallet_address: string; cast_hash: string; started_at: string; follower_count: number | null; estimated_weight: number | string | null; inviter_wallet: string | null };
type Inviter = { wallet: string; invites: number; lastDay: number };
type Invitee = { fid: number; username: string | null; wallet: string; counted: boolean };

const WALLET = /^0x[0-9a-fA-F]{40}$/;
const link = "text-[#c4b5fd] hover:underline";

async function get<T>(query: string): Promise<T> {
  const response = await fetch(`/api/v4/mining?${query}`);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "MineCast data is unavailable. Try again in a moment.");
  return body as T;
}
const compact = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const time = (value: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).format(new Date(value)) + " UTC";
const name = (row: { fid: number; username: string | null }) => row.username ? `@${row.username}` : `fid ${row.fid}`;
const profile = (row: { fid: number; username: string | null }) => row.username ? `https://farcaster.xyz/${row.username}` : `https://farcaster.xyz/~/profiles/${row.fid}`;
const castUrl = (row: Cast) => row.username ? `https://farcaster.xyz/${row.username}/${row.cast_hash.slice(0, 10)}` : `https://farcaster.xyz/~/conversations/${row.cast_hash}`;

function App() {
  const initial = new URLSearchParams(location.search).get("inviter") ?? "";
  const [tab, setTab] = useState<"casts" | "invites">(WALLET.test(initial) ? "invites" : "casts");
  const [inviter, setInviter] = useState(WALLET.test(initial) ? initial.toLowerCase() : "");
  function showInviter(wallet: string) {
    setInviter(wallet.toLowerCase()); setTab("invites");
    history.replaceState(null, "", `?inviter=${wallet.toLowerCase()}`);
  }
  return <main className="min-h-dvh bg-[#0b0f17] text-[#f3f4f6]"><div className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-10">
    <header><a href="/" className={`text-sm font-semibold ${link}`}>MineCast</a><h1 className="mt-1 text-2xl font-bold">Casts and invites</h1><p className="mt-1 text-sm text-gray-400">Every mining cast and invite MineCast has recorded.</p></header>
    <nav className="mt-6 flex gap-2">{(["casts", "invites"] as const).map((id) => <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)} className={`rounded-xl px-4 py-2 text-sm font-semibold capitalize ${tab === id ? "bg-[#8a63d2] text-white" : "border border-gray-700 text-gray-400 hover:text-white"}`}>{id}</button>)}</nav>
    <div hidden={tab !== "casts"}><Casts onInviter={showInviter} /></div>
    <div hidden={tab !== "invites"}><Invites selected={inviter} onSelect={showInviter} /></div>
  </div></main>;
}

function Casts({ onInviter }: { onInviter: (wallet: string) => void }) {
  const [day, setDay] = useState<number | null>(null);
  const [latest, setLatest] = useState<number | null>(null);
  const [entries, setEntries] = useState<Cast[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

  async function load(target: number | null, offset = 0) {
    setBusy(true); setError("");
    try {
      const body = await get<{ day: number | null; entries: Cast[]; nextOffset: number | null }>(`action=casts&offset=${offset}${target === null ? "" : `&day=${target}`}`);
      setDay(body.day);
      if (target === null) setLatest(body.day);
      setEntries((prior) => offset ? [...prior, ...body.entries] : body.entries);
      setNext(body.nextOffset);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  useEffect(() => { void load(null); }, []);

  const step = "grid size-9 place-items-center rounded-xl border border-gray-700 disabled:opacity-40";
  return <section className="mt-6">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        <button aria-label="Previous day" disabled={busy || !day} onClick={() => void load(day! - 1)} className={step}><ChevronLeft className="size-4" /></button>
        <p className="min-w-24 text-center font-semibold tabular-nums">{day === null ? "No day yet" : `Day ${day}`}</p>
        <button aria-label="Next day" disabled={busy || day === null || latest === null || day >= latest} onClick={() => void load(day! + 1)} className={step}><ChevronRight className="size-4" /></button>
      </div>
      <p className="text-sm text-gray-400 tabular-nums">{entries.length.toLocaleString()}{next !== null ? "+" : ""} casts</p>
    </div>
    {error ? <p className="mt-4 rounded-xl bg-red-500/10 px-3 py-3 text-sm text-red-200" role="alert">{error}</p> : null}
    {!busy && !error && !entries.length ? <p className="mt-4 rounded-2xl border border-gray-800 bg-[#141b26] p-5 text-sm text-gray-400">No mining casts recorded {day === null ? "yet" : "for this day"}.</p> : null}
    {entries.length ? <Table headers={["Miner", "Followers", "Weight", "Invited by", "Started", "Cast"]}>{entries.map((row) => <tr key={row.cast_hash}>
      <td><a href={profile(row)} target="_blank" rel="noreferrer" className={link}>{name(row)}</a></td>
      <td className="tabular-nums">{row.follower_count === null ? "—" : row.follower_count.toLocaleString()}</td>
      <td className="tabular-nums">{row.estimated_weight === null ? "—" : `${Number(row.estimated_weight).toLocaleString("en-US", { maximumFractionDigits: 2 })}×`}</td>
      <td>{row.inviter_wallet ? <button onClick={() => onInviter(row.inviter_wallet!)} className={`font-mono text-xs ${link}`}>{compact(row.inviter_wallet)}</button> : <span className="text-gray-600">—</span>}</td>
      <td className="whitespace-nowrap">{time(row.started_at)}</td>
      <td><a href={castUrl(row)} target="_blank" rel="noreferrer" className={`inline-flex items-center gap-1 ${link}`}>Open<ExternalLink className="size-3.5" /></a></td>
    </tr>)}</Table> : null}
    {busy ? <Loader2 aria-label="Loading" className="mx-auto mt-6 size-5 animate-spin text-gray-500" /> : null}
    {next !== null && !busy ? <button onClick={() => void load(day, next)} className="mx-auto mt-4 block rounded-xl border border-gray-700 px-4 py-2 text-sm font-semibold">Load more</button> : null}
  </section>;
}

function Invites({ selected, onSelect }: { selected: string; onSelect: (wallet: string) => void }) {
  const [inviters, setInviters] = useState<Inviter[] | null>(null);
  const [invitees, setInvitees] = useState<Invitee[] | null>(null);
  const [query, setQuery] = useState(selected);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { get<{ inviters: Inviter[] }>("action=inviters").then((body) => setInviters(body.inviters), (cause) => setError(cause.message)); }, []);
  useEffect(() => {
    setQuery(selected); setInvitees(null);
    if (!WALLET.test(selected)) return;
    let current = true;
    setBusy(true); setError("");
    get<{ invitees: Invitee[] }>(`action=invites&inviter=${selected}`)
      .then((body) => { if (current) setInvitees(body.invitees); }, (cause) => { if (current) setError(cause.message); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [selected]);
  function lookUp(event: FormEvent) {
    event.preventDefault();
    if (WALLET.test(query.trim())) onSelect(query.trim()); else setError("Enter a full wallet address, starting with 0x.");
  }

  return <section className="mt-6 space-y-5">
    <form onSubmit={lookUp} className="flex gap-2"><input aria-label="Inviter wallet" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Inviter wallet 0x…" className="min-w-0 flex-1 rounded-xl border border-gray-700 bg-[#0b0f17] px-3 py-2 font-mono text-sm" /><button className="rounded-xl bg-[#8a63d2] px-4 py-2 text-sm font-semibold">Look up</button></form>
    {error ? <p className="rounded-xl bg-red-500/10 px-3 py-3 text-sm text-red-200" role="alert">{error}</p> : null}
    {busy ? <Loader2 aria-label="Loading" className="mx-auto size-5 animate-spin text-gray-500" /> : null}
    {invitees ? <Table title={`Invited by ${compact(selected)}`} headers={["Miner", "Payout wallet", "Reward status"]}>{invitees.length ? invitees.map((row) => <tr key={row.wallet}>
      <td><a href={profile(row)} target="_blank" rel="noreferrer" className={link}>{name(row)}</a></td>
      <td className="font-mono text-xs">{compact(row.wallet)}</td>
      <td><span className={`rounded-full px-2 py-1 text-xs font-semibold ${row.counted ? "bg-green-500/15 text-green-300" : "bg-amber-500/15 text-amber-200"}`}>{row.counted ? "Counted" : "Not counted yet"}</span></td>
    </tr>) : <tr><td colSpan={3} className="text-gray-400">The distributor has no invites from this wallet yet.</td></tr>}</Table> : null}
    {inviters ? <Table title="Top inviters" headers={["Rank", "Inviter", "Invites recorded", "Last active"]}>{inviters.length ? inviters.map((row, index) => <tr key={row.wallet}>
      <td className="tabular-nums text-gray-500">{index + 1}</td>
      <td><button onClick={() => onSelect(row.wallet)} className={`font-mono text-xs ${link}`}>{compact(row.wallet)}</button></td>
      <td className="tabular-nums">{row.invites.toLocaleString()}</td>
      <td className="tabular-nums">Day {row.lastDay}</td>
    </tr>) : <tr><td colSpan={4} className="text-gray-400">No invites recorded yet.</td></tr>}</Table> : null}
    <p className="text-xs leading-5 text-gray-500">Invites recorded counts miners who started a session through an invite link. The distributor contract on Base decides which invites count toward rewards.</p>
  </section>;
}

function Table({ title, headers, children }: { title?: string; headers: string[]; children: ReactNode }) { return <section className="mt-4 overflow-hidden rounded-2xl border border-gray-800 bg-[#141b26]">{title ? <h2 className="border-b border-gray-800 px-5 py-4 font-semibold">{title}</h2> : null}<div className="overflow-x-auto"><table className="w-full min-w-[560px] text-left text-sm text-gray-300"><thead className="bg-[#0b0f17] text-xs text-gray-500"><tr>{headers.map((header) => <th key={header} className="px-4 py-3 font-medium">{header}</th>)}</tr></thead><tbody className="[&_tr]:border-t [&_tr]:border-gray-800 [&_td]:px-4 [&_td]:py-3">{children}</tbody></table></div></section>; }

ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
