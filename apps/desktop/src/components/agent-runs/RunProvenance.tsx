/**
 * Where a run's task comes from, on the run's card: the task itself (a link
 * back to it), the list it sits in, its project (a link to the project) and
 * who started the run — the user, the inbox sweep, autorun or the steward,
 * with the steward's reason.
 */

import { ArrowUpRight, Folder } from 'lucide-react';
import { shallow, useTaskStore, type Project, type Task } from '@mindwtr/core';
import type { AgentRun } from '../../lib/agent-runs-client';
import { dispatchNavigateEvent } from '../../lib/navigation-events';
import { resolveTaskNavigationView } from '../../lib/task-navigation';
import { useUiStore } from '../../store/ui-store';

const LIST_LABEL: Record<string, string> = {
    inbox: 'Входящие',
    next: 'Следующие действия',
    waiting: 'Ожидание',
    someday: 'Когда-нибудь',
    reference: 'Справочник',
    done: 'Готово',
    archived: 'Архив',
};

/** The list's name as the sidebar calls it; an unknown status is shown as it is. */
export const listLabel = (status: string | null | undefined): string => {
    const key = status || 'inbox';
    return LIST_LABEL[key] ?? key;
};

/** Who started the run, in a few words; empty for runs from before this was recorded. */
export function originLabel(run: Pick<AgentRun, 'kind' | 'origin'>): string {
    if (run.kind === 'provision') return '';
    switch (run.origin) {
        case 'steward':
            return 'запустил дежурный';
        case 'user':
            return 'вы передали агенту';
        case 'inbox':
            return 'разбор входящих';
        case 'autorun':
            return 'автозапуск для новой входящей';
        default:
            return '';
    }
}

export interface Provenance {
    /** The task as the app has it now; null when it is gone or this is not a task run. */
    task: Task | null;
    project: Project | null;
    /** Where the task is now, or where it was when the run was queued if the app no longer has it. */
    list: string;
    origin: string;
    /** The steward's reason for picking the task. */
    why: string;
}

/** Pure: what the card says about a run, given the app's tasks and projects. */
export function provenanceOf(run: AgentRun, tasks: Task[], projects: Project[]): Provenance {
    const task = run.kind === 'task' ? (tasks.find((t) => t.id === run.taskId && !t.deletedAt) ?? null) : null;
    const project = task?.projectId ? (projects.find((p) => p.id === task.projectId && !p.deletedAt) ?? null) : null;
    return {
        task,
        project,
        list: run.kind === 'task' ? listLabel(task?.status ?? run.taskStatus) : '',
        origin: originLabel(run),
        why: run.origin === 'steward' ? (run.originNote ?? '').trim() : '',
    };
}

const link = 'inline-flex min-h-[28px] items-center gap-1 underline underline-offset-2 hover:text-foreground';

export function RunProvenance({ run }: { run: AgentRun }) {
    const { tasks, projects, setHighlightTask } = useTaskStore(
        (state) => ({ tasks: state._allTasks, projects: state._allProjects, setHighlightTask: state.setHighlightTask }),
        shallow
    );
    const setProjectView = useUiStore((state) => state.setProjectView);
    const { task, project, list, origin, why } = provenanceOf(run, tasks, projects);

    // The same way a link to a task in a note opens it: in its project when it has one, else in its list.
    const openTask = () => {
        if (!task) return;
        setHighlightTask(task.id);
        if (task.projectId) {
            setProjectView({ selectedProjectId: task.projectId });
            dispatchNavigateEvent('projects');
            return;
        }
        dispatchNavigateEvent(resolveTaskNavigationView(task));
    };
    const openProject = () => {
        if (!project) return;
        setProjectView({ selectedProjectId: project.id });
        dispatchNavigateEvent('projects');
    };

    return (
        <div className="flex min-w-0 flex-col gap-1">
            <h3 className="break-words text-base font-semibold text-muted-foreground">{run.taskTitle}</h3>
            {run.kind === 'task' ? (
                <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                    {project ? (
                        <button type="button" onClick={openProject} className={link} title="Открыть проект">
                            <Folder className="h-3.5 w-3.5" aria-hidden />
                            {project.title}
                        </button>
                    ) : (
                        <span>без проекта</span>
                    )}
                    <span>{list}</span>
                    {origin ? <span>{origin}</span> : null}
                    {task ? (
                        <button type="button" onClick={openTask} className={link}>
                            к задаче
                            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
                        </button>
                    ) : (
                        <span>задачи в списках уже нет</span>
                    )}
                </p>
            ) : null}
            {why ? <p className="break-words text-xs text-muted-foreground">Почему взял: {why}</p> : null}
        </div>
    );
}
