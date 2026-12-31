import test from 'node:test';
import assert from 'node:assert/strict';
import {createDecipheriv,randomBytes} from 'node:crypto';
import {sealContact,validContact,validContactKey} from '../../src/server/commitments/contacts.ts';
const key={key:randomBytes(32),version:1};
const context={commitmentId:'synthetic-commitment',groupId:'synthetic-group',buyerId:'synthetic-buyer',termsVersion:1};
const contact={name:'Synthetic buyer',phone:'+201000000001',address:'Synthetic address'};
function decrypt(payload:string,groupId=context.groupId){
 const envelope=JSON.parse(payload) as {v:number;iv:string;tag:string;data:string};
 assert.equal(envelope.v,1);
 const decipher=createDecipheriv('aes-256-gcm',key.key,Buffer.from(envelope.iv,'base64url'));
 decipher.setAAD(Buffer.from(JSON.stringify(['nashtarek-contact-v1',key.version,context.commitmentId,groupId,context.buyerId,context.termsVersion,'delivery'])));
 decipher.setAuthTag(Buffer.from(envelope.tag,'base64url'));
 return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.data,'base64url')),decipher.final()]).toString('utf8'));
}
test('contacts enforce receipt method and non-verified E.164 contact format',()=>{
 assert.equal(validContact(contact,'delivery'),true);
 assert.equal(validContact(contact,'pickup'),false);
 assert.equal(validContact({name:contact.name,phone:contact.phone},'delivery'),false);
 assert.equal(validContact({...contact,phone:'invalid'},'delivery'),false);
 assert.equal(validContactKey({version:0,key:key.key}),false);
 assert.equal(validContactKey({version:1,key:Buffer.alloc(16)}),false);
});
test('contact ciphertext authenticates context and never includes plaintext',()=>{
 const a=sealContact(contact,'delivery',key,context);
 const b=sealContact(contact,'delivery',key,context);
 assert.notEqual(a,b);
 assert.equal(a.includes(contact.name),false);
 assert.equal(a.includes(contact.phone),false);
 assert.equal(a.includes(contact.address),false);
 assert.deepEqual(decrypt(a),contact);
 assert.throws(()=>decrypt(a,'wrong-group'));
 const envelope=JSON.parse(a) as {tag:string};
 const tampered=Buffer.from(envelope.tag,'base64url');tampered[0]^=1;
 assert.throws(()=>decrypt(JSON.stringify({...envelope,tag:tampered.toString('base64url')})));
});
