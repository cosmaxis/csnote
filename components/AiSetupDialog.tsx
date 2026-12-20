import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  LogIn,
  Server,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Wifi,
  X,
} from 'lucide-react';
import { AiEngineConfig, AiProviderId } from '../types';
import { AiCapabilities, AiSetupReason } from '../core/aiReadiness';
import { AiConnectionTestResult, testAiConnectionViaApi } from '../services/aiClient';
import { ProviderLogo } from './BrandIcons';

interface AiSetupDialogProps {
  isOpen: boolean;
  reason: AiSetupReason | null;
  actionLabel?: string;
  config: AiEngineConfig;
  signedIn: boolean;
  accountEmail?: string;
  authBusy?: boolean;
  capabilities: AiCapabilities;
  onSignIn: () => Promise<void> | void;
  onSaveAndContinue: (nextConfig: AiEngineConfig) => void;
  onDisableAi: () => void;
  onOpenFullSettings: () => void;
  onClose: () => void;
}

type ByokProviderId = 'openai' | 'anthropic' | 'openrouter' | 'custom_byop';

const BYOK_OPTIONS: Array<{
  id: ByokProviderId;
  label: string;
  defaultModel: string;
  models: string[];
  keyPlaceholder: string;
}> = [
  {
    id: 'openai',
    label: 'OpenAI',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'o3-mini'],
    keyPlaceholder: 'sk-...',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    defaultModel: 'claude-3-5-sonnet-latest',
    models: ['claude-3-5-sonnet-latest', 'claude-3-5-haiku-latest'],
    keyPlaceholder: 'sk-ant-...',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultModel: 'openai/gpt-4o-mini',
    models: ['openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet', 'meta-llama/llama-3.3-70b-instruct'],
    keyPlaceholder: 'sk-or-...',
  },
  {
    id: 'custom_byop',
    label: 'Custom BYOP',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini'],
    keyPlaceholder: 'Provider API key',
  },
];

function isByokProvider(provider: AiProviderId): provider is ByokProviderId {
  return (
    provider === 'openai' ||
    provider === 'anthropic' ||
    provider === 'openrouter' ||
    provider === 'custom_byop'
  );
}

function getBannerCopy(reason: AiSetupReason | null, actionLabel?: string): {
  title: string;
  detail: string;
} {
  const action = actionLabel || 'use AI features';
  switch (reason) {
    case 'auth_required':
      return {
        title: `Sign in to ${action}`,
        detail:
          'AI requests are routed through your authenticated session. Sign in with Google to use your own provider key or unlock Cosmaxis Managed AI.',
      };
    case 'managed_restricted':
      return {
        title: 'Connect your own AI provider (BYOK / BYOP)',
        detail:
          'Cosmaxis Managed infrastructure is currently reserved for authorized workspace admins. Connect OpenAI, Anthropic, OpenRouter, or any OpenAI-compatible HTTPS endpoint below.',
      };
    case 'managed_unavailable':
      return {
        title: 'Cosmaxis Managed credentials not active on this server yet',
        detail:
          'Your admin account is verified, but managed server credentials are not configured yet. You can connect any BYOK/BYOP provider right now to continue immediately.',
      };
    case 'custom_url_missing':
      return {
        title: 'Add your Custom Provider HTTPS Base URL',
        detail:
          'Enter an HTTPS OpenAI-compatible endpoint URL and API key below to continue.',
      };
    case 'disabled':
      return {
        title: 'AI Intelligence is currently turned off',
        detail:
          'Your workspace is running in 100% local offline mode. Choose a provider below to re-enable AI.',
      };
    case 'byok_key_missing':
    default:
      return {
        title: `Connect an AI provider to ${action}`,
        detail:
          'Bring your own API key (session-only memory, never stored on disk or server) or use Cosmaxis Managed infrastructure if your account has admin access.',
      };
  }
}

export const AiSetupDialog: React.FC<AiSetupDialogProps> = ({
  isOpen,
  reason,
  actionLabel,
  config,
  signedIn,
  accountEmail,
  authBusy = false,
  capabilities,
  onSignIn,
  onSaveAndContinue,
  onDisableAi,
  onOpenFullSettings,
  onClose,
}) => {
  const initialByok: ByokProviderId = isByokProvider(config.provider) ? config.provider : 'openai';
  const [provider, setProvider] = useState<ByokProviderId>(initialByok);
  const [model, setModel] = useState<string>(
    isByokProvider(config.provider) && config.model
      ? config.model
      : BYOK_OPTIONS.find((p) => p.id === initialByok)!.defaultModel
  );
  const [customBaseUrl, setCustomBaseUrl] = useState<string>(config.customBaseUrl || '');
  const [apiKey, setApiKey] = useState<string>(
    isByokProvider(config.provider) ? config.byokKey || '' : ''
  );
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiConnectionTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const nextProvider: ByokProviderId = isByokProvider(config.provider) ? config.provider : 'openai';
    const meta = BYOK_OPTIONS.find((p) => p.id === nextProvider)!;
    setProvider(nextProvider);
    setModel(isByokProvider(config.provider) && config.model ? config.model : meta.defaultModel);
    setCustomBaseUrl(config.customBaseUrl || '');
    setApiKey(isByokProvider(config.provider) ? config.byokKey || '' : '');
    setTestResult(null);
    setTestError(null);
    // Re-initialize draft fields only when the dialog opens so signing in while open does not wipe typed keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const selectedMeta = BYOK_OPTIONS.find((p) => p.id === provider)!;
  const effectiveReason: AiSetupReason | null =
    reason === 'auth_required' && signedIn
      ? capabilities.managedAccess && capabilities.managedReady
        ? null
        : capabilities.managedAccess
          ? 'managed_unavailable'
          : 'byok_key_missing'
      : reason;
  const banner =
    effectiveReason === null && signedIn && capabilities.managedAccess && capabilities.managedReady
      ? {
          title: 'Admin access unlocked — Cosmaxis Managed AI is ready',
          detail:
            'Click "Use Cosmaxis Managed AI" on the right for zero-setup access, or connect a BYOK/BYOP provider on the left.',
        }
      : getBannerCopy(effectiveReason, actionLabel);
  const draftByokConfig: AiEngineConfig = {
    enabled: true,
    provider,
    model: model.trim() || selectedMeta.defaultModel,
    customBaseUrl: provider === 'custom_byop' ? customBaseUrl.trim() : undefined,
    byokKey: apiKey.trim() || undefined,
  };

  const canSubmitByok =
    signedIn &&
    Boolean(apiKey.trim()) &&
    (provider !== 'custom_byop' || Boolean(customBaseUrl.trim()));

  const handleSelectByok = (next: ByokProviderId) => {
    const meta = BYOK_OPTIONS.find((p) => p.id === next)!;
    if (next !== provider) {
      setApiKey('');
    }
    setProvider(next);
    setModel(meta.defaultModel);
    setTestResult(null);
    setTestError(null);
  };

  const handleTestByok = async () => {
    if (!canSubmitByok) return;
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const res = await testAiConnectionViaApi(draftByokConfig);
      setTestResult(res);
    } catch (err: unknown) {
      setTestError(err instanceof Error ? err.message : 'Connection test failed.');
    } finally {
      setTesting(false);
    }
  };

  const handleSaveByok = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmitByok) {
      if (!signedIn) {
        setTestError('Sign in with Google first to authenticate AI requests.');
      } else if (provider === 'custom_byop' && !customBaseUrl.trim()) {
        setTestError('Enter your HTTPS OpenAI-compatible Base URL.');
      } else {
        setTestError(`Enter your ${selectedMeta.label} API key to continue.`);
      }
      return;
    }
    onSaveAndContinue(draftByokConfig);
  };

  const handleUseManagedCosmaxis = () => {
    const preferredProvider: AiProviderId = capabilities.managedOmnirouteReady
      ? 'cosmaxis_omniroute'
      : 'cosmaxis_gemini';
    onSaveAndContinue({
      enabled: true,
      provider: preferredProvider,
      model: preferredProvider === 'cosmaxis_omniroute' ? 'pro' : 'gemini-4-hydrogen',
      byokKey: undefined,
      customBaseUrl: undefined,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Connect Your AI Engine"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-strong)] shadow-2xl overflow-hidden flex flex-col max-h-[88vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-[var(--accent-muted)] border border-[var(--accent-primary)]/40 flex items-center justify-center shrink-0">
              <Sparkles size={16} className="text-[var(--accent-primary)]" />
            </div>
            <div className="min-w-0">
              <h2 className="font-display text-base font-semibold text-[var(--text-primary)] truncate">
                Choose Your AI Engine
              </h2>
              <p className="text-[11px] text-[var(--text-tertiary)] truncate">
                Local-first by default · Connect your own provider or use Cosmaxis Managed Infra
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-raised)] cursor-pointer"
            aria-label="Close AI setup dialog"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4">
          {/* Context Banner */}
          <div className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-default)] flex items-start gap-3">
            <AlertCircle size={16} className="text-[var(--accent-primary)] shrink-0 mt-0.5" />
            <div className="space-y-0.5 min-w-0">
              <p className="text-xs font-semibold text-[var(--text-primary)]">{banner.title}</p>
              <p className="text-xs text-[var(--text-secondary)] leading-relaxed">{banner.detail}</p>
            </div>
          </div>

          {/* Two Modern Path Cards */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
            {/* Path 1: Bring Your Own Provider (BYOK / BYOP) */}
            <form
              onSubmit={handleSaveByok}
              className="md:col-span-7 p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--accent-primary)]/45 space-y-3.5 flex flex-col justify-between"
            >
              <div className="space-y-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <KeyRound size={15} className="text-[var(--accent-primary)]" />
                      <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                        Bring Your Own Provider
                      </h3>
                    </div>
                    <p className="text-[11px] text-[var(--text-secondary)]">
                      BYOK / BYOP · Works for every account with zero markup
                    </p>
                  </div>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[var(--accent-muted)] text-[var(--accent-primary)] whitespace-nowrap">
                    Recommended
                  </span>
                </div>

                {/* Provider Pills */}
                <div className="grid grid-cols-2 gap-2">
                  {BYOK_OPTIONS.map((opt) => {
                    const active = provider === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handleSelectByok(opt.id)}
                        className={`px-3 py-2 rounded-lg border text-left transition-all cursor-pointer flex items-center justify-between gap-2 ${
                          active
                            ? 'bg-[var(--accent-muted)]/60 border-[var(--accent-primary)] text-[var(--text-primary)]'
                            : 'bg-[var(--bg-surface)] border-[var(--border-default)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                        }`}
                      >
                        <span className="flex items-center gap-2 text-xs font-medium min-w-0">
                          <ProviderLogo provider={opt.id} size={15} />
                          <span className="truncate">{opt.label}</span>
                        </span>
                        {active && <Check size={13} className="text-[var(--accent-primary)] shrink-0" />}
                      </button>
                    );
                  })}
                </div>

                {provider === 'custom_byop' && (
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-[var(--text-secondary)]">
                      HTTPS OpenAI-Compatible Base URL
                    </label>
                    <input
                      type="url"
                      value={customBaseUrl}
                      onChange={(e) => setCustomBaseUrl(e.target.value)}
                      placeholder="https://api.groq.com/openai/v1"
                      className="w-full h-9 px-3 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-default)] focus:border-[var(--accent-primary)] text-xs font-mono text-[var(--text-primary)] outline-none"
                    />
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-[var(--text-secondary)]">
                      Model
                    </label>
                    {provider === 'openrouter' || provider === 'custom_byop' ? (
                      <input
                        type="text"
                        value={model}
                        onChange={(e) => setModel(e.target.value)}
                        placeholder={selectedMeta.defaultModel}
                        className="w-full h-9 px-3 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-default)] focus:border-[var(--accent-primary)] text-xs font-mono text-[var(--text-primary)] outline-none"
                      />
                    ) : (
                      <select
                        value={model}
                        onChange={(e) => setModel(e.target.value)}
                        className="w-full h-9 px-3 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-default)] text-xs font-mono text-[var(--text-primary)] outline-none"
                      >
                        {selectedMeta.models.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-[var(--text-secondary)]">
                      {selectedMeta.label} API Key
                    </label>
                    <div className="relative">
                      <input
                        type={showKey ? 'text' : 'password'}
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
                        placeholder={selectedMeta.keyPlaceholder}
                        autoComplete="off"
                        className="w-full h-9 pl-3 pr-9 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-default)] focus:border-[var(--accent-primary)] text-xs font-mono text-[var(--text-primary)] outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setShowKey((s) => !s)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
                        aria-label="Toggle API key visibility"
                      >
                        {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="flex items-start gap-2 text-[11px] text-[var(--text-tertiary)]">
                  <Shield size={13} className="text-[var(--semantic-success)] shrink-0 mt-0.5" />
                  <span>
                    Keys stay in tab session storage only — cleared when the tab closes and never stored in our database or logs.
                  </span>
                </div>

                {testResult && (
                  <div className="p-2.5 rounded-lg bg-[var(--status-success-muted)] border border-[var(--status-success)]/30 text-xs text-[var(--status-success)] flex items-center gap-2">
                    <CheckCircle2 size={14} className="shrink-0" />
                    <span className="truncate">
                      Connected · {testResult.resolvedModel} ({testResult.latencyMs}ms)
                    </span>
                  </div>
                )}

                {testError && (
                  <div className="p-2.5 rounded-lg bg-[var(--status-danger-muted)] border border-[var(--status-danger)]/30 text-xs text-[var(--status-danger)] flex items-start gap-2">
                    <AlertCircle size={14} className="shrink-0 mt-0.5" />
                    <span>{testError}</span>
                  </div>
                )}
              </div>

              <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
                {!signedIn ? (
                  <button
                    type="button"
                    disabled={authBusy}
                    onClick={() => void onSignIn()}
                    className="w-full h-9 px-3.5 rounded-lg bg-[var(--accent-primary)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  >
                    {authBusy ? <Loader2 size={14} className="animate-spin" /> : <LogIn size={14} />}
                    <span>Sign in with Google to Connect AI</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleTestByok()}
                      disabled={testing || !canSubmitByok}
                      className="h-9 px-3 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-strong)] text-xs font-medium text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {testing ? (
                        <Loader2 size={13} className="animate-spin text-[var(--accent-primary)]" />
                      ) : (
                        <Wifi size={13} className="text-[var(--accent-primary)]" />
                      )}
                      <span>{testing ? 'Testing…' : 'Test Key'}</span>
                    </button>

                    <button
                      type="submit"
                      disabled={!canSubmitByok}
                      className="h-9 px-4 rounded-lg bg-[var(--accent-primary)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <span>Save &amp; Continue</span>
                      <ArrowRight size={13} />
                    </button>
                  </>
                )}
              </div>
            </form>

            {/* Path 2: Cosmaxis Managed Infrastructure */}
            <div className="md:col-span-5 p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-default)] space-y-3.5 flex flex-col justify-between">
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <Server size={15} className="text-[var(--accent-primary)]" />
                      <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                        Cosmaxis Infra
                      </h3>
                    </div>
                    <p className="text-[11px] text-[var(--text-secondary)]">
                      Managed OmniRoute &amp; Gemini · Zero client keys
                    </p>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-semibold inline-flex items-center gap-1 whitespace-nowrap ${
                      capabilities.managedAccess && capabilities.managedReady
                        ? 'bg-[var(--status-success-muted)] text-[var(--semantic-success)]'
                        : capabilities.managedAccess
                          ? 'bg-amber-500/15 text-[var(--semantic-warning)]'
                          : 'bg-[var(--bg-raised)] text-[var(--text-tertiary)]'
                    }`}
                  >
                    {!capabilities.managedAccess && <Lock size={10} />}
                    {capabilities.managedAccess && capabilities.managedReady
                      ? 'Admin Ready'
                      : capabilities.managedAccess
                        ? 'Admin · Pending'
                        : 'Admin Only'}
                  </span>
                </div>

                <div className="p-3 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-2 text-xs text-[var(--text-secondary)] leading-relaxed">
                  <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                    <ProviderLogo provider="cosmaxis_omniroute" size={16} />
                    <span>Cosmaxis OmniRoute</span>
                  </div>
                  {!signedIn ? (
                    <p>
                      Hosted on Cosmaxis infrastructure with server-managed credentials. Sign in with an authorized admin Google account to unlock zero-setup access.
                    </p>
                  ) : capabilities.managedAccess && capabilities.managedReady ? (
                    <p>
                      Signed in as <strong className="text-[var(--text-primary)]">{accountEmail}</strong>. Your admin account has direct access to Cosmaxis Managed AI with zero API key setup.
                    </p>
                  ) : capabilities.managedAccess ? (
                    <p>
                      Admin account <strong className="text-[var(--text-primary)]">{accountEmail}</strong> verified. Server-side managed credentials are not active on this host yet — configure them on the server or use BYOK/BYOP on the left.
                    </p>
                  ) : (
                    <p>
                      Cosmaxis OmniRoute runs on Cosmaxis-hosted infrastructure and is currently limited to authorized workspace admins. Connect your own API key on the left to use AI right away.
                    </p>
                  )}
                </div>
              </div>

              <div className="pt-2 border-t border-[var(--border-subtle)]">
                {!signedIn ? (
                  <button
                    type="button"
                    disabled={authBusy}
                    onClick={() => void onSignIn()}
                    className="w-full h-9 px-3.5 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-strong)] text-xs font-semibold text-[var(--text-primary)] inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  >
                    {authBusy ? <Loader2 size={14} className="animate-spin" /> : <LogIn size={14} />}
                    <span>Sign in with Google</span>
                  </button>
                ) : capabilities.managedAccess && capabilities.managedReady ? (
                  <button
                    type="button"
                    onClick={handleUseManagedCosmaxis}
                    className="w-full h-9 px-3.5 rounded-lg bg-[var(--accent-primary)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Sparkles size={13} />
                    <span>Use Cosmaxis Managed AI</span>
                  </button>
                ) : (
                  <div className="text-[11px] text-[var(--text-tertiary)] text-center py-1.5">
                    {capabilities.managedAccess
                      ? 'Managed credentials are configured strictly server-side.'
                      : 'Self-serve Cosmaxis Cloud plans coming soon.'}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={onDisableAi}
            className="text-xs text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            Continue offline without AI
          </button>
          <button
            type="button"
            onClick={onOpenFullSettings}
            className="h-8 px-3 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-default)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <SlidersHorizontal size={12} />
            <span>Open Full AI Settings</span>
          </button>
        </div>
      </div>
    </div>
  );
};
