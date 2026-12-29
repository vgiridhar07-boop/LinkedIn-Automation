# Phase 4: Daily Digest & HITL Review Summary

This template formats staged drafts, flagged records, and QA scores into a single scannable summary so a human reviewer can approve, edit, or skip each item in **under 2 minutes**.

## Digest Template

```markdown
# Outreach Daily Digest — {{date}} (Batch `{{batch_id}}`)

**Kill Switch:** `{{kill_switch_status}}` | **Daily Caps:** LinkedIn `{{linkedin_sent_today}}/20` · Email `{{email_sent_today}}/30`

| Queue Bucket | Count | Next Action |
| :--- | :---: | :--- |
| **STAGED** (Ready for Approval) | {{staged_count}} | Approve, Edit, or Skip below |
| **MANUAL_REVIEW** (3 QA Strikes) | {{manual_review_count}} | Human rewrite or Skip |
| **SKIPPED / INVALID_URL** | {{skipped_count}} | Auto-logged; no action needed |

---

## 1. Staged Drafts (Quick Review — Target: < 2 min)

{{#each staged_leads}}
### {{index}}. {{name}} — {{role}} @ {{company}}
- **Lead ID:** `{{lead_id}}` | **Channel:** `{{channel_preference}}` | **QA Score:** `{{qa_score}}/5` (Iterations: `{{qa_iterations}}`)
- **Verified Fact Used:** {{primary_context_snippet}}
- **LinkedIn Note ({{linkedin_note_length}}/300 chars):**
  > {{linkedin_note}}
- **Email Subject:** `{{draft_subject}}`
- **Email Body ({{draft_body_words}}/120 words):**
  > {{draft_body}}
- **Decision:** `[ ] APPROVE`  `[ ] EDIT`  `[ ] SKIP`

{{/each}}

---

## 2. Flagged & Escalated Records

{{#each flagged_leads}}
- **{{name}}** (`{{lead_id}}`, {{company}}) — Status: **`{{status}}`**
  - **Flags:** `{{safety_flags}}`
  - **Reason:** {{failure_reasons}}
  - **Action:** `[ ] REWRITE`  `[ ] SKIP`
{{/each}}

---

## 3. Handoff & Execution Checklist
1. Update `status` column in Google Sheet (`STAGED` -> `APPROVED` or `SKIPPED`).
2. Confirm Gmail drafts in `Drafts` folder match approved email rows.
3. Trigger Phase 3 Execution only after explicit `APPROVED` status is saved.
```

---

## 2-Minute Reviewer Workflow

1. **Scan the top summary table** (5 seconds): Verify `kill_switch_status` is `ARMED_OK` and daily caps have headroom.
2. **Review each `STAGED` item** (10–15 seconds per lead):
   - Check `Verified Fact Used` matches the LinkedIn note and email body.
   - Confirm `linkedin_note_length <= 300` and `draft_body_words <= 120`.
   - Mark `APPROVE`, `EDIT`, or `SKIP`.
3. **Triage `MANUAL_REVIEW` items** (15 seconds): Either rewrite manually or mark `SKIP`.
4. **Save sheet**: Only `APPROVED` leads proceed to sending.
