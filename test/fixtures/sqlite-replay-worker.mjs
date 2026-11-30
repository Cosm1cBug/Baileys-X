import { openRetryTestDatabase } from './sqlite-test-driver.mjs'
import { makeSQLiteRetryBudgetStore } from '../../src/Utils/sqlite-retry-budget.ts'

const db = await openRetryTestDatabase(process.argv[2])
db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000')
const store = makeSQLiteRetryBudgetStore(db)
console.log(store.consumeOnce('shared-budget', 10, 0, 'same-attempt').status)
db.close()
