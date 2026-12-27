import { ownerStream } from "./owner-stream";
import { reportText } from "../src/lib/components/workflows/report-text";
import { expect, test, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures, serializeAttributesRaw } from "./admin-fixtures";
import { definition, document, run, NOW, RUN_ID, WORKFLOW_ID, ROOM_ID, AGENT_ID, workflowFixture } from "./workflow-fixtures";

async function fixtures(page: Page) {
  const current = structuredClone(definition), report = structuredClone(run);
  const state = { enabled: true, denied: false, fail: false, empty: false, conflict: false, dropPrepare: false, dropConfirm: false, prepared: false, calls: [] as { path: string; body: Record<string,unknown> }[], errors: [] as string[], sockets: [] as WebSocketRoute[] };
  const receipts = new Map<string, unknown>();
  // Firefox reports a module it was still fetching in the background when the test opened the next address.
  page.on("pageerror",e=>{if(!e.message.startsWith("error loading dynamically imported module"))state.errors.push(e.message);});
  await installFixtures(page);
  await page.routeWebSocket("**/workflow-ws",socket=>{ ownerStream(socket); state.sockets.push(socket); });
  await page.route(/\/admin\/workflow-(?:definitions|runs)(?:\/|\?|$)/, async route => {
    if (!route.request().headers().accept?.includes("application/json")) return route.fallback();
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    const json=(data: unknown,status=200)=>route.fulfill({status,json:data});
    let body:Record<string,unknown>={};try{body=req.postDataJSON();}catch{}
    if (req.method()==="POST") state.calls.push({path,body});
    if (state.denied) return json({status:"error",message:"Requires workflows.read",required_capability:"workflows.read"},403);
    if (state.fail && req.method()==="GET") return json({status:"error",message:"Workflow storage unavailable"},503);
    if (path.endsWith("/state")) {if(req.method()==="POST") state.enabled=Boolean(body.enabled);return json({enabled:state.enabled});}
    if (path==="/admin/workflow-definitions") {if(req.method()==="POST")return json({...current,...body,version:1});return json({enabled:state.enabled,items:state.empty||url.searchParams.get("search")==="absent"?[]:[{...current,title:current.document.title,summary:current.document.summary}],next_cursor:null});}
    if (path.endsWith("/revise")) {if(state.conflict)return json({status:"error",code:"workflow_version_conflict",message:"Head changed to version 3"},409);Object.assign(current,{...body,version:current.version+1});return json(current);}
    if (path==="/admin/workflow-runs") {
      if(req.method()==="POST") {state.prepared=true;report.status="pending";report.coordinator=null;report.members=[];report.evaluation=null;report.outcome=null;report.inputs=body.inputs as Record<string,unknown>;report.title=String(body.title);report.summary="";report.results={};report.criteria=[];report.started_at=null;report.finished_at=null;report.preparation={phase:"clarifying",revision:1,notes:"",questions:[],summary:null,confirmation:null};report.tasks=report.tasks.map(t=>({...t,status:"pending",attempt_no:0}));if(state.dropPrepare){state.dropPrepare=false;return route.abort("failed");}return json(report);}
      return json({enabled:state.enabled,items:state.empty?[]:[report],next_cursor:null});
    }
    if(path.endsWith("/control")){
      const receipt=receipts.get(String(body.client_request_id));if(receipt)return json(receipt);
      if(report.preparation){
        if(body.expected_run_version!==report.version)return json({status:"error",code:"workflow_run_version_conflict",message:"Run revision changed"},409);
        const p=report.preparation;
        if(body.action==="configure"){report.inputs=(body.inputs as Record<string,unknown>)??report.inputs;report.title=String(body.title??report.title);p.questions=(body.questions as typeof p.questions)??p.questions;p.revision++;p.phase="clarifying";p.summary=null;p.confirmation=null;}
        if(body.action==="present_summary"){p.revision++;p.notes=String(body.notes??"");p.summary={revision:p.revision,title:report.title,goal:document.goal.statement,inputs:structuredClone(report.inputs),questions:structuredClone(p.questions),tasks:structuredClone(document.tasks),notes:p.notes};p.phase="awaiting_confirmation";p.confirmation=null;}
        if(body.action==="confirm_summary"){p.phase="ready";p.confirmation={summary_revision:Number(body.summary_revision),actor:{kind:"admin",id:"1"},time:report.updated_at,channel:"web",user_confirmation:"Confirmed in the workflow review",start_notification:report.coordinator ? {status:"queued",message_id:"start-message",address_id:report.coordinator.address_id} : {status:"not_queued",reason:"no_coordinator"}};}
        report.version++;const result=structuredClone(report);receipts.set(String(body.client_request_id),result);
        if(state.dropConfirm&&body.action==="confirm_summary"){state.dropConfirm=false;return route.abort("failed");}return json(result);
      }
      Object.assign(report,{version:report.version+1,status:body.action==="pause"?"paused":body.action==="resume"?"running":report.status});return json(report);}
    if(path.startsWith("/admin/workflow-runs/")&&!path.endsWith("/events")&&!path.includes("/tasks/"))return json({...report,enabled:state.enabled,next_cursor:null});
    const data=workflowFixture(path);
    if(path.startsWith("/admin/workflow-definitions/")&&!path.endsWith("/versions")&&!path.includes("/versions/"))return json({...current,enabled:state.enabled});
    return json(data ?? {});
  });
  return {state,current,report};
}

const AXE = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
/** One task of the editor, by its place in the list. */
const editorTask = (page: Page, n: number) => page.getByRole("listitem", { name: `Task ${n}`, exact: true });
/** Opens the rarely used fields of a form or of one of its rows. */
const moreOptions = (scope: Page | Locator) => scope.getByRole("button", { name: /^More options/ }).first().click();
/** Publishes a revision: the button in the header, then the reason in the dialog. */
async function publishRevision(page: Page, why?: string) {
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /^Publish version \d+\?$/ });
  if (why) await dialog.getByLabel("What changed?").fill(why);
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();
}
/** What an operator does with a run lives in one menu beside its title. */
async function runMenu(page: Page, item: string) {
  await page.getByRole("button", { name: "More run actions", exact: true }).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}
const aboutRun = (page: Page) => page.getByRole("complementary", { name: "About this run" });
const taskRow = (page: Page, title: RegExp) => page.getByRole("list", { name: "Tasks of this run" }).getByRole("button", { name: title });

test("catalog distinguishes disabled, empty, filtered, denied and failed states",async({page})=>{
  const {state}=await fixtures(page);await page.goto("/admin/workflows");
  const workflow=page.getByRole("link",{name:document.title,exact:true}),empty=page.getByText("No workflows created",{exact:true}),off=page.getByText("Workflows are off",{exact:true});
  await expect(workflow).toBeVisible();
  await page.getByRole("textbox",{name:"Search workflows",exact:true}).fill("absent");await expect(page.getByText("Nothing matches “absent”",{exact:true})).toBeVisible();await expect(page).toHaveURL(/[?&]q=absent/);await page.getByRole("button",{name:"Clear filters",exact:true}).click();await expect(workflow).toBeVisible();
  await page.getByRole("button",{name:"Workflows options",exact:true}).click();await page.getByRole("switch",{name:"Workflows",exact:true}).click();await expect(off).toBeVisible();await page.keyboard.press("Escape");
  await expect(workflow).toBeVisible();await expect(page.getByRole("link",{name:"New workflow",exact:true})).toBeVisible();
  // Switched off with nothing in it: the page says that once and offers the way back.
  state.empty=true;await page.reload();await expect(off).toHaveCount(1);await expect(empty).toHaveCount(0);
  await page.getByRole("button",{name:"Turn workflows on",exact:true}).click();await expect(empty).toBeVisible();await expect(off).toHaveCount(0);
  // An empty list has nothing to search, and offers its one action once.
  await expect(page.locator("main").getByRole("search")).toHaveCount(0);await expect(page.getByRole("link",{name:"New workflow",exact:true})).toHaveCount(1);
  await page.goto("/admin/workflows/runs");await expect(page.getByText("No runs yet",{exact:true})).toBeVisible();await expect(page.locator("main").getByRole("search")).toHaveCount(0);await page.goto("/admin/workflows");
  state.fail=true;await page.reload();await expect(page.getByRole("alert").first()).toContainText(/Could not load|unavailable/);await expect(page.getByRole("alert")).toHaveCount(1);await expect(empty).toHaveCount(0);
  state.fail=false;state.denied=true;
  for(const path of ["/admin/workflows","/admin/workflows/runs"]){
    await page.goto(path);
    const denied=page.locator("main").filter({has:page.getByRole("heading",{name:"No access",exact:true})});
    await expect(denied).toContainText("You need the workflows.read capability. An owner or admin can grant it.");
    await expect(page.getByRole("heading",{name:"No access",exact:true})).toHaveCount(1);
    await expect(page.getByRole("table")).toHaveCount(0);await expect(empty).toHaveCount(0);
    await expect(page.getByRole("link",{name:"New workflow",exact:true})).toHaveCount(0);
    await expect(denied.getByRole("button",{name:"Retry",exact:true})).toHaveCount(0);
  }
  expect(state.errors).toEqual([]);
});

test("structured editor preserves draft on rejection and compares the current head",async({page})=>{
  const {state,current}=await fixtures(page);await page.goto("/admin/workflows/definitions/verify-artifacts?mode=edit");
  // A published goal is fixed: it is text here, never a field.
  await expect(page.locator("main").getByText(document.goal.statement,{exact:true})).toBeVisible();await expect(page.getByRole("textbox",{name:"Goal",exact:true})).toHaveCount(0);
  const title=page.getByRole("textbox",{name:"Title",exact:true});await title.fill("Retained release draft");state.conflict=true;current.version=3;
  await publishRevision(page,"Clarify artifact checks");await expect(page.getByRole("alert")).toContainText("Head changed");await expect(title).toHaveValue("Retained release draft");
  await page.getByRole("button",{name:"Compare with the published version",exact:true}).click();
  const compared=page.getByRole("region",{name:"Newer published version"});await expect(compared).toContainText("Published, version 3");await expect(compared.getByRole("region",{name:"Changes to title"})).toContainText("Retained release draft");
  // The reason written for the first try is still there.
  await page.getByRole("button",{name:"Keep my draft for version 4",exact:true}).click();state.conflict=false;await publishRevision(page);await expect(page.getByText("Version 4 published",{exact:true})).toBeVisible();
  const sent=state.calls.filter(c=>c.path.endsWith("/revise"));expect(sent.map(c=>c.body.expected_workflow_version)).toEqual([2,3]);expect(sent.map(c=>c.body.reason)).toEqual(["Clarify artifact checks","Clarify artifact checks"]);expect(state.errors).toEqual([]);
});

test("new workflow validates tasks and offers keyboard dependency ordering",async({page})=>{
  const {state}=await fixtures(page);await page.goto("/admin/workflows/new");
  // Only what every workflow needs is asked at the start; the rest waits behind More options.
  await expect(page.getByRole("textbox",{name:"Address name",exact:true})).toHaveCount(0);await expect(page.getByRole("textbox",{name:"Done when, one per line",exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"Publish",exact:true}).click();await expect(page.getByRole("alert").first()).toContainText("Correct this before publishing");await expect(page.locator("#workflow-errors")).toBeFocused();expect(state.calls).toHaveLength(0);
  await page.locator("#title").fill("Artifact checks");
  const slug=page.getByRole("textbox",{name:"Address name",exact:true});await expect(slug).toHaveAttribute("placeholder","artifact-checks");await slug.fill("artifact-hash-checks");
  await page.getByRole("textbox",{name:"Goal",exact:true}).fill("Verify artifacts");await page.getByRole("textbox",{name:"Success criterion 1",exact:true}).fill("Both hashes match");
  const fill=async(n:number,title:string,instructions:string,done:string)=>{const task=editorTask(page,n);await task.getByRole("textbox",{name:"Title",exact:true}).fill(title);await task.getByRole("textbox",{name:"Instructions",exact:true}).fill(instructions);await task.getByRole("textbox",{name:"Done when, one per line",exact:true}).fill(done);};
  await moreOptions(editorTask(page,1));await fill(1,"Create files","Create and hash two files","Both files exist");
  await page.getByRole("button",{name:"Add task",exact:true}).click();await expect(editorTask(page,2).getByRole("textbox",{name:"Title",exact:true})).toBeFocused();
  await moreOptions(editorTask(page,2));await expect(editorTask(page,2).getByRole("group",{name:"Waits for"}).getByRole("checkbox")).toBeChecked();
  await page.getByRole("button",{name:"Move task 2 up"}).focus();await page.keyboard.press("Enter");await expect(editorTask(page,2).getByRole("textbox",{name:"Title",exact:true})).toHaveValue("Create files");await expect(page.getByRole("button",{name:"Move task 1 down"})).toBeFocused();
  await fill(1,"Verify files","Read both hashes","Hashes match");await page.getByRole("textbox",{name:"Change reason",exact:true}).fill("Initial instruction");
  await page.getByRole("button",{name:"Publish",exact:true}).click();await expect(page).toHaveURL(/definitions\/artifact-hash-checks/);
  expect(state.calls[0].body).toMatchObject({slug:"artifact-hash-checks",reason:"Initial instruction",document:{schema_version:1,knowledge:[],tasks:[{title:"Verify files",acceptance_criteria:["Hashes match"]},{title:"Create files",acceptance_criteria:["Both files exist"]}]}});expect(state.errors).toEqual([]);
});

test("removing a part keeps the keyboard at the next one, and at Add when it was the last",async({page})=>{
  await fixtures(page);await page.goto("/admin/workflows/new");
  await page.getByRole("button",{name:"Add task",exact:true}).click();await expect(editorTask(page,2).getByRole("textbox",{name:"Title",exact:true})).toBeFocused();
  await page.getByRole("button",{name:"Remove task 1",exact:true}).focus();await page.keyboard.press("Enter");
  await expect(editorTask(page,2)).toHaveCount(0);await expect(editorTask(page,1).locator("button[aria-expanded]").first()).toBeFocused();
  await page.getByRole("button",{name:"Add question",exact:true}).click();await expect(page.getByRole("listitem",{name:"Question 1",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Remove question 1",exact:true}).focus();await page.keyboard.press("Enter");
  await expect(page.getByRole("listitem",{name:"Question 1",exact:true})).toHaveCount(0);await expect(page.getByRole("button",{name:"Add question",exact:true})).toBeFocused();
});

test("a new workflow needs only its goal and one task; the rest gets a sensible value",async({page})=>{
  const {state}=await fixtures(page);await page.goto("/admin/workflows/new");
  await page.locator("#title").fill("Artifact checks");await page.getByRole("textbox",{name:"Goal",exact:true}).fill("Verify artifacts");await page.getByRole("textbox",{name:"Success criterion 1",exact:true}).fill("Both hashes match");
  await editorTask(page,1).getByRole("textbox",{name:"Title",exact:true}).fill("Create files");await editorTask(page,1).getByRole("textbox",{name:"Instructions",exact:true}).fill("Create and hash two files");
  await page.getByRole("button",{name:"Publish",exact:true}).click();await expect(page).toHaveURL(/definitions\/artifact-checks/);
  expect(state.calls[0].body).toMatchObject({slug:"artifact-checks",reason:"First version",document:{tasks:[{acceptance_criteria:["Everything the instructions ask for is done."]}]}});expect(state.errors).toEqual([]);
});

test("a taken address name is said at its field, not as a newer version",async({page})=>{
  const {state}=await fixtures(page);let taken=true;
  await page.route("**/admin/workflow-definitions",route=>taken&&route.request().method()==="POST"?route.fulfill({status:409,json:{status:"error",code:"workflow_slug_conflict",message:"Workflow slug already exists"}}):route.fallback());
  await page.goto("/admin/workflows/new");
  await page.locator("#title").fill("Artifact checks");await page.getByRole("textbox",{name:"Goal",exact:true}).fill("Verify artifacts");await page.getByRole("textbox",{name:"Success criterion 1",exact:true}).fill("Both hashes match");
  await editorTask(page,1).getByRole("textbox",{name:"Title",exact:true}).fill("Create files");await editorTask(page,1).getByRole("textbox",{name:"Instructions",exact:true}).fill("Create and hash two files");
  const slug=page.getByRole("textbox",{name:"Address name",exact:true}),publish=page.getByRole("button",{name:"Publish",exact:true});await expect(slug).toHaveCount(0);await publish.click();
  // The field was closed: it opens with the reason in it, and the summary leads there.
  const said="Another workflow has this address name. Choose another one.";
  await expect(page.locator("#workflow-errors")).toBeFocused();await page.locator("#workflow-errors").getByRole("link",{name:said,exact:true}).click();
  await expect(slug).toBeFocused();await expect(slug).toHaveAttribute("aria-invalid","true");await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(page.getByRole("button",{name:"Compare with the published version",exact:true})).toHaveCount(0);
  taken=false;await slug.fill("artifact-checks-2");await publish.click();await expect(page).toHaveURL(/definitions\/artifact-checks-2/);
  expect(state.errors).toEqual([]);
});

test("typed preparation retries a lost response with the same receipt and no agent start",async({page})=>{
  const {state}=await fixtures(page);await page.goto("/admin/workflows/definitions/verify-artifacts?mode=run");await page.getByRole("textbox",{name:"Release name",exact:true}).fill("release-42");await page.getByRole("spinbutton",{name:"Copies",exact:true}).fill("3");await page.getByRole("combobox",{name:"Dry run",exact:true}).click();await page.getByRole("option",{name:"No",exact:true}).click();await page.getByRole("combobox",{name:"Region",exact:true}).click();await page.getByRole("option",{name:"east",exact:true}).click();state.dropPrepare=true;
  await page.getByRole("button",{name:"Prepare run",exact:true}).click();await expect(page.getByRole("alert")).toContainText("Save not confirmed");await expect(page.getByRole("textbox",{name:"Release name",exact:true})).toHaveValue("release-42");await page.getByRole("button",{name:"Prepare run",exact:true}).click();await expect(page).toHaveURL(new RegExp(RUN_ID));await expect(page.getByText("Nothing starts by itself.",{exact:false})).toBeVisible();await expect(page.getByRole("button",{name:"Copy assignment"})).toBeVisible();
  const calls=state.calls.filter(c=>c.path==="/admin/workflow-runs");expect(calls).toHaveLength(2);expect(calls[0].body).toEqual(calls[1].body);expect(calls[1].body).toMatchObject({version:2,workflow_id:WORKFLOW_ID,inputs:{release:"release-42",copies:3,dry_run:false,region:"east"}});expect(state.errors).toEqual([]);
});

test("closing the sheet of a new run asks before its answers are lost",async({page})=>{
  const {state}=await fixtures(page);await page.goto("/admin/workflows/definitions/verify-artifacts?mode=run");
  const sheet=page.getByRole("dialog",{name:"New run",exact:true}),question=page.getByRole("dialog",{name:"Discard the answers for this run?"}),answer=page.locator("#run-input-release");
  await answer.fill("release-42");await sheet.getByRole("button",{name:"Cancel",exact:true}).click();await question.getByRole("button",{name:"Keep editing",exact:true}).click();await expect(question).toHaveCount(0);await expect(answer).toHaveValue("release-42");
  await sheet.getByRole("button",{name:"Cancel",exact:true}).click();await question.getByRole("button",{name:"Discard",exact:true}).click();await expect(sheet).toHaveCount(0);await expect(page).not.toHaveURL(/mode=run/);
  expect(state.calls).toHaveLength(0);expect(state.errors).toEqual([]);
});

test("live report shows results before evidence and keeps evaluation distinct from completion",async({page})=>{
  const {state}=await fixtures(page);await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  const waiting=page.getByText("Awaiting evaluation (succeeded)",{exact:true});
  await expect(page.getByRole("heading",{name:"Release 42 verification",exact:true})).toBeVisible();await expect(waiting).toBeVisible();await expect(page.getByRole("definition").filter({hasText:"release-42.tar"})).toBeVisible();
  const resultTop=await page.getByRole("heading",{name:"Result",exact:true}).evaluate(el=>el.getBoundingClientRect().top),taskTop=await page.getByRole("heading",{name:"Tasks",exact:true}).evaluate(el=>el.getBoundingClientRect().top);expect(resultTop).toBeLessThan(taskTop);
  await taskRow(page,/^Produce artifacts/).click();await expect(page.getByRole("list",{name:"Attempts"})).toContainText("build01.example.test");await expect(page.getByRole("link",{name:"Artifact hashes",exact:true})).toHaveAttribute("href","https://example.test/hash");await expect(page.getByRole("link",{name:"Open the run's group",exact:true})).toHaveAttribute("href",`/admin/agents?view=live&room=${ROOM_ID}`);
  await page.reload();await expect(waiting).toBeVisible();expect(state.errors).toEqual([]);
});

test("final report exposes applied version and sanitizes untrusted Markdown and links",async({page})=>{
  const {report,state}=await fixtures(page);report.status="completed";report.completed_at=report.finished_at;report.evaluation={version:2,status:"final",applied_version:2,draft:{decision:"revise",reason:"Clarified verification.",findings:[{text:"Hash instructions were unclear"}],lessons:["Record digests before handoff."]}};report.summary='# Done\n\n<script>window.workflowXss=1</script><img src=x onerror="window.workflowXss=1">[Unsafe](javascript:alert(1))';report.results={safe:"https://example.test/proof",unsafe:"javascript:alert(1)"};
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);await expect(page.getByRole("heading",{name:"Workflow improved",exact:true})).toBeVisible();await expect(page.getByRole("link",{name:"Published version 2"})).toBeVisible();await page.getByText("Workflow changes",{exact:true}).click();await expect(page.getByRole("region",{name:"Changes to tasks"})).toContainText("Compare hashes");
  await page.getByText("Findings",{exact:true}).click();await expect(page.getByText("Hash instructions were unclear",{exact:true})).toBeVisible();
  await expect(page.locator("h1")).toHaveCount(1);expect(await page.evaluate(()=>Object.hasOwn(window,"workflowXss"))).toBe(false);expect(await page.locator('a[href^="javascript:"]').count()).toBe(0);await expect(page.getByRole("link",{name:"Read the group's history",exact:true})).toBeVisible();expect(state.errors).toEqual([]);
});

for(const raw of [false,true])test(`report headings are lowered without touching attribute values${raw?" in an older browser":""}`,async({page})=>{
  if(raw)await serializeAttributesRaw(page);
  const {report,state}=await fixtures(page);report.summary='# Title\n\n<h1>Raw title</h1>\n\n<p title="<h1 data-probe=1 x=>">hover</p>';
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  await expect(page.getByText("hover",{exact:true})).toHaveAttribute("title","<h1 data-probe=1 x=>");
  await expect(page.getByRole("heading",{level:3,name:"Raw title",exact:true})).toBeVisible();
  await expect(page.locator("[data-probe]")).toHaveCount(0);await expect(page.locator("h1")).toHaveCount(1);expect(state.errors).toEqual([]);
});

for(const width of [320,390,768,1440,1920])for(const theme of ["light","dark"] as const)test(`report reflows ${theme} ${width} with accessible status and focus`,async({page},info)=>{
  await page.setViewportSize({width,height:width===768?1024:900});await page.emulateMedia({colorScheme:theme,reducedMotion:"reduce"});await page.addInitScript(theme=>localStorage.setItem("codex.theme",theme),theme);const {report,state}=await fixtures(page);report.tasks[0].status="uncertain";report.tasks[0].claim={owner_address_id:AGENT_ID,generation:2,recovery:false};report.title+=" — "+"Readable long title ".repeat(6);await page.goto(`/admin/workflows/runs/${RUN_ID}`);await expect(page.getByText("An unclear attempt has to be checked before another one can start.",{exact:true})).toBeVisible();expect(await page.locator("main").evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(2);await page.getByRole("button",{name:"Copy link",exact:true}).focus();await expect(page.getByRole("button",{name:"Copy link",exact:true})).toBeFocused();
  if(width===320||width===1440){await page.screenshot({path:info.outputPath(`report-${theme}-${width}.png`),fullPage:true});const axe=await new AxeBuilder({page}).withTags(AXE).analyze();expect(axe.violations.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)}))).toEqual([]);}expect(state.errors).toEqual([]);
});

test("WS changes refresh the report and retain stale evidence",async({page})=>{
  const {state,report}=await fixtures(page);await page.route("**/admin/ws/info",route=>route.fulfill({json:{enabled:true,url:new URL("/workflow-ws",route.request().url()).href.replace(/^http/,"ws"),heartbeat_seconds:60}}));
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);await expect.poll(()=>state.sockets.length).toBeGreaterThan(0);report.summary="Updated structured result";state.sockets.at(-1)!.send(JSON.stringify({type:"workflow.run.changed",payload:{run_id:RUN_ID}}));await expect(page.getByText("Updated structured result",{exact:true})).toBeVisible();state.fail=true;state.sockets.at(-1)!.send(JSON.stringify({type:"workflow.run.changed",payload:{run_id:RUN_ID}}));await expect(page.getByRole("status").filter({hasText:"Could not refresh this run"})).toContainText("Showing the last successful load.",{timeout:15000});await expect(page.getByText("Updated structured result",{exact:true})).toBeVisible();
  // What the page can no longer check, it does not offer to change.
  await page.getByRole("button",{name:"More run actions",exact:true}).click();await expect(page.getByRole("menuitem",{name:"Copy report",exact:true})).toBeVisible();await expect(page.getByRole("menuitem",{name:"Assign coordinator…",exact:true})).toHaveCount(0);
});


test("workflow refresh preserves unsaved editor values and keyboard focus", async ({page}) => {
  const {state,current}=await fixtures(page);
  await page.route("**/admin/ws/info",route=>route.fulfill({json:{enabled:true,url:new URL("/workflow-ws",route.request().url()).href.replace(/^http/,"ws"),heartbeat_seconds:60}}));
  await page.goto("/admin/workflows/definitions/verify-artifacts?mode=edit");
  const title=page.getByRole("textbox",{name:"Title",exact:true});await title.fill("Unsaved operator draft");await title.focus();
  await expect.poll(()=>state.sockets.length).toBeGreaterThan(0);current.document.title="A newly published server title";current.version=3;
  state.sockets.at(-1)!.send(JSON.stringify({type:"workflow.changed",payload:{workflow_id:WORKFLOW_ID}}));
  await expect(page.getByRole("heading",{name:"A newly published server title",exact:true})).toBeVisible();await expect(title).toHaveValue("Unsaved operator draft");await expect(title).toBeFocused();
  await page.getByRole("navigation",{name:"Breadcrumb"}).getByRole("link",{name:"Workflows",exact:true}).click();await page.getByRole("dialog",{name:"Leave without saving your changes?"}).getByRole("button",{name:"Keep editing",exact:true}).click();await expect(page).toHaveURL(/mode=edit/);await expect(title).toHaveValue("Unsaved operator draft");expect(state.errors).toEqual([]);
});


test("run filters survive report navigation and back",async({page})=>{
  await fixtures(page);await page.goto("/admin/workflows/runs?status=evaluating&evaluation=pending");
  // The button says how many filters narrow the list; the choices are inside.
  const filter=page.getByRole("button",{name:"Filter, 2 set",exact:true}),status=page.getByRole("combobox",{name:"Run state"});
  await filter.click();await expect(status).toHaveText("Evaluating");await page.keyboard.press("Escape");await expect(status).toHaveCount(0);
  await page.getByRole("link",{name:"Release 42 verification",exact:true}).click();await expect(page).toHaveURL(new RegExp(RUN_ID));await page.goBack();
  await filter.click();await expect(status).toHaveText("Evaluating");await expect(page.getByRole("combobox",{name:"Run evaluation"})).toHaveText("Awaiting evaluation");
  await status.click();await page.getByRole("option",{name:"Running",exact:true}).click();await expect(page).toHaveURL(/status=running/);
  await page.getByRole("button",{name:"Clear filters",exact:true}).click();await expect(page).not.toHaveURL(/status=|evaluation=/);
});

test("permission gates prevent editing and keep run chat reveal separate",async({page})=>{
  const {state,report}=await fixtures(page);report.status="running";report.outcome=null;await page.route("**/admin/auth/status",route=>route.fulfill({json:{authenticated:true,enforced:true,user:{id:1,username:"reader",roles:["viewer"]},capabilities:["admin.read","workflows.read"]}}));
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);await page.getByRole("button",{name:"Technical details",exact:true}).click();await expect(page.getByText("Reading the run's group needs agent_messaging.reveal_content.",{exact:true})).toBeVisible();await expect(page.getByRole("link",{name:"Open the run's group"})).toHaveCount(0);
  // A reader copies and reads; nothing in the menu changes the run.
  await page.getByRole("button",{name:"More run actions",exact:true}).click();await expect(page.getByRole("menuitem")).toHaveText(["Copy report","Open the workflow"]);
  await page.goto("/admin/workflows/definitions/verify-artifacts?mode=edit");await expect(page.getByText("Your account can read this workflow, not edit it",{exact:true})).toBeVisible();await expect(page.locator("main").getByRole("textbox")).toHaveCount(0);await expect(page.getByRole("button",{name:/^(Publish|Edit workflow)$/})).toHaveCount(0);expect(state.calls).toHaveLength(0);
});

test("run controls describe external process limits and retain reasons on CAS conflict",async({page})=>{
  const {state,report}=await fixtures(page);report.status="running";report.outcome=null;await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  await runMenu(page,"Cancel run…");const cancel=page.getByRole("dialog",{name:"Cancel this run?"});await expect(cancel).toContainText("A process already running goes on until somebody has checked it.");await cancel.getByRole("button",{name:"Keep it running",exact:true}).click();await expect(cancel).toHaveCount(0);
  await runMenu(page,"Pause new work…");const dialog=page.getByRole("dialog",{name:"Pause new work?"}),reason=dialog.getByRole("textbox",{name:"Reason",exact:true}),pause=dialog.getByRole("button",{name:"Pause new work",exact:true});
  await expect(dialog).toContainText("A process already running goes on.");await expect(pause).toBeDisabled();await reason.fill("Inspect old process first");
  let conflict=true;await page.route(`**/admin/workflow-runs/${RUN_ID}/control`,route=>{if(conflict){conflict=false;return route.fulfill({status:409,json:{status:"error",code:"workflow_run_version_conflict",message:"Run revision changed"}});}return route.fallback();});
  await pause.click();await expect(page.getByRole("alert")).toContainText("Run revision changed");await expect(page.getByRole("alert")).toHaveCount(1);await expect(reason).toHaveValue("Inspect old process first");
  await dialog.getByRole("button",{name:"Reload the run",exact:true}).click();await expect(page.getByRole("alert")).toHaveCount(0);await pause.click();await expect(page.getByTestId("run-halted").getByRole("button",{name:"Resume run…"})).toBeVisible();
  expect(state.calls.find(c=>c.path.endsWith("/control"))?.body).toMatchObject({action:"pause",expected_run_version:4,reason:"Inspect old process first"});
});


test("runs list names the workflow and the real evaluation state",async({page})=>{
  const {state,report}=await fixtures(page);await page.goto("/admin/workflows/runs");
  const row=page.getByRole("row",{name:/Release 42 verification/});await expect(row.getByTitle("Verify release artifacts, version 1")).toBeVisible();await expect(row).toContainText("Awaiting evaluation (succeeded)");await expect(row).not.toContainText("aaaaaaaa-aaaa");await expect(page.locator('[data-group="active"]')).toContainText("In progress");
  report.status="completed";report.evaluation={status:"final",applied_version:undefined};await page.reload();await expect(page.locator('[data-group="finished"]')).toContainText("Finished");await expect(row).toContainText("Succeeded");await expect(row).not.toContainText("evaluation");expect(state.errors).toEqual([]);
});
test("a run whose coordinator is not connected says so first, leads to recovery and leads the runs list (D-20)",async({page})=>{
  const {state,report}=await fixtures(page);report.status="running";report.outcome=null;report.evaluation=null;report.coordinator_connected=false;report.attention="coordinator_not_connected";
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  const notice=page.getByTestId("coordinator-lost"),connection=(text:string)=>aboutRun(page).getByText(text,{exact:true});
  await expect(notice).toContainText("Coordinator not connected");await expect(notice).toContainText("until Artifact reviewer is back or another agent takes over");
  // First on the page: above the work and what is known about the run. The line under the title says who has to act.
  expect(await notice.evaluate(el=>["#tasks",'[aria-label="About this run"]'].every(selector=>{const next=el.ownerDocument.querySelector(selector);return !!next&&!!(el.compareDocumentPosition(next)&Node.DOCUMENT_POSITION_FOLLOWING);}))).toBe(true);
  await expect(page.getByText("Needs you",{exact:true})).toBeVisible();await expect(connection("Not connected")).toBeVisible();
  const sheet=page.getByRole("dialog",{name:"Assign coordinator"});
  await notice.getByRole("button",{name:"Assign coordinator",exact:true}).click();await expect(sheet.getByRole("textbox",{name:"Reason",exact:true})).toBeVisible();
  await page.goto("/admin/workflows/runs");await page.goto(`/admin/workflows/runs/${RUN_ID}#run-recovery`);await expect(sheet.getByRole("textbox",{name:"Reason",exact:true})).toBeVisible();
  await page.goto("/admin/workflows/runs");
  await expect(page.locator('[data-group="waiting"]')).toContainText("Needs you");await expect(page.getByRole("row",{name:/Release 42 verification/}).getByTestId("run-coordinator-lost")).toHaveText("Coordinator not connected");await expect(page.getByRole("navigation",{name:"Workflow sections"}).getByRole("link",{name:"Runs (1 run needs you)"})).toBeVisible();
  // Detached for a moment (inside the reconnect grace): plain words only, no notice.
  report.attention=null;await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  await expect(connection("Not connected")).toBeVisible();await expect(notice).toHaveCount(0);
  // Connected again: no notice, no row mark.
  report.coordinator_connected=true;report.attention=null;await page.goto("/admin/workflows/runs");await expect(page.getByTestId("run-coordinator-lost")).toHaveCount(0);await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  await expect(connection("Connected")).toBeVisible();await expect(notice).toHaveCount(0);
  expect(state.errors).toEqual([]);
});
test("a run canceled before execution closes without an evaluation and ticks no execution step (D-21)",async({page})=>{
  const {state,report}=await fixtures(page);
  // As after its coordinator canceled it while pending: cancel_requested stays set on the closed run.
  Object.assign(report,{status:"completed",outcome:"canceled",cancel_requested:true,started_at:null,finished_at:NOW,completed_at:NOW,coordinator:null,members:[],invitations:[],summary:"No longer required",open_items:[],results:{},
    criteria:[{id:"verified",status:"unverified",reason:"Canceled before execution",evidence_ids:[]}],
    evaluation:{version:1,status:"final",draft:{findings:[],lessons:[],decision:"no_change",reason:"Canceled before execution"},applied_version:null},
    tasks:report.tasks.map(t=>({...t,status:"skipped",skip_reason:"run_ended"})),
    preparation:{phase:"clarifying",revision:1,notes:"",questions:[],summary:null,confirmation:null}});
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  await expect(page.getByText("Canceled before it started",{exact:true})).toBeVisible();
  await expect(page.getByTestId("evaluation-not-needed")).toHaveText("Not needed: nothing ran.");
  await expect(page.locator("#acceptance")).toHaveCount(0);
  await expect(page.locator("#open-work")).toHaveCount(0);await expect(page.getByText("Cancellation requested")).toHaveCount(0);
  const steps=page.getByRole("list",{name:"Workflow progress"});
  await expect(steps).toContainText("Not executed");await expect(steps.getByText("(done)")).toHaveCount(0);// Canceled while clarifying: clarification, confirmation and execution never happened.
  await expect(steps.getByText("(skipped)")).toHaveCount(3);
  await page.goto("/admin/workflows/runs");
  await expect(page.getByRole("row",{name:/Release 42 verification/})).toContainText("Canceled before it started");
  expect(state.errors).toEqual([]);
});
test("an evaluating run without a draft says so, offers only recovery and no stale assignment",async({page})=>{
  const {state}=await fixtures(page);await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  await expect(page.getByText("Waiting for the coordinator's evaluation.")).toBeVisible();await expect(page.getByRole("heading",{name:/^(Draft|Proposed)/})).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Copy assignment"})).toHaveCount(0);await expect(page.locator("#open-work")).toHaveCount(0);
  const facts=aboutRun(page);await expect(facts.getByText("Took",{exact:true})).toBeVisible();await expect(facts.getByRole("definition").filter({hasText:"5 min"})).toBeVisible();await expect(facts).toContainText("build01.example.test");await expect(page.getByText("Host not recorded")).toHaveCount(0);await expect(page.getByRole("img",{name:"2 of 2 tasks succeeded"})).toBeVisible();
  await page.getByRole("button",{name:"More run actions",exact:true}).click();await expect(page.getByRole("menuitem")).toHaveText(["Copy report","Open the workflow","Assign coordinator…"]);await page.getByRole("menuitem",{name:"Assign coordinator…"}).click();
  const sheet=page.getByRole("dialog",{name:"Assign coordinator"});await expect(sheet.getByRole("textbox",{name:"Reason",exact:true})).toBeVisible();// Pressing the button says at the field what is missing; nothing is sent.
  await sheet.getByRole("button",{name:"Assign coordinator",exact:true}).click();await expect(sheet.getByText("Choose an agent.",{exact:true})).toBeVisible();await expect(sheet.getByText("Say why; the run keeps it.",{exact:true})).toBeVisible();await expect(sheet.locator("#run-recovery-agent")).toBeFocused();
  await sheet.getByRole("textbox",{name:"Reason",exact:true}).fill("Session ended");await expect(sheet.getByText("Say why; the run keeps it.",{exact:true})).toHaveCount(0);
  expect(state.calls.filter(c=>c.path.endsWith("/control"))).toEqual([]);expect(state.errors).toEqual([]);
});
test("the versions of a workflow say what each one changed; an old one can be read and published again",async({page})=>{
  const {state}=await fixtures(page);
  await page.goto("/admin/workflows/definitions/verify-artifacts");
  await page.getByRole("button",{name:"All versions",exact:true}).click();
  const rows=page.getByRole("dialog",{name:"Versions",exact:true}).getByRole("list",{name:"Published versions",exact:true}).getByRole("listitem");
  await expect(rows).toHaveCount(2);
  await rows.first().getByRole("button",{name:"Clarify hash verification current",exact:true}).click();
  await expect(rows.first()).toContainText("Removed: Verify files");await expect(rows.first()).toContainText("Added: Compare hashes");
  await expect(rows.first().getByRole("button",{name:/^(Read version|Restore)/})).toHaveCount(0);
  await rows.last().getByRole("button",{name:"Initial version",exact:true}).click();
  await rows.last().getByRole("button",{name:"Read version 1",exact:true}).click();
  await expect(page).toHaveURL(/[?&]version=1$/);
  await expect(page.getByTestId("workflow-old-version")).toContainText("You are reading version 1");
  await page.getByRole("button",{name:"Restore this version…",exact:true}).click();
  const ask=page.getByRole("dialog",{name:"Restore this version?"}),restore=ask.getByRole("button",{name:"Restore version 1",exact:true});
  await expect(restore).toBeDisabled();
  await ask.getByRole("textbox",{name:"Reason",exact:true}).fill("The first text was right");
  await restore.click();
  await expect(page).not.toHaveURL(/version=/);
  const sent=state.calls.filter(c=>c.path.endsWith("/revert"));expect(sent).toHaveLength(1);
  expect(sent[0].body).toMatchObject({expected_workflow_version:2,version:1,reason:"The first text was right"});
  expect(state.errors).toEqual([]);
});
test("a blocked run shows who blocked it and why, with Resume beside it",async({page})=>{
  const {state,report}=await fixtures(page);report.status="blocked";report.outcome=null;report.last_control={action:"block",reason:"Waiting for the change window",actor:{kind:"admin",name:"Operator",address_id:null},at:NOW};
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);const halted=page.getByTestId("run-halted");await expect(halted).toHaveCount(1);await expect(halted).toContainText("Blocked by Operator");await expect(halted).toContainText("Waiting for the change window");
  await halted.getByRole("button",{name:"Resume run…",exact:true}).click();const dialog=page.getByRole("dialog",{name:"Resume this run?"});await dialog.getByRole("textbox",{name:"Reason",exact:true}).fill("Window opened");await dialog.getByRole("button",{name:"Resume run",exact:true}).click();
  await expect.poll(()=>state.calls.find(c=>c.path.endsWith("/control"))?.body).toMatchObject({action:"resume",reason:"Window opened"});await expect(halted).toHaveCount(0);expect(state.errors).toEqual([]);
});
test("a prepared run without a coordinator offers the assignment; a refused recovery target is not called a version conflict",async({page})=>{
  const {report}=await fixtures(page);report.status="pending";report.outcome=null;report.coordinator=null;report.evaluation=null;
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);await expect(page.getByRole("button",{name:"Copy assignment"})).toBeVisible();
  report.coordinator={address_id:AGENT_ID,generation:1};report.status="running";await page.reload();await expect(page.getByRole("heading",{name:"Tasks",exact:true})).toBeVisible();await expect(page.getByRole("button",{name:"Copy assignment"})).toHaveCount(0);
  await page.route(`**/admin/workflow-runs/${RUN_ID}/control`,route=>route.fulfill({status:409,json:{status:"error",code:"agent_messaging_binding_stale",message:"Agent binding changed"}}));
  await runMenu(page,"Assign coordinator…");const sheet=page.getByRole("dialog",{name:"Assign coordinator"});await sheet.getByRole("button",{name:"Paste an address instead",exact:true}).click();await sheet.getByRole("textbox",{name:"Agent address",exact:true}).fill(`agent:${AGENT_ID}`);await sheet.getByRole("textbox",{name:"Reason",exact:true}).fill("Session ended");await sheet.getByRole("button",{name:"Assign coordinator",exact:true}).click();
  await expect(page.getByRole("alert")).toContainText("not connected");await expect(page.getByRole("alert")).toHaveCount(1);await expect(page.getByRole("button",{name:"Reload the run"})).toHaveCount(0);await expect(sheet.getByRole("textbox",{name:"Reason",exact:true})).toHaveValue("Session ended");
});
test("the editor revises a workflow with a server-valid slug and puts server errors beside their fields",async({page})=>{
  const {state,current}=await fixtures(page);current.slug="deploy--v2";await page.route(/\/admin\/workflow-definitions\/[^/]+\/revise$/,route=>{state.calls.push({path:"revise-attempt",body:{}});return route.fulfill({status:400,json:{status:"error",message:"document.tasks.0.title: Too big: expected string to have <=255 characters"}});});
  await page.goto("/admin/workflows/definitions/deploy--v2?mode=edit");await expect(page.getByRole("button",{name:"Publish",exact:true})).toBeDisabled();await page.getByRole("textbox",{name:"Title",exact:true}).fill("Deploy, second try");await publishRevision(page,"Fix wording");
  const errors=page.locator("#workflow-errors");await expect.poll(()=>state.calls.some(c=>c.path==="revise-attempt")).toBe(true);await expect(errors).toContainText("Task 1 title: Too big");await expect(errors).not.toContainText("Start with a lowercase letter");
  // The task opens, so its error stands beside its field, and the link in the summary leads there.
  await expect(editorTask(page,1).getByText("Task 1 title: Too big",{exact:false})).toBeVisible();await errors.getByRole("link").click();await expect(editorTask(page,1).getByRole("textbox",{name:"Title",exact:true})).toBeFocused();expect(state.errors).toEqual([]);
});
test("the catalog and the runs list carry the prerequisite notice with its link; a finished run does not",async({page})=>{
  const {report}=await fixtures(page);const unavailable_reason="Agent Messaging is disabled. Enable it for agent execution.";
  await page.route("**/admin/workflow-definitions/state",route=>route.fulfill({json:{enabled:true,messaging_enabled:false,unavailable_reason}}));
  for(const path of ["/admin/workflows","/admin/workflows/runs"]){await page.goto(path);await expect(page.getByText(unavailable_reason,{exact:true})).toBeVisible();await expect(page.getByRole("link",{name:"Messaging options",exact:true})).toHaveAttribute("href","/admin/agent-messaging#service-state");}
  report.status="completed";report.evaluation={status:"final"};await page.goto(`/admin/workflows/runs/${RUN_ID}`);await expect(page.getByRole("heading",{name:"Release 42 verification",exact:true})).toBeVisible();await expect(page.getByText(unavailable_reason,{exact:true})).toHaveCount(0);
});
test("the Participant filter is hidden without agent_messaging.read",async({page})=>{
  await fixtures(page);await page.goto("/admin/workflows/runs");const filter=page.getByRole("button",{name:"Filter",exact:true});await filter.click();await expect(page.getByRole("combobox",{name:"Participant"})).toBeVisible();
  await page.route("**/admin/auth/status",route=>route.fulfill({json:{authenticated:true,enforced:true,user:{id:1,username:"reader",roles:["viewer"]},capabilities:["admin.read","workflows.read"]}}));
  await page.reload();await filter.click();await expect(page.getByRole("combobox",{name:"Run state"})).toBeVisible();await expect(page.getByRole("combobox",{name:"Participant"})).toHaveCount(0);
});
test("task counts come from the server, so unloaded tasks still count",async({page})=>{
  const {report}=await fixtures(page);report.task_counts={total:120,by_status:{succeeded:60,failed:3,pending:57}};
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);await expect(page.getByRole("img",{name:"60 of 120 tasks succeeded"})).toBeVisible();await expect(page.locator("#open-work")).toContainText("3 more tasks have issues");
});
test("recovery picks an agent from the list, sends its address and offers the new assignment",async({page})=>{
  const {state}=await fixtures(page);await page.goto(`/admin/workflows/runs/${RUN_ID}#run-recovery`);
  const sheet=page.getByRole("dialog",{name:"Assign coordinator"});await sheet.getByRole("textbox",{name:"Reason",exact:true}).fill("Session ended");await sheet.locator("#run-recovery-agent").click();await page.getByRole("option",{name:/agent:console/}).click();
  await sheet.getByRole("button",{name:"Assign coordinator",exact:true}).click();await expect.poll(()=>state.calls.find(c=>c.path.endsWith("/control"))?.body).toMatchObject({action:"coordinator_recover",reason:"Session ended"});
  expect(state.calls.find(c=>c.path.endsWith("/control"))?.body.target_address_id).toBe("address-codex");await expect(page.getByText("Recovery assigned to agent:console.",{exact:true})).toBeVisible();await expect(page.getByRole("button",{name:"Copy the assignment for that agent"})).toBeVisible();
});
test("a healthy running run has nothing open and its controls in the menu",async({page})=>{
  const {report}=await fixtures(page);report.status="running";report.outcome=null;report.evaluation=null;report.finished_at=null;await page.goto(`/admin/workflows/runs/${RUN_ID}#run-controls`);
  await expect(page.getByRole("menuitem")).toHaveText(["Copy report","Open the workflow","Pause new work…","Record blocker…","Assign coordinator…","Cancel run…"]);await page.keyboard.press("Escape");
  await expect(page.locator("#open-work")).toHaveCount(0);await expect(page.locator("#result")).toHaveCount(0);await expect(page.getByText("Running",{exact:true})).toBeVisible();await expect(aboutRun(page).getByText("Started",{exact:true})).toBeVisible();await expect(aboutRun(page).getByText("Took",{exact:true})).toHaveCount(0);
});
test("coarse-pointer report actions and enlarged text retain access",async({browser})=>{
  const context=await browser.newContext({hasTouch:true,viewport:{width:390,height:844}});const page=await context.newPage();await fixtures(page);await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  const copy=page.getByRole("button",{name:"Copy link",exact:true});const bounds=await copy.boundingBox();
  // Firefox can report a 44 CSS px edge as 43.99998474121094.
  expect(Number(bounds?.height.toFixed(3))).toBeGreaterThanOrEqual(44);expect(Number(bounds?.width.toFixed(3))).toBeGreaterThanOrEqual(44);
  await page.addStyleTag({content:"html{font-size:200% !important}"});expect(await page.locator("main").evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(2);await expect(copy).toBeVisible();await context.close();
});


test("execution prerequisite failures remain distinct from an empty catalog or a prepared run",async({page})=>{
  await fixtures(page);const unavailable_reason="Agent Messaging is disabled. Definitions and prepared runs remain manageable; enable Agent Messaging for agent execution and invitations.";
  await page.route("**/admin/workflow-definitions/state",route=>route.fulfill({json:{enabled:true,messaging_enabled:false,unavailable_reason}}));
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);await expect(page.getByText(unavailable_reason,{exact:true})).toBeVisible();await expect(page.getByRole("link",{name:"Messaging options",exact:true})).toHaveAttribute("href","/admin/agent-messaging#service-state");await expect(page.getByRole("heading",{name:"Release 42 verification",exact:true})).toBeVisible();
});


test("clarification saves incomplete answers, reviews explicit approval, retries and invalidates corrected summaries", async ({page}) => {
  const {state,report}=await fixtures(page);
  const review=page.getByRole("button",{name:"Review the summary",exact:true}),confirm=page.getByRole("button",{name:"Confirm summary",exact:true}),save=page.getByRole("button",{name:"Save answers",exact:true}),release=page.getByRole("textbox",{name:"Release name",exact:true}),agreed=page.getByRole("textbox",{name:"What else was agreed",exact:true}),ready=page.getByRole("heading",{name:"Ready to start",exact:true});
  await page.goto("/admin/workflows/definitions/verify-artifacts?mode=run");
  await page.getByRole("button",{name:"Prepare run",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Answer the questions",exact:true})).toBeVisible();
  await review.click();
  await expect(page.locator("#workflow-preparation-errors")).toBeFocused();
  await expect(page.locator("#run-input-release")).toHaveAttribute("aria-invalid","true");
  await release.fill("release-42");
  await page.getByRole("button",{name:"Add a question",exact:true}).click();
  await page.getByRole("textbox",{name:"Additional question 1",exact:true}).fill("Which operating system?");
  await page.getByRole("textbox",{name:"Answer 1",exact:true}).fill("Debian");
  await expect(review).toBeDisabled();
  await save.click();
  await expect(review).toBeEnabled();
  await page.getByRole("button",{name:"Additional agreements",exact:true}).click();await agreed.fill("Use existing network");
  await review.click();
  await expect(page.locator("#execution-summary-heading")).toBeFocused();
  await expect(page.getByRole("definition").filter({hasText:"Debian"})).toBeVisible();
  await expect(page.getByText("Use existing network",{exact:true})).toBeVisible();
  expect(report.status).toBe("pending");expect(report.preparation?.confirmation).toBeNull();
  state.dropConfirm=true;
  await confirm.click();
  await expect(page.getByRole("alert")).toContainText("Save not confirmed");
  await confirm.click();
  // Nobody was told to start: the page says that an agent is missing, and the step waits instead of spinning.
  await expect(ready).toBeVisible();await expect(page.getByText("Needs an agent",{exact:true})).toBeVisible();await expect(page.getByText("Give an agent this assignment. Nothing starts by itself.",{exact:true})).toBeVisible();
  await expect(page.getByRole("list",{name:"Workflow progress",exact:true}).getByRole("listitem").filter({has:ready})).toContainText("(waiting for you)");
  const confirms=state.calls.filter(c=>c.body.action==="confirm_summary");expect(confirms).toHaveLength(2);expect(confirms[0].body).toEqual(confirms[1].body);
  await page.getByRole("button",{name:/^Questions answered/}).click();
  // Saving reopens clarification on the server: nothing to save until an answer changes, and the form says what saving does.
  await expect(save).toBeDisabled();
  await expect(page.getByText("Saving withdraws the summary; you confirm it again.",{exact:true})).toBeVisible();
  await release.fill("release-43");
  await expect(save).toBeEnabled();
  await save.click();
  await expect(review).toBeVisible();
  await expect(agreed).toHaveValue("Use existing network");
  expect(report.preparation?.confirmation).toBeNull();
  await review.click();
  await expect(page.getByRole("definition").filter({hasText:"release-43"})).toBeVisible();
  await confirm.click();
  await expect(ready).toBeVisible();await page.reload();await expect(ready).toBeVisible();
  expect(report.status).toBe("pending");expect(state.errors).toEqual([]);
});

test("answers that are not saved yet survive closing their step",async({page})=>{
  const {report,state}=await fixtures(page);report.status="pending";report.summary="";report.coordinator=null;report.results={};
  report.preparation={phase:"awaiting_confirmation",revision:2,notes:"",questions:[],confirmation:null,summary:{revision:2,title:report.title,goal:document.goal.statement,inputs:report.inputs,questions:[],tasks:document.tasks,notes:""}};
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  const step=page.getByRole("button",{name:/^Questions answered/}),answer=page.getByRole("textbox",{name:"Release name",exact:true}),confirm=page.getByRole("button",{name:"Confirm summary",exact:true});
  await step.click();await answer.fill("release-43");await expect(confirm).toBeDisabled();
  await step.click();await expect(answer).toBeHidden();
  // What holds the summary back is said where it is, and is still there to be saved.
  await expect(step).toContainText("changes not saved yet");
  await step.click();await expect(answer).toHaveValue("release-43");
  await page.getByRole("button",{name:"Save answers",exact:true}).click();
  await expect(page.getByRole("button",{name:"Review the summary",exact:true})).toBeEnabled();await expect(answer).toHaveValue("release-43");
  expect(report.inputs.release).toBe("release-43");expect(state.errors).toEqual([]);
});

for(const width of [320,1440])for(const theme of ["light","dark"] as const)test(`clarification review accessible ${theme} ${width}`,async({page},info)=>{
  const {report,state}=await fixtures(page);
  report.status="pending";report.summary="";report.coordinator=null;report.results={};
  report.preparation={phase:"awaiting_confirmation",revision:2,notes:"Review before execution",questions:[],confirmation:null,
    summary:{revision:2,title:report.title,goal:document.goal.statement,inputs:report.inputs,questions:[{id:"os",question:"Which operating system?",answer:"Debian"}],tasks:document.tasks,notes:"Review before execution"}};
  await page.setViewportSize({width,height:900});await page.emulateMedia({colorScheme:theme});await page.addInitScript(theme=>localStorage.setItem("codex.theme",theme),theme);
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  const button=page.getByRole("button",{name:"Confirm summary",exact:true});await button.focus();await expect(button).toBeFocused();
  expect(await page.locator("main").evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(2);
  const axe=await new AxeBuilder({page}).withTags(AXE).analyze();expect(axe.violations.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)}))).toEqual([]);
  await page.screenshot({path:info.outputPath(`clarification-${theme}-${width}.png`),fullPage:true});expect(state.errors).toEqual([]);
});


test("concurrent answer changes retain the local draft and require comparison before retry",async({page})=>{
  const {report,state}=await fixtures(page);report.status="pending";report.summary="";report.inputs={release:"original",copies:2,dry_run:false};
  report.preparation={phase:"clarifying",revision:1,notes:"",questions:[],summary:null,confirmation:null};
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  const answer=page.getByRole("textbox",{name:"Release name",exact:true});await answer.fill("local draft");
  report.inputs.release="another operator's answer";report.version++;
  await page.getByRole("button",{name:"Save answers",exact:true}).click();
  await expect(page.getByRole("alert")).toContainText("Run revision changed");await expect(answer).toHaveValue("local draft");
  await page.getByRole("button",{name:"Show the saved answers",exact:true}).click();
  await expect(page.getByRole("definition").filter({hasText:"another operator's answer"})).toBeVisible();await expect(answer).toHaveValue("local draft");
  await page.getByRole("button",{name:"Keep my answers",exact:true}).click();
  await page.getByRole("button",{name:"Save answers",exact:true}).click();
  await expect(page.getByText("Saved",{exact:true})).toBeVisible();
  expect(report.inputs.release).toBe("local draft");expect(state.calls.filter(c=>c.body.action==="configure").map(c=>c.body.expected_run_version)).toEqual([4,5]);expect(state.errors).toEqual([]);
});

test("required source checks retain the applicability draft and publish an explicit opt-in", async ({ page }, testInfo) => {
  const { state } = await fixtures(page);
  await page.goto("/admin/workflows/definitions/verify-artifacts?mode=edit");
  await page.getByRole("button", { name: "Add source", exact: true }).click();
  const source = page.getByRole("listitem", { name: "Source 1", exact: true });
  await source.getByRole("textbox", { name: "Title", exact: true }).fill("Linux runbook");
  await source.getByRole("textbox", { name: "Notes", exact: true }).fill("Read the Linux task instructions.");
  await moreOptions(source);
  await source.getByRole("checkbox", { name: "An agent must record that it read this before it starts" }).focus(); await page.keyboard.press("Space");
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByRole("alert").first()).toContainText("Describe the scope and operating system");
  await source.getByRole("textbox", { name: "Scope and system it must fit" }).fill("Linux hosts only");
  await editorTask(page, 1).getByRole("button", { name: /^Produce artifacts/ }).click();
  await moreOptions(editorTask(page, 1));
  await editorTask(page, 1).getByRole("group", { name: "To read first" }).getByRole("checkbox", { name: "Linux runbook" }).check();
  await page.screenshot({ path: testInfo.outputPath("source-check-editor.png"), fullPage: true });
  await publishRevision(page, "Require source applicability checks");
  await expect(page.getByText("Version 3 published", { exact: true })).toBeVisible();
  const saved = state.calls.find(c => c.path.endsWith("/revise"))!.body.document as typeof document;
  expect(saved.knowledge[0]).toMatchObject({ required_check: { applicability: "Linux hosts only" } });
  expect(saved.tasks[0].knowledge_ids).toEqual([saved.knowledge[0].id]);
  expect(state.errors).toEqual([]);
});

for (const theme of ["light", "dark"] as const) for (const width of [320, 390, 1440]) {
  test(`source receipt blockers and attribution remain readable at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    const { report, state } = await fixtures(page);
    report.document!.knowledge = [{ id: "linux", title: "Linux runbook", reference: { uri: "shared://linux-runbook" }, required_check: { applicability: "Linux production hosts only" } }];
    report.document!.tasks[0].knowledge_ids = ["linux"];
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript(theme => localStorage.setItem("codex.theme", theme), theme);
    await page.route(`**/admin/workflow-runs/${RUN_ID}/tasks/produce*`, route => route.fulfill({ json: {
      task: report.tasks[0], attempts: [], next_cursor: null,
      knowledge: { subject: { name: "Artifact reviewer", address_id: AGENT_ID, binding_generation: 2 }, role: "coordinator", checks: [
        { knowledge_id: "linux", title: "Linux runbook", uri: `shared://linux-runbook/${"long-scope-".repeat(20)}`, applicability: "Linux production hosts only", blocker: "applicability_mismatch", receipt: { event_id: "receipt", actor: { name: "Artifact reviewer" }, recorded_at: report.updated_at, source: { read_at: report.updated_at, digest: "a".repeat(64), applicability_reason: "The target is Windows; use a matching runbook before claiming this task." } } },
        { knowledge_id: "missing", title: "Unread source", uri: "shared://unread", applicability: "Current host", blocker: "missing_receipt", receipt: null },
      ] },
    } }));
    await page.goto(`/admin/workflows/runs/${RUN_ID}`);
    await taskRow(page, /^Produce artifacts/).click();
    const checks = page.getByRole("region", { name: "Required source checks" });
    await expect(checks).toContainText("To read before it starts");
    await expect(checks).toContainText("Stated by Artifact reviewer, the coordinator (session binding 2). The server did not check the content.");
    await expect(checks).toContainText("Applicability mismatch");
    await expect(checks).toContainText("The target is Windows; use a matching runbook before claiming this task.");
    await expect(checks).toContainText("Missing receipt");
    expect(await page.locator("main").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(2);
    const axe = await new AxeBuilder({ page }).include('[aria-label="Required source checks"]').analyze();
    expect(axe.violations).toEqual([]);
    await checks.screenshot({ path: testInfo.outputPath("source-checks.png") });
    expect(state.errors).toEqual([]);
  });
}

test("a task nobody took yet says which source has to be read before it starts", async ({ page }) => {
  const { report, state } = await fixtures(page);
  Object.assign(report, { status: "running", outcome: null, evaluation: null, summary: "" });
  report.document!.knowledge = [{ id: "linux", title: "Linux runbook", reference: { uri: "shared://linux-runbook" }, required_check: { applicability: "Linux hosts only" } }];
  report.document!.tasks[0].knowledge_ids = ["linux"];
  for (const task of report.tasks) Object.assign(task, { status: "pending", attempt_no: 0, claim: null });
  await page.route(`**/admin/workflow-runs/${RUN_ID}/tasks/produce*`, route => route.fulfill({ json: {
    task: report.tasks[0], attempts: [], next_cursor: null,
    knowledge: { subject: null, role: null, checks: [{ knowledge_id: "linux", title: "Linux runbook", uri: "shared://linux-runbook", applicability: "Linux hosts only", blocker: "missing_receipt", receipt: null }] },
  } }));
  let asked = 0;
  await page.route(`**/admin/workflow-runs/${RUN_ID}/tasks/verify*`, route => { asked += 1; return route.fallback(); });
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  await taskRow(page, /^Produce artifacts/).click();
  const checks = page.getByRole("region", { name: "Required source checks" });
  await expect(checks).toContainText("Missing receipt");
  await expect(checks).toContainText("No agent is on this task yet. Each one has to read them itself.");
  // A task that nothing holds back has nothing to look up.
  await taskRow(page, /^Verify hashes/).click();
  await expect(page.getByText("Compare both hashes with the files.", { exact: true })).toBeVisible();
  expect(asked).toBe(0); expect(state.errors).toEqual([]);
});

for (const width of [320, 1440]) for (const theme of ["light", "dark"] as const) test(`nested final handover prioritizes follow-up and keeps evidence usable ${theme} ${width}`, async ({page, context, browserName}, info) => {
  if (browserName === "chromium") {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  } else {
    // Firefox/WebKit do not expose Chromium's clipboard permission names.
    // Capture the real UI writeText call while preserving the payload assertion.
    await page.addInitScript(() => {
      let copied = "";
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async (value: string) => { copied = value; },
        readText: async () => copied,
      } });
    });
  }
  const {report, state} = await fixtures(page);
  report.status = "completed"; report.outcome = "partial"; report.completed_at = report.finished_at;
  report.summary = "The host is available. Backup acceptance remains open.";
  report.open_items = ["Run the first full backup when the shared storage service is idle."];
  report.criteria = [...report.criteria!, {id:"backup", status:"not_met", reason:"No successful backup or restore proof yet."}];
  report.results = {handover: {fqdn:"test01.example.test", ip:"10.0.0.37/24", vcpus:2, enabled:true, optional:null, ipam:{id:1679, state:"Used"}, resolvers:["10.0.0.53","10.1.0.53"], production_changes:["Created the VM", "Enrolled the host"], proof_url:"https://example.test/proof", unsafe:"javascript:alert(1)"}, tests_not_run:["First backup and restore"]};
  report.evaluation = {version:2, status:"final", applied_version:2, draft:{decision:"revise", reason:"Clarified backup acceptance.", findings:[{text:"Backup checks need their own acceptance criteria."}], lessons:["Check the shared service before starting."]}};
  await page.setViewportSize({width, height:900}); await page.emulateMedia({colorScheme:theme}); await page.addInitScript(theme=>localStorage.setItem("codex.theme",theme),theme);
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  const openWork=page.locator("#open-work"), handover=page.locator("#handover"), acceptance=page.locator("#acceptance");
  await expect(openWork).toContainText(report.open_items[0] as string);
  expect(await openWork.evaluate(el=>el.getBoundingClientRect().top)).toBeLessThan(await handover.evaluate(el=>el.getBoundingClientRect().top));
  await expect(acceptance).toContainText("1 of 2 checks met");
  // What was not met explains itself; what was met says why when somebody asks.
  await expect(page.getByText("No successful backup or restore proof yet.",{exact:true})).toBeVisible();
  await expect(page.getByText("Both hashes match.",{exact:true})).not.toBeVisible();
  await acceptance.getByRole("button",{name:/^Both artifact hashes are verified/}).focus(); await page.keyboard.press("Enter");
  await expect(page.getByText("Both hashes match.",{exact:true})).toBeVisible();
  await expect(handover.getByText("FQDN",{exact:true})).toBeVisible();
  await expect(handover.getByText("10.0.0.37/24",{exact:true})).toBeVisible();
  await expect(handover.getByText("Yes",{exact:true})).toBeVisible();
  await expect(handover.getByText("Not recorded",{exact:true})).toBeVisible();
  await expect(handover.getByRole("listitem").filter({hasText:"Created the VM"})).toBeVisible();
  await expect(handover.getByRole("link",{name:"https://example.test/proof"})).toHaveAttribute("href","https://example.test/proof");
  expect(await page.locator('a[href^="javascript:"]').count()).toBe(0);
  await expect(handover.locator("pre")).not.toBeVisible();
  // Each task keeps its evidence closed until it is asked for.
  const evidence=page.getByRole("link",{name:"Artifact hashes",exact:true}), produce=taskRow(page,/^Produce artifacts/);
  await expect(taskRow(page,/./)).toHaveCount(2); await expect(produce).toHaveAttribute("aria-expanded","false"); await expect(evidence).toHaveCount(0);
  await produce.click(); await expect(evidence).toBeVisible();
  const raw=handover.getByRole("button",{name:"Raw JSON",exact:true});
  await raw.click(); await expect(handover.locator("pre")).toContainText('"ipam": {');
  await raw.click(); await expect(handover.locator("pre")).not.toBeVisible();
  await runMenu(page,"Copy report");
  await expect(page.getByText("Report copied",{exact:true})).toBeVisible();
  const copied=await page.evaluate(()=>navigator.clipboard.readText());
  expect(copied).toBe(reportText(report));
  expect(copied).toContain("Outcome: Partial"); expect(copied).toContain(report.open_items[0]); expect(copied).toContain("FQDN: test01.example.test"); expect(copied).toContain("First backup and restore"); expect(copied).toContain("Full report and evidence:");
  await page.evaluate(()=>{ location.hash="#open-work"; }); await expect(openWork).toBeInViewport();
  expect(await page.locator("main").evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(2);
  const axe=await new AxeBuilder({page}).withTags(AXE).analyze(); expect(axe.violations.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)}))).toEqual([]);
  await page.screenshot({path:info.outputPath(`nested-handover-${theme}-${width}.png`), fullPage:true}); expect(state.errors).toEqual([]);
});

for (const width of [320, 390, 1440]) for (const theme of ["light", "dark"] as const) test(`preparation workspace ${theme} ${width}`, async ({page}, info) => {
  const {report,state} = await fixtures(page);
  report.status = "pending"; report.outcome = null; report.summary = ""; report.inputs = {release: "A long description of the release and its acceptance criteria. ".repeat(6), copies: 0, dry_run: false};
  report.preparation = {phase:"clarifying",revision:1,notes:"",questions:[{id:"scope",question:"Explain the scope and constraints. ".repeat(6),answer:""}],summary:null,confirmation:null};
  await page.setViewportSize({width,height:900}); await page.emulateMedia({colorScheme:theme});
  await page.addInitScript(theme => localStorage.setItem("codex.theme",theme),theme);
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  const answer = page.getByRole("textbox",{name:"Release name",exact:true});
  expect(await answer.evaluate(el => el.tagName)).toBe("TEXTAREA");
  await expect(page.getByRole("spinbutton",{name:"Copies",exact:true})).toHaveValue("0");
  await expect(page.getByRole("combobox",{name:"Dry run",exact:true})).toHaveText("No");
  const select = page.getByRole("combobox",{name:"Region",exact:true});
  await select.focus(); await page.keyboard.press("Enter");
  await page.getByRole("option",{name:"east",exact:true}).click();
  await page.getByRole("button",{name:"Save answers",exact:true}).click();
  await expect(page.getByText("Saved",{exact:true})).toBeVisible();
  expect(report.inputs).toMatchObject({copies:0,dry_run:false,region:"east"});
  expect(await page.locator("main").evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(2);
  const axe=await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21aa","wcag22aa"]).analyze();
  expect(axe.violations.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)}))).toEqual([]);
  await page.getByRole("heading",{name:"Answer the questions",exact:true}).scrollIntoViewIfNeeded();
  await page.screenshot({path:info.outputPath(`preparation-${theme}-${width}.png`)});
  expect(state.errors).toEqual([]);
});

test("web confirmation displays queued handoff without claiming execution started", async ({page}) => {
  const {report} = await fixtures(page);
  report.status="pending"; report.outcome=null;
  report.preparation={phase:"awaiting_confirmation",revision:2,notes:"",questions:[],confirmation:null,
    summary:{revision:2,title:report.title,goal:document.goal.statement,inputs:report.inputs,questions:[],tasks:document.tasks,notes:""}};
  await page.goto(`/admin/workflows/runs/${RUN_ID}`);
  await page.getByRole("button",{name:"Confirm summary",exact:true}).click();
  await expect(page.getByText("The start message is queued for the coordinator. No work has started yet.",{exact:true})).toBeVisible();
  await expect(page.getByRole("heading",{name:"Ready to start",exact:true})).toBeVisible();
  expect(report.status).toBe("pending");
});
