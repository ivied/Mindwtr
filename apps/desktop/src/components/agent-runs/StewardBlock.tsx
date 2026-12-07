/**
 * "Дежурный": what the background steward did on its latest pass. It restarts
 * runs that stopped for a mechanical reason, starts agents on tasks they can
 * finish alone, and notices what is broken (apps/agent-runner/src/steward.ts).
 *
 * One quiet line by default — when it last walked, what it started and
 * resumed today, and a mark when something needs the user. Opening it shows
 * the issues and today's starts with the reason for each. No report, no block.
 */
import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, ShieldCheck } from 'lucide-react';
import { getStewardReport, type StewardIssue, type StewardReport } from '../../lib/agent-runs-client';

const POLL_MS = 2 * 60_000;
/** A pass this late past its planned time means the steward is not walking. */
const LATE_MS = 30 * 60_000;

const time = (iso: string): string => new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

/** "в 14:30" today, "6 дек., 14:30" on another day. */
export function whenText(iso: string, now: Date): string {
    const d = new Date(iso);
    return d.toDateString() === now.toDateString()
        ? `в ${time(iso)}`
        : d.toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export interface StewardSummary {
    line: string;
    /** Issues the user has to act on. */
    attention: number;
    late: boolean;
}

export function stewardSummary(report: StewardReport, now: Date): StewardSummary {
    const parts = [`обход ${whenText(report.at, now)}`];
    if (report.today.started.length) parts.push(`запущено ${report.today.started.length}`);
    if (report.today.resumed.length) parts.push(`продолжено ${report.today.resumed.length}`);
    return {
        line: parts.join(' · '),
        attention: report.issues.filter((i) => i.needsUser).length,
        late: now.getTime() - Date.parse(report.nextAt) > LATE_MS,
    };
}

/** What needs the user first, then the rest; the oldest first within each. */
export const sortIssues = (issues: StewardIssue[]): StewardIssue[] =>
    [...issues].sort((a, b) => Number(b.needsUser) - Number(a.needsUser) || a.since.localeCompare(b.since));

export function StewardBlock() {
    const [report, setReport] = useState<StewardReport | null>(null);
    const [open, setOpen] = useState(false);

    const load = useCallback(async () => {
        try {
            setReport((await getStewardReport()).report);
        } catch {
            // An older server or a network blip: keep what is shown, or show nothing.
        }
    }, []);
    useEffect(() => {
        void load();
        const timer = setInterval(() => void load(), POLL_MS);
        return () => clearInterval(timer);
    }, [load]);

    if (!report) return null;
    const now = new Date();
    const summary = stewardSummary(report, now);
    const issues = sortIssues(report.issues);

    return (
        <div className="border-t border-border">
            <button
                type="button"
                onClick={() => setOpen(!open)}
                aria-expanded={open}
                className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
            >
                {open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                <ShieldCheck className="h-3.5 w-3.5" />
                <span className="min-w-0 truncate">Дежурный · {summary.line}</span>
                {summary.late ? <span className="shrink-0 text-amber-700 dark:text-amber-300">· давно не обходил</span> : null}
                {summary.attention > 0 ? (
                    <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-amber-700 dark:text-amber-300">
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
                        ждёт вас: {summary.attention}
                    </span>
                ) : null}
            </button>
            {open ? (
                <div className="flex flex-col gap-3 border-t border-border px-3 py-3 text-sm">
                    {issues.length > 0 ? (
                        <ul className="flex flex-col gap-2">
                            {issues.map((issue) => (
                                <li key={issue.key} className="flex flex-col gap-0.5">
                                    <div className="flex flex-wrap items-baseline gap-x-2">
                                        <span className="min-w-0 break-words font-medium">{issue.title}</span>
                                        <span className="text-xs text-muted-foreground">с {whenText(issue.since, now).replace(/^в /, '')}</span>
                                        {issue.needsUser ? (
                                            <span className="text-xs text-amber-700 dark:text-amber-300">нужно ваше решение</span>
                                        ) : null}
                                    </div>
                                    {issue.detail ? <p className="break-words text-muted-foreground">{issue.detail}</p> : null}
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="text-muted-foreground">Всё работает.</p>
                    )}
                    {report.today.started.length > 0 ? (
                        <div className="flex flex-col gap-1">
                            <span className="text-xs font-medium text-muted-foreground">Запустил сегодня</span>
                            <ul className="flex flex-col gap-1">
                                {report.today.started.map((s) => (
                                    <li key={s.taskId} className="break-words">
                                        <span className="font-medium">{s.title}</span>
                                        <span className="text-muted-foreground"> — {s.why}</span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    ) : null}
                    {report.today.resumed.length > 0 ? (
                        <p className="break-words text-muted-foreground">
                            Продолжил после сбоя: {report.today.resumed.map((r) => (r.count > 1 ? `${r.title} (×${r.count})` : r.title)).join(', ')}
                        </p>
                    ) : null}
                    <p className="text-xs text-muted-foreground">
                        {[
                            report.note,
                            report.today.skipped ? `Не подошло задач: ${report.today.skipped}` : '',
                            `Следующий обход ${whenText(report.nextAt, now)}`,
                        ]
                            .filter(Boolean)
                            .join(' · ')}
                    </p>
                </div>
            ) : null}
        </div>
    );
}
