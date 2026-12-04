/**
 * Overview of every open run in the Agents view: the same three lanes as the
 * Inbox strip — queued, working, waiting for the user — with a row per run
 * instead of a dot. A row puts its run on the decision card; the arrow keys
 * walk the rows.
 */

import { useState, type KeyboardEvent, type ReactNode } from 'react';
import type { AgentRun, HoldReason } from '../../lib/agent-runs-client';
import { cn } from '../../lib/utils';
import { TONE } from './AgentRunParts';
import { elapsedMs, formatElapsed, laneOfRun, needLabel, nowLine, waitedLabel } from './model';

/** Rows of the "waiting for you" lane before the rest folds into "N more". */
const WAITING_SHOWN = 6;

const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

interface AgentLanesProps {
    runs: AgentRun[];
    /** Runs waiting for the user, in the order they are offered. */
    waiting: AgentRun[];
    focusId: string | null;
    serverNow: number;
    hold: HoldReason | null;
    onPick: (runId: string) => void;
}

export function AgentLanes({ runs, waiting, focusId, serverNow, hold, onPick }: AgentLanesProps) {
    const [unfolded, setUnfolded] = useState(false);
    const queued = runs.filter((r) => laneOfRun(r) === 'queued');
    const working = runs.filter((r) => laneOfRun(r) === 'running');
    if (queued.length + working.length + waiting.length === 0) return null;

    // The run on the card is never hidden behind "N more".
    const folded = !unfolded && waiting.length > WAITING_SHOWN && waiting.findIndex((r) => r.id === focusId) < WAITING_SHOWN;
    const shown = folded ? waiting.slice(0, WAITING_SHOWN) : waiting;

    const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        const step = STEP[event.key];
        if (!step) return;
        const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-run-id]'));
        const next = rows[rows.indexOf(event.target as HTMLButtonElement) + step];
        if (!next || !rows.includes(event.target as HTMLButtonElement)) return;
        event.preventDefault();
        next.focus();
        onPick(next.dataset.runId!);
    };

    const row = (r: AgentRun, className: string, body: ReactNode) => (
        <button
            key={r.id}
            type="button"
            data-run-id={r.id}
            aria-current={r.id === focusId ? 'true' : undefined}
            onClick={() => onPick(r.id)}
            title={r.taskTitle}
            className={cn(
                'grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 gap-y-0.5 rounded-lg border text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                className,
                r.id === focusId ? cn('bg-card ring-1', TONE[r.state].ring) : 'hover:bg-muted',
            )}
        >
            {body}
        </button>
    );

    const dot = (r: AgentRun) => (
        <span className="relative flex h-2 w-2 self-center" aria-hidden="true">
            {r.state === 'running' ? (
                <span className={cn('absolute inset-0 animate-ping rounded-full opacity-60 motion-reduce:hidden', TONE[r.state].dot)} />
            ) : null}
            <span className={cn('relative h-2 w-2 rounded-full', TONE[r.state].dot)} />
        </span>
    );

    return (
        <section
            aria-label="Все агенты"
            onKeyDown={onKeyDown}
            className="grid grid-cols-2 overflow-hidden rounded-xl border border-border bg-card md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)_minmax(0,2.7fr)]"
        >
            <Lane title="В очереди" count={queued.length} className="max-md:order-2">
                {queued.map((r) =>
                    row(
                        r,
                        'border-transparent px-2 py-1.5',
                        <>
                            {dot(r)}
                            <span className="line-clamp-2 break-words text-[13px] font-medium">{r.taskTitle}</span>
                            {r.state !== 'queued' || hold ? (
                                <span className="col-start-2 truncate text-[11px] text-muted-foreground">{nowLine(r, [], hold)}</span>
                            ) : null}
                        </>,
                    ),
                )}
            </Lane>
            <Lane title="Работают" count={working.length} className="border-l border-border max-md:order-3">
                {working.map((r) =>
                    row(
                        r,
                        'border-transparent px-2 py-1.5',
                        <>
                            {dot(r)}
                            <span className="line-clamp-2 break-words text-[13px] font-medium">{r.taskTitle}</span>
                            <span className="col-start-2 text-[11px] tabular-nums text-muted-foreground">
                                {formatElapsed(elapsedMs(r, serverNow))} · шагов: {r.stepCount}
                            </span>
                        </>,
                    ),
                )}
            </Lane>
            <Lane
                title="Ждут вас"
                count={waiting.length}
                className={cn(
                    'border-border max-md:order-1 max-md:col-span-2 max-md:border-b md:border-l',
                    waiting.length > 0 && 'bg-amber-500/5',
                )}
                rows="grid gap-1.5 sm:grid-cols-2"
            >
                {shown.map((r) =>
                    row(
                        r,
                        cn('bg-card px-2.5 py-2', r.id === focusId ? '' : 'border-border'),
                        <>
                            {dot(r)}
                            <span className="truncate text-[13px] font-semibold">{r.taskTitle}</span>
                            <span className="col-start-2 truncate text-xs text-muted-foreground">{nowLine(r, [], hold)}</span>
                            <span className="col-start-2 flex flex-wrap gap-x-2 text-[11px]">
                                <span className={cn('font-semibold', TONE[r.state].text)}>{needLabel(r)}</span>
                                <span className="tabular-nums text-muted-foreground">{waitedLabel(r, serverNow)}</span>
                            </span>
                        </>,
                    ),
                )}
                {waiting.length > WAITING_SHOWN && (folded || unfolded) ? (
                    <button
                        type="button"
                        onClick={() => setUnfolded((v) => !v)}
                        className="min-h-[32px] justify-self-start px-1 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                    >
                        {folded ? `ещё ${waiting.length - WAITING_SHOWN}` : 'свернуть'}
                    </button>
                ) : null}
            </Lane>
        </section>
    );
}

function Lane({
    title,
    count,
    className,
    rows = 'flex flex-col gap-0.5',
    children,
}: {
    title: string;
    count: number;
    className?: string;
    rows?: string;
    children: ReactNode;
}) {
    return (
        <div className={cn('flex min-w-0 flex-col gap-2 px-3 py-3', className)}>
            <span className="flex items-baseline gap-2 px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {title}
                <b className="text-sm tabular-nums text-foreground">{count}</b>
            </span>
            {count > 0 ? <div className={rows}>{children}</div> : <span className="px-1 text-xs text-muted-foreground">пусто</span>}
        </div>
    );
}
