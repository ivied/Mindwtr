import { describe, expect, it } from 'vitest';
import type { Project, Task } from '@mindwtr/core';
import type { AgentRun } from '../../lib/agent-runs-client';
import { listLabel, originLabel, provenanceOf } from './RunProvenance';

const run = (over: Partial<AgentRun> = {}): AgentRun => ({
    id: 'r1',
    kind: 'task',
    parentRunId: null,
    taskId: 't1',
    taskTitle: 'Ответить Anna Example',
    taskDescription: '',
    taskStatus: 'next',
    state: 'done',
    sessionId: null,
    cwd: null,
    pending: null,
    result: null,
    costUsd: 0,
    durationMs: 0,
    turnStartedAt: null,
    stepCount: 0,
    claimedBy: null,
    heartbeatAt: null,
    error: null,
    createdAt: '2026-12-06T06:00:00Z',
    updatedAt: '2026-12-06T06:10:00Z',
    ...over,
});

const task = (over: Partial<Task> = {}): Task =>
    ({ id: 't1', title: 'Ответить Anna Example', status: 'waiting', tags: [], contexts: [], createdAt: '', updatedAt: '', ...over }) as Task;
const project = (over: Partial<Project> = {}): Project =>
    ({ id: 'p1', title: 'Acme Dev', status: 'active', createdAt: '', updatedAt: '', ...over }) as Project;

describe('where a run comes from', () => {
    it('names who started it', () => {
        expect(originLabel(run({ origin: 'steward' }))).toBe('запустил дежурный');
        expect(originLabel(run({ origin: 'user' }))).toBe('вы передали агенту');
        expect(originLabel(run({ origin: 'inbox' }))).toBe('разбор входящих');
        expect(originLabel(run({ origin: 'autorun' }))).toBe('автозапуск для новой входящей');
        // Older runs do not know, and a provisioning run has no task behind it.
        expect(originLabel(run())).toBe('');
        expect(originLabel(run({ kind: 'provision', origin: 'user' }))).toBe('');
    });

    it('links the task and its project, and shows the list the task is in now', () => {
        const p = provenanceOf(run({ origin: 'steward', originNote: ' данные уже выгружены ' }), [task({ projectId: 'p1' })], [project()]);
        expect(p.task?.id).toBe('t1');
        expect(p.project?.title).toBe('Acme Dev');
        // The task moved from «next» to «waiting» after the run was queued.
        expect(p.list).toBe('Ожидание');
        expect(p.origin).toBe('запустил дежурный');
        expect(p.why).toBe('данные уже выгружены');
    });

    it('falls back to the list at queue time when the task is gone', () => {
        const p = provenanceOf(run({ origin: 'user', originNote: 'ignored' }), [task({ deletedAt: '2026-12-06T07:00:00Z' })], [project()]);
        expect(p).toMatchObject({ task: null, project: null, list: 'Следующие действия', why: '' });
        expect(provenanceOf(run({ taskStatus: null }), [], []).list).toBe('Входящие');
    });

    it('a task without a project, or with a deleted one, has none', () => {
        expect(provenanceOf(run(), [task()], [project()]).project).toBeNull();
        expect(provenanceOf(run(), [task({ projectId: 'p1' })], [project({ deletedAt: '2026-12-01T00:00:00Z' })]).project).toBeNull();
    });

    it('a provisioning run shows nothing about tasks', () => {
        expect(provenanceOf(run({ kind: 'provision', taskId: 'access:slack' }), [task()], [project()])).toMatchObject({ task: null, list: '', origin: '' });
    });

    it('an unknown list is shown as it is', () => {
        expect(listLabel('custom')).toBe('custom');
    });
});
