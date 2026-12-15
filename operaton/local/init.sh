#!/bin/sh
# postgres:17 init for the local run, shaped like Operaton's Aurora cluster:
#   * `administrator`, a non-superuser with CREATEROLE and CREATEDB, standing in
#     for Aurora's master user (rds_superuser is not a PostgreSQL superuser);
#   * a stand-in for Aurora's rds_iam role, which administrator can grant;
#   * the `operaton` database the cluster module creates, owned by
#     administrator;
# then operaton/bootstrap.sql, unchanged, as administrator. A statement that
# needs more than the master user has fails or is a no-op here as on Aurora.
set -e
psql -v ON_ERROR_STOP=1 -U postgres -d postgres <<'SQL'
CREATE ROLE administrator LOGIN CREATEROLE CREATEDB;
SET ROLE administrator;
CREATE ROLE rds_iam NOLOGIN;
CREATE DATABASE operaton;
SQL
psql -v ON_ERROR_STOP=1 -U administrator -d operaton -f /bootstrap.sql
