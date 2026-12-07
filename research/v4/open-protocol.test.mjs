import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createTestClient, http, publicActions, walletActions, parseEther, keccak256, toHex, zeroAddress, zeroHash, getAddress, getContractAddress, encodeFunctionData, parseAbi } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { foundry } from 'viem/chains'
import { compileOpen } from './compile-open.mjs'
import { prepareDeployment, GOVERNANCE_DELAY } from './prepare-open-deployment.mjs'
import { verifyDeployment } from './verify-open-deployment.mjs'
import { buildOpenReport, openDigest, typedReport, weightOf } from './open-report.mjs'
import { miningPoolForDay, lifetimeCeilingAfterDays, MAX_SUPPLY, DEV_PREMINE } from './node/bootstrap-model.mjs'
import { commitmentOf, processDay, runPass } from './node/open-worker.mjs'
import { keep } from './node/keeper.mjs'
import { buildProposal } from './governance.mjs'

const DAY = 86400n, HOUR = 3600n, COMMIT = 1800n, REVIEW = HOUR, launch = 1893456000n, unit = parseEther('1'), minBond = parseEther('1000000')
const hash = text => keccak256(toHex(text))
async function startChain(t) {
  const child = spawn(process.env.ANVIL_BIN || 'anvil', ['--host', '127.0.0.1', '--port', '0',
    '--timestamp', String(launch - 14n * DAY), '--hardfork', 'cancun'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(() => child.kill())
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(Error('Anvil startup timed out')) }, 15000)
    child.once('error', e => { clearTimeout(timer); reject(e) })
    child.once('exit', code => { clearTimeout(timer); reject(Error('Anvil exited: ' + code)) })
    createInterface({ input: child.stdout }).on('line', line => {
      const match = /Listening on (127\.0\.0\.1:\d+)/.exec(line)
      if (match) { clearTimeout(timer); resolve('http://' + match[1]) }
    })
  })
  return createTestClient({ chain: foundry, mode: 'anvil', transport: http(url), pollingInterval: 10,
    cacheTime: 0 }).extend(publicActions).extend(walletActions)
}

test('Open V4: real stake quorum, full allocation publication, staking and DAO', async t => {
  const artifacts = Object.assign({}, ...Object.values(compileOpen().contracts))
  const c = await startChain(t)
  const [admin, alice, bob, carol, outsider] = await c.getAddresses()
  const keys = Array.from({ length: 4 }, () => privateKeyToAccount(generatePrivateKey()))
  const read = (contract, functionName, args = []) => c.readContract({ ...contract, functionName, args })
  const same = (a, b) => assert.equal(String(a).toLowerCase(), String(b).toLowerCase())
  async function deploy(name, args) {
    const a = artifacts[name]
    const tx = await c.deployContract({ account: admin, abi: a.abi, bytecode: '0x' + a.evm.bytecode.object, args })
    const r = await c.waitForTransactionReceipt({ hash: tx }); assert.equal(r.status, 'success', name)
    return { address: r.contractAddress, abi: a.abi }
  }
  async function send(contract, functionName, args = [], account = admin) {
    const request = { ...contract, functionName, args, account }
    const gas = await c.estimateContractGas(request)
    const tx = await c.writeContract({ ...request, gas: gas + gas / 5n + 10000n })
    const r = await c.waitForTransactionReceipt({ hash: tx })
    assert.equal(r.status, 'success', functionName)
    return r
  }
  async function denied(contract, functionName, args = [], account = outsider, error) {
    await assert.rejects(c.simulateContract({ ...contract, functionName, args, account }), e => {
      if (error) assert.match(e.message, new RegExp(error)); return true
    })
  }
  async function at(timestamp) { await c.setNextBlockTimestamp({ timestamp }); await c.mine({ blocks: 1 }) }
  const now = async () => (await c.getBlock()).timestamp
  const token = await deploy('TokenCastOpenV4', [admin, admin, launch])
  const registry = await deploy('MineCastNodeRegistryV4', [token.address])
  const staking = await deploy('MineCastOpenStakingV4', [token.address])
  // The timelock's only proposer is the governor deployed three transactions later.
  const governorAt = getContractAddress({ from: admin, nonce: BigInt(await c.getTransactionCount({ address: admin }) + 3) })
  const timelock = await deploy('TimelockController', [GOVERNANCE_DELAY, [governorAt], [zeroAddress], zeroAddress])
  const dao = await deploy('MineCastOpenDaoV4', [token.address, staking.address])
  const mining = await deploy('MineCastOpenDistributorV4', [token.address, registry.address, staking.address, dao.address])
  const governor = await deploy('MineCastGovernorV4', [staking.address, timelock.address, registry.address, 10, 50])
  same(governor.address, governorAt)
  await send(token, 'finalizeDistributor', [mining.address, timelock.address])
  async function bond(key, who = admin, amount = minBond) {
    await send(token, 'approve', [registry.address, amount], who)
    await send(registry, 'registerNode', [key.address, amount], who)
  }
  await bond(keys[0])
  await denied(registry, 'activateNode', [keys[0].address], admin, 'InvalidPhase')
  await at(launch - 6n * DAY)
  await send(registry, 'activateNode', [keys[0].address], outsider)
  let checkpoint = await c.snapshot()
  async function scenario(name, fn) {
    await t.test(name, async () => {
      await c.revert({ id: checkpoint }); checkpoint = await c.snapshot()
      await fn()
    })
  }
  const castOf = (fid, day) => toHex(BigInt(fid) + day * 1000000n, { size: 20 })
  // Miners open their sessions onchain; entries carry the exact recorded start time and cast.
  async function mineDay(day = 0n, specs = [[1, alice], [2, bob]]) {
    const start = launch + day * DAY + 100n
    if (await now() >= start - 100n + DAY) throw Error('mineDay ' + day + ' is already over')
    if (await now() < start) await at(start)
    const entries = []
    // Default engagement 4 (factor 2): 2,000 followers then weigh x10. Specs: [fid, wallet, followers, nodeKey, castHash, inviter, engagement]
    for (const [fid, wallet, followers = 2000n, nodeKey = zeroAddress, castHash = castOf(fid, day), inviter, engagement = 4n] of specs) {
      if (inviter) await send(mining, 'startMiningAndClaim', [BigInt(fid), castHash, [], inviter], wallet)
      else await send(mining, 'startMining', [BigInt(fid), castHash], wallet)
      const [, , invites, startedAt, level] = await read(mining, 'sessions', [day, wallet])
      entries.push({ fid: BigInt(fid), wallet, followers, engagement, nodeWork: nodeKey !== zeroAddress, castHash, startedAt, nodeKey, level, invites })
    }
    return entries
  }
  async function report(day = 0n, entries, sourceHash) {
    entries ??= await mineDay(day)
    sourceHash ??= await read(mining, 'sessionsHash', [day])
    return buildOpenReport({ chainId: 31337, distributor: mining.address, launchTime: launch, day, entries, sourceHash })
  }
  const sig = (key, r, chainId = 31337, distributor = mining.address) => key.signTypedData(typedReport(chainId, distributor, r))
  async function submit(bundle, signers = [keys[0]]) {
    return send(mining, 'submitSignatures', [bundle.report, signers.map(k => k.address),
      await Promise.all(signers.map(k => sig(k, bundle.report)))], outsider)
  }
  const saltOf = key => keccak256(key.address) // tests use a known salt; the worker draws a random one
  async function commit(bundle, signer) {
    await c.setBalance({ address: signer.address, value: parseEther('1') })
    await send(mining, 'commitReport', [bundle.report.day, commitmentOf(openDigest(31337, mining.address, bundle.report), signer.address, saltOf(signer))], signer)
  }
  const revealOne = (bundle, signer) => send(mining, 'revealCommitment', [bundle.report.day, openDigest(31337, mining.address, bundle.report), saltOf(signer)], signer)
  // Phase 1 of the report's day: the given keys commit to it, then time moves to the start of phase 2.
  async function reveal(bundle, signers = [keys[0]]) {
    const open = launch + (bundle.report.day + 1n) * DAY // the cohort close
    if (await now() >= open + COMMIT) throw Error('commit phase of day ' + bundle.report.day + ' is over')
    if (await now() < open) await at(open)
    for (const k of signers) await commit(bundle, k)
    await at(open + COMMIT)
    for (const k of signers) await revealOne(bundle, k) // phase 2 starts with the salted commitments opened
  }
  async function certify(bundle, signers = [keys[0]]) {
    await reveal(bundle, signers)
    await submit(bundle, signers)
    for (let i = 0; i < bundle.entries.length; i += 100) {
      await send(mining, 'publishAllocations', [bundle.report.day, bundle.entries.slice(i, i + 100), bundle.proofs.slice(i, i + 100)], outsider)
    }
  }
  async function activate(bundle, signers = [keys[0]]) {
    await certify(bundle, signers)
    await at(await now() + REVIEW)
    await send(mining, 'activateDay', [bundle.report.day], outsider)
  }
  // 100k followers and 100 engaged accounts is the x100 base: exactly 1% of the pool each under the 10,000-unit total-weight floor.
  async function initialClaims(r) {
    r ??= await report(0n, await mineDay(0n, [[1, alice, 100000n, zeroAddress, undefined, undefined, 100n], [2, bob, 100000n, zeroAddress, undefined, undefined, 100n]])); await activate(r)
    await send(mining, 'claim', [r.report.day], alice); await send(mining, 'claim', [r.report.day], bob)
    return r
  }

  await scenario('immutable lifetime/day caps and 21M premine match integer model; logo metadata is onchain', async () => {
    assert.equal(await read(token, 'totalSupply'), DEV_PREMINE)
    const uri = await read(token, 'contractURI'), prefix = 'data:application/json;base64,'
    assert.ok(uri.startsWith(prefix))
    const meta = JSON.parse(Buffer.from(uri.slice(prefix.length), 'base64').toString('utf8'))
    assert.equal(meta.name, 'TOKENCAST'); assert.equal(meta.symbol, 'CAST'); assert.match(meta.description, /0\.1% dev premine/)
    assert.equal(Buffer.from(meta.image.replace('data:image/svg+xml;base64,', ''), 'base64').toString('utf8'),
      fs.readFileSync('public/minecast-logo.svg', 'utf8').trim())
    assert.equal(await read(token, 'bootstrapAdmin'), zeroAddress)
    assert.equal(await read(token, 'MAX_SUPPLY'), MAX_SUPPLY)
    await denied(token, 'finalizeDistributor', [mining.address, timelock.address], admin, 'AlreadyFinalized')
    await denied(token, 'scheduleDistributor', [mining.address, 31n], admin, 'Unauthorized')
    same(await read(token, 'distributor'), mining.address); same(await read(token, 'governance'), timelock.address)
    await denied(token, 'issue', [0n, alice, 1n], admin, 'Unauthorized')
    for (const d of [0n, 1n, 29n, 138n, 365n, 919n, 3650n, 12000n, 2n ** 256n - 1n]) {
      assert.equal(await read(token, 'dailyEmissionForDay', [d]), miningPoolForDay(d))
      assert.equal(await read(token, 'releasedSupplyAfterDays', [d]), lifetimeCeilingAfterDays(d))
    }
    await send(token, 'burn', [unit])
    assert.equal(await read(token, 'cumulativeMinted'), DEV_PREMINE)
  })

  await scenario('unsigned deployment plan executes with exact addresses; read-only verifier rejects mismatches', async () => {
    const bundled = Object.fromEntries(Object.entries(artifacts).map(([name, a]) => [name, {
      abi: a.abi, bytecode: '0x' + a.evm.bytecode.object, runtimeTemplate: '0x' + a.evm.deployedBytecode.object,
      immutableReferences: a.evm.deployedBytecode.immutableReferences,
    }]))
    const config = { chainId: 31337, deployer: admin, devWallet: alice,
      launchTime: Number((await now() / DAY + 15n) * DAY), pendingNonce: await c.getTransactionCount({ address: admin, blockTag: 'pending' }) }
    const currentTime = Number(await now())
    assert.throws(() => prepareDeployment({ ...config, devWallet: zeroAddress }, bundled, currentTime), /nonzero/)
    assert.throws(() => prepareDeployment({ ...config, launchTime: currentTime + 86400 }, bundled, currentTime), /3 days and 1 hour/)
    assert.throws(() => prepareDeployment({ ...config, launchTime: currentTime + 3 * 86400 + 3600 }, bundled, currentTime), /3 days and 1 hour/)
    assert.throws(() => prepareDeployment({ ...config, launchTime: config.launchTime + 3600 }, bundled, currentTime), /00:00 UTC/)
    const plan = prepareDeployment(config, bundled, currentTime)
    for (const [i, tx] of plan.transactions.entries()) {
      if (i === plan.transactions.length - 1) { // the deploy script stops here until the deployment is checked
        assert.equal((await verifyDeployment(c, plan, bundled, false)).finalized, false)
        await assert.rejects(verifyDeployment(c, plan, bundled), /bootstrap admin/)
      }
      const request = { account: admin, to: tx.to, data: tx.data, value: 0n, nonce: tx.nonce }
      const gas = await c.estimateGas(request)
      const hash = await c.sendTransaction({ ...request, gas: gas + gas / 5n })
      const receipt = await c.waitForTransactionReceipt({ hash }); assert.equal(receipt.status, 'success')
      if (tx.expectedAddress) assert.equal(receipt.contractAddress.toLowerCase(), tx.expectedAddress.toLowerCase())
    }
    const verified = await verifyDeployment(c, plan, bundled)
    assert.equal(verified.runtimeAndBindingsMatch, true); assert.equal(verified.enoughActiveBond, false)
    await assert.rejects(verifyDeployment(c, plan, bundled, false), /bootstrap admin/)
    await assert.rejects(verifyDeployment(c, { ...plan, chainId: 8453 }, bundled), /chain ID/)
    await assert.rejects(verifyDeployment(c, { ...plan, devWallet: bob }, bundled), /dev wallet/)
    await assert.rejects(verifyDeployment(c, { ...plan, addresses: { ...plan.addresses, MineCastOpenDistributorV4: token.address } }, bundled), /runtime/)
    await assert.rejects(verifyDeployment(c, { ...plan, governanceDelay: 1n }, bundled), /timelock delay/)
  })

  await scenario('boost boundary differential fuzz: 2k+node=30, invites inside the x100 cap, burn up to the x200 ceiling', async () => {
    let seed = 7n
    const rand = n => { seed = (seed * 1664525n + 1013904223n) % 2n ** 32n; return seed % n }
    const counts = [0n, 9n, 99n, 100n, 499n, 500n, 999n, 1000n, 1999n, 2000n, 4999n, 5000n, 9999n, 10000n, 25000n, 50000n, 100000n]
    const engaged = [0n, 1n, 3n, 4n, 8n, 9n, 15n, 16n, 24n, 25n, 35n, 36n, 48n, 49n, 63n, 64n, 80n, 81n, 99n, 100n, 5000n]
    for (let i = 0; i < 32; i++) { counts.push(rand(200000n)); engaged.push(rand(150n)) }
    for (const followers of counts) for (const engagement of engaged) {
      const nodeWork = rand(2n) === 1n, invites = Number(rand(12n)), level = Number(rand(10n))
      assert.equal(await read(mining, 'miningWeight', [followers, engagement, nodeWork, BigInt(Math.min(invites, 10)), BigInt(level)]),
        weightOf({ followers, engagement, nodeWork, invites: Math.min(invites, 10), level }))
    }
    assert.equal(await read(mining, 'miningWeight', [2000n, 4n, true, 0n, 0n]), 1500n) // weights are in fiftieths: x30
    assert.equal(await read(mining, 'miningWeight', [2000n, 4n, false, 10n, 0n]), 1000n) // 10 invites: x2
    assert.equal(await read(mining, 'miningWeight', [100000n, 100n, false, 10n, 0n]), 5000n) // invites never pass x100
    assert.equal(await read(mining, 'miningWeight', [100000n, 100n, true, 0n, 5n]), 10000n) // burn L5 reaches x200
    assert.equal(await read(mining, 'miningWeight', [100000n, 100n, true, 0n, 9n]), 10000n) // ...and nothing passes it
    assert.equal(await read(mining, 'miningWeight', [10000n, 25n, false, 0n, 9n]), 4900n) // x35 base keeps the full x2.8
    assert.equal(await read(mining, 'miningWeight', [100000n, 0n, true, 10n, 9n]), 0n) // no engagement: nothing, however large
    assert.equal(await read(mining, 'miningWeight', [0n, 1n, false, 0n, 0n]), 50n) // smallest paid weight: x1
    assert.equal(await read(mining, 'miningWeight', [0n, 10n ** 18n, false, 0n, 0n]), 500n) // engagement stops at x10
  })

  await scenario('bond admission, key uniqueness, delayed activation, escrow ownership', async () => {
    await denied(registry, 'registerNode', [keys[1].address, minBond - 1n], admin, 'InvalidNode')
    await denied(registry, 'registerNode', [keys[0].address, minBond], admin, 'InvalidNode')
    await denied(registry, 'requestExit', [keys[0].address], alice, 'Unauthorized')
    await bond(keys[1]); await denied(registry, 'activateNode', [keys[1].address], admin, 'InvalidPhase')
    await at(launch + 2n * DAY); await send(registry, 'activateNode', [keys[1].address])
    assert.equal(await read(registry, 'totalWeightAt', [2n]), minBond)
    assert.equal(await read(registry, 'totalWeightAt', [3n]), 2n * minBond)
    assert.equal(await read(registry, 'totalEscrowed'), 2n * minBond)
    assert.equal(await read(token, 'balanceOf', [registry.address]), 2n * minBond)
    assert.deepEqual(await read(registry, 'keysOf', [admin]), [keys[0].address, keys[1].address])
    assert.equal(await read(registry, 'keyCount'), 2n); same(await read(registry, 'keyAt', [1n]), keys[1].address)
  })

  await scenario('one node grows: an addition waits the join delay, counts from the next day, never changes a past day', async () => {
    const add = minBond / 2n
    await send(token, 'approve', [registry.address, add], admin)
    await denied(registry, 'addBond', [keys[0].address, add], alice, 'Unauthorized')
    await denied(registry, 'addBond', [keys[0].address, 0n], admin, 'InvalidPhase')
    await denied(registry, 'addBond', [keys[1].address, add], admin, 'Unauthorized') // not registered
    await at(launch + DAY + 100n); await send(registry, 'addBond', [keys[0].address, add], admin)
    assert.equal(await read(registry, 'pendingBond', [keys[0].address]), add)
    assert.equal(await read(registry, 'totalEscrowed'), minBond + add)
    await denied(registry, 'activateBond', [keys[0].address], outsider, 'InvalidPhase') // the 3-day wait applies
    await at(await read(registry, 'pendingBondReadyAt', [keys[0].address]))
    await send(registry, 'activateBond', [keys[0].address], outsider) // anyone may count it, from day 5
    for (const [day, weight] of [[1n, minBond], [4n, minBond], [5n, minBond + add]]) {
      assert.equal(await read(registry, 'weightAt', [keys[0].address, day]), weight)
      assert.equal(await read(registry, 'totalWeightAt', [day]), weight)
    }
    assert.equal((await read(registry, 'nodes', [keys[0].address]))[4], minBond + add)
    await denied(registry, 'activateBond', [keys[0].address], outsider, 'InvalidPhase') // nothing left to count
    // An addition that never counted still returns with the escrow.
    await send(token, 'approve', [registry.address, 1n], admin); await send(registry, 'addBond', [keys[0].address, 1n], admin)
    await send(registry, 'requestExit', [keys[0].address], admin)
    await denied(registry, 'activateBond', [keys[0].address], outsider, 'InvalidPhase')
    await at(await read(registry, 'withdrawAt', [keys[0].address]))
    const before = await read(token, 'balanceOf', [admin])
    await send(registry, 'withdrawNode', [keys[0].address], admin)
    assert.equal(await read(token, 'balanceOf', [admin]), before + minBond + add + 1n)
    assert.equal(await read(registry, 'totalEscrowed'), 0n)
  })

  await scenario('a key rotation carries an addition that has not counted yet', async () => {
    await send(token, 'approve', [registry.address, 5n], admin); await send(registry, 'addBond', [keys[0].address, 5n], admin)
    await send(registry, 'rotateKey', [keys[0].address, keys[3].address], admin)
    assert.equal(await read(registry, 'pendingBond', [keys[0].address]), 0n)
    assert.equal(await read(registry, 'pendingBond', [keys[3].address]), 5n)
    await at(await read(registry, 'pendingBondReadyAt', [keys[3].address]))
    await send(registry, 'activateBond', [keys[3].address], outsider)
    assert.equal((await read(registry, 'nodes', [keys[3].address]))[4], minBond + 5n)
    assert.equal(await read(registry, 'weightAt', [keys[3].address, 0n]), minBond + 5n)
    assert.equal(await read(registry, 'keyCount'), 2n); same(await read(registry, 'keyAt', [1n]), keys[3].address) // rotated-in keys are listed
  })

  await scenario('sessions are opened onchain: one per wallet per UTC day, reports bound to the exact list', async () => {
    await denied(mining, 'startMining', [1n, castOf(1, 0n)], alice, 'InvalidSession')
    const [a] = await mineDay(0n, [[1, alice]])
    await denied(mining, 'startMining', [5n, castOf(5, 0n)], alice, 'InvalidSession')
    await denied(mining, 'startMining', [0n, castOf(9, 0n)], bob, 'InvalidSession')
    await denied(mining, 'startMining', [9n, toHex(0n, { size: 20 })], bob, 'InvalidSession')
    assert.equal(await read(mining, 'sessionCount', [0n]), 1n); same(await read(mining, 'sessionWallet', [0n, 0n]), alice)
    await at(launch + DAY - 1n); await denied(mining, 'startMining', [1n, castOf(1, 1n)], alice, 'InvalidSession') // same cohort
    await at(launch + DAY); await send(mining, 'startMining', [1n, castOf(1, 1n)], alice) // the next cohort opens at 00:00 UTC
    assert.equal((await read(mining, 'sessions', [1n, alice]))[3], launch + DAY)
    const fake = { ...a, fid: 2n, wallet: carol, castHash: castOf(2, 0n) } // no onchain session behind it
    const bad = await report(0n, [a], hash('not the session list')), r = await report(0n, [a, fake])
    await reveal(r)
    await assert.rejects(submit(bad), /InvalidReport/)
    await submit(r)
    await send(mining, 'publishAllocations', [0n, [r.entries[0]], [r.proofs[0]]])
    await denied(mining, 'publishAllocations', [0n, [r.entries[1]], [r.proofs[1]]], outsider, 'InvalidAllocation')
  })

  await scenario('one-node bootstrap, EIP712 replay protection, duplicates and early results', async () => {
    const r = await report()
    assert.equal(openDigest(31337, mining.address, r.report), await read(mining, 'reportDigest', [r.report]))
    await denied(mining, 'submitSignatures', [r.report, [keys[0].address], [await sig(keys[0], r.report)]], admin, 'InvalidPhase')
    await reveal(r)
    for (const [chain, address] of [[8453, mining.address], [31337, token.address]]) {
      await denied(mining, 'submitSignatures', [r.report, [keys[0].address], [await sig(keys[0], r.report, chain, address)]], admin, 'InvalidSignature')
    }
    await submit(r)
    const certificate = await read(mining, 'certificate', [openDigest(31337, mining.address, r.report)])
    assert.equal(certificate[0], minBond); assert.ok(certificate[1] > 0n)
    assert.equal(await read(mining, 'committedWeight', [openDigest(31337, mining.address, r.report)]), minBond)
    await assert.rejects(submit(r), /DuplicateSigner/)
    await denied(mining, 'activateDay', [0n], admin, 'InvalidPhase')
  })

  await scenario('full onchain publication is mandatory; claims need no downloaded proof', async () => {
    const r = await report(); await reveal(r); await submit(r)
    await send(mining, 'publishAllocations', [0n, [r.entries[0]], [r.proofs[0]]])
    await at(await now() + 2n * DAY)
    await denied(mining, 'activateDay', [0n], admin, 'InvalidPhase')
    await denied(mining, 'claim', [0n], alice, 'InvalidPhase') // a claim cannot open a day that is not ready either
    await send(mining, 'publishAllocations', [0n, [r.entries[1]], [r.proofs[1]]])
    // No keeper: the first claim of a ready day opens its claim window and pays out its surplus.
    assert.equal((await read(mining, 'dayInfo', [0n])).claimEnd, 0n)
    const before = await read(token, 'balanceOf', [alice])
    await send(mining, 'claim', [0n], alice)
    assert.equal(await read(token, 'balanceOf', [alice]), before + r.amounts[0])
    assert.ok((await read(mining, 'dayInfo', [0n])).claimEnd > 0n)
    await denied(mining, 'activateDay', [0n], admin, 'InvalidPhase')
    await denied(mining, 'claim', [0n], alice, 'InvalidPhase')
    await denied(mining, 'claim', [0n], outsider, 'InvalidPhase')
    assert.equal(await read(mining, 'claimedByMonth', [203001n, alice]), r.amounts[0])
  })

  await scenario('worker signs once from its journal, then relays, publishes and activates', async () => {
    const input = { day: 0n, launchTime: launch, entries: await mineDay(0n), sourceHash: await read(mining, 'sessionsHash', [0n]) }
    const ctx = { client: c, account: keys[0], distributor: mining.address,
      dir: fs.mkdtempSync(path.join(os.tmpdir(), 'minecast-journal-')), collect: async () => input }
    await c.setBalance({ address: keys[0].address, value: parseEther('10') })
    await at(launch + DAY - 1n) // the cohort is still open
    assert.match(await processDay(ctx, 0n, launch, await now()), /not signing/)
    await at(launch + DAY) // 00:00 UTC close, phase 1: commit only, nothing visible to peers yet
    const wrongBuild = { ...ctx, client: { ...c, chain: { ...c.chain, id: 8453 } } } // digest the distributor would reject
    await assert.rejects(processDay(wrongBuild, 0n, launch, await now()), /does not match the deployed TokenCast V4/)
    assert.deepEqual(fs.readdirSync(ctx.dir), [])
    assert.match(await processDay(ctx, 0n, launch, await now()), /committed/)
    assert.notEqual(await read(mining, 'commitments', [0n, keys[0].address]), zeroHash)
    assert.equal(await read(mining, 'announcementCount', [0n]), 0n)
    await at(launch + DAY + COMMIT) // phase 2 after 30 minutes: open the salted commitment first...
    assert.match(await processDay(ctx, 0n, launch, await now()), /revealed our commitment/)
    assert.notEqual(await read(mining, 'revealedDigest', [0n, keys[0].address]), zeroHash)
    await denied(mining, 'commitReport', [0n, zeroHash.slice(0, -1) + '1'], keys[1].address, 'InvalidPhase') // ...which closes commits
    assert.equal(await processDay(ctx, 0n, launch, await now()), 'waiting for review') // ...then announce, sign, relay
    assert.equal(await read(mining, 'announcementCount', [0n]), 1n) // published before signing, for peers to adopt
    assert.equal(await read(registry, 'certifiedSigner', [0n, keys[0].address]), true)
    assert.equal((await read(mining, 'dayInfo', [0n])).published, 2n)
    ctx.collect = async () => { throw Error('a signed day must come from the journal, never be re-collected') }
    await at(await now() + REVIEW) // claims open about 1.5 hours after the close
    assert.equal(await processDay(ctx, 0n, launch, await now()), 'activated')
    assert.equal(await processDay(ctx, 0n, launch, await now()), 'claims open')
    await send(mining, 'claim', [0n], alice)
  })

  await scenario('tampered social fields or allocation totals cannot pass committed onchain formula', async () => {
    const r = await report(); r.report.allocated += 1n
    await reveal(r); await submit(r)
    await denied(mining, 'publishAllocations', [0n, [{ ...r.entries[0], followers: 0n }], [r.proofs[0]]], admin, 'InvalidAllocation')
    await denied(mining, 'publishAllocations', [0n, [{ ...r.entries[0], wallet: carol }], [r.proofs[0]]], admin, 'InvalidAllocation')
    await denied(mining, 'publishAllocations', [0n, [{ ...r.entries[0], startedAt: r.entries[0].startedAt + 1n }], [r.proofs[0]]], admin, 'InvalidAllocation')
    await denied(mining, 'publishAllocations', [0n, [{ ...r.entries[0], nodeWork: true, nodeKey: keys[0].address }], [r.proofs[0]]], admin, 'InvalidAllocation')
    await send(mining, 'publishAllocations', [0n, r.entries, r.proofs])
    await at(await now() + 2n * DAY)
    await denied(mining, 'activateDay', [0n], admin, 'InvalidPhase')
    assert.equal(await read(token, 'cumulativeMinted'), DEV_PREMINE)
  })

  await scenario('total-weight floor and cap excess go 5/95; unclaimed allocations never go to treasury', async () => {
    const r = await report(); await activate(r)
    const pool = miningPoolForDay(0), surplus = pool - r.report.allocated
    assert.equal(r.amounts[0], pool * 500n / 500000n) // two x10 miners: each unit earns pool / 10,000, not half the pool
    assert.equal(await read(staking, 'scheduledRewards', [1n]), surplus * 5n / 100n)
    assert.equal(await read(token, 'balanceOf', [dao.address]), surplus - surplus * 5n / 100n)
    const minted = await read(token, 'cumulativeMinted')
    const day = await read(mining, 'dayInfo', [0n])
    await at(day.claimEnd)
    await denied(mining, 'claim', [0n], alice, 'InvalidPhase')
    await denied(mining, 'activateDay', [0n], admin, 'InvalidPhase')
    assert.equal(await read(token, 'cumulativeMinted'), minted)
    assert.equal(await read(token, 'mintedForDay', [0n]), surplus)
  })

  await scenario('empty day can release surplus only with quorum and review', async () => {
    const r = await report(0n, []); await activate(r)
    assert.equal(await read(token, 'mintedForDay', [0n]), miningPoolForDay(0))
    await denied(mining, 'claim', [0n], admin, 'InvalidPhase')
  })

  await scenario('expired result window prevents late minting or backfilled certificates', async () => {
    const r = await report(); await at(launch + DAY + 8n * DAY - REVIEW) // no time left for a review before day 0's deadline
    await assert.rejects(submit(r), /InvalidPhase/)
    await denied(mining, 'publishAllocations', [0n, r.entries, r.proofs], admin, 'InvalidPhase')
  })

  await scenario('strict >2/3 of all stake: offline founder cannot be ignored', async () => {
    await initialClaims()
    await bond(keys[1], alice); await bond(keys[2], bob)
    await at(launch + 12n * DAY)
    await send(registry, 'activateNode', [keys[1].address]); await send(registry, 'activateNode', [keys[2].address])
    const day = 13n, r = await report(day)
    await reveal(r, [keys[1], keys[2]])
    await submit(r, [keys[1], keys[2]])
    const digest = openDigest(31337, mining.address, r.report)
    assert.deepEqual(await read(mining, 'certificate', [digest]), [2n * minBond, 0n])
    await submit(r, [keys[0]])
    assert.ok((await read(mining, 'certificate', [digest]))[1] > 0n)
    // Founder voluntarily exits: the other two alone can certify future days.
    await send(registry, 'requestExit', [keys[0].address])
    const n = await read(registry, 'nodes', [keys[0].address]), future = n[3]
    const next = await report(future)
    await reveal(next, [keys[1], keys[2]]); await submit(next, [keys[1], keys[2]])
    assert.ok((await read(mining, 'certificate', [openDigest(31337, mining.address, next.report)]))[1] > 0n)
  })

  await scenario('keeper: opens claims others certified, closes the month, runs the DAO vote and epoch, ejects a silent key', async () => {
    const r = await report(); await certify(r) // certified and published, claims not opened yet
    await c.setBalance({ address: keys[1].address, value: parseEther('10') }) // any funded key keeps the protocol moving
    // Public Base RPCs refuse eth_getLogs over 200 blocks: the keeper must never ask for more.
    // This registry lists its keys, so the keeper needs no logs or historical state, which public RPCs ration.
    const limited = Object.assign(Object.create(c), { getContractEvents: () => assert.fail('keeper read logs'),
      getCode: () => assert.fail('keeper read historical code') })
    const ctx = { client: limited, account: keys[1], distributor: mining.address, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'minecast-keeper-')) }
    assert.deepEqual(await keep(ctx, launch, await now()), []) // still under review: nothing is due
    await at(await now() + REVIEW)
    assert.deepEqual(await keep(ctx, launch, await now()), ['activateDay(0)'])
    await send(mining, 'claim', [0n], alice) // January's mining sets the February round budget
    const february = launch + 31n * DAY
    await at(february + 16n * DAY + HOUR) // 17 February: January's claims are final
    const done = await keep(ctx, launch, await now())
    for (const line of ['finalizeMonth(' + february + ')', 'openMonthlyVote()', 'finalizeEpoch(0)', 'ejectInactive(' + keys[0].address + ')']) assert.ok(done.includes(line), line)
    assert.equal(await read(mining, 'monthFinalized', [203001n]), true)
    await at(await now() + 7n * DAY) // nobody voted: the burn round settles as rejected
    assert.deepEqual(await keep(ctx, launch, await now()), ['settle(203002)'])
    assert.deepEqual(await keep(ctx, launch, await now()), []) // idempotent
    // An older registry without keyCount: the keeper falls back to Activated logs, under 200 blocks a call.
    const legacy = Object.assign(Object.create(c), {
      readContract: args => args.functionName === 'keyCount' ? Promise.reject(Error('no keyCount')) : c.readContract(args),
      getContractEvents: args => { assert.ok(args.toBlock - args.fromBlock < 200n, 'log range over 200 blocks'); return c.getContractEvents(args) } })
    assert.deepEqual(await keep({ ...ctx, client: legacy, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'minecast-keeper-')) }, launch, await now()), [])
  })

  await scenario('H-1: an early hostile announcement within tolerance cannot capture honest nodes', async () => {
    await initialClaims()
    await bond(keys[1], alice); await bond(keys[2], bob); await bond(keys[3]) // honest 3M (keys 0, 2, 3) vs hostile 1M
    await at(launch + 12n * DAY)
    for (const k of keys.slice(1)) await send(registry, 'activateNode', [k.address])
    const day = 13n, entries = await mineDay(day)
    const honest = await report(day, entries), hostile = await report(day, [{ ...entries[0], followers: 5000n }, entries[1]]) // one tier up
    const input = { day, launchTime: launch, entries, sourceHash: await read(mining, 'sessionsHash', [day]) }
    const ctx = { client: c, account: keys[0], distributor: mining.address, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'minecast-journal-')), collect: async () => input }
    await c.setBalance({ address: keys[0].address, value: parseEther('10') })
    const close = launch + (day + 1n) * DAY
    await at(close)
    assert.match(await processDay(ctx, day, launch, await now()), /committed/)
    await commit(hostile, keys[1]); await commit(honest, keys[2]); await commit(honest, keys[3])
    await at(close + COMMIT)
    await revealOne(hostile, keys[1]) // the hostile key opens its commitment and announces first
    await send(mining, 'announceReport', [day, hostile.report, hostile.entries], keys[1])
    await revealOne(honest, keys[2]); await revealOne(honest, keys[3]) // honest peers open theirs at phase 2 too
    assert.equal(await read(mining, 'committerCount', [day]), 4n)
    assert.match(await processDay(ctx, day, launch, await now()), /revealed our commitment/)
    assert.equal(await processDay(ctx, day, launch, await now()), 'waiting for quorum')
    const honestDigest = openDigest(31337, mining.address, honest.report), hostileDigest = openDigest(31337, mining.address, hostile.report)
    assert.equal(await read(mining, 'hasSigned', [honestDigest, keys[0].address]), true) // revealed its own: 3M committed behind it
    assert.equal(await read(mining, 'hasSigned', [hostileDigest, keys[0].address]), false)
    await submit(honest, [keys[2], keys[3]])
    assert.equal((await read(mining, 'dayInfo', [day])).digest, honestDigest)
  })

  await scenario('the operator replaces a lost signing key from the next day; the old key can still burn the bond', async () => {
    const fresh = keys[3]
    await at(launch + 100n)
    await denied(registry, 'rotateKey', [keys[0].address, fresh.address], outsider, 'Unauthorized')
    await denied(registry, 'rotateKey', [keys[0].address, keys[0].address], admin, 'InvalidNode')
    await send(registry, 'rotateKey', [keys[0].address, fresh.address], admin)
    assert.equal(await read(registry, 'weightAt', [keys[0].address, 0n]), minBond)
    assert.equal(await read(registry, 'weightAt', [keys[0].address, 1n]), 0n)
    assert.equal(await read(registry, 'weightAt', [fresh.address, 1n]), minBond)
    assert.equal(await read(registry, 'totalWeightAt', [1n]), minBond) // no join delay, no gap, no double count
    await denied(registry, 'withdrawNode', [keys[0].address], admin, 'InvalidPhase') // the escrow moved
    await denied(registry, 'rotateKey', [keys[0].address, keys[2].address], admin, 'InvalidPhase')
    await at(launch + DAY + 100n)
    await activate(await report(1n), [fresh])
    assert.ok(await read(token, 'mintedForDay', [1n]) > 0n)
    // Whoever holds the old key double-signs day 0, where it still held the bond: the moved escrow burns.
    const a = await report(0n, []), b = await report(0n, [], '0x' + '11'.repeat(32)), before = await read(token, 'totalSupply')
    await send(mining, 'proveEquivocation', [keys[0].address, a.report, await sig(keys[0], a.report), b.report, await sig(keys[0], b.report)], outsider)
    assert.equal(await read(token, 'totalSupply'), before - minBond)
    assert.equal(await read(registry, 'isSlashed', [fresh.address]), true)
    assert.equal(await read(registry, 'totalEscrowed'), 0n)
    await denied(registry, 'withdrawNode', [fresh.address], admin, 'InvalidPhase')
  })

  await scenario('after the new key burned the shared bond, evidence against the old key still lands without a second burn', async () => {
    const fresh = keys[3]
    await at(launch + 100n)
    await send(registry, 'rotateKey', [keys[0].address, fresh.address], admin)
    await at(launch + 2n * DAY + 100n) // evidence for day 1 is accepted once day 1 has ended
    const evidence = async (key, day) => {
      const a = await report(day, []), b = await report(day, [], '0x' + '22'.repeat(32))
      return [key.address, a.report, await sig(key, a.report), b.report, await sig(key, b.report)]
    }
    await send(mining, 'proveEquivocation', await evidence(fresh, 1n), outsider)
    const after = await read(token, 'totalSupply')
    await send(mining, 'proveEquivocation', await evidence(keys[0], 0n), outsider)
    assert.equal(await read(token, 'totalSupply'), after)
    assert.equal(await read(registry, 'isSlashed', [keys[0].address]), true)
  })

  await scenario('a key that alone holds the quorum certifies without a commitment; double-signing contests the day and burns its bond', async () => {
    const a = await report(), b = await report(0n, [a.entries[0]])
    await reveal(a); await submit(a); await submit(b)
    const digestB = openDigest(31337, mining.address, b.report)
    assert.ok((await read(mining, 'certificate', [digestB]))[1] > 0n) // nobody can outvote it, so no commitment is needed
    assert.equal(await read(mining, 'committedWeight', [digestB]), 0n)
    assert.equal((await read(mining, 'dayInfo', [0n])).contested, true) // two conflicting certificates
    const before = await read(token, 'totalSupply')
    await send(mining, 'proveEquivocation', [keys[0].address, a.report, await sig(keys[0], a.report), b.report, await sig(keys[0], b.report)], outsider)
    assert.deepEqual(await read(mining, 'certificate', [openDigest(31337, mining.address, a.report)]), [0n, 0n])
    assert.deepEqual(await read(mining, 'certificate', [digestB]), [0n, 0n])
    await denied(mining, 'publishAllocations', [0n, a.entries, a.proofs], admin, 'InvalidPhase')
    await denied(registry, 'slashEquivocation', [keys[0].address, 0n], outsider, 'Unauthorized')
    assert.equal(await read(token, 'totalSupply'), before - minBond)
    assert.equal(await read(registry, 'totalEscrowed'), 0n)
    assert.equal(await read(registry, 'totalWeightAt', [0n]), minBond)
    assert.equal(await read(registry, 'totalWeightAt', [3n]), 0n)
    await denied(registry, 'withdrawNode', [keys[0].address], admin, 'InvalidPhase')
    await denied(mining, 'proveEquivocation', [keys[0].address, a.report, await sig(keys[0], a.report), b.report, await sig(keys[0], b.report)], outsider, 'InvalidEvidence')
  })

  await scenario('the worker activates its own key once the 3-day join delay ends', async () => {
    await bond(keys[1])
    await c.setBalance({ address: keys[1].address, value: parseEther('1') })
    const ctx = { client: c, account: keys[1], distributor: mining.address, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'minecast-journal-')),
      collect: async () => { throw Error('nothing to report yet') } }
    const [, readyAt] = await read(registry, 'nodes', [keys[1].address])
    await at(readyAt - 1n); await runPass(ctx)
    assert.equal((await read(registry, 'nodes', [keys[1].address]))[5], false) // not ready yet: nothing sent
    await at(readyAt); await runPass(ctx)
    const node = await read(registry, 'nodes', [keys[1].address])
    assert.equal(node[5], true); assert.equal(node[2], readyAt < launch ? 0n : (readyAt - launch) / DAY + 1n) // day 0 before launch, else the next day
    await runPass(ctx) // already active: no second transaction
    // CAST the operator adds later is counted by the same worker once its own wait ends.
    await send(token, 'approve', [registry.address, 7n], admin); await send(registry, 'addBond', [keys[1].address, 7n], admin)
    const ready = await read(registry, 'pendingBondReadyAt', [keys[1].address])
    await at(ready - 1n); await runPass(ctx)
    assert.equal(await read(registry, 'pendingBond', [keys[1].address]), 7n)
    await at(ready); await runPass(ctx)
    assert.equal(await read(registry, 'pendingBond', [keys[1].address]), 0n)
    assert.equal((await read(registry, 'nodes', [keys[1].address]))[4], minBond + 7n)
  })

  await scenario('audit F5: a node late for the 30-minute phase still commits while no one has revealed or signed', async () => {
    const input = { day: 0n, launchTime: launch, entries: await mineDay(0n), sourceHash: await read(mining, 'sessionsHash', [0n]) }
    const ctx = { client: c, account: keys[0], distributor: mining.address,
      dir: fs.mkdtempSync(path.join(os.tmpdir(), 'minecast-journal-')), collect: async () => input }
    await c.setBalance({ address: keys[0].address, value: parseEther('10') })
    await at(launch + DAY + COMMIT + 600n) // the chain (or the node) was down for the whole 30 minutes
    assert.match(await processDay(ctx, 0n, launch, await now()), /revealed our commitment/) // committed late, then revealed
    assert.notEqual(await read(mining, 'commitments', [0n, keys[0].address]), zeroHash)
    assert.equal(await processDay(ctx, 0n, launch, await now()), 'waiting for review')
    assert.equal(await read(mining, 'announcementCount', [0n]), 1n)
    await at(await now() + REVIEW)
    assert.equal(await processDay(ctx, 0n, launch, await now()), 'activated')
  })

  await scenario('a key slashed for one day still loses its signature on another day it double-signed', async () => {
    const r0 = await report(0n), r1 = await report(1n), junk0 = await report(0n, []), junk1 = await report(1n, [])
    await reveal(r0); await submit(r0)
    await reveal(r1); await submit(r1)
    const digest1 = openDigest(31337, mining.address, r1.report)
    assert.ok((await read(mining, 'certificate', [digest1]))[1] > 0n)
    const evidence1 = [keys[0].address, r1.report, await sig(keys[0], r1.report), junk1.report, await sig(keys[0], junk1.report)]
    await send(mining, 'proveEquivocation', [keys[0].address, r0.report, await sig(keys[0], r0.report), junk0.report, await sig(keys[0], junk0.report)], outsider)
    await send(mining, 'proveEquivocation', evidence1, outsider) // no bond left to burn, support still removed
    assert.deepEqual(await read(mining, 'certificate', [digest1]), [0n, 0n])
    assert.equal(await read(mining, 'committedWeight', [digest1]), 0n)
    assert.equal((await read(mining, 'dayInfo', [1n])).contested, false)
    await denied(mining, 'proveEquivocation', evidence1, outsider, 'InvalidEvidence') // counted once
  })

  await scenario('false equivocation accusations cannot confiscate escrow', async () => {
    const a = await report(), b = await report(1n)
    await at(launch + 3n * DAY)
    await denied(mining, 'proveEquivocation', [keys[0].address, a.report, await sig(keys[0], a.report), a.report, await sig(keys[0], a.report)], outsider, 'InvalidEvidence')
    await denied(mining, 'proveEquivocation', [keys[0].address, a.report, await sig(keys[0], a.report), b.report, await sig(keys[0], b.report)], outsider, 'InvalidEvidence')
    assert.equal(await read(registry, 'totalEscrowed'), minBond)
  })

  await scenario('evidence invalidates a certificate even without a second submitted quorum', async () => {
    const a = await report(), b = await report(0n, [a.entries[0]])
    await reveal(a); await submit(a)
    await send(mining, 'publishAllocations', [0n, a.entries, a.proofs])
    await send(mining, 'proveEquivocation', [keys[0].address, a.report, await sig(keys[0], a.report), b.report, await sig(keys[0], b.report)], outsider)
    await at(await now() + 2n * DAY)
    await denied(mining, 'activateDay', [0n], outsider, 'InvalidPhase')
    assert.equal((await read(mining, 'certificate', [openDigest(31337, mining.address, a.report)]))[0], 0n)
  })

  await scenario('no active stake means no certificates; pre-launch exit cannot mint a day', async () => {
    await send(registry, 'requestExit', [keys[0].address])
    const r = await report()
    await at(launch + 2n * DAY + 12n * HOUR)
    await assert.rejects(submit(r), /InvalidPhase/)
    assert.equal(await read(token, 'cumulativeMinted'), DEV_PREMINE)
  })

  await scenario('a cast backs one cohort day only: reuse after 00:00 UTC is refused when the session opens', async () => {
    const day0 = await mineDay(0n, [[1, alice]])
    await mineDay(0n, [[1, bob, 2000n, zeroAddress, day0[0].castHash]]) // same day: allowed, the report keeps one row per FID
    await at(launch + DAY + 100n)
    // Before the fix this session opened, and publishing day 0 then made day 1's certified report revert forever.
    await denied(mining, 'startMining', [1n, day0[0].castHash], alice, 'InvalidSession')
    await denied(mining, 'startMining', [1n, day0[0].castHash], carol, 'InvalidSession')
    assert.equal(await read(mining, 'castDay', [day0[0].castHash]), 1n)
    const day1 = await mineDay(1n, [[1, alice]])
    await activate(await report(0n, day0))
    await activate(await report(1n, day1))
    assert.ok(await read(token, 'mintedForDay', [1n]) > 0n)
  })

  await scenario('exit excludes only future days and returns escrow after 30-day liability', async () => {
    await at(launch + DAY)
    await send(registry, 'requestExit', [keys[0].address])
    assert.equal(await read(registry, 'totalWeightAt', [1n]), minBond)
    assert.equal(await read(registry, 'totalWeightAt', [2n]), 0n)
    await denied(registry, 'withdrawNode', [keys[0].address], admin, 'InvalidPhase')
    const end = await read(registry, 'withdrawAt', [keys[0].address])
    await at(end)
    const before = await read(token, 'balanceOf', [admin])
    await send(registry, 'withdrawNode', [keys[0].address])
    assert.equal(await read(token, 'balanceOf', [admin]), before + minBond)
    await denied(registry, 'withdrawNode', [keys[0].address], admin, 'InvalidPhase')
  })

  await scenario('stake snapshots are fixed even when called late; principal and rewards stay solvent', async () => {
    await initialClaims()
    await send(token, 'approve', [staking.address, 100n * unit], alice)
    await send(staking, 'stake', [100n * unit], alice)
    assert.equal(await read(staking, 'getVotes', [alice]), 0n) // fresh stake votes only after 30 days
    await denied(staking, 'withdraw', [unit], alice, 'Locked')
    await at(launch + 31n * DAY)
    await send(token, 'approve', [staking.address, 100n * unit], bob)
    await send(staking, 'stake', [100n * unit], bob)
    // No keeper: bob's stake closed the due epoch 0 itself; a manual call after that is refused.
    assert.equal(await read(staking, 'nextEpochToFinalize'), 1n)
    assert.equal((await read(staking, 'epochs', [0n]))[6], true)
    await denied(staking, 'finalizeEpoch', [0n], admin, 'InvalidPhase')
    await send(staking, 'snapshotEpoch', [1n])
    const e = await read(staking, 'epochs', [1n])
    assert.equal(BigInt(e[0]), launch + 30n * DAY - 1n); assert.equal(e[2], 100n * unit)
    await at(launch + 61n * DAY)
    await send(staking, 'finalizeEpoch', [1n])
    const rewards = (await read(staking, 'epochs', [1n]))[3]
    const before = await read(token, 'balanceOf', [alice])
    await send(staking, 'claim', [1n], alice)
    assert.equal(await read(token, 'balanceOf', [alice]), before + rewards)
    await denied(staking, 'claim', [1n], bob, 'InvalidAmount')
    await denied(staking, 'claim', [1n], alice, 'InvalidPhase')
    await send(staking, 'withdraw', [100n * unit], alice)
    assert.equal(await read(token, 'balanceOf', [staking.address]), await read(staking, 'totalStaked') + await read(staking, 'rewardLiability'))
    // Audit LOW-1: bob was staked at epoch 2's start but left right after it; only stake held through an epoch earns it.
    await at(launch + 62n * DAY); await send(staking, 'withdraw', [100n * unit], bob)
    await at(launch + 91n * DAY); await send(staking, 'finalizeEpoch', [2n])
    assert.equal((await read(staking, 'epochs', [2n]))[2], 0n)
    await denied(staking, 'claim', [2n], bob, 'InvalidPhase') // nothing to share: it rolls over to stakers who stay
  })

  await scenario('expired staking reward rolls forward once without stealing principal', async () => {
    await initialClaims()
    await send(token, 'approve', [staking.address, 100n * unit], alice); await send(staking, 'stake', [100n * unit], alice)
    await at(launch + 61n * DAY)
    await send(staking, 'finalizeEpoch', [0n]); await send(staking, 'finalizeEpoch', [1n])
    const e = await read(staking, 'epochs', [1n])
    await at(e[1]); await denied(staking, 'claim', [1n], alice, 'InvalidPhase')
    await send(staking, 'sweepUnclaimed', [1n]); await denied(staking, 'sweepUnclaimed', [1n], admin, 'InvalidPhase')
    assert.equal(await read(staking, 'rolloverRewards'), e[3])
    assert.equal(await read(token, 'balanceOf', [staking.address]), await read(staking, 'totalStaked') + await read(staking, 'rewardLiability'))
  })

  await scenario('monthly burn: mature stake, immutable snapshot, no token reuse, Yes > No', async () => {
    const r = await initialClaims()
    await send(token, 'approve', [staking.address, 100n * unit], alice); await send(staking, 'stake', [100n * unit], alice)
    const feb = 1896134400n
    await denied(mining, 'finalizeMonth', [feb], admin, 'MonthNotReady')
    await at(feb + 16n * DAY) // alice's stake is over 30 days old: it votes without any activation
    await send(mining, 'finalizeMonth', [feb])
    assert.equal(await read(mining, 'totalClaimedByMonth', [203001n]), r.report.allocated)
    const free = await read(token, 'balanceOf', [dao.address]) - await read(dao, 'reserved')
    await send(dao, 'openMonthlyVote', [], outsider)
    assert.equal((await read(dao, 'rounds', [203002n]))[8], free * 500n / 10_000n) // burns 5% of the free treasury
    await send(staking, 'withdraw', [100n * unit], alice)
    await send(token, 'transfer', [bob, 100n * unit], alice)
    await send(token, 'approve', [staking.address, 100n * unit], bob); await send(staking, 'stake', [100n * unit], bob)
    await denied(dao, 'vote', [203002n, true], bob, 'InvalidVote')
    await send(dao, 'vote', [203002n, true], alice)
    await denied(dao, 'vote', [203002n, false], alice, 'InvalidVote')
    const round = await read(dao, 'rounds', [203002n]), before = await read(token, 'totalSupply')
    await at(round[1]); await denied(dao, 'settle', [203002n], outsider, 'InvalidRound')
    await at(round[1] + 3n * DAY); await send(dao, 'settle', [203002n], outsider)
    assert.equal(await read(token, 'totalSupply'), before - round[8])
    assert.equal(await read(dao, 'reserved'), 0n)
    assert.equal(await read(token, 'cumulativeMinted'), DEV_PREMINE + miningPoolForDay(0))
  })

  await scenario('no votes fails without quorum, releases budget and burns nothing', async () => {
    await initialClaims(); const feb = 1896134400n
    await at(feb + 16n * DAY); await send(mining, 'finalizeMonth', [feb]); await send(dao, 'openMonthlyVote')
    const round = await read(dao, 'rounds', [203002n]), before = await read(token, 'totalSupply')
    await at(round[1]); await send(dao, 'settle', [203002n])
    assert.equal(await read(token, 'totalSupply'), before); assert.equal(await read(dao, 'reserved'), 0n)
  })

  await scenario('no keeper: opening a month closes the mining ledger and settles the previous round', async () => {
    await initialClaims()
    const r = await report(31n); await activate(r); await send(mining, 'claim', [31n], alice); await send(mining, 'claim', [31n], bob)
    const feb = 1896134400n, march = 1898553600n
    await at(feb + 16n * DAY); await send(dao, 'openMonthlyVote', [], outsider) // closes January's ledger itself
    assert.equal(await read(mining, 'monthFinalized', [203001n]), true)
    const supply = await read(token, 'totalSupply')
    await at(march + 16n * DAY); await send(dao, 'openMonthlyVote', [], outsider) // February's round was never settled
    assert.equal(await read(mining, 'monthFinalized', [203002n]), true)
    assert.equal((await read(dao, 'rounds', [203002n]))[4], true)
    assert.equal(await read(token, 'totalSupply'), supply) // no votes: nothing burned
    assert.equal(await read(dao, 'reserved'), (await read(dao, 'rounds', [203003n]))[8]) // only March's budget stays reserved
  })

  await scenario('odd-month airdrop pays prior-month miners who kept a third of their mining staked', async () => {
    await send(token, 'approve', [staking.address, 100n * unit]); await send(staking, 'stake', [100n * unit])
    const day = 31n, r = await report(day), [minedA, minedB] = r.amounts
    await activate(r); await send(mining, 'claim', [day], alice); await send(mining, 'claim', [day], bob)
    await send(token, 'approve', [staking.address, minedA / 3n + 1n], alice); await send(staking, 'stake', [minedA / 3n + 1n], alice)
    const march = 1898553600n
    // Audit LOW-2: stake is read at the end of the 16th, not when someone opens the round. Bob stakes a day late.
    await at(march + 17n * DAY); await send(token, 'approve', [staking.address, minedB], bob); await send(staking, 'stake', [minedB], bob)
    await at(march + 18n * DAY)
    const free = await read(token, 'balanceOf', [dao.address]) - await read(dao, 'reserved')
    await send(dao, 'openMonthlyVote')
    await send(dao, 'vote', [203003n, true])
    const round = await read(dao, 'rounds', [203003n])
    assert.equal(round[6], 203002n); assert.equal(round[7], minedA + minedB)
    // 10% of the free treasury, capped at what was mined: here the treasury is far larger, so the cap binds
    assert.ok(free * 1000n / 10_000n > round[7]); assert.equal(round[8], round[7])
    await at(round[1] + 3n * DAY) // nobody calls settle: alice's claim settles the passed round
    assert.equal((await read(dao, 'rounds', [203003n]))[4], false)
    const before = await read(token, 'balanceOf', [alice]), share = round[8] * minedA / round[7]
    await denied(dao, 'claimAirdrop', [203003n], bob, 'NotEligible') // staked, but only after the 16th ended
    await denied(dao, 'claimAirdrop', [203003n], carol, 'NothingToClaim')
    await send(dao, 'claimAirdrop', [203003n], alice)
    assert.equal(await read(token, 'balanceOf', [alice]), before + share)
    await denied(dao, 'claimAirdrop', [203003n], alice, 'NothingToClaim')
    assert.equal(await read(dao, 'reserved'), round[8] - share) // Bob's part returns to the treasury after the window
    await at((await read(dao, 'rounds', [203003n]))[2]); await send(dao, 'releaseExpiredAirdrop', [203003n], outsider)
    assert.equal(await read(dao, 'reserved'), 0n)
  })

  await scenario('node-work x3 is verified onchain from the previous day signature; claimMany within 7 days', async () => {
    const day0 = await mineDay(0n)
    const day1 = await mineDay(1n, [[1, alice], [2, admin, 2000n, keys[0].address]])
    const r1 = await report(1n, day1)
    assert.equal(weightOf(r1.entries[1]), 1500n)
    await certify(await report(0n, day0)) // right after day 0's close, in its own phase 1
    const day2 = await mineDay(2n, [[3, bob, 2000n, keys[0].address]]) // bob does not operate keys[0]
    const r2 = await report(2n, day2)
    await certify(r1)
    await reveal(r2); await submit(r2)
    await denied(mining, 'publishAllocations', [2n, r2.entries, r2.proofs], outsider, 'InvalidAllocation')
    await at(await now() + 2n * DAY)
    for (const day of [0n, 1n]) await send(mining, 'activateDay', [day], outsider)
    assert.equal((await read(mining, 'dayInfo', [1n])).observedWeight, 2000n)
    await denied(mining, 'claimMany', [[0n, 1n]], bob, 'InvalidPhase')
    const before = await read(token, 'balanceOf', [alice])
    await send(mining, 'claimMany', [[0n, 1n]], alice)
    assert.equal(await read(token, 'balanceOf', [alice]), before + (await read(mining, 'allocations', [0n, alice]))[1] + (await read(mining, 'allocations', [1n, alice]))[1])
    await at((await read(mining, 'dayInfo', [0n])).claimEnd)
    await denied(mining, 'claim', [0n], bob, 'InvalidPhase')
  })

  await scenario('one transaction opens the next session and claims every open earlier day', async () => {
    const r = await report(); await activate(r) // day 0 claims open about 1.5 hours into day 1
    const before = await read(token, 'balanceOf', [alice])
    await send(mining, 'startMiningAndClaim', [1n, castOf(1, 1n), [0n, 3n], zeroAddress], alice) // day 3 holds nothing yet: skipped
    assert.equal(await read(token, 'balanceOf', [alice]), before + r.amounts[0])
    assert.equal((await read(mining, 'sessions', [1n, alice]))[0], 1n)
    await denied(mining, 'claimMany', [[0n]], alice, 'InvalidPhase')
    await denied(mining, 'startMiningAndClaim', [2n, castOf(2, 1n), Array(101).fill(0n), zeroAddress], bob, 'InvalidPhase')
  })

  await scenario('invites: +0.1 weight per invitee FID with 100+ followers, set once, counted once, fixed at session start', async () => {
    // alice (2000 followers), carol (under 100) and outsider (2000, but no engagement: weight 0) name bob; bob naming himself is ignored
    const day0 = await mineDay(0n, [[1, alice, 2000n, zeroAddress, undefined, bob], [3, carol, 0n, zeroAddress, undefined, bob], [2, bob, 2000n, zeroAddress, undefined, bob],
      [4, outsider, 2000n, zeroAddress, undefined, bob, 0n]])
    assert.equal(getAddress(await read(mining, 'inviterOf', [alice])), getAddress(bob))
    assert.equal(await read(mining, 'inviterOf', [bob]), zeroAddress)
    assert.deepEqual(day0.map(e => e.invites), [0, 0, 0, 0])
    await activate(await report(0n, day0))
    assert.equal(await read(mining, 'inviteCount', [bob]), 1n) // carol is under 100 followers; outsider's cast earned nothing
    assert.equal(await read(mining, 'inviteCounted', [4n]), false)
    assert.equal((await read(mining, 'allocations', [0n, outsider]))[1], 0n) // published at weight 0
    await denied(mining, 'claim', [0n], outsider, 'InvalidPhase')
    assert.equal(await read(mining, 'inviteCounted', [1n]), true)
    // fid 1 again from another wallet that names bob: the FID already counted
    const day1 = await mineDay(1n, [[1, outsider, 2000n, zeroAddress, undefined, bob], [2, bob, 2000n, zeroAddress, undefined, carol]])
    assert.deepEqual(day1.map(e => e.invites), [0, 1])
    const r1 = await report(1n, day1)
    assert.equal(weightOf(r1.entries[1]), 550n) // tier 10 x 1.1, in fiftieths
    await activate(r1)
    assert.equal(await read(mining, 'inviteCount', [bob]), 1n)
    assert.equal(getAddress(await read(mining, 'inviterOf', [bob])), getAddress(carol)) // bob may still name his own inviter
    // A quorum cannot grant invites the session did not carry.
    const [own] = await mineDay(2n, [[2, bob]])
    const forged = await report(2n, [{ ...own, invites: 2 }])
    await reveal(forged); await submit(forged)
    await denied(mining, 'publishAllocations', [2n, forged.entries, forged.proofs], outsider, 'InvalidAllocation')
  })

  await scenario('burn-boost levels: unlocked by the release calendar, permanent per wallet, x1.2 weight and cap per level', async () => {
    await initialClaims() // alice now holds ~1.05M mined tokens
    await at(launch + 21n * DAY + HOUR)
    assert.equal(await read(token, 'boostUnlockedLevel'), 0n) // 9.99% released
    await denied(token, 'buyBoostLevel', [], alice, 'BoostLocked')
    const [before] = await mineDay(21n, [[1, alice]]) // opened before buying: stays level 0
    await at(launch + 22n * DAY)
    assert.equal(await read(token, 'boostUnlockedLevel'), 1n) // 10.44% released
    const supply = await read(token, 'totalSupply'), minted = await read(token, 'cumulativeMinted')
    await send(token, 'buyBoostLevel', [], alice)
    assert.equal(await read(token, 'boostLevel', [alice]), 1)
    assert.equal(await read(token, 'totalSupply'), supply - 1_000_000n * unit)
    assert.equal(await read(token, 'cumulativeMinted'), minted) // burns never reopen the mint cap
    await denied(token, 'buyBoostLevel', [], alice, 'BoostLocked') // level 2 opens at 20%
    assert.equal(before.level, 0)
    const day22 = await mineDay(22n, [[1, alice, 100000n, zeroAddress, undefined, undefined, 100n], [2, bob, 100000n, zeroAddress, undefined, undefined, 100n]]) // x100 base: the caps bind
    assert.deepEqual(day22.map(e => e.level), [1, 0])
    const r = await report(22n, day22)
    // A quorum cannot grant a level the session did not have when it opened.
    const forged = await report(21n, [{ ...before, level: 1 }])
    await reveal(forged); await submit(forged)
    await denied(mining, 'publishAllocations', [21n, forged.entries, forged.proofs], outsider, 'InvalidAllocation')
    await activate(r)
    const pool = miningPoolForDay(22n)
    assert.equal(r.amounts[0], pool * 6n / 500n); assert.equal(r.amounts[1], pool / 100n) // 1.2% vs 1% cap
    assert.equal((await read(mining, 'allocations', [22n, alice]))[1], r.amounts[0])
  })

  await scenario('a key that signs nothing for 14 report days can be ejected by anyone', async () => {
    await bond(keys[1])
    await at(launch + DAY + HOUR); await send(registry, 'activateNode', [keys[1].address])
    const r5 = await report(5n)
    await at(launch + 7n * DAY + 12n * HOUR); await submit(r5) // half the stake: recorded, not certified
    assert.equal(await read(registry, 'lastSignedDay', [keys[0].address]), 5n)
    assert.equal((await read(mining, 'certificate', [openDigest(31337, mining.address, r5.report)]))[1], 0n)
    await at(launch + 18n * DAY); await denied(registry, 'ejectInactive', [keys[1].address], outsider, 'InvalidPhase')
    await at(launch + 19n * DAY); await send(registry, 'ejectInactive', [keys[1].address], outsider)
    await denied(registry, 'ejectInactive', [keys[0].address], outsider, 'InvalidPhase')
    assert.equal(await read(registry, 'totalWeightAt', [20n]), minBond)
    assert.ok(await read(registry, 'withdrawAt', [keys[1].address]) > 0n)
    await denied(registry, 'recordSignature', [keys[1].address, 30n], outsider, 'Unauthorized')
  })

  await scenario('stake governance: node or 1M staker proposes, 10% quorum, 14-day timelock schedules a future month; no treasury spending', async () => {
    await initialClaims()
    const stake = parseEther('1000000')
    await send(token, 'approve', [staking.address, stake], alice); await send(staking, 'stake', [stake], alice)
    await at(launch + 36n * DAY)
    const next = await deploy('MineCastOpenDistributorV4', [token.address, registry.address, staking.address, dao.address])
    const april = 90n // mining day 90 is 2030-04-01
    const targets = [token.address], values = [0n], datas = [
      encodeFunctionData({ abi: token.abi, functionName: 'scheduleDistributor', args: [next.address, april] })]
    const description = 'April distributor', descHash = keccak256(toHex(description))
    const built = buildProposal({ description, actions: [{ scheduleDistributor: { distributor: next.address, startDay: 90 } }] }, { token: token.address })
    assert.deepEqual([built.targets, built.values, built.calldatas, built.descriptionHash], [targets, values, datas, descHash])
    assert.throws(() => buildProposal({ description, actions: [{ spend: { to: carol, amount: '1' } }] }, { token: token.address }), /Unknown action: spend/)
    await denied(governor, 'propose', [targets, values, datas, description], outsider, 'GovernorInsufficientProposerVotes')
    await denied(governor, 'proposeAsNode', [keys[0].address, targets, values, datas, description], outsider, 'GovernorRestrictedProposer')
    assert.equal(await read(governor, 'proposalCount'), 0n)
    await send(governor, 'proposeAsNode', [keys[0].address, targets, values, datas, description], admin)
    const id = await read(governor, 'hashProposal', [targets, values, datas, descHash])
    // Apps list proposals onchain and read the actions/description from the ProposalCreated event in that block.
    assert.equal(await read(governor, 'proposalCount'), 1n)
    const [listed, createdBlock] = await read(governor, 'proposalAt', [0n])
    assert.equal(listed, id)
    const [created] = await c.getContractEvents({ address: governor.address, abi: governor.abi, eventName: 'ProposalCreated', fromBlock: createdBlock, toBlock: createdBlock })
    assert.equal(created.args.proposalId, id); assert.equal(created.args.description, description)
    await at(await now() + 11n) // the test Governor waits 10 s and votes for 50 s (timestamp clock)
    await send(governor, 'castVote', [id, 1], alice)
    await at(await now() + 51n)
    assert.equal(await read(governor, 'state', [id]), 4)
    await send(governor, 'queue', [targets, values, datas, descHash], outsider)
    await denied(governor, 'execute', [targets, values, datas, descHash], outsider)
    await at(await now() + GOVERNANCE_DELAY + 1n)
    await send(governor, 'execute', [targets, values, datas, descHash], outsider)
    same(await read(token, 'distributorForDay', [april - 1n]), mining.address); same(await read(token, 'distributorForDay', [april]), next.address)
    // The old contract keeps finishing its own days; only the new one opens April sessions.
    await at(launch + april * DAY + 10n)
    await denied(mining, 'startMining', [7n, castOf(7, april)], carol, 'InvalidPhase')
    await send(next, 'startMining', [7n, castOf(7, april)], carol)
    // Only the monthly airdrop and burn move the treasury: the old spend call does not exist, even for the timelock.
    const oldSpend = encodeFunctionData({ abi: parseAbi(['function spend(address to, uint256 amount, uint256 deadline)']), args: [carol, 1n, launch + 400n * DAY] })
    await assert.rejects(c.call({ account: timelock.address, to: dao.address, data: oldSpend }))
    await denied(token, 'scheduleDistributor', [next.address, 120n], admin, 'Unauthorized')
  })

  await scenario('governance guards: delegation, quorum floor, two thirds for every proposal, one live proposal each', async () => {
    await initialClaims()
    for (const [who, amount] of [[alice, parseEther('1000000')], [bob, parseEther('600000')]]) {
      await send(token, 'approve', [staking.address, amount], who); await send(staking, 'stake', [amount], who)
    }
    await at(launch + 36n * DAY)
    await send(staking, 'delegate', [carol], alice) // carol will vote with alice's 1M; the stake stays alice's
    assert.equal(await read(staking, 'getVotes', [alice]), 0n) // lost at once...
    assert.equal(await read(staking, 'getVotes', [carol]), 0n) // ...gained only after 30 days: no renting for one vote
    await at(launch + 67n * DAY)
    const t = await now() - 1n
    assert.equal(await read(staking, 'votingPowerAt', [carol, t]), parseEther('1000000'))
    assert.equal(await read(staking, 'votingPowerAt', [alice, t]), 0n)
    const next = await deploy('MineCastOpenDistributorV4', [token.address, registry.address, staking.address, dao.address])
    const rule = [[token.address], [0n], [encodeFunctionData({ abi: token.abi, functionName: 'scheduleDistributor', args: [next.address, 90n] })]]
    async function propose(actions, description) {
      await send(governor, 'proposeAsNode', [keys[0].address, ...actions, description], admin)
      return read(governor, 'hashProposal', [...actions, keccak256(toHex(description))])
    }
    async function vote(id, votes) {
      await at(await now() + 11n)
      for (const [who, support] of votes) await send(governor, 'castVote', [id, support], who)
      await at(await now() + 51n)
      return read(governor, 'state', [id])
    }
    const a = await propose(rule, 'April distributor A')
    await denied(governor, 'proposeAsNode', [keys[0].address, ...rule, 'April distributor B'], admin, 'ProposerHasLiveProposal')
    assert.equal(await vote(a, [[carol, 1], [bob, 0]]), 3) // 62.5% for: a majority, but every proposal needs two thirds
    // 1% of released supply is far above the stake, so the floor is half of all voting power (1.6M / 2).
    assert.equal(await read(governor, 'proposalQuorum', [a]), parseEther('800000'))
    const b = await propose(rule, 'April distributor B')
    assert.equal(await vote(b, [[carol, 1], [bob, 2]]), 4) // abstain counts toward quorum, not against two thirds
    const f = await propose(rule, 'April distributor C')
    assert.equal(await vote(f, [[bob, 1]]), 3) // 0.6M for: above 10% of stake, below the 0.8M floor
  })

  await scenario('voting power needs no activation: stake votes after 30 days, top-ups keep it, exits remove it at once', async () => {
    await initialClaims()
    const big = parseEther('1000000'), small = parseEther('300000')
    for (const [who, amount] of [[alice, big], [bob, small]]) {
      await send(token, 'approve', [staking.address, amount * 2n], who); await send(staking, 'stake', [amount], who)
    }
    assert.equal(await read(staking, 'CLOCK_MODE'), 'mode=timestamp')
    assert.equal(await read(governor, 'CLOCK_MODE'), 'mode=timestamp')
    await at(await now() + 29n * DAY)
    assert.equal(await read(staking, 'getVotes', [alice]), 0n)
    await at(await now() + 2n * DAY)
    assert.equal(await read(staking, 'getVotes', [alice]), big) // matured by itself
    // Audit H-3: a top-up used to wipe bob's power, so one active whale decided alone. Now he keeps it.
    await send(staking, 'stake', [unit], bob)
    assert.equal(await read(staking, 'getVotes', [bob]), small)
    assert.equal(await read(staking, 'getPastTotalSupply', [await now() - 1n]), big + small)
    await at(await now() + 30n * DAY + 10n)
    assert.equal(await read(staking, 'getVotes', [bob]), small + unit) // the top-up matured too
    const before = await now()
    await c.setNextBlockTimestamp({ timestamp: before + 5n })
    await send(staking, 'withdraw', [big / 2n], alice) // unlocked: exits count at once
    assert.equal(await read(staking, 'getVotes', [alice]), big / 2n)
    await at(before + 10n)
    assert.equal(await read(staking, 'getPastTotalSupply', [before]), big + small + unit)
    assert.equal(await read(staking, 'getPastTotalSupply', [before + 5n]), big / 2n + small + unit)
    // Nobody can route fresh stake through a voter and pull it back to cut that voter's power.
    await send(token, 'transfer', [carol, unit], alice)
    await send(token, 'approve', [staking.address, unit], carol); await send(staking, 'stake', [unit], carol)
    await denied(staking, 'delegate', [bob], carol, 'Locked') // fresh stake cannot move yet
    await at(await now() + 30n * DAY)
    await send(staking, 'delegate', [bob], carol) // allowed once unlocked, and it locks the stake again
    assert.equal(await read(staking, 'getVotes', [bob]), small + unit) // carol's unit reaches bob only after 30 days
    await denied(staking, 'delegate', [carol], carol, 'Locked')
    assert.equal(await read(staking, 'getVotes', [bob]), small + unit)
    // Withdrawing and restaking the same tokens restarts their 30 days.
    await send(staking, 'withdraw', [big / 2n], alice)
    await send(token, 'approve', [staking.address, big / 2n], alice); await send(staking, 'stake', [big / 2n], alice)
    assert.equal(await read(staking, 'getVotes', [alice]), 0n)
  })

  async function fundBonds(adminAmount, carolAmount) { // the DAO holds day 0's surplus; borrow it for extra test bonds
    await c.impersonateAccount({ address: dao.address }); await c.setBalance({ address: dao.address, value: parseEther('1') })
    if (adminAmount) await send(token, 'transfer', [admin, adminAmount], dao.address)
    if (carolAmount) await send(token, 'transfer', [carol, carolAmount], dao.address)
  }

  await scenario('audit F2: evidence after the cutoff cannot void a x3 row of the next certified day', async () => {
    await initialClaims(); await fundBonds(2n * minBond, minBond)
    await bond(keys[1]); await bond(keys[2]); await bond(keys[3], carol) // carol operates keys[3]
    await at(launch + 12n * DAY)
    for (const k of keys.slice(1)) await send(registry, 'activateNode', [k.address]) // all four count from day 13
    const honest = keys.slice(0, 3), attacker = keys[3]
    const d13 = await mineDay(13n), r13 = await report(13n, d13)
    await reveal(r13, keys); await submit(r13, [keys[0], attacker]) // 2M of 4M: not certified yet
    const d14 = await mineDay(14n, [[1, alice], [2, bob], [3, carol, 2000n, attacker.address]]) // carol earns x3
    await at(launch + 15n * DAY - 20n * 60n); await submit(r13, [keys[1], keys[2]]) // certified before day 14's cutoff
    await send(mining, 'publishAllocations', [13n, r13.entries, r13.proofs], outsider)
    const r14 = await report(14n, d14)
    await reveal(r14, keys); await submit(r14, honest) // day 14 certified with carol's x3 row
    // After the cutoff the attacker double-signs day 13 and proves it: its day-13 support drops (bond burned),
    // but the x3 row of day 14 rests on facts fixed at the cutoff, so day 14 still publishes and opens.
    const junk = await report(13n, [])
    await send(mining, 'proveEquivocation', [attacker.address, r13.report, await sig(attacker, r13.report), junk.report, await sig(attacker, junk.report)], outsider)
    assert.equal(await read(mining, 'nodeWorkKey', [14n, carol]), attacker.address)
    await send(mining, 'publishAllocations', [14n, r14.entries, r14.proofs], outsider)
    await at(await now() + REVIEW)
    await send(mining, 'activateDay', [13n], outsider); await send(mining, 'activateDay', [14n], outsider)
    assert.ok(await read(token, 'mintedForDay', [14n]) > 0n)
  })

  await scenario('audit F3: a smaller bond that keeps blocking the majority report is ejected after three stalled days', async () => {
    await initialClaims(); await fundBonds(0n, minBond)
    await bond(keys[1]); await bond(keys[3], carol)
    await at(launch + 9n * DAY)
    for (const k of [keys[1], keys[3]]) await send(registry, 'activateNode', [k.address]) // 3M from day 10
    const honest = [keys[0], keys[1]], blocker = keys[3], stalled = []
    for (let day = 10n; day < 13n; day++) {
      const entries = await mineDay(day), r = await report(day, entries)
      await reveal(r, honest); await submit(r, honest) // exactly two thirds: not more, so no quorum
      await submit(await report(day, []), [blocker]) // the blocker signs its own (empty) report every day
      assert.equal((await read(mining, 'certificate', [openDigest(31337, mining.address, r.report)]))[1], 0n)
      stalled.push({ r, entries })
    }
    const [first, , last] = stalled
    await denied(mining, 'proveBehind', [12n, blocker.address, last.r.report], outsider, 'InvalidEvidence') // not a day past the close yet
    await at(launch + 14n * DAY + 100n)
    await denied(mining, 'proveBehind', [10n, keys[0].address, first.r.report], outsider, 'InvalidEvidence') // it signed the majority report
    await denied(mining, 'proveBehind', [10n, keys[0].address, (await report(10n, [])).report], outsider, 'InvalidEvidence') // a third is no majority
    // The keeper proves it from this node's journal, day by day; three in a row eject the blocker (escrow returned).
    const ctx = { client: c, account: keys[0], distributor: mining.address, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'minecast-keeper-')) }
    for (const { r, entries } of stalled) fs.writeFileSync(path.join(ctx.dir, `31337-${mining.address.toLowerCase()}-${r.report.day}.json`),
      JSON.stringify({ input: { day: r.report.day, launchTime: launch, entries, sourceHash: r.report.sourceHash } }, (_, v) => typeof v === 'bigint' ? v.toString() : v))
    const done = await keep(ctx, launch, await now())
    assert.equal(done.filter(line => line.startsWith('proveBehind') && line.includes(blocker.address)).length, 3)
    assert.equal(await read(registry, 'behindRun', [blocker.address]), 3n)
    assert.equal(await read(registry, 'totalWeightAt', [15n]), 2n * minBond)
    await denied(mining, 'proveBehind', [12n, blocker.address, last.r.report], outsider, 'InvalidPhase') // already out
    await activate(await report(15n), honest) // the majority certifies again
    assert.ok(await read(token, 'mintedForDay', [15n]) > 0n)
  })

  await scenario('keys outside the certified quorum for 14 certified days can be ejected; governance can eject too', async () => {
    await bond(keys[1])
    await at(launch + DAY + HOUR); await send(registry, 'activateNode', [keys[1].address])
    const r5 = await report(5n)
    await reveal(r5, [keys[0]]) // half the stake committed: over the 1/3 floor
    await submit(r5, [keys[0]]) // half the stake: not certified yet
    assert.equal(await read(registry, 'certifiedDays'), 0n)
    await submit(r5, [keys[1]]) // completes the quorum; only the completing batch is credited automatically
    assert.equal(await read(registry, 'certifiedDays'), 1n)
    assert.equal(await read(registry, 'certifiedSigner', [5n, keys[1].address]), true)
    assert.equal(await read(registry, 'certifiedSigner', [5n, keys[0].address]), false)
    await denied(mining, 'proveCertifiedSignature', [5n, keys[2].address], outsider, 'InvalidSignature')
    await send(mining, 'proveCertifiedSignature', [5n, keys[0].address], outsider)
    assert.equal(await read(registry, 'certifiedSigner', [5n, keys[0].address]), true)
    // Fourteen more certified days without keys[1]: it keeps signing (not silent) but is outvoted, so it is out.
    await c.impersonateAccount({ address: mining.address }); await c.setBalance({ address: mining.address, value: parseEther('1') })
    for (let d = 6n; d < 20n; d++) {
      await send(registry, 'noteCertifiedDay', [d], mining.address)
      await send(registry, 'recordCertifiedSignature', [keys[0].address, d], mining.address)
    }
    await send(registry, 'recordSignature', [keys[1].address, 19n], mining.address)
    await denied(registry, 'ejectInactive', [keys[0].address], outsider, 'InvalidPhase')
    await send(registry, 'ejectInactive', [keys[1].address], outsider)
    await denied(registry, 'noteCertifiedDay', [20n], outsider, 'Unauthorized')
    await denied(registry, 'ejectByGovernance', [keys[0].address], admin, 'Unauthorized')
    await c.impersonateAccount({ address: timelock.address }); await c.setBalance({ address: timelock.address, value: parseEther('1') })
    await send(registry, 'ejectByGovernance', [keys[0].address], timelock.address)
    assert.ok(await read(registry, 'withdrawAt', [keys[0].address]) > 0n)
  })

  await scenario('a bonded key commits to its own report, then reveals it once so peers can co-sign it', async () => {
    const r = await report(0n), other = await report(0n, r.entries.map((e, i) => i ? e : { ...e, followers: e.followers + 1n }))
    await c.setBalance({ address: keys[0].address, value: parseEther('10') })
    const digest = openDigest(31337, mining.address, r.report), commitment = commitmentOf(digest, keys[0].address, saltOf(keys[0]))
    await denied(mining, 'commitReport', [0n, commitment], keys[0], 'InvalidPhase') // the cohort is still open
    await at(launch + DAY)
    await denied(mining, 'commitReport', [0n, commitment], outsider, 'InvalidSignature')
    await denied(mining, 'announceReport', [0n, r.report, r.entries], keys[0], 'InvalidSignature') // nothing committed
    await send(mining, 'commitReport', [0n, commitment], keys[0])
    await denied(mining, 'commitReport', [0n, commitment], keys[0], 'InvalidSignature')
    await denied(mining, 'announceReport', [0n, r.report, r.entries], keys[0], 'InvalidSignature') // still phase 1: nothing revealed
    await assert.rejects(submit(r), /InvalidPhase/) // no signature may leak during phase 1 either
    await denied(mining, 'revealCommitment', [0n, digest, saltOf(keys[0])], keys[0], 'InvalidPhase') // phase 1: stays hidden
    await at(launch + DAY + COMMIT)
    await denied(mining, 'announceReport', [0n, r.report, r.entries], keys[0], 'InvalidSignature') // not revealed yet
    await denied(mining, 'revealCommitment', [0n, digest, keccak256('0x01')], keys[0], 'InvalidSignature') // wrong salt
    await send(mining, 'revealCommitment', [0n, digest, saltOf(keys[0])], keys[0])
    await denied(mining, 'commitReport', [0n, commitment], keys[1], 'InvalidPhase') // a revealed digest closes commits
    await denied(mining, 'announceReport', [0n, other.report, other.entries], keys[0], 'InvalidSignature') // not what it committed
    await send(mining, 'announceReport', [0n, r.report, r.entries], keys[0])
    await denied(mining, 'announceReport', [0n, r.report, r.entries], keys[0], 'InvalidSignature')
    assert.equal(await read(mining, 'announcementCount', [0n]), 1n)
    same((await read(mining, 'announcementAt', [0n, 0n]))[0], keys[0].address)
  })

  await scenario('signatures alone cannot certify: over 1/3 of all stake must have committed that exact report', async () => {
    await initialClaims()
    await c.impersonateAccount({ address: dao.address }); await c.setBalance({ address: dao.address, value: parseEther('1') })
    await send(token, 'transfer', [admin, 3n * minBond], dao.address) // treasury tokens fund three more test bonds
    const all = keys.slice(0, 4)
    for (const k of all.slice(1)) await bond(k)
    await at(launch + 12n * DAY)
    for (const k of all.slice(1)) await send(registry, 'activateNode', [k.address])
    const e13 = await mineDay(13n), e14 = await mineDay(14n)
    const r = await report(13n, e13), digest = openDigest(31337, mining.address, r.report)
    await reveal(r, [keys[0]]) // a quarter of the stake built it; the rest only co-sign
    await submit(r, all)
    assert.deepEqual(await read(mining, 'certificate', [digest]), [4n * minBond, 0n])
    assert.equal(await read(mining, 'committedWeight', [digest]), minBond)
    const s14 = await report(14n, e14), digest14 = openDigest(31337, mining.address, s14.report)
    await reveal(s14, [keys[0], keys[1], keys[3]]) // three quarters built it; keys[3] is late to sign
    await submit(s14, all.slice(0, 3))
    assert.ok((await read(mining, 'certificate', [digest14]))[1] > 0n)
    // A proven equivocator's commitment leaves with its signature: 2/4 signed and 1/4 committed lose the quorum.
    const other = await report(14n, [])
    await send(mining, 'proveEquivocation', [keys[1].address, s14.report, await sig(keys[1], s14.report), other.report, await sig(keys[1], other.report)], outsider)
    assert.deepEqual(await read(mining, 'certificate', [digest14]), [2n * minBond, 0n])
    assert.equal(await read(mining, 'committedWeight', [digest14]), minBond)
    await denied(mining, 'publishAllocations', [14n, s14.entries, s14.proofs], outsider, 'InvalidPhase')
    // One self-equivocating key cannot cancel the day: the late honest key restores the quorum.
    await submit(s14, [keys[3]])
    assert.ok((await read(mining, 'certificate', [digest14]))[1] > 0n)
    assert.equal((await read(mining, 'dayInfo', [14n])).contested, false)
    same((await read(mining, 'dayInfo', [14n])).digest, digest14)
  })

  await scenario('governance can only hand over whole future UTC months, never past or partial ones', async () => {
    await c.impersonateAccount({ address: timelock.address }); await c.setBalance({ address: timelock.address, value: parseEther('1') })
    const next = await deploy('MineCastOpenDistributorV4', [token.address, registry.address, staking.address, dao.address])
    await at(launch + 40n * DAY)
    for (const day of [0n, 31n, 75n]) await denied(token, 'scheduleDistributor', [next.address, day], timelock.address, 'InvalidConfiguration')
    await denied(token, 'scheduleDistributor', [alice, 59n], timelock.address, 'InvalidConfiguration')
    await send(token, 'scheduleDistributor', [next.address, 59n], timelock.address) // 2030-03-01
    same(await read(token, 'distributorForDay', [58n]), mining.address); same(await read(token, 'distributorForDay', [59n]), next.address)
    await denied(token, 'scheduleDistributor', [mining.address, 31n], timelock.address, 'InvalidConfiguration')
  })

  await scenario('100 heterogeneous miners: onchain differential allocation and bounded publication gas', async () => {
    const rows = []
    for (let i = 0; i < 100; i++) {
      const wallet = getAddress(toHex(BigInt(i + 1000), { size: 20 }))
      await c.impersonateAccount({ address: wallet }); await c.setBalance({ address: wallet, value: parseEther('1') })
      rows.push([i + 1, wallet, BigInt(i * 1733)])
    }
    const r = await report(0n, await mineDay(0n, rows))
    await reveal(r); await submit(r)
    const receipt = await send(mining, 'publishAllocations', [0n, r.entries, r.proofs])
    assert.ok(receipt.gasUsed < 16000000n)
    t.diagnostic('100-row publication gas: ' + receipt.gasUsed)
    await at(await now() + 2n * DAY); await send(mining, 'activateDay', [0n])
    let sum = 0n
    for (let i = 0; i < rows.length; i++) {
      const allocation = await read(mining, 'allocations', [0n, r.entries[i].wallet])
      assert.equal(allocation[1], r.amounts[i]); assert.ok(allocation[1] <= miningPoolForDay(0) / 100n)
      sum += allocation[1]
    }
    assert.equal(sum, r.report.allocated)
    assert.equal(await read(token, 'mintedForDay', [0n]), miningPoolForDay(0) - sum)
  })
})
