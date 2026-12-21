import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readOperatorSource } from './sbc-operator-source.mjs';

const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
const projectDirectory = join(scriptsDirectory, '..');
const deploymentScript = join(scriptsDirectory, 'deploy-sbc-api-rolling.sh');
const deploymentSource = await readOperatorSource(deploymentScript);
const retiredAllInOneUpdaterSource = await readFile(
  join(scriptsDirectory, 'sbc_update.sh'),
  'utf8',
);
assert.match(
  retiredAllInOneUpdaterSource,
  /sbc_update\.sh is retired and intentionally performs no update\./u,
  'the unsafe legacy all-in-one updater must remain explicitly retired',
);
assert.match(
  retiredAllInOneUpdaterSource,
  /exit 78\s*$/u,
  'the retired updater must fail closed with a stable refusal status',
);
assert.doesNotMatch(
  retiredAllInOneUpdaterSource,
  /^\s*(?:git\s+(?:pull|fetch|switch)\b|docker\s+compose\b|sudo\b)/mu,
  'the retired updater must not retain a repository or container mutation path',
);
const configuredScenarioTimeout = Number.parseInt(
  process.env.DIVA_ROLLING_TEST_TIMEOUT_MS
    ?? (process.platform === 'win32' ? '900000' : '300000'),
  10,
);
assert.ok(
  Number.isSafeInteger(configuredScenarioTimeout) && configuredScenarioTimeout >= 60_000,
  'DIVA_ROLLING_TEST_TIMEOUT_MS must be an integer of at least 60000',
);
const playerCommit = spawnSync('git', ['rev-parse', 'HEAD'], {
  cwd: projectDirectory,
  encoding: 'utf8',
}).stdout.trim();
assert.match(playerCommit, /^[0-9a-f]{40}$/u);
const playerAncestorResult = spawnSync('git', ['rev-parse', '--verify', 'HEAD^'], {
  cwd: projectDirectory,
  encoding: 'utf8',
});
assert.equal(
  playerAncestorResult.status,
  0,
  `git rev-parse --verify HEAD^ failed: ${playerAncestorResult.stderr.trim() || 'no stderr'}`,
);
assert.equal(
  playerAncestorResult.stderr,
  '',
  `git rev-parse --verify HEAD^ wrote stderr: ${playerAncestorResult.stderr.trim()}`,
);
const playerAncestorCommit = playerAncestorResult.stdout.trim();
assert.match(playerAncestorCommit, /^[0-9a-f]{40}$/u);
const qdrantImageId = `sha256:${'1'.repeat(64)}`;
const qdrantDockerfileSha256 = 'cd094d3ab1147d5ca9e4369a9bb1e41d0bdac0bd9989a1769bc0b04a557796c1';
const postgresImageId = `sha256:${'2'.repeat(64)}`;
const postgresMigrateImageId = `sha256:${'7'.repeat(64)}`;
const oldApiAImageId = `sha256:${'a'.repeat(64)}`;
const oldApiBImageId = `sha256:${'b'.repeat(64)}`;
const oldGatewayImageId = `sha256:${'c'.repeat(64)}`;
const oldWebImageId = `sha256:${'d'.repeat(64)}`;
const newApiImageId = `sha256:${'e'.repeat(64)}`;
const newGatewayImageId = `sha256:${'f'.repeat(64)}`;
const newWebImageId = `sha256:${'9'.repeat(64)}`;
const legacyApiImageId = `sha256:${'8'.repeat(64)}`;
const backendEnvironmentFixture = [
  'POSTGRES_PASSWORD=deterministic-test-only',
  'PAGES_PROXY_KEY=deterministic-test-only',
  '',
].join('\n');
const postgresImageReference = 'diva-player-postgres:16.16-pgvector-0.8.6-hardened-r1';
const postgresMigrateImageReference = 'diva-player-postgres-migrate:16.16-hardened-r1';
const fakeStatefulComposeConfig = {
  services: {
    api_a: {
      image: 'diva-player-api:local',
      environment: { Application__Name: 'DivaApiA', SHARED_SECRET: 'test-api-secret' },
      networks: { default: null },
    },
    api_b: {
      image: 'diva-player-api:local',
      environment: { Application__Name: 'DivaApiB', SHARED_SECRET: 'test-api-secret' },
      networks: { default: null },
    },
    api_gateway: {
      image: 'diva-player-api-gateway:local',
      environment: {},
      networks: { default: null },
    },
    web: {
      image: 'diva-player-web:local',
      environment: {},
      networks: { default: null },
    },
    migrate: {
      image: postgresMigrateImageReference,
      environment: { SHARED_SECRET: 'test-api-secret' },
      networks: { default: null },
    },
    postgres: {
      image: postgresImageReference,
      environment: {
        POSTGRES_DB: 'vocadb',
        POSTGRES_PASSWORD: 'test-secret',
        UNICODE_CONTRACT_SENTINEL: '初音ミク🎵',
      },
      networks: { default: null },
      read_only: false,
      volumes: [{ type: 'volume', source: 'postgres_data', target: '/var/lib/postgresql/data' }],
    },
    qdrant: {
      image: 'diva-player-qdrant:v1.19.0-hardened-r1',
      environment: { QDRANT__TELEMETRY_DISABLED: 'true' },
      networks: { default: null },
      read_only: true,
      volumes: [{ type: 'volume', source: 'qdrant_data', target: '/qdrant/storage' }],
    },
  },
  volumes: {
    postgres_data: { name: 'backend_postgres_data' },
    qdrant_data: { name: 'backend_qdrant_data' },
  },
  networks: { default: { name: 'backend_default' } },
};

function deepSort(value) {
  if (Array.isArray(value)) return value.map(deepSort);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, deepSort(value[key])]));
  }
  return value;
}

function jsonEnsureAscii(value) {
  return JSON.stringify(value).split('').map(character => {
    const codeUnit = character.charCodeAt(0);
    return codeUnit > 0x7f ? `\\u${codeUnit.toString(16).padStart(4, '0')}` : character;
  }).join('');
}

function statefulProjectionSha256(configuration) {
  const services = {};
  const volumeSources = new Set();
  const networkSources = new Set();
  for (const serviceName of ['postgres', 'qdrant']) {
    const service = structuredClone(configuration.services[serviceName]);
    service.environment = Object.fromEntries(Object.entries(service.environment)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => [
        key,
        createHash('sha256').update(jsonEnsureAscii([key, value])).digest('hex'),
      ]));
    for (const mount of service.volumes ?? []) {
      if (mount.type === 'volume') volumeSources.add(mount.source);
    }
    for (const network of Object.keys(service.networks ?? {})) networkSources.add(network);
    services[serviceName] = service;
  }
  const selectDefinitions = (kind, sources) => Object.fromEntries([...sources].sort().map(source => {
    const matches = Object.entries(configuration[kind])
      .filter(([key, definition]) => key === source || definition?.name === source);
    assert.equal(matches.length, 1);
    return matches[0];
  }));
  const projection = deepSort({
    schema: 1,
    services,
    volumes: selectDefinitions('volumes', volumeSources),
    networks: selectDefinitions('networks', networkSources),
  });
  return createHash('sha256').update(`${jsonEnsureAscii(projection)}\n`).digest('hex');
}
const statefulComposeProjectionSha256 = statefulProjectionSha256(fakeStatefulComposeConfig);
const driftedStatefulComposeConfig = structuredClone(fakeStatefulComposeConfig);
driftedStatefulComposeConfig.services.qdrant.read_only = false;
const apiOnlyComposeConfig = structuredClone(fakeStatefulComposeConfig);
apiOnlyComposeConfig.services.api_a = { image: 'diva-player-api:ordinary-release' };
assert.equal(
  statefulProjectionSha256(apiOnlyComposeConfig),
  statefulComposeProjectionSha256,
  'API-only Compose changes must not invalidate the stateful runtime contract',
);

function shellPath(path) {
  return relative(projectDirectory, path).replaceAll('\\', '/');
}

function shellCommandPath(command) {
  return isAbsolute(command) ? shellPath(command) : command.replaceAll('\\', '/');
}

const nativeExactPythonCommand = process.env.DIVA_ROLLING_TEST_NATIVE_PYTHON
  ?? (process.platform === 'win32'
    ? [
      join(projectDirectory, '..', 'diva-data-pipeline', 'ml_pipeline', '.venv', 'Scripts', 'python.exe'),
      join(projectDirectory, '..', '..', '..', 'diva-data-pipeline', 'ml_pipeline', '.venv', 'Scripts', 'python.exe'),
    ].find(existsSync) ?? join(
      projectDirectory,
      '..',
      'diva-data-pipeline',
      'ml_pipeline',
      '.venv',
      'Scripts',
      'python.exe',
    )
    : 'python3');
const nativeExactPythonProbe = spawnSync(nativeExactPythonCommand, ['--version'], {
  cwd: projectDirectory,
  encoding: 'utf8',
  timeout: 10_000,
});
assert.equal(
  nativeExactPythonProbe.error,
  undefined,
  `native exact-cleanup Python could not be executed: ${nativeExactPythonCommand}`,
);
assert.equal(
  nativeExactPythonProbe.status,
  0,
  `native exact-cleanup Python failed its version probe: ${nativeExactPythonCommand}`,
);
const nativeExactPythonShellCommand = shellCommandPath(nativeExactPythonCommand);

const fakeDocker = String.raw`#!/bin/sh
set -eu

fake_root=__DOLLAR__{FAKE_DOCKER_STATE:?}
log_file="$fake_root/docker.log"
containers="$fake_root/containers"
mkdir -p "$containers"
printf '%s|api=%s|gateway=%s|web=%s\n' "$*" "__DOLLAR__{DIVA_API_IMAGE:-}" "__DOLLAR__{DIVA_GATEWAY_IMAGE:-}" "__DOLLAR__{DIVA_WEB_IMAGE:-}" >> "$log_file"
# Compose must come through the reviewed Compose command, never a docker
# "compose" subcommand that resolves plugins from the CLI's own search path.
if [ "$1" = "compose" ] && [ "__DOLLAR__{FAKE_VIA_COMPOSE_COMMAND:-}" != 1 ]; then
    printf '%s\n' "$*" >> "$fake_root/docker-compose-subcommand.log"
fi

read_value() {
    file="$1"
    fallback="$2"
    if [ -f "$file" ]; then cat "$file"; else printf '%s\n' "$fallback"; fi
}

write_value() {
    printf '%s\n' "$2" > "$1"
}

resolve_container_name() {
    requested="$1"
    for id_file in "$containers"/*.id; do
        [ -f "$id_file" ] || continue
        if [ "$(cat "$id_file")" = "$requested" ]; then
            resolved=__DOLLAR__{id_file##*/}
            printf '%s\n' "__DOLLAR__{resolved%.id}"
            return 0
        fi
    done
    printf '%s\n' "$requested"
}

image_id() {
    case "$1" in
        diva-player-api:local)
            if [ -f "$fake_root/api_local" ]; then
                cat "$fake_root/api_local"
            elif [ -n "__DOLLAR__{FAKE_API_PRESTATE_MODE:-}" ] && [ ! -f "$fake_root/api_built" ]; then
                printf '%s\n' __OLD_API_A_ID__
            else
                printf '%s\n' __NEW_API_ID__
            fi
            ;;
        diva-player-api:rollback-api-a) printf '%s\n' __OLD_API_A_ID__ ;;
        diva-player-api:rollback-api-b) printf '%s\n' __OLD_API_B_ID__ ;;
        diva-player-api:candidate-*) read_value "$fake_root/api_candidate_tag" __NEW_API_ID__ ;;
        diva-player-api-gateway:local) printf '%s\n' "__DOLLAR__{FAKE_NEW_GATEWAY_IMAGE:-__NEW_GATEWAY_ID__}" ;;
        diva-player-api-gateway:rollback) printf '%s\n' __OLD_GATEWAY_ID__ ;;
        diva-player-api-gateway:candidate-*) read_value "$fake_root/gateway_candidate_tag" __NEW_GATEWAY_ID__ ;;
        diva-player-web:local) printf '%s\n' __NEW_WEB_ID__ ;;
        diva-player-web:rollback) printf '%s\n' __OLD_WEB_ID__ ;;
        diva-player-web:candidate-*)
            read_value "$fake_root/web_candidate_tag" __NEW_WEB_ID__
            ;;
        diva-player-api:prestate-*) read_value "$fake_root/api_prestate_pin" missing ;;
        diva-player-api-gateway:prestate-*) read_value "$fake_root/gateway_prestate_pin" missing ;;
        diva-player-web:prestate-*) read_value "$fake_root/web_prestate_pin" missing ;;
        diva-player-qdrant:v1.19.0-hardened-r1)
            if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "stateful_contract_invalid_image_output" ]; then
                printf '%s\n' "sha256:123"
            elif [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "stateful_contract_retag" ]; then
                printf '%s\n' "sha256:__WRONG_QDRANT_ID__"
            else
                printf '%s\n' "sha256:__QDRANT_ID__"
            fi
            ;;
        diva-player-postgres:16.16-pgvector-0.8.6-hardened-r1)
            printf '%s\n' "sha256:__POSTGRES_ID__"
            ;;
        diva-player-postgres-migrate:16.16-hardened-r1)
            if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "stateful_contract_migrate_retag" ]; then
                printf '%s\n' "sha256:__WRONG_POSTGRES_MIGRATE_ID__"
            else
                printf '%s\n' "sha256:__POSTGRES_MIGRATE_ID__"
            fi
            ;;
        *) printf '%s\n' "$1" ;;
    esac
}

container_health() {
    container=$(resolve_container_name "$1")
    image=$(read_value "$containers/$container.image" unknown)
    case "__DOLLAR__{FAKE_FAIL_STAGE:-}:$container:$image" in
        api_b_health:vocadb_api_b:__NEW_API_ID__) printf '%s\n' unhealthy ;;
        candidate_health:diva_api_gateway_candidate_*:__NEW_GATEWAY_ID__) printf '%s\n' unhealthy ;;
        gateway_health:vocadb_api_gateway:__NEW_GATEWAY_ID__) printf '%s\n' unhealthy ;;
        *) read_value "$containers/$container.health" healthy ;;
    esac
}

if [ "$1" = "context" ] && [ "__DOLLAR__{2:-}" = "show" ]; then
    [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" != "platform_context_error" ] || exit 42
    if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "platform_context_remote" ]; then
        printf '%s\n' remote
    else
        printf '%s\n' default
    fi
    exit 0
fi

if [ "$1" = "context" ] && [ "__DOLLAR__{2:-}" = "inspect" ]; then
    [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" != "platform_endpoint_error" ] || exit 42
    if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "platform_endpoint_remote" ]; then
        printf '%s\n' tcp://remote.example.invalid:2376
    else
        printf '%s\n' unix:///var/run/docker.sock
    fi
    exit 0
fi

if [ "$1" = "info" ]; then
    [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" != "platform_info_error" ] || exit 42
    if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "platform_daemon" ]; then
        printf '%s\n' linux/amd64
    else
        printf '%s\n' linux/aarch64
    fi
    exit 0
fi

if [ "$1" = "buildx" ] && [ "__DOLLAR__{2:-}" = "version" ]; then
    case "__DOLLAR__{FAKE_FAIL_STAGE:-}" in
        platform_buildx_missing)
            printf '%s\n' "docker: unknown command: docker buildx" >&2
            exit 1
            ;;
        platform_buildx_unknown) printf '%s\n' 'buildx 0.0.0' ;;
        *) printf '%s\n' 'github.com/docker/buildx v0.37.1 0123456789abcdef' ;;
    esac
    exit 0
fi

if [ "$1" = "inspect" ]; then
    shift
    format=""
    if [ "__DOLLAR__{1:-}" = "--format" ]; then format="$2"; shift 2; fi
    case "$format" in
        *State.StartedAt*RestartCount*)
            for requested_container in "$@"; do
                container=$(resolve_container_name "$requested_container")
                value=$(read_value "$containers/$container.id" "")
                [ -n "$value" ] || exit 1
                running=$(read_value "$containers/$container.running" true)
                image=$(read_value "$containers/$container.image" unknown)
                config_hash=$(read_value "$containers/$container.config_hash" unknown-config)
                printf '%s|/%s|%s|2026-08-28T09:51:08.000000000Z|0|%s|%s\n' \
                    "$value" "$container" "$running" "$image" "$config_hash"
            done
            exit 0
            ;;
    esac
    container=$(resolve_container_name "$1")
    case "$format" in
        *'{{.Id}}'*)
            value=$(read_value "$containers/$container.id" "")
            [ -n "$value" ] || exit 1
            printf '%s\n' "$value"
            ;;
        *State.Running*State.Status*)
            running=$(read_value "$containers/$container.running" true)
            status=$(read_value "$containers/$container.status" running)
            if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = gateway_validation_exit_during_observation ] && [ "$running" = true ] && [ "__DOLLAR__{container#diva_gateway_config_validation_}" != "$container" ]; then
                write_value "$containers/$container.running" false
                write_value "$containers/$container.status" exited
            fi
            printf '%s:%s\n' "$running" "$status"
            ;;
        *State.Running*)
            running=$(read_value "$containers/$container.running" true)
            if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = gateway_validation_exit_during_observation ] && [ "$running" = true ] && [ "__DOLLAR__{container#diva_gateway_config_validation_}" != "$container" ]; then
                write_value "$containers/$container.running" false
                write_value "$containers/$container.status" exited
            fi
            printf '%s\n' "$running"
            ;;
        *State.Health*) container_health "$container" ;;
        *State.Status*) read_value "$containers/$container.status" running ;;
        *State.ExitCode*) read_value "$containers/$container.exit_code" 0 ;;
        *State.OOMKilled*) read_value "$containers/$container.oom_killed" false ;;
        *State.Error*) read_value "$containers/$container.runtime_error" "" ;;
        *HostConfig.MemoryReservation*) read_value "$containers/$container.memory_reservation" 67108864 ;;
        *HostConfig.Memory*) read_value "$containers/$container.memory" 268435456 ;;
        *HostConfig.PidsLimit*) read_value "$containers/$container.pids_limit" 128 ;;
        *HostConfig.NetworkMode*) read_value "$containers/$container.network" none ;;
        *HostConfig.AutoRemove*) read_value "$containers/$container.auto_remove" false ;;
        *HostConfig.RestartPolicy.Name*) read_value "$containers/$container.restart_policy" unless-stopped ;;
        *HostConfig.ReadonlyRootfs*) read_value "$containers/$container.read_only" true ;;
        *HostConfig.CapDrop*) printf '%s\n' '["ALL"]' ;;
        *HostConfig.SecurityOpt*) printf '%s\n' '["no-new-privileges=true"]' ;;
        *HostConfig.Tmpfs*) printf '%s\n' 'size=16m,mode=1777' ;;
        *'.Mounts'*) printf '%s\n' '[]' ;;
        *'com.diva.role'*) read_value "$containers/$container.role" "" ;;
        *'com.diva.deployment'*) read_value "$containers/$container.deployment" "" ;;
        *Config.Cmd*) read_value "$containers/$container.command" '[]' ;;
        *Config.User*) read_value "$containers/$container.user" "" ;;
        *Config.Labels*) read_value "$containers/$container.config_hash" unknown-config ;;
        *Image*) read_value "$containers/$container.image" unknown ;;
        *) exit 1 ;;
    esac
    exit 0
fi

if [ "$1" = "container" ] && [ "__DOLLAR__{2:-}" = "ls" ]; then
    target=""
    exact_id=""
    ancestor=""
    while [ "$#" -gt 0 ]; do
        if [ "$1" = "--filter" ]; then
            case "$2" in
                name=^/*)
                    target=__DOLLAR__{2#name=^/}
                    target=__DOLLAR__{target%\$}
                    ;;
                id=*) exact_id=__DOLLAR__{2#id=} ;;
                ancestor=*) ancestor=__DOLLAR__{2#ancestor=} ;;
            esac
            shift 2
        else
            shift
        fi
    done
    if { [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "web_inventory" ] && [ "$target" = "vocadb_web" ]; } \
        || { [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "gateway_inventory" ] && [ "$target" = "vocadb_api_gateway" ]; }; then
        exit 1
    fi
    if [ -n "$ancestor" ]; then
        printf '%s\n' "$ancestor" >> "$fake_root/ancestor_queries"
        for image_file in "$containers"/*.image; do
            [ -f "$image_file" ] || continue
            [ "$(cat "$image_file")" = "$ancestor" ] || continue
            id_file=__DOLLAR__{image_file%.image}.id
            [ -f "$id_file" ] && cat "$id_file"
        done
        exit 0
    fi
    if [ -n "$exact_id" ]; then
        for id_file in "$containers"/*.id; do
            [ -f "$id_file" ] || continue
            [ "$(cat "$id_file")" = "$exact_id" ] || continue
            printf '%s\n' "$exact_id"
            break
        done
        exit 0
    fi
    if [ -n "$target" ] && [ -f "$containers/$target.id" ]; then
        cat "$containers/$target.id"
    fi
    exit 0
fi

if [ "$1" = "image" ]; then
    operation="$2"
    case "$operation" in
        ls)
            reference=""
            while [ "$#" -gt 0 ]; do
                if [ "$1" = "--filter" ]; then
                    reference=__DOLLAR__{2#reference=}
                    shift 2
                else
                    shift
                fi
            done
            if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "candidate_tag_presence_error" ]; then
                case "$reference" in *:candidate-*) exit 2 ;; esac
            fi
            case "$reference" in
                diva-player-api:prestate-*) [ -f "$fake_root/api_prestate_pin" ] || exit 0 ;;
                diva-player-api-gateway:prestate-*) [ -f "$fake_root/gateway_prestate_pin" ] || exit 0 ;;
                diva-player-web:prestate-*) [ -f "$fake_root/web_prestate_pin" ] || exit 0 ;;
                diva-player-api:candidate-*) [ -f "$fake_root/api_candidate_tag" ] || exit 0 ;;
                diva-player-api-gateway:candidate-*) [ -f "$fake_root/gateway_candidate_tag" ] || exit 0 ;;
                diva-player-web:candidate-*) [ -f "$fake_root/web_candidate_tag" ] || exit 0 ;;
            esac
            printf '%s\n' "$reference"
            exit 0
            ;;
        tag)
            source="$3"
            destination=""
            for argument in "$@"; do destination="$argument"; done
            if [ -n "__DOLLAR__{FAKE_API_PRESTATE_MODE:-}" ] && [ "$source" = __OLD_API_A_ID__ ] \
                && [ -f "$fake_root/api_built" ] && [ ! -f "$fake_root/api_prestate_pin" ]; then
                printf '%s\n' "Error response from daemon: No such image: $source" >&2
                exit 1
            fi
            case "$destination" in
                diva-player-api:local)
                    write_value "$fake_root/api_local" "$(image_id "$source")"
                    ;;
                diva-player-api:prestate-*)
                    write_value "$fake_root/api_prestate_pin" "$(image_id "$source")"
                    ;;
                diva-player-api-gateway:prestate-*)
                    write_value "$fake_root/gateway_prestate_pin" "$(image_id "$source")"
                    ;;
                diva-player-web:prestate-*)
                    write_value "$fake_root/web_prestate_pin" "$(image_id "$source")"
                    ;;
                diva-player-api:candidate-*)
                    write_value "$fake_root/api_candidate_tag" "$(image_id "$source")"
                    ;;
                diva-player-api-gateway:candidate-*)
                    write_value "$fake_root/gateway_candidate_tag" "$(image_id "$source")"
                    ;;
                diva-player-web:candidate-*)
                    write_value "$fake_root/web_candidate_tag" "$(image_id "$source")"
                    ;;
            esac
            exit 0
            ;;
        inspect)
            format=""
            image=""
            images=""
            shift 2
            while [ "$#" -gt 0 ]; do
                case "$1" in
                    --format) format="$2"; shift 2 ;;
                    *)
                        image="$1"
                        images="$images $1"
                        shift
                        ;;
                esac
            done
            if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "stateful_contract_image_error" ] \
                && [ "$image" = "diva-player-qdrant:v1.19.0-hardened-r1" ]; then
                exit 2
            fi
            case "$image" in
                diva-player-api:prestate-*) [ -f "$fake_root/api_prestate_pin" ] || exit 1 ;;
                diva-player-api-gateway:prestate-*) [ -f "$fake_root/gateway_prestate_pin" ] || exit 1 ;;
                diva-player-web:prestate-*) [ -f "$fake_root/web_prestate_pin" ] || exit 1 ;;
                diva-player-api:candidate-*)
                    [ -f "$fake_root/api_candidate_tag" ] || exit 1
                    ;;
                diva-player-api-gateway:candidate-*)
                    [ -f "$fake_root/gateway_candidate_tag" ] || exit 1
                    ;;
                diva-player-web:candidate-*)
                    [ -f "$fake_root/web_candidate_tag" ] || exit 1
                    ;;
            esac
            case "$format" in
                *'com.diva.qdrant.dockerfile-sha256'*)
                    if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "stateful_contract_qdrant_provenance_drift" ]; then
                        printf '%s\n' '__WRONG_QDRANT_DOCKERFILE_SHA256__'
                    else
                        printf '%s\n' '__QDRANT_DOCKERFILE_SHA256__'
                    fi
                    ;;
                *'.Id}'*Architecture*)
                    for observed_image in $images; do
                        printf '%s|linux/arm64\n' "$(image_id "$observed_image")"
                    done
                    ;;
                *Architecture*/*Os*|*Os*/*Architecture*)
                    if { [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = candidate_platform ] \
                        && [ "$image" = __NEW_API_ID__ ]; } \
                        || { [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = published_platform ] \
                            && [ -f "$fake_root/published-platform-active" ] \
                            && [ "$image" = __NEW_WEB_ID__ ]; } \
                        || { [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" \
                                = published_unchanged_gateway_platform ] \
                            && [ -f "$fake_root/published-platform-active" ] \
                            && [ "$image" = __OLD_GATEWAY_ID__ ]; }; then
                        printf '%s\n' linux/amd64
                    else
                        printf '%s\n' linux/arm64
                    fi
                    ;;
                *Architecture*) printf '%s\n' arm64 ;;
                *Os*) printf '%s\n' linux ;;
                *) image_id "$image" ;;
            esac
            exit 0
            ;;
        rm)
            image=""
            for argument in "$@"; do image="$argument"; done
            case "$image" in
                diva-player-api:prestate-*) rm -f "$fake_root/api_prestate_pin" ;;
                diva-player-api-gateway:prestate-*) rm -f "$fake_root/gateway_prestate_pin" ;;
                diva-player-web:prestate-*) rm -f "$fake_root/web_prestate_pin" ;;
                diva-player-api:candidate-*) rm -f "$fake_root/api_candidate_tag" ;;
                diva-player-api-gateway:candidate-*) rm -f "$fake_root/gateway_candidate_tag" ;;
                diva-player-web:candidate-*) rm -f "$fake_root/web_candidate_tag" ;;
            esac
            exit 0
            ;;
    esac
fi

if [ "$1" = "exec" ]; then
    command=$(cat)
    # The HAProxy admin command arrives on stdin, so docker.log alone would
    # not show which route was changed.
    printf 'haproxy-admin %s\n' "$command" >> "$log_file"
    case "$command" in
        "show stat")
            for slot in api_a api_b; do
                status=$(read_value "$fake_root/$slot.route" UP)
                sessions=0
                if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "drain" ] && [ "$slot" = "api_a" ] \
                    && [ "$status" = "MAINT" ]; then sessions=1; fi
                awk -v slot="$slot" -v sessions="$sessions" -v status="$status" 'BEGIN {
                    for (i = 1; i <= 18; i += 1) field[i] = "";
                    field[1] = "api_nodes"; field[2] = slot;
                    field[5] = sessions; field[18] = status;
                    for (i = 1; i <= 18; i += 1) printf "%s%s", field[i], (i == 18 ? "\n" : ",");
                }'
            done
            ;;
        "disable server api_nodes/"*)
            slot=__DOLLAR__{command##*/}
            write_value "$fake_root/$slot.route" MAINT
            ;;
        "enable server api_nodes/"*)
            slot=__DOLLAR__{command##*/}
            write_value "$fake_root/$slot.route" UP
            ;;
        *) exit 1 ;;
    esac
    exit 0
fi

case "$1" in
    logs) exit 0 ;;
    create)
        shift
        name=""
        config_hash=""
        role=""
        deployment=""
        restart_policy=no
        read_only=false
        user=""
        network=""
        tmpfs=""
        group_cache_mount=""
        memory_reservation=""
        memory=""
        pids_limit=""
        cap_drop=""
        security_opt=""
        validation_key=false
        image=""
        command='[]'
        while [ "$#" -gt 0 ]; do
            case "$1" in
                --name) name="$2"; shift 2 ;;
                --label)
                    case "$2" in
                        com.docker.compose.config-hash=*) config_hash=__DOLLAR__{2#*=} ;;
                        com.diva.role=*) role=__DOLLAR__{2#*=} ;;
                        com.diva.deployment=*) deployment=__DOLLAR__{2#*=} ;;
                    esac
                    shift 2
                    ;;
                --restart) restart_policy="$2"; shift 2 ;;
                --read-only) read_only=true; shift ;;
                --user) user="$2"; shift 2 ;;
                --network) network="$2"; shift 2 ;;
                --tmpfs) tmpfs="$2"; shift 2 ;;
                --volume) group_cache_mount="$2"; shift 2 ;;
                --memory-reservation) memory_reservation="$2"; shift 2 ;;
                --memory) memory="$2"; shift 2 ;;
                --pids-limit) pids_limit="$2"; shift 2 ;;
                --cap-drop) cap_drop="$2"; shift 2 ;;
                --security-opt) security_opt="$2"; shift 2 ;;
                --env)
                    [ "$2" != GATEWAY_PROXY_KEY=config-validation-only ] \
                        || validation_key=true
                    shift 2
                    ;;
                --network-alias|--env-file|--expose|--publish|--health-cmd|--health-interval|--health-timeout|--health-retries|--health-start-period|--stop-timeout|--log-driver|--log-opt)
                    shift 2
                    ;;
                diva-player-*:*|sha256:*) image="$1"; shift ;;
                -c)
                    [ "__DOLLAR__{2:-}" = -f ] \
                        && [ "__DOLLAR__{3:-}" = /usr/local/etc/haproxy/haproxy.cfg ] \
                        || exit 64
                    command='["-c","-f","/usr/local/etc/haproxy/haproxy.cfg"]'
                    shift 3
                    ;;
                *) shift ;;
            esac
        done
        case "$name" in
            vocadb_api_a)
                [ "$group_cache_mount" = 'backend_group_map_cache:/var/cache/diva-player/group-map:rw' ] || exit 65
                id=4444444444444444444444444444444444444444444444444444444444444444 ;;
            vocadb_api_b)
                [ "$group_cache_mount" = 'backend_group_map_cache:/var/cache/diva-player/group-map:rw' ] || exit 65
                id=5555555555555555555555555555555555555555555555555555555555555555 ;;
            vocadb_api_gateway) id=6666666666666666666666666666666666666666666666666666666666666666 ;;
            vocadb_web) id=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb ;;
            diva_gateway_config_validation_*)
                [ -n "$image" ] && [ "$role" = gateway-config-validation ] \
                    && [ -n "$deployment" ] && [ "$user" = haproxy ] \
                    && [ "$network" = none ] && [ "$read_only" = true ] \
                    && [ "$tmpfs" = /tmp:size=16m,mode=1777 ] \
                    && [ "$memory_reservation" = 64m ] && [ "$memory" = 256m ] \
                    && [ "$pids_limit" = 128 ] && [ "$cap_drop" = ALL ] \
                    && [ "$security_opt" = no-new-privileges=true ] \
                    && [ "$validation_key" = true ] \
                    && [ "$command" = '["-c","-f","/usr/local/etc/haproxy/haproxy.cfg"]' ] \
                    || exit 64
                if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = gateway_validation_create_absent ]; then
                    exit 137
                fi
                id=7777777777777777777777777777777777777777777777777777777777777777
                ;;
            *) exit 64 ;;
        esac
        [ -n "$name" ] && [ -n "$image" ] || exit 64
        case "$name" in
            diva_gateway_config_validation_*) ;;
            *) [ -n "$config_hash" ] || exit 64 ;;
        esac
        write_value "$containers/$name.id" "$id"
        write_value "$containers/$name.image" "$(image_id "$image")"
        write_value "$containers/$name.config_hash" "$config_hash"
        write_value "$containers/$name.role" "$role"
        write_value "$containers/$name.deployment" "$deployment"
        write_value "$containers/$name.command" "$command"
        write_value "$containers/$name.user" "$user"
        write_value "$containers/$name.restart_policy" "$restart_policy"
        if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = runtime_contract_drift ] \
            && [ "$name" = vocadb_api_a ]; then
            read_only=false
        fi
        write_value "$containers/$name.read_only" "$read_only"
        write_value "$containers/$name.running" false
        write_value "$containers/$name.status" created
        write_value "$containers/$name.exit_code" 0
        write_value "$containers/$name.oom_killed" false
        write_value "$containers/$name.runtime_error" ""
        write_value "$containers/$name.memory_reservation" 67108864
        write_value "$containers/$name.memory" 268435456
        write_value "$containers/$name.pids_limit" 128
        write_value "$containers/$name.network" "__DOLLAR__{network:-none}"
        write_value "$containers/$name.auto_remove" false
        write_value "$containers/$name.health" healthy
        [ "$name" != vocadb_web ] || : > "$fake_root/published-platform-active"
        printf '%s\n' "$id"
        case "__DOLLAR__{FAKE_FAIL_STAGE:-}" in
            gateway_validation_create_client_137|gateway_validation_clients_137) exit 137 ;;
        esac
        exit 0
        ;;
    update)
        [ "__DOLLAR__{2:-}" = --restart ] || exit 64
        target=$(resolve_container_name "$4")
        write_value "$containers/$target.restart_policy" "$3"
        exit 0
        ;;
    wait)
        target=$(resolve_container_name "$2")
        case "$target" in
            diva_gateway_config_validation_*) ;;
            *) exit 64 ;;
        esac
        case "__DOLLAR__{FAKE_FAIL_STAGE:-}" in
            gateway_validation_wait_client_137) exit 137 ;;
            gateway_validation_wait_mismatch) printf '%s\n' 1; exit 0 ;;
            gateway_validation_wait_multiline) printf '%s\n' 0 0; exit 0 ;;
        esac
        read_value "$containers/$target.exit_code" 0
        exit 0
        ;;
    rm)
        target=""
        for argument in "$@"; do target="$argument"; done
        target=$(resolve_container_name "$target")
        if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "web_old_rm_timeout" ]; then
            case "$target" in
                diva_web_previous_*)
                    (
                        # Keep the daemon-side removal later than the bounded
                        # two-sample settlement window even on a loaded CI
                        # host. The test must deterministically exercise the
                        # unresolved post-commit retention branch.
                        sleep 5
                        rm -f "$containers/$target".*
                        printf '%s\n' "$target" > "$fake_root/late-old-web-rm"
                    ) >/dev/null 2>&1 &
                    exit 124
                    ;;
            esac
        fi
        rm -f "$containers/$target".*
        case "__DOLLAR__{FAKE_FAIL_STAGE:-}:$target" in
            gateway_validation_remove_client_137:diva_gateway_config_validation_* \
                |gateway_validation_clients_137:diva_gateway_config_validation_*) exit 137 ;;
        esac
        exit 0
        ;;
    stop)
        target=""
        for argument in "$@"; do target="$argument"; done
        target=$(resolve_container_name "$target")
        write_value "$containers/$target.running" false
        exit 0
        ;;
    start)
        requested="$2"
        target=$(resolve_container_name "$requested")
        case "$target" in
            diva_gateway_config_validation_*)
                case "__DOLLAR__{FAKE_FAIL_STAGE:-}" in
                    gateway_validation_identity_swap)
                        write_value "$containers/$target.id" 9999999999999999999999999999999999999999999999999999999999999999
                        printf '%s\n' "$requested"
                        exit 0
                        ;;
                    gateway_validation_created_noop)
                        write_value "$containers/$target.running" false
                        write_value "$containers/$target.status" created
                        exit 137
                        ;;
                    gateway_validation_running)
                        write_value "$containers/$target.running" true
                        write_value "$containers/$target.status" running
                        exit 137
                        ;;
                    gateway_validation_exit_during_observation)
                        write_value "$containers/$target.running" true
                        write_value "$containers/$target.status" running
                        ;;
                    gateway_validation_oom)
                        write_value "$containers/$target.running" false
                        write_value "$containers/$target.status" exited
                        write_value "$containers/$target.exit_code" 137
                        write_value "$containers/$target.oom_killed" true
                        ;;
                    gateway_validation_config_error)
                        write_value "$containers/$target.running" false
                        write_value "$containers/$target.status" exited
                        write_value "$containers/$target.exit_code" 1
                        write_value "$containers/$target.oom_killed" false
                        ;;
                    gateway_validation_dead)
                        write_value "$containers/$target.running" false
                        write_value "$containers/$target.status" dead
                        write_value "$containers/$target.exit_code" 0
                        ;;
                    gateway_validation_runtime_error)
                        write_value "$containers/$target.running" false
                        write_value "$containers/$target.status" exited
                        write_value "$containers/$target.exit_code" 0
                        write_value "$containers/$target.runtime_error" daemon-error
                        ;;
                    *)
                        write_value "$containers/$target.running" false
                        write_value "$containers/$target.status" exited
                        write_value "$containers/$target.exit_code" 0
                        write_value "$containers/$target.oom_killed" false
                        write_value "$containers/$target.runtime_error" ""
                        ;;
                esac
                case "__DOLLAR__{FAKE_FAIL_STAGE:-}" in
                    gateway_validation_start_client_137|gateway_validation_clients_137) exit 137 ;;
                esac
                printf '%s\n' "$requested"
                exit 0
                ;;
        esac
        write_value "$containers/$target.running" true
        write_value "$containers/$target.status" running
        exit 0
        ;;
    rename)
        source=$(resolve_container_name "$2")
        destination="$3"
        found=false
        for file in "$containers/$source".*; do
            [ -e "$file" ] || continue
            found=true
            suffix=__DOLLAR__{file#"$containers/$source"}
            mv "$file" "$containers/$destination$suffix"
        done
        [ "$found" = "true" ] || exit 1
        exit 0
        ;;
esac

if [ "$1" != "compose" ]; then exit 1; fi
shift
while [ "$#" -gt 0 ]; do
    case "$1" in
        --env-file)
            [ -f "__DOLLAR__{2:-}" ] || exit 64
            shift 2
            ;;
        --project-name)
            [ "__DOLLAR__{2:-}" = "backend" ] || exit 64
            shift 2
            ;;
        -f) shift 2 ;;
        *) break ;;
    esac
done
operation="$1"
shift

case "$operation" in
    config)
        if [ "__DOLLAR__{1:-}" = "-q" ]; then exit 0; fi
        [ "__DOLLAR__{1:-}" = "--format" ] && [ "__DOLLAR__{2:-}" = "json" ] || exit 64
        if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "stateful_projection_drift" ]; then
            printf '%s\n' '__DRIFTED_COMPOSE_CONFIG_JSON__'
        else
            printf '%s\n' '__COMPOSE_CONFIG_JSON__'
        fi
        exit 0
        ;;
    build)
        if [ -n "__DOLLAR__{FAKE_API_PRESTATE_MODE:-}" ]; then
            : > "__DOLLAR__{FAKE_DOCKER_STATE:?}/api_built"
        fi
        exit 0
        ;;
    run)
        detached=false
        service=""
        while [ "$#" -gt 0 ]; do
            case "$1" in
                -d) detached=true; shift ;;
                --rm|--no-TTY|--no-deps) shift ;;
                --name) candidate_name="$2"; shift 2 ;;
                api_gateway|api_a|api_b|web|migrate) service="$1"; shift; break ;;
                *) shift ;;
            esac
        done
        reconcile_acl=false
        if [ "$service" = "migrate" ] && [ "__DOLLAR__{1:-}" = "--reconcile-migration-acl-only" ]; then
            reconcile_acl=true
        fi
        if [ "$service" = "migrate" ] && [ "$reconcile_acl" = "false" ] \
            && [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "migration" ]; then exit 1; fi
        if [ "$service" = "api_gateway" ] && [ "$detached" = "true" ]; then
            write_value "$containers/$candidate_name.id" 2222222222222222222222222222222222222222222222222222222222222222
            write_value "$containers/$candidate_name.image" "__DOLLAR__{FAKE_NEW_GATEWAY_IMAGE:-__NEW_GATEWAY_ID__}"
            write_value "$containers/$candidate_name.config_hash" "__DOLLAR__{FAKE_NEW_GATEWAY_CONFIG_HASH:-new-config}"
            write_value "$containers/$candidate_name.running" true
            printf '%s\n' candidate-id
        fi
        if { [ "$service" = "api_a" ] || [ "$service" = "api_b" ]; } \
            && [ "$detached" = "true" ]; then
            if [ "$service" = "api_a" ]; then
                candidate_id=3333333333333333333333333333333333333333333333333333333333333333
                candidate_config=api-a-config
            else
                candidate_id=7777777777777777777777777777777777777777777777777777777777777777
                candidate_config=api-b-config
            fi
            write_value "$containers/$candidate_name.id" "$candidate_id"
            write_value "$containers/$candidate_name.image" __NEW_API_ID__
            write_value "$containers/$candidate_name.config_hash" "$candidate_config"
            write_value "$containers/$candidate_name.running" true
            if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "api_candidate_health" ]; then
                write_value "$containers/$candidate_name.health" unhealthy
            else
                write_value "$containers/$candidate_name.health" healthy
            fi
            printf '%s\n' candidate-api-id
        fi
        if [ "$service" = "web" ] && [ "$detached" = "true" ]; then
            write_value "$containers/$candidate_name.id" cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
            write_value "$containers/$candidate_name.image" __NEW_WEB_ID__
            write_value "$containers/$candidate_name.config_hash" web-config
            write_value "$containers/$candidate_name.running" true
            write_value "$containers/$candidate_name.health" healthy
            printf '%s\n' candidate-web-id
        fi
        exit 0
        ;;
    up)
        services=""
        while [ "$#" -gt 0 ]; do
            case "$1" in
                -d|--no-deps|--no-build|--force-recreate) shift ;;
                *) services="$services $1"; shift ;;
            esac
        done
        for service in $services; do
            case "$service" in
                api_a|api_b)
                    image=$(image_id "__DOLLAR__{DIVA_API_IMAGE:-diva-player-api:local}")
                    rm -f "$containers/vocadb_$service".*
                    if [ "$service" = api_a ]; then
                        write_value "$containers/vocadb_$service.id" \
                            4444444444444444444444444444444444444444444444444444444444444444
                    else
                        write_value "$containers/vocadb_$service.id" \
                            5555555555555555555555555555555555555555555555555555555555555555
                    fi
                    write_value "$containers/vocadb_$service.image" "$image"
                    if [ "$service" = api_a ]; then
                        write_value "$containers/vocadb_$service.config_hash" api-a-config
                    else
                        write_value "$containers/vocadb_$service.config_hash" api-b-config
                    fi
                    write_value "$containers/vocadb_$service.running" true
                    write_value "$containers/vocadb_$service.health" healthy
                    ;;
                api_gateway)
                    image=$(image_id "__DOLLAR__{DIVA_GATEWAY_IMAGE:-diva-player-api-gateway:local}")
                    rm -f "$containers/vocadb_api_gateway".*
                    write_value "$containers/vocadb_api_gateway.id" \
                        6666666666666666666666666666666666666666666666666666666666666666
                    write_value "$containers/vocadb_api_gateway.image" "$image"
                    write_value "$containers/vocadb_api_gateway.config_hash" "__DOLLAR__{FAKE_NEW_GATEWAY_CONFIG_HASH:-new-config}"
                    write_value "$containers/vocadb_api_gateway.running" true
                    write_value "$containers/vocadb_api_gateway.health" healthy
                    ;;
                web)
                    image=$(image_id "__DOLLAR__{DIVA_WEB_IMAGE:-diva-player-web:local}")
                    write_value "$containers/vocadb_web.id" bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
                    write_value "$containers/vocadb_web.image" "$image"
                    write_value "$containers/vocadb_web.config_hash" web-config
                    write_value "$containers/vocadb_web.running" true
                    write_value "$containers/vocadb_web.health" healthy
                    ;;
            esac
        done
        exit 0
        ;;
    stop)
        write_value "$containers/vocadb_api_gateway.running" false
        exit 0
        ;;
esac

exit 1
`
  .replaceAll('__DOLLAR__', '$')
  .replaceAll('__QDRANT_ID__', '1'.repeat(64))
  .replaceAll('__WRONG_QDRANT_ID__', '3'.repeat(64))
  .replaceAll('__WRONG_QDRANT_DOCKERFILE_SHA256__', '8'.repeat(64))
  .replaceAll('__QDRANT_DOCKERFILE_SHA256__', qdrantDockerfileSha256)
  .replaceAll('__POSTGRES_ID__', '2'.repeat(64))
  .replaceAll('__POSTGRES_MIGRATE_ID__', '7'.repeat(64))
  .replaceAll('__WRONG_POSTGRES_MIGRATE_ID__', '6'.repeat(64))
  .replaceAll('__OLD_API_A_ID__', oldApiAImageId)
  .replaceAll('__OLD_API_B_ID__', oldApiBImageId)
  .replaceAll('__OLD_GATEWAY_ID__', oldGatewayImageId)
  .replaceAll('__OLD_WEB_ID__', oldWebImageId)
  .replaceAll('__NEW_API_ID__', newApiImageId)
  .replaceAll('__NEW_GATEWAY_ID__', newGatewayImageId)
  .replaceAll('__NEW_WEB_ID__', newWebImageId)
  .replaceAll('__COMPOSE_CONFIG_JSON__', JSON.stringify(fakeStatefulComposeConfig))
  .replaceAll('__DRIFTED_COMPOSE_CONFIG_JSON__', JSON.stringify(driftedStatefulComposeConfig));

const fakeCurl = String.raw`#!/bin/sh
set -eu
printf '%s\n' "$*" >> "__DOLLAR__{FAKE_DOCKER_STATE:?}/curl.log"
output_file=""
write_out=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        -o) output_file="$2"; shift 2 ;;
        -w) write_out="$2"; shift 2 ;;
        *) shift ;;
    esac
done
if [ -n "$output_file" ]; then
    printf '%s\n' '{"status":"ok","dependencies":{"postgres":{"ok":true},"qdrant":{"ok":true}},"discoveryQuality":{"ok":true},"audioFeatures":{"ok":true}}' > "$output_file"
fi
if [ "$write_out" = '%{http_code}' ]; then
    printf '%s' 200
fi
exit 0
`.replaceAll('__DOLLAR__', '$');

const fakeCompose = String.raw`#!/bin/sh
set -eu
FAKE_VIA_COMPOSE_COMMAND=1
export FAKE_VIA_COMPOSE_COMMAND
exec "__DOLLAR__{DIVA_DOCKER_COMMAND:?}" compose "$@"
`.replaceAll('__DOLLAR__', '$');

const fakeSleep = String.raw`#!/bin/sh
exit 0
`;

const fakeTrivy = String.raw`#!/bin/sh
set -eu
operation="$1"
shift
printf '%s\n' "$operation $*" >> "__DOLLAR__{FAKE_DOCKER_STATE:?}/trivy.log"
case "$operation" in
    prepare) exit 0 ;;
    scan)
        service="$1"
        receipt="$4"
        if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = trivy_gateway_scan ] \
            && [ "$service" = gateway ]; then
            exit 1
        fi
        printf '{"service":"%s","imageId":"%s","status":"passed"}\n' \
            "$service" "$3" > "$receipt"
        ;;
    verify)
        service="$1"
        if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = trivy_receipt_verify ] \
            && [ "$service" = gateway ]; then
            exit 1
        fi
        ;;
    *) exit 64 ;;
esac
`.replaceAll('__DOLLAR__', '$');

const fakeProjectionPython = String.raw`#!/bin/sh
set -eu
if [ "__DOLLAR__{FAKE_FAIL_STAGE:-}" = "stateful_projection_drift" ]; then
    printf '%s\n' '__DRIFTED_PROJECTION__'
else
    printf '%s\n' '__EXPECTED_PROJECTION__'
fi
`
  .replaceAll('__DOLLAR__', '$')
  .replaceAll('__EXPECTED_PROJECTION__', statefulComposeProjectionSha256)
  .replaceAll(
    '__DRIFTED_PROJECTION__',
    statefulProjectionSha256(driftedStatefulComposeConfig),
  );

const fakeHook = String.raw`#!/bin/sh
set -eu
phase="$1"
if [ "$phase" != "__DOLLAR__{FAKE_HOOK_PHASE:-}" ]; then exit 0; fi
case "__DOLLAR__{FAKE_HOOK_ACTION:-fail}" in
    signal)
        kill -TERM "__DOLLAR__{DIVA_DEPLOYMENT_PID:?}"
        exit 0
        ;;
    hard-kill)
        # SIGKILL deliberately bypasses every shell trap so the next process
        # must reconcile only the exact durable journal/owner identities.
        kill -KILL "__DOLLAR__{DIVA_DEPLOYMENT_PID:?}"
        exit 0
        ;;
    replace-api-a|replace-api-a-and-fail)
        printf '%s\n' 9999999999999999999999999999999999999999999999999999999999999999 \
            > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_api_a.id"
        printf '%s\n' true > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_api_a.running"
        printf '%s\n' healthy > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_api_a.health"
        [ "__DOLLAR__{FAKE_HOOK_ACTION}" != replace-api-a-and-fail ] || exit 42
        ;;
    replace-gateway|replace-gateway-and-fail)
        printf '%s\n' 8888888888888888888888888888888888888888888888888888888888888888 \
            > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_api_gateway.id"
        printf '%s\n' true > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_api_gateway.running"
        printf '%s\n' healthy > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_api_gateway.health"
        [ "__DOLLAR__{FAKE_HOOK_ACTION}" != replace-gateway-and-fail ] || exit 42
        ;;
    replace-web-and-fail)
        printf '%s\n' 0000000000000000000000000000000000000000000000000000000000000000 \
            > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_web.id"
        printf '%s\n' true > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_web.running"
        printf '%s\n' healthy > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_web.health"
        exit 42
        ;;
    replace-legacy)
        printf '%s\n' 9999999999999999999999999999999999999999999999999999999999999999 \
            > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_api.id"
        printf '%s\n' true > "__DOLLAR__{FAKE_DOCKER_STATE:?}/containers/vocadb_api.running"
        ;;
    replace-backend-secret-and-fail)
        rm -f -- "__DOLLAR__{DIVA_PRIVATE_BACKEND_ENV_FILE:?}"
        printf '%s\n' 'ATTACKER_REPLACEMENT=must-not-be-deleted' \
            > "__DOLLAR__{DIVA_PRIVATE_BACKEND_ENV_FILE}"
        chmod 600 "__DOLLAR__{DIVA_PRIVATE_BACKEND_ENV_FILE}"
        exit 42
        ;;
    block-lock-cleanup-and-fail)
        printf '%s\n' blocker > "__DOLLAR__{DIVA_DEPLOY_LOCK_DIR:?}/blocker"
        exit 42
        ;;
    fail) exit 42 ;;
esac
`.replaceAll('__DOLLAR__', '$');

async function createScenario(name) {
  const root = await mkdtemp(join(scriptsDirectory, `.rolling-deployment-test-${name}-`));
  const bin = join(root, 'bin');
  const fakeState = join(root, 'fake-docker');
  const containers = join(fakeState, 'containers');
  const deploymentState = join(root, 'deploy-state');
  const privateRuntime = join(root, 'runtime-private');
  const backendEnvironmentSource = join(root, 'backend.env.source');
  await Promise.all([mkdir(bin), mkdir(containers, { recursive: true }), mkdir(deploymentState)]);

  const dockerPath = join(bin, 'docker');
  const composePath = join(bin, 'docker-compose');
  const curlPath = join(bin, 'curl');
  const sleepPath = join(bin, 'sleep');
  const syncPath = join(bin, 'sync');
  const pythonPath = join(bin, 'python3');
  const trivyPath = join(bin, 'trivy');
  const hookPath = join(bin, 'hook');
  await Promise.all([
    writeFile(dockerPath, fakeDocker, 'utf8'),
    writeFile(composePath, fakeCompose, 'utf8'),
    writeFile(curlPath, fakeCurl, 'utf8'),
    writeFile(sleepPath, fakeSleep, 'utf8'),
    writeFile(syncPath, fakeSleep, 'utf8'),
    writeFile(pythonPath, fakeProjectionPython, 'utf8'),
    writeFile(trivyPath, fakeTrivy, 'utf8'),
    writeFile(hookPath, fakeHook, 'utf8'),
  ]);
  await Promise.all([
    chmod(dockerPath, 0o755),
    chmod(composePath, 0o755),
    chmod(curlPath, 0o755),
    chmod(sleepPath, 0o755),
    chmod(syncPath, 0o755),
    chmod(pythonPath, 0o755),
    chmod(trivyPath, 0o755),
    chmod(hookPath, 0o755),
  ]);

  const initialFiles = {
    'vocadb_api_a.image': oldApiAImageId,
    'vocadb_api_a.id': 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
    'vocadb_api_b.image': oldApiBImageId,
    'vocadb_api_b.id': 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    'vocadb_api_gateway.image': oldGatewayImageId,
    'vocadb_api_gateway.id': 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
    'vocadb_api_a.running': 'true',
    'vocadb_api_b.running': 'true',
    'vocadb_api_gateway.running': 'true',
    'vocadb_api_a.health': 'healthy',
    'vocadb_api_b.health': 'healthy',
    'vocadb_api_gateway.health': 'healthy',
    'vocadb_api_gateway.config_hash': 'old-config',
    'vocadb_web.image': oldWebImageId,
    'vocadb_web.id': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'vocadb_web.running': 'true',
    'vocadb_web.health': 'healthy',
    'vocadb_api.image': legacyApiImageId,
    'vocadb_api.id': '1111111111111111111111111111111111111111111111111111111111111111',
    'vocadb_api.running': name.startsWith('bootstrap-') ? 'true' : 'false',
  };
  await Promise.all(Object.entries(initialFiles).map(([file, value]) =>
    writeFile(join(containers, file), `${value}\n`, 'utf8')));
  if (name.startsWith('bootstrap-')) {
    await Promise.all([
      'vocadb_api_a',
      'vocadb_api_b',
      'vocadb_api_gateway',
    ].flatMap((container) => [
      rm(join(containers, `${container}.id`), { force: true }),
      rm(join(containers, `${container}.image`), { force: true }),
      rm(join(containers, `${container}.running`), { force: true }),
      rm(join(containers, `${container}.health`), { force: true }),
      rm(join(containers, `${container}.config_hash`), { force: true }),
    ]));
  }
  await Promise.all([
    writeFile(join(fakeState, 'api_a.route'), 'UP\n', 'utf8'),
    writeFile(join(fakeState, 'api_b.route'), 'UP\n', 'utf8'),
  ]);
  const runtimeContract = [
    'schema=1',
    'status=completed',
    'run=20260830T000000Z-1',
    'qdrant_stable_tag=diva-player-qdrant:v1.19.0-hardened-r1',
    `qdrant_image_id=${qdrantImageId}`,
    `qdrant_source_commit=${name === 'stateful-contract-qdrant-source-untrusted'
      ? 'f'.repeat(40)
      : playerCommit}`,
    `qdrant_dockerfile_sha256=${qdrantDockerfileSha256}`,
    `postgres_image_reference=${postgresImageReference}`,
    `postgres_image_id=${postgresImageId}`,
    `postgres_migrate_image_reference=${postgresMigrateImageReference}`,
    `postgres_migrate_image_id=${postgresMigrateImageId}`,
    `qdrant_image_scan_receipt_sha256=${'a'.repeat(64)}`,
    `qdrant_audit_image_scan_receipt_sha256=${'b'.repeat(64)}`,
    `postgres_image_scan_receipt_sha256=${'c'.repeat(64)}`,
    `postgres_migrate_image_scan_receipt_sha256=${'d'.repeat(64)}`,
    `postgres_dockerfile_sha256=${'e'.repeat(64)}`,
    `postgres_schema_sha256=${'f'.repeat(64)}`,
    `postgres_source_bundle_sha256=${'0'.repeat(64)}`,
    `postgres_migrate_dockerfile_sha256=${'9'.repeat(64)}`,
    `stateful_compose_projection_sha256=${statefulComposeProjectionSha256}`,
    `promotion_manifest_sha256=${'c'.repeat(64)}`,
    `player_commit=${name === 'stateful-contract-ancestor' ? playerAncestorCommit : playerCommit}`,
    `pipeline_commit=${'d'.repeat(40)}`,
    '',
  ].join('\n');
  const runtimeContractPath = join(deploymentState, 'stateful-runtime-contract');
  await writeFile(runtimeContractPath, runtimeContract, 'utf8');
  await chmod(runtimeContractPath, 0o600);
  await writeFile(
    backendEnvironmentSource,
    backendEnvironmentFixture,
    { encoding: 'utf8', mode: 0o600 },
  );
  await chmod(backendEnvironmentSource, 0o600);

  return {
    root, fakeState, deploymentState, privateRuntime, dockerPath, composePath, curlPath, sleepPath,
    syncPath, pythonPath, trivyPath, hookPath, backendEnvironmentSource,
  };
}

async function readDeploymentState(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const deployment = entries.find((entry) => entry.isDirectory() && entry.name !== 'deploy.lock');
  assert.ok(deployment, 'deployment state directory was not created');
  return readFile(join(directory, deployment.name, 'state'), 'utf8');
}

function scenarioEnvironment(
  scenario,
  name,
  failStage = '',
  hookPhase = '',
  hookAction = '',
  overrides = {},
) {
  return {
    ...process.env,
    DIVA_DEPLOY_TEST_MODE: '1',
    DIVA_DOCKER_COMMAND: shellPath(scenario.dockerPath),
    DIVA_COMPOSE_COMMAND: shellPath(scenario.composePath),
    DIVA_CURL_COMMAND: shellPath(scenario.curlPath),
    DIVA_SLEEP_COMMAND: shellPath(scenario.sleepPath),
    DIVA_SYNC_COMMAND: shellPath(scenario.syncPath),
    DIVA_DEPLOY_PYTHON_COMMAND: shellPath(scenario.pythonPath),
    // Projection calculation remains a deterministic fake, while security-
    // sensitive exact-inode cleanup executes the same isolated Python branch
    // as production with a real native interpreter.
    DIVA_DEPLOY_EXACT_PYTHON_COMMAND: nativeExactPythonShellCommand,
    DIVA_TRIVY_COMMAND: shellPath(scenario.trivyPath),
    DIVA_DEPLOY_HOOK_COMMAND: shellPath(scenario.hookPath),
    DIVA_DEPLOY_STATE_DIR: shellPath(scenario.deploymentState),
    DIVA_DEPLOY_PRIVATE_RUNTIME_DIR: shellPath(scenario.privateRuntime),
    DIVA_DEPLOY_TEST_BACKEND_ENV_SOURCE: shellPath(scenario.backendEnvironmentSource),
    DIVA_DEPLOY_TEST_PLATFORM_PROBE: 'skip',
    DIVA_DEPLOY_HEALTH_ATTEMPTS: '1',
    DIVA_DEPLOY_DRAIN_ATTEMPTS: '1',
    DIVA_DEPLOY_ROUTE_ATTEMPTS: '3',
    DIVA_DEPLOY_DAEMON_SETTLE_ATTEMPTS: '2',
    DIVA_DEPLOY_DAEMON_STABLE_SAMPLES: '2',
    DIVA_DEPLOY_WAIT_SECONDS: '0',
    FAKE_DOCKER_STATE: shellPath(scenario.fakeState),
    FAKE_FAIL_STAGE: failStage,
    FAKE_HOOK_PHASE: hookPhase,
    FAKE_HOOK_ACTION: hookAction,
    FAKE_NEW_GATEWAY_IMAGE: name === 'config-only' || name === 'unchanged'
      ? oldGatewayImageId
      : newGatewayImageId,
    FAKE_NEW_GATEWAY_CONFIG_HASH: name === 'unchanged' ? 'old-config' : 'new-config',
    ...overrides,
  };
}

function executeScenario(
  scenario,
  name,
  {
    failStage = '',
    hookPhase = '',
    hookAction = '',
    environment = {},
    timeout = configuredScenarioTimeout,
  } = {},
) {
  return spawnSync('sh', [shellPath(deploymentScript)], {
    cwd: projectDirectory,
    encoding: 'utf8',
    timeout,
    env: scenarioEnvironment(
      scenario,
      name,
      failStage,
      hookPhase,
      hookAction,
      environment,
    ),
  });
}

async function runScenario(name, failStage = '', hookPhase = '', hookAction = '', lockHeld = false) {
  const scenario = await createScenario(name);
  try {
    if (lockHeld) {
      const lockDirectory = join(scenario.deploymentState, 'deploy.lock');
      await mkdir(lockDirectory);
      await writeFile(join(lockDirectory, 'owner'), 'pid=existing started=2026-08-10T00:00:00Z\n', 'utf8');
    }
    // Finite Docker-query wrappers deliberately put every fake inspect/ls
    // behind a process deadline. Git Bash process startup dominates this
    // execution matrix on Windows, so allow the measured nominal path to
    // finish without weakening any per-command timeout in production.
    const result = executeScenario(scenario, name, {
      failStage,
      hookPhase,
      hookAction,
    });
    assert.equal(result.error, undefined, `rolling scenario ${name} failed to execute`);
    assert.notEqual(result.status, null, `rolling scenario ${name} ended without an exit status`);
    if (failStage === 'web_old_rm_timeout') {
      await new Promise(resolve => setTimeout(resolve, 5_500));
    }
    const [
      dockerLog, state, apiARoute, apiBRoute, webId, webImage, webRunning,
      apiAId, apiBId, gatewayId, containerEntries,
      activeJournal, lockOwner, lateOldWebRemoval, legacyId, legacyRunning,
      trivyLog, privateBackendEnvironment, lockBlocker, privateRuntimeEntries,
      curlLog, dockerComposeSubcommandLog,
    ] = await Promise.all([
      readFile(join(scenario.fakeState, 'docker.log'), 'utf8').catch(() => ''),
      readDeploymentState(scenario.deploymentState).catch(() => ''),
      readFile(join(scenario.fakeState, 'api_a.route'), 'utf8'),
      readFile(join(scenario.fakeState, 'api_b.route'), 'utf8'),
      readFile(join(scenario.fakeState, 'containers', 'vocadb_web.id'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'containers', 'vocadb_web.image'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'containers', 'vocadb_web.running'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'containers', 'vocadb_api_a.id'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'containers', 'vocadb_api_b.id'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'containers', 'vocadb_api_gateway.id'), 'utf8').catch(() => ''),
      readdir(join(scenario.fakeState, 'containers')).catch(() => []),
      readFile(join(scenario.deploymentState, 'rolling-deployment-active'), 'utf8').catch(() => ''),
      readFile(join(scenario.deploymentState, 'deploy.lock', 'owner'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'late-old-web-rm'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'containers', 'vocadb_api.id'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'containers', 'vocadb_api.running'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'trivy.log'), 'utf8').catch(() => ''),
      readFile(join(scenario.privateRuntime, 'backend.env.private'), 'utf8').catch(() => ''),
      readFile(join(scenario.deploymentState, 'deploy.lock', 'blocker'), 'utf8').catch(() => ''),
      readdir(scenario.privateRuntime).catch(() => null),
      readFile(join(scenario.fakeState, 'curl.log'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'docker-compose-subcommand.log'), 'utf8')
        .catch(() => ''),
    ]);
    return {
      result,
      dockerLog,
      state,
      apiARoute: apiARoute.trim(),
      apiBRoute: apiBRoute.trim(),
      webId: webId.trim(),
      webImage: webImage.trim(),
      webRunning: webRunning.trim(),
      apiAId: apiAId.trim(),
      apiBId: apiBId.trim(),
      gatewayId: gatewayId.trim(),
      containerEntries,
      activeJournal: activeJournal.trim(),
      lockOwner: lockOwner.trim(),
      lateOldWebRemoval: lateOldWebRemoval.trim(),
      legacyId: legacyId.trim(),
      legacyRunning: legacyRunning.trim(),
      trivyLog,
      privateBackendEnvironment,
      lockBlocker: lockBlocker.trim(),
      privateRuntimeEntries,
      curlLog,
      dockerComposeSubcommandLog,
    };
  } finally {
    await rm(scenario.root, { recursive: true, force: true });
  }
}

function assertExactOldRollingIdentities(result) {
  assert.equal(result.apiAId, 'd'.repeat(64));
  assert.equal(result.apiBId, 'e'.repeat(64));
  assert.equal(result.gatewayId, 'f'.repeat(64));
  assert.equal(result.containerEntries.some(entry => entry.includes('_previous_')), false);
}

// Checks what the successful deploy actually sent to the fake Docker, curl and
// state journal. These replace source-text checks in test-deployment-topology.
function assertSuccessfulStatelessUpdateTrace(successful) {
  const deploymentId = successful.result.stdout.match(
    /^Deployment state: .*\/deploy-state\/(\d{8}T\d{6}Z-\d+)\/state$/mu,
  )?.[1];
  assert.ok(deploymentId, successful.result.stdout);
  const lines = successful.dockerLog.split('\n').map(line => line.split('|api=')[0]);
  const after = (line, from) => lines.indexOf(line, from + 1);

  // API and gateway containers use the curl-free wget readiness probe.
  for (const service of ['api_a', 'api_b', 'api_gateway']) {
    assert.match(
      successful.dockerLog,
      new RegExp(
        `^create --name vocadb_${service} [^\\n|]*`
          + '--health-cmd wget -q -T 5 -O /dev/null http://127\\.0\\.0\\.1:5000/api/ready --health-interval ',
        'mu',
      ),
    );
  }
  assert.doesNotMatch(successful.dockerLog, /--health-cmd curl /u);

  // The built HAProxy config is checked in an isolated, exactly named
  // container that is created, started, waited on, inspected and removed.
  const validationId = '7'.repeat(64);
  const validationCreate = lines.findIndex(line => line.startsWith(
    `create --name diva_gateway_config_validation_${deploymentId} `,
  ));
  assert.ok(validationCreate >= 0, successful.dockerLog);
  assert.match(
    lines[validationCreate],
    new RegExp(
      `^create --name diva_gateway_config_validation_${deploymentId} `
        + '--label com\\.diva\\.role=gateway-config-validation '
        + `--label com\\.diva\\.deployment=${deploymentId} `
        + '--network none --user haproxy --read-only .* '
        + '--env GATEWAY_PROXY_KEY=config-validation-only '
        + `diva-player-api-gateway:candidate-${deploymentId} `
        + '-c -f /usr/local/etc/haproxy/haproxy\\.cfg$',
      'u',
    ),
  );
  const validationStart = after(`start ${validationId}`, validationCreate);
  const validationError = after(`inspect --format {{.State.Error}} ${validationId}`, validationStart);
  const validationWait = after(`wait ${validationId}`, validationStart);
  const validationRemove = after(`rm ${validationId}`, validationWait);
  assert.ok(
    validationStart > validationCreate && validationError > validationStart
      && validationWait > validationStart && validationRemove > validationWait,
    JSON.stringify({ validationCreate, validationStart, validationError, validationWait, validationRemove }),
  );
  assert.match(
    successful.state,
    new RegExp(`^gateway\\.config_validation_observed_id=${validationId}$`, 'mu'),
  );
  assert.match(successful.state, /^gateway\.config_validation_runtime_error=none$/mu);
  assert.doesNotMatch(successful.dockerLog, /run --rm --no-deps api_gateway/u);

  // Candidate images and the preserved Web container carry this deployment's ID.
  assert.ok(lines.includes(`image tag ${newApiImageId} diva-player-api:candidate-${deploymentId}`));
  assert.ok(lines.includes(
    `image tag ${newGatewayImageId} diva-player-api-gateway:candidate-${deploymentId}`,
  ));
  assert.ok(lines.includes(`rename ${'a'.repeat(64)} diva_web_previous_${deploymentId}`));
  // Containers are looked up by exact anchored name, with untruncated IDs.
  for (const service of ['api_a', 'api_b', 'api_gateway', 'web']) {
    assert.ok(lines.includes(
      `container ls -a --no-trunc --filter name=^/vocadb_${service}$ --format {{.ID}}`,
    ), service);
  }

  // Each slot leaves the HAProxy pool and drains before its old container
  // stops, and returns to the pool only after its replacement starts.
  for (const [slot, oldId, newId] of [['api_a', 'd', '4'], ['api_b', 'e', '5']]) {
    const stop = lines.indexOf(`stop --time 30 ${oldId.repeat(64)}`);
    assert.ok(stop > 0, slot);
    const disable = lines.lastIndexOf(`haproxy-admin disable server api_nodes/${slot}`, stop);
    const reenable = lines.indexOf(`haproxy-admin enable server api_nodes/${slot}`, disable);
    const drain = after('haproxy-admin show stat', disable);
    const start = after(`start ${newId.repeat(64)}`, stop);
    const enable = after(`haproxy-admin enable server api_nodes/${slot}`, start);
    assert.ok(
      disable >= 0 && (reenable < 0 || reenable > stop)
        && drain > disable && drain < stop && start > stop && enable > start,
      JSON.stringify({ slot, disable, reenable, drain, stop, start, enable }),
    );
  }

  // Stateless services are replaced in order: api_a, api_b, gateway, Web.
  const updateOrder = [
    lines.findIndex(line => line.startsWith('create --name vocadb_api_a ')),
    lines.findIndex(line => line.startsWith('create --name vocadb_api_b ')),
    lines.findIndex(line => line.startsWith('create --name vocadb_api_gateway ')),
    lines.findIndex(line => line.startsWith('compose ')
      && line.endsWith(` run -d --no-deps --name diva_web_candidate_${deploymentId} web`)),
    lines.findIndex(line => line.startsWith('create --name vocadb_web ')),
  ];
  assert.ok(
    updateOrder[0] >= 0 && updateOrder.every((index, i) => i === 0 || index > updateOrder[i - 1]),
    JSON.stringify(updateOrder),
  );

  // Every Compose call goes through the reviewed Compose command with the
  // private environment file, never through a docker "compose" subcommand.
  assert.equal(successful.dockerComposeSubcommandLog, '');
  const composeCalls = lines.filter(line => line.startsWith('compose '));
  assert.ok(composeCalls.length > 0);
  for (const call of composeCalls) {
    assert.match(call, /^compose --env-file \S+\/backend\.env\.private --project-name backend -f \S+ /u);
  }

  // The operational health gate reads /api/health through the gateway port.
  assert.match(
    successful.curlLog,
    /^-sS [^\n]*--max-time 30 -o \S+ -w %\{http_code\} http:\/\/127\.0\.0\.1:5000\/api\/health$/mu,
  );
  assert.match(successful.state, /^health\.operational=ok$/mu);
}

async function testStatefulQdrantProvenanceDriftFailsClosed() {
  const result = await runScenario(
    'stateful-contract-qdrant-provenance-drift',
    'stateful_contract_qdrant_provenance_drift',
  );
  assert.notEqual(result.result.status, 0);
  assert.match(
    result.state,
    /failure=Qdrant image Dockerfile provenance drifted from the completed runtime contract/,
  );
  assert.doesNotMatch(
    result.dockerLog,
    /compose [^\n]*--project-name backend .* build/u,
  );
  assert.equal(result.activeJournal, '');
  assert.equal(result.lockOwner, '');
}

async function testStatefulQdrantSourceCommitFailsClosed() {
  const result = await runScenario('stateful-contract-qdrant-source-untrusted');
  assert.notEqual(result.result.status, 0);
  assert.match(
    result.state,
    /failure=Stateful runtime contract Qdrant source commit is not an ancestor of this release/,
  );
  assert.doesNotMatch(result.dockerLog, /image inspect|compose [^\n]* build/u);
  assert.equal(result.activeJournal, '');
  assert.equal(result.lockOwner, '');
}

function assertGatewayValidationCleanlyRemoved(result) {
  assertExactOldRollingIdentities(result);
  assert.equal(
    result.containerEntries.some(entry => entry.includes('diva_gateway_config_validation_')),
    false,
    'exact HAProxy validation container residue remained after a settled result',
  );
  assert.equal(result.activeJournal, '');
  assert.equal(result.lockOwner, '');
  assert.doesNotMatch(result.state, /daemon_mutation\.terminal_release=forbidden/u);
}

async function testGatewayConfigValidationSettlementContract() {
  const exitsDuringObservation = await runScenario(
    'gateway-validation-exits-during-observation',
    'gateway_validation_exit_during_observation',
    'before-migration-publication-quiesce',
    'fail',
  );
  assert.equal(exitsDuringObservation.result.status, 97,
    exitsDuringObservation.result.stderr);
  assert.match(exitsDuringObservation.state,
    /gateway\.config_validation=passed-exact-container/u);
  assertGatewayValidationCleanlyRemoved(exitsDuringObservation);

  const clientKilled = await runScenario(
    'gateway-validation-clients-killed',
    'gateway_validation_clients_137',
    'before-migration-publication-quiesce',
    'fail',
  );
  assert.equal(clientKilled.result.status, 97, JSON.stringify({
    stdout: clientKilled.result.stdout,
    stderr: clientKilled.result.stderr,
    state: clientKilled.state,
  }, null, 2));
  assert.match(
    clientKilled.state,
    /daemon_mutation\.\d+\.phase=settled-client-exit-137-exact-created/u,
  );
  assert.match(clientKilled.state, /gateway\.config_validation_client_exit=137/u);
  assert.match(
    clientKilled.state,
    /gateway\.config_validation_cleanup=exact-removed-client-exit-137/u,
  );
  assert.match(
    clientKilled.state,
    /gateway\.config_validation=passed-exact-container-client-exit-137/u,
  );
  assert.match(clientKilled.state, /gateway\.config_validation_wait=exact-one-line-exit-0/u);
  assert.match(clientKilled.state, /hook\.failure=before-migration-publication-quiesce/u);
  assertGatewayValidationCleanlyRemoved(clientKilled);

  const oomKilled = await runScenario(
    'gateway-validation-oom',
    'gateway_validation_oom',
  );
  assert.notEqual(oomKilled.result.status, 0);
  assert.match(oomKilled.result.stderr, /validation was OOM-killed \(exit 137\)/u);
  assert.match(
    oomKilled.state,
    /gateway\.config_validation_runtime=status-exited-exit-137-oom-true/u,
  );
  assert.doesNotMatch(oomKilled.state, /gateway\.config_validation=passed/u);
  assertGatewayValidationCleanlyRemoved(oomKilled);

  const configError = await runScenario(
    'gateway-validation-config-error',
    'gateway_validation_config_error',
  );
  assert.notEqual(configError.result.status, 0);
  assert.match(
    configError.result.stderr,
    /configuration validation failed with exit 1/u,
  );
  assert.match(
    configError.state,
    /gateway\.config_validation_runtime=status-exited-exit-1-oom-false/u,
  );
  assert.doesNotMatch(configError.state, /gateway\.config_validation=passed/u);
  assert.doesNotMatch(configError.dockerLog, /compose .* run .* migrate/u);
  assertGatewayValidationCleanlyRemoved(configError);

  const dead = await runScenario(
    'gateway-validation-dead',
    'gateway_validation_dead',
  );
  assert.notEqual(dead.result.status, 0);
  assert.match(
    dead.result.stderr,
    /did not reach the exact exited state \(status dead\)/u,
  );
  assert.match(
    dead.state,
    /gateway\.config_validation_runtime=status-dead-exit-0-oom-false/u,
  );
  assert.doesNotMatch(dead.state, /gateway\.config_validation=passed/u);
  assertGatewayValidationCleanlyRemoved(dead);

  const waitKilled = await runScenario(
    'gateway-validation-wait-killed',
    'gateway_validation_wait_client_137',
  );
  assert.notEqual(waitKilled.result.status, 0);
  assert.match(waitKilled.result.stderr, /wait receipt was not an exact one-line/u);
  assert.match(
    waitKilled.state,
    /gateway\.config_validation_wait_observed=client-exit-137-lines-0/u,
  );
  assert.doesNotMatch(waitKilled.state, /gateway\.config_validation=passed/u);
  assertGatewayValidationCleanlyRemoved(waitKilled);

  const identityDrift = await runScenario(
    'gateway-validation-identity-drift',
    'gateway_validation_identity_swap',
  );
  assert.notEqual(identityDrift.result.status, 0);
  assertExactOldRollingIdentities(identityDrift);
  assert.match(
    identityDrift.state,
    /daemon_mutation\.terminal_release=forbidden-docker-start-gateway-config-validation-initial-contract-drift/u,
  );
  assert.equal(identityDrift.activeJournal.length > 0, true);
  assert.equal(identityDrift.lockOwner.length > 0, true);
  assert.equal(
    identityDrift.containerEntries.some(
      entry => entry.includes('diva_gateway_config_validation_'),
    ),
    true,
    'identity drift evidence must be retained',
  );
  assert.doesNotMatch(identityDrift.dockerLog, /rm 7777777777777777777777777777777777777777777777777777777777777777/u);
  assert.doesNotMatch(identityDrift.dockerLog, /rm 9999999999999999999999999999999999999999999999999999999999999999/u);
}

async function testWebOldRemovalTimeout() {
  const result = await runScenario('web-old-rm-timeout', 'web_old_rm_timeout');
  assert.notEqual(result.result.status, 0);
  assert.match(
    result.state,
    /deployment\.status=committed-daemon-cleanup-unresolved-manual-reconciliation-required/u,
  );
  assert.match(result.state, /web\.previous_cleanup=deferred-safe-retention/u);
  assert.doesNotMatch(result.state, /web\.rollback=/u);
  assert.equal(result.webId, 'b'.repeat(64));
  assert.equal(result.webImage, newWebImageId);
  assert.notEqual(result.activeJournal, '');
  assert.match(result.lockOwner, /^pid=/u);
  assert.match(result.lateOldWebRemoval, /^diva_web_previous_/u);
  assert.equal(result.apiAId, '4'.repeat(64));
  assert.equal(result.apiBId, '5'.repeat(64));
  assert.equal(result.gatewayId, '6'.repeat(64));
}

async function testBootstrapGatewayPublishedFailure() {
  const result = await runScenario(
    'bootstrap-gateway-published-failure',
    '',
    'bootstrap-gateway-published',
    'fail',
  );
  assert.notEqual(result.result.status, 0);
  assert.match(result.state, /bootstrap\.gateway_id=6{64}/u);
  assert.match(result.state, /bootstrap\.recovery=completed/u);
  assert.match(result.dockerLog, /rm -f 6{64}/u);
  assert.match(result.dockerLog, /rm -f 4{64}/u);
  assert.match(result.dockerLog, /rm -f 5{64}/u);
  assert.equal(result.gatewayId, '');
  assert.equal(result.apiAId, '');
  assert.equal(result.apiBId, '');
  assert.equal(result.legacyId, '1'.repeat(64));
  assert.equal(result.legacyRunning, 'true');
  assert.equal(result.activeJournal, '');
  assert.equal(result.lockOwner, '');
}

async function testUnownedApiReplacementIsPreserved() {
  const result = await runScenario(
    'unowned-api-replacement',
    '',
    'slot-replaced:api_a',
    'replace-api-a-and-fail',
  );
  assert.notEqual(result.result.status, 0);
  assert.equal(result.apiAId, '9'.repeat(64));
  assert.doesNotMatch(result.dockerLog, /rm -f 9{64}/u);
  assert.match(result.state, /topology_drift\.interlock=vocadb_api_a-rollback-owned-4{64}-observed-9{64}/u);
  assert.match(result.state, /recovery\.status=incomplete-manual-intervention-required/u);
  assert.notEqual(result.activeJournal, '');
  assert.match(result.lockOwner, /^pid=/u);
}

async function testPreflightLegacyReplacementIsPreserved() {
  const result = await runScenario(
    'bootstrap-legacy-replacement',
    '',
    'before-migration-publication-quiesce',
    'replace-legacy',
  );
  assert.notEqual(result.result.status, 0);
  assert.equal(result.legacyId, '9'.repeat(64));
  assert.equal(result.legacyRunning, 'true');
  assert.doesNotMatch(result.dockerLog, /stop --time 30 9{64}/u);
  assert.match(result.state, /topology_drift\.interlock=legacy-migration-expected-1{64}-observed-9{64}/u);
  assert.notEqual(result.activeJournal, '');
  assert.match(result.lockOwner, /^pid=/u);
}

async function testUnownedGatewayReplacementIsPreserved() {
  const result = await runScenario(
    'unowned-gateway-replacement',
    '',
    'gateway-replaced',
    'replace-gateway-and-fail',
  );
  assert.notEqual(result.result.status, 0);
  assert.equal(result.gatewayId, '8'.repeat(64));
  assert.doesNotMatch(result.dockerLog, /rm -f 8{64}/u);
  assert.match(result.state, /topology_drift\.interlock=gateway-rollback-owned-6{64}-observed-8{64}/u);
  assert.notEqual(result.activeJournal, '');
  assert.match(result.lockOwner, /^pid=/u);
}

async function testUnownedWebReplacementIsPreserved() {
  const result = await runScenario(
    'unowned-web-replacement',
    '',
    'web-replaced',
    'replace-web-and-fail',
  );
  assert.notEqual(result.result.status, 0);
  assert.equal(result.webId, '0'.repeat(64));
  assert.doesNotMatch(result.dockerLog, /rm -f 0{64}/u);
  assert.match(result.state, /topology_drift\.interlock=web-rollback-owned-b{64}-observed-0{64}/u);
  assert.notEqual(result.activeJournal, '');
  assert.match(result.lockOwner, /^pid=/u);
}

async function testGatewayAndRouteIdentitySwapsFailClosed() {
  const gateway = await runScenario(
    'gateway-identity-swap',
    '',
    'before-migration-publication-quiesce',
    'replace-gateway',
  );
  assert.notEqual(gateway.result.status, 0);
  assert.equal(gateway.gatewayId, '8'.repeat(64));
  assert.doesNotMatch(gateway.dockerLog, /exec -i 8{64}/u);
  assert.match(gateway.state, /topology_drift\.interlock=gateway-running-expected-f{64}-observed-8{64}/u);
  assert.notEqual(gateway.activeJournal, '');

  const route = await runScenario(
    'route-identity-swap',
    '',
    'before-route-enable:api_a',
    'replace-api-a',
  );
  assert.notEqual(route.result.status, 0);
  assert.equal(route.apiAId, '9'.repeat(64));
  assert.doesNotMatch(route.dockerLog, /rm -f 9{64}/u);
  assert.match(route.state, /topology_drift\.interlock=vocadb_api_a-expected-d{64}-observed-9{64}/u);
  assert.notEqual(route.activeJournal, '');
}

async function testStatefulMigrateContractRetagFailsClosed() {
  const result = await runScenario(
    'stateful-migrate-contract-retag',
    'stateful_contract_migrate_retag',
  );
  assert.notEqual(result.result.status, 0);
  assert.match(
    result.state,
    /failure=Stateful Docker image references drifted from the completed runtime contract/,
  );
  assert.match(
    result.dockerLog,
    /image inspect --format \{\{\.Id\}\} diva-player-postgres-migrate:16\.16-hardened-r1/u,
  );
  assert.doesNotMatch(
    result.dockerLog,
    /compose [^\n]*--project-name backend .* build/u,
  );
  assert.equal(result.activeJournal, '');
  assert.equal(result.lockOwner, '');
}

async function testNormalCandidatePlatformFailsClosed() {
  const result = await runScenario('normal-candidate-platform', 'candidate_platform');
  assert.notEqual(result.result.status, 0);
  assert.match(result.state, /failure=A rolling candidate is not a native linux\/arm64 image/u);
  assert.equal(result.trivyLog, '');
  assert.match(result.state, /backend_env\.private_cleanup=durable-exact-inode-unlink/u);
  assert.match(result.state, /backend_env\.private_runtime_cleanup=durable-tmpfs-dirfd-release/u);
  assert.match(result.state, /deployment\.journal_cleanup=durable-exact-inode-release/u);
  assert.equal(result.privateBackendEnvironment, '');
  assert.equal(result.privateRuntimeEntries, null);
  assert.equal(result.lockOwner, '');
  assertExactOldRollingIdentities(result);
}

async function testPrivateRuntimeSignalCleanup() {
  const result = await runScenario(
    'private-runtime-signal',
    '',
    'private-runtime-captured',
    'signal',
  );
  assert.notEqual(result.result.status, 0);
  assert.match(result.state, /deployment\.signal=TERM/u);
  assert.match(result.state, /backend_env\.private_cleanup=durable-exact-inode-unlink/u);
  assert.match(result.state, /backend_env\.private_runtime_cleanup=durable-tmpfs-dirfd-release/u);
  assert.match(result.state, /deployment\.journal_cleanup=durable-exact-inode-release/u);
  assert.equal(result.privateBackendEnvironment, '');
  assert.equal(result.privateRuntimeEntries, null);
  assert.equal(result.activeJournal, '');
  assert.equal(result.lockOwner, '');
  assertExactOldRollingIdentities(result);
}

async function testDockerPlatformPreflightFailureCleanup() {
  for (const failStage of [
    'platform_context_error',
    'platform_context_remote',
    'platform_endpoint_error',
    'platform_endpoint_remote',
    'platform_info_error',
    'platform_daemon',
  ]) {
    const name = `platform-preflight-${failStage}`;
    const scenario = await createScenario(name);
    try {
      const result = executeScenario(scenario, name, {
        failStage,
        environment: { DIVA_DEPLOY_TEST_PLATFORM_PROBE: 'native' },
      });
      assert.equal(result.error, undefined, `${name} failed to execute`);
      assert.notEqual(result.status, 0, `${name} unexpectedly passed`);
      assert.match(
        result.stderr,
        /production host\/Docker endpoint\/daemon platform is not trusted native linux\/aarch64/u,
      );
      const state = await readDeploymentState(scenario.deploymentState);
      assert.match(
        state,
        /failure=production host\/Docker endpoint\/daemon platform is not trusted native linux\/aarch64/u,
      );
      assert.match(state, /deployment\.status=failed/u);
      assert.doesNotMatch(state, /daemon_mutation\.terminal_release/u);
      assert.doesNotMatch(state, /deployment\.interlock/u);

      const dockerLog = await readFile(join(scenario.fakeState, 'docker.log'), 'utf8');
      assert.match(dockerLog, /^context show\|/mu);
      if (
        failStage === 'platform_context_error'
        || failStage === 'platform_context_remote'
        || failStage === 'platform_endpoint_error'
        || failStage === 'platform_endpoint_remote'
      ) {
        assert.doesNotMatch(dockerLog, /^info /mu);
      } else {
        assert.match(dockerLog, /^info --format /mu);
      }
      const dockerCommands = dockerLog.trim().split('\n').map(line => line.split('|', 1)[0]);
      const expectedDockerCommands = ['context show'];
      if (failStage !== 'platform_context_error' && failStage !== 'platform_context_remote') {
        expectedDockerCommands.push(
          'context inspect --format {{.Endpoints.docker.Host}} default',
        );
      }
      if (
        ![
          'platform_context_error',
          'platform_context_remote',
          'platform_endpoint_error',
          'platform_endpoint_remote',
        ].includes(failStage)
      ) {
        expectedDockerCommands.push('info --format {{.OSType}}/{{.Architecture}}');
      }
      assert.deepEqual(
        dockerCommands,
        expectedDockerCommands,
      );

      const deploymentEntries = await readdir(scenario.deploymentState, {
        withFileTypes: true,
      });
      assert.ok(!deploymentEntries.some(entry => entry.name === 'deploy.lock'));
      assert.ok(!deploymentEntries.some(entry => entry.name === 'rolling-deployment-active'));
      const deployment = deploymentEntries.find(
        entry => entry.isDirectory() && entry.name !== 'deploy.lock',
      );
      assert.ok(deployment);
      const runEntries = await readdir(join(scenario.deploymentState, deployment.name));
      assert.ok(!runEntries.includes('docker-query-output'));
      assert.equal(
        await readFile(
          join(scenario.deploymentState, 'rolling-deployment-active'),
          'utf8',
        ).catch(() => ''),
        '',
      );
      assert.equal(
        await readFile(
          join(scenario.deploymentState, 'deploy.lock', 'owner'),
          'utf8',
        ).catch(() => ''),
        '',
      );
      assert.equal(await readdir(scenario.privateRuntime).catch(() => null), null);
    } finally {
      await rm(scenario.root, { recursive: true, force: true });
    }
  }
}

async function testBuildxPreflightFailureCleanup() {
  for (const failStage of ['platform_buildx_missing', 'platform_buildx_unknown']) {
    const name = `buildx-preflight-${failStage}`;
    const scenario = await createScenario(name);
    try {
      const result = executeScenario(scenario, name, {
        failStage,
        environment: { DIVA_DEPLOY_TEST_PLATFORM_PROBE: 'native' },
      });
      assert.equal(result.error, undefined, `${name} failed to execute`);
      assert.notEqual(result.status, 0, `${name} unexpectedly passed`);
      assert.match(result.stderr, /Docker buildx plugin is missing; install docker-buildx-plugin before the rolling/u);
      const state = await readDeploymentState(scenario.deploymentState);
      assert.match(state, /failure=Docker buildx plugin is missing/u);
      assert.match(state, /deployment\.status=failed/u);
      assert.doesNotMatch(state, /daemon_mutation\./u);
      assert.doesNotMatch(state, /deployment\.interlock/u);
      const dockerLog = await readFile(join(scenario.fakeState, 'docker.log'), 'utf8');
      assert.deepEqual(
        dockerLog.trim().split('\n').map(line => line.split('|', 1)[0]),
        [
          'context show',
          'context inspect --format {{.Endpoints.docker.Host}} default',
          'info --format {{.OSType}}/{{.Architecture}}',
          'buildx version',
        ],
      );
      const deploymentEntries = await readdir(scenario.deploymentState, { withFileTypes: true });
      assert.ok(!deploymentEntries.some(entry => entry.name === 'deploy.lock'));
      assert.ok(!deploymentEntries.some(entry => entry.name === 'rolling-deployment-active'));
    } finally {
      await rm(scenario.root, { recursive: true, force: true });
    }
  }
}

function testTrivyAndExactImageContract() {
  assert.match(
    deploymentSource,
    /if \[ "\$DEPLOYMENT_STATE_INITIALIZED" != "true" \][\s\S]*?exit "\$original_exit_code"\s+fi/u,
  );
  assert.doesNotMatch(
    deploymentSource,
    /fail "[^"\n]+"\n\s+exit 75/u,
    'fail returns nonzero, so deliberate temporary-failure exits must preserve 75 explicitly',
  );
  assert.match(
    deploymentSource,
    /\[ -z "\$\{DIVA_DEPLOY_TEST_BACKEND_ENV_SOURCE\+x\}" \] \|\| \{\s+printf '%s\\n' 'ERROR: production backend environment source override is forbidden'/u,
  );
  assert.match(
    deploymentSource,
    /\[ -n "\$\{DIVA_DEPLOY_TEST_BACKEND_ENV_SOURCE:-\}" \] \|\| \{\s+printf '%s\\n' 'ERROR: deterministic deployment test backend environment source is required'/u,
  );
  assert.match(
    deploymentSource,
    /capture_private_backend_environment\(\) \{\s+local source="\$BACKEND_ENV_SOURCE"/u,
  );
  assert.match(
    deploymentSource,
    /\nif ! validate_stateful_runtime_contract; then\n    exit 1\nfi\n/u,
  );
  assert.match(
    deploymentSource,
    /qdrant_image_id\nqdrant_source_commit\nqdrant_dockerfile_sha256\npostgres_image_reference/u,
  );
  assert.match(
    deploymentSource,
    /com\.diva\.qdrant\.dockerfile-sha256/u,
  );
  assert.match(
    deploymentSource,
    /bounded_compose "\$BUILD_TIMEOUT_SECONDS" build api_a api_gateway web/u,
  );
  assert.match(
    deploymentSource,
    /if ! scan_all_rolling_candidate_images; then/u,
  );
  assert.match(
    deploymentSource,
    /verify_production_docker_platform\(\) \{[\s\S]*?\[ "\$DEPLOYMENT_STATE_INITIALIZED" = "true" \][\s\S]*?stat -c '%d:%i' "\$DEPLOYMENT_DIR"[\s\S]*?run_bounded_docker_preflight_query context show[\s\S]*?run_bounded_docker_preflight_query context inspect[\s\S]*?\[ "\$context_endpoint" = "unix:\/\/\/var\/run\/docker\.sock" \]/u,
    'production Docker queries must require an initialized, identity-pinned deployment directory',
  );
  const preflightQueryStart = deploymentSource.indexOf(
    'run_bounded_docker_preflight_query() {',
  );
  const boundedQueryStart = deploymentSource.indexOf(
    'run_bounded_docker_query() {',
    preflightQueryStart,
  );
  const preflightQueryContract = deploymentSource.slice(
    preflightQueryStart,
    boundedQueryStart,
  );
  assert.match(
    preflightQueryContract,
    /DAEMON_MUTATION_SEQUENCE" -eq 0[\s\S]*DEPLOY_LOCK_HELD" = "false"[\s\S]*ACTIVE_JOURNAL_CREATED" = "false"/u,
    'platform capture must remain a pre-mutation, pre-lock, pre-journal read',
  );
  assert.doesNotMatch(
    preflightQueryContract,
    /mark_daemon_unresolved/u,
    'a failed read-only platform capture must not claim an unresolved Docker mutation',
  );
  const mainPreflightStart = deploymentSource.lastIndexOf(
    'for positive_setting in "$HEALTH_ATTEMPTS"',
  );
  const mainPreflight = deploymentSource.slice(
    mainPreflightStart,
    deploymentSource.indexOf('if ! create_private_runtime_root; then', mainPreflightStart),
  );
  const stateDirectoryCreation = mainPreflight.indexOf(
    'if ! create_deployment_state_directory; then',
  );
  const deployLockAcquisition = mainPreflight.indexOf('if ! acquire_deploy_lock; then');
  const activeJournalCreation = mainPreflight.indexOf('ACTIVE_JOURNAL_CREATED=true');
  const platformVerification = mainPreflight.indexOf('verify_production_docker_platform');
  assert.ok(
    stateDirectoryCreation >= 0
      && stateDirectoryCreation < platformVerification
      && platformVerification < deployLockAcquisition
      && deployLockAcquisition < activeJournalCreation,
    'production Docker platform queries must run after state initialization but before mutation ownership',
  );
  assert.match(
    deploymentSource,
    /"\$NEW_API_IMAGE" "\$API_SCAN_RECEIPT_SHA" "\$sequence"[\s\S]*"\$NEW_GATEWAY_IMAGE" "\$GATEWAY_SCAN_RECEIPT_SHA" "\$sequence"[\s\S]*"\$NEW_WEB_IMAGE" "\$WEB_SCAN_RECEIPT_SHA" "\$sequence"/u,
  );
  assert.match(
    deploymentSource,
    /CANDIDATE_SCAN_REVERIFY_SEQUENCE=0[\s\S]*verification="\$IMAGE_SCAN_ROOT\/\$service\.reverification\.\$sequence\.json"[\s\S]*CANDIDATE_SCAN_REVERIFY_SEQUENCE=\$\(\(CANDIDATE_SCAN_REVERIFY_SEQUENCE \+ 1\)\)[\s\S]*image_scan\.reverification\.\$sequence/u,
  );
  assert.match(
    deploymentSource,
    /create_managed_service_container "\$slot" "\$expected_config_hash" \\\s+"\$CANDIDATE_API_IMAGE_ID" "\$CANDIDATE_API_IMAGE_ID"/u,
  );
  assert.match(
    deploymentSource,
    /create_managed_service_container api_gateway "\$CANDIDATE_CONFIG_HASH" \\\s+"\$CANDIDATE_GATEWAY_IMAGE_ID" "\$CANDIDATE_GATEWAY_IMAGE_ID"/u,
  );
  const mainRollingFlow = deploymentSource.slice(
    deploymentSource.lastIndexOf('if [ "$GATEWAY_WAS_RUNNING" = "true" ]; then'),
  );
  const apiAUpdate = mainRollingFlow.indexOf('update_slot api_a');
  const apiBUpdate = mainRollingFlow.indexOf('update_slot api_b');
  const gatewayUpdate = mainRollingFlow.indexOf('apply_gateway_image');
  const webUpdate = mainRollingFlow.indexOf('replace_web');
  assert.ok(
    apiAUpdate >= 0 && apiAUpdate < apiBUpdate && apiBUpdate < gatewayUpdate
      && gatewayUpdate < webUpdate,
    'API A, API B, the gateway and then Web must be replaced in that order',
  );
}

async function testCandidateScanBatchTimestampContract() {
  const functionStart = deploymentSource.indexOf('prepare_candidate_image_scan_database() {');
  const functionEnd = deploymentSource.indexOf(
    '\nverify_all_rolling_candidate_scan_receipts() {',
    functionStart,
  );
  assert.ok(functionStart >= 0 && functionEnd > functionStart);
  const scanFunctions = deploymentSource.slice(functionStart, functionEnd)
    .replaceAll('\r\n', '\n');
  const preparation = deploymentSource.slice(
    functionStart,
    deploymentSource.indexOf('\nscan_exact_candidate_image() {', functionStart),
  );
  assert.ok(
    preparation.indexOf('IMAGE_SCAN_BATCH_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)')
      < preparation.indexOf('--download-db-only'),
    'the one batch timestamp must be captured before the Trivy DB download',
  );
  assert.match(
    scanFunctions,
    /started_at="\$IMAGE_SCAN_BATCH_STARTED_AT"[\s\S]*--scan-started-at "\$started_at"/u,
  );
  assert.doesNotMatch(
    scanFunctions.slice(
      scanFunctions.indexOf('scan_exact_candidate_image() {'),
      scanFunctions.indexOf('verify_exact_candidate_scan_receipt() {'),
    ),
    /started_at=\$\(date /u,
  );

  const root = await mkdtemp(join(scriptsDirectory, '.candidate-scan-batch-'));
  const scanRoot = join(root, 'scan');
  const fakeTrivyPath = join(root, 'trivy');
  const fakePythonPath = join(root, 'python3');
  const validatorPath = join(root, 'validator.py');
  const validatorLog = join(root, 'validator.log');
  const dateCounter = join(root, 'date-counter');
  const harnessPath = join(root, 'harness.sh');
  try {
    const fakeTrivySource = '#!/bin/sh\nexit 99\n';
    const scannerSha = createHash('sha256').update(fakeTrivySource).digest('hex');
    const fakePython = `#!/bin/sh
set -eu
[ "$1" = -I ]
shift 2
[ "$1" = validate ]
shift
service=
receipt=
started=
completed=
while [ "$#" -gt 0 ]; do
    case "$1" in
        --service) service="$2"; shift 2 ;;
        --receipt) receipt="$2"; shift 2 ;;
        --scan-started-at) started="$2"; shift 2 ;;
        --scan-completed-at) completed="$2"; shift 2 ;;
        *) shift ;;
    esac
done
[ -n "$service" ] && [ -n "$receipt" ] && [ -n "$started" ] && [ -n "$completed" ]
printf '{"service":"%s","status":"passed"}\n' "$service" > "$receipt"
printf '%s|%s|%s\n' "$service" "$started" "$completed" >> "${shellPath(validatorLog)}"
printf '%s\n' '{}'
`;
    await Promise.all([
      writeFile(fakeTrivyPath, fakeTrivySource, 'utf8'),
      writeFile(fakePythonPath, fakePython, 'utf8'),
      writeFile(validatorPath, '', 'utf8'),
    ]);
    await Promise.all([chmod(fakeTrivyPath, 0o755), chmod(fakePythonPath, 0o755)]);

    const harness = `#!/bin/sh
set -eu
IMAGE_SCAN_ROOT="${shellPath(scanRoot)}"
TRIVY_RUN_CACHE="$IMAGE_SCAN_ROOT/trivy-cache"
TRIVY_EMPTY_CONFIG="$IMAGE_SCAN_ROOT/trivy-empty.yaml"
TRIVY_EMPTY_IGNORE="$IMAGE_SCAN_ROOT/trivy-empty.ignore"
TRIVY_COMMAND="${shellPath(fakeTrivyPath)}"
TRIVY_BINARY_SHA256=${scannerSha}
TRIVY_VERSION=0.74.0
TRIVY_SCANNER_SHA=
IMAGE_SCAN_BATCH_STARTED_AT=
API_SCAN_RECEIPT_SHA=
GATEWAY_SCAN_RECEIPT_SHA=
WEB_SCAN_RECEIPT_SHA=
TEST_MODE=0
BUILD_TIMEOUT_SECONDS=7200
SYNC_COMMAND=true
PYTHON_COMMAND="${shellPath(fakePythonPath)}"
IMAGE_SCAN_VALIDATOR_RELEASE="${shellPath(validatorPath)}"
API_CANDIDATE_IMAGE=api-reference
GATEWAY_CANDIDATE_IMAGE=gateway-reference
WEB_CANDIDATE_IMAGE=web-reference
NEW_API_IMAGE=sha256:${'1'.repeat(64)}
NEW_GATEWAY_IMAGE=sha256:${'2'.repeat(64)}
NEW_WEB_IMAGE=sha256:${'3'.repeat(64)}
DATE_COUNTER="${shellPath(dateCounter)}"
date() {
    count=0
    [ ! -f "$DATE_COUNTER" ] || count=$(cat "$DATE_COUNTER")
    count=$((count + 1))
    printf '%s\n' "$count" > "$DATE_COUNTER"
    case "$count" in
        1) printf '%s\n' 2026-09-01T00:00:00Z ;;
        2) printf '%s\n' 2026-09-01T00:01:00Z ;;
        3) printf '%s\n' 2026-09-01T00:10:00Z ;;
        4) printf '%s\n' 2026-09-01T00:20:00Z ;;
        *) exit 81 ;;
    esac
}
run_with_timeout() {
    shift
    case " $* " in
        *' --download-db-only '*)
            mkdir -p "$TRIVY_RUN_CACHE/db"
            printf '%s\n' '{}' > "$TRIVY_RUN_CACHE/db/metadata.json"
            printf '%s\n' database > "$TRIVY_RUN_CACHE/db/trivy.db"
            ;;
        *)
            output=
            while [ "$#" -gt 0 ]; do
                case "$1" in
                    --output) output="$2"; shift 2 ;;
                    *) shift ;;
                esac
            done
            [ -n "$output" ]
            printf '%s\n' '{}' > "$output"
            ;;
    esac
}
record_state() { :; }
image_ref_id() {
    case "$1" in
        api-reference) printf '%s\n' "$NEW_API_IMAGE" ;;
        gateway-reference) printf '%s\n' "$NEW_GATEWAY_IMAGE" ;;
        web-reference) printf '%s\n' "$NEW_WEB_IMAGE" ;;
        *) return 1 ;;
    esac
}
verify_image_linux_arm64() { :; }
${scanFunctions}
scan_all_rolling_candidate_images
[ "$(cat "$DATE_COUNTER")" = 4 ]
`;
    await writeFile(harnessPath, harness, 'utf8');
    await chmod(harnessPath, 0o755);
    const result = spawnSync('sh', [shellPath(harnessPath)], {
      cwd: projectDirectory,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, JSON.stringify({
      stdout: result.stdout,
      stderr: result.stderr,
    }));
    const lines = (await readFile(validatorLog, 'utf8')).trim().split('\n');
    assert.deepEqual(lines, [
      'api|2026-09-01T00:00:00Z|2026-09-01T00:01:00Z',
      'gateway|2026-09-01T00:00:00Z|2026-09-01T00:10:00Z',
      'web|2026-09-01T00:00:00Z|2026-09-01T00:20:00Z',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function assertMigrationFailureStopsWithUnresolvedDaemonMutation(result) {
  assert.notEqual(result.result.status, 0);
  assert.match(
    result.state,
    /daemon_mutation\.(\d+)\.intent=compose-run\ndaemon_mutation\.\1\.phase=submitted-possible\ndaemon_mutation\.terminal_release=forbidden-compose-run-client-exit-1\ndaemon_mutation\.\1\.phase=unresolved-client-exit-1-terminal-release-forbidden/u,
  );
  assert.match(result.state, /migration\.acl_reconciliation=failed/);
  assert.match(
    result.state,
    /deployment\.status=daemon-unresolved-fail-stop-manual-reconciliation-required/,
  );
  assert.match(result.state, /recovery\.status=forbidden-no-conflicting-daemon-mutation/);
  assert.notEqual(result.activeJournal, '');
  assert.match(result.lockOwner, /^pid=/u);
  assert.equal(result.apiARoute, 'MAINT');
  assert.equal(result.apiBRoute, 'MAINT');
  assert.doesNotMatch(result.dockerLog, /force-recreate api_a/);
  assert.doesNotMatch(result.dockerLog, /force-recreate api_b/);
}

function assertContainerQueryFailureStopsWithUnresolvedDaemonMutation(result, failurePattern) {
  assert.notEqual(result.result.status, 0);
  assert.match(result.state, failurePattern);
  assert.match(
    result.state,
    /daemon_mutation\.terminal_release=forbidden-docker-container-query-exit-1/u,
  );
  assert.match(
    result.state,
    /deployment\.status=daemon-unresolved-fail-stop-manual-reconciliation-required/u,
  );
  assert.match(result.state, /recovery\.status=forbidden-no-conflicting-daemon-mutation/u);
  assert.match(
    result.state,
    /deployment\.interlock=active-journal-and-deploy-lock-retained/u,
  );
  assert.match(result.state, /backend_env\.private_cleanup=durable-exact-inode-unlink/u);
  assert.match(
    result.state,
    /backend_env\.private_runtime_cleanup=durable-tmpfs-dirfd-release/u,
  );
  assert.notEqual(result.activeJournal, '');
  assert.match(result.lockOwner, /^pid=/u);
  assert.equal(result.privateBackendEnvironment, '');
  assert.equal(result.privateRuntimeEntries, null);
}

async function testWebInventoryQueryFailureFailsClosed() {
  const result = await runScenario('web-inventory', 'web_inventory');
  assertContainerQueryFailureStopsWithUnresolvedDaemonMutation(
    result,
    /failure=Container inventory query failed while reading the image for vocadb_web/u,
  );
  assert.doesNotMatch(result.dockerLog, /compose .* build /u);
  assert.doesNotMatch(result.dockerLog, /force-recreate web/u);
  assertExactOldRollingIdentities(result);
}

async function testGatewayInventoryQueryFailureFailsClosed() {
  const result = await runScenario('gateway-inventory', 'gateway_inventory');
  assertContainerQueryFailureStopsWithUnresolvedDaemonMutation(
    result,
    /failure=gateway inventory could not be read during preflight/u,
  );
  assert.doesNotMatch(result.dockerLog, /compose .* build /u);
  assert.doesNotMatch(result.dockerLog, /force-recreate api_gateway/u);
  assertExactOldRollingIdentities(result);
}

async function testCandidateTrivyScanFailsClosed() {
  const result = await runScenario('candidate-trivy-scan', 'trivy_gateway_scan');
  assert.notEqual(result.result.status, 0);
  assert.match(result.state, /failure=An exact rolling candidate failed the local Trivy receipt gate/u);
  assert.match(result.trivyLog, /^prepare /mu);
  assert.match(result.trivyLog, /^scan api /mu);
  assert.match(result.trivyLog, /^scan gateway /mu);
  assert.doesNotMatch(result.trivyLog, /^scan web /mu);
  assert.equal(result.privateBackendEnvironment, '');
  assert.equal(result.lockOwner, '');
  assertExactOldRollingIdentities(result);
}

// The build moves diva-player-api:local to the new image.  With the
// containerd image store the old image then has no name and is deleted even
// though the running API slots use it.  The run-scoped prestate pin keeps it
// so the EXIT restore can re-tag it, and the pin is removed afterwards.
async function runPrestateScenario(name, failStage) {
  const scenario = await createScenario(name);
  try {
    const result = executeScenario(scenario, name, {
      failStage,
      environment: { FAKE_API_PRESTATE_MODE: '1' },
    });
    assert.notEqual(result.status, null, `rolling scenario ${name} ended without an exit status`);
    const [dockerLog, state, activeJournal, lockOwner, apiLocal, pin, ancestorQueries] = await Promise.all([
      readFile(join(scenario.fakeState, 'docker.log'), 'utf8').catch(() => ''),
      readDeploymentState(scenario.deploymentState).catch(() => ''),
      readFile(join(scenario.deploymentState, 'rolling-deployment-active'), 'utf8').catch(() => ''),
      readFile(join(scenario.deploymentState, 'deploy.lock', 'owner'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'api_local'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'api_prestate_pin'), 'utf8').catch(() => ''),
      readFile(join(scenario.fakeState, 'ancestor_queries'), 'utf8').catch(() => ''),
    ]);
    return {
      result, dockerLog, state, activeJournal: activeJournal.trim(), lockOwner: lockOwner.trim(),
      apiLocal: apiLocal.trim(), pin: pin.trim(), ancestorQueries,
    };
  } finally {
    await rm(scenario.root, { recursive: true, force: true });
  }
}

async function testPrestatePinKeepsOldApiImageForRestore() {
  const failed = await runPrestateScenario('prestate-pin-restore', 'trivy_gateway_scan');
  const context = JSON.stringify({ stderr: failed.result.stderr, state: failed.state }, null, 2);
  assert.notEqual(failed.result.status, 0, context);
  assert.match(failed.state, /failure=An exact rolling candidate failed the local Trivy receipt gate/u);
  const lines = failed.dockerLog.split(/\r?\n/u);
  assert.ok(lines.some(line => line.startsWith(`image tag ${oldApiAImageId} diva-player-api:prestate-`)), context);
  const pinRecord = failed.state.indexOf('canonical_WEB.prestate_pin=');
  const buildRecord = failed.state.indexOf('.intent=compose-build');
  assert.ok(pinRecord >= 0 && buildRecord > pinRecord, context);
  assert.ok(lines.some(line => line.startsWith(`image tag ${oldApiAImageId} diva-player-api:local|`)), context);
  assert.match(failed.state, /^canonical_API\.prestate_pin=diva-player-api:prestate-/mu);
  assert.match(failed.state, /^canonical_images\.restore=completed$/mu);
  assert.match(failed.state, /^canonical_API\.prestate_pin_release=removed$/mu);
  assert.doesNotMatch(failed.state, /daemon_mutation\.terminal_release=/u, context);
  assert.equal(failed.apiLocal, oldApiAImageId);
  assert.equal(failed.pin, '');
  assert.equal(failed.activeJournal, '');
  assert.equal(failed.lockOwner, '');
}

async function testPrestatePinIsReleasedAfterSuccess() {
  const successful = await runPrestateScenario('prestate-pin-success', '');
  const context = JSON.stringify({ stderr: successful.result.stderr, state: successful.state }, null, 2);
  assert.equal(successful.result.status, 0, context);
  // local moved to the new image, so the pin is the old image's last name.
  // It is removed only after no container uses that image.
  assert.match(successful.ancestorQueries, new RegExp(`^${escapeRegExp(oldApiAImageId)}$`, 'mu'));
  assert.match(successful.state, /^canonical_API\.prestate_pin_release=removed$/mu);
  assert.match(successful.dockerLog, /^image rm diva-player-api:prestate-\S+$/mu);
  assert.equal(successful.pin, '');
  assert.equal(successful.activeJournal, '');
}

async function testCandidateReceiptReverificationFailsBeforePromotion() {
  const result = await runScenario('candidate-receipt-reverify', 'trivy_receipt_verify');
  assert.notEqual(result.result.status, 0);
  assert.match(result.state, /failure=Rolling candidate image or Trivy receipt changed before promotion/u);
  assert.match(result.trivyLog, /^scan api /mu);
  assert.match(result.trivyLog, /^scan gateway /mu);
  assert.match(result.trivyLog, /^scan web /mu);
  assert.match(result.trivyLog, /^verify api /mu);
  assert.match(result.trivyLog, /^verify gateway /mu);
  assert.doesNotMatch(result.trivyLog, /^verify web /mu);
  assert.doesNotMatch(result.dockerLog, /rename d{64} diva_api_a_previous_/u);
  assert.equal(result.privateBackendEnvironment, '');
  assert.equal(result.lockOwner, '');
  assertExactOldRollingIdentities(result);
}

async function testPublishedContainerPlatformFailsClosed() {
  const result = await runScenario('published-container-platform', 'published_platform');
  assert.notEqual(result.result.status, 0);
  assert.match(result.state, /failure=A published API\/gateway\/Web container is not bound to linux\/arm64/u);
  assert.equal(result.privateBackendEnvironment, '');
  assert.equal(result.lockOwner, '');
  assertExactOldRollingIdentities(result);

  const unchangedGateway = await runScenario(
    'unchanged',
    'published_unchanged_gateway_platform',
  );
  assert.notEqual(unchangedGateway.result.status, 0);
  assert.match(
    unchangedGateway.state,
    /gateway\.unchanged_container_id=ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff/u,
  );
  assert.match(
    unchangedGateway.state,
    /failure=A published API\/gateway\/Web container is not bound to linux\/arm64/u,
  );
  assert.doesNotMatch(
    unchangedGateway.dockerLog,
    /create --name vocadb_api_gateway /u,
  );
  assert.match(
    unchangedGateway.dockerLog,
    /update --restart unless-stopped ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff/u,
  );
  assert.doesNotMatch(
    unchangedGateway.dockerLog,
    /rm -f ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff/u,
  );
  assert.equal(unchangedGateway.privateBackendEnvironment, '');
  assert.equal(unchangedGateway.lockOwner, '');
  assertExactOldRollingIdentities(unchangedGateway);
}

async function testPrivateBackendEnvironmentIdentitySwapFailsClosed() {
  const result = await runScenario(
    'private-backend-env-swap',
    '',
    'private-runtime-captured',
    'replace-backend-secret-and-fail',
  );
  assert.notEqual(result.result.status, 0);
  assert.match(
    result.state,
    /backend_env\.private_cleanup=failed-exact-inode-unlink-deploy-lock-retained/u,
  );
  assert.match(result.state, /private-secret-cleanup-unresolved-active-journal-and-lock-retained/u);
  assert.equal(result.privateBackendEnvironment, 'ATTACKER_REPLACEMENT=must-not-be-deleted\n');
  assert.match(result.lockOwner, /^pid=/u);
  assertExactOldRollingIdentities(result);
}

async function testDeployLockCleanupFailureIsNotIgnored() {
  const result = await runScenario(
    'deploy-lock-cleanup-blocked',
    '',
    'private-runtime-captured',
    'block-lock-cleanup-and-fail',
  );
  assert.notEqual(result.result.status, 0);
  assert.match(
    result.state,
    /deployment\.lock_cleanup=failed-exact-identity-release-manual-reconciliation-required/u,
  );
  assert.match(result.result.stderr, /Deployment lock cleanup failed and was not ignored/u);
  assert.equal(result.privateBackendEnvironment, '');
  assert.equal(result.lockBlocker, 'blocker');
  assert.equal(result.activeJournal, '');
  assert.match(result.lockOwner, /^pid=/u);
  assertExactOldRollingIdentities(result);
}

function parseUniqueKeyValueRecords(content, label) {
  const records = new Map();
  for (const line of content.trim().split('\n')) {
    const separator = line.indexOf('=');
    assert.ok(separator > 0, `${label} contains a malformed record: ${line}`);
    const key = line.slice(0, separator);
    assert.equal(records.has(key), false, `${label} contains duplicate key ${key}`);
    records.set(key, line.slice(separator + 1));
  }
  return records;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

async function testSigkillStartupReconciliation() {
  const scenario = await createScenario('crash-reconcile');
  const stateSentinel = join(scenario.deploymentState, 'unrelated-state-sentinel');
  const runtimeSiblingSentinel = join(scenario.root, 'runtime-private-unrelated');
  const focusedTimeout = Math.min(configuredScenarioTimeout, 60_000);
  try {
    await Promise.all([
      writeFile(stateSentinel, 'preserve-state\n', 'utf8'),
      writeFile(runtimeSiblingSentinel, 'preserve-runtime-sibling\n', 'utf8'),
    ]);

    const crashed = executeScenario(scenario, 'crash-reconcile', {
      hookPhase: 'private-runtime-captured',
      hookAction: 'hard-kill',
      timeout: focusedTimeout,
    });
    assert.equal(crashed.error, undefined, 'SIGKILL fixture did not reach its bounded crash point');
    assert.ok(
      crashed.status !== 0 || crashed.signal !== null,
      'SIGKILL fixture unexpectedly completed successfully',
    );

    const activeJournalPath = join(scenario.deploymentState, 'rolling-deployment-active');
    const lockDirectory = join(scenario.deploymentState, 'deploy.lock');
    const lockOwnerPath = join(lockDirectory, 'owner');
    const privateBackendPath = join(scenario.privateRuntime, 'backend.env.private');
    const [
      staleSecret,
      staleJournalRaw,
      staleOwnerRaw,
      staleState,
      staleRuntimeEntries,
    ] = await Promise.all([
      readFile(privateBackendPath, 'utf8'),
      readFile(activeJournalPath, 'utf8'),
      readFile(lockOwnerPath, 'utf8'),
      readDeploymentState(scenario.deploymentState),
      readdir(scenario.privateRuntime),
    ]);
    assert.equal(
      staleSecret,
      backendEnvironmentFixture,
      'crash fixture did not retain the captured secret',
    );
    assert.deepEqual(staleRuntimeEntries, ['backend.env.private']);

    const staleJournal = staleJournalRaw.trim();
    const staleOwner = parseUniqueKeyValueRecords(staleOwnerRaw, 'stale deploy owner');
    const staleDeploymentId = staleJournal.split('/').at(-1);
    assert.match(staleDeploymentId, /^[0-9]{8}T[0-9]{6}Z-[0-9]+$/u);
    assert.match(
      staleJournal,
      new RegExp(
        `^${escapeRegExp(shellPath(scenario.deploymentState))}/${staleDeploymentId}$`,
        'u',
      ),
    );
    assert.equal(staleOwner.get('deployment_id'), staleDeploymentId);
    assert.equal(staleOwner.get('deployment_dir'), staleJournal);
    assert.equal(staleOwner.get('private_runtime'), shellPath(scenario.privateRuntime));
    assert.match(staleOwner.get('pid') ?? '', /^[0-9]+$/u);
    assert.match(staleState, new RegExp(`^deployment\\.id=${staleDeploymentId}$`, 'mu'));
    assert.match(staleState, /^deployment\.directory_identity=[0-9]+:[0-9]+$/mu);
    assert.match(staleState, /^deployment\.lock_dir_identity=[0-9]+:[0-9]+$/mu);
    assert.match(
      staleState,
      /^deployment\.lock_owner_identity=[0-9]+:[0-9]+:[0-9]+:[0-9a-fA-F]+:1$/mu,
    );
    assert.match(
      staleState,
      /^deployment\.journal_identity=[0-9]+:[0-9]+:[0-9]+:[0-9a-fA-F]+:1$/mu,
    );
    assert.match(staleState, /^private_runtime\.identity=[0-9]+:[0-9]+$/mu);
    assert.match(
      staleState,
      new RegExp(
        `^private_runtime\\.path=${escapeRegExp(shellPath(scenario.privateRuntime))}$`,
        'mu',
      ),
    );

    const restarted = executeScenario(scenario, 'crash-reconcile', {
      environment: { DIVA_DEPLOY_TEST_STOP_AFTER_RECONCILE: '1' },
      timeout: focusedTimeout,
    });
    assert.equal(restarted.error, undefined, 'bounded stale-run restart failed to execute');
    assert.equal(restarted.status, 0, JSON.stringify({
      signal: restarted.signal,
      stdout: restarted.stdout,
      stderr: restarted.stderr,
      staleState,
    }, null, 2));
    assert.match(restarted.stdout, /^startup reconciliation completed$/mu);

    const [
      privateBackendAfter,
      privateRuntimeAfter,
      activeJournalAfter,
      lockDirectoryAfter,
      preservedStateSentinel,
      preservedRuntimeSibling,
      preservedEvidence,
    ] = await Promise.all([
      readFile(privateBackendPath, 'utf8').catch(() => null),
      readdir(scenario.privateRuntime).catch(() => null),
      readFile(activeJournalPath, 'utf8').catch(() => null),
      readdir(lockDirectory).catch(() => null),
      readFile(stateSentinel, 'utf8'),
      readFile(runtimeSiblingSentinel, 'utf8'),
      readDeploymentState(scenario.deploymentState),
    ]);
    assert.equal(privateBackendAfter, null, 'stale exact secret survived reconciliation');
    assert.equal(privateRuntimeAfter, null, 'stale exact private runtime survived reconciliation');
    assert.equal(activeJournalAfter, null, 'stale exact active journal survived reconciliation');
    assert.equal(lockDirectoryAfter, null, 'stale exact deploy lock survived reconciliation');
    assert.equal(preservedStateSentinel, 'preserve-state\n');
    assert.equal(preservedRuntimeSibling, 'preserve-runtime-sibling\n');
    assert.match(
      preservedEvidence,
      new RegExp(`^deployment\\.id=${staleDeploymentId}$`, 'mu'),
      'stale deployment evidence directory was swept during reconciliation',
    );
  } finally {
    await rm(scenario.root, { recursive: true, force: true });
  }
}

async function testUnverifiableDeploymentLockFailsClosed() {
  const lockFailure = await runScenario('lock-held', '', '', '', true);
  assert.equal(lockFailure.result.status, 75, JSON.stringify({
    error: lockFailure.result.error?.message,
    signal: lockFailure.result.signal,
    stdout: lockFailure.result.stdout,
    stderr: lockFailure.result.stderr,
    state: lockFailure.state,
    dockerLog: lockFailure.dockerLog,
  }, null, 2));
  assert.match(
    lockFailure.result.stderr,
    /Stale rolling deployment evidence could not be reconciled exactly; journal and lock were preserved/u,
  );
  assert.equal(lockFailure.state, '');
  assert.equal(lockFailure.lockOwner, 'pid=existing started=2026-08-10T00:00:00Z');
  assert.equal(lockFailure.dockerLog, '');
}

async function testStatefulHardeningLockStopsRollingDeployment() {
  const scenario = await createScenario('stateful-lock-held');
  try {
    const statefulLock = join(scenario.deploymentState, 'stateful-hardening.lock');
    await mkdir(statefulLock);
    await writeFile(join(statefulLock, 'owner'), 'pid=stateful\n', 'utf8');
    const result = executeScenario(scenario, 'stateful-lock-held');
    const dockerLog = await readFile(join(scenario.fakeState, 'docker.log'), 'utf8')
      .catch(() => '');
    assert.equal(result.error, undefined);
    assert.equal(result.status, 75, JSON.stringify({
      stdout: result.stdout,
      stderr: result.stderr,
      dockerLog,
    }, null, 2));
    assert.match(
      result.stderr,
      /ERROR: Stateful service hardening holds \S*\/stateful-hardening\.lock$/mu,
    );
    // The stateful lock is checked after the rolling deploy lock is taken and
    // before any Docker mutation or rolling journal exists.
    assert.doesNotMatch(
      dockerLog,
      /^(?:compose|create|run|start|stop|rm|rename|image tag|exec|haproxy-admin) /mu,
    );
    assert.equal(
      await readFile(join(statefulLock, 'owner'), 'utf8'),
      'pid=stateful\n',
      'the rolling deployment must not touch the stateful hardening lock',
    );
    assert.equal(existsSync(join(scenario.deploymentState, 'deploy.lock')), false);
    assert.equal(existsSync(join(scenario.deploymentState, 'rolling-deployment-active')), false);
  } finally {
    await rm(scenario.root, { recursive: true, force: true });
  }
}

async function testStateRootAndPrivilegeModeContract() {
  const testModeStart = deploymentSource.indexOf('if [ "$TEST_MODE" = "1" ]; then');
  const productionModeStart = deploymentSource.indexOf('\nelse\n', testModeStart);
  const backendSourceStart = deploymentSource.indexOf(
    'if [ "$TEST_MODE" = "1" ]; then',
    productionModeStart,
  );
  assert.ok(
    testModeStart >= 0 && productionModeStart > testModeStart
      && backendSourceStart > productionModeStart,
    'rolling privilege mode branches must remain explicit and ordered',
  );
  const privilegeModeContract = deploymentSource.slice(testModeStart, backendSourceStart);
  assert.match(
    privilegeModeContract,
    /deterministic deployment test mode refuses uid 0/u,
  );
  assert.match(
    privilegeModeContract,
    /\[ "\$\{DIVA_DEPLOY_STATE_DIR\+x\}" = x \][\s\S]*\[ "\$\{DIVA_STATEFUL_STATE_DIR\+x\}" = x \]/u,
  );
  assert.match(
    privilegeModeContract,
    /production deployment state-root overrides are forbidden/u,
  );
  assert.match(
    privilegeModeContract,
    /\[ -z "\$\{DIVA_DEPLOY_TEST_PLATFORM_PROBE\+x\}" \][\s\S]*production platform test probe is forbidden/u,
  );
  assert.match(
    privilegeModeContract,
    /\[ "\$\(\/usr\/bin\/id -u\)" -eq 0 \][\s\S]*production rolling deployment requires uid 0/u,
  );
  assert.match(
    deploymentSource,
    /if \[ "\$TEST_MODE" = "1" \]; then[\s\S]*STATE_ROOT=\$\{DIVA_DEPLOY_STATE_DIR:-\$\{DIVA_STATEFUL_STATE_DIR:-"\$ROOT_DIR\/\.deploy-state"\}\}[\s\S]*else\s+#[\s\S]*STATE_ROOT=\/var\/lib\/diva-player-deploy\s+fi/u,
  );
  assert.match(
    deploymentSource,
    /prepare_deployment_state_root\(\)[\s\S]*\[ "\$STATE_ROOT" = \/var\/lib\/diva-player-deploy \][\s\S]*validate_trusted_system_directory \/var\/lib[\s\S]*0:0[\s\S]*\[ "\$mode" = 700 \]/u,
  );

  const productionEnvironment = { ...process.env };
  for (const key of Object.keys(productionEnvironment)) {
    if (key.startsWith('DIVA_')) delete productionEnvironment[key];
  }
  productionEnvironment.DIVA_DEPLOY_TEST_MODE = '0';
  for (const stateVariable of ['DIVA_DEPLOY_STATE_DIR', 'DIVA_STATEFUL_STATE_DIR']) {
    const overrideRejected = spawnSync('sh', [shellPath(deploymentScript)], {
      cwd: projectDirectory,
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...productionEnvironment, [stateVariable]: '' },
    });
    assert.equal(overrideRejected.error, undefined);
    assert.equal(overrideRejected.status, 1);
    assert.match(
      overrideRejected.stderr,
      /ERROR: production deployment state-root overrides are forbidden/u,
    );
  }

  const uidProbe = spawnSync('sh', ['-c', '/usr/bin/id -u'], {
    cwd: projectDirectory,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(uidProbe.error, undefined);
  assert.equal(uidProbe.status, 0, uidProbe.stderr);
  if (uidProbe.stdout.trim() !== '0') {
    const nonRootProduction = spawnSync('sh', [shellPath(deploymentScript)], {
      cwd: projectDirectory,
      encoding: 'utf8',
      timeout: 10_000,
      env: productionEnvironment,
    });
    assert.equal(nonRootProduction.error, undefined);
    assert.equal(nonRootProduction.status, 1);
    assert.match(
      nonRootProduction.stderr,
      /ERROR: production rolling deployment requires uid 0/u,
    );
  }

  const scenario = await createScenario('state-root-mode');
  try {
    const mismatch = executeScenario(scenario, 'state-root-mode', {
      environment: {
        DIVA_STATEFUL_STATE_DIR: `${shellPath(scenario.deploymentState)}-different`,
      },
      timeout: 30_000,
    });
    assert.equal(mismatch.error, undefined);
    assert.equal(mismatch.status, 1);
    assert.match(
      mismatch.stderr,
      /ERROR: deploy and stateful state-root overrides must be identical/u,
    );
    assert.equal(
      await readFile(join(scenario.fakeState, 'docker.log'), 'utf8').catch(() => ''),
      '',
    );

    const lockDirectory = join(scenario.deploymentState, 'deploy.lock');
    await mkdir(lockDirectory);
    await writeFile(
      join(lockDirectory, 'owner'),
      'pid=unverifiable started=2026-08-10T00:00:00Z\n',
      'utf8',
    );
    const accepted = executeScenario(scenario, 'state-root-mode', {
      environment: { DIVA_STATEFUL_STATE_DIR: shellPath(scenario.deploymentState) },
      timeout: 30_000,
    });
    assert.equal(accepted.error, undefined);
    assert.equal(accepted.status, 75);
    assert.match(accepted.stderr, /rolling deployment/u);
    assert.doesNotMatch(
      accepted.stderr,
      /state-root overrides are forbidden|state-root overrides must be identical/u,
    );
  } finally {
    await rm(scenario.root, { recursive: true, force: true });
  }
}

if (process.env.DIVA_ROLLING_TEST_ONLY === 'crash-reconcile') {
  await testSigkillStartupReconciliation();
  console.log('PASS SIGKILL stale secret/journal/lock exact startup reconciliation');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'gateway-config-validation') {
  await testGatewayConfigValidationSettlementContract();
  console.log('PASS exact gateway configuration validation settlement contract');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'web-old-rm-timeout') {
  await testWebOldRemovalTimeout();
  console.log('PASS deferred old Web cleanup timeout contract');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'state-root') {
  await testStateRootAndPrivilegeModeContract();
  console.log('PASS rolling production/test state-root and uid mode contract');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'bootstrap-gateway-failure') {
  await testBootstrapGatewayPublishedFailure();
  console.log('PASS bootstrap gateway exact-ID recovery scenario');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'unowned-api-replacement') {
  await testUnownedApiReplacementIsPreserved();
  console.log('PASS unowned API replacement preservation scenario');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'legacy-replacement') {
  await testPreflightLegacyReplacementIsPreserved();
  console.log('PASS immutable preflight legacy identity scenario');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'unowned-gateway-replacement') {
  await testUnownedGatewayReplacementIsPreserved();
  console.log('PASS unowned gateway replacement preservation scenario');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'unowned-web-replacement') {
  await testUnownedWebReplacementIsPreserved();
  console.log('PASS unowned Web replacement preservation scenario');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'gateway-route-swap') {
  await testGatewayAndRouteIdentitySwapsFailClosed();
  console.log('PASS gateway and route exact-identity swap scenarios');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'stateful-migrate-retag') {
  await testStatefulMigrateContractRetagFailsClosed();
  console.log('PASS migration-helper stable-ref retag fail-closed scenario');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'stateful-qdrant-provenance') {
  await testStatefulQdrantProvenanceDriftFailsClosed();
  console.log('PASS Qdrant Dockerfile provenance label fail-closed scenario');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'stateful-qdrant-source') {
  await testStatefulQdrantSourceCommitFailsClosed();
  console.log('PASS Qdrant source commit ancestry fail-closed scenario');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'candidate-platform') {
  await testNormalCandidatePlatformFailsClosed();
  console.log('PASS normal rolling candidate exact linux/arm64 gate');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'private-runtime') {
  await testPrivateRuntimeSignalCleanup();
  console.log('PASS private tmpfs runtime signal cleanup and exact journal/lock release');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'platform') {
  await testDockerPlatformPreflightFailureCleanup();
  await testBuildxPreflightFailureCleanup();
  console.log('PASS rolling Docker platform and buildx preflight');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'image-contract') {
  testTrivyAndExactImageContract();
  console.log('PASS rolling Trivy and exact image contract');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'candidate-trivy') {
  await testCandidateScanBatchTimestampContract();
  await testCandidateTrivyScanFailsClosed();
  await testCandidateReceiptReverificationFailsBeforePromotion();
  console.log('PASS rolling candidate Trivy scan and exact receipt gates');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'candidate-trivy-batch') {
  await testCandidateScanBatchTimestampContract();
  console.log('PASS rolling candidate Trivy common batch timestamp contract');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'prestate-pin') {
  await testPrestatePinKeepsOldApiImageForRestore();
  await testPrestatePinIsReleasedAfterSuccess();
  console.log('PASS rolling prestate image pins');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'candidate-trivy-scan') {
  await testCandidateTrivyScanFailsClosed();
  console.log('PASS rolling candidate Trivy scan gate');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'candidate-trivy-reverify') {
  await testCandidateReceiptReverificationFailsBeforePromotion();
  console.log('PASS rolling candidate Trivy receipt promotion revalidation');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'published-platform') {
  await testPublishedContainerPlatformFailsClosed();
  console.log('PASS published container exact linux/arm64 gate');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'secret-cleanup') {
  await testPrivateBackendEnvironmentIdentitySwapFailsClosed();
  console.log('PASS private backend environment exact-inode cleanup interlock');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'lock-cleanup') {
  await testDeployLockCleanupFailureIsNotIgnored();
  console.log('PASS deploy lock cleanup failure interlock');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'migration') {
  const migrationFailure = await runScenario('migration', 'migration');
  assertMigrationFailureStopsWithUnresolvedDaemonMutation(migrationFailure);
  console.log('PASS migration unresolved daemon mutation fail-stop');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'lock-held') {
  await testUnverifiableDeploymentLockFailsClosed();
  console.log('PASS unverifiable rolling deployment lock evidence fail-stop');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'stateful-lock-held') {
  await testStatefulHardeningLockStopsRollingDeployment();
  console.log('PASS stateful hardening lock stops rolling deployment before mutation');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'gateway-inventory') {
  await testGatewayInventoryQueryFailureFailsClosed();
  console.log('PASS gateway inventory unresolved Docker query fail-stop');
  process.exit(0);
}
if (process.env.DIVA_ROLLING_TEST_ONLY === 'web-inventory') {
  await testWebInventoryQueryFailureFailsClosed();
  console.log('PASS Web inventory unresolved Docker query fail-stop');
  process.exit(0);
}

await testStateRootAndPrivilegeModeContract();
await testGatewayConfigValidationSettlementContract();
const successful = await runScenario('success');
assert.equal(successful.result.status, 0, JSON.stringify({
  error: successful.result.error?.message,
  signal: successful.result.signal,
  stdout: successful.result.stdout,
  stderr: successful.result.stderr,
  dockerLog: successful.dockerLog,
  state: successful.state,
}, null, 2));
assert.ok(successful.state.includes(`api_a.old_image=${oldApiAImageId}`));
assert.ok(successful.state.includes(`api_b.old_image=${oldApiBImageId}`));
assert.ok(successful.state.includes(`gateway.old_image=${oldGatewayImageId}`));
assert.match(successful.state, /migration\.rollback=not-attempted-forward-only/);
assert.match(successful.state, /gateway\.candidate=healthy/);
assert.match(successful.state, /api_a\.candidate=healthy/);
assert.match(successful.state, /api_b\.candidate=healthy/);
assert.match(successful.state, /gateway\.update=completed/);
assert.match(successful.state, /deployment\.status=completed/);
assert.match(successful.state, /deployment\.lock=acquired/);
assert.match(successful.state, /candidate_images\.platform=all-exact-linux-arm64/u);
assert.match(successful.state, /image_scan\.status=all-exact-receipts-verified/u);
assert.match(successful.state, /image_scan\.status=all-exact-receipts-reverified-before-promotion/u);
assert.match(successful.state, /published_containers\.platform=all-exact-linux-arm64/u);
assert.match(successful.state, /backend_env\.private_cleanup=durable-exact-inode-unlink/u);
assert.match(successful.state, /deployment\.lock_cleanup=durable-exact-inode-release/u);
assert.equal(successful.privateBackendEnvironment, '');
assert.equal(successful.lockOwner, '');
for (const service of ['api', 'gateway', 'web']) {
  assert.match(successful.trivyLog, new RegExp(`^scan ${service} `, 'mu'));
  assert.match(successful.trivyLog, new RegExp(`^verify ${service} `, 'mu'));
}
assert.ok(successful.state.includes(`stateful_runtime_contract.postgres_image_id=${postgresImageId}`));
assert.ok(successful.state.includes(
  `stateful_runtime_contract.postgres_migrate_image_id=${postgresMigrateImageId}`,
));
assert.match(successful.state, /web\.old_container_id=a{64}/);
assert.match(successful.state, /web\.previous_container_id=a{64}/);
assert.match(successful.state, /web\.new_container_id=b{64}/);
assert.ok(successful.state.includes(`web.candidate_image=${newWebImageId}`));
assert.match(successful.state, /web\.candidate_config_hash=web-config/);
assert.ok(successful.state.includes(`api_a.candidate_image=${newApiImageId}`));
assert.ok(successful.state.includes(`api_b.candidate_image=${newApiImageId}`));
assert.match(successful.state, /api_a\.candidate_config_hash=api-a-config/);
assert.match(successful.state, /api_b\.candidate_config_hash=api-b-config/);
assert.ok(successful.state.includes(`gateway.candidate_image=${newGatewayImageId}`));
assert.match(successful.state, /web\.previous_cleanup=completed/);
assert.match(successful.state, /api_a\.previous_container_id=d{64}/);
assert.match(successful.state, /api_b\.previous_container_id=e{64}/);
assert.match(successful.state, /gateway\.previous_container_id=f{64}/);
assert.match(successful.state, /api_a\.previous_cleanup=completed/);
assert.match(successful.state, /api_b\.previous_cleanup=completed/);
assert.match(successful.state, /gateway\.previous_cleanup=completed/);
assert.equal(successful.webId, 'b'.repeat(64));
assert.equal(successful.apiAId, '4'.repeat(64));
assert.equal(successful.apiBId, '5'.repeat(64));
assert.equal(successful.gatewayId, '6'.repeat(64));
assert.equal(successful.containerEntries.some(entry => entry.includes('_previous_')), false);
assert.equal(successful.webImage, newWebImageId);
assert.match(successful.dockerLog, /run -d --no-deps --name diva_api_gateway_candidate_/);
assert.match(successful.dockerLog, /compose --env-file [^|]+ --project-name backend -f /);
assert.match(successful.dockerLog, /create --name vocadb_api_a /u);
assert.match(successful.dockerLog, /create --name vocadb_api_b /u);
assert.match(successful.dockerLog, /create --name vocadb_api_gateway /u);
assert.match(successful.dockerLog, /create --name vocadb_web /u);
assert.match(
  successful.dockerLog,
  /image inspect --format \{\{\.Id\}\} diva-player-postgres:16\.16-pgvector-0\.8\.6-hardened-r1/u,
);
assert.match(
  successful.dockerLog,
  /image inspect --format \{\{\.Id\}\} diva-player-postgres-migrate:16\.16-hardened-r1/u,
);
assert.match(
  successful.dockerLog,
  /image inspect --format \{\{index \.Config\.Labels "com\.diva\.qdrant\.dockerfile-sha256"\}\} sha256:[0-9a-f]{64}/u,
);
assert.doesNotMatch(
  successful.dockerLog,
  /compose [^\n]*--project-name backend[^\n]* up [^\n]*(?:api_a|api_b|api_gateway|web)/u,
  'same-project Compose must never discover and delete renamed exact rollback containers',
);
assertSuccessfulStatelessUpdateTrace(successful);

if (process.env.DIVA_ROLLING_TEST_ONLY === 'success') {
  console.log('PASS transactional rolling deployment success scenario');
  process.exit(0);
}
await testWebOldRemovalTimeout();

const candidateTagPresenceError = await runScenario(
  'candidate-tag-presence-error',
  'candidate_tag_presence_error',
);
assert.notEqual(candidateTagPresenceError.result.status, 0);
assert.match(candidateTagPresenceError.state, /daemon_mutation\.terminal_release=forbidden-docker-image-query-exit-2/);
assert.match(candidateTagPresenceError.state, /active-journal-and-deploy-lock-retained/);
assert.doesNotMatch(candidateTagPresenceError.dockerLog, /image tag new-(?:api|gateway|web) /u);
assert.notEqual(candidateTagPresenceError.activeJournal, '');
assert.match(candidateTagPresenceError.lockOwner, /^pid=/u);

const statefulContractRetag = await runScenario(
  'stateful-contract-retag',
  'stateful_contract_retag',
);
assert.notEqual(statefulContractRetag.result.status, 0);
assert.match(statefulContractRetag.state, /failure=Stateful Docker image references drifted from the completed runtime contract/);
assert.doesNotMatch(statefulContractRetag.dockerLog, /compose [^\n]*--project-name backend .* build/u);
assert.equal(statefulContractRetag.activeJournal, '');
assert.equal(statefulContractRetag.lockOwner, '');

await testStatefulQdrantProvenanceDriftFailsClosed();

await testStatefulMigrateContractRetagFailsClosed();

const statefulContractQueryError = await runScenario(
  'stateful-contract-query-error',
  'stateful_contract_image_error',
);
assert.notEqual(statefulContractQueryError.result.status, 0);
assert.match(statefulContractQueryError.state, /daemon_mutation\.terminal_release=forbidden-docker-image-query-exit-2/);
assert.match(statefulContractQueryError.state, /active-journal-and-deploy-lock-retained/);
assert.doesNotMatch(statefulContractQueryError.dockerLog, /compose [^\n]*--project-name backend .* build/u);
assert.notEqual(statefulContractQueryError.activeJournal, '');
assert.match(statefulContractQueryError.lockOwner, /^pid=/u);

const statefulContractInvalidImage = await runScenario(
  'stateful-contract-invalid-image-output',
  'stateful_contract_invalid_image_output',
);
assert.notEqual(statefulContractInvalidImage.result.status, 0);
assert.match(statefulContractInvalidImage.state, /daemon_mutation\.terminal_release=forbidden-docker-image-id-invalid-diva-player-qdrant/);
assert.match(statefulContractInvalidImage.state, /active-journal-and-deploy-lock-retained/);
assert.doesNotMatch(statefulContractInvalidImage.dockerLog, /compose [^\n]*--project-name backend .* build/u);

const statefulProjectionDrift = await runScenario(
  'stateful-projection-drift',
  'stateful_projection_drift',
);
assert.notEqual(statefulProjectionDrift.result.status, 0);
assert.match(statefulProjectionDrift.state, /failure=Stateful Compose projection does not match the completed runtime contract/);
assert.doesNotMatch(statefulProjectionDrift.dockerLog, /compose [^\n]*--project-name backend .* build/u);

const statefulAncestorContract = await runScenario(
  'stateful-contract-ancestor',
  'candidate_tag_presence_error',
);
assert.notEqual(statefulAncestorContract.result.status, 0);
assert.match(statefulAncestorContract.state, /stateful_runtime_contract\.sha256=[0-9a-f]{64}/u);
assert.match(statefulAncestorContract.state, /daemon_mutation\.terminal_release=forbidden-docker-image-query-exit-2/u);

await testStatefulQdrantSourceCommitFailsClosed();

const configOnly = await runScenario('config-only');
assert.equal(configOnly.result.status, 0, configOnly.result.stderr);
assert.ok(configOnly.state.includes(`gateway.old_image=${oldGatewayImageId}`));
assert.ok(configOnly.state.includes(`gateway.new_image=${oldGatewayImageId}`));
assert.match(configOnly.state, /gateway\.old_config_hash=old-config/);
assert.match(configOnly.state, /gateway\.candidate_config_hash=new-config/);
assert.match(configOnly.state, /gateway\.update=completed/);
assert.match(configOnly.dockerLog, /create --name vocadb_api_gateway /u);

const unchanged = await runScenario('unchanged');
assert.equal(unchanged.result.status, 0, unchanged.result.stderr);
assert.match(
  unchanged.state,
  /gateway\.unchanged_container_id=ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff/u,
);
assert.match(unchanged.state, /gateway\.update=unchanged/);
assert.doesNotMatch(unchanged.dockerLog, /create --name vocadb_api_gateway /u);
assert.match(
  unchanged.dockerLog,
  /update --restart unless-stopped ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff/u,
);

const migrationFailure = await runScenario('migration', 'migration');
assertMigrationFailureStopsWithUnresolvedDaemonMutation(migrationFailure);

const credentialFailure = await runScenario('api-credential', 'api_candidate_health');
assert.notEqual(credentialFailure.result.status, 0);
assert.match(credentialFailure.state, /Candidate api_a API could not become ready/);
assert.doesNotMatch(credentialFailure.dockerLog, /force-recreate api_a/);
assert.doesNotMatch(credentialFailure.dockerLog, /force-recreate api_b/);
assert.doesNotMatch(credentialFailure.dockerLog, /force-recreate api_gateway/);
assertExactOldRollingIdentities(credentialFailure);

const runtimeContractDrift = await runScenario('runtime-contract-drift', 'runtime_contract_drift');
assert.notEqual(runtimeContractDrift.result.status, 0);
assert.match(
  runtimeContractDrift.state,
  /failure=Docker could not create the exact managed replacement for api_a/u,
);
assert.match(runtimeContractDrift.state, /api_a\.rollback=completed/u);
assertExactOldRollingIdentities(runtimeContractDrift);

await testUnverifiableDeploymentLockFailsClosed();
await testStatefulHardeningLockStopsRollingDeployment();
await testSigkillStartupReconciliation();

await testWebInventoryQueryFailureFailsClosed();
await testGatewayInventoryQueryFailureFailsClosed();

const drainFailure = await runScenario('drain', 'drain');
assert.notEqual(drainFailure.result.status, 0);
assert.match(drainFailure.state, /failure=Could not establish the public-writer barrier before migration/);
assert.match(drainFailure.state, /migration\.publication_gate=released-after-container-quiescence-and-acl-reconcile/);
assert.doesNotMatch(drainFailure.dockerLog, /force-recreate api_a/);
assert.doesNotMatch(drainFailure.dockerLog, /force-recreate api_b/);
assert.equal(drainFailure.apiARoute, 'UP');
assertExactOldRollingIdentities(drainFailure);

const disableInterruption = await runScenario(
  'disable-interruption',
  '',
  'slot-disabled:api_a',
  'signal',
);
assert.notEqual(disableInterruption.result.status, 0);
assert.match(disableInterruption.state, /deployment\.signal=TERM/);
assert.match(disableInterruption.state, /recovery\.status=completed/);
assert.equal(disableInterruption.apiARoute, 'UP');
assert.doesNotMatch(disableInterruption.dockerLog, /force-recreate api_a/);
assert.doesNotMatch(disableInterruption.dockerLog, /force-recreate api_b/);
assertExactOldRollingIdentities(disableInterruption);

const replaceInterruption = await runScenario(
  'replace-interruption',
  '',
  'slot-replaced:api_a',
  'fail',
);
assert.notEqual(replaceInterruption.result.status, 0);
assert.match(replaceInterruption.state, /hook\.failure=slot-replaced:api_a/);
assert.match(replaceInterruption.state, /api_a\.rollback=completed/);
assert.match(replaceInterruption.state, /recovery\.status=completed/);
assert.match(replaceInterruption.dockerLog, /rm -f 4{64}/);
assert.match(replaceInterruption.dockerLog, /rename d{64} vocadb_api_a/);
assert.match(replaceInterruption.dockerLog, /start d{64}/);
assert.doesNotMatch(replaceInterruption.dockerLog, /force-recreate api_b/);
assertExactOldRollingIdentities(replaceInterruption);

const slotFailure = await runScenario('slot', 'api_b_health');
assert.notEqual(slotFailure.result.status, 0);
assert.match(slotFailure.state, /api_b\.rollback=completed/);
assert.match(slotFailure.state, /api_a\.rollback=completed/);
assert.doesNotMatch(slotFailure.state, /gateway\.update=started/);
assert.match(slotFailure.dockerLog, /rename e{64} vocadb_api_b/);
assert.match(slotFailure.dockerLog, /rename d{64} vocadb_api_a/);
assertExactOldRollingIdentities(slotFailure);

const candidateFailure = await runScenario('candidate', 'candidate_health');
assert.notEqual(candidateFailure.result.status, 0);
assert.match(candidateFailure.state, /failure=Candidate gateway could not reach both API slots/);
assert.match(candidateFailure.state, /api_b\.rollback=completed/);
assert.match(candidateFailure.state, /api_a\.rollback=completed/);
assert.doesNotMatch(candidateFailure.dockerLog, /force-recreate api_gateway\|api=diva-player-api:candidate-[^|]+\|gateway=diva-player-api-gateway:candidate-/);
assertExactOldRollingIdentities(candidateFailure);

const gatewayFailure = await runScenario('gateway', 'gateway_health');
assert.notEqual(gatewayFailure.result.status, 0);
assert.match(gatewayFailure.state, /gateway\.rollback=completed/);
assert.match(gatewayFailure.state, /api_b\.rollback=completed/);
assert.match(gatewayFailure.state, /api_a\.rollback=completed/);
assert.match(gatewayFailure.dockerLog, /rm -f 6{64}/);
assert.match(gatewayFailure.dockerLog, /rename f{64} vocadb_api_gateway/);
assert.match(gatewayFailure.dockerLog, /start f{64}/);
assertExactOldRollingIdentities(gatewayFailure);

const bootstrapWebFailure = await runScenario(
  'bootstrap-web-failure',
  '',
  'web-replaced',
  'fail',
);
assert.notEqual(bootstrapWebFailure.result.status, 0);
assert.match(bootstrapWebFailure.state, /web\.rollback=completed/);
assert.match(bootstrapWebFailure.state, /bootstrap\.recovery=completed/);
assert.match(bootstrapWebFailure.dockerLog, /start 1{64}/);
assert.match(bootstrapWebFailure.dockerLog, /rename a{64} diva_web_previous_/);
assert.match(bootstrapWebFailure.dockerLog, /rm -f b{64}/);
assert.match(bootstrapWebFailure.dockerLog, /rename a{64} vocadb_web/);
assert.doesNotMatch(bootstrapWebFailure.dockerLog, /web=diva-player-web:rollback/);
assert.equal(bootstrapWebFailure.webId, 'a'.repeat(64));
assert.equal(bootstrapWebFailure.webImage, oldWebImageId);
assert.equal(bootstrapWebFailure.webRunning, 'true');

await testBootstrapGatewayPublishedFailure();
await testUnownedApiReplacementIsPreserved();
await testPreflightLegacyReplacementIsPreserved();
await testUnownedGatewayReplacementIsPreserved();
await testUnownedWebReplacementIsPreserved();
await testGatewayAndRouteIdentitySwapsFailClosed();
await testNormalCandidatePlatformFailsClosed();
await testPrivateRuntimeSignalCleanup();
await testDockerPlatformPreflightFailureCleanup();
await testBuildxPreflightFailureCleanup();
testTrivyAndExactImageContract();
await testCandidateScanBatchTimestampContract();
await testCandidateTrivyScanFailsClosed();
await testPrestatePinKeepsOldApiImageForRestore();
await testPrestatePinIsReleasedAfterSuccess();
await testCandidateReceiptReverificationFailsBeforePromotion();
await testPublishedContainerPlatformFailsClosed();
await testPrivateBackendEnvironmentIdentitySwapFailsClosed();
await testDeployLockCleanupFailureIsNotIgnored();

console.log('PASS transactional rolling deployment execution');
