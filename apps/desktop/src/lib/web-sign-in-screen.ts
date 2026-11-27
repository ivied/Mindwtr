/**
 * The sign-in screen of the web build (see web-session.ts). Plain DOM, drawn
 * over an empty page before the app itself starts, so nothing of the app —
 * code paths that expect data, or the data — is behind it.
 */
import { GOOGLE_SCRIPT, aiServiceUrl, signInWithCode, signInWithGoogleCredential, type SignInResult } from './web-session';

type GoogleAccounts = {
    id: {
        initialize(options: { client_id: string; callback: (response: { credential?: string }) => void; ux_mode?: 'popup'; auto_select?: boolean }): void;
        renderButton(parent: HTMLElement, options: Record<string, unknown>): void;
    };
};

declare global {
    interface Window {
        google?: { accounts?: GoogleAccounts };
    }
}

const TEXT = {
    title: 'GTD',
    lead: 'Войдите, чтобы открыть свои задачи.',
    loading: 'Загружаю вход…',
    checking: 'Проверяю…',
    unavailable: 'Не удалось связаться с сервером входа.',
    retry: 'Повторить',
    rejected: 'Не получилось войти. Попробуйте ещё раз.',
    notAllowed: (email?: string) => (email ? `Аккаунт ${email} не в списке разрешённых.` : 'Этот аккаунт не в списке разрешённых.'),
    noGoogle: 'Вход через Google не настроен. Войдите по коду с сервера.',
    codeToggle: 'Войти по коду с сервера',
    codePlaceholder: 'Код',
    codeSubmit: 'Войти',
    codeRejected: 'Код не подошёл.',
};

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, style: string, text?: string): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    node.style.cssText = style;
    if (text !== undefined) node.textContent = text;
    return node;
};

function loadGoogleScript(): Promise<GoogleAccounts> {
    return new Promise((resolvePromise, rejectPromise) => {
        const ready = () => {
            const accounts = window.google?.accounts;
            if (accounts?.id) resolvePromise(accounts);
            else rejectPromise(new Error('Google Sign-In did not load'));
        };
        if (window.google?.accounts?.id) return ready();
        const script = document.createElement('script');
        script.src = GOOGLE_SCRIPT;
        script.async = true;
        script.onload = ready;
        script.onerror = () => rejectPromise(new Error('Google Sign-In could not be loaded'));
        document.head.appendChild(script);
    });
}

async function fetchGoogleClientId(): Promise<string | null> {
    const res = await fetch(`${aiServiceUrl()}/auth/config`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`auth config: HTTP ${res.status}`);
    const body = (await res.json()) as { google?: { clientId?: string } | null };
    return body.google?.clientId || null;
}

/** Shows the screen and resolves when the person has signed in. */
export function showSignInScreen(): Promise<void> {
    return new Promise<void>((done) => {
        const overlay = el(
            'div',
            'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;' +
                'background:hsl(var(--background, 0 0% 100%));color:hsl(var(--foreground, 222 47% 11%));' +
                'font-family:system-ui,-apple-system,"Segoe UI",sans-serif;',
        );
        overlay.setAttribute('data-testid', 'web-sign-in');
        const card = el(
            'div',
            'width:100%;max-width:340px;display:flex;flex-direction:column;align-items:center;gap:16px;padding:32px 24px;' +
                'border:1px solid hsl(var(--border, 240 6% 85%));border-radius:16px;background:hsl(var(--card, 0 0% 100%));text-align:center;',
        );
        const title = el('h1', 'margin:0;font-size:22px;font-weight:600;', TEXT.title);
        const lead = el('p', 'margin:0;font-size:14px;color:hsl(var(--muted-foreground, 240 5% 40%));', TEXT.lead);
        const buttonSlot = el('div', 'min-height:44px;display:flex;align-items:center;justify-content:center;');
        const status = el('p', 'margin:0;min-height:20px;font-size:13px;color:hsl(var(--muted-foreground, 240 5% 40%));', TEXT.loading);
        status.setAttribute('role', 'status');
        const retry = el(
            'button',
            'display:none;padding:8px 16px;font-size:14px;border-radius:8px;cursor:pointer;border:1px solid hsl(var(--border, 240 6% 85%));background:transparent;color:inherit;',
            TEXT.retry,
        );
        retry.type = 'button';

        const codeToggle = el(
            'button',
            'margin-top:8px;padding:0;border:0;background:none;cursor:pointer;font-size:12px;text-decoration:underline;color:hsl(var(--muted-foreground, 240 5% 40%));',
            TEXT.codeToggle,
        );
        codeToggle.type = 'button';
        const codeForm = el('form', 'display:none;width:100%;gap:8px;');
        const codeInput = el(
            'input',
            'flex:1;min-width:0;padding:8px 10px;font-size:14px;border-radius:8px;border:1px solid hsl(var(--border, 240 6% 85%));background:transparent;color:inherit;',
        );
        codeInput.type = 'password';
        codeInput.autocomplete = 'off';
        codeInput.placeholder = TEXT.codePlaceholder;
        codeInput.setAttribute('aria-label', TEXT.codePlaceholder);
        const codeSubmit = el(
            'button',
            'padding:8px 14px;font-size:14px;border-radius:8px;cursor:pointer;border:0;background:hsl(var(--primary, 217 91% 50%));color:#fff;',
            TEXT.codeSubmit,
        );
        codeSubmit.type = 'submit';
        codeForm.append(codeInput, codeSubmit);

        card.append(title, lead, buttonSlot, status, retry, codeToggle, codeForm);
        overlay.append(card);
        document.body.appendChild(overlay);

        const say = (message: string, isError = false) => {
            status.textContent = message;
            status.style.color = isError ? 'hsl(var(--destructive, 0 84% 60%))' : 'hsl(var(--muted-foreground, 240 5% 40%))';
        };
        const showCodeForm = () => {
            codeToggle.style.display = 'none';
            codeForm.style.display = 'flex';
            codeInput.focus();
        };
        const finish = (result: SignInResult, rejectedText: string) => {
            if (result.ok) {
                overlay.remove();
                done();
                return;
            }
            if (result.reason === 'not-allowed') say(TEXT.notAllowed(result.email), true);
            else if (result.reason === 'rejected') say(rejectedText, true);
            else say(TEXT.unavailable, true);
        };

        codeToggle.addEventListener('click', showCodeForm);
        codeForm.addEventListener('submit', (event) => {
            event.preventDefault();
            say(TEXT.checking);
            void signInWithCode(codeInput.value).then((result) => finish(result, TEXT.codeRejected));
        });

        const start = async () => {
            retry.style.display = 'none';
            say(TEXT.loading);
            try {
                const clientId = await fetchGoogleClientId();
                if (!clientId) {
                    buttonSlot.style.display = 'none';
                    say(TEXT.noGoogle);
                    showCodeForm();
                    return;
                }
                const accounts = await loadGoogleScript();
                accounts.id.initialize({
                    client_id: clientId,
                    ux_mode: 'popup',
                    auto_select: false,
                    callback: (response) => {
                        if (!response.credential) return say(TEXT.rejected, true);
                        say(TEXT.checking);
                        void signInWithGoogleCredential(response.credential).then((result) => finish(result, TEXT.rejected));
                    },
                });
                buttonSlot.replaceChildren();
                accounts.id.renderButton(buttonSlot, { type: 'standard', theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', locale: 'ru', width: 260 });
                say('');
            } catch {
                say(TEXT.unavailable, true);
                retry.style.display = 'inline-block';
            }
        };
        retry.addEventListener('click', () => void start());
        void start();
    });
}
