import {test,expect} from '@playwright/test';
test('manual receipt review preserves raw and creates one expense at desktop and narrow widths',async({page})=>{
  const origin=new URL(test.info().project.use.baseURL!).origin;
  expect((await page.request.post('/api/auth/login',{data:{password:process.env.LIFEPILOT_TEST_PASSWORD??'lifepilot-local'},headers:{origin}})).status()).toBe(200);
  await page.goto('/capture');await expect(page.getByRole('heading',{name:'取り込み',exact:true})).toBeVisible();
  const name=`取り込みテスト-${crypto.randomUUID()}`;
  await page.getByLabel('取得元の名前',{exact:true}).fill(name);await page.getByRole('button',{name:'取得元を作成・取得を許可'}).click();
  // Wait for the save (the name field clears), then read the list fresh so no reload races the continuation below.
  await expect(page.getByLabel('取得元の名前',{exact:true})).toHaveValue('');await page.reload();
  // Retained synthetic sources may sort before this one: follow the sources' continuation until it can be chosen.
  const options=page.locator('#capture-source option'),created=options.filter({hasText:name}),moreSources=page.getByRole('button',{name:'取得元の続きを表示',exact:true});
  await expect.poll(async()=>await created.count()>0||await moreSources.count()>0).toBe(true);
  while(await created.count()===0){await expect(moreSources).toBeEnabled();const shown=await options.count();await moreSources.click();await expect.poll(async()=>await created.count()>0||await options.count()>shown).toBe(true);}
  await expect(created).toHaveCount(1);
  await page.getByLabel('取得元',{exact:true}).selectOption({label:name});await page.getByLabel('原文・短文',{exact:true}).fill(`テスト品 ${Math.floor(Date.now()/1000)}円`);
  await page.getByRole('button',{name:'原文と候補を保存',exact:true}).click();await expect(page.getByText('候補を保存しました。「確認待ち」で内容を確認してください。')).toBeVisible();
  // Capture keeps no review list: the person moves to the review queue (/records/review), which reads the list fresh.
  await expect(page.getByRole('heading',{name:'取得した記録',exact:true})).toHaveCount(0);
  await page.getByTestId('capture-review-link').click();
  await expect(page).toHaveURL(url=>url.pathname==='/records/review');await expect(page.getByRole('heading',{name:'確認待ち',level:1,exact:true})).toBeVisible();
  const records=page.getByRole('region',{name:'確認待ちの記録',exact:true});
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

for(const width of [1440,360])test(`the review queue at /records/review lists waiting items only and keeps every received item as history (${width}px)`,async({page})=>{
  await page.setViewportSize({width,height:900});
  const origin=new URL(test.info().project.use.baseURL!).origin;
  expect((await page.request.post('/api/auth/login',{data:{password:process.env.LIFEPILOT_TEST_PASSWORD??'lifepilot-local'},headers:{origin}})).status()).toBe(200);
  const command=async<T,>(kind:string,payload:Record<string,unknown>)=>{const r=await page.request.post('/api/lp2/commands',{data:{kind,payload:{operation_key:crypto.randomUUID(),...payload}},headers:{origin}});expect(r.status(),`${kind}: ${await r.text()}`).toBe(200);return r.json() as Promise<T>;};
  const tag=crypto.randomUUID().slice(0,8);
  const c=await command<{id:string}>('ingestion.connection.save',{expected_revisions:[],name:`確認待ち-${tag}`,method:'synthetic',authorized:true,auto_apply:false,external_send:false});
  const receive=(title:string)=>command<{id:string;refs:{type:string;id:string;revision:number}[]}>('ingestion.receive',{expected_revisions:[],connection_id:c.id,external_id:null,source_revision:null,raw_text:title,observed_on:null,candidate:{kind:'purchase',content:{title,purchased_on:null,lines:[{name:title,unit:'個',product_kind:'material',quantity:1,amount:100,domains:[],stock_effect:'none'}]}}});
  const waiting=`待っている購入 ${tag}`,stopped=`中止した購入 ${tag}`;
  await receive(waiting);const rejected=await receive(stopped);
  await command('ingestion.reject',{source_item_id:rejected.id,expected_revisions:rejected.refs});
  // Capture links to the queue; the queue is its own menu destination.
  await page.goto('/capture');
  await expect(page.getByRole('heading',{name:'取得した記録',exact:true})).toHaveCount(0);
  await expect(page.getByTestId('capture-review-link')).toContainText('確認待ちを開く（');
  await page.getByTestId('capture-review-link').click();
  await expect(page).toHaveURL(url=>url.pathname==='/records/review');
  await expect(page.getByRole('heading',{name:'確認待ち',level:1,exact:true})).toBeVisible();
  /** Every title in a list, following its continuation to the end. */
  const titles=async(list:ReturnType<typeof page.locator>)=>{const more=list.getByRole('button',{name:'続きを表示',exact:true});await expect(list.getByText('読み込み中…')).toHaveCount(0);while(await more.count()){const count=await list.locator('article').count();await more.click();await expect.poll(()=>list.locator('article').count()).toBeGreaterThan(count);}return list.locator('article h3').allTextContents();};
  const queueRegion=page.getByRole('region',{name:'確認待ちの記録',exact:true});
  const queue=await titles(queueRegion);
  expect(queue).toContain(waiting);expect(queue).not.toContain(stopped);
  // The open item is part of the URL: Reload keeps it open, and closing it removes it from the URL.
  await queueRegion.locator('article').filter({hasText:waiting}).getByRole('button',{name:'内容を確認',exact:true}).click();
  await expect(page).toHaveURL(url=>url.pathname==='/records/review'&&!!url.searchParams.get('source'));
  const panel=page.getByRole('region',{name:'取り込み内容の確認'});
  const lineName=panel.getByLabel('品目 1 の名前',{exact:true});
  await expect(lineName).toHaveValue(waiting);
  await page.reload();await expect(lineName).toHaveValue(waiting);
  await panel.getByRole('button',{name:'閉じる',exact:true}).click();
  await expect(page).toHaveURL(url=>url.pathname==='/records/review'&&!url.searchParams.has('source'));await expect(panel).toHaveCount(0);
  const history=page.locator('details').filter({hasText:'取得した記録すべて'});
  await history.locator('summary').click();
  const all=await titles(history);
  expect(all).toContain(waiting);expect(all).toContain(stopped);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
});
for(const width of [1440,360])test(`source permissions are managed at /settings/connections and a stopped source cannot be chosen for capture (${width}px)`,async({page})=>{
  await page.setViewportSize({width,height:900});
  const origin=new URL(test.info().project.use.baseURL!).origin;
  expect((await page.request.post('/api/auth/login',{data:{password:process.env.LIFEPILOT_TEST_PASSWORD??'lifepilot-local'},headers:{origin}})).status()).toBe(200);
  const name=`許可テスト-${crypto.randomUUID().slice(0,8)}`;
  const created=await page.request.post('/api/lp2/commands',{data:{kind:'ingestion.connection.save',payload:{operation_key:crypto.randomUUID(),expected_revisions:[],name,method:'manual',authorized:true,auto_apply:false,external_send:false}},headers:{origin}});
  expect(created.status(),await created.text()).toBe(200);
  // Capture links to the management page.
  await page.goto('/capture');await page.getByTestId('capture-connections-link').click();
  await expect(page).toHaveURL(url=>url.pathname==='/settings/connections');await expect(page.getByRole('heading',{name:'取得元と許可',level:1,exact:true})).toBeVisible();
  const list=page.getByRole('region',{name:'取得元の一覧',exact:true}),card=list.locator('article').filter({has:page.getByRole('heading',{name,exact:true})}),more=list.getByRole('button',{name:'取得元の続きを表示',exact:true});
  await expect.poll(async()=>await card.count()>0||await more.count()>0).toBe(true);
  while(await card.count()===0){const shown=await list.locator('article').count();await more.click();await expect.poll(async()=>await card.count()>0||await list.locator('article').count()>shown).toBe(true);}
  await expect(card.getByTestId('source-coverage')).toContainText('取り込んだ原文 0件');
  await card.getByRole('button',{name:'取得・反映を停止',exact:true}).click();
  // The acted-on source becomes the selected one, so it stays in view while the list reads again.
  const chosen=page.getByRole('region',{name:'選んだ取得元',exact:true}).locator('article').filter({has:page.getByRole('heading',{name,exact:true})});
  await expect(page).toHaveURL(url=>url.searchParams.has('source'));await expect(chosen).toContainText('停止・再認可待ち');
  const stoppedAt=page.url();
  // A stopped source is not offered for capture; re-authorizing it brings it back.
  const offered=async()=>{await page.goto('/capture');const options=page.locator('#capture-source option'),moreSources=page.getByRole('button',{name:'取得元の続きを表示',exact:true});
    // Other synthetic sources always exist: wait for the first page before counting, then read every page.
    await expect.poll(()=>options.count()).toBeGreaterThan(1);while(await moreSources.count()){const shown=await options.count();await moreSources.click();await expect.poll(()=>options.count()).toBeGreaterThan(shown);}return options.filter({hasText:name}).count();};
  expect(await offered()).toBe(0);
  // The selected source is part of the URL: opening it again shows the same source first.
  await page.goto(stoppedAt);
  await chosen.getByRole('button',{name:'再認可する',exact:true}).click();await expect(chosen).toContainText('取得許可あり');
  // A second action in the same card is sent too.
  await chosen.getByRole('button',{name:'限定規則の自動反映を許可',exact:true}).click();await expect(chosen.getByRole('button',{name:'自動反映を停止',exact:true})).toBeVisible();
  expect(await offered()).toBe(1);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
});
