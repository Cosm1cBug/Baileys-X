import { DatabaseSync } from 'node:sqlite'
import { makeSQLiteRetryBudgetStore } from '../../src/Utils/sqlite-retry-budget.ts'

const db = new DatabaseSync(process.argv[2])
db.exec('PRAGMA busy_timeout=5000')
const store = makeSQLiteRetryBudgetStore(db)
if (process.argv[3] === 'accept') {
	console.log(store.acceptWork('shared-work', 3, 0, 'attempt', 'reference', 4).status)
} else {
	console.log(store.transitionWork('shared-work', 'attempt', { type: 'claim', owner: 'owner' }).sendPermit ? 'permit' : 'duplicate')
}
db.close()
