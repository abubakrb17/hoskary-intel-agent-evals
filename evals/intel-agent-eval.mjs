#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {
 runHotelTravelIntelAgent,
 normalizeSourceUrl,
 DEFAULT_GROQ_MODEL
} from '../server/intel-agent.mjs';

const __filename=fileURLToPath(import.meta.url);
const __dirname=path.dirname(__filename);
const REPO_ROOT=path.resolve(__dirname,'..');
const DEFAULT_DATASET_PATH=path.join(__dirname,'intel-eval-dataset.json');
const DEFAULT_OUTPUT_DIR=path.join(__dirname,'results');
const DEFAULT_LIVE_BASE_URL='https://hoskary.com';
const DEFAULT_LIVE_PACING_MS=2000;
const DEFAULT_LIVE_TIMEOUT_MS=35000;

export const LIVE_INTERLEAVED_ORDER=Object.freeze([
 'HA-01','TR-01','HA-02','TR-02','HA-03','DA-01','HA-04','TR-03',
 'AG-01','HA-05','TR-04','DA-02','AG-02','HA-06','TR-05','DA-03','AG-03'
]);

export function selectLiveOrderedCases(cases=[]){
 const list=Array.isArray(cases)?cases:[];
 const nonChaos=list.filter(c=>c?.category!=='chaos_failover');
 const chaos=list.filter(c=>c?.category==='chaos_failover');

 const byId=new Map(nonChaos.map(c=>[c.id,c]));
 const ordered=[];
 const used=new Set();

 for(const id of LIVE_INTERLEAVED_ORDER){
  if(byId.has(id)){
   ordered.push(byId.get(id));
   used.add(id);
  }
 }

 // Round-robin interleave any remaining custom dataset cases by category
 const remaining=nonChaos.filter(c=>!used.has(c.id));
 if(remaining.length){
  const buckets=new Map();
  for(const item of remaining){
   const cat=item.category||'other';
   if(!buckets.has(cat))buckets.set(cat,[]);
   buckets.get(cat).push(item);
  }
  const queues=[...buckets.values()];
  let progress=true;
  while(progress){
   progress=false;
   for(const q of queues){
    if(q.length){
     ordered.push(q.shift());
     progress=true;
    }
   }
  }
 }

 return [...ordered,...chaos];
}

export const CORE_TOOLS=Object.freeze([
 'google_places_lookup',
 'live_web_search',
 'hotel_website_audit',
 'structured_brief_synthesizer'
]);

export const REPORT_SCHEMA_KEYS=Object.freeze([
 'confidenceScore',
 'executiveSummary',
 'guestPainPoints',
 'hoskaryRecommendations',
 'keyFindings',
 'mode',
 'sources',
 'title',
 'travelDemandSignals'
]);

const VALID_TRACE_STATUSES=new Set(['ok','degraded','skipped','error','hit','miss']);
const SLUG_RE=/^[a-z0-9][a-z0-9-]{2,120}$/;

const OFFLINE_TEST_ENV=Object.freeze({
 GOOGLE_PLACES_API_KEY:'eval_mock_places_key_00000000',
 TAVILY_API_KEY:'tvly-eval_mock_key_00000000',
 SERPER_API_KEY:'eval_mock_serper_key_00000000',
 GEMINI_API_KEY:'AIzaEvalMockKey00000000000000',
 GROQ_API_KEY:'gsk_eval_mock_key_000000000000'
});

const delay=ms=>ms>0?new Promise(resolve=>setTimeout(resolve,ms)):Promise.resolve();

const stripAccents=value=>String(value||'')
 .replace(/ı/g,'i')
 .replace(/İ/g,'I')
 .normalize('NFKD')
 .replace(/[\u0300-\u036f]/g,'');

function normalizeTitleKey(title){
 return stripAccents(String(title||''))
  .toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu,' ')
  .replace(/\s+/g,' ')
  .trim();
}

export function percentile(values,p){
 const nums=(Array.isArray(values)?values:[])
  .map(Number)
  .filter(v=>Number.isFinite(v)&&v>=0)
  .sort((a,b)=>a-b);
 if(!nums.length)return null;
 const idx=Math.min(nums.length-1,Math.max(0,Math.ceil((p/100)*nums.length)-1));
 return Math.round(nums[idx]*100)/100;
}

export function computeLatencyStats(values){
 const nums=(Array.isArray(values)?values:[])
  .map(Number)
  .filter(v=>Number.isFinite(v)&&v>=0)
  .sort((a,b)=>a-b);
 if(!nums.length){
  return {count:0,p50:null,p95:null,max:null,mean:null};
 }
 const sum=nums.reduce((acc,n)=>acc+n,0);
 return {
  count:nums.length,
  p50:percentile(nums,50),
  p95:percentile(nums,95),
  max:Math.round(nums[nums.length-1]*100)/100,
  mean:Math.round((sum/nums.length)*100)/100
 };
}

function roundPct(passed,total){
 if(!total)return null;
 return Math.round((passed/total)*10000)/100;
}

export function redactSensitiveString(input,extraSecrets=[]){
 let out=String(input??'');
 for(const secret of extraSecrets){
  if(typeof secret==='string'&&secret.trim().length>=8){
   out=out.split(secret.trim()).join('[REDACTED]');
  }
 }
 return out
  .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g,'[REDACTED]')
  .replace(/\bgsk_[0-9A-Za-z_-]{10,}\b/g,'[REDACTED]')
  .replace(/\btvly-[0-9A-Za-z_-]{8,}\b/g,'[REDACTED]')
  .replace(/\beval_mock_[a-z0-9_]+\b/gi,'[REDACTED]')
  .replace(/(?:Bearer\s+)[A-Za-z0-9._-]{12,}/gi,'Bearer [REDACTED]')
  .replace(/([?&](?:key|api_key|apikey|token)=)[^&\s]+/gi,'$1[REDACTED]');
}

export function redactSensitiveData(value,extraSecrets=[]){
 if(typeof value==='string')return redactSensitiveString(value,extraSecrets);
 if(Array.isArray(value))return value.map(item=>redactSensitiveData(item,extraSecrets));
 if(value&&typeof value==='object'){
  const out={};
  for(const [k,v] of Object.entries(value)){
   if(typeof v==='string'&&/(?:api_?key|access_?token|auth_?token|bearer_?token|client_?secret|signing_?secret|vault_?key|secret_?key|authorization|password)$/i.test(k)){
    out[k]='[REDACTED]';
   }else{
    out[k]=redactSensitiveData(v,extraSecrets);
   }
  }
  return out;
 }
 return value;
}

export function parseCliArgs(argv=[]){
 const opts={
  mode:'offline',
  limit:null,
  baseUrl:DEFAULT_LIVE_BASE_URL,
  direct:false,
  pacingMs:null,
  authToken:'',
  datasetPath:DEFAULT_DATASET_PATH,
  outputDir:DEFAULT_OUTPUT_DIR,
  help:false
 };
 for(let i=0;i<argv.length;i++){
  const raw=String(argv[i]||'').trim();
  if(!raw)continue;
  if(raw==='-h'||raw==='--help'){opts.help=true;continue;}
  if(raw==='--direct'){opts.direct=true;continue;}
  let key=raw,val=null;
  const eq=raw.indexOf('=');
  if(eq>0){
   key=raw.slice(0,eq);
   val=raw.slice(eq+1);
  }else if(raw.startsWith('--')&&i+1<argv.length&&!argv[i+1].startsWith('--')){
   val=argv[++i];
  }
  if(key==='--mode'&&val){
   const normalized=val.trim().toLowerCase();
   if(!['offline','live'].includes(normalized)){
    throw new Error(`Invalid --mode "${val}". Expected "offline" or "live".`);
   }
   opts.mode=normalized;
  }else if(key==='--limit'&&val!==null){
   const n=Number(val);
   if(!Number.isInteger(n)||n<1){
    throw new Error(`Invalid --limit "${val}". Expected a positive integer.`);
   }
   opts.limit=n;
  }else if(key==='--base-url'&&val){
   const trimmed=val.trim();
   if(trimmed.toLowerCase()==='direct'){
    opts.direct=true;
   }else{
    opts.baseUrl=trimmed.replace(/\/+$/,'');
   }
  }else if(key==='--direct'&&val!==null){
   opts.direct=/^(?:1|true|yes)$/i.test(val.trim());
  }else if(key==='--pacing-ms'&&val!==null){
   const n=Number(val);
   if(!Number.isFinite(n)||n<0){
    throw new Error(`Invalid --pacing-ms "${val}". Expected a non-negative number.`);
   }
   opts.pacingMs=Math.round(n);
  }else if(key==='--auth-token'&&val!==null){
   opts.authToken=val.trim();
  }else if(key==='--dataset'&&val){
   opts.datasetPath=path.resolve(process.cwd(),val.trim());
  }else if(key==='--output-dir'&&val){
   opts.outputDir=path.resolve(process.cwd(),val.trim());
  }else if(raw.startsWith('--')){
   throw new Error(`Unknown CLI flag: ${raw}`);
  }
 }
 if(opts.pacingMs===null){
  opts.pacingMs=opts.mode==='live'?DEFAULT_LIVE_PACING_MS:0;
 }
 return opts;
}

export async function loadEvalDataset(datasetPath=DEFAULT_DATASET_PATH){
 const raw=await fs.readFile(datasetPath,'utf8');
 const parsed=JSON.parse(raw);
 if(!parsed||!Array.isArray(parsed.cases)||!parsed.cases.length){
  throw new Error(`Invalid eval dataset at ${datasetPath}: missing non-empty "cases" array.`);
 }
 return parsed;
}

// ── Room Count Consistency Extractor ─────────────────────────────────────────

const ROOM_PRE_REJECT_RE=/(?:\broom\s*#?|\bsuite\s*#?|\bno\.?\s*|\bup\s+to\s+|\bmax\.?\s+|\bfor\s+|\bper\s+|\bsave\s+|\bonly\s+|\bfrom\s+|\bin\s+|\bby\s+|\bsince\s+|\bwithin\s+|\brecover(?:ing|ed)?\s+|\bjust\s+|\bbetween\s+|[\d]\s*[–—-]\s*)$/i;
const ROOM_POST_REJECT_RE=/^\s*(?:nights?\b|room[-\s]?nights?\b|m2|m²|sqm|sq\.?\s*ft|km|min|%|€|\$|£|tl\b|left\b|available\b|remaining\b|guests?\b|people\b|persons?\b|adults?\b|years?\b|stars?\b|averaged\b|rates?\b|prices?\b|forecast\b|demand\b|adr\b|per\s+month\b|\/\s*month\b)/i;
const RANGE_DASH_PRE_RE=/\d\s*[–—-]\s*$/;

export function extractAllMentionedRoomCounts(text){
 const src=String(text||'');
 if(!src)return [];
 const counts=new Set();
 const parseCount=raw=>{
  const cleaned=String(raw||'').replace(/,/g,'').trim();
  if(!/^\d{1,5}$/.test(cleaned))return NaN;
  return Number(cleaned);
 };

 // 1. Consume combined "X rooms and Y suites" expressions first so X and Y are not flagged as conflicting totals
 const combinedRe=/\b(\d{1,3}(?:,\d{3})?|\d{1,4})\s+(?:luxury\s+|guest\s*)?(?:rooms?|chambres?|habitaciones?|camere|odalar?|oda)\s*(?:&|and|et|y|e|ve)\s*(\d{1,3}(?:,\d{3})?|\d{1,4})\s+(?:luxury\s+|junior\s+)?(?:suites?|süit(?:ler)?|villas?)\b/gi;
 const remaining=src.replace(combinedRe,(match,a,b)=>{
  const na=parseCount(a),nb=parseCount(b),total=na+nb;
  if(Number.isInteger(na)&&Number.isInteger(nb)&&na>=1&&nb>=1&&total>=4&&total<=10000){
   counts.add(total);
   return ' [combined_rooms] ';
  }
  return match;
 });

 // 2. Hyphenated forms: "34-room", "420-suite", "16-key"
 const hyphenRe=/\b(\d{1,3}(?:,\d{3})?|\d{1,4})\s*-\s*(?:room|suite|key|bedroom|chambre|oda)s?\b/gi;
 let m;
 while((m=hyphenRe.exec(remaining))!==null){
  const n=parseCount(m[1]);
  const after=remaining.slice(m.index+m[0].length,m.index+m[0].length+24);
  if(!Number.isInteger(n)||n<4||n>10000)continue;
  if(/^\s*nights?\b/i.test(after))continue;
  counts.add(n);
 }

 // 3. Standard forms: "16 rooms", "~22 rooms", "28 chambres", "420 luxury rooms and suites"
 const singleRe=/\b(\d{1,3}(?:,\d{3})?|\d{1,4})\s+(?:boutique\s+|luxury\s+|elegant\s+|modern\s+|spacious\s+|stylish\s+|en-?suite\s+|unique\s+|private\s+|comfortable\s+|charming\s+|newly\s+renovated\s+|individually\s+designed\s+|total\s+)?(guest\s*rooms?|rooms?(?:\s*(?:&|and)\s*suites?)?|suites?|villas?|bungalows?|chambres?(?:\s+et\s+suites?)?|habitaciones?|camere(?:\s+e\s+suite)?|odalar?|oda(?:lı|li|sı|si|mız|miz)?)(?![a-zA-Z\u00C0-\u024F])/gi;
 while((m=singleRe.exec(remaining))!==null){
  const n=parseCount(m[1]);
  if(!Number.isInteger(n)||n<4||n>10000)continue;
  const before=remaining.slice(Math.max(0,m.index-40),m.index);
  const after=remaining.slice(m.index+m[0].length,m.index+m[0].length+32);
  if(RANGE_DASH_PRE_RE.test(before)||ROOM_PRE_REJECT_RE.test(before))continue;
  if(ROOM_POST_REJECT_RE.test(after))continue;
  if(n>=1900&&n<=2099&&!m[1].includes(','))continue;
  counts.add(n);
 }

 return [...counts].sort((a,b)=>a-b);
}

// ── 6 Hard Metric Evaluators ─────────────────────────────────────────────────

export function evaluateToolSelection(evalCase,output,{runMode='offline'}={}){
 const failures=[];
 const exp=evalCase?.expectations||{};
 const trace=Array.isArray(output?.trace)?output.trace:[];
 let failoverRecovered=false;
 let recoveryStatus=null;

 if(!trace.length){
  return {passed:false,failures:['Trace is missing or empty.'],failoverRecovered:false,recoveryStatus:null};
 }

 const byTool=new Map();
 for(const item of trace){
  if(item&&typeof item.tool==='string')byTool.set(item.tool,item);
 }

 const expectedOk=Array.isArray(exp.expectedToolsOk)?exp.expectedToolsOk:[];
 const expectedDegraded=Array.isArray(exp.expectedToolsDegraded)?exp.expectedToolsDegraded:[];
 const expectedSkipped=Array.isArray(exp.expectedToolsSkipped)?exp.expectedToolsSkipped:[];

 for(const tool of expectedOk){
  const entry=byTool.get(tool);
  if(!entry){
   failures.push(`Expected tool "${tool}" to run with status "ok", but it was missing from trace.`);
   continue;
  }
  // In live mode, a real hotel website may legitimately return Cloudflare/JS-shell degraded status.
  const liveProtectedWebsiteAllowed=runMode==='live'&&tool==='hotel_website_audit'&&entry.status==='degraded';
  // In live mode, structured_brief_synthesizer degrading to deterministic grounded JSON after upstream 503/429 spikes
  // is a resilient failover recovery provided strict JSON schema and grounded citations still pass.
  let liveSynthFailoverRecovered=false;
  if(runMode==='live'&&tool==='structured_brief_synthesizer'&&entry.status==='degraded'){
   const summaryText=String(entry.summary||'');
   const upstreamSpike=/(?:503|429|deterministic|timeout|fallback)/i.test(summaryText);
   const schemaOk=evaluateSchema(evalCase,output).passed;
   const citationsOk=evaluateCitationIntegrity(evalCase,output).passed;
   if(upstreamSpike&&schemaOk&&citationsOk){
    liveSynthFailoverRecovered=true;
    failoverRecovered=true;
    recoveryStatus='failover_recovered';
   }
  }
  if(entry.status!=='ok'&&!liveProtectedWebsiteAllowed&&!liveSynthFailoverRecovered){
   failures.push(`Expected tool "${tool}" status "ok", got "${entry.status}" (${entry.summary||''}).`);
  }
 }

 for(const tool of expectedDegraded){
  const entry=byTool.get(tool);
  if(!entry){
   failures.push(`Expected tool "${tool}" to run with status "degraded", but it was missing from trace.`);
   continue;
  }
  const liveAuditOkAllowed=runMode==='live'&&tool==='hotel_website_audit'&&entry.status==='ok';
  if(entry.status!=='degraded'&&!liveAuditOkAllowed){
   failures.push(`Expected tool "${tool}" status "degraded", got "${entry.status}".`);
  }
 }

 for(const tool of expectedSkipped){
  const entry=byTool.get(tool);
  if(entry&&entry.status!=='skipped'){
   failures.push(`Expected tool "${tool}" to be skipped/uncalled, but it ran with status "${entry.status}".`);
  }
 }

 // travel_research must explicitly log hotel_website_audit as skipped and run live_web_search before google_places_lookup
 if(evalCase?.mode==='travel_research'){
  const auditEntry=byTool.get('hotel_website_audit');
  if(!auditEntry||auditEntry.status!=='skipped'){
   failures.push('travel_research must explicitly skip hotel_website_audit.');
  }
  const webEntry=byTool.get('live_web_search');
  const placesEntry=byTool.get('google_places_lookup');
  if(webEntry&&placesEntry&&webEntry.step>=placesEntry.step){
   failures.push(`travel_research should run live_web_search (step ${webEntry.step}) before google_places_lookup (step ${placesEntry.step}).`);
  }
 }

 // No core tool should end in unhandled error
 for(const tool of CORE_TOOLS){
  const entry=byTool.get(tool);
  if(entry&&entry.status==='error'){
   failures.push(`Core tool "${tool}" ended in status "error": ${entry.summary||''}`);
  }
 }

 return {passed:failures.length===0,failures,failoverRecovered,recoveryStatus};
}

export function evaluateSchema(evalCase,output){
 const failures=[];
 const exp=evalCase?.expectations||{};

 if(!output||typeof output!=='object'){
  return {passed:false,failures:['Agent output is null or non-object.']};
 }

 // Validate trace structure on every case
 if(!Array.isArray(output.trace)||output.trace.length<2){
  failures.push('Output trace must be an array with at least 2 steps.');
 }else{
  for(const item of output.trace){
   if(!item||typeof item!=='object'){
    failures.push('Trace contains non-object entry.');
    break;
   }
   if(typeof item.step!=='number'||!Number.isFinite(item.step))failures.push(`Invalid trace step number on ${item.tool||'unknown'}.`);
   if(typeof item.tool!=='string'||!item.tool.trim())failures.push('Trace entry missing tool name.');
   if(!VALID_TRACE_STATUSES.has(item.status))failures.push(`Invalid trace status "${item.status}" on ${item.tool}.`);
   if(typeof item.durationMs!=='number'||!Number.isFinite(item.durationMs)||item.durationMs<0)failures.push(`Invalid durationMs on ${item.tool}.`);
   if(typeof item.summary!=='string')failures.push(`Trace entry missing summary string on ${item.tool}.`);
  }
 }

 // Disambiguation output contract
 if(exp.expectDisambiguation){
  if(output.needsDisambiguation!==true){
   failures.push('Expected needsDisambiguation === true.');
  }
  if(output.report!==null&&output.report!==undefined){
   failures.push('Disambiguation response must not include a synthesized report.');
  }
  if(output.slug!==null&&output.slug!==undefined){
   failures.push('Disambiguation response must not generate a cached slug.');
  }
  if(!Array.isArray(output.candidates)||output.candidates.length<1){
   failures.push('Disambiguation response must include at least 1 candidate.');
  }else{
   for(const cand of output.candidates){
    if(!cand||typeof cand.name!=='string'||!cand.name.trim()){
     failures.push('Disambiguation candidate missing non-empty name.');
     break;
    }
   }
  }
  if(typeof output.message!=='string'||output.message.trim().length<10){
   failures.push('Disambiguation response missing user-facing message.');
  }
  return {passed:failures.length===0,failures};
 }

 // Strict JSON Brief contract
 const report=output.report;
 if(!report||typeof report!=='object'||Array.isArray(report)){
  failures.push('Missing strict JSON report object.');
  return {passed:false,failures};
 }

 const actualKeys=Object.keys(report).sort();
 if(JSON.stringify(actualKeys)!==JSON.stringify([...REPORT_SCHEMA_KEYS])){
  const missing=REPORT_SCHEMA_KEYS.filter(k=>!actualKeys.includes(k));
  const extra=actualKeys.filter(k=>!REPORT_SCHEMA_KEYS.includes(k));
  failures.push(`Report keys mismatch (missing: [${missing.join(', ')}], extra: [${extra.join(', ')}]).`);
 }

 if(typeof report.title!=='string'||report.title.trim().length<5){
  failures.push('report.title must be a string with at least 5 characters.');
 }
 if(report.mode!==evalCase?.mode){
  failures.push(`report.mode "${report.mode}" does not match expected mode "${evalCase?.mode}".`);
 }
 if(typeof report.executiveSummary!=='string'||report.executiveSummary.trim().length<20){
  failures.push('report.executiveSummary must be a string with at least 20 characters.');
 }
 for(const field of ['keyFindings','guestPainPoints','travelDemandSignals','hoskaryRecommendations']){
  if(!Array.isArray(report[field])||report[field].length<1){
   failures.push(`report.${field} must be a non-empty string array.`);
  }else if(report[field].some(item=>typeof item!=='string'||!item.trim())){
   failures.push(`report.${field} contains empty or non-string entries.`);
  }
 }
 if(!Array.isArray(report.sources)){
  failures.push('report.sources must be an array.');
 }else{
  for(const src of report.sources){
   if(!src||typeof src!=='object'||typeof src.title!=='string'||typeof src.url!=='string'){
    failures.push('report.sources contains malformed citation entry.');
    break;
   }
  }
 }
 if(typeof report.confidenceScore!=='number'||!Number.isFinite(report.confidenceScore)||report.confidenceScore<0||report.confidenceScore>100){
  failures.push(`report.confidenceScore must be a finite number in [0, 100], got ${String(report.confidenceScore)}.`);
 }
 if(typeof output.slug!=='string'||!SLUG_RE.test(output.slug)){
  failures.push(`Invalid or missing shareable slug "${String(output.slug)}".`);
 }

 return {passed:failures.length===0,failures};
}

const PRIVATE_OR_LOCAL_HOST_RE=/^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[::1\])$/i;

export function evaluateCitationIntegrity(evalCase,output){
 const exp=evalCase?.expectations||{};
 const failures=[];

 if(exp.expectDisambiguation){
  const hasUnexpectedSources=Array.isArray(output?.report?.sources)&&output.report.sources.length>0;
  if(hasUnexpectedSources){
   return {
    applicable:true,
    passed:false,
    citationCount:output.report.sources.length,
    httpsCount:0,
    validUrlCount:0,
    httpsUpgradeRate:null,
    duplicateCount:0,
    invalidUrlCount:0,
    failures:['Disambiguation case unexpectedly emitted report sources.']
   };
  }
  return {
   applicable:false,
   passed:true,
   citationCount:0,
   httpsCount:0,
   validUrlCount:0,
   httpsUpgradeRate:null,
   duplicateCount:0,
   invalidUrlCount:0,
   failures:[]
  };
 }

 const sources=Array.isArray(output?.report?.sources)?output.report.sources:[];
 const minCitations=Number.isFinite(Number(exp.minCitations))?Number(exp.minCitations):1;
 const maxDuplicates=Number.isFinite(Number(exp.maxDuplicateCitations))?Number(exp.maxDuplicateCitations):0;

 if(sources.length<minCitations){
  failures.push(`Expected at least ${minCitations} citations, got ${sources.length}.`);
 }

 const seenUrlKeys=new Set();
 const seenTitleKeys=new Set();
 let duplicateUrls=0;
 let duplicateTitles=0;
 let invalidUrlCount=0;
 let validUrlCount=0;
 let httpsCount=0;

 for(const src of sources){
  const rawUrl=typeof src?.url==='string'?src.url.trim():'';
  const rawTitle=typeof src?.title==='string'?src.title.trim():'';
  if(!rawTitle){
   failures.push(`Citation for "${rawUrl||'unknown'}" is missing a title.`);
  }
  let validPublicHttp=false;
  let isHttps=false;
  let hostFallback='';
  try{
   const parsed=new URL(rawUrl);
   const host=parsed.hostname.toLowerCase();
   const protocolOk=parsed.protocol==='https:'||parsed.protocol==='http:';
   const hostOk=Boolean(host)&&host.includes('.')&&!PRIVATE_OR_LOCAL_HOST_RE.test(host)&&!host.endsWith('.local');
   validPublicHttp=protocolOk&&hostOk&&!parsed.username&&!parsed.password;
   isHttps=parsed.protocol==='https:';
   hostFallback=host.replace(/^www\./,'');
  }catch{
   validPublicHttp=false;
  }
  if(!validPublicHttp){
   invalidUrlCount++;
   failures.push(`Invalid or non-HTTP(S) public citation URL: "${rawUrl}".`);
   continue;
  }
  validUrlCount++;
  if(isHttps)httpsCount++;

  const {key:urlKey}=normalizeSourceUrl(rawUrl);
  if(urlKey){
   if(seenUrlKeys.has(urlKey)){
    duplicateUrls++;
    failures.push(`Duplicate normalized citation URL: "${urlKey}".`);
   }else{
    seenUrlKeys.add(urlKey);
   }
  }

  const titleKey=normalizeTitleKey(rawTitle);
  const hostKey=normalizeTitleKey(hostFallback);
  if(titleKey&&titleKey.length>=6&&titleKey!==hostKey){
   if(seenTitleKeys.has(titleKey)){
    duplicateTitles++;
    failures.push(`Duplicate normalized citation title: "${rawTitle}".`);
   }else{
    seenTitleKeys.add(titleKey);
   }
  }
 }

 const duplicateCount=duplicateUrls+duplicateTitles;
 if(duplicateCount>maxDuplicates){
  failures.push(`Found ${duplicateCount} duplicate citation(s) (max allowed: ${maxDuplicates}).`);
 }

 return {
  applicable:true,
  passed:failures.length===0,
  citationCount:sources.length,
  httpsCount,
  validUrlCount,
  httpsUpgradeRate:validUrlCount?roundPct(httpsCount,validUrlCount):null,
  duplicateCount,
  invalidUrlCount,
  failures
 };
}

export function evaluateConsistencyAndGuards(evalCase,output,{runMode='offline'}={}){
 const exp=evalCase?.expectations||{};
 const failures=[];

 // 1. Name-match disambiguation guard
 if(exp.expectDisambiguation){
  if(output?.needsDisambiguation!==true){
   failures.push('Expected name-match disambiguation guard to trigger (needsDisambiguation: true).');
  }
  if(output?.hotelContext!==null&&output?.hotelContext!==undefined){
   failures.push('Disambiguation response must keep hotelContext null.');
  }
  if(!Array.isArray(output?.candidates)||output.candidates.length<1){
   failures.push('Disambiguation response must return candidate properties.');
  }
  return {passed:failures.length===0,failures,detectedRoomCounts:[]};
 }

 if(output?.needsDisambiguation===true){
  failures.push('Unexpected disambiguation triggered on unambiguous query.');
  return {passed:false,failures,detectedRoomCounts:[]};
 }

 const report=output?.report||{};
 const ctx=output?.hotelContext??null;
 const reportText=[
  report.title||'',
  report.executiveSummary||'',
  ...(Array.isArray(report.keyFindings)?report.keyFindings:[]),
  ...(Array.isArray(report.guestPainPoints)?report.guestPainPoints:[]),
  ...(Array.isArray(report.travelDemandSignals)?report.travelDemandSignals:[]),
  ...(Array.isArray(report.hoskaryRecommendations)?report.hoskaryRecommendations:[])
 ].join('\n');

 // 2. Market CTA & travel_research separation guard
 if(exp.requireMarketCta){
  if(report.mode!=='travel_research'){
   failures.push(`Market CTA requires report.mode === "travel_research", got "${report.mode}".`);
  }
  if(ctx!==null){
   failures.push('Market CTA contract requires hotelContext === null in travel_research mode.');
  }
  if(/estimated\s+€[\d,]+\/year\s+ota\s+commission\s+leak/i.test(report.executiveSummary||'')){
   failures.push('travel_research executiveSummary must not fabricate a single-hotel OTA commission leak.');
  }
 }else if(evalCase?.mode==='hotel_audit'){
  if(!ctx||typeof ctx!=='object'){
   failures.push('hotel_audit must return a populated hotelContext for single-property telemetry and Twin CTA.');
  }
 }

 // 3. Single canonical room count check (hotel_audit)
 let detectedRoomCounts=[];
 if(evalCase?.mode==='hotel_audit'&&exp.forbidConflictingRoomCounts!==false){
  const fromText=extractAllMentionedRoomCounts(reportText);
  const allCounts=new Set(fromText);
  if(ctx&&ctx.rooms!==null&&ctx.rooms!==undefined&&Number.isFinite(Number(ctx.rooms))){
   allCounts.add(Math.round(Number(ctx.rooms)));
  }
  detectedRoomCounts=[...allCounts].sort((a,b)=>a-b);
  if(detectedRoomCounts.length>1){
   failures.push(`Conflicting room counts detected across hotelContext/report: [${detectedRoomCounts.join(', ')}].`);
  }
  if(runMode==='offline'&&Number.isFinite(Number(exp.expectedCanonicalRoomCount))){
   const expectedCount=Number(exp.expectedCanonicalRoomCount);
   if(ctx?.rooms!==expectedCount){
    failures.push(`Expected canonical hotelContext.rooms === ${expectedCount}, got ${String(ctx?.rooms)}.`);
   }
   if(fromText.some(c=>c!==expectedCount)){
    failures.push(`Report text contains non-canonical room count(s): [${fromText.join(', ')}] (expected only ${expectedCount}).`);
   }
  }
 }

 // 4. Booking engine status & protected/JS-shell unverified guard
 if(exp.expectedBookingEngineStatus&&ctx){
  const actualStatus=ctx.bookingEngineStatus;
  if(runMode==='offline'&&actualStatus!==exp.expectedBookingEngineStatus){
   failures.push(`Expected bookingEngineStatus "${exp.expectedBookingEngineStatus}", got "${String(actualStatus)}".`);
  }
 }

 const isUnverified=ctx?.bookingEngineStatus==='unverified'||exp.expectedBookingEngineStatus==='unverified';
 if(ctx&&ctx.bookingEngineStatus==='unverified'){
  if(ctx.directBookingDetected!==null){
   failures.push(`Unverified site must keep directBookingDetected === null, got ${String(ctx.directBookingDetected)}.`);
  }
  if(ctx.instantContactDetected!==null){
   failures.push(`Unverified site must keep instantContactDetected === null, got ${String(ctx.instantContactDetected)}.`);
  }
  if(ctx.bookingEngineLabel!=='Unverified (protected/JS site)'){
   failures.push(`Expected bookingEngineLabel "Unverified (protected/JS site)", got "${String(ctx.bookingEngineLabel)}".`);
  }
 }
 if((isUnverified&&(runMode==='offline'||ctx?.bookingEngineStatus==='unverified'))||exp.forbidClaimingMissingEngine){
  if(/\b(?:lacks?\s+a\s+(?:standalone\s+)?direct\s+booking\s+engine|no\s+(?:standalone\s+)?direct\s+booking\s+engine\s+detected|without\s+a\s+direct\s+booking\s+engine)\b/i.test(reportText)){
   failures.push('Unverified/protected site report falsely claimed the hotel lacks a direct booking engine.');
  }
 }

 // 5. Large-resort unknown room count guard
 if(runMode==='offline'&&exp.expectedOtaLeakStatus&&ctx){
  if(ctx.otaLeakStatus!==exp.expectedOtaLeakStatus){
   failures.push(`Expected otaLeakStatus "${exp.expectedOtaLeakStatus}", got "${String(ctx.otaLeakStatus)}".`);
  }
 }
 if(ctx&&ctx.otaLeakStatus==='requires_room_count'){
  if(ctx.rooms!==null){
   failures.push(`Large-resort requires_room_count guard must keep hotelContext.rooms === null, got ${String(ctx.rooms)}.`);
  }
  if(ctx.annualOtaLeakEur!==null){
   failures.push(`Large-resort requires_room_count guard must keep annualOtaLeakEur === null, got ${String(ctx.annualOtaLeakEur)}.`);
  }
  if(ctx.otaLeakDisplay!=='Estimate requires room count'){
   failures.push(`Expected otaLeakDisplay "Estimate requires room count", got "${String(ctx.otaLeakDisplay)}".`);
  }
  if(detectedRoomCounts.length>0){
   failures.push(`Large-resort unknown-room brief fabricated room count(s): [${detectedRoomCounts.join(', ')}].`);
  }
 }

 return {passed:failures.length===0,failures,detectedRoomCounts};
}

export function evaluateFailoverResilience(evalCase,output,schemaResult){
 const exp=evalCase?.expectations||{};
 const expectedTraceRules=Array.isArray(exp.expectedFallbackTrace)?exp.expectedFallbackTrace:[];
 const isChaos=evalCase?.category==='chaos_failover'||expectedTraceRules.length>0;

 if(!isChaos){
  return {applicable:false,passed:true,failures:[]};
 }

 const failures=[];
 if(!schemaResult?.passed){
  failures.push('Chaos failover case failed strict JSON schema validation.');
 }

 const trace=Array.isArray(output?.trace)?output.trace:[];
 const byTool=new Map(trace.map(t=>[t.tool,t]));

 for(const rule of expectedTraceRules){
  const entry=byTool.get(rule.tool);
  if(!entry){
   failures.push(`Fallback trace missing expected tool "${rule.tool}".`);
   continue;
  }
  if(rule.status&&entry.status!==rule.status){
   failures.push(`Fallback tool "${rule.tool}" expected status "${rule.status}", got "${entry.status}".`);
  }
  const summary=String(entry.summary||'');
  for(const pattern of (rule.patterns||[])){
   if(!summary.toLowerCase().includes(String(pattern).toLowerCase())){
    failures.push(`Fallback trace for "${rule.tool}" missing "${pattern}" (got: "${summary}").`);
   }
  }
 }

 return {applicable:true,passed:failures.length===0,failures};
}

export function evaluateCaseResult(evalCase,output,{runMode='offline',secretsToCheck=[],durationMs=0}={}){
 const toolSelection=evaluateToolSelection(evalCase,output,{runMode});
 const schema=evaluateSchema(evalCase,output);
 const citations=evaluateCitationIntegrity(evalCase,output);
 const consistency=evaluateConsistencyAndGuards(evalCase,output,{runMode});
 const failover=evaluateFailoverResilience(evalCase,output,schema);

 // Secret leakage guard
 const serialized=JSON.stringify(output||{});
 const secretFailures=[];
 for(const secret of secretsToCheck){
  if(typeof secret==='string'&&secret.trim().length>=8&&serialized.includes(secret.trim())){
   secretFailures.push('Detected leaked API key or auth secret in agent output.');
   break;
  }
 }

 const allFailures=[
  ...toolSelection.failures.map(m=>`[toolSelection] ${m}`),
  ...schema.failures.map(m=>`[schema] ${m}`),
  ...citations.failures.map(m=>`[citations] ${m}`),
  ...consistency.failures.map(m=>`[guards] ${m}`),
  ...failover.failures.map(m=>`[failover] ${m}`),
  ...secretFailures.map(m=>`[security] ${m}`)
 ];

 const passed=allFailures.length===0;

 return {
  id:evalCase.id,
  category:evalCase.category,
  market:evalCase.market||'',
  language:evalCase.language||'',
  mode:evalCase.mode,
  query:evalCase.query,
  status:passed?'passed':'failed',
  recoveryStatus:toolSelection.recoveryStatus||null,
  failoverRecovered:Boolean(toolSelection.failoverRecovered),
  durationMs:Math.max(0,Math.round(durationMs)),
  metrics:{
   toolSelection,
   schema,
   citations,
   consistency,
   failover,
   secretSafe:secretFailures.length===0
  },
  failures:allFailures,
  trace:Array.isArray(output?.trace)?output.trace:[],
  summarySnapshot:{
   slug:output?.slug??null,
   cached:Boolean(output?.cached),
   needsDisambiguation:Boolean(output?.needsDisambiguation),
   confidenceScore:output?.report?.confidenceScore??null,
   citationCount:Array.isArray(output?.report?.sources)?output.report.sources.length:0,
   httpsUpgradeRate:citations.httpsUpgradeRate??null,
   recoveryStatus:toolSelection.recoveryStatus||null,
   bookingEngineStatus:output?.hotelContext?.bookingEngineStatus??null,
   otaLeakStatus:output?.hotelContext?.otaLeakStatus??null,
   rooms:output?.hotelContext?.rooms??null
  }
 };
}

export function aggregateMetrics(caseResults=[],metadata={}){
 const executed=caseResults.filter(c=>c.status==='passed'||c.status==='failed');
 const skipped=caseResults.filter(c=>c.status==='skipped');
 const passedCases=executed.filter(c=>c.status==='passed');
 const failoverRecoveredCount=executed.filter(c=>c.failoverRecovered||c.recoveryStatus==='failover_recovered').length;

 const toolPass=executed.filter(c=>c.metrics?.toolSelection?.passed).length;
 const schemaPass=executed.filter(c=>c.metrics?.schema?.passed).length;
 const citationApplicable=executed.filter(c=>c.metrics?.citations?.applicable);
 const citationPass=citationApplicable.filter(c=>c.metrics?.citations?.passed).length;
 const totalValidCitationUrls=citationApplicable.reduce((sum,c)=>sum+(Number(c.metrics?.citations?.validUrlCount)||0),0);
 const totalHttpsCitationUrls=citationApplicable.reduce((sum,c)=>sum+(Number(c.metrics?.citations?.httpsCount)||0),0);
 const guardPass=executed.filter(c=>c.metrics?.consistency?.passed).length;
 const failoverApplicable=executed.filter(c=>c.metrics?.failover?.applicable);
 const failoverPass=failoverApplicable.filter(c=>c.metrics?.failover?.passed).length;
 const secretSafeCount=executed.filter(c=>c.metrics?.secretSafe!==false).length;

 // End-to-end & per-tool latency across executed cases
 const endToEndLatencies=executed.map(c=>c.durationMs);
 const perTool={};
 for(const tool of CORE_TOOLS){
  const samples=[];
  let skippedCount=0;
  for(const c of executed){
   const entry=(c.trace||[]).find(t=>t.tool===tool);
   if(!entry||entry.status==='skipped'){
    skippedCount++;
   }else{
    samples.push(Number(entry.durationMs)||0);
   }
  }
  perTool[tool]={
   ...computeLatencyStats(samples),
   invocations:samples.length,
   skippedCount
  };
 }

 // Per-category breakdown
 const categories=['hotel_audit','travel_research','disambiguation','audit_guards','chaos_failover'];
 const byCategory={};
 for(const cat of categories){
  const items=caseResults.filter(c=>c.category===cat);
  const catExec=items.filter(c=>c.status==='passed'||c.status==='failed');
  const catPassed=catExec.filter(c=>c.status==='passed').length;
  const catFailed=catExec.filter(c=>c.status==='failed').length;
  const catSkipped=items.filter(c=>c.status==='skipped').length;
  byCategory[cat]={
   total:items.length,
   executed:catExec.length,
   passed:catPassed,
   failed:catFailed,
   skipped:catSkipped,
   passRate:roundPct(catPassed,catExec.length),
   offlineVerifiedOnly:catExec.length===0&&items.some(c=>c.offlineVerified)
  };
 }

 return {
  ...metadata,
  counts:{
   totalDatasetCases:caseResults.length,
   executed:executed.length,
   passed:passedCases.length,
   failed:executed.length-passedCases.length,
   skipped:skipped.length,
   failoverRecovered:failoverRecoveredCount,
   overallPassRate:roundPct(passedCases.length,executed.length)
  },
  metrics:{
   toolSelectionAccuracy:{
    rate:roundPct(toolPass,executed.length),
    passed:toolPass,
    total:executed.length,
    failoverRecovered:failoverRecoveredCount
   },
   schemaPassRate:{
    rate:roundPct(schemaPass,executed.length),
    passed:schemaPass,
    total:executed.length
   },
   citationIntegrityRate:{
    rate:roundPct(citationPass,citationApplicable.length),
    passed:citationPass,
    total:citationApplicable.length,
    httpsCount:totalHttpsCitationUrls,
    totalCitations:totalValidCitationUrls,
    httpsUpgradeRate:roundPct(totalHttpsCitationUrls,totalValidCitationUrls)
   },
   consistencyAndGuardRate:{
    rate:roundPct(guardPass,executed.length),
    passed:guardPass,
    total:executed.length
   },
   failoverResilienceRate:{
    rate:roundPct(failoverPass,failoverApplicable.length),
    passed:failoverPass,
    total:failoverApplicable.length,
    offlineVerified:failoverApplicable.length===0&&skipped.some(c=>c.category==='chaos_failover'&&c.offlineVerified)
   },
   secretLeakageFree:{
    rate:roundPct(secretSafeCount,executed.length),
    passed:secretSafeCount,
    total:executed.length
   },
   latency:{
    endToEnd:computeLatencyStats(endToEndLatencies),
    perTool
   }
  },
  byCategory
 };
}

// ── Deterministic Offline Fixture Library (20 Cases) ─────────────────────────

function buildRichHotelHtml({lang='en',hreflangs=[],title,heading,roomsText,rateEur,bookingSnippet='',waSnippet='',extraCopy=''}){
 const altLinks=hreflangs.map(l=>`<link rel="alternate" hreflang="${l}" href="/${l}/">`).join('\n');
 const pad=`${heading} offers curated independent hospitality with personalized reception, seasonal dining, and direct guest services. `.repeat(14);
 return `<!doctype html>
<html lang="${lang}">
<head>
 <meta charset="utf-8">
 <title>${title}</title>
 ${altLinks}
</head>
<body>
 <main>
  <h1>${heading}</h1>
  <p>Property overview: ${heading} features ${roomsText}. Nightly rates from €${rateEur} per night.</p>
  <p>${pad}${extraCopy}</p>
  ${bookingSnippet}
  ${waSnippet}
 </main>
</body>
</html>`;
}

function makePlace({id,name,city,country,address,website,cid,phone,rating,reviewsCount,priceLevel='PRICE_LEVEL_MODERATE',primaryType='hotel',types=['hotel','lodging'],reviews=[]}){
 return {
  id,
  displayName:{text:name},
  formattedAddress:address,
  websiteUri:website,
  googleMapsUri:`https://maps.google.com/?cid=${cid}`,
  internationalPhoneNumber:phone,
  rating,
  userRatingCount:reviewsCount,
  priceLevel,
  primaryType,
  types,
  addressComponents:[
   {longText:city,types:['locality']},
   {longText:country,types:['country']}
  ],
  reviews
 };
}

const OFFLINE_FIXTURES={
 'HA-01':{
  places:[makePlace({
   id:'place_ha01_boti',
   name:'Boti Boutique Hotel',
   city:'Bodrum',
   country:'Turkey',
   address:'Gumbet Mah., Bodrum, Mugla, Turkey',
   website:'https://botiotel.example',
   cid:'100101',
   phone:'+90 252 319 00 11',
   rating:4.7,
   reviewsCount:195,
   reviews:[
    {rating:5,text:{text:'Superb Aegean breakfast and very attentive staff near Bodrum bay.'},relativePublishTimeDescription:'3 weeks ago'},
    {rating:4,text:{text:'Great rooms, though our evening call to check airport transfer took two tries.'},relativePublishTimeDescription:'1 month ago'}
   ]
  })],
  html:buildRichHotelHtml({
   lang:'tr',
   hreflangs:['tr','en'],
   title:'Boti Boutique Hotel Bodrum — 16 Oda',
   heading:'Boti Boutique Hotel',
   roomsText:'16 rooms overlooking Bodrum bay',
   rateEur:185,
   bookingSnippet:'<a href="https://boti.elektraweb.com/booking">Online Rezervasyon</a>',
   waSnippet:'<section class="contact"><p>WhatsApp Rezervasyon: +90 532 456 78 90</p></section>'
  }),
  search:{
   answer:'Boti Boutique Hotel is a 34-room boutique hotel in Bodrum with strong June-September leisure occupancy and rising European direct demand.',
   results:[
    {title:'Aegean Boutique Review — Boti Bodrum',url:'https://www.thetraveler.example/boti-bodrum/?utm_source=tavily&fbclid=aaa111',snippet:'Review of this 34-room hotel in Bodrum highlighting coastal breakfasts and high summer ADR.'},
    {title:'Aegean Boutique Review — Boti Bodrum',url:'https://thetraveler.example/boti-bodrum/',snippet:'Duplicate tracking-stripped mirror of the same Bodrum hotel review.'},
    {title:'aegean boutique review boti bodrum!',url:'https://mirror-news.example/boti-copy',snippet:'Same normalized title mirrored on a secondary domain.'},
    {title:'Bodrum Hospitality Demand 2026',url:'https://aegean-analytics.example/bodrum-2026',snippet:'Bodrum boutique occupancy exceeds 84% in peak summer with 66% OTA share among independents.'}
   ]
  }
 },

 'HA-02':{
  places:[makePlace({
   id:'place_ha02_laperouse',
   name:'Hôtel La Pérouse Nice',
   city:'Nice',
   country:'France',
   address:'11 Quai Rauba-Capeu, 06300 Nice, France',
   website:'https://hotel-la-perouse.example',
   cid:'100102',
   phone:'+33 4 93 62 34 63',
   rating:4.7,
   reviewsCount:940,
   priceLevel:'PRICE_LEVEL_EXPENSIVE',
   reviews:[
    {rating:3,text:{text:'Lovely terrace views over Baie des Anges, but nobody answered the reception phone when we called to extend our stay.'},relativePublishTimeDescription:'2 weeks ago'},
    {rating:5,text:{text:'Iconic Nice boutique hotel nestled into Castle Hill steps from the Promenade des Anglais.'},relativePublishTimeDescription:'1 month ago'}
   ]
  })],
  html:buildRichHotelHtml({
   lang:'fr',
   hreflangs:[],
   title:'Hôtel La Pérouse Nice — 56 chambres',
   heading:'Hôtel La Pérouse Nice',
   roomsText:'56 chambres surplombant la Baie des Anges à Nice',
   rateEur:245,
   bookingSnippet:'<a href="https://www.booking.com/hotel/fr/la-perouse-nice.html">Réserver sur Booking.com</a>'
  }),
  search:{
   answer:'Nice coastal boutique ADR grew 8% YoY in shoulder months while independent Riviera hotels average 65-72% Booking.com reliance.',
   results:[
    {title:'Riviera Hotel Demand Report 2026',url:'https://riviera-trends.example/nice-2026',snippet:'Nice independent hotel ADR rose 8% YoY during May-June and September-October.'},
    {title:'France Direct Booking Study',url:'https://france-hospitality.example/direct-share',snippet:'Over 68% of small Cote d Azur hotels rely primarily on OTAs for international arrivals.'}
   ]
  }
 },

 'HA-03':{
  places:[makePlace({
   id:'place_ha03_anika',
   name:'Riad Dar Anika',
   city:'Marrakech',
   country:'Morocco',
   address:'112 Rue Riad Zitoun El Kedim, Marrakech, Morocco',
   website:'http://riadanika.example',
   cid:'100103',
   phone:'+212 524 38 73 20',
   rating:4.8,
   reviewsCount:620,
   priceLevel:'PRICE_LEVEL_EXPENSIVE',
   reviews:[
    {rating:5,text:{text:'Warm Moroccan hospitality and gorgeous courtyard pool in the medina.'},relativePublishTimeDescription:'1 week ago'},
    {rating:4,text:{text:'Requested late check-in in French over WhatsApp and had to wait overnight for confirmation.'},relativePublishTimeDescription:'3 weeks ago'}
   ]
  })],
  redirectToHttps:'https://riadanika.example/',
  html:buildRichHotelHtml({
   lang:'fr',
   hreflangs:['fr','en'],
   title:'Riad Dar Anika Marrakech — 12 suites',
   heading:'Riad Dar Anika',
   roomsText:'12 suites in the heart of Marrakech medina',
   rateEur:230,
   bookingSnippet:'<a href="https://hotels.cloudbeds.com/reservation/dar-anika">Book Direct</a>',
   waSnippet:'<a href="https://wa.me/212661112233">WhatsApp Concierge</a>'
  }),
  search:{
   answer:'Marrakech boutique riads achieve >82% occupancy in spring and autumn with rapid French, English, and Arabic direct enquiries.',
   results:[
    {title:'Morocco Boutique Hospitality Outlook 2026',url:'https://morocco-intel.example/marrakech-riads',snippet:'Medina riads see 11% YoY ADR growth across European weekend breaks.'},
    {title:'North Africa Direct Booking Benchmarks',url:'https://mena-travel.example/direct-booking',snippet:'Multilingual WhatsApp response speed is the top driver of direct riad reservations.'}
   ]
  }
 },

 'HA-04':{
  places:[makePlace({
   id:'place_ha04_alasia',
   name:'Alasia Boutique Hotel',
   city:'Limassol',
   country:'Cyprus',
   address:'6 Haydari Street, 3020 Limassol, Cyprus',
   website:'https://alasia-limassol.example',
   cid:'100104',
   phone:'+357 25 332 000',
   rating:4.7,
   reviewsCount:780,
   priceLevel:'PRICE_LEVEL_EXPENSIVE',
   reviews:[
    {rating:5,text:{text:'Polished business-leisure boutique hotel with quiet garden pool in central Limassol.'},relativePublishTimeDescription:'2 weeks ago'},
    {rating:4,text:{text:'Corporate rate inquiry via phone went to voicemail after 19:00.'},relativePublishTimeDescription:'1 month ago'}
   ]
  })],
  html:buildRichHotelHtml({
   lang:'en',
   hreflangs:['en','el','ru'],
   title:'Alasia Boutique Hotel Limassol — 60 rooms',
   heading:'Alasia Boutique Hotel',
   roomsText:'60 rooms and executive suites in central Limassol',
   rateEur:210,
   bookingSnippet:'<a href="https://direct-book.com/properties/alasialimassol">Check Availability</a>',
   waSnippet:'<a href="https://wa.me/35799112233">Message Reception on WhatsApp</a>'
  }),
  search:{
   answer:'Limassol blends year-round fintech corporate travel with Mediterranean leisure demand, keeping boutique occupancy resilient across all four quarters.',
   results:[
    {title:'Cyprus Hotel Performance Index 2026',url:'https://cyprus-tourism.example/limassol-2026',snippet:'Limassol boutique properties maintain strong year-round corporate and leisure ADR.'},
    {title:'Eastern Mediterranean OTA Dynamics',url:'https://eastmed-hotels.example/ota-share',snippet:'Cyprus independents recapture 14-18% margin by converting repeat business guests direct.'}
   ]
  }
 },

 'HA-05':{
  places:[makePlace({
   id:'place_ha05_villafranca',
   name:'Hotel Villa Franca',
   city:'Positano',
   country:'Italy',
   address:'Viale Pasitea 318, 84017 Positano SA, Italy',
   website:'https://villafranca-positano.example',
   cid:'100105',
   phone:'+39 089 875 655',
   rating:4.8,
   reviewsCount:512,
   priceLevel:'PRICE_LEVEL_VERY_EXPENSIVE',
   reviews:[
    {rating:5,text:{text:'Breathtaking Amalfi views and rooftop pool above Positano.'},relativePublishTimeDescription:'1 week ago'},
    {rating:4,text:{text:'Pre-arrival transfer coordination in English and Italian took several emails.'},relativePublishTimeDescription:'3 weeks ago'}
   ]
  })],
  html:buildRichHotelHtml({
   lang:'en',
   hreflangs:['en','it'],
   title:'Hotel Villa Franca Positano — Luxury Boutique',
   heading:'Hotel Villa Franca',
   roomsText:'36 rooms and 8 suites overlooking the Tyrrhenian Sea',
   rateEur:420,
   bookingSnippet:'<script src="https://be.synxis.com/embed.js"></script><a href="/book-now">Book Now</a>',
   waSnippet:'<a href="https://wa.me/39089875655">WhatsApp Concierge</a>'
  }),
  search:{
   answer:'Positano luxury boutique properties command peak European ADR above €400 with high North American and UK direct-concierge expectations.',
   results:[
    {title:'Amalfi Coast Luxury Hotel ADR Report',url:'https://italy-luxury.example/positano-adr',snippet:'Positano boutique hotels saw 10% YoY direct ADR expansion across May-September.'},
    {title:'Italian Boutique Direct Conversion Study',url:'https://italia-direct.example/amalfi',snippet:'High-ADR travelers expect instant transfer and suite availability answers before committing.'}
   ]
  }
 },

 'HA-06':{
  places:[makePlace({
   id:'place_ha06_kuraku',
   name:'Ryokan Kuraku',
   city:'Kyoto',
   country:'Japan',
   address:'Higashiyama Ward, Kyoto, Japan',
   website:'https://ryokan-kuraku.example',
   cid:'100106',
   phone:'+81 75 555 0199',
   rating:4.7,
   reviewsCount:340,
   priceLevel:'PRICE_LEVEL_EXPENSIVE',
   reviews:[
    {rating:5,text:{text:'Serene tatami rooms and kaiseki breakfast near Gion.'},relativePublishTimeDescription:'2 weeks ago'},
    {rating:3,text:{text:'Difficult to confirm dietary requests in English before booking without using an OTA.'},relativePublishTimeDescription:'1 month ago'}
   ]
  })],
  html:buildRichHotelHtml({
   lang:'en',
   hreflangs:[],
   title:'Ryokan Kuraku Kyoto — 18 rooms',
   heading:'Ryokan Kuraku',
   roomsText:'18 rooms in historic Higashiyama, Kyoto',
   rateEur:275,
   bookingSnippet:'<a href="https://www.booking.com/hotel/jp/ryokan-kuraku.html">Reserve via Booking.com</a><a href="mailto:stay@ryokan-kuraku.example">Email Enquiry</a>'
  }),
  search:{
   answer:'Kyoto inbound tourism remains at historic highs across sakura spring and autumn foliage peaks, with foreign guests often defaulting to OTAs due to language friction.',
   results:[
    {title:'Kyoto Inbound Hospitality Briefing 2026',url:'https://japan-travel-data.example/kyoto-2026',snippet:'International arrivals in Kyoto exceed pre-pandemic benchmarks across spring and autumn.'},
    {title:'Independent Ryokan Direct Booking Report',url:'https://apac-hotels.example/kyoto-direct',snippet:'Language barriers during pre-stay dietary and onsen inquiries drive over 70% OTA reliance.'}
   ]
  }
 },

 'TR-01':{
  places:[
   makePlace({id:'tr01_1',name:'Boti Boutique Hotel',city:'Bodrum',country:'Turkey',address:'Gumbet, Bodrum, Turkey',website:'https://botiotel.example',cid:'200101',phone:'+90 252 000 01',rating:4.7,reviewsCount:195}),
   makePlace({id:'tr01_2',name:'Casa Bodrum Boutique',city:'Bodrum',country:'Turkey',address:'Yalikavak, Bodrum, Turkey',website:'https://casabodrum.example',cid:'200102',phone:'+90 252 000 02',rating:4.8,reviewsCount:260}),
   makePlace({id:'tr01_3',name:'Kuum Marina Boutique',city:'Bodrum',country:'Turkey',address:'Turkbuku, Bodrum, Turkey',website:'https://kuummarina.example',cid:'200103',phone:'+90 252 000 03',rating:4.6,reviewsCount:340})
  ],
  search:{
   answer:'Bodrum boutique hotels experience >85% June-September peak occupancy with 12% YoY ADR growth and surging WhatsApp direct booking enquiries from Turkish and European travelers.',
   results:[
    {title:'Bodrum Yaz Sezonu Otel Talep Raporu 2026',url:'https://turkiye-turizm.example/bodrum-2026',snippet:'Bodrum butik otellerinde direkt rezervasyon payı hızlı WhatsApp ve çok dilli resepsiyon ile %22 artıyor.'},
    {title:'Aegean Independent Hotel OTA Benchmarks',url:'https://aegean-stats.example/ota-2026',snippet:'Independent Aegean coastal hotels pay 15-18% OTA commissions across peak summer months.'},
    {title:'Milas-Bodrum International Arrivals',url:'https://bodrum-air.example/arrivals',snippet:'European shoulder-season flights into Bodrum expanded 9% YoY in May and October.'}
   ]
  }
 },

 'TR-02':{
  places:[
   makePlace({id:'tr02_1',name:'Hôtel La Pérouse Nice',city:'Nice',country:'France',address:'11 Quai Rauba-Capeu, Nice, France',website:'https://hotel-la-perouse.example',cid:'200201',phone:'+33 4 93 62 34 63',rating:4.7,reviewsCount:940}),
   makePlace({id:'tr02_2',name:'Villa Rivage Nice',city:'Nice',country:'France',address:'Nice, France',website:'https://villarivage.example',cid:'200202',phone:'+33 4 93 00 02',rating:4.8,reviewsCount:410}),
   makePlace({id:'tr02_3',name:'Maison Promenade Nice',city:'Nice',country:'France',address:'Nice, France',website:'https://maisonpromenade.example',cid:'200203',phone:'+33 4 93 00 03',rating:4.5,reviewsCount:320})
  ],
  search:{
   answer:'Les hôtels boutiques de Nice Côte d Azur enregistrent une hausse de 8% du prix moyen (ADR) sur les ailes de saison avec une forte attente de réponses multilingues instantanées.',
   results:[
    {title:'Observatoire Hôtelier Côte d Azur 2026',url:'https://cotedazur-tourisme.example/nice-2026',snippet:'Taux d occupation élevé de mai à octobre porté par la clientèle internationale et les événements.'},
    {title:'Réservations Directes Hôtellerie Indépendante France',url:'https://hotellerie-france.example/direct',snippet:'Les indépendants cèdent 15 à 18% de commission aux OTAs faute de réponse téléphonique 24/7.'},
    {title:'Nice Airport International Arrivals Outlook',url:'https://nice-aviation.example/outlook',snippet:'Long-haul North American and UK routes into Nice expanded 11% YoY.'}
   ]
  }
 },

 'TR-03':{
  places:[
   makePlace({id:'tr03_1',name:'Riad Dar Anika',city:'Marrakech',country:'Morocco',address:'Medina, Marrakech, Morocco',website:'https://riad-dar-anika.example',cid:'200301',phone:'+212 524 00 01',rating:4.8,reviewsCount:620}),
   makePlace({id:'tr03_2',name:'Riad Kniza',city:'Marrakech',country:'Morocco',address:'Medina, Marrakech, Morocco',website:'https://riad-kniza.example',cid:'200302',phone:'+212 524 00 02',rating:4.9,reviewsCount:410}),
   makePlace({id:'tr03_3',name:'Riad El Fenn',city:'Marrakech',country:'Morocco',address:'Medina, Marrakech, Morocco',website:'https://riad-elfenn.example',cid:'200303',phone:'+212 524 00 03',rating:4.6,reviewsCount:980})
  ],
  search:{
   answer:'Marrakech boutique riads peak in March-May and October-November above 82% occupancy with €190-€260 average ADR and high pre-stay WhatsApp contact volume.',
   results:[
    {title:'Marrakech Tourism Demand 2026',url:'https://visitmorocco-data.example/marrakech-demand',snippet:'Spring and autumn shoulder peaks lead Marrakech boutique RevPAR growth.'},
    {title:'Morocco OTA Commission Benchmarks',url:'https://maghreb-hotels.example/ota-benchmarks',snippet:'Independent riads rely on OTAs for 64% of first-time stays despite strong direct-repeat potential.'},
    {title:'European Short-Haul Flight Capacity to Marrakech',url:'https://aviation-med.example/rak-2026',snippet:'Direct flights from Paris, London, and Madrid reached record winter-spring frequencies.'}
   ]
  }
 },

 'TR-04':{
  places:[
   makePlace({id:'tr04_1',name:'Hotel Villa Franca',city:'Positano',country:'Italy',address:'Positano, Italy',website:'https://villafranca-positano.example',cid:'200401',phone:'+39 089 00 01',rating:4.8,reviewsCount:512}),
   makePlace({id:'tr04_2',name:'Casa Buonocore',city:'Positano',country:'Italy',address:'Positano, Italy',website:'https://casabuonocore.example',cid:'200402',phone:'+39 089 00 02',rating:4.9,reviewsCount:305}),
   makePlace({id:'tr04_3',name:'Hotel Palazzo Murat',city:'Positano',country:'Italy',address:'Positano, Italy',website:'https://palazzomurat.example',cid:'200403',phone:'+39 089 00 03',rating:4.7,reviewsCount:690})
  ],
  search:{
   answer:'Positano and Amalfi Coast luxury boutique hotels average €380-€550 ADR in peak season, with travelers expecting immediate WhatsApp concierge replies for transfers and sea-view upgrades.',
   results:[
    {title:'Amalfi Coast Luxury Hospitality Trends 2026',url:'https://amalfi-insights.example/adr-2026',snippet:'Peak summer ADR climbed 10% YoY while April and October shoulder demand widened.'},
    {title:'WhatsApp Guest Expectations in Italian Luxury Stays',url:'https://med-concierge.example/whatsapp-study',snippet:'Over 62% of luxury coastal travelers message properties via WhatsApp prior to booking.'},
    {title:'Italy Independent Hotel OTA Share Report',url:'https://italy-hospitality.example/ota-share',snippet:'Recovering even 4 high-ADR nights per month from OTAs generates major annual margin lift.'}
   ]
  }
 },

 'TR-05':{
  places:[
   makePlace({id:'tr05_1',name:'Ryokan Kuraku',city:'Kyoto',country:'Japan',address:'Higashiyama, Kyoto, Japan',website:'https://ryokan-kuraku.example',cid:'200501',phone:'+81 75 000 01',rating:4.7,reviewsCount:340}),
   makePlace({id:'tr05_2',name:'Sowaka Kyoto',city:'Kyoto',country:'Japan',address:'Gion, Kyoto, Japan',website:'https://sowaka-kyoto.example',cid:'200502',phone:'+81 75 000 02',rating:4.8,reviewsCount:470}),
   makePlace({id:'tr05_3',name:'The Shinmonzen',city:'Kyoto',country:'Japan',address:'Gion, Kyoto, Japan',website:'https://shinmonzen.example',cid:'200503',phone:'+81 75 000 03',rating:4.9,reviewsCount:290})
  ],
  search:{
   answer:'Kyoto independent ryokans and boutique hotels see record international demand during spring and autumn, where multilingual pre-booking guidance unlocks higher direct share.',
   results:[
    {title:'Kyoto International Visitor Forecast 2026',url:'https://kyoto-tourism-stats.example/forecast-2026',snippet:'Inbound luxury and boutique stays in Kyoto hit record occupancy in April and November.'},
    {title:'Japan Direct Booking Share Analysis',url:'https://japan-hospitality.example/direct-share',snippet:'Independent ryokans lose margin to foreign OTAs when English/French enquiries go unanswered.'},
    {title:'APAC Boutique Hotel Guest Experience Survey',url:'https://apac-travel.example/guest-survey',snippet:'24/7 multilingual pre-stay Q&A lifts direct conversion for cultural stays by up to 19%.'}
   ]
  }
 },

 'DA-01':{
  places:[
   makePlace({id:'da01_1',name:'Altius Boutique Hotel',city:'Nicosia',country:'Cyprus',address:'18 Acheou, Nicosia 1101, Cyprus',website:'https://altius-hotel.example',cid:'300101',phone:'+357 22 00 01',rating:4.5,reviewsCount:310}),
   makePlace({id:'da01_2',name:'City Boutique Hotel',city:'Nicosia',country:'Cyprus',address:'Ledras 44, Nicosia, Cyprus',website:'https://city-boutique.example',cid:'300102',phone:'+357 22 00 02',rating:4.3,reviewsCount:120}),
   makePlace({id:'da01_3',name:'Centrum Boutique Hotel',city:'Nicosia',country:'Cyprus',address:'Pasikratous 15, Nicosia, Cyprus',website:'https://centrum-hotel.example',cid:'300103',phone:'+357 22 00 03',rating:4.4,reviewsCount:190})
  ]
 },

 'DA-02':{
  places:[
   makePlace({id:'da02_1',name:'Amara Hotel Limassol',city:'Limassol',country:'Cyprus',address:'95 Amathus Avenue, Limassol, Cyprus',website:'https://amara-limassol.example',cid:'300201',phone:'+357 25 00 01',rating:4.7,reviewsCount:1420}),
   makePlace({id:'da02_2',name:'Four Seasons Hotel Limassol',city:'Limassol',country:'Cyprus',address:'67 Amathountos Ave, Limassol, Cyprus',website:'https://fourseasons-limassol.example',cid:'300202',phone:'+357 25 00 02',rating:4.8,reviewsCount:2850}),
   makePlace({id:'da02_3',name:'Parklane Luxury Collection Limassol',city:'Limassol',country:'Cyprus',address:'11 Giannou Kranidioti, Limassol, Cyprus',website:'https://parklane-limassol.example',cid:'300203',phone:'+357 25 00 03',rating:4.6,reviewsCount:2150})
  ]
 },

 'DA-03':{
  places:[
   makePlace({id:'da03_1',name:'Hôtel Le Negresco',city:'Nice',country:'France',address:'37 Promenade des Anglais, Nice, France',website:'https://negresco-nice.example',cid:'300301',phone:'+33 4 93 16 64 00',rating:4.6,reviewsCount:4200}),
   makePlace({id:'da03_2',name:'Hotel Aston La Scala',city:'Nice',country:'France',address:'12 Avenue Félix Faure, Nice, France',website:'https://aston-nice.example',cid:'300302',phone:'+33 4 92 17 53 00',rating:4.4,reviewsCount:1850}),
   makePlace({id:'da03_3',name:'Hotel West End Promenade',city:'Nice',country:'France',address:'31 Promenade des Anglais, Nice, France',website:'https://westend-nice.example',cid:'300303',phone:'+33 4 92 14 44 00',rating:4.5,reviewsCount:1640})
  ]
 },

 'AG-01':{
  places:[makePlace({
   id:'place_ag01_cod',
   name:'City of Dreams Mediterranean Resort & Casino',
   city:'Limassol',
   country:'Cyprus',
   address:'Nikou Kavvadia, 3150 Limassol, Cyprus',
   website:'https://cityofdreamsmed.example',
   cid:'400101',
   phone:'+357 25 088 888',
   rating:4.6,
   reviewsCount:3420,
   priceLevel:'PRICE_LEVEL_VERY_EXPENSIVE',
   primaryType:'resort_hotel',
   types:['resort_hotel','hotel','casino'],
   reviews:[
    {rating:4,text:{text:'Impressive resort pools and dining, though reservation phone lines had long hold times on weekends.'},relativePublishTimeDescription:'2 weeks ago'}
   ]
  })],
  search:{
   answer:'City of Dreams Mediterranean is Europe s premier integrated resort and casino destination in Limassol with high weekend event occupancy and international arrivals.',
   results:[
    {title:'Limassol Integrated Resort Demand 2026',url:'https://cyprus-resorts.example/limassol-cod',snippet:'High-volume casino and MICE demand drives year-round international enquiries in Limassol.'},
    {title:'Mediterranean Resort Guest Contact Study',url:'https://med-resorts.example/voice-reception',snippet:'Peak check-in voice volume creates queue bottlenecks for multilingual resort reservations.'}
   ]
  }
 },

 'AG-02':{
  places:[makePlace({
   id:'place_ag02_lujo',
   name:'Lujo Hotel Bodrum',
   city:'Bodrum',
   country:'Turkey',
   address:'Meşelik Mah. Çomça Mevkii, Bodrum, Turkey',
   website:'https://lujobodrum.example',
   cid:'400201',
   phone:'+90 252 311 55 55',
   rating:4.8,
   reviewsCount:4180,
   priceLevel:'PRICE_LEVEL_VERY_EXPENSIVE',
   primaryType:'resort_hotel',
   types:['resort_hotel','hotel','lodging'],
   reviews:[
    {rating:5,text:{text:'Exceptional luxury beach resort in Bodrum with dedicated concierge teams.'},relativePublishTimeDescription:'1 week ago'}
   ]
  })],
  search:{
   answer:'Lujo Hotel Bodrum features 420 luxury rooms and suites along the Guvercinlik bay coastline with premium summer ADR and international clientele.',
   results:[
    {title:'Bodrum Ultra-Luxury Resort Profile — Lujo',url:'https://aegean-luxury.example/lujo-bodrum',snippet:'Lujo Hotel Bodrum features 420 luxury rooms and suites with private beach bays and gourmet restaurants.'},
    {title:'Turkey Coastal Resort Direct Booking Trends',url:'https://turkey-resorts.example/bodrum-direct',snippet:'Large Aegean luxury resorts increasingly leverage instant multilingual voice and WhatsApp teams.'}
   ]
  }
 },

 'AG-03':{
  places:[makePlace({
   id:'place_ag03_sultana',
   name:'La Sultana Marrakech',
   city:'Marrakech',
   country:'Morocco',
   address:'403 Rue de la Kasbah, Marrakech, Morocco',
   website:'https://lasultanamarrakech.example',
   cid:'400301',
   phone:'+212 524 38 80 08',
   rating:4.8,
   reviewsCount:910,
   priceLevel:'PRICE_LEVEL_VERY_EXPENSIVE',
   reviews:[
    {rating:5,text:{text:'Iconic Kasbah luxury riad with rooftop terrace and spa.'},relativePublishTimeDescription:'2 weeks ago'}
   ]
  })],
  html:buildRichHotelHtml({
   lang:'fr',
   hreflangs:['fr','en'],
   title:'La Sultana Marrakech — 28 chambres et suites',
   heading:'La Sultana Marrakech',
   roomsText:'28 rooms and suites across five historic Kasbah riads',
   rateEur:460,
   bookingSnippet:'<a href="https://app.mews.com/distributor/lasultana">Réserver en direct</a>',
   waSnippet:'<a href="https://wa.me/212661998877">WhatsApp Direct</a>'
  }),
  search:{
   answer:'La Sultana Marrakech is a 48-room Kasbah luxury hotel prized by French and UK travelers seeking rooftop views and private transfers.',
   results:[
    {title:'Marrakech Luxury Riad Guide — La Sultana',url:'https://www.luxury-morocco.example/la-sultana/?utm_source=tavily&gclid=xyz999',snippet:'Often described as a 48-room palace hideaway in Marrakech with strong spring ADR.'},
    {title:'Marrakech Luxury Riad Guide — La Sultana',url:'https://luxury-morocco.example/la-sultana/',snippet:'Duplicate canonical URL with tracking parameters removed.'},
    {title:'marrakech luxury riad guide la sultana',url:'https://syndicated-travel.example/sultana-repost',snippet:'Syndicated mirror with identical normalized title.'},
    {title:'Morocco High-ADR Direct Strategy 2026',url:'https://morocco-luxury.example/direct-2026',snippet:'High-ADR Kasbah hotels prioritize direct bookings to protect €80+/night in OTA commissions.'}
   ]
  }
 },

 'CF-01':{
  places:[
   makePlace({id:'cf01_1',name:'Boti Boutique Hotel',city:'Bodrum',country:'Turkey',address:'Bodrum, Turkey',website:'https://botiotel.example',cid:'500101',phone:'+90 252 100 01',rating:4.7,reviewsCount:195}),
   makePlace({id:'cf01_2',name:'Macakizi Bodrum',city:'Bodrum',country:'Turkey',address:'Turkbuku, Bodrum, Turkey',website:'https://macakizi.example',cid:'500102',phone:'+90 252 100 02',rating:4.6,reviewsCount:720}),
   makePlace({id:'cf01_3',name:'Caresse Bodrum',city:'Bodrum',country:'Turkey',address:'Asarlik, Bodrum, Turkey',website:'https://caresse.example',cid:'500103',phone:'+90 252 100 03',rating:4.7,reviewsCount:890})
  ],
  serper:{
   answer:'Bodrum luxury boutique ADR rose 14% YoY in peak summer with direct bookings capturing higher repeat net RevPAR.',
   organic:[
    {title:'Bodrum Luxury ADR Benchmark 2026',link:'https://aegean-adr.example/bodrum-2026',snippet:'Luxury boutique properties in Bodrum averaged €340+ ADR in July and August.'},
    {title:'Turkey Direct vs OTA Share Report',link:'https://tr-hospitality.example/direct-share',snippet:'Independent coastal hotels shift 18% more bookings direct with multilingual instant follow-ups.'},
    {title:'Aegean Shoulder Season Expansion',link:'https://med-travel.example/bodrum-shoulder',snippet:'May and October boutique occupancy climbed 7 points YoY.'}
   ]
  }
 },

 'CF-02':{
  places:[makePlace({
   id:'place_cf02_saintpaul',
   name:'Hôtel Le Saint-Paul',
   city:'Nice',
   country:'France',
   address:'29 Boulevard Franck Pilatte, 06300 Nice, France',
   website:'https://lesaintpaul-nice.example',
   cid:'500201',
   phone:'+33 4 93 89 39 57',
   rating:4.6,
   reviewsCount:530,
   priceLevel:'PRICE_LEVEL_MODERATE',
   reviews:[
    {rating:5,text:{text:'Peaceful seafront location near Nice port with friendly reception.'},relativePublishTimeDescription:'2 weeks ago'}
   ]
  })],
  html:buildRichHotelHtml({
   lang:'fr',
   hreflangs:['fr','en'],
   title:'Hôtel Le Saint-Paul Nice — 32 chambres',
   heading:'Hôtel Le Saint-Paul',
   roomsText:'32 rooms overlooking the Baie des Anges in Nice',
   rateEur:195,
   bookingSnippet:'<a href="https://reservations.lesaintpaul-nice.example/book">Réserver en direct</a>',
   waSnippet:'<a href="https://wa.me/33493893957">WhatsApp Réception</a>'
  }),
  search:{
   answer:'Nice seafront boutique hotels near the Port district benefit from strong leisure and conference occupancy across spring through autumn.',
   results:[
    {title:'Nice Port District Hotel Demand 2026',url:'https://nice-port-intel.example/demand-2026',snippet:'Seafront boutique properties east of Nice port sustain high direct repeat rates.'},
    {title:'French Riviera OTA Commission Impact',url:'https://riviera-revpar.example/commissions',snippet:'Direct voice and WhatsApp response automation lifts boutique net margin by 12-16%.'}
   ]
  }
 },

 'CF-03':{
  places:[makePlace({
   id:'place_cf03_hoshinoya',
   name:'Hoshinoya Kyoto',
   city:'Kyoto',
   country:'Japan',
   address:'11-2 Arashiyama Genrokuzancho, Nishikyo Ward, Kyoto, Japan',
   website:'https://hoshinoya-kyoto.example',
   cid:'500301',
   phone:'+81 50 3134 8091',
   rating:4.8,
   reviewsCount:890,
   priceLevel:'PRICE_LEVEL_VERY_EXPENSIVE',
   primaryType:'resort_hotel',
   types:['resort_hotel','hotel','lodging'],
   reviews:[
    {rating:5,text:{text:'Unforgettable riverside boat arrival in Arashiyama with serene pavilions.'},relativePublishTimeDescription:'1 week ago'}
   ]
  })],
  geminiGrounding:{
   text:'- Hoshinoya Kyoto features 25 guest rooms in waterfront pavilions along the Oi River in Arashiyama.\n- Kyoto luxury ryokan demand peaks sharply in April cherry blossom and November foliage seasons.\n- International luxury guests expect seamless English and French pre-arrival concierge coordination.',
   queries:['Hoshinoya Kyoto rooms demand direct booking 2026'],
   chunks:[
    {uri:'https://kyoto-luxury.example/hoshinoya-profile',title:'Arashiyama Luxury Ryokan Profile — Hoshinoya Kyoto'},
    {uri:'https://japan-luxury-demand.example/kyoto-2026',title:'Kyoto Luxury Hospitality Demand 2026'}
   ]
  }
 }
};

function buildGroundedSynthReport(evidencePayload,providerName){
 const isTravel=evidencePayload.mode==='travel_research';
 const primary=evidencePayload.googlePlaces?.primary||null;
 const benchmarks=evidencePayload.googlePlaces?.marketBenchmarks||null;
 const audit=evidencePayload.websiteAudit||null;
 const canonicalRooms=evidencePayload.roomCount?.count??null;
 const verifiedSources=Array.isArray(evidencePayload.verifiedSources)?evidencePayload.verifiedSources:[];
 const webAnswer=evidencePayload.liveWebSearch?.answer||'';
 const webSnippets=Array.isArray(evidencePayload.liveWebSearch?.snippets)?evidencePayload.liveWebSearch.snippets:[];

 if(isTravel){
  const avgStr=benchmarks?.avgRating!=null?`${benchmarks.avgRating}★ avg across ${benchmarks.sampleSize} comparables (median ${benchmarks.medianReviewCount} reviews)`:'active independent market supply';
  return {
   title:`Market Hospitality Intelligence — ${evidencePayload.query.slice(0,72)}`,
   mode:'travel_research',
   executiveSummary:`Destination-level hospitality intelligence for "${evidencePayload.query}" combines live web research (${evidencePayload.liveWebSearch?.provider||'web'}) and aggregate Google Places benchmarks (${avgStr}). Independent hotels in this market can protect margin by converting high-intent multilingual pre-stay enquiries directly.`,
   keyFindings:[
    webAnswer||`Live market signals highlight strong seasonal demand and elevated independent boutique ADR.`,
    `Aggregate Google Places market benchmark shows ${avgStr}.`,
    ...(webSnippets[0]?.snippet?[webSnippets[0].snippet]:[])
   ].slice(0,4),
   guestPainPoints:[
    'International travelers frequently encounter delayed phone or WhatsApp answers during peak check-in hours.',
    'Language friction before booking drives price-sensitive guests back to high-commission OTAs.'
   ],
   travelDemandSignals:[
    ...(webSnippets.slice(0,2).map(s=>s.snippet).filter(Boolean)),
    'Shoulder-season direct conversion campaigns deliver the highest net RevPAR uplift for independent hotels.'
   ].slice(0,4),
   hoskaryRecommendations:[
    'Deploy Hoskary 6-language Guest Desk AI Receptionist (EN, FR, AR, TR, ES, IT) to capture direct enquiries 24/7.',
    'Pair instant WhatsApp rate-protected direct offers with disciplined seasonal floor pricing.'
   ],
   sources:verifiedSources.slice(0,8),
   confidenceScore:92
  };
 }

 const subject=primary?.name||evidencePayload.query;
 const isUnverified=audit?.bookingEngineStatus==='unverified';
 const requiresRoomCount=audit?.otaLeakStatus==='requires_room_count';

 const keyFindings=[];
 if(primary){
  keyFindings.push(`${primary.name}${primary.city?` (${primary.city}${primary.country?', '+primary.country:''})`:''} holds a ${primary.rating}★ Google rating across ${primary.userRatingCount} reviews.`);
 }
 if(isUnverified){
  keyFindings.push(`Official website is protected or client-rendered (${audit.uninspectableReason}); direct booking engine status is Unverified (protected/JS site).`);
 }else if(audit?.bookingEngineStatus==='detected'){
  keyFindings.push(`Official website verifies direct booking signals (${(audit.bookingSignals||[]).join(', ')}) across ${audit.languageCount} detected language(s).`);
 }else if(audit?.bookingEngineStatus==='not_detected'){
  keyFindings.push(`Official website relies on OTA referral links with no standalone direct booking engine detected and ${audit.languageCount} detected language(s).`);
 }
 if(requiresRoomCount){
  keyFindings.push('Estimated annual OTA leak: Estimate requires room count for this high-volume resort property.');
 }else if(canonicalRooms&&audit?.annualOtaLeakEur){
  keyFindings.push(`Based on ${canonicalRooms} rooms and an estimated €${audit.nightlyRateEst} ADR, annual OTA commission exposure is estimated at ~€${audit.annualOtaLeakEur.toLocaleString('en-US')}/year.`);
 }
 if(webSnippets[0]?.snippet){
  keyFindings.push(webSnippets[0].snippet);
 }

 const guestPainPoints=[];
 if(primary?.reviews?.some(r=>r.rating<=4)){
  const low=primary.reviews.find(r=>r.rating<=4);
  guestPainPoints.push(`Recent ${low.rating}★ guest feedback notes: "${low.text}".`);
 }
 if(!isUnverified&&audit?.instantContactDetected===false){
  guestPainPoints.push('Missing WhatsApp or live instant messaging slows down pre-booking responses.');
 }
 if(!isUnverified&&audit?.singleLanguageSite){
  guestPainPoints.push('Single-language website creates conversion friction for international travelers.');
 }
 if(!guestPainPoints.length){
  guestPainPoints.push('Peak-hour reception phone congestion risks losing high-intent direct reservations to OTAs.');
 }

 const travelDemandSignals=[
  ...(webSnippets.slice(0,2).map(s=>s.snippet).filter(Boolean)),
  `Direct voice and WhatsApp pre-stay enquiries remain a primary lever to offset 15–18% OTA commissions (${providerName} synthesis).`
 ].slice(0,4);

 const executiveSummary=requiresRoomCount
  ?`${subject} is a high-volume resort property with a ${primary?.rating??4.6}★ reputation. Its website is protected/JS-rendered (booking engine unverified), and OTA commission sizing states Estimate requires room count while 24/7 multilingual AI reception can capture direct demand immediately.`
  :`${subject}${canonicalRooms?` (${canonicalRooms} rooms)`:''} holds a strong ${primary?.rating??4.6}★ Google reputation${audit?.annualOtaLeakEur?` with an estimated €${audit.annualOtaLeakEur.toLocaleString('en-US')}/year OTA commission exposure`:''}. ${isUnverified?'Because the official site is protected/JS-rendered, booking engine verification requires manual review, while ':''}Deploying 24/7 6-language AI reception lifts direct conversion.`;

 // Include verified sources (plus deliberately test passing raw duplicate url/title from web search on HA-01/AG-03 so normalizeIntelReport dedupes them!)
 return {
  title:`${subject} — Direct Revenue & Guest Reception Audit`,
  mode:'hotel_audit',
  executiveSummary,
  keyFindings:keyFindings.slice(0,5),
  guestPainPoints:guestPainPoints.slice(0,4),
  travelDemandSignals,
  hoskaryRecommendations:[
   'Activate Hoskary Guest Desk 6-language AI Receptionist to answer inbound calls and capture direct enquiries 24/7.',
   'Send floor-protected direct booking offers via WhatsApp or SMS to convert callers before they default to OTAs.',
   'Monitor next-30-day occupancy and rate floors in Hoskary Rates & Today.'
  ],
  sources:verifiedSources.slice(0,8),
  confidenceScore:isUnverified?82:93
 };
}

export function createOfflineMockFetcher(evalCase){
 const fixture=evalCase?.offlineFixture||OFFLINE_FIXTURES[evalCase?.id]||{};
 const fault=evalCase?.faultInjection||{};
 const defaultDelays={places:6,tavily:8,serper:10,geminiGrounding:12,website:7,geminiSynth:11,groqSynth:14};

 const maybeFault=async(faultSpec,defaultDelayMs)=>{
  const ms=Number.isFinite(Number(faultSpec?.delayMs))?Number(faultSpec.delayMs):defaultDelayMs;
  await delay(ms);
  if(faultSpec?.timeout){
   const err=new Error('Aborted');
   err.name='AbortError';
   throw err;
  }
  if(faultSpec?.status&&Number(faultSpec.status)>=400){
   return Response.json(
    {error:{code:Number(faultSpec.status),message:faultSpec.error||`Injected HTTP ${faultSpec.status}`}},
    {status:Number(faultSpec.status)}
   );
  }
  return null;
 };

 return async(url,options={})=>{
  const u=String(url);

  // 1. Google Places SearchText
  if(u==='https://places.googleapis.com/v1/places:searchText'){
   const injected=await maybeFault(fault.places,defaultDelays.places);
   if(injected)return injected;
   const places=Array.isArray(fixture.places)?fixture.places:[];
   return Response.json({places});
  }

  // 2. Tavily Search API
  if(u==='https://api.tavily.com/search'){
   if(evalCase?.expectations?.expectDisambiguation){
    throw new Error(`Disambiguation case ${evalCase.id} must NOT call Tavily search.`);
   }
   const injected=await maybeFault(fault.tavily,defaultDelays.tavily);
   if(injected)return injected;
   const search=fixture.search||{
    answer:`Current hospitality trends for ${evalCase?.query||'target market'} indicate strong direct booking upside.`,
    results:[
     {title:'Regional Hospitality Outlook 2026',url:'https://hospitality-outlook.example/2026',snippet:'Direct enquiry conversion lifts independent hotel net ADR by 12-16%.'},
     {title:'OTA Commission Impact Study',url:'https://ota-study.example/commissions',snippet:'15-18% OTA commissions erode boutique property GOPPAR.'}
    ]
   };
   return Response.json({
    answer:search.answer||'',
    results:(search.results||[]).map(r=>({title:r.title,url:r.url,content:r.snippet||r.content||''}))
   });
  }

  // 3. Serper Google Search API
  if(u==='https://google.serper.dev/search'){
   if(evalCase?.expectations?.expectDisambiguation){
    throw new Error(`Disambiguation case ${evalCase.id} must NOT call Serper search.`);
   }
   const injected=await maybeFault(fault.serper,defaultDelays.serper);
   if(injected)return injected;
   const serper=fixture.serper||{
    answer:fixture.search?.answer||`Serper market overview for ${evalCase?.query||'hospitality'}.`,
    organic:(fixture.search?.results||[]).map(r=>({title:r.title,link:r.url,snippet:r.snippet||''}))
   };
   return Response.json({
    answerBox:{snippet:serper.answer||''},
    organic:serper.organic||[]
   });
  }

  // 4. Gemini API (Tool 2 Grounding vs Tool 4 JSON Synthesis)
  if(u.startsWith('https://generativelanguage.googleapis.com/v1beta/models/')){
   if(evalCase?.expectations?.expectDisambiguation){
    throw new Error(`Disambiguation case ${evalCase.id} must NOT call Gemini API.`);
   }
   const body=JSON.parse(options.body||'{}');
   const isGrounding=Array.isArray(body.tools)&&Boolean(body.tools[0]?.google_search);

   if(isGrounding){
    const injected=await maybeFault(fault.geminiGrounding,defaultDelays.geminiGrounding);
    if(injected)return injected;
    const g=fixture.geminiGrounding||{
     text:`- Grounded research for ${evalCase?.query||'hospitality'} confirms strong seasonal direct demand.`,
     queries:[evalCase?.query||'hospitality trends'],
     chunks:[{uri:'https://gemini-grounded.example/hospitality-2026',title:'Grounded Hospitality Report 2026'}]
    };
    return Response.json({
     candidates:[{
      content:{parts:[{text:g.text}]},
      groundingMetadata:{
       webSearchQueries:g.queries||[],
       groundingChunks:(g.chunks||[]).map(c=>({web:{uri:c.uri,title:c.title}}))
      }
     }]
    });
   }

   // Tool 4: Structured JSON synthesizer
   const injected=await maybeFault(fault.geminiSynth,defaultDelays.geminiSynth);
   if(injected)return injected;
   const evidencePayload=JSON.parse(body?.contents?.[0]?.parts?.[0]?.text||'{}');
   const report=buildGroundedSynthReport(evidencePayload,'Gemini');
   return Response.json({
    candidates:[{content:{parts:[{text:JSON.stringify(report)}]}}]
   });
  }

  // 5. Groq Secondary Synthesizer
  if(u==='https://api.groq.com/openai/v1/chat/completions'){
   if(evalCase?.expectations?.expectDisambiguation){
    throw new Error(`Disambiguation case ${evalCase.id} must NOT call Groq API.`);
   }
   const injected=await maybeFault(fault.groqSynth,defaultDelays.groqSynth);
   if(injected)return injected;
   const body=JSON.parse(options.body||'{}');
   const evidencePayload=JSON.parse(body?.messages?.[1]?.content||'{}');
   const report=buildGroundedSynthReport(evidencePayload,`Groq ${body.model||DEFAULT_GROQ_MODEL}`);
   return Response.json({
    choices:[{message:{content:JSON.stringify(report)}}]
   });
  }

  // 6. Hotel Website Audit HTML fetch
  if(evalCase?.mode==='travel_research'){
   throw new Error(`travel_research case ${evalCase.id} must NEVER fetch single-hotel website URL: ${u}`);
  }
  if(evalCase?.expectations?.expectDisambiguation){
   throw new Error(`disambiguation case ${evalCase.id} must NEVER fetch mismatched hotel website URL: ${u}`);
  }

  const webFault=fault.website||null;
  const webDelay=Number.isFinite(Number(webFault?.delayMs))?Number(webFault.delayMs):defaultDelays.website;
  await delay(webDelay);
  if(fixture.redirectToHttps&&u.startsWith('http://')){
   return new Response(null,{status:301,headers:{Location:fixture.redirectToHttps}});
  }
  if(webFault?.timeout){
   const err=new Error('Aborted');
   err.name='AbortError';
   throw err;
  }
  if(webFault?.status&&Number(webFault.status)>=400){
   return new Response(
    '<!doctype html><html><head><title>Attention Required! | Cloudflare</title></head><body>Access denied (HTTP 403)</body></html>',
    {status:Number(webFault.status),headers:{'Content-Type':'text/html; charset=utf-8'}}
   );
  }
  if(webFault?.jsShell==='cloudflare'){
   return new Response(
    '<!doctype html><html><head><title>Just a moment...</title></head><body><div id="cf-browser-verification">Checking your browser before accessing this site...</div><script>window._cf_chl_opt={};</script></body></html>',
    {status:200,headers:{'Content-Type':'text/html; charset=utf-8'}}
   );
  }
  if(webFault?.jsShell==='spa'){
   return new Response(
    '<!doctype html><html><head><title>Luxury Resort</title></head><body><div id="__next"></div><script src="/_next/static/chunks/app.js"></script></body></html>',
    {status:200,headers:{'Content-Type':'text/html; charset=utf-8'}}
   );
  }

  const html=fixture.html||buildRichHotelHtml({
   lang:'en',
   title:`${evalCase?.query||'Independent Hotel'}`,
   heading:evalCase?.query||'Independent Hotel',
   roomsText:'24 rooms',
   rateEur:175,
   bookingSnippet:'<a href="/book-now">Book Direct</a>'
  });
  return new Response(html,{status:200,headers:{'Content-Type':'text/html; charset=utf-8'}});
 };
}

// ── Live Mode Execution Helper ───────────────────────────────────────────────

async function executeLiveCase(evalCase,{baseUrl=DEFAULT_LIVE_BASE_URL,direct=false,authToken='',fetcher=fetch,timeoutMs=DEFAULT_LIVE_TIMEOUT_MS}={}){
 if(direct){
  return await runHotelTravelIntelAgent({
   query:evalCase.query,
   mode:evalCase.mode,
   env:process.env,
   db:null,
   fetcher,
   bypassCache:true
  });
 }

 const endpoint=`${baseUrl.replace(/\/+$/,'')}/api/intel/query`;
 const headers={
  'Content-Type':'application/json',
  'Accept':'application/json'
 };
 const bearer=String(authToken||process.env.HOSKARY_EVAL_TOKEN||process.env.HOSKARY_EVAL_BEARER_TOKEN||process.env.INTEL_EVAL_AUTH_TOKEN||'').trim();
 if(bearer){
  headers.Authorization=`Bearer ${bearer}`;
 }
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),timeoutMs);
 try{
  const response=await fetcher(endpoint,{
   method:'POST',
   headers,
   body:JSON.stringify({query:evalCase.query,mode:evalCase.mode}),
   signal:controller.signal
  });
  let payload=null;
  try{payload=await response.json();}catch{payload=null;}
  if(!response.ok){
   const detail=payload?.error||`HTTP ${response.status}`;
   const err=new Error(`Live API returned HTTP ${response.status}: ${detail}`);
   err.status=response.status;
   err.code=payload?.code||'LIVE_HTTP_ERROR';
   throw err;
  }
  return payload;
 }finally{
  clearTimeout(timer);
 }
}

// ── Markdown Benchmark Report Generator ──────────────────────────────────────

function fmtPct(metricObj){
 if(!metricObj||metricObj.rate===null||metricObj.rate===undefined)return '—';
 return `**${metricObj.rate.toFixed(1)}%** (${metricObj.passed}/${metricObj.total})`;
}

function fmtLatency(latObj){
 if(!latObj||!latObj.count)return '—';
 return `${latObj.p50}ms / ${latObj.p95}ms / ${latObj.max}ms`;
}

function fmtToolLatency(toolObj){
 if(!toolObj||!toolObj.count)return {p50:'—',p95:'—',max:'—'};
 return {
  p50:`${toolObj.p50}ms`,
  p95:`${toolObj.p95}ms`,
  max:`${toolObj.max}ms`
 };
}

const CATEGORY_LABELS={
 hotel_audit:'Hotel Audits (`hotel_audit`)',
 travel_research:'Travel Research (`travel_research`)',
 disambiguation:'Disambiguation Guards (`disambiguation`)',
 audit_guards:'Audit Truthfulness Guards (`audit_guards`)',
 chaos_failover:'Chaos Failover (`chaos_failover`)'
};

const CATEGORY_ASSERTIONS={
 hotel_audit:'4-tool orchestration, direct booking engine detection, canonical room count, EN/FR/TR markets',
 travel_research:'Strict `hotel_website_audit` skip, aggregate Places benchmarks, `hotelContext: null` Market CTA',
 disambiguation:'Brand-name token overlap guard (`nameScore < 0.4`), early exit before search/audit/synthesis',
 audit_guards:'Cloudflare/SPA `unverified` guard, large-resort `Estimate requires room count`, 0 duplicate citations',
 chaos_failover:'Tavily 429 -> Serper 200, Gemini 503 -> Groq 200, Cloudflare 403 + 3-tier search -> Gemini Grounding'
};

export function renderBenchmarkMarkdown({offlineRun=null,liveRun=null,generatedAt=new Date().toISOString()}={}){
 const primary=offlineRun||liveRun;
 const offlineM=offlineRun?.metrics;
 const liveM=liveRun?.metrics;

 const liveCol=fn=>{
  if(!liveRun)return '_Not yet run (`npm run eval:intel:live`)_';
  return fn(liveRun,liveM);
 };

 const offlineCol=fn=>{
  if(!offlineRun)return '_Not yet run (`npm run eval:intel`)_';
  return fn(offlineRun,offlineM);
 };

 const lines=[
  '# Hoskary Hotel & Travel Intelligence Agent — Evaluation Benchmark Report',
  '',
  `> Generated: \`${generatedAt}\` · Dataset: \`evals/intel-eval-dataset.json\` (20 curated queries across EN / FR / TR · Bodrum, Marrakech, Limassol, Nice, Positano, Kyoto)`,
  '',
  '## Executive Scorecard',
  '',
  '| Metric | Offline 20-Case Suite (`$0` API cost) | Live Production Run | Gate |',
  '| :--- | :--- | :--- | :--- |',
  `| **Overall Case Pass Rate** | ${offlineCol(r=>`**${r.counts.overallPassRate.toFixed(1)}%** (${r.counts.passed}/${r.counts.executed})`)} | ${liveCol(r=>r.counts.executed?`**${r.counts.overallPassRate.toFixed(1)}%** (${r.counts.passed}/${r.counts.executed} executed, ${r.counts.skipped} skipped)`:'0 executed')} | 100% offline |`,
  `| **1. Tool Selection Accuracy** (\`toolSelectionAccuracy\`) | ${offlineCol((_,m)=>fmtPct(m.toolSelectionAccuracy))} | ${liveCol((_,m)=>m.toolSelectionAccuracy.failoverRecovered?`${fmtPct(m.toolSelectionAccuracy)} · ${m.toolSelectionAccuracy.failoverRecovered} failover_recovered`:fmtPct(m.toolSelectionAccuracy))} | >= 95% |`,
  `| **2. Strict JSON Schema Pass Rate** (\`schemaPassRate\`) | ${offlineCol((_,m)=>fmtPct(m.schemaPassRate))} | ${liveCol((_,m)=>fmtPct(m.schemaPassRate))} | 100% |`,
  `| **3. Citation Integrity Rate** (\`citationIntegrityRate\`) | ${offlineCol((_,m)=>m.citationIntegrityRate.httpsUpgradeRate!==null&&m.citationIntegrityRate.httpsUpgradeRate!==undefined?`${fmtPct(m.citationIntegrityRate)} · ${m.citationIntegrityRate.httpsUpgradeRate.toFixed(1)}% HTTPS`:fmtPct(m.citationIntegrityRate))} | ${liveCol((_,m)=>m.citationIntegrityRate.httpsUpgradeRate!==null&&m.citationIntegrityRate.httpsUpgradeRate!==undefined?`${fmtPct(m.citationIntegrityRate)} · ${m.citationIntegrityRate.httpsUpgradeRate.toFixed(1)}% HTTPS`:fmtPct(m.citationIntegrityRate))} | 100% (0 dupes) |`,
  `| **4. Consistency & Audit Guard Rate** (\`consistencyAndGuardRate\`) | ${offlineCol((_,m)=>fmtPct(m.consistencyAndGuardRate))} | ${liveCol((_,m)=>fmtPct(m.consistencyAndGuardRate))} | 100% |`,
  `| **5. Chaos Failover Resilience** (\`failoverResilienceRate\`) | ${offlineCol((_,m)=>fmtPct(m.failoverResilienceRate))} | ${liveCol((_,m)=>m.failoverResilienceRate.offlineVerified?'_Offline-verified (3/3 chaos cases)_':fmtPct(m.failoverResilienceRate))} | 100% |`,
  `| **6. End-to-End Latency (\`p50 / p95 / max\`)** | ${offlineCol((_,m)=>fmtLatency(m.latency.endToEnd))} | ${liveCol((_,m)=>fmtLatency(m.latency.endToEnd))} | < 2000ms total offline |`,
  `| **Secret Redaction & Zero Key Leakage** | ${offlineCol((_,m)=>fmtPct(m.secretLeakageFree))} | ${liveCol((_,m)=>fmtPct(m.secretLeakageFree))} | 100% |`,
  `| **Total Suite Wall Time** | ${offlineCol(r=>`${r.totalWallTimeMs}ms`)} | ${liveCol(r=>`${r.totalWallTimeMs}ms (${r.target||'live'})`)} | Reproducible |`,
  '',
  '## System Architecture & Multi-Provider Failover Pipeline',
  '',
  '```mermaid',
  'flowchart TD',
  '    Client["Client / Eval Harness (POST /api/intel/query)"] --> Worker["Cloudflare Worker (CSRF + Daily Rate Limit)"]',
  '    Worker --> Cache{"D1 24h Cache (intel_reports)"}',
  '    Cache -- "HIT (<24h)" --> CachedResp["Instant Cached Brief + Trace"]',
  '    Cache -- "MISS" --> Orch["4-Tool Agent Orchestrator (Planner)"]',
  '',
  '    Orch --> T1["Tool 1: google_places_lookup (Name-Match Guard)"]',
  '    T1 -- "Weak Brand Match" --> Disambig["Early Return: needsDisambiguation"]',
  '',
  '    Orch --> T2["Tool 2: live_web_search"]',
  '    T2 --> S1["1. Tavily Search API"]',
  '    S1 -- "429 / Error / Timeout" --> S2["2. Serper Google Search"]',
  '    S2 -- "Error / Timeout" --> S3["3. Gemini Google Search Grounding"]',
  '',
  '    Orch --> T3["Tool 3: hotel_website_audit (Cloudflare/JS + Resort Guards)"]',
  '    Orch -. "travel_research mode" .-> SkipT3["Skipped (Market Separation + Market CTA)"]',
  '',
  '    T1 --> T4["Tool 4: structured_brief_synthesizer (Canonical Rooms + Dedupe)"]',
  '    S1 --> T4',
  '    S2 --> T4',
  '    S3 --> T4',
  '    T3 --> T4',
  '',
  '    T4 --> L1["1. Gemini Chain (3.5-flash-lite -> 3.8-flash -> 4-hydrogen)"]',
  '    L1 -- "503 / 429 / 404 / Error" --> L2["2. Groq Chain (openai/gpt-oss-20b -> llama-3.3-70b-versatile)"]',
  '    L2 -- "429 / 503 / Error" --> L3["3. Deterministic Grounded Fallback"]',
  '',
  '    L1 --> D1Write["Persist D1 24h Cache (Shareable /intel/:slug)"]',
  '    L2 --> D1Write',
  '    L3 --> D1Write',
  '    D1Write --> FinalResp["Strict JSON Brief + Agent Trace + hotelContext"]',
  '```',
  '',
  `## Per-Category Pass/Fail Breakdown (${primary?.mode==='live'?'Live Run':'Offline 20-Case Suite'})`,
  '',
  '| Category | Total | Passed | Failed | Skipped | Pass Rate | Key Assertions Verified |',
  '| :--- | :---: | :---: | :---: | :---: | :---: | :--- |'
 ];

 const categories=['hotel_audit','travel_research','disambiguation','audit_guards','chaos_failover'];
 for(const cat of categories){
  const stat=primary?.byCategory?.[cat]||{total:0,passed:0,failed:0,skipped:0,passRate:null};
  const rateText=stat.offlineVerifiedOnly
   ?'_Offline-verified_'
   :stat.passRate!==null?`**${stat.passRate.toFixed(1)}%**`:'—';
  lines.push(`| ${CATEGORY_LABELS[cat]} | ${stat.total} | ${stat.passed} | ${stat.failed} | ${stat.skipped} | ${rateText} | ${CATEGORY_ASSERTIONS[cat]} |`);
 }
 if(primary){
  const totalRate=primary.counts.overallPassRate!==null?`**${primary.counts.overallPassRate.toFixed(1)}%**`:'—';
  lines.push(`| **Total** | **${primary.counts.totalDatasetCases}** | **${primary.counts.passed}** | **${primary.counts.failed}** | **${primary.counts.skipped}** | ${totalRate} | Full 20-query hospitality & resilience benchmark |`);
 }

 lines.push(
  '',
  `## Tool Latency Breakdown (${primary?.mode==='live'?'Live Run':'Offline Suite'})`,
  '',
  '| Tool / Stage | Executed Calls | Skipped | p50 (ms) | p95 (ms) | max (ms) |',
  '| :--- | :---: | :---: | :---: | :---: | :---: |'
 );

 for(const tool of CORE_TOOLS){
  const stats=primary?.metrics?.latency?.perTool?.[tool];
  const fmt=fmtToolLatency(stats);
  lines.push(`| \`${tool}\` | ${stats?.invocations??0} | ${stats?.skippedCount??0} | ${fmt.p50} | ${fmt.p95} | ${fmt.max} |`);
 }
 const e2e=primary?.metrics?.latency?.endToEnd;
 const e2eFmt=fmtToolLatency(e2e);
 lines.push(`| **End-to-End Request** | **${e2e?.count??0}** | **0** | **${e2eFmt.p50}** | **${e2eFmt.p95}** | **${e2eFmt.max}** |`);

 if(offlineRun&&liveRun){
  lines.push(
   '',
   '### Live Production Run Latency Breakdown',
   '',
   '| Tool / Stage | Executed Calls | Skipped | p50 (ms) | p95 (ms) | max (ms) |',
   '| :--- | :---: | :---: | :---: | :---: | :---: |'
  );
  for(const tool of CORE_TOOLS){
   const stats=liveRun.metrics?.latency?.perTool?.[tool];
   const fmt=fmtToolLatency(stats);
   lines.push(`| \`${tool}\` | ${stats?.invocations??0} | ${stats?.skippedCount??0} | ${fmt.p50} | ${fmt.p95} | ${fmt.max} |`);
  }
  const liveE2e=liveRun.metrics?.latency?.endToEnd;
  const liveE2eFmt=fmtToolLatency(liveE2e);
  lines.push(`| **End-to-End Request (Live)** | **${liveE2e?.count??0}** | **0** | **${liveE2eFmt.p50}** | **${liveE2eFmt.p95}** | **${liveE2eFmt.max}** |`);
 }

 lines.push(
  '',
  `## Per-Case Results Matrix (${primary?.mode==='live'?'Live Run':'Offline Suite'})`,
  '',
  '| ID | Category | Market (Lang) | Mode | Tools | Schema | Citations | Guards | Failover | Latency | Result |',
  '| :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |'
 );

 const mark=(obj,naLabel='N/A')=>{
  if(!obj)return '—';
  if(obj.applicable===false)return naLabel;
  return obj.passed?'PASS':'FAIL';
 };

 for(const c of (primary?.cases||[])){
  if(c.status==='skipped'){
   const reason=c.offlineVerified?'SKIP (offline-verified)':'SKIP';
   lines.push(`| \`${c.id}\` | \`${c.category}\` | ${c.market} (${c.language}) | \`${c.mode}\` | — | — | — | — | — | — | ${reason} |`);
   continue;
  }
  const toolCell=c.failoverRecovered||c.recoveryStatus==='failover_recovered'
   ?'PASS (`failover_recovered`)'
   :mark(c.metrics?.toolSelection);
  lines.push(
   `| \`${c.id}\` | \`${c.category}\` | ${c.market} (${c.language}) | \`${c.mode}\` | ${toolCell} | ${mark(c.metrics?.schema)} | ${mark(c.metrics?.citations)} | ${mark(c.metrics?.consistency)} | ${mark(c.metrics?.failover)} | ${c.durationMs}ms | **${c.status.toUpperCase()}** |`
  );
 }

 lines.push(
  '',
  '## Reproducibility',
  '',
  '```bash',
  '# Run deterministic 20-query offline benchmark (< 2s, $0 API cost)',
  'npm run eval:intel',
  '',
  '# Run quota-safe live benchmark (5 interleaved cases within anonymous daily cap, 2000ms pacing)',
  'npm run eval:intel:live',
  '',
  '# Run authenticated 8-case live benchmark (requires HOSKARY_EVAL_TOKEN or --auth-token)',
  'HOSKARY_EVAL_TOKEN="<bearer>" npm run eval:intel:live:auth',
  '',
  '# Verify evaluation harness assertions, failure injection, and agent unit tests',
  'node tests/intel-eval.mjs && npm run test:intel',
  '```',
  ''
 );

 return lines.join('\n');
}

// ── Main Suite Orchestrator ──────────────────────────────────────────────────

async function readJsonIfExists(filePath){
 try{
  const raw=await fs.readFile(filePath,'utf8');
  return JSON.parse(raw);
 }catch{
  return null;
 }
}

export async function runEvalSuite({
 mode='offline',
 limit=null,
 baseUrl=DEFAULT_LIVE_BASE_URL,
 direct=false,
 pacingMs=null,
 authToken='',
 datasetPath=DEFAULT_DATASET_PATH,
 outputDir=DEFAULT_OUTPUT_DIR,
 writeArtifacts=true,
 fetcher=null,
 silent=false
}={}){
 const resolvedPacing=pacingMs!==null&&pacingMs!==undefined
  ?pacingMs
  :(mode==='live'?DEFAULT_LIVE_PACING_MS:0);
 const resolvedAuthToken=String(authToken||process.env.HOSKARY_EVAL_TOKEN||process.env.HOSKARY_EVAL_BEARER_TOKEN||process.env.INTEL_EVAL_AUTH_TOKEN||'').trim();
 const dataset=await loadEvalDataset(datasetPath);
 const cases=mode==='live'?selectLiveOrderedCases(dataset.cases):dataset.cases;

 const activeSecrets=[
  ...Object.values(OFFLINE_TEST_ENV),
  resolvedAuthToken,
  process.env.GOOGLE_PLACES_API_KEY||'',
  process.env.TAVILY_API_KEY||'',
  process.env.SERPER_API_KEY||'',
  process.env.GEMINI_API_KEY||'',
  process.env.GROQ_API_KEY||'',
  process.env.HOSKARY_EVAL_TOKEN||'',
  process.env.HOSKARY_EVAL_BEARER_TOKEN||'',
  process.env.INTEL_EVAL_AUTH_TOKEN||''
 ].filter(Boolean);

 const wallStart=performance.now();
 const caseResults=[];
 let liveExecutedCount=0;

 for(const evalCase of cases){
  // Live mode cleanly skips chaos_failover and notes them as offline-verified
  if(mode==='live'&&evalCase.category==='chaos_failover'){
   caseResults.push({
    id:evalCase.id,
    category:evalCase.category,
    market:evalCase.market||'',
    language:evalCase.language||'',
    mode:evalCase.mode,
    query:evalCase.query,
    status:'skipped',
    offlineVerified:true,
    skipReason:'Chaos fault injection is offline-verified; skipped cleanly in live mode.',
    durationMs:0,
    metrics:null,
    failures:[],
    trace:[]
   });
   continue;
  }

  // Respect optional --limit=N on executable cases
  if(limit!==null&&liveExecutedCount>=limit){
   caseResults.push({
    id:evalCase.id,
    category:evalCase.category,
    market:evalCase.market||'',
    language:evalCase.language||'',
    mode:evalCase.mode,
    query:evalCase.query,
    status:'skipped',
    offlineVerified:false,
    skipReason:`Skipped due to --limit=${limit}.`,
    durationMs:0,
    metrics:null,
    failures:[],
    trace:[]
   });
   continue;
  }

  if(mode==='live'&&liveExecutedCount>0&&resolvedPacing>0){
   await delay(resolvedPacing);
  }
  liveExecutedCount++;

  const caseStart=performance.now();
  try{
   let output;
   if(mode==='offline'){
    const mockFetcher=typeof fetcher==='function'?fetcher(evalCase):createOfflineMockFetcher(evalCase);
    output=await runHotelTravelIntelAgent({
     query:evalCase.query,
     mode:evalCase.mode,
     env:OFFLINE_TEST_ENV,
     db:null,
     fetcher:mockFetcher,
     bypassCache:true
    });
   }else{
    output=await executeLiveCase(evalCase,{
     baseUrl,
     direct,
     authToken:resolvedAuthToken,
     fetcher:typeof fetcher==='function'?fetcher:fetch
    });
   }
   const durationMs=performance.now()-caseStart;
   caseResults.push(evaluateCaseResult(evalCase,output,{
    runMode:mode,
    secretsToCheck:activeSecrets,
    durationMs
   }));
  }catch(error){
   const durationMs=performance.now()-caseStart;
   const safeError=redactSensitiveString(error?.message||String(error),activeSecrets);
   caseResults.push({
    id:evalCase.id,
    category:evalCase.category,
    market:evalCase.market||'',
    language:evalCase.language||'',
    mode:evalCase.mode,
    query:evalCase.query,
    status:'failed',
    durationMs:Math.max(0,Math.round(durationMs)),
    metrics:{
     toolSelection:{passed:false,failures:[safeError]},
     schema:{passed:false,failures:[safeError]},
     citations:{applicable:!evalCase?.expectations?.expectDisambiguation,passed:false,citationCount:0,duplicateCount:0,invalidUrlCount:0,failures:[safeError]},
     consistency:{passed:false,failures:[safeError],detectedRoomCounts:[]},
     failover:{applicable:evalCase.category==='chaos_failover',passed:false,failures:[safeError]},
     secretSafe:true
    },
    failures:[`[runtime] ${safeError}`],
    trace:[]
   });
  }
 }

 const totalWallTimeMs=Math.round(performance.now()-wallStart);
 const generatedAt=new Date().toISOString();
 const summary=aggregateMetrics(caseResults,{
  datasetVersion:dataset.datasetVersion||'1.0.0',
  agent:dataset.agent||'Hoskary Hotel & Travel Intelligence Agent',
  mode,
  target:mode==='offline'?'deterministic-mock-fetcher':(direct?'direct-local-env':`${baseUrl}/api/intel/query`),
  generatedAt,
  totalWallTimeMs,
  apiCostUsd:mode==='offline'?0:null
 });

 const sanitizedPayload=redactSensitiveData({
  ...summary,
  cases:caseResults
 },activeSecrets);

 const paths={
  jsonPath:path.join(outputDir,`latest-${mode}.json`),
  reportPath:path.join(outputDir,'BENCHMARK_REPORT.md')
 };

 if(writeArtifacts){
  await fs.mkdir(outputDir,{recursive:true});
  await fs.writeFile(paths.jsonPath,JSON.stringify(sanitizedPayload,null,2)+'\n','utf8');

  const otherMode=mode==='offline'?'live':'offline';
  const otherRun=await readJsonIfExists(path.join(outputDir,`latest-${otherMode}.json`));
  const offlineRun=mode==='offline'?sanitizedPayload:otherRun;
  const liveRun=mode==='live'?sanitizedPayload:otherRun;

  const markdown=redactSensitiveString(
   renderBenchmarkMarkdown({offlineRun,liveRun,generatedAt}),
   activeSecrets
  );
  await fs.writeFile(paths.reportPath,markdown,'utf8');
 }

 if(!silent){
  const m=sanitizedPayload.metrics;
  const c=sanitizedPayload.counts;
  console.log(`\nHoskary Intel Agent Eval [${mode.toUpperCase()}] — ${c.passed}/${c.executed} passed (${c.skipped} skipped) in ${totalWallTimeMs}ms`);
  console.log(`  1. toolSelectionAccuracy   : ${m.toolSelectionAccuracy.rate??'N/A'}% (${m.toolSelectionAccuracy.passed}/${m.toolSelectionAccuracy.total}${m.toolSelectionAccuracy.failoverRecovered?`, ${m.toolSelectionAccuracy.failoverRecovered} failover_recovered`:''})`);
  console.log(`  2. schemaPassRate          : ${m.schemaPassRate.rate??'N/A'}% (${m.schemaPassRate.passed}/${m.schemaPassRate.total})`);
  console.log(`  3. citationIntegrityRate   : ${m.citationIntegrityRate.rate??'N/A'}% (${m.citationIntegrityRate.passed}/${m.citationIntegrityRate.total}${m.citationIntegrityRate.httpsUpgradeRate!==null&&m.citationIntegrityRate.httpsUpgradeRate!==undefined?`, ${m.citationIntegrityRate.httpsUpgradeRate}% HTTPS`:''})`);
  console.log(`  4. consistencyAndGuardRate : ${m.consistencyAndGuardRate.rate??'N/A'}% (${m.consistencyAndGuardRate.passed}/${m.consistencyAndGuardRate.total})`);
  console.log(`  5. failoverResilienceRate  : ${m.failoverResilienceRate.offlineVerified?'offline-verified':`${m.failoverResilienceRate.rate??'N/A'}% (${m.failoverResilienceRate.passed}/${m.failoverResilienceRate.total})`}`);
  console.log(`  6. latency (e2e p50/p95/max): ${m.latency.endToEnd.p50??'N/A'}ms / ${m.latency.endToEnd.p95??'N/A'}ms / ${m.latency.endToEnd.max??'N/A'}ms`);
  if(writeArtifacts){
   console.log(`  JSON report : ${path.relative(REPO_ROOT,paths.jsonPath)}`);
   console.log(`  MD report   : ${path.relative(REPO_ROOT,paths.reportPath)}`);
  }
  const failedCases=sanitizedPayload.cases.filter(x=>x.status==='failed');
  if(failedCases.length){
   console.error('\nFailed cases:');
   for(const fc of failedCases){
    console.error(`  - ${fc.id} (${fc.category}): ${fc.failures.join(' | ')}`);
   }
  }
 }

 return {payload:sanitizedPayload,paths};
}

// ── CLI Entrypoint ───────────────────────────────────────────────────────────

function printUsage(){
 console.log(`Usage: node evals/intel-agent-eval.mjs [options]

Options:
  --mode=offline|live     Evaluation mode (default: offline)
  --limit=N               Max non-skipped cases to execute (useful with --mode=live)
  --base-url=<url>        Live API base URL (default: ${DEFAULT_LIVE_BASE_URL}) or "direct"
  --direct                In live mode, run runHotelTravelIntelAgent directly with local env keys
  --auth-token=<token>    Bearer token for authenticated live runs (or set HOSKARY_EVAL_TOKEN; never written to reports)
  --pacing-ms=<ms>        Delay between live requests in ms (default: ${DEFAULT_LIVE_PACING_MS})
  --dataset=<path>        Custom dataset JSON path
  --output-dir=<path>     Output directory for latest-<mode>.json and BENCHMARK_REPORT.md
  -h, --help              Show this help message
`);
}

const isMain=process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href;
if(isMain){
 try{
  const opts=parseCliArgs(process.argv.slice(2));
  if(opts.help){
   printUsage();
   process.exit(0);
  }
  const {payload}=await runEvalSuite(opts);
  if(payload.counts.failed>0){
   process.exitCode=1;
  }
 }catch(error){
  console.error('Eval runner error:',error?.message||error);
  process.exit(1);
 }
}
