/**
 * Phase 3: Orchestration & Retry Logic
 *
 * - Batch-of-10 lead processing with per-item state persistence
 * - Exponential backoff retry on transient 429/5xx errors
 * - Immediate halt + Kill Switch activation on auth/policy/CAPTCHA errors
 * - Full pipeline: Ingestion -> Enrichment -> Drafting -> 4-Iter QA -> HITL Staging -> Gated Execution
 */

import {
  MAX_QA_ITERATIONS,
  canEscalateToManualReview,
  canStageForHitl,
  transitionLead,
  type LeadRecord,
  type LeadStatus,
  type TransitionContext,
} from '../schema/state-machine.ts';
import {
  evaluateLeadQA,
  isValidLinkedInProfileUrl,
  type DraftPayload,
  type QAEvaluationResult,
} from '../prompts/qa-evaluator.ts';
import {
  checkDeduplicationGate,
  computeRandomizedJitterMs,
  createDailyUsageCounter,
  createKillSwitchState,
  detectKillSwitchSignal,
  evaluateAllSafetyGates,
  formatUtcDateKey,
  requiredChannelsForLead,
  triggerKillSwitch,
  type DailyUsageCounter,
  type DedupIndexEntry,
  type HitlApprovalRecord,
  type KillSwitchSignal,
  type KillSwitchState,
} from './safety-gates.ts';

export const BATCH_SIZE = 10;

// ---------------------------------------------------------------------------
// Errors & Retry Policy
// ---------------------------------------------------------------------------

export interface RetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterFactor: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 16_000,
  jitterFactor: 0.2,
};

export class OrchestratorError extends Error {
  readonly httpStatus?: number;
  readonly code?: string;
  readonly killSwitchSignal?: KillSwitchSignal | null;
  readonly policyViolation?: boolean;

  constructor(
    message: string,
    opts?: {
      httpStatus?: number;
      code?: string;
      killSwitchSignal?: KillSwitchSignal | null;
      policyViolation?: boolean;
    },
  ) {
    super(message);
    this.name = 'OrchestratorError';
    this.httpStatus = opts?.httpStatus;
    this.code = opts?.code;
    this.killSwitchSignal = opts?.killSwitchSignal ?? null;
    this.policyViolation = opts?.policyViolation ?? false;
  }
}

export class KillSwitchHaltError extends Error {
  readonly signal: KillSwitchSignal;

  constructor(signal: KillSwitchSignal, message: string) {
    super(message);
    this.name = 'KillSwitchHaltError';
    this.signal = signal;
  }
}

export function isAuthOrPolicyError(err: unknown): {
  halt: boolean;
  signal: KillSwitchSignal | null;
} {
  if (err instanceof KillSwitchHaltError) {
    return { halt: true, signal: err.signal };
  }
  if (err instanceof OrchestratorError) {
    if (err.killSwitchSignal) {
      return { halt: true, signal: err.killSwitchSignal };
    }
    if (err.httpStatus === 401) return { halt: true, signal: 'HTTP_401' };
    if (err.httpStatus === 403) return { halt: true, signal: 'HTTP_403' };
    if (err.policyViolation) return { halt: true, signal: 'LINKEDIN_WARNING_BANNER' };
  }
  const maybeStatus = (err as { httpStatus?: number; status?: number } | null)?.httpStatus
    ?? (err as { status?: number } | null)?.status;
  if (maybeStatus === 401) return { halt: true, signal: 'HTTP_401' };
  if (maybeStatus === 403) return { halt: true, signal: 'HTTP_403' };

  const message = err instanceof Error ? err.message : String(err ?? '');
  const detected = detectKillSwitchSignal({ pageText: message });
  if (detected === 'CAPTCHA_DETECTED' || detected === 'LINKEDIN_WARNING_BANNER') {
    return { halt: true, signal: detected };
  }

  return { halt: false, signal: null };
}

export function isTransientError(err: unknown, haltOn429: boolean = false): boolean {
  if (isAuthOrPolicyError(err).halt) return false;

  const maybe = err as { httpStatus?: number; status?: number; code?: string } | null;
  const status = maybe?.httpStatus ?? maybe?.status;
  if (status === 429) return !haltOn429;
  if (status !== undefined && status >= 500 && status < 600) return true;

  const code = maybe?.code ?? '';
  return ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND'].includes(code);
}

export function computeBackoffDelayMs(
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  rng: () => number = Math.random,
): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(2, attempt));
  const jitterRange = exp * policy.jitterFactor;
  const jitter = (rng() * 2 - 1) * jitterRange;
  return Math.max(0, Math.round(exp + jitter));
}

export async function executeWithRetry<T>(
  operation: () => Promise<T>,
  opts?: {
    policy?: RetryPolicy;
    haltOn429?: boolean;
    sleep?: (ms: number) => Promise<void>;
    rng?: () => number;
    onRetry?: (attempt: number, delayMs: number, err: unknown) => void;
  },
): Promise<T> {
  const policy = opts?.policy ?? DEFAULT_RETRY_POLICY;
  const sleep = opts?.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const haltOn429 = opts?.haltOn429 ?? false;

  let lastError: unknown;
  for (let attempt = 0; attempt <= policy.maxRetries; attempt++) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      const authCheck = isAuthOrPolicyError(err);
      if (authCheck.halt) {
        throw new KillSwitchHaltError(
          authCheck.signal ?? 'HTTP_403',
          err instanceof Error ? err.message : String(err),
        );
      }
      if (haltOn429) {
        const status = (err as { httpStatus?: number; status?: number } | null)?.httpStatus
          ?? (err as { status?: number } | null)?.status;
        if (status === 429) {
          throw new KillSwitchHaltError('HTTP_429', 'HTTP 429 rate limit encountered during execution.');
        }
      }
      if (attempt >= policy.maxRetries || !isTransientError(err, haltOn429)) {
        throw err;
      }
      const delayMs = computeBackoffDelayMs(attempt, policy, opts?.rng);
      opts?.onRetry?.(attempt + 1, delayMs, err);
      await sleep(delayMs);
    }
  }

  throw lastError;
}

// ---------------------------------------------------------------------------
// Per-Item State Persistence
// ---------------------------------------------------------------------------

export interface StateStore {
  loadLead(leadId: string): Promise<LeadRecord | null>;
  saveLead(lead: LeadRecord): Promise<void>;
  loadDailyUsage(dateKey: string): Promise<DailyUsageCounter>;
  saveDailyUsage(counter: DailyUsageCounter): Promise<void>;
  loadKillSwitch(): Promise<KillSwitchState>;
  saveKillSwitch(state: KillSwitchState): Promise<void>;
  loadDedupIndex(): Promise<DedupIndexEntry[]>;
  recordOutreach(entry: DedupIndexEntry): Promise<void>;
}

export class InMemoryStateStore implements StateStore {
  private readonly leads = new Map<string, LeadRecord>();
  private readonly usage = new Map<string, DailyUsageCounter>();
  private killSwitch: KillSwitchState = createKillSwitchState();
  private readonly dedup: DedupIndexEntry[] = [];

  constructor(initialLeads: readonly LeadRecord[] = [], initialDedup: readonly DedupIndexEntry[] = []) {
    for (const lead of initialLeads) {
      this.leads.set(lead.lead_id, { ...lead, context_snippets: [...lead.context_snippets], safety_flags: [...lead.safety_flags] });
    }
    this.dedup.push(...initialDedup);
  }

  async loadLead(leadId: string): Promise<LeadRecord | null> {
    const found = this.leads.get(leadId);
    return found ? { ...found, context_snippets: [...found.context_snippets], safety_flags: [...found.safety_flags] } : null;
  }

  async saveLead(lead: LeadRecord): Promise<void> {
    this.leads.set(lead.lead_id, { ...lead, context_snippets: [...lead.context_snippets], safety_flags: [...lead.safety_flags] });
  }

  async loadDailyUsage(dateKey: string): Promise<DailyUsageCounter> {
    return this.usage.get(dateKey) ?? { date: dateKey, linkedinSent: 0, emailSent: 0 };
  }

  async saveDailyUsage(counter: DailyUsageCounter): Promise<void> {
    this.usage.set(counter.date, { ...counter });
  }

  async loadKillSwitch(): Promise<KillSwitchState> {
    return { ...this.killSwitch, pausedLeadIds: [...this.killSwitch.pausedLeadIds] };
  }

  async saveKillSwitch(state: KillSwitchState): Promise<void> {
    this.killSwitch = { ...state, pausedLeadIds: [...state.pausedLeadIds] };
  }

  async loadDedupIndex(): Promise<DedupIndexEntry[]> {
    return [...this.dedup];
  }

  async recordOutreach(entry: DedupIndexEntry): Promise<void> {
    this.dedup.push({ ...entry });
  }
}

// ---------------------------------------------------------------------------
// Dependency Injection Contracts (Section 4 Skill Bindings)
// ---------------------------------------------------------------------------

export interface EnrichmentResult {
  contextSnippets: string[];
  company?: string;
  role?: string;
  urlValid: boolean;
}

export interface OrchestratorDependencies {
  enrichLead: (lead: LeadRecord) => Promise<EnrichmentResult>;
  generateDraft: (lead: LeadRecord, failureContext?: string) => Promise<DraftPayload>;
  stageToSheet?: (lead: LeadRecord) => Promise<void>;
  createGmailDraft?: (lead: LeadRecord) => Promise<{ draftId: string }>;
  createReviewTask?: (summary: { batchId: string; stagedCount: number; manualReviewCount: number }) => Promise<void>;
  sendEmail?: (lead: LeadRecord) => Promise<{ messageId: string }>;
  sendLinkedInConnection?: (lead: LeadRecord) => Promise<{ ok: boolean; screenshotPath?: string }>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  rng?: () => number;
}

export function chunkLeadsIntoBatches<T>(items: readonly T[], batchSize: number = BATCH_SIZE): T[][] {
  const safeSize = Math.max(1, Math.floor(batchSize));
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    batches.push(items.slice(i, i + safeSize));
  }
  return batches;
}

async function persistTransition(
  store: StateStore,
  lead: LeadRecord,
  to: LeadStatus,
  ctx?: TransitionContext,
): Promise<LeadRecord> {
  const updated = transitionLead(lead, to, ctx);
  await store.saveLead(updated);
  return updated;
}

async function haltOnKillSwitch(
  store: StateStore,
  lead: LeadRecord,
  signal: KillSwitchSignal,
  reason: string,
  now: Date,
): Promise<LeadRecord> {
  const currentKs = await store.loadKillSwitch();
  const nextKs = triggerKillSwitch(currentKs, signal, reason, [lead.lead_id], now);
  await store.saveKillSwitch(nextKs);

  const flagged: LeadRecord = {
    ...lead,
    safety_flags: Array.from(new Set([...lead.safety_flags, signal])),
  };
  return persistTransition(store, flagged, 'PAUSED_KILL_SWITCH', {
    killSwitchTriggered: true,
    reason,
  });
}

// ---------------------------------------------------------------------------
// Pipeline: Stage 1-4 (Enrichment -> Drafting -> 4-Iter QA -> HITL Staging)
// ---------------------------------------------------------------------------

export interface LeadStagingOutcome {
  lead: LeadRecord;
  qaResult?: QAEvaluationResult;
  haltedByKillSwitch: boolean;
}

export async function processLeadThroughStaging(
  initialLead: LeadRecord,
  store: StateStore,
  deps: OrchestratorDependencies,
  retryPolicy: RetryPolicy = DEFAULT_RETRY_POLICY,
): Promise<LeadStagingOutcome> {
  const now = deps.now?.() ?? new Date();
  let lead = { ...initialLead };
  await store.saveLead(lead);

  const ksState = await store.loadKillSwitch();
  if (ksState.active) {
    lead = await persistTransition(store, lead, 'PAUSED_KILL_SWITCH', {
      killSwitchTriggered: true,
      reason: ksState.reason ?? 'Kill switch active',
    });
    return { lead, haltedByKillSwitch: true };
  }

  // Pre-enrichment 30-day dedup & URL check
  const dedupHistory = await store.loadDedupIndex();
  const dedupGate = checkDeduplicationGate(lead, dedupHistory, now);
  if (!dedupGate.passed) {
    lead = await persistTransition(
      store,
      { ...lead, safety_flags: Array.from(new Set([...lead.safety_flags, dedupGate.flag ?? 'DEDUP_LOCKED_30D'])) },
      'SKIPPED',
      { duplicateDetected: true, reason: dedupGate.reason },
    );
    if (deps.stageToSheet) {
      await executeWithRetry(() => deps.stageToSheet!(lead), {
        policy: retryPolicy,
        sleep: deps.sleep,
        rng: deps.rng,
      });
    }
    return { lead, haltedByKillSwitch: false };
  }

  if ((lead.channel_preference === 'linkedin' || lead.channel_preference === 'both') && !isValidLinkedInProfileUrl(lead.linkedin_url)) {
    lead = await persistTransition(store, lead, 'INVALID_URL', {
      urlValid: false,
      reason: 'Invalid LinkedIn /in/ profile URL format.',
    });
    if (deps.stageToSheet) {
      await executeWithRetry(() => deps.stageToSheet!(lead), {
        policy: retryPolicy,
        sleep: deps.sleep,
        rng: deps.rng,
      });
    }
    return { lead, haltedByKillSwitch: false };
  }

  try {
    // Stage 2: Enrichment
    if (lead.status === 'NEW') {
      lead = await persistTransition(store, lead, 'ENRICHING');
      const enriched = await executeWithRetry(() => deps.enrichLead(lead), {
        policy: retryPolicy,
        sleep: deps.sleep,
        rng: deps.rng,
      });

      if (!enriched.urlValid) {
        lead = await persistTransition(store, lead, 'INVALID_URL', {
          urlValid: false,
          reason: 'Profile returned 404 or invalid LinkedIn target.',
        });
        if (deps.stageToSheet) {
          await executeWithRetry(() => deps.stageToSheet!(lead), {
            policy: retryPolicy,
            sleep: deps.sleep,
            rng: deps.rng,
          });
        }
        return { lead, haltedByKillSwitch: false };
      }

      lead = {
        ...lead,
        context_snippets: enriched.contextSnippets.length > 0 ? enriched.contextSnippets : lead.context_snippets,
        company: enriched.company ?? lead.company,
        role: enriched.role ?? lead.role,
      };
      lead = await persistTransition(store, lead, 'DRAFTING');
    }

    // Stage 3 & 4: Drafting + 4-Iteration QA Loop (max 3 iterations)
    let failureContext = '';
    let lastQa: QAEvaluationResult | undefined;

    while (lead.status === 'DRAFTING' || lead.status === 'QA_CHECKING') {
      if (lead.status === 'DRAFTING') {
        const draft = await executeWithRetry(() => deps.generateDraft(lead, failureContext || undefined), {
          policy: retryPolicy,
          sleep: deps.sleep,
          rng: deps.rng,
        });
        lead = {
          ...lead,
          draft_subject: draft.draft_subject,
          draft_body: draft.draft_body,
          linkedin_note: draft.linkedin_note,
        };
        lead = await persistTransition(store, lead, 'QA_CHECKING');
      }

      lastQa = evaluateLeadQA(
        {
          lead_id: lead.lead_id,
          name: lead.name,
          company: lead.company,
          role: lead.role,
          linkedin_url: lead.linkedin_url,
          email: lead.email,
          context_snippets: lead.context_snippets,
          channel_preference: lead.channel_preference,
          last_contacted_at: lead.last_contacted_at,
          qa_iterations: lead.qa_iterations,
          draft_subject: lead.draft_subject ?? '',
          draft_body: lead.draft_body ?? '',
          linkedin_note: lead.linkedin_note ?? '',
        },
        { now },
      );

      lead = {
        ...lead,
        qa_score: lastQa.overallScore,
        qa_iterations: lastQa.qaIterations,
        safety_flags: Array.from(new Set([...lead.safety_flags, ...lastQa.safetyFlags])),
      };

      if (lastQa.passed && canStageForHitl(lead, { qaPassed: true })) {
        lead = await persistTransition(store, lead, 'STAGED', { qaPassed: true });
        if (deps.stageToSheet) {
          await executeWithRetry(() => deps.stageToSheet!(lead), {
            policy: retryPolicy,
            sleep: deps.sleep,
            rng: deps.rng,
          });
        }
        if (
          deps.createGmailDraft &&
          (lead.channel_preference === 'email' || lead.channel_preference === 'both')
        ) {
          await executeWithRetry(() => deps.createGmailDraft!(lead), {
            policy: retryPolicy,
            sleep: deps.sleep,
            rng: deps.rng,
          });
        }
        return { lead, qaResult: lastQa, haltedByKillSwitch: false };
      }

      if (lastQa.nextStatus === 'INVALID_URL') {
        lead = await persistTransition(store, lead, 'INVALID_URL', {
          urlValid: false,
          reason: lastQa.failureReasons.join('; '),
        });
        if (deps.stageToSheet) {
          await executeWithRetry(() => deps.stageToSheet!(lead), {
            policy: retryPolicy,
            sleep: deps.sleep,
            rng: deps.rng,
          });
        }
        return { lead, qaResult: lastQa, haltedByKillSwitch: false };
      }

      if (lastQa.nextStatus === 'SKIPPED') {
        lead = await persistTransition(store, lead, 'SKIPPED', {
          duplicateDetected: true,
          reason: lastQa.failureReasons.join('; '),
        });
        if (deps.stageToSheet) {
          await executeWithRetry(() => deps.stageToSheet!(lead), {
            policy: retryPolicy,
            sleep: deps.sleep,
            rng: deps.rng,
          });
        }
        return { lead, qaResult: lastQa, haltedByKillSwitch: false };
      }

      if (canEscalateToManualReview(lead) || lead.qa_iterations >= MAX_QA_ITERATIONS) {
        lead = await persistTransition(store, lead, 'MANUAL_REVIEW', {
          qaPassed: false,
          reason: lastQa.failureReasons.join('; '),
        });
        if (deps.stageToSheet) {
          await executeWithRetry(() => deps.stageToSheet!(lead), {
            policy: retryPolicy,
            sleep: deps.sleep,
            rng: deps.rng,
          });
        }
        return { lead, qaResult: lastQa, haltedByKillSwitch: false };
      }

      failureContext = lastQa.regenerationPromptContext;
      lead = await persistTransition(store, lead, 'DRAFTING', {
        qaPassed: false,
        reason: lastQa.failureReasons.join('; '),
      });
    }

    return { lead, qaResult: lastQa, haltedByKillSwitch: false };
  } catch (err) {
    if (err instanceof KillSwitchHaltError) {
      lead = await haltOnKillSwitch(store, lead, err.signal, err.message, now);
      return { lead, haltedByKillSwitch: true };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Batch Processing (Size 10)
// ---------------------------------------------------------------------------

export interface BatchProcessingSummary {
  batchId: string;
  total: number;
  staged: LeadRecord[];
  manualReview: LeadRecord[];
  skipped: LeadRecord[];
  invalidUrl: LeadRecord[];
  pausedKillSwitch: LeadRecord[];
  halted: boolean;
}

export async function processLeadBatch(
  leads: readonly LeadRecord[],
  store: StateStore,
  deps: OrchestratorDependencies,
  batchId: string = `batch-${formatUtcDateKey(deps.now?.() ?? new Date())}`,
  retryPolicy: RetryPolicy = DEFAULT_RETRY_POLICY,
): Promise<BatchProcessingSummary> {
  const batches = chunkLeadsIntoBatches(leads, BATCH_SIZE);
  const summary: BatchProcessingSummary = {
    batchId,
    total: leads.length,
    staged: [],
    manualReview: [],
    skipped: [],
    invalidUrl: [],
    pausedKillSwitch: [],
    halted: false,
  };

  for (const batch of batches) {
    for (const item of batch) {
      const outcome = await processLeadThroughStaging(item, store, deps, retryPolicy);
      const st = outcome.lead.status;
      if (st === 'STAGED') summary.staged.push(outcome.lead);
      else if (st === 'MANUAL_REVIEW') summary.manualReview.push(outcome.lead);
      else if (st === 'SKIPPED') summary.skipped.push(outcome.lead);
      else if (st === 'INVALID_URL') summary.invalidUrl.push(outcome.lead);
      else if (st === 'PAUSED_KILL_SWITCH') summary.pausedKillSwitch.push(outcome.lead);

      if (outcome.haltedByKillSwitch) {
        summary.halted = true;
        return summary;
      }
    }
  }

  if (deps.createReviewTask && (summary.staged.length > 0 || summary.manualReview.length > 0)) {
    await executeWithRetry(
      () =>
        deps.createReviewTask!({
          batchId,
          stagedCount: summary.staged.length,
          manualReviewCount: summary.manualReview.length,
        }),
      { policy: retryPolicy, sleep: deps.sleep, rng: deps.rng },
    );
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Gated Execution (Requires APPROVED + All 5 Safety Gates)
// ---------------------------------------------------------------------------

export interface ExecutionOutcome {
  executed: boolean;
  lead: LeadRecord;
  jitterAppliedMs: number;
  blockingGates: string[];
  haltedByKillSwitch: boolean;
}

export async function executeApprovedLead(
  lead: LeadRecord,
  store: StateStore,
  deps: OrchestratorDependencies,
  opts: {
    approval?: HitlApprovalRecord | null;
    envRefs: Record<string, string | undefined>;
    retryPolicy?: RetryPolicy;
  },
): Promise<ExecutionOutcome> {
  const now = deps.now?.() ?? new Date();
  const dateKey = formatUtcDateKey(now);
  const dailyCounter = await store.loadDailyUsage(dateKey);
  const dedupHistory = await store.loadDedupIndex();
  const killSwitchState = await store.loadKillSwitch();

  const gateCheck = evaluateAllSafetyGates({
    lead,
    approval: opts.approval,
    dailyCounter,
    dedupHistory,
    envRefs: opts.envRefs,
    killSwitchState,
    now,
  });

  if (!gateCheck.allowed) {
    return {
      executed: false,
      lead,
      jitterAppliedMs: 0,
      blockingGates: gateCheck.blockingGates,
      haltedByKillSwitch: killSwitchState.active,
    };
  }

  const jitterMs = computeRandomizedJitterMs(undefined, undefined, deps.rng);
  if (deps.sleep && jitterMs > 0) {
    await deps.sleep(jitterMs);
  }

  const channels = requiredChannelsForLead(lead.channel_preference);
  const updatedCounter: DailyUsageCounter = { ...dailyCounter, date: dateKey };

  try {
    if (channels.includes('linkedin') && deps.sendLinkedInConnection) {
      await executeWithRetry(() => deps.sendLinkedInConnection!(lead), {
        policy: opts.retryPolicy ?? DEFAULT_RETRY_POLICY,
        haltOn429: true,
        sleep: deps.sleep,
        rng: deps.rng,
      });
      updatedCounter.linkedinSent += 1;
    }

    if (channels.includes('email') && deps.sendEmail) {
      await executeWithRetry(() => deps.sendEmail!(lead), {
        policy: opts.retryPolicy ?? DEFAULT_RETRY_POLICY,
        haltOn429: true,
        sleep: deps.sleep,
        rng: deps.rng,
      });
      updatedCounter.emailSent += 1;
    }

    await store.saveDailyUsage(updatedCounter);

    const sentAt = (deps.now?.() ?? now).toISOString();
    await store.recordOutreach({
      leadId: lead.lead_id,
      email: lead.email,
      linkedinUrl: lead.linkedin_url,
      lastContactedAt: sentAt,
    });

    const sentLead = await persistTransition(
      store,
      { ...lead, last_contacted_at: sentAt },
      'SENT',
      { humanApproved: true },
    );

    if (deps.stageToSheet) {
      await executeWithRetry(() => deps.stageToSheet!(sentLead), {
        policy: opts.retryPolicy ?? DEFAULT_RETRY_POLICY,
        sleep: deps.sleep,
        rng: deps.rng,
      });
    }

    return {
      executed: true,
      lead: sentLead,
      jitterAppliedMs: jitterMs,
      blockingGates: [],
      haltedByKillSwitch: false,
    };
  } catch (err) {
    if (err instanceof KillSwitchHaltError) {
      const paused = await haltOnKillSwitch(store, lead, err.signal, err.message, now);
      return {
        executed: false,
        lead: paused,
        jitterAppliedMs: jitterMs,
        blockingGates: ['KILL_SWITCH'],
        haltedByKillSwitch: true,
      };
    }
    throw err;
  }
}
