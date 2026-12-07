// Open V4 deployment on Base Sepolia (rehearsal) or Base mainnet; the RPC decides which. Three steps, so the
// irreversible finalize waits until the deployed code and addresses are checked:
//   $env:V4_RPC_URL = "https://mainnet.base.org"        # or https://sepolia.base.org
//   $env:DEPLOYER_KEYSTORE = "C:\minecast-keys\mainnet-deployer.json"   # encrypted key (research/v4/keystore.mjs); asks its password
//   # or $env:DEPLOYER_PRIVATE_KEY = "0x..."  # plain key, Base Sepolia only
//   $env:V4_DEV_WALLET = "0x..."     # receives the 21M premine and bonds the first node (testnet default: the deployer)
//   $env:V4_LAUNCH_TIME = "1796947200"  # a 00:00 UTC unix time; mainnet: required, at least 3 days and 1 hour ahead
//   $env:NODE_SIGNING_ADDRESS = "0x..." # only when the dev wallet is the deployer: finalize then bonds this worker key
//   node research/v4/deploy-open.mjs            # 1. deploy the 7 contracts and stop; rerun to resume after a failure
//   node research/v4/verify-open-deployment.mjs research/v4/build.local/deployment-plan-8453.json before-finalize
//                                               # 2. with $env:V4_READ_RPC_URL set to a different RPC provider
//   node research/v4/deploy-open.mjs finalize   # 3. re-check, then bind the distributor and the timelock for good
//   node research/v4/deploy-open.mjs activate   # only for a node bonded by this script: 3 days later, activate it
// On mainnet every sending step asks you to type 8453 first.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { createPublicClient, createWalletClient, encodeFunctionData, formatEther, getAddress, http, parseAbi, publicActions } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base, baseSepolia } from 'viem/chains'
import { packageOpen } from './package-open.mjs'
import { keystoreAccount } from './keystore.mjs'
import { prepareDeployment } from './prepare-open-deployment.mjs'
import { verifyDeployment } from './verify-open-deployment.mjs'

const env = process.env, BOND = 1_000_000n * 10n ** 18n
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2) + '\n'
const registryAbi = parseAbi(['function registerNode(address signingKey, uint256 amount)', 'function activateNode(address signingKey)',
  'function nodes(address) view returns (address operator, uint64 readyAt, uint64 startDay, uint64 endDay, uint208 weight, bool activated, bool slashed, bool withdrawn)'])
const tokenAbi = parseAbi(['function approve(address spender, uint256 amount) returns (bool)'])

if (!env.V4_RPC_URL || !(env.DEPLOYER_KEYSTORE || env.DEPLOYER_PRIVATE_KEY)) throw Error('Set V4_RPC_URL and DEPLOYER_KEYSTORE (or DEPLOYER_PRIVATE_KEY on testnet)')
const chain = { [base.id]: base, [baseSepolia.id]: baseSepolia }[await createPublicClient({ transport: http(env.V4_RPC_URL) }).getChainId()]
if (!chain) throw Error('V4_RPC_URL must be Base (8453) or Base Sepolia (84532)')
const mainnet = chain.id === base.id
if (mainnet && !env.DEPLOYER_KEYSTORE) throw Error('Mainnet deploys only from an encrypted DEPLOYER_KEYSTORE, never a plain key')
if (mainnet && !(env.V4_DEV_WALLET && env.V4_LAUNCH_TIME)) throw Error('Mainnet needs an explicit V4_DEV_WALLET and V4_LAUNCH_TIME')
const account = env.DEPLOYER_KEYSTORE ? await keystoreAccount(env.DEPLOYER_KEYSTORE) : privateKeyToAccount(env.DEPLOYER_PRIVATE_KEY.trim())
const client = createWalletClient({ account, chain, transport: http(env.V4_RPC_URL) }).extend(publicActions)
const planFile = path.resolve(`research/v4/build.local/deployment-plan-${chain.id}.json`)
const nodeKey = env.NODE_SIGNING_ADDRESS && getAddress(env.NODE_SIGNING_ADDRESS.trim())
if (nodeKey === account.address) throw Error('NODE_SIGNING_ADDRESS must be a different key from the deployer')

async function confirm(question) {
  if (!mainnet) return
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await prompt.question(question + '\nType 8453 to send it on Base mainnet: ')
  prompt.close()
  if (answer.trim() !== '8453') throw Error('Stopped; nothing was sent')
}
async function send(label, request) {
  const gas = await client.estimateGas({ account, ...request })
  const hash = await client.sendTransaction({ ...request, gas: gas + gas / 5n })
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw Error(label + ' reverted: ' + hash)
  console.log('ok  ' + label + '  ' + hash)
  return receipt
}
const readPlan = () => JSON.parse(fs.readFileSync(planFile, 'utf8'))

if (process.argv[2] === 'activate') {
  if (!nodeKey) throw Error('Set NODE_SIGNING_ADDRESS')
  const registry = readPlan().addresses.MineCastNodeRegistryV4
  const [, readyAt] = await client.readContract({ address: registry, abi: registryAbi, functionName: 'nodes', args: [nodeKey] })
  const { timestamp } = await client.getBlock()
  if (timestamp < readyAt) throw Error('Node is ready at ' + new Date(Number(readyAt) * 1000).toISOString())
  await confirm('Activate node ' + nodeKey)
  await send('activateNode', { to: registry, data: encode(registryAbi, 'activateNode', [nodeKey]) })
  process.exit(0)
}

if (process.argv[2] === 'finalize') {
  const plan = readPlan(), bundle = packageOpen(), a = plan.addresses
  if (plan.deployer !== account.address) throw Error('Finalize from the deployer ' + plan.deployer)
  console.log(json(await verifyDeployment(client, plan, bundle.contracts, false)))
  await confirm(`Irreversibly finalize: distributor ${a.MineCastOpenDistributorV4}, governance timelock ${a.TimelockController}.`)
  const tx = plan.transactions.at(-1)
  await send('finalizeDistributor', { to: tx.to, data: tx.data, value: 0n })
  console.log(json(await verifyDeployment(client, plan, bundle.contracts)))
  if (nodeKey && plan.devWallet === account.address) {
    await send('approve 1M bond', { to: a.TokenCastOpenV4, data: encode(tokenAbi, 'approve', [a.MineCastNodeRegistryV4, BOND]) })
    await send('registerNode', { to: a.MineCastNodeRegistryV4, data: encode(registryAbi, 'registerNode', [nodeKey, BOND]) })
    const [, readyAt] = await client.readContract({ address: a.MineCastNodeRegistryV4, abi: registryAbi, functionName: 'nodes', args: [nodeKey] })
    console.log('Node can be activated after ' + new Date(Number(readyAt) * 1000).toISOString() + ': node research/v4/deploy-open.mjs activate')
  } else console.log(`Register the first node from the dev wallet ${plan.devWallet} (Network tab > Run a node) before `
    + new Date((plan.launchTime - 3 * 86400) * 1000).toISOString() + ', so it counts from launch.')
  printEnv(a)
  process.exit(0)
}

// An unfinished deployment of this chain is resumed (each contract already on chain is skipped), never replaced.
const old = fs.existsSync(planFile) ? readPlan() : null
const resume = old && old.deployer === account.address && env.V4_NEW_DEPLOYMENT !== '1' && await client.getCode({ address: old.addresses.TokenCastOpenV4 })
const bundle = packageOpen(), now = Math.floor(Date.now() / 1000)
const plan = resume ? old : prepareDeployment({ chainId: chain.id, deployer: account.address,
  devWallet: getAddress(env.V4_DEV_WALLET?.trim() || account.address),
  launchTime: Number(env.V4_LAUNCH_TIME || (Math.floor(now / 86400) + 1) * 86400),
  pendingNonce: await client.getTransactionCount({ address: account.address, blockTag: 'pending' }) }, bundle.contracts, now)
if (plan.launchTime - now < 1800) throw Error('Launch is under 30 minutes away; set V4_LAUNCH_TIME to a later 00:00 UTC')
console.log(`${resume ? 'Resuming' : 'New'} deployment on ${chain.name}: deployer ${account.address} (${formatEther(await client.getBalance({ address: account.address }))} ETH)`
  + `, dev wallet ${plan.devWallet}, launch ${new Date(plan.launchTime * 1000).toISOString()}`)
await confirm(`Deploy the 7 MineCast contracts. The dev wallet above receives the 21M premine; launch and dev wallet can never change.`)
if (old && !resume) fs.renameSync(planFile, planFile.replace(/\.json$/, `-${old.addresses.TokenCastOpenV4}.json`)) // keep the earlier record
fs.writeFileSync(planFile, json(plan))
for (const tx of plan.transactions.slice(0, -1)) {
  if (await client.getCode({ address: tx.expectedAddress })) { console.log('skip ' + tx.action + ' (already deployed)'); continue }
  const receipt = await send(tx.action, { to: tx.to, data: tx.data, nonce: tx.nonce, value: 0n })
  if (getAddress(receipt.contractAddress) !== tx.expectedAddress) throw Error(tx.action + ' landed at an unexpected address')
}
console.log(json(await verifyDeployment(client, plan, bundle.contracts, false)))
console.log(`Deployed, not finalized. Plan: ${planFile}\nCheck it with another RPC and on Basescan, then: node research/v4/deploy-open.mjs finalize`)

function printEnv(a) {
  console.log(`\n# App build (Vercel)\nVITE_MINING_PROTOCOL=v4\nVITE_V4_CHAIN_ID=${chain.id}\nVITE_V4_RPC_URL=${env.V4_RPC_URL}
VITE_V4_TOKEN_ADDRESS=${a.TokenCastOpenV4}\nVITE_V4_DISTRIBUTOR_ADDRESS=${a.MineCastOpenDistributorV4}\nVITE_V4_STAKING_ADDRESS=${a.MineCastOpenStakingV4}
VITE_V4_DAO_ADDRESS=${a.MineCastOpenDaoV4}\nVITE_V4_REGISTRY_ADDRESS=${a.MineCastNodeRegistryV4}\nVITE_V4_GOVERNOR_ADDRESS=${a.MineCastGovernorV4}
# Server (Vercel)\nV4_CHAIN_ID=${chain.id}\nV4_RPC_URL=${env.V4_RPC_URL}\nV4_TOKEN_ADDRESS=${a.TokenCastOpenV4}\nV4_DISTRIBUTOR_ADDRESS=${a.MineCastOpenDistributorV4}
V4_STAKING_ADDRESS=${a.MineCastOpenStakingV4}\nV4_DAO_ADDRESS=${a.MineCastOpenDaoV4}\nV4_REGISTRY_ADDRESS=${a.MineCastNodeRegistryV4}
# Worker (VPS)\nV4_CHAIN_ID=${chain.id}\nV4_DISTRIBUTOR_ADDRESS=${a.MineCastOpenDistributorV4}\nV4_RPC_URL=${env.V4_RPC_URL}
# Also: governor ${a.MineCastGovernorV4}, timelock ${a.TimelockController}`)
}
function encode(abi, functionName, args) { return encodeFunctionData({ abi, functionName, args }) }
