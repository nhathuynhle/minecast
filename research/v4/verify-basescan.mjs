// Publishes the deployed contracts' source on Basescan (Etherscan API v2), so each shows "Exact Match" and the
// token can then get its logo through Basescan's token update form.
//   $env:ETHERSCAN_API_KEY = "..."   # free key from etherscan.io; one key covers Base
//   node research/v4/verify-basescan.mjs research/v4/deployments/base-mainnet.json
// It rebuilds the contracts and refuses any whose bytecode differs from what was deployed. Reads only: no wallet.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { packageOpen } from './package-open.mjs'

/** One verification request per deployed contract, from the plan and a fresh build of the same sources. */
export function verificationRequests(plan, build) {
  const compiler = 'v' + build.manifest.compiler.replace(/\.Emscripten.*$/, '')
  const sourceCode = fs.readFileSync(path.join(build.directory, 'standard-input.json'), 'utf8')
  return plan.transactions.filter(tx => tx.action.startsWith('Deploy ')).map(tx => {
    const name = tx.action.slice('Deploy '.length), c = build.contracts[name]
    if (!c || !tx.data.toLowerCase().startsWith(c.bytecode.toLowerCase())) throw Error(name + ': this build does not match the deployed bytecode')
    return { name, address: tx.expectedAddress, params: { module: 'contract', action: 'verifysourcecode', codeformat: 'solidity-standard-json-input',
      sourceCode, contractaddress: tx.expectedAddress, contractname: `${c.source}:${name}`, compilerversion: compiler,
      constructorArguements: tx.data.slice(c.bytecode.length) } } // Etherscan's own spelling
  })
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const apikey = process.env.ETHERSCAN_API_KEY, planFile = process.argv[2]
  if (!apikey || !planFile) throw Error('Set ETHERSCAN_API_KEY and pass the deployment plan, e.g. research/v4/deployments/base-mainnet.json')
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8')), api = `https://api.etherscan.io/v2/api?chainid=${plan.chainId}`
  for (const { name, address, params } of verificationRequests(plan, packageOpen())) {
    const sent = await fetch(api, { method: 'POST', body: new URLSearchParams({ ...params, apikey }) }).then(r => r.json())
    if (sent.status !== '1') { // e.g. already verified; a key problem stops the run before Etherscan locks the key out
      console.log(`${name} ${address}: ${sent.result}`)
      if (/api key|too many/i.test(sent.result)) break
      continue
    }
    for (let i = 0; i < 24; i++) {
      await new Promise(r => setTimeout(r, 5000))
      const check = await fetch(`${api}&module=contract&action=checkverifystatus&guid=${sent.result}&apikey=${apikey}`).then(r => r.json())
      if (!/pending/i.test(check.result)) { console.log(`${name} ${address}: ${check.result}`); break }
    }
  }
}
