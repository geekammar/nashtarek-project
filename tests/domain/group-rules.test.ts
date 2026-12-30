import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateDirectCommitment,evaluateClosing,canWithdraw,type GroupSnapshot} from '../../src/modules/groups/group-rules.ts';
const g:GroupSnapshot={status:'OPEN',terms:{version:2,minimumUnits:20,capacityUnits:30,cutoffAtMs:1000},counts:{committedUnits:16,heldUnits:2}};
const confirmed={termsVersion:2,available:true,confirmedAtMs:900};
test('new commitments respect capacity including held waitlist units',()=>{
  assert.deepEqual(evaluateDirectCommitment(g,{quantity:12,termsVersion:2,nowMs:999}),{allowed:true,remainingUnits:0,termsVersion:2});
  assert.deepEqual(evaluateDirectCommitment(g,{quantity:13,termsVersion:2,nowMs:999}),{allowed:false,reason:'CAPACITY_UNAVAILABLE'});
});
test('reject stale terms and exact cutoff',()=>{
  assert.deepEqual(evaluateDirectCommitment(g,{quantity:1,termsVersion:1,nowMs:999}),{allowed:false,reason:'TERMS_CHANGED'});
  assert.deepEqual(evaluateDirectCommitment(g,{quantity:1,termsVersion:2,nowMs:1000}),{allowed:false,reason:'CUTOFF_REACHED'});
});
test('reject invalid counts, noninteger quantities and closed groups',()=>{
  assert.equal(evaluateDirectCommitment(g,{quantity:0.5,termsVersion:2,nowMs:999}).allowed,false);
  assert.equal(evaluateDirectCommitment({...g,counts:{committedUnits:30,heldUnits:1}},{quantity:1,termsVersion:2,nowMs:999}).allowed,false);
  assert.equal(evaluateDirectCommitment({...g,status:'READY'},{quantity:1,termsVersion:2,nowMs:999}).allowed,false);
});
test('no early close, and waiting offers never count toward MOQ',()=>{
  assert.deepEqual(evaluateClosing({...g,counts:{committedUnits:20,heldUnits:0}},999,confirmed),{transition:'NONE',reason:'BEFORE_CUTOFF'});
  assert.deepEqual(evaluateClosing({...g,counts:{committedUnits:19,heldUnits:1}},1000,confirmed),{transition:'FAILED',reason:'MINIMUM_NOT_REACHED'});
});
test('closing requires supplier evidence for same version at or before cutoff',()=>{
  const full:GroupSnapshot={...g,counts:{committedUnits:22,heldUnits:0}};
  assert.deepEqual(evaluateClosing(full,1000,null),{transition:'FAILED',reason:'SUPPLIER_NOT_CONFIRMED'});
  assert.deepEqual(evaluateClosing(full,1000,{...confirmed,termsVersion:1}),{transition:'FAILED',reason:'SUPPLIER_NOT_CONFIRMED'});
  assert.deepEqual(evaluateClosing(full,1001,{...confirmed,confirmedAtMs:1001}),{transition:'FAILED',reason:'SUPPLIER_NOT_CONFIRMED'});
  assert.deepEqual(evaluateClosing(full,1000,confirmed),{transition:'READY',termsVersion:2,lockedUnits:22});
});
test('withdrawal cutoff is strict and closed group cannot withdraw automatically',()=>{
  assert.equal(canWithdraw(g,999),true);
  assert.equal(canWithdraw(g,1000),false);
  assert.equal(canWithdraw({...g,status:'READY'},999),false);
  assert.equal(canWithdraw({...g,status:'PENDING_REVIEW'},999),true);
  assert.equal(canWithdraw({...g,status:'SUSPENDED'},999),true);
});
