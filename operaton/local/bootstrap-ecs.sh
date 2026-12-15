#!/usr/bin/env bash
# Runs operaton/bootstrap.sql on Operaton's Aurora cluster through the db-admin
# ECS task, then checks what it set up.
# The task runs the engine's image with psql as its entry point, in the
# cluster's subnets and security groups, as the master user `administrator`;
# ECS injects the master password from the RDS-managed secret, so this script
# never sees it and nothing needs a network path from the caller to the
# cluster.
#
#   terraform output -json operaton_db_admin_run_task > run-task.json
#   AWS_PROFILE=example-termag AWS_REGION=us-east-2 \
#     operaton/local/bootstrap-ecs.sh run-task.json
#
# run-task.json is the termag-orchestrator workspace's output
# operaton_db_admin_run_task: {cluster, task_definition, container,
# network_configuration}. It is null until operaton_image_tag is set.
#
# The caller (an admin's SSO session) needs ecs:RunTask on the task definition,
# iam:PassRole on termag-operaton-db-admin-execution, ecs:DescribeTasks on the
# task, and logs:GetLogEvents on /termag/operaton. Needs bash, the AWS CLI v2
# and jq. Prints the task's log and exits with psql's exit code.
set -euo pipefail

export AWS_REGION="${AWS_REGION:-us-east-2}"
log_group="${OPERATON_LOG_GROUP:-/termag/operaton}"
input="${1:?usage: bootstrap-ecs.sh <run-task.json (terraform output -json operaton_db_admin_run_task)>}"
here="$(cd "$(dirname "$0")/.." && pwd)"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# The bare value, or a whole `terraform output -json` (its .value).
jq -e 'if type == "object" and has("operaton_db_admin_run_task") then .operaton_db_admin_run_task.value else . end
       | if type == "object" and has("value") and (has("cluster") | not) then .value else . end' "$input" > "$tmp/run-task.json" \
  || { echo "bootstrap-ecs: $input holds no run-task object (null until operaton_image_tag is set)" >&2; exit 2; }
for k in cluster task_definition container network_configuration; do
  jq -e --arg k "$k" 'has($k) and .[$k] != null' "$tmp/run-task.json" >/dev/null \
    || { echo "bootstrap-ecs: $input has no $k" >&2; exit 2; }
done
cluster="$(jq -r .cluster "$tmp/run-task.json")"
task_definition="$(jq -r .task_definition "$tmp/run-task.json")"
container="$(jq -r .container "$tmp/run-task.json")"
jq .network_configuration "$tmp/run-task.json" > "$tmp/network.json"

# bootstrap.sql without its comment lines (the overrides are size-limited),
# then the check: print what was set up, and fail the run if it is wrong.
# operaton_members counts memberships that inherit or can SET ROLE: it must be
# 0. PostgreSQL 16+ also records an ADMIN-only grant of operaton to
# administrator, which created it; that confers no privileges and is not
# counted.
{
  grep -v -E '^[[:space:]]*(--|$)' "$here/bootstrap.sql"
  cat <<'SQL'
SELECT r.rolname, pg_has_role(r.rolname, 'rds_iam', 'member') AS iam_only, r.rolconnlimit, (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'operaton') AS db_owner, (SELECT count(*) FROM pg_auth_members m WHERE m.roleid = r.oid AND (m.inherit_option OR m.set_option)) AS operaton_members, has_database_privilege('public', 'operaton', 'CONNECT') AS public_connect FROM pg_roles r WHERE r.rolname = 'operaton';
DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = 'operaton' AND pg_has_role(r.rolname, 'rds_iam', 'member') AND r.rolconnlimit = 40 AND (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'operaton') = 'operaton' AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.roleid = r.oid AND (m.inherit_option OR m.set_option)) AND NOT has_database_privilege('public', 'operaton', 'CONNECT')) THEN RAISE EXCEPTION 'bootstrap check failed: see the row above'; END IF; END $$;
SQL
} > "$tmp/operaton.sql"

jq -n --arg name "$container" --rawfile sql "$tmp/operaton.sql" \
  '{containerOverrides: [{name: $name, environment: [{name: "OPERATON_SQL", value: $sql}]}]}' \
  > "$tmp/overrides.json"
# ECS limits a run's overrides to 8192 characters of JSON (bytes here, which is
# never fewer).
size="$(jq -c . "$tmp/overrides.json" | tr -d '\n' | wc -c | tr -d ' ')"
if (( size > 8192 )); then
  echo "bootstrap-ecs: the overrides are $size bytes, over ECS's 8192 limit" >&2
  exit 2
fi

echo "== run-task $task_definition on $cluster (overrides: $size bytes)"
aws ecs run-task --cluster "$cluster" --task-definition "$task_definition" \
  --launch-type FARGATE --count 1 \
  --network-configuration "file://$tmp/network.json" \
  --overrides "file://$tmp/overrides.json" \
  --started-by operaton-bootstrap --output json > "$tmp/run.json"
if jq -e '(.failures // []) | length > 0' "$tmp/run.json" >/dev/null; then
  echo "bootstrap-ecs: run-task failed:" >&2
  jq '.failures' "$tmp/run.json" >&2
  exit 1
fi
task_arn="$(jq -r '.tasks[0].taskArn // empty' "$tmp/run.json")"
[[ -n "$task_arn" ]] || { echo "bootstrap-ecs: run-task returned no task" >&2; exit 1; }
task_id="${task_arn##*/}"
echo "== task $task_id; waiting for it to stop"

aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task_arn"
aws ecs describe-tasks --cluster "$cluster" --tasks "$task_arn" --output json > "$tmp/task.json"
exit_code="$(jq -r --arg name "$container" '.tasks[0].containers[] | select(.name == $name) | .exitCode // empty' "$tmp/task.json")"
echo "== stopped: $(jq -r '.tasks[0].stoppedReason // "no reason"' "$tmp/task.json")"
echo "== container $container: exit code ${exit_code:-none}, $(jq -r --arg name "$container" '.tasks[0].containers[] | select(.name == $name) | .reason // "no reason"' "$tmp/task.json")"

# The task's output. The password is only in the task's environment, never in
# its log. awslogs can lag the stop by a few seconds. Printing it is
# best-effort: a CloudWatch or parsing error ends the log, never the run, so
# the exit code below is always psql's.
stream="db-admin/$container/$task_id"
echo "== log $log_group $stream"
: > "$tmp/log.json"
for _ in 1 2 3 4 5 6; do
  if aws logs get-log-events --log-group-name "$log_group" --log-stream-name "$stream" \
       --start-from-head --output json > "$tmp/log.json" 2>/dev/null \
     && jq -e '.events | length > 0' "$tmp/log.json" >/dev/null 2>&1; then
    break
  fi
  sleep 5
done
token=""
while [[ -s "$tmp/log.json" ]]; do
  jq -r '.events[].message' "$tmp/log.json" \
    || { echo "bootstrap-ecs: could not parse the log" >&2; break; }
  next="$(jq -r '.nextForwardToken // empty' "$tmp/log.json" 2>/dev/null)" || next=""
  [[ -n "$next" && "$next" != "$token" ]] || break
  token="$next"
  # A nextForwardToken pages forward only with --start-from-head (GetLogEvents
  # requires startFromHead=true for it).
  aws logs get-log-events --log-group-name "$log_group" --log-stream-name "$stream" \
    --start-from-head --next-token "$token" --output json > "$tmp/log.json" \
    || { echo "bootstrap-ecs: could not read the rest of the log" >&2; break; }
  jq -e '.events | length > 0' "$tmp/log.json" >/dev/null 2>&1 || break
done

if [[ -z "$exit_code" ]]; then
  echo "bootstrap-ecs: psql's exit code is missing (the container did not run)" >&2
  exit 1
fi
exit "$exit_code"
