# syntax=docker/dockerfile:1.7
#
# termag's Operaton image: the Agent processes engine.
#
# Operaton Run, pinned by version and digest, with what termag does not use
# removed (the invoice example, H2, MySQL Connector/J, Groovy, the web apps,
# Swagger UI, the OAuth2 module and the JMX Prometheus agent), and what it
# needs added: the AWS Advanced JDBC Wrapper for Aurora IAM auth, Amazon's RDS
# CA bundle, and termag's config.
#
# Build from the repo root:  docker build -f operaton/Dockerfile operaton
# Local run (Postgres + a fake ECS credentials endpoint): operaton/compose.yaml.

ARG OPERATON_VERSION=2.2.2
ARG OPERATON_DIGEST=sha256:5e6fcf15868877232b93a6313cc39c59f499f47c10b774d62c721e6acbe38b32
# The build stage's image, by digest too.
ARG MAVEN_IMAGE=maven:3.9-eclipse-temurin-17@sha256:1a352420f7aba21f5ad08df31bab55f74c013fb491f1ae8ab1dd7ff9ed698584

# --- userlib jars: the JDBC wrapper and the AWS SDK slice it needs ----------
# Jars are platform-independent: fetch them on the build host, no emulation.
FROM --platform=$BUILDPLATFORM ${MAVEN_IMAGE} AS deps
WORKDIR /build
COPY pom.xml .
RUN --mount=type=cache,target=/root/.m2 \
    mvn -B -q dependency:copy-dependencies \
      -DincludeScope=runtime \
      -DexcludeGroupIds=org.slf4j,com.fasterxml.jackson.core,com.zaxxer \
      -DoutputDirectory=/build/userlib \
 && ls /build/userlib

# --- runtime ----------------------------------------------------------------
FROM operaton/operaton:${OPERATON_VERSION}@${OPERATON_DIGEST} AS runtime
ARG OPERATON_VERSION

USER root
# Drop what termag never runs. Groovy is removed so a model-written scriptTask
# has no language to run in; H2 and MySQL because the engine only talks to
# Postgres; the web apps and Swagger because the only client is the
# orchestrator's REST calls (and they would be more surface to authenticate);
# the JMX Prometheus agent because health is the actuator's (its bundled
# snakeyaml carries HIGH CVEs). The base's sbom.cdx.json goes too: it lists the
# removed web apps' npm packages, so it no longer describes this image, and
# scanners report them as if they shipped.
# curl is for the health check. postgresql17-client (psql) is for the db-admin
# ECS task, which runs this image with psql as its entry point to apply
# bootstrap.sql and break-glass SQL on the Aurora cluster
# (operaton/local/bootstrap-ecs.sh); the engine never calls it.
# apk upgrade takes Alpine's fixes released since the base image was built;
# the scan in .github/workflows/operaton-image.yml fails on any left over.
RUN rm -f /operaton/configuration/userlib/groovy-*.jar \
          /operaton/configuration/userlib/h2-*.jar \
          /operaton/configuration/userlib/mysql-connector-*.jar \
 && rm -rf /operaton/internal/example \
           /operaton/internal/webapps \
           /operaton/internal/webapps-neo \
           /operaton/internal/swaggerui \
           /operaton/internal/oauth2 \
           /operaton/javaagent \
           /operaton/configuration/keystore/* \
 && rm -f /operaton/sbom.cdx.json \
 && install -d -m 0755 /operaton/certs \
 && apk upgrade --no-cache \
 && apk add --no-cache curl postgresql17-client

COPY --from=deps --chown=root:root /build/userlib/ /operaton/configuration/userlib/
COPY --chown=root:root configuration/production.yml /operaton/configuration/production.yml

# TLS to Aurora is verified against Amazon's bundle (sslmode=verify-full in
# SPRING_DATASOURCE_URL), as the orchestrator's image does.
ADD --chown=root:root --chmod=0644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /operaton/certs/rds-global-bundle.pem

LABEL org.opencontainers.image.title=termag-operaton \
      org.opencontainers.image.source=https://github.com/example-org/termag \
      org.opencontainers.image.licenses=Apache-2.0 \
      dev.operaton.version=${OPERATON_VERSION}

# The base image's UID. Nothing under /operaton is writable by it except what
# the base already owns; the task runs with a read-only root filesystem and a
# /tmp volume (Tomcat's work directory).
USER operaton
# Fail the build, not the first connection, if the runtime user cannot read
# what the JDBC URL and the loader path point at, or cannot run psql (the
# db-admin task's entry point, which reads the same CA bundle).
RUN test -r /operaton/certs/rds-global-bundle.pem \
 && test -r /operaton/configuration/production.yml \
 && for f in /operaton/configuration/userlib/*.jar; do test -r "$f" || exit 1; done \
 && psql --version
ENV JAVA_OPTS="-XX:MaxRAMPercentage=50 -XX:+ExitOnOutOfMemoryError -Djava.io.tmpdir=/tmp" \
    TZ=UTC

EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/actuator/health || exit 1

# REST only, with termag's production.yml. No Swagger UI (not passing
# --swaggerui), no example, no web apps.
CMD ["./operaton.sh", "--rest", "--production"]
