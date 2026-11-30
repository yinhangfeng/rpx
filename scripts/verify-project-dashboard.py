#!/usr/bin/env python3
"""Exercise only an isolated rpx daemon and fixture services; never the user's 7777 daemon."""
import argparse
import json
import os
import re
import signal
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, urlencode, parse_qs
from html import escape
from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--binary', default='artifacts/rpx-project-dashboard')
args = parser.parse_args()
repo = Path(__file__).resolve().parents[1]
binary = (repo / args.binary).resolve()
artifacts = repo / 'artifacts'
artifacts.mkdir(exist_ok=True)
shared_pid_file = Path('/data00/home/yinhangfeng/.stacks/rpx/daemon.pid')
shared_pid = shared_pid_file.read_bytes() if shared_pid_file.exists() else None


def port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def interrupted(signum, frame):
    raise KeyboardInterrupt()


signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)
with tempfile.TemporaryDirectory(prefix='rpx-project-browser-') as temporary:
    root = Path(temporary).resolve()
    state = root / 'state'
    project = root / 'project + 空间&%'
    state.mkdir()
    project.mkdir()
    manage_port, listen_start = port(), port()
    (state / 'config.json').write_text(json.dumps({'daemon': {'httpsPort': 0, 'httpPort': 0}, 'dashboard': {'management': {'host': '127.0.0.1', 'port': manage_port}}}))
    app = project / 'demo.ts'
    app.write_text("const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('isolated project preview')});console.log('http://127.0.0.1:'+server.port);\n")
    names = ['dev-single','architecture','bytelab','capcore','configuration','dial-test','dial-test-intranet','flowengine','hardware-resource','int-trace','network-model','otn','qos','quality','traffic-core','traffic-resource','vendor-info']
    sites = []
    for name in names:
        relative = '.' if name == 'dev-single' else f'apps/{name}'
        (project / relative).mkdir(parents=True, exist_ok=True)
        command = ['/home/yinhangfeng/.bun/bin/bun', str(app)]
        if name == 'vendor-info':
            command = ['/home/yinhangfeng/.bun/bin/bun', '-e', 'process.exit(5)']
        site = {'ref': name, 'cwd': relative, 'cwdKey': 'dev-single' if name == 'dev-single' else 'app-dev', 'command': command, 'listen': {'protocol': 'https', 'address': '127.0.0.1', 'port': 'auto'}, 'listenPortStart': listen_start, 'idleTimeoutMs': 900000}
        if name == 'architecture':
            site['dependsOn'] = ['ref:dev-single']
        sites.append(site)
    config = project / 'rpx.config.ts'
    config.write_text('export default '+json.dumps({'sites': sites})+';\n')
    log = (artifacts / 'project-dashboard-daemon.log').open('w')
    daemon = subprocess.Popen([str(binary), 'daemon:start', '--foreground', '--rpx-dir', str(state), '--registry-dir', str(state/'registry.d'), '--https-port', '0', '--http-port', '0', '--hostname', '127.0.0.1'], cwd=project, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    frame_server = None
    try:
        publication = state/'dashboard.json'
        deadline = time.monotonic()+20
        while not publication.exists():
            if daemon.poll() is not None:
                raise RuntimeError('Isolated daemon exited; inspect artifacts/project-dashboard-daemon.log')
            if time.monotonic() > deadline:
                raise RuntimeError('Isolated management listener did not become ready')
            time.sleep(0.1)
        report = json.loads(publication.read_text())
        assert report['projectViews']['schemaVersion'] == 2
        # Direct URL is constructed before any dashboard CLI call or registration.
        management = report['management']['urls'][0]
        project_url = management+report['projectViews']['path']+'?'+urlencode({'path':str(config)})
        assert not (state/'project-views').exists()
        class FramePage(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_GET(self):
                target = project_url+('?embed=1' if '?' not in project_url else '&embed=1')
                body = ('<html><body style="margin:0"><iframe style="width:100%;height:800px;border:0" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" src="'+escape(target, quote=True)+'"></iframe></body></html>').encode()
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.end_headers()
                self.wfile.write(body)
        frame_server = ThreadingHTTPServer(('127.0.0.1', 0), FramePage)
        threading.Thread(target=frame_server.serve_forever, daemon=True).start()
        frame_origin = f'http://127.0.0.1:{frame_server.server_port}'
        assert parse_qs(urlparse(project_url).query)['path'] == [str(config)]
        assert urlparse(project_url).port == report['management']['port']
        assert not list((state/'registry.d').glob('*.json'))
        summary = {'initialServices': 17, 'checks': [], 'isolatedManagementPort': report['management']['port']}
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path='/home/yinhangfeng/.agent-browser/browsers/chrome-157.0.8103.38/chrome')
            try:
                context = browser.new_context(ignore_https_errors=True, viewport={'width': 1200, 'height': 900})
                page = context.new_page()
                page.set_default_timeout(40000)
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(project_url, wait_until='networkidle')
                page.locator('tbody tr.service-row').nth(16).wait_for()
                assert page.get_by_role('columnheader').count() == 4
                assert not (state/'project-views').exists()
                summary['checks'].append('fixed path + encoded config URL opens without prior dashboard CLI, registration or ticket')
                optional = subprocess.run([str(binary), 'dashboard', '--config', str(config), '--rpx-dir', str(state), '--registry-dir', str(state/'registry.d'), '--json'], capture_output=True, text=True, check=True, timeout=10)
                prepared = json.loads(optional.stdout)
                assert prepared['project']['expiresAt'] is None
                assert parse_qs(urlparse(prepared['project']['url']).query)['path'] == [str(config)]
                assert not (state/'project-views').exists()
                assert str(project) not in page.locator('main').inner_text()
                dev = page.get_by_role('row').filter(has=page.get_by_text('dev-single', exact=True))
                assert dev.locator('.directory-text').inner_text() == '.'
                architecture = page.get_by_role('row').filter(has=page.get_by_text('architecture', exact=True))
                assert architecture.locator('.directory-text').inner_text() == 'apps/architecture'
                page.screenshot(path=str(artifacts/'project-dashboard-initial.png'), full_page=True)
                dev.locator('[data-action="start"]').click()
                dev.locator('.service-state').get_by_text('运行中', exact=True).wait_for(timeout=40000)
                preview = dev.get_by_role('link', name='打开服务预览')
                if not preview.count():
                    preview = dev.locator('.service-links a').first
                preview.wait_for()
                preview_url = preview.get_attribute('href')
                assert preview_url and preview_url.startswith('https://127.0.0.1:')
                assert context.request.get(preview_url).text() == 'isolated project preview'
                page.screenshot(path=str(artifacts/'project-dashboard-running.png'), full_page=True)
                summary['checks'].append('new config start returns real uid/state/preview URL while preserving ref name')
                summary['previewUrl'] = preview_url
                dev.locator('[data-action="restart"]').click()
                dev.locator('[data-cancel]').click()
                assert dev.locator('[data-action="stop"]').is_visible()
                dev.locator('[data-action="restart"]').click()
                dev.locator('[data-confirm]').click()
                dev.locator('.service-state').get_by_text('运行中', exact=True).wait_for(timeout=40000)
                summary['checks'].append('inline restart confirmation and cancellation')
                architecture.locator('[data-action="start"]').click()
                architecture.locator('.service-state').get_by_text('运行中', exact=True).wait_for(timeout=40000)
                assert architecture.locator('.service-links a').count() == 2
                summary['checks'].append('dependency batch selects target result, not first dependency')
                architecture.locator('[data-action="stop"]').click()
                architecture.locator('[data-confirm]').click()
                architecture.locator('.service-state').get_by_text(re.compile('休眠')).wait_for(timeout=40000)
                summary['checks'].append('inline stop confirmation updates true resting state')
                failure = page.get_by_role('row').filter(has=page.get_by_text('vendor-info', exact=True))
                failure.locator('[data-action="start"]').click()
                failure.locator('.row-error').wait_for(state='visible', timeout=40000)
                page.screenshot(path=str(artifacts/'project-dashboard-failed.png'), full_page=True)
                summary['checks'].append('failure reason remains adjacent to the clicked row')
                phone = context.new_page()
                phone.set_viewport_size({'width':390,'height':844})
                phone.goto(project_url+('?theme=dark' if '?' not in project_url else '&theme=dark'), wait_until='networkidle')
                phone.locator('tbody tr.service-row').nth(16).wait_for()
                assert phone.evaluate('document.documentElement.scrollWidth <= innerWidth')
                phone.screenshot(path=str(artifacts/'project-dashboard-mobile-dark.png'), full_page=True)
                summary['checks'].append('390px dark table layout without horizontal body overflow')
                embed = context.new_page()
                embed.goto(frame_origin+'/', wait_until='networkidle')
                frame = embed.frame_locator('iframe')
                try:
                    frame.locator('tbody tr.service-row').nth(16).wait_for(timeout=8000)
                except Exception:
                    print('parent origin:', frame_origin)
                    print('iframe bodies:', [(re.sub(r'[a-f0-9]{64}', '<ticket>', f.url), f.locator('body').inner_text()[:500] if f.locator('body').count() else '') for f in embed.frames])
                    embed.screenshot(path=str(artifacts/'project-dashboard-frame-failed.png'),full_page=True)
                    raise
                embed.screenshot(path=str(artifacts/'project-dashboard-embedded.png'), full_page=True)
                summary['checks'].append('cross-origin iframe opens direct config URL without extra authorization parameters')
                assert not errors, errors
                summary['pageErrors'] = errors
            finally:
                browser.close()
        (artifacts/'project-dashboard-browser.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2))
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    finally:
        if frame_server:
            frame_server.shutdown()
            frame_server.server_close()
        if daemon.poll() is None:
            daemon.terminate()
            try: daemon.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(daemon.pid, signal.SIGKILL); daemon.wait(timeout=5)
        log.close()
        assert shared_pid == (shared_pid_file.read_bytes() if shared_pid_file.exists() else None), 'User daemon pid changed unexpectedly'
