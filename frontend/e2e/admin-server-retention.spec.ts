import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { fixture, installFixtures } from './admin-fixtures';
import { installOwnerUpdates } from './owner-stream';

test('saved policy, preview, confirmation and pushed completion agree', async ({page}) => {
  const state = fixture('/admin/server-retention');
  const writes: Array<Record<string,unknown>> = [];
  await installFixtures(page,(path,body)=>{
    if (path==='/admin/server-retention') {
      if (body) { writes.push(body as Record<string,unknown>); state.policy=(body as {policy:unknown}).policy; state.revision='retention-fixture-v2'; }
      return {...state};
    }
    if (path==='/admin/server-retention/preview') return {revision:state.revision,observed_at:'2026-10-24T20:00:00Z',families:{auditlogs:{eligible:37,retained:12},adminaudit:{eligible:5,retained:4},quota:{eligible:9,retained:3},receipts:{eligible:2,retained:8}},history:{sessions:3,messages:5,note:'Live work and references are checked again before deletion.'}};
    if (path==='/admin/server-retention/run') {
      writes.push(body as Record<string,unknown>);
      state.run={id:(body as {client_request_id:string}).client_request_id,status:'running',counts:{}};
      return state.run as Record<string,unknown>;
    }
  });
  const emit=await installOwnerUpdates(page);
  await page.goto('/admin/settings#retention');
  const panel=page.locator('#retention'), periods=page.locator('#retention-periods'), now=page.locator('#retention-now');
  await expect(periods).toContainText('Audit 14 days · usage 7 days · ended sessions 24 hours');
  await periods.getByRole('button',{name:'Retention periods'}).click();
  await expect(periods.getByLabel('Audit history (days)')).toHaveValue('14');
  await periods.getByLabel('Audit history (days)').fill('10');
  // Only the stored periods decide what goes, so edited ones are not counted.
  await now.getByRole('button',{name:'Delete old history now'}).click();
  await expect(now).toContainText('Save or undo the changed periods first.');
  await expect(now.getByRole('table')).toHaveCount(0);
  await periods.getByRole('button',{name:'Save',exact:true}).click();
  // A shorter audit period asks first, with what the next pass deletes (D-5): audit records and admin events only.
  const shorten=page.getByRole('dialog',{name:'Shorten how long server history is kept?'});
  await expect(shorten).toContainText('deletes 42 records: 37 audit records, 5 admin events');
  await shorten.getByRole('button',{name:'Delete 42 and save'}).click();
  await expect(periods.getByRole('form').getByRole('status')).toHaveText('Saved');
  expect(writes[0]).toMatchObject({policy:{audit_days:10,history_hours:24,quota_days:7},expected_revision:'retention-fixture-v1'});
  await expect(now.getByRole('table')).toContainText('37');
  await now.getByRole('button',{name:'Delete old history…',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Delete old server history?'});
  await expect(dialog).toContainText('No backup is made.');
  await expect(dialog.getByRole('button',{name:'Cancel',exact:true})).toBeFocused();
  await dialog.getByRole('button',{name:'Delete old history',exact:true}).click();
  await expect(now.getByText(/Deleting old history: \d+ records? so far/)).toBeVisible();
  expect(writes[1]).toMatchObject({expected_revision:'retention-fixture-v2'});
  state.run={...(state.run as object),status:'completed',counts:{auditlogs:37,adminaudit:5},completed_at:'2026-10-24T20:01:00Z'};
  await emit('settings.changed',{key:'server_retention_run_v1'});
  await expect(now.getByText(/Last time: 42 records/)).toBeVisible();
  await panel.getByRole('button',{name:'Fixed periods'}).click();
  await expect(panel.locator('#retention-fixed')).toContainText('limited by size, not by age');
});

test('finished plans are kept by default; the operator turns on a day count and it saves',async({page})=>{
  const state = fixture('/admin/server-retention');
  const writes: Array<Record<string,unknown>> = [];
  await installFixtures(page,(path,body)=>{
    if (path==='/admin/server-retention') {
      if (body) { writes.push(body as Record<string,unknown>); state.policy=(body as {policy:unknown}).policy; state.revision='retention-fixture-v2'; }
      return {...state};
    }
  });
  await page.goto('/admin/settings#retention');
  const periods=page.locator('#retention-periods');
  await periods.getByRole('button',{name:'Retention periods'}).click();
  const toggle=periods.getByRole('switch',{name:'Delete finished plans automatically'});
  await expect(toggle).not.toBeChecked();
  await expect(periods.getByLabel('Finished plans (days after completion)')).toHaveCount(0);
  await expect(periods).toContainText('Finished plans are kept, with their journal and revisions.');
  await toggle.click();
  await periods.getByLabel('Finished plans (days after completion)').fill('90');
  await periods.getByRole('button',{name:'Save',exact:true}).click();
  await expect(periods.getByRole('form').getByRole('status')).toHaveText('Saved');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({policy:{audit_days:14,history_hours:24,quota_days:7,plan_days:90},expected_revision:'retention-fixture-v1'});
  // Turning it off again saves null, not a leftover day count.
  await toggle.click();
  await periods.getByRole('button',{name:'Save',exact:true}).click();
  await expect.poll(()=>writes.length).toBe(2);
  expect(writes[1]).toMatchObject({policy:{plan_days:null}});
  await expect(periods.getByRole('form').getByRole('status')).toHaveText('Saved');
});

test('failed saves keep the draft and mobile settings remain accessible',async({page})=>{
  await installFixtures(page);
  await page.route('**/admin/server-retention',route=>route.request().method()==='POST'
    ? route.fulfill({status:409,json:{status:'error',code:'retention_policy_changed',message:'Retention policy changed; reload the effective policy'}})
    : route.fulfill({json:{status:'ok',data:fixture('/admin/server-retention')}}));
  await page.setViewportSize({width:320,height:844});
  await page.goto('/admin/settings#retention');
  const periods=page.locator('#retention-periods');
  await periods.getByRole('button',{name:'Retention periods'}).click();
  await expect(periods.getByLabel('Audit history (days)')).toHaveValue('14');
  await periods.getByLabel('Audit history (days)').fill('9');
  await periods.getByRole('button',{name:'Save',exact:true}).click();
  const shorten=page.getByRole('dialog',{name:'Shorten how long server history is kept?'});
  await shorten.getByRole('button',{name:/save/i}).click();
  await expect(shorten.getByRole('alert')).toContainText('Retention policy changed');
  await shorten.getByRole('button',{name:'Cancel'}).click();
  await expect(periods.getByRole('alert')).toContainText('Retention policy changed');
  await expect(periods.getByLabel('Audit history (days)')).toHaveValue('9');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  const axe=await new AxeBuilder({page}).include('#retention').analyze();
  expect(axe.violations).toEqual([]);
  await page.screenshot({path:'test-results/server-retention-mobile.png',fullPage:true});
});

test('read-only dark desktop exposes limits without offering deletion',async({page})=>{
  await installFixtures(page,(path)=>{
    if(path==='/admin/auth/status')return {...fixture(path),roles:['viewer'],capabilities:['settings.read']};
    if(path==='/admin/theme')return {theme:'system'};
    if(path==='/admin/server-retention/preview')return {revision:'retention-fixture-v1',observed_at:'2026-10-24T20:00:00Z',families:{auditlogs:{eligible:12,retained:3}},history:{sessions:1,messages:2,note:'Protected records remain.'}};
  });
  await page.emulateMedia({colorScheme:'dark'});
  await page.addInitScript(()=>localStorage.setItem('codex.theme','dark'));
  await page.setViewportSize({width:1440,height:1080});
  await page.goto('/admin/settings#retention');
  const panel=page.locator('#retention');
  await panel.getByRole('button',{name:'Retention periods'}).click();
  await expect(panel.getByLabel('Audit history (days)')).toBeDisabled();
  await expect(panel.getByRole('switch',{name:'Automatic deletion'})).toBeDisabled();
  await panel.getByRole('button',{name:'Delete old history now'}).click();
  await expect(panel.getByRole('table')).toContainText('12');
  await expect(panel.getByRole('button',{name:'Delete old history…',exact:true})).toBeDisabled();
  await expect(page.locator('html')).toHaveClass(/dark/);
  const axe=await new AxeBuilder({page}).include('#retention').analyze();
  expect(axe.violations).toEqual([]);
  await panel.screenshot({path:'test-results/server-retention-desktop-dark.png'});
});
