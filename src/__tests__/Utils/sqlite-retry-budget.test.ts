import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { CacheStore } from '../../Types/Socket'
import { RetryBudget, retryBudgetKey } from '../../Utils/retry-budget'
import { makeLegacyRetryBudgetInitializer } from '../../Utils/retry-budget-migration'
import { RetryWorkService } from '../../Utils/retry-work-service'
import { CONSERVATIVE_RETRY_TOKEN, type RetryWorkStore } from '../../Utils/retry-work-state'
import { makeSQLiteRetryAliasEvidence } from '../../Utils/sqlite-retry-alias-evidence'
import {
	configureSQLiteRetryDatabase,
	makeSQLiteRetryBudgetStore,
	type RetryBudgetSQLiteDatabase
} from '../../Utils/sqlite-retry-budget'

type Database = RetryBudgetSQLiteDatabase & { close(): void }
const DatabaseSync = (() => {
	try {
		return (createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => Database })
			.DatabaseSync
	} catch {
		return undefined
	}
})()
const BetterSQLite = createRequire(import.meta.url)('better-sqlite3') as new (path: string) => Database
const identity = { chat: 'chat@g.us', messageId: 'id', participant: 'peer', direction: 'outgoing' as const }

function cache(values = new Map<string, unknown>()): CacheStore {
	return {
		get: <T>(key: string) => values.get(key) as T | undefined,
		set: (key, value) => {
			values.set(key, value)
		},
		del: key => {
			values.delete(key)
		},
		flushAll: () => {
			values.clear()
		}
	}
}

describe.each([
	{ name: 'better-sqlite3', constructor: BetterSQLite },
	...(DatabaseSync ? [{ name: 'node:sqlite', constructor: DatabaseSync }] : [])
])('SQLite retry budgets ($name)', ({ name, constructor: Driver }) => {
	let dir: string
	let first: Database
	let second: Database
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'retry-budget-'))
		first = new Driver(join(dir, 'retry.db'))
		second = new Driver(join(dir, 'retry.db'))
		configureSQLiteRetryDatabase(first)
		configureSQLiteRetryDatabase(second)
	})
	afterEach(() => {
		first.close()
		second.close()
		rmSync(dir, { recursive: true, force: true })
	})

	it('derives a canonical candidate from pinned chat and participant aliases in one snapshot', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
		registry.pin({ pn: '222@s.whatsapp.net', lid: '888@lid' })
		const base = {
			chat: '111@s.whatsapp.net',
			participant: '222:2@s.whatsapp.net',
			messageId: 'id',
			direction: 'outgoing' as const
		}
		const key = registry.canonicalKey(base)
		expect(registry.canonicalKey({ ...base, chat: '999@lid', participant: '888:2@lid' })).toBe(key)
		expect(registry.canonicalKey({ ...base, chat: '999:0@lid' })).toBe(key)
		expect(registry.canonicalKey({ ...base, chat: '999:2@lid' })).toBe(key)
		expect(registry.canonicalKey({ ...base, chat: '111:99@s.whatsapp.net' })).toBe(key)
		expect(registry.canonicalKey({ ...base, chat: '999:2@lid', participant: '888:3@lid' })).not.toBe(key)
		expect(registry.canonicalKey({ ...base, participant: '888:3@lid' })).not.toBe(key)
		expect(registry.canonicalKey({ ...base, direction: 'incoming' })).not.toBe(key)
		expect(registry.canonicalKey({ ...base, messageId: 'other' })).not.toBe(key)
		expect(registry.canonicalKey({ ...base, chat: '123-456@g.us' })).not.toBe(key)
		expect(() => registry.canonicalKey({ ...base, participant: '777@lid' })).toThrow('mapping missing')
		expect(() => registry.canonicalKey({ ...base, chat: 'unknown@g.us' })).toThrow()
		expect(() => registry.canonicalKey({ ...base, participant: '888:2:3@lid' })).toThrow()
	})

	it('rechecks registry health atomically during canonical acceptance and claim', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }
		registry.pin(pair)
		const key = registry.canonicalKey({
			chat: '123@g.us',
			participant: pair.lid,
			messageId: 'id',
			direction: 'outgoing'
		})
		const otherKey = registry.canonicalKey({
			chat: '123@g.us',
			participant: pair.lid,
			messageId: 'other',
			direction: 'outgoing'
		})
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.acceptWork(key, 5, 0, CONSERVATIVE_RETRY_TOKEN, 'ref', 5, 100, 'conservative')).toEqual({
			status: 'accepted',
			count: 1
		})
		expect(() => makeSQLiteRetryAliasEvidence(second, 5).pin({ ...pair, lid: '888@lid' })).toThrow('Conflicting')
		expect(() => store.acceptWork(otherKey, 5, 0, CONSERVATIVE_RETRY_TOKEN, 'ref', 5, 100, 'conservative')).toThrow(
			'registry unavailable'
		)
		expect(() => store.transitionWork(key, CONSERVATIVE_RETRY_TOKEN, { type: 'claim', owner: 'owner' })).toThrow(
			'registry unavailable'
		)
		expect(store.get(otherKey)).toBeUndefined()
		expect(store.get(key)).toBe(1)
	})

	it('rejects canonical work when the alias registry is absent', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		expect(() =>
			store.acceptWork('retry:canonical:v1:test', 5, 0, CONSERVATIVE_RETRY_TOKEN, 'ref', 5, 100, 'conservative')
		).toThrow('registry unavailable')
	})

	it('preserves hosted domains and primary device equivalence in canonical candidates', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
		registry.pin({ pn: '111@hosted', lid: '999@hosted.lid' })
		const identity = {
			chat: '123@g.us',
			participant: '111@s.whatsapp.net',
			messageId: 'id',
			direction: 'incoming' as const
		}
		const ordinary = registry.canonicalKey(identity)
		expect(registry.canonicalKey({ ...identity, participant: '999:0@lid' })).toBe(ordinary)
		expect(registry.canonicalKey({ ...identity, participant: '999:99@hosted.lid' })).not.toBe(ordinary)
		expect(registry.canonicalKey({ ...identity, participant: '999:99@hosted.lid' })).toBe(
			registry.canonicalKey({ ...identity, participant: '111:99@hosted' })
		)
	})

	it('refuses canonical candidates after a conflict or deleted evidence', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }
		const identity = { chat: '123@g.us', participant: pair.lid, messageId: 'id', direction: 'incoming' as const }
		expect(() => registry.canonicalKey(identity)).toThrow('unavailable')
		registry.pin(pair)
		expect(registry.canonicalKey(identity)).toMatch(/^retry:canonical:v1:/)
		expect(() => registry.pin({ ...pair, lid: '888@lid' })).toThrow('Conflicting')
		expect(() => makeSQLiteRetryAliasEvidence(second, 5).canonicalKey(identity)).toThrow('unavailable')
	})

	it('refuses canonical candidates when retained alias evidence is removed', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }
		registry.pin(pair)
		first.prepare('DELETE FROM retry_alias_evidence WHERE pn = ?').run(pair.pn)
		expect(() =>
			registry.canonicalKey({ chat: '123@g.us', participant: pair.lid, messageId: 'id', direction: 'incoming' })
		).toThrow('inconsistent')
	})

	it('pins alias evidence across connections without allowing remapping or unbounded growth', () => {
		const firstRegistry = makeSQLiteRetryAliasEvidence(first, 1)
		const secondRegistry = makeSQLiteRetryAliasEvidence(second, 1)
		const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }
		expect(firstRegistry.pin(pair)).toBe('pinned')
		expect(secondRegistry.pin(pair)).toBe('existing')
		expect(secondRegistry.pin({ pn: '222@s.whatsapp.net', lid: '888@lid' })).toBe('full')
		expect(() => makeSQLiteRetryAliasEvidence(second, 2).pin(pair)).toThrow('capacity mismatch')
		expect(() => firstRegistry.pin({ pn: '111:2@s.whatsapp.net', lid: '999@lid' })).toThrow()
		expect(makeSQLiteRetryAliasEvidence(second, 1).pin(pair)).toBe('existing')
	})

	it.each(['pn', 'lid'] as const)('durably blocks the registry on conflicting %s mapping', side => {
		const a = makeSQLiteRetryAliasEvidence(first, 3)
		const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }
		expect(a.pin(pair)).toBe('pinned')
		const conflicting = side === 'pn' ? { ...pair, lid: '888@lid' } : { ...pair, pn: '222@s.whatsapp.net' }
		expect(() => a.pin(conflicting)).toThrow('Conflicting retry alias evidence')
		const restarted = makeSQLiteRetryAliasEvidence(second, 3)
		expect(() => restarted.pin(pair)).toThrow('registry blocked')
		expect(() => restarted.pin({ pn: '333@s.whatsapp.net', lid: '777@lid' })).toThrow('registry blocked')
	})

	it('fails closed when pinned alias evidence or its integrity marker is missing', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 3)
		const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }
		expect(registry.pin(pair)).toBe('pinned')
		first.prepare('DELETE FROM retry_alias_evidence WHERE pn = ?').run(pair.pn)
		expect(() => makeSQLiteRetryAliasEvidence(second, 3).pin(pair)).toThrow('integrity mismatch')
		first.prepare('INSERT INTO retry_alias_evidence (pn, lid) VALUES (?, ?)').run(pair.pn, pair.lid)
		first.exec('DELETE FROM retry_alias_evidence_integrity')
		expect(() => makeSQLiteRetryAliasEvidence(second, 3).pin(pair)).toThrow('integrity missing')
	})

	it('fails closed when a pre-conflict-state registry lacks a state marker', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 3)
		const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }
		expect(registry.pin(pair)).toBe('pinned')
		first.exec('DELETE FROM retry_alias_evidence_state')
		expect(() => makeSQLiteRetryAliasEvidence(second, 3).pin(pair)).toThrow('state missing')
	})

	it('fails closed for pre-integrity alias records without inventing migration evidence', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 3)
		const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }
		first.prepare('INSERT INTO retry_alias_evidence (pn, lid) VALUES (?, ?)').run(pair.pn, pair.lid)
		first.exec("INSERT INTO retry_alias_evidence_policy (name, value) VALUES ('max_pairs', 3)")
		expect(() => registry.pin(pair)).toThrow('integrity missing')
	})

	it('rolls back alias insertion when its integrity update fails', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 3)
		const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }
		first.exec(
			"CREATE TRIGGER fail_alias_integrity BEFORE UPDATE ON retry_alias_evidence_integrity BEGIN SELECT RAISE(ABORT, 'failure'); END"
		)
		expect(() => registry.pin(pair)).toThrow('failure')
		first.exec('DROP TRIGGER fail_alias_integrity')
		expect(registry.pin(pair)).toBe('pinned')
	})

	it('serializes conflicting alias evidence across processes', async () => {
		makeSQLiteRetryBudgetStore(first)
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		const run = promisify(execFile)
		const results = await Promise.allSettled(
			['999', '888'].map(lid =>
				run(process.execPath, ['--import', 'tsx', worker, join(dir, 'retry.db'), 'pin-alias', lid], {
					env: { ...process.env, RETRY_SQLITE_DRIVER: name }
				})
			)
		)
		expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
		const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult
		expect(String(rejected.reason.stderr)).toContain('Conflicting retry alias evidence')
		const total = first.prepare('SELECT COUNT(*) AS total FROM retry_alias_evidence').get() as { total: number }
		expect(total.total).toBe(1)
		expect(() => makeSQLiteRetryAliasEvidence(second, 5).pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })).toThrow(
			'registry blocked'
		)
	}, 30000)

	it('rolls back failed alias pinning and preserves existing evidence', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 2)
		first.exec(
			"CREATE TRIGGER fail_alias BEFORE INSERT ON retry_alias_evidence BEGIN SELECT RAISE(ABORT, 'failure'); END"
		)
		const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }
		expect(() => registry.pin(pair)).toThrow('failure')
		first.exec('DROP TRIGGER fail_alias')
		expect(registry.pin(pair)).toBe('pinned')
		expect(registry.pin(pair)).toBe('existing')
	})

	it('requires file-backed WAL with FULL durability and a valid busy timeout', () => {
		const store: RetryWorkStore = makeSQLiteRetryBudgetStore(first)
		expect(store).toBeDefined()
		expect(first.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
		expect(first.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 })
		expect(second.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 })
		expect(() => configureSQLiteRetryDatabase(first, -1)).toThrow('Invalid SQLite busy timeout')
		const memory = new Driver(':memory:')
		try {
			expect(() => configureSQLiteRetryDatabase(memory)).toThrow('requires WAL')
		} finally {
			memory.close()
		}
	})

	it('retains exhaustion across independent connections and cache replacements', async () => {
		const a = new RetryBudget(cache(), 2, undefined, makeSQLiteRetryBudgetStore(first))
		const b = new RetryBudget(cache(), 2, undefined, makeSQLiteRetryBudgetStore(second))
		const results = await Promise.all([
			a.consume(identity),
			b.consume(identity),
			a.consume(identity),
			b.consume(identity)
		])
		expect(results.filter(result => result.accepted)).toHaveLength(2)
		expect(await new RetryBudget(cache(), 2, undefined, makeSQLiteRetryBudgetStore(second)).consume(identity)).toEqual({
			accepted: false,
			count: 2
		})
	})

	it('enforces one limit across separate worker processes', async () => {
		const worker = join(process.cwd(), 'test/fixtures/sqlite-budget-worker.mjs')
		const execute = promisify(execFile)
		const results = await Promise.all(
			Array.from({ length: 4 }, () =>
				execute(process.execPath, ['--import', 'tsx', worker, join(dir, 'retry.db')], {
					env: { ...process.env, RETRY_SQLITE_DRIVER: name }
				})
			)
		)
		expect(results.map(result => Number(result.stdout.trim())).reduce((total, n) => total + n, 0)).toBe(20)
	}, 30000)

	it('imports an existing v2 count and conservatively migrates a legacy count', async () => {
		const values = new Map<string, unknown>([
			[retryBudgetKey(identity), 2],
			['other:peer', 2]
		])
		const old = cache(values)
		const budget = new RetryBudget(
			old,
			2,
			makeLegacyRetryBudgetInitializer(old, 100, () => 1),
			makeSQLiteRetryBudgetStore(first)
		)
		expect(await budget.consume(identity)).toEqual({ accepted: false, count: 2 })
		expect(await budget.consume({ ...identity, messageId: 'other' })).toEqual({ accepted: false, count: 2 })
		values.clear()
		expect(await new RetryBudget(cache(), 2, undefined, makeSQLiteRetryBudgetStore(second)).consume(identity)).toEqual({
			accepted: false,
			count: 2
		})
	})

	it('atomically records an attempt once across connections and cache replacement', async () => {
		const a = makeSQLiteRetryBudgetStore(first)
		const b = makeSQLiteRetryBudgetStore(second)
		const key = retryBudgetKey(identity)
		const results = await Promise.all([
			Promise.resolve().then(() => a.consumeOnce(key, 2, 0, 'attempt-1')),
			Promise.resolve().then(() => b.consumeOnce(key, 2, 0, 'attempt-1'))
		])
		expect(results.map(result => result.status).sort()).toEqual(['accepted', 'duplicate'])
		expect(b.consumeOnce(key, 2, 0, 'attempt-2')).toEqual({ status: 'accepted', count: 2 })
		expect(makeSQLiteRetryBudgetStore(second).consumeOnce(key, 2, 0, 'attempt-1')).toEqual({
			status: 'duplicate',
			count: 2
		})
		expect(b.consumeOnce(key, 2, 0, 'attempt-3')).toEqual({ status: 'exhausted', count: 2 })
		expect(b.consumeOnce(retryBudgetKey({ ...identity, chat: 'another@g.us' }), 2, 0, 'attempt-1')).toEqual({
			status: 'accepted',
			count: 1
		})
	})

	it('admits only one identical attempt across separate worker processes', async () => {
		makeSQLiteRetryBudgetStore(first)
		const worker = join(process.cwd(), 'test/fixtures/sqlite-replay-worker.mjs')
		const execute = promisify(execFile)
		const results = await Promise.all(
			Array.from({ length: 4 }, () =>
				execute(process.execPath, ['--import', 'tsx', worker, join(dir, 'retry.db')], {
					env: { ...process.env, RETRY_SQLITE_DRIVER: name }
				})
			)
		)
		expect(results.map(result => result.stdout.trim()).sort()).toEqual([
			'accepted',
			'duplicate',
			'duplicate',
			'duplicate'
		])
		expect(makeSQLiteRetryBudgetStore(second).get('shared-budget')).toBe(1)
	}, 30000)

	it('rolls back both the attempt and counter when the counter update fails', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		await store.apply(key, 3, 0, false)
		first.exec("CREATE TRIGGER reject_update BEFORE UPDATE ON retry_budget BEGIN SELECT RAISE(ABORT, 'failure'); END")
		expect(() => store.consumeOnce(key, 3, 0, 'attempt')).toThrow()
		first.exec('DROP TRIGGER reject_update')
		expect(store.get(key)).toBe(0)
		expect(store.consumeOnce(key, 3, 0, 'attempt')).toEqual({ status: 'accepted', count: 1 })
	})

	it('keeps an existing counter when adding replay records, without inventing earlier token history', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		await store.apply(key, 3, 2, false)
		expect(store.consumeOnce(key, 3, 0, 'unknown-old-attempt')).toEqual({ status: 'accepted', count: 3 })
		expect(store.consumeOnce(key, 3, 0, 'unknown-old-attempt')).toEqual({ status: 'duplicate', count: 3 })
	})

	it('fails closed if a counter is removed while attempt tokens remain', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		expect(store.consumeOnce(key, 3, 0, 'first')).toEqual({ status: 'accepted', count: 1 })
		first.prepare('DELETE FROM retry_budget WHERE budget_key = ?').run(key)
		expect(() => store.consumeOnce(key, 3, 0, 'first')).toThrow('no budget counter')
		expect(() => store.consumeOnce(key, 3, 0, 'second')).toThrow('no budget counter')
		expect(store.get(key)).toBeUndefined()
	})

	it('does not recreate an exhausted counter with retained tokens through peek or consume', async () => {
		const firstStore = makeSQLiteRetryBudgetStore(first)
		const secondStore = makeSQLiteRetryBudgetStore(second)
		const key = retryBudgetKey(identity)
		expect(firstStore.consumeOnce(key, 2, 0, 'attempt-1')).toEqual({ status: 'accepted', count: 1 })
		expect(firstStore.consumeOnce(key, 2, 0, 'attempt-2')).toEqual({ status: 'accepted', count: 2 })
		first.prepare('DELETE FROM retry_budget WHERE budget_key = ?').run(key)

		const budget = new RetryBudget(cache(), 2, undefined, secondStore)
		await expect(budget.peek(identity)).rejects.toThrow('no budget counter')
		await expect(budget.consume(identity)).rejects.toThrow('no budget counter')
		expect(() => firstStore.consumeOnce(key, 2, 0, 'attempt-3')).toThrow('no budget counter')
		expect(firstStore.get(key)).toBeUndefined()
	})

	it('rolls back when inserting an attempt token fails', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		first.exec(
			"CREATE TRIGGER reject_token BEFORE INSERT ON retry_budget_attempt BEGIN SELECT RAISE(ABORT, 'failure'); END"
		)
		expect(() => store.consumeOnce(key, 3, 0, 'attempt')).toThrow()
		expect(store.get(key)).toBeUndefined()
		expect(
			first.prepare('SELECT budget_key FROM retry_budget_attempt_mode WHERE budget_key = ?').get(key)
		).toBeUndefined()
		first.exec('DROP TRIGGER reject_token')
		expect(store.consumeOnce(key, 3, 0, 'attempt')).toEqual({ status: 'accepted', count: 1 })
	})

	it('fails closed when a recorded token disappears while budget remains', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		expect(store.consumeOnce(key, 3, 0, 'attempt')).toEqual({ status: 'accepted', count: 1 })
		first.prepare('DELETE FROM retry_budget_attempt WHERE budget_key = ? AND token = ?').run(key, 'attempt')
		const restarted = new RetryBudget(cache(), 3, undefined, makeSQLiteRetryBudgetStore(second))
		await expect(restarted.peek(identity)).rejects.toThrow('attempt integrity mismatch')
		await expect(restarted.consume(identity)).rejects.toThrow('attempt integrity mismatch')
		await expect(restarted.consumeOnce(identity, 'attempt')).rejects.toThrow('attempt integrity mismatch')
		expect(store.get(key)).toBe(1)
	})

	it('fails closed for older attempt records without an integrity seal', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		expect(store.consumeOnce(key, 3, 0, 'attempt')).toEqual({ status: 'accepted', count: 1 })
		first.prepare('DELETE FROM retry_budget_attempt_integrity WHERE budget_key = ?').run(key)
		expect(() => store.consumeOnce(key, 3, 0, 'attempt')).toThrow('attempt integrity mismatch')
	})

	it('rolls back an interrupted transaction across a process restart', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-crash-worker.mjs')
		await promisify(execFile)(process.execPath, [worker, join(dir, 'retry.db')], {
			env: { ...process.env, RETRY_SQLITE_DRIVER: name }
		})
		expect(store.get('crash-key')).toBeUndefined()
		const restarted = makeSQLiteRetryBudgetStore(second)
		expect(restarted.consumeOnce('crash-key', 3, 0, 'crash-token')).toEqual({ status: 'accepted', count: 1 })
		expect(restarted.consumeOnce('crash-key', 3, 0, 'crash-token')).toEqual({ status: 'duplicate', count: 1 })
	}, 30000)

	it('rolls back a token and budget if integrity write fails', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		first.exec(
			"CREATE TRIGGER reject_integrity BEFORE UPDATE ON retry_budget_attempt_integrity BEGIN SELECT RAISE(ABORT, 'failure'); END"
		)
		expect(() => store.consumeOnce(key, 3, 0, 'attempt')).toThrow()
		expect(store.get(key)).toBeUndefined()
		first.exec('DROP TRIGGER reject_integrity')
		expect(store.consumeOnce(key, 3, 0, 'attempt')).toEqual({ status: 'accepted', count: 1 })
	})

	it('retains a migrated legacy count across a failed attempt and a new connection', async () => {
		const oldCache = cache(new Map<string, unknown>([['id:peer', 2]]))
		const firstStore = makeSQLiteRetryBudgetStore(first)
		const firstBudget = new RetryBudget(
			oldCache,
			3,
			makeLegacyRetryBudgetInitializer(oldCache, 100, () => 1),
			firstStore
		)
		expect(await firstBudget.peek(identity)).toEqual({ accepted: true, count: 2 })
		const key = retryBudgetKey(identity)
		first.exec(
			"CREATE TRIGGER reject_token BEFORE INSERT ON retry_budget_attempt BEGIN SELECT RAISE(ABORT, 'failure'); END"
		)
		expect(() => firstStore.consumeOnce(key, 3, 0, 'attempt')).toThrow()
		first.exec('DROP TRIGGER reject_token')

		const restartedStore = makeSQLiteRetryBudgetStore(second)
		const restartedBudget = new RetryBudget(cache(), 3, undefined, restartedStore)
		expect(await restartedBudget.peek(identity)).toEqual({ accepted: true, count: 2 })
		expect(restartedStore.consumeOnce(key, 3, 0, 'attempt')).toEqual({ status: 'accepted', count: 3 })
		await expect(restartedBudget.consume(identity)).rejects.toThrow('requires an attempt token')
		expect(await restartedBudget.consumeOnce(identity, 'next')).toEqual({ status: 'exhausted', count: 3 })
	})

	it('fails closed when a counter is lower than retained accepted-token evidence', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		expect(store.consumeOnce(key, 3, 0, 'first')).toEqual({ status: 'accepted', count: 1 })
		expect(store.consumeOnce(key, 3, 0, 'second')).toEqual({ status: 'accepted', count: 2 })
		first.prepare('UPDATE retry_budget SET attempts = ? WHERE budget_key = ?').run(1, key)
		const budget = new RetryBudget(cache(), 3, undefined, makeSQLiteRetryBudgetStore(second))
		await expect(budget.peek(identity)).rejects.toThrow('inconsistent retry budget')
		await expect(budget.consume(identity)).rejects.toThrow('inconsistent retry budget')
		await expect(budget.consumeOnce(identity, 'third')).rejects.toThrow('inconsistent retry budget')
		expect(store.get(key)).toBe(1)
	})

	it('does not let ordinary consume bypass an activated attempt budget', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const budget = new RetryBudget(cache(), 3, undefined, store)
		expect(await budget.consumeOnce(identity, 'attempt')).toEqual({ status: 'accepted', count: 1 })
		expect(await budget.peek(identity)).toEqual({ accepted: true, count: 1 })
		await expect(budget.consume(identity)).rejects.toThrow('requires an attempt token')
		expect(await budget.consumeOnce(identity, 'attempt')).toEqual({ status: 'duplicate', count: 1 })
		expect(await budget.consumeOnce(identity, 'next')).toEqual({ status: 'accepted', count: 2 })
	})

	it('blocks unkeyed consumption even when attempt mode first sees an exhausted budget', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		expect(store.consumeOnce(key, 0, 0, 'attempt')).toEqual({ status: 'exhausted', count: 0 })
		const budget = new RetryBudget(cache(), 3, undefined, makeSQLiteRetryBudgetStore(second))
		await expect(budget.consume(identity)).rejects.toThrow('requires an attempt token')
		first.prepare('DELETE FROM retry_budget WHERE budget_key = ?').run(key)
		await expect(budget.peek(identity)).rejects.toThrow('no budget counter')
	})

	it('treats pre-marker token records as attempt-mode evidence', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		expect(store.consumeOnce(key, 3, 0, 'old-attempt')).toEqual({ status: 'accepted', count: 1 })
		first.prepare('DELETE FROM retry_budget_attempt_mode WHERE budget_key = ?').run(key)
		const budget = new RetryBudget(cache(), 3, undefined, makeSQLiteRetryBudgetStore(second))
		await expect(budget.consume(identity)).rejects.toThrow('requires an attempt token')
		expect(await budget.consumeOnce(identity, 'old-attempt')).toEqual({ status: 'duplicate', count: 1 })
		first.prepare('DELETE FROM retry_budget WHERE budget_key = ?').run(key)
		first.prepare('DELETE FROM retry_budget_attempt WHERE budget_key = ?').run(key)
		await expect(budget.peek(identity)).rejects.toThrow('no budget counter')
	})

	it('validates attempt tokens before changing the budget', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		for (const token of ['', 'x'.repeat(257)]) expect(() => store.consumeOnce(key, 2, 0, token)).toThrow()
		expect(store.get(key)).toBeUndefined()
	})

	it('imports a legacy budget through consumeOnce and retains the token after restart', async () => {
		const values = new Map<string, unknown>([['id:peer', 2]])
		const oldCache = cache(values)
		const firstBudget = new RetryBudget(
			oldCache,
			3,
			makeLegacyRetryBudgetInitializer(oldCache, 100, () => 1),
			makeSQLiteRetryBudgetStore(first)
		)
		expect(await firstBudget.consumeOnce(identity, 'attempt')).toEqual({ status: 'accepted', count: 3 })
		expect(values.get('id:peer')).toBe(2)
		values.clear()
		const restarted = new RetryBudget(cache(), 3, undefined, makeSQLiteRetryBudgetStore(second))
		expect(await restarted.consumeOnce(identity, 'attempt')).toEqual({ status: 'duplicate', count: 3 })
		expect(await restarted.consumeOnce(identity, 'next')).toEqual({ status: 'exhausted', count: 3 })
	})

	it('rejects a corrupt legacy seed without creating retry state', async () => {
		const oldCache = cache(new Map<string, unknown>([['id:peer', 'corrupt']]))
		const store = makeSQLiteRetryBudgetStore(first)
		const budget = new RetryBudget(
			oldCache,
			3,
			makeLegacyRetryBudgetInitializer(oldCache, 100, () => 1),
			store
		)
		await expect(budget.consumeOnce(identity, 'attempt')).rejects.toThrow('Invalid legacy retry count')
		expect(store.get(retryBudgetKey(identity))).toBeUndefined()
	})

	it('atomically accepts and recovers bounded work without charging duplicate receipts', () => {
		const a = makeSQLiteRetryBudgetStore(first)
		const b = makeSQLiteRetryBudgetStore(second)
		const key = retryBudgetKey(identity)
		expect(a.acceptWork(key, 3, 0, 'attempt', 'ref-1', 1, 100)).toEqual({ status: 'accepted', count: 1 })
		expect(b.acceptWork(key, 3, 0, 'attempt', 'ref-1', 1, 100)).toEqual({ status: 'duplicate', count: 1 })
		expect(() => b.acceptWork(key, 3, 0, 'attempt', 'other', 1, 100)).toThrow('Contradictory')
		expect(b.acceptWork(key, 3, 0, 'next', 'ref-2', 1, 100)).toEqual({ status: 'full', count: 1 })
		expect(b.nextPending()).toEqual({ key, token: 'attempt', workRef: 'ref-1', state: { status: 'pending' } })
		expect(b.transitionWork(key, 'attempt', { type: 'claim', owner: 'worker-a' }).sendPermit).toBe(true)
		expect(a.transitionWork(key, 'attempt', { type: 'claim', owner: 'worker-a' }).sendPermit).toBe(false)
		expect(() => a.transitionWork(key, 'attempt', { type: 'claim', owner: 'worker-b' })).toThrow()
		expect(a.nextPending()).toBeUndefined()
		expect(b.acceptWork(key, 3, 0, 'next', 'ref-2', 1, 100)).toEqual({ status: 'full', count: 1 })
		expect(
			b.transitionWork(key, 'attempt', { type: 'finish', owner: 'worker-a', outcome: 'failed' }).state.status
		).toBe('failed')
		expect(a.get(key)).toBe(1)
		expect(a.acceptWork(key, 3, 0, 'next', 'ref-2', 1, 100)).toEqual({ status: 'accepted', count: 2 })
		expect(() => a.consumeOnce(key, 3, 0, 'third')).toThrow('requires work acceptance')
	})

	it('routes durable work through services sharing the same authority across connections', async () => {
		const a = new RetryWorkService(makeSQLiteRetryBudgetStore(first), {
			limit: 2,
			maxActive: 2,
			maxRetained: 100,
			observe: () => {
				throw new Error('observer')
			}
		})
		const b = new RetryWorkService(makeSQLiteRetryBudgetStore(second), { limit: 2, maxActive: 2, maxRetained: 100 })
		const input = { key: 'service-key', token: 'token', workRef: 'reference', initial: 0 }
		const outcomes = await Promise.all([a.accept(input), b.accept(input)])
		expect(outcomes.map(result => result.status).sort()).toEqual(['accepted', 'ambiguous'])
		expect((await b.inspectNext())?.state.status).toBe('pending')
		const claims = await Promise.all([
			a.claim(input.key, input.token, 'owner'),
			b.claim(input.key, input.token, 'owner')
		])
		expect(claims.filter(claim => claim.sendPermit)).toHaveLength(1)
		expect((await b.inspectNext())?.state.status).toBe('attempted')
		await a.finish(input.key, input.token, 'owner', 'failed')
		expect(await b.inspectNext()).toBeUndefined()
		expect(makeSQLiteRetryBudgetStore(second).get(input.key)).toBe(1)
		await expect(b.claim(input.key, input.token, 'other')).rejects.toThrow()
	})

	it('blocks all later attempts for one canonical identity and fences token-based writers', async () => {
		const a = new RetryWorkService(makeSQLiteRetryBudgetStore(first), { limit: 5, maxActive: 5, maxRetained: 100 })
		const b = new RetryWorkService(makeSQLiteRetryBudgetStore(second), { limit: 5, maxActive: 5, maxRetained: 100 })
		const input = { key: 'canonical-identity', workRef: 'ref', initial: 0 }
		const decisions = await Promise.all([a.acceptConservative(input), b.acceptConservative(input)])
		expect(decisions.map(d => d.status).sort()).toEqual(['accepted', 'ambiguous'])
		await expect(b.accept({ ...input, token: 'different-count' })).rejects.toThrow('strategy mismatch')
		expect(await b.acceptConservative(input)).toEqual({ status: 'ambiguous', count: 1 })
		expect(await b.acceptConservative({ ...input, key: 'another-identity' })).toEqual({ status: 'accepted', count: 1 })
		expect(await a.accept({ ...input, key: 'identified-first', token: 'wire-token' })).toEqual({
			status: 'accepted',
			count: 1
		})
		await expect(b.acceptConservative({ ...input, key: 'identified-first' })).rejects.toThrow('strategy mismatch')
		expect(() =>
			makeSQLiteRetryBudgetStore(first).acceptWork('other', 5, 0, 'different', 'ref', 5, 100, 'conservative')
		).toThrow('Invalid retry work acceptance')
		expect((await a.claim(input.key, CONSERVATIVE_RETRY_TOKEN, 'owner')).sendPermit).toBe(true)
		await a.finish(input.key, CONSERVATIVE_RETRY_TOKEN, 'owner', 'failed')
		expect(await b.acceptConservative(input)).toEqual({ status: 'ambiguous', count: 1 })
		expect(makeSQLiteRetryBudgetStore(second).get(input.key)).toBe(1)
	})

	it('allows one conservative acceptance across separate worker processes', async () => {
		makeSQLiteRetryBudgetStore(first)
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		const execute = promisify(execFile)
		const results = await Promise.all(
			Array.from({ length: 4 }, () =>
				execute(process.execPath, ['--import', 'tsx', worker, join(dir, 'retry.db'), 'accept-conservative'], {
					env: { ...process.env, RETRY_SQLITE_DRIVER: name }
				})
			)
		)
		expect(results.map(result => result.stdout.trim()).sort()).toEqual([
			'accepted',
			'duplicate',
			'duplicate',
			'duplicate'
		])
		expect(makeSQLiteRetryBudgetStore(second).get('conservative')).toBe(1)
	}, 30000)

	it('atomically fences competing identity strategies across processes', async () => {
		makeSQLiteRetryBudgetStore(first)
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		const execute = promisify(execFile)
		const result = await Promise.allSettled(
			['accept-conservative', 'accept-identified-race'].map(mode =>
				execute(process.execPath, ['--import', 'tsx', worker, join(dir, 'retry.db'), mode], {
					env: { ...process.env, RETRY_SQLITE_DRIVER: name }
				})
			)
		)
		expect(result.filter(r => r.status === 'fulfilled')).toHaveLength(1)
		const rejected = result.find(r => r.status === 'rejected') as PromiseRejectedResult
		expect(String(rejected.reason.stderr)).toContain('Retry work strategy mismatch')
		expect(makeSQLiteRetryBudgetStore(second).get('conservative')).toBe(1)
	}, 30000)

	it('migrates counter-only aliases conservatively and idempotently without a refund', async () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
		const target = registry.canonicalKey({
			chat: '123@g.us',
			participant: '999:2@lid',
			messageId: 'id',
			direction: 'outgoing'
		})
		const pn = retryBudgetKey({
			chat: '123@g.us',
			participant: '111:2@s.whatsapp.net',
			messageId: 'id',
			direction: 'outgoing'
		})
		const lid = retryBudgetKey({ chat: '123@g.us', participant: '999:2@lid', messageId: 'id', direction: 'outgoing' })
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.apply(pn, 10, 2, false)).toEqual({ accepted: true, count: 2 })
		expect(store.apply(lid, 10, 3, false)).toEqual({ accepted: true, count: 3 })
		expect(store.migrateCounterAliases(target, [pn, lid])).toEqual({ status: 'migrated', count: 5 })
		const restarted = makeSQLiteRetryBudgetStore(second)
		expect(restarted.migrateCounterAliases(target, [lid, pn])).toEqual({ status: 'existing', count: 5 })
		expect(() => restarted.migrateCounterAliases(target, [pn])).toThrow('Conflicting retry alias migration')
		expect(restarted.get(pn)).toBe(2)
		expect(restarted.get(lid)).toBe(3)
		expect(restarted.get(target)).toBe(5)
		expect(restarted.getWork(target, CONSERVATIVE_RETRY_TOKEN)?.state).toEqual({
			status: 'unknown',
			owner: 'historical-migration:v1'
		})
		const service = new RetryWorkService(restarted, { limit: 10, maxActive: 5, maxRetained: 100 })
		expect(await service.acceptConservative({ key: target, workRef: 'new-ref', initial: 0 })).toEqual({
			status: 'ambiguous',
			count: 5
		})
		expect(() =>
			second.prepare('UPDATE retry_budget SET attempts = attempts + 1 WHERE budget_key = ?').run(pn)
		).toThrow('quarantined')
		expect(() =>
			restarted.transitionWork(target, CONSERVATIVE_RETRY_TOKEN, { type: 'claim', owner: 'worker' })
		).toThrow()
	})

	it('independently checks every listed source against the pinned target identity', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
		registry.pin({ pn: '222@s.whatsapp.net', lid: '888@lid' })
		const identity = { chat: '123@g.us', participant: '999:2@lid', messageId: 'id', direction: 'outgoing' as const }
		const target = registry.canonicalKey(identity)
		const good = retryBudgetKey({ ...identity, participant: '111:2@s.whatsapp.net' })
		const wrong = [
			retryBudgetKey({ ...identity, messageId: 'other' }),
			retryBudgetKey({ ...identity, direction: 'incoming' }),
			retryBudgetKey({ ...identity, participant: '999:3@lid' }),
			retryBudgetKey({ ...identity, participant: '888:2@lid' }),
			retryBudgetKey({ ...identity, chat: '124@g.us' })
		]
		const store = makeSQLiteRetryBudgetStore(first)
		for (const key of [good, ...wrong]) expect(store.apply(key, 10, 0, false)).toEqual({ accepted: true, count: 0 })
		for (const key of wrong) {
			expect(() => store.migrateCounterAliases(target, [good, key])).toThrow('does not match target')
			expect(store.get(target)).toBeUndefined()
			expect(store.apply(good, 10, 0, false)).toEqual({ accepted: true, count: 0 })
		}

		expect(() => store.migrateCounterAliases(target, ['retry:v2:bad'])).toThrow(
			'Invalid retry migration source identity'
		)
		expect(store.migrateCounterAliases(target, [good])).toEqual({ status: 'migrated', count: 0 })
	})

	it('checks direct-chat aliases and primary devices while preserving hosted domains', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
		registry.pin({ pn: '222@hosted', lid: '888@hosted.lid' })
		const identity = {
			chat: '999:4@lid',
			participant: '888:0@hosted.lid',
			messageId: 'id',
			direction: 'outgoing' as const
		}
		const target = registry.canonicalKey(identity)
		const source = retryBudgetKey({ ...identity, chat: '111:17@s.whatsapp.net', participant: '222@hosted' })
		const wrongDomain = retryBudgetKey({ ...identity, participant: '999@lid' })
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.apply(source, 10, 1, false)).toEqual({ accepted: true, count: 1 })
		expect(store.apply(wrongDomain, 10, 1, false)).toEqual({ accepted: true, count: 1 })
		expect(() => store.migrateCounterAliases(target, [wrongDomain])).toThrow('does not match target')
		expect(store.migrateCounterAliases(target, [source])).toEqual({ status: 'migrated', count: 1 })
	})

	it('allows one conservative retry after migrating explicit zero counts', async () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
		const target = registry.canonicalKey({
			chat: '123@g.us',
			participant: '999@lid',
			messageId: 'id',
			direction: 'outgoing'
		})
		const source = retryBudgetKey({
			chat: '123@g.us',
			participant: '111@s.whatsapp.net',
			messageId: 'id',
			direction: 'outgoing'
		})
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.apply(source, 10, 0, false)).toEqual({ accepted: true, count: 0 })
		expect(store.migrateCounterAliases(target, [source])).toEqual({ status: 'migrated', count: 0 })
		const service = new RetryWorkService(store, { limit: 10, maxActive: 5, maxRetained: 100 })
		expect(await service.acceptConservative({ key: target, workRef: 'ref', initial: 0 })).toEqual({
			status: 'accepted',
			count: 1
		})
		expect(store.migrateCounterAliases(target, [source])).toEqual({ status: 'existing', count: 0 })
		await expect(service.acceptConservative({ key: target, workRef: 'ref', initial: 0 })).resolves.toEqual({
			status: 'ambiguous',
			count: 1
		})
	})

	it('serializes concurrent alias migrations across worker processes', async () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
		const target = registry.canonicalKey({
			chat: '123@g.us',
			participant: '999@lid',
			messageId: 'id',
			direction: 'outgoing'
		})
		const source = retryBudgetKey({
			chat: '123@g.us',
			participant: '111@s.whatsapp.net',
			messageId: 'id',
			direction: 'outgoing'
		})
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.apply(source, 10, 2, false)).toEqual({ accepted: true, count: 2 })
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		const run = promisify(execFile)
		const results = await Promise.all(
			Array.from({ length: 3 }, () =>
				run(process.execPath, ['--import', 'tsx', worker, join(dir, 'retry.db'), 'migrate-counters', target, source], {
					env: { ...process.env, RETRY_SQLITE_DRIVER: name }
				})
			)
		)
		expect(results.map(result => JSON.parse(result.stdout.trim()).status).sort()).toEqual([
			'existing',
			'existing',
			'migrated'
		])
		expect(makeSQLiteRetryBudgetStore(second).get(target)).toBe(2)
	}, 30000)

	it('serializes a legacy writer racing with counter migration', async () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
		const target = registry.canonicalKey({
			chat: '123@g.us',
			participant: '999@lid',
			messageId: 'id',
			direction: 'outgoing'
		})
		const source = retryBudgetKey({
			chat: '123@g.us',
			participant: '111@s.whatsapp.net',
			messageId: 'id',
			direction: 'outgoing'
		})
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.apply(source, 10, 2, false)).toEqual({ accepted: true, count: 2 })
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		const run = promisify(execFile)
		const opts = { env: { ...process.env, RETRY_SQLITE_DRIVER: name } }
		const [migration, legacy] = await Promise.allSettled([
			run(
				process.execPath,
				['--import', 'tsx', worker, join(dir, 'retry.db'), 'migrate-counters', target, source],
				opts
			),
			run(process.execPath, ['--import', 'tsx', worker, join(dir, 'retry.db'), 'legacy-write', source], opts)
		])
		expect(migration.status).toBe('fulfilled')
		if (legacy.status === 'rejected') expect(String(legacy.reason.stderr)).toContain('quarantined')
		expect(store.get(target)).toBe(legacy.status === 'fulfilled' ? 3 : 2)
		expect(store.get(source)).toBe(store.get(target))
		expect(() => store.apply(source, 10, 0, true)).toThrow('quarantined')
	}, 30000)

	it('recovers counter migration across termination before and after commit', async () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
		const target = registry.canonicalKey({
			chat: '123@g.us',
			participant: '999@lid',
			messageId: 'id',
			direction: 'outgoing'
		})
		const source = retryBudgetKey({
			chat: '123@g.us',
			participant: '111@s.whatsapp.net',
			messageId: 'id',
			direction: 'outgoing'
		})
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.apply(source, 10, 2, false)).toEqual({ accepted: true, count: 2 })
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		const crash = async (mode: string) => {
			try {
				await promisify(execFile)(
					process.execPath,
					['--import', 'tsx', worker, join(dir, 'retry.db'), mode, target, source],
					{ env: { ...process.env, RETRY_SQLITE_DRIVER: name } }
				)
				throw new Error('Worker did not terminate')
			} catch (error) {
				expect((error as { signal?: string }).signal).toBe('SIGKILL')
			}
		}

		await crash('migrate-crash-before-commit')
		const restarted = makeSQLiteRetryBudgetStore(second)
		expect(restarted.get(target)).toBeUndefined()
		expect(restarted.apply(source, 10, 0, false)).toEqual({ accepted: true, count: 2 })
		await crash('migrate-crash-after-commit')
		expect(restarted.migrateCounterAliases(target, [source])).toEqual({ status: 'existing', count: 2 })
		expect(() => restarted.apply(source, 10, 0, true)).toThrow('quarantined')
	}, 30000)

	it('rolls back a migration on interrupted evidence writes and rejects missing or tokenized histories', () => {
		const registry = makeSQLiteRetryAliasEvidence(first, 5)
		registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
		const target = registry.canonicalKey({
			chat: '123@g.us',
			participant: '999@lid',
			messageId: 'id',
			direction: 'outgoing'
		})
		const source = retryBudgetKey({
			chat: '123@g.us',
			participant: '111@s.whatsapp.net',
			messageId: 'id',
			direction: 'outgoing'
		})
		const missing = retryBudgetKey({ chat: '123@g.us', participant: '999@lid', messageId: 'id', direction: 'outgoing' })
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.apply(source, 10, 2, false)).toEqual({ accepted: true, count: 2 })
		expect(() => store.migrateCounterAliases(target, [source, missing])).toThrow('manual reconciliation')
		first.exec(
			"CREATE TRIGGER fail_migration BEFORE INSERT ON retry_alias_counter_migration_source BEGIN SELECT RAISE(ABORT, 'failure'); END"
		)
		expect(() => store.migrateCounterAliases(target, [source])).toThrow('failure')
		first.exec('DROP TRIGGER fail_migration')
		expect(store.get(target)).toBeUndefined()
		expect(store.apply(source, 10, 0, false)).toEqual({ accepted: true, count: 2 })
		expect(makeSQLiteRetryBudgetStore(second).migrateCounterAliases(target, [source])).toEqual({
			status: 'migrated',
			count: 2
		})
		const otherTarget = registry.canonicalKey({
			chat: '123@g.us',
			participant: '999@lid',
			messageId: 'other',
			direction: 'outgoing'
		})
		const tokenized = retryBudgetKey({
			chat: '123@g.us',
			participant: '111@s.whatsapp.net',
			messageId: 'other',
			direction: 'outgoing'
		})
		expect(store.consumeOnce(tokenized, 10, 0, 'prior')).toEqual({ status: 'accepted', count: 1 })
		expect(() => store.migrateCounterAliases(otherTarget, [tokenized])).toThrow('manual reconciliation')
		expect(store.get(otherTarget)).toBeUndefined()
	})

	it.each(['pending', 'attempted', 'succeeded', 'failed', 'unknown', 'cancelled'] as const)(
		'fails closed without changing %s historical work',
		status => {
			const registry = makeSQLiteRetryAliasEvidence(first, 5)
			registry.pin({ pn: '111@s.whatsapp.net', lid: '999@lid' })
			const identity = {
				chat: '123@g.us',
				participant: '111@s.whatsapp.net',
				messageId: 'id',
				direction: 'outgoing' as const
			}
			const source = retryBudgetKey(identity)
			const target = registry.canonicalKey({ ...identity, participant: '999@lid' })
			const store = makeSQLiteRetryBudgetStore(first)
			store.acceptWork(source, 10, 0, 'token', 'ref', 5, 100)
			if (status === 'cancelled') store.transitionWork(source, 'token', { type: 'cancel' })
			else if (status !== 'pending') {
				store.transitionWork(source, 'token', { type: 'claim', owner: 'owner' })
				if (status === 'unknown')
					store.transitionWork(source, 'token', { type: 'classify-unknown-after-fence', owner: 'owner' })
				else if (status === 'succeeded' || status === 'failed')
					store.transitionWork(source, 'token', { type: 'finish', owner: 'owner', outcome: status })
			}

			const before = store.getWork(source, 'token')
			expect(before?.state.status).toBe(status)
			expect(() => store.migrateCounterAliases(target, [source])).toThrow('manual reconciliation')
			expect(store.get(target)).toBeUndefined()
			expect(store.getWork(source, 'token')).toEqual(before)
			expect(store.get(source)).toBe(1)
		}
	)

	it('atomically quarantines known aliases without changing their history', () => {
		const a = makeSQLiteRetryBudgetStore(first)
		const b = makeSQLiteRetryBudgetStore(second)
		expect(a.apply('pn-key', 5, 2, false)).toEqual({ accepted: true, count: 2 })
		expect(a.acceptWork('lid-key', 5, 0, CONSERVATIVE_RETRY_TOKEN, 'ref', 5, 100, 'conservative')).toEqual({
			status: 'accepted',
			count: 1
		})
		a.quarantineKeys(['pn-key', 'lid-key', 'not-yet-created'])
		b.quarantineKeys(['lid-key', 'pn-key'])
		for (const key of ['pn-key', 'lid-key', 'not-yet-created']) {
			expect(() => b.apply(key, 5, 0, true)).toThrow('quarantined')
			expect(() => b.consumeOnce(key, 5, 0, 'token')).toThrow('quarantined')
			expect(() => b.acceptWork(key, 5, 0, CONSERVATIVE_RETRY_TOKEN, 'ref', 5, 100, 'conservative')).toThrow(
				'quarantined'
			)
		}

		expect(() => b.transitionWork('lid-key', CONSERVATIVE_RETRY_TOKEN, { type: 'claim', owner: 'owner' })).toThrow(
			'quarantined'
		)
		expect(b.get('pn-key')).toBe(2)
		expect(b.get('lid-key')).toBe(1)
		expect(b.get('not-yet-created')).toBeUndefined()
	})

	it('fences ordinary SQL writers from quarantined counters and work', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.apply('legacy', 5, 2, false)).toEqual({ accepted: true, count: 2 })
		store.acceptWork('work', 5, 0, CONSERVATIVE_RETRY_TOKEN, 'ref', 5, 100, 'conservative')
		store.quarantineKeys(['legacy', 'work', 'absent'])
		expect(() =>
			second.prepare('UPDATE retry_budget SET attempts = attempts + 1 WHERE budget_key = ?').run('legacy')
		).toThrow('quarantined')
		expect(() => second.prepare('DELETE FROM retry_budget WHERE budget_key = ?').run('legacy')).toThrow('quarantined')
		expect(() => second.prepare('INSERT INTO retry_budget VALUES (?, ?)').run('absent', 1)).toThrow('quarantined')
		expect(() =>
			second.prepare('UPDATE retry_budget SET budget_key = ? WHERE budget_key = ?').run('legacy', 'work')
		).toThrow('quarantined')
		expect(() => second.prepare('DELETE FROM retry_budget_attempt WHERE budget_key = ?').run('work')).toThrow(
			'quarantined'
		)
		expect(() =>
			second.prepare('UPDATE retry_work SET status = ? WHERE budget_key = ?').run('cancelled', 'work')
		).toThrow('quarantined')
		expect(() => second.prepare('DELETE FROM retry_budget_quarantine WHERE budget_key = ?').run('legacy')).toThrow(
			'permanent'
		)
		expect(store.get('legacy')).toBe(2)
		expect(store.get('work')).toBe(1)
	})

	it('fences an older-style SQL counter writer in another process', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.apply('legacy', 5, 2, false)).toEqual({ accepted: true, count: 2 })
		store.quarantineKeys(['legacy'])
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		await expect(
			promisify(execFile)(
				process.execPath,
				['--import', 'tsx', worker, join(dir, 'retry.db'), 'legacy-write', 'legacy'],
				{ env: { ...process.env, RETRY_SQLITE_DRIVER: name } }
			)
		).rejects.toThrow('quarantined')
		expect(makeSQLiteRetryBudgetStore(second).get('legacy')).toBe(2)
	}, 30000)

	it('persists quarantine across a worker process and adapter restart', async () => {
		makeSQLiteRetryBudgetStore(first)
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		const result = await promisify(execFile)(
			process.execPath,
			['--import', 'tsx', worker, join(dir, 'retry.db'), 'quarantine'],
			{ env: { ...process.env, RETRY_SQLITE_DRIVER: name } }
		)
		expect(result.stdout.trim()).toBe('quarantined')
		const restarted = makeSQLiteRetryBudgetStore(second)
		expect(() => restarted.acceptWork('shared-work', 3, 0, 'attempt', 'reference', 4, 100)).toThrow('quarantined')
		expect(restarted.get('shared-work')).toBeUndefined()
	}, 30000)

	it('rolls back a failed quarantine batch and rejects invalid batches', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		first.exec(
			"CREATE TRIGGER reject_quarantine BEFORE INSERT ON retry_budget_quarantine WHEN NEW.budget_key = 'second' BEGIN SELECT RAISE(ABORT, 'failure'); END"
		)
		expect(() => store.quarantineKeys(['first', 'second'])).toThrow()
		first.exec('DROP TRIGGER reject_quarantine')
		expect(store.apply('first', 5, 0, true)).toEqual({ accepted: true, count: 1 })
		for (const keys of [[], [''], Array.from({ length: 65 }, (_, i) => String(i)), ['x'.repeat(4097)]]) {
			expect(() => store.quarantineKeys(keys)).toThrow('Invalid retry quarantine keys')
		}
	})

	it('does not assume historical charged attempts were absent from the conservative ledger', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.apply('existing', 5, 1, false)).toEqual({ accepted: true, count: 1 })
		expect(() => store.acceptWork('existing', 5, 0, CONSERVATIVE_RETRY_TOKEN, 'ref', 5, 100, 'conservative')).toThrow(
			'history requires explicit migration'
		)
		expect(() => store.acceptWork('legacy', 5, 1, CONSERVATIVE_RETRY_TOKEN, 'ref', 5, 100, 'conservative')).toThrow(
			'history requires explicit migration'
		)
		expect(store.get('existing')).toBe(1)
		expect(store.get('legacy')).toBeUndefined()
	})

	it('fails closed when work records predate the strategy marker or the marker disappears', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		store.acceptWork('key', 3, 0, CONSERVATIVE_RETRY_TOKEN, 'ref', 5, 100, 'conservative')
		first.prepare('DELETE FROM retry_work_strategy WHERE budget_key = ?').run('key')
		expect(() => store.acceptWork('key', 3, 0, 'new', 'ref', 5, 100)).toThrow('strategy missing')
		expect(() => store.transitionWork('key', CONSERVATIVE_RETRY_TOKEN, { type: 'claim', owner: 'owner' })).toThrow(
			'strategy missing'
		)
		expect(store.get('key')).toBe(1)
	})

	it('runs pending work only after a durable claim and leaves exceptions attempted', async () => {
		const storeA = makeSQLiteRetryBudgetStore(first)
		const storeB = makeSQLiteRetryBudgetStore(second)
		const serviceA = new RetryWorkService(storeA, { limit: 3, maxActive: 5, maxRetained: 100 })
		const serviceB = new RetryWorkService(storeB, { limit: 3, maxActive: 5, maxRetained: 100 })
		const input = { key: 'run', token: 'one', workRef: 'ref', initial: 0 }
		await serviceA.accept(input)
		let invoked = 0
		await expect(
			serviceA.executePending('run', 'one', 'worker', async () => {
				invoked++
				expect(storeB.getWork('run', 'one')?.state).toEqual({ status: 'attempted', owner: 'worker' })
				expect(
					await serviceB.executePending('run', 'one', 'worker', async () => {
						throw new Error('must not run')
					})
				).toEqual({ status: 'already-claimed' })
				throw new Error('ambiguous send failure')
			})
		).rejects.toThrow('ambiguous send failure')
		expect(invoked).toBe(1)
		expect(storeB.getWork('run', 'one')?.state).toEqual({ status: 'attempted', owner: 'worker' })
		expect(storeB.get('run')).toBe(1)
		expect(
			await serviceB.executePending('run', 'one', 'worker', async () => {
				throw new Error('must not run')
			})
		).toEqual({ status: 'already-claimed' })
	})

	it('records explicit execution outcomes and never invokes a callback on a failed claim', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const service = new RetryWorkService(store, { limit: 3, maxActive: 5, maxRetained: 100 })
		await service.accept({ key: 'run', token: 'one', workRef: 'ref', initial: 0 })
		first.exec("CREATE TRIGGER reject_claim BEFORE UPDATE ON retry_work BEGIN SELECT RAISE(ABORT, 'failure'); END")
		let invoked = 0
		const callback = async () => {
			invoked++
			return 'failed' as const
		}

		await expect(service.executePending('run', 'one', 'worker', callback)).rejects.toThrow('failure')
		expect(invoked).toBe(0)
		expect(store.getWork('run', 'one')?.state).toEqual({ status: 'pending' })
		first.exec('DROP TRIGGER reject_claim')
		expect(await service.executePending('run', 'one', 'worker', callback)).toEqual({
			status: 'completed',
			outcome: 'failed'
		})
		expect(invoked).toBe(1)
		expect(store.getWork('run', 'one')?.state).toEqual({ status: 'failed', owner: 'worker' })
		expect(store.get('run')).toBe(1)
	})

	it('keeps attempted state if outcome commit fails after execution', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const service = new RetryWorkService(store, { limit: 3, maxActive: 5, maxRetained: 100 })
		await service.accept({ key: 'run', token: 'one', workRef: 'ref', initial: 0 })
		let invoked = 0
		await expect(
			service.executePending('run', 'one', 'worker', async () => {
				invoked++
				first.exec(
					"CREATE TRIGGER reject_outcome BEFORE UPDATE ON retry_work BEGIN SELECT RAISE(ABORT, 'failure'); END"
				)
				return 'succeeded'
			})
		).rejects.toThrow('failure')
		first.exec('DROP TRIGGER reject_outcome')
		expect(store.getWork('run', 'one')?.state).toEqual({ status: 'attempted', owner: 'worker' })
		expect(store.get('run')).toBe(1)
		expect(invoked).toBe(1)
	})

	it('reports ambiguous repeats without new work before and after claim, failure, and restart', async () => {
		const events: string[] = []
		const options = {
			limit: 3,
			maxActive: 2,
			maxRetained: 100,
			observe: (event: { operation: string; result?: string }) => {
				if (event.operation === 'accept') events.push(event.result!)
			}
		}
		const input = { key: 'sensitive-key', token: 'sensitive-token', workRef: 'ref', initial: 0 }
		const firstService = new RetryWorkService(makeSQLiteRetryBudgetStore(first), options)
		expect(await firstService.accept(input)).toEqual({ status: 'accepted', count: 1 })
		expect(await firstService.accept(input)).toEqual({ status: 'ambiguous', count: 1 })
		expect((await firstService.claim(input.key, input.token, 'owner')).sendPermit).toBe(true)
		const restarted = new RetryWorkService(makeSQLiteRetryBudgetStore(second), options)
		expect(await restarted.accept(input)).toEqual({ status: 'ambiguous', count: 1 })
		expect((await restarted.claim(input.key, input.token, 'owner')).sendPermit).toBe(false)
		await restarted.finish(input.key, input.token, 'owner', 'failed')
		expect(await firstService.accept(input)).toEqual({ status: 'ambiguous', count: 1 })
		expect(makeSQLiteRetryBudgetStore(second).get(input.key)).toBe(1)
		expect(await restarted.inspectNext()).toBeUndefined()
		expect(events).toEqual(['accepted', 'ambiguous', 'ambiguous', 'ambiguous'])
	})

	it('bounds retained evidence without pruning and preserves duplicate decisions at capacity', () => {
		const a = makeSQLiteRetryBudgetStore(first)
		const b = makeSQLiteRetryBudgetStore(second)
		expect(a.consumeOnce('older', 3, 0, 'old')).toEqual({ status: 'accepted', count: 1 })
		expect(a.acceptWork('work', 3, 0, 'token', 'ref', 10, 2)).toEqual({ status: 'accepted', count: 1 })
		a.transitionWork('work', 'token', { type: 'cancel' })
		expect(b.acceptWork('new', 3, 0, 'new', 'ref', 10, 2)).toEqual({ status: 'retention-full', count: 0 })
		expect(b.acceptWork('work', 3, 0, 'token', 'ref', 10, 2)).toEqual({ status: 'duplicate', count: 1 })
		expect(b.consumeOnce('older', 3, 0, 'old')).toEqual({ status: 'duplicate', count: 1 })
		expect(() => b.consumeOnce('other', 3, 0, 'new')).toThrow('Retry evidence capacity exhausted')
		expect(b.get('other')).toBeUndefined()
		expect(() => b.acceptWork('new', 3, 0, 'new', 'ref', 10, 3)).toThrow('capacity mismatch')
		expect(a.get('work')).toBe(1)
	})

	it('activates the evidence policy even when pre-existing records already fill it', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		expect(store.consumeOnce('old-a', 3, 0, 'first')).toEqual({ status: 'accepted', count: 1 })
		expect(store.consumeOnce('old-b', 3, 0, 'second')).toEqual({ status: 'accepted', count: 1 })
		expect(store.acceptWork('work', 3, 0, 'token', 'ref', 10, 2)).toEqual({ status: 'retention-full', count: 0 })
		expect(() => makeSQLiteRetryBudgetStore(second).consumeOnce('other', 3, 0, 'new')).toThrow('capacity exhausted')
	})

	it('enforces retained evidence capacity across separate worker processes', async () => {
		makeSQLiteRetryBudgetStore(first)
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		const execute = promisify(execFile)
		const results = await Promise.all(
			Array.from({ length: 5 }, (_, i) =>
				execute(process.execPath, ['--import', 'tsx', worker, join(dir, 'retry.db'), 'accept-capacity', `key-${i}`], {
					env: { ...process.env, RETRY_SQLITE_DRIVER: name }
				})
			)
		)
		expect(results.map(result => result.stdout.trim()).sort()).toEqual([
			'accepted',
			'accepted',
			'retention-full',
			'retention-full',
			'retention-full'
		])
	}, 30000)

	it('commits one acceptance and grants one claim across worker processes', async () => {
		makeSQLiteRetryBudgetStore(first)
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		const execute = promisify(execFile)
		const run = (mode: string) =>
			Promise.all(
				Array.from({ length: 4 }, () =>
					execute(process.execPath, ['--import', 'tsx', worker, join(dir, 'retry.db'), mode], {
						env: { ...process.env, RETRY_SQLITE_DRIVER: name }
					})
				)
			)
		const accepted = await run('accept')
		expect(accepted.map(result => result.stdout.trim()).sort()).toEqual([
			'accepted',
			'duplicate',
			'duplicate',
			'duplicate'
		])
		const claimed = await run('claim')
		expect(claimed.map(result => result.stdout.trim()).sort()).toEqual([
			'duplicate',
			'duplicate',
			'duplicate',
			'permit'
		])
		const store = makeSQLiteRetryBudgetStore(second)
		expect(store.get('shared-work')).toBe(1)
		expect(store.nextPending()).toBeUndefined()
		expect(store.getWork('shared-work', 'attempt')?.state).toEqual({ status: 'attempted', owner: 'owner' })
	}, 30000)

	it('scans active recovery records in bounded key order and validates their evidence', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		store.acceptWork('a', 3, 0, 'two', 'ref', 4, 100)
		store.acceptWork('a', 3, 0, 'one', 'ref', 4, 100)
		store.acceptWork('b', 3, 0, 'one', 'ref', 4, 100)
		store.transitionWork('a', 'two', { type: 'claim', owner: 'owner' })
		const one = store.nextActive()!
		const two = store.nextActive(one)!
		const three = store.nextActive(two)!
		expect([one.key, one.token, one.state.status]).toEqual(['a', 'one', 'pending'])
		expect([two.key, two.token, two.state.status]).toEqual(['a', 'two', 'attempted'])
		expect([three.key, three.token]).toEqual(['b', 'one'])
		expect(store.nextActive(three)).toBeUndefined()
		first
			.prepare('UPDATE retry_budget_attempt SET token = ? WHERE budget_key = ? AND token = ?')
			.run('substituted', 'a', 'two')
		expect(() => store.nextActive()).toThrow('inconsistent retry work evidence')
		expect(() => store.transitionWork('a', 'one', { type: 'claim', owner: 'owner' })).toThrow(
			'inconsistent retry work evidence'
		)
	})

	it('retains committed pending, attempted and outcome states after process termination', async () => {
		makeSQLiteRetryBudgetStore(first)
		const worker = join(process.cwd(), 'test/fixtures/sqlite-retry-work-worker.mjs')
		const execute = promisify(execFile)
		const crash = async (mode: string) => {
			try {
				await execute(process.execPath, ['--import', 'tsx', worker, join(dir, 'retry.db'), mode], {
					env: { ...process.env, RETRY_SQLITE_DRIVER: name }
				})
				throw new Error('Worker did not terminate')
			} catch (error) {
				expect((error as { signal?: string }).signal).toBe('SIGKILL')
			}
		}

		await crash('crash-before-accept-commit')
		let restarted = makeSQLiteRetryBudgetStore(second)
		expect(restarted.get('uncommitted')).toBeUndefined()
		expect(restarted.getWork('uncommitted', 'attempt')).toBeUndefined()
		expect(restarted.nextActive()).toBeUndefined()
		await crash('crash-after-accept')
		restarted = makeSQLiteRetryBudgetStore(second)
		expect(restarted.nextActive()?.state).toEqual({ status: 'pending' })
		expect(restarted.get('crash-work')).toBe(1)
		await crash('crash-after-claim')
		restarted = makeSQLiteRetryBudgetStore(second)
		expect(restarted.nextActive()?.state).toEqual({ status: 'attempted', owner: 'owner' })
		expect(restarted.transitionWork('crash-work', 'attempt', { type: 'claim', owner: 'owner' }).sendPermit).toBe(false)
		await crash('crash-after-finish')
		restarted = makeSQLiteRetryBudgetStore(second)
		expect(restarted.nextActive()).toBeUndefined()
		expect(restarted.getWork('crash-work', 'attempt')?.state).toEqual({ status: 'succeeded', owner: 'owner' })
		expect(restarted.get('crash-work')).toBe(1)
	}, 30000)

	it('rolls back token, work and counter on pending-work insertion failure', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		first.exec("CREATE TRIGGER fail_work BEFORE INSERT ON retry_work BEGIN SELECT RAISE(ABORT, 'failure'); END")
		expect(() => store.acceptWork(key, 3, 0, 'attempt', 'ref', 2, 100)).toThrow()
		expect(store.get(key)).toBeUndefined()
		expect(store.getWork(key, 'attempt')).toBeUndefined()
		first.exec('DROP TRIGGER fail_work')
		expect(store.acceptWork(key, 3, 0, 'attempt', 'ref', 2, 100)).toEqual({ status: 'accepted', count: 1 })
	})

	it('never grants a send permit when the claim write fails', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		store.acceptWork(key, 3, 0, 'attempt', 'ref', 2, 100)
		first.exec("CREATE TRIGGER fail_claim BEFORE UPDATE ON retry_work BEGIN SELECT RAISE(ABORT, 'failure'); END")
		expect(() => store.transitionWork(key, 'attempt', { type: 'claim', owner: 'owner' })).toThrow()
		expect(store.getWork(key, 'attempt')?.state).toEqual({ status: 'pending' })
		expect(store.get(key)).toBe(1)
		first.exec('DROP TRIGGER fail_claim')
		expect(store.transitionWork(key, 'attempt', { type: 'claim', owner: 'owner' }).sendPermit).toBe(true)
	})

	it('classifies an abandoned attempted send as unknown without permitting replay', () => {
		const store = makeSQLiteRetryBudgetStore(first)
		const key = retryBudgetKey(identity)
		store.acceptWork(key, 3, 0, 'attempt', 'ref', 2, 100)
		store.transitionWork(key, 'attempt', { type: 'claim', owner: 'old-owner' })
		const restarted = makeSQLiteRetryBudgetStore(second)
		expect(restarted.nextPending()).toBeUndefined()
		expect(
			restarted.transitionWork(key, 'attempt', { type: 'classify-unknown-after-fence', owner: 'old-owner' }).state
				.status
		).toBe('unknown')
		expect(() =>
			store.transitionWork(key, 'attempt', { type: 'finish', owner: 'old-owner', outcome: 'succeeded' })
		).toThrow()
		expect(() => restarted.transitionWork(key, 'attempt', { type: 'claim', owner: 'new-owner' })).toThrow()
		expect(restarted.get(key)).toBe(1)
	})

	it('stores one migration deadline across independent connections', () => {
		const a = makeSQLiteRetryBudgetStore(first)
		const b = makeSQLiteRetryBudgetStore(second)
		const deadline = a.legacyDeadline!(1000)
		expect(typeof deadline).toBe('number')
		expect(b.legacyDeadline!(100000)).toBe(deadline)
	})

	it('does not fall back to cache if the database fails', async () => {
		const store = makeSQLiteRetryBudgetStore(first)
		first.exec('DROP TABLE retry_budget')
		const budget = new RetryBudget(cache(), 2, undefined, store)
		await expect(budget.consume(identity)).rejects.toThrow()
	})
})
