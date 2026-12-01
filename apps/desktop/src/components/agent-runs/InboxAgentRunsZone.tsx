/**
 * Inbox agent runs strip — sits at the top of the Inbox view.
 *
 * Every inbox item can get a full agent (apps/agent-runner on the host). The
 * work itself is followed and answered in the Agents view; here the Inbox
 * keeps only what belongs to it: how many runs are queued, working and waiting
 * for the user (one dot per run, the working ones pulse), a way to hand the
 * whole Inbox to the agents, and the way into the Agents view.
 *
 * Silent when AI Service is not configured.
 */

import { useMemo, useState } from 'react';
import { ArrowRight, Bot, Loader2, Play } from 'lucide-react';
import { useTaskStore } from '@mindwtr/core';
import { isAgentRunsAvailable, startInboxRuns } from '../../lib/agent-runs-client';
import { refreshAgentRuns, useAgentRunsFeed } from '../../lib/agent-runs-feed';
import { dispatchNavigateEvent } from '../../lib/navigation-events';
import { cn } from '../../lib/utils';
import { TONE } from './AgentRunParts';
import { LANES, laneOfRun, needsYou, runnerOnline, usageLine } from './model';

export function InboxAgentRunsZone() {
    const available = isAgentRunsAvailable();
    const tasks = useTaskStore((s) => s.tasks);
    const feed = useAgentRunsFeed();
    const [starting, setStarting] = useState(false);
    const [startError, setStartError] = useState<string | null>(null);

    const list = feed.list;
    const runs = useMemo(() => list?.items ?? [], [list]);
    const waiting = useMemo(() => needsYou(runs), [runs]);

    const inboxWithoutRun = useMemo(() => {
        const covered = new Set(runs.filter((r) => r.kind !== 'provision').map((r) => r.taskId));
        return tasks.filter((t) => t.status === 'inbox' && !t.deletedAt && !covered.has(t.id)).length;
    }, [tasks, runs]);

    if (!available) return null;

    const online = list ? runnerOnline(list.runnerSeenAt, Date.now() + feed.skewMs) : true;
    const error = startError ?? feed.error;
    const openAgents = () => dispatchNavigateEvent('ai-agent');

    const startAll = async () => {
        setStarting(true);
        try {
            await startInboxRuns();
            setStartError(null);
        } catch (err) {
            setStartError((err as Error).message);
        } finally {
            setStarting(false);
            void refreshAgentRuns();
        }
    };

    return (
        <section className="my-3 overflow-hidden rounded-lg border border-border bg-card" aria-label="Агенты в Inbox">
            <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
                <span className="flex items-center gap-2 text-sm font-medium">
                    <Bot className="h-4 w-4 text-primary" aria-hidden="true" />
                    Агенты
                </span>
                {list ? <span className="text-[11px] tabular-nums text-muted-foreground">{usageLine(list)}</span> : null}
                {list && !online ? (
                    <span className="rounded bg-red-500/10 px-1.5 py-0.5 text-[11px] font-medium text-red-700 dark:text-red-300">
                        раннер не на связи
                    </span>
                ) : null}
                <span className="ml-auto flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={() => void startAll()}
                        disabled={starting || inboxWithoutRun === 0}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                    >
                        {starting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                        {inboxWithoutRun > 0 ? `Разобрать Inbox агентами (${inboxWithoutRun})` : 'Весь Inbox уже у агентов'}
                    </button>
                    <button
                        type="button"
                        onClick={openAgents}
                        className={cn(
                            'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium',
                            waiting.length > 0
                                ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                                : 'border border-border hover:bg-muted',
                        )}
                    >
                        {waiting.length > 0 ? `Ответить агентам (${waiting.length})` : 'Открыть агентов'}
                        <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                </span>
            </header>

            {error ? <div className="border-t border-border px-3 py-2 text-xs text-destructive">{error}</div> : null}

            {runs.length > 0 ? (
                <div className="grid grid-cols-3 border-t border-border">
                    {LANES.map(({ lane, title }, i) => {
                        const inLane = runs.filter((r) => laneOfRun(r) === lane);
                        return (
                            <button
                                key={lane}
                                type="button"
                                onClick={openAgents}
                                aria-label={`${title}: ${inLane.length}. Открыть агентов`}
                                className={cn(
                                    'flex min-w-0 flex-col gap-2 px-3 py-2.5 text-left hover:bg-muted/60',
                                    i > 0 && 'border-l border-border',
                                    lane === 'you' && inLane.length > 0 && 'bg-amber-500/5',
                                )}
                            >
                                <span className="flex items-baseline justify-between gap-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                                    <span>{title}</span>
                                    <b className="text-sm tabular-nums text-foreground">{inLane.length}</b>
                                </span>
                                <span className="flex min-h-[20px] flex-wrap items-center gap-2" aria-hidden="true">
                                    {inLane.map((r) => (
                                        <span key={r.id} title={r.taskTitle} className={cn('relative h-5 w-5 rounded-full', TONE[r.state].bg)}>
                                            {r.state === 'running' ? (
                                                <span
                                                    className={cn(
                                                        'absolute inset-0 animate-ping rounded-full opacity-60 motion-reduce:hidden',
                                                        TONE[r.state].dot,
                                                    )}
                                                />
                                            ) : null}
                                            <span className={cn('absolute inset-1.5 rounded-full', TONE[r.state].dot)} />
                                        </span>
                                    ))}
                                </span>
                            </button>
                        );
                    })}
                </div>
            ) : list ? (
                <p className="border-t border-border px-3 py-2.5 text-sm text-muted-foreground">
                    Агент разберёт каждую задачу из Inbox: соберёт контекст, сделает что может сам и остановится, если
                    понадобится ваше решение.
                </p>
            ) : null}
        </section>
    );
}
