import type {Pool} from 'pg';
import type {VerifiedPrincipal} from '../auth/principal';
import {findAccountLocked,validAccountPrincipal} from '../auth/accounts.ts';
import {withWriteTransaction} from '../db/transaction.ts';
import {decideNewAction,type PlatformPolicy,type GroupVisibility} from '../../modules/platform-control/verification-policy.ts';

export type CreateDraftInput=Readonly<{
  productName:string;specifications:string;minimumUnits:number;capacityUnits:number;
  cutoffAt:Date;unitPricePiastres:number;pickupFeePiastres:number|null;deliveryFeePiastres:number|null;
  receiptDescription:string;visibility:GroupVisibility;
}>;
type DraftResult={ok:true;groupId:string;termsVersion:1}|{ok:false;reason:
  'INVALID_INPUT'|'ACCOUNT_REQUIRED'|'ACCOUNT_DISABLED'|'POLICY_UNAVAILABLE'|'PHONE_REQUIRED'|'CUTOFF_INVALID'|'DB_UNAVAILABLE'};
const validText=(s:unknown,max:number):s is string=>typeof s==='string'&&s.trim().length>0&&s.length<=max&&!s.includes('\0');
const units=(v:number)=>Number.isSafeInteger(v)&&v>0&&v<=2147483647;
const price=(v:number)=>Number.isSafeInteger(v)&&v>0;
const fee=(v:number|null)=>v===null||(Number.isSafeInteger(v)&&v>=0);
export function validateDraftInput(d:CreateDraftInput):boolean{
  return validText(d.productName,120)&&validText(d.specifications,500)&&validText(d.receiptDescription,300)
    &&units(d.minimumUnits)&&units(d.capacityUnits)&&d.minimumUnits<=d.capacityUnits
    &&d.cutoffAt instanceof Date&&Number.isFinite(d.cutoffAt.getTime())
    &&price(d.unitPricePiastres)&&fee(d.pickupFeePiastres)&&fee(d.deliveryFeePiastres)
    &&(d.pickupFeePiastres!==null||d.deliveryFeePiastres!==null)
    &&(d.visibility==='private'||d.visibility==='public');
}

// Persists a DRAFT only, no publication, private token, buyer commitment, contact or external action.
// Caller is the trusted authenticated server. An internal account must already exist.
export async function createGroupDraft(pool:Pool,principal:VerifiedPrincipal,input:CreateDraftInput):Promise<DraftResult>{
  if(!validateDraftInput(input))return {ok:false,reason:'INVALID_INPUT'};
  if(!validAccountPrincipal(principal))return {ok:false,reason:'ACCOUNT_REQUIRED'};
  try{
    return await withWriteTransaction(pool,async client=>{
      const account=await findAccountLocked(client,principal);
      if(!account)return {ok:false,reason:'ACCOUNT_REQUIRED'};
      if(account.disabled_at!==null)return {ok:false,reason:'ACCOUNT_DISABLED'};
      const {rows}=await client.query<PlatformPolicy>(
        'SELECT version,buyer_mode AS "buyerMode",organizer_mode AS "organizerMode",guest_pilot_enabled AS "guestPilotEnabled",private_intake AS "privateIntake",public_intake AS "publicIntake" FROM platform_policy WHERE id=1 FOR SHARE'
      );
      const decision=decideNewAction(rows[0]??null,input.visibility,'organize',principal.evidence);
      if(!decision.allowed)return {ok:false,reason:decision.reason==='PHONE_REQUIRED'?'PHONE_REQUIRED':decision.reason==='ACCOUNT_REQUIRED'?'ACCOUNT_REQUIRED':'POLICY_UNAVAILABLE'};
      const clock=await client.query<{future:boolean}>('SELECT $1::timestamptz > clock_timestamp() AS future',[input.cutoffAt]);
      if(!clock.rows[0].future)return {ok:false,reason:'CUTOFF_INVALID'};
      const group=await client.query<{id:string}>("INSERT INTO groups (organizer_id,visibility,status) VALUES ($1,$2,'DRAFT') RETURNING id",[account.id,input.visibility]);
      const id=group.rows[0].id;
      await client.query(`INSERT INTO group_terms (group_id,version,product_name,specifications,minimum_units,capacity_units,cutoff_at,unit_price_piastres,pickup_fee_piastres,delivery_fee_piastres,receipt_description)
        VALUES ($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id,input.productName.trim(),input.specifications.trim(),input.minimumUnits,input.capacityUnits,input.cutoffAt,input.unitPricePiastres,input.pickupFeePiastres,input.deliveryFeePiastres,input.receiptDescription.trim()]);
      await client.query('INSERT INTO current_group_terms (group_id,version) VALUES ($1,1)',[id]);
      return {ok:true,groupId:id,termsVersion:1};
    });
  }catch{return {ok:false,reason:'DB_UNAVAILABLE'};}
}
