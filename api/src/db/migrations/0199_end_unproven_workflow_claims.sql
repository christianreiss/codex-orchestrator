-- 0196 ended workflow task claims from before connection ownership by matching
-- claim_ownership_mode='timed'. Every start of 0.9.248 or older had already
-- rewritten such held claims to 'connection', with a NULL native instance id
-- where the session had no native control row, so 0196 found none of them and
-- 0197 dropped the column. Since connection ownership every claim records its
-- native instance id, so a held claim without one can never be proven: renew,
-- release, result and a new claim are all refused and the run cannot finish.
-- End it as 0196 does. Idempotent: an ended claim has no owner address.
UPDATE workflow_run_tasks
SET status=IF(status='running','uncertain',status), claim_owner_address_id=NULL, claim_session_id=NULL, claim_binding_generation=NULL,
    claim_token_hash=NULL, claim_recovery=0, reason='Claim from before connection ownership ended', version=version+1
WHERE claim_owner_address_id IS NOT NULL AND claim_native_instance_id IS NULL;
