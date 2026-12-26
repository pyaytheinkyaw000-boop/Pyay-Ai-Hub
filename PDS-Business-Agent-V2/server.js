import "dotenv/config";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";

app.use(helmet({contentSecurityPolicy:false}));
app.use(express.json({limit:"24kb"}));
app.use(express.static(path.join(__dirname,"public")));
const limiter = rateLimit({windowMs:60000,limit:8,standardHeaders:"draft-8",legacyHeaders:false});

app.get("/api/health",(_req,res)=>res.json({ok:true,service:"PDS Business Agent",version:"2.0.0",aiConfigured:Boolean(process.env.GEMINI_API_KEY)}));

const prompts = {
client_finder:"You are an ethical prospect research assistant for Pyay Design Studio in Myanmar. Suggest public business categories and search phrases. Never invent real businesses, contact details, or claim verification. Do not suggest scraping private data or spam.",
client_analyzer:"Analyze this public business description for likely graphic design needs. Give practical opportunities and a respectful approach. Do not infer sensitive personal traits.",
outreach:"Write a short, polite Burmese introduction for Pyay Design Studio. Offer one free watermarked preview. No pressure, fake claims, or spam.",
logo_brief:"Turn the details into a professional logo-generation prompt with composition, typography direction, palette, legibility, and clean background. Clarify that the prompt is not an editable vector file.",
marketing:"Write truthful Burmese social-media content for Pyay Design Studio. No fake testimonials, fake scarcity, or guaranteed results.",
order_helper:"Organize order details into a checklist, current status, next action, and polite customer update. Do not invent prices or deadlines."
};

app.post("/api/agent",limiter,async(req,res)=>{
  try{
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

// Express 5 requires a named wildcard parameter for a catch-all route.
app.get("/{*splat}",(req,res,next)=>req.path.startsWith("/api/")?next():res.sendFile(path.join(__dirname,"public","index.html")));
app.listen(PORT,()=>console.log("PDS Business Agent running on",PORT));