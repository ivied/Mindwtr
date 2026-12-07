/**
 * Commitment Detector pipeline — orchestrates L0 → Proposer → Writer.
 *
 * Called per pull capture (after Context Store insert). Flow:
 *   1. L0 regex pre-filter — kill obvious noise without paying for LLM
 *   2. Proposer LLM call — structured assessment with role disambiguation
 *   3. If is_actionable && who_owes !== 'other' && confidence >= threshold
 *      → persist a Proposal entity (type=create) via ProposalWriter
 *
 * Errors at any stage are swallowed and logged — capture is already safely
 * persisted in Context Store, so we don't lose data, we just don't propose.
 */

import type { CaptureRecord } from '../context-store/types'
import type { Proposer, UserIdentity } from './proposer'
import type { ProposalWriter } from './writer'
import type { ProposalNotifier } from '../bot/proposal-notifier'
import type {
  InboxTitlesProvider,
  RecentItem,
  RecentItemsProvider,
} from './inbox-titles'
import type { PersonsProvider } from '../wiki/persons-reader'
import type { GlossaryProvider } from '../wiki/glossary-reader'
import type { ProposerContextProvider } from '../memory/proposer-context'
import type { ProceduralContextProvider } from '../memory/procedural/proposer-block'

/** Minimal sink for FR89 — pipeline records which playbook chunks the
 *  Proposer cited so resolution feedback can credit/debit them later.
 *  Kept structural so the pipeline doesn't depend on the full store. */
export interface ProceduralFeedbackSink {
  recordProposalRefs(proposalId: string, chunkIds: string[]): void
}

/**
 * Fired when the Proposer marks a capture as duplicate-of-existing: the
 * capture is ABOUT a task the user already has (same intent, new info —
 * e.g. "перепоручил Насте" about an open card). Instead of dropping that
 * signal, the wiring layer re-runs the Enricher on the matched task with
 * the capture as NEW_EVIDENCE so the pending suggestion gets updated.
 * Fire-and-forget; errors are the hook's problem.
 */
export type DuplicateOfExistingHook = (info: {
  existingTitle: string
  captureText: string
  sourceChannel: string
  sourceMeta: Record<string, unknown> | null
  sourceCaptureId: string
  reasoning: string
  /** True when the Proposer says the capture REPORTS this item as already
   *  completed (completes_title), not merely mentions it again. The wiring
   *  layer posts a done-nudge instead of folding evidence in. */
  completion: boolean
}) => void
import { l0Filter, l0FilterMail } from './l0-filter'
import { LlmPublisher, sourceChannelToVerdict } from '../status/llm-publisher'
import {
  evaluateSourceDeny,
  type SourceDenyConfig,
  DEFAULT_DENY_APPS,
  DEFAULT_DENY_URL_PATTERNS,
  DEFAULT_DENY_WINDOW_TITLE_PATTERNS,
} from './source-deny'

/**
 * Structural view of MuteRuleStore (proposal-store/mute-rules.ts) — kept as a
 * local interface so commitment doesn't import from proposal-store (same
 * dependency-direction rule as the DoneSweeper's sourceAgent literal).
 */
export interface MuteRuleMatcher {
  findMatch(
    title: string,
    sourceChannel: string | null | undefined
  ): { id: string; sampleTitle: string } | null
}

export interface CommitmentPipelineConfig {
  /** Min Proposer confidence to write proposal (0..1). Default 0.7 */
  minConfidence: number
  /** When false, skip the L0 regex (every capture goes to LLM). Default true. */
  useL0: boolean
  /** When provided, captures whose source matches are skipped before any LLM call. */
  sourceDeny?: SourceDenyConfig
}

export const DEFAULT_PIPELINE_CONFIG: CommitmentPipelineConfig = {
  minConfidence: 0.7,
  useL0: true,
  sourceDeny: {
    apps: [...DEFAULT_DENY_APPS],
    urlPatterns: [...DEFAULT_DENY_URL_PATTERNS],
    windowTitlePatterns: [...DEFAULT_DENY_WINDOW_TITLE_PATTERNS],
  },
}

export type PipelineOutcome =
  | { kind: 'source-denied'; reason: string }
  | { kind: 'l0-skip'; reasons: string[] }
  | { kind: 'not-actionable'; reasoning: string }
  | { kind: 'low-confidence'; confidence: number; reasoning: string }
  | { kind: 'wrong-role'; whoOwes: string; reasoning: string }
  | { kind: 'proposed'; proposalId: string; title: string; confidence: number }
  | { kind: 'muted'; ruleId: string; sampleTitle: string }
  | { kind: 'duplicate'; existingProposalId: string }
  | { kind: 'duplicate-of-existing'; existingTitle: string; reasoning: string }
  | { kind: 'completes-existing'; existingTitle: string; reasoning: string }
  | { kind: 'error'; error: Error }

export class CommitmentPipeline {
  private notifier: ProposalNotifier | null = null
  private recentItemsProvider:
    | RecentItemsProvider
    | InboxTitlesProvider
    | null = null
  private userIdentity: UserIdentity | null = null
  private personsProvider: PersonsProvider | null = null
  private glossaryProvider: GlossaryProvider | null = null
  private memoryContextProvider: ProposerContextProvider | null = null
  private proceduralContextProvider: ProceduralContextProvider | null = null
  private proceduralFeedback: ProceduralFeedbackSink | null = null
  private llmPublisher: LlmPublisher | null = null
  private duplicateOfExistingHook: DuplicateOfExistingHook | null = null
  private muteRules: MuteRuleMatcher | null = null

  setLlmPublisher(publisher: LlmPublisher | null): void {
    this.llmPublisher = publisher
  }

  constructor(
    private proposer: Proposer,
    private writer: ProposalWriter,
    private config: CommitmentPipelineConfig = DEFAULT_PIPELINE_CONFIG,
    private log: (msg: string) => void = console.log
  ) {}

  /** Late-binding for the notifier so wiring code can resolve the bot→pipeline→notifier cycle. */
  setNotifier(notifier: ProposalNotifier | null): void {
    this.notifier = notifier
  }

  /** Optional: user "не предлагай такое" rules — matching proposals are skipped. */
  setMuteRules(matcher: MuteRuleMatcher | null): void {
    this.muteRules = matcher
  }

  /** Optional: when set, recent inbox titles are passed to the Proposer for
   *  semantic dedup against existing user-known cards. New code should prefer
   *  `setRecentItemsProvider` to surface pending + resolved proposals with
   *  per-source/per-resolution labels; this setter is the legacy entry point
   *  that only supplies bare titles. */
  setInboxTitlesProvider(provider: InboxTitlesProvider | null): void {
    this.recentItemsProvider = provider
  }

  /** Preferred entry point: surfaces inbox tasks + pending proposals +
   *  recently-resolved proposals (with labels) to the Proposer for richer
   *  per-signal dedup. A provider that implements both interfaces (e.g.
   *  MindwtrInboxTitles) can be passed here OR to setInboxTitlesProvider —
   *  the pipeline uses the richer API when available. */
  setRecentItemsProvider(provider: RecentItemsProvider | null): void {
    this.recentItemsProvider = provider
  }

  /** Identity anchor — Proposer uses it to map first-person pronouns to the
   *  right person and decide who_owes / recipient correctly. */
  setUserIdentity(identity: UserIdentity | null): void {
    this.userIdentity = identity
  }

  /** Optional: when set, top known persons from the capture-wiki are passed
   *  to the Proposer so who_to gets normalized to a canonical slug. */
  setPersonsProvider(provider: PersonsProvider | null): void {
    this.personsProvider = provider
  }

  /** Optional: when set, top glossary terms (project codenames, acronyms,
   *  internal terms from the capture-wiki + memory facts) are passed to the
   *  Proposer as a KNOWN_GLOSSARY decoder ring. Fail-open. */
  setGlossaryProvider(provider: GlossaryProvider | null): void {
    this.glossaryProvider = provider
  }

  /** Optional: when set, a compact RECENT_CONTEXT block (active facts + top
   *  related events from the memory module) is appended to the Proposer
   *  user-message. Fail-open: errors are logged and the capture is still
   *  proposed without the extra context. */
  setMemoryContextProvider(provider: ProposerContextProvider | null): void {
    this.memoryContextProvider = provider
  }

  /** Optional: when set, top-K relevant playbook chunks from procedural
   *  memory (FR85) are rendered as a KNOWN_PLAYBOOK block in the
   *  Proposer user-message. Fail-open: errors logged, capture still
   *  flows. */
  setProceduralContextProvider(provider: ProceduralContextProvider | null): void {
    this.proceduralContextProvider = provider
  }

  /** Optional (FR89): when set, the chunk ids that fed the
   *  KNOWN_PLAYBOOK block of a written proposal are recorded so
   *  resolution feedback can adjust their reliability_score. */
  setProceduralFeedback(sink: ProceduralFeedbackSink | null): void {
    this.proceduralFeedback = sink
  }

  /** Optional: re-enrichment trigger. Called (fire-and-forget) when a capture
   *  is suppressed as duplicate-of-existing, so the matched task's Enricher
   *  suggestion can be refreshed with the capture as new evidence. */
  setDuplicateOfExistingHook(hook: DuplicateOfExistingHook | null): void {
    this.duplicateOfExistingHook = hook
  }

  async run(capture: CaptureRecord): Promise<PipelineOutcome> {
    // Source deny — runs before everything else. Captures from design tools,
    // mockup previews, or messengers (where our own TG cards land) never
    // produce proposals, regardless of how actionable the OCR'd text looks.
    if (this.config.sourceDeny) {
      const deny = evaluateSourceDeny(capture, this.config.sourceDeny)
      if (deny.denied) {
        this.log(`[commitment] source-denied (${capture.id}): ${deny.reason}`)
        return { kind: 'source-denied', reason: deny.reason ?? 'unknown' }
      }
    }

    // Audio captures bypass L0: speech transcripts are short, often lack
    // explicit verb cues that the regex catches, and LLM cost on a single
    // 30s transcript is negligible. Screen captures still go through L0
    // because OCR text can be huge and full of noise.
    const skipL0ForAudio = capture.sourceChannel === 'audio_capture'
    // A letter a person wrote is a deliberate message, often in a language
    // the lexicon does not cover; the mail channel has already dropped the
    // bulk tabs. Notifications and receipts (automated=true) still go
    // through L0, with the words official mail uses for a bill or a request.
    const isMail = capture.sourceChannel === 'email'
    const skipL0ForMail = isMail && capture.sourceMeta?.automated !== true
    if (this.config.useL0 && !skipL0ForAudio && !skipL0ForMail) {
      const l0 = isMail ? l0FilterMail(capture.text) : l0Filter(capture.text)
      if (!l0.pass) {
        this.log(`[commitment] L0 skip (${capture.id}): ${l0.reasons.join(',')}`)
        return { kind: 'l0-skip', reasons: l0.reasons }
      }
    }

    // Best-effort recent user items for semantic dedup. Prefer the labelled
    // RecentItem[] (inbox + pending + recently-resolved with kind/age tags)
    // when the provider supports it; fall back to bare titles otherwise.
    // Failures are logged and ignored — we'd rather risk a duplicate proposal
    // than miss a real one.
    let recentItems: RecentItem[] | string[] | undefined
    if (this.recentItemsProvider) {
      try {
        if (hasRecentItems(this.recentItemsProvider)) {
          recentItems = await this.recentItemsProvider.recentItems(300)
        } else {
          recentItems = await this.recentItemsProvider.recentTitles(300)
        }
      } catch (err) {
        this.log(
          `[commitment] recent items fetch failed (${capture.id}): ${(err as Error).message}`
        )
      }
    }

    // Best-effort known persons for who_to canonicalization. Same fail-safe
    // posture: if wiki dir is unreadable, fall through to literal names.
    let knownPersons: Awaited<ReturnType<PersonsProvider['recentPersons']>> | undefined
    if (this.personsProvider) {
      try {
        knownPersons = await this.personsProvider.recentPersons(50)
      } catch (err) {
        this.log(
          `[commitment] persons fetch failed (${capture.id}): ${(err as Error).message}`
        )
      }
    }

    // Best-effort glossary (decoder ring for non-person shorthand). Same
    // fail-open posture as persons.
    let knownGlossary: Awaited<ReturnType<GlossaryProvider['recentGlossary']>> | undefined
    if (this.glossaryProvider) {
      try {
        knownGlossary = await this.glossaryProvider.recentGlossary(50)
      } catch (err) {
        this.log(
          `[commitment] glossary fetch failed (${capture.id}): ${(err as Error).message}`
        )
      }
    }

    // Optional historical context from the memory module — folds active
    // facts + top related events from the user's history into the Proposer's
    // user-message. Best-effort: failure means no RECENT_CONTEXT block, the
    // capture still gets proposed.
    let recentContext: string | null = null
    if (this.memoryContextProvider) {
      try {
        recentContext = await this.memoryContextProvider.getRecentContext(capture.text)
      } catch (err) {
        this.log(
          `[commitment] memory context fetch failed (${capture.id}): ${(err as Error).message}`
        )
      }
    }

    // Optional procedural playbook (FR85) — top-K relevant rules from
    // shared procedural memory (OpenClaw MEMORY.md, etc.). Same fail-open
    // pattern.
    let playbookText: string | null = null
    let playbookRefs: string[] = []
    if (this.proceduralContextProvider) {
      try {
        const pb = await this.proceduralContextProvider.getPlaybookContext(
          capture.text
        )
        if (pb) {
          playbookText = pb.text
          playbookRefs = pb.refs
        }
      } catch (err) {
        this.log(
          `[commitment] playbook context fetch failed (${capture.id}): ${(err as Error).message}`
        )
      }
    }

    let proposal
    try {
      proposal = await this.proposer.propose(
        capture.text,
        capture.sourceMeta ?? undefined,
        recentItems,
        this.userIdentity,
        knownPersons,
        knownGlossary,
        recentContext,
        playbookText
      )
    } catch (err) {
      this.log(`[commitment] proposer failed (${capture.id}): ${(err as Error).message}`)
      this.llmPublisher?.record({
        channel: sourceChannelToVerdict(capture.sourceChannel),
        kind: 'error',
        title: '',
        reasoning: (err as Error).message,
      })
      return { kind: 'error', error: err as Error }
    }

    const verdictChannel = sourceChannelToVerdict(capture.sourceChannel)

    // Completion signal beats dedup: the capture REPORTS an existing item as
    // already done (status report, past-tense statement). Route to the same
    // hook with completion=true so the wiring layer posts a done-nudge on the
    // matched pending proposal / task instead of folding evidence in.
    if (proposal.completes_title) {
      this.log(
        `[commitment] completes-existing (${capture.id}): "${proposal.completes_title}"`
      )
      this.llmPublisher?.record({
        channel: verdictChannel,
        kind: 'completes-existing',
        title: proposal.completes_title,
        reasoning: proposal.reasoning,
      })
      if (this.duplicateOfExistingHook) {
        try {
          this.duplicateOfExistingHook({
            existingTitle: proposal.completes_title,
            captureText: capture.text,
            sourceChannel: capture.sourceChannel,
            sourceMeta: capture.sourceMeta ?? null,
            sourceCaptureId: capture.id,
            reasoning: proposal.reasoning,
            completion: true,
          })
        } catch (err) {
          this.log(
            `[commitment] completes-existing hook threw (${capture.id}): ${(err as Error).message}`
          )
        }
      }
      return {
        kind: 'completes-existing',
        existingTitle: proposal.completes_title,
        reasoning: proposal.reasoning,
      }
    }

    // Semantic dedup against existing inbox items. Proposer sets is_actionable
    // false AND duplicate_of_title together — treat as a distinct outcome so
    // telemetry can tell "agent was wrong" from "user already has this card".
    if (proposal.duplicate_of_title) {
      this.log(
        `[commitment] duplicate-of-existing (${capture.id}): "${proposal.duplicate_of_title}"`
      )
      this.llmPublisher?.record({
        channel: verdictChannel,
        kind: 'duplicate-of-existing',
        title: proposal.duplicate_of_title,
        reasoning: proposal.reasoning,
      })
      // The capture carries new information about an existing task — hand it
      // to the re-enrichment hook instead of dropping it on the floor.
      if (this.duplicateOfExistingHook) {
        try {
          this.duplicateOfExistingHook({
            existingTitle: proposal.duplicate_of_title,
            captureText: capture.text,
            sourceChannel: capture.sourceChannel,
            sourceMeta: capture.sourceMeta ?? null,
            sourceCaptureId: capture.id,
            reasoning: proposal.reasoning,
            completion: false,
          })
        } catch (err) {
          this.log(
            `[commitment] duplicate-of-existing hook threw (${capture.id}): ${(err as Error).message}`
          )
        }
      }
      return {
        kind: 'duplicate-of-existing',
        existingTitle: proposal.duplicate_of_title,
        reasoning: proposal.reasoning,
      }
    }

    if (!proposal.is_actionable) {
      this.log(`[commitment] not-actionable (${capture.id}): ${proposal.reasoning}`)
      this.llmPublisher?.record({
        channel: verdictChannel,
        kind: 'not-actionable',
        title: proposal.title || '',
        reasoning: proposal.reasoning,
      })
      return { kind: 'not-actionable', reasoning: proposal.reasoning }
    }

    // who_owes='other' is only a real skip when the recipient is also not the
    // user (third-party conversation). When OTHER promises something TO the
    // user, it's a legitimate waiting-for card — proceed as normal; the
    // Proposer should already have set suggested_category='waiting'.
    if (proposal.who_owes === 'other' && proposal.recipient !== 'user') {
      this.log(
        `[commitment] wrong-role other→other (${capture.id}): ${proposal.reasoning}`
      )
      this.llmPublisher?.record({
        channel: verdictChannel,
        kind: 'wrong-role',
        title: proposal.title || '',
        reasoning: proposal.reasoning,
      })
      return { kind: 'wrong-role', whoOwes: proposal.who_owes, reasoning: proposal.reasoning }
    }

    if (proposal.confidence < this.config.minConfidence) {
      this.log(
        `[commitment] low-confidence ${proposal.confidence.toFixed(2)} (${capture.id}): ${proposal.title}`
      )
      this.llmPublisher?.record({
        channel: verdictChannel,
        kind: 'low-confidence',
        title: proposal.title,
        confidence: proposal.confidence,
        category: proposal.suggested_category,
        reasoning: proposal.reasoning,
      })
      return { kind: 'low-confidence', confidence: proposal.confidence, reasoning: proposal.reasoning }
    }

    // User mute rules ("не предлагай такое"): silently skip proposals that
    // match a rejected-with-mute card's keyword signature. Checked last so
    // only would-have-been-written proposals hit the rule scan.
    if (this.muteRules) {
      const muted = this.muteRules.findMatch(proposal.title, capture.sourceChannel)
      if (muted) {
        this.log(
          `[commitment] muted (${capture.id} ~ rule ${muted.id} "${muted.sampleTitle}"): "${proposal.title}"`
        )
        return { kind: 'muted', ruleId: muted.id, sampleTitle: muted.sampleTitle }
      }
    }

    try {
      const written = await this.writer.write({
        proposal,
        captureText: capture.text,
        sourceCaptureId: capture.id,
        sourceChannel: capture.sourceChannel,
        sourceMeta: capture.sourceMeta,
      })
      if (written.duplicate) {
        this.log(
          `[commitment] duplicate (${capture.id} → existing ${written.proposalId}): "${written.title}"`
        )
        this.llmPublisher?.record({
          channel: verdictChannel,
          kind: 'duplicate',
          title: written.title,
          confidence: proposal.confidence,
          category: proposal.suggested_category,
        })
        return { kind: 'duplicate', existingProposalId: written.proposalId }
      }
      this.log(
        `[commitment] proposed (${capture.id} → proposal ${written.proposalId}): "${written.title}" conf=${proposal.confidence.toFixed(2)}`
      )
      this.llmPublisher?.record({
        channel: verdictChannel,
        kind: 'created',
        title: written.title,
        confidence: proposal.confidence,
        category: proposal.suggested_category,
        reasoning: proposal.reasoning,
      })
      // FR89: remember which playbook chunks informed this proposal so
      // resolution feedback can credit/debit them. Best-effort.
      if (this.proceduralFeedback && playbookRefs.length > 0) {
        try {
          this.proceduralFeedback.recordProposalRefs(
            written.proposalId,
            playbookRefs
          )
        } catch (err) {
          this.log(
            `[commitment] playbook-refs record failed (${written.proposalId}): ${(err as Error).message}`
          )
        }
      }
      // Fire-and-forget TG notification. Errors logged inside notifier; never propagate.
      if (this.notifier?.enabled) {
        void this.notifier.notifyCreated(written.proposal)
      }
      return {
        kind: 'proposed',
        proposalId: written.proposalId,
        title: written.title,
        confidence: proposal.confidence,
      }
    } catch (err) {
      this.log(`[commitment] writer failed (${capture.id}): ${(err as Error).message}`)
      return { kind: 'error', error: err as Error }
    }
  }
}

function hasRecentItems(
  p: RecentItemsProvider | InboxTitlesProvider
): p is RecentItemsProvider {
  return typeof (p as RecentItemsProvider).recentItems === 'function'
}
