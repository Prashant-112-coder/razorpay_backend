const express = require("express");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const { Pool } = require("pg");
const router = express.Router();
const db = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL, max: 3, idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false
}) : null;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const UPI_ID = process.env.UPI_ID || "prashantikkalaki143-3@oksbi";
const UPI_PAYEE_NAME = process.env.UPI_PAYEE_NAME || "Prashant Ikkalaki";
const API_URL = process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL || "https://razorpay-backend-ke6v.onrender.com";
const TOKEN_SECRET = process.env.DOWNLOAD_TOKEN_SECRET || ADMIN_TOKEN || process.env.RAZORPAY_KEY_SECRET;
function id(prefix) { return prefix + "_" + crypto.randomBytes(12).toString("hex"); }
function equal(a,b) { const x=Buffer.from(String(a||"")); const y=Buffer.from(String(b||"")); return x.length===y.length && crypto.timingSafeEqual(x,y); }
function database(req,res,next) { if(!db) return res.status(503).json({success:false,message:"UPI checkout requires DATABASE_URL to be configured in Render."}); next(); }
function admin(req,res,next) {
  if(!ADMIN_TOKEN) return res.status(503).json({success:false,message:"Set ADMIN_TOKEN in Render to enable UPI review."});
  const cookie=req.headers.cookie && req.headers.cookie.split(";").map(x=>x.trim()).find(x=>x.startsWith("admin_session="));
  const token=cookie ? cookie.slice("admin_session=".length) : "";
  const bearer=(req.get("Authorization")||"").replace(/^Bearer\s+/i,"");
  let valid=false;
  if(token) {
    const parts=token.split(".");
    if(parts.length===2) {
      const sig=crypto.createHmac("sha256",ADMIN_TOKEN).update(parts[0]).digest("base64url");
      if(equal(sig,parts[1])) { try { valid=JSON.parse(Buffer.from(parts[0],"base64url").toString()).exp>Date.now()/1000; } catch(e) {} }
    }
  }
  if(!valid && bearer) valid=equal(bearer,ADMIN_TOKEN);
  if(!valid) return res.status(401).json({success:false,message:"Unauthorized."});
  next();
}
function signedDownload(orderId) {
  if(!TOKEN_SECRET) throw new Error("Configure DOWNLOAD_TOKEN_SECRET in Render.");
  const body=Buffer.from(JSON.stringify({orderId:orderId,exp:Math.floor(Date.now()/1000)+604800})).toString("base64url");
  return body+"."+crypto.createHmac("sha256",TOKEN_SECRET).update(body).digest("base64url");
}
function verifyDownload(token) {
  if(!TOKEN_SECRET) return null;
  const p=String(token||"").split(".");
  if(p.length!==2) return null;
  const expected=crypto.createHmac("sha256",TOKEN_SECRET).update(p[0]).digest("base64url");
  if(!equal(expected,p[1])) return null;
  try { const data=JSON.parse(Buffer.from(p[0],"base64url").toString()); return data.orderId && data.exp>Date.now()/1000 ? data : null; } catch(e) { return null; }
}
const catalog={
  "modern-resume-pack":"Modern Resume Pack",
  "ats-classic-85":"ATS Classic — 85+ Ready",
  "tech-focus-90":"Tech Focus — 90+ Ready",
  "executive-minimal-90":"Executive Minimal — 90+ Ready",
  "fresher-impact-95":"Fresher Impact — 95+ Ready",
  "data-analytics-95":"Data & Analytics — 95+ Ready",
  "ultra-clean-100":"Ultra Clean — 100 Structure"
};
router.post("/upi/create-intent",database,async(req,res)=>{
  const productId=typeof req.body.productId==="string"?req.body.productId:"";
  const name=typeof req.body.customer?.name==="string"?req.body.customer.name.trim().slice(0,100):"";
  const email=typeof req.body.customer?.email==="string"?req.body.customer.email.trim().slice(0,160).toLowerCase():"";
  if(!catalog[productId]) return res.status(400).json({success:false,message:"Invalid template."});
  if(!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({success:false,message:"Enter a valid name and email."});
  try {
    const customer=await db.query("insert into customers(id,name,email) values($1,$2,$3) on conflict(email) do update set name=excluded.name returning id",[id("cus"),name,email]);
    const orderId=id("ord");
    const orderNumber="RC-UPI-"+Date.now().toString(36).toUpperCase()+"-"+crypto.randomBytes(3).toString("hex").toUpperCase();
    const accessToken=crypto.randomBytes(32).toString("hex");
    const accessHash=crypto.createHash("sha256").update(accessToken).digest("hex");
    await db.query("insert into orders(id,order_number,customer_id,product_id,status,amount,currency,payment_method,upi_status,access_token_hash) values($1,$2,$3,$4,'PENDING',4900,'INR','UPI','AWAITING_PAYMENT',$5)",[orderId,orderNumber,customer.rows[0].id,productId,accessHash]);
    const params=new URLSearchParams({pa:UPI_ID,pn:UPI_PAYEE_NAME,am:"49.00",cu:"INR",tn:"ResumeCraft "+orderNumber,tr:orderNumber});
    res.status(201).json({success:true,orderNumber:orderNumber,accessToken:accessToken,amount:4900,currency:"INR",product:{id:productId,name:catalog[productId]},upiId:UPI_ID,payeeName:UPI_PAYEE_NAME,upiUri:"upi://pay?"+params.toString()});
  } catch(e) { console.error("UPI create intent:",e.message); res.status(500).json({success:false,message:"Could not create UPI payment request."}); }
});
router.post("/upi/submit",database,async(req,res)=>{
  const order=req.body.orderNumber||"";
  const token=req.body.accessToken||"";
  const utr=String(req.body.utr||"").trim().replace(/\s+/g,"");
  if(typeof order!=="string" || typeof token!=="string" || token.length!==64 || !/^[A-Za-z0-9-]{8,35}$/.test(utr)) return res.status(400).json({success:false,message:"Enter a valid UPI transaction reference (UTR)."});
  try {
    const hash=crypto.createHash("sha256").update(token).digest("hex");
    const updated=await db.query("update orders set upi_transaction_id=$1,upi_status='SUBMITTED',upi_submitted_at=now(),updated_at=now() where order_number=$2 and access_token_hash=$3 and payment_method='UPI' and status='PENDING' and upi_status in ('AWAITING_PAYMENT','REJECTED') returning order_number",[utr,order,hash]);
    if(!updated.rowCount) return res.status(409).json({success:false,message:"This order cannot accept a UTR. Check its current status."});
    await db.query("insert into audit_logs(actor,action,resource_type,resource_id,metadata) values('customer','UPI_REFERENCE_SUBMITTED','order',$1,$2)",[order,{utr:utr}]);
    res.json({success:true,status:"SUBMITTED",message:"UTR submitted. Download unlocks after verification."});
  } catch(e) { if(e.code==="23505") return res.status(409).json({success:false,message:"This UTR has already been submitted."}); console.error("UPI submit:",e.message); res.status(500).json({success:false,message:"Could not submit UTR."}); }
});
router.post("/upi/status",database,async(req,res)=>{
  const order=req.body.orderNumber||"";
  const token=req.body.accessToken||"";
  if(typeof order!=="string" || typeof token!=="string" || token.length!==64) return res.status(400).json({success:false,message:"Invalid order lookup."});
  try {
    const hash=crypto.createHash("sha256").update(token).digest("hex");
    const found=await db.query("select o.id,o.status,o.upi_status,o.amount,p.name as product from orders o join products p on p.id=o.product_id where o.order_number=$1 and o.access_token_hash=$2 and o.payment_method='UPI'",[order,hash]);
    if(!found.rowCount) return res.status(404).json({success:false,message:"Order not found."});
    const row=found.rows[0];
    res.json({success:true,orderNumber:order,status:row.status==="PAID"?"APPROVED":row.upi_status,amount:row.amount,product:row.product,downloadUrl:row.status==="PAID"?API_URL+"/download/upi/"+signedDownload(row.id):null});
  } catch(e) { console.error("UPI status:",e.message); res.status(500).json({success:false,message:"Could not check payment status."}); }
});
router.get("/admin/upi-pending",admin,database,async(req,res)=>{
  try {
    const result=await db.query("select o.order_number,c.name,c.email,p.name as product,o.amount,o.currency,o.upi_transaction_id,o.upi_submitted_at,o.created_at from orders o join customers c on c.id=o.customer_id join products p on p.id=o.product_id where o.payment_method='UPI' and o.status='PENDING' and o.upi_status='SUBMITTED' order by o.upi_submitted_at asc limit 100");
    res.json({success:true,submissions:result.rows});
  } catch(e) { console.error("UPI queue:",e.message); res.status(500).json({success:false,message:"Could not load UPI submissions."}); }
});
router.post("/admin/upi/:orderNumber/decision",admin,database,async(req,res)=>{
  const decision=req.body.decision;
  if(decision!=="approve" && decision!=="reject") return res.status(400).json({success:false,message:"Decision must be approve or reject."});
  const client=await db.connect();
  try {
    await client.query("begin");
    const found=await client.query("select id,amount,upi_transaction_id from orders where order_number=$1 and payment_method='UPI' and status='PENDING' and upi_status='SUBMITTED' for update",[req.params.orderNumber]);
    if(!found.rowCount) { await client.query("rollback"); return res.status(404).json({success:false,message:"Pending UPI submission not found."}); }
    const order=found.rows[0];
    if(decision==="approve") {
      await client.query("update orders set status='PAID',upi_status='APPROVED',upi_reviewed_at=now(),upi_reviewed_by='admin',updated_at=now() where id=$1",[order.id]);
      await client.query("insert into downloads(id,order_id,token_hash,max_downloads,expires_at) values($1,$2,$3,5,now()+interval '7 days') on conflict(order_id) do nothing",[id("dl"),order.id,crypto.createHash("sha256").update(crypto.randomBytes(32)).digest("hex")]);
      await client.query("insert into audit_logs(actor,action,resource_type,resource_id,metadata) values('admin','UPI_PAYMENT_APPROVED','order',$1,$2)",[req.params.orderNumber,{utr:order.upi_transaction_id,amount:order.amount}]);
    } else {
      await client.query("update orders set upi_status='REJECTED',upi_reviewed_at=now(),upi_reviewed_by='admin',updated_at=now() where id=$1",[order.id]);
      await client.query("insert into audit_logs(actor,action,resource_type,resource_id,metadata) values('admin','UPI_PAYMENT_REJECTED','order',$1,$2)",[req.params.orderNumber,{utr:order.upi_transaction_id}]);
    }
    await client.query("commit");
    res.json({success:true,decision:decision,orderNumber:req.params.orderNumber});
  } catch(e) { await client.query("rollback"); console.error("UPI review:",e.message); res.status(500).json({success:false,message:"Could not review UPI payment."}); }
  finally { client.release(); }
});
router.get("/download/upi/:token",database,async(req,res)=>{
  const payload=verifyDownload(req.params.token);
  if(!payload) return res.status(404).send("Download link is invalid or expired.");
  try {
    const found=await db.query("select d.id,d.download_count,d.max_downloads,d.expires_at,o.status,p.download_path,p.id as product_id from downloads d join orders o on o.id=d.order_id join products p on p.id=o.product_id where d.order_id=$1",[payload.orderId]);
    if(!found.rowCount || found.rows[0].status!=="PAID") return res.status(403).send("Payment is not approved.");
    const row=found.rows[0];
    if(row.expires_at && new Date(row.expires_at)<=new Date()) return res.status(410).send("Download link expired.");
    if(row.download_count>=row.max_downloads) return res.status(429).send("Download limit reached.");
    const file=path.resolve(__dirname,"products",row.download_path);
    const root=path.resolve(__dirname,"products");
    if(!file.startsWith(root+path.sep) || !fs.existsSync(file)) return res.status(404).send("Purchased template unavailable.");
    await db.query("update downloads set download_count=download_count+1,last_downloaded_at=now() where id=$1",[row.id]);
    res.setHeader("Content-Disposition",'attachment; filename="ResumeCraft-'+row.product_id+'.html"');
    res.sendFile(file);
  } catch(e) { console.error("UPI download:",e.message); res.status(500).send("Unable to prepare download."); }
});
if(db) db.on("error",e=>console.error("UPI DB pool error:",e.message));
module.exports=router;
