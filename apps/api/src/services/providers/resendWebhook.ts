import {createHmac, timingSafeEqual} from 'node:crypto';

import {SES_PROJECT_TAG} from '../SESService.js';

import {RESEND_PROJECT_TAG} from './ResendProvider.js';

/**
 * Fork: Resend webhook support.
 *
 * Resend signs its webhooks with Svix, and publishes the same outcomes SES does (Resend sends
 * through SES itself) under different names. Rather than a second copy of the event logic,
 * each Resend event is translated into the SES notification shape and handed to the handler
 * the SNS webhook uses, so both providers update emails, contacts, campaigns, the activity
 * feed and the bounce/complaint limits in exactly the same way.
 */

/** How far a webhook's timestamp may be from now, as Svix's own libraries allow. */
const TOLERANCE_SECONDS = 5 * 60;

export interface SvixHeaders {
  id?: string;
  timestamp?: string;
  signature?: string;
}

/**
 * Verify a Svix signature: HMAC-SHA256 over `${id}.${timestamp}.${body}` with the base64 secret
 * after its `whsec_` prefix. The header may carry several space-separated `v1,<sig>` entries
 * (during secret rotation); any one matching is enough.
 */
export function verifySvixSignature(
  payload: Buffer | string,
  headers: SvixHeaders,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const {id, timestamp, signature} = headers;
  if (!id || !timestamp || !signature || !secret) {
    return false;
  }

  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt) || Math.abs(nowSeconds - sentAt) > TOLERANCE_SECONDS) {
    return false;
  }

  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret, 'base64');
  if (key.length === 0) {
    return false;
  }

  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(payload).digest();

  return signature.split(' ').some(entry => {
    const [version, value] = entry.split(',');
    if (version !== 'v1' || !value) {
      return false;
    }
    const given = Buffer.from(value, 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

export interface ResendWebhookEvent {
  type?: string;
  created_at?: string;
  data?: {
    email_id?: string;
    to?: string[] | string;
    tags?: Record<string, string> | {name?: string; value?: string}[];
    bounce?: {type?: string; subType?: string; message?: string};
    click?: {link?: string};
    failed?: {reason?: string};
    suppressed?: {type?: string; message?: string};
  };
}

export type MappedResendEvent =
  /** An event the SES handler understands, in its shape */
  | {kind: 'ses'; messageId: string; projectTag: string | null; body: Record<string, unknown>}
  /** Resend could not send the message at all */
  | {kind: 'failed'; messageId: string; projectTag: string | null; reason: string}
  /** Nothing to record (sent, scheduled, delivery_delayed, received, unknown types) */
  | {kind: 'ignore'; reason: string};

/** Resend sends tags as an object in webhooks; accept the array form the send API uses too. */
export function resendProjectTag(tags: unknown): string | null {
  if (!tags) {
    return null;
  }
  if (Array.isArray(tags)) {
    const match = (tags as {name?: unknown; value?: unknown}[]).find(t => t?.name === RESEND_PROJECT_TAG);
    return typeof match?.value === 'string' ? match.value : null;
  }
  const value = (tags as Record<string, unknown>)[RESEND_PROJECT_TAG];
  return typeof value === 'string' ? value : null;
}

export function mapResendEvent(event: ResendWebhookEvent): MappedResendEvent {
  const data = event.data;
  const messageId = data?.email_id;

  if (!event.type || !messageId) {
    return {kind: 'ignore', reason: 'not an email event'};
  }

  const projectTag = resendProjectTag(data?.tags);
  const destination = Array.isArray(data?.to) ? data.to : data?.to ? [data.to] : [];

  const mail = {
    messageId,
    timestamp: event.created_at ?? new Date().toISOString(),
    destination,
    ...(projectTag && {tags: {[SES_PROJECT_TAG]: [projectTag]}}),
  };

  const ses = (eventType: string, extra: Record<string, unknown> = {}): MappedResendEvent => ({
    kind: 'ses',
    messageId,
    projectTag,
    body: {eventType, mail, ...extra},
  });

  switch (event.type) {
    case 'email.delivered':
      return ses('Delivery');

    case 'email.opened':
      // Resend does not flag machine opens the way SES's isBotEvent does, so every open counts
      return ses('Open', {open: {}});

    case 'email.clicked':
      return ses('Click', {click: {link: data?.click?.link}});

    case 'email.bounced':
      return ses('Bounce', {
        bounce: {
          // Resend passes SES's classification through: Permanent, Transient or Undetermined.
          // Anything else lands in the handler's "unknown" branch: suppressed, not counted.
          bounceType: data?.bounce?.type,
          bounceSubType: data?.bounce?.subType,
          bouncedRecipients: [{emailAddress: destination[0], diagnosticCode: data?.bounce?.message}],
        },
      });

    case 'email.complained':
      return ses('Complaint', {complaint: {}});

    case 'email.suppressed':
      // Resend refused the send because the address is on its suppression list: the same case
      // as SES's account-level suppression, which unsubscribes the contact without counting a
      // fresh bounce against the project.
      return ses('Bounce', {
        bounce: {
          bounceType: 'Permanent',
          bounceSubType: 'OnAccountSuppressionList',
          bouncedRecipients: [{emailAddress: destination[0], diagnosticCode: data?.suppressed?.message}],
        },
      });

    case 'email.failed':
      return {
        kind: 'failed',
        messageId,
        projectTag,
        reason: data?.failed?.reason ?? 'Resend could not send this email',
      };

    default:
      return {kind: 'ignore', reason: `event ${event.type} is not recorded`};
  }
}
