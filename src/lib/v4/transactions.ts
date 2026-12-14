import { createWalletClient, custom, encodeFunctionData, getAddress, zeroAddress, type Abi, type Address, type Hash, type Hex, type PublicClient } from "viem"
import { base, baseSepolia } from "viem/chains"
import { ethereumProviderForChain } from "../farcaster"
import { tokenAbi, distributorAbi, stakingAbi, daoAbi, governorAbi, registryAbi } from "./abi"
import { type V4Config } from "./config"
import { verifyV4 } from "./read"
import { addCalls, castOnlyMint, deadline, positionsAbi, swapCalls, swapRouterAbi, withdrawCalls } from "./liquidity"

export type V4Action =
  | { kind: "claim" | "activateDay"; day: bigint }
  | { kind: "startMining"; fid: bigint; castHash: Hex; claimDays?: bigint[]; inviter?: Address }
  | { kind: "claimMany"; days: bigint[] }
  | { kind: "stake" | "withdraw"; amount: bigint }
  | { kind: "addBond" | "registerNode"; key: Address; amount: bigint }
  | { kind: "exitNode" | "withdrawNode"; key: Address }
  | { kind: "addLiquidity"; positions: Address; weth: Address; castFirst: boolean; to: Address; amountToken: bigint; amountEth: bigint; sqrtPriceX96?: bigint }
  | { kind: "removeLiquidity"; positions: Address; castFirst: boolean; to: Address; id: bigint; liquidity: bigint; minToken: bigint; minEth: bigint }
  | { kind: "swap"; router: Address; weth: Address; buy: boolean; to: Address; amountIn: bigint; minOut: bigint }
  | { kind: "addCastOnly"; positions: Address; weth: Address; castFirst: boolean; to: Address; amountToken: bigint; tickLower: number; tickUpper: number }
  | { kind: "revokeApproval" | "openVote" | "buyBoost" }
  | { kind: "burn"; amount: bigint }
  | { kind: "claimStake" | "finalizeEpoch" | "sweepEpoch"; epoch: bigint }
  | { kind: "vote"; month: bigint; yes: boolean }
  | { kind: "settleVote" | "claimAirdrop" | "releaseAirdrop"; month: bigint }
  | { kind: "finalizeMonth"; timestamp: bigint }
  | { kind: "castVote"; proposalId: bigint; support: 0 | 1 | 2 }
  | { kind: "queueProposal" | "executeProposal"; targets: Address[]; values: bigint[]; calldatas: Hex[]; descriptionHash: Hex }
export type TxProgress = { status: "idle" | "checking" | "signature" | "pending" | "confirmed" | "error"; message: string; hash?: Hash }
export type PendingV4Tx = { hash: Hash; account: Address; to: Address; data: Hash; label: string }

function governorOf(config: V4Config) {
  if (!config.governor) throw Error("Stake governance is not configured for this deployment.")
  return { address: config.governor, abi: governorAbi as Abi }
}
export function actionCall(config: V4Config, action: V4Action): { address: Address; abi: Abi; functionName: string; args: readonly unknown[]; label: string; value?: bigint } {
  const staking = { address: config.staking, abi: stakingAbi }
  const mining = { address: config.distributor, abi: distributorAbi }
  const dao = { address: config.dao, abi: daoAbi }
  switch (action.kind) {
    case "claim": return { ...mining, functionName: "claim", args: [action.day], label: "Mining claim" }
    case "startMining": return action.claimDays?.length || action.inviter
      ? { ...mining, functionName: "startMiningAndClaim", args: [action.fid, action.castHash, action.claimDays ?? [], action.inviter ?? zeroAddress],
        label: action.claimDays?.length ? "Start today's session and claim rewards" : "Start today's mining session" }
      : { ...mining, functionName: "startMining", args: [action.fid, action.castHash], label: "Start today's mining session" }
    case "claimMany": return { ...mining, functionName: "claimMany", args: [action.days], label: "Claim earlier mining rewards" }
    case "activateDay": return { ...mining, functionName: "activateDay", args: [action.day], label: "Open claim window" }
    case "stake": case "withdraw":
      if (action.amount <= 0n) throw Error("Enter an amount greater than zero.")
      return { ...staking, functionName: action.kind, args: [action.amount], label: action.kind === "stake" ? "Stake" : "Withdraw stake" }
    case "addBond": case "registerNode":
      if (action.amount <= 0n) throw Error("Enter an amount greater than zero.")
      if (action.kind === "registerNode" && action.amount < 10n ** 24n) throw Error("A node needs a bond of at least 1,000,000 CAST.")
      return { address: config.registry, abi: registryAbi as Abi, functionName: action.kind, args: [action.key, action.amount],
        label: action.kind === "addBond" ? "Add to node bond" : "Register node" }
    case "exitNode": return { address: config.registry, abi: registryAbi as Abi, functionName: "requestExit", args: [action.key], label: "Stop node" }
    case "withdrawNode": return { address: config.registry, abi: registryAbi as Abi, functionName: "withdrawNode", args: [action.key], label: "Withdraw node bond" }
    case "addLiquidity": return { address: action.positions, abi: positionsAbi as Abi, functionName: "multicall", value: action.amountEth,
      args: [addCalls(config.token, action)], label: action.sqrtPriceX96 ? "Open the pool" : "Add liquidity" }
    case "removeLiquidity": return { address: action.positions, abi: positionsAbi as Abi, functionName: "multicall",
      args: [withdrawCalls(config.token, action)], label: "Withdraw liquidity" }
    case "swap":
      // A swap always carries a real minimum output from a fresh quote; zero would hand the trade to any sandwich bot.
      if (action.amountIn <= 0n || action.minOut <= 0n) throw Error("Enter an amount greater than zero.")
      return { address: action.router, abi: swapRouterAbi as Abi, functionName: "multicall", value: action.buy ? action.amountIn : undefined,
        args: [deadline(), swapCalls(config.token, action)], label: action.buy ? "Buy CAST" : "Sell CAST" }
    case "addCastOnly":
      if (action.amountToken <= 0n) throw Error("Enter an amount greater than zero.")
      return { address: action.positions, abi: positionsAbi as Abi, functionName: "mint", args: [castOnlyMint(config.token, action)], label: "Add CAST only" }
    case "buyBoost": return { address: config.token, abi: tokenAbi, functionName: "buyBoostLevel", args: [], label: "Burn for the next boost level" }
    case "burn":
      if (action.amount <= 0n) throw Error("Enter an amount greater than zero.")
      return { address: config.token, abi: tokenAbi, functionName: "burn", args: [action.amount], label: "Burn CAST" }
    case "revokeApproval": return { address: config.token, abi: tokenAbi, functionName: "approve", args: [config.staking, 0n], label: "Remove staking approval" }
    case "claimStake": return { ...staking, functionName: "claim", args: [action.epoch], label: "Staking reward" }
    case "finalizeEpoch": return { ...staking, functionName: "finalizeEpoch", args: [action.epoch], label: "Prepare staking rewards" }
    case "sweepEpoch": return { ...staking, functionName: "sweepUnclaimed", args: [action.epoch], label: "Roll expired rewards forward" }
    case "finalizeMonth": return { ...mining, functionName: "finalizeMonth", args: [action.timestamp], label: "Close mining month" }
    case "openVote": return { ...dao, functionName: "openMonthlyVote", args: [], label: "Open monthly vote" }
    case "vote": return { ...dao, functionName: "vote", args: [action.month, action.yes], label: action.yes ? "Vote Yes" : "Vote No" }
    case "settleVote": return { ...dao, functionName: "settle", args: [action.month], label: "Execute vote result" }
    case "claimAirdrop": return { ...dao, functionName: "claimAirdrop", args: [action.month], label: "Airdrop claim" }
    case "releaseAirdrop": return { ...dao, functionName: "releaseExpiredAirdrop", args: [action.month], label: "Release expired airdrop" }
    case "castVote": return { ...governorOf(config), functionName: "castVote", args: [action.proposalId, action.support], label: ["Vote against", "Vote for", "Abstain"][action.support] }
    case "queueProposal": case "executeProposal": return { ...governorOf(config), functionName: action.kind === "queueProposal" ? "queue" : "execute",
      args: [action.targets, action.values, action.calldatas, action.descriptionHash], label: action.kind === "queueProposal" ? "Queue proposal" : "Execute proposal" }
  }
}
export function isRejection(error: unknown): boolean {
  let e = error as { code?: number; cause?: unknown } | undefined
  for (let i = 0; e && i < 8; i++, e = e.cause as typeof e) if (e.code === 4001) return true
  return false
}
export function friendlyV4Error(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/insufficient funds/i.test(message)) return "Your wallet needs ETH on this network to pay the transaction fee."
  if (/InvalidPhase|InvalidRound|InvalidVote|NothingToClaim|AlreadyClaimed/i.test(message)) return "The onchain state changed or this action is not available yet. Refresh and try again."
  if (/InvalidSession/.test(message)) return "This wallet already mined today, or the cast was used for an earlier day. Post a new cast for today."
  if (/Locked/i.test(message)) return "Your stake has not completed its 30-day lock."
  if (/Too little received/i.test(message)) return "The price moved more than 1% since the quote. Check the new quote and try again."
  if (/GovernorAlreadyCastVote/.test(message)) return "This wallet has already voted on that proposal."
  if (/GovernorUnexpectedProposalState|GovernorNonexistentProposal/.test(message)) return "The proposal is not in the right state for that action. Refresh and try again."
  if (/fetch|HTTP|timeout|timed out|429|503/i.test(message)) return "Network data is temporarily unavailable. Refresh to try again."
  return message.split("\n")[0].slice(0, 220)
}

/** A timeout stays pending. Never invite a second withdrawal while the first is unconfirmed. */
export async function confirmV4Transaction(client: PublicClient, pending: PendingV4Tx, update: (state: TxProgress) => void,
  remember: (pending: PendingV4Tx | null) => void): Promise<boolean> {
  update({ status: "pending", hash: pending.hash, message: `${pending.label} submitted. Waiting for confirmation…` })
  try {
    let replaced = false
    const receipt = await client.waitForTransactionReceipt({ hash: pending.hash, timeout: 60_000,
      onReplaced: replacement => {
        if (replacement.reason !== "repriced") replaced = true
        else { pending = { ...pending, hash: replacement.transaction.hash }; remember(pending) }
      } })
    const transaction = await client.getTransaction({ hash: receipt.transactionHash })
    if (replaced || transaction.to?.toLowerCase() !== pending.to.toLowerCase() || transaction.from.toLowerCase() !== pending.account.toLowerCase()
      || transaction.input.toLowerCase() !== pending.data.toLowerCase() || receipt.status !== "success") {
      remember(null)
      update({ status: "error", hash: receipt.transactionHash, message: "Transaction reverted or was replaced with another action. Refresh before retrying." })
      return false
    }
    remember(null)
    update({ status: "confirmed", hash: receipt.transactionHash, message: `${pending.label} confirmed onchain.` })
    return true
  } catch {
    update({ status: "pending", hash: pending.hash, message: "Confirmation is taking longer. Check the transaction status; do not send it again." })
    return false
  }
}

/** Resolves true only after a matching successful receipt. */
export async function executeV4Action(client: PublicClient, config: V4Config, account: Address, action: V4Action,
  update: (state: TxProgress) => void, remember: (pending: PendingV4Tx | null) => void): Promise<boolean> {
  try {
    update({ status: "checking", message: "Checking contracts and wallet…" })
    await verifyV4(client, config)
    const chain = config.chainId === 84532 ? baseSepolia : base
    const provider = await ethereumProviderForChain(chain.id)
    const wallet = createWalletClient({ chain, transport: custom(provider as any) })
    const [selected] = await wallet.requestAddresses()
    if (!selected || getAddress(selected) !== getAddress(account)) throw Error("Wallet account changed. Connect the wallet again before continuing.")
    if (await wallet.getChainId() !== chain.id) throw Error("Switch the wallet to the selected Base network.")
    const send = async (call: ReturnType<typeof actionCall>) => {
      // Repeat account/network checks after an approval or wallet interaction.
      const [current] = await wallet.getAddresses()
      if (!current || getAddress(current) !== getAddress(account) || await wallet.getChainId() !== chain.id) throw Error("Wallet or network changed. Reconnect and try again.")
      const { request } = await client.simulateContract({ address: call.address, abi: call.abi, functionName: call.functionName, args: call.args, account, value: call.value })
      const data = encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args })
      update({ status: "signature", message: `Confirm ${call.label.toLowerCase()} in your wallet.` })
      const hash = await wallet.writeContract(request)
      const pending: PendingV4Tx = { hash, account, to: call.address, data, label: call.label }
      remember(pending)
      return confirmV4Transaction(client, pending, update, remember)
    }
    const call = actionCall(config, action) // validates the inputs before any approval is asked for
    if (action.kind === "addLiquidity") {
      if (action.amountToken <= 0n || action.amountEth <= 0n) throw Error("Enter an amount greater than zero.")
      if (action.amountEth > await client.getBalance({ address: account })) throw Error("Not enough ETH in your wallet for this deposit and its fee.")
    }
    if (action.kind === "swap" && action.buy && action.amountIn > await client.getBalance({ address: account })) throw Error("Not enough ETH in your wallet for this swap and its fee.")
    const bond = action.kind === "addBond" || action.kind === "registerNode"
    const lp = action.kind === "addLiquidity" || action.kind === "addCastOnly"
    if (action.kind === "stake" || bond || lp || (action.kind === "swap" && !action.buy)) {
      const amount = lp ? action.amountToken : action.kind === "swap" ? action.amountIn : action.amount
      if (amount <= 0n) throw Error("Enter an amount greater than zero.")
      const spender = lp ? action.positions : action.kind === "swap" ? action.router : bond ? config.registry : config.staking
      const [balance, allowance] = await Promise.all([
        client.readContract({ address: config.token, abi: tokenAbi, functionName: "balanceOf", args: [account] }),
        client.readContract({ address: config.token, abi: tokenAbi, functionName: "allowance", args: [account, spender] }),
      ])
      if (amount > balance) throw Error("The amount exceeds your onchain balance.")
      if (allowance < amount && !await send({ address: config.token, abi: tokenAbi, functionName: "approve", args: [spender, amount],
        label: lp ? "Exact liquidity approval" : action.kind === "swap" ? "Exact swap approval" : bond ? "Exact node bond approval" : "Exact staking approval" })) return false
    }
    return await send(call)
  } catch (error) {
    update(isRejection(error) ? { status: "idle", message: "Wallet request cancelled." } : { status: "error", message: friendlyV4Error(error) })
    return false
  }
}
