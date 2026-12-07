import { describe, expect, it } from 'vitest';
import type { StewardReport } from '../../lib/agent-runs-client';
import { sortIssues, stewardSummary } from './StewardBlock';

const NOW = new Date(2026, 11, 6, 15, 0, 0);
const at = (h: number, m = 0) => new Date(2026, 11, 6, h, m, 0).toISOString();

const report = (over: Partial<StewardReport> = {}): StewardReport => ({
    at: at(14, 30),
    nextAt: at(15, 0),
    model: { name: 'opus', fallback: false, called: true },
    quota: { weekPct: 40, modelPct: null, todayPct: 2, dailyLimitPct: 10 },
    issues: [],
    today: { started: [], resumed: [], skipped: 0 },
    lastActions: [],
    note: '',
    ...over,
});

describe('steward summary', () => {
    it('is one quiet line when nothing happened', () => {
        const s = stewardSummary(report(), NOW);
        expect(s.line).toMatch(/^обход в 14:30$/);
        expect(s).toMatchObject({ attention: 0, late: false });
    });

    it('counts starts, resumes and what needs the user', () => {
        const s = stewardSummary(
            report({
                today: {
                    started: [{ taskId: 't1', title: 'Ответить Anna Example', why: 'почта', at: at(14, 30) }],
                    resumed: [
                        { runId: 'r1', title: 'A', count: 2, at: at(13) },
                        { runId: 'r2', title: 'B', count: 1, at: at(14) },
                    ],
                    skipped: 3,
                },
                issues: [
                    { key: 'health:slack', title: 'x', detail: '', needsUser: true, since: at(9) },
                    { key: 'hold', title: 'y', detail: '', needsUser: false, since: at(9) },
                ],
            }),
            NOW,
        );
        expect(s.line).toBe('обход в 14:30 · запущено 1 · продолжено 2');
        expect(s.attention).toBe(1);
    });

    it('notices a steward that stopped walking', () => {
        expect(stewardSummary(report({ nextAt: at(14, 0) }), NOW).late).toBe(true);
    });

    it('puts what needs the user first, oldest first', () => {
        const keys = sortIssues([
            { key: 'a', title: '', detail: '', needsUser: false, since: at(8) },
            { key: 'b', title: '', detail: '', needsUser: true, since: at(12) },
            { key: 'c', title: '', detail: '', needsUser: true, since: at(9) },
        ]).map((i) => i.key);
        expect(keys).toEqual(['c', 'b', 'a']);
    });
});
