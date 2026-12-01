/**
 * "Agent accesses": what the agents can reach beyond the machine itself, with
 * a form to connect one more and a two-click revoke.
 */
import { useState } from 'react';
import { ChevronDown, ChevronUp, KeyRound, Loader2 } from 'lucide-react';
import { revokeAccess, startProvision, type AccessScope, type AgentAccess } from '../../lib/agent-runs-client';
import { cn } from '../../lib/utils';
import { accessKindLabel, scopeLabel } from './model';

export function AgentAccesses({
    accesses,
    busy,
    act,
    onStarted,
}: {
    accesses: AgentAccess[];
    busy: boolean;
    /** Runs an action with the shared busy/error handling and refreshes the list after it. */
    act: (fn: () => Promise<unknown>) => Promise<void>;
    /** A provisioning run was started: the caller may want to follow it. */
    onStarted: (runId: string) => void;
}) {
    const [open, setOpen] = useState(false);
    const [newService, setNewService] = useState('');
    const [newScope, setNewScope] = useState<AccessScope>('read');
    /** Name of the access whose "revoke" was clicked once and awaits the second click. */
    const [revokeArmed, setRevokeArmed] = useState<string | null>(null);

    const connect = () => {
        const service = newService.trim();
        if (!service) return;
        void act(async () => {
            const res = await startProvision(service, newScope);
            setNewService('');
            if (res.items[0]) onStarted(res.items[0].id);
        });
    };
    const revoke = (name: string) => {
        if (revokeArmed !== name) {
            setRevokeArmed(name);
            return;
        }
        setRevokeArmed(null);
        void act(() => revokeAccess(name));
    };

    return (
        <div className="border-t border-border">
            <button
                type="button"
                onClick={() => setOpen((v) => !v)}
                aria-expanded={open}
                className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
            >
                {open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                <KeyRound className="h-3.5 w-3.5" />
                Доступы агентов · {accesses.length}
            </button>
            {open ? (
                <div className="flex flex-col gap-3 border-t border-border px-3 py-3">
                    {accesses.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                            Пока ничего не подключено. Напишите, к чему дать доступ, и агент настроит его сам: от вас
                            понадобится только ключ или вход в аккаунт.
                        </p>
                    ) : (
                        <ul className="flex flex-col divide-y divide-border">
                            {accesses.map((a) => (
                                <li key={a.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                                    <span className="text-sm font-medium">{a.name}</span>
                                    <span
                                        className={cn(
                                            'rounded px-1.5 py-0.5 text-[11px] font-medium',
                                            a.scope === 'write'
                                                ? 'bg-violet-500/10 text-violet-700 dark:text-violet-300'
                                                : 'bg-muted text-muted-foreground',
                                        )}
                                    >
                                        {scopeLabel(a.scope)}
                                    </span>
                                    <span className="text-xs text-muted-foreground">
                                        {accessKindLabel(a.kind)} · с {new Date(a.createdAt).toLocaleDateString('ru-RU')}
                                    </span>
                                    {a.status === 'revoking' ? (
                                        <span className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
                                            <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                                            отзывается
                                        </span>
                                    ) : (
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => revoke(a.name)}
                                            onBlur={() => setRevokeArmed((n) => (n === a.name ? null : n))}
                                            className={cn(
                                                'ml-auto rounded border px-2 py-0.5 text-xs hover:bg-muted disabled:opacity-50',
                                                revokeArmed === a.name
                                                    ? 'border-red-500/50 text-red-700 dark:text-red-300'
                                                    : 'border-border',
                                            )}
                                        >
                                            {revokeArmed === a.name ? 'Точно отозвать?' : 'Отозвать'}
                                        </button>
                                    )}
                                    {a.notes ? <p className="basis-full text-xs text-muted-foreground">{a.notes}</p> : null}
                                </li>
                            ))}
                        </ul>
                    )}
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            connect();
                        }}
                        className="flex flex-wrap gap-2"
                    >
                        <input
                            value={newService}
                            onChange={(e) => setNewService(e.target.value)}
                            placeholder="К чему подключить: сервис, API, сервер"
                            aria-label="К чему подключить доступ"
                            className="min-w-0 flex-1 basis-48 rounded-md border border-input bg-background px-2.5 py-1.5 text-sm"
                        />
                        <select
                            value={newScope}
                            onChange={(e) => setNewScope(e.target.value as AccessScope)}
                            aria-label="Уровень доступа"
                            className="rounded-md border border-input bg-background px-2 py-1.5 text-sm"
                        >
                            <option value="read">только чтение</option>
                            <option value="write">чтение и запись</option>
                        </select>
                        <button
                            type="submit"
                            disabled={busy || !newService.trim()}
                            className="rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50"
                        >
                            Подключить
                        </button>
                    </form>
                </div>
            ) : null}
        </div>
    );
}
