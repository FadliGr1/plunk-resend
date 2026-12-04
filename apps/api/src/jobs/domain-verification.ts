/**
 * Background Job: Domain Verification Checker
 * Checks domain verification status with each project's email provider (AWS SES by default)
 *
 * This is processed by BullMQ workers (see domain-verification-processor.ts)
 * Scheduled to run every 5 minutes via repeatable jobs
 */

import React from 'react';
import signale from 'signale';
import {DomainUnverifiedEmail, DomainVerifiedEmail, sendPlatformEmail} from '@plunk/email';

import {DASHBOARD_URI, LANDING_URI} from '../app/constants.js';
import {prisma} from '../database/prisma.js';
import {redis} from '../database/redis.js';
import {MembershipService} from '../services/MembershipService.js';
import {EmailProviderService} from '../services/EmailProviderService.js';
import type {EmailProvider} from '../services/providers/types.js';
import {Keys} from '../services/keys.js';

/**
 * Check verification status for all domains in the database
 */
export async function checkDomainVerifications() {
  signale.info('[DOMAIN-VERIFICATION] Starting domain verification check...');

  try {
    const count = await prisma.domain.count();
    signale.info(`[DOMAIN-VERIFICATION] Found ${count} domains to check`);

    // Process domains in batches of 99 (AWS SES limit is 100)
    for (let i = 0; i < count; i += 99) {
      const domains = await prisma.domain.findMany({
        select: {
          id: true,
          domain: true,
          projectId: true,
          verified: true,
          project: {
            select: {name: true},
          },
        },
        skip: i,
        take: 99,
      });

      if (domains.length === 0) {
        continue;
      }

      // Fork: projects may send through different providers (and different Resend keys), so
      // each provider is asked about its own projects' domains only.
      const settingsByProject = await EmailProviderService.providerFor([...new Set(domains.map(d => d.projectId))]);
      const groups = new Map<string, {settingsKey: string; domains: typeof domains}>();
      for (const d of domains) {
        const settings = settingsByProject.get(d.projectId) ?? null;
        const key = !settings || settings.activeProvider === 'SES' ? 'SES' : `RESEND:${settings.id}`;
        const group = groups.get(key) ?? {settingsKey: d.projectId, domains: []};
        group.domains.push(d);
        groups.set(key, group);
      }

      for (const [groupKey, group] of groups) {
        let provider: EmailProvider;
        let sesIdentities: {domain: string; status: string}[];
        try {
          provider = EmailProviderService.fromSettings(settingsByProject.get(group.settingsKey) ?? null);
          // Get verification status from the provider
          sesIdentities = await provider.getIdentities(group.domains.map(d => d.domain));
        } catch (error) {
          // A provider that cannot be reached must not mark its domains unverified
          signale.error(
            `[DOMAIN-VERIFICATION] Skipping ${groupKey} domains: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }

        // Update each domain based on the provider's status
        for (const sesIdentity of sesIdentities) {
          const dbDomain = group.domains.find(d => d.domain === sesIdentity.domain);

          if (!dbDomain) {
            continue;
          }

          const isVerified = sesIdentity.status === 'Success';

          // If domain failed verification, retry
          if (sesIdentity.status === 'Failed') {
            signale.warn(`[DOMAIN-VERIFICATION] Restarting verification for ${sesIdentity.domain}`);

            let attempt = 0;
            const maxAttempts = 5;
            let success = false;
            let delay = 5000;

            while (attempt < maxAttempts && !success) {
              try {
                await provider.verifyDomain(sesIdentity.domain);
                success = true;
                signale.success(`[DOMAIN-VERIFICATION] Restarted verification for ${sesIdentity.domain}`);
              } catch (e: unknown) {
                const error = e as {Code?: string; name?: string; message?: string};
                if (
                  error?.Code === 'Throttling' ||
                  error?.name === 'Throttling' ||
                  error?.message?.includes('Throttling')
                ) {
                  signale.warn(
                    `[DOMAIN-VERIFICATION] Throttling detected, waiting ${delay / 1000} seconds (attempt ${attempt + 1})`,
                  );
                  await new Promise(r => setTimeout(r, delay));
                  delay *= 2; // Exponential backoff
                  attempt++;
                } else {
                  signale.error(
                    `[DOMAIN-VERIFICATION] Error restarting verification: ${error?.message || 'Unknown error'}`,
                  );
                  throw e;
                }
              }
            }

            if (!success) {
              signale.error(
                `[DOMAIN-VERIFICATION] Failed to verify ${sesIdentity.domain} after ${maxAttempts} attempts due to throttling`,
              );
            }
          }

          // Update verification status in database
          await prisma.domain.update({
            where: {id: dbDomain.id},
            data: {verified: isVerified},
          });

          // If domain was just verified, disable feedback forwarding
          if (!dbDomain.verified && isVerified) {
            signale.success(`[DOMAIN-VERIFICATION] Domain ${sesIdentity.domain} is now verified!`);

            try {
              await provider.disableFeedbackForwarding(sesIdentity.domain);
              signale.info(`[DOMAIN-VERIFICATION] Disabled feedback forwarding for ${sesIdentity.domain}`);
            } catch (error) {
              signale.error(`[DOMAIN-VERIFICATION] Error disabling feedback forwarding: ${error}`);
            }

            // Send email notification about domain verified
            try {
              // Use SETNX to atomically check and set the flag (prevents race conditions)
              const cacheKey = Keys.Domain.verifiedEmail(dbDomain.id);
              const ttl = 604800; // 7 days

              // SETNX returns 1 if key was set (didn't exist), 0 if key already existed
              const wasSet = await redis.set(cacheKey, '1', 'EX', ttl, 'NX');
              if (wasSet) {
                const members = await MembershipService.getMembers(dbDomain.projectId);
                const emails = members.map(m => m.email);
                if (emails.length > 0) {
                  const template = React.createElement(DomainVerifiedEmail, {
                    projectName: dbDomain.project.name,
                    projectId: dbDomain.projectId,
                    domain: sesIdentity.domain,
                    dashboardUrl: DASHBOARD_URI,
                    landingUrl: LANDING_URI,
                  });
                  await Promise.all(
                    emails.map(email => sendPlatformEmail(email, 'Domain Verified Successfully', template)),
                  );
                }
              }
            } catch (error) {
              signale.error(`[DOMAIN-VERIFICATION] Error sending verified email: ${error}`);
            }

            // Invalidate cache
            await redis.del(Keys.Domain.id(dbDomain.id));
            await redis.del(Keys.Domain.project(dbDomain.projectId));
          }

          // If domain was unverified, invalidate cache
          if (dbDomain.verified && !isVerified) {
            signale.warn(`[DOMAIN-VERIFICATION] Domain ${sesIdentity.domain} is no longer verified`);

            // Send email notification about domain verification failed
            try {
              // Use SETNX to atomically check and set the flag (prevents race conditions)
              const now = new Date();
              const year = now.getFullYear();
              const month = String(now.getMonth() + 1).padStart(2, '0');
              const cacheKey = Keys.Domain.unverifiedEmail(dbDomain.id, year, month);
              const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
              const ttl = Math.floor((endOfMonth.getTime() - now.getTime()) / 1000);

              // SETNX returns 1 if key was set (didn't exist), 0 if key already existed
              const wasSet = await redis.set(cacheKey, '1', 'EX', ttl, 'NX');
              if (wasSet) {
                const members = await MembershipService.getMembers(dbDomain.projectId);
                const emails = members.map(m => m.email);
                if (emails.length > 0) {
                  const template = React.createElement(DomainUnverifiedEmail, {
                    projectName: dbDomain.project.name,
                    projectId: dbDomain.projectId,
                    domain: sesIdentity.domain,
                    dashboardUrl: DASHBOARD_URI,
                    landingUrl: LANDING_URI,
                  });
                  await Promise.all(
                    emails.map(email => sendPlatformEmail(email, 'Domain Verification Failed', template)),
                  );
                }
              }
            } catch (error) {
              signale.error(`[DOMAIN-VERIFICATION] Error sending unverified email: ${error}`);
            }

            await redis.del(Keys.Domain.id(dbDomain.id));
            await redis.del(Keys.Domain.project(dbDomain.projectId));
          }
        }
      }
    }

    signale.success('[DOMAIN-VERIFICATION] Domain verification check completed');
  } catch (error) {
    signale.error('[DOMAIN-VERIFICATION] Error checking domain verifications:', error);
    throw error;
  }
}

/**
 * Main processor function
 * Call this from your scheduler/cron
 */
export async function runDomainVerificationJob() {
  await checkDomainVerifications();
}

// If running this file directly (for testing or manual execution)
if (import.meta.url === `file://${process.argv[1]}`) {
  signale.info('[DOMAIN-VERIFICATION] Running domain verification job manually...');
  runDomainVerificationJob()
    .then(() => {
      signale.success('[DOMAIN-VERIFICATION] Completed successfully');
      process.exit(0);
    })
    .catch(error => {
      signale.error('[DOMAIN-VERIFICATION] Fatal error:', error);
      process.exit(1);
    });
}
