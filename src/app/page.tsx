 "use client";
import { useEffect, useMemo, useState } from "react";
import * as XLSX from "xlsx";

type Tool = "extract" | "verify" | "sort" | "send";
const excludedMailboxDomains = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "outlook.co.uk",
  "hotmail.com", "hotmail.co.uk", "live.com", "live.co.uk", "msn.com",
]);
type ExtractRow = {email:string;website:string;business:string;country:string};
type SavedExtractJob = {version:1;keyword:string;country:string;candidates:{title:string;url:string}[];nextIndex:number;rows:ExtractRow[];errors:string[];visited:number;updatedAt:number;approvedDomains?:string[];authorized?:boolean};
const EXTRACT_JOB_KEY = "email-shop-extract-job-v1";
const EXTRACT_COLLECTION_KEY = "email-shop-extract-collection-v1";
const BACKGROUND_JOB_KEY = "email-shop-background-job-v1";
type SavedExtractCollection = {version:1;rows:ExtractRow[];updatedAt:number};
const EXTRACT_BATCH_SIZE = 5;
const emailPattern = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const toolNames:Record<Tool,string>={extract:"Email Extractor",verify:"Email Verifier",sort:"Email Sorter",send:"Email Sender"};
export default function Home() {
  const [tool,setTool]=useState<Tool>("extract"),[input,setInput]=useState(""),[output,setOutput]=useState("");
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState(""),[extractProgress,setExtractProgress]=useState({done:0,total:0}),[subject,setSubject]=useState(""),[message,setMessage]=useState("");
  const [consent,setConsent]=useState(false),[fileName,setFileName]=useState("");
  const [searchKeyword,setSearchKeyword]=useState(""),[searchCountry,setSearchCountry]=useState("");
  const [approvedDomains,setApprovedDomains]=useState("");
  const [allCountries,setAllCountries]=useState(false);
  const [backgroundJobId,setBackgroundJobId]=useState(""),[backgroundStatus,setBackgroundStatus]=useState<any>(null),[backgroundAuthorized,setBackgroundAuthorized]=useState(false);
  const [resultRows,setResultRows]=useState<{email:string;website:string;business:string;country:string}[]>([]);
  const [sortRows,setSortRows]=useState<{email:string;domain:string}[]>([]);
  const [savedExtractJob,setSavedExtractJob]=useState<SavedExtractJob|null>(null);
  const [savedExtractCollection,setSavedExtractCollection]=useState<SavedExtractCollection|null>(null);
  const [smtp,setSmtp]=useState({host:"",port:"587",username:"",password:"",fromEmail:"",fromName:""});
  const [htmlMode,setHtmlMode]=useState(true),[preview,setPreview]=useState(false);
  const [plainText,setPlainText]=useState("");
  const emails=useMemo(()=>{
    const cleaned=input.replace(/u003e(?=[A-Z0-9._%+-]+@)/gi,"").replace(/%20(?=[A-Z0-9._%+-]+@)/gi,"");
    return [...new Set(cleaned.match(emailPattern)||[])].map(x=>x.toLowerCase()).filter(email=>{
      const domain=email.split("@")[1]||"";
      return !["example.com","example.org","example.net","company.com"].includes(domain)&&!(/\.(png|jpe?g|gif|webp|svg|ico|pdf|css|js)$/i.test(domain));
    });
  },[input]);
  const [enabled,setEnabled]=useState<Record<Tool,boolean>>({extract:true,verify:true,sort:true,send:true});
  useEffect(()=>{fetch("/api/tools/status",{cache:"no-store"}).then(r=>r.ok?r.json():null).then(d=>{if(d)setEnabled({extract:d.extractor,verify:d.verifier,sort:d.sorter,send:d.sender});}).catch(()=>{});},[]);
  useEffect(()=>{try{const backgroundId=localStorage.getItem(BACKGROUND_JOB_KEY);if(backgroundId)setBackgroundJobId(backgroundId);const saved=localStorage.getItem(EXTRACT_COLLECTION_KEY);if(saved){const collection=JSON.parse(saved) as SavedExtractCollection;if(collection?.version===1&&Array.isArray(collection.rows)){setSavedExtractCollection(collection);setResultRows(collection.rows);setOutput(["EMAIL,BUSINESS,WEBSITE,COUNTRY",...collection.rows.map(r=>[r.email,r.business,r.website,r.country].join(","))].join("\\n"));}}const raw=localStorage.getItem(EXTRACT_JOB_KEY);if(raw){const job=JSON.parse(raw) as SavedExtractJob;if(job?.version===1&&Array.isArray(job.candidates)&&Number.isInteger(job.nextIndex)&&job.nextIndex>=0&&job.nextIndex<=job.candidates.length){setSavedExtractJob(job);setResultRows(job.rows||[]);setExtractProgress({done:job.nextIndex,total:job.candidates.length});}}}catch{localStorage.removeItem(EXTRACT_JOB_KEY);}},[]);

  function extractEmails(text:string){
    const cleaned=text.replace(/u003e(?=[A-Z0-9._%+-]+@)/gi,"").replace(/%20(?=[A-Z0-9._%+-]+@)/gi,"");
    const placeholderDomains=new Set([
      "example.com","example.org","example.net","company.com","yourcompany.com",
      "domain.com","domain.org","domain.net","domain.tld","sample.com",
      "organisation.com","yourdomain.com","test.com","invalid"
    ]);
    const placeholderLocalParts=new Set([
      "example","name","your","you","test","testing","sample","abc","xxx",
      "john.doe","jane.doe"
    ]);
    return [...new Set(cleaned.match(emailPattern)||[])].map(e=>e.toLowerCase()).filter(email=>{
      const [local,domain=""]=email.split("@");
      if(placeholderDomains.has(domain))return false;
      if(excludedMailboxDomains.has(domain))return false;
      if(placeholderLocalParts.has(local))return false;
      if(/\.(png|jpe?g|gif|webp|svg|ico|pdf|css|js)$/i.test(domain))return false;
      if(domain.split(".").some(label=>!label||label.startsWith("-")||label.endsWith("-")))return false;
      return true;
    });
  }
  async function handleFile(file?:File){
    if(!file)return;setNotice("");setFileName(file.name);
    try{
      if(file.size>5*1024*1024)throw new Error("File is larger than the 5 MB limit.");
      const ext=file.name.split(".").pop()?.toLowerCase();
      if(ext==="txt"||ext==="csv"){
        const text=await file.text();setInput(text);
      }else if(ext==="xlsx"||ext==="xls"){
        const bytes=await file.arrayBuffer();const workbook=XLSX.read(bytes,{type:"array"});
        const text=workbook.SheetNames.map(n=>XLSX.utils.sheet_to_csv(workbook.Sheets[n])).join("\n");
        setInput(text);
      }else throw new Error("Use a TXT, CSV, XLS or XLSX file.");
      setOutput("");setNotice(`Loaded ${file.name}. Review the data, then run the selected tool.`);
    }catch(e:any){setNotice(e.message);setFileName("");}
  }
  async function readApiResponse(res:Response){
    const body=await res.text();
    try{return JSON.parse(body);}
    catch{return {error:res.ok?"The server returned an unexpected response. Please try again.":`Server error (${res.status}). Please try again later.`};}
  }
  async function backgroundAction(action:"start"|"status"|"pause"|"resume"|"cancel", startUrls?:string[], startDomains?:string[], terms?:{keyword:string;country:string}){
    const urls=startUrls||input.split(/[\s,]+/).filter(Boolean);
    const res=await fetch("/api/extract/background",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(action==="start"?{action,urls,approvedDomains:startDomains,keyword:terms?.keyword,country:terms?.country,authorized:backgroundAuthorized}:{action,jobId:backgroundJobId})});
    const data=await readApiResponse(res);
    if(!res.ok)throw new Error(data.error||"Background extraction request failed.");
    if(data.jobId){setBackgroundJobId(data.jobId);localStorage.setItem(BACKGROUND_JOB_KEY,data.jobId);}
    if(action==="status"){setBackgroundStatus(data);if(Array.isArray(data.rows)){const existing=savedExtractCollection?.rows||[];const known=new Set(existing.map((row:any)=>row.email));const additions=data.rows.filter((row:any)=>!known.has(row.email));if(additions.length){const rows=[...existing,...additions.map((row:any)=>({...row,country:row.country||""}))];setResultRows(rows);const collection={version:1 as const,rows,updatedAt:Date.now()};setSavedExtractCollection(collection);localStorage.setItem(EXTRACT_COLLECTION_KEY,JSON.stringify(collection));setOutput(["EMAIL,BUSINESS,WEBSITE,COUNTRY",...rows.map((r:any)=>[r.email,r.business,r.website,r.country].map((v:string)=>'"'+String(v||"").replace(/"/g,'""')+'"').join(","))].join("\\n"));}}}
    else setBackgroundStatus(data);
    return data;
  }
  async function resumeSavedExtractionInBackground(){
    if(!savedExtractJob)throw new Error("There is no saved extraction to resume.");
    const domains=savedExtractJob.approvedDomains?.length?savedExtractJob.approvedDomains:[...new Set(approvedDomains.split(/[\s,;]+/).map(value=>value.trim().toLowerCase().replace(/^https?:\/\//,"").replace(/^www\./,"").replace(/\/$/,"")).filter(Boolean))];
    if(savedExtractJob.authorized!==true&&(!backgroundAuthorized||!domains.length))throw new Error("Enter approved domains and confirm permission once before resuming this older saved run.");
    if(!domains.length||domains.length>50)throw new Error("Enter 1 to 50 approved domains.");
    for(const domain of domains){if(!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(domain))throw new Error("Invalid approved domain: "+domain);}
    const remaining=savedExtractJob.candidates.slice(savedExtractJob.nextIndex).map(candidate=>candidate.url);
    if(!remaining.length)throw new Error("This saved extraction has no remaining websites.");
    const res=await fetch("/api/extract/background",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"start-pages",urls:remaining,approvedDomains:domains,authorized:true,keyword:savedExtractJob.keyword,country:savedExtractJob.country,rows:savedExtractJob.rows})});
    const data=await readApiResponse(res);
    if(!res.ok)throw new Error(data.error||"Could not resume this extraction in the background.");
    setBackgroundJobId(data.jobId);localStorage.setItem(BACKGROUND_JOB_KEY,data.jobId);
    localStorage.removeItem(EXTRACT_JOB_KEY);setSavedExtractJob(null);
    setNotice("Your saved run has been transferred to Cloudflare. "+data.total+" remaining websites are queued in batches of 5. It can continue while you are away.");
  }
  async function startKeywordBackground(){
    const domains=[...new Set(approvedDomains.split(/[\s,;]+/).map(value=>value.trim().toLowerCase().replace(/^https?:\/\//,"").replace(/^www\./,"").replace(/\/$/,"")).filter(Boolean))];
    if(!searchKeyword.trim())throw new Error("Enter a keyword or business type first.");
    if(!domains.length)throw new Error("Enter at least one approved domain.");
    if(domains.length>50)throw new Error("You can approve up to 50 domains per job.");
    for(const domain of domains){if(!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(domain))throw new Error("Invalid domain: "+domain);}
    const country=allCountries?"":searchCountry.trim();
    await backgroundAction("start",[],domains,{keyword:searchKeyword.trim(),country});
    setNotice("Background keyword search queued for "+domains.length+" approved domain(s). "+(allCountries?"All Countries selected.":"Country: "+country)+". Cloudflare will discover matching pages and process them while you are away.");
  }
  useEffect(()=>{
    if(!backgroundJobId)return;
    let active=true;
    const poll=async()=>{try{const res=await fetch("/api/extract/background",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"status",jobId:backgroundJobId})});const data=await readApiResponse(res);if(active&&res.ok){setBackgroundStatus(data);if(Array.isArray(data.rows)){const existing=savedExtractCollection?.rows||[];const known=new Set(existing.map((row:any)=>row.email));const additions=data.rows.filter((row:any)=>!known.has(row.email));if(additions.length){const rows=[...existing,...additions.map((row:any)=>({...row,country:row.country||""}))];setResultRows(rows);const collection={version:1 as const,rows,updatedAt:Date.now()};setSavedExtractCollection(collection);localStorage.setItem(EXTRACT_COLLECTION_KEY,JSON.stringify(collection));setOutput(["EMAIL,BUSINESS,WEBSITE,COUNTRY",...rows.map((r:any)=>[r.email,r.business,r.website,r.country].map((v:string)=>'"'+String(v||"").replace(/"/g,'""')+'"').join(","))].join("\\n"));}}if(["completed","failed","cancelled"].includes(data.status))clearInterval(timer);}}catch{/* The worker continues even if the status check is temporarily unavailable. */}};
    let timer:ReturnType<typeof setInterval>;poll();timer=setInterval(poll,5000);return()=>{active=false;clearInterval(timer);};
  },[backgroundJobId,savedExtractCollection]);
  async function processSavedExtraction(initialJob:SavedExtractJob){
    let job:SavedExtractJob={...initialJob};
    const collected=new Map<string,ExtractRow>(job.rows.map(row=>[row.email,row]));
    const errors=[...job.errors];
    let visited=job.visited;
    setBusy(true);
    try{
      localStorage.setItem(EXTRACT_JOB_KEY,JSON.stringify(job));
      for(let i=job.nextIndex;i<job.candidates.length;i+=EXTRACT_BATCH_SIZE){
        // Each request processes five websites concurrently. The pause keeps the run below the 30-requests/minute limit.
        await new Promise(resolve=>setTimeout(resolve,2200));
        const batch=job.candidates.slice(i,i+EXTRACT_BATCH_SIZE);
        const res=await fetch("/api/extract/search",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({phase:"process",urls:batch.map(x=>x.url),country:job.country})});
        const data=await readApiResponse(res);
        if(!res.ok)throw new Error(data.error||"A website batch failed.");
        for(const row of data.emails||[])if(!excludedMailboxDomains.has(String(row.email).split("@")[1]?.toLowerCase()||"")&&!collected.has(row.email))collected.set(row.email,row);
        errors.push(...(data.errors||[]));visited+=data.sitesVisited||0;
        job={...job,nextIndex:Math.min(i+batch.length,job.candidates.length),rows:[...collected.values()],errors,visited,updatedAt:Date.now()};
        localStorage.setItem(EXTRACT_JOB_KEY,JSON.stringify(job));
        const collection:SavedExtractCollection={version:1,rows:job.rows,updatedAt:Date.now()};
        localStorage.setItem(EXTRACT_COLLECTION_KEY,JSON.stringify(collection));
        setSavedExtractCollection(collection);
        setSavedExtractJob(job);
        setResultRows(job.rows);
        setExtractProgress({done:job.nextIndex,total:job.candidates.length});
        setNotice(`Checking websites: ${job.nextIndex} of ${job.candidates.length}. Found ${collected.size} unique email(s) so far. Progress is saved on this device.`);
      }
      const rows=[...collected.values()];
      setResultRows(rows);
      setOutput(["EMAIL,BUSINESS,WEBSITE,COUNTRY",...rows.map((r)=>[r.email,r.business,r.website,r.country].map((v)=>'"'+String(v||"").replace(/"/g,'""')+'"').join(","))].join("\n"));
      localStorage.removeItem(EXTRACT_JOB_KEY);
      const collection:SavedExtractCollection={version:1,rows,updatedAt:Date.now()};
      try{localStorage.setItem(EXTRACT_COLLECTION_KEY,JSON.stringify(collection));setSavedExtractCollection(collection);}catch{/* Keep current-page results if device storage is full. */}
      setSavedExtractJob(null);
      setNotice(`This keyword search is complete: ${visited} accessible websites checked. Your collection now has ${rows.length} unique email(s). Enter another keyword to continue, or download your collection. ${errors.length?`${errors.length} page(s) could not be checked.`:""}`);
    }catch(e:any){
      job={...job,rows:[...collected.values()],errors,visited,updatedAt:Date.now()};
      try{localStorage.setItem(EXTRACT_JOB_KEY,JSON.stringify(job));setSavedExtractJob(job);}catch{/* Keep current-page state if browser storage is full. */}
      if(job.authorized===true&&job.approvedDomains?.length){
        try{
          const remaining=job.candidates.slice(job.nextIndex).map(candidate=>candidate.url);
          if(remaining.length){
            const transfer=await fetch("/api/extract/background",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"start-pages",urls:remaining,approvedDomains:job.approvedDomains,authorized:true,keyword:job.keyword,country:job.country,rows:job.rows})});
            const data=await readApiResponse(transfer);
            if(!transfer.ok)throw new Error(data.error||"Background transfer failed.");
            setBackgroundJobId(data.jobId);localStorage.setItem(BACKGROUND_JOB_KEY,data.jobId);
            localStorage.removeItem(EXTRACT_JOB_KEY);setSavedExtractJob(null);
            setNotice("Browser extraction stopped. Saved approval transferred "+data.total+" remaining websites to Cloudflare automatically.");
            return;
          }
        }catch(transferError:any){setNotice((e.message||"The extraction paused.")+" Automatic background transfer failed: "+(transferError.message||"Please try again."));return;}
      }
      setNotice((e.message||"The extraction paused.")+" Your progress is saved on this device.");
    }finally{setBusy(false);}
  }
  async function run(){
    if(!enabled[tool]){setNotice("This tool is temporarily disabled.");return;}
    setBusy(true);setNotice("");if(tool!=="extract"){setOutput("");setResultRows([]);}
    try{
      if(tool==="sort"){
        const all=extractEmails(input);
        const personalProviderDomains=new Set(["gmail.com","googlemail.com","outlook.com","outlook.co.uk","hotmail.com","hotmail.co.uk","live.com","live.co.uk","msn.com"]);
        const found=all.filter(e=>!personalProviderDomains.has(e.split("@")[1].toLowerCase()));
        const removed=all.length-found.length;
        const grouped=new Map<string,string[]>();
        for(const email of found){const domain=email.split("@")[1].toLowerCase();if(!grouped.has(domain))grouped.set(domain,[]);grouped.get(domain)!.push(email);}
        const domains=[...grouped.keys()].sort();
        const sortedRows=domains.flatMap(domain=>grouped.get(domain)!.sort().map(email=>({email,domain})));
        setSortRows(sortedRows);
        const groupedOutput=domains.map(domain=>`DOMAIN: ${domain}\n${grouped.get(domain)!.sort().join("\n")}`).join("\n\n");
        setOutput(groupedOutput);
        setNotice(`Grouped ${found.length} email address(es) into ${domains.length} domain group(s). Removed ${removed} Gmail/Outlook-family address(es), including Hotmail.`);
      }else if(tool==="extract"){
        if(searchKeyword.trim()){
          if(!backgroundAuthorized)throw new Error("Confirm that you own or have explicit permission to inspect every approved domain before starting.");
          const approved=[...new Set(approvedDomains.split(/[\s,;]+/).map(value=>value.trim().toLowerCase().replace(/^https?:\/\//,"").replace(/^www\./,"").replace(/\/$/,"")).filter(Boolean))];
          if(!approved.length||approved.length>50)throw new Error("Enter 1 to 50 approved domains.");
          for(const domain of approved){if(!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(domain))throw new Error("Invalid approved domain: "+domain);}
          setExtractProgress({done:0,total:0});
          const headers={"Content-Type":"application/json"};
          const candidateMap=new Map<string,{title:string;url:string}>();
          let offset=0;
          let discoveryError="";
          while(offset<1000&&candidateMap.size<1000){
            try{
              const discover=await fetch("/api/extract/search",{method:"POST",headers,body:JSON.stringify({keyword:searchKeyword,country:searchCountry,offset,urls:offset===0?input.split(/[\\s,]+/).filter(Boolean).slice(0,10):[]})});
              const plan=await readApiResponse(discover);
              if(!discover.ok)throw new Error(plan.error||"Website discovery failed.");
              for(const candidate of plan.candidates||[]){
                try{const host=new URL(candidate.url).hostname.toLowerCase().replace(/^www\./,"");if(approved.some((domain:string)=>host===domain||host.endsWith("."+domain))&&!candidateMap.has(host))candidateMap.set(host,candidate);}catch{/* Ignore malformed search candidates. */}
              }
              setNotice(`Discovering websites: ${Math.min(offset+100,1000)} of up to 1,000 search positions. Found ${candidateMap.size} unique websites so far.`);
              if(!plan.hasMore||plan.nextOffset===null||!plan.nextOffset)break;
              offset=plan.nextOffset;
            }catch(error:any){
              discoveryError=error.message||"Website discovery paused.";
              if(!candidateMap.size)throw error;
              break;
            }
          }
          const candidates=[...candidateMap.values()].slice(0,1000);
          if(!candidates.length)throw new Error(discoveryError||"No websites were discovered.");
          if(discoveryError)setNotice(`Discovery returned ${candidates.length} websites before pausing: ${discoveryError}. Processing the websites already found.`);
          const existingRows=resultRows.length?resultRows:(savedExtractCollection?.rows||[]);
          const job:SavedExtractJob={version:1,keyword:searchKeyword,country:searchCountry,candidates,nextIndex:0,rows:existingRows,errors:[],visited:0,updatedAt:Date.now(),approvedDomains:approved,authorized:true};
          setExtractProgress({done:0,total:candidates.length});
          setSavedExtractJob(job);
          try{localStorage.setItem(EXTRACT_JOB_KEY,JSON.stringify(job));}catch{throw new Error("Browser storage is full. Clear some device storage before starting a resumable 1,000-site run.");}
          await processSavedExtraction(job);
        }else{
          const urls=input.split(/[\s,]+/).filter(Boolean);
          if(!urls.length)throw new Error("Enter a keyword or domain, or paste website URLs.");
          const all:string[]=[],errors:string[]=[];
          for(let i=0;i<urls.length;i+=10){
            const res=await fetch("/api/extract",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({urls:urls.slice(i,i+10)})});
            const data=await readApiResponse(res);if(!res.ok)throw new Error(data.error||"Extraction failed.");
            all.push(...data.emails);errors.push(...(data.errors||[]));
          }
          const unique=[...new Set(all)].filter(email=>!excludedMailboxDomains.has(email.split("@")[1]?.toLowerCase()||""));setOutput(unique.join("\n"));
          setNotice(`Found ${unique.length} unique email address(es). ${errors.length?`${errors.length} URL(s) could not be processed.`:""}`);
        }}else if(tool==="verify"){
        const list=extractEmails(input);if(!list.length)throw new Error("Paste email addresses or upload a file.");
        const all:any[]=[];
        for(let i=0;i<list.length;i+=10000){
          const res=await fetch("/api/verify",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({emails:list.slice(i,i+10000)})});
          const data=await readApiResponse(res);if(!res.ok)throw new Error(data.error||"Verification failed.");all.push(...data.results);
        }
        const valid=all.filter(r=>r.format==="valid"&&r.status==="domain_accepts_mail");
        const invalid=all.filter(r=>r.format!=="valid"||r.status==="no_mx_record");
        const unconfirmed=all.filter(r=>r.format==="valid"&&r.status==="dns_lookup_failed");
        setOutput(valid.map(r=>r.email).join("\n"));
        setNotice(`Checked ${all.length} addresses. Kept ${valid.length} confirmed valid email(s). Removed ${invalid.length} invalid email(s). ${unconfirmed.length} address(es) could not be confirmed because DNS lookup failed; these were not included.`);
      }else{
        const list=extractEmails(input);if(!consent)throw new Error("Confirm that every recipient opted in.");
        if(!list.length)throw new Error("Add recipient email addresses.");
        if(!subject.trim()||!message.trim())throw new Error("Enter a subject and message.");
        
        if(!smtp.host||!smtp.username||!smtp.password||!smtp.fromEmail)throw new Error("Complete your SMTP settings first.");
        const res=await fetch("/api/send",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({mode:"send",smtp,recipients:list,subject,html:htmlMode?message:"",text:htmlMode?plainText:message,consent})});
        const data=await readApiResponse(res);if(!res.ok)throw new Error(data.error||"Sending failed.");
        setOutput(["EMAIL,STATUS",...(data.results||[]).map((r:any)=>`${r.email},${r.status}`)].join("\n"));
        setNotice(`Sent: ${data.accepted}. Failed: ${data.failed}. SMTP password cleared from this page.`);setSmtp({...smtp,password:""});
      }
    }catch(e:any){setNotice(e.message||"Something went wrong.");}
    finally{setBusy(false);}
  }
  function download(format:"csv"|"txt"|"xlsx"="csv"){
    let blob:Blob;
    if(format==="xlsx"&&tool==="sort"&&sortRows.length){const sheet=XLSX.utils.json_to_sheet(sortRows);const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,sheet,"By domain");const bytes=XLSX.write(book,{bookType:"xlsx",type:"array"});blob=new Blob([bytes],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});}
    else if(format==="xlsx"&&resultRows.length){const sheet=XLSX.utils.json_to_sheet(resultRows);const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,sheet,"Emails");const bytes=XLSX.write(book,{bookType:"xlsx",type:"array"});blob=new Blob([bytes],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});}
    else if(format==="txt"){blob=new Blob([tool==="sort"?output:(resultRows.length?resultRows.map(r=>r.email).join("\n"):output)],{type:"text/plain;charset=utf-8"});}
    else if(tool==="sort"&&sortRows.length){const csvCell=(v:string)=>'"'+String(v).replace(/"/g,'""')+'"';blob=new Blob([["EMAIL,DOMAIN",...sortRows.map(r=>`${csvCell(r.email)},${csvCell(r.domain)}`)].join("\n")],{type:"text/csv;charset=utf-8"});}
    else {blob=new Blob([output],{type:"text/csv;charset=utf-8"});}
    const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download=`email-shop-${tool}-results.${format}`;a.click();URL.revokeObjectURL(url);
    if(tool==="extract"){setNotice("Your extraction file has been downloaded. Your email collection remains saved here until you press Clear.");}
  }
  const descriptions:Record<Tool,string>={extract:"Find email addresses published on websites you are authorized to inspect.",verify:"Check address syntax, domain and DNS mail records. Mailbox existence cannot be guaranteed.",sort:"Deduplicate and organize email addresses by domain.",send:"Send HTML or plain-text email using your own SMTP account. No registration required."};
  return <main className="shell">
    <header className="top"><a className="brand" href="#"><span className="brandIcon">✉</span> EMAIL SHOP</a><div className="headerRight"><a href="/admin" className="adminLink">Admin</a><span className="free">100% FREE · NO SIGN-UP</span></div></header>
    <section className="hero"><div className="eyebrow">YOUR ALL-IN-ONE EMAIL TOOLKIT</div><h1>Work smarter with<br/><em>every email.</em></h1><p>Extract, verify, sort and send — in one simple workspace.</p></section>
    <section className="workspace">
      <aside className="sidebar"><div className="sideLabel">TOOLS</div>{(["extract","verify","sort","send"] as Tool[]).map((t,i)=><button key={t} className={`nav ${tool===t?"active":""}`} disabled={!enabled[t]} onClick={()=>{const collected=resultRows.length?resultRows:(savedExtractCollection?.rows||[]);setTool(t);setInput(t==="verify"&&collected.length?[...new Set(collected.map(row=>row.email.toLowerCase()))].join("\n"):"");setOutput(t==="extract"&&collected.length?["EMAIL,BUSINESS,WEBSITE,COUNTRY",...collected.map(r=>[r.email,r.business,r.website,r.country].map(v=>String(v||"").replace(/"/g,'""')).map(v=>'"'+v+'"').join(","))].join("\n"):"");setNotice(t==="verify"&&collected.length?`Loaded ${collected.length} extracted email(s) into the Verifier. Press Verify emails to check them.`:"");setFileName("");setSmtp({host:"",port:"587",username:"",password:"",fromEmail:"",fromName:""});setMessage("");setPlainText("");}}><span>{["⌕","✓","☷","➤"][i]}</span>{toolNames[t]}{!enabled[t]?" (Paused)":""}</button>)}<div className="sideNote"><b>Free to use</b><p>No account, subscription or payment required. Fair-use limits help keep the service available.</p></div></aside>
      <section className="panel"><div className="panelHead"><div><div className="eyebrow">EMAIL SHOP / {tool.toUpperCase()}</div><h2>{toolNames[tool]}</h2><p>{descriptions[tool]}</p></div><span className="toolMark">{({extract:"⌕",verify:"✓",sort:"☷",send:"➤"} as Record<Tool,string>)[tool]}</span></div>
        {tool==="extract"&&<div className="smtpGrid searchFields"><div><label>Keyword / Business type</label><input value={searchKeyword} onChange={e=>setSearchKeyword(e.target.value)} placeholder="e.g. Real estate companies or example.com"/></div><div><label>Country</label><input value={searchCountry} disabled={allCountries} onChange={e=>setSearchCountry(e.target.value)} placeholder="e.g. Nigeria"/><label className="consent"><input type="checkbox" checked={allCountries} onChange={e=>setAllCountries(e.target.checked)}/> All Countries (no country filter)</label></div></div>}
        <label>{tool==="extract"?"Or paste website URLs (optional)":tool==="send"?"Recipient email addresses":"Email addresses or text"}</label>
        <textarea value={input} onChange={e=>setInput(e.target.value)} placeholder={tool==="extract"?"https://example.com\nhttps://another-site.com":"Paste email addresses, a list, or text containing email addresses…"} rows={tool==="send"?4:tool==="extract"?4:8}/>
        {tool==="extract"&&<div className="hint">Cloudflare searches for your keyword on the approved domains, applies the selected country filter, and processes up to 1,000 matching pages in batches of 5 while you are away.</div>}
        {tool==="extract"&&<div className="smtpBox"><h3>Background keyword search</h3><p>Before starting, enter the domains you own or are authorized to inspect. Search is restricted to those domains. Your approval is saved with the run so unexpected browser stops can transfer remaining pages to Cloudflare automatically.</p><label>Approved domains</label><textarea value={approvedDomains} onChange={e=>setApprovedDomains(e.target.value)} rows={3} placeholder={"company1.com\ncompany2.com\ncompany3.com"}/><label><input type="checkbox" checked={backgroundAuthorized} onChange={e=>setBackgroundAuthorized(e.target.checked)}/> I own or have explicit permission to inspect every domain listed above.</label><div className="actions"><button className="secondary" type="button" disabled={busy||!backgroundAuthorized} onClick={async()=>{try{setBusy(true);await startKeywordBackground();}catch(e:any){setNotice(e.message);}finally{setBusy(false);}}}>Start background keyword search</button>{backgroundJobId&&<><button className="secondary" type="button" onClick={async()=>{try{await backgroundAction("pause");}catch(e:any){setNotice(e.message);}}}>Pause</button><button className="secondary" type="button" onClick={async()=>{try{await backgroundAction("resume");}catch(e:any){setNotice(e.message);}}}>Resume</button><button className="secondary" type="button" onClick={async()=>{try{await backgroundAction("cancel");}catch(e:any){setNotice(e.message);}}}>Cancel</button></>}</div>{backgroundJobId&&<p><b>Job:</b> {backgroundJobId}<br/><b>Status:</b> {backgroundStatus?.status||"Checking"} · {backgroundStatus?.discoveredDomains?.length||0}/{backgroundStatus?.approvedDomains?.length||0} domains searched · {backgroundStatus?.nextIndex||0}/{backgroundStatus?.total||0} websites processed · {backgroundStatus?.rows?.length||0} unique emails</p>}</div>}
        <div className="fileRow"><label className="uploadLabel">＋ Upload TXT / CSV / Excel <input type="file" accept=".txt,.csv,.xls,.xlsx" onChange={e=>handleFile(e.target.files?.[0])}/></label><span>{fileName?`Loaded: ${fileName}`:"Maximum file size: 5 MB"}</span></div>
        {tool==="send"&&<><label>Subject</label><input value={subject} onChange={e=>setSubject(e.target.value)} placeholder="Your subject line"/><div className="smtpBox"><h3>Your SMTP settings</h3><p>These details are used only for this session and the current request. They are not saved in EMAIL SHOP.</p>
          <div className="smtpGrid"><div><label>SMTP Host</label><input value={smtp.host} onChange={e=>setSmtp({...smtp,host:e.target.value})} placeholder="smtp.example.com"/></div><div><label>SMTP Port</label><select value={smtp.port} onChange={e=>setSmtp({...smtp,port:e.target.value})}><option value="587">587 – STARTTLS</option><option value="465">465 – SSL/TLS</option></select></div>
          <div><label>SMTP Username</label><input autoComplete="off" value={smtp.username} onChange={e=>setSmtp({...smtp,username:e.target.value})} placeholder="Your SMTP username"/></div><div><label>SMTP Password / App Password</label><input type="password" autoComplete="new-password" value={smtp.password} onChange={e=>setSmtp({...smtp,password:e.target.value})} placeholder="SMTP password"/></div>
          <div><label>Sender Email</label><input type="email" value={smtp.fromEmail} onChange={e=>setSmtp({...smtp,fromEmail:e.target.value})} placeholder="you@example.com"/></div><div><label>Sender Name</label><input value={smtp.fromName} onChange={e=>setSmtp({...smtp,fromName:e.target.value})} placeholder="Your name or business"/></div></div>
          <button type="button" className="secondary" disabled={busy} onClick={async()=>{setBusy(true);setNotice("");try{const r=await fetch("/api/send",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({mode:"test",smtp})});const d=await readApiResponse(r);if(!r.ok)throw new Error(d.error||"Connection failed");setNotice("SMTP connection successful.");}catch(e:any){setNotice(e.message);}finally{setBusy(false);}}}>Test SMTP connection</button></div>
          <label>Message format</label><div className="formatTabs"><button type="button" className={htmlMode?"chosen":""} onClick={()=>setHtmlMode(true)}>HTML email</button><button type="button" className={!htmlMode?"chosen":""} onClick={()=>setHtmlMode(false)}>Plain text</button><button type="button" className="previewBtn" onClick={()=>setPreview(!preview)}>{preview?"Edit message":"Preview"}</button></div>
          {htmlMode?<><label>HTML email content</label><textarea value={message} onChange={e=>setMessage(e.target.value)} rows={9} placeholder="<h1>Hello!</h1><p>Write your HTML email here.</p>"/>{preview&&<div className="htmlPreview"><iframe title="HTML email preview" sandbox="" srcDoc={message}/></div>}<label>Plain-text fallback (optional)</label><textarea value={plainText} onChange={e=>setPlainText(e.target.value)} rows={3} placeholder="Plain-text version for email clients that do not display HTML."/></>:<><label>Message</label><textarea value={message} onChange={e=>setMessage(e.target.value)} rows={7} placeholder="Write your plain-text email…"/></>}
          <label className="consent"><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/> I confirm all recipients opted in and this message includes clear unsubscribe instructions.</label><div className="hint">No fixed recipient quota from EMAIL SHOP. Your SMTP provider's sending limits apply.</div></>}
        {tool!=="extract"&&tool!=="send"&&<div className="hint">Detected {emails.length} unique email address(es).</div>}
        {tool==="extract"&&<div className="hint">Background keyword jobs search only the approved domains, then run on Cloudflare Queues. Jobs are checkpointed in Redis and retried automatically.</div>}
        {tool==="extract"&&savedExtractCollection&&<div className="notice"><b>Saved email collection</b><p>{savedExtractCollection.rows.length} unique email address(es) retained. The collection stays here until you press Clear. Downloading does not delete it.</p></div>}
        {tool==="extract"&&savedExtractJob&&<div className="notice savedRunNotice"><b>Saved extraction available</b><div className="savedCount"><strong>{savedExtractJob.nextIndex.toLocaleString()} / {savedExtractJob.candidates.length.toLocaleString()}</strong><span>websites completed</span></div><progress className="savedProgress" value={savedExtractJob.nextIndex} max={Math.max(savedExtractJob.candidates.length,1)}/><p>Your previous results are stored on this device.</p><p>{savedExtractJob.authorized&&savedExtractJob.approvedDomains?.length?"Approved domains and permission are saved with this run. Unexpected browser stops will trigger an automatic Cloudflare transfer attempt.":"This older saved run has no stored approval. Enter approved domains and confirm permission once."} Only saved pages on approved domains are processed.</p><button className="secondary" type="button" disabled={busy||(savedExtractJob.authorized!==true&&!backgroundAuthorized)} onClick={async()=>{try{setBusy(true);await resumeSavedExtractionInBackground();}catch(e:any){setNotice(e.message);}finally{setBusy(false);}}}>Resume in background →</button> <button className="secondary" type="button" disabled={busy} onClick={()=>{localStorage.removeItem(EXTRACT_JOB_KEY);setSavedExtractJob(null);setNotice("Saved extraction cleared.");}}>Discard saved run</button></div>}
        <div className="actions"><button className="primary" onClick={run} disabled={busy}>{busy?"Processing…":tool==="send"?"Send campaign":tool==="extract"?"Extract emails":tool==="verify"?"Verify emails":"Sort emails"} <span>→</span></button><button className="secondary" onClick={()=>{setInput("");setOutput("");setNotice("");setFileName("");if(tool==="extract"){if(backgroundJobId){void fetch("/api/extract/background",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"cancel",jobId:backgroundJobId})});setBackgroundJobId("");localStorage.removeItem(BACKGROUND_JOB_KEY);setBackgroundStatus(null);}localStorage.removeItem(EXTRACT_COLLECTION_KEY);localStorage.removeItem(EXTRACT_JOB_KEY);setSavedExtractCollection(null);setSavedExtractJob(null);setResultRows([]);setExtractProgress({done:0,total:0});}setSmtp({host:"",port:"587",username:"",password:"",fromEmail:"",fromName:""});setMessage("");setPlainText("");}}>Clear</button></div>
        {notice&&<div className="notice">{notice}{busy&&extractProgress.total>0&&<div style={{marginTop:10}}><progress value={extractProgress.done} max={extractProgress.total} style={{width:"100%"}}/><small>{extractProgress.done} / {extractProgress.total} websites processed</small></div>}</div>}
        {output&&<div className="results"><div className="resultTop"><b>Results</b><div className="downloadActions"><button className="secondary small" onClick={()=>download("csv")}>CSV ↓</button><button className="secondary small" onClick={()=>download("xlsx")}>Excel ↓</button><button className="secondary small" onClick={()=>download("txt")}>TXT ↓</button></div></div><pre>{output}</pre></div>}
      </section>
    </section>
    <footer><span>© {new Date().getFullYear()} EMAIL SHOP</span><span>Use responsibly · Respect privacy · Honor opt-outs</span></footer>
  </main>;
}
