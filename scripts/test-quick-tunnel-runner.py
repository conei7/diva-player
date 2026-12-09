import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time
import unittest

RUNNER = Path(__file__).with_name('run-cloudflare-quick-tunnel.sh')

# Lines as cloudflared wrote them on 2026-12-09, when Cloudflare deleted the tunnel during a
# network gap and the old runner kept the dead tunnel until someone restarted it by hand.
URL = '2026-12-09T03:01:44Z INF |  https://carb-rugs-colon-mixing.trycloudflare.com  |'
REGISTERED = ('2026-12-09T03:01:48Z INF Registered tunnel connection connIndex=0 '
              'connection=8b6f7609 event=0 ip=198.41.200.33 location=nrt18 protocol=http2')
NOT_FOUND = [
    '2026-12-09T02:43:34Z ERR failed to serve incoming request error="Unauthorized: Tunnel not found"',
    '2026-12-09T02:43:34Z ERR Register tunnel error from server side error="Unauthorized: Tunnel not found" '
    'connIndex=0 event=0 ip=198.41.200.13',
    '2026-12-09T02:43:52Z ERR Connection terminated error="Unauthorized: Tunnel not found" connIndex=0',
]
NETWORK_ERROR = [
    '2026-12-09T02:04:23Z ERR Unable to establish connection with Cloudflare edge error="TLS handshake '
    'with edge error: read tcp 192.168.40.79:43288->198.41.200.73:7844: i/o timeout" connIndex=0',
    '2026-12-09T02:08:26Z ERR Connection terminated error="TLS handshake with edge error: i/o timeout" connIndex=0',
]

FAKE_CLOUDFLARED = '''#!/bin/sh
echo $$ > "$FAKE_CLOUDFLARED_PID"
echo "$*" > "$FAKE_CLOUDFLARED_ARGS"
cat "$FAKE_CLOUDFLARED_LINES"
if [ -n "${FAKE_CLOUDFLARED_EXIT:-}" ]; then
  exit "$FAKE_CLOUDFLARED_EXIT"
fi
exec sleep 1000
'''

# Like the real sync script, wait until cloudflared has written its URL to the log.
FAKE_SYNC = '''#!/bin/sh
until grep -q trycloudflare "$DIVA_CLOUDFLARED_LOG" 2>/dev/null; do sleep 0.05; done
echo synced >> "$FAKE_SYNC_RECORD"
exit "${FAKE_SYNC_EXIT:-0}"
'''


@unittest.skipUnless(os.name == 'posix', 'the runner is a POSIX shell script for the SBC')
class QuickTunnelRunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.temp, True)
        bin_dir = self.temp / 'bin'
        bin_dir.mkdir()
        self.write_executable(bin_dir / 'cloudflared', FAKE_CLOUDFLARED)
        self.runner = self.temp / 'scripts' / RUNNER.name
        self.runner.parent.mkdir()
        shutil.copyfile(RUNNER, self.runner)
        self.write_executable(self.runner.parent / 'sync-quick-tunnel-to-cloudflare.sh', FAKE_SYNC)
        self.log = self.temp / 'cloudflared-8080.log'
        self.pid_file = self.temp / 'cloudflared.pid'
        self.lines = self.temp / 'lines.txt'
        self.sync_record = self.temp / 'sync.txt'
        self.env = {
            'PATH': f'{bin_dir}:/usr/bin:/bin',
            'HOME': str(self.temp),
            'DIVA_CLOUDFLARED_LOG': str(self.log),
            'DIVA_TUNNEL_CHECK_SECONDS': '1',
            'FAKE_CLOUDFLARED_PID': str(self.pid_file),
            'FAKE_CLOUDFLARED_ARGS': str(self.temp / 'cloudflared.args'),
            'FAKE_CLOUDFLARED_LINES': str(self.lines),
            'FAKE_SYNC_RECORD': str(self.sync_record),
        }

    @staticmethod
    def write_executable(path, content):
        path.write_text(content, newline='\n')
        path.chmod(0o755)

    def start(self, lines, **env):
        self.lines.write_text('\n'.join(lines) + '\n')
        process = subprocess.Popen(['/bin/sh', str(self.runner)], env={**self.env, **env},
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(self.stop, process)
        return process

    def stop(self, process):
        if process.poll() is None:
            process.send_signal(signal.SIGTERM)
            try:
                process.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
        process.communicate()
        if self.pid_file.exists() and self.pid_file.read_text().strip():
            try:
                os.kill(int(self.pid_file.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                pass

    def cloudflared_pid(self):
        deadline = time.monotonic() + 5
        while not self.pid_file.exists() or not self.pid_file.read_text().strip():
            if time.monotonic() > deadline:
                self.fail('fake cloudflared did not start')
            time.sleep(0.05)
        return int(self.pid_file.read_text())

    def assert_stopped(self, pid):
        deadline = time.monotonic() + 5
        while True:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            if time.monotonic() > deadline:
                self.fail(f'cloudflared {pid} is still running')
            time.sleep(0.05)

    def test_a_deleted_tunnel_makes_the_runner_exit_so_systemd_starts_a_new_one(self):
        process = self.start([URL, REGISTERED, *NOT_FOUND, *NOT_FOUND])
        pid = self.cloudflared_pid()
        _, stderr = process.communicate(timeout=15)
        self.assertEqual(process.returncode, 75)
        self.assertIn('Cloudflare deleted this Quick Tunnel (2 registrations returned Tunnel not found)', stderr)
        self.assert_stopped(pid)
        self.assertEqual(self.sync_record.read_text(), 'synced\n')
        self.assertEqual((self.temp / 'cloudflared.args').read_text().split(),
                         ['tunnel', '--protocol', 'http2', '--url', 'http://127.0.0.1:8080'])

    def test_network_errors_and_failures_before_a_reconnect_keep_the_tunnel(self):
        process = self.start([URL, REGISTERED, *NETWORK_ERROR, *NOT_FOUND, *NOT_FOUND,
                              REGISTERED, *NOT_FOUND, *NETWORK_ERROR])
        pid = self.cloudflared_pid()
        time.sleep(3.5)
        self.assertIsNone(process.poll(), 'one failure after the last registration must not restart the tunnel')
        process.send_signal(signal.SIGTERM)
        process.communicate(timeout=5)
        self.assertEqual(process.returncode, 143)
        self.assert_stopped(pid)

    def test_the_limit_can_be_raised(self):
        process = self.start([URL, REGISTERED, *NOT_FOUND, *NOT_FOUND], DIVA_TUNNEL_NOT_FOUND_LIMIT='3')
        time.sleep(2.5)
        self.assertIsNone(process.poll())

    def test_a_deleted_tunnel_also_ends_the_url_sync_retries(self):
        process = self.start([URL, *NOT_FOUND, *NOT_FOUND], FAKE_SYNC_EXIT='1')
        pid = self.cloudflared_pid()
        _, stderr = process.communicate(timeout=10)
        self.assertEqual(process.returncode, 75)
        self.assertNotIn('retrying in 30 seconds', stderr)
        self.assert_stopped(pid)

    def test_cloudflared_exit_status_is_passed_to_systemd(self):
        process = self.start([URL], FAKE_CLOUDFLARED_EXIT='7')
        process.communicate(timeout=10)
        self.assertEqual(process.returncode, 7)

    def test_the_previous_log_is_kept_when_a_new_tunnel_starts(self):
        self.log.write_text('previous run\n')
        process = self.start([URL, REGISTERED])
        self.cloudflared_pid()
        deadline = time.monotonic() + 5
        while REGISTERED not in self.log.read_text():
            if time.monotonic() > deadline:
                self.fail('the new log was not written')
            time.sleep(0.05)
        self.assertEqual((self.temp / 'cloudflared-8080.log.previous').read_text(), 'previous run\n')
        self.assertNotIn('previous run', self.log.read_text())
        process.send_signal(signal.SIGTERM)
        process.communicate(timeout=5)

    def test_invalid_limits_stop_before_cloudflared_starts(self):
        for name, value in (('DIVA_TUNNEL_NOT_FOUND_LIMIT', '0'), ('DIVA_TUNNEL_CHECK_SECONDS', 'soon')):
            with self.subTest(name=name):
                process = self.start([URL], **{name: value})
                process.communicate(timeout=5)
                self.assertEqual(process.returncode, 64)
                self.assertFalse(self.pid_file.exists())


if __name__ == '__main__':
    unittest.main()
