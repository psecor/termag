#!/usr/bin/env bash
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
python3 - "$repo" <<'PY'
from pathlib import Path
import os
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory

repo = Path(sys.argv[1])
source = repo / 'deploy/demo-voice'
with TemporaryDirectory() as directory:
    root = Path(directory)
    for name in ('bin', 'base', 'data'):
        (root / name).mkdir()
    log = root / 'calls'
    ready = root / 'ready'
    volume = root / 'data-volume'
    volume.write_text('VOLUME_ID=vol-1234\n')
    device = root / 'nvme-Amazon_Elastic_Block_Store_vol1234'
    device.touch()
    env = {**os.environ, 'PATH': f'{root}/bin:{os.environ["PATH"]}', 'FIXTURE_LOG': str(log), 'FIXTURE_SOURCE': str(device)}
    commands = {
        'findmnt': '''case ${*: -1} in
            /) echo '8:1';;
            /srv/termag) [[ -n ${FIXTURE_DISK:-} ]] && echo "$FIXTURE_DISK / $FIXTURE_SOURCE";;
            /home) echo "${FIXTURE_HOME:-8:3 /home}";;
            *) exit 1;;
        esac''',
        'systemctl': 'echo "$*" >> "$FIXTURE_LOG"',
        'install': 'mkdir -p "${*: -1}"',
        'chown': 'exit 0',
        'chgrp': 'exit 0',
    }
    for name, command in commands.items():
        path = root / 'bin' / name
        path.write_text('#!/usr/bin/env bash\n' + command + '\n')
        path.chmod(0o755)
    gate = root / 'base/check-storage'
    gate.write_text((source / 'check-storage').read_text().replace('/run/termag/host-storage-ready', str(ready))
                    .replace('/etc/termag/data-volume', str(volume)).replace('/dev/disk/by-id/', f'{root}/')
                    .replace('-b $expected', '-f $expected'))
    gate.chmod(0o755)
    script = (source / 'prepare').read_text()
    for original, replacement in {'/usr/local/lib/termag/demo-voice': 'base', '/run/termag-demo-voice': 'run', '/srv/termag': 'data'}.items():
        script = script.replace(original, str(root / replacement))

    def prepare(**changes):
        return subprocess.run(['bash', '-c', script], env={**env, **changes}, capture_output=True)

    assert prepare(FIXTURE_DISK='8:3').returncode and not log.exists()
    ready.touch()
    assert prepare().returncode and not log.exists()
    assert prepare(FIXTURE_DISK='8:1').returncode and not log.exists()
    assert prepare(FIXTURE_DISK='8:3', FIXTURE_SOURCE='/wrong/device').returncode and not log.exists()
    assert prepare(FIXTURE_DISK='8:3', FIXTURE_HOME='8:4 /home').returncode and not log.exists()
    assert not (root / 'data/demo-voice').exists()
    assert prepare(FIXTURE_DISK='8:3').returncode == 0
    assert log.read_text().splitlines() == ['start --no-block termag-demo-voice.service']
    token = root / 'run/token'
    credential = token.read_text()
    assert len(credential.strip()) == 64 and stat.S_IMODE(token.stat().st_mode) == 0o640
    assert stat.S_IMODE((root / 'data/demo-voice').stat().st_mode) == 0o700
    assert prepare(FIXTURE_DISK='8:3').returncode == 0 and token.read_text() == credential
    assert credential not in log.read_text()
    print('PASS startup waits for adopted volume, rejects root fallback, and reuses a protected boot credential')

prepare_unit = (source / 'termag-demo-voice-prepare.service').read_text()
worker_unit = (source / 'termag-demo-voice.service').read_text()
status_unit = (source / 'termag-demo-voice-status.service').read_text()
assert 'PartOf=srv-termag.mount' in prepare_unit
assert 'StopWhenUnneeded=yes' in prepare_unit
assert 'BindsTo=' not in prepare_unit and 'Requires=' not in prepare_unit and 'After=' not in prepare_unit
for unit in (worker_unit, status_unit):
    assert 'BindsTo=srv-termag.mount' in unit
    assert 'After=srv-termag.mount' in unit
assert 'ExecCondition=' in prepare_unit
for unit in (prepare_unit, worker_unit, status_unit):
    assert 'ConditionPathExists=/var/lib/termag-demo-voice/installed' in unit
for unit in (worker_unit, status_unit):
    assert 'ExecCondition=+/usr/local/lib/termag/demo-voice/check-storage' in unit
    assert 'ProtectHome=true' in unit
assert 'check-storage" --mount-only' in (source / 'start').read_text()
assert 'Requisite=termag-demo-voice-prepare.service' in worker_unit
assert 'ReadWritePaths=/run/termag-demo-voice/sockets\n' in status_unit
assert 'Environment=NUMBA_CACHE_DIR=/run/termag-demo-voice/sockets/numba' in worker_unit
assert 'Requires=' not in (source / 'backend.conf').read_text()
setup = (repo / 'packer/scripts/orchestrator-setup.sh').read_text()
assert setup.index('rm -rf /usr/local/lib/termag') < setup.index('deploy/demo-voice/install /opt/termag')
installer = (source / 'install').read_text()
assert 'systemctl enable termag-demo-voice-prepare.timer' in installer
assert '/usr/lib/systemd/system/' in installer
assert 'install-runtime' not in (source / 'prepare').read_text()
for lock in ('requirements-orchestrator.txt', 'requirements-orchestrator-build.txt'):
    rows = (repo / 'voice-runtime' / lock).read_text().splitlines()[1:]
    assert rows and all(' @ https://' in row and ('--hash=sha256:' in row or '#sha256=' in row)
                        and 'x86_64' not in row and 'cp313' not in row for row in rows)
print('PASS preparation has no mount startup dependency and both workers bind to storage')

with TemporaryDirectory() as directory:
    root = Path(directory)
    base = root / 'lib/demo-voice'
    cache = root / 'cache'
    bin_path = root / 'bin'
    system = root / 'system'
    for path in (base.parent, bin_path, system):
        path.mkdir()
    log = root / 'calls'
    test_installer = installer
    for original, replacement in {
        '/usr/local/lib/termag/demo-voice': base,
        '/var/lib/termag-demo-voice': cache,
        '/etc/systemd/system': root / 'etc/units',
        '/usr/lib/systemd/system': system,
    }.items():
        test_installer = test_installer.replace(original, str(replacement))
    # Exercise the real installer through its first dependency fetch, with a
    # small Python/venv stand-in. Success after dependency verification is
    # simulated here. The production hashes are exercised on ARM separately.
    source_tree = root / 'source'
    source_tree.mkdir()
    (source_tree / 'voice-runtime').symlink_to(repo / 'voice-runtime')
    (source_tree / 'deploy/demo-voice').mkdir(parents=True)
    for path in source.iterdir():
        if path.name != 'install-runtime':
            (source_tree / 'deploy/demo-voice' / path.name).symlink_to(path)
    runtime = source_tree / 'deploy/demo-voice/install-runtime'
    original_runtime = (source / 'install-runtime').read_text()
    runtime.write_text(original_runtime.replace('/usr/bin/python3.12', str(bin_path / 'python3.12')))
    commands = {
        'getent': 'exit 0',
        'id': 'exit 0',
        'systemctl': 'echo "$*" >> "$FIXTURE_LOG"; [[ $* != "${FAIL_SYSTEMCTL:-}" ]]',
        'python3.12': """mkdir -p "$3/bin"
cat > "$3/bin/python" <<'FETCH'
#!/usr/bin/env bash
echo 'simulated dependency fetch failure' >&2
exit 1
FETCH
chmod +x "$3/bin/python"
""",
    }
    for name, command in commands.items():
        path = bin_path / name
        path.write_text('#!/usr/bin/env bash\n' + command + '\n')
        path.chmod(0o755)
    env = {**os.environ, 'PATH': f'{bin_path}:{os.environ["PATH"]}', 'FIXTURE_LOG': str(log)}

    def bake(**changes):
        log.write_text('')
        return subprocess.run(['bash', '-c', test_installer, 'install', source_tree],
                              env={**env, **changes}, capture_output=True, text=True)

    cache.mkdir()
    (cache / 'installed').touch()
    failure = bake()
    assert failure.returncode == 0 and 'WARNING: demo voice runtime build failed' in failure.stderr
    assert 'simulated dependency fetch failure' in failure.stderr
    assert not any(cache.iterdir())
    assert log.read_text().splitlines() == ['daemon-reload', 'disable termag-demo-voice-prepare.timer']
    assert (system / 'termag-demo-voice.service').is_file()
    assert bake(FAIL_SYSTEMCTL='daemon-reload').returncode != 0
    assert bake(FAIL_SYSTEMCTL='disable termag-demo-voice-prepare.timer').returncode != 0
    runtime.write_text('#!/usr/bin/env bash\nmkdir -p "$2/venv" "$2/model"\n')
    assert bake().returncode == 0
    assert (cache / 'installed').is_file()
    assert log.read_text().splitlines() == ['daemon-reload', 'enable termag-demo-voice-prepare.timer']
    assert bake(FAIL_SYSTEMCTL='enable termag-demo-voice-prepare.timer').returncode != 0
    print('PASS failed dependency fetch leaves no runnable runtime, successful build enables timer, and systemd failures propagate')
PY
