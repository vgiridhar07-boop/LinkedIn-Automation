import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
	LEAD_STATUSES,
	MAX_LINKEDIN_NOTE_LENGTH,
	MAX_QA_ITERATIONS,
	StateTransitionError,
	TERMINAL_STATUSES,
	canApprove,
	canEscalateToManualReview,
	canSend,
	canStageForHitl,
	isTerminalStatus,
	transitionLead,
	validateTransition,
	type LeadRecord,
} from '../schema/state-machine.ts';

import {
	DEDUP_WINDOW_DAYS,
	MAX_EMAIL_BODY_WORDS,
	MAX_LINKEDIN_NOTE_CHARS,
	countWords,
	evaluateIteration1Structure,
	evaluateIteration2Grounding,
	evaluateIteration3ToneAndCompliance,
	evaluateIteration4ChannelReadiness,
	evaluateLeadQA,
	isValidEmail,
	isValidLinkedInProfileUrl,
	isWithinDedupWindow,
	type LeadQAInput,
} from '../prompts/qa-evaluator.ts';

import {
	DAILY_EMAIL_CAP,
	DAILY_LINKEDIN_CAP,
	checkCredentialIsolationGate,
	checkDeduplicationGate,
	checkHitlApprovalGate,
	checkKillSwitchGate,
	checkRateAndDailyCapGate,
	clearKillSwitch,
	computeRandomizedJitterMs,
	createDailyUsageCounter,
	createKillSwitchState,
	detectKillSwitchSignal,
	evaluateAllSafetyGates,
	triggerKillSwitch,
	type HitlApprovalRecord,
} from '../workflow/safety-gates.ts';

import {
	InMemoryStateStore,
	KillSwitchHaltError,
	OrchestratorError,
	executeApprovedLead,
	executeWithRetry,
	processLeadBatch,
	processLeadThroughStaging,
} from '../workflow/orchestrator.ts';

const SCHEMA_PATH = path.resolve(
	process.cwd(),
	'schema/lead-record.schema.json',
);

function makeBaseLead(overrides: Partial<LeadRecord> = {}): LeadRecord {
	return {
		lead_id: 'lead-001',
		name: 'Ada Lovelace',
		company: 'Analytical Engines',
		role: 'VP of Engineering',
		linkedin_url: 'https://www.linkedin.com/in/ada-lovelace/',
		email: 'ada@analytical.example.com',
		context_snippets: [
			'Published a post on scaling workflow automation at Analytical Engines',
		],
		channel_preference: 'both',
		status: 'NEW',
		draft_subject: 'Quick note on workflow automation',
		draft_body:
			'Hi Ada, saw your recent post on scaling workflow automation at Analytical Engines. Would love to share how teams reduce manual QA cycles. Open to a brief 10-minute chat next week? Best, Alex. Reply stop to opt out.',
		linkedin_note:
			'Hi Ada, enjoyed your post on scaling workflow automation at Analytical Engines. Would love to connect!',
		qa_score: 5,
		safety_flags: [],
		last_contacted_at: null,
		qa_iterations: 0,
		updated_at: '2026-12-25T10:00:00.000Z',
		...overrides,
	};
}

function makeQaInput(overrides: Partial<LeadQAInput> = {}): LeadQAInput {
	return {
		lead_id: 'lead-001',
		name: 'Ada Lovelace',
		company: 'Analytical Engines',
		role: 'VP of Engineering',
		linkedin_url: 'https://www.linkedin.com/in/ada-lovelace/',
		email: 'ada@analytical.example.com',
		context_snippets: [
			'Published a post on scaling workflow automation at Analytical Engines',
		],
		channel_preference: 'both',
		draft_subject: 'Quick note on workflow automation',
		draft_body:
			'Hi Ada, I noticed your post on scaling workflow automation at Analytical Engines. We help engineering teams cut manual QA steps. Would you be open to a quick 10-minute chat? Reply unsubscribe anytime.',
		linkedin_note:
			'Hi Ada, enjoyed your post on scaling workflow automation at Analytical Engines. Would love to connect.',
		grounded_claims: [
			{
				claim: 'scaling workflow automation at Analytical Engines',
				source_snippet_index: 0,
				evidence: 'Published a post on scaling workflow automation at Analytical Engines',
			},
		],
		last_contacted_at: null,
		qa_iterations: 0,
		safety_flags: [],
		...overrides,
	};
}

const VALID_ENV_REFS: Record<string, string> = {
	N8N_GMAIL_CREDENTIAL_ID: 'cred_gmail_oauth_01',
	N8N_SHEETS_CREDENTIAL_ID: 'cred_sheets_oauth_01',
	N8N_GTASKS_CREDENTIAL_ID: 'cred_gtasks_oauth_01',
	BROWSER_USE_PROFILE_REF: 'profile_chrome_work_01',
	LLM_API_KEY_REF: 'cred_llm_key_01',
};

describe('Phase 1: JSON Schema (lead-record.schema.json)', () => {
	const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8')) as {
		$schema: string;
		additionalProperties: boolean;
		required: string[];
		properties: Record<
			string,
			{
				maxLength?: number;
				enum?: string[];
				minimum?: number;
				maximum?: number;
			}
		>;
	};

	it('defines strict Draft-07 schema with all 17 required fields and note maxLength 300', () => {
		expect(schema.$schema).toContain('draft-07');
		expect(schema.additionalProperties).toBe(false);
		expect(schema.required).toEqual(
			expect.arrayContaining([
				'lead_id',
				'name',
				'company',
				'role',
				'linkedin_url',
				'email',
				'context_snippets',
				'channel_preference',
				'status',
				'draft_subject',
				'draft_body',
				'linkedin_note',
				'qa_score',
				'safety_flags',
				'last_contacted_at',
				'qa_iterations',
				'updated_at',
			]),
		);
		expect(schema.required).toHaveLength(17);
		expect(schema.properties.linkedin_note.maxLength).toBe(300);
		expect(schema.properties.qa_score.minimum).toBe(0);
		expect(schema.properties.qa_score.maximum).toBe(5);
		expect(schema.properties.status.enum).toEqual([...LEAD_STATUSES]);
	});

	it('validates a compliant lead record against schema constraints', () => {
		const lead = makeBaseLead();
		for (const key of schema.required) {
			expect(Object.prototype.hasOwnProperty.call(lead, key)).toBe(true);
		}
		expect(Object.keys(lead).every((k) => k in schema.properties)).toBe(true);
		expect((lead.linkedin_note ?? '').length).toBeLessThanOrEqual(
			schema.properties.linkedin_note.maxLength!,
		);
	});
});

describe('Phase 1: State Machine Transitions (state-machine.ts)', () => {
	it('completes the full happy path NEW -> ENRICHING -> DRAFTING -> QA_CHECKING -> STAGED -> APPROVED -> SENT', () => {
		let lead = makeBaseLead({ status: 'NEW' });
		lead = transitionLead(lead, 'ENRICHING');
		lead = transitionLead(lead, 'DRAFTING');
		lead = transitionLead(lead, 'QA_CHECKING');
		lead = transitionLead(lead, 'STAGED', { qaPassed: true });
		expect(lead.status).toBe('STAGED');

		// Cannot send directly from STAGED
		expect(validateTransition(lead, 'SENT').valid).toBe(false);

		// HITL Approval required
		expect(canApprove(lead, { humanApproved: false })).toBe(false);
		expect(canApprove(lead, { humanApproved: true })).toBe(true);

		lead = transitionLead(lead, 'APPROVED', { humanApproved: true });
		expect(lead.status).toBe('APPROVED');

		const sentAt = '2026-12-25T12:00:00.000Z';
		lead = transitionLead(lead, 'SENT', {}, sentAt);
		expect(lead.status).toBe('SENT');
		expect(lead.last_contacted_at).toBe(sentAt);
		expect(isTerminalStatus(lead.status)).toBe(true);
	});

	it('blocks STAGED when qa_score < 4, safety_flags non-empty, or linkedin_note > 300 chars', () => {
		expect(canStageForHitl(makeBaseLead({ qa_score: 3 }))).toBe(false);
		expect(canStageForHitl(makeBaseLead({ safety_flags: ['UNGROUNDED'] }))).toBe(false);
		expect(
			canStageForHitl(makeBaseLead({ linkedin_note: 'a'.repeat(MAX_LINKEDIN_NOTE_LENGTH + 1) })),
		).toBe(false);
	});

	it('enforces 3-strike MANUAL_REVIEW escalation from QA_CHECKING', () => {
		const lead = makeBaseLead({ status: 'QA_CHECKING', qa_iterations: MAX_QA_ITERATIONS });
		expect(canEscalateToManualReview(lead)).toBe(true);

		// Cannot loop back to DRAFTING once 3 strikes reached
		const backToDraft = validateTransition(lead, 'DRAFTING');
		expect(backToDraft.valid).toBe(false);

		// Escalates cleanly to MANUAL_REVIEW
		const escalated = transitionLead(lead, 'MANUAL_REVIEW', { qaPassed: false });
		expect(escalated.status).toBe('MANUAL_REVIEW');
	});

	it('enforces PAUSED_KILL_SWITCH pause and requires killSwitchCleared to resume', () => {
		let lead = makeBaseLead({ status: 'DRAFTING' });
		lead = transitionLead(lead, 'PAUSED_KILL_SWITCH', { killSwitchTriggered: true });
		expect(lead.status).toBe('PAUSED_KILL_SWITCH');

		expect(validateTransition(lead, 'DRAFTING', { killSwitchCleared: false }).valid).toBe(false);
		lead = transitionLead(lead, 'DRAFTING', { killSwitchCleared: true });
		expect(lead.status).toBe('DRAFTING');
	});

	it('prevents transitions out of terminal states', () => {
		for (const status of TERMINAL_STATUSES) {
			const lead = makeBaseLead({ status });
			expect(() => transitionLead(lead, 'NEW')).toThrow(StateTransitionError);
		}
		expect(canSend(makeBaseLead({ status: 'APPROVED', safety_flags: ['FLAG'] }))).toBe(false);
	});
});

describe('Section 3: Multi-Iteration QA Evaluator (qa-evaluator.ts)', () => {
	it('Iter 1 (Structural & Length): enforces <= 300 char LinkedIn note and <= 120 word email', () => {
		const passing = evaluateIteration1Structure(makeQaInput(), 'both');
		expect(passing.passed).toBe(true);

		const longNote = evaluateIteration1Structure(
			makeQaInput({ linkedin_note: 'x'.repeat(MAX_LINKEDIN_NOTE_CHARS + 1) }),
			'linkedin',
		);
		expect(longNote.passed).toBe(false);
		expect(longNote.flags).toContain('LINKEDIN_NOTE_TOO_LONG');

		const longBodyText = Array.from({ length: MAX_EMAIL_BODY_WORDS + 5 }, () => 'word').join(' ');
		expect(countWords(longBodyText)).toBe(MAX_EMAIL_BODY_WORDS + 5);
		const longEmail = evaluateIteration1Structure(
			makeQaInput({ draft_body: longBodyText }),
			'email',
		);
		expect(longEmail.passed).toBe(false);
		expect(longEmail.flags).toContain('EMAIL_BODY_TOO_LONG');
	});

	it('Iter 2 (Grounding): rejects fabricated claims or ungrounded metrics', () => {
		const grounded = evaluateIteration2Grounding(makeQaInput());
		expect(grounded.passed).toBe(true);

		const ungrounded = evaluateIteration2Grounding(
			makeQaInput({
				draft_body:
					'Hi Ada, our mutual friend Bob suggested I reach out since you grew revenue by 350% last quarter.',
				grounded_claims: [],
			}),
		);
		expect(ungrounded.passed).toBe(false);
	});

	it('Iter 3 (Tone & Compliance): rejects spammy urgency or PII leakage', () => {
		const clean = evaluateIteration3ToneAndCompliance(makeQaInput());
		expect(clean.passed).toBe(true);
		expect(clean.score).toBeGreaterThanOrEqual(4);

		const spammy = evaluateIteration3ToneAndCompliance(
			makeQaInput({
				draft_subject: 'URGENT ACT NOW!!! GUARANTEED 10X ROI',
				draft_body: 'Limited time offer! Guaranteed results, buy now! SSN: 123-45-6789.',
			}),
		);
		expect(spammy.passed).toBe(false);
		expect(spammy.score).toBeLessThan(4);
	});

	it('Iter 4 (Channel Readiness): validates email, LinkedIn URL, and 30-day dedup window', () => {
		expect(isValidEmail('ada@analytical.example.com')).toBe(true);
		expect(isValidEmail('not-an-email')).toBe(false);
		expect(isValidLinkedInProfileUrl('https://www.linkedin.com/in/ada-lovelace/')).toBe(true);
		expect(isValidLinkedInProfileUrl('https://www.linkedin.com/company/analytical')).toBe(false);

		const now = new Date('2026-12-25T10:00:00.000Z');
		expect(isWithinDedupWindow('2026-12-10T10:00:00.000Z', DEDUP_WINDOW_DAYS, now)).toBe(true);
		expect(isWithinDedupWindow('2026-11-01T10:00:00.000Z', DEDUP_WINDOW_DAYS, now)).toBe(false);

		const badUrlResult = evaluateIteration4ChannelReadiness(
			makeQaInput({ linkedin_url: 'https://example.com/bad-url' }),
			now,
		);
		expect(badUrlResult.passed).toBe(false);
		expect(badUrlResult.flags).toContain('INVALID_LINKEDIN_URL');
	});

	it('escalates to MANUAL_REVIEW after 3 failed QA iterations and loops to DRAFTING before 3', () => {
		const failingDraft = makeQaInput({
			linkedin_note: 'x'.repeat(305),
			qa_iterations: 0,
		});

		const strike1 = evaluateLeadQA(failingDraft);
		expect(strike1.passed).toBe(false);
		expect(strike1.qaIterations).toBe(1);
		expect(strike1.nextStatus).toBe('DRAFTING');
		expect(strike1.shouldRegenerate).toBe(true);
		expect(strike1.regenerationPromptContext).toContain('Iter 1');

		const strike2 = evaluateLeadQA({ ...failingDraft, qa_iterations: 1 });
		expect(strike2.qaIterations).toBe(2);
		expect(strike2.nextStatus).toBe('DRAFTING');
		expect(strike2.shouldRegenerate).toBe(true);

		const strike3 = evaluateLeadQA({ ...failingDraft, qa_iterations: 2 });
		expect(strike3.qaIterations).toBe(3);
		expect(strike3.nextStatus).toBe('MANUAL_REVIEW');
		expect(strike3.shouldRegenerate).toBe(false);
	});
});

describe('Section 5: Safety Gates (safety-gates.ts)', () => {
	const now = new Date('2026-12-25T10:00:00.000Z');
	const validApproval: HitlApprovalRecord = {
		leadId: 'lead-001',
		approvedBy: 'vgiri@example.com',
		approvedAt: '2026-12-25T09:55:00.000Z',
		scope: 'per-item',
		approvedChannels: ['linkedin', 'email'],
	};

	it('Gate 1 (HITL Approval): blocks unapproved leads and passes explicit approval', () => {
		const staged = makeBaseLead({ status: 'STAGED' });
		expect(checkHitlApprovalGate(staged, validApproval).passed).toBe(false);

		const approved = makeBaseLead({ status: 'APPROVED' });
		expect(checkHitlApprovalGate(approved, null).passed).toBe(false);
		expect(checkHitlApprovalGate(approved, validApproval).passed).toBe(true);
	});

	it('Gate 2 (Rate & Daily Caps): enforces 20/day LinkedIn and 30/day Email caps with jitter', () => {
		expect(DAILY_LINKEDIN_CAP).toBe(20);
		expect(DAILY_EMAIL_CAP).toBe(30);

		const underCap = { ...createDailyUsageCounter(now), linkedinSent: 19, emailSent: 29 };
		expect(checkRateAndDailyCapGate(['linkedin', 'email'], underCap, now).passed).toBe(true);

		const atLinkedInCap = { ...createDailyUsageCounter(now), linkedinSent: 20, emailSent: 10 };
		const liRes = checkRateAndDailyCapGate(['linkedin'], atLinkedInCap, now);
		expect(liRes.passed).toBe(false);
		expect(liRes.flag).toBe('DAILY_LINKEDIN_CAP_REACHED');

		const atEmailCap = { ...createDailyUsageCounter(now), linkedinSent: 5, emailSent: 30 };
		const emRes = checkRateAndDailyCapGate(['email'], atEmailCap, now);
		expect(emRes.passed).toBe(false);
		expect(emRes.flag).toBe('DAILY_EMAIL_CAP_REACHED');

		const jitter = computeRandomizedJitterMs(1000, 5000, () => 0.5);
		expect(jitter).toBeGreaterThanOrEqual(1000);
		expect(jitter).toBeLessThanOrEqual(5000);
	});

	it('Gate 3 (Deduplication Lock): enforces 30-day lock on lead, email, and LinkedIn URL', () => {
		const freshLead = makeBaseLead({ last_contacted_at: null });
		expect(checkDeduplicationGate(freshLead, [], now).passed).toBe(true);

		// Match via normalized LinkedIn URL within 30 days
		const historyMatch = checkDeduplicationGate(
			freshLead,
			[
				{
					leadId: 'other-lead',
					email: 'different@example.com',
					linkedinUrl: 'https://www.linkedin.com/in/ADA-LOVELACE?trk=foo',
					lastContactedAt: '2026-12-15T00:00:00.000Z',
				},
			],
			now,
		);
		expect(historyMatch.passed).toBe(false);
		expect(historyMatch.flag).toBe('DEDUP_LINKEDIN_LOCKED_30D');

		// Expired (> 30 days) should pass
		const expiredHistory = checkDeduplicationGate(
			freshLead,
			[
				{
					leadId: 'other-lead',
					email: freshLead.email,
					lastContactedAt: '2026-11-20T00:00:00.000Z',
				},
			],
			now,
		);
		expect(expiredHistory.passed).toBe(true);
	});

	it('Gate 4 (Credential Isolation): rejects missing refs and inline secrets', () => {
		expect(checkCredentialIsolationGate(VALID_ENV_REFS).passed).toBe(true);

		const leaked = checkCredentialIsolationGate({
			...VALID_ENV_REFS,
			BROWSER_USE_PROFILE_REF: 'li_at=AQEDATokenShouldNeverBeInline',
		});
		expect(leaked.passed).toBe(false);
		expect(leaked.flag).toBe('CREDENTIAL_INLINE_SECRET_DETECTED');
	});

	it('Gate 5 (Kill Switch): detects CAPTCHA, warning banner, and HTTP 401/403/429 and pauses queue', () => {
		expect(detectKillSwitchSignal({ httpStatus: 401 })).toBe('HTTP_401');
		expect(detectKillSwitchSignal({ httpStatus: 403 })).toBe('HTTP_403');
		expect(detectKillSwitchSignal({ httpStatus: 429 })).toBe('HTTP_429');
		expect(
			detectKillSwitchSignal({ pageText: "Let's do a quick security check to continue" }),
		).toBe('CAPTCHA_DETECTED');
		expect(
			detectKillSwitchSignal({ pageText: 'You have reached the weekly invitation limit' }),
		).toBe('LINKEDIN_WARNING_BANNER');

		let ks = createKillSwitchState();
		expect(checkKillSwitchGate(ks).passed).toBe(true);

		ks = triggerKillSwitch(ks, 'HTTP_429', 'Rate limited by upstream', ['lead-001'], now);
		expect(ks.active).toBe(true);
		expect(checkKillSwitchGate(ks).passed).toBe(false);

		const unifiedBlocked = evaluateAllSafetyGates({
			lead: makeBaseLead({ status: 'APPROVED' }),
			approval: validApproval,
			dailyCounter: createDailyUsageCounter(now),
			dedupHistory: [],
			envRefs: VALID_ENV_REFS,
			killSwitchState: ks,
			now,
		});
		expect(unifiedBlocked.allowed).toBe(false);
		expect(unifiedBlocked.blockingGates).toContain('KILL_SWITCH');

		ks = clearKillSwitch();
		const unifiedAllowed = evaluateAllSafetyGates({
			lead: makeBaseLead({ status: 'APPROVED' }),
			approval: validApproval,
			dailyCounter: createDailyUsageCounter(now),
			dedupHistory: [],
			envRefs: VALID_ENV_REFS,
			killSwitchState: ks,
			now,
		});
		expect(unifiedAllowed.allowed).toBe(true);
	});
});

describe('Phase 3: Orchestrator (orchestrator.ts)', () => {
	const fixedNow = new Date('2026-12-25T10:00:00.000Z');
	const validApproval: HitlApprovalRecord = {
		leadId: 'lead-001',
		approvedBy: 'vgiri@example.com',
		approvedAt: '2026-12-25T09:55:00.000Z',
		scope: 'per-item',
		approvedChannels: ['linkedin', 'email'],
	};

	it('retries transient 5xx/429 errors and halts immediately on 401/403 or CAPTCHA', async () => {
		let attempts = 0;
		const sleeps: number[] = [];
		const result = await executeWithRetry(
			async () => {
				attempts += 1;
				if (attempts < 3) {
					throw new OrchestratorError('Transient 503', { httpStatus: 503 });
				}
				return 'ok';
			},
			{ sleep: async (ms) => { sleeps.push(ms); }, rng: () => 0.5 },
		);
		expect(result).toBe('ok');
		expect(attempts).toBe(3);
		expect(sleeps).toHaveLength(2);

		await expect(
			executeWithRetry(async () => {
				throw new OrchestratorError('Unauthorized', { httpStatus: 401 });
			}),
		).rejects.toBeInstanceOf(KillSwitchHaltError);
	});

	it('processes lead through staging, creates Gmail draft, and persists SKIPPED / INVALID_URL early', async () => {
		const stagedCalls: string[] = [];
		const gmailDrafts: string[] = [];
		const store = new InMemoryStateStore();

		const outcome = await processLeadThroughStaging(
			makeBaseLead({ status: 'NEW', draft_subject: null, draft_body: null, linkedin_note: null, qa_score: null }),
			store,
			{
				now: () => fixedNow,
				enrichLead: async () => ({
					urlValid: true,
					contextSnippets: ['Published a post on scaling workflow automation at Analytical Engines'],
				}),
				generateDraft: async () => ({
					draft_subject: 'Quick note on workflow automation',
					draft_body: 'Hi Ada, saw your post on scaling workflow automation at Analytical Engines. Open to a quick 10-minute chat? Reply unsubscribe anytime.',
					linkedin_note: 'Hi Ada, enjoyed your post on scaling workflow automation at Analytical Engines. Would love to connect.',
				}),
				stageToSheet: async (lead) => { stagedCalls.push(`${lead.lead_id}:${lead.status}`); },
				createGmailDraft: async (lead) => { gmailDrafts.push(lead.lead_id); return { draftId: 'draft-1' }; },
			},
		);

		expect(outcome.lead.status).toBe('STAGED');
		expect(outcome.haltedByKillSwitch).toBe(false);
		expect(stagedCalls).toContain('lead-001:STAGED');
		expect(gmailDrafts).toContain('lead-001');

		const invalidCalls: string[] = [];
		const invalidOutcome = await processLeadThroughStaging(
			makeBaseLead({ lead_id: 'lead-bad', linkedin_url: 'https://linkedin.com/company/bad', status: 'NEW' }),
			store,
			{
				now: () => fixedNow,
				enrichLead: async () => { throw new Error('Should not enrich invalid URL'); },
				generateDraft: async () => { throw new Error('Should not draft invalid URL'); },
				stageToSheet: async (lead) => { invalidCalls.push(`${lead.lead_id}:${lead.status}`); },
			},
		);
		expect(invalidOutcome.lead.status).toBe('INVALID_URL');
		expect(invalidCalls).toEqual(['lead-bad:INVALID_URL']);
	});

	it('escalates to MANUAL_REVIEW after 3 failed QA attempts and notifies review task', async () => {
		const store = new InMemoryStateStore();
		let draftCalls = 0;
		const reviewTasks: Array<{ stagedCount: number; manualReviewCount: number }> = [];

		const summary = await processLeadBatch(
			[makeBaseLead({ status: 'NEW', qa_score: null })],
			store,
			{
				now: () => fixedNow,
				enrichLead: async () => ({
					urlValid: true,
					contextSnippets: ['Published a post on scaling workflow automation'],
				}),
				generateDraft: async () => {
					draftCalls += 1;
					return {
						draft_subject: 'Quick note',
						draft_body: 'Hi Ada, open to chat? Unsubscribe anytime.',
						linkedin_note: 'x'.repeat(350),
					};
				},
				createReviewTask: async (s) => { reviewTasks.push(s); },
			},
			'batch-test-1',
		);

		expect(draftCalls).toBe(3);
		expect(summary.manualReview).toHaveLength(1);
		expect(summary.staged).toHaveLength(0);
		expect(reviewTasks[0]?.manualReviewCount).toBe(1);
	});

	it('executes approved lead with jitter, updates SENT in store and sheet, and records dedup', async () => {
		const store = new InMemoryStateStore();
		const sleeps: number[] = [];
		const persisted: string[] = [];
		const sentLi: string[] = [];
		const sentEm: string[] = [];

		const res = await executeApprovedLead(
			makeBaseLead({ status: 'APPROVED' }),
			store,
			{
				now: () => fixedNow,
				sleep: async (ms) => { sleeps.push(ms); },
				rng: () => 0.5,
				enrichLead: async () => ({ urlValid: true, contextSnippets: [] }),
				generateDraft: async () => ({ draft_subject: '', draft_body: '', linkedin_note: '' }),
				sendLinkedInConnection: async (l) => { sentLi.push(l.lead_id); return { ok: true }; },
				sendEmail: async (l) => { sentEm.push(l.lead_id); return { messageId: 'msg-1' }; },
				stageToSheet: async (l) => { persisted.push(`${l.lead_id}:${l.status}`); },
			},
			{ approval: validApproval, envRefs: VALID_ENV_REFS },
		);

		expect(res.executed).toBe(true);
		expect(res.lead.status).toBe('SENT');
		expect(res.jitterAppliedMs).toBeGreaterThanOrEqual(15_000);
		expect(sleeps).toHaveLength(1);
		expect(sentLi).toEqual(['lead-001']);
		expect(sentEm).toEqual(['lead-001']);
		expect(persisted).toEqual(['lead-001:SENT']);

		const dedup = await store.loadDedupIndex();
		expect(dedup).toHaveLength(1);
	});
});

describe('n8n Workflow JSON Integrity (workflow/n8n-workflow.json)', () => {
	const wfPath = path.resolve(process.cwd(), 'workflow/n8n-workflow.json');
	const wfRaw = fs.readFileSync(wfPath, 'utf8');
	const wf = JSON.parse(wfRaw) as {
		nodes: Array<{
			id: string;
			name: string;
			type: string;
			typeVersion: number;
			onError?: string;
			parameters: Record<string, unknown>;
		}>;
		connections: Record<string, { main?: Array<Array<{ node: string; type: string; index: number }>> }>;
	};
	const nodeMap = new Map(wf.nodes.map((n) => [n.name, n]));

	it('contains zero $env references, zero hardcoded secrets, and valid JS syntax in all Code nodes', () => {
		expect(wfRaw).not.toContain('$env.');
		expect(wfRaw).not.toMatch(/sk-[A-Za-z0-9]{16,}/);
		expect(wfRaw).not.toMatch(/li_at\s*=/);

		for (const node of wf.nodes) {
			if (node.type === 'n8n-nodes-base.code') {
				const code = String(node.parameters.jsCode ?? '');
				expect(() => new Function('$input', '$', code)).not.toThrow();
			}
			if (node.type === 'n8n-nodes-base.httpRequest') {
				expect(node.parameters.authentication).not.toBe('none');
				expect(node.parameters.headerParameters).toBeUndefined();
				expect((node.parameters.options as { timeout?: number })?.timeout).toBeGreaterThan(0);
			}
			if (node.type === 'n8n-nodes-base.googleSheets') {
				const doc = node.parameters.documentId as { __rl?: boolean; mode?: string; value?: string };
				const sheet = node.parameters.sheetName as { __rl?: boolean; mode?: string; value?: string };
				expect(doc?.__rl).toBe(true);
				expect(doc?.mode).toBe('id');
				expect(sheet?.__rl).toBe(true);
				expect(sheet?.mode).toBe('name');
			}
		}
	});

	it('has valid graph wiring, error outputs, splitInBatches loop, and strict HITL separation', () => {
		for (const [src, cfg] of Object.entries(wf.connections)) {
			expect(nodeMap.has(src)).toBe(true);
			for (const branch of cfg.main ?? []) {
				for (const edge of branch) {
					expect(nodeMap.has(edge.node)).toBe(true);
				}
			}
		}

		// Every continueErrorOutput node must wire main[1]
		for (const node of wf.nodes) {
			if (node.onError === 'continueErrorOutput') {
				const errBranch = wf.connections[node.name]?.main?.[1] ?? [];
				expect(errBranch.length).toBeGreaterThan(0);
			}
		}

		// SplitInBatches v3: main[0] is done (Notify), main[1] is loop (Enrichment)
		const batchOut = wf.connections['Batch of 10 Leads']?.main ?? [];
		expect(batchOut[0]?.[0]?.node).toBe('HITL Notify: Google Tasks');
		expect(batchOut[1]?.[0]?.node).toBe('Enrichment: Browser Use Live Session');

		// HITL Notify must NOT auto-trigger reading/executing APPROVED rows
		expect(wf.connections['HITL Notify: Google Tasks']).toBeUndefined();

		// Non-staged leads (MANUAL_REVIEW / INVALID_URL / SKIPPED) must NOT reach Gmail Create Draft
		expect(wf.connections['QA Retry (<3) or Escalate?']?.main?.[1]?.[0]?.node).toBe(
			'Persist Non-Staged Lead (No Draft)',
		);

		// Issue 1: All Safety Gates Passed? main[0] preserved; main[1] records & notifies blocked leads
		const gateOut = wf.connections['All Safety Gates Passed?']?.main ?? [];
		expect(gateOut[0]?.[0]?.node).toBe('Apply Randomized Jitter (15-90s)');
		expect(gateOut[1]?.[0]?.node).toBe('Build Blocked Lead Payload');
		expect(wf.connections['Build Blocked Lead Payload']?.main?.[0]?.[0]?.node).toBe(
			'Should Record Blocked Lead?',
		);
		expect(wf.connections['Should Record Blocked Lead?']?.main?.[0]?.[0]?.node).toBe(
			'Persist Blocked Lead',
		);
		expect(wf.connections['Should Record Blocked Lead?']?.main?.[1]?.[0]?.node).toBe(
			'Ignore Non-Approved Sheet Row',
		);
		expect(wf.connections['Persist Blocked Lead']?.main?.[0]?.[0]?.node).toBe(
			'Notify Blocked Lead (Google Tasks)',
		);
		expect(wf.connections['Persist Blocked Lead']?.main?.[1]?.[0]?.node).toBe(
			'Alert Blocked Lead Write Error',
		);

		// Issue 2: Entry-point Pre-Flight Kill Switch gate on both triggers
		expect(wf.connections['Daily Schedule Trigger']?.main?.[0]?.[0]?.node).toBe(
			'Pre-Flight: Read Kill Switch (Prep)',
		);
		expect(wf.connections['Kill Switch Active? (Prep)']?.main?.[0]?.[0]?.node).toBe(
			'Pre-Flight Exit: Paused (Prep)',
		);
		expect(wf.connections['Kill Switch Active? (Prep)']?.main?.[1]?.[0]?.node).toBe(
			'Ingestion: Sheets Read',
		);
		expect(wf.connections['Manual Execute Approved Leads']?.main?.[0]?.[0]?.node).toBe(
			'Pre-Flight: Read Kill Switch (Exec)',
		);
		expect(wf.connections['Kill Switch Active? (Exec)']?.main?.[0]?.[0]?.node).toBe(
			'Pre-Flight Exit: Paused (Exec)',
		);
		expect(wf.connections['Kill Switch Active? (Exec)']?.main?.[1]?.[0]?.node).toBe(
			'HITL Read Approved Rows from Sheet',
		);

		// Issue 2: Persistent Kill Switch write -> Alert -> Stop and Error halt
		expect(wf.connections['Kill Switch: Pause Queue']?.main?.[0]?.[0]?.node).toBe(
			'Persist Kill Switch State',
		);
		expect(wf.connections['Persist Kill Switch State']?.main?.[0]?.[0]?.node).toBe(
			'Kill Switch: Alert Google Tasks',
		);
		expect(wf.connections['Persist Kill Switch State']?.main?.[1]?.[0]?.node).toBe(
			'Kill Switch: Alert Google Tasks',
		);
		expect(wf.connections['Kill Switch: Alert Google Tasks']?.main?.[0]?.[0]?.node).toBe(
			'Halt Execution: Kill Switch',
		);
		expect(nodeMap.get('Halt Execution: Kill Switch')?.type).toBe('n8n-nodes-base.stopAndError');
	});

	it('has unique node IDs/names, valid cross-node references, and working blocked/kill-switch JS logic', () => {
		const ids = wf.nodes.map((n) => n.id);
		const names = wf.nodes.map((n) => n.name);
		expect(new Set(ids).size).toBe(ids.length);
		expect(new Set(names).size).toBe(names.length);

		// Every $('Node Name') reference in JSON must point to a real node name
		const refRegex = /\$\('([^']+)'\)/g;
		for (const match of wfRaw.matchAll(refRegex)) {
			expect(nodeMap.has(match[1])).toBe(true);
		}

		// Execute Build Blocked Lead Payload JS logic
		const buildBlockedCode = String(nodeMap.get('Build Blocked Lead Payload')?.parameters.jsCode ?? '');
		const runBlocked = new Function('$input', '$now', '$workflow', '$execution', buildBlockedCode);

		const approvedBlocked = runBlocked(
			{
				item: {
					json: {
						lead_id: 'lead-b1',
						name: 'Grace Hopper',
						email: 'grace@example.com',
						linkedin_url: 'https://www.linkedin.com/in/grace-hopper',
						status: 'APPROVED',
						approved_by: '',
						approved_at: 'bad-date',
						safety_flags: '[]',
						blocking_gates: ['MISSING_APPROVED_BY', 'INVALID_APPROVED_AT', 'DAILY_LINKEDIN_CAP_REACHED'],
						daily_li_used: 20,
						daily_li_cap: 20,
					},
				},
			},
			{ toISO: () => '2026-12-30T05:00:00.000Z' },
			{ id: '4zALfHbNP4TjGaQ5' },
			{ id: 'exec-99' },
		) as { json: Record<string, unknown> };

		expect(approvedBlocked.json.status).toBe('MANUAL_REVIEW');
		expect(approvedBlocked.json.should_record_blocked).toBe(true);
		expect(approvedBlocked.json.blocked_reasons).toHaveLength(3);
		expect(String(approvedBlocked.json.blocked_reason_summary)).toContain('20/20 UTC');
		expect(approvedBlocked.json.workflow_id).toBe('4zALfHbNP4TjGaQ5');
		expect(approvedBlocked.json.execution_id).toBe('exec-99');

		const historicalSent = runBlocked(
			{
				item: {
					json: {
						lead_id: 'lead-sent',
						status: 'SENT',
						blocking_gates: ['NOT_APPROVED', 'DEDUP_LOCKED_30D'],
					},
				},
			},
			{ toISO: () => '2026-12-30T05:00:00.000Z' },
			{ id: '4zALfHbNP4TjGaQ5' },
			{ id: 'exec-99' },
		) as { json: Record<string, unknown> };
		expect(historicalSent.json.should_record_blocked).toBe(false);

		// Execute Kill Switch: Pause Queue JS logic (multi-item + redaction + recursion guard)
		const ksCode = String(nodeMap.get('Kill Switch: Pause Queue')?.parameters.jsCode ?? '');
		const runKs = new Function('$input', '$now', '$execution', ksCode);
		const ksOut = runKs(
			{
				all: () => [
					{ json: { lead_id: 'l-1', error: { message: 'HTTP 429 Bearer secretToken123' } } },
					{ json: { lead_id: 'l-2', error: { message: 'Rate limited' } } },
				],
			},
			{ toISO: () => '2026-12-30T05:00:00.000Z' },
			{ id: 'exec-100' },
		) as Array<{ json: Record<string, unknown> }>;

		expect(ksOut).toHaveLength(1);
		expect(ksOut[0].json.key).toBe('kill_switch');
		expect(ksOut[0].json.kill_switch_active).toBe(true);
		expect(ksOut[0].json.signal).toBe('HTTP_429');
		expect(ksOut[0].json.manual_reset_required).toBe(true);
		expect(ksOut[0].json.affected_lead_ids).toBe('l-1,l-2');
		expect(String(ksOut[0].json.reason)).not.toContain('secretToken123');
		expect(String(ksOut[0].json.reason)).toContain('[REDACTED]');

		const ksLoop = runKs(
			{ all: () => [{ json: { error: { message: 'KILL_SWITCH_TRIPPED: HTTP_429' } } }] },
			{ toISO: () => '2026-12-30T05:00:00.000Z' },
			{ id: 'exec-101' },
		) as Array<{ json: Record<string, unknown> }>;
		expect(ksLoop).toEqual([]);
	});
});
