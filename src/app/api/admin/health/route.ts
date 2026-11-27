import { NextRequest,NextResponse } from "next/server";
export async function GET(req:NextRequest){
 const key=req.headers.get("x-admin-key");
 if(!process.env.ADMIN_KEY||key!==process.env.ADMIN_KEY)return NextResponse.json({error:"Unauthorized"},{status:401});
 return NextResponse.json({status:"ok",mailConfigured:Boolean(process.env.RESEND_API_KEY&&process.env.MAIL_FROM),message:"Admin health check. Add persistent monitoring and audit logs before production."});
}