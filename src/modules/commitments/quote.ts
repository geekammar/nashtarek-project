// Monetary values in integer EGP piastres, computed only from trusted offer terms.
// A client may request quantity and eligible method, never set unit price/fee.
export type ReceiptMethod = 'pickup'|'delivery';
export type QuoteTerms = Readonly<{
  version:number;
  unitPricePiastres:number;
  receiptOptions:Readonly<Partial<Record<ReceiptMethod,number>>>;
}>;
export type Quote = Readonly<{
  termsVersion:number; currency:'EGP'; quantity:number; receiptMethod:ReceiptMethod;
  unitPricePiastres:number; subtotalPiastres:number; receiptFeePiastres:number; totalPiastres:number;
}>;
export type QuoteDecision = {ok:true;quote:Quote}|{ok:false;reason:'INVALID_INPUT'|'TERMS_CHANGED'|'METHOD_UNAVAILABLE'|'AMOUNT_OUT_OF_RANGE'};
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0;
const nonnegative=(n:number)=>Number.isSafeInteger(n)&&n>=0;
export function calculateQuote(terms:QuoteTerms, request:Readonly<{termsVersion:number;quantity:number;receiptMethod:ReceiptMethod}>):QuoteDecision {
  if(!positive(terms.version)||!positive(terms.unitPricePiastres)||!positive(request.quantity)
    ||!positive(request.termsVersion)||!['pickup','delivery'].includes(request.receiptMethod))
    return {ok:false,reason:'INVALID_INPUT'};
  if(request.termsVersion!==terms.version)return {ok:false,reason:'TERMS_CHANGED'};
  const fee=terms.receiptOptions[request.receiptMethod];
  if(fee===undefined)return {ok:false,reason:'METHOD_UNAVAILABLE'};
  if(!nonnegative(fee))return {ok:false,reason:'INVALID_INPUT'};
  const subtotal=terms.unitPricePiastres*request.quantity;
  if(!nonnegative(subtotal)||fee>Number.MAX_SAFE_INTEGER-subtotal)
    return {ok:false,reason:'AMOUNT_OUT_OF_RANGE'};
  return {ok:true,quote:{termsVersion:terms.version,currency:'EGP',quantity:request.quantity,
    receiptMethod:request.receiptMethod,unitPricePiastres:terms.unitPricePiastres,
    subtotalPiastres:subtotal,receiptFeePiastres:fee,totalPiastres:subtotal+fee}};
}
