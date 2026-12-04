import { openRetryTestDatabase } from './sqlite-test-driver.mjs'

const db = await openRetryTestDatabase(process.argv[2])
db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
db.prepare('INSERT INTO retry_budget (budget_key, attempts) VALUES (?, ?)').run('crash-key', 1)
db.prepare('INSERT INTO retry_budget_attempt_mode (budget_key) VALUES (?)').run('crash-key')
db.prepare('INSERT INTO retry_budget_attempt_integrity (budget_key, recorded) VALUES (?, ?)').run('crash-key', 1)
db.prepare('INSERT INTO retry_budget_attempt (budget_key, token) VALUES (?, ?)').run('crash-key', 'crash-token')
// Simulate process termination before COMMIT; recovery must see none of the writes.
process.exit(0)
