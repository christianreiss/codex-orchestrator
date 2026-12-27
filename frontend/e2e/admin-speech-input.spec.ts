import { expect, test } from '@playwright/test';
import { fixture as adminFixture, SECTION_FIXTURES } from './admin-fixtures';
test('speech defaults and native limitations', async ({ page }) => {
  await page.route('**/admin/**', route => {
    if (!route.request().headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(route.request().url()).pathname;
    let body: unknown = SECTION_FIXTURES.has(path) ? adminFixture(path) : {};
    if(path === '/admin/auth/status') body={authenticated:true,enforced:true,user:{id:1,username:'operator',roles:['owner']},capabilities:['admin.read','settings.read','settings.manage']};
    if(path === '/admin/setup/status') body={setup_complete:true,critical_complete:true,checks:[],next_actions:[],wizard:{completed_at:'2026-11-12T00:00:00Z'}};
    if(path === '/admin/ws/info') body={enabled:false};
    if(path === '/admin/speech-input') body={engines:Object.fromEntries(['codex','claude','grok','kimi'].map(e=>[e,{enabled:true,global:true,override:null,supported:e!=='kimi',control:e==='claude'?'native':e==='grok'?'shortcut':'unavailable'}]))};
    return route.fulfill({json:body});
  });
  await page.goto('/admin/settings?group=terminal#speech-input');
  const area=page.locator('#speech-input');
  const row=(name:string)=>area.locator('[data-row]').filter({hasText:name});
  await expect(area.getByRole('combobox',{name:'Every engine'})).toHaveText('On');
  await expect(area.getByRole('combobox',{name:'Claude'})).toHaveText('Default (on)');
  await expect(area.getByRole('combobox',{name:'Grok'})).toHaveText('Default (on)');
  // Only the rows something reads keep a control; the others say why there is none.
  await expect(area.getByRole('combobox')).toHaveCount(3);
  await expect(row('Kimi')).toContainText('Not supported');
  await expect(row('Codex')).toContainText('Set in the client');
  for(const width of [1440,390]) {
    await page.setViewportSize({width,height:1000}); await area.screenshot({path:`test-results/speech-${width}.png`});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  }
});
