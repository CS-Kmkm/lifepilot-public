import { test, expect } from "@playwright/test";
for (const width of [1440, 390, 360]) test(`persisted display settings, keyboard and sensitive Home/Search (${width}px)`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  const origin = new URL(test.info().project.use.baseURL!).origin;
  expect((await page.request.post('/api/auth/login',{data:{password:process.env.LIFEPILOT_TEST_PASSWORD??'lifepilot-local'},headers:{origin}})).status()).toBe(200);
  const before=await (await page.request.get('/api/lp2/settings')).json();
  const save=async(config:object)=>{const latest=await(await page.request.get('/api/lp2/settings')).json();const response=await page.request.post('/api/lp2/commands',{headers:{origin},data:{kind:'settings.save',payload:{operation_key:crypto.randomUUID(),expected_revision:latest.revision,config}}});expect(response.status(),await response.text()).toBe(200);};
  const tag=`settings-${width}-${crypto.randomUUID()}`;
  const domainOrder=['learning','work','wardrobe','household','exercise','sleep','food'];
  try {
    await save({...before.config,domain_order:domainOrder,pinned_domains:[],visible_domains:domainOrder.filter(d=>d!=='sleep'),home_work:true,home_health:true,search_work:true,search_health:true,external_ai_work:false});
    const create=await page.request.post('/api/lp2/commands',{headers:{origin},data:{kind:'activity.create',payload:{operation_key:crypto.randomUUID(),title:tag,domains:['work'],time:{kind:'duration',local_date:'2191-01-15',duration_minutes:45}}}});
    expect(create.status(),await create.text()).toBe(200);
    await page.goto('/settings');await expect(page.getByRole('heading',{name:'表示と許可の設定'})).toBeVisible();
    await page.getByLabel('仕事を固定',{exact:true}).check();await page.getByLabel('学習を固定',{exact:true}).check();
    await expect(page.getByLabel('運動を固定',{exact:true})).toBeDisabled();
    await page.getByLabel('仕事情報をホームに表示',{exact:true}).uncheck();await page.getByLabel('仕事情報を検索に表示',{exact:true}).uncheck();
    await page.getByLabel('仕事情報の外部AI利用を許可',{exact:true}).check();
    await page.getByRole('button',{name:'設定を保存',exact:true}).focus();await page.keyboard.press('Enter');
    await expect(page.getByText('設定を保存しました。',{exact:true})).toBeVisible();
    await page.reload();await expect(page.getByLabel('仕事情報をホームに表示',{exact:true})).not.toBeChecked();await expect(page.getByLabel('仕事情報の外部AI利用を許可',{exact:true})).toBeChecked();
    if(width<768)await page.getByRole('navigation',{name:'主な移動先'}).getByRole('button',{name:'メニュー',exact:true}).click();
    const menu=page.getByRole('navigation',{name:'メニュー',exact:true});
    const pinned=menu.locator('.lp2-nav-group').filter({has:page.getByText('固定した領域',{exact:true})});
    await expect(pinned.getByRole('link')).toHaveText(['仕事','学習']);
    const domains=menu.locator('.lp2-nav-group').filter({has:page.getByText('生活領域',{exact:true})});
    await expect(domains.getByRole('link')).toHaveText(['学習','仕事','衣服・所有物','日用品','家事','運動','食事']);
    await expect(menu.getByRole('link',{name:'睡眠・体調',exact:true})).toHaveCount(0);
    if(width<768)await page.keyboard.press('Escape');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
    await page.goto(`/search?q=${tag}`);await expect(page.getByText('条件に合う記録はありません。',{exact:true})).toBeVisible();
    await page.goto('/home?from=2191-01-15&to=2191-01-15&tz=Asia%2FTokyo');
    await expect(page.getByText('合算すると非表示の情報を含むため、ホームの時間・金銭・在庫の集計と確認件数は表示していません。未記録や0を意味しません。',{exact:true})).toBeVisible();
    await expect(page.getByText(tag,{exact:true})).toHaveCount(0);
    expect((await(await page.request.get('/api/lp2/settings')).json()).config).toMatchObject({pinned_domains:['work','learning'],home_work:false,search_work:false,external_ai_work:true});
  } finally { await save(before.config); }
});
