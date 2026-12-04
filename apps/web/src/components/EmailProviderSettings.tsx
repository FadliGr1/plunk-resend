import {useEffect, useState} from 'react';
import useSWR from 'swr';
import {z} from 'zod';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  IconSpinner,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  Switch,
} from '@plunk/ui';
import {Cloud, KeyRound, Send, Webhook} from 'lucide-react';

import {network} from '../lib/network';
import {ApiKeyDisplay} from './ApiKeyDisplay';
import {StatusMessage} from './StatusMessage';

/**
 * Fork: Settings → Email providers.
 *
 * Picks the service this project's email goes out through. AWS SES is upstream Plunk's only
 * provider and stays the default; Resend is added here. Secrets are write-only: the API only
 * ever returns whether one is set and its last four characters.
 */

type ProviderId = 'SES' | 'RESEND';

interface EmailProviderView {
  activeProvider: ProviderId;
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

const updateSchema = z.object({
  activeProvider: z.enum(['SES', 'RESEND']).optional(),
  sesEnabled: z.boolean().optional(),
  resendEnabled: z.boolean().optional(),
  resendApiKey: z.string().nullable().optional(),
  resendWebhookSecret: z.string().nullable().optional(),
  resendRateLimit: z.number().int().optional(),
});

/** The Resend events Plunk records; anything else Resend sends is acknowledged and ignored. */
const RESEND_EVENTS = [
  'email.delivered',
  'email.opened',
  'email.clicked',
  'email.bounced',
  'email.complained',
  'email.suppressed',
  'email.failed',
];

export function EmailProviderSettings({projectId}: {projectId: string}) {
  const key = `/projects/${projectId}/email-provider`;
  const {data, error, isLoading, mutate} = useSWR<{success: boolean; data: EmailProviderView}>(key, {
    revalidateOnFocus: false,
  });
  const view = data?.data;

  const [activeProvider, setActiveProvider] = useState<ProviderId>('SES');
  const [sesEnabled, setSesEnabled] = useState(true);
  const [resendEnabled, setResendEnabled] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [rateLimit, setRateLimit] = useState('2');
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (!view) return;
    setActiveProvider(view.activeProvider);
    setSesEnabled(view.ses.enabled);
    setResendEnabled(view.resend.enabled);
    setRateLimit(String(view.resend.rateLimit));
  }, [view]);

  const save = async (extra: z.infer<typeof updateSchema> = {}) => {
    setSaving(true);
    setSuccess(null);
    setFailure(null);
    try {
      const body: z.infer<typeof updateSchema> = {
        activeProvider,
        sesEnabled,
        resendEnabled,
        resendRateLimit: Number(rateLimit),
        ...(apiKey.trim() && {resendApiKey: apiKey.trim()}),
        ...(webhookSecret.trim() && {resendWebhookSecret: webhookSecret.trim()}),
        ...extra,
      };
      const result = await network.fetch<{success: boolean; data: EmailProviderView}, typeof updateSchema>(
        'PUT',
        key,
        body,
      );
      await mutate(result, {revalidate: false});
      setApiKey('');
      setWebhookSecret('');
      setSuccess('Email provider settings saved.');
    } catch (e) {
      setFailure(e instanceof Error ? e.message : 'Could not save the settings.');
    } finally {
      setSaving(false);
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-8">
        <IconSpinner />
      </div>
    );
  }

  if (error || !view) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Email providers</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-neutral-600">
            {error instanceof Error ? error.message : 'Could not load the email provider settings.'} Only project admins
            can change how email is sent.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {/* Active provider */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Send className="h-5 w-5" />
            Sending provider
          </CardTitle>
          <CardDescription>
            Every email this project sends (campaigns, transactional, workflows) goes out through the active provider.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <RadioGroup
            value={activeProvider}
            onValueChange={v => setActiveProvider(v as ProviderId)}
            className="space-y-3"
          >
            <div className="flex items-center gap-3">
              <RadioGroupItem value="SES" id="provider-ses" disabled={!sesEnabled} />
              <Label htmlFor="provider-ses" className="flex items-center gap-2">
                AWS SES
                {view.activeProvider === 'SES' && <Badge variant="success">Active</Badge>}
              </Label>
            </div>
            <div className="flex items-center gap-3">
              <RadioGroupItem value="RESEND" id="provider-resend" disabled={!resendEnabled} />
              <Label htmlFor="provider-resend" className="flex items-center gap-2">
                Resend
                {view.activeProvider === 'RESEND' && <Badge variant="success">Active</Badge>}
              </Label>
            </div>
          </RadioGroup>
          <p className="text-xs text-neutral-500 mt-3">Turn a provider on below before choosing it.</p>
        </CardContent>
      </Card>

      {/* AWS SES */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="flex items-center gap-2">
              <Cloud className="h-5 w-5" />
              AWS SES
            </CardTitle>
            <Switch checked={sesEnabled} onCheckedChange={setSesEnabled} aria-label="Enable AWS SES" />
          </div>
          <CardDescription>
            Plunk&apos;s built-in provider. Its credentials come from the server environment (AWS_SES_*), and its events
            arrive through SNS at /webhooks/sns.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {view.ses.configured ? (
            <Badge variant="success">Credentials set on the server</Badge>
          ) : (
            <Badge variant="warning">No AWS credentials on this server</Badge>
          )}
        </CardContent>
      </Card>

      {/* Resend */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="flex items-center gap-2">
              <KeyRound className="h-5 w-5" />
              Resend
            </CardTitle>
            <Switch checked={resendEnabled} onCheckedChange={setResendEnabled} aria-label="Enable Resend" />
          </div>
          <CardDescription>
            Sends through the Resend API. Domains are verified with Resend instead of SES, and delivery, open, click,
            bounce and complaint events arrive through a Resend webhook.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="space-y-2">
            <Label htmlFor="resend-api-key">API key</Label>
            <Input
              id="resend-api-key"
              type="password"
              autoComplete="off"
              placeholder={
                view.resend.apiKeySet ? `Saved (${view.resend.apiKeyHint}). Paste a new key to replace it` : 're_…'
              }
              value={apiKey}
              onChange={e => setApiKey(e.target.value)}
            />
            <p className="text-xs text-neutral-500">
              Use a key with <strong>Full access</strong>: Plunk reads your Resend domains to verify them. The key is
              stored encrypted and is never shown again.
            </p>
            {view.resend.apiKeySet && (
              <Button
                variant="ghost"
                size="sm"
                disabled={saving || view.activeProvider === 'RESEND'}
                onClick={() => save({resendApiKey: null})}
              >
                Remove saved key
              </Button>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="resend-rate">Requests per second</Label>
            <Input
              id="resend-rate"
              type="number"
              min={1}
              max={100}
              className="max-w-[120px]"
              value={rateLimit}
              onChange={e => setRateLimit(e.target.value)}
            />
            <p className="text-xs text-neutral-500">
              Resend limits each team (2 per second by default). Keep this at or below your limit, and lower it if other
              apps send through the same Resend account at the same time.
            </p>
          </div>

          <div className="pt-4 border-t border-neutral-200 space-y-4">
            <h3 className="text-sm font-semibold text-neutral-900 flex items-center gap-2">
              <Webhook className="h-4 w-4" />
              Analytics webhook
            </h3>
            <ApiKeyDisplay
              label="Endpoint URL"
              value={view.webhookUrl}
              description="In Resend → Webhooks → Add endpoint, paste this URL."
            />
            <div className="text-xs text-neutral-600 space-y-1">
              <p>Select these events:</p>
              <p className="font-mono">{RESEND_EVENTS.join(', ')}</p>
              <p>
                Opens and clicks are only reported when open and click tracking are turned on for the domain in Resend
                (Domains → your domain → Configuration).
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="resend-webhook-secret">Signing secret</Label>
              <Input
                id="resend-webhook-secret"
                type="password"
                autoComplete="off"
                placeholder={
                  view.resend.webhookSecretSet
                    ? `Saved (${view.resend.webhookSecretHint}). Paste a new secret to replace it`
                    : 'whsec_…'
                }
                value={webhookSecret}
                onChange={e => setWebhookSecret(e.target.value)}
              />
              <p className="text-xs text-neutral-500">
                Shown on the endpoint&apos;s page in Resend after you create it. Events with a wrong signature are
                rejected.
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      <p className="text-xs text-neutral-500">
        Email providers come from Plunk + Resend, a modified version of Plunk. Source code (AGPL-3.0):{' '}
        <a
          href="https://github.com/FadliGr1/plunk-resend"
          target="_blank"
          rel="noreferrer"
          className="underline hover:text-neutral-900"
        >
          github.com/FadliGr1/plunk-resend
        </a>
      </p>

      <StatusMessage success={success} error={failure} />

      <div className="flex justify-end">
        <Button onClick={() => save()} disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </div>
  );
}
