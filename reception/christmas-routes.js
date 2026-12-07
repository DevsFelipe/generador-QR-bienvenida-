import express from 'express';
import multer from 'multer';
import ExcelJS from 'exceljs';
import {randomUUID} from 'node:crypto';
import {store} from './store.js';
import {ReceptionError,objectId} from './checkin.js';
import {readExcel} from './excel.js';
import {previewChristmas,saveChristmas,christmasEvent,undoGift,manualChristmasRow,giftDetails} from './christmas.js';
export const christmasRoutes=express.Router();
const previews=new Map(),upload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1}});
christmasRoutes.use((req,res,next)=>{if(req.user.role!=='admin')throw new ReceptionError('FORBIDDEN',403);next();});
async function transaction(fn){const {db,client}=await store(),session=client.startSession();try{return await session.withTransaction(()=>fn(db,session),{readConcern:{level:'snapshot'},writeConcern:{w:'majority'}});}catch(e){if(e.code===11000)throw new ReceptionError('DUPLICATE_CHILD',409);throw e;}finally{await session.endSession();}}
function rows(req){const p=previews.get(req.body.previewId);if(!p||p.user!==String(req.user._id)||p.expires<Date.now())throw new ReceptionError('PREVIEW_EXPIRED');const sheet=p.sheets[Number(req.body.sheet)];if(!sheet)throw new ReceptionError('INVALID_SHEET');return previewChristmas(sheet,Number(req.body.header),req.body.mapping||{});}
christmasRoutes.get('/template',async(req,res)=>{const book=new ExcelJS.Workbook(),s=book.addWorksheet('Regalos');s.addRow(['nombre trabajador','rut trabajador','nombre niño o niña','rut niño o niña','regalo','codigo niño']);s.addRow(['Trabajador de ejemplo','12345678-5','Niña de ejemplo','','Juego de mesa','hija-1']);s.addRow(['Trabajador de ejemplo','12345678-5','Niño de ejemplo','','Libro','hijo-2']);s.columns.forEach(c=>c.width=28);res.attachment('plantilla-regalos-navidad.xlsx').send(Buffer.from(await book.xlsx.writeBuffer()));});
christmasRoutes.post('/excel',upload.single('file'),async(req,res)=>{
 if(!req.file||!(/\.xlsx$/i.test(req.file.originalname)))throw new ReceptionError('XLSX_REQUIRED');const sheets=await readExcel(req.file.buffer);for(const [k,p] of previews)if(p.expires<Date.now())previews.delete(k);if(previews.size>=5)previews.delete(previews.keys().next().value);
 const previewId=randomUUID();previews.set(previewId,{user:String(req.user._id),expires:Date.now()+1800000,sheets});res.json({previewId,sheets});
});
christmasRoutes.post('/preview',(req,res)=>{try{res.json(rows(req));}catch(e){if(e instanceof ReceptionError)throw e;res.status(400).json({code:'VALIDATION',message:e.message});}});
christmasRoutes.post('/events/:event/import',async(req,res)=>{
 let parsed;try{parsed=rows(req);}catch(e){if(e instanceof ReceptionError)throw e;return res.status(400).json({code:'VALIDATION',message:e.message});}
 if(parsed.some(r=>r.errors.length)&&req.body.excludeInvalid!==true)throw new ReceptionError('INVALID_ROWS');const eventId=objectId(req.params.event);
 res.json(await transaction((db,session)=>saveChristmas(db,eventId,parsed,req.user,session)));
});
christmasRoutes.post('/events/:event/children',async(req,res)=>{let row;try{row=manualChristmasRow(req.body);}catch(e){return res.status(400).json({code:'VALIDATION',message:e.message});}res.json(await transaction((db,s)=>saveChristmas(db,objectId(req.params.event),[row],req.user,s)));});
christmasRoutes.get('/events/:event',async(req,res)=>{
 const {db}=await store(),eventId=objectId(req.params.event);await christmasEvent(db,eventId);
 const workers=await db.collection('gift_workers').find({eventId}).sort({nombre:1}).toArray(),children=await db.collection('gift_children').find({eventId}).sort({createdAt:1,_id:1}).toArray();res.json({workers,children});
});
christmasRoutes.put('/events/:event/children/:child',async(req,res)=>{
 const {db}=await store(),eventId=objectId(req.params.event),childId=objectId(req.params.child);await christmasEvent(db,eventId);
 const child=await db.collection('gift_children').findOne({_id:childId,eventId});if(!child)throw new ReceptionError('NOT_FOUND',404);
 // No editar regalos ya retirados: primero debe anularse la entrega para corregirlos.
 if(child.delivery)throw new ReceptionError('GIFT_ALREADY_DELIVERED',409);
 let data;try{data=giftDetails(req.body);}catch(e){return res.status(400).json({code:'VALIDATION',message:e.message});}
 try{const result=await db.collection('gift_children').updateOne({_id:childId,eventId,delivery:null},{$set:{childName:data.childName,childRut:data.childRut,gift:data.gift,updatedAt:new Date(),updatedBy:req.user._id}});if(!result.matchedCount)throw new ReceptionError('GUEST_CHANGED',409);res.json({ok:true});}catch(e){if(e.code===11000)throw new ReceptionError('DUPLICATE_CHILD',409);throw e;}
});
christmasRoutes.delete('/events/:event/children/:child/delivery',async(req,res)=>{
 const eventId=objectId(req.params.event),childId=objectId(req.params.child);res.json(await transaction(async(db,s)=>{const user=await db.collection('reception_users').findOne({_id:req.user._id,active:true},{session:s});return undoGift(db,user,eventId,childId,req.body,s);}));
});
christmasRoutes.get('/events/:event/report.xlsx',async(req,res)=>{
 const {db}=await store(),eventId=objectId(req.params.event),event=await christmasEvent(db,eventId),workers=await db.collection('gift_workers').find({eventId}).toArray(),byId=new Map(workers.map(w=>[String(w._id),w])),children=await db.collection('gift_children').find({eventId}).sort({workerId:1,createdAt:1,_id:1}).toArray();
 const book=new ExcelJS.Workbook(),sheet=book.addWorksheet('Retiro de regalos');sheet.addRow(['Evento','Trabajador','RUT trabajador','Código niño/a','Nombre niño/a','RUT niño/a','Regalo','Estado','Fecha retiro (Chile)','Método']);
 for(const child of children){const worker=byId.get(String(child.workerId));sheet.addRow([event.nombre,worker?.nombre||'',worker?.rut||'',child.code||'',child.childName||'',child.childRut||'',child.gift||'',child.delivery?'Entregado':'Pendiente',child.delivery?.at?new Intl.DateTimeFormat('es-CL',{dateStyle:'short',timeStyle:'medium',timeZone:'America/Santiago'}).format(new Date(child.delivery.at)):'',child.delivery?.method||'']);}
 sheet.columns.forEach(c=>c.width=28);sheet.getRow(1).font={bold:true};sheet.views=[{state:'frozen',ySplit:1}];sheet.autoFilter='A1:J1';res.attachment('retiro-regalos-navidad.xlsx').send(Buffer.from(await book.xlsx.writeBuffer()));
});
