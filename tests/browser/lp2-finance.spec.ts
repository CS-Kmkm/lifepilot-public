import { expect, test, type Page } from "@playwright/test";
import { apiLogin } from "./login";
import type { FinanceResult, FinanceView } from "../../src/contracts/lp2-finance";
const tag=Math.random().toString(36).slice(2,8),day="2026-10-20";
type Fields=Record<string,unknown>;
const origin=()=>new URL(test.info().project.use.baseURL!).origin;
async function login(page:Page){await apiLogin(page,origin());}
async function command<T=FinanceResult>(page:Page,kind:string,payload:Fields):Promise<T>{const response=await page.request.post("/api/lp2/commands",{data:{kind,payload:{operation_key:crypto.randomUUID(),...payload}},headers:{origin:origin()}});expect(response.status(),await response.text()).toBe(200);return response.json();}
async function query(page:Page,kind:string,id?:string):Promise<FinanceView>{const response=await page.request.get(`/api/lp2/finance?kind=${kind}&status=all${id?`&id=${id}`:""}`);expect(response.status()).toBe(200);return response.json();}
async function choose(page:Page,selector:string,id:string){const select=page.locator(selector);for(let i=0;i<100;i++){if(await select.locator(`option[value="${id}"]`).count()){await select.selectOption(id);return;}const more=select.locator("xpath=../..").getByRole("button",{name:/の続きを読み込む/});if(await more.count()){const count=await select.locator("option").count();await Promise.all([page.waitForResponse(r=>r.url().includes("/api/lp2/finance?")&&r.url().includes("cursor=")),more.click()]);await expect.poll(()=>select.locator("option").count()).toBeGreaterThan(count);}else break;}throw new Error(`Choice ${id} not found`);}
test("legacy food spending links and Finance tab detours preserve period and Domain at desktop and mobile",async({page})=>{
  await login(page);
  const day="2166-02-15",view=`from=${day}&to=${day}&tz=Asia%2FTokyo&domains=food`;
  const before=await page.request.get(`/api/lp2/resources?${view}&limit=1`);expect(before.status()).toBe(200);
  const baseline=(await before.json()).money.dated.totals.total;
  const title=`食費往復 ${crypto.randomUUID()}`;
  await command(page,"purchase.create",{title,purchased_on:day,lines:[{name:title,unit:"個",product_kind:"material",quantity:1,amount:777,domains:["food"]}]});
  for(const width of [1440,360]){
    await page.setViewportSize({width,height:1000});
    await page.goto(`/domains/food?from=${day}&to=${day}&tz=Asia%2FTokyo`);
    await page.getByRole("navigation",{name:"食事の関連画面"}).getByRole("link",{name:"食費",exact:true}).click();
    await expect(page.getByRole("heading",{name:"お金",exact:true,level:1})).toBeVisible();
    await expect(page.getByTestId("money-dated-total")).toHaveText(`${(baseline+777).toLocaleString("ja-JP")}円`);
    const tabs=page.getByRole("navigation",{name:"お金",exact:true});
    await tabs.getByRole("link",{name:"口座と残高",exact:true}).click();
    await expect(page.getByRole("heading",{name:"お金",exact:true,level:1})).toBeVisible();
    await expect(tabs.getByRole("link",{name:"口座と残高",exact:true})).toHaveAttribute("aria-current","page");
    await tabs.getByRole("link",{name:"購入日で見る支出",exact:true}).click();
    await expect(page.getByTestId("money-dated-total")).toHaveText(`${(baseline+777).toLocaleString("ja-JP")}円`);
    const current=new URL(page.url());for(const [key,value] of new URLSearchParams(view))expect(current.searchParams.get(key),key).toBe(value);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  }
});
for(const width of [1440,360])test(`finance account and existing purchase partial payment at ${width}px`,async({page})=>{
  test.setTimeout(180000);await page.setViewportSize({width,height:1000});await login(page);
  await page.goto("/manage/money?f-kind=accounts");await page.getByRole("button",{name:"新しく記録",exact:true}).click();
  const name=`生活口座 ${tag} ${width}`;await page.getByLabel("口座名",{exact:true}).fill(name);await page.getByLabel("初期残高（円・不明なら空欄）",{exact:true}).fill("10000");await page.getByLabel("初期残高の基準日",{exact:true}).fill(day);await page.getByRole("button",{name:"口座を保存",exact:true}).click();await expect(page.getByTestId("finance-saved")).toContainText("保存しました");
  await page.getByRole("link",{name:"保存した記録を開く"}).click();await expect(page.getByRole("heading",{name,exact:true})).toBeVisible();const accountId=new URL(page.url()).searchParams.get("f-id")!;
  const purchase=await command<{transaction_id:string;purchase_id:string}>(page,"purchase.create",{title:`食材と洗剤 ${tag} ${width}`,purchased_on:day,lines:[{name:`食材 ${tag}`,unit:"個",product_kind:"material",quantity:1,amount:800,domains:["food"]},{name:`洗剤 ${tag}`,unit:"個",product_kind:"material",quantity:1,amount:200,domains:["household"]}]});
  const before=(await query(page,"transactions",purchase.transaction_id)).totals.spending;
  await page.goto(`/manage/money?f-kind=transactions&f-id=${purchase.transaction_id}`);await expect(page.getByRole("link",{name:"元の購入・明細と配分を見る"})).toBeVisible();await page.getByRole("button",{name:"口座と支払を関連付ける",exact:true}).click();
  await page.getByLabel("今回関連付ける額（円）",{exact:true}).fill("600");await page.getByLabel("支払日（不明なら空欄）",{exact:true}).fill("2026-10-21");await choose(page,"#finance-account",accountId);await page.getByTestId("finance-editor").getByRole("button",{name:"口座と支払を関連付ける",exact:true}).click();await expect(page.getByTestId("finance-saved")).toBeVisible();
  const after=await query(page,"transactions",purchase.transaction_id);expect(after.totals.spending).toBe(before);expect(after.items[0].posted_amount).toBe("600");expect((await query(page,"accounts",accountId)).items[0].balance).toBe("9400");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.getByRole("link",{name:"購入日で見る支出",exact:true}).click();await expect(page.getByRole("heading",{name:"お金",exact:true,level:1})).toBeVisible();await expect(page.getByTestId("money-dated-total")).toBeVisible();
});
test("finance bill partial matching and contract ending remain independent",async({page})=>{
  test.setTimeout(180000);await login(page);const contract=await command(page,"finance.contract.save",{expected_revisions:[],title:`契約 ${tag}`,state:"active"});
  const bill=await command(page,"finance.bill.save",{expected_revisions:contract.refs,title:`請求 ${tag}`,contract_id:contract.id,amount:1000,due_on:day,state:"open"});
  const expense=await command(page,"finance.transaction.create",{expected_revisions:[],title:`既存支出 ${tag}`,kind:"expense",amount:400,occurred_on:day,postings:[],allocations:[]});
  await page.goto(`/manage/money?f-kind=bills&f-id=${bill.id}`);await page.getByRole("button",{name:"既存の支出と照合",exact:true}).click();await page.getByLabel("今回関連付ける額（円）",{exact:true}).fill("400");await choose(page,"#finance-transaction",expense.id);await page.getByRole("button",{name:"請求と既存の支出を照合",exact:true}).click();await expect(page.getByTestId("finance-saved")).toBeVisible();await expect(page.getByText("600円 · 一部照合",{exact:true})).toBeVisible();
  const latest=await query(page,"contracts",contract.id);await command(page,"finance.contract.save",{expected_revisions:latest.refs,id:contract.id,title:`契約 ${tag}`,state:"ended"});const b=await query(page,"bills",bill.id);expect(b.items[0].state).toBe("open");expect(b.items[0].payment_state).toBe("partial");
});
test("finance response loss retries the same operation without a duplicate transaction",async({page})=>{
  await login(page);await page.goto("/manage/money?f-kind=transactions");await page.getByRole("button",{name:"支出を記録",exact:true}).click();await page.getByLabel("内容",{exact:true}).fill(`応答消失 ${tag}`);await page.getByLabel("金額（円）",{exact:true}).fill("123");
  const bodies:string[]=[];let lost=false;
  await page.route("**/api/lp2/commands",async route=>{bodies.push(route.request().postData()!);if(!lost){lost=true;const response=await route.fetch();expect(response.status()).toBe(200);await response.body();await route.abort("failed");}else await route.continue();});
  await page.getByTestId("finance-editor").getByRole("button",{name:"支出を記録",exact:true}).click();await expect(page.getByRole("button",{name:"同じ操作で再試行",exact:true})).toBeVisible();await expect(page.locator("#finance-title")).toBeDisabled();await page.getByRole("button",{name:"同じ操作で再試行",exact:true}).click();await expect(page.getByTestId("finance-saved")).toBeVisible();expect(bodies).toHaveLength(2);expect(bodies[0]).toBe(bodies[1]);
});

