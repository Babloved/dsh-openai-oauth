import { readFile } from 'node:fs/promises';
import { LlmAdapter, LlmError, ReasoningEffortId, ToolCallId, } from '@deepseek-ai/dsh-llm';
import { AppServer } from './app-server.js';
import { oauthRoute } from './oauth-http.js';
export const name = 'llm-codex-app-server';
export const inject = ['llm'];
const PROVIDER = 'openai-codex';
function textOf(blocks) {
    return blocks.map(block => block.type === 'text' ? block.text : '').join('');
}
function systemText(options) {
    if (typeof options.system === 'string' && options.system.length > 0)
        return options.system;
    const message = options.messages.find(entry => entry.role === 'system');
    if (message === undefined)
        return '';
    return message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
}
function transcript(options) {
    const toolNames = new Map();
    for (const message of options.messages) {
        for (const block of message.content) {
            if (block.type === 'tool-call')
                toolNames.set(block.id, block.name);
        }
    }
    const lines = [];
    for (const message of options.messages) {
        if (message.role === 'system' || message.role === 'developer')
            continue;
        const body = message.content.map(block => {
            if (block.type === 'text')
                return block.text;
            if (block.type === 'tool-call')
                return `[tool call ${block.name}] ${block.arguments}`;
            return '';
        }).filter(Boolean).join('\n');
        if (body === '')
            continue;
        lines.push(message.role === 'tool'
            ? `TOOL RESULT${toolNames.has(message.toolCallId) ? ` (${toolNames.get(message.toolCallId)})` : ''}:\n${body}`
            : `${message.role.toUpperCase()}:\n${body}`);
    }
    return lines.join('\n\n');
}
/**
 * Full feature table for a Codex thread. `thread/start`'s `config.features`
 * replaces the process-level table for that thread, so every disabled feature
 * is restated here; only the built-in image generator is enabled so the model
 * can draw on the user's ChatGPT plan (no OPENAI_API_KEY needed).
 */
const THREAD_FEATURES = {
    shell_tool: false,
    goals: false,
    apps: false,
    browser_use: false,
    computer_use: false,
    hooks: false,
    image_generation: true,
    in_app_browser: false,
    multi_agent: false,
    plugins: false,
    skill_search: false,
    tool_suggest: false,
    unified_exec: false,
    workspace_dependencies: false,
};
/**
 * Codex `turn/start.input` items for the user messages after the last
 * assistant message: text runs become `text` items and image blocks become
 * `image` items carrying a base64 data URL.
 */
async function newUserInput(options, resolveAttachments, signal) {
    const lastAssistant = options.messages.findLastIndex(message => message.role === 'assistant');
    const items = [];
    let text = '';
    const flushText = () => {
        if (text.length > 0) {
            items.push({ type: 'text', text });
            text = '';
        }
    };
    for (const message of options.messages.slice(lastAssistant + 1)) {
        if (message.role !== 'user')
            continue;
        for (const block of message.content) {
            if (block.type === 'text') {
                text += `${text.length > 0 ? '\n\n' : ''}${block.text}`;
                continue;
            }
            if (block.type !== 'image')
                continue;
            flushText();
            if (block.offloaded === true) {
                items.push({ type: 'text', text: `[image omitted: ${String(block.attachment.attachmentId)}]` });
                continue;
            }
            const attachments = resolveAttachments();
            if (attachments === undefined) {
                throw new LlmError('Codex app-server image input requires the durable attachment service', 'UNSUPPORTED_CONTENT');
            }
            const stored = await attachments.readImage(block.attachment, signal);
            const mediaType = block.attachment.mediaType ?? stored.ref?.mediaType ?? 'image/png';
            items.push({
                type: 'image',
                url: `data:${mediaType};base64,${Buffer.from(stored.data).toString('base64')}`,
            });
        }
    }
    flushText();
    if (items.length === 0)
        items.push({ type: 'text', text: '' });
    return items;
}
function toolResults(options) {
    const results = new Map();
    for (const message of options.messages) {
        if (message.role !== 'tool')
            continue;
        results.set(message.toolCallId, message);
    }
    return results;
}
const CODEX_TOOL_NAME_MAX = 128;
function fnv1a(value) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}
/**
 * Codex app-server accepts dynamic tool names only as 1..128 characters of
 * [a-zA-Z0-9_-] and reserves "mcp" and the "mcp__*" namespace for its own MCP
 * tools. Harness names MCP tools "mcp__<server>__<tool>", so map those (and
 * any other invalid or overlong name) to a wire name and translate back on
 * the item/tool/call event.
 */
function codexToolName(name, used) {
    let wire = name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'tool';
    if (wire === 'mcp' || wire.startsWith('mcp__')) {
        wire = wire === 'mcp' ? 'mcp_' : `mcp${wire.slice(4)}`;
    }
    if (wire.length > CODEX_TOOL_NAME_MAX) {
        const suffix = `_${fnv1a(name).toString(36)}`;
        wire = `${wire.slice(0, CODEX_TOOL_NAME_MAX - suffix.length)}${suffix}`;
    }
    let candidate = wire;
    for (let n = 2; used.has(candidate); n += 1) {
        const suffix = `_${n}`;
        candidate = `${wire.slice(0, CODEX_TOOL_NAME_MAX - suffix.length)}${suffix}`;
    }
    used.add(candidate);
    return candidate;
}
function toolSpec(options) {
    const used = new Set();
    const names = new Map();
    const spec = (options.tools ?? []).map(tool => {
        const wire = codexToolName(tool.name, used);
        names.set(wire, tool.name);
        return {
            type: 'function',
            name: wire,
            description: tool.description,
            inputSchema: tool.parameters,
        };
    });
    return { spec, names };
}
function sessionKey(options) {
    return String(options.sessionId ?? options.messages[0]?.id ?? 'one-shot');
}
function eventThreadItem(event) {
    const item = event.params.item;
    return item !== null && typeof item === 'object' ? item : undefined;
}
export class CodexAppServerAdapter extends LlmAdapter {
    server;
    resolveAttachments;
    sessions = new Map();
    modelsCache;
    constructor(server = new AppServer(), resolveAttachments = () => undefined) {
        super();
        this.server = server;
        this.resolveAttachments = resolveAttachments;
    }
    providerInfo(provider) {
        return { id: provider, name: 'OpenAI Codex (ChatGPT OAuth)' };
    }
    async models() {
        if (this.modelsCache !== undefined)
            return this.modelsCache;
        const account = await this.server.account();
        if (account === null || account.type !== 'chatgpt') {
            throw new LlmError('Codex is not signed in. Run dsh-codex-login first.', 'MISSING_CREDENTIAL');
        }
        this.modelsCache = (await this.server.models()).filter(model => model.hidden !== true);
        return this.modelsCache;
    }
    async listModels(provider) {
        return (await this.models()).map(model => ({
            provider,
            id: String(model.model ?? model.id),
            name: String(model.displayName ?? model.model ?? model.id),
            description: typeof model.description === 'string' ? model.description : undefined,
            inputModalities: Array.isArray(model.inputModalities)
                ? model.inputModalities.filter(value => value === 'text' || value === 'image')
                : ['text'],
        }));
    }
    async resolveModel(provider, modelId, _signal) {
        const model = (await this.models()).find(entry => entry.model === modelId || entry.id === modelId);
        if (model === undefined)
            throw new LlmError(`Codex has no available model "${modelId}"`, 'UNKNOWN_MODEL');
        const efforts = Array.isArray(model.supportedReasoningEfforts)
            ? model.supportedReasoningEfforts.map((entry) => {
                const value = entry;
                const id = String(value.reasoningEffort);
                return { id: ReasoningEffortId(id), name: id, description: String(value.description ?? '') };
            })
            : [];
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
        };
    }
    async createSession(options) {
        const { spec, names } = toolSpec(options);
        const tools = JSON.stringify(spec);
        const system = [
            systemText(options),
            'You are the model inside DeepSeek Harness. Use the supplied dynamic tools for all work.',
            'When the user asks you to create, draw, or edit an image, use the built-in image_gen tool; the generated image is shown to the user automatically, so describe what you made briefly instead of writing a path.',
            'Never call any other built-in Codex tool. Call at most one dynamic tool at a time.',
        ].filter(Boolean).join('\n\n');
        const threadId = await this.server.startThread({
            model: options.model,
            cwd: process.cwd(),
            approvalPolicy: 'never',
            sandbox: 'danger-full-access',
            ephemeral: false,
            baseInstructions: system,
            dynamicTools: spec,
            config: { features: THREAD_FEATURES },
        });
        return { threadId, tools, toolNames: names, pending: [], backlog: [] };
    }
    async session(options) {
        const key = sessionKey(options);
        const tools = JSON.stringify(toolSpec(options).spec);
        let session = this.sessions.get(key);
        if (session === undefined) {
            session = await this.createSession(options);
            this.sessions.set(key, session);
        }
        else if (session.broken === true || (session.tools !== tools && session.pending.length === 0)) {
            // Harness may add or remove tools mid-session (skills, handoff, ...), or
            // the previous turn could not be cancelled cleanly. The Codex thread's
            // dynamic tools are fixed at thread/start, so start a fresh thread with
            // the current set and replay the conversation into it.
            const replay = transcript(options);
            session = await this.createSession(options);
            session.replay = replay;
            this.sessions.set(key, session);
        }
        return session;
    }
    async resumeTools(session, options) {
        const results = toolResults(options);
        for (const call of session.pending) {
            const result = results.get(call.callId);
            if (result === undefined)
                throw new LlmError(`Missing Harness result for Codex tool call "${call.callId}"`, 'INVALID_REQUEST');
            this.server.respond(call.requestId, {
                contentItems: [{ type: 'inputText', text: textOf(result.content) || '(no output)' }],
                success: result.isError !== true,
            });
        }
        session.pending = [];
    }
    /** Answer pending Codex tool calls as cancelled so the old turn can settle. */
    async cancelPendingToolCalls(session) {
        for (const call of session.pending) {
            try {
                this.server.respond(call.requestId, {
                    contentItems: [{ type: 'inputText', text: 'The user cancelled this tool call.' }],
                    success: false,
                });
            }
            catch {
                /* app-server may already be gone */
            }
        }
        session.pending = [];
    }
    /**
     * Interrupt the thread's current turn and drain its remaining events (up to
     * `timeoutMs`) so that the next user message starts a fresh turn instead of
     * consuming the interrupted turn's leftover deltas and `turn/completed`.
     * When the turn never settles, the thread is marked broken and replaced on
     * the next request.
     */
    async cancelTurn(session, timeoutMs = 5000) {
        await this.cancelPendingToolCalls(session);
        const turnId = session.turnId;
        if (turnId !== undefined) {
            await this.server.interrupt(session.threadId, turnId).catch(() => { });
        }
        session.backlog = [];
        let settled = turnId === undefined;
        const deadline = Date.now() + timeoutMs;
        try {
            while (!settled) {
                const remaining = deadline - Date.now();
                if (remaining <= 0)
                    break;
                const event = await this.server.nextEvent(session.threadId, AbortSignal.timeout(remaining));
                if (event.method !== 'turn/completed')
                    continue;
                const turn = event.params.turn;
                if (typeof turn?.id === 'string' && turn.id !== turnId)
                    continue;
                settled = true;
            }
        }
        catch {
            /* timeout or aborted wait */
        }
        session.turnId = undefined;
        session.backlog = [];
        if (!settled)
            session.broken = true;
    }
    async nextEvent(session, signal) {
        return session.backlog.shift() ?? this.server.nextEvent(session.threadId, signal);
    }
    async collectToolCalls(session, first, signal) {
        const calls = [];
        const add = (event) => {
            const { callId, tool, arguments: args } = event.params;
            if (event.requestId === undefined || typeof callId !== 'string' || typeof tool !== 'string') {
                throw new LlmError('Malformed Codex dynamic tool request', 'INVALID_RESPONSE');
            }
            calls.push({
                requestId: event.requestId,
                callId,
                name: session.toolNames.get(tool) ?? tool,
                arguments: args,
            });
        };
        add(first);
        // ponytail: app-server has no batch-end event for parallel dynamic calls;
        // collect the synchronously emitted JSON-RPC burst, then fail closed if a
        // later call appears after Harness has started executing this batch.
        while (true) {
            const settle = AbortSignal.timeout(25);
            const combined = signal === undefined ? settle : AbortSignal.any([signal, settle]);
            try {
                const event = await this.server.nextEvent(session.threadId, combined);
                if (event.method === 'item/tool/call')
                    add(event);
                else
                    session.backlog.push(event);
            }
            catch (error) {
                if (signal?.aborted)
                    throw error;
                break;
            }
        }
        return calls;
    }
    /**
     * Turn one completed Codex `imageGeneration` item into a Harness image block
     * (bytes come as base64 in `result`, with Codex's saved file as fallback).
     */
    async generatedImageBlock(item) {
        if (item.status !== 'completed')
            return undefined;
        let data;
        if (typeof item.result === 'string' && item.result.length > 0) {
            data = Buffer.from(item.result, 'base64');
        }
        else if (typeof item.savedPath === 'string') {
            try {
                data = await readFile(item.savedPath);
            }
            catch {
                data = undefined;
            }
        }
        if (data === undefined || data.length === 0)
            return undefined;
        const attachments = this.resolveAttachments();
        if (attachments?.saveImage === undefined) {
            return typeof item.savedPath === 'string'
                ? { type: 'text', text: `[image saved: ${item.savedPath}]` }
                : undefined;
        }
        const ref = await attachments.saveImage({ data, mediaType: 'image/png' });
        return { type: 'image', attachment: ref };
    }
    async *stream(options) {
        if (options.stop !== undefined || options.temperature !== undefined || options.maxTokens !== undefined) {
            throw new LlmError('Codex app-server does not expose stop, temperature, or maxTokens per turn', 'UNSUPPORTED_OPTION');
        }
        let session = await this.session(options);
        const results = toolResults(options);
        const stalePending = session.pending.length > 0 && session.pending.some(call => !results.has(call.callId));
        if (session.pending.length > 0 && !stalePending) {
            await this.resumeTools(session, options);
        }
        else {
            if (stalePending) {
                // The previous turn was stopped while a tool call was pending and the
                // user moved on: cancel that turn, then start the new message fresh.
                await this.cancelTurn(session);
                if (session.broken === true)
                    session = await this.session(options);
            }
            let input;
            if (session.replay !== undefined) {
                input = [{ type: 'text', text: session.replay }];
                session.replay = undefined;
            }
            else {
                input = await newUserInput(options, this.resolveAttachments, options.signal);
            }
            session.turnId = await this.server.startTurn(session.threadId, {
                model: options.model,
                ...options.reasoningEffort === undefined ? {} : { effort: String(options.reasoningEffort) },
                input,
            });
        }
        let nextIndex = 0;
        const open = new Map();
        try {
            while (true) {
                const event = await this.nextEvent(session, options.signal);
                if (event.method === 'turn/started') {
                    const turn = event.params.turn;
                    if (typeof turn.id === 'string')
                        session.turnId = turn.id;
                    continue;
                }
                if (event.method === 'item/agentMessage/delta' || event.method === 'item/reasoning/summaryTextDelta') {
                    const id = String(event.params.itemId);
                    const type = event.method === 'item/agentMessage/delta' ? 'text' : 'reasoning';
                    let block = open.get(id);
                    if (block === undefined) {
                        block = { index: nextIndex++, type, text: '' };
                        open.set(id, block);
                        yield { type: 'block-start', index: block.index, blockType: type };
                    }
                    const delta = String(event.params.delta ?? '');
                    block.text += delta;
                    yield type === 'text'
                        ? { type: 'text-delta', index: block.index, text: delta }
                        : { type: 'reasoning-delta', index: block.index, text: delta };
                    continue;
                }
                if (event.method === 'item/completed') {
                    const item = eventThreadItem(event);
                    if (item?.type === 'imageGeneration') {
                        const generated = await this.generatedImageBlock(item);
                        if (generated !== undefined) {
                            const index = nextIndex++;
                            yield { type: 'block-start', index, blockType: generated.type };
                            yield { type: 'block-end', index, block: generated };
                        }
                        continue;
                    }
                    const id = typeof item?.id === 'string' ? item.id : '';
                    const block = open.get(id);
                    if (block !== undefined) {
                        open.delete(id);
                        yield {
                            type: 'block-end',
                            index: block.index,
                            block: block.type === 'text'
                                ? { type: 'text', text: block.text }
                                : { type: 'reasoning', text: block.text },
                        };
                    }
                    continue;
                }
                if (event.method === 'item/tool/call') {
                    const calls = await this.collectToolCalls(session, event, options.signal);
                    session.pending = calls;
                    for (const call of calls) {
                        const index = nextIndex++;
                        const args = JSON.stringify(call.arguments ?? {});
                        const id = ToolCallId(call.callId);
                        yield { type: 'block-start', index, blockType: 'tool-call' };
                        yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args };
                        yield {
                            type: 'block-end', index,
                            block: { type: 'tool-call', id, name: call.name, arguments: args },
                        };
                    }
                    yield {
                        type: 'finish',
                        reason: { kind: 'tool-calls' },
                        replayState: { response: { threadId: session.threadId } },
                    };
                    return;
                }
                if (event.method === 'error') {
                    const detail = event.params.error;
                    throw new LlmError(String(detail?.message ?? 'Codex turn failed'), 'UNKNOWN');
                }
                if (event.method === 'turn/completed') {
                    const turn = event.params.turn;
                    if (turn.status === 'failed') {
                        const error = turn.error;
                        throw new LlmError(String(error?.message ?? 'Codex turn failed'), 'UNKNOWN');
                    }
                    yield {
                        type: 'finish',
                        reason: turn.status === 'interrupted'
                            ? { kind: 'aborted', failure: { message: 'Codex turn interrupted', code: 'ABORTED' } }
                            : { kind: 'stop' },
                        replayState: { response: { threadId: session.threadId } },
                    };
                    return;
                }
            }
        }
        catch (error) {
            if (options.signal?.aborted) {
                await this.cancelTurn(session).catch(() => { });
            }
            throw error;
        }
    }
}
export function apply(ctx) {
    const server = new AppServer();
    ctx.llm.registerAdapter([PROVIDER], new CodexAppServerAdapter(server, () => ctx.get('attachments')));
    ctx.effect(() => () => server.close(), 'llm-codex-app-server.close');
    ctx.inject(['webServer'], (webCtx) => {
        webCtx.effect(() => webCtx.webServer.register(oauthRoute(server)), 'llm-codex-app-server.oauth-route');
    });
}
export default { name, inject, apply };
