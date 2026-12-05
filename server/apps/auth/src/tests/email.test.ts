import { describe, expect, it, vi } from 'vitest'

import { createEmailService } from '../email'

describe('createEmailService', () => {
  it('skips outbound mail to reserved internal bot addresses without requiring Resend config', async () => {
    const warn = vi.fn()
    const logger = {
      withFields: vi.fn(() => ({ warn, error: vi.fn() })),
    } as never
    const emailService = createEmailService({
      apiKey: '',
      fromEmail: 'noreply@example.com',
      fromName: 'AIRI',
    }, logger)

    await expect(emailService.sendPasswordReset({
      to: 'bot-123@bot.airi.internal',
      url: 'https://example.com/reset',
    })).resolves.toBeUndefined()

    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('still fails loudly for regular addresses when Resend is not configured', async () => {
    const emailService = createEmailService({
      apiKey: '',
      fromEmail: 'noreply@example.com',
    })

    await expect(emailService.sendVerification({
      to: 'user@example.com',
      url: 'https://example.com/verify',
    })).rejects.toMatchObject({
      statusCode: 503,
      errorCode: 'email/service_not_configured',
    })
  })
})
