import {createHmac} from 'node:crypto';

import type {Request, Response} from 'express';
import {beforeEach, describe, expect, it} from 'vitest';

import {EmailStatus} from '@plunk/db';

import {EmailProviderService} from '../../services/EmailProviderService';
import {mapResendEvent, verifySvixSignature} from '../../services/providers/resendWebhook';
import {Webhooks} from '../Webhooks';
import {factories, getPrismaClient} from '../../../../../test/helpers';

/**
 * Fork: the Resend webhook. Resend events are translated into SES notifications and run
 * through the same handler as /webhooks/sns, so these check the translation, the Svix
 * signature, and that one project's endpoint never touches another project's emails.
 */
describe('Webhooks - Resend events', () => {
  const prisma = getPrismaClient();
  const SECRET = `whsec_${Buffer.from('resend-test-signing-key').toString('base64')}`;

  let projectId: string;
  let contactId: string;

  beforeEach(async () => {
    const {project} = await factories.createUserWithProject();
    projectId = project.id;
    contactId = (await factories.createContact({projectId, subscribed: true})).id;

    await EmailProviderService.update(projectId, {
      resendEnabled: true,
      resendApiKey: 're_test_key_abcd',
      resendWebhookSecret: SECRET,
      activeProvider: 'RESEND',
    });
  });

  function sign(payload: string, secret = SECRET, id = 'msg_1', timestamp = String(Math.floor(Date.now() / 1000))) {
    const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
    const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${payload}`).digest('base64');
    return {'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}`};
  }

  /** Post an event the way Resend does: raw JSON bytes plus Svix headers. */
  async function post(event: unknown, opts: {project?: string; headers?: Record<string, string>} = {}) {
    const payload = JSON.stringify(event);
    const headers = opts.headers ?? sign(payload);

    const captured = {status: 200, body: undefined as unknown};
    let markSent: () => void;
    const sent = new Promise<void>(resolve => {
      markSent = resolve;
    });
    const res = {
      status(code: number) {
        captured.status = code;
        return this;
      },
      json(body: unknown) {
        captured.body = body;
        markSent();
        return this;
      },
    } as unknown as Response;
    const req = {
      params: {projectId: opts.project ?? projectId},
      body: Buffer.from(payload),
      get: (name: string) => headers[name.toLowerCase()],
      headers,
    } as unknown as Request;

    await new Webhooks().receiveResendWebhook(req, res);
    await sent;
    return captured;
  }

  const event = (type: string, emailId: string, data: Record<string, unknown> = {}) => ({
    type,
    created_at: new Date().toISOString(),
    data: {
      email_id: emailId,
      from: 'news@example.com',
      to: ['reader@example.org'],
      subject: 'Product news',
      tags: {'plunk-project': projectId},
      ...data,
    },
  });

  async function sentEmail(messageId: string, project = projectId, contact = contactId) {
    return prisma.email.create({
      data: {
        projectId: project,
        contactId: contact,
        subject: 'Product news',
        body: '<p>news</p>',
        from: 'news@example.com',
        sourceType: 'CAMPAIGN',
        status: EmailStatus.SENT,
        sentAt: new Date(),
        messageId,
      },
    });
  }

  describe('signature', () => {
    it('rejects a request signed with another secret', async () => {
      const email = await sentEmail('re-sig-1');
      const body = event('email.delivered', 're-sig-1');
      const other = `whsec_${Buffer.from('someone-else').toString('base64')}`;

      const captured = await post(body, {headers: sign(JSON.stringify(body), other)});

      expect(captured.status).toBe(401);
      expect((await prisma.email.findUnique({where: {id: email.id}}))?.status).toBe(EmailStatus.SENT);
    });

    it('rejects a replay older than five minutes', () => {
      const payload = '{"type":"email.delivered"}';
      const old = String(Math.floor(Date.now() / 1000) - 600);
      const headers = sign(payload, SECRET, 'msg_old', old);
      expect(
        verifySvixSignature(
          payload,
          {id: headers['svix-id'], timestamp: headers['svix-timestamp'], signature: headers['svix-signature']},
          SECRET,
        ),
      ).toBe(false);
    });

    it('accepts any matching signature when Resend sends several (secret rotation)', () => {
      const payload = '{"type":"email.delivered"}';
      const headers = sign(payload);
      expect(
        verifySvixSignature(
          payload,
          {
            id: headers['svix-id'],
            timestamp: headers['svix-timestamp'],
            signature: `v1,AAAA ${headers['svix-signature']}`,
          },
          SECRET,
        ),
      ).toBe(true);
    });

    it('answers 404 for a project without a Resend signing secret', async () => {
      const {project} = await factories.createUserWithProject();
      const captured = await post(event('email.delivered', 're-none'), {project: project.id});
      expect(captured.status).toBe(404);
    });
  });

  describe('events onto email records', () => {
    it('records a delivery', async () => {
      const email = await sentEmail('re-delivered-1');

      const captured = await post(event('email.delivered', 're-delivered-1'));

      expect(captured.status).toBe(200);
      const updated = await prisma.email.findUnique({where: {id: email.id}});
      expect(updated?.status).toBe(EmailStatus.DELIVERED);
      expect(updated?.deliveredAt).not.toBeNull();
      expect(await prisma.event.count({where: {emailId: email.id, name: 'email.delivery'}})).toBe(1);
    });

    it('records opens', async () => {
      const email = await sentEmail('re-opened-1');

      await post(event('email.opened', 're-opened-1'));
      await post(event('email.opened', 're-opened-1'));

      const updated = await prisma.email.findUnique({where: {id: email.id}});
      expect(updated?.status).toBe(EmailStatus.OPENED);
      expect(updated?.openedAt).not.toBeNull();
      expect(updated?.opens).toBe(2);
    });

    it('records a click with its link', async () => {
      const email = await sentEmail('re-clicked-1');

      await post(event('email.clicked', 're-clicked-1', {click: {link: 'https://example.com/pricing'}}));

      const updated = await prisma.email.findUnique({where: {id: email.id}});
      expect(updated?.status).toBe(EmailStatus.CLICKED);
      expect(updated?.clicks).toBe(1);
      const tracked = await prisma.event.findFirst({where: {emailId: email.id, name: 'email.click'}});
      expect((tracked?.data as {link?: string} | null)?.link).toBe('https://example.com/pricing');
    });

    it('bounces a permanent bounce and unsubscribes the contact', async () => {
      const email = await sentEmail('re-bounced-1');

      await post(
        event('email.bounced', 're-bounced-1', {
          bounce: {type: 'Permanent', subType: 'General', message: '550 5.1.1 user unknown'},
        }),
      );

      const updated = await prisma.email.findUnique({where: {id: email.id}});
      expect(updated?.status).toBe(EmailStatus.BOUNCED);
      expect(updated?.bouncedAt).not.toBeNull();
      expect((await prisma.contact.findUnique({where: {id: contactId}}))?.subscribed).toBe(false);
      const tracked = await prisma.event.findFirst({where: {emailId: email.id, name: 'email.bounce'}});
      expect((tracked?.data as {diagnosticCode?: string} | null)?.diagnosticCode).toBe('550 5.1.1 user unknown');
    });

    it('keeps a transient bounce out of the status and the subscription', async () => {
      const email = await sentEmail('re-bounced-2');

      await post(event('email.bounced', 're-bounced-2', {bounce: {type: 'Transient', subType: 'MailboxFull'}}));

      expect((await prisma.email.findUnique({where: {id: email.id}}))?.status).toBe(EmailStatus.SENT);
      expect((await prisma.contact.findUnique({where: {id: contactId}}))?.subscribed).toBe(true);
    });

    it('records a complaint and unsubscribes the contact', async () => {
      const email = await sentEmail('re-complained-1');

      await post(event('email.complained', 're-complained-1'));

      const updated = await prisma.email.findUnique({where: {id: email.id}});
      expect(updated?.status).toBe(EmailStatus.COMPLAINED);
      expect(updated?.complainedAt).not.toBeNull();
      expect((await prisma.contact.findUnique({where: {id: contactId}}))?.subscribed).toBe(false);
    });

    it('treats a Resend suppression like an SES account suppression: unsubscribed, not counted', async () => {
      const email = await sentEmail('re-suppressed-1');

      await post(event('email.suppressed', 're-suppressed-1', {suppressed: {type: 'OnSuppressionList'}}));

      const updated = await prisma.email.findUnique({where: {id: email.id}});
      expect(updated?.status).toBe(EmailStatus.SENT);
      expect(updated?.bouncedAt).toBeNull();
      expect((await prisma.contact.findUnique({where: {id: contactId}}))?.subscribed).toBe(false);
    });

    it('marks an email Resend could not send as failed', async () => {
      const email = await sentEmail('re-failed-1');

      await post(event('email.failed', 're-failed-1', {failed: {reason: 'reached_daily_quota'}}));

      const updated = await prisma.email.findUnique({where: {id: email.id}});
      expect(updated?.status).toBe(EmailStatus.FAILED);
      expect(updated?.error).toContain('reached_daily_quota');
    });
  });

  describe('shared Resend teams', () => {
    it("ignores an event for another project's email, even with a valid signature", async () => {
      const other = await factories.createUserWithProject();
      const otherContact = await factories.createContact({projectId: other.project.id, subscribed: true});
      const email = await sentEmail('re-other-1', other.project.id, otherContact.id);

      const captured = await post(event('email.delivered', 're-other-1'));

      expect(captured.status).toBe(200);
      expect((await prisma.email.findUnique({where: {id: email.id}}))?.status).toBe(EmailStatus.SENT);
    });

    it("acknowledges another application's mail on the same Resend team without retries", async () => {
      const captured = await post(event('email.delivered', 're-unknown-1', {tags: {}}));
      expect(captured.status).toBe(200);
      expect((captured.body as {ignored?: string}).ignored).toBeDefined();
    });

    it('ignores events Plunk does not record', async () => {
      await sentEmail('re-sent-1');
      const captured = await post(event('email.sent', 're-sent-1'));
      expect(captured.status).toBe(200);
      expect((captured.body as {ignored?: string}).ignored).toBeDefined();
    });
  });

  describe('mapResendEvent', () => {
    it('translates each event into the SES shape the SNS handler reads', () => {
      const mapped = mapResendEvent({
        type: 'email.bounced',
        created_at: '2026-12-04T00:00:00.000Z',
        data: {
          email_id: 'abc',
          to: ['x@example.org'],
          tags: [{name: 'plunk-project', value: 'p1'}],
          bounce: {type: 'Permanent', subType: 'Suppressed', message: 'gone'},
        },
      });

      expect(mapped).toEqual({
        kind: 'ses',
        messageId: 'abc',
        projectTag: 'p1',
        body: {
          eventType: 'Bounce',
          mail: {
            messageId: 'abc',
            timestamp: '2026-12-04T00:00:00.000Z',
            destination: ['x@example.org'],
            tags: {'plunk-project': ['p1']},
          },
          bounce: {
            bounceType: 'Permanent',
            bounceSubType: 'Suppressed',
            bouncedRecipients: [{emailAddress: 'x@example.org', diagnosticCode: 'gone'}],
          },
        },
      });
    });

    it('names the SES event types', () => {
      const type = (t: string) => {
        const mapped = mapResendEvent({type: t, data: {email_id: 'a'}});
        return mapped.kind === 'ses' ? mapped.body.eventType : mapped.kind;
      };
      expect(type('email.delivered')).toBe('Delivery');
      expect(type('email.opened')).toBe('Open');
      expect(type('email.clicked')).toBe('Click');
      expect(type('email.bounced')).toBe('Bounce');
      expect(type('email.complained')).toBe('Complaint');
      expect(type('email.suppressed')).toBe('Bounce');
      expect(type('email.failed')).toBe('failed');
      expect(type('email.delivery_delayed')).toBe('ignore');
    });
  });
});
