# Live Browser Testing Plan (LinkedIn Automation)

This document defines the 5-step live browser verification plan for the LinkedIn outreach automation. All browser tests use an authenticated session via environment-configured storage state or persistent browser profile. Never hardcode passwords, cookies, or session tokens.

## Prerequisites

Set the following environment variables before running the live smoke suite:

- `LINKEDIN_STORAGE_STATE`: Path to a Playwright `storageState.json` file (optional if using a pre-authenticated `browser_use` profile).
- `TEST_LINKEDIN_PROFILE_URL`: Valid LinkedIn profile URL for the read-only smoke test (defaults to a public test profile URL).
- `TEST_SAFE_CONNECT_URL`: Safe internal/test LinkedIn profile URL for draft staging (never send; modal is cancelled).
- `TEST_INVALID_URL`: Non-existent LinkedIn profile URL (defaults to `https://www.linkedin.com/in/nonexistent-profile-404-test-999999/`).
- `AUDIT_ARTIFACT_DIR`: Directory for audit screenshots and JSON logs (defaults to `./tests/artifacts`).

## 5-Step Verification Protocol

### Step 1: Session Check
- **Goal**: Confirm the browser session is authenticated and free of security challenges.
- **Action**: Navigate to `https://www.linkedin.com/feed/`.
- **Assertions**:
  - Final URL does not match `/login`, `/uas/login`, `/authwall`, or `/checkpoint/`.
  - No CAPTCHA iframe, security challenge heading, or account-restriction warning banner is visible.
  - Primary feed or global navigation (`nav.global-nav` or `[data-test-global-nav]`) renders within 10 seconds.
- **Kill Switch**: If any challenge, CAPTCHA, or HTTP 401/403/429 response occurs, immediately log `PAUSED_KILL_SWITCH` and abort the run.

### Step 2: Read-Only Smoke Test
- **Goal**: Verify profile data extraction works within the latency budget.
- **Action**: Open `TEST_LINKEDIN_PROFILE_URL`.
- **Assertions**:
  - Profile name (`h1`) and headline (`div.text-body-medium`) load and contain non-empty text within 10,000 ms.
  - No write action is performed.

### Step 3: Draft Staging Test (HITL Safe)
- **Goal**: Verify the Connect -> Add a note flow stages a valid draft without sending.
- **Action**:
  1. Open `TEST_SAFE_CONNECT_URL`.
  2. Click the **Connect** button (or **More** -> **Connect** if nested).
  3. Click **Add a note** in the invitation modal.
  4. Populate `#custom-message` (or `textarea[name="message"]`) with a test note (`<= 300` characters).
  5. Read the character counter / textarea value and assert length `<= 300`.
  6. Capture the audit screenshot (Step 5) before closing.
  7. Click **Dismiss** / **Cancel** to close the modal without sending.
- **Safety Guarantee**: Never click **Send**. Attach a network listener to assert zero `POST` requests to LinkedIn invitation-send endpoints.

### Step 4: Error Path Test (`INVALID_URL`)
- **Goal**: Verify broken or 404 profile URLs skip gracefully without crashing the batch.
- **Action**: Navigate to `TEST_INVALID_URL`.
- **Assertions**:
  - Detect HTTP 404 or LinkedIn "This page doesn’t exist" / "Profile not found" DOM state.
  - Return structured status `INVALID_URL` and continue cleanly without throwing an unhandled exception.

### Step 5: Audit Artifact
- **Goal**: Produce a verifiable audit trail for every staged draft.
- **Action**:
  - Save a PNG screenshot of the staged Connect + Add a note modal (`audit-staged-modal-<timestamp>.png`).
  - Write a JSON audit record (`audit-log-<timestamp>.json`) containing:
    - `url`: Target profile URL
    - `timestamp`: ISO-8601 UTC timestamp
    - `domVerificationResult`: Boolean and selector checks (`nameLoaded`, `headlineLoaded`, `modalVisible`, `noteLengthValid`, `cancelledWithoutSend`)
    - `characterCount`: Exact character count of the staged note
    - `screenshotPath`: Relative/absolute path to the captured PNG
    - `status`: Result status (`STAGED_CANCELLED`, `INVALID_URL`, or `PAUSED_KILL_SWITCH`)

## Execution Commands

Run with Playwright (requires `LINKEDIN_STORAGE_STATE` for live authenticated runs):

```bash
npx playwright test tests/linkedin-browser-smoke.spec.ts
```

When using the `browser_use` skill instead of Playwright CLI, execute the same 5 steps sequentially in the active authenticated browser session and save the screenshot and JSON log to `AUDIT_ARTIFACT_DIR`.
