import {createHash,randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import type {VerifiedPrincipal} from '../auth/principal';
import {findAccountLocked,validAccountPrincipal} from '../auth/accounts.ts';
import {withWriteTransaction} from '../db/transaction.ts';
import {decideNewAction,type PlatformPolicy,type GroupVisibility} from '../../modules/platform-control/verification-policy.ts';
import {evaluateDirectCommitment,type GroupStatus} from '../../modules/groups/group-rules.ts';
import {calculateQuote,type ReceiptMethod,type Quote} from '../../modules/commitments/quote.ts';
import {sealContact,validContact,validContactKey,type ContactKey,type ReceiptContact} from './contacts.ts';

export type DirectCommitmentInput=Readonly<{
  groupId:string;termsVersion:number;quantity:number;receiptMethod:ReceiptMethod;
  expectedTotalPiastres:number;privateLinkToken?:string;contact:ReceiptContact;
}>;
export type DirectCommitmentResult=
 | {ok:true;commitmentId:string;quote:Quote;remainingUnits:number}
 | {ok:false;reason:'INVALID_INPUT'|'CONTACT_KEY_UNAVAILABLE'|'ACCOUNT_REQUIRED'|'ACCOUNT_DISABLED'|'GROUP_UNAVAILABLE'|'POLICY_UNAVAILABLE'|'INTAKE_CLOSED'|'PHONE_REQUIRED'|'GUEST_DISABLED'|'GROUP_NOT_OPEN'|'CUTOFF_REACHED'|'TERMS_CHANGED'|'CAPACITY_UNAVAILABLE'|'METHOD_UNAVAILABLE'|'AMOUNT_OUT_OF_RANGE'|'QUOTE_CHANGED'|'ALREADY_COMMITTED'|'WAITLIST_ACTIVE'|'DB_UNAVAILABLE'};
type TermsRow={version:number;minimum_units:number;capacity_units:number;cutoff_at:Date;unit_price_piastres:string;pickup_fee_piastres:string|null;delivery_fee_piastres:string|null};
const positiveInt=(v:number)=>Number.isSafeInteger(v)&&v>0&&v<=2147483647;
const uuid=(v:string)=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const tokenValid=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_-]{43}$/.test(v)&&Buffer.from(v,'base64url').length===32&&Buffer.from(v,'base64url').toString('base64url')===v;

// Internal only. Every group mutation (publish, change terms, hold, withdraw, close) MUST
// acquire this same group row lock before reading/changing group state or capacity.
export async function createDirectCommitment(pool:Pool,principal:VerifiedPrincipal,input:DirectCommitmentInput,key:ContactKey):Promise<DirectCommitmentResult>{
  if(!input||!uuid(input.groupId)||!positiveInt(input.termsVersion)||!positiveInt(input.quantity)
    ||!['pickup','delivery'].includes(input.receiptMethod)||!Number.isSafeInteger(input.expectedTotalPiastres)||input.expectedTotalPiastres<=0
    ||!validContact(input.contact,input.receiptMethod))return {ok:false,reason:'INVALID_INPUT'};
  if(!validAccountPrincipal(principal))return {ok:false,reason:'ACCOUNT_REQUIRED'};
  if(!validContactKey(key))return {ok:false,reason:'CONTACT_KEY_UNAVAILABLE'};
  try{
    return await withWriteTransaction<DirectCommitmentResult>(pool,async client=>{
      // Lock order: internal user -> platform policy -> group, then inspect dependent rows.
      const account=await findAccountLocked(client,principal);
      if(!account)return {ok:false,reason:'ACCOUNT_REQUIRED'};
      if(account.disabled_at!==null)return {ok:false,reason:'ACCOUNT_DISABLED'};
      const policy=await client.query<PlatformPolicy>(
        'SELECT version,buyer_mode AS "buyerMode",organizer_mode AS "organizerMode",guest_pilot_enabled AS "guestPilotEnabled",private_intake AS "privateIntake",public_intake AS "publicIntake" FROM platform_policy WHERE id=1 FOR SHARE'
      );
      const group=await client.query<{id:string;organizer_id:string;visibility:GroupVisibility;status:GroupStatus}>(
        'SELECT id,organizer_id,visibility,status FROM groups WHERE id=$1 FOR UPDATE',[input.groupId]
      );
      const g=group.rows[0];
      if(!g)return {ok:false,reason:'GROUP_UNAVAILABLE'};
      // No private-group details or policy outcome are disclosed without the active bearer link.
      if(g.visibility==='private'){
        if(!tokenValid(input.privateLinkToken))return {ok:false,reason:'GROUP_UNAVAILABLE'};
        const digest=createHash('sha256').update(input.privateLinkToken).digest('hex');
        const link=await client.query('SELECT 1 FROM private_group_links WHERE group_id=$1 AND token_digest=$2 AND revoked_at IS NULL',[g.id,digest]);
        if(link.rowCount!==1)return {ok:false,reason:'GROUP_UNAVAILABLE'};
      }
      if(g.status!=='OPEN')return {ok:false,reason:g.visibility==='public'?'GROUP_UNAVAILABLE':'GROUP_NOT_OPEN'};
      const terms=await client.query<TermsRow>(
        'SELECT t.version,t.minimum_units,t.capacity_units,t.cutoff_at,t.unit_price_piastres,t.pickup_fee_piastres,t.delivery_fee_piastres FROM current_group_terms c JOIN group_terms t ON t.group_id=c.group_id AND t.version=c.version WHERE c.group_id=$1',[g.id]
      );
      const t=terms.rows[0];
      if(!t)return {ok:false,reason:'GROUP_UNAVAILABLE'};
      if(g.visibility==='public'){
        const approval=await client.query(
          'SELECT 1 FROM public_group_reviews r JOIN supplier_confirmations s ON s.group_id=r.group_id AND s.terms_version=r.terms_version WHERE r.group_id=$1 AND r.terms_version=$2 AND r.approved AND s.available AND s.organizer_id=$3 AND s.confirmed_at<=clock_timestamp()',
          [g.id,t.version,g.organizer_id]
        );
        if(approval.rowCount!==1)return {ok:false,reason:'GROUP_UNAVAILABLE'};
      }
      const decision=decideNewAction(policy.rows[0]??null,g.visibility,'commit',principal.evidence);
      if(!decision.allowed)return {ok:false,reason:decision.reason};
      if(input.termsVersion!==t.version)return {ok:false,reason:'TERMS_CHANGED'};
      const previous=await client.query("SELECT 1 FROM commitments WHERE group_id=$1 AND buyer_id=$2 AND status IN ('CONFIRMED','RECONSENT_REQUIRED','LOCKED')",[g.id,account.id]);
      if(previous.rowCount)return {ok:false,reason:'ALREADY_COMMITTED'};
      const waitlist=await client.query("SELECT 1 FROM waitlist_entries WHERE group_id=$1 AND buyer_id=$2 AND status IN ('WAITING','OFFERED')",[g.id,account.id]);
      if(waitlist.rowCount)return {ok:false,reason:'WAITLIST_ACTIVE'};
      // Read counts only AFTER acquiring the group lock. Expired offers do not consume capacity.
      const counts=await client.query<{committed:string;held:string;now_at:Date}>(
        `SELECT clock_timestamp() AS now_at,
         (SELECT coalesce(sum(quantity),0) FROM commitments WHERE group_id=$1 AND terms_version=$2 AND status='CONFIRMED') AS committed,
         (SELECT coalesce(sum(offered_units),0) FROM waitlist_entries WHERE group_id=$1 AND terms_version=$2 AND status='OFFERED' AND offer_expires_at>statement_timestamp()) AS held`,
        [g.id,t.version]
      );
      const c=counts.rows[0];
      const capacity=evaluateDirectCommitment({status:g.status,terms:{version:t.version,minimumUnits:t.minimum_units,capacityUnits:t.capacity_units,cutoffAtMs:t.cutoff_at.getTime()},counts:{committedUnits:Number(c.committed),heldUnits:Number(c.held)}},{quantity:input.quantity,termsVersion:input.termsVersion,nowMs:c.now_at.getTime()});
      if(!capacity.allowed)return {ok:false,reason:capacity.reason};
      const quote=calculateQuote({version:t.version,unitPricePiastres:Number(t.unit_price_piastres),receiptOptions:{...(t.pickup_fee_piastres!==null?{pickup:Number(t.pickup_fee_piastres)}:{}),...(t.delivery_fee_piastres!==null?{delivery:Number(t.delivery_fee_piastres)}:{})}},input);
      if(!quote.ok)return {ok:false,reason:quote.reason};
      if(quote.quote.totalPiastres!==input.expectedTotalPiastres)return {ok:false,reason:'QUOTE_CHANGED'};
      const id=randomUUID();
      const ciphertext=sealContact(input.contact,input.receiptMethod,key,{commitmentId:id,groupId:g.id,buyerId:account.id,termsVersion:t.version});
      // Check the cutoff again at the actual INSERT, not merely when the transaction began.
      const inserted=await client.query(
        `WITH decision_time AS MATERIALIZED (SELECT clock_timestamp() AS at)
         INSERT INTO commitments (id,group_id,terms_version,buyer_id,policy_version,quantity,receipt_method,unit_price_piastres,receipt_fee_piastres,total_piastres,status,confirmed_at,updated_at)
         SELECT $1::uuid,$2::uuid,$3::integer,$4::uuid,$5::integer,$6::integer,$7::receipt_method,$8::bigint,$9::bigint,$10::bigint,'CONFIRMED'::commitment_status,at,at
         FROM decision_time WHERE at<$11::timestamptz RETURNING id`,
        [id,g.id,t.version,account.id,decision.policyVersion,quote.quote.quantity,quote.quote.receiptMethod,quote.quote.unitPricePiastres,quote.quote.receiptFeePiastres,quote.quote.totalPiastres,t.cutoff_at]
      );
      if(inserted.rowCount!==1)return {ok:false,reason:'CUTOFF_REACHED'};
      await client.query('INSERT INTO commitment_contacts (commitment_id,encrypted_payload,key_version) VALUES ($1,$2,$3)',[id,ciphertext,key.version]);
      return {ok:true,commitmentId:id,quote:quote.quote,remainingUnits:capacity.remainingUnits};
    });
  }catch{return {ok:false,reason:'DB_UNAVAILABLE'};}
}
