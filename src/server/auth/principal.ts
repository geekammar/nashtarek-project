// Server-side boundary contract; only an authenticated verifier may supply decoded claims.
import type { IdentityEvidence } from '../../modules/platform-control/verification-policy';

export type VerifiedPrincipal=Readonly<{
  provider: string;
  subject: string;
  evidence: IdentityEvidence;
}>;
export type AuthenticationResult =
  | {ok:true;principal:VerifiedPrincipal}
  | {ok:false;reason:'AUTH_REQUIRED'|'AUTH_REJECTED'|'AUTH_UNAVAILABLE'};

type VerifiedClaims=Readonly<{
  uid:unknown; aud:unknown; iss:unknown; email?:unknown; email_verified?:unknown;
  firebase?:{sign_in_provider?:unknown};
}>;
export type TokenVerifier=(token:string)=>Promise<VerifiedClaims>;

export function extractBearer(header:string|null):string|null {
  if(!header||header.length>16384)return null;
  // Compact signed JWT only. No query-string, cookies or decoded client-supplied claims.
  return /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(header)?.[1]??null;
}

export async function authenticateVerifiedToken(
  header:string|null, projectId:string, verify:TokenVerifier,
):Promise<AuthenticationResult> {
  const token=extractBearer(header);
  if(!token)return {ok:false,reason:header?'AUTH_REJECTED':'AUTH_REQUIRED'};
  if(!projectId.trim())return {ok:false,reason:'AUTH_UNAVAILABLE'};
  let claims:VerifiedClaims;
  try {claims=await verify(token);}catch{return {ok:false,reason:'AUTH_REJECTED'};}
  if(!claims||claims.aud!==projectId||claims.iss!=='https://securetoken.google.com/'+projectId
    ||typeof claims.uid!=='string'||!claims.uid.trim()||claims.uid.length>128)
    return {ok:false,reason:'AUTH_REJECTED'};
  const provider=claims.firebase?.sign_in_provider;
  if(provider!=='anonymous'&&provider!=='google.com'&&provider!=='password'&&provider!=='phone')
    return {ok:false,reason:'AUTH_REJECTED'};
  const evidence:IdentityEvidence=provider==='anonymous'
    ?{kind:'anonymous'}
    :{kind:'account',verifiedEmail:claims.email_verified===true&&typeof claims.email==='string'&&claims.email.trim().length>0,
      // Phone OTP and trusted phone evidence are deliberately disabled in this phase.
      verifiedPhone:false};
  return {ok:true,principal:{provider:'firebase:'+projectId,subject:claims.uid,evidence}};
}
