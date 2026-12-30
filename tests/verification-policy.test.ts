import test from 'node:test';
import assert from 'node:assert/strict';
import { INITIAL_POLICY, decideNewAction, type PlatformPolicy } from '../src/modules/platform-control/verification-policy.ts';
const email = { kind:'account', verifiedEmail:true, verifiedPhone:false } as const;
const phone = { kind:'account', verifiedEmail:false, verifiedPhone:true } as const;
const anonymous = { kind:'anonymous' } as const;
const open: PlatformPolicy = { ...INITIAL_POLICY, privateIntake:true, publicIntake:true };
test('initial intake closed and missing policy fails closed', () => {
  assert.deepEqual(decideNewAction(INITIAL_POLICY,'private','commit',email),{allowed:false,reason:'INTAKE_CLOSED'});
  assert.deepEqual(decideNewAction(null,'private','commit',email),{allowed:false,reason:'POLICY_UNAVAILABLE'});
});
test('email account works; unverified and anonymous do not', () => {
  assert.equal(decideNewAction(open,'private','commit',email).allowed,true);
  assert.equal(decideNewAction(open,'private','commit',anonymous).allowed,false);
  assert.equal(decideNewAction(open,'private','commit',{kind:'account',verifiedEmail:false,verifiedPhone:false}).allowed,false);
});
test('phone mode requires verified number even with verified email', () => {
  const p: PlatformPolicy = {...open, buyerMode:'phone', version:2};
  assert.equal(decideNewAction(p,'private','commit',email).allowed,false);
  assert.deepEqual(decideNewAction(p,'private','commit',phone),{allowed:true,required:'phone',policyVersion:2});
});
test('guest restricted to explicitly enabled private pilot', () => {
  const p: PlatformPolicy = {...open,buyerMode:'guest',guestPilotEnabled:true};
  assert.equal(decideNewAction(p,'private','commit',anonymous).allowed,true);
  assert.equal(decideNewAction(p,'public','commit',anonymous).allowed,false);
  assert.equal(decideNewAction(p,'private','commit',null).allowed,false);
  assert.equal(decideNewAction({...p,guestPilotEnabled:false},'private','commit',anonymous).allowed,false);
});
test('organizer verification independent from buyer mode', () => {
  const p: PlatformPolicy = {...open,buyerMode:'guest',guestPilotEnabled:true,organizerMode:'phone'};
  assert.equal(decideNewAction(p,'private','organize',email).allowed,false);
  assert.equal(decideNewAction(p,'private','organize',phone).allowed,true);
});
import { validatePolicyChange } from '../src/modules/platform-control/verification-policy.ts';
test('policy change rejects stale version and phone activation without readiness', () => {
  const proposed: PlatformPolicy = {...INITIAL_POLICY,version:2,buyerMode:'phone'};
  assert.deepEqual(validatePolicyChange(INITIAL_POLICY,proposed,{phoneVerifiedReady:false}),{allowed:false,reason:'PHONE_NOT_READY'});
  assert.equal(validatePolicyChange(INITIAL_POLICY,proposed,{phoneVerifiedReady:true}).allowed,true);
  assert.deepEqual(validatePolicyChange(INITIAL_POLICY,{...proposed,version:1},{phoneVerifiedReady:true}),{allowed:false,reason:'VERSION_CONFLICT'});
});
