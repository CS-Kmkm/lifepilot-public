import {test,expect} from "@playwright/test";
import {randomUUID} from "node:crypto";
import {logIn} from "./login";

test("restoring while Settings is open resets stale webhook opt-in",async({page})=>{
  await logIn(page);
  const initial=await (await page.request.get("/api/state")).json();
  const invalid=await page.request.post("/api/commands",{headers:{Origin:new URL(page.url()).origin,"Content-Type":"application/json"},data:"null"});expect(invalid.status()).toBe(422);
  const bypass=await page.request.post("/api/commands",{headers:{Origin:new URL(page.url()).origin},data:{kind:"assistant.request",operation_key:randomUUID(),expected_version:initial.state.revision,payload:{raw_text:"合成の直接送信",provider:"local",model:"synthetic",consent_version:1}}});expect(bypass.status()).toBe(422);
  expect((await (await page.request.get("/api/state")).json()).state.revision).toBe(initial.state.revision);
  const response=await page.request.post("/api/commands",{headers:{Origin:new URL(page.url()).origin},data:{kind:"settings.update",operation_key:randomUUID(),expected_version:initial.state.revision,payload:{timezone:initial.state.timezone,notification_settings:{...initial.state.notification_settings,channel:"webhook",enabled:true,webhook_url:null}}}});
  expect(response.ok(),await response.text()).toBe(true);
  await page.reload();await page.getByRole("navigation",{name:"メインメニュー",exact:true}).getByRole("button",{name:"設定",exact:true}).click();
  await expect(page.getByRole("combobox",{name:"通知経路",exact:true})).toHaveValue("webhook");
  const enabled=page.getByRole("checkbox",{name:"この経路で朝の確認を有効にする",exact:true});await expect(enabled).toBeChecked();
  const bundle=await (await page.request.get("/api/export")).json();
  await page.locator('input[type="file"][accept="application/json,.json"]').setInputFiles({name:"synthetic-backup.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(bundle))});
  await page.getByRole("button",{name:"確認して復元",exact:true}).click();
  await expect(page.getByRole("combobox",{name:"通知経路",exact:true})).toHaveValue("local_preview");await expect(enabled).not.toBeChecked();
  await page.getByRole("button",{name:"設定を保存",exact:true}).click();
  const restored=await (await page.request.get("/api/state")).json();expect(restored.state.notification_settings).toMatchObject({channel:"local_preview",enabled:false,webhook_url:null});
});
