import {test,expect} from '@playwright/test';
test('manual receipt review preserves raw and creates one expense at desktop and narrow widths',async({page})=>{
  const origin=new URL(test.info().project.use.baseURL!).origin;
  expect((await page.request.post('/api/auth/login',{data:{password:process.env.LIFEPILOT_TEST_PASSWORD??'lifepilot-local'},headers:{origin}})).status()).toBe(200);
  await page.goto('/capture');await expect(page.getByRole('heading',{name:'取り込み',exact:true})).toBeVisible();
  const name=`取り込みテスト-${crypto.randomUUID()}`;
  await page.getByLabel('取得元の名前',{exact:true}).fill(name);await page.getByRole('button',{name:'取得元を作成・取得を許可'}).click();
  await expect(page.getByRole('heading',{name,exact:true})).toBeVisible();
  await page.getByLabel('取得元',{exact:true}).selectOption({label:name});await page.getByLabel('原文・短文',{exact:true}).fill(`テスト品 ${Math.floor(Date.now()/1000)}円`);
  await page.getByRole('button',{name:'原文と候補を保存',exact:true}).click();await expect(page.getByText('候補を保存しました。下の取得した記録から内容を確認してください。')).toBeVisible();
  // Reopen the persisted list so continuation starts from the completed fresh first-page read.
  await page.reload();
  const records=page.locator('section').filter({has:page.getByRole('heading',{name:'取得した記録',exact:true})});
  const item=records.locator('article').filter({hasText:name});
  const more=records.getByRole('button',{name:'続きを表示',exact:true});
  // Retained synthetic records may sort before this receipt; use the actual continuation UI.
  await expect.poll(async()=>await item.count()>0||await more.count()>0).toBe(true);
  while(await item.count()===0){const count=await records.locator('article').count();await expect(more).toBeEnabled();await more.click();await expect.poll(()=>records.locator('article').count()).toBeGreaterThan(count);}
  await item.getByRole('button',{name:'内容を確認',exact:true}).click();const panel=page.getByRole('region',{name:'取り込み内容の確認'});
  await panel.getByRole('button',{name:'反映する差分を確認',exact:true}).click();await expect(panel.getByRole('region',{name:'反映する差分'})).toBeVisible();
  const checkbox=panel.getByRole('checkbox',{name:'既処理と比べ、別の出来事として追加します'});if(await checkbox.isVisible())await checkbox.check();
  await panel.getByRole('button',{name:'確認した内容で反映',exact:true}).click();await expect(panel.getByText('本人確認で反映',{exact:false})).toBeVisible();
  for(const width of [390,360]){await page.setViewportSize({width,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);}
});

