import test from 'node:test';
import assert from 'node:assert/strict';
import {authenticateVerifiedToken,extractBearer} from '../../src/server/auth/principal.ts';
const project='demo-test-project';
const header='Bearer aaa.bbb.ccc';
const claims={uid:'synthetic-user',aud:project,iss:'https://securetoken.google.com/'+project,email:'example@example.invalid',email_verified:true,firebase:{sign_in_provider:'google.com'}};
test('missing or malformed bearer is denied without invoking verifier',async()=>{
  let invoked=false;
  const verify=async()=>{invoked=true;return claims};
  for(const h of [null,'Basic aaa','Bearer abc','Bearer aaa.bbb.ccc extra','Bearer aaa.bbb.','Bearer '+ 'a'.repeat(17000)])assert.equal((await authenticateVerifiedToken(h,project,verify)).ok,false);
  assert.equal(invoked,false);assert.equal(extractBearer(header),'aaa.bbb.ccc');
});
test('verified account maps to internal identity evidence without contact details',async()=>{
  assert.deepEqual(await authenticateVerifiedToken(header,project,async()=>claims),{ok:true,principal:{provider:'firebase:'+project,subject:'synthetic-user',evidence:{kind:'account',verifiedEmail:true,verifiedPhone:false}}});
});
test('a failed verifier, foreign project, invalid issuer and unknown provider fail closed',async()=>{
  assert.equal((await authenticateVerifiedToken(header,project,async()=>{throw Error('revoked')})).ok,false);
  for(const c of [{...claims,aud:'other-project'},{...claims,iss:'https://wrong.invalid'},{...claims,uid:''},{...claims,firebase:{sign_in_provider:'custom'}}])assert.equal((await authenticateVerifiedToken(header,project,async()=>c)).ok,false);
});
test('anonymous and unverified accounts do not acquire verified evidence; phone mode stays unavailable',async()=>{
  const a=await authenticateVerifiedToken(header,project,async()=>({...claims,firebase:{sign_in_provider:'anonymous'}}));
  assert.ok(a.ok);assert.deepEqual(a.principal.evidence,{kind:'anonymous'});
  const b=await authenticateVerifiedToken(header,project,async()=>({...claims,email_verified:'true',firebase:{sign_in_provider:'phone'}}));
  assert.ok(b.ok);assert.deepEqual(b.principal.evidence,{kind:'account',verifiedEmail:false,verifiedPhone:false});
});
