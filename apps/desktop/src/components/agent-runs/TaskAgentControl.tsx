/**
 * The agent control of a task card.
 *
 * A task without an agent gets a quiet "hand over to an agent" button (shown on
 * hover, like the focus star). A task that an agent already has shows where the
 * work stands — queued, working, waiting for the user — and opens that run in
 * the Agents view.
 *
 * Nothing is rendered when AI Service is not configured.
 */

import { Bot, Loader2 } from 'lucide-react';
import type { TaskStatus } from '@mindwtr/core';
import { cn } from '../../lib/utils';
import { TONE } from './AgentRunParts';
import { STATE_LABEL } from './model';
import { MARK_LABEL, canHandOver, openAgentRun, useTaskAgent } from './task-agent';

export function TaskAgentControl({ taskId, status, readOnly }: { taskId: string; status: TaskStatus; readOnly: boolean }) {
    const { available, mark, starting, handOver } = useTaskAgent(taskId);
    if (!available) return null;

    if (mark) {
        const tone = mark.lane === 'you' ? TONE[mark.state] : TONE[mark.lane];
        const hint = `Агент: ${STATE_LABEL[mark.state]}. Открыть во вкладке «Агенты»`;
        return (
            <button
                type="button"
                onClick={(event) => {
                    event.stopPropagation();
                    openAgentRun(mark.runId);
                }}
                title={hint}
                aria-label={hint}
                data-task-agent={mark.lane}
                className={cn(
                    'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium hover:brightness-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
                    tone.bg,
                    tone.text,
                )}
            >
                <span className="relative flex h-2 w-2" aria-hidden="true">
                    {mark.lane === 'running' ? (
                        <span className={cn('absolute inset-0 animate-ping rounded-full opacity-70 motion-reduce:hidden', tone.dot)} />
                    ) : null}
                    <span className={cn('relative h-2 w-2 rounded-full', tone.dot)} />
                </span>
                <Bot className="h-3.5 w-3.5" aria-hidden="true" />
                {/* On a phone only the state that needs the user is spelled out. */}
                <span className={cn(mark.lane !== 'you' && 'max-md:hidden')}>{MARK_LABEL[mark.lane]}</span>
            </button>
        );
    }

    if (readOnly || !canHandOver(status)) return null;
    return (
        <button
            type="button"
            onClick={(event) => {
                event.stopPropagation();
                void handOver();
            }}
            disabled={starting}
            title="Поручить агенту"
            aria-label="Поручить агенту"
            data-task-agent="hand-over"
            className={cn(
                'rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-primary focus:opacity-100 max-md:hidden',
                starting ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
            )}
        >
            {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Bot className="h-4 w-4" />}
        </button>
    );
}
