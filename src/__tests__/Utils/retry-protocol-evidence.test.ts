import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { SignalKeyStoreWithTransaction } from '../../Types'
import type { CacheStore } from '../../Types/Socket'
import { RetryBudget, type RetryBudgetIdentity, retryBudgetKey } from '../../Utils/retry-budget'
import { jidDecode, jidNormalizedUser } from '../../WABinary/jid-utils'

// These are counterexamples from our implementation, not WhatsApp wire fixtures.
function cache(): CacheStore {
	const values = new Map<string, unknown>()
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

describe('retry identity evidence and unsafe assumptions', () => {
	const identity: RetryBudgetIdentity = {
		chat: 'group@g.us',
		messageId: 'message',
		participant: '111:2@s.whatsapp.net',
		direction: 'incoming'
	}

	it('can reuse the first retry count after an ephemeral sender cache is lost', async () => {
		const before = await new RetryBudget(cache(), 5).consume(identity)
		const after = await new RetryBudget(cache(), 5).consume(identity)
		expect(before).toEqual({ accepted: true, count: 1 })
		expect(after).toEqual(before)
		// sendRetryRequest emits budget.count as retry.count. Thus the tuple
		// (message identity, count) cannot distinguish these two local charges.
	})

	it('does not unify PN and LID aliases in the existing raw budget key', () => {
		const pn = { ...identity, participant: '111:2@s.whatsapp.net' }
		const lid = { ...identity, participant: '999:2@lid' }
		expect(retryBudgetKey(pn)).not.toBe(retryBudgetKey(lid))
	})

	it('the generic user normalizer drops device identity', () => {
		expect(jidNormalizedUser('111:2@s.whatsapp.net')).toBe(jidNormalizedUser('111:3@s.whatsapp.net'))
		expect(jidDecode('111:2@s.whatsapp.net')?.device).toBe(2)
		expect(jidDecode('111:3@s.whatsapp.net')?.device).toBe(3)
	})

	it('does not provide a stable, globally consistent alias mapping on remap', async () => {
		const data = new Map<string, string>()
		const keys = {
			get: async (_type: string, ids: string[]) =>
				Object.fromEntries(ids.filter(id => data.has(id)).map(id => [id, data.get(id)])),
			set: async (value: { 'lid-mapping'?: Record<string, string> }) => {
				for (const [key, entry] of Object.entries(value['lid-mapping'] || {})) data.set(key, entry)
			},
			transaction: async <T>(fn: () => Promise<T>) => fn()
		} as unknown as SignalKeyStoreWithTransaction
		const logger = P({ level: 'silent' })
		const writer = new LIDMappingStore(keys, logger)
		const reader = new LIDMappingStore(keys, logger)
		try {
			await writer.storeLIDPNMappings([{ pn: '111@s.whatsapp.net', lid: '999@lid' }])
			expect(await reader.getLIDForPN('111:2@s.whatsapp.net')).toBe('999:2@lid')
			await writer.storeLIDPNMappings([{ pn: '111@s.whatsapp.net', lid: '888@lid' }])
			expect(await writer.getLIDForPN('111:2@s.whatsapp.net')).toBe('888:2@lid')
			expect(await reader.getLIDForPN('111:2@s.whatsapp.net')).toBe('999:2@lid')
			expect(await writer.getPNForLID('999:2@lid')).toBe('111:2@s.whatsapp.net')
		} finally {
			writer.close()
			reader.close()
		}
	})

	it('does not resolve a hosted LID via the current reverse lookup', async () => {
		const keys = { get: async () => ({ '999_reverse': '111' }) } as unknown as SignalKeyStoreWithTransaction
		const mappings = new LIDMappingStore(keys, P({ level: 'silent' }))
		try {
			expect(await mappings.getPNForLID('999:99@hosted.lid')).toBeNull()
		} finally {
			mappings.close()
		}
	})

	it('the generic JID decoder is permissive and is not a strict evidence validator', () => {
		expect(jidDecode('111:2:3@s.whatsapp.net')?.device).toBe(2)
		expect(jidDecode('@s.whatsapp.net')?.user).toBe('')
		expect(Number.isNaN(jidDecode('111:not-a-device@s.whatsapp.net')?.device)).toBe(true)
	})
})
