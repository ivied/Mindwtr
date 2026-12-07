import { describe, expect, it } from 'vitest';
import type { AgentRun, RunReview } from '../../lib/agent-runs-client';
import { REVIEW_STUCK_MS, decisionQueue, inReview, laneOfRun, needsYou, taskRunMarks } from './model';
import { checkingFor, qaCounts, qaSummary } from './QaRow';
import { returnedTimes, reviewLine, reviewerName } from './RunReview';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const review = (over: Partial<RunReview> = {}): RunReview => ({
    status: 'pending',
    rounds: 0,
    model: 'cx/gpt-6.2-astra',
    at: null,
    startedAt: ago(30_000),
    critical: [],
    notes: [],
    ...over,
});

const run = (over: Partial<AgentRun> = {}): AgentRun => ({
    id: 'r1',
    kind: 'task',
    parentRunId: null,
    taskId: 't1',
    taskTitle: 'Подготовить отчёт для Acme Dev',
    taskDescription: '',
    state: 'done',
    sessionId: 's1',
    cwd: null,
    pending: null,
    result: { summary: 'Готово', evidence: [], changes: {} },
    costUsd: 0,
    durationMs: 0,
    turnStartedAt: null,
    stepCount: 3,
    claimedBy: null,
    heartbeatAt: null,
    error: null,
    createdAt: ago(600_000),
    updatedAt: ago(30_000),
    ...over,
});

describe('a run under review', () => {
    it('is not waiting for the user until the review ends', () => {
        const checked = run({ review: review() });
        expect(inReview(checked, NOW)).toBe(true);
        expect(laneOfRun(checked, NOW)).toBe('running');
        expect(needsYou([checked], NOW)).toEqual([]);
        expect(decisionQueue([checked], [], NOW)).toEqual([]);
    });

    it('counts as working on its task card', () => {
        // Task cards read the local clock.
        const marks = taskRunMarks([run({ review: review({ startedAt: new Date().toISOString() }) })]);
        expect(marks.get('t1')?.lane).toBe('running');
    });

    it('reaches the user once the review ended, whatever it said', () => {
        for (const status of ['accepted', 'flagged', 'failed'] as const) {
            const done = run({ review: review({ status, at: ago(1000) }) });
            expect(laneOfRun(done, NOW)).toBe('you');
        }
        expect(laneOfRun(run({ review: null }), NOW)).toBe('you');
    });

    it('a review stuck for more than 3 minutes no longer holds the run back', () => {
        const stuck = run({ review: review({ startedAt: ago(REVIEW_STUCK_MS + 1000) }) });
        expect(inReview(stuck, NOW)).toBe(false);
        expect(needsYou([stuck], NOW)).toHaveLength(1);
        expect(inReview(run({ review: review({ startedAt: null }) }), NOW)).toBe(false);
    });

    it('only a done run can be under review', () => {
        expect(inReview(run({ state: 'queued', review: review() }), NOW)).toBe(false);
    });
});

describe('the QA row', () => {
    it('lists the runs being checked and takes today\'s counts from the server', () => {
        const a = run({ id: 'a', review: review({ startedAt: ago(40_000) }) });
        const b = run({ id: 'b', review: review({ startedAt: ago(90_000) }) });
        const s = qaSummary([a, b, run({ id: 'c' })], { accepted: 4, returned: 1 }, NOW);
        expect(s.checking.map((r) => r.id)).toEqual(['b', 'a']);
        expect(qaCounts(s)).toBe('принято 4 · возвращено 1');
        expect(s.show).toBe(true);
        expect(checkingFor(b, NOW)).toBe('1:30');
    });

    it('counts today\'s reviews from the runs when the server does not', () => {
        const s = qaSummary(
            [
                run({ id: 'a', review: review({ status: 'accepted', rounds: 1, at: ago(60_000) }) }),
                run({ id: 'b', review: review({ status: 'returned', rounds: 2, at: ago(60_000) }) }),
                run({ id: 'c', review: review({ status: 'accepted', at: ago(3 * 24 * 3600_000) }) }),
            ],
            undefined,
            NOW,
        );
        expect(s).toMatchObject({ accepted: 1, returned: 3, checking: [] });
    });

    it('is not there when no run was ever reviewed', () => {
        expect(qaSummary([run()], undefined, NOW).show).toBe(false);
        expect(qaSummary([run()], { accepted: 0, returned: 0 }, NOW).show).toBe(false);
        expect(qaSummary([run()], { accepted: 1, returned: 0 }, NOW).show).toBe(true);
    });
});

describe('the review line on the card', () => {
    it('says nothing when there was no review', () => {
        expect(reviewLine(run({ review: null }), NOW)).toBeNull();
        expect(reviewLine(run(), NOW)).toBeNull();
    });

    it('accepted without notes is one calm line', () => {
        expect(reviewLine(run({ review: review({ status: 'accepted', at: ago(1) }) }), NOW)).toMatchObject({
            tone: 'ok',
            text: 'Проверено (gpt-6.2-astra): критичных замечаний нет',
            notes: [],
        });
    });

    it('accepted with notes counts them and keeps them folded', () => {
        const line = reviewLine(run({ review: review({ status: 'accepted', notes: ['Не заменяет вашей практики', 'Цифры за неделю'] }) }), NOW)!;
        expect(line.text).toBe('Проверено (gpt-6.2-astra): замечаний 2');
        expect(line.critical).toEqual([]);
        expect(line.notes).toHaveLength(2);
    });

    it('flagged shows the critical items plainly', () => {
        const line = reviewLine(run({ review: review({ status: 'flagged', rounds: 2, critical: ['Нет даты релиза'] }) }), NOW)!;
        expect(line.tone).toBe('alert');
        expect(line.text).toContain('дважды возвращал работу, это осталось');
        expect(line.critical).toEqual(['Нет даты релиза']);
    });

    it('a failed review is a muted line', () => {
        expect(reviewLine(run({ review: review({ status: 'failed', error: 'router 503' }) }), NOW)).toMatchObject({
            tone: 'muted',
            text: 'Проверка не удалась',
        });
    });

    it('pending says it is being checked, and stops saying so when stuck', () => {
        expect(reviewLine(run({ review: review() }), NOW)!.text).toBe('Проверяется (gpt-6.2-astra)…');
        expect(reviewLine(run({ review: review({ startedAt: ago(REVIEW_STUCK_MS * 2) }) }), NOW)!.text).toBe('Проверка не закончилась');
    });

    it('names the model and the rounds in words', () => {
        expect(reviewerName('cx/gpt-6.2-astra')).toBe('gpt-6.2-astra');
        expect(reviewerName(null)).toBe('другая модель');
        expect(returnedTimes(1)).toBe('уже возвращал');
        expect(returnedTimes(2)).toBe('дважды возвращал');
        expect(returnedTimes(3)).toBe('3 раза возвращал');
    });
});
