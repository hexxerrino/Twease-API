---
name: spec-first
description: Use spec-driven and test-driven development when adding or changing logic, components, hooks, or APIs, or when fixing bugs. Skip for styling-only changes, renames, and trivial edits that leave behavior intact.
---

# Spec-first development

## File layout

- Mirror source paths relative to `src/` under `specs/` and `tests/`. For example, `src/data-layer/name.ts` maps to `specs/data-layer/name.md` and `tests/data-layer/name.test.ts`. If a change spans the API and Expo client, keep each repo's files with its own code and check the client repo's spec-first skill for its layout.
- Move, rename, or delete the matching spec and test when the source file moves, changes name, or is deleted. Get approval before deleting a test. Apply this upkeep to standalone file operations even when the full workflow does not apply.
- Use `tests/` for new mirrored suites. Keep the existing suites in `test/` running, and wire new tests into a runnable suite in the task that adds them. Existing suite files can use their current format and runner.

## Write short specs

- **Purpose and boundaries** — Describe the responsibility and where it ends.
- **Behavior** — Give each observable behavior a stable ID (`B1`, `B2`, and so on). Include failure cases. For APIs, include method and path, request inputs, and response status and body for success and failure.
- **Caller guarantees** — Record the promises that callers rely on.
- **Hidden dependencies** — Record dependencies imports do not reveal, such as URLs, Worker bindings, database constraints, event names, storage keys, or global state.
- **Decisions and gotchas** — Capture tradeoffs, constraints, and non-obvious cases. Keep implementation details out unless they explain a contract or a decision.

## Approval and implementation

1. Start from the user's goal. Read relevant specs, inspect the affected code, trace its direct dependencies, and find its callers. Use call sites and shared contracts to find effects that spec files may miss.
2. If a change would alter behavior for other callers, stop and tell the user which callers and guarantees are affected. Wait for their direction before proceeding.
3. Draft or update the specs and list test scenarios by behavior ID. Mark characterization specs and test scenarios as **existing behavior**. Surface relevant gaps, suspected bugs, and any test infrastructure needed. Present the draft and stop for explicit user approval before writing tests or implementation.
4. After approval, write any characterization tests first and verify they pass against the current source. Then write the tests for the requested behavior, with names such as `B2 rejects an expired invitation`. Run them and verify that each new behavior test fails for the expected reason.
5. Implement until the tests pass. Run affected tests while working. Get explicit user approval before weakening, skipping, or deleting any test.
6. Before finishing, run the full suite and the TypeScript check in each affected package. Update the specs with decisions and gotchas, then summarize the changes and verification results.

## Existing code with missing coverage

- Add missing specs or tests for the code being changed and for the code it directly uses. Trace behavior through the current implementation and its callers. Characterize observable behavior before making source changes.
- Tell the user about a suspected bug and ask how to handle it before fixing it or asserting it in a test. Include open questions in the approval step.
- Stop coverage expansion at direct dependencies. List other gaps you notice.

## Test at the right boundary

- Test APIs primarily through real Hono requests against an isolated local database. Use the existing `app.request` and in-memory SQLite fixture for route behavior. Use Miniflare with local D1 for Worker behavior involving D1, Durable Objects, or WebSockets. Apply the relevant migrations to disposable fixtures.
- Use `node:test` for focused unit tests of complex logic and reuse the repo's esbuild approach when bundling TypeScript is needed. The current stack uses Hono 4, Zod 4, Wrangler 4, and TypeScript 5.9.
- Run `npm run test:auth`, `npm run test:inbox`, and any new suites under `tests/`. Run `npx tsc --noEmit`.
- Use real internal components and helpers. Mock only external services, the network, native modules, time, randomness, or failures that are hard to trigger. Type mocks against the real implementation and state why each mock is needed.
