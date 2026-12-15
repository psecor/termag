-- The `operaton` role on Operaton's own Aurora cluster (
-- "Database"). The cluster module already created the database `operaton`
-- (named after its service_name), owned by the master user `administrator`;
-- this hands it to an IAM-only role. Run once as `administrator`, connected to
-- the `operaton` database. Safe to re-run.
--
-- On Aurora, through the db-admin ECS task, which runs psql from the engine's
-- image in the cluster's subnets and security groups; ECS gives it the master
-- password, so the operator never handles it:
--   operaton/local/bootstrap-ecs.sh <run-task.json>
-- Locally, operaton/compose.yaml runs it with psql against postgres:17, as a
-- non-superuser `administrator` and with a stand-in `rds_iam` role.
--
-- Plain SQL for psql (bootstrap-ecs.sh drops the comment lines to fit ECS's
-- overrides limit, so a statement must not depend on one).

DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'operaton') THEN CREATE ROLE operaton LOGIN; END IF; END $$;

-- IAM tokens only: a role in rds_iam cannot log in with a password.
GRANT rds_iam TO operaton;

-- 2 tasks × a pool of 10, plus a rolling deploy's extra task; the rest of
-- max_connections stays free for the master user's break-glass sessions.
ALTER ROLE operaton CONNECTION LIMIT 40;

-- Handing the database over, and then setting its CONNECT privileges, needs
-- the master user to be a member of operaton: it is not a superuser, so after
-- the transfer only the owner (or a member) can change the database's ACL; a
-- non-owner's REVOKE is a warning and a no-op. But a member of operaton is an
-- indirect member of rds_iam, and Aurora then refuses its password (nested
-- grants count). So the membership lives only inside this one statement:
-- granted, used, revoked, in one transaction on one connection that has
-- already authenticated. administrator keeps password sign-in for the db-admin
-- task and break-glass.
-- Only operaton and administrator connect to the database: PUBLIC has CONNECT
-- on every database by default, and administrator keeps it for the db-admin
-- task and break-glass (a privilege, not a membership, so its password still works).
DO $$ BEGIN GRANT operaton TO CURRENT_USER; ALTER DATABASE operaton OWNER TO operaton; REVOKE CONNECT ON DATABASE operaton FROM PUBLIC; GRANT CONNECT ON DATABASE operaton TO operaton; GRANT CONNECT ON DATABASE operaton TO CURRENT_USER; REVOKE operaton FROM CURRENT_USER; END $$;
