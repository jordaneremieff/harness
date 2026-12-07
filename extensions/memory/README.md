# Memory

Memory lets agents share observations without turning an earlier agent’s conclusion into an instruction. An agent describes the situation it faces. `memory_recall` returns records that bear on it, the clues that connect them, and observations that limit or contradict them. The reader decides what to check against the current sources. Memory does not save that interpretation.

## What to keep

Use `memory_add` for an observation or a source that a later agent would otherwise lose. Give it a subject, what happened, the conditions, and where the observation came from. Use `saw` for what the contributor directly inspected or observed. Use `said` for a person’s words or a document’s account. Reading a report does not make the reader a witness to the event. Identify the speaker or author in the source or observation. The host stamps the contributor and time, not the speaker’s identity, the truth of a claim, or permission to act.

A standalone `memo` asks the agent to review the whole conversation, not just the most recent task. Leave memory unchanged unless a later, separate task would lose useful evidence. A one-off choice or a mishap with a known cause is not a reason to write. If something qualifies, search its source and subject first. Do not duplicate an existing observation with the same source and scope. Do not submit credentials, sensitive personal data, transcripts, or task progress. The input guard rejects some recognisable credentials; it is not a secret classifier.

For example, one contributor might record that a material blocks a particular wavelength. Another might record that a counter uses that wavelength. Neither needs to know about the other, let alone decide whether a future batch will pass inspection.

## Recall and correction

- **`memory_recall`** takes a `scene`, an exact `anchor`, or both. A scene can describe a plan, an assumption, or an unexpected result. An anchor is a subject, a record ID, or a reference code in a source citation. A citation match names records that cite the code; it does not authenticate them. Recall follows distinctive shared clues and recorded links across subjects. The path shows what led from a scene to an observation and what linked it to another one. An optional `check` names a way to inspect the evidence.
- The result gives source excerpts, conditions, paths, and recorded qualifications. Shared words, measurements, labels, and locators are leads. They do not prove that the sources are independent or describe the same situation. Bounds on input, paths, and result size can leave gaps; inspect `coverage`. No result establishes absence. The matcher does not infer arbitrary paraphrases.
- **`memory_add`** also adds a scoped qualification. Use a prior `<subject>#<UUID>` entry ID and a reason for each link: `confirms`, `contradicts`, `narrows`, `replaces`, `withdraws`, or `contrast`. A replacement affects the scope its author describes. Withdrawal requires the same contributor stamp. Contrast connects observations under different conditions without invalidating either one. A link cannot target a bare subject or a passage of an older note.
- Read from either endpoint to see qualifications, including those whose words do not match the scene. A later addition changes the next read; it does not rewrite the older entry or remove it from a conversation that already saw it. No model decision, record open, or ignored result changes the corpus by itself.

Both ordinary Pi and Durable agents get the same tools. No corpus content, subject index, or automatic notice goes into the system prompt. There is no background scan, provider request, trained model, use log, or persistent index. A recall derives its result from bounded reads of the local files. Durable reads are safe to repeat, but can observe newer evidence. Adding an entry is not replay-safe.

## Exact source tools

**`memory_search`** browses by filename or searches for exact Unicode tokens or quoted literals. It can find older notes and the `.entries` companions. Alternative formulations are separate searches; there is no stemming. Rank describes the scanned window, not confidence. Use `includeRetired: true` to see retired notes. Repeat the query and filter with `nextCursor` until it is null, even after an empty page. Source or inventory changes can require a restart. This tool also has a structured result for Codemode.

**`memory_read`** opens `README` for the corpus contract, a note slug, or a `<subject>.entries` slug. Pass the search digest to bind the read to exact bytes. Page with the same digest and `nextOffset` in Unicode code points. Restart at offset zero if the bytes changed. For a subject with witnessed entries, current qualifications appear separately from the exact paged text, including on a historical read. A subject with only entries has a `.entries` file, not necessarily a note at the bare subject slug. Read the subject through `memory_recall` or open the exact file. Each source is limited to 64 KiB.

**`memory_history`** lists prior file captures, newest capture first. Follow `nextCursor` to the end. Pass a revision from the list to `memory_read` to read and verify its bytes; repeat that revision on each continuation. A capture proves neither publication nor current validity.

Existing notes stay in place. An active note enters recall as an excerpt from its author’s account, with a digest and whatever source the author cited. A verification flag is the author’s past assessment. Exact reads retain lifecycle, review concerns, and known stale references. Superseded, retired, or unclassifiable notes do not become witnessed facts. No tool converts, rewrites, or deletes these accounts. An existing corpus contract remains byte-for-byte unchanged.

## Configuration and files

Without a configured path the extension uses `<agentDir>/memory`. Both hosts can select the same local corpus with `memory.dir` or `PI_MEMORY_DIR`. The environment value takes precedence, even when it is invalid. An invalid selected path causes a refusal, not a fallback. See [extension configuration](../../docs/conventions/extension-config.md).

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| dir | `PI_MEMORY_DIR` | path | &lt;agentDir&gt;/memory | next use | maxLength 1024; absolute input | Absolute directory of the Markdown memory corpus. |
<!-- harness:settings:end -->

A new subject gets a `<subject>.entries.md` file. Each entry has a heading and a fenced JSON record that retains the submitted text and host stamp. Ordinary Markdown notes, archived bytes under `.memory-history`, and the corpus `README.md` remain separate. Reads do not initialise a store. The first valid addition can create a missing root and a minimal contract. An existing corpus must have a readable contract for reads. A filename collision or malformed witness file cannot be silently adopted as a record.

Additions require macOS and a local filesystem with hard links and atomic same-directory rename. Writers serialise on the persistent `.memory-write.lock` inode, check source identities, and append a record without changing earlier bytes. The operating system releases the lock on process exit. Do not remove the lock path. See [file exclusion](../../docs/conventions/file-exclusion.md). Manual filesystem changes do not participate in that lock.

A write can stop after it creates the contract, or after it publishes an entry but before cleanup completes. The error distinguishes those states. If it names a published ID, inspect that ID before retrying. A process loss without a receipt also calls for inspection. The writer refuses a symbolic link, non-regular file, or multiply linked source. If it reports a leftover staging alias, stop writers, verify that the named regular files share the same device and inode and account for both links, and remove only the confirmed private staging alias. Never remove the live file or the lock to force a retry.

Run `node --test --test-concurrency=2 extensions/memory/*.test.mts` for the focused tests. Run `node scripts/extension-load-check.mts extensions/memory/index.ts` to check installed Pi discovery of the entry point.
