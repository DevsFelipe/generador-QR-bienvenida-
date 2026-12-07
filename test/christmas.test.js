import test from 'node:test';
import assert from 'node:assert/strict';
import {ObjectId} from 'mongodb';
import {randomUUID} from 'node:crypto';
import {christmasInput,previewChristmas,saveChristmas,registerGifts,undoGift,manualChristmasRow} from '../reception/christmas.js';

const map={nombre:0,rut:1,childName:2,childRut:3,gift:4,code:5};
const sheet=rows=>({rows:[{number:1,cells:['Trabajador','RUT','Niño/a','RUT niño/a','Regalo','Código']},...rows.map((cells,i)=>({number:i+2,cells}))]});
const rows=()=>previewChristmas(sheet([['Trabajador ficticio','12345678-5','Ana','','Libro','hija-1'],['Trabajador ficticio','12.345.678-5','Benjamín','','Juego','hijo-2']]),0,map);
function fixture(){
 const event={_id:new ObjectId(),tipo:'navidad',estado:'recepcion_abierta',publicSlug:'a'.repeat(32)},legacy={_id:new ObjectId(),eventId:new ObjectId(),checkIn:{at:new Date()},rut:'12345678-5'};
 const records={events:[event],gift_workers:[],gift_children:[],gift_reversals:[],imports:[],guests:[legacy]};
 const equal=(a,b)=>String(a)===String(b),matches=(doc,filter)=>Object.entries(filter).every(([key,v])=>{const actual=key.split('.').reduce((o,k)=>o?.[k],doc);if(v===null)return actual==null;if(v?.$in)return v.$in.some(x=>equal(x,actual));return equal(v,actual);});
 const db={collection:name=>({
  findOne:async filter=>records[name].find(d=>matches(d,filter))||null,
  find(filter){const found=()=>records[name].filter(d=>matches(d,filter));return{sort(){return this;},toArray:async()=>found()};},
  bulkWrite:async operations=>{let upsertedCount=0;for(const {updateOne:op} of operations){let doc=records[name].find(d=>matches(d,op.filter));if(!doc){doc={_id:new ObjectId(),...op.update.$setOnInsert};records[name].push(doc);upsertedCount++;}}return{upsertedCount};},
  insertOne:async data=>{records[name].push(data);return{insertedId:data._id};},
  updateMany:async(filter,update)=>{let modifiedCount=0;for(const doc of records[name].filter(d=>matches(d,filter))){Object.assign(doc,update.$set);modifiedCount++;}return{modifiedCount};},
  updateOne:async(filter,update)=>{const doc=records[name].find(d=>matches(d,filter));if(doc)Object.assign(doc,update.$set);return{modifiedCount:doc?1:0};}
 })};return{db,event,records,user:{_id:new ObjectId(),active:true,role:'admin'},input:{rut:'12345678-5',operationId:randomUUID()}};
}
test('Navidad admite trabajador repetido, niños distintos y todos los campos del niño opcionales',()=>{
 assert.deepEqual(rows().map(r=>r.errors),[[],[]]);assert.equal(rows()[0].data.rut,rows()[1].data.rut);assert.notEqual(rows()[0].data.key,rows()[1].data.key);
 const parsed=previewChristmas(sheet([['Persona','12345678-5','','','',''],['Persona','12345678-5','','','','']]),0,map);assert.deepEqual(parsed.map(r=>r.errors),[[],[]]);assert.notEqual(parsed[0].data.key,parsed[1].data.key);assert.ok(parsed[0].warnings.length);
 assert.equal(christmasInput({nombre:'Persona',rut:'12345678-5'}).childRut,null);
});
test('Navidad detecta RUT incorrecto, referencias repetidas y niño con RUT repetido entre trabajadores',()=>{
 const parsed=previewChristmas(sheet([['Persona','12345678-5','Ana','17412047-1','Libro','a'],['Otra','21777924-3','Ana','17412047-1','Libro','b'],['Persona','12345678-5','Otro','','Juego','a'],['Mal','12345678-1','','','','']]),0,map);
 assert.ok(parsed.every(r=>r.errors.length));assert.throws(()=>christmasInput({nombre:'Persona',rut:'12345678-5',childRut:'17412047-2'}));
 assert.throws(()=>previewChristmas(sheet([['Persona','12345678-5']]),0,{nombre:0,rut:0}));
});
test('Importación agrupa trabajadores, es idempotente y no toca nóminas históricas',async()=>{
 const f=fixture(),legacy=JSON.stringify(f.records.guests);const first=await saveChristmas(f.db,f.event._id,rows(),f.user);
 assert.equal(first.workers,1);assert.equal(first.created,2);assert.equal(f.records.gift_workers.length,1);assert.equal(f.records.gift_children.length,2);assert.equal(JSON.stringify(f.records.guests),legacy);
 const repeat=await saveChristmas(f.db,f.event._id,rows(),f.user);assert.equal(repeat.created,0);assert.equal(repeat.skipped,2);
});
test('RUT del trabajador entrega todos sus regalos y el reintento mantiene fecha original sin exponer RUT de niños',async()=>{
 const f=fixture();await saveChristmas(f.db,f.event._id,rows(),f.user);const first=await registerGifts(f.db,f.event,f.input);assert.equal(first.delivered,2);assert.equal(first.children.length,2);assert.equal(first.worker.nombre,'Trabajador ficticio');assert.ok(first.children.every(c=>c.at));
 const before=JSON.stringify(f.records.gift_children);const repeat=await registerGifts(f.db,f.event,{...f.input,operationId:randomUUID()});assert.equal(repeat.code,'GIFTS_ALREADY_DELIVERED');assert.equal(repeat.delivered,0);assert.equal(JSON.stringify(f.records.gift_children),before);
 assert.deepEqual(Object.keys(first.worker),['nombre']);assert.deepEqual(Object.keys(first.children[0]),['label','gift','at']);
});
test('Consultas simultáneas no duplican entregas',async()=>{
 const f=fixture();await saveChristmas(f.db,f.event._id,rows(),f.user);const result=await Promise.all(Array.from({length:40},()=>registerGifts(f.db,f.event,{...f.input,operationId:randomUUID()})));
 assert.equal(result.reduce((n,r)=>n+r.delivered,0),2);assert.equal(result.filter(r=>r.code==='GIFTS_DELIVERED').length,1);
});
test('Evento cerrado, RUT ajeno, tipo histórico e identificador inválido impiden retiros',async()=>{
 const f=fixture();await saveChristmas(f.db,f.event._id,rows(),f.user);f.event.estado='cerrado';await assert.rejects(registerGifts(f.db,f.event,f.input),e=>e.code==='EVENT_CLOSED');f.event.estado='recepcion_abierta';
 await assert.rejects(registerGifts(f.db,f.event,{...f.input,rut:'17412047-1'}),e=>e.code==='GUEST_NOT_FOUND');await assert.rejects(registerGifts(f.db,f.event,{...f.input,operationId:'mal'}),e=>e.code==='INVALID_OPERATION');
 await assert.rejects(registerGifts(f.db,{...f.event,_id:new ObjectId()},f.input),e=>e.code==='EVENT_CLOSED');f.event.tipo='evento';await assert.rejects(saveChristmas(f.db,f.event._id,rows(),f.user),e=>e.code==='NOT_CHRISTMAS_EVENT');assert.ok(f.records.gift_children.every(c=>c.delivery===null));
});
test('Reimportación conserva entregas; un niño nuevo queda pendiente hasta próximo retiro',async()=>{
 const f=fixture();await saveChristmas(f.db,f.event._id,rows(),f.user);await registerGifts(f.db,f.event,f.input);const old=JSON.stringify(f.records.gift_children);
 await saveChristmas(f.db,f.event._id,rows(),f.user);assert.equal(JSON.stringify(f.records.gift_children),old);
 const extra=manualChristmasRow({nombre:'Trabajador ficticio',rut:'12345678-5',childName:'Carla',operationId:randomUUID()});await saveChristmas(f.db,f.event._id,[extra],f.user);assert.equal(f.records.gift_children[2].delivery,null);
 assert.equal((await registerGifts(f.db,f.event,{...f.input,operationId:randomUUID()})).delivered,1);
 const changed=rows();changed[0].data.gift='Otro regalo';await assert.rejects(saveChristmas(f.db,f.event._id,changed,f.user),e=>e.code==='GIFT_IMPORT_CHANGED');
});
test('Anulación por niño conserva los demás regalos e historial y exige administrador y fecha vigente',async()=>{
 const f=fixture();await saveChristmas(f.db,f.event._id,rows(),f.user);await registerGifts(f.db,f.event,f.input);const child=f.records.gift_children[0],other=f.records.gift_children[1],date=other.delivery.at,input={confirm:true,at:child.delivery.at.toISOString()};
 await assert.rejects(undoGift(f.db,{...f.user,role:'receptionist'},f.event._id,child._id,input),e=>e.code==='FORBIDDEN');await assert.rejects(undoGift(f.db,f.user,f.event._id,child._id,{...input,at:new Date(0).toISOString()}),e=>e.code==='GUEST_CHANGED');
 await undoGift(f.db,f.user,f.event._id,child._id,input);assert.equal(child.delivery,null);assert.equal(other.delivery.at,date);assert.equal(f.records.gift_reversals.length,1);await undoGift(f.db,f.user,f.event._id,child._id,input);assert.equal(f.records.gift_reversals.length,1);
});
test('Alta manual y Excel con el mismo código usan la misma identidad estable',()=>{
 const r=rows()[0];assert.equal(manualChristmasRow({...r.data,operationId:randomUUID()}).data.key,r.data.key);assert.throws(()=>manualChristmasRow({...r.data,operationId:'x'}));
});
test('Nueva plantilla sin código reimporta niños existentes sin duplicar ni perder entregas',async()=>{
 const f=fixture(),original=rows();original[0].data.childRut='17412047-1';
 await saveChristmas(f.db,f.event._id,original,f.user);await registerGifts(f.db,f.event,f.input);const before=JSON.stringify(f.records.gift_children);
 const next=previewChristmas(sheet([['Trabajador ficticio','12345678-5','Ana','17412047-1','Libro'],['Trabajador ficticio','12345678-5','Benjamín','','Juego']]),0,{nombre:0,rut:1,childName:2,childRut:3,gift:4});
 const result=await saveChristmas(f.db,f.event._id,next,f.user);assert.equal(result.created,0);assert.equal(result.skipped,2);assert.equal(f.records.gift_children.length,2);assert.equal(JSON.stringify(f.records.gift_children),before);
});
