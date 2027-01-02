import {createHash,createPrivateKey,createPublicKey,generateKeyPairSync,sign} from 'node:crypto';
import type {Db} from 'mongodb';
import {z} from 'zod';
import {collections,type NoteDoc} from '../db/collections.js';
import {withTransaction} from '../db/mongo.js';
import {decryptToken,encryptToken} from './crypto.js';
import {getOAuthClientForServerAuthCode} from './googleOAuth.js';
import {httpError} from './httpError.js';
import {mapConcurrent} from './concurrency.js';
import {migrateAtomicFile} from '../types/atomicFile.js';
import {noteContentHash} from './contentHash.js';

const hex=(text:string)=>createHash('sha256').update(text).digest('hex');
const changed=()=>httpError('vault_snapshot_changed',409);
const generation=(v:string)=>hex('vault-v1/'+v).slice(0,32);

async function signer(db:Db){
  const keys=db.collection<{_id:string;sealed:string}>('archive_signers');
  const _id='locked-v2';
  let row=await keys.findOne({_id});
  if(!row){
    const {privateKey}=generateKeyPairSync('ed25519');
    const sealed=encryptToken(privateKey.export({format:'pem',type:'pkcs8'}).toString());
    await keys.updateOne({_id},{$setOnInsert:{sealed}},{upsert:true});
    row=await keys.findOne({_id});
  }
  if(!row)throw changed();
  return createPrivateKey(decryptToken(row.sealed));
}
export async function publicArchiveKey(db:Db){
  return Buffer.from(createPublicKey(await signer(db)).export({format:'jwk'}).x!,'base64url').toString('base64');
}

export function sealedEntry(m:NoteDoc,raw:unknown){
  const f=migrateAtomicFile(raw);
  if(!m.contentHash||f.encV!==1||m.encV!==1||f.id!==m._id||m.kind!==f.kind||f.title||f.body||f.items.length||
    !f.payload||m.contentHash!==noteContentHash({...f,enc_v:1})||m.pinned!==f.pinned||!!m.important!==!!f.important)throw changed();
  const updatedAt=m.updatedAt.toISOString();
  const record=JSON.stringify({id:m._id,kind:m.kind,title:'',body:'',items:[],pinned:m.pinned,
    important:!!m.important,deleted:m.deleted,createdAt:m.createdAt.toISOString(),updatedAt,encV:1,payload:f.payload});
  return {id:m._id,path:'notes/'+m._id+'.json',kind:m.kind,deleted:m.deleted,sealed:true,
    bytes:Buffer.byteLength(record),sha256:hex(record),updatedAt};
}

const resetSchema=z.object({digest:z.string().regex(/^[a-f0-9]{64}$/),verifier:z.string().base64().max(128),
  code:z.string().min(1).max(4096)}).strict();

// Caller holds the notes lock. Both passes re-read every sealed file, including recycled notes.
export async function archiveVault(db:Db,userId:string,read:(id:string)=>Promise<unknown>,reset?:unknown){
  const current=await collections.vaults(db).findOne({_id:userId});
  if(!current||current.encV!==1||current.kdfMemory!==65536||current.kdfIterations!==3||current.kdfParallelism!==1)throw changed();
  const notes=await collections.notes(db).find({userId,encV:{$ne:0}}).sort({_id:1}).toArray();
  if(notes.length>5000)throw changed();
  const entries=await mapConcurrent(notes,5,async n=>sealedEntry(n,await read(n.driveFileId)));
  const old=generation(current.verifier);
  const inventory='AtomicNotes/locked/v2\n'+JSON.stringify({generation:old,
    salt:createHash('sha256').update('atomic-notes-vault-v1|'+userId).digest('base64'),verifier:current.verifier,
    manifest:{format:'atomic-notes-archive',version:1,requires:[],createdAt:current.createdAt.toISOString(),
      vault:{encVersion:1,kdf:{memory:65536,iterations:3,parallelism:1}},entries},
    revisions:notes.map(n=>n.localVersion),attachments:'inline-v1'});
  const digest=hex(inventory);
  if(reset===undefined){
    const signature=sign(null,Buffer.from(inventory),await signer(db)).toString('base64');
    return {inventory,signature,digest,generation:old,count:notes.length};
  }
  const input=resetSchema.parse(reset);
  if(input.digest!==digest||input.verifier===current.verifier||Buffer.from(input.verifier,'base64').length!==55)throw changed();
  const google=await collections.googleAccounts(db).findOne({userId});
  if(!google)throw changed();
  const auth=getOAuthClientForServerAuthCode();
  const {tokens}=await auth.getToken(input.code);
  if(!tokens.id_token)throw changed();
  const claims=(await auth.verifyIdToken({idToken:tokens.id_token,audience:process.env.GOOGLE_CLIENT_ID!})).getPayload();
  if(!claims||claims.sub!==google.googleAccountId||Math.abs(Date.now()-claims.iat*1000)>300000)throw changed();
  const createdAt=new Date(),next=generation(input.verifier);
  await withTransaction(async session=>{
    if(await db.collection('direct_uploads').findOne({userId,createdAt:{$gt:new Date(Date.now()-3600000)}},{session}))throw changed();
    const moved=await collections.vaults(db).updateOne({_id:userId,verifier:current.verifier},
      {$set:{verifier:input.verifier,generation:next,createdAt}},{session});
    if(moved.modifiedCount!==1)throw changed();
    await db.collection<{_id:string;userId:string;digest:string;vault:typeof current;createdAt:Date}>('archived_vaults').insertOne({_id:userId+':'+old,userId,digest,vault:current,createdAt},{session});
    if(notes.length)await db.collection('archived_vault_notes').insertMany(notes.map(note=>({userId,generation:old,note})),{session});
    const retired=await collections.notes(db).deleteMany({userId,encV:1,_id:{$in:notes.map(n=>n._id)}},{session});
    if(retired.deletedCount!==notes.length)throw changed();
    await db.collection('direct_uploads').deleteMany({userId},{session});
  });
  return {generation:next};
}
