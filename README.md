# LinkedIn Automation — HITL-Gated LinkedIn & Email AI Outreach

Human-in-the-loop (HITL) gated LinkedIn & Email AI outreach automation system built for **n8n** and **TypeScript**. Includes a deterministic state machine, 4-iteration QA protocol, 5 safety gates, an importable n8n workflow (`workflow/n8n-workflow.json`), unit/integrity tests, and Playwright browser smoke tests.

## About & Required External Keys

Anyone cloning this repository must configure **their own** external credentials and endpoint URLs inside **n8n UI -> Credentials** (never commit API keys, OAuth tokens, passwords, or LinkedIn cookies like `li_at` / `JSESSIONID`).

### 1. Required n8n Credentials (5 total, across 19 nodes)

| # | Credential Type in n8n UI | What You Need | Nodes to Bind |
| :--- | :--- | :--- | :--- |
| 1 | **Google Sheets OAuth2 API** (`googleSheetsOAuth2Api`) | Google Cloud OAuth2 Client ID & Secret with **Google Sheets API** enabled | All **10** Google Sheets nodes (`Pre-Flight: Read Kill Switch (Prep)`, `Ingestion: Sheets Read`, `Persist Pre-Check Skipped / Invalid`, `HITL Stage: Update Sheet`, `Persist Non-Staged Lead (No Draft)`, `Pre-Flight: Read Kill Switch (Exec)`, `HITL Read Approved Rows from Sheet`, `Persist Blocked Lead`, `Persist State: SENT`, `Persist Kill Switch State`) |
| 2 | **Gmail OAuth2** (`gmailOAuth2`) | Google Cloud OAuth2 Client ID & Secret with **Gmail API** enabled | Both **2** Gmail nodes (`HITL Stage: Gmail Create Draft`, `Execution: Gmail Send`) |
| 3 | **Google Tasks OAuth2 API** (`googleTasksOAuth2Api`) | Google Cloud OAuth2 Client ID & Secret with **Google Tasks API** enabled | All **4** Google Tasks nodes (`HITL Notify: Google Tasks`, `Notify Blocked Lead (Google Tasks)`, `Alert Blocked Lead Write Error`, `Kill Switch: Alert Google Tasks`) |
| 4 | **Bearer Auth** (`httpBearerAuth`) | OpenAI-compatible LLM API key (e.g., OpenAI, OpenRouter, Groq, Together) — paste the **raw key only** | `Drafting: Personalization LLM` |
| 5 | **Header Auth** (`httpHeaderAuth`) | API key header (e.g., `X-API-Key` or `Authorization`) for your Browser Use / LinkedIn live-session HTTP bridge | `Enrichment: Browser Use Live Session`, `Execution: LinkedIn Send` |

### 2. Required Placeholder Values in the n8n Workflow

After importing `workflow/n8n-workflow.json`, replace these placeholders inside the n8n node fields:

| Placeholder | Replace With | Where |
| :--- | :--- | :--- |
| `REPLACE_WITH_OUTREACH_SHEET_ID` | Spreadsheet ID (the string between `/d/` and `/edit` in your Google Sheet URL) | All **10** Google Sheets nodes (`Document` -> `By ID`) |
| `https://REPLACE_WITH_LLM_ENDPOINT/v1/chat/completions` | Your OpenAI-compatible chat completions endpoint (e.g., `https://api.openai.com/v1/chat/completions`) | `Drafting: Personalization LLM` |
| `REPLACE_WITH_MODEL_ID` | A JSON-mode-capable model ID (e.g., `gpt-4o-mini`) | `Drafting: Personalization LLM` |
| `https://REPLACE_WITH_BROWSER_USE_ENDPOINT` | Base URL of your live-session bridge exposing `POST /enrich` and `POST /execute` (see [workflow/skill-bindings.md](workflow/skill-bindings.md)) | `Enrichment: Browser Use Live Session`, `Execution: LinkedIn Send` |

### 3. Optional Environment Variables (Local Playwright Smoke Tests)

Copy `.env.example` to `.env` if running live browser smoke tests locally:

- `LINKEDIN_STORAGE_STATE` — Path to a Playwright `storageState.json` authenticated session
- `TEST_LINKEDIN_PROFILE_URL` — Valid public profile URL for read-only smoke test
- `TEST_SAFE_CONNECT_URL` — Safe internal/test profile URL (Connect modal is filled and cancelled, never sent)
- `TEST_INVALID_URL` — Non-existent profile URL for graceful 404 verification
- `AUDIT_ARTIFACT_DIR` — Output directory for audit screenshots and JSON logs (default `./tests/artifacts`)

## Repository Structure

- `workflow/` — `n8n-workflow.json` (ready to import), `orchestrator.ts`, `safety-gates.ts`, and `skill-bindings.md`
- `schema/` — `lead-record.schema.json`, `state-machine.md`, and `state-machine.ts`
- `prompts/` — `personalization-drafting.md`, `qa-protocol.md`, `daily-digest.md`, and `qa-evaluator.ts`
- `tests/` — `qa-and-safety.test.ts`, `linkedin-browser-smoke.spec.ts`, and `live-browser-test-plan.md`

## Quick Start

1. **Clone & install dependencies:**
   ```bash
   git clone https://github.com/vgiridhar07-boop/LinkedIn-Automation.git
   cd LinkedIn-Automation
   npm install
   ```
2. **Create two tabs in your Google Sheet (`Leads` and `System_State`):**
   - **`Leads` tab — exact Row 1 headers:**
     ```text
     lead_id | name | company | role | linkedin_url | email | context_snippets | channel_preference | status | draft_subject | draft_body | linkedin_note | qa_score | safety_flags | last_contacted_at | qa_iterations | updated_at | approved_by | approved_at | blocked_reasons | blocked_reason_summary | blocked_at | workflow_id | execution_id
     ```
   - **`System_State` tab — Row 1 headers + Row 2 initial state (for persistent kill switch):**
     ```text
     key | kill_switch_active | reason | signal | triggered_at | triggered_by_execution_id | manual_reset_required | updated_at
     kill_switch | false | | | | | false |
     ```
3. **Import `workflow/n8n-workflow.json` into n8n:**
   - Open your n8n instance -> create a new workflow -> `...` -> **Import from File...** -> select `workflow/n8n-workflow.json`.
   - Keep **Active** OFF while configuring.
   - Create and bind the 5 credentials above, replace all placeholders, and save.
4. **Verify safely (HITL two-phase execution):**
   - Run **Execute workflow from Daily Schedule Trigger** to enrich, draft, run 4-iteration QA, stage `STAGED` rows in Sheets, create Gmail Drafts, and create a Google Task review reminder (**zero sends**).
   - In Google Sheets, review drafts and set `status=APPROVED`, `approved_by=<email>`, and `approved_at=<ISO timestamp>` for rows you approve.
   - Manually trigger **Manual Execute Approved Leads** to enforce Safety Gates 1–5 (approval, daily caps `20` LinkedIn / `30` Email, 30-day dedup, inline-secret scan, kill switch), apply randomized `15–90 s` jitter, send approved channels, and mark `SENT`.

## Local Tests & Verification

- Typecheck:
  ```bash
  npm run typecheck
  ```
- Unit, state-machine, QA, safety-gate, orchestrator, and n8n workflow JSON integrity tests:
  ```bash
  npm test
  ```
- Live LinkedIn browser smoke tests (requires `LINKEDIN_STORAGE_STATE`):
  ```bash
  npm run test:browser
  ```

## Safety Architecture

- **No auto-sending:** `Daily Schedule Trigger` and `Manual Execute Approved Leads` are strictly separated.
- **No `MANUAL_REVIEW` draft leak:** Failed QA drafts after 3 retries escalate to `MANUAL_REVIEW` without creating Gmail drafts.
- **Daily caps & jitter:** Enforces LinkedIn `<= 20/day` and Email `<= 30/day` (UTC) from Sheet history with `15–90 s` randomized wait before sending.
- **30-day deduplication:** Blocks duplicate outreach by `lead_id`, normalized `email`, or normalized `linkedin_url`.
- **Blocked-lead audit & alerting:** `All Safety Gates Passed?` `false` (`main[1]`) computes all failed gate reasons, upserts blocked `APPROVED` leads into `Leads` (`onError` -> write-error alert), and sends a Google Tasks review notification without halting passing leads.
- **Kill switch (persistent):** Error trigger and `onError: continueErrorOutput` on external nodes persist `System_State.kill_switch_active = true` (`manual_reset_required = true`), send one consolidated Google Tasks alert, and halt the active run via `Stop and Error`. Both entry triggers check `System_State` before any lead fetch or API call and exit cleanly via `NoOp` while paused.
- **Credential isolation:** Zero `$env` secrets or inline tokens inside workflow JSON.
