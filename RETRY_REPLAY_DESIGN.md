# Retry replay safety: design constraints and evidence

Status: **design gate, not implemented**. The socket continues to use the existing
retry counter path; the SQLite `consumeOnce` primitive alone does not make retry
receipts replay-safe. Do not connect it to socket receipt processing until the
gates below are met and the end-to-end regression suite passes.

The deployment-side inventory and fencing procedure is documented in
[RETRY_MIGRATION_RUNBOOK.md](RETRY_MIGRATION_RUNBOOK.md). It is a checklist,
not evidence that any deployment has completed it.

## Decisions

- Derive attempt tokens deterministically from stable protocol evidence. The same
  logical receipt must yield the same token; distinct legitimate attempts must not
  collide. Do not use timestamps, handler-generated randomness, or mutable fields.
- Normalize identity once before deriving either the budget identity or the token.
  PN and LID aliases must share a namespace, while device distinctions remain
  whenever relevant. Missing or contradictory mappings must not silently create
  a second budget.
- One authoritative atomic mechanism must mediate all budget consumption for an
  identity. Missing or contradictory state with evidence of previous attempts
  fails closed. Migration must preserve existing counts and be idempotent across
  interruption and restart. Old binaries and external writers must be fenced or
  stopped; the current SQLite marker cannot constrain code that ignores it.
- Acceptance consumes budget once; send outcomes are separate. Do not refund on
  encryption, network or socket failure. Recovery must not manufacture a new
  token or charge the same accepted attempt again.
- User-selected conservative policy: if retained evidence matches an incoming
  attempt but cannot distinguish a replay from a genuinely new request, do not
  create another charge or work item; report it as `ambiguous`. This may suppress
  a legitimate retry after requester state loss. The originally accepted pending
  work remains eligible for its one committed claim; ambiguity does not cancel
  it or grant another send permit. This policy does not establish a token format
  and cannot detect a replay that yields a different token.
- The user additionally chose **one accepted retry per canonical budget identity**:
  all subsequent requests for that identity are treated as ambiguous, even if a
  count changes. This intentionally sacrifices later legitimate retries. The
  experimental `acceptConservative` uses a single versioned marker scoped to the
  canonical key, rather than claiming that a wire field identifies attempts.
  SQLite stores a per-key strategy marker in the same transaction and rejects
  mixing conservative and identified-token writers. This only works when every
  writer uses this adapter, all aliases already share the same canonical key,
  and historical state is migrated or fenced; none of these are established for
  socket use. Existing work records without a strategy marker and nonzero prior
  counters without work history fail closed and require explicit migration.
- As an experimental migration safety primitive, `quarantineKeys` atomically and
  idempotently blocks current-adapter budget operations, acceptance, and work
  transitions for a supplied bounded list of exact keys without altering counts
  or records. Callers must discover all aliases themselves. It is permanent in
  this adapter and does not implement migration, alias resolution, or release.
  SQLite triggers now prevent ordinary inserts, updates and deletes to quarantined
  counter, token and work rows, and prevent ordinary update/delete of quarantine
  markers, including for older writers sharing this database. This is not a full
  old-writer fence: clients using other caches/databases or able to alter schema
  can bypass it, not all auxiliary tables are guarded, and a permit already
  returned to a worker cannot be revoked. Stop/fence all such writers and in-flight
  sends before relying on it. Diagnostic reads may still expose records; do not
  send based on them. Loss or deletion of all quarantine evidence is undetectable.
- The experimental SQLite `migrateCounterAliases` supports only an offline,
  operator-supplied complete set of existing v2 **counter-only** source rows for
  a supplied canonical target. One immediate transaction checks registry health,
  sums the source counts (conservative if attempts overlap), persists a migration
  manifest, preserves source counters, and quarantines source keys. If the sum is
  positive it creates a terminal `unknown` historical marker so the conservative
  strategy blocks any additional retry; if zero, it permits one later retry.
  Repeating the same manifest checks the retained evidence and is idempotent.
  Missing counters, tokenized/work histories, pre-existing targets and conflicting
  manifests fail closed. SQLite triggers fence ordinary same-database old writes,
  and crash tests cover before/after commit. Each listed v2 source is decoded and
  re-derived against the pinned registry in the same transaction, rejecting a
  mismatch with the supplied target. This verifies membership, not completeness
  or mapping provenance. The caller must independently verify all aliases and
  source provenance, stop writers using other stores, and fence in-flight sends.
  This API does not discover aliases or migrate caches, legacy-only keys,
  old work, or pre-marker work/registry state. Manifests and source tombstones
  remain indefinitely and lack a separate aggregate cap. It is not wired to
  socket admission and is not a complete production migration.
- Define a protocol-supported replay horizon before any token pruning. Retain
  enough durable evidence that cleanup cannot reopen a consumed budget. Enforce
  both per-key and aggregate retry limits and bound token storage and queues.
  Instrument duplicates, exhaustion, storage errors, pending recovery and outcomes
  without exposing sensitive message or identity data.

## Evidence and remaining uncertainty

Local `sendRetryRequest` emits `retry.id` and an increasing `retry.count` derived
from its local budget, and outgoing retry handling reads the count. This is
consistent with using an attempt ordinal, but it does **not** prove that all
WhatsApp clients preserve an ordinal across duplicate delivery, never reuse it for
a later legitimate request, or preserve it across restarts. Current receive code
also defaults malformed or missing counts to one; that is unsuitable as an
idempotency rule. Multi-ID receipts need an explicit per-message interpretation.

As a cross-check, [whatsmeow retry.go at
3fe87b230cba979d8c5ebbcc23d22b75952d55c3](https://github.com/tulir/whatsmeow/blob/3fe87b230cba979d8c5ebbcc23d22b75952d55c3/retry.go)
reads retry ID and count; its sending path increments a process-local retry count
and can derive a later count from an encrypted retry message after restart. Its
receiver also uses a separate local counter. This is implementation evidence,
not a WhatsApp protocol guarantee or evidence of a duplicate-receipt horizon.
No code from that project was imported.

The local LID mapping store can return device-specific PN/LID mappings, and a
forward PN lookup may perform network-backed USync. Mappings can be unavailable
or change. A fallback from a missing mapping to the original JID would create
separate budgets; changing a previously used canonical identity can do the same.
Existing raw-PN and raw-LID budget records and token records require an atomic,
conservative migration or an explicit fail-closed policy. In particular, taking
only the maximum of two independently consumed alias counters is not sufficient
when their accepted attempts may be disjoint. The current v2 key deliberately
uses raw identifiers, and the existing normalizer that removes device information
is not suitable for device-specific retry identities.

### Concrete counterexamples and evidence still required

- `sendRetryRequest` emits the incoming budget's `count`; with the default
  ephemeral store, cache loss/restart can make two local charges for the same
  identity both emit count `1`. This is reproduced in
  `src/__tests__/Utils/retry-protocol-evidence.test.ts`. Thus `(identity, count)`
  alone is not proven to distinguish new requests; a persistent receiving-side
  token ledger cannot repair a remote sender's reused ordinal. A socket-level
  regression also invokes the actual `sendRetryRequest` twice with the same
  message, clears its ephemeral cache between calls, and observes identical
  emitted receipt nodes (including registration) in
  `src/__tests__/Socket/retry-budget-integration.test.ts`. This demonstrates an
  indistinguishable-input case in the local implementation: no deterministic
  receiver using those identical receipt bytes can distinguish retransmission
  from a later request after state loss. The test uses synthetic input and does
  not make claims about behavior of other clients or servers.
- The receipt handler collects `attrs.id` and item IDs and applies one retry
  node's `count` to the resend batch, but there is no evidence that the ordinal
  describes each item independently. The current fixtures are synthetic tests of
  this code, not captured wire evidence.
- `jidNormalizedUser` removes device suffixes. `jidDecode` is permissive: for
  example, extra device separators may be ignored and non-numeric devices may
  decode as `NaN`. It must not be used alone to validate retry identity evidence.
  The existing raw v2 budget key distinguishes PN and LID aliases. These local
  counterexamples are also covered by the evidence tests.
- `LIDMappingStore` caches mappings independently per instance. A PN-to-LID
  remap can leave a second instance using the old forward value, while the old
  LID reverse mapping can still resolve to that PN. The evidence test reproduces
  this with two stores and shared backing keys. Its current `getPNForLID` path
  also returns no mapping for `@hosted.lid` inputs. These are implementation
  observations, not proof that a remap is valid protocol behavior.
- A public [whatsmeow hosted-device retry report](https://github.com/tulir/whatsmeow/issues/1302)
  includes a redacted device-specific `@hosted.lid` receipt and describes a
  failure after rewriting its domain to `@lid`. This is a user report, not an
  authoritative protocol specification; it reinforces that hosted domains and
  device identifiers must not be discarded without evidence.
- Protocol documentation or representative, privacy-safe traces must establish
  whether duplicate delivery preserves a stable receipt identifier; how new
  attempts remain distinguishable after requester restart/cache loss; how IDs,
  counts and devices relate in multi-message receipts; PN/LID mapping lifetime
  and contradictions; and the maximum redelivery interval. Traces are evidence
  of observed behavior, not by themselves a universal guarantee. Without this,
  automatically accepting a guessed token risks either duplicate sends or
  suppressing a legitimate retry.

An isolated `retryAliasCandidate` utility can strictly validate an externally
supplied user-level PN/LID pair and preserve an input's device and hosted domain
while producing a PN-form candidate. It intentionally distinguishes absent device
from explicit zero and rejects malformed, unpaired or cross-domain inputs. This
is conservative candidate formatting, not proof of protocol equivalence: if
absent device and explicit zero are the same protocol device, this formatting
would split a budget, so their meaning must be resolved before use. The pair is
not authenticated, alias changes are not reconciled, and the utility is not
used in socket processing. An experimental SQLite evidence registry can pin
caller-supplied user-level pairs with a shared row limit and reject conflicting
PN or LID pairs atomically. A conflicting pair permanently blocks the entire
registry, including unrelated pins, until a future explicit reconciliation
procedure; this is an availability trade-off and does not revoke previously
returned results. Missing registry state fails closed, including databases from
prior versions of this experimental registry, which need an explicit migration.
Its experimental `canonicalKey` resolves chat and participant using a single
registry snapshot, supports numeric user JIDs and numeric group JIDs, and
rejects unknown domains and missing mappings. It folds explicit `:0` into absent
primary device; the local `jidEncode` omits device zero and reverse mapping can
emit it, but this is a conservative policy that may over-block if those forms
have a different meaning in a context. Direct-chat device variants are folded
into their user-level chat identity, while the explicit participant retains its
nonzero device and hosted domain. This deliberately errs toward suppressing
retries rather than splitting chat budgets and may over-block if a device-scoped
chat has distinct semantics. The output is only a candidate: mappings are not
authenticated, and state can change after the snapshot. For the canonical key
prefix, the current SQLite work adapter rechecks registry health in the same
transaction as acceptance and transitions, so a previously observed conflict or
missing evidence blocks those operations. It does not rederive or authenticate
the key, reconcile legacy aliases, revoke already-issued permits, or constrain
older writers. Canonicalization is not integrated with migration, release or
old-writer fencing. A transactional count seal
now detects missing pair rows and a missing integrity marker when other evidence
survives; pre-seal registry records fail closed pending explicit migration.
Equal-count substitutions, coordinated corruption, and loss of all evidence are
not detectable. It does not validate provenance or establish that a pair remains valid. Do not treat a pin
as authorization to accept or send retry work. Persisting such candidates without an
atomic alias authority and migration would still create separate budgets.

A raw `count`-based token and the correct alias merge are therefore **candidates
for investigation, not approved wire semantics**. No protocol identity is
implemented by the experimental service. Do not infer a safe expiry period from
the TTL of a cache or from another implementation's message retention.

## Phase 1 transition contract (proposed, not integrated)

`src/Utils/retry-work-state.ts` models these transitions as a pure function with
unit tests. It is not a durable ledger, does not claim work atomically, and is
not wired to the socket. Its send permit is only provisional until a storage
transaction commits; external fencing cannot be verified by the model.

The caller may act only after the atomic storage transaction commits. A newly
accepted token creates exactly one `pending` work item in the same transaction as
its budget charge. Duplicate acceptance must return the existing item without a
second charge or a second work item. The item contains a bounded durable work
reference; token/identity derivation and reference storage are separate gates.

- `pending` → `attempted(owner)`: one worker wins an atomic claim and only that
  newly committed transition grants permission to begin a send. A repeated claim,
  even by the same owner, does not grant permission to send again. A competing
  owner cannot claim an attempted item.
- `attempted(owner)` → `succeeded` or `failed`: only the recorded owner may
  commit the outcome. Repeating the identical outcome is a no-op; contradictory
  outcomes fail closed. Neither transition alters the consumed budget.
- `pending` → `cancelled`: allowed before an attempt, including revocation or
  shutdown policy. Cancellation never refunds the charge. A repeated cancellation
  is a no-op; an attempted item cannot be cancelled as though no send began.
- `attempted(owner)` → `unknown`: a recovery operator may classify an abandoned
  claim only after externally fencing the owner so it cannot send or commit an
  outcome. A lease timeout alone is not fencing. The state machine cannot itself
  verify an external fence. `unknown` is terminal for automatic sending: an
  explicit reconciliation policy is required. The same unknown classification is
  idempotent; a stale owner cannot overwrite it with success or failure.
- `succeeded`, `failed`, `unknown`, and `cancelled` are terminal for this model;
  recovery does not automatically send them again or create another token. Failed
  work requires explicit operational handling rather than a refund. A network
  failure can be ambiguous and must not be interpreted as proof of non-delivery.

The preferred SQLite deployment uses an application-owned `better-sqlite3`
connection configured and verified for WAL, `synchronous=FULL`, and a busy
timeout on each connection. The storage-facing work contract is driver-neutral;
its callers must await either synchronous or asynchronous implementations. The
same SQLite tests run against better-sqlite3 and, where available, node:sqlite,
including separate-process writers. Native driver dependencies remain optional
for consumers. The experimental `RetryWorkService` wraps the driver-neutral
store for acceptance, claims, outcomes, cancellation and one-at-a-time recovery
inspection. A matching store token is reported by the service as `ambiguous`
and via an identifier-free observation; it is not accepted again. It accepts
pre-established opaque keys and tokens; it does not derive
or validate protocol identity, migrate existing budgets, send messages, or fence
owners. Its identifier-free synchronous observations count operations, including
idempotent calls; errors include invalid transitions as well as storage failures.
The experimental `executePending` helper claims before invoking an application
callback and records an explicitly returned outcome. A callback exception, an
invalid result, a crash, or a failed outcome write leaves the item attempted;
the helper never retries it automatically. The callback is responsible for
reference validation, ownership and interpreting outcomes; this is not fencing or
proof that a network effect occurred exactly once. It never automatically reclaims
attempted work. The future socket path must go
through a retry service rather than issuing database operations directly; no such
socket integration is enabled.

The experimental SQLite adapter now atomically commits acceptance, token and a
pending work reference, and serializes transitions across connections. It limits
active pending/attempted work with a shared database policy. Pending records can
be inspected after restart, but attempted records are not automatically reclaimed;
`classify-unknown-after-fence` trusts the caller's assertion and provides no fence.
The adapter provides a bounded, keyset-based scan of pending and attempted work,
validating each result against ledger evidence. The scan is not a stable snapshot
across calls; recovery must repeat passes and serialize its operational policy.
Neither scanning nor classifying an attempt fences its owner. Work references are
opaque and not validated against actual messages. The adapter does not derive
protocol tokens or normalize identities. Existing tokenized attempts cannot be
implicitly converted to work records. Older writers are not fenced. A shared
`maxRetained` policy caps the number of attempt-token rows and work rows each;
counts are checked inside the write transaction across keys and processes. When
full, new work is rejected without pruning evidence or charging the budget;
duplicates and terminal transitions still work. Once the policy is activated,
this version's `consumeOnce` also fails closed at the cap. The policy is set by
the first work-acceptance call, even when that call is full or exhausted; all
workers must use identical policy values. Older binaries, direct database writes,
and `consumeOnce` before policy activation are not fenced. Existing evidence may
already exceed the cap; no existing rows are deleted. This bounds rows, not all
SQLite bytes or legacy counter rows, and is not an aggregate time-based rate
limit. Global counts scan retained rows during writes and may be expensive.
Cross-checks detect a work/token mismatch but cannot detect coordinated
substitutions, deleted policies, or loss of all evidence. These APIs are not
wired into socket replay.

Pending work may be enumerated after restart; an attempted item is not automatically
reclaimed. A durable implementation must serialize claims and outcomes across
processes, reject invalid or corrupt transitions, bound pending/attempted work, and
persist the work reference with acceptance. No external side effect is atomic with
SQLite. If an implementation returns an uncommitted transition as a send permit,
these rules do not hold.

## Required outcome model

The durable ledger must separate at least:

1. `pending`: receipt accepted and budget consumed atomically with its token and
   durable work record; duplicate receipt cannot create a second charge.
2. `attempted`: a worker has claimed the work and begun a resend. The claim needs
   bounded ownership/lease and concurrency rules; starting the resend consumes
   no additional budget.
3. `outcome`: success, failure or unknown. A failure remains charged. A crash
   before a send can recover pending work. A crash after a send begins but before
   its outcome is persisted is inherently ambiguous: resending may duplicate a
   network effect, while not resending may lose delivery. A protocol-supported
   idempotent resend or an explicit classification/reconciliation policy is
   required; an SQL transaction cannot make a network operation exactly once.

Never mark a work item successful solely because budget consumption committed.
Define cancellation, revocation, lease expiry, shutdown and bounded backlog
behavior before implementing recovery. Persist and expose outcomes separately
from the budget ledger; the experimental SQLite work records do this, but are not
yet integrated with socket sends or a complete recovery procedure.

## Required verification before socket integration

- Duplicate separate receipt events map to one token and one budget charge;
  legitimate subsequent attempts map to distinct tokens. Invalid, missing,
  contradictory or ambiguous protocol fields fail closed.
- Same message IDs in different chats are independent; PN/LID variants share the
  correct budget; relevant devices and incoming/outgoing direction stay distinct.
- Atomic counter, token and pending-work writes across concurrent processes;
  missing/corrupt evidence and token or counter write failures fail closed.
- Existing v2 and legacy counts survive idempotent migration and interruption,
  including both alias namespaces and old-writer fencing. Cache eviction or loss
  must not be presented as recoverable when no evidence survives.
- Failed send and every crash boundary retain the charge and have an explicit,
  tested pending/attempted/outcome recovery policy.
- Token retention and aggregate/per-key throttles are bounded and do not reopen
  prior budgets. Metrics cover duplicates, exhaustion, storage failures, backlog,
  recovery and outcomes.
- Validate against representative protocol traces or authoritative documentation;
  unit tests of an assumed token format alone cannot establish wire correctness.

The existing retry cache is ephemeral by default. SQLite atomicity coordinates
counter operations across connections but does not make multiple sockets sharing
Signal authentication state safe. No live WhatsApp verification has been done.
