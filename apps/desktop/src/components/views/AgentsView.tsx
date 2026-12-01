/**
 * Agents view — the dispatcher for agent runs on any task.
 *
 * Built around one decision at a time: the card shows the next run that
 * stopped for the user (question, confirmation, access, result); answering it
 * brings up the following one. Working agents stay visible as a strip above,
 * the rest of the queue and today's outcome sit beside the card, and the full
 * list with accesses and knowledge is one click away.
 */

import { useState } from 'react';
import { Bot, Check, ChevronDown, ChevronUp, Loader2, Terminal, X } from 'lucide-react';
import { AgentAccesses } from '../agent-runs/AgentAccesses';
import { AgentKnowledge } from '../agent-runs/AgentKnowledge';
import { AgentRunActions, AgentRunLog, StateChip } from '../agent-runs/AgentRunParts';
import { SessionTails } from '../agent-runs/SessionTails';
import {
    STATE_LABEL,
    elapsedMs,
    formatElapsed,
    laneOfRun,
    lastSaid,
    nowLine,
    usageLine,
} from '../agent-runs/model';
import { useAgentRunsBoard } from '../agent-runs/useAgentRunsBoard';
import { isAgentRunsAvailable } from '../../lib/agent-runs-client';
import { cn } from '../../lib/utils';

const UPCOMING_SHOWN = 3;
const QUEUE_DOTS_SHOWN = 8;

const label = 'text-[11px] font-semibold uppercase tracking-wider text-muted-foreground';

export function AgentsView() {
    const available = isAgentRunsAvailable();
    const board = useAgentRunsBoard();
    const [showLog, setShowLog] = useState(false);
    const [showAll, setShowAll] = useState(false);

    if (!available) {
        return (
            <p className="py-8 text-sm text-muted-foreground">
                Агенты недоступны: в этой сборке не настроен AI Service.
            </p>
        );
    }

    const { list, runs, waiting, focus, steps, busy, serverNow } = board;
    const working = runs.filter((r) => r.state === 'running');
    const queued = runs.filter((r) => laneOfRun(r) === 'queued');
    const position = focus ? waiting.findIndex((r) => r.id === focus.id) : -1;
    const upcoming = waiting.filter((r) => r.id !== focus?.id);
    const today = list?.today;
    const todayTotal = today ? today.done + today.returned : 0;
    const logOpen = showLog || focus?.state === 'running';
    const said = focus && focus.state !== 'done' ? lastSaid(steps) : '';

    return (
        <div className="flex flex-col gap-5 py-2">
            <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                <h2 className="flex items-center gap-2 text-2xl font-bold">
                    <Bot className="h-6 w-6 text-primary" aria-hidden="true" />
                    Агенты
                </h2>
                {list ? <span className="text-xs tabular-nums text-muted-foreground">{usageLine(list)}</span> : null}
                {list && !board.online ? (
                    <span className="rounded bg-red-500/10 px-1.5 py-0.5 text-[11px] font-medium text-red-700 dark:text-red-300">
                        раннер не на связи
                    </span>
                ) : null}
            </header>

            {board.error ? <div className="text-sm text-destructive">{board.error}</div> : null}

            <section aria-label="Работают в фоне" className="flex flex-wrap items-center gap-2">
                <span className={cn(label, 'mr-1')}>
                    {working.length === 0 && queued.length === 0
                        ? 'Сейчас никто не работает'
                        : waiting.length > 0
                          ? 'Пока вы отвечаете, работают'
                          : 'Работают'}
                </span>
                {working.map((r) => (
                    <button
                        key={r.id}
                        type="button"
                        onClick={() => board.pick(r.id)}
                        title={r.taskTitle}
                        className={cn(
                            'inline-flex min-h-[36px] max-w-full items-center gap-2.5 rounded-full border bg-card px-3.5 text-sm hover:bg-muted',
                            r.id === focus?.id ? 'border-foreground' : 'border-border',
                        )}
                    >
                        <span className="relative flex h-2.5 w-2.5 shrink-0">
                            <span className="absolute inset-0 animate-ping rounded-full bg-primary opacity-60 motion-reduce:hidden" />
                            <span className="relative h-2.5 w-2.5 rounded-full bg-primary" />
                        </span>
                        <span className="max-w-[16rem] truncate">{r.taskTitle}</span>
                        <span className="tabular-nums text-muted-foreground">{formatElapsed(elapsedMs(r, serverNow))}</span>
                    </button>
                ))}
                {queued.length > 0 ? (
                    <span className="ml-1 inline-flex items-center gap-2 text-sm text-muted-foreground">
                        <span className="flex gap-1" aria-hidden="true">
                            {queued.slice(0, QUEUE_DOTS_SHOWN).map((r) => (
                                <span key={r.id} className="h-2 w-2 rounded-full bg-muted-foreground/70" />
                            ))}
                        </span>
                        {working.length > 0 ? `ещё ${queued.length} в очереди` : `${queued.length} в очереди`}
                    </span>
                ) : null}
            </section>

            <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,1fr)]">
                <section
                    aria-label={focus ? 'Ждёт вашего решения' : 'Решений нет'}
                    className="flex min-w-0 flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-8"
                >
                    {focus ? (
                        <>
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                                {position >= 0 ? (
                                    <>
                                        <span className="flex gap-1.5" aria-hidden="true">
                                            {waiting.map((r, i) => (
                                                <span
                                                    key={r.id}
                                                    className={cn(
                                                        'h-1.5 w-8 rounded-full',
                                                        i === position ? 'bg-primary' : 'bg-muted-foreground/30',
                                                    )}
                                                />
                                            ))}
                                        </span>
                                        <span className="text-xs tabular-nums text-muted-foreground">
                                            Решение {position + 1} из {waiting.length}
                                        </span>
                                    </>
                                ) : null}
                                <span className="ml-auto">
                                    <StateChip state={focus.state} />
                                </span>
                            </div>

                            <div className="flex flex-col gap-1">
                                <span className="text-xs tabular-nums text-muted-foreground">
                                    {formatElapsed(elapsedMs(focus, serverNow))} работы · шагов: {focus.stepCount}
                                </span>
                                <h3 className="break-words text-base font-semibold text-muted-foreground">{focus.taskTitle}</h3>
                            </div>

                            {said ? (
                                <p className="line-clamp-6 whitespace-pre-wrap break-words text-sm text-muted-foreground">{said}</p>
                            ) : null}

                            <AgentRunActions
                                large
                                run={focus}
                                busy={busy}
                                hold={list?.hold ?? null}
                                {...board.handlers}
                            />

                            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-muted-foreground">
                                {position >= 0 && waiting.length > 1 ? (
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={board.putOff}
                                        className="min-h-[36px] underline underline-offset-2 hover:text-foreground disabled:opacity-50"
                                    >
                                        Отложить, вернусь позже
                                    </button>
                                ) : null}
                                <button
                                    type="button"
                                    onClick={() => setShowLog((v) => !v)}
                                    aria-expanded={logOpen}
                                    className="inline-flex min-h-[36px] items-center gap-1.5 hover:text-foreground"
                                >
                                    {logOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                                    Что агент делал · шагов: {steps.length}
                                </button>
                                {focus.sessionId ? (
                                    <button
                                        type="button"
                                        onClick={() => void board.copyResume(focus)}
                                        title="Скопировать команду, которая откроет эту сессию в терминале"
                                        className="inline-flex min-h-[36px] items-center gap-1.5 hover:text-foreground"
                                    >
                                        <Terminal className="h-4 w-4" />
                                        Открыть в терминале
                                    </button>
                                ) : null}
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={board.onDismiss}
                                    title={
                                        focus.state === 'running'
                                            ? 'Остановить агента и убрать запуск из списка. Сама задача не меняется.'
                                            : 'Убрать запуск из списка. Сама задача не меняется.'
                                    }
                                    className="inline-flex min-h-[36px] items-center gap-1.5 hover:text-foreground disabled:opacity-50"
                                >
                                    <X className="h-4 w-4" />
                                    Убрать
                                </button>
                            </div>
                            {board.copied ? (
                                <div className="select-all break-all font-mono text-[11px] text-muted-foreground">{board.copied}</div>
                            ) : null}
                            {logOpen ? (
                                <AgentRunLog steps={steps} running={focus.state === 'running'} className="max-h-96 rounded-lg" />
                            ) : null}
                        </>
                    ) : list === null ? (
                        <div className="flex items-center justify-center py-10 text-muted-foreground">
                            {board.error ? null : <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" />}
                        </div>
                    ) : (
                        <div className="flex flex-col items-start gap-4 py-6">
                            <span className="flex h-11 w-11 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                                <Check className="h-6 w-6" aria-hidden="true" />
                            </span>
                            <h3 className="text-2xl font-semibold">Агентам от вас ничего не нужно</h3>
                            <p className="text-base text-muted-foreground">
                                {working.length > 0 || queued.length > 0
                                    ? `В работе: ${working.length}, в очереди: ${queued.length}. Когда кто-то остановится с вопросом, он появится здесь.`
                                    : 'Сейчас никто не работает. Новые задачи из Inbox агенты разбирают сами; когда кто-то остановится с вопросом, он появится здесь.'}
                            </p>
                        </div>
                    )}
                </section>

                <aside className="flex min-w-0 flex-col gap-6">
                    <div className="flex flex-col gap-3">
                        <span className={label}>{upcoming.length > 0 ? 'Дальше' : 'Дальше пусто'}</span>
                        {upcoming.slice(0, UPCOMING_SHOWN).map((r) => (
                            <button
                                key={r.id}
                                type="button"
                                onClick={() => board.pick(r.id)}
                                className="flex min-w-0 flex-col items-start gap-1 rounded-xl border border-border bg-card px-4 py-3 text-left hover:bg-muted"
                            >
                                <StateChip state={r.state} />
                                <span className="line-clamp-2 break-words text-sm font-semibold">{r.taskTitle}</span>
                                <span className="line-clamp-2 break-words text-xs text-muted-foreground">
                                    {nowLine(r, [], list?.hold ?? null)}
                                </span>
                            </button>
                        ))}
                        {upcoming.length > UPCOMING_SHOWN ? (
                            <span className="text-xs text-muted-foreground">и ещё {upcoming.length - UPCOMING_SHOWN}</span>
                        ) : null}
                    </div>

                    {today && todayTotal > 0 ? (
                        <div className="flex flex-col gap-2.5">
                            <span className={label}>Сегодня разобрано</span>
                            <div
                                role="img"
                                aria-label={`Закрыто: ${today.done}, вернули вам: ${today.returned}`}
                                className="flex h-2.5 gap-0.5 overflow-hidden rounded-full"
                            >
                                {today.done > 0 ? <span className="bg-emerald-500" style={{ flexGrow: today.done }} /> : null}
                                {today.returned > 0 ? (
                                    <span className="bg-muted-foreground/60" style={{ flexGrow: today.returned }} />
                                ) : null}
                            </div>
                            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                                <span className="inline-flex items-center gap-1.5">
                                    <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
                                    закрыто: {today.done}
                                </span>
                                <span className="inline-flex items-center gap-1.5">
                                    <span className="h-2 w-2 rounded-full bg-muted-foreground/60" aria-hidden="true" />
                                    вернули вам: {today.returned}
                                </span>
                            </div>
                        </div>
                    ) : null}
                </aside>
            </div>

            <section className="overflow-hidden rounded-lg border border-border bg-card">
                <button
                    type="button"
                    onClick={() => setShowAll((v) => !v)}
                    aria-expanded={showAll}
                    className="flex w-full items-center gap-1.5 px-3 py-2.5 text-left text-sm font-medium text-muted-foreground hover:text-foreground"
                >
                    {showAll ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                    Все запуски · {runs.length}
                </button>
                {showAll && runs.length > 0 ? (
                    <ul className="divide-y divide-border border-t border-border">
                        {runs.map((r) => (
                            <li key={r.id}>
                                <button
                                    type="button"
                                    onClick={() => board.pick(r.id)}
                                    aria-label={`${r.taskTitle}: ${STATE_LABEL[r.state]}`}
                                    className={cn(
                                        'grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 px-3 py-2 text-left hover:bg-muted/60',
                                        r.id === focus?.id && 'bg-muted',
                                    )}
                                >
                                    <span className="min-w-0 truncate text-sm font-medium">{r.taskTitle}</span>
                                    <StateChip state={r.state} />
                                    <span className="col-span-2 min-w-0 truncate text-xs text-muted-foreground">
                                        {r.state === 'running' && r.id !== focus?.id
                                            ? `Работает · шагов: ${r.stepCount}`
                                            : nowLine(r, r.id === focus?.id ? steps : [], list?.hold ?? null)}
                                    </span>
                                </button>
                            </li>
                        ))}
                    </ul>
                ) : null}
                <SessionTails />
                <AgentKnowledge refresh={board.knowledgeTick} />
                <AgentAccesses accesses={list?.accesses ?? []} busy={busy} act={board.act} onStarted={board.pick} />
            </section>
        </div>
    );
}
