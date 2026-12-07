/**
 * What the QA reviewer — a second model that checks finished work — said about
 * the run on the decision card. One calm line; the notes open on demand. Only
 * work the reviewer would have sent back again (`flagged`) is shown plainly,
 * because that is the one thing the user should not miss.
 */

import { useState } from 'react';
import { ChevronDown, ChevronUp, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { AgentRun, RunReview as Review } from '../../lib/agent-runs-client';
import { cn } from '../../lib/utils';
import { inReview } from './model';

/** The model's name without the router's provider prefix. */
export const reviewerName = (model: string | null): string => (model ? model.slice(model.lastIndexOf('/') + 1) : 'другая модель');

/** "дважды возвращал" — how many times the work went back, in words. */
export function returnedTimes(rounds: number): string {
    if (rounds <= 1) return 'уже возвращал';
    if (rounds === 2) return 'дважды возвращал';
    return `${rounds} раза возвращал`;
}

export interface ReviewLine {
    tone: 'ok' | 'muted' | 'alert';
    text: string;
    /** Shown plainly under the line. */
    critical: string[];
    /** Shown when the line is opened. */
    notes: string[];
}

/** Pure: the line the card shows for a review, or null when there is nothing to say. */
export function reviewLine(run: Pick<AgentRun, 'state' | 'review'>, nowMs: number = Date.now()): ReviewLine | null {
    const review: Review | null | undefined = run.review;
    if (!review) return null;
    const who = `Проверено (${reviewerName(review.model)})`;
    switch (review.status) {
        case 'pending':
            return inReview(run, nowMs)
                ? { tone: 'muted', text: `Проверяется (${reviewerName(review.model)})…`, critical: [], notes: [] }
                : { tone: 'muted', text: 'Проверка не закончилась', critical: [], notes: [] };
        case 'failed':
            return { tone: 'muted', text: 'Проверка не удалась', critical: [], notes: [] };
        case 'accepted':
            return {
                tone: 'ok',
                text: review.notes.length ? `${who}: замечаний ${review.notes.length}` : `${who}: критичных замечаний нет`,
                critical: [],
                notes: review.notes,
            };
        case 'returned':
            return {
                tone: 'muted',
                text: `${who}: вернул агенту на доработку`,
                critical: [],
                notes: [...review.critical, ...review.notes],
            };
        case 'flagged':
            return {
                tone: 'alert',
                text: `Проверяющий (${reviewerName(review.model)}) ${returnedTimes(review.rounds)} работу, это осталось:`,
                critical: review.critical,
                notes: review.notes,
            };
        default:
            return null;
    }
}

export function RunReview({ run, serverNow }: { run: AgentRun; serverNow?: number }) {
    const [open, setOpen] = useState(false);
    const line = reviewLine(run, serverNow);
    if (!line) return null;
    const Icon = line.tone === 'alert' ? ShieldAlert : ShieldCheck;
    const head = (
        <>
            <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>{line.text}</span>
            {line.notes.length ? (open ? <ChevronUp className="h-3.5 w-3.5" aria-hidden /> : <ChevronDown className="h-3.5 w-3.5" aria-hidden />) : null}
        </>
    );
    const color =
        line.tone === 'alert'
            ? 'text-amber-700 dark:text-amber-300'
            : line.tone === 'ok'
              ? 'text-emerald-700 dark:text-emerald-300'
              : 'text-muted-foreground';
    return (
        <div className="flex min-w-0 flex-col gap-1 text-xs">
            {line.notes.length ? (
                <button
                    type="button"
                    onClick={() => setOpen((v) => !v)}
                    aria-expanded={open}
                    className={cn('inline-flex min-h-[28px] items-center gap-1.5 self-start text-left hover:underline', color)}
                >
                    {head}
                </button>
            ) : (
                <span
                    className={cn('inline-flex min-h-[28px] items-center gap-1.5', color)}
                    title={run.review?.status === 'failed' ? run.review.error : undefined}
                >
                    {head}
                </span>
            )}
            {line.critical.length ? (
                <ul className="flex flex-col gap-0.5 pl-5 text-sm text-foreground">
                    {line.critical.map((c, i) => (
                        <li key={i} className="list-disc break-words">
                            {c}
                        </li>
                    ))}
                </ul>
            ) : null}
            {open && line.notes.length ? (
                <ul className="flex flex-col gap-0.5 pl-5 text-muted-foreground">
                    {line.notes.map((n, i) => (
                        <li key={i} className="list-disc break-words">
                            {n}
                        </li>
                    ))}
                </ul>
            ) : null}
        </div>
    );
}
