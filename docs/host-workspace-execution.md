# Native host workspace execution

## Scope and status

This mode connects conversation tasks to native Codex App Server processes. It
does not select projects, provision containers, create per-user homes, or restrict
filesystem/network access to the workspace. The configured workspace is the
default working directory; repository discovery, cloning and branch operations
belong to the agent and native tools.

The feature is opt-in. Implementing or building this feature does not migrate the
live service. Keep the old config, images, containers, volumes and migration
artifacts until an explicitly approved deployment and acceptance are complete.

## Configuration

Add this to private local configuration, not to a committed deployment config:

```json
{
  "execution": {
    "mode": "host-workspace",
    "workspaceRoot": "./workspace"
  }
}
```

The existing `personalAgent.enabled`, fixed owner and
`taskPlatformRollout.conversationScopedTasks` settings must remain enabled.
`projects` may be omitted or empty. Host control also uses the workspace and no
longer requires a configured host-control project. Existing project configuration
may be retained as historical deployment data; it is not used for host task
routing. Do not enable this mode on existing conversations before migration.

Native execution explicitly requests `danger-full-access` and approval policy
`never`, including resume with old default arguments. OS and administrator
requirements still apply. No sudo configuration is changed. Native HOME and
existing credentials are inherited; CODEX_HOME points to the existing controlled
Codex home. No credential file is copied over the host account's login state.

## Runtime behavior

- Each conversation retains its task identity, history and independent context.
- By default ordinary group work shares a durable FIFO queue across host tasks.
  Optional resource-aware concurrency is described below. Messages from the
  active requester in the same native session steer the running turn. In a
  shared group or topic, other requesters still get their own queued turns.
- Admin maintenance remains in the existing private Host Manager console with
  its deferred self-restart lifecycle; it is not a second tenant sandbox.
- Task creation, resume, stop and deletion never clone, reset, stash, or delete a
  repository. Deleting a task does not delete the workspace.
- Host tools provide artifact delivery when enabled, plus resource claims in
  adaptive scheduling mode.
  Retired project commands and callbacks return an explanatory response. Ordinary
  natural-language repository requests go directly to the agent.
- Artifacts are explicitly selected files, never an automatic workspace upload.
- Host mode does not run sandbox reclaim, ready-pool replenishment, Docker disk
  maintenance, container resource eviction or Docker memory sampling. Existing
  automatic cleanup settings are not changed by migration.
- Process generations are allocated durably. Unknown execution outcomes remain
  fenced rather than being replayed as new requests.

## Optional resource-aware scheduling

Set `execution.scheduling` to `"adaptive"` in **local configuration** to allow
different native conversation tasks to run concurrently. Omit it or use
`"serial"` for the original global queue. This does not introduce projects,
tenants, containers or a new permission boundary. The default is unchanged.

Each turn starts in read-only target discovery. Before business operations the
agent calls `host_execution_acquire` with existing absolute paths, read/write
intent, shared resource names and an optional independent execution strategy.
New files/directories claim their existing parent. Remote-only writes declare
their shared resource, even when no local path is needed. Use the same stable
name for the same database, deployment target, port or remote Git ref; declare
`global` if the effects cannot be located reliably.

- Independent paths can run in place. Overlapping read-only claims can coexist.
- Real paths and Git common directories detect aliases, directory ancestors,
  nested paths and separate existing worktrees of one repository.
- A conflict may use a new branch and worktree if committed HEAD is sufficient.
  The exact starting commit is pinned. Dirty source files are neither changed
  nor copied; the response explicitly reports that limitation.
- For a non-Git directory a task may copy explicitly selected necessary regular
  files (at most 256 files / 64 MiB). A source currently claimed for writing is
  not copied. Dependencies, credentials and live databases must not be selected
  as copy inputs. Copies do not automatically write results back.
- Shared resource conflicts cannot be solved by worktrees or copies. Unsafe or
  failed preparation waits instead. Only conflicts produce a queue notice;
  the pending tool call is resumed automatically when the resource is available,
  without model polling. Earlier overlapping waiters take precedence; unrelated
  tasks are not blocked by them.

Leases and wait state are stored in turn payloads; no schema migration is
required. Terminal turns release claims. Unknown submissions and historical
active turns without declarations remain fenced until reconciled. Stopping a
waiting turn cancels its wait. The event pump remains available while a tool
waits. A resource declaration is immutable during its turn; finish that turn
before expanding its operation scope.

Existing threads get a fresh tool-capable context before their next idle turn;
task identity and archived contexts remain intact. A single conversation thread
still executes one independent turn at a time: this change removes **cross-task**
global serialization, not the native thread's one-turn limitation. Host Manager
maintenance remains separate; coordinate it explicitly with business operations.

New worktrees/copies live under `.linkbot/parallel/`. Checkouts estimate tracked
file sizes and require an additional 2 GiB free reserve. Failed or completed preparations are retained; there is
no automatic cleanup, merge, stash, reset, source overwrite or volume deletion.
Apply existing publication guards in the actual result worktree before any
requested publish. A worktree shares repository configuration, refs and remotes;
those effects need shared resource declarations as well.

These are **cooperative** claims, not kernel-enforced locks. The agent retains
full host permissions and must obey the manager/tool contract; external programs
or a task that bypasses declarations are not isolated. Read-only discovery is
allowed concurrently, but business reads/writes must first claim their targets.

Rollback changes only scheduling to `"serial"` and restarts the gateway after
active work is stopped or finished. It must not terminate uncertain writes,
delete worktrees or restore a whole database snapshot. Existing output and dirty
files remain in their locations for explicit review/integration.

## Native tool entrypoints

On native process launch, private wrappers are generated under
`.link-bot/host-tools/bin`. Git and GitHub publication operations retain the
existing scripts and hooks, using the repository's actual remote. No repository
registration is required. Existing native credentials and credential helpers
remain in use. The publication policy remains local deployment data.

When `lark-cli` exists on the native PATH, its wrapper reuses native HOME,
serializes credential refresh and verifies the fixed agent owner through the
existing guard. Help works without account verification; business operations
require explicit user identity. Missing credentials are not repaired by asking a
group requester to authorize.

These wrappers are workflow checks, not an unbypassable security boundary. A
full-access agent can invoke other binaries or change writable local files.
Requester authorization, audience-aware disclosure and owner-only management
remain necessary even though filesystem isolation is absent.

## Offline migration

Build the source first. The migration CLI imports `dist` and does not invoke
Docker or make external writes. Commands below are for an approved maintenance
window, not instructions to run against the live system during development.

```sh
npm run build
node scripts/migrate-host-workspace.mjs inspect --manifest .link-bot/host-migration.json --workspace ./workspace
node scripts/migrate-host-workspace.mjs plan --manifest .link-bot/host-migration.json --workspace ./workspace
```

`inspect` performs no writes. `plan` creates a mode-0600 local manifest containing
affected task metadata, old contexts and explicit file-copy digests. It skips
archived historical tasks and does not scan credentials or discover Docker
volumes. There must be no active/uncertain execution. Pending project transitions
must be reconciled first, not discarded.

For files that exist only in retained sandbox storage, prepare an explicit local
mapping file and add `--files <mapping.json>` to inspect/plan:

```json
[
  {"source": "/absolute/path/to/retained/repository", "target": "repository"}
]
```

Targets are relative to the workspace and must not already exist. Copy preserves
Git metadata, untracked files and symlinks; no source is removed. Compare existing
host repositories separately and do not map over them. Only explicitly listed
trees are hashed or copied; large build caches can make this expensive. Do not
include credentials, temporary homes or an entire filesystem in file mappings.

After stopping intake/execution and reconciling pending submissions:

```sh
node scripts/migrate-host-workspace.mjs apply --manifest .link-bot/host-migration.json --offline
node scripts/migrate-host-workspace.mjs verify --manifest .link-bot/host-migration.json
```

`--offline` is an operator acknowledgement, not automatic process detection. Stop
the gateway through the existing maintenance workflow before applying. The CLI
also refuses persisted active or uncertain execution and uses compare-and-swap
for task/context writes. File copies precede one atomic task/context transaction.
Re-execution recovers a completed DB transaction even if saving the manifest was
interrupted. It never retries a business operation.

Task IDs, audience scopes, memberships, owners, bindings, turns and queued inputs
are retained. Old native contexts are archived in metadata, not deleted. Host
tasks start a new native context with a bounded, task-scoped handoff of prior
requests and previously delivered public answers. Container absolute paths are
not rewritten into session files or assumed to remain valid. The old thread ID
is retained in the migration record. Native thread IDs are therefore not promised
to remain unchanged; user-visible conversations and history do remain associated.

Switch the private execution config only after migration verification. Start the
gateway and use the existing deferred restart for an active Host Manager. Check
startup readiness and the messaging connection, not just process existence.

## Rollback and limits

Stop native execution and reconcile pending work first:

```sh
node scripts/migrate-host-workspace.mjs rollback --manifest .link-bot/host-migration.json --offline
```

Rollback restores the affected task's old runtime/context references while
retaining native contexts, turn history, source files and copied files. It never
restores the whole database or removes a volume. Restore the original program
and private config separately using the deployment manifest.

Rollback refuses outstanding queued work or changes to either copied file tree.
After real host edits, reconcile and explicitly transfer those edits before
reverting to an old volume. This is not an instant config-only rollback. File
changes outside the explicit copy mappings are not inventoried by this tool;
include them in the operator's rollback review. External side effects, such as
sent messages, created documents or pushed commits, cannot be undone by restoring
runtime metadata.

Archived tasks are left untouched by default. When such a conversation is needed again,
review and explicitly plan that task with `--tasks <task-id>` (comma-separated IDs
are supported); its archived state and pin are preserved. Do not automatically revive a historical
container or discard its old context.

## Acceptance checklist

1. Build and full regression suite pass.
2. Host application starts/recovers with a Docker runner that always throws and
   no configured projects or enabled user sandbox.
3. New group input starts in the configured native cwd with full-access settings.
4. Independent groups serialize; request and attachment destinations stay fixed.
5. Retired project commands, callbacks and fabricated dynamic calls cannot bind.
6. Native artifacts and owner-authorized document operations work end to end.
7. Wrong credentials and invalid public repository publication are rejected.
8. Migration dry-run, interrupted apply, verification and rollback pass on test
   fixtures without deleting source files or losing context history.
9. Real deployment, owner credential checks and client acceptance remain separate
   from offline tests. No test should create a real document or publish a repo.
