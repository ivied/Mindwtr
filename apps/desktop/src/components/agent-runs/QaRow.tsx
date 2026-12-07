/**
 * The «QA» row under the agent lanes: finished runs the reviewer is checking
 * right now, and a quiet count of today's reviews. While a run is checked it is
 * not in «ждут вас»; it shows up here instead, so it does not seem to vanish.
 */

import type { AgentRun, AgentRunList } from '../../lib/agent-runs-client';
import { formatElapsed, inReview } from './model';

export interface QaSummary {
    /** Runs being checked now, oldest first. */
    checking: AgentRun[];
    accepted: number;
    returned: number;
    /** False when there is nothing to say: no run was ever reviewed. */
    show: boolean;
}

function startOfLocalDay(nowMs: number): number {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
}

/**
 * Pure: what the row shows. Today's counts come from the server, which also
 * sees closed runs; without them they are taken from the runs in the list.
 */
export function qaSummary(
    runs: AgentRun[],
    reviewsToday: AgentRunList['reviewsToday'] | undefined,
    nowMs: number,
): QaSummary {
    const checking = runs
        .filter((r) => inReview(r, nowMs))
        .sort((a, b) => (a.review?.startedAt ?? '').localeCompare(b.review?.startedAt ?? ''));
    let counts = reviewsToday;
    if (!counts) {
        const day = startOfLocalDay(nowMs);
        counts = { accepted: 0, returned: 0 };
        for (const r of runs) {
            const at = r.review?.at ? Date.parse(r.review.at) : NaN;
            if (!(at >= day)) continue;
            if (r.review!.status === 'accepted') counts.accepted++;
            counts.returned += r.review!.rounds;
        }
    }
    const reviewed = runs.some((r) => r.review);
    return {
        checking,
        accepted: counts.accepted,
        returned: counts.returned,
        show: checking.length > 0 || reviewed || counts.accepted + counts.returned > 0,
    };
}

/** "принято 3 · возвращено 1" */
export const qaCounts = (s: Pick<QaSummary, 'accepted' | 'returned'>): string => `принято ${s.accepted} · возвращено ${s.returned}`;

/** How long a run has been under review. */
export const checkingFor = (run: AgentRun, nowMs: number): string =>
    formatElapsed(Math.max(0, nowMs - Date.parse(run.review?.startedAt ?? '')) || 0);

interface QaRowProps {
    summary: QaSummary;
    serverNow: number;
    focusId: string | null;
    onPick: (runId: string) => void;
    className?: string;
}

export function QaRow({ summary, serverNow, focusId, onPick, className }: QaRowProps) {
    if (!summary.show) return null;
    const counts = <span className="ml-auto shrink-0 tabular-nums">{qaCounts(summary)}</span>;
    return (
        <div aria-label="Проверка готовых результатов" className={className}>
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2 text-[11px] text-muted-foreground">
                <span className="text-[10px] font-semibold uppercase tracking-wider">QA</span>
                {summary.checking.length === 0 ? <span>сейчас ничего не проверяется</span> : null}
                {summary.checking.map((r) => (
                    <button
                        key={r.id}
                        type="button"
                        data-run-id={r.id}
                        aria-current={r.id === focusId ? 'true' : undefined}
                        onClick={() => onPick(r.id)}
                        title={r.taskTitle}
                        className="inline-flex min-w-0 max-w-full items-baseline gap-1.5 rounded px-1 text-left hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                    >
                        <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full bg-sky-500 motion-safe:animate-pulse" aria-hidden />
                        <span className="truncate text-[13px] font-medium text-foreground">{r.taskTitle}</span>
                        <span>проверяется</span>
                        <span className="tabular-nums">{checkingFor(r, serverNow)}</span>
                    </button>
                ))}
                {counts}
            </div>
        </div>
    );
}
