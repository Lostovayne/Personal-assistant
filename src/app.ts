import { Hono } from 'hono'
import { createOpenAI } from '@ai-sdk/openai'
import { generateText } from 'ai'
import { runs, tasks } from '@trigger.dev/sdk'
import type { generateTextTask } from './trigger/generate-text.js'

type TelegramUpdate = {
  message?: {
    chat?: {
      id?: number
    }
    text?: string
  }
}

const app = new Hono()

const openai = createOpenAI({
  baseURL: process.env.KODECLOUD_BASE_URL ?? 'https://api.ai.kodekloud.com/v1',
  apiKey: process.env.KODEKLOUD_API_KEY,
})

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

app.post('/telegram/webhook', async (c) => {
  const token = process.env.TELEGRAM_BOT_TOKEN
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET

  if (!token || !secret) {
    console.error('TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET must be set')
    return c.text('Telegram is not configured', 500)
  }

  if (c.req.header('X-Telegram-Bot-Api-Secret-Token') !== secret) {
    return c.text('Unauthorized', 401)
  }

  let update: TelegramUpdate | null
  try {
    update = await c.req.json<TelegramUpdate | null>()
  } catch {
    return c.text('Bad Request', 400)
  }

  const text = update?.message?.text
  const chatId = update?.message?.chat?.id

  if (typeof text !== 'string' || text.length === 0 || typeof chatId !== 'number') {
    return c.text('OK')
  }

  let aiText: string
  try {
    const result = await generateText({
      model: openai(process.env.KODECLOUD_MODEL ?? 'tencent/hy4-flash'),
      prompt: text,
    })
    aiText = result.text
  } catch (error) {
    console.error(`AI generation failed: ${error instanceof Error ? error.message : String(error)}`)
    return c.text('Failed to generate AI response', 502)
  }

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: aiText,
      }),
    })

    if (!response.ok) {
      console.error(`sendMessage failed with status ${response.status}`)
      return c.text('Failed to send AI response', 502)
    }
  } catch (error) {
    console.error(`sendMessage request failed: ${error instanceof Error ? error.message : String(error)}`)
    return c.text('Failed to send AI response', 502)
  }

  return c.text('OK')
})

export default app
