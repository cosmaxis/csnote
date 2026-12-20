import type { AiEngineConfig, AiProviderId, AiReviewProposal, Note } from '../types';

export interface AiCapabilities {
  loaded: boolean;
  managedAccess: boolean;
  managedOmnirouteReady: boolean;
  managedGeminiReady: boolean;
  managedReady: boolean;
}

export const DEFAULT_AI_CAPABILITIES: AiCapabilities = {
  loaded: false,
  managedAccess: false,
  managedOmnirouteReady: false,
  managedGeminiReady: false,
  managedReady: false,
};

export type AiSetupReason =
  | 'disabled'
  | 'auth_required'
  | 'managed_restricted'
  | 'managed_unavailable'
  | 'byok_key_missing'
  | 'custom_url_missing';

export interface AiReadinessResult {
  ready: boolean;
  reason?: AiSetupReason;
}

export type PendingAiAction =
  | {
      type: 'analyze_note';
      note: Note;
      quiet: boolean;
      instruction?: string;
    }
  | {
      type: 'refine_proposal';
      proposal: AiReviewProposal;
      instruction: string;
    }
  | {
      type: 'scan_raw';
    }
  | {
      type: 'open_command_palette';
    };

export interface PendingAiActionHandlers {
  analyzeNote: (
    note: Note,
    quiet: boolean,
    instruction: string | undefined,
    configOverride: AiEngineConfig
  ) => void;
  refineProposal: (
    proposal: AiReviewProposal,
    instruction: string,
    configOverride: AiEngineConfig
  ) => void;
  scanRaw: (configOverride: AiEngineConfig) => void;
  openCommandPalette: () => void;
}

export function isManagedProviderId(provider: AiProviderId): boolean {
  return provider === 'cosmaxis_omniroute' || provider === 'cosmaxis_gemini';
}

export function sanitizeAiConfig(config: AiEngineConfig): AiEngineConfig {
  if (isManagedProviderId(config.provider) && config.byokKey !== undefined) {
    return { ...config, byokKey: undefined };
  }
  return config;
}

export function reconcileAiConfigForCapabilities(
  prev: AiEngineConfig,
  caps: AiCapabilities
): AiEngineConfig {
  if (!caps.loaded) {
    return sanitizeAiConfig(prev);
  }

  if (caps.managedAccess && caps.managedReady) {
    if (!isManagedProviderId(prev.provider) && prev.byokKey?.trim()) {
      return prev;
    }
    if (caps.managedOmnirouteReady) {
      if (
        prev.provider === 'cosmaxis_gemini' ||
        (prev.provider === 'custom_byop' && !prev.customBaseUrl?.trim()) ||
        prev.provider === 'openai'
      ) {
        return { ...prev, provider: 'cosmaxis_omniroute', model: 'pro', byokKey: undefined };
      }
    } else if (caps.managedGeminiReady && prev.provider === 'cosmaxis_omniroute') {
      return {
        ...prev,
        provider: 'cosmaxis_gemini',
        model: 'gemini-4-hydrogen',
        byokKey: undefined,
      };
    }
    return sanitizeAiConfig(prev);
  }

  if (!caps.managedAccess) {
    if (isManagedProviderId(prev.provider)) {
      return { ...prev, provider: 'openai', model: 'gpt-4o-mini', byokKey: undefined };
    }
    return prev;
  }

  return sanitizeAiConfig(prev);
}

export function dispatchPendingAiAction(
  action: PendingAiAction,
  nextConfig: AiEngineConfig,
  handlers: PendingAiActionHandlers
): void {
  switch (action.type) {
    case 'analyze_note':
      handlers.analyzeNote(action.note, action.quiet, action.instruction, nextConfig);
      return;
    case 'refine_proposal':
      handlers.refineProposal(action.proposal, action.instruction, nextConfig);
      return;
    case 'scan_raw':
      handlers.scanRaw(nextConfig);
      return;
    case 'open_command_palette':
      handlers.openCommandPalette();
      return;
  }
}

export function getAiReadiness(params: {
  config: AiEngineConfig;
  signedIn: boolean;
  capabilities: AiCapabilities;
}): AiReadinessResult {
  const { config, signedIn, capabilities } = params;
  if (!config.enabled) {
    return { ready: false, reason: 'disabled' };
  }
  if (!signedIn) {
    return { ready: false, reason: 'auth_required' };
  }

  if (isManagedProviderId(config.provider)) {
    // While capabilities are still loading right after sign-in, let the server enforce access
    // rather than prematurely blocking a verified admin.
    if (!capabilities.loaded) {
      return { ready: true };
    }
    if (!capabilities.managedAccess) {
      return { ready: false, reason: 'managed_restricted' };
    }
    if (config.provider === 'cosmaxis_omniroute' && !capabilities.managedOmnirouteReady) {
      return { ready: false, reason: 'managed_unavailable' };
    }
    if (
      config.provider === 'cosmaxis_gemini' &&
      !capabilities.managedGeminiReady &&
      !capabilities.managedOmnirouteReady
    ) {
      return { ready: false, reason: 'managed_unavailable' };
    }
    return { ready: true };
  }

  if (config.provider === 'custom_byop' && !config.customBaseUrl?.trim()) {
    return { ready: false, reason: 'custom_url_missing' };
  }
  if (!config.byokKey?.trim()) {
    return { ready: false, reason: 'byok_key_missing' };
  }
  return { ready: true };
}

export function mapAiErrorCodeToSetupReason(code?: string): AiSetupReason | null {
  switch (code) {
    case 'AUTH_REQUIRED':
      return 'auth_required';
    case 'MANAGED_AI_RESTRICTED':
      return 'managed_restricted';
    case 'MANAGED_AI_UNAVAILABLE':
      return 'managed_unavailable';
    case 'AI_SETUP_REQUIRED':
      return 'byok_key_missing';
    default:
      return null;
  }
}
