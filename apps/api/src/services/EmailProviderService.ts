import {createCipheriv, createDecipheriv, hkdfSync, randomBytes} from 'node:crypto';

import type {EmailProviderSettings} from '@plunk/db';
import {EmailProviderType} from '@plunk/db';

import {JWT_SECRET, SES_CONFIGURED} from '../app/constants.js';
import {prisma} from '../database/prisma.js';
import {redis, wrapRedis} from '../database/redis.js';
import {HttpException} from '../exceptions/index.js';

import {ResendProvider} from './providers/ResendProvider.js';
import {sesProvider} from './providers/SesProvider.js';
import type {EmailProvider, SendEmailParams} from './providers/types.js';
import {ProviderNotConfiguredError} from './providers/types.js';

/**
 * Fork: chooses which service sends a project's email and stores that choice.
 *
 * A project without a settings row sends through AWS SES, exactly as upstream Plunk does, so
 * an upgraded instance behaves the same until an admin picks another provider in
 * Settings → Email providers.
 */

const SECRET_FORMAT_VERSION = 'v1';

/**
 * Key for the provider secrets, derived from JWT_SECRET so no new environment variable is
 * needed. Rotating JWT_SECRET makes stored provider keys unreadable; paste them again after.
 */
function secretKey(): Buffer {
  return Buffer.from(hkdfSync('sha256', JWT_SECRET, 'plunk-email-providers', 'provider-secrets', 32));
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [
    SECRET_FORMAT_VERSION,
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

export function decryptSecret(stored: string): string {
  const [version, iv, tag, ciphertext] = stored.split(':');
  if (version !== SECRET_FORMAT_VERSION || !iv || !tag || !ciphertext) {
    throw new Error('Unrecognised provider secret format');
  }
  const decipher = createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

/** Last four characters only, so the dashboard can show which key is set without revealing it. */
export function maskSecret(secret: string): string {
  return `••••${secret.slice(-4)}`;
}

const cacheKey = (projectId: string) => `provider:settings:${projectId}`;

/** What the dashboard sees: never a secret, only whether one is set and its last characters. */
export interface EmailProviderSettingsView {
  activeProvider: EmailProviderType;
  ses: {enabled: boolean; configured: boolean};
  resend: {
    enabled: boolean;
    apiKeySet: boolean;
    apiKeyHint: string | null;
    webhookSecretSet: boolean;
    webhookSecretHint: string | null;
    rateLimit: number;
  };
  webhookUrl: string;
}

export interface EmailProviderSettingsUpdate {
  activeProvider?: EmailProviderType;
  sesEnabled?: boolean;
  resendEnabled?: boolean;
  /** A new key replaces the stored one; null clears it; undefined leaves it alone. */
  resendApiKey?: string | null;
  resendWebhookSecret?: string | null;
  resendRateLimit?: number;
}

export class EmailProviderService {
  /** The stored row (secrets still encrypted), cached briefly since every send reads it. */
  public static async getSettings(projectId: string): Promise<EmailProviderSettings | null> {
    const row = await wrapRedis(cacheKey(projectId), async () => {
      return prisma.emailProviderSettings.findUnique({where: {projectId}});
    });
    return row ?? null;
  }

  public static async invalidate(projectId: string): Promise<void> {
    await redis.del(cacheKey(projectId));
  }

  /**
   * The provider a project sends through. Throws when the chosen provider is switched off or
   * missing its credentials, so a send fails with a message that says what to fix.
   */
  public static async forProject(projectId: string): Promise<EmailProvider> {
    const settings = await this.getSettings(projectId);
    return this.fromSettings(settings);
  }

  public static fromSettings(settings: EmailProviderSettings | null): EmailProvider {
    if (!settings || settings.activeProvider === EmailProviderType.SES) {
      if (settings && !settings.sesEnabled) {
        throw new ProviderNotConfiguredError(
          'AWS SES is switched off for this project. Choose a provider in Settings → Email providers.',
        );
      }
      return sesProvider;
    }

    if (settings.activeProvider === EmailProviderType.RESEND) {
      if (!settings.resendEnabled) {
        throw new ProviderNotConfiguredError(
          'Resend is switched off for this project. Turn it on in Settings → Email providers.',
        );
      }
      if (!settings.resendApiKey) {
        throw new ProviderNotConfiguredError(
          'No Resend API key is set for this project. Add one in Settings → Email providers.',
        );
      }
      return new ResendProvider({apiKey: decryptSecret(settings.resendApiKey), rateLimit: settings.resendRateLimit});
    }

    throw new ProviderNotConfiguredError(`Unknown email provider: ${String(settings.activeProvider)}`);
  }

  /** Send through whichever provider the project uses. */
  public static async sendEmail(projectId: string, params: SendEmailParams): Promise<{messageId: string}> {
    const provider = await this.forProject(projectId);
    return provider.sendRawEmail(params);
  }

  /** The Resend webhook signing secret, decrypted, or null when none is set. */
  public static async getResendWebhookSecret(projectId: string): Promise<string | null> {
    const settings = await this.getSettings(projectId);
    if (!settings?.resendEnabled || !settings.resendWebhookSecret) {
      return null;
    }
    return decryptSecret(settings.resendWebhookSecret);
  }

  public static toView(settings: EmailProviderSettings | null, webhookUrl: string): EmailProviderSettingsView {
    const apiKey = settings?.resendApiKey ? decryptSecret(settings.resendApiKey) : null;
    const webhookSecret = settings?.resendWebhookSecret ? decryptSecret(settings.resendWebhookSecret) : null;

    return {
      activeProvider: settings?.activeProvider ?? EmailProviderType.SES,
      ses: {enabled: settings?.sesEnabled ?? true, configured: SES_CONFIGURED},
      resend: {
        enabled: settings?.resendEnabled ?? false,
        apiKeySet: !!apiKey,
        apiKeyHint: apiKey ? maskSecret(apiKey) : null,
        webhookSecretSet: !!webhookSecret,
        webhookSecretHint: webhookSecret ? maskSecret(webhookSecret) : null,
        rateLimit: settings?.resendRateLimit ?? 2,
      },
      webhookUrl,
    };
  }

  /**
   * Apply an update from the dashboard. Validates the combination (the active provider must
   * be switched on and usable) before writing, so a project can never be left pointing at a
   * provider that cannot send.
   */
  public static async update(projectId: string, update: EmailProviderSettingsUpdate): Promise<EmailProviderSettings> {
    const current = await prisma.emailProviderSettings.findUnique({where: {projectId}});

    const next = {
      activeProvider: update.activeProvider ?? current?.activeProvider ?? EmailProviderType.SES,
      sesEnabled: update.sesEnabled ?? current?.sesEnabled ?? true,
      resendEnabled: update.resendEnabled ?? current?.resendEnabled ?? false,
      resendApiKey:
        update.resendApiKey === undefined
          ? (current?.resendApiKey ?? null)
          : update.resendApiKey === null
            ? null
            : encryptSecret(update.resendApiKey.trim()),
      resendWebhookSecret:
        update.resendWebhookSecret === undefined
          ? (current?.resendWebhookSecret ?? null)
          : update.resendWebhookSecret === null
            ? null
            : encryptSecret(update.resendWebhookSecret.trim()),
      resendRateLimit: update.resendRateLimit ?? current?.resendRateLimit ?? 2,
    };

    if (next.activeProvider === EmailProviderType.SES && !next.sesEnabled) {
      throw new HttpException(
        400,
        'AWS SES is the active provider, so it cannot be switched off. Pick another active provider first.',
      );
    }
    if (next.activeProvider === EmailProviderType.RESEND) {
      if (!next.resendEnabled) {
        throw new HttpException(400, 'Turn Resend on before making it the active provider.');
      }
      if (!next.resendApiKey) {
        throw new HttpException(400, 'Add a Resend API key before making Resend the active provider.');
      }
    }
    if (next.resendRateLimit < 1 || next.resendRateLimit > 100) {
      throw new HttpException(400, 'Resend requests per second must be between 1 and 100.');
    }

    const saved = await prisma.emailProviderSettings.upsert({
      where: {projectId},
      create: {projectId, ...next},
      update: next,
    });

    await this.invalidate(projectId);
    return saved;
  }

  /** Throws a 400 with Resend's own message when the key does not work. */
  public static async checkResendKey(apiKey: string): Promise<void> {
    try {
      await new ResendProvider({apiKey, rateLimit: 2}).checkApiKey();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw new HttpException(
        400,
        `Resend did not accept this API key (${message}). Use a key with Full access: Plunk reads your domains to verify them.`,
      );
    }
  }

  /**
   * Projects grouped by the provider they send through, for jobs that walk every domain
   * (domain verification). Projects with no row are SES.
   */
  public static async providerFor(projectIds: string[]): Promise<Map<string, EmailProviderSettings | null>> {
    const rows = await prisma.emailProviderSettings.findMany({where: {projectId: {in: projectIds}}});
    const byProject = new Map<string, EmailProviderSettings | null>(projectIds.map(id => [id, null]));
    for (const row of rows) {
      byProject.set(row.projectId, row);
    }
    return byProject;
  }
}

export {ProviderNotConfiguredError};
