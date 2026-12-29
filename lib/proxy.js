import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
/**
 * Extra environment for the Codex child process.
 *
 * When the host running DSH cannot egress to OpenAI's supported regions
 * (for example a container in a blocked country), a proxy URL can be supplied
 * either through `DSH_CODEX_PROXY` or through `<CODEX_HOME>/proxy.env`
 * (KEY=VALUE lines). Explicit file keys win over the single-variable form;
 * the inherited process environment stays the base.
 */
export function codexProxyEnv(home) {
    const extra = {};
    const file = join(home, 'proxy.env');
    if (existsSync(file)) {
        for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
            const line = raw.trim();
            if (line === '' || line.startsWith('#'))
                continue;
            const separator = line.indexOf('=');
            if (separator <= 0)
                continue;
            extra[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
        }
    }
    const single = (process.env.DSH_CODEX_PROXY ?? '').trim();
    if (single !== '') {
        extra.HTTPS_PROXY ??= single;
        extra.HTTP_PROXY ??= single;
        extra.ALL_PROXY ??= single;
    }
    return extra;
}
