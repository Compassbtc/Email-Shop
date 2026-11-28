 "use client";
import { useEffect, useMemo, useState } from "react";
import * as XLSX from "xlsx";

type Tool = "extract" | "verify" | "sort" | "send";
const emailPattern = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const toolNames:Record<Tool,string>={extract:"Email Extractor",verify:"Email Verifier",sort:"Email Sorter",send:"Email Sender"};
export default function Home() {
  const [tool,setTool]=useState<Tool>("extract"),[input,setInput]=useState(""),[output,setOutput]=useState("");
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState(""),[extractProgress,setExtractProgress]=useState({done:0,total:0}),[subject,setSubject]=useState(""),[message,setMessage]=useState("");
  const [consent,setConsent]=useState(false),[fileName,setFileName]=useState("");
  const [searchKeyword,setSearchKeyword]=useState(""),[searchCountry,setSearchCountry]=useState("");
  const [resultRows,setResultRows]=useState<{email:string;website:string;business:string;country:string}[]>([]);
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

  function extractEmails(text:string){
    const cleaned=text.replace(/u003e(?=[A-Z0-9._%+-]+@)/gi,"").replace(/%20(?=[A-Z0-9._%+-]+@)/gi,"");
    const placeholders=new Set(["example.com","example.org","example.net","company.com"]);
    return [...new Set(cleaned.match(emailPattern)||[])].map(e=>e.toLowerCase()).filter(email=>{
      const domain=email.split("@")[1]||"";
      if(placeholders.has(domain))return false;
      if(/\.(png|jpe?g|gif|webp|svg|ico|pdf|css|js)$/i.test(domain))return false;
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
  async function run(){
    if(!enabled[tool]){setNotice("This tool is temporarily disabled.");return;}
    setBusy(true);setNotice("");setOutput("");setResultRows([]);
    try{
      if(tool==="sort"){
        const found=extractEmails(input),domains=[...new Set(found.map(e=>e.split("@")[1]))].sort();
        const rows=["EMAIL,DOMAIN",...found.sort().map(e=>`${e},${e.split("@")[1]}`)];
        setOutput(`${rows.join("\n")}

UNIQUE DOMAINS (${domains.length})
${domains.join("\n")}`);
        setNotice(`Sorted ${found.length} unique email address(es) across ${domains.length} domain(s).`);
      }else if(tool==="extract"){
        if(searchKeyword.trim()){
          setExtractProgress({done:0,total:0});
          const headers={"Content-Type":"application/json"};
          const discover=await fetch("/api/extract/search",{method:"POST",headers,body:JSON.stringify({keyword:searchKeyword,country:searchCountry,urls:input.split(/[\s,]+/).filter(Boolean).slice(0,10)})});
          const plan=await readApiResponse(discover);if(!discover.ok)throw new Error(plan.error||"Website discovery failed.");
          const candidates=plan.candidates||[];if(!candidates.length)throw new Error(plan.message||"No websites were discovered.");
          setExtractProgress({done:0,total:candidates.length});
          const collected=new Map<string,any>(),errors:string[]=[];let visited=0;
          for(let i=0;i<candidates.length;i+=5){
            const batch=candidates.slice(i,i+5);
            const res=await fetch("/api/extract/search",{method:"POST",headers,body:JSON.stringify({phase:"process",urls:batch.map((x:any)=>x.url),country:searchCountry})});
            const data=await readApiResponse(res);if(!res.ok)throw new Error(data.error||"A website batch failed.");
            for(const row of data.emails||[])if(!collected.has(row.email))collected.set(row.email,row);
            errors.push(...(data.errors||[]));visited+=data.sitesVisited||0;
            setResultRows([...collected.values()]);
            setExtractProgress({done:Math.min(i+batch.length,candidates.length),total:candidates.length});
            setNotice(`Checking websites: ${Math.min(i+batch.length,candidates.length)} of ${candidates.length}. Found ${collected.size} unique email(s) so far.`);
          }
          const rows=[...collected.values()];setResultRows(rows);
          setOutput(["EMAIL,BUSINESS,WEBSITE,COUNTRY",...rows.map((r:any)=>[r.email,r.business,r.website,r.country].map((v:any)=>'"'+String(v||"").replace(/"/g,'""')+'"').join(","))].join("\n"));
          setNotice(`Completed: ${rows.length} unique email(s) from ${visited} accessible websites. ${errors.length?`${errors.length} page(s) could not be checked. ${errors.slice(0,3).join(" | ")}`:""}`);
        }else{
          const urls=input.split(/[\s,]+/).filter(Boolean);
          if(!urls.length)throw new Error("Enter a keyword or domain, or paste website URLs.");
          const all:string[]=[],errors:string[]=[];
          for(let i=0;i<urls.length;i+=10){
            const res=await fetch("/api/extract",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({urls:urls.slice(i,i+10)})});
            const data=await readApiResponse(res);if(!res.ok)throw new Error(data.error||"Extraction failed.");
            all.push(...data.emails);errors.push(...(data.errors||[]));
          }
          const unique=[...new Set(all)];setOutput(unique.join("\n"));
          setNotice(`Found ${unique.length} unique email address(es). ${errors.length?`${errors.length} URL(s) could not be processed.`:""}`);
        }}else if(tool==="verify"){
        const list=extractEmails(input);if(!list.length)throw new Error("Paste email addresses or upload a file.");
        const all:any[]=[];
        for(let i=0;i<list.length;i+=100){
          const res=await fetch("/api/verify",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({emails:list.slice(i,i+100)})});
          const data=await readApiResponse(res);if(!res.ok)throw new Error(data.error||"Verification failed.");all.push(...data.results);
        }
        setOutput(["EMAIL,FORMAT,DOMAIN,MX,STATUS",...all.map(r=>[r.email,r.format,r.domain,r.mx,r.status].join(","))].join("\n"));
        setNotice(`Checked ${all.length} addresses. MX checks do not prove that an individual mailbox exists.`);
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
    if(format==="xlsx"&&resultRows.length){const sheet=XLSX.utils.json_to_sheet(resultRows);const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,sheet,"Emails");const bytes=XLSX.write(book,{bookType:"xlsx",type:"array"});blob=new Blob([bytes],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});}
    else if(format==="txt"){blob=new Blob([resultRows.length?resultRows.map(r=>r.email).join("\n"):output],{type:"text/plain;charset=utf-8"});}
    else {blob=new Blob([output],{type:"text/csv;charset=utf-8"});}
    const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download=`email-shop-${tool}-results.${format}`;a.click();URL.revokeObjectURL(url);
  }
  const descriptions:Record<Tool,string>={extract:"Find email addresses published on websites you are authorized to inspect.",verify:"Check address syntax, domain and DNS mail records. Mailbox existence cannot be guaranteed.",sort:"Deduplicate and organize email addresses by domain.",send:"Send HTML or plain-text email using your own SMTP account. No registration required."};
  return <main className="shell">
    <header className="top"><a className="brand" href="#"><span className="brandIcon">✉</span> EMAIL SHOP</a><div className="headerRight"><a href="/admin" className="adminLink">Admin</a><span className="free">100% FREE · NO SIGN-UP</span></div></header>
    <section className="hero"><div className="eyebrow">YOUR ALL-IN-ONE EMAIL TOOLKIT</div><h1>Work smarter with<br/><em>every email.</em></h1><p>Extract, verify, sort and send — in one simple workspace.</p></section>
    <section className="workspace">
      <aside className="sidebar"><div className="sideLabel">TOOLS</div>{(["extract","verify","sort","send"] as Tool[]).map((t,i)=><button key={t} className={`nav ${tool===t?"active":""}`} disabled={!enabled[t]} onClick={()=>{setTool(t);setInput("");setOutput("");setNotice("");setFileName("");setSmtp({host:"",port:"587",username:"",password:"",fromEmail:"",fromName:""});setMessage("");setPlainText("");}}><span>{["⌕","✓","☷","➤"][i]}</span>{toolNames[t]}{!enabled[t]?" (Paused)":""}</button>)}<div className="sideNote"><b>Free to use</b><p>No account, subscription or payment required. Fair-use limits help keep the service available.</p></div></aside>
      <section className="panel"><div className="panelHead"><div><div className="eyebrow">EMAIL SHOP / {tool.toUpperCase()}</div><h2>{toolNames[tool]}</h2><p>{descriptions[tool]}</p></div><span className="toolMark">{({extract:"⌕",verify:"✓",sort:"☷",send:"➤"} as Record<Tool,string>)[tool]}</span></div>
        {tool==="extract"&&<div className="smtpGrid searchFields"><div><label>Keyword / Business type</label><input value={searchKeyword} onChange={e=>setSearchKeyword(e.target.value)} placeholder="e.g. Real estate companies or example.com"/></div><div><label>Country (optional)</label><input value={searchCountry} onChange={e=>setSearchCountry(e.target.value)} placeholder="e.g. Nigeria"/></div></div>}
        <label>{tool==="extract"?"Or paste website URLs (optional)":tool==="send"?"Recipient email addresses":"Email addresses or text"}</label>
        <textarea value={input} onChange={e=>setInput(e.target.value)} placeholder={tool==="extract"?"https://example.com\nhttps://another-site.com":"Paste email addresses, a list, or text containing email addresses…"} rows={tool==="send"?4:tool==="extract"?4:8}/>
        {tool==="extract"&&<div className="hint">Search up to 100 discovered websites. EMAIL SHOP processes 5 at a time and checks one detected contact/about page per website. You can also add up to 10 manual URLs.</div>}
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
        {tool==="extract"&&<div className="hint">Up to 100 discovered websites, processed in batches of 5. One contact/about page per website. Public HTML/text pages only; redirects are blocked.</div>}
        <div className="actions"><button className="primary" onClick={run} disabled={busy}>{busy?"Processing…":tool==="send"?"Send campaign":tool==="extract"?"Extract emails":tool==="verify"?"Verify emails":"Sort emails"} <span>→</span></button><button className="secondary" onClick={()=>{setInput("");setOutput("");setNotice("");setFileName("");setSmtp({host:"",port:"587",username:"",password:"",fromEmail:"",fromName:""});setMessage("");setPlainText("");}}>Clear</button></div>
        {notice&&<div className="notice">{notice}{busy&&extractProgress.total>0&&<div style={{marginTop:10}}><progress value={extractProgress.done} max={extractProgress.total} style={{width:"100%"}}/><small>{extractProgress.done} / {extractProgress.total} websites processed</small></div>}</div>}
        {output&&<div className="results"><div className="resultTop"><b>Results</b><div className="downloadActions"><button className="secondary small" onClick={()=>download("csv")}>CSV ↓</button><button className="secondary small" onClick={()=>download("xlsx")}>Excel ↓</button><button className="secondary small" onClick={()=>download("txt")}>TXT ↓</button></div></div><pre>{output}</pre></div>}
      </section>
    </section>
    <footer><span>© {new Date().getFullYear()} EMAIL SHOP</span><span>Use responsibly · Respect privacy · Honor opt-outs</span></footer>
  </main>;
}
