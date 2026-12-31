import type {Pool,PoolClient} from 'pg';
import type {VerifiedPrincipal} from './principal';
import {withWriteTransaction} from '../db/transaction.ts';

export type AccountResult =
  | {ok:true;userId:string;created:boolean}
  | {ok:false;reason:'ACCOUNT_REQUIRED'|'IDENTITY_INVALID'|'ACCOUNT_DISABLED'|'DB_UNAVAILABLE'};

// Accept only post-verification evidence from the server adapter. No email-based account linking.
// Preserve opaque subject exactly: trimming/case folding could merge distinct provider identities.
export function validAccountPrincipal(principal:VerifiedPrincipal):boolean{
  return principal.evidence.kind==='account'&&principal.evidence.verifiedEmail===true
    &&/^firebase:[a-z0-9][a-z0-9-]{0,127}$/.test(principal.provider)
    &&principal.subject.trim().length>0&&principal.subject.length<=128&&!principal.subject.includes('\0');
}
export async function findAccountLocked(client:PoolClient,principal:VerifiedPrincipal){
  const {rows}=await client.query<{id:string;disabled_at:Date|null}>(
    'SELECT u.id,u.disabled_at FROM identities i JOIN users u ON u.id=i.user_id WHERE i.provider=$1 AND i.subject=$2 FOR UPDATE OF u',
    [principal.provider,principal.subject],
  );
  return rows[0]??null;
}
export async function resolveVerifiedAccount(pool:Pool,principal:VerifiedPrincipal):Promise<AccountResult>{
  if(principal.evidence.kind!=='account'||principal.evidence.verifiedEmail!==true)return {ok:false,reason:'ACCOUNT_REQUIRED'};
  if(!validAccountPrincipal(principal))return {ok:false,reason:'IDENTITY_INVALID'};
  try{
    return await withWriteTransaction(pool,async client=>{
      // All identity creators must use this lock. A collision only serializes unrelated accounts.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify([principal.provider,principal.subject])]);
      const existing=await findAccountLocked(client,principal);
      if(existing)return existing.disabled_at!==null?{ok:false,reason:'ACCOUNT_DISABLED'}:{ok:true,userId:existing.id,created:false};
      const created=await client.query<{id:string}>('INSERT INTO users DEFAULT VALUES RETURNING id');
      const id=created.rows[0].id;
      await client.query('INSERT INTO identities (provider,subject,user_id) VALUES ($1,$2,$3)',[principal.provider,principal.subject,id]);
      return {ok:true,userId:id,created:true};
    });
  }catch{return {ok:false,reason:'DB_UNAVAILABLE'};}
}
