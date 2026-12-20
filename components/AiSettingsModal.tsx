import React, { useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  LogIn,
  Power,
  Server,
  Shield,
  SlidersHorizontal,
  Terminal,
  Wifi,
  X,
  AlertCircle,
} from 'lucide-react';
import { AiEngineConfig, AiProviderId } from '../types';
import { AiCapabilities, isManagedProviderId } from '../core/aiReadiness';
import { AiConnectionTestResult, testAiConnectionViaApi } from '../services/aiClient';
import {
  AndroidLogo,
  AppleLogo,
  LinuxLogo,
  ProviderLogo,
  RustLogo,
  WindowsLogo,
} from './BrandIcons';

interface AiSettingsModalProps {
  isOpen: boolean;
  initialTab?: 'engine' | 'cli';
  config: AiEngineConfig;
  signedIn: boolean;
  accountEmail?: string;
  capabilities: AiCapabilities;
  onSignIn?: () => void;
  onChangeConfig: (next: AiEngineConfig) => void;
  onClose: () => void;
}

interface ProviderCatalogItem {
  id: AiProviderId;
  name: string;
  subtitle: string;
  defaultModel: string;
  models: string[];
  managed: boolean;
  endpointLabel?: string;
}

const PROVIDER_CATALOG: ProviderCatalogItem[] = [
  {
    id: 'cosmaxis_omniroute',
    name: 'Cosmaxis OmniRoute',
    subtitle: 'Cosmaxis-hosted smart router · Server-managed credentials only',
    defaultModel: 'pro',
    models: ['pro', 'fast', 'reasoning'],
    managed: true,
    endpointLabel: 'https://omniroute.cosmaxis.com/v1',
  },
  {
    id: 'cosmaxis_gemini',
    name: 'Cosmaxis Managed Gemini',
    subtitle: 'Server-side Gemini proxy · Zero client key required',
    defaultModel: 'gemini-4-hydrogen',
    models: ['gemini-4-hydrogen'],
    managed: true,
  },
  {
    id: 'openai',
    name: 'OpenAI (BYOK)',
    subtitle: 'Bring your own OpenAI API key · Session-only memory',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'o3-mini'],
    managed: false,
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude (BYOK)',
    subtitle: 'Bring your own Anthropic API key · Session-only memory',
    defaultModel: 'claude-3-5-sonnet-latest',
    models: ['claude-3-5-sonnet-latest', 'claude-3-5-haiku-latest'],
    managed: false,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter (BYOK)',
    subtitle: 'Route to any open or frontier model via your own key',
    defaultModel: 'openai/gpt-4o-mini',
    models: [
      'openai/gpt-4o-mini',
      'anthropic/claude-3.5-sonnet',
      'meta-llama/llama-3.3-70b-instruct',
    ],
    managed: false,
  },
  {
    id: 'custom_byop',
    name: 'Custom Provider (BYOP)',
    subtitle: 'Any HTTPS OpenAI-compatible endpoint (Groq, DeepSeek, LiteLLM, vLLM)',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini'],
    managed: false,
  },
];

const MANAGED_PROVIDERS = PROVIDER_CATALOG.filter((p) => p.managed);
const BYOK_PROVIDERS = PROVIDER_CATALOG.filter((p) => !p.managed);

const CLI_SNIPPETS = [
  {
    label: 'Sub-ms CLI fuzzy search across local vault',
    cmd: 'lattis search "gatewy cat:architecture pq:sealed" --json',
  },
  {
    label: 'Capture brain-dump from terminal & queue AI triage',
    cmd: 'lattis capture "migrate auth tokens before friday" --queue-ai',
  },
  {
    label: 'Seal local workspace with ML-KEM-768 & anchor Starknet root',
    cmd: 'lattis vault seal --pq ml-kem-768 && lattis strk anchor --paymaster',
  },
  {
    label: 'Live REST API: analyze via BYOK OpenAI (authenticated Bearer token)',
    cmd: `curl -X POST https://notes.cosmaxis.com/api/ai/analyze \\
  -H "Authorization: Bearer YOUR_FIREBASE_ID_TOKEN" \\
  -H "Content-Type: application/json" \\
  -H "x-ai-provider: openai" \\
  -H "x-ai-model: gpt-4o-mini" \\
  -H "x-ai-key: YOUR_OPENAI_API_KEY" \\
  -d '{"title":"Sync Notes","content":"fix api latency","instruction":"Convert to bullet checklist"}'`,
  },
];

export const AiSettingsModal: React.FC<AiSettingsModalProps> = ({
  isOpen,
  initialTab = 'engine',
  config,
  signedIn,
  accountEmail,
  capabilities,
  onSignIn,
  onChangeConfig,
  onClose,
}) => {
  const [tab, setTab] = useState<'engine' | 'cli'>(initialTab);
  const [showKey, setShowKey] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiConnectionTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setTab(initialTab);
      setTestResult(null);
      setTestError(null);
    }
  }, [isOpen, initialTab]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const selectedMeta =
    PROVIDER_CATALOG.find((p) => p.id === config.provider) || PROVIDER_CATALOG[0];
  const isManagedSelected = isManagedProviderId(config.provider);
  const selectedManagedReady =
    config.provider === 'cosmaxis_omniroute'
      ? capabilities.managedOmnirouteReady
      : capabilities.managedGeminiReady || capabilities.managedOmnirouteReady;

  const handleSelectProvider = (provider: AiProviderId) => {
    const meta = PROVIDER_CATALOG.find((p) => p.id === provider)!;
    setTestResult(null);
    setTestError(null);
    onChangeConfig({
      ...config,
      provider,
      model: meta.defaultModel,
      ...(provider !== config.provider ? { byokKey: undefined } : {}),
    });
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const res = await testAiConnectionViaApi(config);
      setTestResult(res);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Connection test failed.');
    } finally {
      setTesting(false);
    }
  };

  const copyCmd = (cmd: string, idx: number) => {
    void navigator.clipboard?.writeText(cmd);
    setCopiedIdx(idx);
    setTimeout(() => setCopiedIdx(null), 1600);
  };

  const renderProviderCard = (p: ProviderCatalogItem) => {
    const active = config.provider === p.id;
    const managedReady =
      p.id === 'cosmaxis_omniroute'
        ? capabilities.managedOmnirouteReady
        : capabilities.managedGeminiReady || capabilities.managedOmnirouteReady;
    return (
      <button
        key={p.id}
        type="button"
        onClick={() => handleSelectProvider(p.id)}
        className={`text-left p-3.5 rounded-xl border transition-all cursor-pointer ${
          active
            ? 'bg-[var(--accent-muted)]/60 border-[var(--accent-primary)]'
            : 'bg-[var(--bg-canvas)] border-[var(--border-default)] hover:border-[var(--border-strong)]'
        }`}
      >
        <div className="flex items-center justify-between gap-2 mb-1.5">
          <div className="flex items-center gap-2 min-w-0">
            <ProviderLogo provider={p.id} size={18} />
            <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
              {p.name}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {p.managed && (
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-medium inline-flex items-center gap-1 ${
                  capabilities.managedAccess && managedReady
                    ? 'bg-[var(--status-success-muted)] text-[var(--semantic-success)]'
                    : capabilities.managedAccess
                      ? 'bg-amber-500/15 text-[var(--semantic-warning)]'
                      : 'bg-[var(--bg-raised)] text-[var(--text-tertiary)]'
                }`}
              >
                {!capabilities.managedAccess && <Lock size={9} />}
                {capabilities.managedAccess && managedReady
                  ? 'Admin Active'
                  : capabilities.managedAccess
                    ? 'Server Pending'
                    : 'Admin Only'}
              </span>
            )}
            {active && <Check size={14} className="text-[var(--accent-primary)]" />}
          </div>
        </div>
        <p className="text-[11px] text-[var(--text-secondary)] leading-snug">{p.subtitle}</p>
      </button>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-strong)] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <SlidersHorizontal size={17} className="text-[var(--accent-primary)]" />
            <h2 className="font-display text-base font-semibold text-[var(--text-primary)]">
              AI Engine, BYOK / BYOP &amp; Developer CLI/API
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-raised)] cursor-pointer"
            aria-label="Close settings modal"
          >
            <X size={16} />
          </button>
        </div>

        {/* Tab Bar */}
        <div className="px-5 pt-3 border-b border-[var(--border-subtle)] flex items-center gap-4">
          <button
            type="button"
            onClick={() => setTab('engine')}
            className={`pb-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer flex items-center gap-1.5 ${
              tab === 'engine'
                ? 'border-[var(--accent-primary)] text-[var(--text-primary)]'
                : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <Power size={13} />
            <span>AI Control &amp; Providers</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('cli')}
            className={`pb-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer flex items-center gap-1.5 ${
              tab === 'cli'
                ? 'border-[var(--accent-primary)] text-[var(--text-primary)]'
                : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <Terminal size={13} />
            <span>Native CLI &amp; REST API</span>
          </button>
        </div>

        <div className="p-5 max-h-[74vh] overflow-y-auto space-y-5">
          {tab === 'engine' ? (
            <>
              {/* Master AI Enable / Complete Disable Switch */}
              <div className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-default)] flex items-center justify-between gap-4">
                <div className="space-y-0.5">
                  <p className="text-sm font-semibold text-[var(--text-primary)]">
                    {config.enabled
                      ? 'AI Intelligence Enabled'
                      : 'AI Completely Disabled (Offline Local Mode)'}
                  </p>
                  <p className="text-xs text-[var(--text-secondary)]">
                    {config.enabled
                      ? 'Grammar review, auto-categorization, refinement instructions, and Workspace Q&A are active.'
                      : 'Zero AI network calls will be made. Local sub-ms search, auto code-blocks, word auto-suggest, PQ Vault, and OTP sharing remain 100% active.'}
                  </p>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={config.enabled}
                  onClick={() => onChangeConfig({ ...config, enabled: !config.enabled })}
                  className={`relative shrink-0 w-12 h-7 rounded-full transition-colors cursor-pointer ${
                    config.enabled ? 'bg-[var(--accent-primary)]' : 'bg-[var(--bg-overlay)]'
                  }`}
                >
                  <span
                    className={`absolute top-1 left-1 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                      config.enabled ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              {/* Provider Selector */}
              <div className={`space-y-4 ${!config.enabled ? 'opacity-45 pointer-events-none' : ''}`}>
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                      Bring Your Own Provider (BYOK / BYOP)
                    </h3>
                    <span className="text-[11px] text-[var(--text-tertiary)]">
                      Available to all signed-in users
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {BYOK_PROVIDERS.map(renderProviderCard)}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-tertiary)] flex items-center gap-1.5">
                      <Server size={12} />
                      <span>Cosmaxis Managed Infrastructure</span>
                    </h3>
                    <span className="text-[11px] text-[var(--text-tertiary)]">
                      Server-managed · Authorized admins
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {MANAGED_PROVIDERS.map(renderProviderCard)}
                  </div>
                </div>

                {/* Selected Provider Configuration & Live Connectivity Test */}
                <div className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] space-y-3">
                  {selectedMeta.endpointLabel && (
                    <div className="text-[11px] font-mono text-[var(--text-tertiary)] flex flex-wrap items-center justify-between gap-2">
                      <span>Endpoint: {selectedMeta.endpointLabel}</span>
                      {isManagedSelected && capabilities.managedAccess && selectedManagedReady && (
                        <span className="text-[var(--semantic-success)] font-sans font-medium">
                          Admin access active · Zero client setup
                        </span>
                      )}
                    </div>
                  )}

                  {config.provider === 'custom_byop' && (
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-[var(--text-secondary)]">
                        Custom OpenAI-Compatible Base URL (HTTPS)
                      </label>
                      <input
                        type="url"
                        value={config.customBaseUrl || ''}
                        onChange={(e) =>
                          onChangeConfig({ ...config, customBaseUrl: e.target.value })
                        }
                        placeholder="https://api.groq.com/openai/v1"
                        className="w-full h-9 px-3 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-default)] focus:border-[var(--accent-primary)] text-xs font-mono text-[var(--text-primary)] outline-none"
                      />
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-[var(--text-secondary)]">
                        Model Name
                      </label>
                      {config.provider === 'cosmaxis_omniroute' ||
                      config.provider === 'openrouter' ||
                      config.provider === 'custom_byop' ? (
                        <input
                          type="text"
                          value={config.model}
                          onChange={(e) =>
                            onChangeConfig({ ...config, model: e.target.value })
                          }
                          placeholder={selectedMeta.defaultModel}
                          className="w-full h-9 px-3 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-default)] focus:border-[var(--accent-primary)] text-xs font-mono text-[var(--text-primary)] outline-none"
                        />
                      ) : (
                        <select
                          value={config.model}
                          onChange={(e) => onChangeConfig({ ...config, model: e.target.value })}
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

                    {!isManagedSelected ? (
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-[var(--text-secondary)]">
                          {config.provider === 'custom_byop'
                            ? 'Provider API Key (session memory)'
                            : `Your ${selectedMeta.name.split(' ')[0]} API Key`}
                        </label>
                        <div className="relative">
                          <input
                            type={showKey ? 'text' : 'password'}
                            placeholder="sk-..."
                            value={config.byokKey || ''}
                            onChange={(e) =>
                              onChangeConfig({ ...config, byokKey: e.target.value })
                            }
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
                    ) : (
                      <div className="flex items-end">
                        <div className="w-full p-2.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] space-y-1">
                          {!signedIn ? (
                            <div className="flex items-center justify-between gap-2">
                              <span>Sign in with an admin account to check managed access.</span>
                              {onSignIn && (
                                <button
                                  type="button"
                                  onClick={onSignIn}
                                  className="px-2 py-1 rounded bg-[var(--accent-primary)] text-[var(--content-on-accent)] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
                                >
                                  <LogIn size={11} />
                                  <span>Sign in</span>
                                </button>
                              )}
                            </div>
                          ) : capabilities.managedAccess && selectedManagedReady ? (
                            <p className="text-[var(--semantic-success)] font-medium">
                              Authorized admin ({accountEmail}) · Ready via server-side credentials
                            </p>
                          ) : capabilities.managedAccess ? (
                            <p className="text-[var(--semantic-warning)]">
                              Admin verified ({accountEmail}) · Managed credentials are not configured on this server yet.
                            </p>
                          ) : (
                            <div className="flex items-center justify-between gap-2">
                              <span>Reserved for workspace admins. Pick a BYOK/BYOP provider above.</span>
                              <button
                                type="button"
                                onClick={() => handleSelectProvider('openai')}
                                className="px-2 py-1 rounded bg-[var(--accent-muted)] text-[var(--accent-primary)] text-[11px] font-semibold cursor-pointer shrink-0"
                              >
                                Use BYOK
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Live Connectivity Tester */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)]">
                    <div className="flex items-center gap-2 text-[11px] text-[var(--text-tertiary)]">
                      <Shield size={13} className="text-[var(--semantic-success)] shrink-0" />
                      <span>
                        {isManagedSelected
                          ? 'Managed Cosmaxis providers authenticate with your verified Google account and never accept browser API keys.'
                          : 'Keys stay in tab session storage (survives page refresh, clears when tab closes; never written to localStorage or server logs).'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleTestConnection()}
                      disabled={testing || (isManagedSelected && (!signedIn || !capabilities.managedAccess || !selectedManagedReady))}
                      className="h-8 px-3 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-strong)] text-xs font-medium text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-55 whitespace-nowrap"
                    >
                      {testing ? (
                        <Loader2 size={13} className="animate-spin text-[var(--accent-primary)]" />
                      ) : (
                        <Wifi size={13} className="text-[var(--accent-primary)]" />
                      )}
                      <span>{testing ? 'Testing…' : 'Test Connection'}</span>
                    </button>
                  </div>

                  {testResult && (
                    <div className="p-3 rounded-lg bg-[var(--status-success-muted)] border border-[var(--status-success)]/30 text-xs text-[var(--status-success)] space-y-1">
                      <div className="flex items-center gap-1.5 font-semibold">
                        <CheckCircle2 size={14} />
                        <span>
                          Connected · Model: {testResult.resolvedModel} ({testResult.latencyMs}ms)
                        </span>
                      </div>
                      <p className="font-mono text-[11px] opacity-90 truncate">
                        {testResult.preview}
                      </p>
                    </div>
                  )}

                  {testError && (
                    <div className="p-3 rounded-lg bg-[var(--status-danger-muted)] border border-[var(--status-danger)]/30 text-xs text-[var(--status-danger)] flex items-start gap-2">
                      <AlertCircle size={14} className="shrink-0 mt-0.5" />
                      <span>{testError}</span>
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-default)] flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                    <RustLogo size={17} className="text-[#e8ba72]" />
                    <span>Cosmaxis Lattis Native CLI &amp; Live REST API</span>
                  </div>
                  <p className="text-xs text-[var(--text-secondary)]">
                    REST endpoints are active now on this server. The native Rust <code className="font-mono">lattis</code> CLI binary ships in Phase 2 for macOS, Linux, and Windows.
                  </p>
                </div>
                <div className="flex items-center gap-2 text-[var(--text-tertiary)]">
                  <AppleLogo size={14} />
                  <LinuxLogo size={15} />
                  <WindowsLogo size={13} />
                  <AndroidLogo size={14} />
                </div>
              </div>

              <div className="space-y-2.5">
                {CLI_SNIPPETS.map((item, idx) => (
                  <div
                    key={item.label}
                    className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] overflow-hidden"
                  >
                    <div className="px-3.5 py-2 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[var(--text-secondary)]">
                        {item.label}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyCmd(item.cmd, idx)}
                        className="h-6 px-2 rounded bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-default)] text-[11px] text-[var(--text-primary)] flex items-center gap-1 cursor-pointer"
                      >
                        {copiedIdx === idx ? <Check size={11} /> : <Copy size={11} />}
                        <span>{copiedIdx === idx ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                    <pre className="p-3.5 font-mono text-xs text-[var(--accent-primary)] overflow-x-auto leading-relaxed">
                      {item.cmd}
                    </pre>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
