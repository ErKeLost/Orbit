"""Build a disposable, windowless macOS Orbit bundle and time its real chat editor."""
import argparse
import json
import math
import os
from pathlib import Path
import plistlib
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from contextlib import ExitStack, contextmanager, nullcontext

ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / 'src-tauri'
BUNDLE_ID = 'ai.pi.gui.startup-benchmark'
MARKER = 'ORBIT_STARTUP_SAMPLE '


def build(dist, output, template):
    if output.exists():
        raise ValueError(f'Choose a new output directory: {output}')
    if not (template / 'Contents/Frameworks/Chromium Embedded Framework.framework').is_dir():
        raise ValueError('Supply a bundled macOS CEF build with --template')
    with tempfile.TemporaryDirectory(prefix='orbit-startup-build-') as tmp:
        stage = Path(tmp)
        # Snapshot first. A concurrent Tauri dev build can replace its bundle.
        template_copy = stage / 'Template.app'
        subprocess.run(['cp', '-cR', template, template_copy], check=True)
        crate = stage / 'src-tauri'
        crate.mkdir()
        for name in ['crates', 'vendor']:
            (stage / name).symlink_to(ROOT / name)
        for name in ['src', 'capabilities']:
            shutil.copytree(NATIVE / name, crate / name)
        for name in ['icons', 'resources']:
            (crate / name).symlink_to(NATIVE / name)
        for name in ['build.rs', 'Cargo.lock', 'Cargo.toml']:
            shutil.copy2(NATIVE / name, crate / name)
        shutil.copytree(dist, stage / 'dist', ignore=shutil.ignore_patterns('.vite'))
        index = stage / 'dist/index.html'
        probe = Path(__file__).with_name('bench-startup-probe.js').read_text()
        index.write_text(index.read_text().replace('<head>', '<head><script>' + probe + '</script>', 1))
        config = json.loads((NATIVE / 'tauri.conf.json').read_text())
        config['identifier'] = BUNDLE_ID
        config['build'].pop('devUrl', None)  # Use the embedded tauri:// assets, including in a debug host.
        window, = config['app']['windows']
        window.update(visible=False, focus=False)
        (crate / 'tauri.conf.json').write_text(json.dumps(config))

        # The plugin normally shows an unrecorded main window on first launch.
        # Scope host instrumentation and the visibility override to this build copy.
        lib = crate / 'src/lib.rs'
        code = lib.read_text()
        window_state = 'tauri_plugin_window_state::Builder::default().build()'
        setup = 'let setup_started = std::time::Instant::now();'
        if code.count(window_state) != 1 or code.count(setup) != 1:
            raise ValueError('Review the bench integration against the desktop setup')
        code = code.replace(window_state, 'tauri_plugin_window_state::Builder::default().skip_initial_state("main").build()')
        code = code.replace(setup, setup + '''
            app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
            let bench_app = app.handle().clone();
            tauri::Listener::once(app, "orbit-bench-result", move |event| {
                eprintln!("ORBIT_STARTUP_SAMPLE {}", event.payload());
                bench_app.exit(0);
            });''')
        lib.write_text(code)
        # A separate Cargo example leaves target/debug/orbit available for normal development.
        with (crate / 'Cargo.toml').open('a') as manifest:
            manifest.write('\n[[example]]\nname = "orbit-startup-bench"\npath = "bench-main.rs"\n')
        shutil.copy2(crate / 'src/main.rs', crate / 'bench-main.rs')
        target = Path(os.environ.get('CARGO_TARGET_DIR', NATIVE / 'target')).resolve()
        subprocess.run(['cargo', 'build', '--locked', '--offline', '--example', 'orbit-startup-bench',
                        '--target-dir', target], cwd=crate, check=True)
        # APFS clone: the benchmark uses the very same CEF framework, helpers and Pi resources.
        subprocess.run(['cp', '-cR', template_copy, output], check=True)
        contents = output / 'Contents'
        plist = contents / 'Info.plist'
        info = plistlib.loads(plist.read_bytes())
        info.update(CFBundleIdentifier=BUNDLE_ID, LSBackgroundOnly=True)
        plist.write_bytes(plistlib.dumps(info))
        shutil.copy2(target / 'debug/examples/orbit-startup-bench', contents / 'MacOS' / info['CFBundleExecutable'])
        subprocess.run(['codesign', '--force', '--sign', '-', output], check=True)


@contextmanager
def isolated_profile():
    profile = Path(tempfile.mkdtemp(prefix='orbit-startup-profile-'))
    try:
        yield profile
    finally:
        # macOS preferences can flush just after the host and helpers have exited.
        for attempt in range(5):
            try:
                shutil.rmtree(profile)
                break
            except OSError:
                if attempt == 4:
                    raise
                time.sleep(0.15)


def measure(bundle, reuse=None, noisy_login=False):
    contents = bundle / 'Contents'
    info = plistlib.loads((contents / 'Info.plist').read_bytes())
    if info.get('CFBundleIdentifier') != BUNDLE_ID or not info.get('LSBackgroundOnly'):
        raise ValueError('Expected a background-only bundle produced by the build command')
    executable = contents / 'MacOS' / info['CFBundleExecutable']
    with (isolated_profile() if reuse is None else nullcontext(reuse)) as profile:
        tmp = str(profile)
        agent = profile / '.pi/agent'
        agent.mkdir(parents=True, exist_ok=True)
        if noisy_login:
            # Isolated zsh fixture. One MiB exceeds the original stdout pipe's capacity.
            (profile / '.zshrc').write_text('/bin/dd if=/dev/zero bs=1024 count=1024 2>/dev/null\n')
        paths = '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin'
        env = dict(HOME=tmp, CFFIXED_USER_HOME=tmp, TMPDIR=tmp, SHELL='/bin/zsh', PATH=paths,
                   PI_CODING_AGENT_DIR=str(agent), ORBIT_BROWSER_HOME=str(profile / 'browser'), LANG='en_US.UTF-8')
        started_mono = time.monotonic_ns()
        started = time.time_ns() / 1e6
        proc = subprocess.Popen([executable], cwd=tmp, env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, errors='replace', start_new_session=True)
        lines = deque(maxlen=80)
        stages = {'spawnReturnMs': (time.monotonic_ns() - started_mono) / 1e6}
        def read_log():
            for line in proc.stdout:
                lines.append(line)
                elapsed = (time.monotonic_ns() - started_mono) / 1e6
                if '[orbit] login PATH' in line and 'refreshed' not in line:
                    stages.setdefault('pathReadyMs', elapsed)
                    duration = line.rsplit(' ', 1)[-1].strip().removesuffix('ms')
                    if duration.isdigit():
                        stages['pathWorkMs'] = int(duration)
                if '[orbit] window setup finished' in line:
                    stages['hostReadyMs'] = elapsed
                if line.startswith(MARKER):
                    stages['result'] = json.loads(line[len(MARKER):])
        reader = threading.Thread(target=read_log, daemon=True)
        reader.start()
        try:
            proc.wait(timeout=45)
        except subprocess.TimeoutExpired as err:
            raise RuntimeError('Timed out waiting for the benchmark host\n' + ''.join(lines)[-4000:]) from err
        finally:
            # Include remaining children of this isolated process group in cleanup.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
            reader.join(timeout=2)
        if proc.returncode or 'result' not in stages:
            raise RuntimeError(f'Probe exited {proc.returncode}\n' + ''.join(lines)[-4000:])
        sample = stages.pop('result')
        if 'error' in sample:
            raise RuntimeError(sample['error'])
        navigation = sample['originMs'] - started
        return dict(bundle=bundle.name, totalMs=navigation + sample['commitMs'], navigationMs=navigation,
                    htmlMs=sample['htmlMs'], modulesMs=sample['bootMs'] - sample['htmlMs'],
                    editorMs=sample['acceptedMs'] - sample['bootMs'], reactMs=sample['commitMs'] - sample['acceptedMs'], **stages)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    compile_parser = commands.add_parser('build')
    compile_parser.add_argument('dist', type=Path)
    compile_parser.add_argument('output', type=Path)
    compile_parser.add_argument('--template', type=Path, default=NATIVE / 'target/debug/bundle/macos/Orbit.app')
    measure_parser = commands.add_parser('measure')
    measure_parser.add_argument('bundles', nargs='+', type=Path)
    measure_parser.add_argument('--runs', type=int, default=12)
    measure_parser.add_argument('--reuse-profile', action='store_true', help='Warm a separate profile per version, then relaunch a fresh process each time')
    measure_parser.add_argument('--noisy-login', action='store_true', help='Exercise the shell stdout regression in an isolated zsh profile')
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.error('This harness uses the macOS CEF bundle layout')
    if args.command == 'build':
        build(args.dist.resolve(), args.output.resolve(), args.template.resolve())
        return
    if args.runs < 1:
        parser.error('--runs must be positive')
    bundles = [bundle.resolve() for bundle in args.bundles]
    samples = {bundle: [] for bundle in bundles}
    with ExitStack() as stack:
        profiles = {}
        if args.reuse_profile:
            for bundle in bundles:
                profiles[bundle] = stack.enter_context(isolated_profile())
                measure(bundle, profiles[bundle], args.noisy_login)
        for run in range(args.runs):
            for bundle in (bundles if run % 2 == 0 else reversed(bundles)):
                sample = measure(bundle, profiles.get(bundle), args.noisy_login)
                samples[bundle].append(sample)
                print(json.dumps(sample), flush=True)
    for bundle, rows in samples.items():
        totals = sorted(row['totalMs'] for row in rows)
        print(f'{bundle.name}: n={len(totals)} p50={statistics.median(totals):.1f} ms '
              f'p95={totals[math.ceil(len(totals)*.95)-1]:.1f} ms', file=sys.stderr)


if __name__ == '__main__':
    main()
