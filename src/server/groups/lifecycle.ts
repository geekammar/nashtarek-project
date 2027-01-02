import type {Pool,PoolClient} from 'pg';
import type {VerifiedPrincipal} from '../auth/principal';
import {findAccountLocked,validAccountPrincipal} from '../auth/accounts.ts';
import {withWriteTransaction} from '../db/transaction.ts';
import {decideNewAction,type GroupVisibility,type PlatformPolicy} from '../../modules/platform-control/verification-policy.ts';
import {evaluateClosing,type GroupStatus} from '../../modules/groups/group-rules.ts';

type Failure={ok:false;reason:'INVALID_INPUT'|'ACCOUNT_REQUIRED'|'ACCOUNT_DISABLED'|'GROUP_UNAVAILABLE'|'COMMITMENT_UNAVAILABLE'|'POLICY_UNAVAILABLE'|'PHONE_REQUIRED'|'STATUS_CONFLICT'|'TERMS_CHANGED'|'CUTOFF_REACHED'|'BEFORE_CUTOFF'|'DB_UNAVAILABLE'};
type GroupRow={id:string;organizer_id:string;visibility:GroupVisibility;status:GroupStatus};
type TermsRow={version:number;minimum_units:number;capacity_units:number;cutoff_at:Date;cutoff_exact:string};
type WithdrawalResult=Failure|{ok:true;commitmentId:string;status:'WITHDRAWN'};
type SupplierResult=Failure|{ok:true;groupId:string;termsVersion:number;available:boolean};
export type CloseGroupResult=Failure|{ok:true;groupId:string;status:'READY'|'FAILED';lockedUnits:number;failureReason?:'MINIMUM_NOT_REACHED'|'SUPPLIER_NOT_CONFIRMED'|'REVIEW_NOT_APPROVED'};
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const version=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0&&v<=2147483647;
async function currentTerms(client:PoolClient,id:string):Promise<TermsRow|undefined>{
  const {rows}=await client.query<TermsRow>(
    'SELECT t.version,t.minimum_units,t.capacity_units,t.cutoff_at,t.cutoff_at::text AS cutoff_exact FROM current_group_terms c JOIN group_terms t ON t.group_id=c.group_id AND t.version=c.version WHERE c.group_id=$1',[id]);
  return rows[0];
}

// Withdrawal uses owned commitment, not a still-valid invitation. No intake/policy
// requirement: stopping new orders must not remove the buyer's withdrawal window.
export async function withdrawCommitment(pool:Pool,principal:VerifiedPrincipal,input:Readonly<{groupId:string;commitmentId:string}>):Promise<WithdrawalResult>{
  if(!input||!uuid(input.groupId)||!uuid(input.commitmentId))return {ok:false,reason:'INVALID_INPUT'};
  if(!validAccountPrincipal(principal))return {ok:false,reason:'ACCOUNT_REQUIRED'};
  try{
    return await withWriteTransaction<WithdrawalResult>(pool,async client=>{
      const account=await findAccountLocked(client,principal);
      if(!account)return {ok:false,reason:'ACCOUNT_REQUIRED'};
      if(account.disabled_at!==null)return {ok:false,reason:'ACCOUNT_DISABLED'};
      const groups=await client.query<GroupRow>(
        'SELECT g.id,g.organizer_id,g.visibility,g.status FROM groups g WHERE g.id=$1 AND EXISTS (SELECT 1 FROM commitments c WHERE c.group_id=g.id AND c.id=$2 AND c.buyer_id=$3) FOR UPDATE OF g',
        [input.groupId,input.commitmentId,account.id]);
      const g=groups.rows[0];
      if(!g)return {ok:false,reason:'COMMITMENT_UNAVAILABLE'};
      const existing=await client.query<{status:string}>('SELECT status FROM commitments WHERE id=$1 AND group_id=$2 AND buyer_id=$3',[input.commitmentId,g.id,account.id]);
      if(!existing.rows[0])return {ok:false,reason:'COMMITMENT_UNAVAILABLE'};
      // A retry must not create a new withdrawal or overwrite terminal state.
      if(existing.rows[0].status==='WITHDRAWN')return {ok:true,commitmentId:input.commitmentId,status:'WITHDRAWN'};
      if(!['OPEN','PENDING_REVIEW','SUSPENDED'].includes(g.status)||!['CONFIRMED','RECONSENT_REQUIRED'].includes(existing.rows[0].status))return {ok:false,reason:'STATUS_CONFLICT'};
      const terms=await currentTerms(client,g.id);
      if(!terms)return {ok:false,reason:'GROUP_UNAVAILABLE'};
      const changed=await client.query(
        `WITH decision_time AS MATERIALIZED (SELECT clock_timestamp() AS chosen_at)
         UPDATE commitments c SET status='WITHDRAWN',updated_at=decision_time.chosen_at FROM decision_time
         WHERE c.id=$1 AND c.group_id=$2 AND c.buyer_id=$3 AND c.status IN ('CONFIRMED','RECONSENT_REQUIRED')
         AND decision_time.chosen_at<$4::timestamptz RETURNING c.id`,[input.commitmentId,g.id,account.id,terms.cutoff_exact]);
      if(changed.rowCount!==1)return {ok:false,reason:'CUTOFF_REACHED'};
      return {ok:true,commitmentId:input.commitmentId,status:'WITHDRAWN'};
    });
  }catch{return {ok:false,reason:'DB_UNAVAILABLE'};}
}

// Organizer's explicit availability attestation, tied to current terms. It
// does not publish, approve, close or verify the supplier independently.
export async function attestSupplierAvailability(pool:Pool,principal:VerifiedPrincipal,input:Readonly<{groupId:string;termsVersion:number;available:boolean}>):Promise<SupplierResult>{
  if(!input||!uuid(input.groupId)||!version(input.termsVersion)||typeof input.available!=='boolean')return {ok:false,reason:'INVALID_INPUT'};
  if(!validAccountPrincipal(principal))return {ok:false,reason:'ACCOUNT_REQUIRED'};
  try{
    return await withWriteTransaction<SupplierResult>(pool,async client=>{
      const account=await findAccountLocked(client,principal);
      if(!account)return {ok:false,reason:'ACCOUNT_REQUIRED'};
      if(account.disabled_at!==null)return {ok:false,reason:'ACCOUNT_DISABLED'};
      const policy=await client.query<PlatformPolicy>(
        'SELECT version,buyer_mode AS "buyerMode",organizer_mode AS "organizerMode",guest_pilot_enabled AS "guestPilotEnabled",private_intake AS "privateIntake",public_intake AS "publicIntake" FROM platform_policy WHERE id=1 FOR SHARE');
      const groups=await client.query<GroupRow>('SELECT id,organizer_id,visibility,status FROM groups WHERE id=$1 AND organizer_id=$2 FOR UPDATE',[input.groupId,account.id]);
      const g=groups.rows[0];
      if(!g)return {ok:false,reason:'GROUP_UNAVAILABLE'};
      const decision=decideNewAction(policy.rows[0]??null,g.visibility,'organize',principal.evidence);
      if(!decision.allowed)return {ok:false,reason:decision.reason==='PHONE_REQUIRED'?'PHONE_REQUIRED':decision.reason==='ACCOUNT_REQUIRED'?'ACCOUNT_REQUIRED':'POLICY_UNAVAILABLE'};
      if(!['OPEN','PENDING_REVIEW'].includes(g.status))return {ok:false,reason:'STATUS_CONFLICT'};
      const terms=await currentTerms(client,g.id);
      if(!terms)return {ok:false,reason:'GROUP_UNAVAILABLE'};
      if(terms.version!==input.termsVersion)return {ok:false,reason:'TERMS_CHANGED'};
      const changed=await client.query(
        `WITH decision_time AS MATERIALIZED (SELECT clock_timestamp() AS chosen_at)
         INSERT INTO supplier_confirmations (group_id,terms_version,organizer_id,available,confirmed_at)
         SELECT $1::uuid,$2::integer,$3::uuid,$4::boolean,chosen_at FROM decision_time WHERE chosen_at<$5::timestamptz
         ON CONFLICT (group_id,terms_version) DO UPDATE SET organizer_id=excluded.organizer_id,available=excluded.available,confirmed_at=excluded.confirmed_at
         RETURNING group_id`,[g.id,terms.version,account.id,input.available,terms.cutoff_exact]);
      if(changed.rowCount!==1)return {ok:false,reason:'CUTOFF_REACHED'};
      return {ok:true,groupId:g.id,termsVersion:terms.version,available:input.available};
    });
  }catch{return {ok:false,reason:'DB_UNAVAILABLE'};}
}

// Internal trusted worker boundary only. Never expose this directly as an
// unauthenticated HTTP operation. No scheduler or payment action here.
export async function closeGroupAtCutoff(pool:Pool,groupId:string):Promise<CloseGroupResult>{
  if(!uuid(groupId))return {ok:false,reason:'INVALID_INPUT'};
  try{
    return await withWriteTransaction<CloseGroupResult>(pool,async client=>{
      const groups=await client.query<GroupRow>('SELECT id,organizer_id,visibility,status FROM groups WHERE id=$1 FOR UPDATE',[groupId]);
      const g=groups.rows[0];
      if(!g)return {ok:false,reason:'GROUP_UNAVAILABLE'};
      if(g.status!=='OPEN')return {ok:false,reason:'STATUS_CONFLICT'};
      const t=await currentTerms(client,g.id);
      if(!t)return {ok:false,reason:'GROUP_UNAVAILABLE'};
      // Compare exact PostgreSQL timestamps, before JS Date millisecond conversion.
      const clock=await client.query<{now_at:Date;due:boolean}>(
        'WITH d AS MATERIALIZED (SELECT clock_timestamp() AS at) SELECT at AS now_at,at >= $1::timestamptz AS due FROM d',[t.cutoff_exact]);
      if(!clock.rows[0].due)return {ok:false,reason:'BEFORE_CUTOFF'};
      const counts=await client.query<{committed:string}>(
        "SELECT coalesce(sum(quantity),0) AS committed FROM commitments WHERE group_id=$1 AND terms_version=$2 AND status='CONFIRMED'",[g.id,t.version]);
      const supplier=await client.query<{available:boolean;confirmed_at:Date;terms_version:number}>(
        'SELECT available,confirmed_at,terms_version FROM supplier_confirmations WHERE group_id=$1 AND terms_version=$2 AND organizer_id=$3 AND confirmed_at<=$4::timestamptz AND confirmed_at<=clock_timestamp()',[g.id,t.version,g.organizer_id,t.cutoff_exact]);
      const s=supplier.rows[0];
      // Waitlist offers are never purchases and all outstanding offers end at cutoff.
      const decision=evaluateClosing({status:g.status,terms:{version:t.version,minimumUnits:t.minimum_units,capacityUnits:t.capacity_units,cutoffAtMs:t.cutoff_at.getTime()},counts:{committedUnits:Number(counts.rows[0].committed),heldUnits:0}},clock.rows[0].now_at.getTime(),s?{termsVersion:s.terms_version,available:s.available,confirmedAtMs:s.confirmed_at.getTime()}:null);
      if(decision.transition==='NONE')return {ok:false,reason:decision.reason==='BEFORE_CUTOFF'?'BEFORE_CUTOFF':'INVALID_INPUT'};
      let status:'READY'|'FAILED'=decision.transition;
      let failureReason: 'MINIMUM_NOT_REACHED'|'SUPPLIER_NOT_CONFIRMED'|'REVIEW_NOT_APPROVED'|undefined=decision.transition==='FAILED'?decision.reason:undefined;
      if(status==='READY'&&g.visibility==='public'){
        const approval=await client.query('SELECT 1 FROM public_group_reviews WHERE group_id=$1 AND terms_version=$2 AND approved',[g.id,t.version]);
        if(approval.rowCount!==1){status='FAILED';failureReason='REVIEW_NOT_APPROVED';}
      }
      const changed=await client.query("UPDATE groups SET status=$2::group_status WHERE id=$1 AND status='OPEN' RETURNING id",[g.id,status]);
      if(changed.rowCount!==1)throw new Error('unexpected status change under group lock');
      let lockedUnits=0;
      if(status==='READY'){
        const locked=await client.query<{quantity:number}>("UPDATE commitments SET status='LOCKED',updated_at=clock_timestamp() WHERE group_id=$1 AND terms_version=$2 AND status='CONFIRMED' RETURNING quantity",[g.id,t.version]);
        lockedUnits=locked.rows.reduce((sum,row)=>sum+row.quantity,0);
        if(lockedUnits!==Number(counts.rows[0].committed))throw new Error('unexpected committed quantity under group lock');
      }
      // Cancel unconsented or unsuccessful active commitments; preserve WITHDRAWN.
      await client.query("UPDATE commitments SET status='CANCELLED',updated_at=clock_timestamp() WHERE group_id=$1 AND status IN ('CONFIRMED','RECONSENT_REQUIRED')",[g.id]);
      await client.query("UPDATE waitlist_entries SET status=CASE WHEN status='OFFERED' THEN 'EXPIRED'::waitlist_status ELSE 'CANCELLED'::waitlist_status END WHERE group_id=$1 AND status IN ('WAITING','OFFERED')",[g.id]);
      return {ok:true,groupId:g.id,status,lockedUnits,...(failureReason?{failureReason}:{})};
    });
  }catch{return {ok:false,reason:'DB_UNAVAILABLE'};}
}
