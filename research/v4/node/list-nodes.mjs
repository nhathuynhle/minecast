// Internal view of every node in the network: signing key, operator, bond and share of the counted total.
// On the VPS:  cd ~/minecast && set -a && . ~/node.env && set +a && node research/v4/node/list-nodes.mjs
// Needs V4_RPC_URL and V4_DISTRIBUTOR_ADDRESS (both already in node.env).
import { createPublicClient, formatEther, getAddress, http, parseAbi } from 'viem'

const abi = parseAbi([
  'function registry() view returns (address)',
  'function token() view returns (address)',
  'function currentDay() view returns (uint256)',
  'function keyCount() view returns (uint256)',
  'function keyAt(uint256 index) view returns (address)',
  'function nodes(address) view returns (address operator, uint64 readyAt, uint64 startDay, uint64 endDay, uint208 weight, bool activated, bool slashed, bool withdrawn)',
  'function pendingBond(address signingKey) view returns (uint256)',
  'function totalWeightAt(uint256 day) view returns (uint256)',
])
const env = name => { if (!process.env[name]) throw Error('Missing ' + name); return process.env[name] }
const client = createPublicClient({ transport: http(env('V4_RPC_URL')) })
const read = (address, functionName, args = []) => client.readContract({ address, abi, functionName, args })
const distributor = getAddress(env('V4_DISTRIBUTOR_ADDRESS'))
const [registry, token] = await Promise.all([read(distributor, 'registry'), read(distributor, 'token')])
const count = await read(registry, 'keyCount').catch(() => null)
if (count === null) throw Error('This registry has no node list (deployed before 2026-12-05). Look up its Registered events on the explorer instead.')
const total = await read(registry, 'totalWeightAt', [await read(token, 'currentDay')])
const cast = wei => Number(formatEther(wei)).toLocaleString('en-US', { maximumFractionDigits: 0 })
const rows = []
for (let i = 0n; i < count; i++) {
  const key = await read(registry, 'keyAt', [i])
  const [operator, , , endDay, weight, activated, slashed, withdrawn] = await read(registry, 'nodes', [key])
  if (withdrawn) continue // rotated out or already paid back
  const pending = await read(registry, 'pendingBond', [key])
  const status = slashed ? 'slashed' : endDay !== 2n ** 64n - 1n ? 'stopped' : activated ? 'counting' : 'starting'
  const share = status === 'counting' && total > 0n ? `${(Number(weight * 1000n / total) / 10).toFixed(1)}%` : ''
  rows.push({ key, operator, bond: cast(weight), waiting: cast(pending), status, share })
}
console.table(rows)
console.log(`counted total today: ${cast(total)} CAST; more than 2/3 certifies a report`)
