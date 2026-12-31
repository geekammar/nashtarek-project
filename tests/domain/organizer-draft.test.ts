import test from 'node:test';
import assert from 'node:assert/strict';
import {parseUnits,parsePiastres,validateOffer,validateFulfillment,type OrganizerDraft} from '../../src/modules/groups/organizer-draft.ts';
const draft:OrganizerDraft={name:'مثال',specification:'حجم ثابت',unitPrice:'٨٠',minimum:'٢٠',capacity:'٣٠',date:'2027-01-15',time:'20:00',visibility:'private',pickup:true,delivery:false,deliveryFee:'',receiptDescription:'نقطة افتراضية'};
test('Arabic and Persian digits are accepted without floating point currency math',()=>{
  assert.equal(parseUnits('۲۰'),20);assert.equal(parsePiastres('٨٠٫١٥'),8015);assert.equal(parsePiastres('0',true),0);
});
test('fractional units and unsafe/invalid money are rejected',()=>{
  for(const x of ['0','1.5','-1','2147483648','1e2'])assert.equal(parseUnits(x),null);
  for(const x of ['0','-1','1.001','1e3','90071992547410'])assert.equal(parsePiastres(x),null);
});
test('organizer minimum cannot exceed capacity',()=>{
  assert.equal(validateOffer(draft),null);assert.notEqual(validateOffer({...draft,capacity:'١٩'}),null);
});
test('receipt method, fee, cutoff and description required',()=>{
  assert.equal(validateFulfillment(draft),null);
  assert.notEqual(validateFulfillment({...draft,pickup:false}),null);
  assert.notEqual(validateFulfillment({...draft,delivery:true,deliveryFee:''}),null);
  assert.notEqual(validateFulfillment({...draft,date:''}),null);
  assert.equal(validateFulfillment({...draft,delivery:true,deliveryFee:'١٥'}),null);
});
