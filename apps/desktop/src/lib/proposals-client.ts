/**
 * Client for the AI Service Proposals REST API.
 *
 * Configured via VITE_AI_SERVICE_URL + VITE_AI_SERVICE_TOKEN at build time.
 * When unset, isProposalsAvailable() returns false and views should hide.
 */

import { aiServiceToken } from './web-session';

export type ProposalType = 'create' | 'modify' | 'delete' | 'merge' | 'split' | 'move';

export type ProposalStatus =
    | 'pending'
    | 'approved'
    | 'rejected'
    | 'superseded'
    | 'stale'
    | 'expired';

export interface ProposalSummary {
    id: string;
    type: ProposalType;
    targetTaskIds: string[];
    sourceCaptureId: string | null;
    sourceAgent: string;
    status: ProposalStatus;
    currentVersion: number;
    currentPayload: unknown;
    createdAt: string;
    resolvedAt: string | null;
    /** True when the latest agent message is the 🟡 "looks already done" nudge. */
    doneFlagged?: boolean;
}

export interface ProposalVersion {
    proposalId: string;
    version: number;
    payload: unknown;
    author: 'agent' | 'user';
    summary: string | null;
    createdAt: string;
}

export interface ProposalMessage {
    id: string;
    proposalId: string;
    role: 'user' | 'agent';
    text: string;
    refVersion: number | null;
    createdAt: string;
}

export interface ProposalAuditEntry {
    id: string;
    proposalId: string;
    event: string;
    eventMeta: Record<string, unknown> | null;
    actor: string;
    ts: string;
}

export interface ProposalDetail extends ProposalSummary {
    versions: ProposalVersion[];
    messages: ProposalMessage[];
    audit: ProposalAuditEntry[];
}

export interface ApproveResult {
    ok: boolean;
    appliedTaskIds?: string[];
    /** Set when the apply created a Mindwtr Project (currently: split proposals). */
    projectId?: string;
    projectTitle?: string;
    reason?: string;
    details?: string;
    proposal: ProposalSummary | ProposalDetail | null;
}

export interface CommentResult {
    ok: boolean;
    outcome: { kind: 'revise' | 'clarify' | 'withdraw' } | null;
    error?: string;
    proposal: ProposalDetail | null;
}

const BASE_URL = String(import.meta.env.VITE_AI_SERVICE_URL ?? '').replace(/\/$/, '');

export function isProposalsAvailable(): boolean {
    return Boolean(BASE_URL && aiServiceToken());
}

function authHeaders(): HeadersInit {
    return {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aiServiceToken()}`,
    };
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
    if (!BASE_URL || !aiServiceToken()) {
        throw new Error('AI Service is not configured (VITE_AI_SERVICE_URL/TOKEN missing)');
    }
    const res = await fetch(`${BASE_URL}${path}`, {
        ...init,
        headers: { ...authHeaders(), ...(init?.headers ?? {}) },
    });
    const text = await res.text();
    let data: unknown;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        data = text;
    }
    if (!res.ok) {
        const message =
            (data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
                ? (data as { error: string }).error
                : null) ?? `HTTP ${res.status}`;
        const err = new Error(message);
        // Attach response payload for callers that want details (stale, etc.).
        (err as Error & { response?: unknown }).response = data;
        throw err;
    }
    return data as T;
}

export interface ListFilter {
    type?: ProposalType;
    sourceAgent?: string;
    targetTaskId?: string;
    limit?: number;
}

export async function listPendingProposals(filter: ListFilter = {}): Promise<ProposalSummary[]> {
    const qs = new URLSearchParams();
    if (filter.type) qs.set('type', filter.type);
    if (filter.sourceAgent) qs.set('sourceAgent', filter.sourceAgent);
    if (filter.targetTaskId) qs.set('targetTaskId', filter.targetTaskId);
    if (filter.limit !== undefined) qs.set('limit', String(filter.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const data = await apiFetch<{ items: ProposalSummary[] }>(`/v1/proposals${suffix}`);
    return data.items;
}

export async function getProposal(id: string): Promise<ProposalDetail> {
    return apiFetch<ProposalDetail>(`/v1/proposals/${id}`);
}

export async function approveProposal(
    id: string,
    options: {
        includeFields?: string[];
        /**
         * Create-proposal overrides applied as a user version before apply:
         * status 'done' = "did it just now" (cloud stamps completedAt),
         * title = edit-then-approve.
         */
        overrides?: { status?: 'inbox' | 'next' | 'waiting' | 'someday' | 'reference' | 'done'; title?: string };
    } = {}
): Promise<ApproveResult> {
    const payload: Record<string, unknown> = {};
    if (options.includeFields && options.includeFields.length > 0) {
        payload.includeFields = options.includeFields;
    }
    if (options.overrides) payload.overrides = options.overrides;
    return apiFetch<ApproveResult>(`/v1/proposals/${id}/approve`, {
        method: 'POST',
        body: Object.keys(payload).length > 0 ? JSON.stringify(payload) : undefined,
    });
}

/**
 * Resolve a pending proposal with a reject-class transition.
 *
 * `kind` distinguishes the user's intent for telemetry — all three end in
 * status='rejected' but the audit meta carries the nuance:
 *   - `rejected` (default) — AI was wrong / the proposal is unwanted.
 *   - `already-done` — AI was right but the user already did the action
 *     before approving. Counted as a true positive (signal was useful, just
 *     overlapped with manual work).
 *   - `not-applicable` — proposal was relevant when emitted but conditions
 *     changed (meeting cancelled, ticket closed elsewhere). Neither user
 *     fault nor agent fault.
 */
export async function rejectProposal(
    id: string,
    reason?: string,
    kind: 'rejected' | 'already-done' | 'not-applicable' = 'rejected',
    options: {
        /** "Не предлагай такое": also create a mute rule from this card. */
        mute?: boolean;
    } = {}
): Promise<{ ok: boolean; muteRule?: MuteRule }> {
    const body: Record<string, unknown> = { kind };
    if (reason) body.reason = reason;
    if (options.mute) body.mute = true;
    return apiFetch<{ ok: boolean; muteRule?: MuteRule }>(`/v1/proposals/${id}/reject`, {
        method: 'POST',
        body: JSON.stringify(body),
    });
}

export interface MuteRule {
    id: string;
    sourceChannel: string | null;
    keywords: string[];
    sampleTitle: string;
    createdAt: string;
}

export async function listMuteRules(): Promise<MuteRule[]> {
    const data = await apiFetch<{ items: MuteRule[] }>(`/v1/proposals/mute-rules`);
    return data.items;
}

export async function deleteMuteRule(id: string): Promise<{ ok: boolean }> {
    return apiFetch<{ ok: boolean }>(`/v1/proposals/mute-rules/${id}`, { method: 'DELETE' });
}

export interface DoneCheckVerdict {
    id: string;
    title: string;
    createdAt: string;
    verdict: 'done' | 'not_done' | 'unclear' | 'no-evidence';
    confidence: number;
    evidence: string;
    reasoning: string;
}

/**
 * Per-card "did I already do this?" check. Synchronous (one LLM call,
 * 5–15s). `hint` is a user nudge about where/how to look ("оплатил через
 * сайт час назад"). Read-only — resolving stays a user decision.
 */
export async function checkProposalDone(id: string, hint?: string): Promise<DoneCheckVerdict> {
    const data = await apiFetch<{ ok: boolean; verdict: DoneCheckVerdict }>(
        `/v1/proposals/${id}/check-done`,
        {
            method: 'POST',
            body: hint ? JSON.stringify({ hint }) : undefined,
        }
    );
    return data.verdict;
}

export interface DoneAuditStatus {
    running: boolean;
    startedAt: string | null;
    finishedAt: string | null;
    processed: number;
    total: number;
    flagged: number;
    done: number;
    notDone: number;
    unclear: number;
    noEvidence: number;
    error: string | null;
}

/**
 * Kick off the server-side "which pending suggestions look already done"
 * sweep. Returns 202 with started=true, or started=false when a sweep is
 * already running. Cards judged done get the 🟡 nudge → `doneFlagged` on the
 * next list poll.
 */
export async function startDoneAudit(): Promise<{ ok: boolean; started: boolean; total: number }> {
    return apiFetch<{ ok: boolean; started: boolean; total: number }>(`/v1/proposals/audit-done`, {
        method: 'POST',
    });
}

export async function getDoneAuditStatus(): Promise<DoneAuditStatus> {
    return apiFetch<DoneAuditStatus>(`/v1/proposals/audit-done`);
}

export interface KnownPerson {
    slug: string;
    name: string;
    aliases: string[];
    mentionCount: number;
}

/**
 * Search the capture-wiki persons registry. Empty q returns the most-mentioned
 * persons first (ai-service sorts on read). Used by AssignedToPicker for
 * autocomplete on the Mindwtr task "Assigned to" field.
 */
export async function listPersons(q?: string, limit = 30): Promise<KnownPerson[]> {
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    qs.set('limit', String(limit));
    const data = await apiFetch<{ items: KnownPerson[] }>(`/v1/persons?${qs.toString()}`);
    return data.items;
}

export interface RegistryThread {
    sessionId: string;
    alias: string;
    repo: string;
    repoLabel: string;
    lastTouched: string;
    summary: string;
}

/**
 * Live Claude Code threads on the Mac, for the routing-target picker. Served by
 * ai-service from a scan of ~/.claude/projects — the single source of truth, so
 * the desktop no longer carries a static copy.
 */
export async function listThreads(q?: string, limit = 120): Promise<RegistryThread[]> {
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    qs.set('limit', String(limit));
    const data = await apiFetch<{ items: RegistryThread[] }>(`/v1/threads?${qs.toString()}`);
    return data.items;
}

export async function commentOnProposal(id: string, text: string): Promise<CommentResult> {
    return apiFetch<CommentResult>(`/v1/proposals/${id}/comments`, {
        method: 'POST',
        body: JSON.stringify({ text }),
    });
}
