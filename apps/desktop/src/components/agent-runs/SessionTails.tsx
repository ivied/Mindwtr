/**
 * "Sessions with loose ends": the user's own Claude Code conversations that
 * look finished but left a question, an undone step or unfinished work, and
 * are not tied to a task. Reviewed every morning on the computer that keeps
 * the conversations; a session that belongs to a task is written into that
 * task instead of being listed here.
 */
import { useCallback, useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Inbox, MessagesSquare } from 'lucide-react';
import { dismissSessionReview, listSessionReviews, taskFromSessionReview, type SessionReview } from '../../lib/agent-runs-client';

const POLL_MS = 5 * 60_000;

const when = (iso: string | null): string =>
    iso ? new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';

/** The folder a session ran in, without the home prefix and the scratchpad noise. */
const place = (cwd: string | null): string => {
    if (!cwd) return '';
    const project = /\/(?:Projects|projects)\/([^/]+)/.exec(cwd)?.[1];
    return project ?? (/^\/(?:private\/)?tmp\//.test(cwd) ? '' : cwd.replace(/^\/Users\/[^/]+\/?/, '~/'));
};

export function SessionTails() {
    const [items, setItems] = useState<SessionReview[]>([]);
    const [all, setAll] = useState(false);
    const [open, setOpen] = useState<boolean | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loaded, setLoaded] = useState(false);

    const load = useCallback(async () => {
        try {
            setItems((await listSessionReviews(all)).items);
            setError(null);
            setLoaded(true);
        } catch (err) {
            setError((err as Error).message);
        }
    }, [all]);
    useEffect(() => {
        void load();
        const timer = setInterval(() => void load(), POLL_MS);
        return () => clearInterval(timer);
    }, [load]);

    const act = async (sessionId: string, fn: () => Promise<unknown>) => {
        setBusy(sessionId);
        try {
            await fn();
            await load();
        } catch (err) {
            setError((err as Error).message);
        } finally {
            setBusy(null);
        }
    };

    const pending = items.filter((r) => r.state === 'open' && !r.linked && !r.dismissedAt);
    // Nothing reviewed yet (or an older server): no empty section.
    if (!loaded || (!all && items.length === 0)) return null;
    const shown = open ?? pending.length > 0;

    return (
        <div className="border-t border-border">
            <button
                type="button"
                onClick={() => setOpen(!shown)}
                aria-expanded={shown}
                className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
            >
                {shown ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                <MessagesSquare className="h-3.5 w-3.5" />
                Сессии с хвостами · {pending.length}
            </button>
            {shown ? (
                <div className="flex flex-col gap-3 border-t border-border px-3 py-3">
                    <p className="text-sm text-muted-foreground">
                        Ваши разговоры с Claude, в которых что-то осталось: вопрос к вам, несделанный шаг, незаконченная
                        работа. Сессии, для которых нашлась задача, записаны в саму задачу.
                    </p>
                    <ul className="flex flex-col divide-y divide-border">
                        {items.map((r) => {
                            const settled = r.state === 'done' || !!r.linked || !!r.dismissedAt;
                            return (
                                <li key={r.sessionId} className={`flex flex-col gap-1.5 py-3 ${settled ? 'opacity-60' : ''}`}>
                                    <div className="flex flex-wrap items-baseline gap-x-2">
                                        <span className="min-w-0 break-words text-sm font-medium">{r.title}</span>
                                        <span className="text-xs text-muted-foreground">
                                            {[when(r.lastActiveAt), place(r.cwd)].filter(Boolean).join(' · ')}
                                        </span>
                                    </div>
                                    <p className="break-words text-sm">{r.summary}</p>
                                    {r.openItems.length > 0 ? (
                                        <ul className="list-disc pl-5 text-sm">
                                            {r.openItems.map((item, i) => (
                                                <li key={i} className="break-words">
                                                    {item}
                                                </li>
                                            ))}
                                        </ul>
                                    ) : null}
                                    {r.linked ? (
                                        <p className="text-xs text-muted-foreground">
                                            {r.linked === 'auto' ? 'Записана в задачу' : 'Создана задача'}: {r.taskTitle}
                                        </p>
                                    ) : r.state === 'done' ? (
                                        <p className="text-xs text-muted-foreground">Хвостов нет.</p>
                                    ) : r.dismissedAt ? (
                                        <p className="text-xs text-muted-foreground">Разобрано.</p>
                                    ) : (
                                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                                            <button
                                                type="button"
                                                disabled={busy === r.sessionId}
                                                title={r.nextStep ? `Задача во входящие: ${r.nextStep}` : 'Задача во входящие'}
                                                onClick={() => void act(r.sessionId, () => taskFromSessionReview(r.sessionId))}
                                                className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                                            >
                                                <Inbox className="h-3.5 w-3.5" />В задачи
                                            </button>
                                            <button
                                                type="button"
                                                disabled={busy === r.sessionId}
                                                onClick={() => void act(r.sessionId, () => dismissSessionReview(r.sessionId))}
                                                className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                                            >
                                                <Check className="h-3.5 w-3.5" />
                                                Разобрано
                                            </button>
                                            <code className="min-w-0 select-all break-all text-xs text-muted-foreground">
                                                claude --resume {r.sessionId}
                                            </code>
                                        </div>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                    <button
                        type="button"
                        onClick={() => setAll((v) => !v)}
                        className="self-start text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                        {all ? 'Только с хвостами' : 'Показать все разобранные сессии'}
                    </button>
                    {error ? <p className="text-xs text-red-700 dark:text-red-300">{error}</p> : null}
                </div>
            ) : null}
        </div>
    );
}
