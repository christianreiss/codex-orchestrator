import type {OwnerStateSnapshot} from '../control-plane/state/store.js';
/** Shared resolver for bus groups, room chat and upload paths. Membership never comes from subscriptions. */
export function ownedWorkflowRunGroup(state:OwnerStateSnapshot,groupId:string){const run=state.table('workflowRuns').all().find(r=>r.communicationGroupId===groupId);if(!run)return null;return{run,members:state.table('workflowRunMembers').by('runId',run.id),closed:run.status==='completed'};}
