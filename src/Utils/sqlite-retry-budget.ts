import type { RetryBudgetReplayStore } from './retry-budget'

/** Minimal synchronous SQLite API compatible with better-sqlite3 and node:sqlite. */
export type RetryBudgetSQLiteDatabase = {
	exec(sql: string): unknown
	prepare(sql: string): {
		get(...params: (string | number)[]): unknown
		run(...params: (string | number)[]): unknown
	}
}

/**
 * Create an atomic persistent counter store using an application-owned SQLite connection.
 * Do not close the connection while sockets use it. Counters are intentionally not expired.
 * Configure WAL and a busy timeout on the connection before constructing this adapter.
 */
export function makeSQLiteRetryBudgetStore(db: RetryBudgetSQLiteDatabase): RetryBudgetReplayStore {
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
	)`)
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
		const row = countAttempts.get(key) as { total?: unknown } | undefined
		const total = row?.total
		if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) {
			throw new Error('Invalid retry attempt evidence')
		}

		const integrityRow = readIntegrity.get(key) as { recorded?: unknown } | undefined
		const attemptMode = Boolean(readAttemptMode.get(key)) || total > 0 || integrityRow !== undefined
		if (count === undefined && attemptMode) throw new Error('Retry attempts have no budget counter')
		if (attemptMode) {
			const recorded = integrityRow?.recorded
			if (typeof recorded !== 'number' || !Number.isSafeInteger(recorded) || recorded < 0 || recorded !== total) {
				throw new Error('inconsistent retry budget: attempt integrity mismatch')
			}
		}

		if (count !== undefined && total > count)
			throw new Error('inconsistent retry budget: counter below attempt evidence')
		return { attemptMode, total }
	}

	return {
		get: read,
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
