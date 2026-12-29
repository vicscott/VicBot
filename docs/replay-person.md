# Offline replay of archived messages

Use an owner-only JSONL export of the `thread` rows for `author='person'`, ordered by original row ID. Keep the archive outside the repository. Both tools use temporary home directories and an in-memory store. They report aggregate counts only.

```sh
bun scripts/replay-person.ts --input /path/to/person.jsonl
bun scripts/replay-events.ts /path/to/person.jsonl
```

The first tool writes each recorded utterance through `personSaid`. It checks the text, ordering, conversation grouping, stored frames, quotes and attachment references. It checks a repeated pass with a session-local set of row IDs. It creates empty conversation shells. Original timestamps, traces, task execution, attachment bytes and some pointers cannot be reconstructed by this path. The archive retains the original row values.

The second tool sends each non-command text through `applyEventWithSemantics` with a stable conversation identifier and a per-message delivery identifier. It repeats each delivery and checks both the destination and the number of writes. A synthetic offline provider supplies a fixed intent and uses the archived continuation decision. It skips slash commands, omits attachment bodies and never starts a task executor. The fixture tests routing and delivery. It does not measure natural language accuracy, answer quality, real network delivery or billing.

Both tools are for local diagnostics. A `person` row is what the Host recorded and may contain a normalized link or a legacy generated reading instruction. Keep the original archive for auditing. Never send an archive to an active service or commit it with the tests.
