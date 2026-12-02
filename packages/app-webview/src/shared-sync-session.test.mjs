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
