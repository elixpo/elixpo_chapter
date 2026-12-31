---
name: incident-postmortem
description: Draft a blameless postmortem or root cause analysis after an incident using logs, timelines, and fixes supplied by the user. For live diagnosis or recovery, use failure-autopsy.
license: MIT
---

# Incident postmortem

## Review the evidence

1. Use the incident notes, excerpts, and files the user supplies or identifies. Assign each usable source a short label. Keep raw logs and identifiers out of the draft. Mask credentials, personal details, and identifying URL parameters with placeholders such as `[redacted token]` or `[affected user]`. Check quotations, links, and tables for the same data before sharing the draft.
2. Record the time zone, timestamp, observed event, and source for each confirmed timeline entry. Convert timestamps to a common zone only when the source gives enough information. Preserve the original zone or mark it as unknown otherwise. Use approximate times where the evidence supports only an estimate. If sources disagree, identify the discrepancy under open questions.
3. Summarize the observed impact, including confirmed scope, duration, and affected behavior. Mark missing counts or times as unknown. Distinguish an observed recovery event from a proposed fix or a report that service appeared to recover.
4. Describe the failure mechanism and contributing conditions in terms of system behavior, safeguards, and information available at the time. Label unverified explanations as hypotheses. If the cause remains unresolved, summarize the evidence and include a question or a check that could confirm it. For diagnosis of an active failure, hand off to `@skill:failure-autopsy`.
5. Propose follow-up actions tied to findings. Give each action an owner placeholder unless the user supplied an owner cleared for the draft. Add a concrete verification step with a measurable result or a reproducible check. Use role names when the audience does not need personal identifiers.

## Draft template

### Summary

[What happened, how it was detected, and the confirmed recovery status.]

### Impact

[Affected behavior, scope, and duration. Mark any missing measurements.]

### Timeline

| Time and zone | Observed event | Source |
| --- | --- | --- |
| [Timestamp or range] | [Confirmed event] | [Evidence label] |

### Root cause and contributing factors

[Confirmed failure mechanism, if known. Identify contributing conditions and the evidence for each. Label hypotheses and capture missing evidence under open questions.]

### Actions

| Follow-up | Owner | Verification |
| --- | --- | --- |
| [Specific change tied to a finding] | [Owner TBD] | [Check and expected result] |

### Open questions

[Unresolved cause, impact, timing, or recovery questions and the evidence needed to answer them.]
