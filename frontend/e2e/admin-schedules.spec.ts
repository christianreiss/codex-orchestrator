import { expect, test, type Page } from '@playwright/test';
const target='agent:11111111-1111-4111-8111-111111111111';
const id='22222222-2222-4222-8222-222222222222';
async function fixture(page:Page, manage=true) {
 const calls:Array<{method:string;body:any}>=[];
 let schedule:any=null;
 await page.route('**/admin/**',route=>{
  const req=route.request(); if(!req.headers().accept?.includes('application/json')) return route.continue();
  const path=new URL(req.url()).pathname;
  const json=(body:unknown,status=200)=>route.fulfill({status,json:body});
  if(path==='/admin/auth/status') return json({authenticated:true,enforced:true,user:{id:1,username:'operator',roles:['owner']},capabilities:['admin.read','agent_messaging.read',...(manage?['agent_messaging.manage']:[])]});
  if(path==='/admin/setup/status')return json({setup_complete:true,critical_complete:true,checks:[],next_actions:[],wizard:{completed_at:new Date().toISOString(),dismissed_at:null}});
  if(path==='/admin/ws/info')return json({enabled:false});
  if(path==='/admin/agent-messaging/addresses')return json({addresses:[{id:target.slice(6),address:target,name:'Beate',alias:'Review agent',engine:'codex',username:'ada',fqdn:'host.example',host_id:1}]});
  if(path==='/admin/schedules' && req.method()==='GET')return json({schedules:schedule?[schedule]:[],next_cursor:null});
  if(path==='/admin/schedules' && req.method()==='POST') {
   const body=req.postDataJSON();calls.push({method:req.method(),body});schedule={...body,id,version:1,next_due_at:'2026-10-08T12:05:00Z',created_by:'admin:1',updated_by:'admin:1'};return json({schedule,runs:[]});
  }
  if(path==='/admin/schedules/'+id && req.method()==='GET')return json({schedule,runs:[{id:'run',due_at:'2026-10-08T12:00:00Z',status:'capacity_wait',recovery_count:1,last_error:'schedule_capacity',next_attempt_at:'2026-10-08T12:05:00Z'}]});
  if(path==='/admin/schedules/'+id && req.method()==='PATCH') {const body=req.postDataJSON();calls.push({method:req.method(),body});schedule={...schedule,...body,version:(schedule?.version ?? body.version)+1};return json({schedule,runs:[]});}
  if(path==='/admin/schedules/'+id && req.method()==='DELETE'){calls.push({method:req.method(),body:req.postDataJSON()});schedule=null;return json({deleted:true});}
  return json({});
 });
 return calls;
}
test('create, inspect, pause, edit and delete an explicit persistent interval',async({page})=>{
 const calls=await fixture(page);
 await page.goto('/admin/schedules');
 await expect(page.getByRole('heading',{name:'Wake-ups',exact:true})).toBeVisible();
 await page.getByRole('button',{name:'Create schedule'}).click();
 await page.getByText('Recovery and resume limits',{exact:true}).click();
 await expect(page.getByRole('checkbox',{name:/Persistent recovery/})).not.toBeChecked();
 await page.getByLabel('Name',{exact:true}).fill('Continue review');
 await page.getByRole('combobox',{name:'Target agent'}).click();
 await page.getByRole('combobox',{name:'Search agents'}).fill('Beate');
 await page.getByRole('option',{name:/Beate/}).click();
 await page.getByLabel('Prompt',{exact:true}).fill('Continue the task');
 await page.getByRole('checkbox',{name:/Persistent recovery/}).check();
 await page.getByLabel('Progress timeout in seconds').fill('120');
 await page.getByLabel('Maximum recovery attempts (empty means unlimited)').fill('3');
 await page.getByRole('button',{name:'Save schedule',exact:true}).click();
 await expect(page.getByRole('cell',{name:/^Continue review/})).toBeVisible();
 expect(calls[0].body).toMatchObject({kind:'interval',interval_minutes:5,persistent:true,progress_timeout_seconds:120,max_recovery_attempts:3,timezone:'Europe/Berlin',target});
 await expect(page.getByRole('dialog')).not.toBeVisible();
 await page.screenshot({path:test.info().outputPath('wake-cron-desktop-list.png'),animations:'disabled'});
 await page.getByRole('button',{name:'Actions for Continue review'}).click();
 await page.getByRole('menuitem',{name:'View',exact:true}).click();
 await expect(page.getByText('Waiting for capacity · task: unknown · 1 recovery so far')).toBeVisible();
 await expect.poll(async()=>Math.round((await page.getByRole('dialog').boundingBox())?.width ?? 0)).toBe(576);
 await page.screenshot({path:test.info().outputPath('wake-cron-desktop-panel.png'),animations:'disabled'});
 await page.keyboard.press('Escape');
 await page.getByRole('button',{name:'Actions for Continue review'}).click();
 await page.getByRole('menuitem',{name:'Pause',exact:true}).click();
 await expect(page.getByText('Paused',{exact:true})).toBeVisible();
 expect(calls[1].body).toEqual({version:1,enabled:false});
 await page.getByRole('button',{name:'Actions for Continue review'}).click();
 await page.getByRole('menuitem',{name:'View',exact:true}).click();
 await page.getByRole('button',{name:'Edit',exact:true}).click();
 await page.getByLabel('Name',{exact:true}).fill('Updated review');
 await page.getByRole('button',{name:'Save schedule',exact:true}).click();
 await expect(page.getByRole('cell',{name:/^Updated review/})).toBeVisible();
 expect(calls[2].body.version).toBe(2);
 await page.getByRole('button',{name:'Actions for Updated review'}).click();
 await page.getByRole('menuitem',{name:'Delete schedule',exact:true}).click();
 await page.getByRole('dialog').getByRole('button',{name:'Delete schedule',exact:true}).click();
 await expect(page.getByText('No timed wake-ups yet')).toBeVisible();
 expect(calls[3]).toEqual({method:'DELETE',body:{version:3}});
});
test('read-only users have no scheduling mutations on mobile',async({page})=>{
 await page.setViewportSize({width:390,height:844});await fixture(page,false);await page.goto('/admin/schedules');
 await expect(page.getByRole('heading',{name:'Wake-ups',exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:'Create schedule'})).toHaveCount(0);
});

test('name search, keyboard selection, mobile panel and failed save retain inputs',async({page})=>{
 await page.setViewportSize({width:390,height:844});
 await fixture(page);
 await page.route('**/admin/schedules',route=>route.request().method()==='POST' ? route.fulfill({status:409,json:{error:{message:'Version conflict'}}}) : route.fallback());
 await page.goto('/admin/schedules');
 const create=page.getByRole('button',{name:'Create schedule'});
 await create.click();
 const panel=page.getByRole('dialog');
 await expect(panel).toBeVisible();
 await expect.poll(async()=>Math.round((await panel.boundingBox())?.width ?? 0)).toBe(390);
 await page.getByText('Recovery and resume limits',{exact:true}).click();
 await expect(page.getByLabel('Progress timeout in seconds')).toHaveCount(0);
 await page.getByLabel('Name',{exact:true}).fill('Mobile review');
 await page.getByRole('combobox',{name:'Target agent'}).click();
 const search=page.getByRole('combobox',{name:'Search agents'});
 await search.fill('no-such-agent');
 await expect(page.getByText('No matching agents.')).toBeVisible();
 await search.fill('host.example');
 await expect(page.getByRole('option',{name:/Beate/})).toBeVisible();
 await search.fill('Review agent');
 await search.press('ArrowDown');
 await search.press('Enter');
 await expect(page.getByRole('combobox',{name:'Target agent'})).toContainText('Beate');
 await page.getByLabel('Prompt',{exact:true}).fill('Continue review');
 await page.getByRole('button',{name:'Save schedule',exact:true}).click();
 await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
 await expect(panel).toBeVisible();
 await expect(page.getByLabel('Name',{exact:true})).toHaveValue('Mobile review');
 await page.screenshot({path:test.info().outputPath('wake-cron-mobile.png')});
 page.once('dialog', prompt => prompt.dismiss());
 await page.keyboard.press('Escape');
 await expect(page.getByLabel('Name',{exact:true})).toHaveValue('Mobile review');
 page.once('dialog', prompt => prompt.accept());
 await page.keyboard.press('Escape');
 await expect(panel).not.toBeVisible();
 await expect(create).toBeFocused();
});

test('unknown stored targets remain editable without changing their address',async({page})=>{
 const calls=await fixture(page);
 const unknown='agent:33333333-3333-4333-8333-333333333333';
 const schedule={id,version:4,name:'Legacy target',target:unknown,prompt:'Continue',kind:'interval',interval_minutes:5,timezone:'Europe/Berlin',persistent:false,enabled:true,next_due_at:null};
 await page.route('**/admin/schedules',route=>route.request().method()==='GET' && route.request().headers().accept?.includes('application/json') ? route.fulfill({json:{schedules:[schedule],next_cursor:null}}) : route.fallback());
 await page.route('**/admin/schedules/'+id,route=>route.request().method()==='GET' && route.request().headers().accept?.includes('application/json') ? route.fulfill({json:{schedule,runs:[]}}) : route.fallback());
 await page.goto('/admin/schedules');
 await expect(page.getByRole('cell',{name:unknown,exact:true})).toBeVisible();
 await page.getByRole('button',{name:'Actions for Legacy target'}).click();
 await page.getByRole('menuitem',{name:'View',exact:true}).click();
 await page.getByRole('button',{name:'Edit',exact:true}).click();
 await expect(page.getByRole('combobox',{name:'Target agent'})).toContainText(unknown);
 await page.getByRole('button',{name:'Save schedule',exact:true}).click();
 await expect(page.getByRole('dialog')).not.toBeVisible();
 expect(calls[0].body).toMatchObject({target:unknown,version:4,persistent:false});
});

test('wake-ups paused because their agent is gone are hidden until All is chosen',async({page})=>{
 await fixture(page);
 await page.route(url=>url.pathname==='/admin/schedules',route=>route.request().method()==='GET'&&route.request().headers().accept?.includes('application/json')?route.fulfill({json:{next_cursor:null,schedules:[
  {id:'a',name:'Live review',target,kind:'interval',at:null,cron:null,interval_minutes:5,timezone:'Europe/Berlin',enabled:true,persistent:false,progress_timeout_seconds:null,pause_reason:null,version:1,next_due_at:'2026-10-20T12:05:00Z',created_by:'admin:1',updated_by:'admin:1'},
  {id:'b',name:'Dead review',target,kind:'interval',at:null,cron:null,interval_minutes:5,timezone:'Europe/Berlin',enabled:false,persistent:false,progress_timeout_seconds:null,pause_reason:'agent_gone',version:2,next_due_at:null,created_by:'admin:1',updated_by:'system:sweep'}]}}):route.fallback());
 await page.goto('/admin/schedules');
 await expect(page.getByRole('cell',{name:/^Live review/})).toBeVisible();
 await expect(page.getByRole('cell',{name:/^Dead review/})).toHaveCount(0);
 await page.getByRole('button',{name:/All \(1 retired\)/}).click();
 await expect(page.getByRole('cell',{name:/^Dead review/})).toBeVisible();
 await expect(page.getByText('Agent gone for 24 h or more')).toBeVisible();
});

test('the agent list is capped to the window height and scrolls inside it',async({page})=>{
 await fixture(page);
 const addresses=Array.from({length:14},(_,n)=>{const uuid='00000000-0000-4000-8000-'+String(n).padStart(12,'0');return {id:uuid,address:'agent:'+uuid,name:'Agent '+n,alias:null,engine:'codex',username:'operator',fqdn:'host.example',host_id:1};});
 await page.route('**/admin/agent-messaging/addresses',route=>route.request().headers().accept?.includes('application/json')?route.fulfill({json:{addresses}}):route.fallback());
 await page.setViewportSize({width:1280,height:360});
 await page.goto('/admin/schedules');
 await page.getByRole('button',{name:'Create schedule'}).click();
 await page.getByRole('combobox',{name:'Target agent'}).click();
 await expect(page.getByRole('option')).toHaveCount(14);
 const inWindow=(selector:string)=>page.locator(selector).evaluate(el=>{const box=el.getBoundingClientRect();return box.top>=0&&box.bottom<=innerHeight;});
 await expect.poll(()=>inWindow('[data-popover-content] [role=listbox]')).toBe(true);
 const last=page.getByRole('option',{name:/Agent 13/});
 await last.scrollIntoViewIfNeeded();
 await expect(last).toBeInViewport({ratio:1});
});

const wake=(over:Record<string,unknown>)=>({id:'a',name:'Review',target,kind:'interval',at:null,cron:null,interval_minutes:5,timezone:'Europe/Berlin',enabled:true,persistent:true,progress_timeout_seconds:60,pause_reason:null,version:1,next_due_at:'2026-10-20T12:05:00Z',created_by:'admin:1',updated_by:'admin:1',last_run:null,...over});
async function listing(page:Page,schedules:unknown[],messagingEnabled=true){
 await page.route(url=>url.pathname==='/admin/agent-messaging/state',route=>route.fulfill({json:{enabled:messagingEnabled}}));
 await page.route(url=>url.pathname==='/admin/schedules',route=>route.request().method()==='GET'&&route.request().headers().accept?.includes('application/json')?route.fulfill({json:{next_cursor:null,schedules}}):route.fallback());
}

test('a wake-up stopped by its configuration or its recovery limit says so in the list, with the remedy, and comes first',async({page})=>{
 await fixture(page);
 await listing(page,[
  wake({id:'a',name:'Fine one'}),
  wake({id:'b',name:'No daemon',last_run:{status:'blocked',reason:'schedule_host_not_persistent',at:'2026-10-20T12:00:00Z'}}),
  wake({id:'c',name:'Gave up',enabled:false,pause_reason:'recovery_limit_reached',last_run:{status:'blocked',reason:'recovery_limit_reached',at:'2026-10-20T12:00:00Z'}}),
 ]);
 await page.goto('/admin/schedules');
 await expect(page.getByRole('cell',{name:/^Fine one/})).toBeVisible();
 const names=await page.getByRole('cell').filter({hasText:/^(Fine one|No daemon|Gave up)/}).allInnerTexts();
 expect(names.map(n=>n.split('\n')[0])).toEqual(['No daemon','Gave up','Fine one']);
 await expect(page.getByText('Host has no resident daemon for this user')).toBeVisible();
 await expect(page.getByRole('link',{name:'Open host'})).toHaveAttribute('href',/hosts\/1$/);
 await expect(page.getByRole('button',{name:'Enable again'})).toBeVisible();
});

test('with Messaging off, wake-ups say nothing fires and no next wake is shown',async({page})=>{
 await fixture(page);
 await listing(page,[wake({})],false);
 await page.goto('/admin/schedules');
 await expect(page.getByText('Wake-ups do not fire while Messaging is off')).toBeVisible();
 await expect(page.getByText('Not while Messaging is off')).toBeVisible();
});
