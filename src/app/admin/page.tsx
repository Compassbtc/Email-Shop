 "use client";
import { useState } from "react";

type Overview = { stats: Record<string,string>; events: {type:string;at:string;[key:string]:unknown}[]; settings: Record<string,string>; redisConfigured:boolean };
const names:Record<string,string> = {extractorEnabled:"Email Extractor",verifierEnabled:"Email Verifier",sorterEnabled:"Email Sorter",senderEnabled:"Email Sender"};
export default function AdminPage() {
  const [key,setKey] = useState("");
  const [data,setData] = useState<Overview|null>(null);
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  async function load() {
    setBusy(true);setError("");
    try { const r=await fetch("/api/admin/overview",{headers:{"x-admin-key":key},cache:"no-store"});const d=await r.json();if(!r.ok)throw new Error(d.error||"Unable to load dashboard.");setData(d); }
    catch(e:any){setError(e.message);}
    finally{setBusy(false);}
  }
  async function toggle(setting:string,value:boolean) {
    try { const r=await fetch("/api/admin/settings",{method:"POST",headers:{"Content-Type":"application/json","x-admin-key":key},body:JSON.stringify({[setting]:value})});const d=await r.json();if(!r.ok)throw new Error(d.error);setData(old=>old?{...old,settings:{...old.settings,...d.settings}}:old); }
    catch(e:any){setError(e.message);}
  }
  return <main className="adminShell">
    <header><a href="/" className="adminBrand">✉ EMAIL SHOP <span>/ ADMIN</span></a><a href="/" className="backLink">← Public website</a></header>
    <section className="adminIntro"><div className="eyebrow">SYSTEM CONTROL</div><h1>Admin dashboard</h1><p>Private service monitoring and tool controls.</p></section>
    {!data ? <section className="adminLogin"><h2>Administrator access</h2><p>Enter the server-side ADMIN_KEY configured by the site owner. This key is never stored in the browser.</p><input type="password" value={key} onChange={e=>setKey(e.target.value)} placeholder="Administrator key" autoComplete="off"/><button onClick={load} disabled={busy||!key}>{busy?"Checking…":"Open dashboard →"}</button>{error&&<div className="adminError">{error}</div>}</section> :
    <>
      <div className="adminTopline"><span>Live operational snapshot</span><button onClick={load}>↻ Refresh</button></div>
      <section className="statGrid">{["extract","verify","send"].map(k=><div className="statCard" key={k}><span>{k==="extract"?"Extraction jobs":k==="verify"?"Verification jobs":"Send requests"}</span><b>{data.stats[k]||"0"}</b></div>)}</section>
      <section className="adminCard"><h2>Tool availability</h2><p>Turn public tools on or off. Changes are stored in Redis.</p>{Object.entries(names).map(([keyName,label])=><div className="settingRow" key={keyName}><span>{label}</span><button className={data.settings[keyName]==="false"?"off":"on"} onClick={()=>toggle(keyName,data.settings[keyName]==="false")}>{data.settings[keyName]==="false"?"Disabled":"Enabled"}</button></div>)}</section>
      <section className="adminCard"><h2>Recent activity</h2>{data.events.length?<div className="eventList">{data.events.map((e,i)=><div className="eventRow" key={i}><b>{e.type}</b><span>{e.at}</span><small>{Object.entries(e).filter(([k])=>!["type","at"].includes(k)).map(([k,v])=>`${k}: ${v}`).join(" · ")}</small></div>)}</div>:<p>No activity recorded yet.</p>}</section>
      {error&&<div className="adminError">{error}</div>}
    </>}
    <footer>EMAIL SHOP · ADMIN CONSOLE</footer>
  </main>;
}
