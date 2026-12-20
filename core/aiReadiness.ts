import type { AiEngineConfig, AiProviderId } from '../types';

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

export function isManagedProviderId(provider: AiProviderId): boolean {
  return provider === 'cosmaxis_omniroute' || provider === 'cosmaxis_gemini';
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
