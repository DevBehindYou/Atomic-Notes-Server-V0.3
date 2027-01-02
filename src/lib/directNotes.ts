import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from 'mongodb';
import { collections, type NoteDoc } from '../db/collections.js';
import { energyWallet } from './energy.js';
import { ENERGY } from './energyPolicy.js';
import { effectiveNoteLimit } from './noteCapacity.js';
import { mapConcurrent } from './concurrency.js';
import { httpError } from './httpError.js';
import { assertSyncWindow, findSync, finishSync, openManualSync, openSync, recordSyncResult, type SyncOperation } from './syncOperation.js';
import { saveNoteMetadataBatch, type NoteMetadataEntry } from './noteMetadata.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const manifestRow = z.object({
  id:z.guid(), base_version:z.number().int().nonnegative(), kind:z.enum(['text','todo']),
  pinned:z.boolean(), important:z.boolean(), deleted:z.boolean(), enc_v:z.union([z.literal(0),z.literal(1)]),
  created_at:z.iso.datetime(), contentHash:hash, checksum:hash, bytes:z.number().int().positive().max(410000)
}).strict();
const schema = z.object({
  requestId:z.guid(),mode:z.enum(['standard','instant']),rows:z.array(manifestRow).min(1).max(50),
  manualRoot:z.guid().optional(),plan:z.array(z.guid()).min(1).max(1000).optional(),
}).strict();
type Row = z.infer<typeof manifestRow>;
type Reservation = { _id:string; userId:string; hash:string; folder:string; files:Record<string,string>; createdAt:Date };
type Meta = {id?:string|null;name?:string|null;parents?:string[]|null;trashed?:boolean|null;ownedByMe?:boolean|null;
  size?:string|null;sha256Checksum?:string|null;headRevisionId?:string|null};
export interface DirectDrive {
  allocate(n:number):Promise<string[]>;
  metadata(id:string):Promise<Meta>;
  trash(id:string):Promise<void>;
  folder:string;
  account:string;
}
export function validateManifest(raw:unknown) {
  const input=schema.parse(raw);
  const {rows,mode,manualRoot,requestId,plan}=input;
  if(new Set(rows.map(r=>r.id)).size!==rows.length || (mode==='standard' && (manualRoot || rows.length>20)) ||
      (!!plan !== (manualRoot===requestId)) || (plan && (new Set(plan).size!==plan.length || !rows.every(r=>plan.includes(r.id))))) {
    throw httpError('invalid_direct_batch',409);
  }
  return input;
}
export function verifyFile(row:Row, id:string, folder:string, meta:Meta) {
  if (meta.id!==id || meta.name!==row.id+'.atomic' || !meta.ownedByMe || meta.trashed!==false ||
      meta.parents?.length!==1 || meta.parents[0]!==folder || Number(meta.size)!==row.bytes ||
      meta.sha256Checksum!==row.checksum) throw httpError('drive_verification_failed',409);
}
export function assertDirectWindow(user:string, now:number){
  if(ENERGY.standardSyncIntervalMs!==3600000)return;
  const slot=parseInt(digest('hourly-v1/'+user).slice(0,8),16)%3300*1000;
  const wait=slot-now%3600000;
  if(wait>0)throw httpError('sync_cooldown',429,{retry_after_seconds:Math.ceil(wait/1000)});
}

// The route holds notes:<user> independently for begin and commit. The phone
// creates immutable versions, so a stale writer cannot overwrite a newer edit.
export async function directNotes(db:Db,userId:string,sessionToken:string,raw:unknown,commit:boolean,
  provider:()=>Promise<DirectDrive>):Promise<{operation:SyncOperation}|{ticket:object}> {
  const input=validateManifest(raw);
  const {rows,requestId,mode,manualRoot,plan}=input;
  const recorded=await findSync(db,userId,requestId,rows,mode);
  if(recorded && (recorded.manualRoot!==manualRoot || (plan && recorded.manualPlan?.digest!==digest(JSON.stringify(plan)))))
    throw httpError('sync_request_mismatch',409);
  if(recorded?.status==='complete')return {operation:recorded};
  const pending=db.collection<Reservation>('direct_uploads');
  const key=userId+':'+requestId;
  const fingerprint=digest(JSON.stringify(input));
  await pending.deleteMany({userId,createdAt:{$lt:new Date(Date.now()-86400000)}});
  let reservation=await pending.findOne({_id:key});
  if(reservation && reservation.hash!==fingerprint)throw httpError('sync_request_mismatch',409);
  if(commit && !reservation)throw httpError('direct_retry',409);
  const existing=await collections.notes(db).find({_id:{$in:rows.map(r=>r.id)}}).toArray();
  if(existing.some(n=>n.userId!==userId))throw httpError('note_id_conflict',409);
  const byId=new Map(existing.map(n=>[n._id,n]));
  const decided=new Set(recorded?.results.map(r=>r.id));
  const writes:Row[]=[], skipped:Row[]=[];
  let delta=0;
  for(const row of rows){
    if(decided.has(row.id))continue;
    const old=byId.get(row.id);
    if(old && (old.localVersion!==row.base_version || (old.contentHash===row.contentHash && old.deleted===row.deleted))){
      skipped.push(row);continue;
    }
    writes.push(row);
    delta+=Number(!row.deleted)-Number(!!old && !old.deleted);
  }
  const wallet=await energyWallet(db,userId);
  const cap=effectiveNoteLimit(wallet);
  if(delta>0 && await collections.notes(db).countDocuments({userId,deleted:false})+delta>cap)
    throw httpError('note_limit_reached',409,{limit:cap});
  if(!recorded && mode==='standard'){
    const at=new Date();
    assertSyncWindow(mode,wallet,at);
    if(!reservation)assertDirectWindow(userId,+at);
  }
  if(!recorded && writes.length>0 && (!manualRoot || manualRoot===requestId) &&
     wallet.energy<(mode==='standard'?ENERGY.syncStandardCost:ENERGY.syncInstantCost))
    throw httpError('insufficient_energy',409);
  const drive=await provider();
  if(reservation && reservation.folder!==drive.folder)throw httpError('drive_folder_changed',409);
  if(!commit){
    const resume=!!reservation;
    if(!reservation){
      const files:Record<string,string>={};
      const ids=writes.length?await drive.allocate(writes.length):[];
      if(ids.length!==writes.length || new Set(ids).size!==ids.length || ids.some(id=>!/^[-\w]+$/.test(id)))
        throw httpError('drive_allocation_failed',409);
      writes.forEach((r,i)=>{files[r.id]=ids[i]});
      reservation={_id:key,userId,hash:fingerprint,folder:drive.folder,files,createdAt:new Date()};
      await pending.insertOne(reservation);
    }
    return {ticket:{requestId,account:drive.account,folder:drive.folder,files:reservation.files,resume}};
  }
  const files=reservation!.files;
  const entries=await mapConcurrent(writes,6,async (row):Promise<NoteMetadataEntry>=>{
    const id=files[row.id];
    if(!id)throw httpError('direct_retry',409);
    const meta=await drive.metadata(id);
    verifyFile(row,id,drive.folder,meta);
    const old=byId.get(row.id);
    const fields={
      userId,kind:row.kind,pinned:row.pinned,important:row.important,deleted:row.deleted,encV:row.enc_v,
      driveFileId:id, driveRevisionId:meta.headRevisionId??null,contentHash:row.contentHash,
      updatedAt:new Date(),lastSyncedAt:new Date(),syncStatus:'synced' as const
    };
    return old?{id:row.id,fields,existing:old}:{id:row.id,fields,fresh:{
      _id:row.id,...fields,folderId:null,createdAt:new Date(row.created_at),localVersion:1}};
  });
  const op=recorded??(manualRoot
    ?await openManualSync(db,userId,requestId,rows,manualRoot,plan,digest(sessionToken),entries.length>0)
    :await openSync(db,userId,requestId,rows,mode,entries.length===0));
  for(const r of skipped){
    const old=byId.get(r.id)!;
    await recordSyncResult(db,op,r.base_version!==old.localVersion
      ?{id:r.id,ok:false,error:'note_conflict',version:old.localVersion}
      :{id:r.id,ok:true,unchanged:true,version:old.localVersion,updated_at:old.updatedAt.toISOString()});
  }
  if(entries.length)await saveNoteMetadataBatch(db,userId,entries,op._id);
  const operation=await finishSync(db,op);
  // Trash only replaced versions after the new mapping and receipt are durable.
  const obsolete=new Set<string>();
  for(const result of operation.results){
    const old=byId.get(result.id);
    const id=files[result.id];
    if(!id)continue;
    if(result.ok && !result.unchanged){
      if(old && old.driveFileId!==id)obsolete.add(old.driveFileId);
      if(rows.find(r=>r.id===result.id)?.deleted)obsolete.add(id);
    }else if(old?.driveFileId!==id)obsolete.add(id);
  }
  await mapConcurrent([...obsolete],6,async id=>{try{await drive.trash(id)}catch{/* A stale copy must not invalidate the receipt. */}});
  await pending.deleteOne({_id:key});
  return {operation};
}
