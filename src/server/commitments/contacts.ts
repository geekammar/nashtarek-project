import {createCipheriv,randomBytes} from 'node:crypto';
import type {ReceiptMethod} from '../../modules/commitments/quote';

export type ReceiptContact=Readonly<{name:string;phone:string;address?:string}>;
export type ContactKey=Readonly<{key:Buffer;version:number}>;
export type ContactContext=Readonly<{commitmentId:string;groupId:string;buyerId:string;termsVersion:number}>;
const text=(v:unknown,limit:number):v is string=>typeof v==='string'&&v.trim().length>0&&v.length<=limit&&!/[\u0000-\u001f\u007f]/.test(v);
export function validContact(value:ReceiptContact,method:ReceiptMethod):boolean{
  return !!value&&text(value.name,120)&&typeof value.phone==='string'&&/^\+[1-9]\d{7,14}$/.test(value.phone)
    &&(method==='delivery'?text(value.address,500):value.address===undefined);
}
export function validContactKey(key:ContactKey):boolean{
  return !!key&&Buffer.isBuffer(key.key)&&key.key.length===32&&Number.isInteger(key.version)&&key.version>0&&key.version<=2147483647;
}
// Called only by trusted server code. Phone is a contact number, not verification evidence.
// AES-256-GCM authenticates the ciphertext and its immutable commitment context.
export function sealContact(contact:ReceiptContact,method:ReceiptMethod,key:ContactKey,context:ContactContext):string{
  if(!validContact(contact,method)||!validContactKey(key))throw new Error('Invalid contact or key');
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key.key,iv);
  cipher.setAAD(Buffer.from(JSON.stringify(['nashtarek-contact-v1',key.version,context.commitmentId,context.groupId,context.buyerId,context.termsVersion,method])));
  const payload=JSON.stringify({name:contact.name.trim(),phone:contact.phone,...(method==='delivery'?{address:contact.address?.trim()}:{} )});
  const data=Buffer.concat([cipher.update(payload,'utf8'),cipher.final()]);
  return JSON.stringify({v:1,iv:iv.toString('base64url'),tag:cipher.getAuthTag().toString('base64url'),data:data.toString('base64url')});
}
