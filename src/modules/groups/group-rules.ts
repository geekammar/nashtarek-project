// Pure group rules, independent of adapters and persistence.
// A future transactional service must supply server/DB time and authoritative counts under one group lock.
// Neither this file nor its decisions are authorization, persistence or a completed order.
export type GroupStatus = 'DRAFT' | 'PENDING_REVIEW' | 'OPEN' | 'READY' | 'FULFILLING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'SUSPENDED';
export type GroupTerms = Readonly<{
  version: number;
  minimumUnits: number;
  capacityUnits: number;
  cutoffAtMs: number;
}>;
export type GroupCounts = Readonly<{
  // Confirmed commitments for the active terms version only.
  committedUnits: number;
  // Outstanding temporary holds for waitlist offers, not commitments.
  heldUnits: number;
}>;
export type SupplierEvidence = Readonly<{
  termsVersion: number;
  available: boolean;
  confirmedAtMs: number;
}>;
export type GroupSnapshot = Readonly<{
  status: GroupStatus;
  terms: GroupTerms;
  counts: GroupCounts;
}>;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const nonnegative = (n: number) => Number.isSafeInteger(n) && n >= 0;
function validSnapshot(g: GroupSnapshot): boolean {
  const { terms:t, counts:c }=g;
  return positive(t.version)&&positive(t.minimumUnits)&&positive(t.capacityUnits)
    &&t.minimumUnits<=t.capacityUnits&&positive(t.cutoffAtMs)
    &&nonnegative(c.committedUnits)&&nonnegative(c.heldUnits)
    &&c.committedUnits<=t.capacityUnits&&c.heldUnits<=t.capacityUnits-c.committedUnits;
}
export type CommitDecision =
  | {allowed:true; remainingUnits:number; termsVersion:number}
  | {allowed:false; reason:'INVALID_INPUT'|'GROUP_NOT_OPEN'|'CUTOFF_REACHED'|'TERMS_CHANGED'|'CAPACITY_UNAVAILABLE'};
// Used for direct new commitments only. Waitlist offer acceptance needs a separate hold conversion
// transaction to ensure the held quantity is not charged against capacity twice.
export function evaluateDirectCommitment(g: GroupSnapshot, request: Readonly<{quantity:number; termsVersion:number; nowMs:number}>): CommitDecision {
  if(!validSnapshot(g)||!positive(request.quantity)||!positive(request.termsVersion)||!positive(request.nowMs))
    return {allowed:false,reason:'INVALID_INPUT'};
  if(g.status!=='OPEN')return {allowed:false,reason:'GROUP_NOT_OPEN'};
  if(request.nowMs>=g.terms.cutoffAtMs)return {allowed:false,reason:'CUTOFF_REACHED'};
  if(request.termsVersion!==g.terms.version)return {allowed:false,reason:'TERMS_CHANGED'};
  const remaining=g.terms.capacityUnits-g.counts.committedUnits-g.counts.heldUnits;
  if(request.quantity>remaining)return {allowed:false,reason:'CAPACITY_UNAVAILABLE'};
  return {allowed:true,remainingUnits:remaining-request.quantity,termsVersion:g.terms.version};
}
export type ClosingDecision =
  | {transition:'NONE';reason:'INVALID_INPUT'|'GROUP_NOT_OPEN'|'BEFORE_CUTOFF'}
  | {transition:'READY';termsVersion:number;lockedUnits:number}
  | {transition:'FAILED';reason:'MINIMUM_NOT_REACHED'|'SUPPLIER_NOT_CONFIRMED'};
export function evaluateClosing(g: GroupSnapshot, nowMs: number, supplier: SupplierEvidence|null): ClosingDecision {
  if(!validSnapshot(g)||!positive(nowMs))return {transition:'NONE',reason:'INVALID_INPUT'};
  if(g.status!=='OPEN')return {transition:'NONE',reason:'GROUP_NOT_OPEN'};
  if(nowMs<g.terms.cutoffAtMs)return {transition:'NONE',reason:'BEFORE_CUTOFF'};
  if(g.counts.committedUnits<g.terms.minimumUnits)return {transition:'FAILED',reason:'MINIMUM_NOT_REACHED'};
  if(!supplier||supplier.available!==true||supplier.termsVersion!==g.terms.version
    ||!positive(supplier.confirmedAtMs)||supplier.confirmedAtMs>g.terms.cutoffAtMs||supplier.confirmedAtMs>nowMs)
    return {transition:'FAILED',reason:'SUPPLIER_NOT_CONFIRMED'};
  return {transition:'READY',termsVersion:g.terms.version,lockedUnits:g.counts.committedUnits};
}
export function canWithdraw(g: GroupSnapshot, nowMs: number): boolean {
  // A paused/re-reviewed group must not remove the existing buyer's withdrawal window.
  // Caller separately verifies an active commitment and ownership.
  return validSnapshot(g)&&positive(nowMs)&&['OPEN','PENDING_REVIEW','SUSPENDED'].includes(g.status)&&nowMs<g.terms.cutoffAtMs;
}
