import type { CacheStore } from '../Types/Socket'
import { type KeyedMutex, makeKeyedMutex } from './make-mutex'

/** Raw protocol identifiers; callers must use the same representation for a given identity. */
export type RetryBudgetIdentity = {
	chat: string
	messageId: string
	participant?: string | null
	direction: 'incoming' | 'outgoing'
}

export type RetryBudgetResult = { accepted: true; count: number } | { accepted: false; count: number }

/** Implementations must atomically initialize, check and optionally increment a key. */
export type RetryBudgetAtomicStore = {
	get(key: string): number | undefined | Promise<number | undefined>
	apply(key: string, limit: number, initial: number, consume: boolean): RetryBudgetResult | Promise<RetryBudgetResult>
	/** Optionally store a shared fixed legacy-migration deadline. */
	legacyDeadline?(windowMs: number): number | Promise<number>
}

/**
 * Optional building block for atomically recording an attempt token with a budget
 * increment. Callers must establish that the token uniquely identifies a retry
 * attempt for this key; this interface does not define protocol semantics.
 * Only accepted attempts are recorded, before any network operation. A failure
 * after commit will not permit the same token to consume or send again. Older
 * counters have no token history; stores must specify whether ordinary consume
 * is blocked once attempt mode is active. Older writers may ignore this policy.
 * SQLite stores tokens verbatim; do not include secrets or sensitive payloads.
 */
export type RetryBudgetReplayStore = RetryBudgetAtomicStore & {
	consumeOnce(
		key: string,
		limit: number,
		initial: number,
		token: string
	):
		| { status: 'accepted' | 'duplicate' | 'exhausted'; count: number }
		| Promise<{ status: 'accepted' | 'duplicate' | 'exhausted'; count: number }>
}

/** Unambiguous, versioned encoding; null participant is distinct from every string. */
export function retryBudgetKey(identity: RetryBudgetIdentity): string {
	const { chat, messageId, participant, direction } = identity
	if (
		typeof chat !== 'string' ||
		!chat ||
		typeof messageId !== 'string' ||
		!messageId ||
		(participant !== null && participant !== undefined && (typeof participant !== 'string' || !participant)) ||
		(direction !== 'incoming' && direction !== 'outgoing')
	) {
		throw new Error('Invalid retry budget identity')
	}

	return `retry:v2:${Buffer.from(JSON.stringify([direction, chat, messageId, participant ?? null]), 'utf8').toString('base64url')}`
}

// CacheStore does not provide transactions or compare-and-swap. Share locks across
// instances using the same store object within this process, but never claim
// atomicity across processes or distinct adapters to the same external store.
const locksByStore = new WeakMap<CacheStore, KeyedMutex>()

/**
 * Core v2 counter. The store is authoritative; outcomes do not modify the budget.
 * Cache expiry/durability are determined by the supplied store, not this class.
 * An optional initializer can seed a missing v2 count; migration policy stays outside this class.
 */
export class RetryBudget {
	private readonly locks: KeyedMutex

	constructor(
		private readonly store: CacheStore,
		private readonly limit: number,
		private readonly initializeMissing?: (identity: RetryBudgetIdentity) => Promise<unknown>,
		private readonly atomicStore?: RetryBudgetAtomicStore
	) {
		if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid retry budget limit')
		let locks = locksByStore.get(store)
		if (!locks) {
			locks = makeKeyedMutex()
			locksByStore.set(store, locks)
		}

		this.locks = locks
	}

	private async readCount(key: string, identity: RetryBudgetIdentity): Promise<number> {
		const stored = await this.store.get<unknown>(key)
		const missing = stored === null || stored === undefined
		const initial = missing && this.initializeMissing ? await this.initializeMissing(identity) : undefined
		const count = missing ? (initial ?? 0) : stored
		if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
			throw new Error('Invalid stored retry budget count')
		}

		if (missing && initial !== null && initial !== undefined) {
			const result = await this.store.set(key, count)
			if (result === false) throw new Error('Failed to persist retry budget count')
		}

		return count
	}

	private async applyAtomic(key: string, identity: RetryBudgetIdentity, consume: boolean): Promise<RetryBudgetResult> {
		const existing = await this.atomicStore!.get(key)
		// An absent SQLite row is seeded from the prior v2 cache or its bounded
		// legacy initializer. The atomic store rechecks after this async lookup.
		const initial = existing === undefined ? await this.readCount(key, identity) : 0
		return this.atomicStore!.apply(key, this.limit, initial, consume)
	}

	/**
	 * Atomically consume one caller-identified attempt using the same v2/legacy
	 * initializer as the ordinary budget path. Never falls back to a non-atomic cache.
	 */
	async consumeOnce(
		identity: RetryBudgetIdentity,
		token: string
	): Promise<{ status: 'accepted' | 'duplicate' | 'exhausted'; count: number }> {
		const key = retryBudgetKey(identity)
		return this.locks.mutex(key, async () => {
			const store = this.atomicStore as Partial<RetryBudgetReplayStore> | undefined
			if (!store || typeof store.consumeOnce !== 'function') throw new Error('Atomic retry attempt store required')
			const existing = await store.get!(key)
			const initial = existing === undefined ? await this.readCount(key, identity) : 0
			return store.consumeOnce(key, this.limit, initial, token)
		})
	}

	/** Inspect without consuming; a legacy count may be persisted on first read. */
	async peek(identity: RetryBudgetIdentity): Promise<RetryBudgetResult> {
		const key = retryBudgetKey(identity)
		return this.locks.mutex(key, async () => {
			if (this.atomicStore) return this.applyAtomic(key, identity, false)
			const count = await this.readCount(key, identity)
			return count >= this.limit ? { accepted: false, count } : { accepted: true, count }
		})
	}

	/** Consumes one accepted attempt or reports exhaustion without changing the counter. */
	async consume(identity: RetryBudgetIdentity): Promise<RetryBudgetResult> {
		const key = retryBudgetKey(identity)
		return this.locks.mutex(key, async () => {
			if (this.atomicStore) return this.applyAtomic(key, identity, true)
			const count = await this.readCount(key, identity)
			if (count >= this.limit) return { accepted: false, count }
			const next = count + 1
			const result = await this.store.set(key, next)
			if (result === false) throw new Error('Failed to persist retry budget count')
			return { accepted: true, count: next }
		})
	}
}
