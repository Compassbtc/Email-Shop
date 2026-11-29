import http from "node:http";
import dns from "node:dns/promises";
import ipaddr from "ipaddr.js";

const PORT = Number(process.env.PORT || 10000);
const SERVICE_TOKEN = process.env.EXTRACTOR_SERVICE_TOKEN || "";
const MAX_SITES = 10000;
const BATCH_SIZE = 5;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const EXCLUDED = new Set(["gmail.com","googlemail.com","outlook.com","outlook.co.uk","hotmail.com","hotmail.co.uk","live.com","live.co.uk","msn.com"]);
const CONTACT_PATH = /contact|about|team|staff|impressum|reach[-_ ]?us|support|directory|leadership|people/i;
const MAX_CONTACT_PAGES = 10;

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {"content-type":"application/json; charset=utf-8","content-length":Buffer.byteLength(body),"cache-control":"no-store"});
  res.end(body);
}
function decode(value) {
  return value.replace(/&amp;/gi,"&").replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'").replace(/&lt;/gi,"<").replace(/&gt;/gi,">");
}
function emailsIn(value) {
  const decoded=decode(value).replace(/&commat;|&#64;|&#x40;/gi,"@").replace(/&period;|&#46;|&#x2e;/gi,".");
  return [...new Set((decoded.match(EMAIL_RE)||[]).map(x=>x.toLowerCase()))].filter(email=>{
    const domain=email.split("@")[1]||"";
    return !EXCLUDED.has(domain) && !["example.com","example.org","example.net","company.com"].includes(domain) && !/\.(png|jpe?g|gif|webp|svg|ico|pdf|css|js)$/i.test(domain);
  });
}
function publicIp(address) {
  try { let ip=ipaddr.parse(address); if(ip.kind()==="ipv6" && ip.isIPv4MappedAddress()) ip=ip.toIPv4Address(); return ip.range()==="unicast"; } catch { return false; }
}
async function safeUrl(raw) {
  const url=new URL(raw);
  if(!["http:","https:"].includes(url.protocol) || url.username || url.password || (url.port && !["80","443"].includes(url.port))) throw new Error("Only public HTTP/HTTPS websites on standard ports are allowed.");
  const host=url.hostname.replace(/^\[|\]$/g,"").toLowerCase();
  if(!host || host==="localhost" || host.endsWith(".localhost") || host.endsWith(".local")) throw new Error("Private or local network addresses are not allowed.");
  let addresses=[];
  if(/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) addresses=[host];
  else {
    const answers=await Promise.allSettled([dns.resolve4(host),dns.resolve6(host)]);
    addresses=answers.flatMap(x=>x.status==="fulfilled"?x.value:[]);
  }
  if(!addresses.length || addresses.some(x=>!publicIp(x))) throw new Error("The hostname does not resolve exclusively to public IP addresses.");
  return url;
}
async function fetchPage(raw) {
  const url=await safeUrl(raw);
  const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(),12000);
  try {
    const response=await fetch(url,{signal:controller.signal,redirect:"manual",headers:{"user-agent":"Mozilla/5.0 (compatible; EMAIL-SHOP/1.0)","accept":"text/html,text/plain"}});
    if(response.status>=300 && response.status<400) throw new Error("Website redirects are blocked. Use its final URL.");
    if(!response.ok) throw new Error("Website returned "+response.status);
    const type=response.headers.get("content-type")||"";
    if(!type.includes("text/html")&&!type.includes("text/plain")) throw new Error("Not an HTML or text page");
    if(!response.body) throw new Error("Empty response");
    const reader=response.body.getReader(), chunks=[]; let total=0;
    while(true){const part=await reader.read();if(part.done)break;total+=part.value.byteLength;if(total>500000){await reader.cancel();throw new Error("Page exceeds the 500 KB processing limit");}chunks.push(part.value);}
    const bytes=new Uint8Array(total);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    return {url,html:new TextDecoder().decode(bytes)};
  } finally {clearTimeout(timer);}
}
function searchable(html){return html.replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi," ").replace(/<!--[\s\S]*?-->/g," ");}
function contactLinks(html,base){
  const links=new Set(), re=/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;let m;
  while((m=re.exec(html))&&links.size<MAX_CONTACT_PAGES){const href=decode(m[1]);const label=(m[2].replace(/<[^>]*>/g," ")+" "+href).replace(/\s+/g," ");if(!CONTACT_PATH.test(label))continue;try{const target=new URL(href,base);if(target.origin===base.origin&&["http:","https:"].includes(target.protocol)){target.hash="";links.add(target.toString());}}catch{}}
  return [...links];
}
async function searchFreeSerp(query,offset){
  const endpoint=new URL("https://freeserp.ai/api.php");endpoint.searchParams.set("index","sites");endpoint.searchParams.set("q",query);endpoint.searchParams.set("size","100");endpoint.searchParams.set("from",String(offset));
  const response=await fetch(endpoint,{headers:{"accept":"application/json","user-agent":"EMAIL-SHOP/1.0 (public contact discovery)"},signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw new Error("Search provider returned HTTP "+response.status);
  const data=await response.json();if(!Array.isArray(data?.results))throw new Error("Search provider returned an unexpected response");
  const results=[],seen=new Set();
  for(const item of data.results){const raw=typeof item?.url==="string"?item.url:typeof item?.domain==="string"?"https://"+item.domain:"";if(!raw)continue;try{const u=new URL(raw);if(!["http:","https:"].includes(u.protocol))continue;const host=u.hostname.toLowerCase().replace(/^www\./,"");if(seen.has(host))continue;seen.add(host);results.push({title:(item.title||host).toString().slice(0,180),url:u.toString()});}catch{}}
  return {results,hasMore:data.results.length>=100&&offset+100<MAX_SITES};
}
async function search(query,offset){
  const primary=await searchFreeSerp(query,offset);
  if(primary.results.length||offset>0)return primary;
  const urls=["https://html.duckduckgo.com/html/?"+new URLSearchParams({q:query}),"https://lite.duckduckgo.com/lite/?"+new URLSearchParams({q:query})];
  for(const endpoint of urls){const r=await fetch(endpoint,{headers:{"user-agent":"Mozilla/5.0 (compatible; EMAIL-SHOP/1.0)","accept":"text/html"},signal:AbortSignal.timeout(10000)});if(!r.ok)continue;const html=await r.text();const results=[],re=/<a\b([^>]*)>([\s\S]*?)<\/a>/gi;let m;while((m=re.exec(html))&&results.length<MAX_SITES){if(!/(?:result__a|result-link)/i.test(m[1]))continue;const h=m[1].match(/\bhref\s*=\s*["']([^"']+)["']/i);if(!h)continue;try{let u=decode(h[1]);const p=new URL(u,"https://duckduckgo.com");u=p.searchParams.get("uddg")||u;const target=new URL(u);if(!["http:","https:"].includes(target.protocol)||target.hostname.endsWith("duckduckgo.com"))continue;const title=decode(m[2].replace(/<[^>]*>/g," ")).replace(/\s+/g," ").trim();if(title)results.push({title:title.slice(0,180),url:target.toString()});}catch{}}
    if(results.length)return {results,hasMore:false};
  }
  throw new Error("Search providers returned no readable results. Try a more specific keyword or enter a domain.");
}
async function handle(body){
  if(body?.phase==="process"){
    const urls=Array.isArray(body.urls)?body.urls.slice(0,BATCH_SIZE).filter(x=>typeof x==="string"):[];
    const found=new Map(),errors=[];let sitesVisited=0;
    await Promise.all(urls.map(async raw=>{try{const page=await fetchPage(raw);sitesVisited++;const add=items=>{for(const email of items)if(!found.has(email))found.set(email,{email,website:page.url.origin,business:page.url.hostname,country:typeof body.country==="string"?body.country.slice(0,80):""});};
      // Always inspect relevant same-origin contact pages, even when the homepage has emails.
      // This increases coverage while keeping discovery bounded to a small set of useful pages.
      const main=emailsIn(searchable(page.html));add(main);
      await Promise.all(contactLinks(page.html,page.url).map(async link=>{try{const second=await fetchPage(link);add(emailsIn(searchable(second.html)));}catch(e){errors.push(link+": "+(e?.message||"Could not fetch"));}}));
    }catch(e){errors.push(raw+": "+(e?.message||"Could not fetch"));}}));
    return {emails:[...found.values()],sitesVisited,errors:errors.slice(0,10)};
  }
  const keyword=typeof body?.keyword==="string"?body.keyword.trim().slice(0,100):"";
  const country=typeof body?.country==="string"?body.country.trim().slice(0,80):"";
  const offset=Number.isInteger(body?.offset)?Math.max(0,Math.min(9900,body.offset)):0;
  if(keyword.length<2)throw Object.assign(new Error("Enter a keyword or domain with at least 2 characters."),{status:400});
  const direct=/^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}([\/\?#].*)?$/i.test(keyword);
  let discovered=[],hasMore=false;
  if(direct){if(offset===0)discovered=[{title:keyword,url:/^https?:\/\//i.test(keyword)?keyword:"https://"+keyword}];}
  else {const page=await search([keyword,country,"business company contact email"].filter(Boolean).join(" "),offset);discovered=page.results;hasMore=page.hasMore;}
  const seen=new Set(),candidates=discovered.filter(item=>{try{const host=new URL(item.url).hostname.toLowerCase().replace(/^www\./,"");if(seen.has(host))return false;seen.add(host);return true;}catch{return false;}}).slice(0,MAX_SITES);
  return {candidates,offset,nextOffset:hasMore?offset+100:null,hasMore,batchSize:BATCH_SIZE};
}
const server=http.createServer(async(req,res)=>{
  if(req.method==="GET"&&req.url==="/health")return json(res,200,{ok:true,service:"email-shop-extractor"});
  if(req.method!=="POST"||req.url!=="/api/extract/search")return json(res,404,{error:"Not found"});
  if(!SERVICE_TOKEN||req.headers.authorization!=="Bearer "+SERVICE_TOKEN)return json(res,401,{error:"Unauthorized"});
  try{let raw="";for await(const chunk of req){raw+=chunk;if(raw.length>100000)return json(res,413,{error:"Request too large"});}const body=JSON.parse(raw||"{}");const result=await handle(body);return json(res,200,result);}
  catch(e){return json(res,e.status||502,{error:e?.message||"Extraction service failed"});}
});
server.listen(PORT,"0.0.0.0",()=>console.log("EMAIL SHOP extractor listening on "+PORT));
