import { retryAliasCandidate, type RetryAliasPair, retryAliasUserJid } from './retry-alias-candidate'
import type { RetryBudgetSQLiteDatabase } from './sqlite-retry-budget'

/**
 * Experimental evidence registry only. Pinning does not authenticate mappings,
 * migrate old budgets, fence writers or make candidates safe for socket use.
 * Connections must be configured for WAL and synchronous FULL by the owner.
 */
export function makeSQLiteRetryAliasEvidence(db: RetryBudgetSQLiteDatabase, maxPairs: number) {
	if (!Number.isSafeInteger(maxPairs) || maxPairs < 1 || maxPairs > 100000000) {
		throw new Error('Invalid retry alias capacity')
	}

	db.exec(`CREATE TABLE IF NOT EXISTS retry_alias_evidence (
		pn TEXT PRIMARY KEY NOT NULL,
		lid TEXT UNIQUE NOT NULL
	);
	CREATE TABLE IF NOT EXISTS retry_alias_evidence_policy (
		name TEXT PRIMARY KEY,
		value INTEGER NOT NULL CHECK (typeof(value) = 'integer' AND value > 0)
	);
	CREATE TABLE IF NOT EXISTS retry_alias_evidence_integrity (
		name TEXT PRIMARY KEY,
		recorded INTEGER NOT NULL CHECK (typeof(recorded) = 'integer' AND recorded >= 0)
	);
	CREATE TABLE IF NOT EXISTS retry_alias_evidence_state (
		name TEXT PRIMARY KEY,
		blocked INTEGER NOT NULL CHECK (blocked IN (0, 1))
	)`)
	const getPn = db.prepare('SELECT pn, lid FROM retry_alias_evidence WHERE pn = ?')
	const getLid = db.prepare('SELECT pn, lid FROM retry_alias_evidence WHERE lid = ?')
	const insert = db.prepare('INSERT INTO retry_alias_evidence (pn, lid) VALUES (?, ?)')
	const count = db.prepare('SELECT COUNT(*) AS total FROM retry_alias_evidence')
	const insertPolicy = db.prepare(
		"INSERT OR IGNORE INTO retry_alias_evidence_policy (name, value) VALUES ('max_pairs', ?)"
	)
	const readPolicy = db.prepare("SELECT value FROM retry_alias_evidence_policy WHERE name = 'max_pairs'")
	const readIntegrity = db.prepare("SELECT recorded FROM retry_alias_evidence_integrity WHERE name = 'pairs'")
	const insertIntegrity = db.prepare("INSERT INTO retry_alias_evidence_integrity (name, recorded) VALUES ('pairs', 0)")
	const updateIntegrity = db.prepare("UPDATE retry_alias_evidence_integrity SET recorded = ? WHERE name = 'pairs'")
	const readState = db.prepare("SELECT blocked FROM retry_alias_evidence_state WHERE name = 'registry'")
	const initState = db.prepare("INSERT INTO retry_alias_evidence_state (name, blocked) VALUES ('registry', 0)")
	const blockState = db.prepare("UPDATE retry_alias_evidence_state SET blocked = 1 WHERE name = 'registry'")

	return {
		/**
		 * Isolated candidate key only. Does not authorize admission: old aliases must
		 * be migrated/fenced, and registry health can change after this snapshot.
		 * Group chats and paired user JIDs are supported; other domains fail closed.
		 * Direct chat devices collapse to the user; participant devices remain
		 * distinct. This conservative policy can over-block and is not wire proof.
		 */
		canonicalKey(identity: {
			chat: string
			messageId: string
			participant: string
			direction: 'incoming' | 'outgoing'
		}): string {
			if (
				!identity ||
				typeof identity.messageId !== 'string' ||
				!identity.messageId ||
				Buffer.byteLength(identity.messageId) > 512 ||
				(identity.direction !== 'incoming' && identity.direction !== 'outgoing') ||
				typeof identity.chat !== 'string' ||
				typeof identity.participant !== 'string'
			)
				throw new Error('Invalid retry canonical identity')
			db.exec('BEGIN')
			try {
				const total = (count.get() as { total?: unknown } | undefined)?.total
				const integrity = readIntegrity.get() as { recorded?: unknown } | undefined
				const state = readState.get() as { blocked?: unknown } | undefined
				const policy = readPolicy.get() as { value?: unknown } | undefined
				if (
					typeof total !== 'number' ||
					!Number.isSafeInteger(total) ||
					total < 0 ||
					integrity?.recorded !== total ||
					policy?.value !== maxPairs ||
					state?.blocked !== 0
				) {
					throw new Error('Retry alias registry unavailable or inconsistent')
				}

				const resolve = (jid: string): string => {
					const base = retryAliasUserJid(jid)
					const row = (getPn.get(base) ?? getLid.get(base)) as RetryAliasPair | undefined
					if (!row || typeof row.pn !== 'string' || typeof row.lid !== 'string')
						throw new Error('Retry alias mapping missing')
					const reverse = getLid.get(row.lid) as RetryAliasPair | undefined
					const forward = getPn.get(row.pn) as RetryAliasPair | undefined
					if (forward?.lid !== row.lid || forward.pn !== row.pn || reverse?.pn !== row.pn || reverse.lid !== row.lid) {
						throw new Error('Contradictory retry alias mapping')
					}

					// Coalesce explicit primary device zero with an omitted device. This
					// errs on the side of blocking requests rather than splitting budgets.
					return retryAliasCandidate(jid, row).replace(/:0@/, '@')
				}

				const chat =
					/^\d+(?:-\d+)?@g\.us$/.test(identity.chat) && Buffer.byteLength(identity.chat) <= 256
						? identity.chat
						: retryAliasUserJid(resolve(identity.chat))
				const participant = resolve(identity.participant)
				const key = `retry:canonical:v1:${Buffer.from(JSON.stringify([identity.direction, chat, identity.messageId, participant])).toString('base64url')}`
				if (Buffer.byteLength(key) > 4096) throw new Error('Retry canonical identity too large')
				db.exec('COMMIT')
				return key
			} catch (error) {
				try {
					db.exec('ROLLBACK')
				} catch {}

				throw error
			}
		},
		/** Caller must validate the provenance and lifetime of the supplied mapping. */
		pin(pair: RetryAliasPair): 'pinned' | 'existing' | 'full' {
			if (!pair || typeof pair !== 'object') throw new Error('Retry alias evidence required')
			const snapshot = { pn: pair.pn, lid: pair.lid }
			retryAliasCandidate(snapshot.pn, snapshot)
			db.exec('BEGIN IMMEDIATE')
			try {
				const total = (count.get() as { total?: unknown } | undefined)?.total
				if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0)
					throw new Error('Invalid retry alias evidence count')
				const integrity = readIntegrity.get() as { recorded?: unknown } | undefined
				const existingPolicy = readPolicy.get()
				const state = readState.get() as { blocked?: unknown } | undefined
				if (!integrity) {
					if (total !== 0 || existingPolicy !== undefined || state !== undefined)
						throw new Error('Retry alias integrity missing')
					insertIntegrity.run()
					initState.run()
				} else if (
					typeof integrity.recorded !== 'number' ||
					!Number.isSafeInteger(integrity.recorded) ||
					integrity.recorded !== total ||
					!existingPolicy
				) {
					throw new Error('Retry alias integrity mismatch')
				}

				if (integrity && (!state || (state.blocked !== 0 && state.blocked !== 1))) {
					throw new Error('Retry alias registry state missing or invalid')
				}

				if (state?.blocked === 1) throw new Error('Retry alias registry blocked by conflict')
				insertPolicy.run(maxPairs)
				const policy = readPolicy.get() as { value?: unknown } | undefined
				if (policy?.value !== maxPairs) throw new Error('Retry alias capacity mismatch')
				const byPn = getPn.get(snapshot.pn) as RetryAliasPair | undefined
				const byLid = getLid.get(snapshot.lid) as RetryAliasPair | undefined
				if (byPn || byLid) {
					if (
						!byPn ||
						!byLid ||
						byPn.pn !== snapshot.pn ||
						byPn.lid !== snapshot.lid ||
						byLid.pn !== snapshot.pn ||
						byLid.lid !== snapshot.lid
					) {
						blockState.run()
						db.exec('COMMIT')
						throw new Error('Conflicting retry alias evidence; registry blocked')
					}

					db.exec('COMMIT')
					return 'existing'
				}

				if (total >= maxPairs) {
					db.exec('COMMIT')
					return 'full'
				}

				insert.run(snapshot.pn, snapshot.lid)
				updateIntegrity.run(total + 1)
				db.exec('COMMIT')
				return 'pinned'
			} catch (error) {
				try {
					db.exec('ROLLBACK')
				} catch {}

				throw error
			}
		}
	}
}
