# Development workflow

Implement, verify what the change can break, and land a coherent commit on
`main`, the only published branch. [Trial](#trial), [activation](#activate)
and [publication](#publication-content-review) are separate acts.

A change is complete when it is accepted, on `main`, and active where the
outcome needs running code. Report publication separately.

## Branches and worktrees

Work on `main` directly for ordinary changes. Create a branch and a worktree
with plain Git when the change is larger or when other work is in progress in
the main checkout:

```bash
git worktree add ../harness.worktrees/<name> -b <name> main
git -C ../harness.worktrees/<name> rebase main      # when main advances
git merge --ff-only <name>                           # from the main checkout, when done
```

Land with a path-scoped commit or a fast-forward merge. The main checkout stays
on `main`; another session's uncommitted files there are not yours to stage,
stash, or revert. After a rebase that merged cleanly with someone else's change
to the same slice, run the tests of the files both changed and of their direct
consumers.

A branch belongs to the session that created it. Do not rebase, reset, or
delete another session's branch or worktree, and do not touch its uncommitted
changes. Remove your own worktree and delete your own branch when the work has
landed (`git worktree remove <path>`, `git branch -d <name>`).

Landed code has no session owner. Any session may repair a failing check on
`main`, in its own commit; do not leave a failure in place because another
session wrote the code. The session that landed a break owes its repair. A
session that meets an unrelated failure it will not repair reports it once, with
the failing check, the limits of its evidence, and the introducing commit when
that is already known. It does not prove the same failure again at each later
check.

Keep working notes, plans, and task records outside the repository, in the
working directory that the machine instructions name. Nothing filters them out
of a push.

## Checks

- `npm test` uses the inventory in [`package.json`](../../package.json).
  `npm run check` enforces that inventory, slice isolation, settings declarations
  and the pillar inventory. Use `npm run test:coverage` for diagnosis; it
  disables the Node compile cache for accurate coverage.
- `npm run typecheck` and `npm run lint` check TypeScript and its format.
- `node scripts/select-tests.mts <repository-relative-path> [...]` or
  `node scripts/select-tests.mts --range <revision-range>` prints sorted test
  paths from current tracked and non-ignored source: same-directory tests and
  literal relative-import consumers, directly or through one intermediate
  import/re-export; it never runs tests and does not infer text-only
  dependencies, loader URLs, aliases, deeper chains, historical imports, or
  nested-directory neighbours. The settings and registration checks below still
  apply.
- `node scripts/extension-load-check.mts extensions/<name>/index.ts` loads the
  requested entrypoints through Pi's public discovery API in isolated cwd and
  agent directories. It fails on a reported load error or an entrypoint Pi did
  not resolve. `pi --help --offline --extension <path>` exits 0 even when the
  factory throws, so it is not a load check.
- `node skills/harness/scripts/validate-skill.mts skills/<name>`.

Select the checks the change can break. Two repository tests consume every
slice: a change to an extension's settings declaration also runs
`npm run check` and `node --test scripts/settings-contract.test.mts`; a change
to an extension's registration or a tool schema also runs
`node --test scripts/extension-load-check.test.mts` and the load check of that
entrypoint. Broad changes (dependencies, compiler or lint configuration, shared
helpers, the test runner) run the full suite once, as a background job.

Reuse a result while its commit, lockfile, and execution conditions still
apply. A new session, a new commit elsewhere, or a later act is not by itself a
reason to repeat a check.

## Trial

The delivery agent runs the trial. Install the checkout's locked dependencies
with `npm ci` if it is new or its installed graph does not match the lockfile.
Start a Pi process on the candidate checkout without changing Pi settings:

```bash
pi -ne -ns -np -e <checkout> [-e builtin:<name>]
```

The three switches keep the configured extensions, skills, and prompt templates
out, so the process loads the candidate's package and nothing else of the
harness. Add a built-in extension by name when the trial needs it.

Choose the state by what the exercised paths can reach, not by which files
changed; startup hooks and tool logic can reach writers too. Resolve each store
path from the machine document and from the environment overrides in force.
Use live stores only if the trial leaves them intact. For a trial that writes,
use an isolated `PI_CODING_AGENT_DIR`. Copy only the stores whose existing state
is needed, and redirect every override that would otherwise reach a live store.
Use empty state where no retained data is needed.

Trials need no completed README or expanded test suite; necessary safety checks
and the harness skill's authority boundaries still apply. For behaviour a person
will judge by use, the trial comes before test expansion; see
[verification by claim](../../skills/harness/references/verification.md).

## Activate

The delivery agent owns the switch and its fresh-process check. A grant for
activation covers both. The agent asks no other session and waits for none,
apart from the [shared-act checks](#shared-acts). The grant does not extend to
unrelated restarts or store conversion.

1. **Snapshot.** Use a prepared snapshot if it is the detached, unchanged
   worktree of the accepted `main` commit with the locked dependencies installed.
   Otherwise run `git worktree add --detach ../harness.releases/<name> main`,
   then `npm ci` there. Name the directory after the commit.
2. **Check.** Select checks by what the range from the active commit can break
   and by which results still apply. Activation alone is not a reason to repeat
   a check.
   - Run `node scripts/extension-load-check.mts extensions/*/index.ts` in the
     snapshot. Its installed dependencies are an execution basis that no
     earlier result covers.
   - Reuse `npm run check`, typecheck, lint, focused-test, and full-suite
     results that exist for the same commit, lockfile, and relevant execution
     conditions. Another session's result counts on the same terms.
   - Where those conditions are unknown, or no landing covered an interaction
     (two efforts in one slice, the consumers of a shared module or helper),
     check that interaction.
   - Run the full suite once when focused checks do not bound the range's
     reach and no applicable full-suite result exists.
   - A pass on rerun does not explain a failure.
3. **Settle old and new.** When the range changes a host operation identity, a
   stored format, or a contract with the Pi host or Durable runtime, do this
   before the switch:
   - Find the processes and hosts that run from older snapshots. Keep the
     change compatible with them, or let their owners finish or restart at a
     boundary they accept. A version refusal between old and new is a backstop,
     not a transition.
     [Storage host retirement](../pi-durable-harness.md#storage-host-retirement)
     owns the host rules.
   - The repository checks run under the checkout's installed Pi packages.
     Where they cannot reach the changed contract, run a [trial](#trial) from
     the snapshot under the installed Pi on isolated state.
   - Copy the affected store.
4. **Switch.**
   `node scripts/activate.mts --expect ../harness.releases/<active> ../harness.releases/<name>`
   first installs the release's Agent app from the snapshot on macOS (a failed
   install stops it before the switch), then replaces the harness package entry
   in Pi's global settings in one read,
   check, and write under Pi's own settings lock. Every other setting stays
   byte-equal. The script refuses unless the new snapshot is the root of a
   Git work tree, its commit is reachable from `refs/heads/main` of its own
   repository, the entry still names the snapshot you expected, and the new
   commit descends from it. A commit that `main` does not contain never goes
   live, and a concurrent activation is never silently reversed. An earlier
   commit of `main` stays eligible after `main` moves on. Missing or unreadable
   Git evidence is a refusal, never a pass. After a refusal that concerns the
   entry, read the entry again and decide from the new state.

   After a switch the script records it in `harness-activations.jsonl` beside
   the settings file and removes, with `git worktree remove` and no force, the
   snapshots beside the new one that nothing can use. It keeps the active and
   the previous entry, the newest three, every snapshot whose path a running
   process names in its command line or working directory, every snapshot
   whose commit `main` does not contain, and every snapshot that was active at
   any time since the oldest running Pi process started. Where the log does
   not reach back to that start, it keeps every snapshot made after it and the
   newest one made before it. Without process evidence it removes nothing. It
   prints the count, the space freed, and each kept snapshot with its reasons.
5. **Confirm.** Start a fresh Pi process on the configured route without a
   candidate package override. Check the actual loaded source and exercise the
   changed behaviour. Use isolated state where the check would otherwise write
   to a live store without authority.

An existing Pi process keeps its snapshot until restart. Hosts it starts
load that snapshot, even after the switch; the process can also wake an older
host against storage newer code wrote. Settle these combinations in step 3.
Use the [Agent restart path](../../extensions/agent/README.md#recovery-and-delivery)
only for an exact idle session whose restart the current grant covers. Idle
alone is not permission to restart. `/restart` reuses the installed Pi CLI
of that process; when Pi itself changes, launch from the upgraded installation.
Keep snapshots while a process or host uses them. Report activation and
retained older processes separately.

### Recover

A failed check before the switch leaves the activation route unchanged. For a
source-only fault, the delivery agent runs
`node scripts/activate.mts --rollback --expect <current> <earlier>` when
rollback is covered. It keeps the expected-entry check and the requirement
that the earlier snapshot holds a commit of `main`, and drops the descent
check. Confirm the rollback in a fresh process before reporting recovery.

A source rollback does not undo retained writes. If the new writer changed the
store, identify affected stores and consumers, settle writers at an authorised
boundary, and preserve a consistent copy with later writes. Recover or export
from an isolated copy with a matching release where possible. Before any
uncovered conversion, restoration or discard, show the affected stores,
consumers, backup and exact treatment of later writes for one decision. Keep
the original untouched by recovery until that act is authorised.

## Pi configuration

One local package entry points at the active snapshot. The manifest loads
its resources together; adding or removing an extension needs no settings
edit. [Storage host retirement](../pi-durable-harness.md#storage-host-retirement)
states what a reload refreshes.

[Shared startup instructions](../architecture.md#machine-configuration) apply
only through the selected Pi context file. Use the packaged Pillars corpus by
default. For a specific need to read live edits, the setup agent applies an
authorised `pillars.corpus` override and checks the resolved source.

A global context link to `config/pi/agent/AGENTS.md` or a Pillars override to
`pillars/` can expose the working tree outside snapshot activation. Keep each
intermediate state of a merge safe for those consumers, or coordinate a safe
boundary before it. Check the effective corpus in each kind of host that uses it.

## Shared acts

Independent work needs no claim, status read, or contact. Look at other work
before these acts only:

- **The switch.** Read `git log <active>..<new>` to know what else becomes
  active with your change. The lock and the expected-entry check protect the
  write.
- **A host-operation, stored-format, or host-contract change.** Follow step 3
  of [Activate](#activate).
- **Removing worktrees or branches you did not create.** Check that their
  work is on `main` and that no process or open effort uses them. Age alone is
  not a reason. Release snapshots need no such act: each switch removes the
  unused ones by the rules in [Activate](#activate) step 4, so do not remove
  them by other means.

A session that needs a quiet machine, for example for a timing measurement,
declares it; a session that sees the declaration holds its own full suite
until it clears. If several sessions need to combine their changes, agree who
will write each shared change before acting on the same resource.
[Agent delivery](../agent-delivery.md#coordinate-with-related-efforts) owns the
tools for claims and contact.

## Publication content review

Push `main` with `git push origin main` when the operator's current direction
permits publication. A push can carry many commits, and no other act waits for
it.

Before an authorised push, the publishing agent locates the effective hook
with `git rev-parse --path-format=absolute --git-path hooks/pre-push` from the
worktree root. If absent or managed without independent edits, run
`npm run hooks` there to install or refresh it. The hook refuses recognised
credential, private-key, personal-path and session-envelope signatures.
[The scanner](../../scripts/publication-scan.mts) defines the signatures.

The hook refuses the push if it cannot read `scripts/publication-scan.mts`.
It scans commit messages and changed file contents. An update uses the old
object from Git's pre-push input. A deletion adds no commits. The scanner
refuses refs that point to non-commit objects, including annotated tags. For a
new ref, it reads the refs advertised by the actual push location, not its
fetch URL or local copies of remote refs. If a successful lookup advertises
no refs, it scans all reachable history. If the lookup fails or an advertised
object is missing locally, the hook refuses the push. Check read access and
refresh refs from that exact destination before you retry.

The scanner reads UTF-8 text in bounded chunks, including large files and text
with stray zero bytes. It refuses uninspectable content, such as invalid UTF-8
or bytes that indicate an opaque format, with the commit, path, and reason.
A signature report names the commit, path, line, and rule without the matched
text. The scanner also redacts paths that contain a signature. Review the
outgoing diff for private context, task records, operator quotations, and
generated reports. A signature scan does not decide what is private.

The installer uses Git's effective path, including `core.hooksPath` and
worktree configuration. Keep an unmanaged or independently edited hook intact.
In that case run the scanner separately on the exact outgoing range, and leave
the existing hook enabled on the push. For an existing ref, use
`node scripts/publication-scan.mts <remote-oid>..<local-oid>` with the old object
advertised by the actual push location and the exact local object to push. For
a new ref, use the scanner's `--pre-push <remote> <location>` mode with the exact
Git ref record on standard input. Do not substitute a cached tracking ref or
bypass an existing hook. If the exact outgoing range is unavailable, hold the
push. If a ref changes after the check, check the new range before retrying.
