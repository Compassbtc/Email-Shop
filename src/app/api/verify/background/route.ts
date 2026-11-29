import { NextRequest, NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getRedis, isToolEnabled } from "@/lib/limits";
import { guard } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const KEY = "email-shop:verify:job:";
const TTL = 60 * 60 * 24 * 7;
const BATCH = 100;

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 30);
  if (blocked) return blocked;
  if (!(await isToolEnabled("verifier"))) return NextResponse.json({error:"Email Verifier is temporarily disabled."},{status:503});
  const redis = getRedis();
  if (!redis) return NextResponse.json({error:"Background verification storage is not configured."},{status:503});
  try {
    const body = await req.json();
    const context = getCloudflareContext();
    const queue = (context.env as any).VERIFICATION_QUEUE;
    if (!queue) return NextResponse.json({error:"Verification queue is not connected to this Worker yet."},{status:503});
    if (body.action === "start") {
      if (!Array.isArray(body.emails) || body.emails.length < 1 || body.emails.length > 100000) return NextResponse.json({error:"Submit between 1 and 100,000 email addresses."},{status:400});
      const emails = [...new Set(body.emails.map((v:unknown)=>String(v).trim().toLowerCase()).filter((v:string)=>v.length<=254))];
      if (!emails.length) return NextResponse.json({error:"No usable email addresses were supplied."},{status:400});
      const jobId = crypto.randomUUID();
      const state = {id:jobId,status:"queued",total:emails.length,checked:0,valid:[],invalid:[],unconfirmed:[],emails,completedBatches:[],createdAt:Date.now(),updatedAt:Date.now()};
      await redis.set(KEY+jobId,state,{ex:TTL});
      try {
        const messages=[];\n        for(let start=0;start<emails.length;start+=BATCH) messages.push({body:{jobId,start,emails:emails.slice(start,start+BATCH),attempt:0}});\n        for(let offset=0;offset<messages.length;offset+=100) await queue.sendBatch(messages.slice(offset,offset+100));
      } catch(error) {
        await redis.set(KEY+jobId,{...state,status:"paused",error:"Queue publishing failed. Resume to retry.",updatedAt:Date.now()},{ex:TTL});
        throw error;
      }
      return NextResponse.json({jobId,status:"queued",total:emails.length});
    }
    const jobId = typeof body.jobId==="string"?body.jobId:"";
    if(!/^[0-9a-f-]{36}$/i.test(jobId)) return NextResponse.json({error:"A valid verification job ID is required."},{status:400});
    const state = await redis.get<any>(KEY+jobId);
    if(!state) return NextResponse.json({error:"Verification job was not found or has expired."},{status:404});
    if(body.action==="status") return NextResponse.json({...state,emails:undefined,results:undefined,validEmails:state.status==="completed"?(state.results||[]).filter((r:any)=>r.status==="domain_accepts_mail").map((r:any)=>r.email):undefined});
    if(body.action==="pause") {
      if(state.status==="completed"||state.status==="cancelled") return NextResponse.json({error:"This job cannot be paused."},{status:409});
      await redis.set(KEY+jobId,{...state,status:"paused",updatedAt:Date.now()},{ex:TTL});
      return NextResponse.json({jobId,status:"paused"});
    }
    if(body.action==="cancel") {
      await redis.set(KEY+jobId,{...state,status:"cancelled",updatedAt:Date.now()},{ex:TTL});
      return NextResponse.json({jobId,status:"cancelled"});
    }
    if(body.action==="resume") {
      if(state.status==="completed"||state.status==="cancelled") return NextResponse.json({error:"This job cannot be resumed."},{status:409});
      const done=new Set(state.completedBatches||[]);
      await redis.set(KEY+jobId,{...state,status:"queued",updatedAt:Date.now()},{ex:TTL});
      const messages=[];\n      for(let start=0;start<state.emails.length;start+=BATCH) if(!done.has(start)) messages.push({body:{jobId,start,emails:state.emails.slice(start,start+BATCH),attempt:0}});\n      for(let offset=0;offset<messages.length;offset+=100) await queue.sendBatch(messages.slice(offset,offset+100));
      return NextResponse.json({jobId,status:"queued"});
    }
    return NextResponse.json({error:"Unsupported action."},{status:400});
  } catch(error) {
    console.error("Background verification API error",error);
    return NextResponse.json({error:error instanceof Error?error.message:"Background verification request failed."},{status:500});
  }
}
