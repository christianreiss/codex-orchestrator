import { expect, test, type Page } from '@playwright/test';
const stamp='2026-10-09T09:00:00Z';
async function fixture(page:Page, manage=true) {
 const writes:Array<{path:string;body:unknown}>=[];
 const worktree={worktree_id:'work1',worktree_path:'/work/repo/feature',username:'Beate',engine:'codex',branch:'feature',target_branch:'main',head_sha:'123abc',task:'Improve settings',declared_paths:['frontend/page.svelte'],agent_address_bound:true,heartbeat_at:stamp,expires_at:null,status:'uncertain',ownership_mode:'connection'};
 const lease={request_id:'merge1',worktree_id:'work1',target_branch:'main',verdict:'wait',decided_by:'policy',reason:'Another worker holds the lease',overlap:['frontend/page.svelte'],lease_expires_at:stamp,requested_at:stamp};
 const clone={clone_id:'clone1',host_id:1,fqdn:'host.example',repo_root:'/work/repo',remote_url:'ssh://git.example/repo.git',remote_key:'remote',last_seen_at:stamp,worktrees:[worktree],leases:[lease],recent:[{...lease,request_id:'past1',verdict:'deny',outcome:'denied',reason:'Paths overlap',model:'test-arbiter',completed_at:'2026-10-09T09:30:00Z'},{...lease,request_id:'past2',verdict:'allow',outcome:'merged',reason:'Free branch',model:'test-arbiter',completed_at:'2026-10-09T10:30:00Z',reported_outcome:'merged',reported_target_head_sha:'0123456789abcdef0123'}],stale:[{...worktree,worktree_id:'old1',username:'Former worker',status:'abandoned',last_seen_at:stamp,released_at:'2026-10-09T09:45:00Z'},{...worktree,worktree_id:'old2',username:'Done worker',status:'released',last_seen_at:stamp,released_at:'2026-10-09T11:00:00Z'}]};
 await page.route('**/admin/**',route=>{
  const req=route.request();if(!req.headers().accept?.includes('application/json'))return route.continue();
  const path=new URL(req.url()).pathname;
  const json=(body:unknown,status=200)=>route.fulfill({json:body,status});
  if(path==='/admin/auth/status')return json({authenticated:true,enforced:true,user:{id:1,username:'operator',roles:['owner']},capabilities:['admin.read','git_director.read',...(manage?['git_director.manage']:[])]});
  if(path==='/admin/setup/status')return json({setup_complete:true,critical_complete:true,checks:[],next_actions:[],wizard:{completed_at:stamp,dismissed_at:null}});
  if(path==='/admin/ws/info')return json({enabled:false});
  if(path==='/admin/git-director/state')return json({enabled:true,model:'test',clones:1,worktrees:1,updated_at:stamp});
  if(path==='/admin/git-director/commit-settings')return json({message_style:'short',ai_attribution:false});
  if(path==='/admin/git-director')return json({clones:[clone]});
  if(req.method()==='POST') {writes.push({path,body:req.postDataJSON()});if(path.endsWith('/release'))clone.worktrees=[];if(path.endsWith('/decide')){lease.verdict=req.postDataJSON().verdict;}return json(path.endsWith('/decide')?lease:{});}
  return json({});
 });
 return writes;
}
const options=(page:Page)=>page.getByRole('button',{name:'Git merges options',exact:true});
/** Merges, worktrees and history are tabs with an address of their own, at every width. */
const tab=(page:Page,name:string)=>page.getByRole('navigation',{name:'Git merges sections'}).getByRole('link',{name:new RegExp(`^${name}`)});
test('Merges first, linked tabs, search, details and operator decisions',async({page})=>{
 test.setTimeout(60_000);
 const writes=await fixture(page);
 await page.goto('/admin/git-director');
 await expect(tab(page,'Merges')).toHaveAttribute('aria-current','page');
 await expect(page.getByLabel('Message length', { exact: true })).toHaveCount(0);
 // The settings keep their address and sit in a side sheet over the open requests.
 await page.goto('/admin/git-director?view=settings');
 await expect(page.getByRole('dialog',{name:'Git merges options'}).getByLabel('Message length', { exact: true })).toBeVisible();
 await page.screenshot({path:test.info().outputPath('git-director-settings-desktop.png'),animations:'disabled'});
 await page.keyboard.press('Escape');
 await expect(page).not.toHaveURL(/view=settings/);
 await expect(page.getByLabel('Message length', { exact: true })).toHaveCount(0);
 await options(page).click();
 await expect(page.getByLabel('Message length', { exact: true })).toBeVisible();
 await page.keyboard.press('Escape');
 await expect(page.getByText('Improve settings',{exact:true})).toHaveCount(0);
 await tab(page,'Worktrees').click();
 await expect(page).toHaveURL(/view=worktrees/);
 const search=page.getByLabel('Search branches, agents, hosts');
 await search.fill('missing');await expect(page.getByText('Nothing matches “missing”')).toBeVisible();
 await search.fill('Beate');
 await expect(page.getByRole('row',{name:/Improve settings/})).toContainText('Beate');
 await page.getByRole('button',{name:'Improve settings'}).click();
 await expect(page.getByRole('dialog')).toContainText('/work/repo/feature');
 await expect(page.getByRole('dialog')).toContainText('frontend/page.svelte');
 await page.keyboard.press('Escape');
 await search.fill('');
 await tab(page,'Merges').click();
 // SvelteKit 3 writes the address a few milliseconds after the click; reload what it wrote. The search is gone for good.
 await expect(page).toHaveURL(/\/git-director$/);
 await page.reload();
 await expect(tab(page,'Merges')).toHaveAttribute('aria-current','page');
 await expect(page.getByRole('button',{name:'Allow anyway',exact:true})).toHaveCount(0);
 await expect(page.getByTestId('verdict')).toContainText('1 merge waits');
 await expect(page.getByRole('row',{name:/Another worker/})).toContainText('Waits');
 const merge=page.getByRole('button',{name:'feature → main'});
 await merge.click();
 await expect(page.getByRole('dialog')).toContainText('frontend/page.svelte');
 // Whatever widens what may happen asks once, and names who else is at it.
 await page.getByRole('button',{name:'Allow anyway',exact:true}).click();
 const allow=page.getByRole('dialog',{name:'Allow this merge anyway?'});
 await expect(allow).toContainText('feature may merge into main at once, although it was told to wait.');
 await expect(allow.getByRole('list',{name:'Files both change'})).toContainText('frontend/page.svelte');
 await allow.getByRole('button',{name:'Allow merge',exact:true}).click();
 await expect(page.getByRole('dialog')).toHaveCount(0);
 expect(writes[0]).toEqual({path:'/admin/git-director/requests/merge1/decide',body:{verdict:'allow'}});
 await expect(page.getByRole('row',{name:/feature → main/})).toContainText('May merge');
 await merge.click();
 await expect(page.getByRole('dialog')).toContainText('May merge');
 await expect(page.getByRole('button',{name:'Allow anyway',exact:true})).toHaveCount(0);
 await page.getByRole('button',{name:'Deny',exact:true}).click();
 const deny=page.getByRole('dialog',{name:'Deny this merge?'});
 await expect(deny).toContainText('The merge of feature into main ends here. The agent of Beate must stop merging.');
 await page.getByRole('button',{name:'Deny merge',exact:true}).click();
 await expect(page.getByRole('dialog')).toHaveCount(0);
 expect(writes[1].body).toEqual({verdict:'deny'});
 await tab(page,'History').click();
 // Newest first across decisions and registrations; the agent's report and ended registrations are listed.
 await expect(page.getByRole('row',{name:/Merged/})).toBeVisible();
 const entries=await page.getByRole('row').allInnerTexts();
 const order=['Done worker','01234567','Former worker','Denied'].map(t=>entries.findIndex(e=>e.includes(t)));
 expect(order.every(i=>i>=0)).toBe(true);expect([...order].sort((a,b)=>a-b)).toEqual(order);
 await page.getByRole('row',{name:/Released/}).getByRole('button').click();
 await expect(page.getByRole('dialog')).toContainText('Done worker');
 await expect(page.getByRole('dialog')).not.toContainText('$<');
 await page.keyboard.press('Escape');
 await page.getByRole('row',{name:/Denied/}).getByRole('button').click();
 await expect(page.getByRole('dialog')).toContainText('Paths overlap');
 await expect(page.getByRole('dialog')).toContainText('test-arbiter');
 await expect(page.getByRole('button',{name:'Allow anyway',exact:true})).toHaveCount(0);
 await page.keyboard.press('Escape');
 await page.getByRole('row',{name:/Session ended/}).getByRole('button').click();
 await expect(page.getByRole('dialog')).toContainText('Session ended');
 await page.keyboard.press('Escape');
 await tab(page,'Worktrees').click();
 await page.getByRole('button',{name:'Improve settings'}).click();
 await expect(page.getByRole('dialog')).toContainText('While its session is connected');
 await expect(page.getByRole('dialog')).toContainText('Owner disconnected');
 await page.getByRole('button',{name:'Release worktree',exact:true}).click();
 const release=page.getByRole('dialog',{name:'Release this worktree?'});
 await expect(release).toContainText('/work/repo/feature');
 await expect(release).toContainText('Its open merge requests are withdrawn');
 await release.getByRole('button',{name:'Release worktree',exact:true}).click();
 await expect(page.getByRole('dialog')).toHaveCount(0);
 await expect(page.getByText('No active worktrees')).toBeVisible();
 expect(writes[2].path).toBe('/admin/git-director/worktrees/work1/release');
});
test('several merges into one branch stand as its queue, and nobody is let past the one that may merge',async({page})=>{
 await fixture(page);
 const tree=(branch:string,username:string)=>({worktree_id:branch,worktree_path:`/work/repo/${branch}`,username,engine:'codex',branch,target_branch:'main',head_sha:'0123456789abcdef0123',task:`Work on ${branch}`,declared_paths:[],agent_address_bound:true,heartbeat_at:stamp,expires_at:null,status:'active',ownership_mode:'connection'});
 const ask=(branch:string,verdict:string,time:string,target_branch='main')=>({request_id:branch,worktree_id:branch,target_branch,verdict,decided_by:'policy',reason:verdict==='wait'?'Wait: another worktree holds the lease on this branch.':null,overlap:[],lease_expires_at:null,requested_at:`2026-10-09T${time}:00Z`});
 let leases=[ask('late','wait','09:30'),ask('early','wait','09:10'),ask('fix','allow','09:20'),ask('hotfix','allow','09:00','release')];
 await page.route('**/admin/git-director',route=>route.request().headers().accept?.includes('application/json')?route.fulfill({json:{clones:[{clone_id:'clone1',host_id:1,fqdn:'host.example',repo_root:'/work/repo',remote_url:null,remote_key:null,last_seen_at:stamp,worktrees:[tree('fix','Ada'),tree('early','Beate'),tree('late','Cleo'),tree('hotfix','Dora')],leases,stale:[],recent:[]}]}}):route.fallback());
 await page.goto('/admin/git-director');
 const queue=page.getByRole('list',{name:'Merges into main of repo'});
 await expect(queue.getByRole('listitem')).toHaveCount(3);
 await expect(queue.getByRole('listitem')).toContainText([/fix.*May merge.*Ada/s,/early.*Waits.*Beate/s,/late.*Waits.*Cleo/s]);
 await expect(queue.getByRole('listitem').first()).toHaveAttribute('aria-current','step');
 // A branch only one wants into stays a row.
 await expect(page.getByRole('row',{name:/hotfix → release/})).toContainText('May merge');
 // While one may merge the server refuses every other: the way there leads over that one. The whole line opens it, its words too.
 await queue.getByText('Beate',{exact:true}).click({force:true});
 const sheet=page.getByRole('dialog');
 await expect(sheet).toContainText('Waits for');
 await expect(sheet.getByRole('button',{name:'Deny',exact:true})).toBeVisible();
 await expect(sheet.getByRole('button',{name:'Allow anyway',exact:true})).toHaveCount(0);
 await sheet.getByRole('button',{name:'fix',exact:true}).click();
 await expect(page.getByRole('dialog',{name:'fix → main'})).toContainText('2 merges wait for it');
 await page.keyboard.press('Escape');
 // Once it is through, the next ones wait for nobody: now an operator may decide.
 leases=leases.filter(lease=>lease.request_id!=='fix');
 await page.setViewportSize({width:390,height:844});
 await page.reload();
 await expect(queue.getByRole('listitem')).toHaveCount(2);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
 await queue.getByRole('button',{name:'early → main'}).click();
 await expect(sheet.getByRole('button',{name:'Allow anyway',exact:true})).toBeVisible();
});
test('a refused decision stays in its question, and the next question starts without it',async({page})=>{
 const writes=await fixture(page);
 let refuse=true;
 await page.route('**/admin/git-director/requests/*/decide',route=>refuse?route.fulfill({status:409,json:{message:'The merge has ended'}}):route.fallback());
 await page.goto('/admin/git-director');
 await page.getByRole('button',{name:'feature → main'}).click();
 await page.getByRole('button',{name:'Allow anyway',exact:true}).click();
 const allow=page.getByRole('dialog',{name:'Allow this merge anyway?'});
 await allow.getByRole('button',{name:'Allow merge',exact:true}).click();
 await expect(allow.getByRole('alert')).toHaveText('Not saved: The merge has ended');
 await expect(page.getByRole('alert')).toHaveCount(1);
 await allow.getByRole('button',{name:'Cancel',exact:true}).click();
 await page.getByRole('button',{name:'Deny',exact:true}).click();
 const deny=page.getByRole('dialog',{name:'Deny this merge?'});
 await expect(deny).toBeVisible();
 await expect(deny.getByRole('alert')).toHaveCount(0);
 refuse=false;
 await deny.getByRole('button',{name:'Deny merge',exact:true}).click();
 await expect(page.getByRole('dialog')).toHaveCount(0);
 expect(writes.map(write=>write.body)).toEqual([{verdict:'deny'}]);
});
test('mobile views, read-only details, fallback view and empty states',async({page})=>{
 await page.setViewportSize({width:390,height:844});
 await fixture(page,false);
 await page.goto('/admin/git-director?tab=unknown');
 await expect(tab(page,'Merges')).toHaveAttribute('aria-current','page');
 for(const name of ['Merges','Worktrees','History']) await expect(tab(page,name)).toBeInViewport();
 await options(page).click();
 await expect(page.getByLabel('Message length', { exact: true })).toBeDisabled();
 await expect(page.getByRole('switch',{name:'Enable git merges'})).toBeDisabled();
 await expect(page.getByRole('dialog')).toContainText('git_director.manage');
 await page.screenshot({path:test.info().outputPath('git-director-settings-mobile.png'),animations:'disabled'});
 await page.keyboard.press('Escape');
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
 await tab(page,'Worktrees').click();
 await page.getByRole('button',{name:'Improve settings'}).click();
 await expect(page.getByRole('dialog')).toBeVisible();
 await expect.poll(async()=>Math.round((await page.getByRole('dialog').boundingBox())?.width ?? 0)).toBe(390);
 await expect(page.getByRole('button',{name:'Release worktree',exact:true})).toHaveCount(0);
 await expect(page.getByRole('dialog')).toContainText('git_director.manage');
 await page.keyboard.press('Escape');
 await page.route('**/admin/git-director',route=>route.request().headers().accept?.includes('application/json')?route.fulfill({json:{clones:[]}}):route.fallback());
 await page.reload();
 await expect(page.getByText('No active worktrees')).toBeVisible();
 await tab(page,'Merges').click();
 await expect(page.getByText('No open merge requests')).toBeVisible();
 await tab(page,'History').click();
 await expect(page.getByText('No history yet')).toBeVisible();
});
test('registry failures remain visible without blocking settings',async({page})=>{
 await fixture(page);
 await page.route('**/admin/git-director',route=>route.request().headers().accept?.includes('application/json')?route.fulfill({status:503,json:{status:'error',message:'Registry unavailable'}}):route.fallback());
 await page.goto('/admin/git-director?view=worktrees');
 await options(page).click();
 await expect(page.getByLabel('Message length', { exact: true })).toBeVisible();
 await page.keyboard.press('Escape');
 await expect(page.getByRole('alert')).toContainText('Registry unavailable');
 await expect(page.getByText('No active worktrees')).toHaveCount(0);
});

test('a module state that cannot be read is said beside the list, and Retry clears it',async({page})=>{
 await fixture(page);
 let down=true;
 await page.route('**/admin/git-director/state',route=>down?route.fulfill({status:503,json:{status:'error',message:'State unavailable'}}):route.fallback());
 await page.goto('/admin/git-director');
 await expect(page.getByRole('table',{name:'Merges'})).toBeVisible();
 await expect(page.getByRole('alert')).toContainText('Could not check whether merges are decided: State unavailable');
 await expect(page.getByText('Git merges are off')).toHaveCount(0);
 await options(page).click();
 await expect(page.getByRole('switch',{name:'Enable git merges'})).toBeDisabled();
 await page.keyboard.press('Escape');
 down=false;
 await page.getByRole('button',{name:'Retry git merges state'}).click();
 await expect(page.getByRole('alert')).toHaveCount(0);
});

test('registry access denial remains distinct from an outage',async({page})=>{
 await fixture(page);
 await page.route('**/admin/git-director',route=>route.request().headers().accept?.includes('application/json')?route.fulfill({status:403,json:{status:'error',message:'Registry access denied'}}):route.fallback());
 await page.goto('/admin/git-director?view=worktrees');
 await expect(page.getByRole('heading',{name:'No access',exact:true})).toBeVisible();
 await expect(page.getByText('No active worktrees')).toHaveCount(0);
 await options(page).click();
 await expect(page.getByLabel('Message length', { exact: true })).toBeVisible();
});

test('a tab clicked while the search is still being written opens it and keeps the search',async({page})=>{
 await fixture(page);
 await page.goto('/admin/git-director');
 await expect(page.getByRole('table',{name:'Merges'})).toBeVisible();
 const search=page.getByRole('textbox',{name:'Search branches, agents, hosts'});
 // Typing reaches the address after 200 ms: the clicks land shortly before, in and after that moment.
 for(const delay of [196,197,198,199,200,201,202]){
  const text=`f${delay}`;
  await tab(page,'Merges').click();
  await expect(tab(page,'Merges')).toHaveAttribute('aria-current','page');
  await search.evaluate((input:HTMLInputElement,[value,wait])=>{
   setTimeout(()=>[...document.querySelectorAll<HTMLAnchorElement>('nav a')].find((a)=>a.textContent?.includes('Worktrees'))!.click(),wait);
   input.value=value;
   input.dispatchEvent(new Event('input',{bubbles:true}));
  },[text,delay] as const);
  await expect(page).toHaveURL(new RegExp(`git-director\\?view=worktrees&q=${text}$`));
  await expect(tab(page,'Worktrees')).toHaveAttribute('aria-current','page');
 }
 // Back leads to the requests, still narrowed.
 await page.goBack();
 await expect(tab(page,'Merges')).toHaveAttribute('aria-current','page');
 await expect(page).toHaveURL(/git-director\?q=f202$/);
 await expect(search).toHaveValue('f202');
});
