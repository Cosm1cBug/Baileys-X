# Upstream security synchronization — work in progress

This is a preliminary audit, not a claim of complete coverage or a production
security certification. Comparisons use official WhiskeySockets/Baileys tags
`v7.0.1` (`6d89e12bbe6d1520505e8df8ea3cd405a25cd116`), `v7.0.2`
(`161a8bf3096a6e1096035bd9b0b065594edf2140`), and `v7.1.1`
(`46c93ffb2c1d90400abcb14a4c31b7e4be732e66`). Upstream 7.1.1 moved the
library into `packages/baileys`; compare that path rather than treating the
old root `src` deletion as a removal of functionality. Review of the 7.1.x
changes is **not complete**.

## 7.0.2 advisory triage

| Area | Preliminary classification | Status and follow-up |
| --- | --- | --- |
| Noise certificate chain, GHSA-xq6x-f65q-gm4j | Safe to port | Ported upstream root/intermediate/leaf verification and Curve.verify return-value fix; mock root is explicit config. Synthetic certificate tests; no live handshake verification. |
| Retry spoofing, GHSA-mchp-4q3r-rw7m | Conflicting implementation | Removed received-message insertion into the shared resend cache, preserving the local retry coordinator and budgets. The `getMessage` callback returns only content, not provenance: applications must filter to outgoing `fromMe` messages. Does not solve replay protection; PR #61 stays experimental. |
| Malformed stanza and stream errors, GHSA-mpch-h3qj-2v56 | Conflicting implementation | Ported empty chatstate guard and frame listener error handling while retaining offline requester; validate interaction with all socket/backpressure tests. Existing verified media streaming differs upstream and needs continued comparison. |
| Media SSRF and MAC, GHSA-j837-5w38-8ccf | Conflicting implementation | Restricted message-selected hosts/direct paths and media redirects. Existing verified downloader authenticates the complete object before returning plaintext, including ranges, unlike upstream streaming. Review interoperability and redirects/custom dispatchers further. Explicit host overrides are trusted application configuration. |
| Link preview SSRF, GHSA-cwvh-p3gm-x27q | Conflicting implementation | Existing separate safe fetcher checks addresses at connection time, bounds downloads, limits redirects and strips non-allowlisted headers. Compare all upstream edge cases and proxy semantics; do not replace it blindly. 7.1.1 adds IPv6 `3fff::/20` exclusion, which is already in `preview-address.ts`. |
| Windows auth paths, GHSA-6v5f-rv4q-qmqr | Safe to port | Ported backslash escaping and sender-key group validation. Sanitization is not injective and does not defend an attacker who controls the auth directory itself or symlinks. Preserve existing atomic file writing. |
| libsignal logging, GHSA-26m9-5cgg-jg63 | Safe to port | Raised libsignal minimum to 6.0.1 and ported upstream fallback redaction and regression test. Installed dependency lock resolves 6.0.1. |

## 7.1.x security-relevant follow-ups reviewed

- `4ac0017168090e028464c3aebdf1867db559b13f` fixes media and
  preview behavior after 7.0.2. This branch now accepts an exact explicitly
  configured custom HTTPS media host, follows only redirect statuses, and
  rejects a 304 without treating it as a Boom status. For media ranges it
  deliberately strips the caller's Range header and authenticates the full
  encrypted object before returning selected bytes; upstream instead skips MAC
  validation for partial downloads. Preview fetches have fixed page/image byte
  limits and a stricter direct transport; proxies/dispatchers are not supported,
  so upstream's optional proxy compatibility and connect-time trust assumptions
  are not adopted. `3fff::/20` is already blocked. A non-Error thumbnail failure
  now keeps the text preview. Our positive bounded timeout policy intentionally
  differs from upstream timeout-zero behavior. Quoted charset decoding and broader
  redirect compatibility remain interoperability differences to investigate.
- `3b310f9d6287309b74338d7d6a23d71250d165a5` scopes device domain per
  device; also ported 7.1.1's device-99 hosted/LID handling from the final tree.
  Regression tests cover mixed hosted/plain devices and both identity domains.
  This is addressing behavior, not authenticated evidence for retry migration.
- `859beba855c47ab9f55884952a6958f7f77a5c3b` removes the WebSocket
  `unexpected-response` listener that prevents `ws` aborting a non-101 upgrade.
  Ported with a local HTTP regression; this intentionally removes forwarding
  that event. No live WhatsApp connection was tested.
- The 7.1.1 multi-file auth implementation distinguishes missing files from
  corrupt content and read/delete I/O errors. Local reads now fail closed for
  malformed/null records and malformed top-level credentials; I/O errors and
  failed deletes propagate. Local atomic unique temporary-file writes and Windows
  rename retries are retained. Unlike upstream, there is no `.bak` rotation,
  automatic backup recovery or auth-directory enumeration; migration and stale
  backup semantics must be assessed separately. Missing files still cannot prove
  that state was never lost, and these checks are not a complete schema validator.
- The public upstream advisory list also contains the older
  GHSA-qvv5-jq5g-4cgg (self-only protocol message spoofing); this branch has a
  self-only `fromMe` guard in `process-message.ts`. Its full attack surface and
  all interacting 7.1.x changes still require dedicated adversarial review.
- 7.1.1 replaces the Signal backend, Noise session and app-state sync with
  monorepo/Rust components and changes auth migration, key locking, duplicate
  decryption and skipped-key preservation. The relevant compatibility commits
  (including `893e5348`, `d61eec8d`, and `a1ace047`) cannot be cherry-picked as
  equivalent standalone fixes for this JS backend. Review cross-version session
  fixtures, rollback, ownership, cryptographic verification and races before
  adopting any part. Existing tests do not certify those architectures.

## 7.1.x review queue (not completed)

| Module/change | Preliminary classification | Reason / next step |
| --- | --- | --- |
| Protococktail and generated wire data | Architectural migration | Compare protocol data and compatibility; do not wholesale replace local generated schema. |
| Noise/Rust core | Architectural migration | 7.1.1 uses `NoiseSession` from `@whiskeysockets/baileys-core`; review certificate verification, key ownership, platform and lifecycle behavior separately. |
| Link previews | Conflicting implementation | Upstream 7.1 adds global dispatcher/proxy handling, redirect status changes and thumbnail limits. Compare against stricter local direct transport and limits; proxy connect-time verification differs. |
| Auth state | Conflicting implementation | Review 7.1 auth corruption, atomicity and migration behavior against local multi-file and SQLite stores. |
| Media | Conflicting implementation | Review 7.1 media and ffmpeg changes against verified downloads, existing no-shell subprocess and local limits. |
| Retry receipts, socket dispatch, lifecycle | Architectural migration | Compare handler semantics, retry spoofing, owner fencing, socket lifecycle and our queue/backpressure tests. No replay-safe socket integration until the separate identity/migration/recovery gates pass. |
| App state | Architectural migration | Independently review sync, integrity, recovery and storage compatibility. |
| Offline queue and backpressure | Already implemented locally, comparison pending | Preserve local behavior when regression tests establish it is valuable; do not assume upstream equivalents. |

All other modules and subsequent 7.1.x security-relevant commits remain to be
classified. A dedicated branch based on official 7.1.1 cannot be created in this
fixed-branch session; the ongoing comparison is on the existing experimental
branch and is not equivalent to the requested integration branch.
