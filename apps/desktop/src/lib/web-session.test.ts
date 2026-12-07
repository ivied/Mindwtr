import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const AI = 'https://ai.example';

type Mode = { url?: string; token?: string; tauri?: boolean };

/** The module reads its build-time settings once, so each case loads it afresh. */
async function load(mode: Mode = {}) {
    vi.resetModules();
    vi.stubEnv('VITE_AI_SERVICE_URL', mode.url ?? AI);
    vi.stubEnv('VITE_AI_SERVICE_TOKEN', mode.token ?? '');
    vi.stubEnv('VITE_CLOUD_URL', 'https://cloud.example');
    vi.stubEnv('VITE_CLOUD_TOKEN', mode.token ? 'baked-cloud-token' : '');
    vi.doMock('./runtime', () => ({ isTauriRuntime: () => mode.tauri === true }));
    const session = await import('./web-session');
    const target = await import('./cloud-target');
    return { ...session, ...target };
}

const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('./runtime');
});

describe('which builds ask for sign-in', () => {
    it('a web build without a baked token does', async () => {
        const m = await load();
        expect(m.webSignInRequired()).toBe(true);
        expect(m.aiServiceToken()).toBe('');
    });

    it('a build with a baked token does not, and keeps using it', async () => {
        const m = await load({ token: 'baked-token' });
        localStorage.setItem('gtd-web-session', 'gtdw_leftover');
        expect(m.webSignInRequired()).toBe(false);
        expect(m.aiServiceToken()).toBe('baked-token');
        expect(m.cloudToken()).toBe('baked-cloud-token');
        expect(m.cloudBaseUrl()).not.toContain('/cloud');
    });

    it('the desktop app does not', async () => {
        const m = await load({ tauri: true });
        expect(m.webSignInRequired()).toBe(false);
        expect(m.aiServiceToken()).toBe('');
    });

    it('a build that knows no ai-service does not', async () => {
        const m = await load({ url: '' });
        expect(m.webSignInRequired()).toBe(false);
    });
});

describe('signing in', () => {
    it('keeps the session Google sign-in returns and uses it for both backends', async () => {
        const m = await load();
        const fetcher = vi.fn(async () => answer(200, { token: 'gtdw_abc', email: 'owner@example.com' }));
        const result = await m.signInWithGoogleCredential('google-credential', fetcher as unknown as typeof fetch);
        expect(result).toEqual({ ok: true, email: 'owner@example.com' });
        const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe(`${AI}/auth/google`);
        expect(JSON.parse(String(init.body))).toEqual({ credential: 'google-credential' });

        expect(m.sessionToken()).toBe('gtdw_abc');
        expect(m.sessionEmail()).toBe('owner@example.com');
        expect(m.aiServiceToken()).toBe('gtdw_abc');
        expect(m.cloudToken()).toBe('gtdw_abc');
        expect(m.cloudDataUrl()).toBe(`${AI}/cloud/v1/data`);
    });

    it('keeps nothing when the account is not allowed', async () => {
        const m = await load();
        const result = await m.signInWithGoogleCredential('c', (async () => answer(403, { error: 'not-allowed', email: 'x@example.com' })) as unknown as typeof fetch);
        expect(result).toEqual({ ok: false, reason: 'not-allowed', email: 'x@example.com' });
        expect(m.sessionToken()).toBe('');
    });

    it('tells a refused credential from a server that cannot be reached', async () => {
        const m = await load();
        expect(await m.signInWithGoogleCredential('c', (async () => answer(401)) as unknown as typeof fetch)).toEqual({ ok: false, reason: 'rejected' });
        expect(await m.signInWithGoogleCredential('c', (async () => answer(502)) as unknown as typeof fetch)).toEqual({ ok: false, reason: 'unavailable' });
        const offline = (async () => {
            throw new TypeError('Failed to fetch');
        }) as unknown as typeof fetch;
        expect(await m.signInWithGoogleCredential('c', offline)).toEqual({ ok: false, reason: 'unavailable' });
        expect(m.sessionToken()).toBe('');
    });

    it('accepts a code issued on the host only when the server knows it', async () => {
        const m = await load();
        expect(await m.signInWithCode(' gtdw_bad ', (async () => answer(401)) as unknown as typeof fetch)).toEqual({ ok: false, reason: 'rejected' });
        expect(m.sessionToken()).toBe('');
        expect(await m.signInWithCode('', (async () => answer(200)) as unknown as typeof fetch)).toEqual({ ok: false, reason: 'rejected' });

        const fetcher = vi.fn(async () => answer(200, { email: 'owner@example.com' }));
        expect(await m.signInWithCode(' gtdw_good ', fetcher as unknown as typeof fetch)).toEqual({ ok: true, email: 'owner@example.com' });
        const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer gtdw_good');
        expect(m.sessionToken()).toBe('gtdw_good');
    });
});

describe('checking a stored session', () => {
    it('ok, gone, or unknown — and unknown is not gone', async () => {
        const m = await load();
        expect(await m.checkSession('t', (async () => answer(200, { email: 'owner@example.com' })) as unknown as typeof fetch)).toEqual({ state: 'ok', email: 'owner@example.com' });
        expect((await m.checkSession('t', (async () => answer(401)) as unknown as typeof fetch)).state).toBe('gone');
        expect((await m.checkSession('t', (async () => answer(503)) as unknown as typeof fetch)).state).toBe('unknown');
        const offline = (async () => {
            throw new TypeError('Failed to fetch');
        }) as unknown as typeof fetch;
        expect((await m.checkSession('t', offline)).state).toBe('unknown');
    });
});

describe('signing out', () => {
    it('ends the session on the server and forgets it here', async () => {
        const m = await load();
        localStorage.setItem('gtd-web-session', 'gtdw_abc');
        localStorage.setItem('gtd-web-session-email', 'owner@example.com');
        sessionStorage.setItem('mindwtr-cloud-token', 'gtdw_abc');
        const reload = vi.fn();
        vi.stubGlobal('location', { ...window.location, reload });
        try {
            const fetcher = vi.fn(async () => answer(200, { ok: true }));
            await m.signOut({ everywhere: true }, fetcher as unknown as typeof fetch);
            const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
            expect(url).toBe(`${AI}/auth/logout-all`);
            expect((init.headers as Record<string, string>).Authorization).toBe('Bearer gtdw_abc');
            expect(m.sessionToken()).toBe('');
            expect(m.sessionEmail()).toBe('');
            expect(sessionStorage.getItem('mindwtr-cloud-token')).toBeNull();
            expect(reload).toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('forgets the session here even when the server cannot be reached', async () => {
        const m = await load();
        localStorage.setItem('gtd-web-session', 'gtdw_abc');
        const reload = vi.fn();
        vi.stubGlobal('location', { ...window.location, reload });
        try {
            const offline = (async () => {
                throw new TypeError('Failed to fetch');
            }) as unknown as typeof fetch;
            await m.signOut({}, offline);
            expect(m.sessionToken()).toBe('');
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('where sync goes in a signed-in build', () => {
    it('treats every address but the gateway as stale', async () => {
        const m = await load();
        expect(m.isOriginMismatchedUrl('https://cloud.example/v1/data')).toBe(true);
        expect(m.isOriginMismatchedUrl(`${AI}/cloud/v1/data`)).toBe(false);
        expect(m.isOriginMismatchedUrl(null)).toBe(false);
    });
});
