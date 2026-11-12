import { afterAll, describe, expect, it } from 'vitest'
import { newPglite } from '../directory/helpers'

describe('PGlite timestamp parsing', () => {
  const originalTZ = process.env.TZ

  afterAll(() => {
    if (originalTZ === undefined) {
      delete process.env.TZ
    } else {
      process.env.TZ = originalTZ
    }
  })

  it('interprets PostgreSQL timestamps as UTC under Asia/Kolkata', async () => {
    process.env.TZ = 'Asia/Kolkata'

    const db = newPglite()

    try {
      const result = await db.query<{ value: Date }>(
        `SELECT TIMESTAMP '2026-01-16 00:01:00' AS value`
      )

      expect(result.rows[0].value.toISOString())
        .toBe('2026-01-16T00:01:00.000Z')
    } finally {
      await db.close()
    }
  })
})
