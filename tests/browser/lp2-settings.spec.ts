import { test, expect } from "@playwright/test";
import { apiLogin } from "./login";
for (const width of [1440, 390, 360]) test(`persisted display settings, keyboard and sensitive Home/Search (${width}px)`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  const origin = new URL(test.info().project.use.baseURL!).origin;
  await apiLogin(page,origin);
  const before=await (await page.request.get('/api/lp2/settings')).json();
  const save=async(config:object)=>{const latest=await(await page.request.get('/api/lp2/settings')).json();const response=await page.request.post('/api/lp2/commands',{headers:{origin},data:{kind:'settings.save',payload:{operation_key:crypto.randomUUID(),expected_revision:latest.revision,config}}});expect(response.status(),await response.text()).toBe(200);};
  const tag=`settings-${width}-${crypto.randomUUID()}`;
  const domainOrder=['learning','work','wardrobe','household','chores','exercise','sleep','food'];
  try {
    await save({...before.config,domain_order:domainOrder,pinned_domains:[],visible_domains:domainOrder.filter(d=>d!=='sleep'),home_work:true,home_health:true,search_work:true,search_health:true,external_ai_work:false});
    const create=await page.request.post('/api/lp2/commands',{headers:{origin},data:{kind:'activity.create',payload:{operation_key:crypto.randomUUID(),title:tag,domains:['work'],time:{kind:'duration',local_date:'2191-01-15',duration_minutes:45}}}});
    expect(create.status(),await create.text()).toBe(200);
    await page.goto('/settings');await expect(page.getByRole('heading',{name:'表示と許可',exact:true,level:1})).toBeVisible();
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
    // Chores (家事) is its own area: pinned and shown while household (日用品) is hidden, and Home opens the chores screen.
    await page.goto('/settings');
    await page.getByLabel('仕事を固定',{exact:true}).uncheck();await page.getByLabel('日用品をメニューに表示',{exact:true}).uncheck();await page.getByLabel('家事を固定',{exact:true}).check();
    // Home lists the areas only while it shows work information.
    await page.getByLabel('仕事情報をホームに表示',{exact:true}).check();
    await page.getByRole('button',{name:'設定を保存',exact:true}).click();await expect(page.getByText('設定を保存しました。',{exact:true})).toBeVisible();
    expect((await(await page.request.get('/api/lp2/settings')).json()).config).toMatchObject({pinned_domains:['learning','chores'],home_work:true,visible_domains:domainOrder.filter(d=>d!=='sleep'&&d!=='household')});
    await page.goto('/home?from=2191-01-15&to=2191-01-15&tz=Asia%2FTokyo');
    if(width<768)await page.getByRole('navigation',{name:'主な移動先'}).getByRole('button',{name:'メニュー',exact:true}).click();
    await expect(pinned.getByRole('link')).toHaveText(['学習','家事']);
    await expect(pinned.getByRole('link',{name:'家事',exact:true})).toHaveAttribute('href',/^\/domains\/chores(\?|$)/);
    await expect(domains.getByRole('link')).toHaveText(['学習','仕事','衣服・所有物','家事','運動','食事']);
    if(width<768)await page.keyboard.press('Escape');
    const homeAreas=page.locator('.lp2-domain-grid');
    await expect(homeAreas.locator('.lp2-domain-name')).toHaveText(['学習','仕事','衣服・所有物','家事','運動','食事']);
    await expect(homeAreas.getByRole('link',{name:/^家事/})).toHaveAttribute('href',/^\/domains\/chores(\?|$)/);
  } finally { await save(before.config); }
});
test("a new-format export shows its period and limits before a restore, which refuses a target with records", async ({ page }) => {
  const origin = new URL(test.info().project.use.baseURL!).origin;
  await apiLogin(page,origin);
  await page.goto('/settings');
  const panel = page.getByRole('region', { name: 'バックアップ（新形式）', exact: true });
  const downloaded = page.waitForEvent('download');
  await panel.getByRole('button', { name: '新形式で出力する', exact: true }).click();
  const file = await (await downloaded).path();
  await panel.getByLabel('復元するファイル', { exact: true }).setInputFiles(file);
  const preview = panel.getByTestId('backup-preview');
  await expect(preview.getByTestId('backup-exported-at')).toContainText('（UTC）');
  await expect(preview.getByTestId('backup-period')).toContainText('（記録を作った日）');
  await expect(preview.getByTestId('backup-count')).toContainText('件');
  await expect(preview.getByTestId('backup-limits')).toContainText('出力した時刻より後に消去・取消した情報も、このファイルから復元すると戻ります。');
  const restore = preview.getByRole('button', { name: 'このファイルから復元する', exact: true });
  await expect(restore).toBeDisabled();
  await preview.getByLabel('上の期間と注意点を確認しました').check();
  // The owner mapping is its own explicit confirmation, naming the file's source owner.
  await expect(restore).toBeDisabled();
  const owner = await preview.getByTestId('backup-source-owner').innerText();
  await preview.getByLabel(`出力元の所有者「${owner}」の記録を、いまログインしている所有者へ復元します`).check();
  await restore.click();
  // This synthetic owner already has records, so the restore is refused and nothing changes.
  await expect(panel.getByRole('alert')).toHaveText('記録がすでにあるため、復元していません。復元できるのは記録のない状態だけです。');
});
