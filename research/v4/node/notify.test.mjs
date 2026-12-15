import { test } from 'node:test'
import assert from 'node:assert/strict'
import { message, send, uuidFor } from './notify.mjs'

const pool = 103_329_428n * 10n ** 18n

test('daily notifications fit the client limits (title 32, body 128) and say what the day holds', () => {
  for (const day of [1n, 9_999n]) for (const n of [1n, 99_999n]) for (const kind of ['open', 'evening']) {
    const m = message(kind, { day, pool, miners: n, yesterday: n, hoursLeft: 10 })
    assert.ok([...m.title].length <= 32 && [...m.body].length <= 128, JSON.stringify(m))
  }
  assert.deepEqual(message('open', { day: 5n, pool, miners: 0n, yesterday: 7n, hoursLeft: 24 }),
    { title: 'Day 5 is open ⛏️', body: "Today's pool: 103.3M CAST. 7 miners took part yesterday. Cast now to take your share." })
  assert.equal(message('evening', { day: 5n, pool, miners: 1n, yesterday: 0n, hoursLeft: 10 }).title, '1 miner today')
})

test('a notification id is a stable UUID per day and kind, so a repeated cron run sends nothing new', async () => {
  const id = uuidFor('8453:5:open')
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(id, uuidFor('8453:5:open')); assert.notEqual(id, uuidFor('8453:5:evening'))
  let sent
  await send('key', { title: 't', body: 'b', uuid: id }, async (url, init) => { sent = { url, init }; return Response.json({ ok: true }) })
  const body = JSON.parse(sent.init.body)
  assert.equal(sent.init.headers['x-api-key'], 'key')
  assert.deepEqual(body, { target_fids: [], notification: { title: 't', body: 'b', target_url: 'https://minecastfc.xyz/', uuid: id } })
  await assert.rejects(send('key', { title: 't', body: 'b', uuid: id }, async () => new Response('no', { status: 402 })), /Neynar 402/)
})
