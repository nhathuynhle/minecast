import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './v4-test-loader.mjs'

const backendMock = 'export const json = (x,s=200) => Response.json(x,{status:s});' +
  ['requireFarcasterUser','requireWallet','supabase','cardUrl','storeCard'].map(k => 'export const '+k+'=(...a)=>globalThis.v4Backend.'+k+'(...a);').join('')
const v4Mock = ['serverV4Config','gateV4','scopeV4','sessionsV4','identityV4','inviteStatusV4','sessionRewardsV4','topMinersV4'].map(k => 'export const '+k+'=(...a)=>globalThis.v4Intake.'+k+'(...a);').join('') +
  'export const sessionColumns="id,fid,wallet_address,cast_hash,day,started_at,ends_at";'
const { default: handler } = await loadModule('api/v4/mining.ts', { '../_lib/backend': backendMock, '../_lib/v4': v4Mock })
const realFetch = globalThis.fetch, oldKey = process.env.NEYNAR_API_KEY
const wallet = '0x'+'1'.repeat(40), distributor = '0x'+'2'.repeat(40), castHash='0x'+'3'.repeat(40)
const deployment = { chainId: 84532, distributor }, identity = { protocol:'open-v4-quorum-1', ...deployment }
const now = 1893500000n
let cast, rows, calls, gate, inserted
beforeEach(() => {
  process.env.NEYNAR_API_KEY='test-only'
  rows=[];calls=[];inserted=0
  cast={ hash:castHash, text:'Edited with image', timestamp:new Date(Number(now)*1000).toISOString(),
    embeds:[{url:'https://example.com/a.png'}], author:{fid:42, follower_count:2000, verified_addresses:{eth_addresses:[wallet]}} }
  gate={eligible:true,reason:'Ready',network:{timestamp:now,day:0n}}
  globalThis.v4Intake={ serverV4Config:()=>deployment, identityV4:()=>identity, gateV4:async()=>gate,
    scopeV4:()=> 'chain_id=eq.84532&distributor=eq.'+distributor, sessionsV4:async()=>rows }
  globalThis.v4Backend={
    requireFarcasterUser:async request=>{if(request.headers.get('authorization')!=='Bearer test')throw Error('Farcaster authentication is required.');return 42},
    requireWallet:value=>{assert.match(value,/^0x[a-f0-9]{40}$/i);return value},
    supabase:async(path,init={})=>{
      calls.push({path,init})
      if(path==='rpc/get_v4_mining_stats') return Response.json([{observed_at:new Date().toISOString(),active_miners:'4',cohort_miners:'10',estimated_miners:'10',total_weight:'60'}])
      if(path==='rpc/start_v4_mining_session_with_text') {
        const p=JSON.parse(init.body)
        if(rows.some(r=>r.cast_hash!==p.p_cast_hash&&r.text_key.startsWith(p.p_text_key))) throw Error('Cast text repeats an earlier cast today') // the real helper throws the database message
        inserted++
        const row={id:'id1',fid:p.p_fid,wallet_address:p.p_wallet,cast_hash:p.p_cast_hash,day:p.p_day,text_key:p.p_text_key,
          started_at:p.p_started_at,ends_at:new Date((Math.floor(Date.parse(p.p_started_at)/86400000)+1)*86400000).toISOString()}
        rows.push(row);return Response.json([row])
      }
      return Response.json(rows)
    },
  }
  globalThis.fetch=async url=>{assert.equal(new URL(url).hostname,'api.neynar.com');return Response.json({cast})}
})
after(()=>{globalThis.fetch=realFetch;if(oldKey===undefined)delete process.env.NEYNAR_API_KEY;else process.env.NEYNAR_API_KEY=oldKey;delete globalThis.v4Backend;delete globalThis.v4Intake})
function req(body={}, auth=true) {return new Request('https://app.test/api/v4/mining',{method:'POST',headers:{'Content-Type':'application/json',...(auth?{authorization:'Bearer test'}:{})},
  body:JSON.stringify({...deployment,walletAddress:wallet,castHash,...body})})}
test('V4 cast uses verified FID and server chain time; browser reward/day are ignored',async()=>{
  const r=await handler(req({fid:999,day:999,amount:999999,followers:100000,startedAt:0}))
  assert.equal(r.status,201);assert.equal(r.headers.get('cache-control'),'no-store')
  const b=await r.json();assert.equal(b.session.fid,42);assert.equal(b.session.day,0)
  const p=JSON.parse(calls[0].init.body)
  assert.equal(p.p_started_at,new Date(Number(now)*1000).toISOString());assert.equal('amount' in p,false)
  assert.equal(p.p_follower_count,2000,'must use Neynar, not input followers')
  assert.equal(Date.parse(b.session.ends_at)%86400000,0) // sessions end at their UTC cohort close
})
test('edited text and image-only casts are accepted by canonical hash',async()=>{
  cast.text='';assert.equal((await handler(req({castUrl:'https://farcaster.xyz/me/0x33333333',castHash:undefined}))).status,201)
  assert.equal(rows[0].cast_hash,castHash)
})
test('unauthenticated, other FID and unverified wallet cannot open sessions',async()=>{
  assert.equal((await handler(req({},false))).status,401)
  cast.author.fid=43;assert.equal((await handler(req())).status,403)
  cast.author.fid=42;cast.author.verified_addresses.eth_addresses=[];assert.equal((await handler(req())).status,403)
  assert.equal(inserted,0)
})
test('network mismatch, malformed input and arbitrary cast URLs fail before mutation',async()=>{
  assert.equal((await handler(req({chainId:8453}))).status,409)
  assert.equal((await handler(req({walletAddress:'garbage'}))).status,400)
  assert.equal((await handler(req({castHash:undefined,castUrl:'http://127.0.0.1/admin'}))).status,400)
  assert.equal(inserted,0)
})
test('retrying a saved cast returns its original session without resetting the clock',async()=>{
  const first=await (await handler(req())).json()
  gate.eligible=false;gate.reason='already active'
  const result=await handler(req()), next=await result.json()
  assert.equal(result.status,200);assert.equal(next.resumed,true);assert.deepEqual(first.session,next.session);assert.equal(inserted,1)
})
test('claim-first/active-session gate cannot be bypassed by POST',async()=>{
  gate.eligible=false;gate.reason='Claim your previous reward'
  assert.equal((await handler(req())).status,409);assert.equal(inserted,0)
})
test('old casts cannot start sessions, missing SQL does not leak database details',async()=>{
  cast.timestamp=new Date(Number(now-2n*86400n)*1000).toISOString()
  assert.equal((await handler(req())).status,400)
  globalThis.v4Intake.sessionsV4=async()=>{throw Error('v4_mining_sessions schema cache secret internals')}
  const r=await handler(req());assert.equal(r.status,503);assert.doesNotMatch((await r.json()).error,/secret/)
})
test('public cohort is bounded, chain scoped and explicitly not an allocation certificate',async()=>{
  const r=await handler(new Request('https://app.test/api/v4/mining?action=cohort&day=3'))
  assert.equal(r.status,200);const b=await r.json();assert.equal(b.authoritativeRewards,false);assert.equal(b.nextOffset,null)
  assert.match(calls[0].path,/limit=100/);assert.match(calls[0].path,/chain_id=eq.84532/);assert.match(calls[0].path,/day=eq.3/)
  assert.equal((await handler(new Request('https://app.test/api/v4/mining?action=cohort&day=3%26limit=99999'))).status,400)
})
test('live aggregates are public, correctly scoped, short-cached and never fetch Neynar',async()=>{
  globalThis.fetch=async()=>{throw Error('No API calls per stats poll')}
  globalThis.v4Backend.requireFarcasterUser=()=>{throw Error('Counts require no login')}
  const r=await handler(new Request('https://app.test/api/v4/mining?action=stats&day=7'))
  assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/s-maxage=10/)
  const b=await r.json();assert.equal(b.scope,'minecast-intake');assert.equal(b.authoritativeRewards,false)
  assert.equal(b.active_miners,'4');assert.equal(b.cohort_miners,'10')
  assert.deepEqual(JSON.parse(calls[0].init.body),{p_chain_id:84532,p_distributor:distributor,p_day:7})
  assert.equal((await handler(new Request('https://app.test/api/v4/mining?action=stats&day=-1'))).status,400)
})
test('a refused server key is reported as a server problem and keeps the cast',async()=>{
  const log=console.error;console.error=()=>{}
  globalThis.fetch=async url=>new URL(url).hostname==='api.neynar.com'?Response.json({message:'Unauthorized'},{status:401}):Response.json([])
  try{const r=await handler(req());assert.equal(r.status,503);assert.match((await r.json()).error,/unavailable on the server/)}
  finally{console.error=log;globalThis.fetch=async()=>Response.json({cast})}
})
test('a session stores the invite link it was opened with, never the miner itself',async()=>{
  const inviter='0x'+'a'.repeat(40)
  assert.equal((await handler(req({inviter}))).status,201)
  const patch=calls.find(c=>c.init.method==='PATCH');assert.equal(patch.path,'v4_mining_sessions?id=eq.id1')
  assert.deepEqual(JSON.parse(patch.init.body),{inviter_wallet:inviter})
  calls=[];rows=[];cast.hash='0x'+'6'.repeat(40);cast.text='self invite'
  assert.equal((await handler(req({castHash:cast.hash,inviter:wallet}))).status,201)
  assert.equal(calls.some(c=>c.init.method==='PATCH'),false)
})
test('the invite list shows only wallets the distributor agrees on, with names and counted state',async()=>{
  const inviter='0x'+'a'.repeat(40), other='0x'+'b'.repeat(40)
  rows=[{fid:7,wallet_address:'0x'+'7'.repeat(40)},{fid:7,wallet_address:'0x'+'7'.repeat(40)},{fid:8,wallet_address:'0x'+'8'.repeat(40)}]
  globalThis.v4Intake.inviteStatusV4=async(_,list)=>list.map(r=>r.fid===7?{inviter:inviter.toUpperCase().replace('0X','0x'),counted:true}:{inviter:other,counted:false})
  globalThis.fetch=async url=>{assert.match(String(url),/user\/bulk\?fids=7$/);return Response.json({users:[{fid:7,username:'alice'}]})}
  const r=await handler(new Request('https://app.test/api/v4/mining?action=invites&inviter='+inviter))
  assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/s-maxage=60/)
  assert.deepEqual((await r.json()).invitees,[{fid:7,username:'alice',wallet:'0x'+'7'.repeat(40),counted:true}])
  assert.match(calls[0].path,new RegExp('inviter_wallet=eq.'+inviter))
  assert.equal((await handler(new Request('https://app.test/api/v4/mining?action=invites&inviter=nope'))).status,400)
})
test('the public casts list defaults to the latest day and adds usernames',async()=>{
  rows=[{fid:7,day:5,wallet_address:'0x'+'7'.repeat(40),cast_hash:castHash,inviter_wallet:null}]
  globalThis.fetch=async url=>{assert.match(String(url),/user\/bulk\?fids=7$/);return Response.json({users:[{fid:7,username:'alice'}]})}
  const r=await handler(new Request('https://app.test/api/v4/mining?action=casts'))
  assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/s-maxage=30/)
  const b=await r.json()
  assert.equal(b.day,5);assert.equal(b.entries[0].username,'alice');assert.equal(b.nextOffset,null)
  assert.match(calls[0].path,/order=day\.desc&limit=1/);assert.match(calls[1].path,/day=eq\.5&.*order=started_at\.desc&limit=100&offset=0/)
  rows=[]
  assert.equal((await (await handler(new Request('https://app.test/api/v4/mining?action=casts'))).json()).day,null)
  assert.equal((await handler(new Request('https://app.test/api/v4/mining?action=casts&day=x'))).status,400)
})
test('inviters are ranked by distinct invited wallets',async()=>{
  const a='0x'+'a'.repeat(40), b='0x'+'b'.repeat(40)
  rows=[{inviter_wallet:a,wallet_address:'0x'+'7'.repeat(40),day:1},{inviter_wallet:a,wallet_address:'0x'+'7'.repeat(40),day:2},
    {inviter_wallet:b,wallet_address:'0x'+'8'.repeat(40),day:3},{inviter_wallet:b,wallet_address:'0x'+'9'.repeat(40),day:1}]
  const r=await handler(new Request('https://app.test/api/v4/mining?action=inviters'))
  assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/s-maxage=60/)
  assert.deepEqual((await r.json()).inviters,[{wallet:b,invites:2,lastDay:3},{wallet:a,invites:1,lastDay:2}])
  assert.match(calls[0].path,/inviter_wallet=not\.is\.null/)
})
test('missing Neynar follower count is unknown rather than a fabricated x1',async()=>{
  delete cast.author.follower_count
  assert.equal((await handler(req({followers:100000,nodeWork:true}))).status,201)
  const p=JSON.parse(calls[0].init.body)
  assert.equal(p.p_follower_count,null);assert.equal('nodeWork' in p,false)
})
test('a cast repeating the first 10 letters or digits of an earlier cast today is refused; mentions do not count',async()=>{
  cast.text='@dwr.eth 12345 67890, and more!'
  assert.equal((await handler(req())).status,201)
  assert.equal(JSON.parse(calls.at(-1).init.body).p_text_key,'1234567890')
  rows=rows.map(r=>({...r,fid:7,wallet_address:'0x'+'7'.repeat(40)})) // someone else posted it first
  cast.hash='0x'+'4'.repeat(40);cast.text='123456789'
  const r=await handler(req({castHash:cast.hash}));assert.equal(r.status,409);assert.match((await r.json()).error,/repeats one posted earlier/)
  cast.hash='0x'+'5'.repeat(40);cast.text='1234567891011'
  assert.equal((await handler(req({castHash:cast.hash}))).status,201)
})

test('top miners: ten at most, with names, cached at the edge',async()=>{
  const ranked=Array.from({length:12},(_,i)=>({fid:i+1,amount:BigInt(100-i),days:1}))
  globalThis.v4Intake.topMinersV4=async()=>({month:202612n,ranked})
  globalThis.fetch=async url=>{assert.match(String(url),/user\/bulk\?fids=1,2,/);return Response.json({users:[{fid:1,username:'alice'}]})}
  const r=await handler(new Request('https://app.test/api/v4/mining?action=top'))
  assert.match(r.headers.get('cache-control'),/s-maxage=600/)
  const b=await r.json()
  assert.equal(b.month,202612);assert.equal(b.miners,12);assert.equal(b.top.length,10)
  assert.deepEqual(b.top[0],{fid:1,username:'alice',amount:'100',days:1});assert.equal(b.top[1].username,null)
})
test('share card: signed-in totals, a checked 1200x800 PNG, and a public embed that carries the invite',async()=>{
  const card=(auth,init={})=>new Request('https://app.test/api/v4/mining?action=card',{...init,headers:{...(auth?{authorization:'Bearer test'}:{}),...init.headers}})
  assert.equal((await handler(card(false))).status,401)
  rows=[{day:1,wallet_address:wallet,cast_hash:'0x'+'a'.repeat(40)},{day:2,wallet_address:wallet,cast_hash:'0x'+'b'.repeat(40)}]
  globalThis.v4Intake.sessionRewardsV4=async(_,list)=>list.map(r=>r.day===1?5n:0n)
  globalThis.fetch=async url=>{assert.match(String(url),new RegExp('casts\\?casts=0x'+'a'.repeat(40)+'$'));return Response.json({result:{casts:[{reactions:{likes_count:7,recasts_count:2}}]}})}
  assert.deepEqual(await (await handler(card(true))).json(),{...identity,fid:42,amount:'5',casts:1,likes:7,recasts:2})
  const png=new Uint8Array(40);png.set([137,80,78,71,13,10,26,10]);const view=new DataView(png.buffer);view.setUint32(16,1200);view.setUint32(20,800)
  const stored=[];globalThis.v4Backend.storeCard=async(id,bytes)=>{stored.push([id,bytes.length])}
  const bad=png.slice();new DataView(bad.buffer).setUint32(20,630)
  assert.equal((await handler(card(true,{method:'POST',body:bad}))).status,400);assert.equal(stored.length,0)
  const saved=await (await handler(card(true,{method:'POST',body:png}))).json()
  assert.match(saved.card,/^42\/\d+$/);assert.deepEqual(stored,[[saved.card,40]])
  globalThis.v4Backend.cardUrl=id=>'https://store.test/cards/'+id+'.png'
  const page=await (await handler(new Request('https://app.test/api/v4/mining?action=embed&card='+saved.card+'&ref='+wallet))).text()
  const embed=JSON.parse(page.match(/name="fc:miniapp" content="([^"]+)"/)[1].replace(/&quot;/g,'"').replace(/&amp;/g,'&'))
  assert.equal(embed.imageUrl,'https://store.test/cards/'+saved.card+'.png')
  assert.deepEqual([embed.button.action.type,embed.button.action.url],['launch_miniapp','https://app.test/?ref='+wallet])
  assert.equal((await handler(new Request('https://app.test/api/v4/mining?action=embed&card=../x&ref='+wallet))).status,400)
  assert.equal((await handler(new Request('https://app.test/api/v4/mining?action=embed&card=42/1&ref=javascript:x'))).status,400)
})
