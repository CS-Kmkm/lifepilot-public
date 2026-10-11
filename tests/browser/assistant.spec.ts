import {test,expect} from "@playwright/test";
import {logIn} from "./login";

test("hosted ChatGPT setup stays disabled without authorization and keeps mobile layout usable",async({page})=>{
  await logIn(page);await page.setViewportSize({width:375,height:800});
  await page.locator(".lp-mobile-extra").getByRole("button",{name:"次の一歩",exact:true}).click();
  await page.getByLabel("会話の接続先").selectOption("chatgpt");
  await expect(page.getByText("ChatGPT接続は準備中です。利用可能になったらここから接続できます。",{exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"ChatGPTで続ける",exact:true})).toBeDisabled();
  await expect(page.getByRole("button",{name:"相談して候補を作る",exact:true})).toBeDisabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});

test("new feature pages can be opened from mobile navigation",async({page})=>{
  await logIn(page);await page.setViewportSize({width:375,height:800});
  for(const [label,heading] of [["健康・運動","健康・運動"],["目標・管理","目標と管理の負担"],["次の一歩","次の一歩を相談"]]){
    await page.locator(".lp-mobile-extra").getByRole("button",{name:label,exact:true}).click();
    await expect(page.getByRole("heading",{name:heading,level:2,exact:true})).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
    await page.evaluate(()=>window.scrollTo(0,document.documentElement.scrollHeight));
    await expect.poll(()=>page.evaluate(()=>document.querySelector(".lp-content-footer")!.getBoundingClientRect().bottom<=document.querySelector(".lp-mobile-extra")!.getBoundingClientRect().top)).toBe(true);
  }
});
test("task conversation shows exact candidate before applying, retains result and permits deleting conversation",async({page})=>{
  await logIn(page);const title=`合成A0 ${Date.now()}`;
  const snapshot=async()=>(await page.request.get("/api/state")).json();
  await page.getByRole("navigation",{name:"メインメニュー",exact:true}).getByRole("button",{name:"次の一歩",exact:true}).click();
  await expect(page.getByRole("heading",{name:"次の一歩を相談",exact:true})).toBeVisible();
  const grant=page.getByRole("button",{name:"会話の許可を保存",exact:true});
  if(await grant.isVisible()){await page.getByLabel("この接続先・モデルと送信範囲、利用条件を確認し、会話の送信を許可する").check();await grant.click();await expect(grant).toHaveCount(0);}
  await page.getByLabel("相談・状況の変化").fill(title);await page.getByRole("button",{name:"相談して候補を作る",exact:true}).click();
  await expect(page.getByText("合成応答：まず用紙を探せます。",{exact:true})).toBeVisible();
  await expect(page.getByRole("heading",{name:"既存の操作で確認した変更の全体",exact:true})).toBeVisible();
  expect((await snapshot()).state.tasks.some((t:{title:string})=>t.title===title)).toBe(false);
  await page.getByRole("button",{name:"この差分を確認して適用",exact:true}).click();
  await expect(page.getByText("適用済み。訂正・Undoはタスクや設定画面から行えます。",{exact:true})).toBeVisible();
  expect((await snapshot()).state.tasks.filter((t:{title:string})=>t.title===title)).toHaveLength(1);
  page.once("dialog",d=>d.accept());await page.getByRole("button",{name:"相談と候補を削除",exact:true}).click();
  await expect(page.getByText("合成応答：まず用紙を探せます。",{exact:true})).toHaveCount(0);
  expect((await snapshot()).state.tasks.filter((t:{title:string})=>t.title===title)).toHaveLength(1);
  await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});
