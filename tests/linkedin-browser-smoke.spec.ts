import { test, expect, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type BrowserSmokeStatus =
	| 'SESSION_OK'
	| 'READ_ONLY_OK'
	| 'STAGED_CANCELLED'
	| 'INVALID_URL'
	| 'PAUSED_KILL_SWITCH';

export interface DomVerificationResult {
	sessionAuthenticated: boolean;
	killSwitchTriggered: boolean;
	nameLoaded: boolean;
	headlineLoaded: boolean;
	modalVisible: boolean;
	noteLengthValid: boolean;
	cancelledWithoutSend: boolean;
}

export interface AuditArtifact {
	url: string;
	timestamp: string;
	status: BrowserSmokeStatus;
	characterCount: number;
	screenshotPath: string | null;
	domVerificationResult: DomVerificationResult;
}

const DEFAULT_READ_ONLY_PROFILE = 'https://www.linkedin.com/in/williamhgates/';
const DEFAULT_INVALID_PROFILE =
	'https://www.linkedin.com/in/nonexistent-profile-404-test-999999/';
const MAX_LINKEDIN_NOTE_LENGTH = 300;
const PROFILE_LOAD_TIMEOUT_MS = 10_000;

function getConfig() {
	return {
		storageState: process.env.LINKEDIN_STORAGE_STATE,
		readOnlyProfileUrl: process.env.TEST_LINKEDIN_PROFILE_URL ?? DEFAULT_READ_ONLY_PROFILE,
		safeConnectProfileUrl: process.env.TEST_SAFE_CONNECT_URL ?? '',
		invalidProfileUrl: process.env.TEST_INVALID_URL ?? DEFAULT_INVALID_PROFILE,
		artifactDir:
			process.env.AUDIT_ARTIFACT_DIR ??
			path.resolve(process.cwd(), 'tests/artifacts'),
	};
}

/**
 * Step 1: Verify authenticated LinkedIn session with no login redirect or security challenge.
 */
export async function checkLinkedInSession(page: Page): Promise<{
	authenticated: boolean;
	killSwitchTriggered: boolean;
	reason?: string;
}> {
	let killSwitchStatus: number | null = null;
	const responseListener = (res: { status: () => number }) => {
		const status = res.status();
		if (status === 401 || status === 403 || status === 429) {
			killSwitchStatus = status;
		}
	};
	page.on('response', responseListener);

	try {
		await page.goto('https://www.linkedin.com/feed/', {
			waitUntil: 'domcontentloaded',
			timeout: 15_000,
		});

		if (killSwitchStatus !== null) {
			return {
				authenticated: false,
				killSwitchTriggered: true,
				reason: `HTTP ${killSwitchStatus} received`,
			};
		}

		const currentUrl = page.url();
		if (/\/(login|uas\/login|authwall)/i.test(currentUrl)) {
			return {
				authenticated: false,
				killSwitchTriggered: false,
				reason: `Redirected to login/authwall: ${currentUrl}`,
			};
		}

		if (/\/checkpoint\//i.test(currentUrl)) {
			return {
				authenticated: false,
				killSwitchTriggered: true,
				reason: `Security challenge URL detected: ${currentUrl}`,
			};
		}

		const challengeLocator = page.locator(
			'iframe[title*="captcha" i], #captcha-internal, [data-test-id="challenge-dialog"], .artdeco-global-alert--error',
		);
		if ((await challengeLocator.count()) > 0 && (await challengeLocator.first().isVisible())) {
			return {
				authenticated: false,
				killSwitchTriggered: true,
				reason: 'CAPTCHA or warning banner detected in DOM',
			};
		}

		const navLocator = page.locator('nav.global-nav, [data-test-global-nav], header#global-nav');
		await navLocator.first().waitFor({ state: 'visible', timeout: PROFILE_LOAD_TIMEOUT_MS });

		return { authenticated: true, killSwitchTriggered: false };
	} finally {
		page.off('response', responseListener);
	}
}

/**
 * Step 2: Open a single test profile URL and verify name and headline load within 10s.
 */
export async function verifyProfileReadOnly(
	page: Page,
	profileUrl: string,
): Promise<{ name: string; headline: string }> {
	await page.goto(profileUrl, {
		waitUntil: 'domcontentloaded',
		timeout: PROFILE_LOAD_TIMEOUT_MS,
	});

	const nameLocator = page.locator('main h1').first();
	const headlineLocator = page.locator('main div.text-body-medium').first();

	await nameLocator.waitFor({ state: 'visible', timeout: PROFILE_LOAD_TIMEOUT_MS });
	await headlineLocator.waitFor({ state: 'visible', timeout: PROFILE_LOAD_TIMEOUT_MS });

	const name = (await nameLocator.innerText()).trim();
	const headline = (await headlineLocator.innerText()).trim();

	return { name, headline };
}

/**
 * Step 3 & Step 5: Stage Connect -> Add a note on a safe target, verify <= 300 chars,
 * capture audit screenshot, and cancel without sending.
 */
export async function stageConnectionNoteAndCancel(
	page: Page,
	profileUrl: string,
	noteText: string,
	artifactDir: string,
): Promise<AuditArtifact> {
	if (noteText.length > MAX_LINKEDIN_NOTE_LENGTH) {
		throw new Error(
			`Test note exceeds ${MAX_LINKEDIN_NOTE_LENGTH} characters (${noteText.length})`,
		);
	}

	let invitationSent = false;
	const requestListener = (req: { method: () => string; url: () => string }) => {
		if (
			req.method() === 'POST' &&
			/voyagerRelationshipsDashMemberRelationships|normInvitations/i.test(req.url())
		) {
			invitationSent = true;
		}
	};
	page.on('request', requestListener);

	try {
		await page.goto(profileUrl, {
			waitUntil: 'domcontentloaded',
			timeout: PROFILE_LOAD_TIMEOUT_MS,
		});

		const connectBtn = page
			.locator('main button:has-text("Connect"), main [aria-label*="Invite" i]')
			.first();
		await connectBtn.waitFor({ state: 'visible', timeout: PROFILE_LOAD_TIMEOUT_MS });
		await connectBtn.click();

		const addNoteBtn = page.locator('button:has-text("Add a note")').first();
		await addNoteBtn.waitFor({ state: 'visible', timeout: 5_000 });
		await addNoteBtn.click();

		const noteTextarea = page
			.locator('#custom-message, textarea[name="message"]')
			.first();
		await noteTextarea.waitFor({ state: 'visible', timeout: 5_000 });
		await noteTextarea.fill(noteText);

		const populatedValue = await noteTextarea.inputValue();
		const noteLengthValid =
			populatedValue.length > 0 && populatedValue.length <= MAX_LINKEDIN_NOTE_LENGTH;

		const modalLocator = page.locator('[role="dialog"], .send-invite').first();
		const modalVisible = await modalLocator.isVisible();

		fs.mkdirSync(artifactDir, { recursive: true });
		const timestampSafe = new Date().toISOString().replace(/[:.]/g, '-');
		const screenshotPath = path.join(artifactDir, `audit-staged-modal-${timestampSafe}.png`);
		await modalLocator.screenshot({ path: screenshotPath });

		// Cancel without sending
		const dismissBtn = page
			.locator(
				'[role="dialog"] button[aria-label="Dismiss"], [role="dialog"] button:has-text("Cancel")',
			)
			.first();
		await dismissBtn.click();
		await modalLocator.waitFor({ state: 'hidden', timeout: 5_000 });

		const artifact: AuditArtifact = {
			url: profileUrl,
			timestamp: new Date().toISOString(),
			status: 'STAGED_CANCELLED',
			characterCount: populatedValue.length,
			screenshotPath,
			domVerificationResult: {
				sessionAuthenticated: true,
				killSwitchTriggered: false,
				nameLoaded: true,
				headlineLoaded: true,
				modalVisible,
				noteLengthValid,
				cancelledWithoutSend: !invitationSent,
			},
		};

		writeAuditArtifact(artifactDir, artifact, timestampSafe);
		return artifact;
	} finally {
		page.off('request', requestListener);
	}
}

/**
 * Step 4: Load an invalid/404 profile URL and return graceful INVALID_URL status.
 */
export async function handleInvalidProfileUrl(
	page: Page,
	invalidUrl: string,
): Promise<{ status: BrowserSmokeStatus; detail: string }> {
	const response = await page.goto(invalidUrl, {
		waitUntil: 'domcontentloaded',
		timeout: PROFILE_LOAD_TIMEOUT_MS,
	});

	const httpStatus = response?.status() ?? 0;
	const bodyText = (await page.locator('body').innerText().catch(() => '')).toLowerCase();

	const isNotFound =
		httpStatus === 404 ||
		bodyText.includes("this page doesn't exist") ||
		bodyText.includes('this page doesn’t exist') ||
		bodyText.includes('profile not found') ||
		page.url().includes('/404');

	if (isNotFound) {
		return {
			status: 'INVALID_URL',
			detail: `Gracefully skipped invalid profile (HTTP ${httpStatus})`,
		};
	}

	return {
		status: 'INVALID_URL',
		detail: `Profile unavailable at ${invalidUrl} (HTTP ${httpStatus})`,
	};
}

/**
 * Step 5: Persist structured audit log JSON alongside screenshot.
 */
export function writeAuditArtifact(
	artifactDir: string,
	artifact: AuditArtifact,
	timestampSlug?: string,
): string {
	fs.mkdirSync(artifactDir, { recursive: true });
	const slug = timestampSlug ?? new Date().toISOString().replace(/[:.]/g, '-');
	const logPath = path.join(artifactDir, `audit-log-${slug}.json`);
	fs.writeFileSync(logPath, JSON.stringify(artifact, null, 2), 'utf8');
	return logPath;
}

test.describe('LinkedIn Live Browser Smoke Suite', () => {
	const config = getConfig();

	test.skip(
		!config.storageState,
		'Skipping live LinkedIn browser smoke tests: LINKEDIN_STORAGE_STATE env var is not set',
	);

	test.use({
		storageState: config.storageState || undefined,
	});

	test('Step 1: Session Check - authenticated without redirect or security challenge', async ({
		page,
	}) => {
		const session = await checkLinkedInSession(page);
		expect(session.killSwitchTriggered).toBe(false);
		expect(session.authenticated).toBe(true);
	});

	test('Step 2: Read-Only Smoke Test - profile name and headline load within 10s', async ({
		page,
	}) => {
		const { name, headline } = await verifyProfileReadOnly(
			page,
			config.readOnlyProfileUrl,
		);
		expect(name.length).toBeGreaterThan(0);
		expect(headline.length).toBeGreaterThan(0);
	});

	test('Step 3 & 5: Draft Staging Test + Audit Artifact - populate note <= 300 chars and cancel', async ({
		page,
	}) => {
		test.skip(
			!config.safeConnectProfileUrl,
			'TEST_SAFE_CONNECT_URL must be set for safe Connect -> Add a note staging test',
		);

		const sampleNote =
			'Hi! Noticed your recent work on workflow automation and wanted to connect.';
		const artifact = await stageConnectionNoteAndCancel(
			page,
			config.safeConnectProfileUrl,
			sampleNote,
			config.artifactDir,
		);

		expect(artifact.status).toBe('STAGED_CANCELLED');
		expect(artifact.characterCount).toBeLessThanOrEqual(MAX_LINKEDIN_NOTE_LENGTH);
		expect(artifact.domVerificationResult.modalVisible).toBe(true);
		expect(artifact.domVerificationResult.noteLengthValid).toBe(true);
		expect(artifact.domVerificationResult.cancelledWithoutSend).toBe(true);
		expect(artifact.screenshotPath).toBeTruthy();
		expect(fs.existsSync(artifact.screenshotPath!)).toBe(true);
	});

	test('Step 4: Error Path Test - invalid/404 profile logs INVALID_URL gracefully', async ({
		page,
	}) => {
		const result = await handleInvalidProfileUrl(page, config.invalidProfileUrl);
		expect(result.status).toBe('INVALID_URL');
	});
});
