# Skill Bindings & Tool Contracts (Section 4)

All external integrations are bound strictly through credential-store or environment-variable references. Never hardcode passwords, OAuth refresh tokens, cookies (`li_at`, `JSESSIONID`), or API keys in workflow definitions or scripts.

---

## 1. `gmail.listThreads` / `gmail.searchThreads`

**Purpose:** Pre-enrichment and pre-execution deduplication check against existing Gmail conversation history.

- **Credential Ref:** `N8N_GMAIL_CREDENTIAL_ID` (`n8n-credentials://google-gmail-oauth2`)
- **Input Contract:**
  ```json
  {
    "userId": "me",
    "q": "to:alex.rivera@acme.io OR from:alex.rivera@acme.io newer_than:30d",
    "maxResults": 10,
    "includeSpamTrash": false
  }
  ```
- **Output Contract:**
  ```json
  {
    "threads": [
      {
        "id": "18f3a9b2c1d0e4f5",
        "snippet": "Thanks for reaching out...",
        "historyId": "994120"
      }
    ],
    "resultSizeEstimate": 1
  }
  ```
- **Error Handling:**
  - `401` / `403`: Immediate halt -> trigger Kill Switch (`HTTP_401` / `HTTP_403`).
  - `429` / `5xx`: Exponential backoff retry (up to 3 attempts); if exhausted, pause item/queue.

---

## 2. `gmail.createDraft`

**Purpose:** Stage QA-passed email drafts in Gmail for human review (HITL Gate). Never calls `gmail.send` before `APPROVED` status and explicit human approval.

- **Credential Ref:** `N8N_GMAIL_CREDENTIAL_ID` (`n8n-credentials://google-gmail-oauth2`)
- **Input Contract:**
  ```json
  {
    "userId": "me",
    "to": "alex.rivera@acme.io",
    "subject": "Quick question on Acme's Q4 platform rollout",
    "bodyText": "Hi Alex,\n\nSaw your note on...",
    "leadId": "lead_001",
    "headers": {
      "X-Outreach-Lead-Id": "lead_001",
      "X-Outreach-QA-Score": "5"
    }
  }
  ```
- **Output Contract:**
  ```json
  {
    "draftId": "r-8123456789012345678",
    "message": {
      "id": "18f3aa1122334455",
      "threadId": "18f3aa1122334455",
      "labelIds": ["DRAFT"]
    }
  }
  ```
- **Error Handling:**
  - `400` (invalid recipient): Transition lead to `MANUAL_REVIEW` with `INVALID_EMAIL` flag.
  - `401` / `403`: Immediate halt -> trigger Kill Switch.
  - `429` / `5xx`: Exponential backoff retry (max 3).

---

## 3. `sheets.read` / `sheets.writeValues`

**Purpose:** Lead ingestion source, per-item state persistence, and HITL staging/approval queue.

- **Credential Ref:** `N8N_SHEETS_CREDENTIAL_ID` (`n8n-credentials://google-sheets-oauth2`)
- **Sheet Config Ref:** `OUTREACH_SHEET_ID` (env var)

### `sheets.read`
- **Input Contract:**
  ```json
  {
    "spreadsheetId": "${OUTREACH_SHEET_ID}",
    "range": "Leads!A2:Q500",
    "valueRenderOption": "UNFORMATTED_VALUE"
  }
  ```
- **Output Contract:**
  ```json
  {
    "range": "Leads!A2:Q500",
    "majorDimension": "ROWS",
    "values": [
      [
        "lead_001",
        "Alex Rivera",
        "Acme Corp",
        "VP Engineering",
        "https://www.linkedin.com/in/alexrivera",
        "alex.rivera@acme.io",
        "[\"Spoke at SaaStr 2025 on developer productivity\"]",
        "both",
        "NEW",
        "",
        "",
        "",
        "",
        "[]",
        "",
        0,
        "2026-12-25T10:00:00Z"
      ]
    ]
  }
  ```

### `sheets.writeValues`
- **Input Contract:**
  ```json
  {
    "spreadsheetId": "${OUTREACH_SHEET_ID}",
    "range": "Leads!I2:Q2",
    "valueInputOption": "USER_ENTERED",
    "values": [
      [
        "STAGED",
        "Quick question on Acme's Q4 platform rollout",
        "Hi Alex, ...",
        "Hi Alex — enjoyed your SaaStr talk on dev productivity...",
        5,
        "[]",
        "",
        1,
        "2026-12-25T10:05:12Z"
      ]
    ]
  }
  ```
- **Output Contract:**
  ```json
  {
    "spreadsheetId": "${OUTREACH_SHEET_ID}",
    "updatedRange": "Leads!I2:Q2",
    "updatedRows": 1,
    "updatedColumns": 9,
    "updatedCells": 9
  }
  ```

---

## 4. `browser_use` (Live Session)

**Purpose:** Authenticated Chrome live-session automation for (a) read-only LinkedIn profile enrichment, (b) draft-staging verification, and (c) gated connection-request / DM execution after `APPROVED`.

- **Credential Ref:** `BROWSER_USE_PROFILE_REF` (`browser-use://authenticated-chrome-profile`) — reuses existing logged-in browser profile; never accepts raw LinkedIn passwords or `li_at` cookies in prompts or JSON.
- **Input Contract (Enrichment / Read-Only):**
  ```json
  {
    "action": "enrich_profile",
    "profileRef": "${BROWSER_USE_PROFILE_REF}",
    "targetUrl": "https://www.linkedin.com/in/alexrivera",
    "timeoutMs": 10000,
    "extract": ["full_name", "headline", "company", "recent_activity_snippets"]
  }
  ```
- **Input Contract (Gated Execution — requires `APPROVED` + 5 Safety Gates):**
  ```json
  {
    "action": "send_connection_note",
    "profileRef": "${BROWSER_USE_PROFILE_REF}",
    "targetUrl": "https://www.linkedin.com/in/alexrivera",
    "note": "Hi Alex — enjoyed your SaaStr talk on dev productivity...",
    "maxNoteChars": 300,
    "jitterMs": 42000,
    "dryRun": false
  }
  ```
- **Output Contract:**
  ```json
  {
    "ok": true,
    "httpStatus": 200,
    "finalUrl": "https://www.linkedin.com/in/alexrivera/",
    "profileName": "Alex Rivera",
    "headline": "VP Engineering at Acme Corp",
    "contextSnippets": ["Spoke at SaaStr 2025 on developer productivity"],
    "killSwitchSignal": null,
    "auditScreenshotPath": "artifacts/lead_001_2026-12-25T10-10-00Z.png",
    "timestamp": "2026-12-25T10:10:00Z"
  }
  ```
- **Error & Safety Mapping:**
  - `404` or missing profile DOM -> return `{ ok: false, httpStatus: 404 }` -> transition lead to `INVALID_URL`.
  - CAPTCHA / security checkpoint / LinkedIn warning banner / `401` / `403` / `429` -> **immediate Kill Switch**, transition lead & active batch to `PAUSED_KILL_SWITCH`.

---

## 5. `gtasks.createTask`

**Purpose:** Create a concise daily HITL review task for the human operator once a batch is staged.

- **Credential Ref:** `N8N_GTASKS_CREDENTIAL_ID` (`n8n-credentials://google-tasks-oauth2`)
- **Input Contract:**
  ```json
  {
    "tasklist": "@default",
    "title": "Review 10 staged outreach drafts (Batch 2026-12-25-01)",
    "notes": "Staged: 8 | Manual Review: 2 | Sheet: ${OUTREACH_SHEET_URL}\nApprove or reject rows in under 2 minutes before execution.",
    "due": "2026-12-25T18:00:00Z"
  }
  ```
- **Output Contract:**
  ```json
  {
    "id": "MTIzNDU2Nzg5MDEyMzQ1Njc4OTA",
    "title": "Review 10 staged outreach drafts (Batch 2026-12-25-01)",
    "status": "needsAction",
    "updated": "2026-12-25T10:06:00Z"
  }
  ```
