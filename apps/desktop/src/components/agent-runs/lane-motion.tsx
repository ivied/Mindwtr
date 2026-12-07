/**
 * Motion of the lanes overview: rows that travel from lane to lane instead of
 * vanishing in one and appearing in another, and the "what it is doing now"
 * line of a working agent, typed as it changes.
 *
 * All of it is skipped when the system asks for reduced motion.
 */

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { cn } from '../../lib/utils';

const reducedMotion = (): boolean =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

interface Spot {
    x: number;
    y: number;
    lane: string;
}

const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

/**
 * Animates the rows inside `root` (elements with `data-run-id` and
 * `data-lane`) from where they were to where they are, whenever `layout` —
 * which run sits in which lane, in what order — changes. A row that arrives in
 * the lane named `arrival` flashes in the colour of its dot.
 */
export function useRowMoves(root: RefObject<HTMLElement | null>, layout: string, arrival: string): void {
    const before = useRef<Map<string, Spot> | null>(null);
    const lastLayout = useRef(layout);

    // Runs after every render: positions are kept fresh, motion starts only on a change of layout.
    useLayoutEffect(() => {
        const el = root.current;
        if (!el) {
            before.current = null;
            return;
        }
        const origin = el.getBoundingClientRect();
        const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-run-id]'));
        const now = new Map<string, Spot>();
        for (const row of rows) {
            const rect = row.getBoundingClientRect();
            now.set(row.dataset.runId!, { x: rect.left - origin.left, y: rect.top - origin.top, lane: row.dataset.lane ?? '' });
        }
        const was = before.current;
        const changed = lastLayout.current !== layout;
        before.current = now;
        lastLayout.current = layout;
        if (!was || !changed || reducedMotion()) return;

        for (const row of rows) {
            if (typeof row.animate !== 'function') continue;
            const to = now.get(row.dataset.runId!)!;
            const from = was.get(row.dataset.runId!);
            if (!from) {
                row.animate([{ opacity: 0, transform: 'scale(0.96)' }, { opacity: 1, transform: 'none' }], { duration: 300, easing: 'ease-out' });
                continue;
            }
            const dx = from.x - to.x;
            const dy = from.y - to.y;
            const crossed = from.lane !== to.lane;
            if (dx !== 0 || dy !== 0) {
                row.animate(
                    [
                        { transform: `translate(${dx}px, ${dy}px)`, zIndex: crossed ? 2 : 1 },
                        { transform: 'none', zIndex: crossed ? 2 : 1 },
                    ],
                    { duration: crossed ? 700 : 400, easing: EASE },
                );
            }
            if (crossed && to.lane === arrival) {
                const dot = row.querySelector<HTMLElement>('[data-dot]');
                const colour = dot ? getComputedStyle(dot).backgroundColor : 'currentColor';
                row.animate(
                    [
                        { boxShadow: `0 0 0 0 ${colour}`, offset: 0 },
                        { boxShadow: `0 0 0 2px ${colour}`, offset: 0.35 },
                        { boxShadow: '0 0 0 9px transparent', offset: 1 },
                    ],
                    { duration: 1400, delay: 450, easing: 'ease-out' },
                );
            }
        }
    });
}

/** Ref of the line being replaced: it leaves upwards once, when it is put on screen. */
const slideAway = (el: HTMLElement | null): void => {
    if (!el || typeof el.animate !== 'function') return;
    el.animate(
        [
            { transform: 'none', opacity: 1 },
            { transform: 'translateY(-100%)', opacity: 0 },
        ],
        { duration: 300, easing: 'ease-in', fill: 'forwards' },
    );
};

/** Characters typed one by one; the rest of a long line appears at once. */
const TYPED_CHARS = 64;
const TYPING_MS = 900;

/**
 * What a working agent is doing right now. When the step changes, the old line
 * slides away and the new one is typed in its place.
 */
export function StepLine({ step, className }: { step: { seq: number; text: string } | null | undefined; className?: string }) {
    const seq = step?.seq ?? 0;
    const text = step?.text ?? '';
    const [typed, setTyped] = useState(text.length);
    const [leaving, setLeaving] = useState<string | null>(null);
    const shown = useRef({ seq, text });

    useEffect(() => {
        const prev = shown.current;
        if (prev.seq === seq && prev.text === text) return;
        shown.current = { seq, text };
        if (reducedMotion()) {
            setTyped(text.length);
            return;
        }
        const upto = Math.min(text.length, TYPED_CHARS);
        let n = 0;
        setLeaving(prev.text || null);
        setTyped(0);
        const type = setInterval(
            () => {
                n += 1;
                setTyped(n >= upto ? text.length : n);
                if (n >= upto) clearInterval(type);
            },
            Math.max(10, TYPING_MS / Math.max(1, upto)),
        );
        const gone = setTimeout(() => setLeaving(null), 320);
        return () => {
            clearInterval(type);
            clearTimeout(gone);
        };
    }, [seq, text]);

    if (!text) return null;
    const typing = typed < text.length;
    return (
        <span className={cn('relative block overflow-hidden', className)} title={text}>
            {leaving ? (
                <span ref={slideAway} aria-hidden="true" className="absolute inset-x-0 top-0 truncate">
                    {leaving}
                </span>
            ) : null}
            <span className="line-clamp-2 break-words">
                {typing ? text.slice(0, typed) : text}
                {typing ? <span aria-hidden="true" className="ml-px inline-block h-3 w-px animate-pulse bg-current align-[-1px]" /> : null}
            </span>
        </span>
    );
}

/**
 * The dot of a working run inside its time ring: the ring fills up to the
 * usual working time, then starts a second lap in amber.
 */
export function TimeRing({ part, over, hint }: { part: number; over: boolean; hint: string }) {
    const r = 7.5;
    const length = 2 * Math.PI * r;
    return (
        <span className="relative mt-px flex h-5 w-5 shrink-0 items-center justify-center self-start" title={hint}>
            <svg viewBox="0 0 20 20" className="absolute inset-0 h-5 w-5 -rotate-90" aria-hidden="true">
                <circle cx="10" cy="10" r={r} fill="none" strokeWidth="2.5" className={over ? 'stroke-amber-500/25' : 'stroke-border'} />
                <circle
                    cx="10"
                    cy="10"
                    r={r}
                    fill="none"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeDasharray={length}
                    strokeDashoffset={length * (1 - part)}
                    className={cn('transition-[stroke-dashoffset] duration-1000 ease-linear motion-reduce:transition-none', over ? 'stroke-amber-500' : 'stroke-primary')}
                />
            </svg>
            <span className="relative flex h-2 w-2" aria-hidden="true">
                <span className={cn('absolute inset-0 animate-ping rounded-full opacity-60 motion-reduce:hidden', over ? 'bg-amber-500' : 'bg-primary')} />
                <span data-dot className={cn('relative h-2 w-2 rounded-full', over ? 'bg-amber-500' : 'bg-primary')} />
            </span>
        </span>
    );
}
