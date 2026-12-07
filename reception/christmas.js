import {createHash} from 'node:crypto';
import {normalizeRut} from './rut.js';
import {ReceptionError} from './checkin.js';

const text=(value,max=200)=>{if(value==null)return '';if(typeof value!=='string'||value.length>max)throw new Error('Texto demasiado largo o inválido.');return value.trim();};
const plain=value=>String(value??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/\s+/g,' ');
export function giftDetails(input){
 const data={childName:text(input.childName),gift:text(input.gift,500),code:text(input.code,100)};
 data.childRut=text(input.childRut,30)?normalizeRut(input.childRut):null;
 return data;
}
export function christmasInput(input){
 const data={nombre:text(input.nombre),rut:normalizeRut(input.rut),...giftDetails(input)};
 if(!data.nombre)throw new Error('Completa el nombre del trabajador.');return data;
}
export function previewChristmas(sheet,header,mapping){
 const fields=['nombre','rut','childName','childRut','gift','code'];
 if(!Number.isInteger(header)||header<0||header>=sheet.rows.length-1)throw new Error('Selecciona la fila de encabezados.');
 const used=fields.filter(k=>mapping[k]!==null&&mapping[k]!==undefined&&mapping[k]!=='').map(k=>Number(mapping[k]));
 if(['nombre','rut'].some(k=>mapping[k]===null||mapping[k]===undefined||mapping[k]==='')||used.some(i=>!Number.isInteger(i)||i<0||i>=100)||new Set(used).size!==used.length)throw new Error('Asocia columnas distintas para nombre y RUT del trabajador y los datos opcionales del niño o niña.');
 const counts=new Map(),identities=new Map(),names=new Map();
 return sheet.rows.slice(header+1).map(row=>{
  const raw=Object.fromEntries(fields.map(k=>[k,mapping[k]===null||mapping[k]===undefined||mapping[k]===''?'':String(row.cells[Number(mapping[k])]??'').trim()]));
  let data=raw;const errors=[],warnings=[];const item={number:row.number,data,errors,warnings};
  try{
   data=christmasInput(raw);item.data=data;
   const old=names.get(data.rut);if(old&&plain(old.data.nombre)!==plain(data.nombre)){errors.push('Mismo RUT con nombres de trabajador diferentes.');old.errors.push('Mismo RUT con nombres de trabajador diferentes.');}else if(!old)names.set(data.rut,item);
   let identity;
   if(data.code)identity='code:'+data.rut+':'+plain(data.code);
   else if(data.childRut)identity='rut:'+data.childRut;
   else {const base=data.rut+':'+plain(data.childName),nth=(counts.get(base)||0)+1;counts.set(base,nth);identity='name:'+base+':'+nth;warnings.push('Sin RUT del niño/a: conserva nombre y orden al reimportar. Para corregir sus datos utiliza Editar.');}
   data.key=createHash('sha256').update(identity).digest('hex');
   const duplicate=identities.get(identity);if(duplicate){errors.push('Niño/a o código repetido en la planilla.');duplicate.errors.push('Niño/a o código repetido en la planilla.');}else identities.set(identity,item);
   if(data.childRut){const key='child-rut:'+data.childRut,other=identities.get(key);if(other&&other!==duplicate){errors.push('RUT del niño/a repetido en la planilla.');other.errors.push('RUT del niño/a repetido en la planilla.');}else identities.set(key,item);}
   if(!data.childName)warnings.push('Se mostrará «Niño/a sin nombre informado».');if(!data.gift)warnings.push('Regalo sin informar.');
  }catch(e){errors.push(e.message);}
  return item;
 });
}
export async function christmasEvent(db,eventId,session){
 const event=await db.collection('events').findOne({_id:eventId,tipo:'navidad'},{session});if(!event)throw new ReceptionError('NOT_CHRISTMAS_EVENT',409);return event;
}
// Importación aditiva: una reimportación nunca sustituye regalos ni entregas existentes.
// Todas las filas se guardan dentro de una transacción del controlador.
export async function saveChristmas(db,eventId,rows,user,session){
 await christmasEvent(db,eventId,session);
 const valid=rows.filter(r=>!r.errors.length),families=new Map(valid.map(r=>[r.data.rut,r.data]));
 if(!valid.length)return {workers:0,created:0,skipped:0,rejected:rows.length};
 await db.collection('gift_workers').bulkWrite([...families.values()].map(data=>({updateOne:{filter:{eventId,rut:data.rut},update:{$setOnInsert:{eventId,rut:data.rut,nombre:data.nombre,createdAt:new Date()}},upsert:true}})),{session});
 const workers=await db.collection('gift_workers').find({eventId,rut:{$in:[...families.keys()]}},{session}).toArray(),byRut=new Map(workers.map(w=>[w.rut,w]));
 const existing=await db.collection('gift_children').find({eventId,workerId:{$in:workers.map(w=>w._id)}},{session}).toArray(),known=new Map(existing.map(c=>[String(c.workerId)+':'+c.key,c]));
 const occurrences=new Map();
 for(const row of valid){
  const workerId=byRut.get(row.data.rut)._id,bucket=String(workerId)+':'+plain(row.data.childName),nth=occurrences.get(bucket)||0;occurrences.set(bucket,nth+1);
  let old=known.get(String(workerId)+':'+row.data.key);
  // Compatibilidad con niños ya cargados con códigos: no crear duplicados al usar la nueva plantilla sin código.
  if(!old&&!row.data.code){
   if(row.data.childRut)old=existing.find(c=>String(c.workerId)===String(workerId)&&c.childRut===row.data.childRut);
   else old=existing.filter(c=>String(c.workerId)===String(workerId)&&plain(c.childName)===plain(row.data.childName))[nth];
   if(old)row.data.key=old.key;
  }
  if(old&&['childName','childRut','gift'].some(k=>row.data[k]&&(old[k]||'')!==row.data[k]))throw new ReceptionError('GIFT_IMPORT_CHANGED',409);
 }
 const result=await db.collection('gift_children').bulkWrite(valid.map(({data})=>({updateOne:{filter:{eventId,workerId:byRut.get(data.rut)._id,key:data.key},update:{$setOnInsert:{eventId,workerId:byRut.get(data.rut)._id,key:data.key,code:data.code,childName:data.childName,childRut:data.childRut,gift:data.gift,delivery:null,createdAt:new Date()}},upsert:true}})),{session});
 await db.collection('imports').insertOne({eventId,type:'christmas',operator:user._id,at:new Date(),created:result.upsertedCount,skipped:valid.length-result.upsertedCount,rejected:rows.length-valid.length},{session});
 return {workers:workers.length,created:result.upsertedCount,skipped:valid.length-result.upsertedCount,rejected:rows.length-valid.length};
}
export async function registerGifts(db,event,input,session){
 let rut;try{rut=normalizeRut(input.rut);}catch{throw new ReceptionError('INVALID_RUT');}
 if(typeof input.operationId!=='string'||!/^[a-f0-9-]{36}$/i.test(input.operationId))throw new ReceptionError('INVALID_OPERATION');
 const opened=await db.collection('events').findOne({_id:event._id,tipo:'navidad',estado:'recepcion_abierta',publicSlug:event.publicSlug},{session});if(!opened)throw new ReceptionError('EVENT_CLOSED',409);
 const worker=await db.collection('gift_workers').findOne({eventId:event._id,rut},{session});if(!worker)throw new ReceptionError('GUEST_NOT_FOUND',404);
 const filter={eventId:event._id,workerId:worker._id};
 const children=await db.collection('gift_children').find(filter,{session}).sort({createdAt:1,_id:1}).toArray();if(!children.length)throw new ReceptionError('NO_GIFTS',409);
 const at=new Date(),result=await db.collection('gift_children').updateMany({...filter,delivery:null},{$set:{delivery:{at,operationId:input.operationId,method:'rut',by:null,operator:'Retiro por RUT del trabajador'}}},{session});
 const updated=await db.collection('gift_children').find(filter,{session}).sort({createdAt:1,_id:1}).toArray();
 return {code:result.modifiedCount?'GIFTS_DELIVERED':'GIFTS_ALREADY_DELIVERED',delivered:result.modifiedCount,worker:{nombre:worker.nombre},children:updated.map((c,i)=>({label:c.childName||`Niño/a ${i+1} · sin nombre informado`,gift:c.gift||'Regalo sin informar',at:c.delivery?.at??null}))};
}
export async function undoGift(db,user,eventId,childId,input,session){
 if(!user?.active||user.role!=='admin')throw new ReceptionError('FORBIDDEN',403);await christmasEvent(db,eventId,session);
 const filter={_id:childId,eventId},child=await db.collection('gift_children').findOne(filter,{session});if(!child)throw new ReceptionError('NOT_FOUND',404);
 if(input.confirm!==true||typeof input.at!=='string'||!Number.isFinite(Date.parse(input.at)))throw new ReceptionError('UNDO_CONFIRMATION_REQUIRED');
 if(!child.delivery)return {ok:true,alreadyPending:true};if(new Date(child.delivery.at).toISOString()!==new Date(input.at).toISOString())throw new ReceptionError('GUEST_CHANGED',409);
 await db.collection('gift_reversals').insertOne({eventId,childId,previousDelivery:child.delivery,by:user._id,at:new Date()},{session});
 const result=await db.collection('gift_children').updateOne({...filter,'delivery.at':child.delivery.at},{$set:{delivery:null}},{session});if(result.modifiedCount!==1)throw new ReceptionError('GUEST_CHANGED',409);return {ok:true};
}
export function manualChristmasRow(input){const data=christmasInput(input);data.key=data.code?createHash('sha256').update('code:'+data.rut+':'+plain(data.code)).digest('hex'):data.childRut?createHash('sha256').update('rut:'+data.childRut).digest('hex'):'manual:'+input.operationId;if(typeof input.operationId!=='string'||!/^[a-f0-9-]{36}$/i.test(input.operationId))throw new ReceptionError('INVALID_OPERATION');return {data,errors:[],warnings:[],number:1};}
