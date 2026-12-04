import {createHash} from 'node:crypto';

import signale from 'signale';

import {redis} from '../../database/redis.js';
import {htmlToPlainText} from '../../utils/mime.js';

import type {DnsRecord, DomainVerification, EmailProvider, SendEmailParams} from './types.js';

export const RESEND_API_URL = 'https://api.resend.com';

/** Tag carrying the sending project; read back by the Resend webhook (same role as SES_PROJECT_TAG). */
export const RESEND_PROJECT_TAG = 'plunk-project';

export interface ResendConfig {
  apiKey: string;
  /** Requests per second for this Resend team, across every Plunk process */
  rateLimit: number;
}

interface ResendDomainSummary {
  id: string;
  name: string;
  status: string;
}

interface ResendDomainDetail extends ResendDomainSummary {
  records?: {
    record?: string;
    name?: string;
    type?: string;
    value?: string;
    priority?: number;
    ttl?: string;
    status?: string;
  }[];
}

export class ResendApiError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ResendApiError';
  }
}

/**
 * Resend's domain status, in the SES vocabulary DomainService and the dashboard understand.
 * `partially_verified` is not enough to send from, so it stays Pending.
 */
export function mapResendDomainStatus(status: string | undefined): string {
  switch (status) {
    case 'verified':
      return 'Success';
    case 'failed':
      return 'Failed';
    case 'temporary_failure':
      return 'TemporaryFailure';
    case 'not_started':
      return 'NotStarted';
    default:
      return 'Pending';
  }
}

/**
 * Whether a domain can send, from its detail. Resend reports the whole domain as not verified
 * while any record is pending, including the optional click-tracking CNAME, yet mail goes
 * out once the sending records (DKIM and the SPF/bounce records) are verified. So the
 * domain counts as verified when every record except tracking is.
 */
export function resendSendingStatus(detail: {status?: string; records?: {record?: string; status?: string}[]}): string {
  if (detail.status === 'verified') {
    return 'Success';
  }
  const sending = (detail.records ?? []).filter(r => (r.record ?? '').toLowerCase() !== 'tracking');
  if (sending.length > 0 && sending.every(r => r.status === 'verified')) {
    return 'Success';
  }
  return mapResendDomainStatus(detail.status);
}

/** `"Name" <email>`, quoting the display name so commas and the like cannot split the address list. */
export function formatResendAddress(name: string | undefined, email: string): string {
  const trimmed = name?.trim();
  if (!trimmed) {
    return email;
  }
  return `"${trimmed.replace(/[\r\n]/g, ' ').replace(/(["\\])/g, '\\$1')}" <${email}>`;
}

/**
 * The JSON body for POST /emails. Exported for tests.
 *
 * Resend's API takes the message as fields rather than raw MIME, so this carries over the
 * pieces SESService puts into its MIME message: the plain-text alternative (derived from the
 * HTML exactly as SESService does), Reply-To, and every header from buildEmailHeaders --
 * List-Unsubscribe and List-Unsubscribe-Post included, which Resend passes through untouched.
 *
 * `tracking` has no per-message equivalent: Resend's open and click tracking is a setting on
 * the domain, in the Resend dashboard.
 */
export function buildResendEmailBody(params: SendEmailParams): Record<string, unknown> {
  for (const attachment of params.attachments ?? []) {
    if ([attachment.filename, attachment.contentType, attachment.contentId ?? ''].some(v => /[\r\n]/.test(v))) {
      throw new Error('Attachment header fields cannot contain line breaks');
    }
  }

  const to = params.to.map(recipient =>
    typeof recipient === 'string' ? recipient : formatResendAddress(recipient.name, recipient.email),
  );

  const text = params.content.text ?? htmlToPlainText(params.content.html);

  const body: Record<string, unknown> = {
    from: formatResendAddress(params.from.name, params.from.email),
    to,
    subject: params.content.subject,
    html: params.content.html,
    reply_to: params.reply || params.from.email,
  };

  if (text.trim().length > 0) {
    body.text = text;
  }

  const headers = Object.fromEntries(Object.entries(params.headers ?? {}).filter(([, value]) => value !== ''));
  if (Object.keys(headers).length > 0) {
    body.headers = headers;
  }

  if (params.attachments && params.attachments.length > 0) {
    body.attachments = params.attachments.map(attachment => ({
      filename: attachment.filename,
      content: attachment.content,
      content_type: attachment.contentType,
      ...(attachment.disposition === 'inline' && {content_id: attachment.contentId || attachment.filename}),
    }));
  }

  if (params.projectId) {
    body.tags = [{name: RESEND_PROJECT_TAG, value: params.projectId}];
  }

  return body;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class ResendProvider implements EmailProvider {
  public readonly id = 'RESEND' as const;

  private readonly teamKey: string;

  public constructor(private readonly config: ResendConfig) {
    // The limit belongs to the Resend team, so processes sharing a key share one counter.
    this.teamKey = createHash('sha256').update(config.apiKey).digest('hex').slice(0, 16);
  }

  /**
   * Wait for a slot in this second's budget. Resend rejects requests over the team's rate
   * limit with 429, and a failed send is marked FAILED for good by the email worker, so the
   * limit is kept here rather than left to retries.
   */
  private async throttle(): Promise<void> {
    const limit = Math.max(1, this.config.rateLimit);

    for (let attempt = 0; attempt < 120; attempt++) {
      const second = Math.floor(Date.now() / 1000);
      const key = `provider:resend:rate:${this.teamKey}:${second}`;
      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, 5);
      }
      if (count <= limit) {
        return;
      }
      await sleep(1000 - (Date.now() % 1000) + Math.floor(Math.random() * 50));
    }

    throw new Error('Timed out waiting for the Resend rate limit');
  }

  private async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    let serverErrors = 0;

    for (let attempt = 0; attempt < 6; attempt++) {
      await this.throttle();

      const response = await fetch(`${RESEND_API_URL}${path}`, {
        method,
        headers: {
          'Authorization': `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
          'User-Agent': 'plunk-resend-provider',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });

      if (response.status === 429) {
        // Someone else on the same Resend team (another app) used the budget. Back off and retry.
        const retryAfter = Number(response.headers.get('retry-after'));
        await sleep((Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 1) * 1000);
        continue;
      }

      if (response.status >= 500 && serverErrors < 2) {
        serverErrors++;
        await sleep(1000 * serverErrors);
        continue;
      }

      const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;

      if (!response.ok) {
        const message = typeof json.message === 'string' ? json.message : response.statusText;
        throw new ResendApiError(response.status, `Resend: ${message}`);
      }

      return json as T;
    }

    throw new ResendApiError(429, 'Resend: rate limit exceeded after several retries');
  }

  public async sendRawEmail(params: SendEmailParams): Promise<{messageId: string}> {
    const result = await this.request<{id?: string}>('POST', '/emails', buildResendEmailBody(params));

    if (!result.id) {
      throw new Error('Could not send email');
    }

    return {messageId: result.id};
  }

  /** Every domain on the Resend team (a team has a handful, so one page is enough). */
  public async listDomains(): Promise<ResendDomainSummary[]> {
    const result = await this.request<{data?: ResendDomainSummary[]}>('GET', '/domains?limit=100');
    return result.data ?? [];
  }

  private async findDomain(domain: string): Promise<ResendDomainSummary | undefined> {
    const name = domain.toLowerCase();
    return (await this.listDomains()).find(d => d.name.toLowerCase() === name);
  }

  /**
   * Adds the domain to Resend when it is not there yet, or asks Resend to check its DNS again
   * when it is not verified. A domain already verified in Resend is left alone.
   */
  public async verifyDomain(domain: string): Promise<string[]> {
    const existing = await this.findDomain(domain);

    if (!existing) {
      await this.request('POST', '/domains', {name: domain});
      signale.info(`[RESEND] Added domain ${domain} to Resend`);
    } else if (existing.status !== 'verified') {
      await this.request('POST', `/domains/${existing.id}/verify`);
    }

    // Resend hands out complete DNS records, not SES DKIM tokens; they are read back through
    // getDomainVerificationAttributes.
    return [];
  }

  public async getIdentities(domains: string[]): Promise<{domain: string; status: string}[]> {
    const all = await this.listDomains();
    const result: {domain: string; status: string}[] = [];
    for (const domain of domains) {
      const match = all.find(d => d.name.toLowerCase() === domain.toLowerCase());
      if (!match) {
        result.push({domain, status: 'NotStarted'});
      } else if (match.status === 'verified') {
        result.push({domain, status: 'Success'});
      } else {
        // The list only has the overall status; the records decide (see resendSendingStatus)
        const detail = await this.request<ResendDomainDetail>('GET', `/domains/${match.id}`);
        result.push({domain, status: resendSendingStatus(detail)});
      }
    }
    return result;
  }

  public async getDomainVerificationAttributes(domain: string): Promise<DomainVerification> {
    const existing = await this.findDomain(domain);
    if (!existing) {
      return {domain, tokens: [], status: 'NotStarted', records: []};
    }

    const detail = await this.request<ResendDomainDetail>('GET', `/domains/${existing.id}`);
    const records: DnsRecord[] = (detail.records ?? []).map(r => ({
      record: r.record ?? '',
      name: r.name ?? '',
      type: r.type ?? '',
      value: r.value ?? '',
      ...(r.priority !== undefined && {priority: r.priority}),
      ...(r.ttl !== undefined && {ttl: r.ttl}),
      ...(r.status !== undefined && {status: r.status}),
    }));

    return {domain, tokens: [], status: resendSendingStatus(detail), records};
  }

  public async disableFeedbackForwarding(): Promise<void> {
    // SES-only concept; Resend never forwards feedback to the sender.
  }

  /**
   * Deliberately a no-op. A Resend team is often shared with other applications (the same
   * domain can sign in users of another app), so removing a domain from a Plunk project must
   * never delete it from Resend. Remove it in the Resend dashboard if that is what you want.
   */
  public async deleteIdentity(domain: string): Promise<void> {
    signale.info(`[RESEND] Leaving ${domain} in Resend; remove it from the Resend dashboard if no longer needed`);
  }

  /** Cheap call that proves the key works (used when saving settings). */
  public async checkApiKey(): Promise<void> {
    await this.listDomains();
  }
}
