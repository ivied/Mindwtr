/**
 * Client for ai-service agent runs (/v1/agent-runs) — a full agent per inbox
 * item, executed on the host by apps/agent-runner.
 *
 * Same build-time config as proposals-client (VITE_AI_SERVICE_URL +
 * VITE_AI_SERVICE_TOKEN). When unset, isAgentRunsAvailable() is false and the
 * Inbox zone stays hidden.
 */

import { aiServiceToken } from './web-session';

const BASE_URL = String(import.meta.env.VITE_AI_SERVICE_URL ?? '').replace(/\/$/, '');

export function isAgentRunsAvailable(): boolean {
    return Boolean(BASE_URL && aiServiceToken());
}

export type AgentRunState =
    | 'queued'
    | 'running'
    | 'question'
    | 'confirm'
    | 'done'
    | 'stopped'
    | 'error'
    | 'closed';

export interface PendingQuestion {
    kind: 'question';
    question: string;
    options: string[];
}

export interface PendingConfirm {
    kind: 'confirm';
    action: string;
    target: string;
    draft: string;
}

export type AccessScope = 'read' | 'write';

/** A task agent asks for access to a service it cannot reach. */
export interface PendingAccess {
    kind: 'access';
    service: string;
    purpose: string;
    scope: AccessScope;
    /** Set once granted: the provisioning run that is connecting it. */
    provisionRunId: string | null;
}

/** The provisioning agent asks for a key; the value is typed into a password field. */
export interface PendingSecret {
    kind: 'secret';
    name: string;
    label: string;
    hint: string;
    url: string;
}

/** The runner started a browser sign-in; `url` is the link to open. */
export interface PendingOAuth {
    kind: 'oauth';
    name: string;
    label: string;
    url: string;
    state: string;
    hint: string;
    /** The service returns only to the runner's computer: from another device the address is pasted. */
    local: boolean;
}

export interface AgentAccess {
    name: string;
    kind: 'mcp' | 'cli' | 'http' | 'ssh' | 'other';
    scope: AccessScope;
    hosts: string[];
    envVars: string[];
    mcpServer: string;
    skill: string;
    notes: string;
    status: 'active' | 'revoking' | 'revoked';
    createdAt: string;
    updatedAt: string;
}

export interface TaskChanges {
    title?: string;
    status?: string;
    contexts?: string[];
    addTags?: string[];
    project?: string;
    descriptionAppend?: string;
}

export interface RunResult {
    summary: string;
    evidence: string[];
    changes: TaskChanges;
    /** Provisioning runs: the access that was connected. */
    access?: Omit<AgentAccess, 'status' | 'createdAt' | 'updatedAt'>;
    /** What the user said or confirmed during the run; saved to memory on accept. */
    lessons?: Array<{ statement: string; entity: string }>;
}

/** A fact the user stated or confirmed; agents are told to treat it as true. */
export interface KnowledgeItem {
    id: number;
    statement: string;
    entity: string | null;
    createdAt: string;
}

/**
 * What the QA reviewer (a second model) made of the run's latest finished turn.
 * `pending`: being checked, not shown to the user yet; `returned`: sent back to
 * the agent; `flagged`: it would have been sent back again, but the limit was
 * reached — the critical items are for the user.
 */
export interface RunReview {
    status: 'pending' | 'accepted' | 'returned' | 'flagged' | 'failed';
    /** How many times the run was sent back so far. */
    rounds: number;
    model: string | null;
    at: string | null;
    startedAt: string | null;
    critical: string[];
    notes: string[];
    error?: string;
}

export interface AgentRun {
    id: string;
    /** `provision` = a run that connects an access rather than working a task. */
    kind: 'task' | 'provision';
    parentRunId: string | null;
    taskId: string;
    taskTitle: string;
    taskDescription: string;
    /** The task's list when the run was queued (inbox, next, waiting…); absent or null = inbox. */
    taskStatus?: string | null;
    /** Who started the run; absent on runs from before this was recorded. */
    origin?: 'user' | 'inbox' | 'autorun' | 'steward' | null;
    /** The steward's reason for picking the task. */
    originNote?: string | null;
    /** The QA reviewer's view of the latest finished turn; absent or null = never reviewed. */
    review?: RunReview | null;
    state: AgentRunState;
    sessionId: string | null;
    cwd: string | null;
    pending: PendingQuestion | PendingConfirm | PendingAccess | PendingSecret | PendingOAuth | null;
    result: RunResult | null;
    costUsd: number;
    durationMs: number;
    turnStartedAt: string | null;
    stepCount: number;
    /** A working run in the list: the latest thing it did, `seq` telling one step from the next. */
    nowStep?: { seq: number; text: string } | null;
    claimedBy: string | null;
    heartbeatAt: string | null;
    error: string | null;
    createdAt: string;
    updatedAt: string;
}

export type AgentRunEventKind = 'say' | 'tool' | 'tool_result' | 'user' | 'done' | 'error';

export interface AgentRunEvent {
    runId: string;
    seq: number;
    ts: string;
    kind: AgentRunEventKind;
    payload: Record<string, unknown>;
}

export type HoldReason = 'quota' | 'budget';

export interface AgentRunList {
    items: AgentRun[];
    spentTodayUsd: number;
    dailyBudgetUsd: number;
    /** Percent of the weekly subscription quota agents used today, and the daily cap (0 = none). */
    quotaTodayPct?: number;
    dailyQuotaPct?: number;
    /** Why runs that have not started yet are being held back, if they are. */
    hold?: HoldReason | null;
    /** Task runs closed today, by what their result proposed: the task finished, or went back to the user. */
    today?: { done: number; returned: number };
    /** Reviews that ended today: runs the reviewer accepted, and how many times work was sent back. */
    reviewsToday?: { accepted: number; returned: number };
    /** How long an agent usually works on a task, from the latest finished runs; null when there are too few. */
    usualRunMs?: number | null;
    runnerSeenAt: string | null;
    accesses: AgentAccess[];
    /** Server clock — elapsed timers are computed against it, not the local clock. */
    now: string;
}

export type ReplyKind = 'answer' | 'approve' | 'reject' | 'message' | 'resume';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
    if (!BASE_URL || !aiServiceToken()) throw new Error('AI Service не настроен (VITE_AI_SERVICE_URL / TOKEN)');
    const res = await fetch(`${BASE_URL}${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aiServiceToken()}`, ...(init?.headers ?? {}) },
    });
    if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `agent-runs ${res.status}`);
    }
    return (await res.json()) as T;
}

const post = <T>(path: string, body: unknown = {}) =>
    request<T>(path, { method: 'POST', body: JSON.stringify(body) });

export function listAgentRuns(signal?: AbortSignal): Promise<AgentRunList> {
    return request<AgentRunList>('/v1/agent-runs', { signal });
}

export function getAgentRun(
    id: string,
    since = 0,
    signal?: AbortSignal,
): Promise<{ run: AgentRun; events: AgentRunEvent[]; now: string }> {
    return request(`/v1/agent-runs/${encodeURIComponent(id)}?since=${since}`, { signal });
}

/** Queue an agent for every inbox task that doesn't have an active run. */
export function startInboxRuns(): Promise<{ enqueued: number; items: AgentRun[] }> {
    return post('/v1/agent-runs', { inbox: true });
}

export function startTaskRun(taskId: string): Promise<{ enqueued: number; items: AgentRun[] }> {
    return post('/v1/agent-runs', { taskId });
}

/** A screenshot sent along with a reply: base64 without the data-URL prefix. */
export interface ReplyImage {
    name: string;
    mime: string;
    data: string;
}

export function replyToRun(id: string, kind: ReplyKind, text = '', images: ReplyImage[] = []): Promise<{ run: AgentRun }> {
    return post(`/v1/agent-runs/${encodeURIComponent(id)}/reply`, {
        kind,
        text,
        ...(images.length ? { images: images.map(({ name, mime, data }) => ({ name, mime, data })) } : {}),
    });
}

/** Finish a sign-in made on another device: the address the browser ended on after signing in. */
export function sendSignInUrl(id: string, url: string): Promise<{ run: AgentRun; accepted: boolean }> {
    return post(`/v1/agent-runs/${encodeURIComponent(id)}/sign-in`, { url });
}

/** Remove a run from the list in any state; a running agent is stopped. The task is not touched. */
export function dismissRun(id: string): Promise<{ run: AgentRun }> {
    return post(`/v1/agent-runs/${encodeURIComponent(id)}/dismiss`);
}

export function stopRun(id: string): Promise<{ run: AgentRun }> {
    return post(`/v1/agent-runs/${encodeURIComponent(id)}/stop`);
}

/** Accept the result (applies the proposed task changes) or just dismiss the run. */
export function acceptRun(
    id: string,
    apply = true,
    lessons?: number[],
): Promise<{ run: AgentRun; applied: boolean; remembered?: number }> {
    return post(`/v1/agent-runs/${encodeURIComponent(id)}/accept`, { apply, ...(lessons ? { lessons } : {}) });
}

export function listKnowledge(): Promise<{ items: KnowledgeItem[]; available: boolean }> {
    return request('/v1/agent-knowledge');
}

export function addKnowledge(statement: string, entity = ''): Promise<{ item: KnowledgeItem }> {
    return post('/v1/agent-knowledge', { statement, entity });
}

export function removeKnowledge(id: number): Promise<{ ok: boolean }> {
    return request(`/v1/agent-knowledge/${id}`, { method: 'DELETE' });
}

/** Grant or deny an access a task agent asked for. Granting starts a provisioning run. */
export function decideAccess(
    id: string,
    decision: 'grant' | 'deny',
    scope?: AccessScope,
): Promise<{ run: AgentRun; provision?: AgentRun }> {
    return post(`/v1/agent-runs/${encodeURIComponent(id)}/access`, { decision, scope });
}

/** Hand a key to the provisioning run that asked for it. It is not stored in the run's log. */
export function sendSecret(id: string, value: string): Promise<{ run: AgentRun }> {
    return post(`/v1/agent-runs/${encodeURIComponent(id)}/secret`, { value });
}

/** Ask for a new access directly: starts a provisioning run. */
export function startProvision(service: string, scope: AccessScope): Promise<{ enqueued: number; items: AgentRun[] }> {
    return post('/v1/agent-runs', { provision: { service, scope } });
}

export function revokeAccess(name: string): Promise<{ access: AgentAccess }> {
    return post(`/v1/agent-accesses/${encodeURIComponent(name)}/revoke`);
}

/** A morning review of one of the user's own Claude Code conversations. */
export interface SessionReview {
    sessionId: string;
    title: string;
    cwd: string | null;
    lastActiveAt: string | null;
    state: 'open' | 'done';
    summary: string;
    openItems: string[];
    nextStep: string;
    taskId: string | null;
    taskTitle: string | null;
    linked: 'auto' | 'created' | null;
    dismissedAt: string | null;
    reviewedAt: string;
}

export function listSessionReviews(all = false): Promise<{ items: SessionReview[] }> {
    return request(`/v1/session-reviews${all ? '?all=1' : ''}`);
}

export function dismissSessionReview(sessionId: string): Promise<{ review: SessionReview }> {
    return post(`/v1/session-reviews/${encodeURIComponent(sessionId)}/dismiss`);
}

/** Something the steward found broken, or waiting for the user. */
export interface StewardIssue {
    key: string;
    title: string;
    detail: string;
    needsUser: boolean;
    since: string;
}

export interface StewardAction {
    at: string;
    kind: 'start' | 'resume' | 'skip' | 'note';
    title: string;
    text: string;
    taskId?: string;
    runId?: string;
}

/** The latest pass of the steward (apps/agent-runner/src/steward.ts). */
export interface StewardReport {
    at: string;
    nextAt: string;
    model: { name: string | null; fallback: boolean; called: boolean };
    quota: { weekPct: number | null; modelPct: number | null; todayPct: number | null; dailyLimitPct: number | null };
    issues: StewardIssue[];
    today: {
        started: Array<{ taskId: string; title: string; why: string; at: string }>;
        resumed: Array<{ runId: string; title: string; count: number; at: string }>;
        skipped: number;
    };
    lastActions: StewardAction[];
    note: string;
}

export function getStewardReport(): Promise<{ report: StewardReport | null }> {
    return request('/v1/steward/report');
}

export function taskFromSessionReview(sessionId: string): Promise<{ review: SessionReview; taskId: string }> {
    return post(`/v1/session-reviews/${encodeURIComponent(sessionId)}/task`);
}
