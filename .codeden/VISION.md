# Vision

Shred rebuilds a bank account's history from a jumbled pile of bank alerts, using the balance printed in each alert. It is built for the Code Olympics Winter 2026 hackathon, Precision lane. The full build plan is in `SHRED_AGENT_PLAN.md`; that file is the source of truth for scope, rules and schedule.

## Goals
- Put alerts in the true order when the data allows it, and flag duplicates.
- Show where alerts are missing and the net amount unaccounted for, without inventing transactions.
- Say honestly when more than one history fits. Never guess silently.
- Never crash on bad input. Return clear errors with line numbers.
- Ship by Monday 21 Dec 2026, 15:00 Lagos: public repo, README, `npm test` green, demo that runs in one command.

## Target users
- Hackathon judges who run the project from the README, feed it their own empty, malformed, huge or ambiguous input, and read the tests. They need: one command to run, one command to test, clear output, honest limits.
- People with a messy pile of bank alerts who want to know what happened to their account.

## Principles
- Correctness over features. A smaller tool that is always right beats a bigger one that is sometimes wrong.
- Small, well-tested changes. Tests first.
- Money is `bigint` kobo. Never floating point.
- Core logic is pure and deterministic.
- Every README claim has a test. Every limitation is written down.
- The owner must be able to explain every part of the code.

## Out of scope
- PDF parsing, OCR, screenshots
- Real bank integrations, bank APIs, logins, accounts, databases
- Categorising spending, budgeting, charts beyond one optional HTML timeline
- Any machine learning or LLM calls inside the product
- Real bank formats hardcoded; only the plain format and one synthetic sample profile
- Any new feature after Sunday 18:00 Lagos (feature freeze)
- Real account numbers, names or financial data in the repo

## Quality bar
- Every behaviour change comes with tests.
- `npm ci && npm test` passes from a fresh clone before every checkpoint.
- Property tests use a fixed seed.
- No runtime dependencies. Dev dependencies only: vitest, fast-check, tsx, typescript.
- The CLI never prints a stack trace for bad input.
- Friday checkpoint: demo file in, correct timeline out, tests green.

## Protected areas
Paths (globs in backticks) and topics that always need a human. Changes touching them go to the owner.
- `.github/workflows/**`
- `LICENSE`
- `package-lock.json` (only changed by installing a dependency on purpose)
- anything containing real financial data, keys, tokens or passwords
- the "What Shred does not do" section of `README.md`: limits may be added, never removed without the owner's approval
