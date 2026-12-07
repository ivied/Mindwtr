/**
 * One shared poll of the agent runs list. The sidebar badge, the Inbox strip
 * and the Agents view all read the same snapshot, so the server is asked once
 * however many of them are on screen.
 *
 * Polls fast while agents work, slowly otherwise, never while the tab is
 * hidden, and not at all when nothing is subscribed or AI Service is not set up.
 */

import { useSyncExternalStore } from 'react';
import { isAgentRunsAvailable, listAgentRuns, type AgentRunList } from './agent-runs-client';

export interface AgentRunsFeed {
    list: AgentRunList | null;
    error: string | null;
    /** Server clock minus local clock, so timers don't drift with the browser's clock. */
    skewMs: number;
}

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 15_000;
/** How long a pending review keeps the poll fast (the view gives up on it after 3 minutes). */
const REVIEW_POLL_MS = 4 * 60_000;

let snapshot: AgentRunsFeed = { list: null, error: null, skewMs: 0 };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
/** Only the answer to the latest request is published: an older one may predate a user action. */
let latestRequest = 0;

function publish(next: AgentRunsFeed): void {
    snapshot = next;
    for (const listener of listeners) listener();
}

/** Fetch the list now. Call it after any action that changes a run. */
export async function refreshAgentRuns(): Promise<void> {
    const mine = ++latestRequest;
    try {
        const list = await listAgentRuns();
        if (mine === latestRequest) publish({ list, error: null, skewMs: Date.parse(list.now) - Date.now() });
    } catch (err) {
        if (mine === latestRequest) publish({ ...snapshot, error: (err as Error).message });
    }
    // The answer may have turned an idle list into a working one: pace the next poll by it.
    schedule();
}

function schedule(): void {
    clearTimeout(timer);
    if (listeners.size === 0) return;
    // A run under review is about to land with the user or go back to work: poll it like a working one
    // (for the few minutes a review may take — a stuck one must not keep the poll fast).
    const serverNow = Date.now() + snapshot.skewMs;
    const reviewing = (startedAt: string | null | undefined) => !!startedAt && serverNow - Date.parse(startedAt) < REVIEW_POLL_MS;
    const active =
        snapshot.list?.items.some(
            (r) => r.state === 'running' || r.state === 'queued' || (r.review?.status === 'pending' && reviewing(r.review.startedAt)),
        ) ?? false;
    timer = setTimeout(() => void loop(), active ? POLL_ACTIVE_MS : POLL_IDLE_MS);
}

async function loop(): Promise<void> {
    if (listeners.size === 0) return;
    if (typeof document === 'undefined' || !document.hidden) await refreshAgentRuns();
    else schedule();
}

export function subscribeAgentRuns(listener: () => void): () => void {
    listeners.add(listener);
    if (listeners.size === 1 && isAgentRunsAvailable()) void loop();
    return () => {
        listeners.delete(listener);
        if (listeners.size === 0) clearTimeout(timer);
    };
}

export const getAgentRunsSnapshot = (): AgentRunsFeed => snapshot;

export function useAgentRunsFeed(): AgentRunsFeed {
    return useSyncExternalStore(subscribeAgentRuns, getAgentRunsSnapshot, getAgentRunsSnapshot);
}
