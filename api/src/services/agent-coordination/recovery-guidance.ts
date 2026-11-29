/** Recovery instructions do not grant ownership; the server re-checks every rule below. */
export const CLAIM_RECOVERY_GUIDANCE =
  ' Your own claim: reconnect its original native instance, or, from a later binding of the same launch (after a client restart) or a resumed exact native transcript whose earlier lifecycle is detached, call resource_claim_status({claim_id,renew:true}) to continue it or resource_claim_release to release it. ' +
  'A matching agent UUID alone is insufficient (a fresh conversation reuses it); reported_unknown outcomes cannot be renewed, only released. ' +
  'Another agent\'s claim: when you are the only agent present (no other agent connected on the hosts it names, or anywhere for a remote target, its owner disconnected for at least 60 seconds and no live merge lease of another agent), you may release an uncertain or waiting claim yourself with resource_claim_release, outcome completed or canceled and a reason; it is audited and the owner is notified. Never release an active claim of a connected agent. ' +
  'Recover the Git registration separately with git_register using the same absolute worktree_path and current clone/branch/HEAD facts. ' +
  'Otherwise nobody keeps an offline agent\'s claim: once its owner session has ended, or the owner has been disconnected for 5 minutes, or a later binding or successor has not continued it within 5 minutes, the claim is released automatically (audited as agent_coordination.session_ended_release or agent_coordination.owner_offline_release). ' +
  'Only a reported_unknown outcome with other agents present needs an operator: verify the operation ended and use POST /admin/agent-messaging/scopes/resolve with an audited reason.';

export const GIT_RECOVERY_GUIDANCE =
  ' Reconnect the original native instance, or from a later binding of the same launch or a resumed exact native transcript whose earlier lifecycle is detached, call git_register using the same absolute worktree_path and current clone/branch/HEAD facts before retrying. ' +
  'Recover its resource claims separately with resource_claim_status({claim_id,renew:true}); a matching agent UUID alone is insufficient and reported_unknown outcomes cannot be renewed. ' +
  'Registration recovery withdraws prior merge grants; request a fresh merge lease. ' +
  'A registration whose owner session ended, whose owner has been disconnected for 5 minutes, or that a later binding or successor did not continue within 5 minutes, is abandoned automatically (with its merge requests) and its worktree_path can then be registered by any session; wait for that instead of evicting it.';
