// Pure domain policy. The persisted version and trusted evidence MUST come from the server.
// This module alone does not authenticate a user, authorize a founder, or persist settings.
export type VerificationMode = 'guest' | 'account' | 'phone';
export type GroupVisibility = 'private' | 'public';
export type Action = 'commit' | 'organize';
export type IdentityEvidence =
  | { kind: 'anonymous' }
  | { kind: 'account'; verifiedEmail: boolean; verifiedPhone: boolean };
export type PlatformPolicy = Readonly<{
  version: number;
  buyerMode: VerificationMode;
  organizerMode: 'account' | 'phone';
  guestPilotEnabled: boolean;
  privateIntake: boolean;
  publicIntake: boolean;
}>;
export const INITIAL_POLICY: PlatformPolicy = Object.freeze({
  version: 1, buyerMode: 'account', organizerMode: 'account',
  guestPilotEnabled: false, privateIntake: false, publicIntake: false,
});
export type Decision =
  | { allowed: true; required: VerificationMode; policyVersion: number }
  | { allowed: false; reason: 'POLICY_UNAVAILABLE' | 'INTAKE_CLOSED' | 'GUEST_DISABLED' | 'ACCOUNT_REQUIRED' | 'PHONE_REQUIRED' };
export function decideNewAction(
  policy: PlatformPolicy | null,
  visibility: GroupVisibility,
  action: Action,
  identity: IdentityEvidence | null,
): Decision {
  if (!policy || !Number.isSafeInteger(policy.version) || policy.version < 1 ||
    !['guest','account','phone'].includes(policy.buyerMode) ||
    !['account','phone'].includes(policy.organizerMode) ||
    [policy.guestPilotEnabled, policy.privateIntake, policy.publicIntake].some(v => typeof v !== 'boolean')) {
    return { allowed: false, reason: 'POLICY_UNAVAILABLE' };
  }
  if (action === 'commit' && !(visibility === 'private' ? policy.privateIntake : policy.publicIntake))
    return { allowed: false, reason: 'INTAKE_CLOSED' };
  let required: VerificationMode = action === 'organize' ? policy.organizerMode : policy.buyerMode;
  if (visibility === 'public' && required === 'guest') required = 'account';
  if (required === 'guest' && !policy.guestPilotEnabled)
    return { allowed: false, reason: 'GUEST_DISABLED' };
  if (required === 'phone' && !(identity?.kind === 'account' && identity.verifiedPhone === true))
    return { allowed: false, reason: 'PHONE_REQUIRED' };
  if (required === 'account' && !(identity?.kind === 'account' && (identity.verifiedEmail === true || identity.verifiedPhone === true)))
    return { allowed: false, reason: 'ACCOUNT_REQUIRED' };
  if (required === 'guest' && !identity)
    return { allowed: false, reason: 'ACCOUNT_REQUIRED' }; // issue anonymous session first
  return { allowed: true, required, policyVersion: policy.version };
}

export type ProviderReadiness = Readonly<{ phoneVerifiedReady: boolean }>;
export type PolicyChangeDecision = { allowed: true } | { allowed: false; reason: 'INVALID_POLICY' | 'VERSION_CONFLICT' | 'PHONE_NOT_READY' | 'GUEST_DISABLED' };
// Caller must authorize founder + fresh MFA, lock the persisted record, supply server-only readiness,
// and persist + audit atomically. This is only the pure validation of a proposed policy change.
export function validatePolicyChange(current: PlatformPolicy, proposed: PlatformPolicy, readiness: ProviderReadiness): PolicyChangeDecision {
  if (!Number.isSafeInteger(proposed.version) || proposed.version !== current.version + 1)
    return { allowed: false, reason: 'VERSION_CONFLICT' };
  if (!['guest','account','phone'].includes(proposed.buyerMode) ||
      !['account','phone'].includes(proposed.organizerMode) ||
      [proposed.guestPilotEnabled,proposed.privateIntake,proposed.publicIntake].some(v => typeof v !== 'boolean'))
    return { allowed: false, reason: 'INVALID_POLICY' };
  if ((proposed.buyerMode === 'phone' || proposed.organizerMode === 'phone') && readiness.phoneVerifiedReady !== true)
    return { allowed: false, reason: 'PHONE_NOT_READY' };
  if (proposed.buyerMode === 'guest' && !proposed.guestPilotEnabled)
    return { allowed: false, reason: 'GUEST_DISABLED' };
  return { allowed: true };
}
