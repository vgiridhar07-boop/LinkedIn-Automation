# Section 3: Multi-Iteration QA Protocol

Every generated outreach draft must pass four sequential QA iterations before entering the human-in-the-loop (`STAGED`) queue.

## Overview of Iterations

| Iteration | Name | Gate Criteria | Pass Threshold |
| :--- | :--- | :--- | :--- |
| **1** | Structural & Length | `linkedin_note` <= 300 chars, `draft_body` <= 120 words, non-empty `draft_subject`, valid JSON fields | **100% pass** |
| **2** | Grounding & Anti-Hallucination | Every factual claim maps to `context_snippets` or verified lead fields; 0 invented metrics, names, mutual connections, or prior interactions | **0 invented facts** |
| **3** | Tone & Compliance | No spammy urgency, no prohibited/deceptive claims, clear low-friction CTA / opt-out, no PII leakage | **Rubric >= 4 / 5** |
| **4** | Channel Readiness | Valid email format, valid LinkedIn `/in/` profile URL, no duplicate outreach within 30 days | **0 bad URLs / 0 duplicates** |

---

## Iteration Details

### Iteration 1: Structural & Length
- **LinkedIn Note (`linkedin_note`)**:
  - Required when `channel_preference` is `linkedin` or `both`.
  - Must be non-empty and `<= 300` characters.
- **Email Subject (`draft_subject`)**:
  - Required when `channel_preference` is `email` or `both`.
  - Must be non-empty after trimming whitespace.
- **Email Body (`draft_body`)**:
  - Required when `channel_preference` is `email` or `both`.
  - Must be non-empty and `<= 120` words.
- **Failure Codes**: `LINKEDIN_NOTE_EMPTY`, `LINKEDIN_NOTE_TOO_LONG`, `SUBJECT_EMPTY`, `EMAIL_BODY_EMPTY`, `EMAIL_BODY_TOO_LONG`.

### Iteration 2: Grounding & Anti-Hallucination
- **Verified Sources**: `context_snippets[]`, `name`, `company`, `role`.
- **Checks**:
  1. **No invented mutual connections**: Rejects phrases like `"mutual connection"`, `"suggested I reach out"`, `"introduced us"` unless present in `context_snippets`.
  2. **No invented prior interactions**: Rejects phrases like `"following up on our call"`, `"great meeting you"`, `"as we discussed"` unless present in `context_snippets`.
  3. **No invented metrics**: Rejects numeric metrics (`%`, `$`, `Nx`) in drafts unless the exact number/metric appears in `context_snippets`.
  4. **Snippet grounding**: When `context_snippets` is provided, at least one concrete term from `context_snippets` must appear in the draft so personalization is verifiable.
- **Failure Codes**: `UNGROUNDED_METRIC`, `INVENTED_CONNECTION`, `INVENTED_INTERACTION`, `MISSING_SNIPPET_REFERENCE`.

### Iteration 3: Tone & Compliance (5-Point Rubric)
Starts at **5/5** and deducts points for violations (hard-fail on PII leakage or deceptive claims):
- **-2 (Hard Fail)**: PII leakage (SSN, API keys/tokens, unverified personal phone numbers).
- **-2**: Prohibited or deceptive claims (`Re:`, `Fwd:`, `guaranteed ROI`, `risk-free`).
- **-1**: Spammy urgency (`act now`, `limited time`, `last chance`, `urgent`, `expires today`, `don't miss out`).
- **-1**: Excessive punctuation (`>= 3` exclamation marks) or all-caps hype words.
- **-1**: Missing low-friction CTA or opt-out courtesy in email body.
- **Pass Rule**: Final score must be `>= 4` out of `5` AND 0 hard-fail flags (`PII_LEAKAGE`, `PROHIBITED_CLAIM`).

### Iteration 4: Channel Readiness
- **Email Format**: Validated against RFC-style pattern when channel is `email` or `both`.
- **LinkedIn Profile URL**: Must match `https://(www.)linkedin.com/in/<slug>` when channel is `linkedin` or `both`. Rejects `/company/`, `/jobs/`, `/feed/`, or malformed URLs.
- **30-Day Deduplication Lock**: Rejects outreach if `last_contacted_at` is within the last 30 days.
- **Failure Codes**: `INVALID_EMAIL`, `INVALID_LINKEDIN_URL`, `DUPLICATE_OUTREACH_30D`.

---

## Regeneration Loop & Escalation Rules

1. **Pass (Iterations 1–4 all pass)**:
   - Transition lead status to `STAGED` (ready for Phase 4 Daily Digest & HITL approval).
2. **Deterministic Channel Blocker (Iteration 4)**:
   - Invalid LinkedIn URL (`INVALID_LINKEDIN_URL`) -> transition immediately to `INVALID_URL` (do not retry LLM).
   - Contacted within 30 days (`DUPLICATE_OUTREACH_30D`) -> transition immediately to `SKIPPED` (do not retry LLM).
3. **Drafting / QA Failure (Iterations 1–3)**:
   - Increment `qa_iterations`.
   - If `qa_iterations < 3`: transition to `DRAFTING` and inject `regenerationPromptContext` into `personalization-drafting.md`.
   - If `qa_iterations >= 3`: **3-strike escalation** — stop regenerating and transition status to `MANUAL_REVIEW` with all `safety_flags` and `failureReasons` preserved.
