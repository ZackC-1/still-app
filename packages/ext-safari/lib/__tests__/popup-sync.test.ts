import { describe, it, expect, vi } from "vitest";
import { popupSyncListener } from "../popup-sync.js";

describe("popup-initiated account sync", () => {
  const page = "safari-web-extension://test/popup.html";
  it("rejects content scripts, other pages, and other extensions before native work", () => {
    const sync = vi.fn();
    const listener = popupSyncListener("test", [page], sync, vi.fn());
    for (const [id, url] of [["test","https://youtube.com/"],["test",page + ".bak"],["other",page]]) {
      expect(listener({kind:"popupSettingsSync"}, {id, url}, vi.fn())).toBe(false);
    }
    expect(listener({kind:"reconcile"},{id:"test",url:page},vi.fn())).toBe(false);
    expect(sync).not.toHaveBeenCalled();
  });
  it("finishes an in-flight open and drains later edits even if the initiating page goes away", async () => {
    let release!: () => void;
    const sync = vi.fn().mockImplementationOnce(() => new Promise<void>(r => {release=r;})).mockResolvedValue(true);
    const reconcile = vi.fn().mockResolvedValue(undefined);
    const listener = popupSyncListener("test",[page],sync,reconcile);
    const message = {kind:"popupSettingsSync"};
    listener(message,{id:"test",url:page},()=>{});
    const finished = new Promise(resolve => listener(message,{id:"test",url:page},resolve));
    listener(message,{id:"test",url:page},()=>{});
    expect(sync).toHaveBeenCalledTimes(1);
    release();
    await finished;
    expect(sync).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
});
