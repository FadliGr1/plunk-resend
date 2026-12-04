/**
 * Fork: pluggable email sending providers.
 *
 * Upstream Plunk talks to AWS SES directly from SESService. This interface is the set of
 * SES operations the rest of the API uses, so another service can stand in for SES without
 * the callers knowing which one they are talking to. SES itself is wrapped unchanged
 * (SesProvider), and stays the default for every project.
 */

/** Same shape SESService.sendRawEmail takes, so call sites did not have to change. */
export interface SendEmailParams {
  from: {name: string; email: string};
  to: string[] | {name?: string; email: string}[];
  content: {subject: string; html: string; text?: string};
  reply?: string;
  headers?: Record<string, string> | null;
  attachments?:
    | {
        filename: string;
        content: string; // Base64 encoded
        contentType: string;
        contentId?: string;
        disposition?: 'attachment' | 'inline';
      }[]
    | null;
  tracking?: boolean;
  /** Tags the message with its project so bounces are charged to it after the row is gone. */
  projectId?: string;
}

/**
 * Domain verification state, in SES's vocabulary ('Success' | 'Pending' | 'Failed' |
 * 'NotStarted' | 'TemporaryFailure'), since that is what DomainService and the dashboard
 * already understand.
 */
export interface DomainVerification {
  domain: string;
  /** SES DKIM tokens; empty for providers that hand out full records instead. */
  tokens: string[];
  status: string;
  /** DNS records as the provider lists them (Resend). Absent for SES. */
  records?: DnsRecord[];
}

export interface DnsRecord {
  /** What the record is for, e.g. 'DKIM', 'SPF', 'MX' */
  record: string;
  name: string;
  type: string;
  value: string;
  priority?: number;
  ttl?: string;
  status?: string;
}

export type ProviderId = 'SES' | 'RESEND';

export interface EmailProvider {
  readonly id: ProviderId;

  sendRawEmail(params: SendEmailParams): Promise<{messageId: string}>;

  /** Start (or restart) verification of a domain. Returns SES DKIM tokens, or [] */
  verifyDomain(domain: string): Promise<string[]>;

  /** Verification status of several domains at once */
  getIdentities(domains: string[]): Promise<{domain: string; status: string}[]>;

  getDomainVerificationAttributes(domain: string): Promise<DomainVerification>;

  /** SES-specific; a no-op elsewhere */
  disableFeedbackForwarding(domain: string): Promise<void>;

  /** Remove the domain from the provider when no project uses it any more */
  deleteIdentity(domain: string): Promise<void>;
}

export class ProviderNotConfiguredError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ProviderNotConfiguredError';
  }
}
