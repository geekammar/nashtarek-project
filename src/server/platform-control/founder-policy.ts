// Internal founder-only service; no HTTP route or client-selected readiness.
import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import {isFreshFounderPrincipal,type FounderPrincipal} from '../auth/founder-principal.ts';
import {withWriteTransaction} from '../db/transaction.ts';
import {validatePolicyChange,type PlatformPolicy} from '../../modules/platform-control/verification-policy.ts';

const MAX_VERSION=2147483647;
const READINESS=Object.freeze({phoneVerifiedReady:false,guestPilotReady:false});
const POLICY_SELECT='SELECT version,buyer_mode AS "buyerMode",organizer_mode AS "organizerMode",guest_pilot_enabled AS "guestPilotEnabled",private_intake AS "privateIntake",public_intake AS "publicIntake" FROM platform_policy WHERE id=1';
type Failure={ok:false;reason:'FOUNDER_REQUIRED'|'REAUTH_REQUIRED'|'INVALID_INPUT'|'POLICY_UNAVAILABLE'|'VERSION_CONFLICT'|'VERSION_EXHAUSTED'|'PHONE_NOT_READY'|'GUEST_NOT_READY'|'GUEST_DISABLED'|'INVALID_POLICY'|'DB_UNAVAILABLE'};
type PolicyView={ok:true;policy:PlatformPolicy;readiness:typeof READINESS};
type UpdateResult=Failure|(PolicyView&{changed:boolean});
export type FounderPolicyChange=Readonly<Omit<PlatformPolicy,'version'>&{expectedVersion:number}>;
type AuditItem=Readonly<{fromVersion:number;toVersion:number;beforePolicy:PlatformPolicy;afterPolicy:PlatformPolicy;changedAt:string}>;
type AuditResult=Failure|{ok:true;items:AuditItem[];nextBeforeVersion:number|null};
const stale=Symbol('founder-authentication-expired');
const object=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value);
const version=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=1&&value<=MAX_VERSION;
const keys=['buyerMode','organizerMode','guestPilotEnabled','privateIntake','publicIntake'] as const;

// Copy into an exact allowlist before any await; callers cannot sneak in actor or readiness.
export function parseFounderPolicyChange(value:unknown):FounderPolicyChange|null {
  if(!object(value)||Object.keys(value).length!==6||!Object.hasOwn(value,'expectedVersion')||
    keys.some(key=>!Object.hasOwn(value,key)))return null;
  const {expectedVersion,buyerMode,organizerMode,guestPilotEnabled,privateIntake,publicIntake}=value;
  if(!version(expectedVersion)||(buyerMode!=='guest'&&buyerMode!=='account'&&buyerMode!=='phone')||
    (organizerMode!=='account'&&organizerMode!=='phone')||typeof guestPilotEnabled!=='boolean'||
    typeof privateIntake!=='boolean'||typeof publicIntake!=='boolean')return null;
  return {expectedVersion,buyerMode,organizerMode,guestPilotEnabled,privateIntake,publicIntake};
}
function decodePolicy(value:unknown):PlatformPolicy|null {
  if(!object(value)||Object.keys(value).length!==6||!Object.hasOwn(value,'version'))return null;
  const {version:storedVersion,...fields}=value;
  const parsed=parseFounderPolicyChange({...fields,expectedVersion:storedVersion});
  if(!parsed||(parsed.buyerMode==='guest'&&!parsed.guestPilotEnabled))return null;
  const {expectedVersion,...policy}=parsed;
  return {version:expectedVersion,...policy};
}
function checkFresh(principal:FounderPrincipal){
  if(!isFreshFounderPrincipal(principal))throw stale;
}
const failure=(error:unknown):Failure=>({ok:false,reason:error===stale?'REAUTH_REQUIRED':'DB_UNAVAILABLE'});
const view=(policy:PlatformPolicy):PolicyView=>({ok:true,policy,readiness:READINESS});
const fingerprint=(p:FounderPrincipal)=>createHash('sha256').update('nashtarek:founder-policy:v1:').update(JSON.stringify([p.provider,p.subject])).digest('hex');

export async function readFounderPolicy(pool:Pool,principal:unknown):Promise<PolicyView|Failure>{
  if(!isFreshFounderPrincipal(principal))return {ok:false,reason:'FOUNDER_REQUIRED'};
  try {
    return await withWriteTransaction<PolicyView|Failure>(pool,async client=>{
      const {rows}=await client.query(POLICY_SELECT+' FOR SHARE');
      checkFresh(principal);
      const policy=decodePolicy(rows[0]);
      return policy?view(policy):{ok:false,reason:'POLICY_UNAVAILABLE'};
    });
  }catch(error){return failure(error);}
}

export async function updateFounderPolicy(pool:Pool,principal:unknown,input:unknown):Promise<UpdateResult>{
  if(!isFreshFounderPrincipal(principal))return {ok:false,reason:'FOUNDER_REQUIRED'};
  const change=parseFounderPolicyChange(input);
  if(!change)return {ok:false,reason:'INVALID_INPUT'};
  try {
    return await withWriteTransaction<UpdateResult>(pool,async client=>{
      // Exclusive policy lock serializes changes with existing buyer/organizer FOR SHARE gates.
      const {rows}=await client.query(POLICY_SELECT+' FOR UPDATE');
      checkFresh(principal);
      const current=decodePolicy(rows[0]);
      if(!current)return {ok:false,reason:'POLICY_UNAVAILABLE'};
      if(current.version!==change.expectedVersion)return {ok:false,reason:'VERSION_CONFLICT'};
      if(keys.every(key=>current[key]===change[key]))return {...view(current),changed:false};
      if(current.version===MAX_VERSION)return {ok:false,reason:'VERSION_EXHAUSTED'};
      const {expectedVersion,...fields}=change;
      const proposed:PlatformPolicy={version:expectedVersion+1,...fields};
      const decision=validatePolicyChange(current,proposed,READINESS);
      if(!decision.allowed)return {ok:false,reason:decision.reason};
      // B09 persists verified-account commitments only. Do not claim guest is ready.
      if(proposed.buyerMode==='guest'||proposed.guestPilotEnabled)return {ok:false,reason:'GUEST_NOT_READY'};
      checkFresh(principal);
      // One SQL statement + transaction: if append fails, policy update rolls back too.
      const saved=await client.query(`WITH changed AS (
        UPDATE platform_policy SET version=$2,buyer_mode=$3,organizer_mode=$4,
          guest_pilot_enabled=$5,private_intake=$6,public_intake=$7,updated_at=clock_timestamp()
        WHERE id=1 AND version=$1 RETURNING updated_at
      )
      INSERT INTO platform_policy_audit (from_version,to_version,before_policy,after_policy,actor_fingerprint,changed_at)
      SELECT $1,$2,$8::jsonb,$9::jsonb,$10,updated_at FROM changed RETURNING to_version`,
      [current.version,proposed.version,proposed.buyerMode,proposed.organizerMode,proposed.guestPilotEnabled,
        proposed.privateIntake,proposed.publicIntake,JSON.stringify(current),JSON.stringify(proposed),fingerprint(principal)]);
      if(saved.rowCount!==1)throw new Error('Policy update not recorded');
      // If MFA elapsed during the statement, throw rather than return: rollback both rows.
      checkFresh(principal);
      return {...view(proposed),changed:true};
    });
  }catch(error){return failure(error);}
}

export async function listFounderPolicyAudit(pool:Pool,principal:unknown,beforeVersion:unknown=null,limit:unknown=20):Promise<AuditResult>{
  if(!isFreshFounderPrincipal(principal))return {ok:false,reason:'FOUNDER_REQUIRED'};
  if((beforeVersion!==null&&!version(beforeVersion))||typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1||limit>50)
    return {ok:false,reason:'INVALID_INPUT'};
  try {
    return await withWriteTransaction<AuditResult>(pool,async client=>{
      const {rows}=await client.query<{from_version:number;to_version:number;before_policy:unknown;after_policy:unknown;changed_at:Date}>(
        'SELECT from_version,to_version,before_policy,after_policy,changed_at FROM platform_policy_audit WHERE ($1::integer IS NULL OR to_version<$1) ORDER BY to_version DESC LIMIT $2',[beforeVersion,limit+1]);
      checkFresh(principal);
      const items=rows.slice(0,limit).map(row=>{
        const beforePolicy=decodePolicy(row.before_policy),afterPolicy=decodePolicy(row.after_policy);
        if(!beforePolicy||!afterPolicy||beforePolicy.version!==row.from_version||afterPolicy.version!==row.to_version||row.to_version!==row.from_version+1)
          throw new Error('Invalid policy audit');
        return {fromVersion:row.from_version,toVersion:row.to_version,beforePolicy,afterPolicy,changedAt:row.changed_at.toISOString()};
      });
      return {ok:true,items,nextBeforeVersion:rows.length>limit?items[items.length-1].toVersion:null};
    });
  }catch(error){return failure(error);}
}
