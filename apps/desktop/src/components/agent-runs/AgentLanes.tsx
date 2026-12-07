/**
 * Overview of every open run in the Agents view: the same three lanes as the
 * Inbox strip — queued, working, waiting for the user — with a row per run
 * instead of a dot. A row puts its run on the decision card; the arrow keys
 * walk the rows.
 *
 * A working row shows what the agent is doing now and a ring that fills up to
 * the usual working time; a run that changes lane travels there.
 */

import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { AgentRun, AgentRunList, HoldReason } from '../../lib/agent-runs-client';
import { cn } from '../../lib/utils';
import { TONE } from './AgentRunParts';
import { StepLine, TimeRing, useRowMoves } from './lane-motion';
import { QaRow, qaSummary } from './QaRow';
import {
    USUAL_RUN_FALLBACK_MS,
    elapsedMs,
    formatElapsed,
    inReview,
    laneOfRun,
    needLabel,
    nowLine,
    timeRing,
    usualLabel,
    waitedLabel,
    type Lane as LaneName,
} from './model';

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
    /** How long an agent usually works on a task; null until it can be measured. */
    usualMs: number | null;
    /** Today's reviews as the server counts them (closed runs included). */
    reviewsToday?: AgentRunList['reviewsToday'];
    onPick: (runId: string) => void;
}

export function AgentLanes({ runs, waiting, focusId, serverNow, hold, usualMs, reviewsToday, onPick }: AgentLanesProps) {
    const [unfolded, setUnfolded] = useState(false);
    const root = useRef<HTMLElement>(null);
    const queued = runs.filter((r) => laneOfRun(r, serverNow) === 'queued');
    // A finished run under review counts as worked on, but it has its own row below.
    const working = runs.filter((r) => laneOfRun(r, serverNow) === 'running' && !inReview(r, serverNow));
    const qa = qaSummary(runs, reviewsToday, serverNow);
    // The run on the card is never hidden behind "N more".
    const folded = !unfolded && waiting.length > WAITING_SHOWN && waiting.findIndex((r) => r.id === focusId) < WAITING_SHOWN;
    const shown = folded ? waiting.slice(0, WAITING_SHOWN) : waiting;
    const usual = usualMs ?? USUAL_RUN_FALLBACK_MS;

    const inLane = (lane: LaneName, rows: AgentRun[]) => rows.map((r) => `${r.id}:${lane}`).join(' ');
    useRowMoves(root, [inLane('queued', queued), inLane('running', working), inLane('you', shown)].join(' | '), 'you');

    if (queued.length + working.length + waiting.length + qa.checking.length === 0) return null;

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

    const row = (r: AgentRun, lane: LaneName, className: string, body: ReactNode) => (
        <button
            key={r.id}
            type="button"
            data-run-id={r.id}
            data-lane={lane}
            aria-current={r.id === focusId ? 'true' : undefined}
            onClick={() => onPick(r.id)}
            title={r.taskTitle}
            className={cn(
                'relative grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 gap-y-0.5 rounded-lg border text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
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
            <span data-dot className={cn('relative h-2 w-2 rounded-full', TONE[r.state].dot)} />
        </span>
    );

    return (
        <section
            ref={root}
            aria-label="Все агенты"
            onKeyDown={onKeyDown}
            className="grid grid-cols-2 overflow-hidden rounded-xl border border-border bg-card md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)_minmax(0,2.7fr)]"
        >
            <Lane title="В очереди" count={queued.length} className="max-md:order-2">
                {queued.map((r) =>
                    row(
                        r,
                        'queued',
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
                {working.map((r) => {
                    const elapsed = elapsedMs(r, serverNow);
                    const ring = timeRing(elapsed, usual);
                    return row(
                        r,
                        'running',
                        'border-transparent px-2 py-1.5',
                        <>
                            <TimeRing {...ring} hint={`${formatElapsed(elapsed)} работы, ${usualLabel(usual)}`} />
                            <span className="line-clamp-2 break-words text-[13px] font-medium">{r.taskTitle}</span>
                            <StepLine step={r.nowStep} className="col-start-2 text-xs text-primary" />
                            <span className="col-start-2 flex flex-wrap gap-x-2 text-[11px] tabular-nums text-muted-foreground">
                                <span>
                                    {formatElapsed(elapsed)} · шагов: {r.stepCount}
                                </span>
                                {ring.over ? <span className="font-semibold text-amber-700 dark:text-amber-300">дольше обычного</span> : null}
                            </span>
                        </>,
                    );
                })}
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
                        'you',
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
            <QaRow
                summary={qa}
                serverNow={serverNow}
                focusId={focusId}
                onPick={onPick}
                className="col-span-2 border-t border-border max-md:order-4 md:col-span-3"
            />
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
