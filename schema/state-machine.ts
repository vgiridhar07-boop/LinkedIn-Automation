export const LEAD_STATUSES = [
  'NEW',
  'ENRICHING',
  'DRAFTING',
  'QA_CHECKING',
  'MANUAL_REVIEW',
  'STAGED',
  'APPROVED',
  'SENT',
  'REJECTED',
  'SKIPPED',
  'INVALID_URL',
  'PAUSED_KILL_SWITCH',
] as const;

export type LeadStatus = (typeof LEAD_STATUSES)[number];

export type ChannelPreference = 'linkedin' | 'email' | 'both';

export const MAX_QA_ITERATIONS = 3;
export const MIN_QA_RUBRIC_SCORE = 4;
export const MAX_LINKEDIN_NOTE_LENGTH = 300;

export interface LeadRecord {
  lead_id: string;
  name: string;
  company: string;
  role: string;
  linkedin_url: string;
  email: string;
  context_snippets: string[];
  channel_preference: ChannelPreference;
  status: LeadStatus;
  draft_subject: string | null;
  draft_body: string | null;
  linkedin_note: string | null;
  qa_score: number | null;
  safety_flags: string[];
  last_contacted_at: string | null;
  qa_iterations: number;
  updated_at: string;
}

export interface TransitionContext {
  qaPassed?: boolean;
  humanApproved?: boolean;
  humanRejected?: boolean;
  killSwitchTriggered?: boolean;
  killSwitchCleared?: boolean;
  resumeTo?: LeadStatus;
  urlValid?: boolean;
  duplicateDetected?: boolean;
  reason?: string;
}

export interface TransitionValidationResult {
  valid: boolean;
  reason?: string;
}

export class StateTransitionError extends Error {
  readonly from: LeadStatus;
  readonly to: LeadStatus;

  constructor(from: LeadStatus, to: LeadStatus, reason: string) {
    super(`Invalid state transition from ${from} to ${to}: ${reason}`);
    this.name = 'StateTransitionError';
    this.from = from;
    this.to = to;
  }
}

export const TERMINAL_STATUSES: ReadonlySet<LeadStatus> = new Set<LeadStatus>([
  'SENT',
  'REJECTED',
  'SKIPPED',
  'INVALID_URL',
]);

export const TRANSITION_MAP: Record<LeadStatus, readonly LeadStatus[]> = {
  NEW: ['ENRICHING', 'SKIPPED', 'INVALID_URL', 'PAUSED_KILL_SWITCH'],
  ENRICHING: ['DRAFTING', 'SKIPPED', 'INVALID_URL', 'MANUAL_REVIEW', 'PAUSED_KILL_SWITCH'],
  DRAFTING: ['QA_CHECKING', 'MANUAL_REVIEW', 'SKIPPED', 'PAUSED_KILL_SWITCH'],
  QA_CHECKING: ['STAGED', 'DRAFTING', 'MANUAL_REVIEW', 'SKIPPED', 'PAUSED_KILL_SWITCH'],
  MANUAL_REVIEW: ['DRAFTING', 'STAGED', 'REJECTED', 'SKIPPED', 'PAUSED_KILL_SWITCH'],
  STAGED: ['APPROVED', 'REJECTED', 'SKIPPED', 'DRAFTING', 'PAUSED_KILL_SWITCH'],
  APPROVED: ['SENT', 'REJECTED', 'SKIPPED', 'INVALID_URL', 'PAUSED_KILL_SWITCH'],
  SENT: [],
  REJECTED: [],
  SKIPPED: [],
  INVALID_URL: [],
  PAUSED_KILL_SWITCH: ['ENRICHING', 'DRAFTING', 'QA_CHECKING', 'STAGED', 'APPROVED', 'MANUAL_REVIEW', 'SKIPPED'],
};

/**
 * Returns true if the target status is a terminal lifecycle state.
 */
export function isTerminalStatus(status: LeadStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * Checks whether a structural edge exists from `from` to `to`.
 */
export function isValidTransition(from: LeadStatus, to: LeadStatus): boolean {
  return TRANSITION_MAP[from].includes(to);
}

/**
 * Guard: true when a lead has reached or exceeded the 3-strike QA failure limit.
 */
export function canEscalateToManualReview(lead: Pick<LeadRecord, 'qa_iterations'>): boolean {
  return lead.qa_iterations >= MAX_QA_ITERATIONS;
}

/**
 * Guard: true when a lead has valid drafts, passing QA score, and no blocking safety flags.
 */
export function canStageForHitl(
  lead: Pick<LeadRecord, 'qa_score' | 'safety_flags' | 'linkedin_note' | 'draft_body' | 'draft_subject' | 'channel_preference'>,
  ctx?: TransitionContext,
): boolean {
  if (ctx?.qaPassed === false) return false;
  if (lead.qa_score === null || lead.qa_score < MIN_QA_RUBRIC_SCORE) return false;
  if (lead.safety_flags.length > 0) return false;

  const needsLinkedIn = lead.channel_preference === 'linkedin' || lead.channel_preference === 'both';
  const needsEmail = lead.channel_preference === 'email' || lead.channel_preference === 'both';

  if (needsLinkedIn) {
    if (!lead.linkedin_note || lead.linkedin_note.trim().length === 0) return false;
    if (lead.linkedin_note.length > MAX_LINKEDIN_NOTE_LENGTH) return false;
  }

  if (needsEmail) {
    if (!lead.draft_subject || lead.draft_subject.trim().length === 0) return false;
    if (!lead.draft_body || lead.draft_body.trim().length === 0) return false;
  }

  return true;
}

/**
 * Guard: HITL approval gate. Requires lead in STAGED and explicit human approval.
 */
export function canApprove(
  lead: Pick<LeadRecord, 'status'>,
  ctx?: TransitionContext,
): boolean {
  return lead.status === 'STAGED' && ctx?.humanApproved === true;
}

/**
 * Guard: execution gate. Requires APPROVED status and zero safety flags.
 */
export function canSend(
  lead: Pick<LeadRecord, 'status' | 'safety_flags'>,
  ctx?: TransitionContext,
): boolean {
  if (lead.status !== 'APPROVED') return false;
  if (lead.safety_flags.length > 0) return false;
  if (ctx?.killSwitchTriggered) return false;
  if (ctx?.duplicateDetected) return false;
  return true;
}

/**
 * Validates a state transition against both the transition graph and domain guards.
 */
export function validateTransition(
  lead: LeadRecord,
  to: LeadStatus,
  ctx: TransitionContext = {},
): TransitionValidationResult {
  const from = lead.status;

  if (!isValidTransition(from, to)) {
    return {
      valid: false,
      reason: `Transition ${from} -> ${to} is not permitted.`,
    };
  }

  if (to === 'PAUSED_KILL_SWITCH') {
    if (ctx.killSwitchTriggered === false) {
      return { valid: false, reason: 'Cannot pause without killSwitchTriggered.' };
    }
    return { valid: true };
  }

  if (from === 'PAUSED_KILL_SWITCH' && ctx.killSwitchCleared !== true) {
    return {
      valid: false,
      reason: 'Cannot resume from PAUSED_KILL_SWITCH until killSwitchCleared is true.',
    };
  }

  if (from === 'QA_CHECKING' && to === 'DRAFTING' && canEscalateToManualReview(lead)) {
    return {
      valid: false,
      reason: `Lead has ${lead.qa_iterations} failed QA iterations; must escalate to MANUAL_REVIEW instead of DRAFTING.`,
    };
  }

  if (from === 'QA_CHECKING' && to === 'MANUAL_REVIEW' && !canEscalateToManualReview(lead) && ctx.qaPassed !== false) {
    return {
      valid: false,
      reason: `Escalation to MANUAL_REVIEW requires qa_iterations >= ${MAX_QA_ITERATIONS} or explicit QA failure.`,
    };
  }

  if (to === 'STAGED' && !canStageForHitl(lead, ctx)) {
    return {
      valid: false,
      reason: 'Lead failed HITL staging guards (QA score, draft completeness, note length, or safety flags).',
    };
  }

  if (to === 'APPROVED' && !canApprove(lead, ctx)) {
    return {
      valid: false,
      reason: 'HITL approval gate requires status=STAGED and ctx.humanApproved=true.',
    };
  }

  if (to === 'SENT' && !canSend(lead, ctx)) {
    return {
      valid: false,
      reason: 'Execution gate requires status=APPROVED, empty safety_flags, and no active kill-switch or duplicate.',
    };
  }

  if (to === 'REJECTED' && ctx.humanRejected === false) {
    return {
      valid: false,
      reason: 'Cannot transition to REJECTED when humanRejected is explicitly false.',
    };
  }

  return { valid: true };
}

/**
 * Pure state transition function. Returns a new LeadRecord with updated status and timestamp,
 * or throws StateTransitionError if any structural or guard check fails.
 */
export function transitionLead(
  lead: LeadRecord,
  to: LeadStatus,
  ctx: TransitionContext = {},
  nowIso: string = new Date().toISOString(),
): LeadRecord {
  const check = validateTransition(lead, to, ctx);
  if (!check.valid) {
    throw new StateTransitionError(lead.status, to, check.reason ?? 'Guard check failed.');
  }

  return {
    ...lead,
    status: to,
    last_contacted_at: to === 'SENT' ? nowIso : lead.last_contacted_at,
    updated_at: nowIso,
  };
}
