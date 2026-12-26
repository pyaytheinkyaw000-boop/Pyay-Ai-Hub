import "dotenv/config";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import pg from "pg";

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

app.use(helmet({contentSecurityPolicy:false}));
app.use(express.json({limit:"24kb"}));
app.use(express.static(path.join(__dirname,"public")));

const limiter = rateLimit({windowMs:60000,limit:8,standardHeaders:"draft-8",legacyHeaders:false});
const orderLimiter = rateLimit({windowMs:60*60*1000,limit:10,standardHeaders:"draft-8",legacyHeaders:false});
const logoLimiter = rateLimit({windowMs:60*60*1000,limit:3,standardHeaders:"draft-8",legacyHeaders:false});
const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized:false },
  max: 5,
  connectionTimeoutMillis: 10000
}) : null;
let dbReady = false;
let dbError = "";
if (pool) {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS pds_orders (
        id BIGSERIAL PRIMARY KEY,
        order_code VARCHAR(40) UNIQUE NOT NULL,
        customer VARCHAR(80) NOT NULL,
        service VARCHAR(80) NOT NULL,
        details TEXT NOT NULL,
        reference TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'Received',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    dbReady = true;
  } catch (e) {
    dbError = e.message;
    console.error("Database initialization failed:", e.message);
  }
}

const prompts = {
  client_finder:"You are an ethical prospect research assistant for Pyay Design Studio in Myanmar. Suggest public business categories and search phrases. Never invent real businesses, contact details, or claim verification. Do not suggest scraping private data or spam.",
  client_analyzer:"Analyze this public business description for likely graphic design needs. Give practical opportunities and a respectful approach. Do not infer sensitive personal traits.",
  outreach:"Write a short, polite Burmese introduction for Pyay Design Studio. Offer one free watermarked preview. No pressure, fake claims, or spam.",
  logo_brief:"Turn the details into a professional logo-generation prompt with composition, typography direction, palette, legibility, and clean background. Clarify that the prompt is not an editable vector file.",
  marketing:"Write truthful Burmese social-media content for Pyay Design Studio. No fake testimonials, fake scarcity, or guaranteed results.",
  order_helper:"Organize order details into a checklist, current status, next action, and polite customer update. Do not invent prices or deadlines."
};

function requireAdmin(req,res,next) {
  const expected = process.env.ADMIN_PASSWORD || "";
  const supplied = req.get("x-admin-password") || "";
  if (!expected) return res.status(503).json({error:"ADMIN_PASSWORD ကို Render Environment မှာ အရင်သတ်မှတ်ပါ။"});
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  if (a.length !== b.length || !timingSafeEqual(a,b)) return res.status(401).json({error:"Admin password မမှန်ပါ။"});
  next();
}

app.get("/api/health",(_req,res)=>res.json({
  ok:true,service:"PDS Business Agent",version:"2.1.0",
  aiConfigured:Boolean(process.env.GEMINI_API_KEY),
  databaseConfigured:Boolean(pool),databaseReady:dbReady
}));

app.post("/api/orders",orderLimiter,async(req,res)=>{
  try {
    if (!pool || !dbReady) return res.status(503).json({error:"Order Database မချိတ်ဆက်ရသေးပါ။ Telegram မှ တိုက်ရိုက်ဆက်သွယ်ပါ။"});
    const {customer,service,details,reference=""}=req.body||{};
    if(typeof customer!=="string"||!customer.trim()||customer.length>80||
       typeof service!=="string"||!service.trim()||service.length>80||
       typeof details!=="string"||!details.trim()||details.length>1500||
       typeof reference!=="string"||reference.length>500) {
      return res.status(400).json({error:"အချက်အလက်များကို ပြည့်စုံစွာ ဖြည့်ပါ။"});
    }
    const code="PDS-"+Date.now().toString(36).toUpperCase()+"-"+Math.random().toString(36).slice(2,6).toUpperCase();
    const result=await pool.query(
      "INSERT INTO pds_orders(order_code,customer,service,details,reference) VALUES($1,$2,$3,$4,$5) RETURNING order_code,status,created_at",
      [code,customer.trim(),service.trim(),details.trim(),reference.trim()||null]
    );
    res.status(201).json({ok:true,order:result.rows[0]});
  } catch(e) {
    console.error("Order save failed:",e.message);
    res.status(500).json({error:"အော်ဒါသိမ်းဆည်းရာမှာ အမှားဖြစ်နေပါတယ်။"});
  }
});


app.get("/api/orders/:code",async(req,res)=>{
  try {
    if(!pool||!dbReady) return res.status(503).json({error:"Order Database မချိတ်ဆက်ရသေးပါ။"});
    const code=String(req.params.code||"").slice(0,40);
    const result=await pool.query("SELECT order_code,status,created_at,updated_at FROM pds_orders WHERE order_code=$1",[code]);
    if(!result.rowCount) return res.status(404).json({error:"အော်ဒါနံပါတ် မတွေ့ပါ။"});
    res.json({ok:true,order:result.rows[0]});
  } catch(e) { console.error(e.message); res.status(500).json({error:"အခြေအနေ စစ်ဆေးမရပါ။"}); }
});

app.get("/api/admin/orders",requireAdmin,async(_req,res)=>{
  try {
    if(!pool||!dbReady) return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const result=await pool.query("SELECT order_code,customer,service,details,reference,status,created_at,updated_at FROM pds_orders ORDER BY created_at DESC LIMIT 100");
    res.json({ok:true,orders:result.rows});
  } catch(e) { console.error(e.message); res.status(500).json({error:"Orders မရရှိပါ။"}); }
});

app.post("/api/admin/orders/:code/generate-logo",requireAdmin,logoLimiter,async(req,res)=>{
  try {
    if(!pool||!dbReady) return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const key=process.env.GEMINI_API_KEY;
    if(!key) return res.status(503).json({error:"Render Environment မှာ GEMINI_API_KEY မရှိပါ။"});
    const code=String(req.params.code||"").slice(0,40);
    const result=await pool.query("SELECT service,details FROM pds_orders WHERE order_code=$1",[code]);
    if(!result.rowCount) return res.status(404).json({error:"Order မတွေ့ပါ။"});
    const order=result.rows[0];
    if(!/logo/i.test(order.service)) return res.status(400).json({error:"ဒီအော်ဒါက Logo Design မဟုတ်ပါ။"});
    const brief=String(order.details||"").slice(0,1200);
    const prompt=[
      "You are a senior brand identity designer. Create one premium, original, professional logo concept.",
      "Follow this customer brief carefully and preserve the exact business or brand name if it is provided:",
      brief,
      "Design requirements: distinctive simple vector-like mark, clean geometry, balanced negative space, excellent small-size legibility, intentional typography, centered square composition, plain neutral background, no mockup, no watermark, no extra slogans or unrelated text.",
      "Make the logo itself the clear focal point. Do not include personal contact information."
    ].join("\n\n");
    const response=await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent",{
      method:"POST",
      headers:{"Content-Type":"application/json","x-goog-api-key":key},
      body:JSON.stringify({
        contents:[{role:"user",parts:[{text:prompt}]}],
        generationConfig:{responseModalities:["TEXT","IMAGE"],candidateCount:1,imageConfig:{aspectRatio:"1:1",imageSize:"1K"}}
      }),
      signal:AbortSignal.timeout(120000)
    });
    const data=await response.json().catch(()=>({}));
    if(!response.ok){
      console.error("Gemini image error",response.status,data?.error?.message);
      return res.status(502).json({error:response.status===429?"AI အသုံးပြုမှုကန့်သတ်ချက် သို့မဟုတ် Billing မဖွင့်ရသေးတာ ဖြစ်နိုင်ပါတယ်။":"Gemini Image AI မှ ပုံမရရှိပါ။ API အသုံးပြုခွင့်နဲ့ Billing ကို စစ်ဆေးပါ။"});
    }
    const parts=data?.candidates?.[0]?.content?.parts||[];
    const imagePart=parts.find(part=>part.inlineData?.data||part.inline_data?.data);
    const imageData=imagePart?.inlineData?.data||imagePart?.inline_data?.data;
    const mimeType=imagePart?.inlineData?.mimeType||imagePart?.inline_data?.mime_type||"image/png";
    if(!imageData) return res.status(502).json({error:"Gemini က ပုံမထုတ်ပေးနိုင်ပါ။ Prompt ကို ပြင်ပြီး ပြန်စမ်းပါ။"});
    res.json({ok:true,imageData,mimeType,model:"gemini-nano-banana-3"});
  } catch(e) {
    console.error("Logo generation failed:",e?.message||e);
    res.status(500).json({error:"Logo ဖန်တီးရာမှာ Server ချိတ်ဆက်မှုအမှား ဖြစ်နေပါတယ်။"});
  }
});

app.patch("/api/admin/orders/:code",requireAdmin,async(req,res)=>{
  try {
    if(!pool||!dbReady) return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const allowed=["Received","In Progress","Waiting for Review","Completed","Cancelled"];
    const status=req.body?.status;
    if(!allowed.includes(status)) return res.status(400).json({error:"Status မမှန်ပါ။"});
    const result=await pool.query(
      "UPDATE pds_orders SET status=$1,updated_at=NOW() WHERE order_code=$2 RETURNING order_code,status,updated_at",
      [status,req.params.code]
    );
    if(!result.rowCount) return res.status(404).json({error:"Order မတွေ့ပါ။"});
    res.json({ok:true,order:result.rows[0]});
  } catch(e) { console.error(e.message); res.status(500).json({error:"Status ပြောင်းလဲမရပါ။"}); }
});

app.post("/api/agent",limiter,async(req,res)=>{
  try {
    const {task,input}=req.body||{};
    if(!Object.hasOwn(prompts,task)) return res.status(400).json({error:"လုပ်ဆောင်ချက်ကို ရွေးချယ်ပါ။"});
    if(typeof input!=="string"||!input.trim()||input.length>5000) return res.status(400).json({error:"စာသားဖြည့်ပါ (အများဆုံး ၅,၀၀၀ characters)。"});
    const key=process.env.GEMINI_API_KEY;
    if(!key) return res.status(503).json({error:"Server Environment မှာ GEMINI_API_KEY မထည့်ရသေးပါ။"});
    const response=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`,{
      method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":key},
      body:JSON.stringify({systemInstruction:{parts:[{text:prompts[task]}]},contents:[{role:"user",parts:[{text:input.trim()}]}],generationConfig:{temperature:.7,maxOutputTokens:900}}),
      signal:AbortSignal.timeout(30000)
    });
    const data=await response.json().catch(()=>({}));
    if(!response.ok){console.error("AI provider error",response.status,data?.error?.message);return res.status(502).json({error:"AI Provider အမှား။ Server Logs ကိုစစ်ပါ။",detail:(data?.error?.message||"Provider error").slice(0,200)});}
    const output=data?.candidates?.[0]?.content?.parts?.map(p=>p.text||"").join("\n").trim();
    if(!output)return res.status(502).json({error:"AI မှ စာသားမရရှိပါ။"});
    res.json({ok:true,output,model:data.modelVersion||MODEL});
  }catch(e){console.error(e?.message||e);res.status(500).json({error:"Server ချိတ်ဆက်မှုအမှား။"});}
});

app.get("/sitemap.xml",(req,res)=>res.type("application/xml").sendFile(path.join(__dirname,"public","sitemap.xml")));
app.get("/robots.txt",(req,res)=>res.type("text/plain").sendFile(path.join(__dirname,"public","robots.txt")));
app.get("/{*splat}",(req,res,next)=>req.path.startsWith("/api/")?next():res.sendFile(path.join(__dirname,"public","index.html")));
app.listen(PORT,()=>console.log("PDS Business Agent running on",PORT));
