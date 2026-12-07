import { retryAliasCandidate, type RetryAliasPair, retryAliasUserJid } from './retry-alias-candidate'
import { retryBudgetKey, type RetryBudgetReplayStore } from './retry-budget'
import {
	CONSERVATIVE_RETRY_TOKEN,
	type RetryWorkEvent,
	type RetryWorkState,
	type RetryWorkStrategy,
	transitionRetryWork
} from './retry-work-state'

export type SQLiteRetryWork = { key: string; token: string; workRef: string; state: RetryWorkState }
export type SQLiteRetryWorkStore = RetryBudgetReplayStore & {
	/** Block these exact keys in this database, including ordinary older SQL writers; see fencing limitations. */
	quarantineKeys(keys: string[]): void
	/** Offline counter-only migration; callers must stop external writers and enumerate every alias. */
	migrateCounterAliases(target: string, sources: string[]): { status: 'migrated' | 'existing'; count: number }
	acceptWork(
		key: string,
		limit: number,
		initial: number,
		token: string,
		workRef: string,
		maxActive: number,
		maxRetained: number,
		strategy?: RetryWorkStrategy
	): { status: 'accepted' | 'duplicate' | 'exhausted' | 'full' | 'retention-full'; count: number }
	getWork(key: string, token: string): SQLiteRetryWork | undefined
	nextPending(): SQLiteRetryWork | undefined
	/** One active item after the cursor; repeat scans because concurrent changes are not a snapshot. */
	nextActive(after?: { key: string; token: string }): SQLiteRetryWork | undefined
	transitionWork(key: string, token: string, event: RetryWorkEvent): { state: RetryWorkState; sendPermit: boolean }
}

/** Minimal synchronous SQLite API compatible with better-sqlite3 and node:sqlite. */
export type RetryBudgetSQLiteDatabase = {
	exec(sql: string): unknown
	prepare(sql: string): {
		get(...params: (string | number | null)[]): unknown
		run(...params: (string | number | null)[]): unknown
	}
}

/** Configure and verify an application-owned, file-backed SQLite connection before use. */
export function configureSQLiteRetryDatabase(db: RetryBudgetSQLiteDatabase, busyTimeoutMs = 5000): void {
	if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 2147483647) {
		throw new Error('Invalid SQLite busy timeout')
	}

	db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = ${busyTimeoutMs}`)
	const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined
	const synchronous = db.prepare('PRAGMA synchronous').get() as { synchronous?: unknown } | undefined
	const timeout = db.prepare('PRAGMA busy_timeout').get() as { timeout?: unknown } | undefined
	if (journal?.journal_mode !== 'wal' || synchronous?.synchronous !== 2 || timeout?.timeout !== busyTimeoutMs) {
		throw new Error('SQLite retry database requires WAL, synchronous FULL and the configured busy timeout')
	}
}

/**
 * Create an atomic persistent counter store using an application-owned SQLite connection.
 * Do not close the connection while sockets use it. Counters are intentionally not expired.
 * Configure WAL and a busy timeout on the connection before constructing this adapter.
 */
export function makeSQLiteRetryBudgetStore(db: RetryBudgetSQLiteDatabase): SQLiteRetryWorkStore {
	db.exec(`CREATE TABLE IF NOT EXISTS retry_budget (
		budget_key TEXT PRIMARY KEY,
		attempts INTEGER NOT NULL CHECK (typeof(attempts) = 'integer' AND attempts >= 0)
	);
	CREATE TABLE IF NOT EXISTS retry_budget_meta (
		name TEXT PRIMARY KEY,
		value INTEGER NOT NULL CHECK (typeof(value) = 'integer' AND value >= 0)
	);
	CREATE TABLE IF NOT EXISTS retry_budget_attempt (
		budget_key TEXT NOT NULL,
		token TEXT NOT NULL,
		PRIMARY KEY (budget_key, token)
	);
	CREATE TABLE IF NOT EXISTS retry_budget_attempt_mode (
		budget_key TEXT PRIMARY KEY
	);
	CREATE TABLE IF NOT EXISTS retry_budget_attempt_integrity (
		budget_key TEXT PRIMARY KEY,
		recorded INTEGER NOT NULL CHECK (typeof(recorded) = 'integer' AND recorded >= 0)
	);
	CREATE TABLE IF NOT EXISTS retry_budget_quarantine (budget_key TEXT PRIMARY KEY);
	CREATE TABLE IF NOT EXISTS retry_alias_counter_migration (
		target TEXT PRIMARY KEY,
		manifest TEXT NOT NULL,
		attempts INTEGER NOT NULL CHECK (typeof(attempts) = 'integer' AND attempts >= 0)
	);
	CREATE TABLE IF NOT EXISTS retry_alias_counter_migration_source (
		source TEXT PRIMARY KEY,
		target TEXT NOT NULL,
		attempts INTEGER NOT NULL CHECK (typeof(attempts) = 'integer' AND attempts >= 0)
	);
	CREATE TABLE IF NOT EXISTS retry_work_mode (budget_key TEXT PRIMARY KEY);
	CREATE TABLE IF NOT EXISTS retry_work_strategy (
		budget_key TEXT PRIMARY KEY,
		strategy TEXT NOT NULL CHECK (strategy IN ('identified', 'conservative'))
	);
	CREATE TABLE IF NOT EXISTS retry_work (
		budget_key TEXT NOT NULL,
		token TEXT NOT NULL,
		work_ref TEXT NOT NULL,
		status TEXT NOT NULL CHECK (status IN ('pending','attempted','succeeded','failed','unknown','cancelled')),
		owner TEXT,
		PRIMARY KEY (budget_key, token)
	);
	CREATE INDEX IF NOT EXISTS retry_work_status ON retry_work (status);
	CREATE TABLE IF NOT EXISTS retry_work_policy (
		name TEXT PRIMARY KEY,
		value INTEGER NOT NULL CHECK (typeof(value) = 'integer' AND value > 0)
	);
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_budget_insert BEFORE INSERT ON retry_budget
	WHEN EXISTS (SELECT 1 FROM retry_budget_quarantine WHERE budget_key = NEW.budget_key)
	BEGIN SELECT RAISE(ABORT, 'retry budget quarantined'); END;
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_budget_update BEFORE UPDATE ON retry_budget
	WHEN EXISTS (SELECT 1 FROM retry_budget_quarantine WHERE budget_key IN (OLD.budget_key, NEW.budget_key))
	BEGIN SELECT RAISE(ABORT, 'retry budget quarantined'); END;
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_budget_delete BEFORE DELETE ON retry_budget
	WHEN EXISTS (SELECT 1 FROM retry_budget_quarantine WHERE budget_key = OLD.budget_key)
	BEGIN SELECT RAISE(ABORT, 'retry budget quarantined'); END;
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_attempt_insert BEFORE INSERT ON retry_budget_attempt
	WHEN EXISTS (SELECT 1 FROM retry_budget_quarantine WHERE budget_key = NEW.budget_key)
	BEGIN SELECT RAISE(ABORT, 'retry budget quarantined'); END;
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_attempt_update BEFORE UPDATE ON retry_budget_attempt
	WHEN EXISTS (SELECT 1 FROM retry_budget_quarantine WHERE budget_key IN (OLD.budget_key, NEW.budget_key))
	BEGIN SELECT RAISE(ABORT, 'retry budget quarantined'); END;
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_attempt_delete BEFORE DELETE ON retry_budget_attempt
	WHEN EXISTS (SELECT 1 FROM retry_budget_quarantine WHERE budget_key = OLD.budget_key)
	BEGIN SELECT RAISE(ABORT, 'retry budget quarantined'); END;
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_work_insert BEFORE INSERT ON retry_work
	WHEN EXISTS (SELECT 1 FROM retry_budget_quarantine WHERE budget_key = NEW.budget_key)
	BEGIN SELECT RAISE(ABORT, 'retry budget quarantined'); END;
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_work_update BEFORE UPDATE ON retry_work
	WHEN EXISTS (SELECT 1 FROM retry_budget_quarantine WHERE budget_key IN (OLD.budget_key, NEW.budget_key))
	BEGIN SELECT RAISE(ABORT, 'retry budget quarantined'); END;
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_work_delete BEFORE DELETE ON retry_work
	WHEN EXISTS (SELECT 1 FROM retry_budget_quarantine WHERE budget_key = OLD.budget_key)
	BEGIN SELECT RAISE(ABORT, 'retry budget quarantined'); END;
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_marker_update BEFORE UPDATE ON retry_budget_quarantine
	BEGIN SELECT RAISE(ABORT, 'retry quarantine is permanent'); END;
	CREATE TRIGGER IF NOT EXISTS retry_quarantine_marker_delete BEFORE DELETE ON retry_budget_quarantine
	BEGIN SELECT RAISE(ABORT, 'retry quarantine is permanent'); END`)
	const selectMigration = db.prepare('SELECT manifest, attempts FROM retry_alias_counter_migration WHERE target = ?')
	const insertMigration = db.prepare(
		'INSERT INTO retry_alias_counter_migration (target, manifest, attempts) VALUES (?, ?, ?)'
	)
	const selectMigrationSource = db.prepare(
		'SELECT target, attempts FROM retry_alias_counter_migration_source WHERE source = ?'
	)
	const insertMigrationSource = db.prepare(
		'INSERT INTO retry_alias_counter_migration_source (source, target, attempts) VALUES (?, ?, ?)'
	)
	const insertHistoricalWork = db.prepare(
		"INSERT INTO retry_work (budget_key, token, work_ref, status, owner) VALUES (?, ?, 'historical-migration:v1', 'unknown', 'historical-migration:v1')"
	)
	const selectQuarantine = db.prepare('SELECT 1 AS present FROM retry_budget_quarantine WHERE budget_key = ?')
	const insertQuarantine = db.prepare('INSERT OR IGNORE INTO retry_budget_quarantine (budget_key) VALUES (?)')
	const select = db.prepare('SELECT attempts FROM retry_budget WHERE budget_key = ?')
	const insert = db.prepare('INSERT INTO retry_budget (budget_key, attempts) VALUES (?, ?)')
	const update = db.prepare('UPDATE retry_budget SET attempts = ? WHERE budget_key = ?')
	const initDeadline = db.prepare('INSERT OR IGNORE INTO retry_budget_meta (name, value) VALUES (?, ?)')
	const readDeadline = db.prepare('SELECT value FROM retry_budget_meta WHERE name = ?')
	const selectAttempt = db.prepare('SELECT 1 AS present FROM retry_budget_attempt WHERE budget_key = ? AND token = ?')
	const countAttempts = db.prepare('SELECT COUNT(*) AS total FROM retry_budget_attempt WHERE budget_key = ?')
	const insertAttempt = db.prepare('INSERT INTO retry_budget_attempt (budget_key, token) VALUES (?, ?)')
	const readAttemptMode = db.prepare('SELECT 1 AS present FROM retry_budget_attempt_mode WHERE budget_key = ?')
	const activateAttemptMode = db.prepare('INSERT OR IGNORE INTO retry_budget_attempt_mode (budget_key) VALUES (?)')
	const readIntegrity = db.prepare('SELECT recorded FROM retry_budget_attempt_integrity WHERE budget_key = ?')
	const insertIntegrity = db.prepare('INSERT INTO retry_budget_attempt_integrity (budget_key, recorded) VALUES (?, 0)')
	const updateIntegrity = db.prepare('UPDATE retry_budget_attempt_integrity SET recorded = ? WHERE budget_key = ?')
	const workMode = db.prepare('SELECT 1 AS present FROM retry_work_mode WHERE budget_key = ?')
	const activateWorkMode = db.prepare('INSERT OR IGNORE INTO retry_work_mode (budget_key) VALUES (?)')
	const readWorkStrategy = db.prepare('SELECT strategy FROM retry_work_strategy WHERE budget_key = ?')
	const insertWorkStrategy = db.prepare('INSERT INTO retry_work_strategy (budget_key, strategy) VALUES (?, ?)')
	const workCount = db.prepare('SELECT COUNT(*) AS total FROM retry_work WHERE budget_key = ?')
	const activeCount = db.prepare("SELECT COUNT(*) AS total FROM retry_work WHERE status IN ('pending', 'attempted')")
	const unmatchedWork = db.prepare(`SELECT 1 AS present FROM retry_work w
		LEFT JOIN retry_budget_attempt a ON a.budget_key = w.budget_key AND a.token = w.token
		WHERE w.budget_key = ? AND a.token IS NULL LIMIT 1`)
	const selectActive = db.prepare(`SELECT budget_key, token, work_ref, status, owner FROM retry_work
		WHERE status IN ('pending', 'attempted') AND (budget_key > ? OR (budget_key = ? AND token > ?))
		ORDER BY budget_key, token LIMIT 1`)
	const selectFirstActive = db.prepare(`SELECT budget_key, token, work_ref, status, owner FROM retry_work
		WHERE status IN ('pending', 'attempted') ORDER BY budget_key, token LIMIT 1`)
	const selectWork = db.prepare(
		'SELECT budget_key, token, work_ref, status, owner FROM retry_work WHERE budget_key = ? AND token = ?'
	)
	const selectPending = db.prepare(
		"SELECT budget_key, token, work_ref, status, owner FROM retry_work WHERE status = 'pending' ORDER BY budget_key, token LIMIT 1"
	)
	const insertWork = db.prepare(
		"INSERT INTO retry_work (budget_key, token, work_ref, status, owner) VALUES (?, ?, ?, 'pending', NULL)"
	)
	const updateWork = db.prepare('UPDATE retry_work SET status = ?, owner = ? WHERE budget_key = ? AND token = ?')
	const insertWorkPolicy = db.prepare("INSERT OR IGNORE INTO retry_work_policy (name, value) VALUES ('max_active', ?)")
	const readWorkPolicy = db.prepare("SELECT value FROM retry_work_policy WHERE name = 'max_active'")
	const insertRetentionPolicy = db.prepare(
		"INSERT OR IGNORE INTO retry_work_policy (name, value) VALUES ('max_retained', ?)"
	)
	const readRetentionPolicy = db.prepare("SELECT value FROM retry_work_policy WHERE name = 'max_retained'")
	const totalRetainedTokens = db.prepare('SELECT COUNT(*) AS total FROM retry_budget_attempt')
	const totalRetainedWork = db.prepare('SELECT COUNT(*) AS total FROM retry_work')

	const retentionFull = (maxRetained: number): boolean => {
		const tokens = (totalRetainedTokens.get() as { total?: unknown } | undefined)?.total
		const work = (totalRetainedWork.get() as { total?: unknown } | undefined)?.total
		if (
			typeof tokens !== 'number' ||
			!Number.isSafeInteger(tokens) ||
			tokens < 0 ||
			typeof work !== 'number' ||
			!Number.isSafeInteger(work) ||
			work < 0
		) {
			throw new Error('Invalid retry evidence capacity')
		}

		return tokens >= maxRetained || work >= maxRetained
	}

	const read = (key: string): number | undefined => {
		const row = select.get(key) as { attempts?: unknown } | undefined
		if (row === undefined) return undefined
		const value = row.attempts
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
			throw new Error('Invalid stored retry budget count')
		}

		return value
	}

	// Must be called inside the same write transaction that initializes or changes the budget.
	const validateEvidence = (key: string, count: number | undefined) => {
		if (selectQuarantine.get(key)) throw new Error('Retry budget is quarantined')
		if (key.startsWith('retry:canonical:v1:')) {
			// Must be read in this same transaction as the work operation. A key
			// derived earlier cannot authorize work after the registry is blocked.
			const tables = db
				.prepare(
					"SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table' AND name IN ('retry_alias_evidence', 'retry_alias_evidence_integrity', 'retry_alias_evidence_policy', 'retry_alias_evidence_state')"
				)
				.get() as { total?: unknown } | undefined
			if (tables?.total !== 4) throw new Error('Retry alias registry unavailable or inconsistent')
			const total = (
				db.prepare('SELECT COUNT(*) AS total FROM retry_alias_evidence').get() as { total?: unknown } | undefined
			)?.total
			const recorded = (
				db.prepare("SELECT recorded FROM retry_alias_evidence_integrity WHERE name = 'pairs'").get() as
					| { recorded?: unknown }
					| undefined
			)?.recorded
			const blocked = (
				db.prepare("SELECT blocked FROM retry_alias_evidence_state WHERE name = 'registry'").get() as
					| { blocked?: unknown }
					| undefined
			)?.blocked
			const capacity = (
				db.prepare("SELECT value FROM retry_alias_evidence_policy WHERE name = 'max_pairs'").get() as
					| { value?: unknown }
					| undefined
			)?.value
			if (
				typeof total !== 'number' ||
				!Number.isSafeInteger(total) ||
				total < 0 ||
				recorded !== total ||
				blocked !== 0 ||
				typeof capacity !== 'number' ||
				!Number.isSafeInteger(capacity) ||
				capacity < 1 ||
				capacity > 100000000 ||
				total > capacity
			) {
				throw new Error('Retry alias registry unavailable or inconsistent')
			}
		}

		const row = countAttempts.get(key) as { total?: unknown } | undefined
		const total = row?.total
		if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) {
			throw new Error('Invalid retry attempt evidence')
		}

		const integrityRow = readIntegrity.get(key) as { recorded?: unknown } | undefined
		const hasWorkMode = Boolean(workMode.get(key))
		const strategyRow = readWorkStrategy.get(key) as { strategy?: unknown } | undefined
		const strategy = strategyRow?.strategy
		if ((hasWorkMode && strategy !== 'identified' && strategy !== 'conservative') || (!hasWorkMode && strategyRow)) {
			throw new Error('Retry work strategy missing or inconsistent')
		}

		if (
			strategy === 'conservative' &&
			(total > 1 || (total === 1 && !selectAttempt.get(key, CONSERVATIVE_RETRY_TOKEN)))
		) {
			throw new Error('Inconsistent conservative retry evidence')
		}

		const workTotal = (workCount.get(key) as { total?: unknown } | undefined)?.total
		if (
			typeof workTotal !== 'number' ||
			!Number.isSafeInteger(workTotal) ||
			workTotal < 0 ||
			(!hasWorkMode && workTotal > 0) ||
			(hasWorkMode && (workTotal !== total || Boolean(unmatchedWork.get(key))))
		) {
			throw new Error('inconsistent retry work evidence')
		}

		const attemptMode = Boolean(readAttemptMode.get(key)) || total > 0 || integrityRow !== undefined || hasWorkMode
		if (count === undefined && attemptMode) throw new Error('Retry attempts have no budget counter')
		if (attemptMode) {
			const recorded = integrityRow?.recorded
			if (typeof recorded !== 'number' || !Number.isSafeInteger(recorded) || recorded < 0 || recorded !== total) {
				throw new Error('inconsistent retry budget: attempt integrity mismatch')
			}
		}

		if (count !== undefined && total > count)
			throw new Error('inconsistent retry budget: counter below attempt evidence')
		return { attemptMode, total, strategy }
	}

	const decodeWork = (value: unknown): SQLiteRetryWork | undefined => {
		if (value === undefined) return undefined
		const row = value as {
			budget_key?: unknown
			token?: unknown
			work_ref?: unknown
			status?: unknown
			owner?: unknown
		}
		if (
			typeof row.budget_key !== 'string' ||
			!row.budget_key ||
			typeof row.token !== 'string' ||
			!row.token ||
			typeof row.work_ref !== 'string' ||
			!row.work_ref
		)
			throw new Error('Invalid retry work record')
		let state: RetryWorkState
		if (row.status === 'pending' || row.status === 'cancelled') {
			if (row.owner !== null) throw new Error('Invalid retry work owner')
			state = { status: row.status }
		} else if (
			row.status === 'attempted' ||
			row.status === 'succeeded' ||
			row.status === 'failed' ||
			row.status === 'unknown'
		) {
			if (typeof row.owner !== 'string' || !row.owner || Buffer.byteLength(row.owner) > 256)
				throw new Error('Invalid retry work owner')
			state = { status: row.status, owner: row.owner }
		} else throw new Error('Invalid retry work state')
		return { key: row.budget_key, token: row.token, workRef: row.work_ref, state }
	}

	// Verifies each supplied v2 key against the pinned mapping in this transaction.
	// It cannot prove that the list includes every historical key or external store.
	const verifyMigrationSource = (target: string, source: string) => {
		const encoded = source.slice('retry:v2:'.length)
		let parts: unknown
		try {
			const bytes = Buffer.from(encoded, 'base64url')
			if (bytes.toString('base64url') !== encoded) throw new Error('Invalid encoding')
			parts = JSON.parse(bytes.toString('utf8'))
		} catch {
			throw new Error('Invalid retry migration source identity')
		}

		if (!Array.isArray(parts) || parts.length !== 4) throw new Error('Invalid retry migration source identity')
		const [direction, chat, messageId, participant] = parts
		if (
			(direction !== 'incoming' && direction !== 'outgoing') ||
			typeof chat !== 'string' ||
			!chat ||
			typeof messageId !== 'string' ||
			!messageId ||
			Buffer.byteLength(messageId) > 512 ||
			typeof participant !== 'string' ||
			!participant ||
			retryBudgetKey({ direction, chat, messageId, participant }) !== source
		)
			throw new Error('Invalid retry migration source identity')

		const findPn = db.prepare('SELECT pn, lid FROM retry_alias_evidence WHERE pn = ?')
		const findLid = db.prepare('SELECT pn, lid FROM retry_alias_evidence WHERE lid = ?')
		const resolve = (jid: string) => {
			const base = retryAliasUserJid(jid)
			const pair = (findPn.get(base) ?? findLid.get(base)) as RetryAliasPair | undefined
			if (!pair || typeof pair.pn !== 'string' || typeof pair.lid !== 'string')
				throw new Error('Retry alias mapping missing')
			const forward = findPn.get(pair.pn) as RetryAliasPair | undefined
			const reverse = findLid.get(pair.lid) as RetryAliasPair | undefined
			if (forward?.pn !== pair.pn || forward.lid !== pair.lid || reverse?.pn !== pair.pn || reverse.lid !== pair.lid)
				throw new Error('Contradictory retry alias mapping')
			return retryAliasCandidate(jid, pair).replace(/:0@/, '@')
		}

		const canonicalChat =
			/^\d+(?:-\d+)?@g\.us$/.test(chat) && Buffer.byteLength(chat) <= 256 ? chat : retryAliasUserJid(resolve(chat))
		const canonicalParticipant = resolve(participant)
		const derived = `retry:canonical:v1:${Buffer.from(JSON.stringify([direction, canonicalChat, messageId, canonicalParticipant])).toString('base64url')}`
		if (derived !== target) throw new Error('Retry migration source does not match target')
	}

	const validateWorkEvidence = (key: string, total: number) => {
		const row = workCount.get(key) as { total?: unknown } | undefined
		if (typeof row?.total !== 'number' || !Number.isSafeInteger(row.total) || row.total < 0 || row.total !== total) {
			throw new Error('inconsistent retry work evidence')
		}
	}

	return {
		migrateCounterAliases(target, sources) {
			if (
				typeof target !== 'string' ||
				!target.startsWith('retry:canonical:v1:') ||
				Buffer.byteLength(target) > 4096 ||
				!Array.isArray(sources) ||
				sources.length < 1 ||
				sources.length > 64 ||
				sources.some(
					source => typeof source !== 'string' || !source.startsWith('retry:v2:') || Buffer.byteLength(source) > 4096
				) ||
				new Set(sources).size !== sources.length
			)
				throw new Error('Invalid retry alias migration')
			const ordered = [...sources].sort()
			const manifest = JSON.stringify(ordered)
			db.exec('BEGIN IMMEDIATE')
			try {
				validateEvidence(target, read(target))
				for (const source of ordered) verifyMigrationSource(target, source)
				const existing = selectMigration.get(target) as { manifest?: unknown; attempts?: unknown } | undefined
				if (existing) {
					if (
						existing.manifest !== manifest ||
						typeof existing.attempts !== 'number' ||
						!Number.isSafeInteger(existing.attempts) ||
						existing.attempts < 0
					)
						throw new Error('Conflicting retry alias migration')
					let sum = 0
					for (const source of ordered) {
						const row = selectMigrationSource.get(source) as { target?: unknown; attempts?: unknown } | undefined
						if (
							!row ||
							row.target !== target ||
							typeof row.attempts !== 'number' ||
							!Number.isSafeInteger(row.attempts) ||
							row.attempts < 0 ||
							read(source) !== row.attempts ||
							!selectQuarantine.get(source)
						)
							throw new Error('Inconsistent retry alias migration evidence')
						sum += row.attempts
						if (!Number.isSafeInteger(sum)) throw new Error('Invalid retry alias migration total')
					}

					const targetCount = read(target)
					validateEvidence(target, targetCount)
					if (sum !== existing.attempts || targetCount === undefined || targetCount < sum)
						throw new Error('Inconsistent retry alias migration evidence')
					if (sum > 0) {
						const work = decodeWork(selectWork.get(target, CONSERVATIVE_RETRY_TOKEN))
						if (
							!work ||
							work.workRef !== 'historical-migration:v1' ||
							work.state.status !== 'unknown' ||
							work.state.owner !== 'historical-migration:v1'
						)
							throw new Error('Inconsistent retry alias migration evidence')
					}

					db.exec('COMMIT')
					return { status: 'existing', count: existing.attempts }
				}

				const targetCount = read(target)
				const targetEvidence = validateEvidence(target, targetCount)
				if (targetCount !== undefined || targetEvidence.attemptMode)
					throw new Error('Retry migration target is not empty')
				let total = 0
				const sourceCounts: number[] = []
				for (const source of ordered) {
					if (selectMigrationSource.get(source)) throw new Error('Retry alias source already migrated')
					const count = read(source)
					const evidence = validateEvidence(source, count)
					if (count === undefined || evidence.attemptMode)
						throw new Error('Retry alias source requires manual reconciliation')
					total += count
					if (!Number.isSafeInteger(total)) throw new Error('Invalid retry alias migration total')
					sourceCounts.push(count)
				}

				if (total > 0) {
					const policy = readRetentionPolicy.get() as { value?: unknown } | undefined
					if (policy) {
						if (
							typeof policy.value !== 'number' ||
							!Number.isSafeInteger(policy.value) ||
							policy.value < 1 ||
							policy.value > 100000000
						)
							throw new Error('Invalid retry evidence capacity')
						if (retentionFull(policy.value)) throw new Error('Retry evidence capacity exhausted')
					}
				}

				insert.run(target, total)
				if (total > 0) {
					insertIntegrity.run(target)
					activateAttemptMode.run(target)
					activateWorkMode.run(target)
					insertWorkStrategy.run(target, 'conservative')
					insertAttempt.run(target, CONSERVATIVE_RETRY_TOKEN)
					insertHistoricalWork.run(target, CONSERVATIVE_RETRY_TOKEN)
					updateIntegrity.run(1, target)
				}

				insertMigration.run(target, manifest, total)
				for (const [index, source] of ordered.entries()) {
					insertMigrationSource.run(source, target, sourceCounts[index]!)
					insertQuarantine.run(source)
				}

				db.exec('COMMIT')
				return { status: 'migrated', count: total }
			} catch (error) {
				try {
					db.exec('ROLLBACK')
				} catch {}

				throw error
			}
		},
		quarantineKeys(keys) {
			if (
				!Array.isArray(keys) ||
				keys.length < 1 ||
				keys.length > 64 ||
				keys.some(key => typeof key !== 'string' || !key || Buffer.byteLength(key) > 4096)
			) {
				throw new Error('Invalid retry quarantine keys')
			}

			db.exec('BEGIN IMMEDIATE')
			try {
				for (const key of keys) insertQuarantine.run(key)
				db.exec('COMMIT')
			} catch (error) {
				try {
					db.exec('ROLLBACK')
				} catch {}

				throw error
			}
		},
		get: read,
		getWork(key, token) {
			return decodeWork(selectWork.get(key, token))
		},
		nextPending() {
			return decodeWork(selectPending.get())
		},
		nextActive(after) {
			if (after && (typeof after.key !== 'string' || !after.key || typeof after.token !== 'string' || !after.token)) {
				throw new Error('Invalid retry work cursor')
			}

			db.exec('BEGIN')
			try {
				const row = after ? selectActive.get(after.key, after.key, after.token) : selectFirstActive.get()
				const work = decodeWork(row)
				if (work) {
					validateEvidence(work.key, read(work.key))
					if (!workMode.get(work.key) || !selectAttempt.get(work.key, work.token)) {
						throw new Error('Retry work evidence missing')
					}
				}

				db.exec('COMMIT')
				return work
			} catch (error) {
				try {
					db.exec('ROLLBACK')
				} catch {}

				throw error
			}
		},
		transitionWork(key, token, event) {
			db.exec('BEGIN IMMEDIATE')
			try {
				const count = read(key)
				const evidence = validateEvidence(key, count)
				if (!workMode.get(key)) throw new Error('Retry work mode missing')
				validateWorkEvidence(key, evidence.total)
				const work = decodeWork(selectWork.get(key, token))
				if (!work || !selectAttempt.get(key, token)) throw new Error('Retry work not found')
				const result = transitionRetryWork(work.state, event)
				const owner = 'owner' in result.state ? result.state.owner : null
				updateWork.run(result.state.status, owner, key, token)
				db.exec('COMMIT')
				return result
			} catch (error) {
				try {
					db.exec('ROLLBACK')
				} catch {}

				throw error
			}
		},
		acceptWork(key, limit, initial, token, workRef, maxActive, maxRetained, strategy = 'identified') {
			if (
				(strategy !== 'identified' && strategy !== 'conservative') ||
				(strategy === 'conservative' && token !== CONSERVATIVE_RETRY_TOKEN) ||
				typeof key !== 'string' ||
				!key ||
				Buffer.byteLength(key) > 4096 ||
				typeof token !== 'string' ||
				!token ||
				Buffer.byteLength(token) > 256 ||
				typeof workRef !== 'string' ||
				!workRef ||
				Buffer.byteLength(workRef) > 1024 ||
				!Number.isSafeInteger(limit) ||
				limit < 0 ||
				!Number.isSafeInteger(initial) ||
				initial < 0 ||
				!Number.isSafeInteger(maxActive) ||
				maxActive < 1 ||
				maxActive > 1000000 ||
				!Number.isSafeInteger(maxRetained) ||
				maxRetained < 1 ||
				maxRetained > 100000000
			)
				throw new Error('Invalid retry work acceptance')
			db.exec('BEGIN IMMEDIATE')
			try {
				let count = read(key)
				const evidence = validateEvidence(key, count)
				const existingMode = Boolean(workMode.get(key))
				if (existingMode) {
					validateWorkEvidence(key, evidence.total)
					if (evidence.strategy !== strategy) throw new Error('Retry work strategy mismatch')
				} else if (evidence.total > 0) throw new Error('Existing retry attempts require explicit work migration')
				if (!existingMode && strategy === 'conservative' && (count ?? initial) > 0) {
					throw new Error('Conservative retry history requires explicit migration')
				}

				insertWorkPolicy.run(maxActive)
				const policy = readWorkPolicy.get() as { value?: unknown } | undefined
				if (policy?.value !== maxActive) throw new Error('Retry work capacity mismatch')
				insertRetentionPolicy.run(maxRetained)
				const retentionPolicy = readRetentionPolicy.get() as { value?: unknown } | undefined
				if (retentionPolicy?.value !== maxRetained) throw new Error('Retry evidence capacity mismatch')
				if (selectAttempt.get(key, token)) {
					const work = decodeWork(selectWork.get(key, token))
					const historical =
						strategy === 'conservative' &&
						work?.workRef === 'historical-migration:v1' &&
						work.state.status === 'unknown' &&
						work.state.owner === 'historical-migration:v1'
					if (!work || (!historical && work.workRef !== workRef) || count === undefined)
						throw new Error('Contradictory retry work')
					db.exec('COMMIT')
					return { status: 'duplicate', count }
				}

				const current = count ?? initial
				if (current >= limit) {
					db.exec('COMMIT')
					return { status: 'exhausted', count: current }
				}

				const active = (activeCount.get() as { total?: unknown } | undefined)?.total
				if (typeof active !== 'number' || !Number.isSafeInteger(active) || active < 0)
					throw new Error('Invalid retry work capacity')
				if (active >= maxActive) {
					db.exec('COMMIT')
					return { status: 'full', count: current }
				}

				if (retentionFull(maxRetained)) {
					db.exec('COMMIT')
					return { status: 'retention-full', count: current }
				}

				if (!evidence.attemptMode) insertIntegrity.run(key)
				activateAttemptMode.run(key)
				activateWorkMode.run(key)
				if (!existingMode) insertWorkStrategy.run(key, strategy)
				if (count === undefined) {
					count = initial
					insert.run(key, count)
				}

				insertAttempt.run(key, token)
				insertWork.run(key, token, workRef)
				updateIntegrity.run(evidence.total + 1, key)
				count++
				update.run(count, key)
				db.exec('COMMIT')
				return { status: 'accepted', count }
			} catch (error) {
				try {
					db.exec('ROLLBACK')
				} catch {}

				throw error
			}
		},
		legacyDeadline(windowMs) {
			if (!Number.isSafeInteger(windowMs) || windowMs < 0) throw new Error('Invalid legacy retry migration window')
			const deadline = Date.now() + windowMs
			if (!Number.isSafeInteger(deadline) || deadline < 0) throw new Error('Invalid legacy retry migration deadline')
			initDeadline.run('legacy-deadline', deadline)
			const row = readDeadline.get('legacy-deadline') as { value?: unknown } | undefined
			if (typeof row?.value !== 'number' || !Number.isSafeInteger(row.value) || row.value < 0) {
				throw new Error('Invalid stored legacy retry migration deadline')
			}

			return row.value
		},
		consumeOnce(key, limit, initial, token) {
			if (
				typeof key !== 'string' ||
				!key ||
				typeof token !== 'string' ||
				!token ||
				Buffer.byteLength(token, 'utf8') > 256 ||
				!Number.isSafeInteger(limit) ||
				limit < 0 ||
				!Number.isSafeInteger(initial) ||
				initial < 0
			)
				throw new Error('Invalid retry attempt')
			db.exec('BEGIN IMMEDIATE')
			try {
				let count = read(key)
				const evidence = validateEvidence(key, count)
				if (workMode.get(key)) throw new Error('Retry budget requires work acceptance')
				if (!evidence.attemptMode) insertIntegrity.run(key)
				activateAttemptMode.run(key)
				if (selectAttempt.get(key, token)) {
					if (count === undefined) throw new Error('Retry attempt has no budget counter')
					db.exec('COMMIT')
					return { status: 'duplicate', count }
				}

				if (count === undefined) {
					count = initial
					insert.run(key, count)
				}

				if (count >= limit) {
					db.exec('COMMIT')
					return { status: 'exhausted', count }
				}

				const retentionPolicy = readRetentionPolicy.get() as { value?: unknown } | undefined
				if (retentionPolicy !== undefined) {
					const maximum = retentionPolicy.value
					if (typeof maximum !== 'number' || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 100000000) {
						throw new Error('Invalid retry evidence capacity')
					}

					if (retentionFull(maximum)) throw new Error('Retry evidence capacity exhausted')
				}

				count++
				insertAttempt.run(key, token)
				updateIntegrity.run(evidence.total + 1, key)
				update.run(count, key)
				db.exec('COMMIT')
				return { status: 'accepted', count }
			} catch (error) {
				try {
					db.exec('ROLLBACK')
				} catch {}

				throw error
			}
		},
		apply(key, limit, initial, consume) {
			db.exec('BEGIN IMMEDIATE')
			try {
				let count = read(key)
				const evidence = validateEvidence(key, count)
				if (consume && evidence.attemptMode) throw new Error('Retry budget requires an attempt token')
				if (count === undefined) {
					count = initial
					insert.run(key, count)
				}

				const accepted = count < limit
				if (consume && accepted) {
					count++
					update.run(count, key)
				}

				db.exec('COMMIT')
				return { accepted, count }
			} catch (error) {
				try {
					db.exec('ROLLBACK')
				} catch {
					// Preserve the original failure; the connection may need to be reopened.
				}

				throw error
			}
		}
	}
}
