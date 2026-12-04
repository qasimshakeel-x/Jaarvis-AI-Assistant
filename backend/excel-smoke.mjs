import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile)
const directory = path.dirname(fileURLToPath(import.meta.url))
const script = path.join(directory, 'bridge', 'excel_tool.py')
const file = path.resolve(directory, '..', 'db', 'workspace-data', 'excel-smoke.xlsx')
const call = async (op) => {
  const { stdout } = await run('python', [script, JSON.stringify({ ...op, path: file })])
  console.log(op.action, '→', stdout.trim().slice(0, 220))
}

await call({ action: 'new_workbook', sheet: 'Data' })
await call({ action: 'write', sheet: 'Data', cell: 'A1', values: [['Naam', 'Marks'], ['Ali', 90], ['Sara', 85]] })
await call({ action: 'create_sheet', sheet: 'Summary' })
await call({ action: 'read', sheet: 'Data', cell: 'A1:B3' })
await fs.unlink(file).catch(() => {})
