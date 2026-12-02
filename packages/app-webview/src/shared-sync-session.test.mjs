import { test } from "node:test";
import assert from "node:assert/strict";
import { sharedSyncSession } from "./shared-sync-session.ts";

const origin = "https://qa.example.test";
const key = "sb-qa-auth-token";
const token = (login, version) => JSON.stringify({
  access_token: "a."+Buffer.from(JSON.stringify({sub:"qa",session_id:login})).toString("base64url")+"."+version,
  refresh_token: version, user:{id:"qa"}
});
function backing() {
  const values = new Map();
  return {getItem: k => values.get(k) ?? null, setItem:(k,v)=>{values.set(k,v);}, removeItem:k=>{values.delete(k);}};
}
function host() {
  let revision = 0;
  let session = null;
  return async message => {
    assert.equal(message.origin,origin);
    if (message.operation !== "read" && message.operation !== "renew") {
      if (message.revision !== (revision ? String(revision) : null)) return {status:"conflict"};
      revision++;
      session = message.operation === "remove" ? null : message.session;
    }
    return {status:"ready",session,revision:revision ? String(revision) : null};
  };
}
test("migrates the old session once, preserves auxiliary keys, and leaves a sign-out tombstone", async () => {
  const old = backing(), native = host();
  const login = token("first","one");
  old.setItem(key,login);
  const make = () => sharedSyncSession(origin,"production",old,native,()=>{throw Error("unneeded fetch");});
  const app = make();
  assert.equal(await app.storage.getItem(key),login);
  assert.equal(old.getItem(key),null);
  await app.storage.setItem(key+"-code-verifier","aux");
  assert.equal(old.getItem(key+"-code-verifier"),"aux");
  await app.storage.removeItem(key);
  old.setItem(key,login);
  assert.equal(await make().storage.getItem(key),null);
  assert.equal(old.getItem(key),null);
});
test("a suspended host cannot rewind a peer's rotation or remove a replacement login", async () => {
  const legacy=backing(), native=host();
  legacy.setItem(key,token("first","old"));
  const app=sharedSyncSession(origin,"production",legacy,native,()=>{throw Error("SDK rotated directly");});
  await app.storage.getItem(key);
  await native({origin,operation:"write",revision:"1",session:token("first","new")});
  await app.storage.setItem(key,token("first","old"));
  await assert.rejects(app.fetch(origin+"/auth/v1/token?grant_type=refresh_token",{method:"POST",body:JSON.stringify({refresh_token:"old"})}),/changed/);
  const renewed=await app.fetch(origin+"/auth/v1/token?grant_type=refresh_token",{method:"POST",body:JSON.stringify({refresh_token:"new"})});
  assert.equal((await renewed.json()).refresh_token,"new");
  await native({origin,operation:"write",revision:"2",session:token("second","next")});
  await assert.rejects(app.storage.removeItem(key),/changed/);
  assert.equal(await app.storage.getItem(key),token("second","next"));
});
test("an unavailable Keychain preserves the legacy copy until durable readback", async () => {
  const old=backing(), native=host(), login=token("one","token");
  old.setItem(key,login);
  const app=sharedSyncSession(origin,"production",old,m=>m.operation==="write"?{status:"unavailable"}:native(m),fetch);
  await assert.rejects(app.storage.getItem(key),/unavailable/);
  assert.equal(old.getItem(key),login);
});
test("builds without matching native configuration retain their existing SDK storage and refresh", async () => {
  const old=backing(),login=token("one","token");
  old.setItem(key,login);
  const app=sharedSyncSession(origin,"production",old,async()=>({status:"unsupported"}),async()=>new Response("ordinary refresh"));
  assert.equal(await app.storage.getItem(key),login);
  assert.equal(await (await app.fetch(origin+"/auth/v1/token?grant_type=refresh_token")).text(),"ordinary refresh");
});

test("unmigratable legacy data remains available to the SDK for normal recovery", async () => {
  const old = backing();
  old.setItem(key, "interrupted legacy value");
  const native = host();
  const app = sharedSyncSession(origin, "production", old,
    m => m.operation === "write" ? Promise.resolve({status:"invalid"}) : native(m), fetch);
  assert.equal(await app.storage.getItem(key), "interrupted legacy value");
  await app.storage.removeItem(key);
  assert.equal(old.getItem(key), null);
  const repaired = token("new","fresh");
  await app.storage.setItem(key, repaired);
  assert.equal(await sharedSyncSession(origin,"production",old,native,fetch).storage.getItem(key), repaired);
  assert.equal(old.getItem(key), null);
});

function sdkSession(version, lifetime, login = "22222222-2222-4222-8222-222222222222") {
  const id = "11111111-1111-4111-8111-111111111111";
  const exp = Math.floor(Date.now() / 1000) + lifetime;
  const part = object => Buffer.from(JSON.stringify(object)).toString("base64url");
  const access = part({alg:"HS256", typ:"JWT"}) + "." +
    part({iss:origin + "/auth/v1", sub:id, session_id:login, iat:exp - 3600, exp}) + ".fixture";
  return JSON.stringify({access_token:access, refresh_token:"fixture-" + version, token_type:"bearer",
    expires_in:3600, expires_at:exp, user:{id, aud:"authenticated", app_metadata:{}, user_metadata:{}}});
}

test("the Supabase SDK accepts its own native refresh and discards one superseded by a different login", async () => {
  const { createClient } = await import("@supabase/supabase-js");
  const native = host(), old = backing();
  old.setItem(key, sdkSession(0, -120));
  let calls = 0, replaceAfterRenew = false, replacementDue = false, logouts = 0;
  const replacement = sdkSession(9, 3600, "99999999-9999-4999-8999-999999999999");
  const port = async message => {
    if (message.operation === "renew") {
      replacementDue = replaceAfterRenew;
      return native({...message, operation:"write", session:sdkSession(++calls, 3600)});
    }
    if (message.operation === "read" && replacementDue) {
      replacementDue = false;
      const snapshot = await native(message);
      return native({...message, operation:"write", revision:snapshot.revision, session:replacement});
    }
    return native(message);
  };
  const shared = sharedSyncSession(origin, "production", old, port, async input => {
    assert.equal(new URL(String(input)).pathname, "/auth/v1/logout");
    logouts++;
    return new Response(null, {status:204});
  });
  let duringRefresh;
  const client = createClient(origin, "public-fixture", {
    auth:{storage:shared.storage, persistSession:true, autoRefreshToken:false, detectSessionInUrl:false},
    global:{fetch:async (...args) => {
      const response = await shared.fetch(...args);
      const reader = duringRefresh;
      duringRefresh = undefined;
      if (reader) await reader();
      return response;
    }},
  });
  try {
    const migrated = await client.auth.getSession();
    assert.ifError(migrated.error);
    assert.equal(migrated.data.session.refresh_token, "fixture-1");
    assert.equal(old.getItem(key), null);
    duringRefresh = async () => {
      const simultaneous = await client.auth.getSession();
      assert.ifError(simultaneous.error);
      assert.equal(simultaneous.data.session.refresh_token, "fixture-1");
    };
    const refreshed = await client.auth.refreshSession();
    assert.ifError(refreshed.error);
    assert.equal(refreshed.data.session.refresh_token, "fixture-2");
    replaceAfterRenew = true;
    const changed = await client.auth.refreshSession();
    assert.equal(changed.error?.status, 409);
    assert.equal((await client.auth.getSession()).data.session.refresh_token, "fixture-9");
    assert.equal((await client.auth.signOut({scope:"local"})).error, null);
    assert.equal(logouts, 1);
    assert.equal((await client.auth.getSession()).data.session, null);
  } finally {
    await client.auth.stopAutoRefresh();
  }
});
