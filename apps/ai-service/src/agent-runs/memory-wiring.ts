/**
 * Memory as agent runs see it: facts picked for a task, plus the facts the
 * user confirmed (which outrank everything inferred from captured events).
 * Built from the database alone, so the gateway process and the full service
 * can each have one.
 */
import type { Database } from 'bun:sqlite'
import { CircleStore, findInCircle, registrySlugs, renderCircleEntry, renderCircleMap } from '../memory/circle'
import { EntityRegistryStore } from '../memory/entity-registry-store'
import type { MemoryStore } from '../memory/store'
import { TaskContextAssembler, circleEntities, entitiesInText, renderTaskContext, slugOf, type KnownEntity } from '../memory/task-context'
import type { AgentRunsMemory } from './types'

export interface AgentRunsMemoryDeps {
  db: Database
  store: MemoryStore
  /** Recent captured messages about a text; optional. */
  searchEvents?: (
    query: string,
    limit: number,
    withinDays: number
  ) => Promise<Array<{ ts: string; source: string; body: string; meta?: Record<string, unknown> | null }>>
}

const NO_MEMORY = '# Что известно из памяти\n(по этой задаче память ничего не нашла)'
const DAY_MS = 86_400_000

export function buildAgentRunsMemory(deps: AgentRunsMemoryDeps): AgentRunsMemory {
  const registry = new EntityRegistryStore(deps.db)
  const circle = new CircleStore(deps.db)
  let cache: { at: number; entities: KnownEntity[] } = { at: 0, entities: [] }
  const entities = (): KnownEntity[] => {
    if (Date.now() - cache.at > 60_000) {
      cache = {
        at: Date.now(),
        entities: registry.list(0, 10_000).map((e) => ({ slug: e.slug, name: e.name, type: e.type, aliases: e.aliases, mentionCount: e.mentionCount })),
      }
    }
    return cache.entities
  }
  /** Circle entries first: a name the user put on the map is the one a saved fact should be filed under. */
  const named = (): KnownEntity[] => [...circleEntities(circle.list()), ...entities()]
  const assembler = new TaskContextAssembler({ store: deps.store, entities, circle: () => circle.list(), searchEvents: deps.searchEvents })
  const item = (f: { id: number; statement: string; entitySlug: string | null; createdAt: string }) => ({
    id: f.id,
    statement: f.statement,
    entity: f.entitySlug,
    createdAt: f.createdAt,
  })
  return {
    // The task block, then the whole map: the block is picked by the words of
    // the task, the map is there for what the words did not name.
    taskContext: async (text) => {
      const block = renderTaskContext(await assembler.assemble(text))
      const map = renderCircleMap(circle.list())
      return map ? `${block || NO_MEMORY}\n\n${map}` : block
    },
    list: () => deps.store.allVerifiedFacts().map(item),
    save: (statement, entity) => {
      // File it under the entity the registry already knows by that name, so
      // it surfaces whichever spelling a later task uses.
      const slug = entity ? (entitiesInText(entity, named())[0]?.slug ?? slugOf(entity)) : null
      return item(
        deps.store.insertFact({ statement, entitySlug: slug || null, factType: 'rule', validFrom: new Date().toISOString(), confidence: 1, origin: 'user' })
      )
    },
    remove: (id) => deps.store.closeFact(id, new Date().toISOString()),
    circle: {
      list: () => circle.list(),
      map: () => renderCircleMap(circle.list()),
      get: (slug) => circle.get(slug),
      find: (query) => findInCircle(circle.list(), query),
      describe: (slug) => {
        const entry = circle.get(slug)
        if (!entry) return null
        // Facts may be filed under any spelling of the name the registrar came up with.
        const slugs = [...new Set([entry.slug, ...registrySlugs(entry), slugOf(entry.name), ...entry.aliases.map(slugOf)].filter((s) => s.length >= 2))]
        const confirmed = deps.store.verifiedFacts(slugs, 40)
        const since = new Date(Date.now() - 120 * DAY_MS).toISOString()
        const inferred = deps.store
          .inferredFactsFor(slugs, since, 400)
          .sort((a, b) => b.validFrom.localeCompare(a.validFrom))
          .slice(0, 15)
        return [
          renderCircleEntry(entry),
          ...(confirmed.length ? ['', 'Подтверждено пользователем:', ...confirmed.map((f) => `- ${f.statement}`)] : []),
          ...(inferred.length
            ? ['', 'Выведено из переписки за 4 месяца (подсказки, проверь по чату):', ...inferred.map((f) => `- (${f.validFrom.slice(0, 10)}) ${f.statement}`)]
            : []),
        ].join('\n')
      },
      save: (slug, input) => circle.save(slug, input),
      remove: (slug) => circle.remove(slug),
    },
  }
}
