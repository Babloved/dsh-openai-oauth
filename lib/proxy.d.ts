/**
 * Extra environment for the Codex child process.
 *
 * When the host running DSH cannot egress to OpenAI's supported regions
 * (for example a container in a blocked country), a proxy URL can be supplied
 * either through `DSH_CODEX_PROXY` or through `<CODEX_HOME>/proxy.env`
 * (KEY=VALUE lines). Explicit file keys win over the single-variable form;
 * the inherited process environment stays the base.
 */
export declare function codexProxyEnv(home: string): Record<string, string>;
