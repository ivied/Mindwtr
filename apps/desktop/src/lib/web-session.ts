/**
 * Sign-in for the web build.
 *
 * The web bundle used to carry the service tokens, so anyone who could open
 * the page had them. Now a build without a baked token asks the person to
 * sign in (Google, through the ai-service gateway) and keeps a session token
 * in this browser. The token is sent where the baked one was: to ai-service
 * (/v1/*) and to the task cloud through the gateway (/cloud/*).
 *
 * The session is kept until it is ended or goes unused for months, so a
 * person signs in once per browser. A desktop (Tauri) build, or a web build
 * that still has a baked token (local development), works as before and never
 * shows the sign-in screen.
 */
import { isTauriRuntime } from './runtime';

const AI_URL = String(import.meta.env.VITE_AI_SERVICE_URL ?? '').replace(/\/$/, '');
const BUILD_AI_TOKEN = String(import.meta.env.VITE_AI_SERVICE_TOKEN ?? '').trim();

const SESSION_KEY = 'gtd-web-session';
const EMAIL_KEY = 'gtd-web-session-email';
const SYNC_TOKEN_KEY = 'mindwtr-cloud-token';
export const GOOGLE_SCRIPT = 'https://accounts.google.com/gsi/client';
const REQUEST_TIMEOUT_MS = 10_000;
const RECHECK_MS = 15 * 60_000;

type Fetcher = typeof fetch;

/** True when this build has no token of its own and the person must sign in. */
export const webSignInRequired = (): boolean => !isTauriRuntime() && Boolean(AI_URL) && !BUILD_AI_TOKEN;

export const aiServiceUrl = (): string => AI_URL;

const read = (key: string): string => {
    try {
        return localStorage.getItem(key) ?? '';
    } catch {
        return '';
    }
};

export const sessionToken = (): string => read(SESSION_KEY);

export const sessionEmail = (): string => read(EMAIL_KEY);

/** The bearer token for ai-service: the baked one when the build has it, else the session. */
export const aiServiceToken = (): string => BUILD_AI_TOKEN || (webSignInRequired() ? sessionToken() : '');

const storeSession = (token: string, email: string): void => {
    localStorage.setItem(SESSION_KEY, token);
    localStorage.setItem(EMAIL_KEY, email);
};

export const clearSession = (): void => {
    try {
        localStorage.removeItem(SESSION_KEY);
        localStorage.removeItem(EMAIL_KEY);
        // The copy the sync settings hold (see storage-adapter-web.ts).
        sessionStorage.removeItem(SYNC_TOKEN_KEY);
    } catch {
        // storage unavailable — nothing to clear
    }
};

export type SessionState = 'ok' | 'gone' | 'unknown';

/**
 * Ask the gateway whether a token still lets us in. 'unknown' means it could
 * not be asked (offline, gateway restarting): that is not a reason to throw
 * the person out — the data on this device is theirs to read.
 */
export async function checkSession(token: string, fetcher: Fetcher = fetch): Promise<{ state: SessionState; email?: string }> {
    try {
        const res = await fetcher(`${AI_URL}/auth/session`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (res.status === 401) return { state: 'gone' };
        if (!res.ok) return { state: 'unknown' };
        const body = (await res.json()) as { email?: string };
        return { state: 'ok', email: typeof body.email === 'string' ? body.email : undefined };
    } catch {
        return { state: 'unknown' };
    }
}

export type SignInResult =
    | { ok: true; email: string }
    | { ok: false; reason: 'not-allowed'; email?: string }
    | { ok: false; reason: 'rejected' | 'unavailable' };

/** Exchange a Google credential for a session and keep it. */
export async function signInWithGoogleCredential(credential: string, fetcher: Fetcher = fetch): Promise<SignInResult> {
    let res: Response;
    try {
        res = await fetcher(`${AI_URL}/auth/google`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ credential }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch {
        return { ok: false, reason: 'unavailable' };
    }
    const body = (await res.json().catch(() => ({}))) as { token?: string; email?: string };
    if (res.ok && typeof body.token === 'string' && body.token) {
        const email = typeof body.email === 'string' ? body.email : '';
        storeSession(body.token, email);
        return { ok: true, email };
    }
    if (res.status === 403) return { ok: false, reason: 'not-allowed', email: body.email };
    if (res.status === 401 || res.status === 400) return { ok: false, reason: 'rejected' };
    return { ok: false, reason: 'unavailable' };
}

/** Sign in with a session issued on the host (the way in when Google is not available). */
export async function signInWithCode(code: string, fetcher: Fetcher = fetch): Promise<SignInResult> {
    const token = code.trim();
    if (!token) return { ok: false, reason: 'rejected' };
    const { state, email } = await checkSession(token, fetcher);
    if (state === 'gone') return { ok: false, reason: 'rejected' };
    if (state === 'unknown') return { ok: false, reason: 'unavailable' };
    storeSession(token, email ?? '');
    return { ok: true, email: email ?? '' };
}

/** End this session (or every session of the account) and return to the sign-in screen. */
export async function signOut(options: { everywhere?: boolean } = {}, fetcher: Fetcher = fetch): Promise<void> {
    const token = sessionToken();
    if (token) {
        try {
            await fetcher(`${AI_URL}/auth/${options.everywhere ? 'logout-all' : 'logout'}`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        } catch {
            // The session is dropped here either way; it expires on the server by itself.
        }
    }
    clearSession();
    if (typeof window !== 'undefined') window.location.reload();
}

let watching = false;

/** Notice a session that was ended elsewhere: back to the sign-in screen. */
function watchSession(): void {
    if (watching || typeof window === 'undefined') return;
    watching = true;
    let checking = false;
    const recheck = async () => {
        const token = sessionToken();
        if (!token || checking) return;
        checking = true;
        try {
            const { state } = await checkSession(token);
            if (state === 'gone' && sessionToken() === token) {
                clearSession();
                window.location.reload();
            }
        } finally {
            checking = false;
        }
    };
    void recheck();
    window.setInterval(() => void recheck(), RECHECK_MS);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void recheck();
    });
}

/**
 * Resolves once the person is signed in. With a stored session the app starts
 * at once and the session is checked in the background; without one the
 * sign-in screen is shown and nothing else loads behind it.
 */
export async function ensureWebSession(): Promise<void> {
    if (!webSignInRequired()) return;
    if (!sessionToken()) {
        const { showSignInScreen } = await import('./web-sign-in-screen');
        await showSignInScreen();
    }
    watchSession();
}
