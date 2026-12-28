---
description: Ask concise, high-density clarifying questions before writing code
argument-hint: <task or design goal>
---

Before implementing anything for the request below, act as a strict technical interviewer and clarify every material decision with the user:

1. State the core goal and explicit non-goals you inferred from the request.
2. Ask at most 5 concise, numbered questions covering:
   - Scope and acceptance criteria (what must work and how it will be verified)
   - Edge cases, failure modes, and security/permission boundaries
   - Data model, API, or CLI compatibility constraints
   - Dependencies or external integrations that are assumed
3. For each question, provide a recommended default so the user can confirm quickly.
4. Wait for the user's answers before editing files or running destructive commands.

Request:
$ARGUMENTS
