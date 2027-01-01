import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import type {Pool} from 'pg';
import {readVisibleGroup} from '../../src/server/groups/read-visible.ts';

const groupId='12345678-1234-1234-1234-123456789abc';
test('invalid anonymous group locators never reach the pool',async()=>{
  let calls=0;
  const pool={query:async()=>{calls++;throw new Error('unexpected');}} as unknown as Pool;
  assert.deepEqual(await readVisibleGroup(pool,{kind:'private',token:'short'}),{ok:false,reason:'GROUP_UNAVAILABLE'});
  assert.deepEqual(await readVisibleGroup(pool,{kind:'public',groupId:'invalid'}),{ok:false,reason:'GROUP_UNAVAILABLE'});
  assert.equal(calls,0);
});
test('reader passes digest rather than bearer and projects only allowed fields',async()=>{
  const token=randomBytes(32).toString('base64url');
  const row={group_id:groupId,visibility:'private',version:1,product_name:'Synthetic product',specifications:'Synthetic specification',minimum_units:2,capacity_units:10,cutoff_at:new Date('2035-01-01T00:00:00Z'),unit_price_piastres:'2000',pickup_fee_piastres:'0',delivery_fee_piastres:null,receipt_description:'Synthetic pickup',committed:'5',held:'2',intake:true,before_cutoff:true,organizer_id:'not-in-dto',token_digest:'not-in-dto'};
  const pool={query:async(sql:string,params:unknown[])=>{
    assert.equal(sql.includes(token),false);
    assert.deepEqual(params,[createHash('sha256').update(token).digest('hex')]);
    return {rows:[row]};
  }} as unknown as Pool;
  const result=await readVisibleGroup(pool,{kind:'private',token});
  assert.deepEqual(result,{ok:true,group:{groupId,visibility:'private',termsVersion:1,productName:row.product_name,specifications:row.specifications,minimumUnits:2,capacityUnits:10,cutoffAt:row.cutoff_at.toISOString(),unitPricePiastres:2000,pickupFeePiastres:0,deliveryFeePiastres:null,receiptDescription:row.receipt_description,committedUnits:5,availableUnits:3,commitmentIntake:'AVAILABLE'}});
  row.held='6';
  assert.deepEqual(await readVisibleGroup(pool,{kind:'private',token}),{ok:false,reason:'GROUP_UNAVAILABLE'});
});
