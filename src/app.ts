import { Hono } from 'hono'
import { runs, tasks } from '@trigger.dev/sdk'
import type { generateTextTask } from './trigger/generate-text.js'

const app = new Hono()

app.get('/', (c) => {
  return c.text('Hello Hono!')
})

app.get('/marco', (c) => {
  return c.text('polo')
})

// Temporary public test route: triggers the generate-text task and returns its AI output.
// Remove this route and src/trigger/generate-text.ts once testing is done.
const TEST_RUN_TIMEOUT_MS = 60_000

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

app.get('/test/ai', async (c) => {
  const prompt = c.req.query('prompt') ?? 'Reply with one short sentence confirming the AI endpoint works.'

  try {
    const handle = await tasks.trigger<typeof generateTextTask>('generate-text', { prompt })
    const run = await withTimeout(
      runs.poll(handle, { pollIntervalMs: 1_000 }),
      TEST_RUN_TIMEOUT_MS,
      `Timed out after ${TEST_RUN_TIMEOUT_MS}ms waiting for run ${handle.id}`,
    )

    if (run.status !== 'COMPLETED') {
      return c.json({ error: 'Task run did not complete', runId: handle.id, status: run.status }, 502)
    }

    return c.json({ text: run.output?.text ?? '', runId: handle.id })
  } catch (error) {
    console.error(`Test AI route failed: ${error instanceof Error ? error.message : String(error)}`)
    return c.json({ error: 'Failed to generate AI response' }, 502)
  }
})

export default app
