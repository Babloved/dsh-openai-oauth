import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  LlmModelInfo,
  LlmResolvedModelInfo,
  StreamChunk,
  ToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import { AppServer, type ServerEvent } from './app-server.js'
import { oauthRoute } from './oauth-http.js'

export const name = 'llm-codex-app-server'
export const inject = ['llm']
const PROVIDER = 'openai-codex'

interface PendingToolCall {
  requestId: string | number
  callId: string
  name: string
  arguments: unknown
}

interface Session {
  threadId: string
  tools: string
  pending: PendingToolCall[]
  backlog: ServerEvent[]
  turnId?: string
  replay?: string
}

function textOf(blocks: readonly ContentBlock[]): string {
  return blocks.map(block => block.type === 'text' ? block.text : '').join('')
}

function systemText(options: GenerateOptions): string {
  if (typeof options.system === 'string' && options.system.length > 0) return options.system
  const message = options.messages.find(entry => entry.role === 'system')
  if (message === undefined) return ''
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}

function transcript(options: GenerateOptions): string {
  const toolNames = new Map<string, string>()
  for (const message of options.messages) {
    for (const block of message.content) {
      if (block.type === 'tool-call') toolNames.set(block.id, block.name)
    }
  }
  const lines: string[] = []
  for (const message of options.messages) {
    if (message.role === 'system' || message.role === 'developer') continue
    const body = message.content.map(block => {
      if (block.type === 'text') return block.text
      if (block.type === 'tool-call') return `[tool call ${block.name}] ${block.arguments}`
      return ''
    }).filter(Boolean).join('\n')
    if (body === '') continue
    lines.push(message.role === 'tool'
      ? `TOOL RESULT${toolNames.has(message.toolCallId) ? ` (${toolNames.get(message.toolCallId)})` : ''}:\n${body}`
      : `${message.role.toUpperCase()}:\n${body}`)
  }
  return lines.join('\n\n')
}

function newUserText(options: GenerateOptions): string {
  const lastAssistant = options.messages.findLastIndex(message => message.role === 'assistant')
  return options.messages.slice(lastAssistant + 1)
    .filter(message => message.role === 'user')
    .flatMap(message => message.content)
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n\n')
}

function toolResults(options: GenerateOptions): Map<string, ToolResultMessage> {
  const results = new Map<string, ToolResultMessage>()
  for (const message of options.messages) {
    if (message.role !== 'tool') continue
    results.set(message.toolCallId, message)
  }
  return results
}

function toolSpec(options: GenerateOptions): Record<string, unknown>[] {
  return (options.tools ?? []).map(tool => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  }))
}

function sessionKey(options: GenerateOptions): string {
  return String(options.sessionId ?? options.messages[0]?.id ?? 'one-shot')
}

function eventThreadItem(event: ServerEvent): Record<string, unknown> | undefined {
  const item = event.params.item
  return item !== null && typeof item === 'object' ? item as Record<string, unknown> : undefined
}

export class CodexAppServerAdapter extends LlmAdapter {
  private readonly server: AppServer
  private readonly sessions = new Map<string, Session>()
  private modelsCache?: Record<string, unknown>[]

  constructor(server = new AppServer()) {
    super()
    this.server = server
  }

  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: 'OpenAI Codex (ChatGPT OAuth)' }
  }

  private async models(): Promise<Record<string, unknown>[]> {
    if (this.modelsCache !== undefined) return this.modelsCache
    const account = await this.server.account()
    if (account === null || account.type !== 'chatgpt') {
      throw new LlmError('Codex is not signed in. Run dsh-codex-login first.', 'MISSING_CREDENTIAL')
    }
    this.modelsCache = (await this.server.models()).filter(model => model.hidden !== true)
    return this.modelsCache
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return (await this.models()).map(model => ({
      provider,
      id: String(model.model ?? model.id),
      name: String(model.displayName ?? model.model ?? model.id),
      description: typeof model.description === 'string' ? model.description : undefined,
      inputModalities: Array.isArray(model.inputModalities)
        ? model.inputModalities.filter(value => value === 'text' || value === 'image')
        : ['text'],
    }))
  }

  override async resolveModel(provider: string, modelId: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const model = (await this.models()).find(entry => entry.model === modelId || entry.id === modelId)
    if (model === undefined) throw new LlmError(`Codex has no available model "${modelId}"`, 'UNKNOWN_MODEL')
    const efforts = Array.isArray(model.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts.map((entry) => {
        const value = entry as Record<string, unknown>
        const id = String(value.reasoningEffort)
        return { id: ReasoningEffortId(id), name: id, description: String(value.description ?? '') }
      })
      : []
    return {
      provider,
      id: modelId,
      name: String(model.displayName ?? modelId),
      description: typeof model.description === 'string' ? model.description : undefined,
      inputModalities: Array.isArray(model.inputModalities)
        ? model.inputModalities.filter(value => value === 'text' || value === 'image')
        : ['text'],
      ...efforts.length === 0 ? {} : {
        reasoning: {
          efforts,
          ...model.defaultReasoningEffort === undefined ? {} : {
            defaultEffort: ReasoningEffortId(String(model.defaultReasoningEffort)),
          },
        },
      },
    }
  }

  private async createSession(options: GenerateOptions): Promise<Session> {
    const tools = JSON.stringify(toolSpec(options))
    const system = [
      systemText(options),
      'You are the model inside DeepSeek Harness. Use only the supplied dynamic tools.',
      'Never call built-in Codex tools. Call at most one dynamic tool at a time.',
    ].filter(Boolean).join('\n\n')
    const threadId = await this.server.startThread({
      model: options.model,
      cwd: process.cwd(),
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      ephemeral: false,
      baseInstructions: system,
      dynamicTools: toolSpec(options),
    })
    return { threadId, tools, pending: [], backlog: [] }
  }

  private async session(options: GenerateOptions): Promise<Session> {
    const key = sessionKey(options)
    const tools = JSON.stringify(toolSpec(options))
    let session = this.sessions.get(key)
    if (session === undefined) {
      session = await this.createSession(options)
      this.sessions.set(key, session)
    } else if (session.tools !== tools && session.pending.length === 0) {
      // Harness may add or remove tools mid-session (skills, handoff, ...).
      // The Codex thread's dynamic tools are fixed at thread/start, so start a
      // fresh thread with the current set and replay the conversation into it.
      const replay = transcript(options)
      session = await this.createSession(options)
      session.replay = replay
      this.sessions.set(key, session)
    }
    return session
  }

  private async resumeTools(session: Session, options: GenerateOptions): Promise<void> {
    const results = toolResults(options)
    for (const call of session.pending) {
      const result = results.get(call.callId)
      if (result === undefined) throw new LlmError(`Missing Harness result for Codex tool call "${call.callId}"`, 'INVALID_REQUEST')
      this.server.respond(call.requestId, {
        contentItems: [{ type: 'inputText', text: textOf(result.content) || '(no output)' }],
        success: result.isError !== true,
      })
    }
    session.pending = []
  }

  private async nextEvent(session: Session, signal?: AbortSignal): Promise<ServerEvent> {
    return session.backlog.shift() ?? this.server.nextEvent(session.threadId, signal)
  }

  private async collectToolCalls(
    session: Session,
    first: ServerEvent,
    signal?: AbortSignal,
  ): Promise<PendingToolCall[]> {
    const calls: PendingToolCall[] = []
    const add = (event: ServerEvent): void => {
      const { callId, tool, arguments: args } = event.params
      if (event.requestId === undefined || typeof callId !== 'string' || typeof tool !== 'string') {
        throw new LlmError('Malformed Codex dynamic tool request', 'INVALID_RESPONSE')
      }
      calls.push({ requestId: event.requestId, callId, name: tool, arguments: args })
    }
    add(first)

    // ponytail: app-server has no batch-end event for parallel dynamic calls;
    // collect the synchronously emitted JSON-RPC burst, then fail closed if a
    // later call appears after Harness has started executing this batch.
    while (true) {
      const settle = AbortSignal.timeout(25)
      const combined = signal === undefined ? settle : AbortSignal.any([signal, settle])
      try {
        const event = await this.server.nextEvent(session.threadId, combined)
        if (event.method === 'item/tool/call') add(event)
        else session.backlog.push(event)
      } catch (error) {
        if (signal?.aborted) throw error
        break
      }
    }
    return calls
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.stop !== undefined || options.temperature !== undefined || options.maxTokens !== undefined) {
      throw new LlmError('Codex app-server does not expose stop, temperature, or maxTokens per turn', 'UNSUPPORTED_OPTION')
    }
    if (options.messages.some(message => message.content.some(block => block.type === 'image'))) {
      throw new LlmError('Codex app-server image bridging is not implemented', 'UNSUPPORTED_CONTENT')
    }

    const session = await this.session(options)
    if (session.pending.length > 0) {
      await this.resumeTools(session, options)
    } else {
      const firstInput = session.replay !== undefined ? session.replay : newUserText(options)
      session.replay = undefined
      session.turnId = await this.server.startTurn(session.threadId, {
        model: options.model,
        ...options.reasoningEffort === undefined ? {} : { effort: String(options.reasoningEffort) },
        input: [{ type: 'text', text: firstInput }],
      })
    }

    let nextIndex = 0
    const open = new Map<string, { index: number; type: 'text' | 'reasoning'; text: string }>()
    try {
      while (true) {
        const event = await this.nextEvent(session, options.signal)
        if (event.method === 'turn/started') {
          const turn = event.params.turn as Record<string, unknown>
          if (typeof turn.id === 'string') session.turnId = turn.id
          continue
        }
        if (event.method === 'item/agentMessage/delta' || event.method === 'item/reasoning/summaryTextDelta') {
          const id = String(event.params.itemId)
          const type = event.method === 'item/agentMessage/delta' ? 'text' : 'reasoning'
          let block = open.get(id)
          if (block === undefined) {
            block = { index: nextIndex++, type, text: '' }
            open.set(id, block)
            yield { type: 'block-start', index: block.index, blockType: type }
          }
          const delta = String(event.params.delta ?? '')
          block.text += delta
          yield type === 'text'
            ? { type: 'text-delta', index: block.index, text: delta }
            : { type: 'reasoning-delta', index: block.index, text: delta }
          continue
        }
        if (event.method === 'item/completed') {
          const item = eventThreadItem(event)
          const id = typeof item?.id === 'string' ? item.id : ''
          const block = open.get(id)
          if (block !== undefined) {
            open.delete(id)
            yield {
              type: 'block-end',
              index: block.index,
              block: block.type === 'text'
                ? { type: 'text', text: block.text }
                : { type: 'reasoning', text: block.text },
            }
          }
          continue
        }
        if (event.method === 'item/tool/call') {
          const calls = await this.collectToolCalls(session, event, options.signal)
          session.pending = calls
          for (const call of calls) {
            const index = nextIndex++
            const args = JSON.stringify(call.arguments ?? {})
            const id = ToolCallId(call.callId)
            yield { type: 'block-start', index, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args }
            yield {
              type: 'block-end', index,
              block: { type: 'tool-call', id, name: call.name, arguments: args },
            }
          }
          yield {
            type: 'finish',
            reason: { kind: 'tool-calls' },
            replayState: { response: { threadId: session.threadId } },
          }
          return
        }
        if (event.method === 'error') {
          const detail = event.params.error as Record<string, unknown> | undefined
          throw new LlmError(String(detail?.message ?? 'Codex turn failed'), 'UNKNOWN')
        }
        if (event.method === 'turn/completed') {
          const turn = event.params.turn as Record<string, unknown>
          if (turn.status === 'failed') {
            const error = turn.error as Record<string, unknown> | undefined
            throw new LlmError(String(error?.message ?? 'Codex turn failed'), 'UNKNOWN')
          }
          yield {
            type: 'finish',
            reason: turn.status === 'interrupted'
              ? { kind: 'aborted', failure: { message: 'Codex turn interrupted', code: 'ABORTED' } }
              : { kind: 'stop' },
            replayState: { response: { threadId: session.threadId } },
          }
          return
        }
      }
    } catch (error) {
      if (options.signal?.aborted && session.turnId !== undefined) {
        await this.server.interrupt(session.threadId, session.turnId).catch(() => {})
      }
      throw error
    }
  }
}

export function apply(ctx: Context): void {
  const server = new AppServer()
  ctx.llm.registerAdapter([PROVIDER], new CodexAppServerAdapter(server))
  ctx.effect(() => () => server.close(), 'llm-codex-app-server.close')
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register(oauthRoute(server)), 'llm-codex-app-server.oauth-route')
  })
}

export default { name, inject, apply }
