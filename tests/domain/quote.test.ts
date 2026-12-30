import test from 'node:test';
import assert from 'node:assert/strict';
import {calculateQuote,type QuoteTerms} from '../../src/modules/commitments/quote.ts';
const terms:QuoteTerms={version:2,unitPricePiastres:8000,receiptOptions:{pickup:0,delivery:1500}};
test('price of two units and delivery fee are computed in integer piastres',()=>{
  const v=calculateQuote(terms,{termsVersion:2,quantity:2,receiptMethod:'delivery'});
  assert.deepEqual(v,{ok:true,quote:{termsVersion:2,currency:'EGP',quantity:2,receiptMethod:'delivery',unitPricePiastres:8000,subtotalPiastres:16000,receiptFeePiastres:1500,totalPiastres:17500}});
});
test('pickup fee can be zero; disallowed method rejected',()=>{
  const r=calculateQuote(terms,{termsVersion:2,quantity:2,receiptMethod:'pickup'});
  assert.equal(r.ok&&r.quote.totalPiastres,16000);
  assert.deepEqual(calculateQuote({...terms,receiptOptions:{pickup:0}},{termsVersion:2,quantity:2,receiptMethod:'delivery'}),{ok:false,reason:'METHOD_UNAVAILABLE'});
});
test('stale terms, fractional units and overflow never accepted',()=>{
  assert.deepEqual(calculateQuote(terms,{termsVersion:1,quantity:1,receiptMethod:'pickup'}),{ok:false,reason:'TERMS_CHANGED'});
  assert.deepEqual(calculateQuote(terms,{termsVersion:2,quantity:1.5,receiptMethod:'pickup'}),{ok:false,reason:'INVALID_INPUT'});
  assert.deepEqual(calculateQuote({...terms,unitPricePiastres:Number.MAX_SAFE_INTEGER},{termsVersion:2,quantity:2,receiptMethod:'pickup'}),{ok:false,reason:'AMOUNT_OUT_OF_RANGE'});
  assert.deepEqual(calculateQuote({...terms,unitPricePiastres:Number.MAX_SAFE_INTEGER},{termsVersion:2,quantity:1,receiptMethod:'delivery'}),{ok:false,reason:'AMOUNT_OUT_OF_RANGE'});
});
