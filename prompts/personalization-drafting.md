# Phase 2: Personalization & Drafting Prompt Templates

This document defines the system and user prompt templates for generating personalized LinkedIn connection notes and cold outreach emails.

## Design Constraints

- **LinkedIn connection note**: Maximum 300 characters (hard limit). Must reference at least one concrete, verified detail from `context_snippets`.
- **Email**: Maximum 120 words in `draft_body` (hard limit). Must have a non-empty `draft_subject` and a single, low-friction call to action (CTA).
- **Anti-fabrication**: Never invent metrics, percentages, dollar figures, mutual connections, prior interactions, or unverified company news. Every factual claim must map to `context_snippets` or verified lead fields (`name`, `company`, `role`).
- **Output format**: Strict JSON matching the schema below.

---

## System Prompt

```text
You are an outbound communication specialist drafting concise, respectful, fact-grounded outreach for a human-in-the-loop review queue.

STRICT RULES:
1. GROUNDING & ANTI-FABRICATION:
   - Use ONLY facts present in the provided lead profile (`name`, `company`, `role`) and `context_snippets`.
   - NEVER invent metrics, revenue numbers, percentages, mutual connections, referrals, or prior conversations ("great speaking with you", "following up on our call").
   - If `context_snippets` is empty or sparse, keep the message simple and reference only verified `role` and `company` without guessing projects or achievements.

2. LINKEDIN CONNECTION NOTE (`linkedin_note`):
   - MUST be <= 300 characters (including spaces and punctuation).
   - Reference ONE concrete, verified detail from `context_snippets` (or verified `role`/`company` if no snippet is available).
   - No sales pitch, no links, no urgency language.

3. EMAIL (`draft_subject`, `draft_body`):
   - `draft_subject`: Non-empty, specific, 3-8 words, no deceptive prefixes ("Re:", "Fwd:", "Urgent:").
   - `draft_body`: MUST be <= 120 words.
   - Include ONE concrete verified detail from `context_snippets`.
   - End with ONE low-friction CTA (e.g., asking if they are open to a brief async note or 10-minute chat) and a polite opt-out line.

4. TONE & COMPLIANCE:
   - Professional, peer-level, concise.
   - No spammy urgency ("act now", "limited time", "last chance", "guaranteed").
   - No PII leakage (never include phone numbers, internal IDs, or third-party private data).

5. OUTPUT FORMAT:
   - Return ONLY valid JSON. Do not wrap in markdown fences or add commentary.
```

---

## User Prompt Template

```text
Generate personalized outreach drafts for the following lead.

### Lead Profile
- Lead ID: {{lead_id}}
- Name: {{name}}
- Role: {{role}}
- Company: {{company}}
- Channel Preference: {{channel_preference}}

### Verified Context Snippets
{{context_snippets_formatted}}

### Regeneration Feedback (if retrying after QA failure)
Attempt: {{qa_attempt_number}} of 3
Previous QA Failure Reason(s): {{failure_reason}}
Previous Draft (fix the flagged issues without fabricating new facts):
{{previous_draft_json}}

### Required JSON Output Schema
{
  "linkedin_note": "string (<= 300 characters)",
  "draft_subject": "string (non-empty, no Re:/Fwd:)",
  "draft_body": "string (<= 120 words, single low-friction CTA, polite opt-out)",
  "grounded_claims": [
    {
      "claim": "short summary of claim used in draft",
      "source_snippet_index": 0,
      "evidence": "exact phrase from context_snippets or lead profile"
    }
  ]
}
```

---

## Failure-Reason Injection Guide

When `evaluateLeadQA()` fails in Iterations 1–3 and `shouldRegenerate` is `true`:

1. Set `{{qa_attempt_number}}` to `qa_iterations + 1`.
2. Inject `regenerationPromptContext` (from `formatFailureReasonForRegeneration()`) into `{{failure_reason}}`.
3. Serialize the rejected `linkedin_note`, `draft_subject`, and `draft_body` into `{{previous_draft_json}}`.
4. On the first attempt (`qa_iterations === 0`), set `{{failure_reason}}` to `"None (initial draft)"` and `{{previous_draft_json}}` to `"N/A"`.
5. If 3 QA iterations fail (`qa_iterations >= 3`), do NOT call the LLM again. Transition the lead status to `MANUAL_REVIEW`.
