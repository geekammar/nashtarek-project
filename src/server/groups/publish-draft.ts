import {createHash,randomBytes} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import type {VerifiedPrincipal} from '../auth/principal';
import {findAccountLocked,validAccountPrincipal} from '../auth/accounts.ts';
import {withWriteTransaction} from '../db/transaction.ts';
import {decideNewAction,type GroupVisibility,type PlatformPolicy} from '../../modules/platform-control/verification-policy.ts';
import {calculateQuote,type ReceiptMethod} from '../../modules/commitments/quote.ts';
import {validateDraftInput} from './create-draft.ts';
import type {GroupStatus} from '../../modules/groups/group-rules.ts';

type Failure = {ok:false;reason:'INVALID_INPUT'|'ACCOUNT_REQUIRED'|'ACCOUNT_DISABLED'|'GROUP_UNAVAILABLE'|'POLICY_UNAVAILABLE'|'PHONE_REQUIRED'|'INTAKE_CLOSED'|'STATUS_CONFLICT'|'TERMS_CHANGED'|'CUTOFF_REACHED'|'SUPPLIER_REQUIRED'|'AMOUNT_OUT_OF_RANGE'|'DB_UNAVAILABLE'};
export type PublishDraftInput=Readonly<{groupId:string;termsVersion:number;supplierAvailable?:boolean}>;
export type PublishDraftResult=Failure|{ok:true;groupId:string;termsVersion:number;status:'OPEN';privateLinkToken:string}|{ok:true;groupId:string;termsVersion:number;status:'PENDING_REVIEW'};
export type RotatePrivateLinkResult=Failure|{ok:true;groupId:string;privateLinkToken:string};
type OwnedGroup={id:string;visibility:GroupVisibility;status:GroupStatus};
type TermsRow={version:number;product_name:string;specifications:string;minimum_units:number;capacity_units:number;cutoff_at:Date;unit_price_piastres:string;pickup_fee_piastres:string|null;delivery_fee_piastres:string|null;receipt_description:string};
type Context={ok:true;accountId:string;group:OwnedGroup;policy:PlatformPolicy};
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const version=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0&&v<=2147483647;

async function lockOwnedGroup(client:PoolClient,principal:VerifiedPrincipal,groupId:string):Promise<Context|Failure>{
  const account=await findAccountLocked(client,principal);
  if(!account)return {ok:false,reason:'ACCOUNT_REQUIRED'};
  if(account.disabled_at!==null)return {ok:false,reason:'ACCOUNT_DISABLED'};
  const policy=await client.query<PlatformPolicy>(
    'SELECT version,buyer_mode AS "buyerMode",organizer_mode AS "organizerMode",guest_pilot_enabled AS "guestPilotEnabled",private_intake AS "privateIntake",public_intake AS "publicIntake" FROM platform_policy WHERE id=1 FOR SHARE'
  );
  // Match B09 lock ordering: user -> policy -> group. Non-owners learn no group state.
  const groups=await client.query<OwnedGroup>('SELECT id,visibility,status FROM groups WHERE id=$1 AND organizer_id=$2 FOR UPDATE',[groupId,account.id]);
  const group=groups.rows[0];
  if(!group)return {ok:false,reason:'GROUP_UNAVAILABLE'};
  const p=policy.rows[0];
  const decision=decideNewAction(p??null,group.visibility,'organize',principal.evidence);
  if(!decision.allowed)return {ok:false,reason:decision.reason==='PHONE_REQUIRED'?'PHONE_REQUIRED':decision.reason==='ACCOUNT_REQUIRED'?'ACCOUNT_REQUIRED':'POLICY_UNAVAILABLE'};
  return {ok:true,accountId:account.id,group,policy:p};
}
async function issueLink(client:PoolClient,groupId:string):Promise<string>{
  const token=randomBytes(32).toString('base64url');
  const digest=createHash('sha256').update(token).digest('hex');
  await client.query('INSERT INTO private_group_links (group_id,token_digest) VALUES ($1,$2)',[groupId,digest]);
  return token;
}

// Internal only. Public groups remain PENDING_REVIEW; no founder approval is implied.
export async function publishGroupDraft(pool:Pool,principal:VerifiedPrincipal,input:PublishDraftInput):Promise<PublishDraftResult>{
  if(!input||!uuid(input.groupId)||!version(input.termsVersion)||(input.supplierAvailable!==undefined&&typeof input.supplierAvailable!=='boolean'))return {ok:false,reason:'INVALID_INPUT'};
  if(!validAccountPrincipal(principal))return {ok:false,reason:'ACCOUNT_REQUIRED'};
  try{
    return await withWriteTransaction<PublishDraftResult>(pool,async client=>{
      const context=await lockOwnedGroup(client,principal,input.groupId);
      if(!context.ok)return context;
      const {group:g,policy,accountId}=context;
      if(g.status!=='DRAFT')return {ok:false,reason:'STATUS_CONFLICT'};
      const {rows}=await client.query<TermsRow>(
        'SELECT t.* FROM current_group_terms c JOIN group_terms t ON t.group_id=c.group_id AND t.version=c.version WHERE c.group_id=$1',[g.id]
      );
      const t=rows[0];
      if(!t)return {ok:false,reason:'GROUP_UNAVAILABLE'};
      if(t.version!==input.termsVersion)return {ok:false,reason:'TERMS_CHANGED'};
      const draft={productName:t.product_name,specifications:t.specifications,minimumUnits:t.minimum_units,capacityUnits:t.capacity_units,cutoffAt:t.cutoff_at,unitPricePiastres:Number(t.unit_price_piastres),pickupFeePiastres:t.pickup_fee_piastres===null?null:Number(t.pickup_fee_piastres),deliveryFeePiastres:t.delivery_fee_piastres===null?null:Number(t.delivery_fee_piastres),receiptDescription:t.receipt_description,visibility:g.visibility};
      if(!validateDraftInput(draft))return {ok:false,reason:'INVALID_INPUT'};
      // Every offered receipt method must support any quantity up to the group's capacity.
      const receiptOptions={...(draft.pickupFeePiastres!==null?{pickup:draft.pickupFeePiastres}:{}),...(draft.deliveryFeePiastres!==null?{delivery:draft.deliveryFeePiastres}:{})};
      for(const method of Object.keys(receiptOptions) as ReceiptMethod[]){
        const quote=calculateQuote({version:t.version,unitPricePiastres:draft.unitPricePiastres,receiptOptions},{quantity:t.capacity_units,termsVersion:t.version,receiptMethod:method});
        if(!quote.ok)return {ok:false,reason:'AMOUNT_OUT_OF_RANGE'};
      }
      if(g.visibility==='private'&&!policy.privateIntake)return {ok:false,reason:'INTAKE_CLOSED'};
      if(g.visibility==='public'&&input.supplierAvailable!==true)return {ok:false,reason:'SUPPLIER_REQUIRED'};
      const status=g.visibility==='private'?'OPEN':'PENDING_REVIEW';
      // Database clock used at state transition, not at request arrival.
      const changed=await client.query<{decision_at:Date}>(
        `WITH decision_time AS MATERIALIZED (SELECT clock_timestamp() AS chosen_at)
         UPDATE groups SET status=$2::group_status FROM decision_time
         WHERE groups.id=$1 AND groups.status='DRAFT' AND decision_time.chosen_at<$3::timestamptz
         RETURNING decision_time.chosen_at AS decision_at`,[g.id,status,t.cutoff_at]
      );
      if(changed.rowCount!==1)return {ok:false,reason:'CUTOFF_REACHED'};
      if(status==='OPEN'){
        const token=await issueLink(client,g.id);
        return {ok:true,groupId:g.id,termsVersion:t.version,status,privateLinkToken:token};
      }
      // An organizer attests availability, not an independently verified supplier.
      await client.query('INSERT INTO supplier_confirmations (group_id,terms_version,organizer_id,available,confirmed_at) VALUES ($1,$2,$3,true,$4)',[g.id,t.version,accountId,changed.rows[0].decision_at]);
      return {ok:true,groupId:g.id,termsVersion:t.version,status};
    });
  }catch{return {ok:false,reason:'DB_UNAVAILABLE'};}
}

// The plaintext link is returned once to its owner; lost links can be rotated.
// Rotation deliberately remains possible while private buyer intake is paused.
export async function rotatePrivateGroupLink(pool:Pool,principal:VerifiedPrincipal,groupId:string):Promise<RotatePrivateLinkResult>{
  if(!uuid(groupId))return {ok:false,reason:'INVALID_INPUT'};
  if(!validAccountPrincipal(principal))return {ok:false,reason:'ACCOUNT_REQUIRED'};
  try{
    return await withWriteTransaction<RotatePrivateLinkResult>(pool,async client=>{
      const context=await lockOwnedGroup(client,principal,groupId);
      if(!context.ok)return context;
      const g=context.group;
      if(g.visibility!=='private')return {ok:false,reason:'GROUP_UNAVAILABLE'};
      if(g.status!=='OPEN')return {ok:false,reason:'STATUS_CONFLICT'};
      const cutoff=await client.query<{future:boolean}>('SELECT t.cutoff_at>clock_timestamp() AS future FROM current_group_terms c JOIN group_terms t ON t.group_id=c.group_id AND t.version=c.version WHERE c.group_id=$1',[g.id]);
      if(!cutoff.rows[0]?.future)return {ok:false,reason:'CUTOFF_REACHED'};
      await client.query('UPDATE private_group_links SET revoked_at=clock_timestamp() WHERE group_id=$1 AND revoked_at IS NULL',[g.id]);
      const token=await issueLink(client,g.id);
      return {ok:true,groupId:g.id,privateLinkToken:token};
    });
  }catch{return {ok:false,reason:'DB_UNAVAILABLE'};}
}
