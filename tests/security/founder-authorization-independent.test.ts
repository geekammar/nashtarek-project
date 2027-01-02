// B14-INDEPENDENT-QA: adversarial tests for the founder authorization boundary.
// Synthetic verifier and clock stubs only; no real Firebase tokens, network or services.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authenticateFounderToken,
  isFreshFounderPrincipal,
  FOUNDER_FRESHNESS_SECONDS,
} from '../../src/server/auth/founder-principal.ts';

const projectId='qa-project';
const founderUid='qa-founder';
const config={projectId,founderUid} as const;
const now=1_900_000_000;
const header='Bearer synthetic.jwt.token';
const firebase={
  sign_in_provider:'google.com',
  sign_in_second_factor:'totp',
  second_factor_identifier:'qa-factor-identifier',
};
const claims={
  uid:founderUid,
  aud:projectId,
  iss:'https://securetoken.google.com/'+projectId,
  email:'founder@example.invalid',
  email_verified:true,
  auth_time:now-30,
  iat:now-10,
  exp:now+3600,
  firebase,
};

test('bearer and configuration failures are rejected before any verification',async()=>{
  let calls=0;
  const verify=async()=>{calls++;return claims;};
  const configCases=[
    {projectId:'',founderUid},
    {projectId:undefined,founderUid},
    {projectId:'   ',founderUid},
    {projectId:'qa project',founderUid},
    {projectId,founderUid:''},
    {projectId,founderUid:undefined},
  ];
  for(const bad of configCases){
    assert.deepEqual(await authenticateFounderToken(header,bad,verify,()=>now),
      {ok:false,reason:'AUTH_UNAVAILABLE'});
  }
  assert.equal(calls,0,'no verification may happen for malformed configuration');
});

test('issuer, audience and uid mismatches are rejected regardless of other claims',async()=>{
  const bad=[
    {...claims,aud:'other-project'},
    {...claims,iss:'https://securetoken.google.com/other-project'},
    {...claims,iss:'https://securetoken.google.com/'+projectId+'/'},
    {...claims,uid:undefined},
    {...claims,firebase:{...firebase,tenant:'qa-tenant'}},
  ];
  for(const value of bad){
    assert.deepEqual(await authenticateFounderToken(header,config,async()=>value,()=>now),
      {ok:false,reason:'AUTH_REJECTED'});
  }
});

test('only a genuine primary sign-in provider with verified email mints a capability',async()=>{
  const allowed=[
    {...claims,firebase:{...firebase}},
    {...claims,firebase:{sign_in_provider:'password',sign_in_second_factor:'totp',second_factor_identifier:'qa-factor-identifier'}},
  ];
  for(const value of allowed){
    const result=await authenticateFounderToken(header,config,async()=>value,()=>now);
    assert.equal(result.ok,true);
    if(!result.ok)continue;
    assert.equal(result.principal.subject,founderUid);
  }
  const rejected=[
    {...claims,firebase:{...firebase,sign_in_provider:'anonymous'}},
    {...claims,firebase:{...firebase,sign_in_provider:'phone'}},
    {...claims,firebase:{...firebase,sign_in_provider:'custom'}},
    {...claims,email_verified:false},
    {...claims,email:undefined},
    {...claims,email:'   '},
  ];
  for(const value of rejected){
    assert.deepEqual(await authenticateFounderToken(header,config,async()=>value,()=>now),
      {ok:false,reason:'AUTH_REJECTED'});
  }
});

test('second-factor proof requires a real TOTP sign-in, not enrollment or client flags',async()=>{
  const bad=[
    {...claims,firebase:{...firebase,sign_in_second_factor:undefined}},
    {...claims,firebase:{...firebase,sign_in_second_factor:'sms'}},
    {...claims,firebase:{...firebase,sign_in_second_factor:''}},
    {...claims,firebase:{...firebase,second_factor_identifier:''}},
    {...claims,firebase:{...firebase,second_factor_identifier:undefined}},
  ];
  for(const value of bad){
    assert.deepEqual(await authenticateFounderToken(header,config,async()=>value,()=>now),
      {ok:false,reason:'MFA_REQUIRED'});
  }
});

test('freshness window is inclusive at 300 seconds and rejects older authentication',async()=>{
  const fresh=await authenticateFounderToken(header,config,async()=>({...claims,
    auth_time:now-FOUNDER_FRESHNESS_SECONDS,iat:now-FOUNDER_FRESHNESS_SECONDS}),()=>now);
  assert.equal(fresh.ok,true);
  const stale=await authenticateFounderToken(header,config,async()=>({...claims,
    auth_time:now-FOUNDER_FRESHNESS_SECONDS-1,iat:now-FOUNDER_FRESHNESS_SECONDS-1}),()=>now);
  assert.deepEqual(stale,{ok:false,reason:'REAUTH_REQUIRED'});
});

test('a refreshed iat cannot rescue a stale authentication time',async()=>{
  const stale=await authenticateFounderToken(header,config,async()=>({...claims,
    auth_time:now-FOUNDER_FRESHNESS_SECONDS-1,iat:now}),()=>now);
  assert.deepEqual(stale,{ok:false,reason:'REAUTH_REQUIRED'});
});

test('future, expired and reordered timestamps fail closed',async()=>{
  const bad=[
    {auth_time:now+1,iat:now+2},
    {auth_time:now,iat:now-1},
    {auth_time:NaN},
    {auth_time:Infinity},
    {auth_time:'now'},
    {iat:NaN},
    {iat:now+1},
    {exp:now-1},
    {exp:now},
    {exp:NaN},
    {exp:'later'},
    {exp:undefined},
  ];
  for(const patch of bad){
    assert.deepEqual(await authenticateFounderToken(header,config,async()=>({...claims,...patch}),()=>now),
      {ok:false,reason:'AUTH_REJECTED'});
  }
});

test('clock and verifier failures never mint a capability or leak internal values',async()=>{
  const thrown=await authenticateFounderToken(header,config,async()=>{
    throw new Error('verify failed with super-secret-token');
  },()=>now);
  assert.deepEqual(thrown,{ok:false,reason:'AUTH_REJECTED'});
  assert.equal(JSON.stringify(thrown).includes('super-secret-token'),false);
  const nonFinite=await authenticateFounderToken(header,config,async()=>claims,()=>Number.NaN);
  assert.deepEqual(nonFinite,{ok:false,reason:'AUTH_UNAVAILABLE'});
  const infinite=await authenticateFounderToken(header,config,async()=>claims,()=>Number.POSITIVE_INFINITY);
  assert.deepEqual(infinite,{ok:false,reason:'AUTH_UNAVAILABLE'});
});

test('minted capability is frozen, exact and never confusable with a lookalike',async()=>{
  const result=await authenticateFounderToken(header,config,async()=>claims,()=>now);
  if(!result.ok)assert.fail('expected minted founder principal');
  assert.equal(Object.isFrozen(result.principal),true);
  assert.deepEqual(Object.keys(result.principal).sort(),['kind','provider','subject']);
  assert.deepEqual(result.principal,{kind:'founder',provider:'firebase:'+projectId,subject:founderUid});
  for(const lookalike of [
    {...result.principal},
    JSON.parse(JSON.stringify(result.principal)),
    Object.create(null),
  ]){
    assert.equal(isFreshFounderPrincipal(lookalike),false);
  }
});

test('freshness is rechecked independently after arbitrary waits',async()=>{
  const minted=await authenticateFounderToken(header,config,async()=>claims,()=>now);
  if(!minted.ok)assert.fail('expected minted founder principal');
  assert.equal(isFreshFounderPrincipal(minted.principal,now+FOUNDER_FRESHNESS_SECONDS-30),true);
  assert.equal(isFreshFounderPrincipal(minted.principal,now+FOUNDER_FRESHNESS_SECONDS-29),false);
  assert.equal(isFreshFounderPrincipal(minted.principal,now+3600),false);
  assert.equal(isFreshFounderPrincipal(minted.principal,Number.NaN),false);
});

test('a capability minted at its earliest clock is valid exactly through its 300-second window',async()=>{
  const minted=await authenticateFounderToken(header,config,async()=>({...claims,auth_time:now,iat:now}),()=>now);
  if(!minted.ok)assert.fail('expected minted founder principal');
  assert.equal(isFreshFounderPrincipal(minted.principal,now+FOUNDER_FRESHNESS_SECONDS-1),true);
  assert.equal(isFreshFounderPrincipal(minted.principal,now+FOUNDER_FRESHNESS_SECONDS),true);
  assert.equal(isFreshFounderPrincipal(minted.principal,now+FOUNDER_FRESHNESS_SECONDS+1),false);
});

test('ordinary verified account evidence never satisfies the founder capability check',async()=>{
  const account={
    kind:'account',verifiedEmail:true,verifiedPhone:true,
    provider:'firebase:'+projectId,subject:founderUid,
  };
  assert.equal(isFreshFounderPrincipal(account),false);
});
