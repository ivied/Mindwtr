/**
 * The agent of one task, as a task card sees it: is there an open run, and the
 * way to hand the task over or to open its run in the Agents view.
 */

import { useCallback, useState, useSyncExternalStore } from 'react';
import type { TaskStatus } from '@mindwtr/core';
import { isAgentRunsAvailable, startTaskRun, type AgentRunList } from '../../lib/agent-runs-client';
import { getAgentRunsSnapshot, refreshAgentRuns, subscribeAgentRuns } from '../../lib/agent-runs-feed';
import { dispatchNavigateEvent } from '../../lib/navigation-events';
import { useUiStore } from '../../store/ui-store';
import { taskRunMarks, type Lane, type TaskRunMark } from './model';

/** Lists a task can be handed over from. Finished and reference items have nothing to do. */
const HAND_OVER_FROM: readonly TaskStatus[] = ['inbox', 'next', 'waiting', 'someday'];

export const canHandOver = (status: TaskStatus): boolean => HAND_OVER_FROM.includes(status);

export const MARK_LABEL: Record<Lane, string> = {
    queued: 'в очереди',
    running: 'работает',
    you: 'ждёт вас',
};

// One map per published list, shared by every card on screen.
let marksOf: AgentRunList | null = null;
let marks = new Map<string, TaskRunMark>();

function markOf(taskId: string): TaskRunMark | null {
    const list = getAgentRunsSnapshot().list;
    if (list !== marksOf) {
        marks = taskRunMarks(list?.items ?? [], marks);
        marksOf = list;
    }
    return marks.get(taskId) ?? null;
}

const noMark = (): null => null;

// The run the Agents view should put on its card when it opens.
let wantedRun: string | null = null;

export function openAgentRun(runId: string): void {
    wantedRun = runId;
    dispatchNavigateEvent('ai-agent');
}

export const peekWantedRun = (): string | null => wantedRun;

export function clearWantedRun(): void {
    wantedRun = null;
}

export function useTaskAgent(taskId: string) {
    const mark = useSyncExternalStore(subscribeAgentRuns, () => markOf(taskId), noMark);
    const [starting, setStarting] = useState(false);

    const handOver = useCallback(async () => {
        setStarting(true);
        try {
            await startTaskRun(taskId);
            await refreshAgentRuns();
        } catch (err) {
            useUiStore.getState().showToast(`Не удалось поручить агенту: ${(err as Error).message}`, 'error', 6000);
        } finally {
            setStarting(false);
        }
    }, [taskId]);

    return { available: isAgentRunsAvailable(), mark, starting, handOver };
}
