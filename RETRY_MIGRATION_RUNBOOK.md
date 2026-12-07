# Retry migration: deployment inventory and fencing gate

**Status: procedure to be completed by a deployment operator, not an attestation
that any real deployment has been inventoried or fenced.** Replay-safe socket
admission and automatic token/work reconciliation remain disabled. This checkout
has no deployment topology, historical snapshots or control over running writers.
A record supplied by a caller is not proof of a complete inventory.

## What must be inventoried

For each account and auth state, identify the full time interval during which a
retry receipt could still be redelivered. There is currently no established
protocol upper bound, so do not infer one from cache TTL or a migration deadline.
List every application version, replica, job, test or recovery worker, host,
region, backup, restored copy and failover system that could have consumed a retry
or sent the associated message in that interval. Include decommissioned and lost
stores, not just currently configured endpoints. List who owns each item, the
configuration/version and the evidence used to establish the list. Unknown
coverage is a blocker, not an empty store.

Repository-level locations to investigate (not a complete deployment inventory):

- `msgRetryCounterCache`: either the socket's process-local, TTL-based default or
  the application-supplied `CacheStore`. Inventory every instance and backing
  service, its namespace, lifetime, eviction, persistence and backup coverage.
  The generic `CacheStore` interface does not require enumeration or snapshot
  support. A restarted process or an expired/evicted cache cannot prove absence.
- Historical unversioned `${messageId}:${participant}` values and v2
  `retry:v2:` identities in those caches. The former omit chat and direction,
  and missing participant may have been written as `undefined` or `null`.
  Preserve ambiguous values; do not assign them to just one message/direction or
  interpret missing/expired entries as zero.
- Each application-configured `retryBudgetStore`, including non-SQLite custom
  adapters, prior or restored databases, and SQLite backups with committed WAL
  content. Enumerate budget counters, migration deadlines, attempts, integrity
  and mode markers, work/strategy records, policies, quarantines, migration
  manifests and alias-registry evidence. Do not assume a file path identifies a
  unique history: copies may diverge. Experimental token/work state is not used
  by the current socket, but other users of the exported adapter may have it.
- Auth/key stores and process-local caches relevant to PN/LID mappings, including
  the `lid-mapping` forward and reverse keys, plus any externally supplied mapping
  registry or USync evidence. Record provenance and validity interval; a current
  mapping or a consistent row count does not authenticate historical equivalence.
- Queues, durable outboxes, socket owners, pending network work, sender processes,
  and their retry/send logs or execution ownership evidence. SQLite commits do
  not determine whether an already issued send reached WhatsApp.

Keep snapshots and evidence in access-controlled storage: raw IDs, tokens,
work references and mapping keys can contain sensitive information. Do not put
those values into logs, PR comments or this repository. Record protected snapshot
identifiers and integrity hashes in the operator's inventory, not the data itself.

## Fence and snapshot procedure

1. Establish an account-level maintenance boundary and identify an accountable
   operator and an independent reviewer. Prevent new traffic and disable every
   process, scheduled job, failover and automatic restart capable of accepting,
   preparing or sending retry work. A per-process mutex, database marker or
   closed socket alone is not a deployment-wide fence.
2. Revoke or isolate old writers' ability to access **all** stores and send paths,
   using controls appropriate to the deployment. Verify the controls from each
   execution environment and confirm no old process or queued job can restart.
   Quarantine triggers only cover some ordinary SQL writes in the same database;
   clients that can modify schema, separate stores, and permits already returned
   are outside their guarantee.
3. Drain or terminate in-flight work and establish that its owner cannot resume.
   A terminated sender may have already sent: classify the outcome as unknown,
   never as definitely unsent. If the owner cannot be fenced, stop migration.
4. Take consistent, protected snapshots of all stores and relevant mapping
   evidence **after** the fence. Use a database-supported consistent SQLite
   backup, not a blind copy of an active database file without its WAL. Record
   capture time, store identity, configuration, integrity check, scope and any
   missing/expired/unenumerable history. Do not change or prune original evidence.
5. Independently reconcile the topology inventory with configuration/deployment
   history and storage owners. The reviewer signs off on scope, omissions,
   mapping provenance and the fence. If a store is missing, expired, lost,
   non-enumerable or unauthenticated, the affected scope remains blocked; no
   declaration that the remaining list is complete repairs missing evidence.
6. Keep the fence in force through any later migration and verification. Restart
   must not reactivate an old binary or stale snapshot. Rollback of code or data
   must not restore a writer that bypasses the new authority. If the fence is
   lost or a source changes, invalidate the inventory and repeat the procedure.

## Reconciliation gate, not an implemented algorithm

No implementation currently establishes complete alias coverage or migrates
historical token/work records. Before implementing or running it, define and
review a versioned contract covering: enumeration of all old identities and
alias/device forms; conflicting or unavailable mappings; legacy keys whose scope
is ambiguous; duplicate versus disjoint tokens; counters and integrity markers;
work references and all pending, attempted and terminal outcomes; capacity limits;
atomic source fencing and durable idempotent checkpoints; crash/restart; and
independent post-migration verification. Do not merge conflicting work references,
replay an attempted item, refund a budget, or infer that a missing record is zero.
A pending item may only receive a permit if its whole history and every prior
possible sender have been accounted for under the fence.

`migrateCounterAliases` is an experimental, explicitly listed SQLite counter-only
primitive. Its source-membership checks are **not** discovery or proof of list
completeness. It cannot be used to certify that the procedure above succeeded.
Do not use it for production cutover based solely on a successful return value.
The existing socket uses the ordinary counter path and is not replay-safe.

## Deployment information needed to proceed

The deployment owner must provide a non-secret topology and retention description:
which versions and workers ran per account, all configured retry stores and cache
implementations (including lost/expired ones), snapshot/enumeration capability,
where historical mapping evidence comes from, and which controls can fence old
writers and senders. Describe gaps explicitly. Do not paste credentials, raw
message IDs, phone numbers, LIDs, tokens or database contents into chat.
