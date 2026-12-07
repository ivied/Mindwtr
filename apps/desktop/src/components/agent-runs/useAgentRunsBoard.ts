/**
 * State of the Agents view: which run is on the card, its work log, and the
 * actions the user can take on it. The list itself comes from the shared feed.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    acceptRun,
    decideAccess,
    dismissRun,
    getAgentRun,
    replyToRun,
    sendSecret,
    sendSignInUrl,
    stopRun,
    type AccessScope,
    type AgentRun,
    type AgentRunEvent,
    type ReplyImage,
    type ReplyKind,
} from '../../lib/agent-runs-client';
import { refreshAgentRuns, useAgentRunsFeed } from '../../lib/agent-runs-feed';
import { SyncService } from '../../lib/sync-service';
import { buildSteps, decisionQueue, resumeCommand, runnerOnline, stopKey } from './model';
import { clearWantedRun, peekWantedRun } from './task-agent';

const POLL_LOG_MS = 1_500;

export function useAgentRunsBoard() {
    const feed = useAgentRunsFeed();
    const list = feed.list;
    const runs = useMemo(() => list?.items ?? [], [list]);

    // A task card that sent the user here names the run to open.
    const [picked, setPicked] = useState<string | null>(peekWantedRun);
    useEffect(clearWantedRun, []);
    /** Stops the user put off with "later", oldest first. */
    const [later, setLater] = useState<string[]>([]);
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [copied, setCopied] = useState<string | null>(null);
    const [knowledgeTick, setKnowledgeTick] = useState(0);
    const [, setClock] = useState(0);

    // Tick once a second so the timers of working runs advance between polls.
    useEffect(() => {
        if (!runs.some((r) => r.state === 'running')) return;
        const t = setInterval(() => setClock((n) => n + 1), 1000);
        return () => clearInterval(t);
    }, [runs]);

    // Against the server clock: a run under review is held back for a few minutes of server time.
    const skewMs = feed.skewMs;
    const waiting = useMemo(() => decisionQueue(runs, later, Date.now() + skewMs), [runs, later, skewMs]);
    const focus: AgentRun | null = (picked ? runs.find((r) => r.id === picked) : null) ?? waiting[0] ?? null;
    const focusId = focus?.id ?? null;
    const focusState = focus?.state ?? null;
    const focusUpdatedAt = focus?.updatedAt ?? null;

    // Work log of the run on the card, fetched incrementally by sequence number.
    const [events, setEvents] = useState<AgentRunEvent[]>([]);
    const logFor = useRef<{ id: string | null; lastSeq: number }>({ id: null, lastSeq: 0 });
    useEffect(() => {
        if (!focusId) {
            logFor.current = { id: null, lastSeq: 0 };
            setEvents([]);
            return;
        }
        if (logFor.current.id !== focusId) {
            logFor.current = { id: focusId, lastSeq: 0 };
            setEvents([]);
        }
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const pull = async () => {
            if (stopped) return;
            try {
                const { events: fresh } = await getAgentRun(focusId, logFor.current.lastSeq);
                if (stopped || logFor.current.id !== focusId) return;
                if (fresh.length > 0) {
                    logFor.current.lastSeq = fresh[fresh.length - 1]!.seq;
                    setEvents((prev) => {
                        const last = prev.length > 0 ? prev[prev.length - 1]!.seq : 0;
                        return [...prev, ...fresh.filter((e) => e.seq > last)];
                    });
                }
            } catch {
                /* the list poll surfaces connectivity errors */
            }
            if (focusState === 'running' && !stopped) timer = setTimeout(pull, POLL_LOG_MS);
        };
        void pull();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
        // focusUpdatedAt: re-pull once whenever the run changes while not running.
    }, [focusId, focusState, focusUpdatedAt]);

    const steps = useMemo(() => buildSteps(events), [events]);

    const act = useCallback(async (fn: () => Promise<unknown>) => {
        setBusy(true);
        try {
            await fn();
            setActionError(null);
        } catch (err) {
            setActionError((err as Error).message);
        } finally {
            setBusy(false);
            void refreshAgentRuns();
        }
    }, []);

    /** After a decision the card moves on to the next one in the queue. */
    const moveOn = () => setPicked(null);

    const onReply = (kind: ReplyKind, text = '', images: ReplyImage[] = []) =>
        focus &&
        void act(async () => {
            // A note to a working agent is not a decision: the card stays on that run.
            const answered = focus.state !== 'running' && focus.state !== 'queued';
            await replyToRun(focus.id, kind, text, images);
            if (answered) moveOn();
        });
    const onStop = () => focus && void act(() => stopRun(focus.id));
    const onAccess = (decision: 'grant' | 'deny', scope?: AccessScope) =>
        focus &&
        void act(async () => {
            await decideAccess(focus.id, decision, scope);
            moveOn();
        });
    const onSecret = (value: string) =>
        focus &&
        void act(async () => {
            await sendSecret(focus.id, value);
            moveOn();
        });
    const onSignInUrl = (url: string) => focus && void act(() => sendSignInUrl(focus.id, url));
    const onDismiss = () =>
        focus &&
        void act(async () => {
            await dismissRun(focus.id);
            moveOn();
        });
    const onAccept = (apply: boolean, lessons?: number[]) =>
        focus &&
        void act(async () => {
            const res = await acceptRun(focus.id, apply, lessons);
            if (res.remembered) setKnowledgeTick((n) => n + 1);
            moveOn();
            if (res.applied) {
                // The task changed in the cloud; pull it so the lists reflect it.
                try {
                    await SyncService.performSync();
                } catch (syncErr) {
                    console.warn('[agent-runs] post-accept sync failed:', (syncErr as Error).message);
                }
            }
        });

    /** Put the decision on the card off: it goes to the end of the queue. */
    const putOff = () => {
        if (!focus) return;
        const key = stopKey(focus);
        setLater((prev) => [...prev.filter((k) => k !== key), key]);
        setPicked(null);
    };

    const copyResume = async (run: AgentRun) => {
        const cmd = resumeCommand(run);
        if (!cmd) return;
        try {
            await navigator.clipboard.writeText(cmd);
            setCopied('Команда скопирована');
        } catch {
            setCopied(cmd);
        }
        setTimeout(() => setCopied(null), 4000);
    };

    const serverNow = Date.now() + feed.skewMs;

    return {
        list,
        runs,
        error: actionError ?? feed.error,
        serverNow,
        online: list ? runnerOnline(list.runnerSeenAt, serverNow) : true,
        waiting,
        focus,
        steps,
        busy,
        copied,
        knowledgeTick,
        pick: setPicked,
        putOff,
        act,
        copyResume,
        handlers: { onReply, onStop, onAccess, onSecret, onSignInUrl, onAccept },
        onDismiss,
    };
}
