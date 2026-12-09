'use strict'

const test = require('brittle')
const path = require('path')
const { EventEmitter } = require('events')
const { loadPlugin } = require('@tetherto/mdk-gateway/workers/lib/plugin-loader')
const { EVENT } = require('@tetherto/mdk-agent')

const PLUGIN_DIR = path.resolve(__dirname, '..')
const APPROVAL_TIMEOUT_MS = 60

// Scripted session double: yields the scripted events as pure AgentEvents;
// on pending_approval it captures the boolean injected via iter.next() and
// branches the way the library's loop does, recording whether the write ran.
function scriptedSession (events, record) {
  return {
    send: async function * (text) {
      record.sent = text
      for (const ev of events) {
        if (ev.type === EVENT.PENDING_APPROVAL) {
          const approved = yield ev
          record.approved = approved
          if (approved) {
            record.writeInvoked = true
            yield { type: EVENT.TOOL_RESULT, name: ev.name, text: '{"status":"SUCCESS"}' }
            yield { type: EVENT.TOKEN, text: 'Rebooted.' }
            yield { type: EVENT.DONE, text: 'Rebooted.' }
          } else {
            const text = approved == null ? '(no operator decision — approval expired, not executed)' : '(rejected by operator — not executed)'
            yield { type: EVENT.TOOL_RESULT, name: ev.name, text }
            yield { type: EVENT.TOKEN, text: 'Not executed.' }
            yield { type: EVENT.DONE }
          }
          return
        }
        yield ev
      }
    }
  }
}

function loadAgentPlugin (events, record, opts = {}) {
  const context = Object.freeze({
    config: Object.freeze({
      agent: Object.freeze({
        approvalTimeoutMs: opts.approvalTimeoutMs || APPROVAL_TIMEOUT_MS,
        ...(opts.provider ? { provider: opts.provider } : {}),
        ...(opts.downloadModel ? { downloadModel: opts.downloadModel } : {}),
        // async, like the real createAgent's createSession — a synchronous double
        // let a missing `await` in the controller pass every test in this file.
        factory: opts.factory || (async () => ({ ...opts.agent, createSession: async () => opts.session || scriptedSession(events, record) }))
      })
    }),
    logger: opts.logger || { error () {}, warn () {}, info () {}, debug () {} },
    onReady: opts.onReady,
    dataProxy: {}
  })
  const plugin = loadPlugin(PLUGIN_DIR, context)
  const byId = (id) => plugin.routes.find(r => r.id === id)._handler
  return {
    status: byId('agent.status'),
    create: byId('agent.session.create'),
    message: byId('agent.session.message'),
    approve: byId('agent.approval.decide'),
    remove: byId('agent.session.delete')
  }
}

function makeReq (user, perms, extra = {}) {
  return {
    params: extra.params || {},
    query: {},
    body: extra.body || {},
    headers: {},
    _info: { user: { userId: user }, perms, authToken: `tok-${user}` }
  }
}

function makeRes () {
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    frames: [],
    head: null,
    writeHead (status, headers) { res.headersSent = true; res.head = { status, headers } },
    write (chunk) { res.frames.push(String(chunk)); return true },
    end () { res.writableEnded = true },
    on () {},
    once () {},
    removeListener () {}
  }
  return res
}

// makeRes() that emits 'close' like a real response whose client went away.
function makeLiveRes () {
  const res = Object.assign(new EventEmitter(), makeRes())
  delete res.on
  delete res.once
  delete res.removeListener
  res.disconnect = () => { res.destroyed = true; res.emit('close') }
  return res
}

function parseFrames (res) {
  return res.frames.map(frame => {
    const match = /^event: (.+)\ndata: (.+)\n\n$/.exec(frame)
    return { type: match[1], data: JSON.parse(match[2]) }
  })
}

async function waitFor (predicate, timeoutMs = 2000) {
  const start = Date.now()
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const CHAT = ['agent:chat']
const CHAT_WRITE = ['agent:chat', 'device:write']

const PLAIN_TURN = [
  { type: EVENT.TOKEN, text: 'All ' },
  { type: EVENT.TOKEN, text: 'good.' },
  { type: EVENT.DONE, text: 'All good.', usage: { totalTokens: 4 } }
]

const WRITE_TURN = [
  { type: EVENT.TOKEN, text: 'Rebooting…' },
  { type: EVENT.TOOL_CALL, name: 'act_device', args: { ref: 'antminer-3', action: 'reboot' } },
  { type: EVENT.PENDING_APPROVAL, name: 'act_device', args: { ref: 'antminer-3', action: 'reboot' } }
]

test('agent plugin - plain turn: envelope stamping and exactly one terminal event', async (t) => {
  const record = {}
  const { create, message } = loadAgentPlugin(PLAIN_TURN, record)

  const { sessionId } = await create(makeReq('op-a', CHAT))
  t.ok(sessionId, 'session created')

  const res = makeRes()
  await message(makeReq('op-a', CHAT, { params: { id: sessionId }, body: { text: 'status?' } }), res)

  t.is(record.sent, 'status?', 'operator text reached the session')
  t.is(res.head.headers['content-type'], 'text/event-stream', 'SSE content type')

  const frames = parseFrames(res)
  t.alike(frames.map(f => f.type), ['token', 'token', 'done'], 'typed events forwarded in order')

  const turnIds = new Set(frames.map(f => f.data.turnId))
  t.is(turnIds.size, 1, 'turnId constant across the turn')
  t.alike(frames.map(f => f.data.seq), [0, 1, 2], 'seq monotonic from 0')
  t.ok(frames.every(f => typeof f.data.ts === 'number'), 'ts stamped')
  t.ok(frames.every(f => !('approvalId' in f.data)), 'no approvalId outside pending_approval')

  const terminals = frames.filter(f => f.type === 'done' || f.type === 'error')
  t.is(terminals.length, 1, 'exactly one terminal event')
  t.is(frames[frames.length - 1].type, 'done', 'terminal event is last')
  t.ok(res.writableEnded, 'stream closed after the terminal event')
})

test('agent plugin - unknown event types are dropped without seq gaps', async (t) => {
  const record = {}
  const script = [PLAIN_TURN[0], { type: 'telemetry_blob', x: 1 }, PLAIN_TURN[1], PLAIN_TURN[2]]
  const { create, message } = loadAgentPlugin(script, record)

  const { sessionId } = await create(makeReq('op-a', CHAT))
  const res = makeRes()
  await message(makeReq('op-a', CHAT, { params: { id: sessionId }, body: { text: 'hi' } }), res)

  const frames = parseFrames(res)
  t.alike(frames.map(f => f.type), ['token', 'token', 'done'], 'unknown event not forwarded')
  t.alike(frames.map(f => f.data.seq), [0, 1, 2], 'seq stays contiguous')
})

test('agent plugin - approve resumes tool_result -> token -> done and runs the write', async (t) => {
  const record = {}
  const { create, message, approve } = loadAgentPlugin(WRITE_TURN, record)

  const { sessionId } = await create(makeReq('op-a', CHAT_WRITE))
  const res = makeRes()
  const streaming = message(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId }, body: { text: 'reboot antminer-3' } }), res)

  await waitFor(() => res.frames.some(f => f.startsWith('event: pending_approval')))
  const pending = parseFrames(res).find(f => f.type === 'pending_approval')
  t.ok(pending.data.approvalId, 'pending_approval carries approvalId')
  t.is(pending.data.name, 'act_device', 'pending_approval names the tool')

  // A second message on the same session while the turn is paused is refused.
  try {
    await message(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId }, body: { text: 'again' } }), makeRes())
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_TURN_ACTIVE', 'one turn at a time per session')
  }

  const decision = await approve(makeReq('op-a', CHAT_WRITE, {
    params: { id: sessionId, approvalId: pending.data.approvalId },
    body: { approved: true }
  }))
  t.is(decision.approved, true, 'decision acknowledged')

  await streaming
  const frames = parseFrames(res)
  t.alike(frames.map(f => f.type), ['token', 'tool_call', 'pending_approval', 'tool_result', 'token', 'done'], 'resume order tool_result -> token -> done')
  t.alike(record.approved, { approved: true, by: 'op-a' }, 'library iterator received the approval, naming the operator')
  t.ok(record.writeInvoked, 'write tool ran')
  t.alike(frames.map(f => f.data.seq), [0, 1, 2, 3, 4, 5], 'seq monotonic across the pause')
  t.is(frames.filter(f => 'approvalId' in f.data).length, 1, 'approvalId only on pending_approval')
  t.ok(res.writableEnded, 'stream closed')

  // The consumed approval id is gone.
  try {
    await approve(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId, approvalId: pending.data.approvalId }, body: { approved: true } }))
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_APPROVAL_NOT_FOUND', 'double-decide rejected')
  }
})

test('agent plugin - an approval by a verified identity names it; a rejection stays a plain false', async (t) => {
  const verified = (extra) => ({ ...makeReq('ignored', CHAT_WRITE, extra), _info: { kind: 'user', sub: 'ops@example.com' } })
  for (const approved of [true, false]) {
    const record = {}
    const { create, message, approve } = loadAgentPlugin(WRITE_TURN, record)
    const { sessionId } = await create(verified())
    const res = makeRes()
    const streaming = message(verified({ params: { id: sessionId }, body: { text: 'reboot antminer-3' } }), res)
    await waitFor(() => res.frames.some(f => f.startsWith('event: pending_approval')))
    const pending = parseFrames(res).find(f => f.type === 'pending_approval')
    await approve(verified({ params: { id: sessionId, approvalId: pending.data.approvalId }, body: { approved } }))
    await streaming
    t.alike(record.approved, approved ? { approved: true, by: 'ops@example.com' } : false, `approved: ${approved}`)
    t.is(Boolean(record.writeInvoked), approved, 'the write runs only when approved')
  }
})

test('agent plugin - the user of an older authVerifier is named too; the local operator is not', async (t) => {
  const local = (extra = {}) => ({ params: extra.params || {}, query: {}, body: extra.body || {}, headers: {}, _info: {} })
  for (const [req, expected] of [[(extra) => makeReq('op-a', CHAT_WRITE, extra), { approved: true, by: 'op-a' }], [local, true]]) {
    const record = {}
    const { create, message, approve } = loadAgentPlugin(WRITE_TURN, record)
    const { sessionId } = await create(req())
    const res = makeRes()
    const streaming = message(req({ params: { id: sessionId }, body: { text: 'reboot antminer-3' } }), res)
    await waitFor(() => res.frames.some(f => f.startsWith('event: pending_approval')))
    const pending = parseFrames(res).find(f => f.type === 'pending_approval')
    await approve(req({ params: { id: sessionId, approvalId: pending.data.approvalId }, body: { approved: true } }))
    await streaming
    t.alike(record.approved, expected)
  }
})

test('agent plugin - approved:false rejects the write and still terminates cleanly', async (t) => {
  const record = {}
  const { create, message, approve } = loadAgentPlugin(WRITE_TURN, record)

  const { sessionId } = await create(makeReq('op-a', CHAT_WRITE))
  const res = makeRes()
  const streaming = message(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId }, body: { text: 'reboot it' } }), res)

  await waitFor(() => res.frames.some(f => f.startsWith('event: pending_approval')))
  const pending = parseFrames(res).find(f => f.type === 'pending_approval')

  await approve(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId, approvalId: pending.data.approvalId }, body: { approved: false } }))
  await streaming

  const frames = parseFrames(res)
  t.is(record.approved, false, 'library iterator received approved=false')
  t.absent(record.writeInvoked, 'write tool never invoked')
  t.ok(frames.find(f => f.type === 'tool_result').data.text.includes('rejected'), 'rejected tool_result forwarded')
  t.is(frames[frames.length - 1].type, 'done', 'turn still ends with done')
})

test('agent plugin - no decision inside the window means reject', async (t) => {
  const record = {}
  const { create, message, approve } = loadAgentPlugin(WRITE_TURN, record, { approvalTimeoutMs: 40 })

  const { sessionId } = await create(makeReq('op-a', CHAT_WRITE))
  const res = makeRes()
  await message(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId }, body: { text: 'reboot it' } }), res)

  t.is(record.approved, null, 'timeout resolves the approval to null (no decision), not false (rejected)')
  t.absent(record.writeInvoked, 'write tool never ran')
  const frames = parseFrames(res)
  const result = frames.find(f => f.type === 'tool_result').data.text
  t.ok(result.includes('approval expired'), 'reported as expired')
  t.absent(result.includes('rejected'), 'not as an operator rejection')
  t.is(frames[frames.length - 1].type, 'done', 'turn terminates')

  const pending = frames.find(f => f.type === 'pending_approval')
  try {
    await approve(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId, approvalId: pending.data.approvalId }, body: { approved: true } }))
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_APPROVAL_NOT_FOUND', 'expired approval cannot be decided late')
  }
})

test('agent plugin - works without auth: an empty _info binds to the local operator', async (t) => {
  const record = {}
  const { create, message, remove } = loadAgentPlugin(PLAIN_TURN, record)

  // No auth plugin installed: nothing stamped _info, every caller is 'local'.
  const bare = (extra = {}) => ({ params: {}, query: {}, body: {}, headers: {}, _info: {}, ...extra })

  const { sessionId } = await create(bare())
  t.ok(sessionId, 'session created with no identity on the request')

  const res = makeRes()
  await message(bare({ params: { id: sessionId }, body: { text: 'status?' } }), res)
  t.is(parseFrames(res).pop().type, 'done', 'full turn streamed without auth')

  const gone = await remove(bare({ params: { id: sessionId } }))
  t.is(gone.deleted, true, 'session deleted without auth')
})

test('agent plugin - identity comes from the token, never the body', async (t) => {
  const record = {}
  const { create, message } = loadAgentPlugin(PLAIN_TURN, record)

  // The body claims another user; the session still binds to the token user.
  const { sessionId } = await create(makeReq('op-a', CHAT, { body: { user: 'op-b' } }))

  const res = makeRes()
  await message(makeReq('op-a', CHAT, { params: { id: sessionId }, body: { text: 'hi', user: 'op-b' } }), res)
  t.is(parseFrames(res).pop().type, 'done', 'token user can use the session')

  try {
    await message(makeReq('op-b', CHAT, { params: { id: sessionId }, body: { text: 'hi' } }), makeRes())
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_SESSION_NOT_FOUND', 'the body claim bought op-b nothing')
  }
})

test('agent plugin - another user cannot touch a session or its approvals', async (t) => {
  const record = {}
  const { create, message, approve } = loadAgentPlugin(WRITE_TURN, record)

  const { sessionId } = await create(makeReq('op-a', CHAT_WRITE))

  try {
    await message(makeReq('op-b', CHAT_WRITE, { params: { id: sessionId }, body: { text: 'hi' } }), makeRes())
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_SESSION_NOT_FOUND', 'foreign session reads as missing')
    t.is(err.statusCode, 404, 'not a 403 — existence never leaks')
  }

  const res = makeRes()
  const streaming = message(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId }, body: { text: 'reboot it' } }), res)
  await waitFor(() => res.frames.some(f => f.startsWith('event: pending_approval')))
  const pending = parseFrames(res).find(f => f.type === 'pending_approval')

  try {
    await approve(makeReq('op-b', CHAT_WRITE, { params: { id: sessionId, approvalId: pending.data.approvalId }, body: { approved: true } }))
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_SESSION_NOT_FOUND', 'user B cannot decide user A approvals')
  }

  await approve(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId, approvalId: pending.data.approvalId }, body: { approved: false } }))
  await streaming
  t.pass()
})

test('agent plugin - delete session removes it for good', async (t) => {
  const record = {}
  const { create, message, remove } = loadAgentPlugin(PLAIN_TURN, record)

  const { sessionId } = await create(makeReq('op-a', CHAT))
  const gone = await remove(makeReq('op-a', CHAT, { params: { id: sessionId } }))
  t.alike(gone, { sessionId, deleted: true }, 'delete acknowledged')

  try {
    await message(makeReq('op-a', CHAT, { params: { id: sessionId }, body: { text: 'hi' } }), makeRes())
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_SESSION_NOT_FOUND', 'deleted session is gone')
  }

  try {
    await remove(makeReq('op-a', CHAT, { params: { id: sessionId } }))
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_SESSION_NOT_FOUND', 'double delete is 404')
    t.is(err.statusCode, 404, 'carries 404')
  }
})

test('agent plugin - delete is gated on ownership', async (t) => {
  const record = {}
  const { create, remove } = loadAgentPlugin(PLAIN_TURN, record)

  const { sessionId } = await create(makeReq('op-a', CHAT))

  try {
    await remove(makeReq('op-b', CHAT, { params: { id: sessionId } }))
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_SESSION_NOT_FOUND', 'user B cannot delete user A session')
    t.is(err.statusCode, 404, 'reads as missing — existence never leaks')
  }
})

test('agent plugin - delete is refused while a turn is active', async (t) => {
  const record = {}
  const { create, message, approve, remove } = loadAgentPlugin(WRITE_TURN, record)

  const { sessionId } = await create(makeReq('op-a', CHAT_WRITE))
  const res = makeRes()
  const streaming = message(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId }, body: { text: 'reboot it' } }), res)

  await waitFor(() => res.frames.some(f => f.startsWith('event: pending_approval')))
  try {
    await remove(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId } }))
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_TURN_ACTIVE', 'no delete under a paused turn')
    t.is(err.statusCode, 409, 'carries 409')
  }

  const pending = parseFrames(res).find(f => f.type === 'pending_approval')
  await approve(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId, approvalId: pending.data.approvalId }, body: { approved: false } }))
  await streaming

  await remove(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId } }))
  t.pass('delete succeeds once the turn is over')
})

test('agent plugin - unknown session is 404', async (t) => {
  const record = {}
  const { message } = loadAgentPlugin(PLAIN_TURN, record)
  try {
    await message(makeReq('op-a', CHAT, { params: { id: 'nope' }, body: { text: 'hi' } }), makeRes())
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_AGENT_SESSION_NOT_FOUND', 'missing session rejected')
    t.is(err.statusCode, 404, 'carries 404')
  }
})

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

test('agent plugin - a client that disconnects ends the turn and frees the session', async (t) => {
  const record = { yielded: 0 }
  const session = {
    send: async function * (text, { signal }) {
      record.signal = signal
      try {
        for (let i = 0; i < 50; i++) {
          record.yielded++
          yield { type: EVENT.TOKEN, text: `t${i} ` }
          await sleep(10)
        }
        yield { type: EVENT.DONE }
      } finally {
        record.returned = true
      }
    }
  }
  const { create, message } = loadAgentPlugin([], record, { session })
  const { sessionId } = await create(makeReq('op-a', CHAT))

  const res = makeLiveRes()
  const streaming = message(makeReq('op-a', CHAT, { params: { id: sessionId }, body: { text: 'long answer' } }), res)
  await waitFor(() => res.frames.length >= 2)
  res.disconnect()
  await streaming

  t.ok(record.signal.aborted, 'the turn signal the session got was aborted')
  t.ok(record.returned, 'the session generator was returned')
  t.ok(record.yielded < 10, `the turn stopped early (${record.yielded} of 50 events)`)

  record.returned = false
  const next = makeLiveRes()
  await message(makeReq('op-a', CHAT, { params: { id: sessionId }, body: { text: 'again' } }), next)
  t.is(parseFrames(next).pop().type, 'done', 'the session takes the next turn: no ERR_AGENT_TURN_ACTIVE')
})

test('agent plugin - a disconnect during a pending approval rejects the write at once', async (t) => {
  const record = {}
  const { create, message } = loadAgentPlugin(WRITE_TURN, record, { approvalTimeoutMs: 10000 })
  const { sessionId } = await create(makeReq('op-a', CHAT_WRITE))

  const res = makeLiveRes()
  const started = Date.now()
  const streaming = message(makeReq('op-a', CHAT_WRITE, { params: { id: sessionId }, body: { text: 'reboot it' } }), res)
  await waitFor(() => res.frames.some(f => f.startsWith('event: pending_approval')))
  res.disconnect()
  await streaming

  t.absent(record.writeInvoked, 'the write never ran')
  t.ok(Date.now() - started < 5000, 'without waiting for the approval timeout')
})

test('agent plugin - a Gateway token identity ({ kind, sub }) owns its sessions', async (t) => {
  const record = {}
  const { create, message } = loadAgentPlugin(PLAIN_TURN, record)
  const as = (sub, extra = {}) => ({ params: {}, query: {}, body: {}, headers: {}, _info: { kind: 'user', sub }, ...extra })

  const { sessionId } = await create(as('ankit@example.com'))
  const res = makeRes()
  await message(as('ankit@example.com', { params: { id: sessionId }, body: { text: 'hi' } }), res)
  t.is(parseFrames(res).pop().type, 'done')
  await t.exception(message(as('someone-else', { params: { id: sessionId }, body: { text: 'hi' } }), makeRes()), /ERR_AGENT_SESSION_NOT_FOUND/)
})

test('agent plugin - tools withheld by strict gating are logged when the agent is created', async (t) => {
  const warnings = []
  const logger = { error () {}, info () {}, debug () {}, warn: (...args) => warnings.push(args.join(' ')) }
  const { create } = loadAgentPlugin(PLAIN_TURN, {}, {
    logger,
    agent: { tools: [{ name: 'get_site_overview' }], skipped: [{ name: 'site_summary', reason: 'not agent-enabled' }] }
  })

  await create(makeReq('op-a', CHAT))

  t.is(warnings.length, 1, 'one warning for the whole skipped set')
  t.ok(warnings[0].includes('site_summary (not agent-enabled)'), 'names the tool and why it was skipped')
  t.ok(warnings[0].includes('strictToolGating'), 'points at the setting that admits it')
})

test('agent plugin - manifest defaults agent.provider to QVAC managed mode', (t) => {
  const manifest = require(path.join(PLUGIN_DIR, 'mdk-plugin.json'))
  const providerSetup = manifest.setup.find(s => s.key === 'agent.provider')
  t.ok(providerSetup, 'agent.provider setup entry exists')
  const parsed = JSON.parse(providerSetup.default)
  t.alike(parsed, { kind: 'qvac', model: 'qwen3-4b' }, 'defaults to local QVAC managed mode without baseURL')
})

test('agent plugin - starts the model at boot via onReady and logs waitReady events', async (t) => {
  const readyCbs = []
  const infos = []
  const warnings = []
  let creates = 0
  let waitReadyCalls = 0
  const logger = {
    error () {},
    debug () {},
    info: (...args) => infos.push(args.join(' ')),
    warn: (...args) => warnings.push(args.join(' '))
  }
  const { create } = loadAgentPlugin(PLAIN_TURN, {}, {
    logger,
    onReady: (fn) => readyCbs.push(fn),
    factory: async () => {
      creates++
      return {
        waitReady: async ({ onWait, onWarning }) => {
          waitReadyCalls++
          onWait(1, 3000)
          onWarning('running on CPU')
          return 3000
        },
        createSession: async () => scriptedSession(PLAIN_TURN, {})
      }
    }
  })

  t.is(readyCbs.length, 1, 'registered one onReady hook')
  t.is(creates, 0, 'does not start before onReady fires')

  readyCbs[0]()
  await waitFor(() => waitReadyCalls === 1)

  t.is(creates, 1, 'created the agent on boot')
  t.ok(infos.some(m => m.includes('agent model loading')), 'logged model loading wait')
  t.ok(warnings.some(m => m.includes('running on CPU')), 'logged provider warning')

  await create(makeReq('op-a', CHAT))
  t.is(creates, 1, 'first session reuses the boot-warmed agent')
})

test('agent plugin - a failed boot waitReady closes the agent and lets the next request retry', async (t) => {
  const readyCbs = []
  const errors = []
  let attempts = 0
  let closed = 0
  const logger = {
    info () {},
    warn () {},
    debug () {},
    error: (...args) => errors.push(args.join(' '))
  }
  const { create } = loadAgentPlugin(PLAIN_TURN, {}, {
    logger,
    onReady: (fn) => readyCbs.push(fn),
    factory: async () => {
      attempts++
      const attempt = attempts
      return {
        waitReady: async () => {
          if (attempt === 1) throw new Error('model download failed')
          return 100
        },
        close: async () => { closed++ },
        createSession: async () => scriptedSession(PLAIN_TURN, {})
      }
    }
  })

  readyCbs[0]()
  await waitFor(() => errors.length === 1)

  t.is(closed, 1, 'closed the failed agent before clearing cache')
  t.ok(errors[0].includes('model download failed'), 'logged the startup failure')

  const { sessionId } = await create(makeReq('op-a', CHAT))
  t.ok(sessionId, 'next request retried and succeeded')
  t.is(attempts, 2, 'constructed a fresh agent on retry')
})

test('agent plugin - GET /agent/status tracks idle -> downloading -> loading -> ready', async (t) => {
  const readyCbs = []
  let finishDownload
  let finishLoad
  const { status } = loadAgentPlugin(PLAIN_TURN, {}, {
    onReady: (fn) => readyCbs.push(fn),
    provider: { kind: 'qvac', model: 'qwen3-4b' },
    downloadModel: async (model, { onProgress }) => {
      onProgress({ progress: 0.42, downloadedBytes: 1000, totalBytes: 2380 })
      await new Promise(resolve => { finishDownload = resolve })
      return { skipped: false, modelId: 'QWEN3_4B_INST_Q4_K_M' }
    },
    factory: async () => ({
      provider: { modelId: 'QWEN3_4B_INST_Q4_K_M' },
      waitReady: async () => {
        await new Promise(resolve => { finishLoad = resolve })
        return 50
      },
      createSession: async () => scriptedSession(PLAIN_TURN, {})
    })
  })

  t.is((await status()).state, 'idle', 'starts idle before onReady')

  readyCbs[0]()
  await waitFor(() => typeof finishDownload === 'function')
  const dl = await status()
  t.is(dl.state, 'downloading', 'reports downloading state')
  t.is(dl.model, 'QWEN3_4B_INST_Q4_K_M', 'resolves model alias')
  t.is(dl.progress, 0.42, 'reports normalized 0..1 progress')
  t.is(dl.downloadedBytes, 1000, 'reports downloaded bytes')
  t.is(dl.totalBytes, 2380, 'reports total bytes')
  t.is(dl.error, null, 'no error while downloading')

  finishDownload()
  await waitFor(() => typeof finishLoad === 'function')
  const loading = await status()
  t.is(loading.state, 'loading', 'transitions to loading after download')
  t.is(loading.progress, null, 'clears byte progress while loading into memory')

  finishLoad()
  await waitFor(async () => (await status()).state === 'ready')
  const ready = await status()
  t.is(ready.state, 'ready', 'reaches ready after waitReady resolves')
  t.is(ready.error, null, 'no error when ready')
})

test('agent plugin - GET /agent/status reports error on failure and clears on retry', async (t) => {
  const readyCbs = []
  let fail = true
  const { status, create } = loadAgentPlugin(PLAIN_TURN, {}, {
    onReady: (fn) => readyCbs.push(fn),
    provider: { kind: 'qvac', model: 'qwen3-4b' },
    factory: async () => ({
      waitReady: async () => {
        if (fail) throw new Error('gpu init failed')
        return 10
      },
      createSession: async () => scriptedSession(PLAIN_TURN, {})
    })
  })

  readyCbs[0]()
  await waitFor(async () => (await status()).state === 'error')
  const failed = await status()
  t.is(failed.state, 'error', 'reports error state')
  t.is(failed.error, 'gpu init failed', 'carries the error message')

  fail = false
  await create(makeReq('op-a', CHAT))
  const recovered = await status()
  t.is(recovered.state, 'ready', 'recovers to ready after retry succeeds')
  t.is(recovered.error, null, 'clears previous error')
})

test('model-download - normalizes progress, closes SDK, and skips cleanly when SDK is missing', async (t) => {
  const { resolveModelId, downloadModel } = require('../lib/model-download')
  t.is(resolveModelId('qwen3-4b'), 'QWEN3_4B_INST_Q4_K_M', 'maps qwen3-4b alias')
  t.is(resolveModelId('CUSTOM_MODEL'), 'CUSTOM_MODEL', 'passes explicit ids through')

  const skipped = await downloadModel('qwen3-4b', { loadSdk: async () => null })
  t.alike(skipped, { skipped: true, reason: 'sdk_unavailable', modelId: 'QWEN3_4B_INST_Q4_K_M' }, 'skips when SDK is not installed')

  const seen = []
  let closed = 0
  let receivedAsset = null
  const result = await downloadModel('qwen3-4b', {
    loadSdk: async () => ({
      QWEN3_4B_INST_Q4_K_M: 'pear://qwen3-4b',
      downloadAsset: async ({ assetSrc, onProgress }) => {
        receivedAsset = assetSrc
        onProgress({ percentage: 50, downloaded: 500, total: 1000 })
        onProgress({ percentage: 100, downloaded: 1000, total: 1000 })
      },
      close: async () => { closed++ }
    }),
    onProgress: (p) => seen.push(p)
  })

  t.alike(result, { skipped: false, modelId: 'QWEN3_4B_INST_Q4_K_M' }, 'returns completed download')
  t.is(receivedAsset, 'pear://qwen3-4b', 'uses catalog assetSrc exported by @qvac/sdk')
  t.alike(seen, [
    { progress: 0.5, downloadedBytes: 500, totalBytes: 1000 },
    { progress: 1, downloadedBytes: 1000, totalBytes: 1000 }
  ], 'normalizes percentage to 0..1 with byte counts')
  t.is(closed, 1, 'always closes the SDK after download')
})

test('agent plugin - normalizes managed QVAC provider model alias without duplicating modelConfig defaults', async (t) => {
  let received = null
  const { create } = loadAgentPlugin(PLAIN_TURN, {}, {
    provider: { kind: 'qvac', model: 'qwen3-4b' },
    factory: async (cfg) => {
      received = cfg
      return { createSession: async () => scriptedSession(PLAIN_TURN, {}) }
    }
  })

  await create(makeReq('op-a', CHAT))
  t.is(received.provider.model, 'QWEN3_4B_INST_Q4_K_M', 'resolves qwen3-4b alias before passing to createAgent')
  t.is(received.provider.modelConfig, undefined, 'leaves modelConfig defaults to @tetherto/mdk-agent')

  let overrideReceived = null
  const override = loadAgentPlugin(PLAIN_TURN, {}, {
    provider: { kind: 'qvac', mode: 'managed', baseURL: 'http://127.0.0.1:11500/v1', model: 'qwen3-4b', modelConfig: { tools: false, ctx_size: 8192 } },
    factory: async (cfg) => {
      overrideReceived = cfg
      return { createSession: async () => scriptedSession(PLAIN_TURN, {}) }
    }
  })

  await override.create(makeReq('op-a', CHAT))
  t.is(overrideReceived.provider.model, 'QWEN3_4B_INST_Q4_K_M', 'explicit mode: managed wins over baseURL')
  t.alike(overrideReceived.provider.modelConfig, { tools: false, ctx_size: 8192 }, 'preserves explicit modelConfig overrides')

  let externalReceived = null
  const external = loadAgentPlugin(PLAIN_TURN, {}, {
    provider: { kind: 'qvac', baseURL: 'http://127.0.0.1:11500/v1', model: 'qwen3-4b' },
    factory: async (cfg) => {
      externalReceived = cfg
      return { createSession: async () => scriptedSession(PLAIN_TURN, {}) }
    }
  })

  await external.create(makeReq('op-a', CHAT))
  t.is(externalReceived.provider.model, 'qwen3-4b', 'leaves external mode provider untouched')
  t.is(externalReceived.provider.modelConfig, undefined, 'does not inject modelConfig in external mode')
})

test('agent plugin - a pre-fetch error logs a warning and still falls through to managed mode startup', async (t) => {
  const readyCbs = []
  const warnings = []
  const logger = {
    error () {},
    info () {},
    debug () {},
    warn: (...args) => warnings.push(args.join(' '))
  }
  const { status, create } = loadAgentPlugin(PLAIN_TURN, {}, {
    logger,
    onReady: (fn) => readyCbs.push(fn),
    provider: { kind: 'qvac', model: 'qwen3-4b' },
    downloadModel: async () => { throw new Error('transient p2p timeout') },
    factory: async () => ({
      provider: { modelId: 'QWEN3_4B_INST_Q4_K_M' },
      waitReady: async () => 25,
      createSession: async () => scriptedSession(PLAIN_TURN, {})
    })
  })

  readyCbs[0]()
  await waitFor(async () => (await status()).state === 'ready')

  t.is((await status()).state, 'ready', 'reaches ready despite pre-fetch error')
  t.is((await status()).error, null, 'no error after fallback succeeds')
  t.ok(warnings.some(w => w.includes('transient p2p timeout')), 'logs pre-fetch failure as warning')
  const { sessionId } = await create(makeReq('op-a', CHAT))
  t.ok(sessionId, 'sessions work normally after pre-fetch fallback')
})

test('model-download - trims aliases, ignores prototype keys, handles NaN percentage, and tolerates sync close()', async (t) => {
  const { resolveModelId, downloadModel } = require('../lib/model-download')
  t.is(resolveModelId(' qwen3-4b '), 'QWEN3_4B_INST_Q4_K_M', 'trims whitespace before alias lookup')
  t.is(resolveModelId('toString'), 'toString', 'ignores Object.prototype keys')

  const seen = []
  let closed = 0
  await downloadModel('qwen3-4b', {
    loadSdk: async () => ({
      QWEN3_4B_INST_Q4_K_M: 'pear://qwen3-4b',
      downloadAsset: async ({ onProgress }) => {
        onProgress({ percentage: NaN, downloaded: 500, total: 1000 })
        onProgress({ percentage: Infinity, downloaded: Infinity, total: 1000 })
      },
      close: () => { closed++ }
    }),
    onProgress: (p) => seen.push(p)
  })

  t.is(closed, 1, 'synchronous close() succeeds without throwing')
  t.alike(seen, [
    { progress: 0.5, downloadedBytes: 500, totalBytes: 1000 },
    { progress: null, downloadedBytes: null, totalBytes: 1000 }
  ], 'falls back to byte ratio on NaN percentage and rejects non-finite values')
})
