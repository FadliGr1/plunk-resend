import {afterEach, describe, expect, it, vi} from 'vitest';

/**
 * Fork: an instance that sends only through Resend has no AWS credentials. Upstream refused
 * to start without AWS_SES_*; the API must now load, report SES as not configured, and fail
 * an SES send with a message that says what to do.
 */
describe('startup without AWS SES credentials', () => {
  const saved = {
    AWS_SES_REGION: process.env.AWS_SES_REGION,
    AWS_SES_ACCESS_KEY_ID: process.env.AWS_SES_ACCESS_KEY_ID,
    AWS_SES_SECRET_ACCESS_KEY: process.env.AWS_SES_SECRET_ACCESS_KEY,
  };

  afterEach(() => {
    Object.assign(process.env, saved);
    vi.resetModules();
  });

  it('loads the constants and the SES module, and the SES provider explains itself', async () => {
    // Empty, not deleted: dotenv would otherwise refill them from .env on re-import
    process.env.AWS_SES_REGION = '';
    process.env.AWS_SES_ACCESS_KEY_ID = '';
    process.env.AWS_SES_SECRET_ACCESS_KEY = '';
    vi.resetModules();

    const constants = await import('../../app/constants.js');
    expect(constants.SES_CONFIGURED).toBe(false);

    await expect(import('../SESService.js')).resolves.toBeDefined();

    const {sesProvider} = await import('../providers/SesProvider.js');
    await expect(
      sesProvider.sendRawEmail({
        from: {name: 'A', email: 'a@example.com'},
        to: ['b@example.com'],
        content: {subject: 's', html: '<p>x</p>'},
      }),
    ).rejects.toThrow(/AWS SES is not configured/);
  });
});
