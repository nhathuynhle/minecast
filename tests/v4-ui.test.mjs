import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './v4-test-loader.mjs'

const state = await loadModule('src/lib/v4/state.ts')
const { parseV4Config, deploymentKey } = await loadModule('src/lib/v4/config.ts')
const { confirmV4Transaction, actionCall, isRejection } = await loadModule('src/lib/v4/transactions.ts', {
  '../farcaster': 'export const ethereumProviderForChain = () => { throw Error("No wallet needed") }',
})
const keys = ['TOKEN', 'DISTRIBUTOR', 'STAKING', 'DAO', 'REGISTRY']
const env = Object.fromEntries(keys.map((k, i) => ['VITE_V4_' + k + '_ADDRESS', '0x' + String(i + 1).repeat(40)]))
env.VITE_V4_CHAIN_ID = '84532'
const config = parseV4Config(env).config

test('V4 configuration never falls back to the legacy CA or chain', () => {
  assert.equal(parseV4Config({ VITE_TOKENCAST_ADDRESS: env.VITE_V4_TOKEN_ADDRESS }).config, null)
  for (const key of keys) assert.equal(parseV4Config({ ...env, ['VITE_V4_' + key + '_ADDRESS']: '' }).config, null)
  assert.equal(parseV4Config({ ...env, VITE_V4_CHAIN_ID: '1' }).config, null)
  assert.equal(parseV4Config({ ...env, VITE_V4_DAO_ADDRESS: env.VITE_V4_TOKEN_ADDRESS }).config, null)
  assert.equal(parseV4Config({ ...env, VITE_V4_RPC_URL: 'javascript:alert(1)' }).config, null)
  assert.equal(parseV4Config({ ...env, VITE_V4_RPC_URL: 'http://example.com' }).config, null)
  assert.ok(parseV4Config({ ...env, VITE_V4_RPC_URL: 'http://127.0.0.1:8545' }).config)
  assert.notEqual(deploymentKey(config), deploymentKey({ ...config, chainId: 8453 }))
})

test('session, report review, activation and expiry are separate phases', () => {
  const d = { day: 0n, claimed: false, claimEnd: 0n, amount: 0n, contested: false, end: 86400n,
    resultWindow: 8n * state.DAY, certifiedAt: 0n, reviewPeriod: 2n * state.DAY, published: 0n, leafCount: 2n }
  const session = { ends_at: new Date(100000 * 1000).toISOString() }
  assert.equal(state.miningPhase(d, 99999n, session), 'mining')
  assert.equal(state.miningPhase({ ...d, started: false }, 99999n, session), 'unconfirmed') // recorded by the server, not opened onchain
  assert.equal(state.miningPhase({ ...d, started: true }, 99999n, session), 'mining')
  assert.equal(state.miningPhase(d, 100000n, session), 'waiting')
  const cert = { ...d, certifiedAt: 200000n }
  assert.equal(state.miningPhase(cert, 200100n, session), 'publishing')
  const published = { ...cert, published: 2n }
  assert.equal(state.miningPhase(published, 200100n, session), 'review')
  assert.equal(state.miningPhase(published, 372800n, session), 'activate')
  assert.equal(state.miningPhase({ ...published, contested: true }, 372800n), 'contested')
  assert.equal(state.miningPhase(d, d.end + d.resultWindow), 'missed')
  const active = { ...published, claimEnd: 500000n, amount: 100n }
  assert.equal(state.miningPhase(active, 499999n), 'claimable')
  assert.equal(state.miningPhase(active, 500000n), 'expired')
  assert.equal(state.miningPhase({ ...active, claimed: true }, 500001n), 'claimed')
  assert.equal(state.miningPhase({ ...active, amount: 0n }, 499999n), 'excluded')
  assert.equal(state.phaseDeadline(active, 'claimable'), active.claimEnd)
})

test('countdown derives from timestamps after mobile sleep; UTC month and large amounts are exact', () => {
  assert.equal(state.countdown(86400n, 0n), '24:00:00')
  assert.equal(state.countdown(86400n, 86339n), '00:01:01')
  assert.equal(state.countdown(86400n, 90000n), '00:00:00')
  assert.equal(state.previousMonth(203001n), 202912n)
  assert.equal(state.monthAt(state.monthStart(203003n)), 203003n)
  assert.equal(state.validMonth('203013'), false)
  assert.equal(state.tokens(21000000000123456789123456789n), '21,000,000,000.12')
})

const pending = { hash: '0x' + 'a'.repeat(64), account: config.token, to: config.distributor, data: '0x1234', label: 'Mining claim' }
async function confirmation({ status = 'success', change, fail = false, replacement } = {}) {
  const updates = [], saved = []
  const client = {
    waitForTransactionReceipt: async options => {
      if (fail) throw Error('timeout')
      if (replacement) options.onReplaced(replacement)
      return { transactionHash: replacement?.transaction.hash ?? pending.hash, status }
    },
    getTransaction: async () => ({ from: pending.account, to: pending.to, input: pending.data, ...change }),
  }
  const result = await confirmV4Transaction(client, pending, x => updates.push(x), x => saved.push(x))
  return { result, updates, saved }
}
test('only the correct successful receipt reports confirmed', async () => {
  const r = await confirmation()
  assert.equal(r.result, true); assert.equal(r.updates.at(-1).status, 'confirmed'); assert.equal(r.saved.at(-1), null)
  for (const change of [{ to: config.dao }, { from: config.registry }, { input: '0x5678' }]) {
    const failed = await confirmation({ change }); assert.equal(failed.result, false); assert.equal(failed.updates.at(-1).status, 'error')
  }
  assert.equal((await confirmation({ status: 'reverted' })).result, false)
})
test('timeouts retain pending status and repricing does not masquerade as cancellation', async () => {
  const slow = await confirmation({ fail: true })
  assert.equal(slow.updates.at(-1).status, 'pending'); assert.equal(slow.saved.length, 0)
  const hash = '0x' + 'b'.repeat(64)
  const repriced = await confirmation({ replacement: { reason: 'repriced', transaction: { hash } } })
  assert.equal(repriced.result, true); assert.equal(repriced.saved[0].hash, hash)
  assert.equal((await confirmation({ replacement: { reason: 'cancelled', transaction: { hash } } })).result, false)
})
test('all action targets are V4 components and wallet cancellation is handled', () => {
  assert.equal(actionCall(config, { kind: 'claim', day: 7n }).address, config.distributor)
  assert.deepEqual(actionCall(config, { kind: 'claim', day: 7n }).args, [7n])
  assert.equal(actionCall(config, { kind: 'stake', amount: 1n }).address, config.staking)
  assert.equal(actionCall(config, { kind: 'vote', month: 203001n, yes: true }).address, config.dao)
  assert.throws(() => actionCall(config, { kind: 'stake', amount: 0n }))
  assert.equal(isRejection({ cause: { code: 4001 } }), true)
})

test('liquidity (Uniswap V3): price math, full-range mint with refund, whole withdrawal with fees and burn', async () => {
  const lp = await loadModule('src/lib/v4/liquidity.ts')
  const { decodeFunctionData } = await import('viem')
  const v3 = lp.UNISWAP_V3[8453]
  assert.ok(lp.UNISWAP_V3[84532].positions !== v3.positions) // Base Sepolia has its own deployment, so the flow can be tried on testnet
  const e18 = 10n ** 18n, cast = 2_000_000n * e18, eth = e18 // 2M CAST per ETH
  for (const castFirst of [true, false]) {
    const sqrtPriceX96 = lp.sqrtPriceFor(cast, eth, castFirst)
    const quoted = lp.quoteEth(1_000_000n * e18, { sqrtPriceX96, castFirst })
    assert.ok(quoted > 499_999n * 10n ** 12n && quoted <= 5n * 10n ** 17n) // 0.5 ETH within integer rounding
    const held = lp.amountsOf(10n ** 21n, { sqrtPriceX96, castFirst }) // a position's two sides keep the pool price
    assert.ok(held.token / held.eth >= 1_999_999n && held.token / held.eth <= 2_000_000n)
  }
  assert.equal(lp.quoteEth(1n, { sqrtPriceX96: 0n, castFirst: true }), 0n)
  assert.equal(lp.withSlippage(1000n), 990n)
  assert.ok(lp.TICK_LOWER % 200 === 0); assert.equal(lp.TICK_UPPER, -lp.TICK_LOWER); assert.ok(lp.TICK_UPPER <= 887272)
  const to = '0x' + '7'.repeat(40), castFirst = config.token.toLowerCase() < v3.weth.toLowerCase()
  const decode = data => decodeFunctionData({ abi: lp.positionsAbi, data })
  const open = actionCall(config, { kind: 'addLiquidity', positions: v3.positions, weth: v3.weth, castFirst, to, amountToken: 10n, amountEth: 5n, sqrtPriceX96: 123n })
  assert.equal(open.functionName, 'multicall'); assert.equal(open.value, 5n); assert.equal(open.address, v3.positions); assert.equal(open.label, 'Open the pool')
  const [create, mint, refund] = open.args[0].map(decode)
  assert.equal(create.functionName, 'createAndInitializePoolIfNecessary'); assert.equal(create.args[2], lp.FEE); assert.equal(create.args[3], 123n)
  assert.equal(mint.functionName, 'mint'); assert.equal(refund.functionName, 'refundETH')
  const m = mint.args[0]
  assert.deepEqual([m.tickLower, m.tickUpper, m.fee, m.recipient], [lp.TICK_LOWER, lp.TICK_UPPER, lp.FEE, to])
  assert.deepEqual(castFirst ? [m.amount0Desired, m.amount1Desired, m.amount0Min, m.amount1Min] : [m.amount1Desired, m.amount0Desired, m.amount1Min, m.amount0Min], [10n, 5n, 9n, 4n])
  const add = actionCall(config, { kind: 'addLiquidity', positions: v3.positions, weth: v3.weth, castFirst, to, amountToken: 10n, amountEth: 5n })
  assert.deepEqual(add.args[0].map(d => decode(d).functionName), ['mint', 'refundETH']) // an open pool is never re-priced
  const out = actionCall(config, { kind: 'removeLiquidity', positions: v3.positions, castFirst, to, id: 7n, liquidity: 99n, minToken: 3n, minEth: 2n })
  assert.equal(out.value, undefined)
  const calls = out.args[0].map(decode)
  assert.deepEqual(calls.map(c => c.functionName), ['decreaseLiquidity', 'collect', 'unwrapWETH9', 'sweepToken', 'burn'])
  assert.equal(calls[1].args[0].recipient, '0x0000000000000000000000000000000000000000') // collected into the manager, then paid out
  assert.deepEqual([calls[2].args[1], calls[3].args[0], calls[3].args[2], calls[4].args[0]], [to, config.token, to, 7n])
  const feesOnly = actionCall(config, { kind: 'removeLiquidity', positions: v3.positions, castFirst, to, id: 7n, liquidity: 0n, minToken: 0n, minEth: 0n })
  assert.equal(decode(feesOnly.args[0][0]).functionName, 'collect') // the manager rejects a zero decrease
})
test('swap (Uniswap V3): buy sends ETH for CAST, sell unwraps WETH to the seller, both behind a real minimum and a deadline', async () => {
  const lp = await loadModule('src/lib/v4/liquidity.ts')
  const { decodeFunctionData } = await import('viem')
  const v3 = lp.UNISWAP_V3[8453], to = '0x' + '7'.repeat(40)
  assert.ok(lp.UNISWAP_V3[84532].router !== v3.router && lp.UNISWAP_V3[84532].quoter !== v3.quoter)
  const decode = data => decodeFunctionData({ abi: lp.swapRouterAbi, data })
  const buy = actionCall(config, { kind: 'swap', router: v3.router, weth: v3.weth, buy: true, to, amountIn: 5n, minOut: 9n })
  assert.deepEqual([buy.address, buy.functionName, buy.value, buy.label], [v3.router, 'multicall', 5n, 'Buy CAST'])
  assert.ok(buy.args[0] > BigInt(Math.floor(Date.now() / 1000))) // a held transaction expires
  const [b] = buy.args[1].map(decode), bp = b.args[0]
  assert.deepEqual([b.functionName, bp.tokenIn, bp.tokenOut, bp.recipient, bp.amountIn, bp.amountOutMinimum, bp.fee, bp.sqrtPriceLimitX96],
    ['exactInputSingle', v3.weth, config.token, to, 5n, 9n, lp.FEE, 0n])
  const sell = actionCall(config, { kind: 'swap', router: v3.router, weth: v3.weth, buy: false, to, amountIn: 7n, minOut: 3n })
  assert.deepEqual([sell.value, sell.label], [undefined, 'Sell CAST'])
  const [s, unwrap] = sell.args[1].map(decode)
  assert.deepEqual([s.args[0].tokenIn, s.args[0].tokenOut, s.args[0].recipient, s.args[0].amountOutMinimum], [config.token, v3.weth, '0x0000000000000000000000000000000000000002', 3n])
  assert.deepEqual([unwrap.functionName, unwrap.args[0], unwrap.args[1]], ['unwrapWETH9', 3n, to]) // the router pays out the WETH it kept
  assert.throws(() => actionCall(config, { kind: 'swap', router: v3.router, weth: v3.weth, buy: true, to, amountIn: 5n, minOut: 0n })) // no zero minimum
})

test('burn destroys the caller\'s own CAST through the token and refuses zero', () => {
  const call = actionCall(config, { kind: 'burn', amount: 7n })
  assert.deepEqual([call.address, call.functionName, call.args, call.label], [config.token, 'burn', [7n], 'Burn CAST'])
  assert.throws(() => actionCall(config, { kind: 'burn', amount: 0n }))
})

test('CAST-only range: just past the price on the buyers\' side, CAST alone with a 1% minimum, read back as CAST then ETH', async () => {
  const lp = await loadModule('src/lib/v4/liquidity.ts')
  const v3 = lp.UNISWAP_V3[8453], to = '0x' + '7'.repeat(40)
  const up = lp.castOnlyRange(-177285, true), down = lp.castOnlyRange(-177285, false)
  assert.deepEqual(up, { tickLower: -177200, tickUpper: -177200 + lp.CAST_ONLY_SPAN })
  assert.deepEqual(down, { tickLower: -177400 - lp.CAST_ONLY_SPAN, tickUpper: -177400 })
  const call = actionCall(config, { kind: 'addCastOnly', positions: v3.positions, weth: v3.weth, castFirst: true, to, amountToken: 1000n, ...up })
  assert.deepEqual([call.address, call.functionName, call.value, call.label], [v3.positions, 'mint', undefined, 'Add CAST only'])
  const m = call.args[0]
  assert.deepEqual([m.token0, m.token1, m.tickLower, m.tickUpper, m.amount0Desired, m.amount1Desired, m.amount0Min, m.amount1Min, m.recipient],
    [config.token, v3.weth, up.tickLower, up.tickUpper, 1000n, 0n, 990n, 0n, to])
  assert.ok(m.deadline > BigInt(Math.floor(Date.now() / 1000)))
  assert.throws(() => actionCall(config, { kind: 'addCastOnly', positions: v3.positions, weth: v3.weth, castFirst: true, to, amountToken: 0n, ...up }))
  // Below the range it holds CAST only; once buyers push the price past it, ETH only.
  const sqrtAt = tick => BigInt(Math.floor(Math.sqrt(1.0001 ** tick) * 2 ** 96))
  const below = lp.amountsOf(10n ** 24n, { sqrtPriceX96: sqrtAt(-177285), castFirst: true }, up)
  const above = lp.amountsOf(10n ** 24n, { sqrtPriceX96: sqrtAt(up.tickUpper + 10), castFirst: true }, up)
  assert.ok(below.token > 0n && below.eth === 0n)
  assert.ok(above.token === 0n && above.eth > 0n)
})


test('monthly ranking covers the days that start in the month and sums each FID', () => {
  const launch = 1796947200n // 11 Dec 2026 00:00 UTC
  assert.deepEqual(state.monthDays(launch, 202612n, 6n), [0n, 1n, 2n, 3n, 4n, 5n, 6n])
  assert.equal(state.monthDays(launch, 202612n, 40n).at(-1), 20n) // 31 Dec is day 20
  assert.equal(state.monthDays(launch, 202701n, 40n)[0], 21n)
  assert.deepEqual(state.monthDays(launch, 202701n, 5n), [])
  const ranked = state.rankMiners([{ fid: 2n, amount: 5n }, { fid: 1n, amount: 3n }, { fid: 1n, amount: 4n }, { fid: 3n, amount: 0n }])
  assert.deepEqual(ranked, [{ fid: 1, amount: 7n, days: 2 }, { fid: 2, amount: 5n, days: 1 }])
})
