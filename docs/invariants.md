# Domain Invariants, Proofs, and Counterexamples

This document records the implicit invariants governing Jetyet's accounting, access control, subscription rendering, scheduling, task queue, chart aggregation, and cryptography subsystems. Each invariant includes its formal statement, either a proof or a counterexample discovered in the codebase (along with the fix applied), and the corresponding `fast-check` property test suite in [properties.test.ts](../tests/properties.test.ts).

---

## 1. Reset Schedule Monotonicity & Non-Drift

**Symbols**: `nextReset`, `previousBoundary`, `resetUsage`, `refreshPeriods` in [accounting.ts](../src/server/accounting.ts).

### Formal Statement
For any valid reset policy $p \in \text{Reset}$ (validated by `resetSchema` in [schemas.ts](../src/shared/schemas.ts)) and any timestamp $t \in \mathbb{Z}$ (epoch milliseconds):
1. **Strict forward progress**: $\text{nextReset}(p, t) > t$.
2. **Monthly clamping without drift**: For $p = (\text{monthly}, d, h)$ with $1 \le d \le 31, 0 \le h \le 23$, the boundary in year-month $(y, m)$ in `Asia/Hong_Kong` (UTC+8) is day $\min(d, \text{daysInMonth}(y, m))$ at hour $h:00:00.000$. Shorter months (e.g., February) do not mutate $d$ for subsequent months.
3. **Interval phase alignment**: For $p = (\text{interval}, \Delta, a)$ with $\Delta \ge 1$ days ($P = \Delta \cdot 86{,}400{,}000\text{ ms}$) and $t \ge a$, $\text{nextReset}(p, t) = a + kP$ for some integer $k \ge 1$, and after any scheduled `resetUsage`, $u.\text{start} \le t < u.\text{next}$ with $(u.\text{start} - a) \bmod P = 0$ and $u.\text{next} - u.\text{start} = P$.
4. **Manual reset schedule preservation**: `resetUsage(s, e, true)` zeros `inbound` and `outbound` and sets `start = now`, while preserving `next = u.next` unchanged.

### Proof (Monthly) & Counterexample (Interval)
- **Proof (Monthly)**: Let $b(y, m)$ be the UTC+8 boundary in month $(y, m)$. Since $b(y, m)$ lies inside month $(y, m)$, $b(y, m + 1)$ lies strictly inside month $(y, m + 1)$, so $b(y, m + 1) > \text{endOfMonth}(y, m) \ge t$. Checking months $m$ and $m + 1$ in order is therefore guaranteed to find the unique smallest boundary $> t$.
- **Counterexample Found & Fixed (`previousBoundary` interval drift)**: Prior to our fix, `previousBoundary(p, now, first)` computed `first + Math.floor((now - first) / P) * P` using `u.next` (`first`) as the phase origin instead of `p.anchor`. If a user's reset policy was updated or migrated with a non-aligned `u.next`, scheduled resets preserved that phase offset forever instead of aligning to `p.anchor`.
  - **Concrete counterexample**: `anchor = 2026-01-01T00:00:00Z`, `days = 10`, stale `u.next = 2026-01-05T00:00:00Z`, `now = 2026-01-12T00:00:00Z` yielded `start = 2026-01-05T00:00:00Z` while `nextReset` yielded `2026-01-21T00:00:00Z` ($16$-day period instead of $10$, and $(u.\text{start} - a) \bmod P \neq 0$).
  - **Fix**: `previousBoundary` now anchors on `Date.parse(p.anchor)` whenever `now >= anchor`, guaranteeing $(u.\text{start} - a) \bmod P = 0$ and $u.\text{next} - u.\text{start} = P$.

---

## 2. Traffic Counter Monotonicity, Conservation, & Out-of-Order Safety

**Symbols**: `addObservation`, `nodeDelta` in [accounting.ts](../src/server/accounting.ts).

### Formal Statement
For any entity $e$, source $s$, and sequence of observations $(e_i, \text{in}_i, \text{out}_i, t_i)$ with $\text{in}_i, \text{out}_i \in \mathbb{Z}_{\ge 0}$:
1. **Non-negativity**: Returned deltas $(\Delta\text{in}, \Delta\text{out})$ satisfy $\Delta\text{in} \ge 0 \land \Delta\text{out} \ge 0$, and `usage.inbound`, `usage.outbound` never decrease except on reset or explicit correction.
2. **Idempotence**: Repeating the exact same $(\text{epoch}, \text{in}, \text{out})$ yields $(0, 0)$.
3. **Telescoping conservation**: Within a single period (no resets, $t_i \ge u.\text{start}$) and same epoch with monotone counters, $\sum \Delta\text{in}_i = \text{in}_n - \text{in}_0$ (or $\text{in}_n$ if initial observation is a non-host node baseline without prior reset).
4. **Out-of-order safety**: Any delayed observation with $t < \text{prev.at}$ must return $(0, 0)$ without mutating `counters` or emitting a false `traffic.gap` alert.

### Counterexample Found & Fixed (`nodeDelta` out-of-order regression)
- **Proof (`addObservation`)**: Line 154 guards `if (prev && at < prev.at) return { inbound: 0, outbound: 0 };`. Every branch either computes `inbound - prev.inbound >= 0` (when `inbound >= prev.inbound` and `outbound >= prev.outbound`) or sets `din = 0, dout = 0` (on rollback/epoch change/cross-reset gap).
- **Counterexample Found & Fixed (`nodeDelta`)**: `nodeDelta` had no `at < prev.at` guard.
  - **Concrete counterexample**: Observation 1 at `t = 2000` with `(epoch="e1", inbound=500, outbound=500)` followed by delayed Observation 2 at `t = 1000` with `(epoch="e1", inbound=300, outbound=300)` caused `nodeDelta` to overwrite `counters` back to `(300, 300, at=1000)` and record a spurious `traffic.gap` event and alert. Subsequent Observation 3 at `t = 3000` with `(600, 600)` then double-counted `+300` instead of `+100`.
  - **Fix**: Added `if (prev && at < prev.at) return { inbound: 0, outbound: 0 };` to `nodeDelta`.

---

## 3. Sample & Retention Aggregation Conservation

**Symbols**: `sample`, `retention` in [accounting.ts](../src/server/accounting.ts).

### Formal Statement
For any set of minute-level samples on entity $e$ with $t < \text{cutoff}_{\text{hour}}$ (or hour samples with $t < \text{cutoff}_{\text{day}}$), running `retention(s)` once or repeatedly across late-arriving samples preserves:
1. $\sum \text{inbound}$, $\sum \text{outbound}$, $\sum \text{observations}$, and $\sum \text{successes}$ across all resolutions for entity $e$.
2. $\max(\text{cpu\_max})$, $\max(\text{memory\_max})$, $\max(\text{disk\_max})$, and $\max(\text{traffic\_available})$ (preserving `NULL` iff all inputs are `NULL`).
3. Non-null resource metrics (`memory`, `disk`) are preserved even when `cpu` is `NULL` (e.g., first control-plane sample before two same-boot CPU ticks exist).

### Two Counterexamples Found & Fixed (`sample` & `retention`)
- **Counterexample A (`sample` with `cpu: null`)**: `metric_count` was computed solely from `metrics.cpu` (`metrics.cpu == null ? 0 : 1`). When `collectControlPlane` recorded `{ cpu: null, memory: 45, disk: 30 }`, `metric_count` was `0`, so `retention()` computed `SUM(memory * 0) / NULLIF(SUM(0), 0) = NULL`, silently erasing `memory` and `disk` averages.
  - **Fix**: `metric_count` is `1` whenever any of `cpu`, `memory`, or `disk` is non-null, and both `sample()` and `retention()` guard each metric independently against `NULL`.
- **Counterexample B (`retention` `ON CONFLICT DO NOTHING`)**: `retention()` used `ON CONFLICT(entity,at,resolution) DO NOTHING` before deleting source rows. If an `hour` or `day` bucket already existed from an earlier `retention()` pass and a delayed/older minute sample in that same bucket was later compacted, `DO NOTHING` discarded its `inbound`, `outbound`, `observations`, and `successes` permanently.
  - **Fix**: Replaced `DO NOTHING` with `ON CONFLICT(entity,at,resolution) DO UPDATE SET ...` merging all additive counters, weighted averages, and maxima.

---

## 4. Quota & Access-Control Isolation

**Symbols**: `counted`, `exhausted`, `userAllowed`, `nodeAllowed` in [accounting.ts](../src/server/accounting.ts); `subscriptionNodes` in [subscriptions.ts](../src/server/subscriptions.ts); `/auth/hysteria/:node/:secret` and `/sub/:token` in [api.ts](../src/server/api.ts).

### Formal Statement (Proven by Case Analysis)
1. **Direction monotonicity**: For `inbound >= 0, outbound >= 0`, `counted({ direction: "both" }, u) === u.inbound + u.outbound >= Math.max(counted({ direction: "in" }, u), counted({ direction: "out" }, u))`.
2. **Unlimited exemption**: `limit === null` implies `exhausted(s, e) === false` regardless of usage.
3. **Host-user conjunction**: VPN authentication returns `{ ok: true }` only when `!node.deleted && node.status === "ready" && node.enabled && !node.deleting && !host.deleted && host.enabled && !host.deleting && !exhausted(s, host)` AND `!user.deleted && user.enabled && (!user.expires || Date.parse(user.expires) > now) && !exhausted(s, user) && user.nodeIds.includes(node.id)` (or matching `probeToken`).
4. **Empty-node subscription routing**: When `subscriptionNodes(s, u).length === 0`, built-in `mihomo` and `sing-box` templates yield `choices = ["DIRECT"]` while `shadowrocket` returns HTTP 403.

---

## 5. Template Preview Redaction & Credential Non-Leakage

**Symbols**: `redact`, `redactPreview`, `redactSingBoxPreview`, `validateStructure`, `render` in [templates.ts](../src/server/templates.ts).

### Formal Statement
1. **Portal preview isolation**: In `"portal-preview"` and `"assigned-preview"` modes, rendered output never contains the user's real `vpnToken`, `user.name`, or any authorized node's real `address`, `port`, `hopping`, `sni`, `certSha256`, `certSpkiSha256`, or `echConfig`.
2. **Credential field masking**: `redact()` scrubs `/sub/<token>`, `/set-password#<token>`, `scheme://userinfo@host`, query parameters whose decoded key matches `isCredentialField`, and object properties matching `isCredentialField`, while explicitly preserving `certificate_public_key_sha256` / `client_certificate_public_key_sha256` in live/admin configs (and redacting them when `previewTls = true`).
3. **Structural soundness**: `validateStructure` rejects any mihomo config missing `proxies`, `proxy-groups`, `rules`, or `dns`, any non-string or duplicate proxy/group name, any reserved proxy name collision, any empty proxy-group without `use`/`include-all*`, or any rule targeting an unknown policy.

### Counterexample Found & Fixed (`validateStructure` & `redactPreview`)
- **Counterexample**: A YAML template with numeric proxy name (`name: 123`) passed `!item?.name` in `validateStructure` (truthy `123`), whereas sing-box checked `typeof outbound?.tag !== "string"`; and calling `redactPreview` on a YAML document lacking `proxies` or `proxy-groups` threw an uncaught `TypeError: config["proxy-groups"].map is not a function`.
  - **Fix**: Added `typeof item?.name !== "string"` in `validateStructure` and explicit structural array checks in `redactPreview`.

---

## 6. Task Queue Exclusivity & Lease Fencing

**Symbols**: `enqueue`, `claim`, `finish` in [tasks.ts](../src/server/tasks.ts).

### Formal Statement (Proven by SQLite `BEGIN IMMEDIATE` Serialization)
1. **Per-host concurrency bound**: At any instant, for every `host`:
   - At most $1$ task with `kind != 'kick'` has `state = 'running'`.
   - At most $1$ task with `kind = 'kick'` has `state = 'running'`.
   - Urgent kicks (`monitor = true`) bypass queued deployments/upgrades and vice versa.
2. **Lease fencing**: `claim()` runs inside `db.transaction(...).immediate()`. Expired leases (`lease < now`) are reset to `state = 'queued', owner = NULL` before selecting the next task. `finish()` updates `WHERE id=? AND owner=?`, so a stale worker whose lease expired cannot overwrite a new owner's task state.

---

## 7. Chart Bucket Duration Positivity

**Symbols**: `pickBucket`, `withTrafficDuration` in [operations.ts](../src/server/routes/operations.ts).

### Formal Statement (Proven by Arithmetic Bounds)
For any finite `start < end`:
1. `pickBucket(start, end, maxPoints)` returns $b \ge 60{,}000$ such that $\frac{\text{end} - \text{start}}{b} \le \text{clampedMaxPoints}$ (where $24 \le \text{clampedMaxPoints} \le 360$).
2. Every bucket row produced by `GROUP BY CAST(at / b AS INTEGER)` has `row.at <= at`, `bucketEnd = row.at + b`. For all interior buckets, `durationMs = bucketEnd - Math.max(row.at, firstSlot)`. Note: if `sampledUntil` is strictly less than `firstSlot` in the very first partial minute (which only happens if a sample's `at` precedes `start` — excluded by `at >= start`), `observedEnd >= firstSlot`, so `durationMs >= 0` for all samples with `at >= start`.

---

## 8. Cryptographic Vault, Constant-Time Comparison, DNS & Version Ordering

**Symbols**: `vault`, `same`, `digest` in [crypto.ts](../src/server/crypto.ts); `isValidDnsName`, `compareHysteriaVersion` in [tls.ts](../src/shared/tls.ts).

### Formal Statement
1. **Vault authenticated encryption**: For any 64-hex-char AES-256 key $K$ and UTF-8 plaintext $m$, `vault(K).open(vault(K).seal(m)) === m`; flipping any bit in the Base64-decoded ciphertext/IV/tag or decrypting with $K' \neq K$ throws an authentication error.
2. **Constant-time equality**: `same(a, b) === (a === b)` for all UTF-8 strings $a, b$ (modulo SHA-256 collision resistance) because both inputs are hashed to fixed 64-byte hex digests before `timingSafeEqual`.
3. **Version total preorder**: `compareHysteriaVersion(a, b)` defines a strict weak ordering (antisymmetric and transitive) on `v2.y.z` triples.
4. **DNS name validity**: `isValidDnsName(v)` rejects empty strings, length $> 253$, single-label names, colons, IPv4 dotted quads, and labels violating RFC 1123 lowercase alphanumeric/hyphen rules.
