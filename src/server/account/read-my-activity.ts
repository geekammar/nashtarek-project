import type {Pool} from 'pg';
import type {VerifiedPrincipal} from '../auth/principal';
import {validAccountPrincipal} from '../auth/accounts.ts';
import type {GroupStatus} from '../../modules/groups/group-rules.ts';
import type {GroupVisibility} from '../../modules/platform-control/verification-policy.ts';
import type {ReceiptMethod} from '../../modules/commitments/quote.ts';

type CommitmentStatus='CONFIRMED'|'RECONSENT_REQUIRED'|'WITHDRAWN'|'LOCKED'|'COMPLETED'|'NO_SHOW'|'CANCELLED';
export type AccountPageCursor=Readonly<{createdAt:string;id:string}>;
export type AccountPageRequest=Readonly<{limit?:number;cursor?:AccountPageCursor}>;
type Failure={ok:false;reason:'INVALID_INPUT'|'ACCOUNT_REQUIRED'|'ACCOUNT_DISABLED'|'DB_UNAVAILABLE'};
export type AccountPage<T>={ok:true;items:readonly T[];nextCursor:AccountPageCursor|null}|Failure;
export type MyCommitment=Readonly<{
  commitmentId:string;groupId:string;groupStatus:GroupStatus;visibility:GroupVisibility;status:CommitmentStatus;
  termsVersion:number;productName:string;quantity:number;receiptMethod:ReceiptMethod;
  unitPricePiastres:number;receiptFeePiastres:number;totalPiastres:number;
  confirmedAt:string;updatedAt:string;cutoffAt:string;
}>;
export type MyOrganizedGroup=Readonly<{
  groupId:string;status:GroupStatus;visibility:GroupVisibility;termsVersion:number;productName:string;
  minimumUnits:number;capacityUnits:number;cutoffAt:string;createdAt:string;
  unitPricePiastres:number;pickupFeePiastres:number|null;deliveryFeePiastres:number|null;
  committedUnits:number;lockedUnits:number;privateLinkActive:boolean;
}>;
type Row<T>= {disabled:boolean;item:T|null;cursor_at:string|null;cursor_id:string|null};
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const timestamp=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(v)&&Number.isFinite(Date.parse(v));
const accountSql=`WITH account AS (
  SELECT u.id,u.disabled_at IS NOT NULL AS disabled FROM identities i JOIN users u ON u.id=i.user_id WHERE i.provider=$1 AND i.subject=$2
)`;
// The caller supplies only a verified server principal; never an arbitrary internal user ID.
// One read statement per page, no writes/implicit account creation, deterministic keyset order.
// Cursor is a position, not an authorization credential. Authorization is applied on every page.
async function accountPage<T>(pool:Pool,principal:VerifiedPrincipal,request:AccountPageRequest,query:string):Promise<AccountPage<T>>{
  if(!validAccountPrincipal(principal))return {ok:false,reason:'ACCOUNT_REQUIRED'};
  if(!request||typeof request!=='object')return {ok:false,reason:'INVALID_INPUT'};
  const limit=request.limit??20;
  const cursor=request.cursor;
  if(!Number.isInteger(limit)||limit<1||limit>50||(cursor!==undefined&&(!cursor||!uuid(cursor.id)||!timestamp(cursor.createdAt))))return {ok:false,reason:'INVALID_INPUT'};
  try{
    const {rows}=await pool.query<Row<T>>(query,[principal.provider,principal.subject,cursor?.createdAt??null,cursor?.id??null,limit+1]);
    if(!rows.length)return {ok:false,reason:'ACCOUNT_REQUIRED'};
    if(rows[0].disabled)return {ok:false,reason:'ACCOUNT_DISABLED'};
    const items=rows.filter((row):row is Row<T>&{item:T;cursor_at:string;cursor_id:string}=>row.item!==null&&row.cursor_at!==null&&row.cursor_id!==null);
    const visible=items.slice(0,limit);
    const last=visible[visible.length-1];
    return {ok:true,items:visible.map(row=>row.item),nextCursor:items.length>limit?{createdAt:last.cursor_at,id:last.cursor_id}:null};
  }catch{return {ok:false,reason:'DB_UNAVAILABLE'};}
}
// Keep exact six-digit UTC timestamp in pagination cursor, not a JS Date rounded to milliseconds.
const exactUtc=(column:string)=>`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const commitmentsSql=`${accountSql}
 SELECT a.disabled,p.item,p.cursor_at,p.cursor_id FROM account a
 LEFT JOIN LATERAL (
   SELECT jsonb_build_object(
     'commitmentId',c.id,'groupId',c.group_id,'groupStatus',g.status,'visibility',g.visibility,'status',c.status,
     'termsVersion',c.terms_version,'productName',t.product_name,'quantity',c.quantity,'receiptMethod',c.receipt_method,
     'unitPricePiastres',c.unit_price_piastres,'receiptFeePiastres',c.receipt_fee_piastres,'totalPiastres',c.total_piastres,
     'confirmedAt',${exactUtc('c.confirmed_at')},'updatedAt',${exactUtc('c.updated_at')},'cutoffAt',${exactUtc('t.cutoff_at')}
   ) AS item,${exactUtc('c.confirmed_at')} AS cursor_at,c.id AS cursor_id,c.confirmed_at AS sort_at
   FROM commitments c JOIN groups g ON g.id=c.group_id
   JOIN group_terms t ON t.group_id=c.group_id AND t.version=c.terms_version
   WHERE NOT a.disabled AND c.buyer_id=a.id AND ($3::timestamptz IS NULL OR (c.confirmed_at,c.id)<($3::timestamptz,$4::uuid))
   ORDER BY c.confirmed_at DESC,c.id DESC LIMIT $5
 ) p ON true ORDER BY p.sort_at DESC,p.cursor_id DESC`;

const groupsSql=`${accountSql}
 SELECT a.disabled,p.item,p.cursor_at,p.cursor_id FROM account a
 LEFT JOIN LATERAL (
   SELECT jsonb_build_object(
     'groupId',g.id,'status',g.status,'visibility',g.visibility,'termsVersion',t.version,'productName',t.product_name,
     'minimumUnits',t.minimum_units,'capacityUnits',t.capacity_units,'cutoffAt',${exactUtc('t.cutoff_at')},'createdAt',${exactUtc('g.created_at')},
     'unitPricePiastres',t.unit_price_piastres,'pickupFeePiastres',t.pickup_fee_piastres,'deliveryFeePiastres',t.delivery_fee_piastres,
     'committedUnits',(SELECT coalesce(sum(c.quantity),0) FROM commitments c WHERE c.group_id=g.id AND c.terms_version=t.version AND c.status='CONFIRMED'),
     'lockedUnits',(SELECT coalesce(sum(c.quantity),0) FROM commitments c WHERE c.group_id=g.id AND c.terms_version=t.version AND c.status='LOCKED'),
     'privateLinkActive',(g.visibility='private' AND EXISTS (SELECT 1 FROM private_group_links l WHERE l.group_id=g.id AND l.revoked_at IS NULL))
   ) AS item,${exactUtc('g.created_at')} AS cursor_at,g.id AS cursor_id,g.created_at AS sort_at
   FROM groups g JOIN current_group_terms cur ON cur.group_id=g.id
   JOIN group_terms t ON t.group_id=g.id AND t.version=cur.version
   WHERE NOT a.disabled AND g.organizer_id=a.id AND ($3::timestamptz IS NULL OR (g.created_at,g.id)<($3::timestamptz,$4::uuid))
   ORDER BY g.created_at DESC,g.id DESC LIMIT $5
 ) p ON true ORDER BY p.sort_at DESC,p.cursor_id DESC`;

// Historical purchase quote uses the exact committed version; no repricing, no PII or bearer.
export function listMyCommitments(pool:Pool,principal:VerifiedPrincipal,request:AccountPageRequest={}):Promise<AccountPage<MyCommitment>>{
  return accountPage<MyCommitment>(pool,principal,request,commitmentsSql);
}
// Includes owned drafts and terminal states, not just currently discoverable groups.
export function listMyOrganizedGroups(pool:Pool,principal:VerifiedPrincipal,request:AccountPageRequest={}):Promise<AccountPage<MyOrganizedGroup>>{
  return accountPage<MyOrganizedGroup>(pool,principal,request,groupsSql);
}
