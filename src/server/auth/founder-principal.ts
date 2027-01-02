// Internal server boundary. The only production verifier is the Firebase Admin adapter.
import {extractBearer} from './principal.ts';

export const FOUNDER_FRESHNESS_SECONDS = 300;
export type FounderPrincipal = Readonly<{kind:'founder';provider:string;subject:string}>;
export type FounderAuthenticationResult =
  | {ok:true;principal:FounderPrincipal}
  | {ok:false;reason:'AUTH_REQUIRED'|'AUTH_REJECTED'|'AUTH_UNAVAILABLE'|'FOUNDER_REQUIRED'|'MFA_REQUIRED'|'REAUTH_REQUIRED'};

type FounderConfig = Readonly<{projectId:string|undefined;founderUid:string|undefined}>;
type Verify = (token:string)=>Promise<unknown>;
type Clock = ()=>number;
const secondsNow=()=>Math.floor(Date.now()/1000);
const minted = new WeakMap<object,{authTime:number;issuedAt:number;expiresAt:number}>();
const record=(value:unknown):value is Record<string,unknown> =>
  typeof value==='object'&&value!==null&&!Array.isArray(value);
const epoch=(value:unknown):value is number =>
  typeof value==='number'&&Number.isSafeInteger(value)&&value>0;

// Recheck immediately before privileged effects, including after waiting for DB locks.
// A serialized or structurally forged principal never has the capability.
export function isFreshFounderPrincipal(principal:unknown, nowSeconds=secondsNow()):principal is FounderPrincipal {
  if(!record(principal)||!epoch(nowSeconds))return false;
  const evidence=minted.get(principal);
  return !!evidence&&nowSeconds>=evidence.issuedAt&&nowSeconds-evidence.authTime<=FOUNDER_FRESHNESS_SECONDS&&nowSeconds<evidence.expiresAt;
}

export async function authenticateFounderToken(
  header:string|null, config:FounderConfig, verify:Verify, clock:Clock=secondsNow,
):Promise<FounderAuthenticationResult> {
  const token=extractBearer(header);
  if(!token)return {ok:false,reason:header?'AUTH_REJECTED':'AUTH_REQUIRED'};
  const {projectId,founderUid}=config;
  if(typeof projectId!=='string'||!projectId||projectId.trim()!==projectId||/\s/.test(projectId)||
    typeof founderUid!=='string'||!founderUid||founderUid.trim()!==founderUid||founderUid.length>128)
    return {ok:false,reason:'AUTH_UNAVAILABLE'};
  let claims:unknown;
  let now:number;
  try {claims=await verify(token);now=clock();}catch{return {ok:false,reason:'AUTH_REJECTED'};}
  if(!epoch(now))return {ok:false,reason:'AUTH_UNAVAILABLE'};
  if(!record(claims)||claims.aud!==projectId||claims.iss!=='https://securetoken.google.com/'+projectId||
    typeof claims.uid!=='string'||!claims.uid.trim()||claims.uid.length>128)
    return {ok:false,reason:'AUTH_REJECTED'};
  const firebase=claims.firebase;
  if(!record(firebase)||firebase.tenant!==undefined||
    (firebase.sign_in_provider!=='google.com'&&firebase.sign_in_provider!=='password'))
    return {ok:false,reason:'AUTH_REJECTED'};
  // No role or email allowlist, account evidence, or custom claim can grant founder access.
  if(claims.uid!==founderUid)return {ok:false,reason:'FOUNDER_REQUIRED'};
  if(claims.email_verified!==true||typeof claims.email!=='string'||!claims.email.trim())
    return {ok:false,reason:'AUTH_REJECTED'};
  const {auth_time:authTime,iat,exp}=claims;
  if(!epoch(authTime)||!epoch(iat)||!epoch(exp)||authTime>iat||iat>now||exp<=now||exp<=iat)
    return {ok:false,reason:'AUTH_REJECTED'};
  // Require actual second-factor sign-in evidence, not enrollment or a client flag.
  // TOTP only for this privileged account; buyer phone readiness remains independent.
  if(firebase.sign_in_second_factor!=='totp'||
    typeof firebase.second_factor_identifier!=='string'||!firebase.second_factor_identifier.trim())
    return {ok:false,reason:'MFA_REQUIRED'};
  if(now-authTime>FOUNDER_FRESHNESS_SECONDS)return {ok:false,reason:'REAUTH_REQUIRED'};
  const principal:FounderPrincipal=Object.freeze({kind:'founder',provider:'firebase:'+projectId,subject:founderUid});
  minted.set(principal,{authTime,issuedAt:iat,expiresAt:exp});
  return {ok:true,principal};
}
