import "dotenv/config";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual, createHash, randomBytes } from "node:crypto";
import pg from "pg";

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

app.use(helmet({contentSecurityPolicy:false}));
app.use(express.json({limit:"7mb"}));
app.use(express.static(path.join(__dirname,"public")));

const limiter = rateLimit({windowMs:60000,limit:8,standardHeaders:"draft-8",legacyHeaders:false});
const orderLimiter = rateLimit({windowMs:60*60*1000,limit:10,standardHeaders:"draft-8",legacyHeaders:false});

async function runCloudflareImage({accountId,apiToken,prompt,preferredModel="klein-4b",referenceData=null}) {
  const models={
    "klein-9b":{id:"@cf/black-forest-labs/flux-2-klein-9b",name:"FLUX.2 Klein 9B",kind:"multipart"},
    "klein-4b":{id:"@cf/black-forest-labs/flux-2-klein-4b",name:"FLUX.2 Klein 4B",kind:"multipart"},
    "flux2-dev":{id:"@cf/black-forest-labs/flux-2-dev",name:"FLUX.2 Dev",kind:"multipart"},
    "lucid-origin":{id:"@cf/leonardo/lucid-origin",name:"Leonardo Lucid Origin",kind:"json"},
    "flux-schnell":{id:"@cf/black-forest-labs/flux-1-schnell",name:"FLUX.1 Schnell",kind:"json"}
  };
  if(!models[preferredModel]) throw Object.assign(new Error("AI Model ရွေးချယ်မှု မမှန်ပါ။"),{status:400});
  const referenceMatch=typeof referenceData==="string"?referenceData.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/):null;
  const order=[preferredModel,...Object.keys(models).filter(k=>k!==preferredModel)];
  const attempts=[];
  for(const key of order){
    const config=models[key];
    if(referenceMatch&&config.kind!=="multipart") continue;
    const url="https://api.cloudflare.com/client/v4/accounts/"+encodeURIComponent(accountId)+"/ai/run/"+config.id;
    let options;
    if(config.kind==="multipart"){
      const form=new FormData();form.append("prompt",prompt);form.append("width","1024");form.append("height","1024");
      if(key==="flux2-dev")form.append("steps","25");
      if(referenceMatch)form.append("input_image_0",new Blob([Buffer.from(referenceMatch[2],"base64")],{type:referenceMatch[1]}),"customer-reference");
      options={method:"POST",headers:{Authorization:"Bearer "+apiToken},body:form,signal:AbortSignal.timeout(120000)};
    }else{
      const input=key==="lucid-origin"?{prompt,width:1024,height:1024,num_steps:20,guidance:4.5}:{prompt,steps:4};
      options={method:"POST",headers:{Authorization:"Bearer "+apiToken,"Content-Type":"application/json"},body:JSON.stringify(input),signal:AbortSignal.timeout(120000)};
    }
    try{
      const response=await fetch(url,options);
      const raw=await response.text();
      let data;try{data=JSON.parse(raw)}catch{data=null;}
      const imageData=data?.result?.image;
      if(response.ok&&data?.success!==false&&typeof imageData==="string"&&imageData)return {imageData,model:config.name};
      const errors=JSON.stringify(data?.errors||data?.messages||{}).slice(0,240);
      const safeDetail=(errors||raw.slice(0,160)).replace(/Bearer\s+[^\s"]+/gi,"Bearer [hidden]").slice(0,240);
      console.error("Cloudflare model attempt failed",config.name,response.status,safeDetail);
      const errorCode=Array.isArray(data?.errors)?data.errors[0]?.code:null;
      const diagnostic={model:config.name,status:response.status,code:errorCode||null,detail:safeDetail||"Provider returned no details"};
      attempts.push(diagnostic);
      // Daily free quota is account-wide; trying other models cannot restore it.
      if(response.status===429&&errorCode===4006) break;
      const retryable=response.status===429||response.status>=500||errorCode===3040;
      if(response.status===401||response.status===403)throw Object.assign(new Error("Cloudflare API Token သို့မဟုတ် Model permission ကို စစ်ဆေးပါ။"),{status:response.status,attempts});
      if(!retryable)throw Object.assign(new Error("AI Model က ပုံမထုတ်ပေးနိုင်ပါ။ Prompt သို့မဟုတ် ပုံကို စစ်ပြီး ပြန်စမ်းပါ။"),{status:response.status,attempts});
    }catch(e){
      if(e?.status)throw e;
      const detail=String(e?.message||"Network request failed").slice(0,180);
      console.error("Cloudflare model network failure",config.name,detail);
      attempts.push({model:config.name,status:0,code:"NETWORK",detail});
    }
  }
  throw Object.assign(new Error("Cloudflare Model အားလုံးကို စမ်းပြီးပါပြီ။ အောက်ပါ Model အလိုက် Error အသေးစိတ်ကို စစ်ဆေးပါ။"),{status:503,attempts});
}
function isDailyQuotaExhausted(error) {
  const attempts=Array.isArray(error?.attempts)?error.attempts:[];
  return attempts.length>0 && attempts.every(item=>Number(item.status)===429 && Number(item.code)===4006);
}
function isPollinationsUnavailable(error) {
  return Number(error?.status)===503 && /Pollinations/i.test(String(error?.message||""));
}

// Separate public fallback for text-to-image. No customer reference photos are sent.
let pollinationsNextAllowedAt=0;
async function runPollinationsClassic({prompt}) {
  const now=Date.now();
  if(now<pollinationsNextAllowedAt) {
    const waitSeconds=Math.ceil((pollinationsNextAllowedAt-now)/1000);
    throw Object.assign(new Error("Pollinations အခမဲ့စနစ်မှာ တစ်ပုံနှင့်တစ်ပုံကြား ၄၅ စက္ကန့် စောင့်ရပါတယ်။ "+waitSeconds+" စက္ကန့်နောက် ပြန်စမ်းပါ။"),{status:429,retryAfter:waitSeconds});
  }
  pollinationsNextAllowedAt=now+45000;
  const url="https://image.pollinations.ai/prompt/"+encodeURIComponent(prompt)+"?width=768&height=768";
  const response=await fetch(url,{method:"GET",headers:{"Accept":"image/*"},signal:AbortSignal.timeout(120000),redirect:"follow"});
  if(!response.ok) throw Object.assign(new Error("Pollinations အခမဲ့ Image Provider က HTTP "+response.status+" ပြန်ပို့ပါတယ်။"),{status:response.status});
  const mimeType=String(response.headers.get("content-type")||"").split(";")[0].toLowerCase();
  if(!["image/jpeg","image/png","image/webp"].includes(mimeType)) throw Object.assign(new Error("Pollinations က ပုံဖိုင်မဟုတ်တဲ့အဖြေ ပြန်ပို့ပါတယ်။"),{status:502});
  const bytes=Buffer.from(await response.arrayBuffer());
  if(!bytes.length||bytes.length>10*1024*1024) throw Object.assign(new Error("Pollinations ပုံဖိုင်အရွယ်အစား မမှန်ပါ။"),{status:502});
  return {imageData:bytes.toString("base64"),model:"Pollinations Classic · Sana (768px)",mimeType};
}
async function runImageWithFreeFallback({accountId,apiToken,prompt,preferredModel="klein-4b",referenceData=null}) {
  if(accountId&&apiToken) {
    try {
      return await runCloudflareImage({accountId,apiToken,prompt,preferredModel,referenceData});
    } catch(error) {
      if(!isDailyQuotaExhausted(error)) throw error;
      if(referenceData) throw Object.assign(new Error("Cloudflare Quota ပြည့်နေပါတယ်။ Reference ပုံလိုအပ်တဲ့အတွက် အစားထိုး Text-to-Image ကို မသုံးနိုင်ပါ။ Quota Reset ပြီးမှ ပြန် Generate လုပ်ပါ။"),{status:429,attempts:error.attempts});
    }
  }
  if(referenceData) throw Object.assign(new Error("Reference ပုံကို အသုံးပြုရန် Cloudflare ချိတ်ဆက်မှု လိုအပ်ပါတယ်။"),{status:503});
  return runPollinationsClassic({prompt});
}

function selectedStyleFromDetails(details) {
  const text=String(details||"");
  const match=text.match(/(?:^|\\n)Design Style:\\s*([^\\r\\n]{1,100})/i);
  const raw=String(match?.[1]||"").trim();
  const allowed=[
    "Minimalist / ရိုးရှင်းသန့်ရှင်း","Modern Geometric / ခေတ်မီဂျီဩမေတြီ","Luxury / အဆင့်မြင့်ဇိမ်ခံ","Vintage Badge / Classic တံဆိပ်","Mascot / Character","Tech Futuristic / နည်းပညာဆန်","Handwritten / လက်ရေးပုံစံ",
    "Bold Promotion / အရောင်းမြှင့်တင်ရေး","Minimal Clean / ရိုးရှင်းသန့်ရှင်း","Luxury Premium / အဆင့်မြင့်","Cinematic / ရုပ်ရှင်ဆန်","Streetwear / လူငယ်ဆန်","Editorial / မဂ္ဂဇင်းပုံစံ",
    "Natural Enhance / သဘာဝအတိုင်း ကြည်လင်","Studio Look / Studio အလင်းအရောင်","Warm Cinematic / နွေးထွေးရုပ်ရှင်ဆန်","Cool Modern / အေးမြခေတ်မီ","Vintage Film / ရှေးဟောင်း Film","Clean Background / နောက်ခံသန့်ရှင်း",
    "Modern Minimal / ခေတ်မီရိုးရှင်း","Bold Sale / အရောင်းကြော်ငြာထင်ရှား","Luxury Brand / ဇိမ်ခံ Brand","Tech Blue / နည်းပညာ Blue","Cute Playful / ချစ်စရာပျော်ရွှင်","Editorial Grid / မဂ္ဂဇင်း Layout",
    "Modern / ခေတ်မီ","Minimal / ရိုးရှင်း","Luxury / အဆင့်မြင့်","Creative / ဖန်တီးမှုဆန်"
  ];
  return allowed.includes(raw)?raw:"";
}

function stylePromptGuide(style) {
  const guides={
    "Minimalist / ရိုးရှင်းသန့်ရှင်း":"Use a minimalist direction: simple forms, restrained details, generous negative space and a clear visual hierarchy.",
    "Modern Geometric / ခေတ်မီဂျီဩမေတြီ":"Use modern geometric shapes, balanced symmetry, crisp edges and a contemporary visual system.",
    "Luxury / အဆင့်မြင့်ဇိမ်ခံ":"Use an elegant luxury direction with refined spacing, restrained premium colors and sophisticated visual details; avoid clutter.",
    "Vintage Badge / Classic တံဆိပ်":"Use a timeless vintage badge treatment with classic emblem composition and tasteful heritage-inspired details.",
    "Mascot / Character":"Create an original friendly, memorable mascot character with a clean silhouette and expressive but polished features.",
    "Tech Futuristic / နည်းပညာဆန်":"Use a futuristic technology aesthetic with precise geometry, subtle luminous accents and a clean high-tech finish.",
    "Handwritten / လက်ရေးပုံစံ":"Use an original handwritten-inspired visual treatment with natural flowing forms while keeping the overall design legible.",
    "Bold Promotion / အရောင်းမြှင့်တင်ရေး":"Use a bold promotional layout, strong focal point, high contrast and clear reserved space for verified offer text.",
    "Minimal Clean / ရိုးရှင်းသန့်ရှင်း":"Use a clean minimal poster layout, ample whitespace, restrained colors and strong typographic hierarchy.",
    "Luxury Premium / အဆင့်မြင့်":"Use premium editorial styling, elegant composition, refined contrast and carefully controlled decorative details.",
    "Cinematic / ရုပ်ရှင်ဆန်":"Use cinematic lighting, atmospheric depth, dramatic but balanced composition and a film-poster visual mood.",
    "Streetwear / လူငယ်ဆန်":"Use an energetic streetwear-inspired composition with bold graphic shapes, confident contrast and youthful visual rhythm.",
    "Editorial / မဂ္ဂဇင်းပုံစံ":"Use an editorial magazine layout with structured grids, clear hierarchy and art-directed image placement.",
    "Natural Enhance / သဘာဝအတိုင်း ကြည်လင်":"Keep the photo natural; improve clarity, exposure and color balance without changing the subject's identity or adding artificial effects.",
    "Studio Look / Studio အလင်းအရောင်":"Use soft professional studio lighting, balanced highlights and a clean polished finish while preserving the original subject.",
    "Warm Cinematic / နွေးထွေးရုပ်ရှင်ဆန်":"Apply a warm cinematic color grade with gentle contrast and natural skin/product colors; preserve original details.",
    "Cool Modern / အေးမြခေတ်မီ":"Apply a cool modern color grade with clean whites, controlled blue tones and natural detail preservation.",
    "Vintage Film / ရှေးဟောင်း Film":"Apply a subtle vintage film character with gentle grain and restrained faded tones, keeping the subject recognizable.",
    "Clean Background / နောက်ခံသန့်ရှင်း":"Create a neat distraction-free background while preserving the main subject, proportions and important details.",
    "Modern Minimal / ခေတ်မီရိုးရှင်း":"Use a modern minimal social graphic with clean spacing, crisp geometry and a strong focal point.",
    "Bold Sale / အရောင်းကြော်ငြာထင်ရှား":"Use a bold sale-promotion visual hierarchy with energetic contrast and clear empty space for exact offer details.",
    "Luxury Brand / ဇိမ်ခံ Brand":"Use a premium brand aesthetic with refined composition, elegant color restraint and polished details.",
    "Tech Blue / နည်းပညာ Blue":"Use a modern technology look with electric-blue accents, dark clean surfaces and precise geometric elements.",
    "Cute Playful / ချစ်စရာပျော်ရွှင်":"Use a friendly playful visual language with soft shapes, cheerful color balance and a neat composition.",
    "Editorial Grid / မဂ္ဂဇင်း Layout":"Use a structured editorial grid, clear alignment, strong image hierarchy and contemporary magazine styling.",
    "Modern / ခေတ်မီ":"Use a contemporary design language, balanced composition and crisp professional finishing.",
    "Minimal / ရိုးရှင်း":"Keep the design simple, uncluttered and focused on one clear visual idea.",
    "Luxury / အဆင့်မြင့်":"Use an elegant premium aesthetic with restrained colors and refined details.",
    "Creative / ဖန်တီးမှုဆန်":"Use an original creative art direction with distinctive shapes and a cohesive professional finish."
  };
  return guides[style]||"Use a cohesive professional visual style that supports the customer's brief.";
}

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
        photo_data TEXT,
        photo_mime VARCHAR(40),
        status VARCHAR(30) NOT NULL DEFAULT 'Received',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query("ALTER TABLE pds_orders ADD COLUMN IF NOT EXISTS photo_data TEXT");
    await pool.query("ALTER TABLE pds_orders ADD COLUMN IF NOT EXISTS photo_mime VARCHAR(40)");
    await pool.query("ALTER TABLE pds_orders ADD COLUMN IF NOT EXISTS access_key_hash VARCHAR(64)");
    await pool.query("ALTER TABLE pds_orders ADD COLUMN IF NOT EXISTS result_data TEXT");
    await pool.query("ALTER TABLE pds_orders ADD COLUMN IF NOT EXISTS result_mime VARCHAR(40)");
    await pool.query("ALTER TABLE pds_orders ADD COLUMN IF NOT EXISTS result_updated_at TIMESTAMPTZ");
    await pool.query("ALTER TABLE pds_orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20)");
    await pool.query("ALTER TABLE pds_orders ADD COLUMN IF NOT EXISTS payment_proof TEXT");
    await pool.query("ALTER TABLE pds_orders ADD COLUMN IF NOT EXISTS payment_status VARCHAR(24) NOT NULL DEFAULT 'Not Submitted'");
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
    const {customer,service,details,reference="",photoData="",photoMime="",paymentMethod=""}=req.body||{};
    if(!["KBZPay","AYAPay"].includes(paymentMethod))return res.status(400).json({error:"KBZPay သို့မဟုတ် AYA Pay ကို ရွေးပါ။"});
    if(typeof customer!=="string"||!customer.trim()||customer.length>80||
       typeof service!=="string"||!service.trim()||service.length>80||
       typeof details!=="string"||!details.trim()||details.length>1500||
       typeof reference!=="string"||reference.length>500||
       typeof photoData!=="string"||photoData.length>3500000||
       typeof photoMime!=="string"||!["image/jpeg","image/png","image/webp",""].includes(photoMime)||
       (photoData && (!photoData.startsWith("data:"+photoMime+";base64,")||!photoMime))) {
      return res.status(400).json({error:"အချက်အလက် သို့မဟုတ် ပုံဖိုင် မမှန်ပါ။ JPEG/PNG/WEBP ပုံကို 2.5MB အောက်ဖြင့် တင်ပါ။"});
    }
    if(/photo editing/i.test(service)&&!photoData) return res.status(400).json({error:"Photo Editing အော်ဒါအတွက် ပြင်ဆင်လိုသောပုံကို တင်ပေးပါ။"});
    const code="PDS-"+Date.now().toString(36).toUpperCase()+"-"+Math.random().toString(36).slice(2,6).toUpperCase();
    const accessKey=randomBytes(24).toString("base64url");
    const accessHash=createHash("sha256").update(accessKey).digest("hex");
    const result=await pool.query(
      "INSERT INTO pds_orders(order_code,customer,service,details,reference,photo_data,photo_mime,access_key_hash,payment_method) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING order_code,status,created_at,payment_method",
      [code,customer.trim(),service.trim(),details.trim(),reference.trim()||null,photoData||null,photoMime||null,accessHash,paymentMethod]
    );
    res.status(201).json({ok:true,order:result.rows[0],accessKey});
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

app.post("/api/orders/:code/payment",async(req,res)=>{
  try{
    if(!pool||!dbReady)return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const code=String(req.params.code||"").slice(0,40), supplied=String(req.get("x-order-access-key")||"");
    if(supplied.length<20||supplied.length>100)return res.status(401).json({error:"Order Access Key မမှန်ပါ။"});
    const hash=createHash("sha256").update(supplied).digest("hex");
    const found=await pool.query("SELECT access_key_hash,payment_method FROM pds_orders WHERE order_code=$1",[code]);
    if(!found.rowCount)return res.status(404).json({error:"Order မတွေ့ပါ။"});
    const stored=String(found.rows[0].access_key_hash||"");
    if(stored.length!==hash.length||!timingSafeEqual(Buffer.from(stored),Buffer.from(hash)))return res.status(401).json({error:"Order Access Key မမှန်ပါ။"});
    const {paymentProof}=req.body||{};
    if(typeof paymentProof!=="string"||paymentProof.length>2800000||!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(paymentProof))return res.status(400).json({error:"Receipt ပုံကို JPEG/PNG/WEBP အဖြစ် 2MB အောက် တင်ပါ။"});
    await pool.query("UPDATE pds_orders SET payment_proof=$1,payment_status='Pending Review',updated_at=NOW() WHERE order_code=$2",[paymentProof,code]);
    res.json({ok:true,paymentStatus:"Pending Review"});
  }catch(e){console.error("Payment proof save failed:",e.message);res.status(500).json({error:"Payment Receipt သိမ်းမရပါ။"});}
});

app.get("/api/orders/:code/customer",async(req,res)=>{
  try {
    if(!pool||!dbReady)return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const code=String(req.params.code||"").slice(0,40);
    const supplied=String(req.get("x-order-access-key")||"");
    if(supplied.length<20||supplied.length>100)return res.status(401).json({error:"Order Access Key မမှန်ပါ။"});
    const hash=createHash("sha256").update(supplied).digest("hex");
    const result=await pool.query("SELECT order_code,status,updated_at,access_key_hash,result_data,result_mime,payment_method,payment_status FROM pds_orders WHERE order_code=$1",[code]);
    if(!result.rowCount)return res.status(404).json({error:"အော်ဒါနံပါတ် မတွေ့ပါ။"});
    const order=result.rows[0];
    const stored=String(order.access_key_hash||"");
    const valid=stored.length===hash.length&&timingSafeEqual(Buffer.from(stored),Buffer.from(hash));
    if(!valid)return res.status(401).json({error:"Order Access Key မမှန်ပါ။"});
    res.set("Cache-Control","no-store");
    res.json({ok:true,order:{order_code:order.order_code,status:order.status,updated_at:order.updated_at,hasResult:Boolean(order.result_data),resultData:order.result_data||null,resultMime:order.result_mime||"image/jpeg",paymentMethod:order.payment_method||null,paymentStatus:order.payment_status||"Not Submitted"}});
  }catch(e){console.error("Customer order lookup failed:",e.message);res.status(500).json({error:"အော်ဒါအချက်အလက် ဖတ်မရပါ။"});}
});

app.get("/api/admin/orders",requireAdmin,async(_req,res)=>{
  try {
    if(!pool||!dbReady) return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const result=await pool.query("SELECT order_code,customer,service,details,reference,status,created_at,updated_at,payment_method,payment_status,(payment_proof IS NOT NULL) AS has_payment_proof FROM pds_orders ORDER BY created_at DESC LIMIT 100");
    res.json({ok:true,orders:result.rows});
  } catch(e) { console.error(e.message); res.status(500).json({error:"Orders မရရှိပါ။"}); }
});

app.post("/api/admin/orders/:code/generate-logo",requireAdmin,async(req,res)=>{
  try {
    if(!pool||!dbReady) return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const accountId=process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken=process.env.CLOUDFLARE_API_TOKEN;

    const chosen=typeof req.body?.model==="string"?req.body.model:"klein-4b";
    const code=String(req.params.code||"").slice(0,40);
    const result=await pool.query("SELECT service,details FROM pds_orders WHERE order_code=$1",[code]);
    if(!result.rowCount) return res.status(404).json({error:"Order မတွေ့ပါ။"});
    const order=result.rows[0];
    if(!/logo/i.test(order.service)) return res.status(400).json({error:"ဒီအော်ဒါက Logo Design မဟုတ်ပါ။"});
    const brief=String(order.details||"").slice(0,1200);
    const selectedStyle=selectedStyleFromDetails(brief);
    const prompt=[
      "Design a premium, original professional brand logo based on this customer brief:",
      brief,
      selectedStyle?stylePromptGuide(selectedStyle):"",
      "Create a distinctive standalone logo mark with clean vector-like geometry, refined typography, balanced negative space, strong contrast and excellent legibility at small sizes. Square composition, centered logo, plain neutral background. No mockup, no watermark, no unrelated text, no contact details. Preserve the exact brand name if supplied; if complex lettering is unreliable, create a clear icon and simple wordmark."
    ].filter(Boolean).join("\n\n");
    const generated=await runImageWithFreeFallback({accountId,apiToken,prompt,preferredModel:chosen});
    const imageData=generated.imageData;
    await pool.query("UPDATE pds_orders SET result_data=$1,result_mime=$2,result_updated_at=NOW(),status=$3,updated_at=NOW() WHERE order_code=$4",[imageData,generated.mimeType||"image/jpeg","Waiting for Review",code]);
    res.json({ok:true,imageData,mimeType:generated.mimeType||"image/jpeg",model:generated.model,savedForCustomer:true});
  } catch(e) {
    console.error("Logo generation failed:",e?.message||e);
    if(isPollinationsUnavailable(e)){await pool.query("UPDATE pds_orders SET status=$1,updated_at=NOW() WHERE order_code=$2",["Waiting for AI",String(req.params.code||"").slice(0,40)]);return res.status(202).json({ok:true,queued:true,provider:"Pollinations",providerStatus:503,error:"Pollinations ဝန်ဆောင်မှု ယာယီမရနိုင်ပါ (HTTP 503)။ Order ကို Waiting for AI အဖြစ် သိမ်းထားပါတယ်။ ခဏစောင့်ပြီး Admin က ပြန် Generate လုပ်ပါ။"});}
    if(isDailyQuotaExhausted(e)){await pool.query("UPDATE pds_orders SET status=$1,updated_at=NOW() WHERE order_code=$2",["Waiting for AI",String(req.params.code||"").slice(0,40)]);return res.status(202).json({ok:true,queued:true,error:"Cloudflare ရဲ့ ဒီနေ့ Free Quota ပြည့်နေပါတယ်။ Order ကို သိမ်းထားပြီး Quota ပြန်ရတဲ့အခါ Admin က ပြန် Generate လုပ်နိုင်ပါတယ်။"});}
    const msg=e?.name==="TimeoutError"?"AI က အချိန်ကြာနေပါတယ်။ နောက်တစ်ကြိမ် ပြန်စမ်းပါ။":"Logo ဖန်တီးရာမှာ Server ချိတ်ဆက်မှုအမှား ဖြစ်နေပါတယ်။";
    res.status(e?.status||500).json({error:e?.message||msg,modelDiagnostics:Array.isArray(e?.attempts)?e.attempts:[]});
  }
});


app.post("/api/admin/orders/:code/generate-design",requireAdmin,async(req,res)=>{
  try {
    if(!pool||!dbReady) return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const accountId=process.env.CLOUDFLARE_ACCOUNT_ID,apiToken=process.env.CLOUDFLARE_API_TOKEN;

    const chosen=typeof req.body?.model==="string"?req.body.model:"klein-9b";
    const code=String(req.params.code||"").slice(0,40);
    const result=await pool.query("SELECT service,details,photo_data,photo_mime FROM pds_orders WHERE order_code=$1",[code]);
    if(!result.rowCount) return res.status(404).json({error:"Order မတွေ့ပါ။"});
    const order=result.rows[0];
    if(/photo editing/i.test(order.service)) return res.status(400).json({error:"Photo Editing အတွက် AI Photo Editor ကို သုံးပါ။"});
    const service=String(order.service||"").toLowerCase();
    const kind=/poster/i.test(service)?"poster":/social/i.test(service)?"social media": "logo";
    const brief=String(order.details||"").slice(0,1200);
    const selectedStyle=selectedStyleFromDetails(brief);
    const baseStyle=kind==="poster"
      ?"Create a polished promotional poster layout with a strong visual hierarchy, a clear central subject, attractive background and intentional empty space for later text placement. Do not invent prices, dates, phone numbers or claims."
      :kind==="social media"
      ?"Create a polished social media promotional graphic, optimized for a square feed post, with clear visual hierarchy, brand-consistent colors and intentional empty space for later text placement. Do not invent prices, dates, phone numbers or claims."
      :"Create a distinctive professional brand logo with clean vector-like geometry, refined typography, balanced negative space, strong contrast and legibility at small sizes. Centered square composition on a plain neutral background; no mockup or watermark.";
    const prompt=["Create an original "+kind+" design concept for Pyay Design Studio's customer brief:",brief,
      selectedStyle?stylePromptGuide(selectedStyle):"",baseStyle,
      "Use any uploaded reference image only as visual guidance for subject, product or preferred style. Do not copy protected logos or add unrelated text. Text rendered inside AI images may contain errors; keep lettering minimal and verify it before delivery."].filter(Boolean).join("\n\n");
    const generated=await runImageWithFreeFallback({accountId,apiToken,prompt,preferredModel:chosen,referenceData:order.photo_data});
    const imageData=generated.imageData;
    await pool.query("UPDATE pds_orders SET result_data=$1,result_mime=$2,result_updated_at=NOW(),status=$3,updated_at=NOW() WHERE order_code=$4",[imageData,generated.mimeType||"image/jpeg","Waiting for Review",code]);
    res.json({ok:true,imageData,mimeType:generated.mimeType||"image/jpeg",model:generated.model,designType:kind,savedForCustomer:true});
  }catch(e){console.error("Design generation failed:",e?.message||e);if(isPollinationsUnavailable(e)){await pool.query("UPDATE pds_orders SET status=$1,updated_at=NOW() WHERE order_code=$2",["Waiting for AI",String(req.params.code||"").slice(0,40)]);return res.status(202).json({ok:true,queued:true,provider:"Pollinations",providerStatus:503,error:"Pollinations ဝန်ဆောင်မှု ယာယီမရနိုင်ပါ (HTTP 503)။ Order ကို Waiting for AI အဖြစ် သိမ်းထားပါတယ်။ ခဏစောင့်ပြီး Admin က ပြန် Generate လုပ်ပါ။"});}if(isDailyQuotaExhausted(e)){await pool.query("UPDATE pds_orders SET status=$1,updated_at=NOW() WHERE order_code=$2",["Waiting for AI",String(req.params.code||"").slice(0,40)]);return res.status(202).json({ok:true,queued:true,error:"Cloudflare ရဲ့ ဒီနေ့ Free Quota ပြည့်နေပါတယ်။ Order ကို သိမ်းထားပြီး Quota ပြန်ရတဲ့အခါ Admin က ပြန် Generate လုပ်နိုင်ပါတယ်။"});}res.status(e?.status||500).json({error:e?.message||(e?.name==="TimeoutError"?"AI အချိန်ကြာနေပါတယ်။ နောက်မှပြန်စမ်းပါ။":"AI Design Server ချိတ်ဆက်မှုအမှား ဖြစ်နေပါတယ်။"),modelDiagnostics:Array.isArray(e?.attempts)?e.attempts:[]});}
});


app.get("/api/admin/orders/:code/photo",requireAdmin,async(req,res)=>{
  try{
    if(!pool||!dbReady)return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const result=await pool.query("SELECT photo_data,photo_mime FROM pds_orders WHERE order_code=$1",[String(req.params.code||"").slice(0,40)]);
    if(!result.rowCount||!result.rows[0].photo_data)return res.status(404).json({error:"ဒီအော်ဒါမှာ ပုံမတင်ထားပါ။"});
    res.json({ok:true,photoData:result.rows[0].photo_data,photoMime:result.rows[0].photo_mime||"image/jpeg"});
  }catch(e){console.error("Photo read failed:",e.message);res.status(500).json({error:"ပုံဖတ်မရပါ။"});}
});

app.post("/api/admin/orders/:code/generate-photo-edit",requireAdmin,async(req,res)=>{
  const code=String(req.params.code||"").slice(0,40);
  try{
    if(!pool||!dbReady)return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const accountId=process.env.CLOUDFLARE_ACCOUNT_ID,apiToken=process.env.CLOUDFLARE_API_TOKEN;
    if(!accountId||!apiToken)return res.status(503).json({error:"Cloudflare ချိတ်ဆက်မှု မပြည့်စုံသေးပါ။"});
    const prompt=typeof req.body?.prompt==="string"?req.body.prompt.trim():"";
    if(!prompt||prompt.length>1200)return res.status(400).json({error:"ပြင်ဆင်လိုသည့်အချက်ကို စာလုံး ၁,၂၀၀ အတွင်း ရေးပါ။"});
    const result=await pool.query("SELECT photo_data,photo_mime,service FROM pds_orders WHERE order_code=$1",[code]);
    if(!result.rowCount)return res.status(404).json({error:"Order မတွေ့ပါ။"});
    const order=result.rows[0];
    if(!/photo editing/i.test(order.service)||!order.photo_data)return res.status(400).json({error:"Photo Editing အော်ဒါပုံ မတွေ့ပါ။"});
    const match=order.photo_data.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if(!match)return res.status(400).json({error:"မူရင်းပုံဖိုင် မမှန်ပါ။"});
    const selectedStyle=selectedStyleFromDetails(order.details);
    const editPrompt=[
      "Edit the provided customer image according to these instructions while preserving the main subject and important identity/details.",
      "Make a polished, natural, high-quality edit. Do not add text or watermarks unless explicitly requested.",
      selectedStyle?stylePromptGuide(selectedStyle):"",
      "Instructions: "+prompt
    ].filter(Boolean).join("\n\n");
    const generated=await runCloudflareImage({accountId,apiToken,prompt:editPrompt,preferredModel:"klein-4b",referenceData:order.photo_data});
    const imageData=generated.imageData;
    await pool.query("UPDATE pds_orders SET result_data=$1,result_mime=$2,result_updated_at=NOW(),status=$3,updated_at=NOW() WHERE order_code=$4",[imageData,"image/jpeg","Waiting for Review",code]);
    res.json({ok:true,imageData,mimeType:"image/jpeg",model:generated.model,savedForCustomer:true});
  }catch(e){
    console.error("Photo edit failed:",e?.message||e);
    if(isDailyQuotaExhausted(e)){
      await pool.query("UPDATE pds_orders SET status=$1,updated_at=NOW() WHERE order_code=$2",["Waiting for AI",code]);
      return res.status(202).json({ok:true,queued:true,error:"Cloudflare ရဲ့ ဒီနေ့ Free Quota ပြည့်နေပါတယ်။ Order ကို Database ထဲမှာ သိမ်းထားပါတယ်။ Quota ပြန်ရတဲ့အခါ Admin က ပြန် Generate လုပ်ပေးနိုင်ပါတယ်။"});
    }
    const msg=e?.name==="TimeoutError"?"AI အချိန်ကြာနေပါတယ်။ နောက်မှပြန်စမ်းပါ။":"Photo Edit Server အမှားဖြစ်နေပါတယ်။";
    res.status(e?.status||500).json({error:e?.message||msg,modelDiagnostics:Array.isArray(e?.attempts)?e.attempts:[]});
  }
});

app.get("/api/admin/orders/:code/payment-proof",requireAdmin,async(req,res)=>{
  try{
    const result=await pool.query("SELECT payment_proof FROM pds_orders WHERE order_code=$1",[String(req.params.code||"").slice(0,40)]);
    if(!result.rowCount||!result.rows[0].payment_proof)return res.status(404).json({error:"Payment Receipt မတင်ရသေးပါ။"});
    res.set("Cache-Control","no-store");res.json({ok:true,paymentProof:result.rows[0].payment_proof});
  }catch(e){console.error(e.message);res.status(500).json({error:"Receipt ဖတ်မရပါ။"});}
});

app.patch("/api/admin/orders/:code/payment",requireAdmin,async(req,res)=>{
  try{
    const status=req.body?.paymentStatus;
    if(!["Approved","Rejected"].includes(status))return res.status(400).json({error:"Payment Status မမှန်ပါ။"});
    const result=await pool.query("UPDATE pds_orders SET payment_status=$1,updated_at=NOW() WHERE order_code=$2 AND payment_proof IS NOT NULL RETURNING order_code,payment_status",[status,String(req.params.code||"").slice(0,40)]);
    if(!result.rowCount)return res.status(404).json({error:"Receipt မရှိသေးပါ သို့မဟုတ် Order မတွေ့ပါ။"});
    res.json({ok:true,order:result.rows[0]});
  }catch(e){console.error(e.message);res.status(500).json({error:"Payment Status မပြောင်းနိုင်ပါ။"});}
});

app.post("/api/admin/orders/:code/reset-access-key",requireAdmin,async(req,res)=>{
  try {
    if(!pool||!dbReady)return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const code=String(req.params.code||"").slice(0,40);
    const accessKey=randomBytes(24).toString("base64url");
    const accessHash=createHash("sha256").update(accessKey).digest("hex");
    const result=await pool.query("UPDATE pds_orders SET access_key_hash=$1,updated_at=NOW() WHERE order_code=$2 RETURNING order_code",[accessHash,code]);
    if(!result.rowCount)return res.status(404).json({error:"Order မတွေ့ပါ။"});
    res.set("Cache-Control","no-store");
    res.json({ok:true,orderCode:result.rows[0].order_code,accessKey});
  } catch(e) { console.error("Access key reset failed:",e.message); res.status(500).json({error:"Access Key အသစ်ထုတ်မရပါ။"}); }
});

app.patch("/api/admin/orders/:code",requireAdmin,async(req,res)=>{
  try {
    if(!pool||!dbReady) return res.status(503).json({error:"Database မချိတ်ဆက်ရသေးပါ။"});
    const allowed=["Received","In Progress","Waiting for AI","Waiting for Review","Completed","Cancelled"];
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
