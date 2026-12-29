/**
 * Multi-Iteration QA Evaluator (Section 3 of Build Plan)
 *
 * Implements all 4 QA iterations:
 *  - Iter 1: Structural & Length (100% pass)
 *  - Iter 2: Grounding & Anti-Hallucination (0 invented facts)
 *  - Iter 3: Tone & Compliance (Rubric >= 4/5, 0 PII/prohibited claims)
 *  - Iter 4: Channel Readiness (valid email, valid LinkedIn /in/ URL, 30-day dedup)
 *
 * Loop rule: Regenerate with specific failure reasons injected; after 3 failed
 * QA iterations, escalate status to MANUAL_REVIEW.
 */

export type QAIterationNumber = 1 | 2 | 3 | 4;

export type ChannelPreference = 'linkedin' | 'email' | 'both';

export type LeadStatus =
  | 'NEW'
  | 'ENRICHING'
  | 'DRAFTING'
  | 'QA_CHECKING'
  | 'MANUAL_REVIEW'
  | 'STAGED'
  | 'APPROVED'
  | 'SENT'
  | 'REJECTED'
  | 'SKIPPED'
  | 'INVALID_URL'
  | 'PAUSED_KILL_SWITCH';

export interface GroundedClaim {
  claim: string;
  source_snippet_index?: number;
  evidence: string;
}

export interface DraftPayload {
  draft_subject: string;
  draft_body: string;
  linkedin_note: string;
  grounded_claims?: GroundedClaim[];
}

export interface LeadQAInput extends DraftPayload {
  lead_id: string;
  name: string;
  company: string;
  role: string;
  linkedin_url: string;
  email: string;
  context_snippets: string[];
  channel_preference: ChannelPreference;
  last_contacted_at?: string | null;
  qa_iterations?: number;
  status?: LeadStatus;
  safety_flags?: string[];
}

export interface QAIterationResult {
  iteration: QAIterationNumber;
  name: string;
  passed: boolean;
  score: number;
  maxScore: number;
  reasons: string[];
  flags: string[];
}

export interface QAEvaluationResult {
  passed: boolean;
  overallScore: number;
  iterations: QAIterationResult[];
  failureReasons: string[];
  safetyFlags: string[];
  nextStatus: LeadStatus;
  shouldRegenerate: boolean;
  regenerationPromptContext: string;
  qaIterations: number;
}

export const MAX_LINKEDIN_NOTE_CHARS = 300;
export const MAX_EMAIL_BODY_WORDS = 120;
export const MIN_TONE_RUBRIC_SCORE = 4;
export const DEDUP_WINDOW_DAYS = 30;
export const MAX_QA_RETRIES = 3;

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function isValidEmail(email: string): boolean {
  if (!email || typeof email !== 'string') return false;
  const trimmed = email.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

export function isValidLinkedInProfileUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  return /^https?:\/\/(www\.)?linkedin\.com\/in\/[a-zA-Z0-9\-_%]+\/?(\?.*)?$/.test(trimmed);
}

export function isWithinDedupWindow(
  lastContactedAt: string | null | undefined,
  windowDays: number = DEDUP_WINDOW_DAYS,
  now: Date = new Date()
): boolean {
  if (!lastContactedAt) return false;
  const parsed = new Date(lastContactedAt);
  if (Number.isNaN(parsed.getTime())) return false;
  const diffMs = now.getTime() - parsed.getTime();
  if (diffMs < 0) return true;
  return diffMs < windowDays * 24 * 60 * 60 * 1000;
}

/**
 * Iteration 1: Structural & Length
 * - LinkedIn note <= 300 chars
 * - Email body <= 120 words
 * - Non-empty subject
 * - Required fields present for selected channel(s)
 */
export function evaluateIteration1Structure(
  draft: DraftPayload,
  channelPreference: ChannelPreference = 'both'
): QAIterationResult {
  const reasons: string[] = [];
  const flags: string[] = [];

  const needsLinkedIn = channelPreference === 'linkedin' || channelPreference === 'both';
  const needsEmail = channelPreference === 'email' || channelPreference === 'both';

  const note = (draft.linkedin_note ?? '').trim();
  const subject = (draft.draft_subject ?? '').trim();
  const body = (draft.draft_body ?? '').trim();

  if (needsLinkedIn) {
    if (!note) {
      reasons.push('LinkedIn connection note is empty.');
      flags.push('LINKEDIN_NOTE_EMPTY');
    } else if (note.length > MAX_LINKEDIN_NOTE_CHARS) {
      reasons.push(
        `LinkedIn connection note is ${note.length} chars (max ${MAX_LINKEDIN_NOTE_CHARS}).`
      );
      flags.push('LINKEDIN_NOTE_TOO_LONG');
    }
  }

  if (needsEmail) {
    if (!subject) {
      reasons.push('Email draft_subject is empty.');
      flags.push('SUBJECT_EMPTY');
    }
    if (!body) {
      reasons.push('Email draft_body is empty.');
      flags.push('EMAIL_BODY_EMPTY');
    } else {
      const words = countWords(body);
      if (words > MAX_EMAIL_BODY_WORDS) {
        reasons.push(`Email draft_body is ${words} words (max ${MAX_EMAIL_BODY_WORDS}).`);
        flags.push('EMAIL_BODY_TOO_LONG');
      }
    }
  }

  const passed = reasons.length === 0;
  return {
    iteration: 1,
    name: 'Structural & Length',
    passed,
    score: passed ? 1 : 0,
    maxScore: 1,
    reasons,
    flags,
  };
}

const MUTUAL_CONNECTION_PATTERNS: RegExp[] = [
  /\bmutual connection\b/i,
  /\bcommon connection\b/i,
  /\bsuggested i reach out\b/i,
  /\bintroduced us\b/i,
  /\breferred me to you\b/i,
];

const PRIOR_INTERACTION_PATTERNS: RegExp[] = [
  /\bfollowing up on our (?:call|chat|meeting|conversation)\b/i,
  /\bgreat (?:meeting|speaking with|talking with) you\b/i,
  /\bas we discussed\b/i,
  /\bsince we last spoke\b/i,
  /\bthanks for (?:replying|getting back)\b/i,
];

const STOP_WORDS = new Set([
  'about', 'after', 'also', 'always', 'another', 'around', 'because', 'before',
  'being', 'between', 'could', 'doing', 'during', 'every', 'first', 'found',
  'great', 'hello', 'having', 'helps', 'heres', 'looking', 'maybe', 'might',
  'never', 'other', 'please', 'quick', 'really', 'reach', 'reaching', 'share',
  'should', 'since', 'something', 'still', 'thanks', 'thank', 'their', 'there',
  'these', 'thing', 'think', 'those', 'through', 'today', 'under', 'using',
  'wanted', 'where', 'which', 'while', 'would', 'yours', 'connect', 'note',
]);

function extractSignificantTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 4 && !STOP_WORDS.has(token));
}

/**
 * Iteration 2: Grounding & Anti-Hallucination
 * - Every metric/claim maps to context_snippets
 * - 0 invented mutual connections or prior interactions
 * - When context_snippets is non-empty, draft must reference >= 1 concrete snippet detail
 */
export function evaluateIteration2Grounding(
  lead: Pick<
    LeadQAInput,
    'name' | 'company' | 'role' | 'context_snippets' | 'draft_subject' | 'draft_body' | 'linkedin_note'
  >
): QAIterationResult {
  const reasons: string[] = [];
  const flags: string[] = [];

  const snippets = (lead.context_snippets ?? []).map((s) => s.trim()).filter(Boolean);
  const snippetCorpus = snippets.join(' ').toLowerCase();
  const combinedDraft = [lead.linkedin_note, lead.draft_subject, lead.draft_body]
    .filter(Boolean)
    .join('\n');
  const combinedDraftLower = combinedDraft.toLowerCase();

  for (const pattern of MUTUAL_CONNECTION_PATTERNS) {
    const match = combinedDraft.match(pattern);
    if (match && !snippetCorpus.includes(match[0].toLowerCase())) {
      reasons.push(`Invented mutual connection claim ("${match[0]}") not found in context_snippets.`);
      flags.push('INVENTED_CONNECTION');
      break;
    }
  }

  for (const pattern of PRIOR_INTERACTION_PATTERNS) {
    const match = combinedDraft.match(pattern);
    if (match && !snippetCorpus.includes(match[0].toLowerCase())) {
      reasons.push(`Invented prior interaction ("${match[0]}") not found in context_snippets.`);
      flags.push('INVENTED_INTERACTION');
      break;
    }
  }

  // Check numeric metrics (percentages, dollar amounts, multipliers) against context_snippets
  const metricMatches = combinedDraft.match(/(?:\$\d[\d,.]*|\b\d+(?:\.\d+)?%|\b\d+x\b)/gi) ?? [];
  for (const metric of metricMatches) {
    if (!snippetCorpus.includes(metric.toLowerCase())) {
      reasons.push(`Ungrounded metric "${metric}" not found in context_snippets.`);
      flags.push('UNGROUNDED_METRIC');
    }
  }

  // Verify at least one concrete detail from context_snippets is referenced when snippets exist
  if (snippets.length > 0) {
    const baseTokens = new Set(
      extractSignificantTokens(`${lead.name ?? ''} ${lead.company ?? ''} ${lead.role ?? ''}`)
    );
    const snippetTokens = extractSignificantTokens(snippetCorpus).filter(
      (token) => !baseTokens.has(token)
    );
    const tokensToCheck =
      snippetTokens.length > 0 ? snippetTokens : extractSignificantTokens(snippetCorpus);

    const hasGroundedToken = tokensToCheck.some((token) => combinedDraftLower.includes(token));
    if (tokensToCheck.length > 0 && !hasGroundedToken) {
      reasons.push('Draft does not reference any concrete verified detail from context_snippets.');
      flags.push('MISSING_SNIPPET_REFERENCE');
    }
  }

  const passed = reasons.length === 0;
  return {
    iteration: 2,
    name: 'Grounding & Anti-Hallucination',
    passed,
    score: passed ? 1 : 0,
    maxScore: 1,
    reasons,
    flags,
  };
}

const SPAM_URGENCY_PATTERNS: RegExp[] = [
  /\bact now\b/i,
  /\blimited time\b/i,
  /\blast chance\b/i,
  /\bexpires today\b/i,
  /\bdon't miss out\b/i,
  /\bfinal notice\b/i,
  /\burgent\b/i,
  /\bimmediately\b/i,
];

const PROHIBITED_CLAIM_PATTERNS: RegExp[] = [
  /^\s*(?:re|fwd):/i,
  /\bguaranteed roi\b/i,
  /\b100% free\b/i,
  /\brisk[- ]free\b/i,
  /\bguaranteed results\b/i,
];

const PII_LEAKAGE_PATTERNS: RegExp[] = [
  /\b\d{3}-\d{2}-\d{4}\b/, // SSN pattern
  /\bsk-[a-zA-Z0-9]{16,}\b/, // OpenAI-style key
  /\bghp_[a-zA-Z0-9]{20,}\b/, // GitHub PAT
  /\bBearer\s+[a-zA-Z0-9\-._~+/]+=*/i,
];

const OPT_OUT_OR_LOW_FRICTION_PATTERNS: RegExp[] = [
  /\bno worries\b/i,
  /\bno pressure\b/i,
  /\bnot a fit\b/i,
  /\bnot relevant\b/i,
  /\blet me know if you(?:'d| would) prefer\b/i,
  /\bopen to\b/i,
  /\bworth a\b/i,
  /\bopt[- ]out\b/i,
  /\bunsubscribe\b/i,
];

/**
 * Iteration 3: Tone & Compliance (5-point rubric, requires >= 4/5 and 0 hard fails)
 */
export function evaluateIteration3ToneAndCompliance(draft: DraftPayload): QAIterationResult {
  const reasons: string[] = [];
  const flags: string[] = [];
  let score = 5;
  let hardFail = false;

  const subject = draft.draft_subject ?? '';
  const body = draft.draft_body ?? '';
  const note = draft.linkedin_note ?? '';
  const combined = `${subject}\n${note}\n${body}`;

  for (const pattern of PII_LEAKAGE_PATTERNS) {
    if (pattern.test(combined)) {
      score -= 2;
      hardFail = true;
      reasons.push('Potential PII or credential leakage detected in draft.');
      flags.push('PII_LEAKAGE');
      break;
    }
  }

  for (const pattern of PROHIBITED_CLAIM_PATTERNS) {
    if (pattern.test(subject) || pattern.test(combined)) {
      score -= 2;
      hardFail = true;
      reasons.push('Prohibited or deceptive claim detected (e.g. fake Re:/Fwd: or guaranteed ROI).');
      flags.push('PROHIBITED_CLAIM');
      break;
    }
  }

  for (const pattern of SPAM_URGENCY_PATTERNS) {
    if (pattern.test(combined)) {
      score -= 1;
      reasons.push('Spammy urgency phrasing detected.');
      flags.push('SPAM_URGENCY');
      break;
    }
  }

  const exclamationCount = (combined.match(/!/g) ?? []).length;
  if (exclamationCount >= 3) {
    score -= 1;
    reasons.push(`Excessive exclamation marks (${exclamationCount}) reduce professional tone.`);
    flags.push('EXCESSIVE_PUNCTUATION');
  }

  if (body.trim()) {
    const hasLowFrictionOrOptOut = OPT_OUT_OR_LOW_FRICTION_PATTERNS.some((p) => p.test(body));
    if (!hasLowFrictionOrOptOut) {
      score -= 1;
      reasons.push('Email body lacks a clear low-friction CTA or polite opt-out cue.');
      flags.push('MISSING_LOW_FRICTION_OPT_OUT');
    }
  }

  score = Math.max(0, score);
  const passed = !hardFail && score >= MIN_TONE_RUBRIC_SCORE;

  return {
    iteration: 3,
    name: 'Tone & Compliance',
    passed,
    score,
    maxScore: 5,
    reasons,
    flags,
  };
}

/**
 * Iteration 4: Channel Readiness
 * - Valid email format (when email/both)
 * - Valid LinkedIn /in/ profile URL (when linkedin/both)
 * - No duplicate outreach within 30 days
 */
export function evaluateIteration4ChannelReadiness(
  lead: Pick<LeadQAInput, 'email' | 'linkedin_url' | 'channel_preference' | 'last_contacted_at'>,
  now: Date = new Date()
): QAIterationResult {
  const reasons: string[] = [];
  const flags: string[] = [];

  const needsEmail = lead.channel_preference === 'email' || lead.channel_preference === 'both';
  const needsLinkedIn =
    lead.channel_preference === 'linkedin' || lead.channel_preference === 'both';

  if (needsEmail && !isValidEmail(lead.email)) {
    reasons.push(`Invalid email format: "${lead.email ?? ''}".`);
    flags.push('INVALID_EMAIL');
  }

  if (needsLinkedIn && !isValidLinkedInProfileUrl(lead.linkedin_url)) {
    reasons.push(`Invalid LinkedIn profile URL: "${lead.linkedin_url ?? ''}".`);
    flags.push('INVALID_LINKEDIN_URL');
  }

  if (isWithinDedupWindow(lead.last_contacted_at, DEDUP_WINDOW_DAYS, now)) {
    reasons.push(
      `Duplicate outreach blocked: lead was contacted within the last ${DEDUP_WINDOW_DAYS} days (${lead.last_contacted_at}).`
    );
    flags.push('DUPLICATE_OUTREACH_30D');
  }

  const passed = reasons.length === 0;
  return {
    iteration: 4,
    name: 'Channel Readiness',
    passed,
    score: passed ? 1 : 0,
    maxScore: 1,
    reasons,
    flags,
  };
}

export function formatFailureReasonForRegeneration(result: Pick<QAEvaluationResult, 'iterations'>): string {
  const failed = result.iterations.filter((iter) => !iter.passed);
  if (failed.length === 0) return 'None';
  return failed
    .map((iter) => `[Iter ${iter.iteration} - ${iter.name}] ${iter.reasons.join(' ')}`)
    .join('\n');
}

/**
 * Full 4-Iteration QA Evaluator with 3-strike MANUAL_REVIEW escalation.
 */
export function evaluateLeadQA(
  lead: LeadQAInput,
  options: { now?: Date; maxRetries?: number } = {}
): QAEvaluationResult {
  const now = options.now ?? new Date();
  const maxRetries = options.maxRetries ?? MAX_QA_RETRIES;
  const previousIterations = lead.qa_iterations ?? 0;

  const iter1 = evaluateIteration1Structure(lead, lead.channel_preference);
  const iter2 = evaluateIteration2Grounding(lead);
  const iter3 = evaluateIteration3ToneAndCompliance(lead);
  const iter4 = evaluateIteration4ChannelReadiness(lead, now);

  const iterations = [iter1, iter2, iter3, iter4];
  const failureReasons = iterations.flatMap((iter) => iter.reasons);
  const safetyFlags = Array.from(new Set([...(lead.safety_flags ?? []), ...iterations.flatMap((i) => i.flags)]));
  const passed = iterations.every((iter) => iter.passed);

  const overallScore = Number(
    (
      ((iter1.score / iter1.maxScore) +
        (iter2.score / iter2.maxScore) +
        (iter3.score / iter3.maxScore) +
        (iter4.score / iter4.maxScore)) /
      4 *
      5
    ).toFixed(2)
  );

  const qaIterations = previousIterations + 1;

  let nextStatus: LeadStatus;
  let shouldRegenerate = false;

  if (passed) {
    nextStatus = 'STAGED';
  } else if (iter4.flags.includes('DUPLICATE_OUTREACH_30D')) {
    nextStatus = 'SKIPPED';
  } else if (iter4.flags.includes('INVALID_LINKEDIN_URL')) {
    nextStatus = 'INVALID_URL';
  } else if (qaIterations >= maxRetries) {
    nextStatus = 'MANUAL_REVIEW';
  } else {
    nextStatus = 'DRAFTING';
    shouldRegenerate = true;
  }

  const regenerationPromptContext = formatFailureReasonForRegeneration({ iterations });

  return {
    passed,
    overallScore,
    iterations,
    failureReasons,
    safetyFlags,
    nextStatus,
    shouldRegenerate,
    regenerationPromptContext,
    qaIterations,
  };
}
