---
description: End-to-end workflow from task clarification to isolated PR creation without auto-merge
argument-hint: <task description>
---

Execute the following task-to-PR workflow carefully. Never auto-merge pull requests or force-push branches.

1. **Clarify requirements**: Confirm scope, non-goals, edge cases, and verification criteria (ask concise questions first if anything is ambiguous).
2. **Isolate workspace**: Create or use an isolated Git worktree and feature branch. Do not modify unrelated files or existing dirty work.
3. **Implement and verify**: Write minimal, clean code matching repository conventions and run real tests, typechecks, and dependency/syntax checks.
4. **Adversarial review**: Run a zero-history fresh reviewer against the full diff and test summary. Fix `must_fix` findings or reject them with written evidence until convergence or max rounds.
5. **Open or update PR**: Push the branch safely and create or update the PR/MR using the Forge tool (subject to user approval). Report the PR URL, verification summary, and any remaining follow-ups, then stop for human review and merge.

Task:
$ARGUMENTS
