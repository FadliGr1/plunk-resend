import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {factories, getPrismaClient} from '../../../../../test/helpers';
import {HttpException} from '../../exceptions/index.js';
import {DomainService} from '../DomainService.js';
import {EmailProviderService, decryptSecret} from '../EmailProviderService.js';
import {ProviderNotConfiguredError} from '../providers/types.js';
import type {SendEmailParams} from '../providers/types.js';
import {buildResendEmailBody, mapResendDomainStatus, resendSendingStatus} from '../providers/ResendProvider.js';
import * as SESService from '../SESService.js';

/**
 * Fork: the provider switch. A project without settings must behave exactly as upstream
 * (AWS SES); a project switched to Resend must send, and verify domains, through Resend only.
 */
describe('EmailProviderService', () => {
  const prisma = getPrismaClient();
  const RESEND_KEY = 're_test_key_1234567890';

  const params: SendEmailParams = {
    from: {name: 'OTDR Wizard', email: 'news@example.com'},
    to: [{name: 'Reader', email: 'reader@example.org'}],
    content: {subject: 'Product news', html: '<p>Hello <a href="https://example.com">there</a></p>'},
    headers: {
      'List-Unsubscribe': '<https://plunk.test/unsubscribe/abc>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
    projectId: 'project-tag',
  };

  let fetchMock: ReturnType<typeof vi.fn>;

  /** Queue Resend API responses in call order */
  function resendResponds(...bodies: {status?: number; body: unknown; headers?: Record<string, string>}[]) {
    for (const {status = 200, body, headers = {}} of bodies) {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json', ...headers}}),
      );
    }
  }

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(SESService, 'sendRawEmail').mockResolvedValue({messageId: 'ses-message-1'});
    vi.spyOn(SESService, 'verifyDomain').mockResolvedValue(['token1', 'token2', 'token3']);
    vi.spyOn(SESService, 'getDomainVerificationAttributes').mockResolvedValue({
      domain: 'example.com',
      status: 'Pending',
      tokens: ['token1', 'token2', 'token3'],
    });
    vi.spyOn(SESService, 'disableFeedbackForwarding').mockResolvedValue(undefined);
    vi.spyOn(SESService, 'deleteIdentity').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function resendProject() {
    const {project} = await factories.createUserWithProject();
    // Saving the key checks it against Resend at the controller; the service stores it as given
    await EmailProviderService.update(project.id, {
      resendEnabled: true,
      resendApiKey: RESEND_KEY,
      activeProvider: 'RESEND',
    });
    return project;
  }

  describe('provider switch', () => {
    it('sends through AWS SES when the project has no provider settings (upstream behaviour)', async () => {
      const {project} = await factories.createUserWithProject();

      const provider = await EmailProviderService.forProject(project.id);
      expect(provider.id).toBe('SES');

      const result = await EmailProviderService.sendEmail(project.id, params);
      expect(result.messageId).toBe('ses-message-1');
      expect(SESService.sendRawEmail).toHaveBeenCalledWith(params);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sends through Resend once it is the active provider, and never through SES', async () => {
      const project = await resendProject();
      resendResponds({body: {id: 'resend-email-1'}});

      const result = await EmailProviderService.sendEmail(project.id, params);

      expect(result.messageId).toBe('resend-email-1');
      expect(SESService.sendRawEmail).not.toHaveBeenCalled();

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.resend.com/emails');
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${RESEND_KEY}`);
      const body = JSON.parse(init.body as string);
      expect(body.headers['List-Unsubscribe']).toBe('<https://plunk.test/unsubscribe/abc>');
      expect(body.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
      expect(body.tags).toEqual([{name: 'plunk-project', value: 'project-tag'}]);
    });

    it('goes back to SES when SES is made active again', async () => {
      const project = await resendProject();
      await EmailProviderService.update(project.id, {activeProvider: 'SES'});

      await EmailProviderService.sendEmail(project.id, params);
      expect(SESService.sendRawEmail).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('waits and retries when Resend answers 429, instead of failing the email', async () => {
      const project = await resendProject();
      resendResponds(
        {status: 429, body: {message: 'Too many requests'}, headers: {'retry-after': '1'}},
        {body: {id: 'resend-email-2'}},
      );

      const result = await EmailProviderService.sendEmail(project.id, params);
      expect(result.messageId).toBe('resend-email-2');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('refuses to make Resend active without a key, or while it is switched off', async () => {
      const {project} = await factories.createUserWithProject();

      await expect(
        EmailProviderService.update(project.id, {resendEnabled: true, activeProvider: 'RESEND'}),
      ).rejects.toBeInstanceOf(HttpException);
      await expect(
        EmailProviderService.update(project.id, {resendApiKey: RESEND_KEY, activeProvider: 'RESEND'}),
      ).rejects.toBeInstanceOf(HttpException);
    });

    it('refuses to switch off the active provider', async () => {
      const {project} = await factories.createUserWithProject();
      await expect(EmailProviderService.update(project.id, {sesEnabled: false})).rejects.toBeInstanceOf(
        HttpException,
      );
    });

    it('fails a send with a clear error when the active provider was switched off underneath it', () => {
      expect(() =>
        EmailProviderService.fromSettings({
          id: 'x',
          projectId: 'p',
          activeProvider: 'RESEND',
          sesEnabled: true,
          resendEnabled: false,
          resendApiKey: null,
          resendWebhookSecret: null,
          resendRateLimit: 2,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      ).toThrow(ProviderNotConfiguredError);
    });
  });

  describe('secrets', () => {
    it('stores the API key and signing secret encrypted, and only ever shows their last characters', async () => {
      const project = await resendProject();
      await EmailProviderService.update(project.id, {resendWebhookSecret: 'whsec_c2VjcmV0LXNpZ25pbmcta2V5'});

      const row = await prisma.emailProviderSettings.findUnique({where: {projectId: project.id}});
      expect(row?.resendApiKey).not.toContain(RESEND_KEY);
      expect(decryptSecret(row!.resendApiKey!)).toBe(RESEND_KEY);

      const view = EmailProviderService.toView(row, 'https://plunk.test/webhooks/resend/x');
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain(RESEND_KEY);
      expect(serialized).not.toContain('c2VjcmV0LXNpZ25pbmcta2V5');
      expect(view.resend.apiKeyHint).toBe('••••7890');
      expect(view.resend.webhookSecretSet).toBe(true);
    });

    it('leaves a stored key alone when an update does not mention it, and removes it on null', async () => {
      const project = await resendProject();
      await EmailProviderService.update(project.id, {activeProvider: 'SES', resendRateLimit: 1});

      let row = await prisma.emailProviderSettings.findUnique({where: {projectId: project.id}});
      expect(decryptSecret(row!.resendApiKey!)).toBe(RESEND_KEY);
      expect(row?.resendRateLimit).toBe(1);

      await EmailProviderService.update(project.id, {resendApiKey: null});
      row = await prisma.emailProviderSettings.findUnique({where: {projectId: project.id}});
      expect(row?.resendApiKey).toBeNull();
    });
  });

  describe('domains through Resend', () => {
    const resendDomain = {
      id: 'dom_1',
      name: 'example.com',
      status: 'verified',
      records: [
        {record: 'DKIM', name: 'resend._domainkey', type: 'TXT', value: 'p=MIGf...', status: 'verified'},
        {record: 'SPF', name: 'send', type: 'MX', value: 'feedback-smtp.us-east-1.amazonses.com', priority: 10},
      ],
    };

    it('verifies a domain that is already verified in Resend, without touching SES', async () => {
      const project = await resendProject();

      // addDomain: list (found, verified → no verify call)
      resendResponds({body: {data: [{id: 'dom_1', name: 'example.com', status: 'verified'}]}});
      const domain = await DomainService.addDomain(project.id, 'example.com');
      expect(domain.dkimTokens).toEqual([]);

      // checkVerification: list, then detail with records
      resendResponds({body: {data: [{id: 'dom_1', name: 'example.com', status: 'verified'}]}}, {body: resendDomain});
      const status = await DomainService.checkVerification(domain.id);

      expect(status.verified).toBe(true);
      expect(status.records).toHaveLength(2);
      expect(status.records?.[0]).toMatchObject({name: 'resend._domainkey', type: 'TXT'});
      const stored = await prisma.domain.findUnique({where: {id: domain.id}});
      expect(stored?.verified).toBe(true);

      expect(SESService.verifyDomain).not.toHaveBeenCalled();
      expect(SESService.getDomainVerificationAttributes).not.toHaveBeenCalled();
    });

    it('adds a domain Resend does not know yet', async () => {
      const project = await resendProject();
      resendResponds({body: {data: []}}, {body: {id: 'dom_2', name: 'new.example.com', status: 'not_started'}});

      await DomainService.addDomain(project.id, 'new.example.com');

      const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
      expect(url).toBe('https://api.resend.com/domains');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({name: 'new.example.com'});
    });

    it('never deletes a domain from Resend when it is removed from the project', async () => {
      const project = await resendProject();
      const domain = await prisma.domain.create({
        data: {projectId: project.id, domain: 'shared.example.com', verified: true, dkimTokens: []},
      });

      await DomainService.removeDomain(domain.id);

      expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE')).toBe(
        false,
      );
      expect(SESService.deleteIdentity).not.toHaveBeenCalled();
    });

    it('counts a domain as verified when only the optional tracking record is pending', async () => {
      const project = await resendProject();
      const partial = {
        id: 'dom_3',
        name: 'tracked.example.com',
        status: 'partially_verified',
        records: [
          {record: 'DKIM', name: 'resend._domainkey', type: 'TXT', value: 'p=...', status: 'verified'},
          {record: 'SPF', name: 'send', type: 'CNAME', value: 'send.forge.rmta.net', status: 'verified'},
          {record: 'Tracking', name: 'links', type: 'CNAME', value: 'links2.resend-dns.com', status: 'pending'},
        ],
      };
      const summary = {data: [{id: 'dom_3', name: 'tracked.example.com', status: 'partially_verified'}]};

      // addDomain: list (not verified → ask Resend to check again)
      resendResponds({body: summary}, {body: {object: 'domain', id: 'dom_3'}});
      const domain = await DomainService.addDomain(project.id, 'tracked.example.com');

      // checkVerification: list, detail
      resendResponds({body: summary}, {body: partial});
      const status = await DomainService.checkVerification(domain.id);
      expect(status.verified).toBe(true);

      // the 5-minute job reads the list, then the detail of a not-verified domain
      resendResponds({body: summary}, {body: partial});
      const provider = await EmailProviderService.forProject(project.id);
      expect(await provider.getIdentities(['tracked.example.com'])).toEqual([
        {domain: 'tracked.example.com', status: 'Success'},
      ]);
    });

    it('keeps a domain pending while a sending record is still pending', () => {
      expect(
        resendSendingStatus({
          status: 'pending',
          records: [
            {record: 'DKIM', status: 'verified'},
            {record: 'SPF', status: 'pending'},
          ],
        }),
      ).toBe('Pending');
    });

    it('maps Resend domain statuses onto the SES vocabulary', () => {
      expect(mapResendDomainStatus('verified')).toBe('Success');
      expect(mapResendDomainStatus('pending')).toBe('Pending');
      expect(mapResendDomainStatus('partially_verified')).toBe('Pending');
      expect(mapResendDomainStatus('failed')).toBe('Failed');
      expect(mapResendDomainStatus('not_started')).toBe('NotStarted');
    });
  });

  describe('buildResendEmailBody', () => {
    it('carries the plain-text part, reply-to, attachments and quoted display names', () => {
      const body = buildResendEmailBody({
        ...params,
        from: {name: 'Acme, Inc.', email: 'news@example.com'},
        reply: 'support@example.com',
        attachments: [
          {filename: 'a.pdf', content: 'QUJD', contentType: 'application/pdf'},
          {filename: 'logo.png', content: 'QUJD', contentType: 'image/png', contentId: 'logo', disposition: 'inline'},
        ],
      });

      expect(body.from).toBe('"Acme, Inc." <news@example.com>');
      expect(body.to).toEqual(['"Reader" <reader@example.org>']);
      expect(body.reply_to).toBe('support@example.com');
      expect(String(body.text)).toContain('Hello');
      expect(body.attachments).toEqual([
        {filename: 'a.pdf', content: 'QUJD', content_type: 'application/pdf'},
        {filename: 'logo.png', content: 'QUJD', content_type: 'image/png', content_id: 'logo'},
      ]);
    });

    it('refuses attachment fields with line breaks, as the SES path does', () => {
      expect(() =>
        buildResendEmailBody({
          ...params,
          attachments: [{filename: 'a\r\nBcc: x@y.z', content: 'QUJD', contentType: 'text/plain'}],
        }),
      ).toThrow();
    });
  });
});
