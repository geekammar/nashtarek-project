import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import type {GroupVisibility} from '../../modules/platform-control/verification-policy.ts';
import {validateDraftInput} from './create-draft.ts';
import {calculateQuote} from '../../modules/commitments/quote.ts';

export type GroupLocator=Readonly<{kind:'public';groupId:string}|{kind:'private';token:string}>;
export type VisibleGroup=Readonly<{
  groupId:string;visibility:GroupVisibility;termsVersion:number;
  productName:string;specifications:string;minimumUnits:number;capacityUnits:number;
  cutoffAt:string;unitPricePiastres:number;pickupFeePiastres:number|null;deliveryFeePiastres:number|null;
  receiptDescription:string;committedUnits:number;availableUnits:number;
  // An invitation to start checkout, not authorization or a guarantee of capacity.
  commitmentIntake:'AVAILABLE'|'FULL'|'CLOSED'|'DEADLINE_PASSED';
}>;
export type GroupReadResult={ok:true;group:VisibleGroup}|{ok:false;reason:'GROUP_UNAVAILABLE'|'DB_UNAVAILABLE'};
type ReadRow={group_id:string;visibility:GroupVisibility;version:number;product_name:string;specifications:string;minimum_units:number;capacity_units:number;cutoff_at:Date;unit_price_piastres:string;pickup_fee_piastres:string|null;delivery_fee_piastres:string|null;receipt_description:string;committed:string;held:string;intake:boolean|null;before_cutoff:boolean};
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const canonicalToken=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_-]{43}$/.test(v)&&Buffer.from(v,'base64url').length===32&&Buffer.from(v,'base64url').toString('base64url')===v;
const unavailable={ok:false,reason:'GROUP_UNAVAILABLE'} as const;

// Public-safe anonymous read projection; a single statement provides a consistent DB snapshot.
// No account lookup, contacts, members, link digest, organizer id, review ids or internal policy fields.
export async function readVisibleGroup(pool:Pool,locator:GroupLocator):Promise<GroupReadResult>{
  let value:string;
  let filter:string;
  if(locator?.kind==='private'&&canonicalToken(locator.token)){
    value=createHash('sha256').update(locator.token).digest('hex');
    filter="g.visibility='private' AND EXISTS (SELECT 1 FROM private_group_links l WHERE l.group_id=g.id AND l.token_digest=$1 AND l.revoked_at IS NULL)";
  }else if(locator?.kind==='public'&&uuid(locator.groupId)){
    value=locator.groupId;
    filter=`g.visibility='public' AND g.id=$1::uuid AND EXISTS (
      SELECT 1 FROM public_group_reviews r JOIN supplier_confirmations s ON s.group_id=r.group_id AND s.terms_version=r.terms_version
      WHERE r.group_id=g.id AND r.terms_version=t.version AND r.approved AND s.available
        AND s.organizer_id=g.organizer_id AND s.confirmed_at<=decision_time.chosen_at
    )`;
  }else return unavailable;
  try{
    // Only trusted constant SQL fragments are selected above. The raw bearer token never reaches pg.
    const {rows}=await pool.query<ReadRow>(
      `WITH decision_time AS MATERIALIZED (SELECT statement_timestamp() AS chosen_at)
       SELECT g.id AS group_id,g.visibility,t.version,t.product_name,t.specifications,t.minimum_units,t.capacity_units,
         t.cutoff_at,t.unit_price_piastres,t.pickup_fee_piastres,t.delivery_fee_piastres,t.receipt_description,
         (SELECT coalesce(sum(quantity),0) FROM commitments c WHERE c.group_id=g.id AND c.terms_version=t.version AND c.status='CONFIRMED') AS committed,
         (SELECT coalesce(sum(offered_units),0) FROM waitlist_entries w WHERE w.group_id=g.id AND w.terms_version=t.version AND w.status='OFFERED' AND w.offer_expires_at>decision_time.chosen_at) AS held,
         CASE WHEN g.visibility='private' THEN p.private_intake ELSE p.public_intake END AS intake,
         t.cutoff_at>decision_time.chosen_at AS before_cutoff
       FROM groups g JOIN current_group_terms cur ON cur.group_id=g.id
       JOIN group_terms t ON t.group_id=g.id AND t.version=cur.version
       CROSS JOIN decision_time LEFT JOIN platform_policy p ON p.id=1
       WHERE g.status='OPEN' AND ${filter}`,[value]
    );
    if(rows.length!==1)return unavailable;
    const r=rows[0];
    const draft={productName:r.product_name,specifications:r.specifications,minimumUnits:r.minimum_units,capacityUnits:r.capacity_units,cutoffAt:r.cutoff_at,unitPricePiastres:Number(r.unit_price_piastres),pickupFeePiastres:r.pickup_fee_piastres===null?null:Number(r.pickup_fee_piastres),deliveryFeePiastres:r.delivery_fee_piastres===null?null:Number(r.delivery_fee_piastres),receiptDescription:r.receipt_description,visibility:r.visibility};
    const committed=Number(r.committed),held=Number(r.held);
    if(!validateDraftInput(draft)||!Number.isSafeInteger(r.version)||r.version<1||!Number.isSafeInteger(committed)||committed<0||!Number.isSafeInteger(held)||held<0||committed>r.capacity_units||held>r.capacity_units-committed)return unavailable;
    const receiptOptions={...(draft.pickupFeePiastres!==null?{pickup:draft.pickupFeePiastres}:{}),...(draft.deliveryFeePiastres!==null?{delivery:draft.deliveryFeePiastres}:{})};
    for(const method of ['pickup','delivery'] as const){
      if(receiptOptions[method]!==undefined&&!calculateQuote({version:r.version,unitPricePiastres:draft.unitPricePiastres,receiptOptions},{termsVersion:r.version,quantity:r.capacity_units,receiptMethod:method}).ok)return unavailable;
    }
    const available=r.capacity_units-committed-held;
    const commitmentIntake=!r.before_cutoff?'DEADLINE_PASSED':r.intake!==true?'CLOSED':available===0?'FULL':'AVAILABLE';
    return {ok:true,group:{
      groupId:r.group_id,visibility:r.visibility,termsVersion:r.version,productName:draft.productName,specifications:draft.specifications,
      minimumUnits:r.minimum_units,capacityUnits:r.capacity_units,cutoffAt:r.cutoff_at.toISOString(),unitPricePiastres:draft.unitPricePiastres,
      pickupFeePiastres:draft.pickupFeePiastres,deliveryFeePiastres:draft.deliveryFeePiastres,receiptDescription:draft.receiptDescription,
      committedUnits:committed,availableUnits:available,commitmentIntake
    }};
  }catch{return {ok:false,reason:'DB_UNAVAILABLE'};}
}
