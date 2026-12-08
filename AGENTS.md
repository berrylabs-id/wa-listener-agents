# AGENTS.md: wa-listener-agents

Rules for any agent changing this repo or acting on its behalf. Details of each flow live in `README.md`.

## PR reviews: the agent that comments also resolves and approves

Berry's account (`GH_USER`) posts the review comments, so the agent closes them too. Never leave it to Berry to click resolve or approve. (Berry, 2026-12-08, after backoffice PR #343.)

1. **"Outdated" is not a fix.** It only means the author pushed. Read the new commits before deciding.
2. **Resolve a thread** (reply first, then resolve) when one holds:
   - the new commits fix it (name the SHA in the reply);
   - it is low: a nit, wording, minor UX, or a pre-existing issue the PR did not cause;
   - the author's reply gives a reason that fits (intentional business rule, unused feature, data that cannot occur) and the finding is low.
3. **Keep it open** when it is a `[security]` finding or a bug the PR introduced (wrong data, wrong permission, crash, lost access) and the code does not fix it. An author's claim alone never closes those.
4. **Approve** once every thread Berry's account started is closed, the new commits got no new findings, and nobody pushed during the run.
5. **Trigger:** the PR link sent again, or a message like "sudah di fix", "udah dicommit", "dah push", "cek lagi" from a `prReview` contact (authors usually do not resend the link).

## Who decides what

- The review agent (`src/agent.js` `review()` / `rereview()`) only comments, replies and resolves. It never approves or requests changes.
- The listener (`src/index.js` `runReview()`) makes the decision. It counts the open threads itself after the agent run, so the agent's own report is never the reason for an approve.
- `scripts/gh-guard.js` is the only `gh` the agent has. It allows exactly one graphql call, `resolveReviewThread`, and only on a thread in `REVIEW_ORG` that `GH_USER` started. Widening the guard (another mutation, graphql reads, approve) needs Berry's explicit OK: the agent reads untrusted PR code.

## When changing this repo

- Keep `README.md` in sync with the behaviour (sections "PR reviews" and "Re-review").
- Test guard changes with `WA_REVIEW_DRY=1 node scripts/gh-guard.js ...`, covering both the allowed call and the refused ones.
- The listener runs under launchd. New code takes effect only after `scripts/launchd.sh restart`. Check the log first: a restart cuts off a running review.
