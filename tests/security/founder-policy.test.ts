import test from 'node:test';
import assert from 'node:assert/strict';
import type {Pool} from 'pg';
import {authenticateFounderToken} from '../../src/server/auth/founder-principal.ts';
import {parseFounderPolicyChange,readFounderPolicy,updateFounderPolicy,listFounderPolicyAudit} from '../../src/server/platform-control/founder-policy.ts';

const proposed={expectedVersion:1,buyerMode:'account',organizerMode:'account',guestPilotEnabled:false,privateIntake:false,publicIntake:false};
async function founder(){
  const now=Math.floor(Date.now()/1000);
  const result=await authenticateFounderToken('Bearer test.jwt.token',{projectId:'synthetic-project',founderUid:'synthetic-founder'},
    async()=>({uid:'synthetic-founder',aud:'synthetic-project',iss:'https://securetoken.google.com/synthetic-project',email:'founder@example.invalid',email_verified:true,auth_time:now,iat:now,exp:now+600,
      firebase:{sign_in_provider:'password',sign_in_second_factor:'totp',second_factor_identifier:'synthetic-factor'}}));
  if(!result.ok)assert.fail('synthetic founder not minted');
  return result.principal;
}
function refusingPool(){
  let calls=0;
  return {pool:{connect:async()=>{calls++;throw new Error('secret database error');}} as unknown as Pool,calls:()=>calls};
}
test('policy change allows exact complete shape, copies values and rejects readiness or actor overrides',()=>{
  const value={...proposed};
  const parsed=parseFounderPolicyChange(value);
  assert.deepEqual(parsed,proposed);
  value.privateIntake=true;
  assert.equal(parsed?.privateIntake,false);
  for(const bad of [null,[],{}, {...proposed,version:2},{...proposed,phoneVerifiedReady:true},{...proposed,actor:'founder'},{...proposed,guestPilotReady:true},
    {...proposed,expectedVersion:0},{...proposed,expectedVersion:2147483648},{...proposed,expectedVersion:'1'},{...proposed,expectedVersion:1.5},
    {...proposed,buyerMode:'none'},{...proposed,organizerMode:'guest'},{...proposed,publicIntake:1},{...proposed,privateIntake:null},
    {...proposed,guestPilotEnabled:undefined}]){
    assert.equal(parseFounderPolicyChange(bad),null);
  }
});
test('unminted and cloned principals cannot read, mutate or list audit even with correct fields',async()=>{
  const real=await founder();
  const {pool,calls}=refusingPool();
  for(const fake of [null,{}, {...real},JSON.parse(JSON.stringify(real)),{provider:real.provider,subject:real.subject,evidence:{kind:'account',verifiedEmail:true,verifiedPhone:true}}]){
    assert.deepEqual(await readFounderPolicy(pool,fake),{ok:false,reason:'FOUNDER_REQUIRED'});
    assert.deepEqual(await updateFounderPolicy(pool,fake,proposed),{ok:false,reason:'FOUNDER_REQUIRED'});
    assert.deepEqual(await listFounderPolicyAudit(pool,fake),{ok:false,reason:'FOUNDER_REQUIRED'});
  }
  assert.equal(calls(),0);
});
test('invalid mutation and pagination inputs fail before DB even for a fresh founder',async()=>{
  const real=await founder();
  const {pool,calls}=refusingPool();
  assert.deepEqual(await updateFounderPolicy(pool,real,{...proposed,phoneVerifiedReady:true}),{ok:false,reason:'INVALID_INPUT'});
  for(const [before,limit] of [[0,20],[1,0],[1,51],['1',20],[1,1.5],[1,'20'],[NaN,20]]){
    assert.deepEqual(await listFounderPolicyAudit(pool,real,before,limit),{ok:false,reason:'INVALID_INPUT'});
  }
  assert.equal(calls(),0);
});
test('DB failures from a fresh founder produce only generic errors',async()=>{
  const real=await founder();
  const {pool,calls}=refusingPool();
  for(const result of [await readFounderPolicy(pool,real),await updateFounderPolicy(pool,real,proposed),await listFounderPolicyAudit(pool,real)]){
    assert.deepEqual(result,{ok:false,reason:'DB_UNAVAILABLE'});
  }
  assert.equal(calls(),3);
});
