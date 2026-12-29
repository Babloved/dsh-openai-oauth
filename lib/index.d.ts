import type { Context } from '@deepseek-ai/cordis';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm';
import { AppServer } from './app-server.js';
export declare const name = "llm-codex-app-server";
export declare const inject: string[];
/** Durable image reader/writer from the Harness `attachments` service. */
interface AttachmentImageReader {
    readImage(ref: unknown, signal?: AbortSignal): Promise<{
        data: Uint8Array;
        ref?: {
            mediaType?: string;
        };
    }>;
    saveImage?(input: {
        data: Uint8Array;
        mediaType: string;
        name?: string;
    }): Promise<unknown>;
}
type ResolveAttachments = () => AttachmentImageReader | undefined;
export declare class CodexAppServerAdapter extends LlmAdapter {
    private readonly server;
    private readonly resolveAttachments;
    private readonly sessions;
    private modelsCache?;
    constructor(server?: AppServer, resolveAttachments?: ResolveAttachments);
    providerInfo(provider: string): {
        id: string;
        name: string;
    };
    private models;
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, modelId: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
    private createSession;
    private session;
    private resumeTools;
    /** Answer pending Codex tool calls as cancelled so the old turn can settle. */
    private cancelPendingToolCalls;
    /**
     * Interrupt the thread's current turn and drain its remaining events (up to
     * `timeoutMs`) so that the next user message starts a fresh turn instead of
     * consuming the interrupted turn's leftover deltas and `turn/completed`.
     * When the turn never settles, the thread is marked broken and replaced on
     * the next request.
     */
    private cancelTurn;
    private nextEvent;
    private collectToolCalls;
    /**
     * Turn one completed Codex `imageGeneration` item into a Harness image block
     * (bytes come as base64 in `result`, with Codex's saved file as fallback).
     */
    private generatedImageBlock;
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}
export declare function apply(ctx: Context): void;
declare const _default: {
    name: string;
    inject: string[];
    apply: typeof apply;
};
export default _default;
