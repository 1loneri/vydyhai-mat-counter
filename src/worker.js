const CHANNEL = "vydyhai_";
const ALLOWED = new Set(["an_avocado1", "lick0ver"]);
const REDIRECT = "https://vydyhai-mat-counter.katyavolodib.workers.dev/auth/callback";
const encoder = new TextEncoder();
const json = (data, status = 200) => Response.json(data, { status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
const html = (message, status = 200) => new Response('<!doctype html><meta charset="utf-8"><title>Twitch counter</title><p style="font:18px sans-serif">'+message+'</p>', { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
async function init(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS streams (stream_id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, count INTEGER NOT NULL DEFAULT 0)").run();
}
async function get(db, key) { const r = await db.prepare("SELECT value FROM config WHERE key=?").bind(key).first(); return r?.value || null; }
async function put(db, key, value) { await db.prepare("INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(key, String(value)).run(); }
async function twitchToken(env, grant, extra) {
  const params = new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID, client_secret: env.TWITCH_CLIENT_SECRET, grant_type: grant, ...extra });
  const r = await fetch("https://id.twitch.tv/oauth2/token", { method:"POST", body:params });
  const data = await r.json(); if (!r.ok) throw Error("Twitch token request failed: "+JSON.stringify(data)); return data;
}
async function api(env, token, endpoint, options={}) {
  const r = await fetch("https://api.twitch.tv/helix/"+endpoint, { ...options, headers: { "Client-ID":env.TWITCH_CLIENT_ID, Authorization:"Bearer "+token, "Content-Type":"application/json" } });
  const data = await r.json(); if (!r.ok) throw Error("Twitch API "+r.status+": "+JSON.stringify(data)); return data;
}
async function subscribe(env, appToken, type, version, condition) {
  return api(env, appToken, "eventsub/subscriptions", { method:"POST", body:JSON.stringify({ type, version, condition, transport:{ method:"webhook", callback:REDIRECT.replace("/auth/callback","/webhook"), secret:env.EVENTSUB_SECRET || env.TWITCH_CLIENT_SECRET } }) });
}
async function setup(env, userId) {
  const app = await twitchToken(env, "client_credentials");
  const users = await api(env, app.access_token, "users?login="+encodeURIComponent(CHANNEL));
  const broadcaster = users.data?.[0]?.id; if (!broadcaster) throw Error("Channel not found");
  await put(env.DB,"broadcaster_id",broadcaster);
  const items = [
    ["channel.chat.message","1",{ broadcaster_user_id:broadcaster, user_id:userId }],
    ["stream.online","1",{ broadcaster_user_id:broadcaster }],
    ["stream.offline","1",{ broadcaster_user_id:broadcaster }]
  ];
  const results=[];
  for(const [type,version,condition] of items) {
    try { await subscribe(env,app.access_token,type,version,condition); results.push(type+": ok"); }
    catch(e) { results.push(type+": "+e.message); }
  }
  await put(env.DB,"subscriptions",JSON.stringify(results));
  return results;
}
async function verify(req, raw, secret) {
  const id=req.headers.get("Twitch-Eventsub-Message-Id")||"";
  const ts=req.headers.get("Twitch-Eventsub-Message-Timestamp")||"";
  const sig=req.headers.get("Twitch-Eventsub-Message-Signature")||"";
  if(!id || !ts || !sig || Math.abs(Date.now()-Date.parse(ts))>600000) return false;
  const key=await crypto.subtle.importKey("raw",encoder.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const digest=new Uint8Array(await crypto.subtle.sign("HMAC",key,encoder.encode(id+ts+raw)));
  const expected="sha256="+Array.from(digest,x=>x.toString(16).padStart(2,"0")).join("");
  if(sig.length!==expected.length) return false;
  let diff=0; for(let i=0;i<sig.length;i++) diff|=sig.charCodeAt(i)^expected.charCodeAt(i);
  return diff===0;
}
async function active(db) {
  return db.prepare("SELECT stream_id, count FROM streams WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1").first();
}
async function syncLive(env) {
  const last=Number(await get(env.DB,"last_live_check")||0);
  if(Date.now()-last<30000) return;
  await put(env.DB,"last_live_check",Date.now());
  const broadcaster=await get(env.DB,"broadcaster_id");
  if(!broadcaster) return;
  const token=await twitchToken(env,"client_credentials");
  const streams=await api(env,token.access_token,"streams?user_id="+encodeURIComponent(broadcaster));
  const live=streams.data?.[0];
  if(live) {
    await env.DB.prepare("UPDATE streams SET ended_at=? WHERE ended_at IS NULL AND stream_id<>?").bind(new Date().toISOString(),live.id).run();
    await env.DB.prepare("INSERT OR IGNORE INTO streams(stream_id,started_at,count) VALUES(?,?,0)").bind(live.id,live.started_at||new Date().toISOString()).run();
  } else {
    await env.DB.prepare("UPDATE streams SET ended_at=? WHERE ended_at IS NULL").bind(new Date().toISOString()).run();
  }
}
export default {
  async fetch(request, env) {
    const url=new URL(request.url);
    if(request.method==="OPTIONS") return new Response(null,{headers:{"Access-Control-Allow-Origin":"*","Access-Control-Allow-Methods":"GET, POST, OPTIONS","Access-Control-Allow-Headers":"Content-Type"}});
    try {
      await init(env.DB);
      if(url.pathname==="/health") {
        const check=await env.DB.prepare("SELECT 1 AS ok").first();
        return json({worker:"ok",database:check?.ok===1?"ok":"error",twitch:await get(env.DB,"moderator_id")?"authorized":"not_configured",subscriptions:JSON.parse(await get(env.DB,"subscriptions")||"[]")});
      }
      if(url.pathname==="/auth/diagnostics") {
        const refresh=await get(env.DB,"moderator_refresh_token");
        if(!refresh) return json({error:"Moderator authorization missing"},400);
        const tokens=await twitchToken(env,"refresh_token",{refresh_token:refresh});
        if(tokens.refresh_token) await put(env.DB,"moderator_refresh_token",tokens.refresh_token);
        const validation=await fetch("https://id.twitch.tv/oauth2/validate",{headers:{Authorization:"OAuth "+tokens.access_token}});
        const info=await validation.json();
        if(!validation.ok) return json({error:"Token validation failed",status:validation.status},502);
        const broadcaster=await get(env.DB,"broadcaster_id");
        let moderatorStatus="unknown";
        if(broadcaster) {
          const res=await fetch("https://api.twitch.tv/helix/moderation/moderators?broadcaster_id="+encodeURIComponent(broadcaster)+"&user_id="+encodeURIComponent(info.user_id),{headers:{"Client-ID":env.TWITCH_CLIENT_ID,Authorization:"Bearer "+tokens.access_token}});
          moderatorStatus=res.ok?"confirmed_or_not_listed":"unverified_"+res.status;
        }
        return json({login:info.login,scopes:info.scopes||[],has_user_read_chat:(info.scopes||[]).includes("user:read:chat"),has_user_bot:(info.scopes||[]).includes("user:bot"),broadcaster_id_present:!!broadcaster,moderator_check:moderatorStatus,chat_subscription_status:JSON.parse(await get(env.DB,"subscriptions")||"[]").find(x=>x.startsWith("channel.chat.message"))||"not attempted"});
      }
      if(url.pathname==="/api/live-debug") {
        const broadcaster=await get(env.DB,"broadcaster_id");
        const last=await get(env.DB,"last_live_check");
        const current=await active(env.DB);
        let helix={status:"not_checked"};
        try {
          const app=await twitchToken(env,"client_credentials");
          const streams=await api(env,app.access_token,"streams?user_id="+encodeURIComponent(broadcaster||""));
          helix={status:"ok",live:!!streams.data?.length,stream_id:streams.data?.[0]?.id||null,login:streams.data?.[0]?.user_login||null};
        } catch(e) { helix={status:"error",message:e.message.replace(/access_token[^,}]*/gi,"[redacted]")}; }
        return json({broadcaster_id_present:!!broadcaster,last_check_seconds_ago:last?Math.round((Date.now()-Number(last))/1000):null,database_active_stream:current?.stream_id||null,helix});
      }
      if(url.pathname==="/api/state") {
        try { await syncLive(env); } catch(error) { console.error("Live sync failed",error.message); }
        const current=await active(env.DB);
        const best=await env.DB.prepare("SELECT MIN(count) AS best FROM streams WHERE ended_at IS NOT NULL").first();
        return json({count:current?.count??0,live:!!current,record:best?.best??null});
      }
      if(url.pathname==="/auth/start") {
        if(!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) return html("Cloudflare Twitch secrets are missing",503);
        const state=crypto.randomUUID()+crypto.randomUUID();
        const params=new URLSearchParams({client_id:env.TWITCH_CLIENT_ID,redirect_uri:REDIRECT,response_type:"code",scope:"user:read:chat user:bot",state,force_verify:"true"});
        return new Response(null,{status:302,headers:{Location:"https://id.twitch.tv/oauth2/authorize?"+params,"Set-Cookie":"twitch_oauth_state="+state+"; HttpOnly; Secure; SameSite=Lax; Max-Age=600; Path=/auth"}});
      }
      if(url.pathname==="/auth/callback") {
        const cookie=(request.headers.get("Cookie")||"").split(";").map(x=>x.trim()).find(x=>x.startsWith("twitch_oauth_state="))?.split("=")[1];
        if(!cookie || cookie!==url.searchParams.get("state") || !url.searchParams.get("code")) return html("OAuth state invalid or expired",403);
        const token=await twitchToken(env,"authorization_code",{code:url.searchParams.get("code"),redirect_uri:REDIRECT});
        const who=await api(env,token.access_token,"users");
        const user=who.data?.[0]; if(!user) throw Error("Cannot identify Twitch account");
        const existingModerator=await get(env.DB,"moderator_id");
        if(existingModerator && existingModerator!==user.id) return html("This counter is already linked to another moderator account.",403);
        await put(env.DB,"moderator_id",user.id);
        await put(env.DB,"moderator_refresh_token",token.refresh_token);
        const results=await setup(env,user.id);
        return html("Twitch authorized as "+user.display_name+".<pre>"+results.join("\n").replaceAll("<","&lt;")+"</pre>");
      }
      if(url.pathname==="/webhook" && request.method==="POST") {
        const raw=await request.text();
        if(!await verify(request,raw,env.EVENTSUB_SECRET || env.TWITCH_CLIENT_SECRET)) return new Response("Invalid signature",{status:403});
        const data=JSON.parse(raw);
        const kind=request.headers.get("Twitch-Eventsub-Message-Type");
        if(kind==="webhook_callback_verification") return new Response(data.challenge,{headers:{"Content-Type":"text/plain"}});
        if(kind==="revocation") return new Response("ok");
        if(kind!=="notification") return new Response("ok");
        const id=request.headers.get("Twitch-Eventsub-Message-Id");
        const duplicate=await get(env.DB,"event_"+id);
        if(duplicate) return new Response("ok");
        const type=data.subscription?.type, event=data.event||{};
        if(type==="stream.online") {
          await env.DB.prepare("UPDATE streams SET ended_at=? WHERE ended_at IS NULL AND stream_id<>?").bind(new Date().toISOString(),event.id).run();
          await env.DB.prepare("INSERT OR IGNORE INTO streams(stream_id,started_at,count) VALUES(?,?,0)").bind(event.id,event.started_at||new Date().toISOString()).run();
        } else if(type==="stream.offline") {
          await env.DB.prepare("UPDATE streams SET ended_at=? WHERE ended_at IS NULL").bind(new Date().toISOString()).run();
        } else if(type==="channel.chat.message" && ALLOWED.has((event.chatter_user_login||"").toLowerCase())) {
          const message=event.message?.text||"";
          const match=message.match(/^\s*(\d{1,7})\s+(.+)/s);
          if(match && /(?:нахуй|пизд|въеб|еба|бля|ху[йяие]|ёб|еб[аоуи])/iu.test(match[2])) {
            await syncLive(env);
            const current=await active(env.DB);
            if(current) await env.DB.prepare("UPDATE streams SET count=? WHERE stream_id=?").bind(Number(match[1]),current.stream_id).run();
          }
        }
        await put(env.DB,"event_"+id,Date.now());
        return new Response("ok");
      }
      return json({message:"Vydyhai counter backend",state:"/api/state",authorization:"/auth/start"});
    } catch(e) { return json({error:e.message},500); }
  }
};
