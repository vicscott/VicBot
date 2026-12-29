# Long-term wiki

A wiki page summarizes earlier work. Check its date, version and sources before relying on it. A more recent decision in a conversation may supersede an older summary.

Completing a task does not automatically create a page. Keep important decisions in reviewed notes and retain the original sources. Back up the data directory before making changes.


## Agent proposals

An agent can propose a page with `wiki_propose`, but a proposal is not a page. It waits in `GET /v1/memory/proposals` until a person accepts or rejects it at `POST /v1/memory/proposals/{id}/review`. A librarian may record an independent recommendation; it cannot approve its own or another task's proposal. Accepting writes a person-approved revision, and a page a person edited is still a conflict rather than an overwrite.

## Automatic maintenance

`runWikiMaintenance({ taskId, limit?, maxSuggestions? })` in `src/wiki-maintenance.ts` is the bounded
maintenance pass. It reads pages the task's grant can see, compares every cited source with the record,
and returns `current`, `stale` and `conflict` pages. A stale page gets one reviewable suggestion in
`agent_proposal` (`proposeWikiMaintenance`); a missing, forgotten or withdrawn source is a conflict and
is never "repaired" by a version refresh. A report-backed page whose task has a newer delivered report
is offered as a page update using the same delivered-answer checks as the normal wiki trigger.

Set `VICBOT_WIKI_AUTO_MAINTENANCE=1` to enable the daemon scheduler. It rotates through projects with an explicit full-scope Wiki organization task in `working` or `done` state. It checks up to 20 pages per tick, advances to the next window, and files or refreshes at most five suggestions. The cursor and conflict list are rebuilt after restart. Proposals persist in SQLite. Full-scope devices can inspect conflicts in Memory settings.

Only human approval publishes a maintenance suggestion. Review rechecks project authority, the page body, source versions and the report binding. Each refresh replaces the pending identifier so an old dialog cannot approve a newer draft. A source-only refresh retains the text. The reviewer must compare it with the revised evidence before accepting.
