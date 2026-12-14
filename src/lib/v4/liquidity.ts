import { encodeFunctionData, parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from "viem"
import { tokenAbi } from "./abi"
import { type V4Config } from "./config"

/** Official Uniswap V3 on Base and Base Sepolia (developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments). */
export const UNISWAP_V3: Partial<Record<number, { factory: Address; positions: Address; weth: Address; router: Address; quoter: Address }>> = {
  8453: { factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", positions: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1", weth: "0x4200000000000000000000000000000000000006",
    router: "0x2626664c2603336E57B271c5C0b26F421741e481", quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a" },
  84532: { factory: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24", positions: "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2", weth: "0x4200000000000000000000000000000000000006",
    router: "0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4", quoter: "0xC5290058841028F1614F3A6F0F5816cAd0df5E27" },
}
/** One pool: the 1% fee tier (tick spacing 200) and the full price range, so a position needs no upkeep. */
export const FEE = 10_000
export const TICK_LOWER = -887_200
export const TICK_UPPER = 887_200
const Q96 = 2n ** 96n
const MAX_UINT128 = 2n ** 128n - 1n

export const positionsAbi = parseAbi([
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)",
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable returns (uint256 amount0, uint256 amount1)",
  "function burn(uint256 tokenId) payable",
  "function refundETH() payable",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
  "function sweepToken(address token, uint256 amountMinimum, address recipient) payable",
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
])
const factoryAbi = parseAbi(["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)"])
const poolAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
])

export type V4Position = { id: bigint; liquidity: bigint; token: bigint; eth: bigint; tickLower: number; tickUpper: number }
/** castFirst: CAST sorts before WETH, so it is the pool's token0. sqrtPriceX96 is 0 until the pool exists. */
export type V4Pool = { positions: Address; weth: Address; router: Address; quoter: Address; pool: Address | null; castFirst: boolean; sqrtPriceX96: bigint; tick: number; liquidity: bigint
  poolToken: bigint; poolEth: bigint; mine: V4Position[]; devWallet: Address }

export const withSlippage = (amount: bigint) => amount * 99n / 100n // 1% below, so a moving price cannot fill far off

/** ETH that matches `amountToken` at the pool price; 0 while the pool does not exist. */
export function quoteEth(amountToken: bigint, p: Pick<V4Pool, "sqrtPriceX96" | "castFirst">) {
  if (p.sqrtPriceX96 === 0n) return 0n
  const square = p.sqrtPriceX96 * p.sqrtPriceX96 // price of token0 in token1, times 2^192
  return p.castFirst ? amountToken * square / 2n ** 192n : amountToken * 2n ** 192n / square
}
/** The starting pool price that the first deposit's two amounts describe. */
export function sqrtPriceFor(amountToken: bigint, amountEth: bigint, castFirst: boolean) {
  const [amount0, amount1] = castFirst ? [amountToken, amountEth] : [amountEth, amountToken]
  return sqrt(amount1 * 2n ** 192n / amount0)
}
// shortcut: floating-point sqrt(1.0001^tick) * 2^96; close enough for display and 1% minimums, exact TickMath is not needed.
const sqrtAtTick = (tick: number) => BigInt(Math.floor(Math.sqrt(1.0001 ** tick) * 2 ** 96))
const FULL_RANGE = { tickLower: TICK_LOWER, tickUpper: TICK_UPPER }
/** Token and ETH held by `liquidity` between two ticks at the current price; full range (edges negligibly far) by default. */
export function amountsOf(liquidity: bigint, p: Pick<V4Pool, "sqrtPriceX96" | "castFirst">, range: { tickLower: number; tickUpper: number } = FULL_RANGE) {
  if (p.sqrtPriceX96 === 0n) return { token: 0n, eth: 0n }
  let amount0 = liquidity * Q96 / p.sqrtPriceX96, amount1 = liquidity * p.sqrtPriceX96 / Q96
  if (range.tickLower !== TICK_LOWER || range.tickUpper !== TICK_UPPER) {
    const a = sqrtAtTick(range.tickLower), b = sqrtAtTick(range.tickUpper)
    const s = p.sqrtPriceX96 < a ? a : p.sqrtPriceX96 > b ? b : p.sqrtPriceX96
    amount0 = liquidity * Q96 * (b - s) / (s * b); amount1 = liquidity * (s - a) / Q96
  }
  return p.castFirst ? { token: amount0, eth: amount1 } : { token: amount1, eth: amount0 }
}
/** About 100x of price (46,000 ticks) beyond the first tick past today's, on the side buyers push the price to:
 *  a position there holds CAST only until buyers take it, like a launch curve, and needs no ETH. */
export const CAST_ONLY_SPAN = 46_000
export function castOnlyRange(tick: number, castFirst: boolean) {
  const edge = Math.floor(tick / 200) * 200
  return castFirst ? { tickLower: edge + 200, tickUpper: edge + 200 + CAST_ONLY_SPAN } : { tickLower: edge - CAST_ONLY_SPAN, tickUpper: edge }
}
function sqrt(value: bigint) {
  if (value < 2n) return value
  let x = value, y = (x + 1n) / 2n
  while (y < x) { x = y; y = (x + value / x) / 2n }
  return x
}

export async function readV4Pool(client: PublicClient, config: V4Config, account?: Address, v3 = UNISWAP_V3[config.chainId]): Promise<V4Pool | null> {
  if (!v3) return null
  const castFirst = config.token.toLowerCase() < v3.weth.toLowerCase()
  const [poolAddress, devWallet] = await Promise.all([
    client.readContract({ address: v3.factory, abi: factoryAbi, functionName: "getPool", args: [config.token, v3.weth, FEE] }),
    client.readContract({ address: config.token, abi: tokenAbi, functionName: "devWallet" }) as Promise<Address>])
  const empty = { positions: v3.positions, weth: v3.weth, router: v3.router, quoter: v3.quoter, castFirst, devWallet, pool: null, sqrtPriceX96: 0n, tick: 0, liquidity: 0n, poolToken: 0n, poolEth: 0n, mine: [] }
  if (poolAddress === zeroAddress) return empty
  const balance = (token: Address) => client.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [poolAddress] }) as Promise<bigint>
  const [[sqrtPriceX96, tick], liquidity, poolToken, poolEth] = await Promise.all([
    client.readContract({ address: poolAddress, abi: poolAbi, functionName: "slot0" }),
    client.readContract({ address: poolAddress, abi: poolAbi, functionName: "liquidity" }),
    balance(config.token), balance(v3.weth)])
  const pool = { ...empty, pool: poolAddress, sqrtPriceX96, tick, liquidity, poolToken, poolEth }
  if (!account) return pool
  // Positions are enumerable NFTs. shortcut: reads the first 50 per wallet; page it if someone holds more.
  const count = await client.readContract({ address: v3.positions, abi: positionsAbi, functionName: "balanceOf", args: [account] })
  const ids = await Promise.all(Array.from({ length: Math.min(Number(count), 50) }, (_, i) =>
    client.readContract({ address: v3.positions, abi: positionsAbi, functionName: "tokenOfOwnerByIndex", args: [account, BigInt(i)] })))
  const [token0, token1] = castFirst ? [config.token, v3.weth] : [v3.weth, config.token]
  const mine: V4Position[] = []
  for (const id of ids) {
    const p = await client.readContract({ address: v3.positions, abi: positionsAbi, functionName: "positions", args: [id] })
    // Any range in this pool: full-range deposits and CAST-only ranges withdraw the same way.
    if (p[2].toLowerCase() !== token0.toLowerCase() || p[3].toLowerCase() !== token1.toLowerCase() || p[4] !== FEE
      || (p[7] === 0n && p[10] === 0n && p[11] === 0n)) continue
    const range = { tickLower: p[5], tickUpper: p[6] }, held = amountsOf(p[7], pool, range), [owedToken, owedEth] = castFirst ? [p[10], p[11]] : [p[11], p[10]]
    mine.push({ id, liquidity: p[7], token: held.token + owedToken, eth: held.eth + owedEth, ...range })
  }
  return { ...pool, mine }
}

export const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 20 * 60) // a held transaction cannot fill much later

/** Opens (if `sqrtPriceX96` is given) and adds a full-range position; ETH is wrapped by the manager and the unused part refunded. */
export function addCalls(cast: Address, a: { weth: Address; castFirst: boolean; to: Address; amountToken: bigint; amountEth: bigint; sqrtPriceX96?: bigint }): Hex[] {
  const [token0, token1] = a.castFirst ? [cast, a.weth] : [a.weth, cast]
  const [amount0, amount1] = a.castFirst ? [a.amountToken, a.amountEth] : [a.amountEth, a.amountToken]
  return [
    ...(a.sqrtPriceX96 ? [encodeFunctionData({ abi: positionsAbi, functionName: "createAndInitializePoolIfNecessary", args: [token0, token1, FEE, a.sqrtPriceX96] })] : []),
    encodeFunctionData({ abi: positionsAbi, functionName: "mint", args: [{ token0, token1, fee: FEE, tickLower: TICK_LOWER, tickUpper: TICK_UPPER,
      amount0Desired: amount0, amount1Desired: amount1, amount0Min: withSlippage(amount0), amount1Min: withSlippage(amount1), recipient: a.to, deadline: deadline() }] }),
    encodeFunctionData({ abi: positionsAbi, functionName: "refundETH" }),
  ]
}
/** Mint parameters for a one-sided CAST position over `range`; the 1% minimum fails it if the price entered the range meanwhile. */
export function castOnlyMint(cast: Address, a: { weth: Address; castFirst: boolean; to: Address; amountToken: bigint; tickLower: number; tickUpper: number }) {
  const [token0, token1] = a.castFirst ? [cast, a.weth] : [a.weth, cast]
  const [amount0, amount1] = a.castFirst ? [a.amountToken, 0n] : [0n, a.amountToken]
  return { token0, token1, fee: FEE, tickLower: a.tickLower, tickUpper: a.tickUpper, amount0Desired: amount0, amount1Desired: amount1,
    amount0Min: withSlippage(amount0), amount1Min: withSlippage(amount1), recipient: a.to, deadline: deadline() }
}
/** Withdraws a whole position with its fees: CAST and ETH (unwrapped) go to `to`, and the emptied NFT is burned. */
export function withdrawCalls(cast: Address, a: { castFirst: boolean; to: Address; id: bigint; liquidity: bigint; minToken: bigint; minEth: bigint }): Hex[] {
  const [amount0Min, amount1Min] = a.castFirst ? [a.minToken, a.minEth] : [a.minEth, a.minToken]
  return [
    // The manager rejects a zero decrease; a position holding only earned fees goes straight to collect.
    ...(a.liquidity > 0n ? [encodeFunctionData({ abi: positionsAbi, functionName: "decreaseLiquidity", args: [{ tokenId: a.id, liquidity: a.liquidity, amount0Min, amount1Min, deadline: deadline() }] })] : []),
    // recipient 0 keeps both tokens in the manager for the two payouts below.
    encodeFunctionData({ abi: positionsAbi, functionName: "collect", args: [{ tokenId: a.id, recipient: zeroAddress, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }] }),
    encodeFunctionData({ abi: positionsAbi, functionName: "unwrapWETH9", args: [0n, a.to] }),
    encodeFunctionData({ abi: positionsAbi, functionName: "sweepToken", args: [cast, 0n, a.to] }),
    encodeFunctionData({ abi: positionsAbi, functionName: "burn", args: [a.id] }),
  ]
}

// SwapRouter02 and QuoterV2 (Uniswap swap-router-contracts): a multicall with a deadline, one exact-input hop through this pool.
export const swapRouterAbi = parseAbi([
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
])
const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
])
/** SwapRouter02's ADDRESS_THIS: the router keeps the WETH it receives so it can unwrap it to the seller. */
const ROUTER_HOLDS: Address = "0x0000000000000000000000000000000000000002"

/** What `amountIn` buys right now, fee and price impact included (QuoterV2 runs the real swap and reverts it). */
export async function quoteSwap(client: PublicClient, cast: Address, p: Pick<V4Pool, "quoter" | "weth">, buy: boolean, amountIn: bigint) {
  const [tokenIn, tokenOut] = buy ? [p.weth, cast] : [cast, p.weth]
  const { result } = await client.simulateContract({ address: p.quoter, abi: quoterAbi, functionName: "quoteExactInputSingle",
    args: [{ tokenIn, tokenOut, amountIn, fee: FEE, sqrtPriceLimitX96: 0n }] })
  return result[0]
}
/** Buy: ETH (wrapped by the router) for CAST to `to`. Sell: CAST for WETH kept by the router, unwrapped to `to`; `minOut` guards both. */
export function swapCalls(cast: Address, a: { weth: Address; buy: boolean; to: Address; amountIn: bigint; minOut: bigint }): Hex[] {
  const swap = (recipient: Address) => encodeFunctionData({ abi: swapRouterAbi, functionName: "exactInputSingle", args: [{
    tokenIn: a.buy ? a.weth : cast, tokenOut: a.buy ? cast : a.weth, fee: FEE, recipient, amountIn: a.amountIn, amountOutMinimum: a.minOut, sqrtPriceLimitX96: 0n }] })
  return a.buy ? [swap(a.to)] : [swap(ROUTER_HOLDS), encodeFunctionData({ abi: swapRouterAbi, functionName: "unwrapWETH9", args: [a.minOut, a.to] })]
}
