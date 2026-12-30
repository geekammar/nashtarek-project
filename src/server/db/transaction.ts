import type {Pool,PoolClient} from 'pg';

// Dedicated client, one transaction, explicit READ COMMITTED for lock/read ordering.
export async function withWriteTransaction<T>(pool:Pool,work:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await pool.connect();
  let discard=false;
  try{
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '10s'");
    const result=await work(client);
    await client.query('COMMIT');
    return result;
  }catch(error){
    try{await client.query('ROLLBACK')}catch{discard=true}
    throw error;
  }finally{client.release(discard);}
}
