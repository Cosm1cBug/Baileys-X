import { openRetryTestDatabase } from './sqlite-test-driver.mjs'
import { makeSQLiteRetryBudgetStore } from '../../src/Utils/sqlite-retry-budget.ts'
import { makeSQLiteRetryAliasEvidence } from '../../src/Utils/sqlite-retry-alias-evidence.ts'

const db = await openRetryTestDatabase(process.argv[2])
db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000')
const connection = process.argv[3] === 'migrate-crash-before-commit' ? {
	exec: sql => db.exec(sql),
	prepare: sql => {
		const statement = db.prepare(sql)
		return {
			get: (...args) => statement.get(...args),
			run: (...args) => {
				const result = statement.run(...args)
				if (sql.startsWith('INSERT INTO retry_alias_counter_migration_source')) process.kill(process.pid, 'SIGKILL')
				return result
			}
		}
	}
} : db
const store = makeSQLiteRetryBudgetStore(connection)
if (process.argv[3] === 'pin-alias') {
	console.log(makeSQLiteRetryAliasEvidence(db, 5).pin({ pn: '111@s.whatsapp.net', lid: `${process.argv[4]}@lid` }))
} else if (process.argv[3] === 'accept') {
	console.log(store.acceptWork('shared-work', 3, 0, 'attempt', 'reference', 4, 100).status)
} else if (process.argv[3] === 'migrate-counters' || process.argv[3] === 'migrate-crash-before-commit' || process.argv[3] === 'migrate-crash-after-commit') {
	const result = store.migrateCounterAliases(process.argv[4], process.argv.slice(5))
	if (process.argv[3] === 'migrate-crash-after-commit') process.kill(process.pid, 'SIGKILL')
	console.log(JSON.stringify(result))
} else if (process.argv[3] === 'legacy-write') {
	// Models an older writer that knows only the counter table and ignores quarantine.
	db.exec('BEGIN IMMEDIATE')
	db.prepare('UPDATE retry_budget SET attempts = attempts + 1 WHERE budget_key = ?').run(process.argv[4])
	db.exec('COMMIT')
	console.log('updated')
} else if (process.argv[3] === 'quarantine') {
	store.quarantineKeys(['shared-work'])
	console.log('quarantined')
} else if (process.argv[3] === 'accept-conservative') {
	console.log(store.acceptWork('conservative', 5, 0, 'retry-conservative-v1', 'reference', 10, 100, 'conservative').status)
} else if (process.argv[3] === 'accept-identified-race') {
	console.log(store.acceptWork('conservative', 5, 0, 'wire-token', 'reference', 10, 100, 'identified').status)
} else if (process.argv[3] === 'accept-capacity') {
	console.log(store.acceptWork(process.argv[4], 3, 0, 'attempt', 'reference', 10, 2).status)
} else if (process.argv[3] === 'claim') {
	console.log(store.transitionWork('shared-work', 'attempt', { type: 'claim', owner: 'owner' }).sendPermit ? 'permit' : 'duplicate')
} else if (process.argv[3] === 'crash-before-accept-commit') {
	db.exec('BEGIN IMMEDIATE')
	db.prepare('INSERT INTO retry_budget VALUES (?, ?)').run('uncommitted', 1)
	db.prepare('INSERT INTO retry_budget_attempt_mode VALUES (?)').run('uncommitted')
	db.prepare('INSERT INTO retry_budget_attempt_integrity VALUES (?, ?)').run('uncommitted', 1)
	db.prepare('INSERT INTO retry_budget_attempt VALUES (?, ?)').run('uncommitted', 'attempt')
	db.prepare('INSERT INTO retry_work_mode VALUES (?)').run('uncommitted')
	db.prepare('INSERT INTO retry_work VALUES (?, ?, ?, ?, ?)').run('uncommitted', 'attempt', 'reference', 'pending', null)
	process.kill(process.pid, 'SIGKILL')
} else if (process.argv[3] === 'crash-after-accept') {
	store.acceptWork('crash-work', 3, 0, 'attempt', 'reference', 4, 100)
	process.kill(process.pid, 'SIGKILL')
} else if (process.argv[3] === 'crash-after-claim') {
	store.transitionWork('crash-work', 'attempt', { type: 'claim', owner: 'owner' })
	process.kill(process.pid, 'SIGKILL')
} else if (process.argv[3] === 'crash-after-finish') {
	store.transitionWork('crash-work', 'attempt', { type: 'finish', owner: 'owner', outcome: 'succeeded' })
	process.kill(process.pid, 'SIGKILL')
} else {
	throw new Error('Unknown worker operation')
}
db.close()
