import test from 'node:test';
import assert from 'node:assert/strict';
import {authenticateFounderToken,isFreshFounderPrincipal,FOUNDER_FRESHNESS_SECONDS} from '../../src/server/auth/founder-principal.ts';

const now=1800000000;
const projectId='synthetic-project';
const founderUid='synthetic-founder';
const config={projectId,founderUid};
const header='Bearer aaa.bbb.ccc';
const firebase={sign_in_provider:'google.com',sign_in_second_factor:'totp',second_factor_identifier:'synthetic-factor'};
const claims={uid:founderUid,aud:projectId,iss:'https://securetoken.google.com/'+projectId,email:'founder@example.invalid',email_verified:true,auth_time:now-30,iat:now-10,exp:now+3600,firebase};
const authenticate=(value:unknown)=>authenticateFounderToken(header,config,async()=>value,()=>now);

test('founder bearer and configuration errors do not call verifier',async()=>{
  let calls=0;
  const verify=async()=>{calls++;return claims;};
  for(const bad of [null,'','Basic aaa.bbb.ccc','Bearer wrong','Bearer aaa.bbb.ccc\r\nX: y','Bearer '+ 'a'.repeat(16384)+'.b.c']){
    assert.deepEqual(await authenticateFounderToken(bad,config,verify,()=>now),{ok:false,reason:bad?'AUTH_REJECTED':'AUTH_REQUIRED'});
  }
  for(const bad of [{projectId:undefined,founderUid},{projectId,founderUid:undefined},{projectId:' other ',founderUid},{projectId,founderUid:' '},{projectId,founderUid:'x'.repeat(129)}]){
    assert.deepEqual(await authenticateFounderToken(header,bad,verify,()=>now),{ok:false,reason:'AUTH_UNAVAILABLE'});
  }
  assert.equal(calls,0);
});

test('exact authorized Firebase identity and fresh TOTP mint a frozen capability',async()=>{
  let calls=0;
  const result=await authenticateFounderToken(header,config,async token=>{assert.equal(token,'aaa.bbb.ccc');calls++;return claims;},()=>now);
  assert.equal(calls,1);
  assert.equal(result.ok,true);
  if(!result.ok)assert.fail('expected founder');
  assert.deepEqual(result.principal,{kind:'founder',provider:'firebase:'+projectId,subject:founderUid});
  assert.equal(Object.isFrozen(result.principal),true);
  assert.equal(isFreshFounderPrincipal(result.principal,now),true);
  assert.equal(isFreshFounderPrincipal({...result.principal},now),false);
  assert.equal(isFreshFounderPrincipal(JSON.parse(JSON.stringify(result.principal)),now),false);
  assert.equal(isFreshFounderPrincipal(result.principal,claims.auth_time+FOUNDER_FRESHNESS_SECONDS),true);
  assert.equal(isFreshFounderPrincipal(result.principal,claims.auth_time+FOUNDER_FRESHNESS_SECONDS+1),false);
  assert.equal(isFreshFounderPrincipal(result.principal,claims.iat-1),false);
  assert.equal(isFreshFounderPrincipal(result.principal,NaN),false);
  assert.equal(isFreshFounderPrincipal(null,now),false);
  assert.equal(isFreshFounderPrincipal({provider:'firebase:'+projectId,subject:founderUid,evidence:{kind:'account',verifiedEmail:true,verifiedPhone:true}},now),false);
});

test('verified email and forged role cannot authorize a different UID',async()=>{
  for(const uid of ['another-account',founderUid+' ',founderUid.toUpperCase()]){
    assert.deepEqual(await authenticate({...claims,uid,role:'founder',admin:true,founder:true}),{ok:false,reason:'FOUNDER_REQUIRED'});
  }
});

test('malformed claims, wrong issuer/project, tenant and excluded sign-in providers reject',async()=>{
  for(const value of [null,undefined,[],{}, {...claims,aud:'other'}, {...claims,iss:'https://other.invalid'},
    {...claims,uid:''},{...claims,uid:42},{...claims,uid:'x'.repeat(129)},{...claims,email_verified:'true'},
    {...claims,email:' '},{...claims,firebase:null},{...claims,firebase:{...firebase,tenant:'foreign'}},
    ...['anonymous','phone','custom','unknown'].map(sign_in_provider=>({...claims,firebase:{...firebase,sign_in_provider}}))]){
    assert.deepEqual(await authenticate(value),{ok:false,reason:'AUTH_REJECTED'});
  }
});

test('second factor sign-in proof is mandatory: no SMS, flags, enrollment-only or missing identifier',async()=>{
  for(const factor of [undefined,'phone','unknown','TOTP',true]){
    assert.deepEqual(await authenticate({...claims,mfa:true,totpEnrolled:true,firebase:{...firebase,sign_in_second_factor:factor}}),{ok:false,reason:'MFA_REQUIRED'});
  }
  for(const second_factor_identifier of [undefined,'',42,' ']){
    assert.deepEqual(await authenticate({...claims,firebase:{...firebase,second_factor_identifier}}),{ok:false,reason:'MFA_REQUIRED'});
  }
});

test('freshness uses authentication time not token refresh, exact 300-second boundary',async()=>{
  assert.equal((await authenticate({...claims,auth_time:now-300,iat:now})).ok,true);
  assert.deepEqual(await authenticate({...claims,auth_time:now-301,iat:now}),{ok:false,reason:'REAUTH_REQUIRED'});
  for(const patch of [{auth_time:now+1},{iat:now+1},{exp:now},{exp:now-1},{auth_time:'1800000000'},
    {auth_time:now-10.5},{iat:Infinity},{exp:undefined},{auth_time:now,iat:now-1},{auth_time:0}]){
    assert.deepEqual(await authenticate({...claims,...patch}),{ok:false,reason:'AUTH_REJECTED'});
  }
  const nearExpiry=await authenticate({...claims,exp:now+1});
  if(!nearExpiry.ok)assert.fail('expected founder');
  assert.equal(isFreshFounderPrincipal(nearExpiry.principal,now),true);
  assert.equal(isFreshFounderPrincipal(nearExpiry.principal,now+1),false);
});

test('freshness checked after verifier returns; errors never leak token or provider details',async()=>{
  let current=now;
  const result=await authenticateFounderToken(header,config,async()=>{current+=301;return {...claims,auth_time:now,iat:now};},()=>current);
  assert.deepEqual(result,{ok:false,reason:'REAUTH_REQUIRED'});
  const rejected=await authenticateFounderToken(header,config,async()=>{throw new Error('synthetic-secret-token');},()=>now);
  assert.deepEqual(rejected,{ok:false,reason:'AUTH_REJECTED'});
  assert.deepEqual(await authenticateFounderToken(header,config,async()=>claims,()=>NaN),{ok:false,reason:'AUTH_UNAVAILABLE'});
});
