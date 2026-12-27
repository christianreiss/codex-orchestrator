import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { installFixtures } from './admin-fixtures';
const engines = ['codex', 'claude', 'grok', 'kimi'] as const;
for (const width of [320, 390, 768, 1440, 1920]) for (const dark of [false, true]) {
  test(`RTK saving and accessible layout ${width} ${dark ? 'dark' : 'light'}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1024 });
    await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' });
    const policies = Object.fromEntries(engines.map(engine => [engine, { enabled: false, fleet: false, override: null, source: 'fleet', adapter_mode: engine === 'claude' ? 'hook' : 'instructions', policy_revision: 'rev-1' }]));
    const writes: unknown[] = [];
    await installFixtures(page, (path, body) => {
      if (path === '/admin/rtk') return { engines: policies };
      const engine = path.split('/').at(-1)!;
      if (path.startsWith('/admin/rtk/') && body) {
        writes.push(body);
        const enabled = (body as {enabled: boolean}).enabled;
        policies[engine] = { ...policies[engine], enabled, fleet: enabled };
        return policies[engine];
      }
      return undefined;
    });
    await page.goto('/admin/settings#rtk');
    const section = page.locator('#rtk');
    await expect(section.getByRole('heading', { name: 'Command output filtering' })).toBeVisible();
    for (const engine of engines) await expect(section.getByRole('switch', { name: `${engine} output filtering` })).toBeVisible();
    await section.getByRole('switch', { name: 'codex output filtering' }).click();
    await expect(section.getByRole('switch', { name: 'codex output filtering' })).toBeChecked();
    await expect(section.getByTestId('rtk-codex').getByRole('status')).toHaveText('Saved: Codex');
    await expect(section).toContainText('Applies to new sessions.');
    await expect(section.getByRole('switch', { name: 'claude output filtering' })).toHaveAccessibleDescription('Supported commands are condensed automatically.');
    expect(writes).toEqual([{ enabled: true }]);
    // How it works is no setting: it waits behind the group's info mark, reachable by keyboard.
    await expect(section.locator('[data-row]')).toHaveCount(engines.length);
    await section.getByRole('button', { name: 'About Command output filtering' }).focus();
    const how = page.getByRole('tooltip').filter({ hasText: 'rtk bypass <command>' });
    await expect(how).toContainText('--no-rtk'); await expect(how).toContainText('never collected here');
    await page.keyboard.press('Escape'); await expect(how).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).include('#rtk').analyze()).violations).toEqual([]);
    await page.screenshot({ fullPage: true, path: test.info().outputPath(`settings-${width}-${dark ? 'dark' : 'light'}.png`) });
  });
}
for (const dark of [false, true]) test(`RTK host inheritance, unavailable status and keyboard ${dark}`, async ({ page }) => {
  await page.setViewportSize({width: dark ? 390 : 1440, height:900});
  await page.emulateMedia({colorScheme:dark ? 'dark':'light'});
  const policies = Object.fromEntries(engines.map(engine => [engine, {enabled:true,fleet:true,override:null,source:'fleet',adapter_mode:'instructions',policy_revision:'r1',assigned:true,observation:engine === 'codex' ? {engine,ready:true,wrapper_version:'0.9.169',native_version:'test',rtk_version:'1.2.0',policy_revision:'old',observed_at:new Date().toISOString()}:null}]));
  const writes: unknown[] = [];
  await installFixtures(page,(path,body) => {
    if(path === '/admin/hosts/1/rtk') return {engines:policies};
    if(path.startsWith('/admin/hosts/1/rtk/') && body) {
      writes.push(body); const engine=path.split('/').at(-1)!;
      const enabled=(body as {enabled:boolean|null}).enabled;
      policies[engine]={...policies[engine],enabled:enabled ?? true,override:enabled,source:enabled === null ? 'fleet':'host'};
      return policies[engine];
    }
    return undefined;
  });
  await page.goto('/admin/hosts/1');
  // On a host it is one row that says what differs from the fleet; its name opens a row per engine.
  const section=page.locator('#host-rtk');
  await expect(section).toContainText('Fleet default');
  await section.getByRole('button',{name:'Command output filtering',exact:true}).click();
  await expect(section.getByTestId('rtk-codex')).toContainText('Previous policy reported; awaiting sync');
  // The version tells hosts apart; without a report the line says how to get one.
  await expect(section.getByTestId('rtk-codex')).toContainText('RTK 1.2.0');
  await expect(section.getByTestId('rtk-claude')).toContainText('Not reported. Run cxx sync on the host, then start a new session.');
  const select=section.getByRole('combobox',{name:'claude output filtering'});
  await select.focus(); await page.keyboard.press('Enter');
  await page.getByRole('option',{name:'Off',exact:true}).click();
  await expect(select).toHaveText('Off');
  await expect(section.getByTestId('rtk-claude')).toContainText('Off, set for this host');
  await expect(section.getByTestId('rtk-claude')).not.toContainText('cxx sync');
  await select.click(); await page.getByRole('option',{name:'Fleet default (on)',exact:true}).click();
  await expect(select).toHaveText('Fleet default (on)');
  await expect(section.getByTestId('rtk-claude')).toContainText('On, as the fleet');
  expect(writes).toEqual([{enabled:false},{enabled:null}]);
  expect((await new AxeBuilder({page}).include('#host-rtk').analyze()).violations).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({fullPage:true,path:test.info().outputPath(`host-${dark?'dark':'light'}.png`)});
});
test('RTK failed save retains requested change and reconciles before retry', async ({page}) => {
  const policies=Object.fromEntries(engines.map(engine=>[engine,{enabled:false,fleet:false,override:null,source:'fleet',policy_revision:null}]));
  await installFixtures(page,(path)=>path === '/admin/rtk'?{engines:policies}:undefined);
  await page.route('**/admin/rtk/codex', route=>route.fulfill({status:503,json:{status:'error',message:'Temporarily unavailable'}}));
  await page.goto('/admin/settings#rtk');
  const row=page.getByTestId('rtk-codex');
  await row.getByRole('switch').click();
  await expect(row.getByRole('alert')).toContainText('Not saved: Temporarily unavailable');
  await expect(row.getByRole('switch')).not.toBeChecked();
  await expect(row.getByRole('button',{name:'Try again'})).toBeEnabled();
});
test('RTK load failure provides recovery without claiming disabled', async ({page})=>{
  await installFixtures(page);
  await page.route('**/admin/rtk',route=>route.fulfill({status:503,json:{status:'error',message:'Policy store unavailable'}}));
  await page.goto('/admin/settings#rtk');
  await expect(page.locator('#rtk')).toContainText('Could not load output filtering: Policy store unavailable');
  await expect(page.locator('#rtk').getByRole('switch')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Retry output filtering'})).toBeVisible();
});
test('RTK offers no retry until authoritative reconciliation succeeds',async({page})=>{
 let failed=false;
 const policies=Object.fromEntries(engines.map(engine=>[engine,{enabled:false,fleet:false,override:null,source:'fleet',policy_revision:null}]));
 await installFixtures(page);
 await page.route('**/admin/rtk',route=>route.fulfill(failed ? {status:503,json:{status:'error',message:'Snapshot unavailable'}}:{json:{status:'ok',data:{engines:policies}}}));
 await page.route('**/admin/rtk/codex',route=>{failed=true;return route.fulfill({status:503,json:{status:'error',message:'Write unconfirmed'}});});
 await page.goto('/admin/settings#rtk');
 await page.getByTestId('rtk-codex').getByRole('switch').click();
 await expect(page.locator('#rtk')).toContainText('These values may be old; changes are paused.',{timeout:15000});
 await expect(page.getByTestId('rtk-codex').getByRole('button',{name:'Try again'})).toHaveCount(0);
 failed=false;
 await page.getByRole('button',{name:'Retry output filtering'}).click();
 await expect(page.getByTestId('rtk-codex').getByRole('button',{name:'Try again'})).toBeEnabled();
});
test('RTK external policy changes refresh through shared owner events', async ({page})=>{
 const {installOwnerUpdates}=await import('./owner-stream');
 let enabled=false;
 await installFixtures(page,(path)=>path === '/admin/rtk'?{engines:Object.fromEntries(engines.map(engine=>[engine,{enabled,fleet:enabled,override:null,source:'fleet',policy_revision:enabled?'r2':'r1'}]))}:undefined);
 const emit=await installOwnerUpdates(page);
 await page.goto('/admin/settings#rtk');
 const toggle=page.locator('#rtk').getByRole('switch',{name:'grok output filtering'});
 await expect(toggle).not.toBeChecked();
 enabled=true; await emit('settings.changed');
 await expect(toggle).toBeChecked();
});
test('RTK readiness ages locally while an idle host page remains open', async ({page})=>{
 await page.clock.install({time:new Date('2026-11-08T12:00:00Z')});
 const policies=Object.fromEntries(engines.map(engine=>[engine,{enabled:true,fleet:true,override:null,source:'fleet',adapter_mode:'instructions',policy_revision:'r1',assigned:true,observation:{engine,ready:true,wrapper_version:'x',native_version:'x',rtk_version:'1.2.0',policy_revision:'r1',observed_at:'2026-11-07T12:00:05Z'}}]));
 await installFixtures(page,(path)=>path === '/admin/hosts/1/rtk'?{engines:policies}:undefined);
 await page.goto('/admin/hosts/1');
 await page.getByTestId('host-rtk').getByRole('button',{name:'Command output filtering',exact:true}).click();
 const row=page.getByTestId('rtk-codex');
 await expect(row).toContainText('Guidance prepared at last report');
 await page.clock.runFor(30_000);
 await expect(row).toContainText('Report older than 24 hours; readiness unknown');
 await expect(row.getByRole('combobox',{name:'codex output filtering'})).toHaveAccessibleDescription(/On, as the fleet.*older than 24 hours/);
});
