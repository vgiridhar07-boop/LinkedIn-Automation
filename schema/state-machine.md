# Lead Outreach State Machine

This document defines the lifecycle states, allowed transitions, and guard rules for every `LeadRecord` in the LinkedIn & Email AI Outreach Automation system.

## States

| State | Category | Description |
| :--- | :--- | :--- |
| `NEW` | Active | Lead ingested from Google Sheet or source list; not yet enriched. |
| `ENRICHING` | Active | Fetching LinkedIn profile details, recent activity, and `context_snippets`. |
| `DRAFTING` | Active | Generating personalized LinkedIn note (`<= 300` chars) and email (`<= 120` words). |
| `QA_CHECKING` | Active | Running the 4-iteration QA protocol (Structure, Grounding, Tone, Readiness). |
| `MANUAL_REVIEW` | Hold | Escalated after 3 failed QA iterations (`qa_iterations >= 3`) or enrichment block. |
| `STAGED` | HITL Queue | Passed all 4 QA iterations; staged in Google Sheet / Gmail Draft for human review. |
| `APPROVED` | Ready | Explicitly approved by a human reviewer in the HITL queue. |
| `SENT` | Terminal | Outreach executed (LinkedIn connection/note and/or Email sent). |
| `REJECTED` | Terminal | Explicitly rejected by a human reviewer. |
| `SKIPPED` | Terminal | Skipped due to 30-day deduplication lock, missing channel data, or human skip. |
| `INVALID_URL` | Terminal | LinkedIn profile URL failed validation or returned 404. |
| `PAUSED_KILL_SWITCH` | Paused | Immediately halted due to CAPTCHA, LinkedIn warning banner, or HTTP 401/403/429. |

## State Diagram

```mermaid
stateDiagram-v2
    [*] --> NEW
    NEW --> ENRICHING: Start enrichment
    NEW --> INVALID_URL: Bad URL format
    NEW --> SKIPPED: 30-day dedup lock
    NEW --> PAUSED_KILL_SWITCH: Kill switch

    ENRICHING --> DRAFTING: Context snippets ready
    ENRICHING --> INVALID_URL: 404 / unreachable profile
    ENRICHING --> MANUAL_REVIEW: Enrichment ambiguous
    ENRICHING --> SKIPPED: 30-day dedup lock
    ENRICHING --> PAUSED_KILL_SWITCH: Kill switch

    DRAFTING --> QA_CHECKING: Drafts generated
    DRAFTING --> MANUAL_REVIEW: Generation blocked
    DRAFTING --> SKIPPED: Missing channel
    DRAFTING --> PAUSED_KILL_SWITCH: Kill switch

    QA_CHECKING --> STAGED: All 4 QA checks pass (score >= 4)
    QA_CHECKING --> DRAFTING: QA failed & qa_iterations < 3
    QA_CHECKING --> MANUAL_REVIEW: QA failed & qa_iterations >= 3
    QA_CHECKING --> SKIPPED: Duplicate / bad channel
    QA_CHECKING --> PAUSED_KILL_SWITCH: Kill switch

    MANUAL_REVIEW --> DRAFTING: Human edits / retries
    MANUAL_REVIEW --> STAGED: Human overrides & stages
    MANUAL_REVIEW --> REJECTED: Human rejects
    MANUAL_REVIEW --> SKIPPED: Human skips
    MANUAL_REVIEW --> PAUSED_KILL_SWITCH: Kill switch

    STAGED --> APPROVED: HITL human approval
    STAGED --> REJECTED: HITL human rejection
    STAGED --> SKIPPED: HITL human skip
    STAGED --> DRAFTING: Human requests redraft
    STAGED --> PAUSED_KILL_SWITCH: Kill switch

    APPROVED --> SENT: Execution succeeds
    APPROVED --> REJECTED: Human revokes approval
    APPROVED --> SKIPPED: Late dedup / cap skip
    APPROVED --> INVALID_URL: Profile 404 at send time
    APPROVED --> PAUSED_KILL_SWITCH: Kill switch

    PAUSED_KILL_SWITCH --> ENRICHING: Kill switch cleared
    PAUSED_KILL_SWITCH --> DRAFTING: Kill switch cleared
    PAUSED_KILL_SWITCH --> QA_CHECKING: Kill switch cleared
    PAUSED_KILL_SWITCH --> STAGED: Kill switch cleared
    PAUSED_KILL_SWITCH --> APPROVED: Kill switch cleared
    PAUSED_KILL_SWITCH --> MANUAL_REVIEW: Kill switch cleared
    PAUSED_KILL_SWITCH --> SKIPPED: Human skips

    SENT --> [*]
    REJECTED --> [*]
    SKIPPED --> [*]
    INVALID_URL --> [*]
```

## Guard Rules

1. **3-Strike QA Escalation (`canEscalateToManualReview`)**:
   - While in `QA_CHECKING`, if `qa_iterations < 3`, a failed check routes back to `DRAFTING` with the failure reason injected.
   - Once `qa_iterations >= 3`, `QA_CHECKING -> DRAFTING` is blocked; the lead must transition to `MANUAL_REVIEW`.
2. **HITL Staging Gate (`canStageForHitl`)**:
   - Requires `qa_score >= 4`, empty `safety_flags`, `linkedin_note.length <= 300` (when LinkedIn is enabled), and non-empty `draft_subject` + `draft_body` (when Email is enabled).
3. **HITL Approval Gate (`canApprove`)**:
   - Requires `status === 'STAGED'` and explicit `ctx.humanApproved === true`.
4. **Execution Gate (`canSend`)**:
   - Requires `status === 'APPROVED'`, empty `safety_flags`, no active kill-switch, and no 30-day duplicate outreach detected.
   - Transitioning to `SENT` automatically stamps `last_contacted_at`.
5. **Kill Switch Gate**:
   - Any non-terminal state can transition immediately to `PAUSED_KILL_SWITCH`.
   - Resuming from `PAUSED_KILL_SWITCH` requires `ctx.killSwitchCleared === true`.
