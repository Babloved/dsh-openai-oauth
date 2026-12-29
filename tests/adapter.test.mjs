import assert from 'node:assert/strict'
import test from 'node:test'
import { CodexAppServerAdapter } from '../lib/index.js'

class FakeServer {
  events = []
  responses = []
  turnInput = ''
  dynamicTools = []
  toolCall = undefined

  async account() { return { type: 'chatgpt' } }
  async models() {
    return [{
      id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol', hidden: false,
      inputModalities: ['text', 'image'], defaultReasoningEffort: 'high',
      supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }],
    }]
  }
  async startThread(input) { this.dynamicTools = input.dynamicTools ?? []; return 'thread-1' }
  async startTurn(_threadId, input) {
    this.turnInput = input.input[0].text
    const call = this.toolCall ?? { tool: 'echo', arguments: { text: 'ping' } }
    this.events.push({
      method: 'item/tool/call', requestId: 7,
      params: { threadId: 'thread-1', callId: 'call-1', tool: call.tool, arguments: call.arguments },
    })
    return 'turn-1'
  }
  nextEvent(_threadId, signal) {
    const event = this.events.shift()
    if (event) return Promise.resolve(event)
    return new Promise((_resolve, reject) => {
      const timer = setTimeout(() => {}, 100)
      const abort = () => {
        clearTimeout(timer)
        reject(signal.reason)
      }
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
    })
  }
  respond(id, result) {
    this.responses.push({ id, result })
    this.events.push(
      { method: 'item/agentMessage/delta', params: { threadId: 'thread-1', itemId: 'answer', delta: 'pong' } },
      { method: 'item/completed', params: { threadId: 'thread-1', item: { id: 'answer', type: 'agentMessage' } } },
      { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } },
    )
  }
}

const base = {
  provider: 'openai-codex', model: 'gpt-5.6-sol', sessionId: 'session-1',
  tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
}

test('bridges a Codex dynamic tool call across two Harness model steps', async () => {
  const server = new FakeServer()
  const adapter = new CodexAppServerAdapter(server)
  const first = await Array.fromAsync(adapter.stream({
    ...base,
    messages: [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ping' }] },
      { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'runtime context' }] },
    ],
  }))
  assert.equal(server.turnInput, 'ping\n\nruntime context')
  assert.deepEqual(first.at(-1).reason, { kind: 'tool-calls' })
  assert.equal(first.find(chunk => chunk.type === 'block-end').block.id, 'call-1')

  const second = await Array.fromAsync(adapter.stream({
    ...base,
    messages: [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ping' }] },
      { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'openai-codex', model: 'gpt-5.6-sol' }, content: [{ type: 'tool-call', id: 'call-1', name: 'echo', arguments: '{"text":"ping"}' }] },
      { id: 't1', role: 'tool', source: { kind: 'tool', callId: 'call-1' }, toolCallId: 'call-1', content: [{ type: 'text', text: 'pong-from-harness' }], isError: false },
    ],
  }))
  assert.equal(server.responses[0].result.contentItems[0].text, 'pong-from-harness')
  assert.equal(second.find(chunk => chunk.type === 'block-end').block.text, 'pong')
  assert.deepEqual(second.at(-1).reason, { kind: 'stop' })
})

test('maps reserved Harness mcp__ tool names to Codex-safe wire names and back', async () => {
  const server = new FakeServer()
  server.toolCall = { tool: 'mcp_nx__nx_add_base_view', arguments: { q: 1 } }
  const adapter = new CodexAppServerAdapter(server)
  const tools = [
    { name: 'mcp__nx__nx_add_base_view', description: 'nx', parameters: { type: 'object' } },
    { name: 'mcp', description: 'reserved', parameters: { type: 'object' } },
    { name: 'echo', description: 'echo', parameters: { type: 'object' } },
  ]
  const chunks = await Array.fromAsync(adapter.stream({
    ...base,
    sessionId: 'session-reserved',
    tools,
    messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'open the base view' }] }],
  }))
  assert.deepEqual(server.dynamicTools.map(tool => tool.name), [
    'mcp_nx__nx_add_base_view',
    'mcp_',
    'echo',
  ])
  for (const tool of server.dynamicTools) {
    assert.match(tool.name, /^[a-zA-Z0-9_-]+$/)
    assert.ok(tool.name !== 'mcp' && !tool.name.startsWith('mcp__'))
  }
  const call = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(call.block.name, 'mcp__nx__nx_add_base_view')
})

function replyServer(starts) {
  return {
    events: [],
    async account() { return { type: 'chatgpt' } },
    async models() { return [] },
    async startThread() { return 'thread-image' },
    async startTurn(_threadId, input) {
      starts.push(input)
      this.events.push(
        { method: 'item/agentMessage/delta', params: { threadId: 'thread-image', itemId: 'a', delta: 'Red' } },
        { method: 'item/completed', params: { threadId: 'thread-image', item: { id: 'a', type: 'agentMessage' } } },
        { method: 'turn/completed', params: { threadId: 'thread-image', turn: { id: 'turn-image', status: 'completed' } } },
      )
      return 'turn-image'
    },
    nextEvent() { return Promise.resolve(this.events.shift()) },
  }
}

test('bridges images in the new user input to Codex input items as data URLs', async () => {
  const starts = []
  const attachments = {
    async readImage(ref) {
      return { data: new Uint8Array([1, 2, 3]), ref: { mediaType: ref.mediaType } }
    },
  }
  const adapter = new CodexAppServerAdapter(replyServer(starts), () => attachments)
  const image = {
    type: 'image',
    attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
  }
  const chunks = await Array.fromAsync(adapter.stream({
    ...base,
    sessionId: 'session-image',
    messages: [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'look' }, image] },
    ],
  }))
  assert.deepEqual(starts[0].input, [
    { type: 'text', text: 'look' },
    { type: 'image', url: `data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}` },
  ])
  assert.equal(chunks.find(chunk => chunk.type === 'block-end').block.text, 'Red')
})

test('ignores images in earlier history instead of failing the turn', async () => {
  const starts = []
  const adapter = new CodexAppServerAdapter(replyServer(starts), () => {
    throw new Error('history images must not be read')
  })
  const image = {
    type: 'image',
    attachment: { attachmentId: 'sha256:def', mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
  }
  const chunks = await Array.fromAsync(adapter.stream({
    ...base,
    sessionId: 'session-history-image',
    messages: [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'look' }, image] },
      { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'openai-codex', model: 'gpt-5.6-sol' }, content: [{ type: 'text', text: 'a red square' }] },
      { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next question' }] },
    ],
  }))
  assert.deepEqual(starts[0].input, [{ type: 'text', text: 'next question' }])
  assert.equal(chunks.find(chunk => chunk.type === 'block-end').block.text, 'Red')
})

test('enables Codex image generation and forwards generated images as assistant image blocks', async () => {
  const threadInputs = []
  const png = Buffer.from([137, 80, 78, 71])
  const server = {
    events: [],
    async account() { return { type: 'chatgpt' } },
    async models() { return [] },
    async startThread(input) { threadInputs.push(input); return 'thread-gen' },
    async startTurn() {
      this.events.push(
        { method: 'item/started', params: { threadId: 'thread-gen', item: { id: 'img-1', type: 'imageGeneration', status: 'in_progress' } } },
        { method: 'item/completed', params: { threadId: 'thread-gen', item: { id: 'img-1', type: 'imageGeneration', status: 'completed', result: png.toString('base64'), savedPath: 'C:\\tmp\\img-1.png' } } },
        { method: 'item/agentMessage/delta', params: { threadId: 'thread-gen', itemId: 'm1', delta: 'Done' } },
        { method: 'item/completed', params: { threadId: 'thread-gen', item: { id: 'm1', type: 'agentMessage' } } },
        { method: 'turn/completed', params: { threadId: 'thread-gen', turn: { id: 'turn-gen', status: 'completed' } } },
      )
      return 'turn-gen'
    },
    nextEvent() { return Promise.resolve(this.events.shift()) },
  }
  const saved = []
  const attachments = {
    async readImage() { throw new Error('not used') },
    async saveImage(input) {
      saved.push(input)
      return { attachmentId: 'sha256:gen', mediaType: input.mediaType, bytes: input.data.length, width: 1, height: 1 }
    },
  }
  const adapter = new CodexAppServerAdapter(server, () => attachments)
  const chunks = await Array.fromAsync(adapter.stream({
    ...base,
    sessionId: 'session-gen',
    messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'draw a red circle' }] }],
  }))
  const features = threadInputs[0].config?.features
  assert.equal(features.image_generation, true)
  assert.equal(features.shell_tool, false)
  assert.equal(features.browser_use, false)
  assert.equal(saved.length, 1)
  assert.deepEqual(Array.from(saved[0].data), Array.from(png))
  const image = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'image')
  assert.equal(image.block.attachment.attachmentId, 'sha256:gen')
  const text = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'text')
    .map(chunk => chunk.block.text).join('')
  assert.equal(text, 'Done')
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
})

function interruptibleServer(onTurn) {
  const state = { starts: [], interrupts: [], responses: [] }
  const waiters = []
  const queued = []
  const push = (event) => {
    const waiter = waiters.shift()
    if (waiter) waiter(event)
    else queued.push(event)
  }
  return {
    state, push,
    async account() { return { type: 'chatgpt' } },
    async models() { return [] },
    async startThread() { return 'thread-abort' },
    async startTurn(_threadId, input) {
      state.starts.push(input)
      const turnId = `turn-${state.starts.length}`
      onTurn?.(state.starts.length, turnId, push)
      return turnId
    },
    nextEvent(_threadId, signal) {
      if (queued.length > 0) return Promise.resolve(queued.shift())
      return new Promise((resolve, reject) => {
        const waiter = (event) => resolve(event)
        waiters.push(waiter)
        signal?.addEventListener('abort', () => {
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          reject(signal.reason ?? new Error('aborted'))
        }, { once: true })
      })
    },
    respond(id, result) { state.responses.push({ id, result }) },
    async interrupt(_threadId, turnId) {
      state.interrupts.push(turnId)
      setTimeout(() => {
        push({ method: 'item/agentMessage/delta', params: { threadId: 'thread-abort', itemId: 'm-first', delta: 'partial' } })
        push({ method: 'turn/completed', params: { threadId: 'thread-abort', turn: { id: turnId, status: 'interrupted' } } })
      }, 5)
    },
  }
}

function completedTurnEvents(turnId, itemId, text) {
  return [
    { method: 'item/agentMessage/delta', params: { threadId: 'thread-abort', itemId, delta: text } },
    { method: 'item/completed', params: { threadId: 'thread-abort', item: { id: itemId, type: 'agentMessage' } } },
    { method: 'turn/completed', params: { threadId: 'thread-abort', turn: { id: turnId, status: 'completed' } } },
  ]
}

test('drains an interrupted Codex turn so the next message starts fresh', async () => {
  const server = interruptibleServer((turn, turnId, push) => {
    if (turn === 2) for (const event of completedTurnEvents(turnId, 'm-second', 'OK.')) push(event)
  })
  const adapter = new CodexAppServerAdapter(server)
  const controller = new AbortController()
  const first = (async () => {
    try {
      for await (const _chunk of adapter.stream({
        ...base,
        sessionId: 'session-abort',
        signal: controller.signal,
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'long answer' }] }],
      })) { /* consume */ }
    } catch { /* expected abort */ }
  })()
  while (server.state.starts.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  controller.abort()
  await first
  assert.deepEqual(server.state.interrupts, ['turn-1'])

  let text = ''
  let finish
  for await (const chunk of adapter.stream({
    ...base,
    sessionId: 'session-abort',
    messages: [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'long answer' }] },
      { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Reply with exactly: OK.' }] },
    ],
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish') finish = chunk.reason
  }
  assert.equal(server.state.starts.length, 2)
  assert.equal(text, 'OK.')
  assert.deepEqual(finish, { kind: 'stop' })
})

test('cancels a stale pending tool call when the user moves to a new message', async () => {
  const server = interruptibleServer((turn, turnId, push) => {
    if (turn === 1) {
      push({ method: 'item/tool/call', requestId: 9, params: { threadId: 'thread-abort', callId: 'call-old', tool: 'echo', arguments: {} } })
    } else {
      for (const event of completedTurnEvents(turnId, 'm-fresh', 'OK.')) push(event)
    }
  })
  const adapter = new CodexAppServerAdapter(server)
  const first = await Array.fromAsync(adapter.stream({
    ...base,
    sessionId: 'session-stale',
    messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'use echo' }] }],
  }))
  assert.deepEqual(first.at(-1).reason, { kind: 'tool-calls' })

  let text = ''
  let finish
  for await (const chunk of adapter.stream({
    ...base,
    sessionId: 'session-stale',
    messages: [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'use echo' }] },
      { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'openai-codex', model: 'gpt-5.6-sol' }, content: [{ type: 'tool-call', id: 'call-old', name: 'echo', arguments: '{}' }] },
      { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Reply with exactly: OK.' }] },
    ],
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish') finish = chunk.reason
  }
  assert.equal(server.state.responses[0].result.success, false)
  assert.deepEqual(server.state.interrupts, ['turn-1'])
  assert.deepEqual(server.state.starts[1].input, [{ type: 'text', text: 'Reply with exactly: OK.' }])
  assert.equal(text, 'OK.')
  assert.deepEqual(finish, { kind: 'stop' })
})

test('discovers models from Codex instead of hardcoding GPT versions', async () => {
  const adapter = new CodexAppServerAdapter(new FakeServer())
  const models = await adapter.listModels('openai-codex')
  assert.equal(models[0].id, 'gpt-5.6-sol')
})

test('interrupts the Codex turn when Harness cancels', async () => {
  const server = new FakeServer()
  let interrupted = false
  server.startTurn = async () => 'turn-1'
  server.interrupt = async () => {
    interrupted = true
    server.events.push({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } } })
  }
  const controller = new AbortController()
  const result = Array.fromAsync(new CodexAppServerAdapter(server).stream({
    ...base,
    signal: controller.signal,
    messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'wait' }] }],
  }))
  controller.abort()
  await assert.rejects(result)
  assert.equal(interrupted, true)
})
