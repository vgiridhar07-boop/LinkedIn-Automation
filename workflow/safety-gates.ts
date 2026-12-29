/**
 * Safety Gates (Section 5 of Build Plan)
 *
 * Implements all 5 mandatory Safety Gates:
 *  1. HITL Approval Gate — no LinkedIn DM/connection request or email sent without explicit per-batch/per-item human approval.
 *  2. Rate & Daily Caps — LinkedIn <= 20/day, Email <= 30/day with randomized jitter.
 *  3. Deduplication Lock — block outreach if `email` or `linkedin_url` was contacted in the last 30 days.
 *  4. Credential Isolation — env-var / credential-store references only; never hardcode passwords, cookies, or session tokens.
 *  5. Kill Switch — immediately pause queue on CAPTCHA, LinkedIn warning banner, or HTTP 401/403/429.
 */

import type { LeadRecord } from '../schema/state-machine.ts';

export type SafetyGateName =
  | 'HITL_APPROVAL'
  | 'RATE_AND_DAILY_CAPS'
  | 'DEDUPLICATION_LOCK'
  | 'CREDENTIAL_ISOLATION'
  | 'KILL_SWITCH';

export interface SafetyGateResult {
  gate: SafetyGateName;
  passed: boolean;
  flag: string | null;
  reason: string;
}

// ---------------------------------------------------------------------------
// Gate 1: HITL Approval Gate
// ---------------------------------------------------------------------------

export type OutreachChannel = 'linkedin' | 'email';

export interface HitlApprovalRecord {
  leadId: string;
  approvedBy: string;
  approvedAt: string;
  scope: 'per-item' | 'per-batch';
  batchId?: string;
  approvedChannels: OutreachChannel[];
}

export function requiredChannelsForLead(
  preference: LeadRecord['channel_preference'],
): OutreachChannel[] {
  if (preference === 'linkedin') return ['linkedin'];
  if (preference === 'email') return ['email'];
  return ['linkedin', 'email'];
}

export function checkHitlApprovalGate(
  lead: Pick<LeadRecord, 'lead_id' | 'status' | 'channel_preference'>,
  approval?: HitlApprovalRecord | null,
): SafetyGateResult {
  if (lead.status !== 'APPROVED') {
    return {
      gate: 'HITL_APPROVAL',
      passed: false,
      flag: 'HITL_NOT_APPROVED',
      reason: `Lead status is ${lead.status}; must be APPROVED before execution.`,
    };
  }

  if (!approval) {
    return {
      gate: 'HITL_APPROVAL',
      passed: false,
      flag: 'HITL_MISSING_RECORD',
      reason: 'Explicit per-item or per-batch human approval record is required.',
    };
  }

  if (approval.leadId !== lead.lead_id) {
    return {
      gate: 'HITL_APPROVAL',
      passed: false,
      flag: 'HITL_LEAD_MISMATCH',
      reason: `Approval record leadId (${approval.leadId}) does not match ${lead.lead_id}.`,
    };
  }

  if (!approval.approvedBy || approval.approvedBy.trim().length === 0) {
    return {
      gate: 'HITL_APPROVAL',
      passed: false,
      flag: 'HITL_MISSING_APPROVER',
      reason: 'Approval record must identify approvedBy.',
    };
  }

  const parsedAt = new Date(approval.approvedAt);
  if (Number.isNaN(parsedAt.getTime())) {
    return {
      gate: 'HITL_APPROVAL',
      passed: false,
      flag: 'HITL_INVALID_TIMESTAMP',
      reason: 'Approval record has an invalid approvedAt timestamp.',
    };
  }

  const needed = requiredChannelsForLead(lead.channel_preference);
  const missingChannels = needed.filter((ch) => !approval.approvedChannels.includes(ch));
  if (missingChannels.length > 0) {
    return {
      gate: 'HITL_APPROVAL',
      passed: false,
      flag: 'HITL_CHANNEL_NOT_APPROVED',
      reason: `Missing human approval for channel(s): ${missingChannels.join(', ')}.`,
    };
  }

  return {
    gate: 'HITL_APPROVAL',
    passed: true,
    flag: null,
    reason: `Approved (${approval.scope}) by ${approval.approvedBy} at ${approval.approvedAt}.`,
  };
}

// ---------------------------------------------------------------------------
// Gate 2: Rate & Daily Caps
// ---------------------------------------------------------------------------

export const DAILY_LINKEDIN_CAP = 20;
export const DAILY_EMAIL_CAP = 30;
export const DEFAULT_JITTER_MIN_MS = 15_000;
export const DEFAULT_JITTER_MAX_MS = 90_000;

export interface DailyUsageCounter {
  /** UTC date string YYYY-MM-DD */
  date: string;
  linkedinSent: number;
  emailSent: number;
}

export function formatUtcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function createDailyUsageCounter(now: Date = new Date()): DailyUsageCounter {
  return {
    date: formatUtcDateKey(now),
    linkedinSent: 0,
    emailSent: 0,
  };
}

export function computeRandomizedJitterMs(
  minMs: number = DEFAULT_JITTER_MIN_MS,
  maxMs: number = DEFAULT_JITTER_MAX_MS,
  rng: () => number = Math.random,
): number {
  const safeMin = Math.max(0, Math.floor(minMs));
  const safeMax = Math.max(safeMin, Math.floor(maxMs));
  const sample = Math.min(1, Math.max(0, rng()));
  return safeMin + Math.floor(sample * (safeMax - safeMin + 1));
}

export function checkRateAndDailyCapGate(
  channels: OutreachChannel[],
  counter: DailyUsageCounter,
  now: Date = new Date(),
): SafetyGateResult {
  const today = formatUtcDateKey(now);
  const linkedinCount = counter.date === today ? counter.linkedinSent : 0;
  const emailCount = counter.date === today ? counter.emailSent : 0;

  if (channels.includes('linkedin') && linkedinCount >= DAILY_LINKEDIN_CAP) {
    return {
      gate: 'RATE_AND_DAILY_CAPS',
      passed: false,
      flag: 'DAILY_LINKEDIN_CAP_REACHED',
      reason: `LinkedIn daily cap reached (${linkedinCount}/${DAILY_LINKEDIN_CAP} for ${today}).`,
    };
  }

  if (channels.includes('email') && emailCount >= DAILY_EMAIL_CAP) {
    return {
      gate: 'RATE_AND_DAILY_CAPS',
      passed: false,
      flag: 'DAILY_EMAIL_CAP_REACHED',
      reason: `Email daily cap reached (${emailCount}/${DAILY_EMAIL_CAP} for ${today}).`,
    };
  }

  return {
    gate: 'RATE_AND_DAILY_CAPS',
    passed: true,
    flag: null,
    reason: `Within daily caps for ${today} (LinkedIn ${linkedinCount}/${DAILY_LINKEDIN_CAP}, Email ${emailCount}/${DAILY_EMAIL_CAP}).`,
  };
}

// ---------------------------------------------------------------------------
// Gate 3: Deduplication Lock (30-day window)
// ---------------------------------------------------------------------------

export const DEDUP_WINDOW_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface DedupIndexEntry {
  leadId: string;
  email?: string;
  linkedinUrl?: string;
  lastContactedAt: string;
}

export function normalizeEmail(email: string | null | undefined): string {
  return (email ?? '').trim().toLowerCase();
}

export function normalizeLinkedInUrl(url: string | null | undefined): string {
  return (url ?? '')
    .trim()
    .toLowerCase()
    .split('?')[0]
    .replace(/\/+$/, '');
}

export function isTimestampWithinWindow(
  isoTimestamp: string | null | undefined,
  windowDays: number = DEDUP_WINDOW_DAYS,
  now: Date = new Date(),
): boolean {
  if (!isoTimestamp) return false;
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) return false;
  const diffMs = now.getTime() - parsed.getTime();
  if (diffMs < 0) return true;
  return diffMs < windowDays * MS_PER_DAY;
}

export function checkDeduplicationGate(
  lead: Pick<LeadRecord, 'lead_id' | 'email' | 'linkedin_url' | 'last_contacted_at'>,
  history: readonly DedupIndexEntry[] = [],
  now: Date = new Date(),
  windowDays: number = DEDUP_WINDOW_DAYS,
): SafetyGateResult {
  if (isTimestampWithinWindow(lead.last_contacted_at, windowDays, now)) {
    return {
      gate: 'DEDUPLICATION_LOCK',
      passed: false,
      flag: 'DEDUP_LOCKED_30D',
      reason: `Lead ${lead.lead_id} was contacted at ${lead.last_contacted_at} (within ${windowDays} days).`,
    };
  }

  const targetEmail = normalizeEmail(lead.email);
  const targetLinkedIn = normalizeLinkedInUrl(lead.linkedin_url);

  for (const entry of history) {
    if (!isTimestampWithinWindow(entry.lastContactedAt, windowDays, now)) {
      continue;
    }

    const entryEmail = normalizeEmail(entry.email);
    const entryLinkedIn = normalizeLinkedInUrl(entry.linkedinUrl);

    if (targetEmail && entryEmail && targetEmail === entryEmail) {
      return {
        gate: 'DEDUPLICATION_LOCK',
        passed: false,
        flag: 'DEDUP_EMAIL_LOCKED_30D',
        reason: `Email ${targetEmail} was contacted at ${entry.lastContactedAt} (within ${windowDays} days).`,
      };
    }

    if (targetLinkedIn && entryLinkedIn && targetLinkedIn === entryLinkedIn) {
      return {
        gate: 'DEDUPLICATION_LOCK',
        passed: false,
        flag: 'DEDUP_LINKEDIN_LOCKED_30D',
        reason: `LinkedIn URL ${targetLinkedIn} was contacted at ${entry.lastContactedAt} (within ${windowDays} days).`,
      };
    }
  }

  return {
    gate: 'DEDUPLICATION_LOCK',
    passed: true,
    flag: null,
    reason: `No prior outreach found within ${windowDays} days.`,
  };
}

// ---------------------------------------------------------------------------
// Gate 4: Credential Isolation
// ---------------------------------------------------------------------------

export interface CredentialReference {
  provider: 'gmail' | 'sheets' | 'gtasks' | 'linkedin_session' | 'llm';
  envVarName: string;
  storePathHint: string;
}

export const REQUIRED_CREDENTIAL_REFS: readonly CredentialReference[] = [
  {
    provider: 'gmail',
    envVarName: 'N8N_GMAIL_CREDENTIAL_ID',
    storePathHint: 'n8n-credentials://google-gmail-oauth2',
  },
  {
    provider: 'sheets',
    envVarName: 'N8N_SHEETS_CREDENTIAL_ID',
    storePathHint: 'n8n-credentials://google-sheets-oauth2',
  },
  {
    provider: 'gtasks',
    envVarName: 'N8N_GTASKS_CREDENTIAL_ID',
    storePathHint: 'n8n-credentials://google-tasks-oauth2',
  },
  {
    provider: 'linkedin_session',
    envVarName: 'BROWSER_USE_PROFILE_REF',
    storePathHint: 'browser-use://authenticated-chrome-profile',
  },
  {
    provider: 'llm',
    envVarName: 'LLM_API_KEY_REF',
    storePathHint: 'n8n-credentials://llm-provider-key',
  },
];

const INLINE_SECRET_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'linkedin_cookie', pattern: /\b(li_at|JSESSIONID)\s*=/i },
  { name: 'bearer_token', pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/i },
  { name: 'openai_like_key', pattern: /\bsk-[A-Za-z0-9]{16,}\b/ },
  { name: 'google_api_key', pattern: /\bAIza[0-9A-Za-z\-_]{20,}\b/ },
  { name: 'raw_password', pattern: /\b(password|passwd|secret_token)\s*[:=]\s*\S+/i },
];

export function containsInlineSecret(value: string): string | null {
  for (const rule of INLINE_SECRET_PATTERNS) {
    if (rule.pattern.test(value)) {
      return rule.name;
    }
  }
  return null;
}

export function checkCredentialIsolationGate(
  envRefs: Record<string, string | undefined>,
  requiredRefs: readonly CredentialReference[] = REQUIRED_CREDENTIAL_REFS,
): SafetyGateResult {
  const missing: string[] = [];

  for (const ref of requiredRefs) {
    const val = envRefs[ref.envVarName];
    if (!val || val.trim().length === 0) {
      missing.push(ref.envVarName);
      continue;
    }
    const leak = containsInlineSecret(val);
    if (leak) {
      return {
        gate: 'CREDENTIAL_ISOLATION',
        passed: false,
        flag: 'CREDENTIAL_INLINE_SECRET_DETECTED',
        reason: `Credential reference ${ref.envVarName} appears to contain an inline secret (${leak}) instead of a store/env reference.`,
      };
    }
  }

  if (missing.length > 0) {
    return {
      gate: 'CREDENTIAL_ISOLATION',
      passed: false,
      flag: 'CREDENTIAL_REF_MISSING',
      reason: `Missing required credential reference(s): ${missing.join(', ')}.`,
    };
  }

  return {
    gate: 'CREDENTIAL_ISOLATION',
    passed: true,
    flag: null,
    reason: 'All credential references are isolated via env/store IDs with zero inline secrets.',
  };
}

// ---------------------------------------------------------------------------
// Gate 5: Kill Switch
// ---------------------------------------------------------------------------

export type KillSwitchSignal =
  | 'CAPTCHA_DETECTED'
  | 'LINKEDIN_WARNING_BANNER'
  | 'HTTP_401'
  | 'HTTP_403'
  | 'HTTP_429';

export interface KillSwitchState {
  active: boolean;
  triggeredAt: string | null;
  signal: KillSwitchSignal | null;
  reason: string | null;
  pausedLeadIds: string[];
}

export function createKillSwitchState(): KillSwitchState {
  return {
    active: false,
    triggeredAt: null,
    signal: null,
    reason: null,
    pausedLeadIds: [],
  };
}

export function detectKillSwitchSignal(input: {
  httpStatus?: number;
  pageText?: string;
  domFlags?: readonly string[];
}): KillSwitchSignal | null {
  if (input.httpStatus === 401) return 'HTTP_401';
  if (input.httpStatus === 403) return 'HTTP_403';
  if (input.httpStatus === 429) return 'HTTP_429';

  const combinedText = [input.pageText ?? '', ...(input.domFlags ?? [])]
    .join(' ')
    .toLowerCase();

  if (
    /captcha|recaptcha|hcaptcha|security verification|let's do a quick security check|checkpoint\/challenge/.test(
      combinedText,
    )
  ) {
    return 'CAPTCHA_DETECTED';
  }

  if (
    /unusual activity|account restricted|weekly invitation limit|your account has been temporarily restricted|warning banner/.test(
      combinedText,
    )
  ) {
    return 'LINKEDIN_WARNING_BANNER';
  }

  return null;
}

export function triggerKillSwitch(
  state: KillSwitchState,
  signal: KillSwitchSignal,
  reason: string,
  leadIds: readonly string[] = [],
  now: Date = new Date(),
): KillSwitchState {
  const mergedLeads = Array.from(new Set([...state.pausedLeadIds, ...leadIds]));
  return {
    active: true,
    triggeredAt: state.triggeredAt ?? now.toISOString(),
    signal,
    reason,
    pausedLeadIds: mergedLeads,
  };
}

export function clearKillSwitch(): KillSwitchState {
  return createKillSwitchState();
}

export function checkKillSwitchGate(state: KillSwitchState): SafetyGateResult {
  if (state.active) {
    return {
      gate: 'KILL_SWITCH',
      passed: false,
      flag: state.signal ?? 'KILL_SWITCH_ACTIVE',
      reason: `Kill switch active (${state.signal ?? 'UNKNOWN'}): ${state.reason ?? 'queue paused'}.`,
    };
  }

  return {
    gate: 'KILL_SWITCH',
    passed: true,
    flag: null,
    reason: 'Kill switch inactive; queue healthy.',
  };
}

// ---------------------------------------------------------------------------
// Unified Safety Gate Evaluation
// ---------------------------------------------------------------------------

export interface EvaluateSafetyGatesInput {
  lead: LeadRecord;
  approval?: HitlApprovalRecord | null;
  dailyCounter: DailyUsageCounter;
  dedupHistory?: readonly DedupIndexEntry[];
  envRefs: Record<string, string | undefined>;
  killSwitchState: KillSwitchState;
  now?: Date;
}

export interface EvaluateSafetyGatesOutput {
  allowed: boolean;
  results: Record<SafetyGateName, SafetyGateResult>;
  blockingGates: SafetyGateName[];
  safetyFlags: string[];
}

export function evaluateAllSafetyGates(
  input: EvaluateSafetyGatesInput,
): EvaluateSafetyGatesOutput {
  const now = input.now ?? new Date();
  const channels = requiredChannelsForLead(input.lead.channel_preference);

  const results: Record<SafetyGateName, SafetyGateResult> = {
    HITL_APPROVAL: checkHitlApprovalGate(input.lead, input.approval),
    RATE_AND_DAILY_CAPS: checkRateAndDailyCapGate(channels, input.dailyCounter, now),
    DEDUPLICATION_LOCK: checkDeduplicationGate(input.lead, input.dedupHistory, now),
    CREDENTIAL_ISOLATION: checkCredentialIsolationGate(input.envRefs),
    KILL_SWITCH: checkKillSwitchGate(input.killSwitchState),
  };

  const blockingGates = (Object.keys(results) as SafetyGateName[]).filter(
    (name) => !results[name].passed,
  );
  const safetyFlags = blockingGates
    .map((name) => results[name].flag)
    .filter((flag): flag is string => Boolean(flag));

  return {
    allowed: blockingGates.length === 0,
    results,
    blockingGates,
    safetyFlags,
  };
}
