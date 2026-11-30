# Retry replay safety: design constraints and evidence

Status: **design gate, not implemented**. The socket continues to use the existing
retry counter path; the SQLite `consumeOnce` primitive alone does not make retry
receipts replay-safe. Do not connect it to socket receipt processing until the
gates below are met and the end-to-end regression suite passes.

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

A raw `count`-based token and the correct alias merge are therefore **candidates
for investigation, not approved wire semantics**. Do not infer a safe expiry
period from the TTL of a cache or from another implementation's message retention.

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
from the budget ledger; the current SQLite primitive does not do this.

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
