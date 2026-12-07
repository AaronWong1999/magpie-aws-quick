import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startFakeQuick } from './helpers/fake-quick.mjs'
import { handleChatCompletions, resetSpinLedger } from '../lib/handler.mjs'

// A stuck conversation answers with the same short sentence, turn after turn,
// and the client's scheduler keeps asking. Three in a row is the trip.
const STUCK = 'Same block again, no new message from you.'
const script = () => [
  { type: 'text_delta', payload: { delta: STUCK } },
  { type: 'text_complete', payload: { text: STUCK, message_id: 'm1' } },
  { type: 'message_complete', payload: { text: STUCK, message_id: 'm1', tool_calls: [], kernel_thread_id: 'home', initiator: 'user' } },
  { type: 'turn_usage', payload: { input_tokens: 10, output_tokens: 9 } },
]

const CONTROL = '<codex_internal_context source="goal">\nContinue working toward the active thread goal.\n</codex_internal_context>'

let fake
let outpostMgr

before(async () => {
  fake = await startFakeQuick({ script })
  const outpost = {
    outpostId: async () => 'outpost-test-spin',
    session: async () => ({
      ws_host: fake.wsHost,
      id_token: 'test-token',
      actor_arn: 'arn:test',
      provider: 'social',
      aws_account_id: '123456789012',
      usable_until: Math.floor(Date.now() / 1000) + 600,
    }),
  }
  outpostMgr = { ensure: async () => outpost }
})

after(async () => { await fake?.close() })

const turn = (sessionKey) => handleChatCompletions({
  body: { model: 'smart', messages: [{ role: 'user', content: CONTROL }] },
  outpostMgr,
  options: { identity: 'spin-acct', sessionKey, log: () => {} },
})

test('the same short reply three turns running fails the next turn', async () => {
  resetSpinLedger()
  for (let i = 1; i <= 3; i++) {
    const res = await turn('sess-spin')
    assert.equal(res.status, 200, `turn ${i} should still answer`)
    const j = await res.json()
    assert.equal(j.choices[0].message.content, STUCK)
  }
  const res = await turn('sess-spin')
  assert.equal(res.status, 502)
  const body = await res.json()
  assert.match(body.error.message, /no progress/)
  assert.match(body.error.message, /3 turns in a row/)
  // Magpie retries a 502 against the same provider within milliseconds; that
  // retry must fail too, or the loop simply continues past it.
  const retry = await turn('sess-spin')
  assert.equal(retry.status, 502)
  assert.match((await retry.json()).error.message, /Refusing further turns/)
  assert.equal((await retry.json().catch(() => ({}))).error?.code ?? 'quick_no_progress', 'quick_no_progress')
})

test('a user-typed conversation is never failed for repeating itself', async () => {
  resetSpinLedger()
  const typed = () => handleChatCompletions({
    body: { model: 'smart', messages: [{ role: 'user', content: '继续' }] },
    outpostMgr,
    options: { identity: 'spin-acct', sessionKey: 'sess-typed', log: () => {} },
  })
  for (let i = 1; i <= 5; i++) {
    const res = await typed()
    assert.equal(res.status, 200)
  }
})
