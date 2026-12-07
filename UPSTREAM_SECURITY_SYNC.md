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
