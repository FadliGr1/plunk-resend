import {SES_CONFIGURED} from '../../app/constants.js';
import * as SESService from '../SESService.js';

import type {EmailProvider} from './types.js';
import {ProviderNotConfiguredError} from './types.js';

function requireSes(): void {
  if (!SES_CONFIGURED) {
    throw new ProviderNotConfiguredError(
      'AWS SES is not configured on this instance (AWS_SES_REGION, AWS_SES_ACCESS_KEY_ID, AWS_SES_SECRET_ACCESS_KEY). Choose another provider in Settings → Email providers.',
    );
  }
}

/**
 * AWS SES, unchanged: every method forwards to the upstream SESService function of the same
 * name. The only addition is a clear error when the instance has no SES credentials.
 */
export const sesProvider: EmailProvider = {
  id: 'SES',

  async sendRawEmail(params) {
    requireSes();
    return SESService.sendRawEmail(params);
  },

  async verifyDomain(domain) {
    requireSes();
    return SESService.verifyDomain(domain);
  },

  async getIdentities(domains) {
    requireSes();
    return SESService.getIdentities(domains);
  },

  async getDomainVerificationAttributes(domain) {
    requireSes();
    return SESService.getDomainVerificationAttributes(domain);
  },

  async disableFeedbackForwarding(domain) {
    requireSes();
    return SESService.disableFeedbackForwarding(domain);
  },

  async deleteIdentity(domain) {
    requireSes();
    return SESService.deleteIdentity(domain);
  },
};
