import { useState } from 'react';

import { sessionEmail, signOut, webSignInRequired } from '../../../../lib/web-session';

/**
 * Who is signed in to the web build, and the way out. Renders nothing in a
 * build that does not use sign-in (desktop, local development).
 */
export function WebAccountSection() {
    const [busy, setBusy] = useState<'here' | 'everywhere' | null>(null);
    if (!webSignInRequired()) return null;

    const email = sessionEmail();
    const leave = (everywhere: boolean) => {
        setBusy(everywhere ? 'everywhere' : 'here');
        // Reloads the page into the sign-in screen.
        void signOut({ everywhere });
    };

    return (
        <section className="space-y-3" data-testid="web-account-section">
            <h2 className="text-lg font-semibold">Аккаунт</h2>
            <div className="bg-card border border-border rounded-lg p-6 space-y-4">
                <p className="text-sm">
                    {email ? (
                        <>
                            Вы вошли как <span className="font-medium">{email}</span>.
                        </>
                    ) : (
                        'Вы вошли по коду с сервера.'
                    )}{' '}
                    <span className="text-muted-foreground">Вход запомнен на этом устройстве.</span>
                </p>
                <div className="flex flex-wrap gap-2">
                    <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => leave(false)}
                        className="px-3 py-1.5 text-sm rounded-md border border-border hover:bg-muted disabled:opacity-50"
                    >
                        {busy === 'here' ? 'Выхожу…' : 'Выйти'}
                    </button>
                    <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => leave(true)}
                        className="px-3 py-1.5 text-sm rounded-md border border-border text-destructive hover:bg-muted disabled:opacity-50"
                    >
                        {busy === 'everywhere' ? 'Выхожу…' : 'Выйти на всех устройствах'}
                    </button>
                </div>
                <p className="text-xs text-muted-foreground">
                    «На всех устройствах» завершает вход везде, включая это устройство: так закрывается доступ с потерянного ноутбука или телефона.
                </p>
            </div>
        </section>
    );
}
