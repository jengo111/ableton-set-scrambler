#!/usr/bin/env python3
"""Golden-output regression test for the scrambler.

Opens app/index.html in headless Chromium, runs every fixture x preset x algorithm
through the page's own export path (window.ALSC.exportFiles), and compares a SHA-256
of each output's uncompressed XML with tests/goldens.json. Hashing the XML rather
than the .als keeps the test independent of the browser's gzip implementation.

  python tests/golden.py              compare every case (~500 runs, several minutes)
  python tests/golden.py --quick      one algorithm per fixture and preset (63 runs)
  python tests/golden.py -k 11.0      only fixtures whose path contains "11.0"
  python tests/golden.py --update     record the current code's outputs as the new goldens
  python tests/golden.py --keep out/  also write each output as out/<fixture>__<preset>-<algo>.als

Exit status is 1 if any case differs, is missing from goldens.json, or makes the page's
own checker (ALS.check) report a new problem.

Set CHROME_PATH to use an installed Chrome instead of Playwright's bundled Chromium.
"""
import argparse, base64, gzip, hashlib, http.server, json, os, sys, threading, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
# The page is served over http from the repo root, so ES modules work too. Point
# PAGE_PATH at another entry (e.g. dist/scrambler.html) to test a built bundle.
PAGE_PATH = os.environ.get('PAGE_PATH', 'app/index.html')
FIXTURES = ROOT / 'tests' / 'fixtures'
GOLDENS = ROOT / 'tests' / 'goldens.json'
PRESETS = json.loads((ROOT / 'tests' / 'presets.json').read_text())
PRESETS = {k: v for k, v in PRESETS.items() if not k.startswith('_')}
ALGOS = ['white', 'drunk', 'chaos', 'weather', 'euclid', 'golden', 'automaton', 'breakcore']

RUN_JS = """async ([b64, name, preset, algo, seed]) => {
  if (window.__loaded !== name) {
    const u = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    await window.ALSC.loadBytes(u, name); window.__loaded = name;
  }
  const merge = (a, b) => { for (const k of Object.keys(b)) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object') merge(a[k], b[k]);
    else a[k] = b[k]; } return a; };
  const S = merge(window.ALSC.DEF(), JSON.parse(JSON.stringify(preset.settings || {})));
  S.algo = algo; S.seed = seed;
  const ids = [], sel = preset.select;
  if (sel) { const cat = window.ALSC.catalog(); let k = 0;
    if (cat) for (const t of cat.tracks) for (const dv of t.devices) for (const p of dv.params) {
      if (p.mapped) continue; k++;
      if ((sel.automated && p.points) || (sel.every && k % sel.every === 0)) ids.push(p.id); } }
  window.ALSC.select(ids);
  window.ALSC.S = S;
  let problems = [], files;
  try { files = await window.ALSC.exportFiles(false); }
  catch (e) { if (!e.problems) throw e; problems = e.problems; files = await window.ALSC.exportFiles(true); }
  const x = files[0].data; let bin = '';
  for (let i = 0; i < x.length; i += 32768) bin += String.fromCharCode.apply(null, x.subarray(i, i + 32768));
  return { b64: btoa(bin), problems, picked: ids.length };
}"""


def serve(root):
    """Serve the repo on a free local port; returns the base URL."""
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **k):
            super().__init__(*a, directory=str(root), **k)
        def log_message(self, *a):
            pass
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Quiet)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return f'http://127.0.0.1:{srv.server_address[1]}/'


def cases(fixture_filter, quick):
    fx = sorted(p for p in FIXTURES.rglob('*.als') if fixture_filter in str(p.relative_to(FIXTURES)))
    out = []
    for fi, f in enumerate(fx):
        for pi, preset in enumerate(PRESETS):
            algos = [ALGOS[(fi + pi) % len(ALGOS)]] if quick else ALGOS
            for algo in algos:
                out.append((f, preset, algo))
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--update', action='store_true')
    ap.add_argument('--quick', action='store_true')
    ap.add_argument('-k', default='', help='only fixtures whose relative path contains this text')
    ap.add_argument('--keep', help='directory to write output .als files into')
    a = ap.parse_args()

    goldens = json.loads(GOLDENS.read_text()) if GOLDENS.exists() else {}
    todo = cases(a.k, a.quick)
    if not todo:
        sys.exit('No fixtures matched.')
    if a.keep:
        os.makedirs(a.keep, exist_ok=True)
    launch = {'args': ['--no-sandbox']}
    if os.environ.get('CHROME_PATH'):
        launch['executable_path'] = os.environ['CHROME_PATH']

    new, failures, errors, t0 = {}, [], [], time.time()
    by_fixture = {}
    for c in todo:
        by_fixture.setdefault(c[0], []).append(c)
    page_url = serve(ROOT) + PAGE_PATH
    with sync_playwright() as p:
        for f, group in by_fixture.items():
            # a fresh browser per fixture keeps memory flat on the big sets
            browser = p.chromium.launch(**launch)
            page = browser.new_page()
            page.on('pageerror', lambda e, f=f: errors.append(f'{f.name}: {e}'))
            page.goto(page_url)
            page.wait_for_function("!!(window.ALSC && typeof window.ALSC.loadBytes === 'function')")
            b64 = base64.b64encode(f.read_bytes()).decode()
            rel = f.relative_to(FIXTURES).as_posix()
            for _, preset, algo in group:
                key = f'{rel}|{preset}|{algo}'
                seed = f'g-{preset}-{algo}'
                try:
                    r = page.evaluate(RUN_JS, [b64, f.name, PRESETS[preset], algo, seed])
                except Exception as ex:
                    failures.append((key, 'page threw: ' + str(ex).splitlines()[0][:300]))
                    continue
                data = base64.b64decode(r['b64'])
                digest = hashlib.sha256(gzip.decompress(data)).hexdigest()
                new[key] = {'sha256': digest, 'problems': r['problems']}
                if a.keep:
                    Path(a.keep, f'{f.stem}__{preset}-{algo}.als').write_bytes(data)
                if a.update:
                    continue
                g = goldens.get(key)
                if g is None:
                    failures.append((key, 'no golden recorded (run --update on the untouched code first)'))
                elif g['sha256'] != digest:
                    failures.append((key, 'output differs from golden'))
                extra = sorted(set(r['problems']) - set(g['problems'] if g else []))
                if extra:
                    failures.append((key, 'new checker problems: ' + '; '.join(extra[:3])))
            browser.close()
            print(f'  {rel}: {len(group)} cases', flush=True)

    took = time.time() - t0
    if a.update:
        goldens.update(new)
        GOLDENS.write_text(json.dumps(dict(sorted(goldens.items())), indent=1) + '\n')
        flagged = sum(1 for v in new.values() if v['problems'])
        print(f'Recorded {len(new)} goldens in {took:.0f}s ({flagged} with checker problems).')
        return
    print(f'{len(new)} cases in {took:.0f}s, {len(failures)} failing.')
    for key, why in failures[:40]:
        print(f'  FAIL {key}: {why}')
    if len(failures) > 40:
        print(f'  ... and {len(failures) - 40} more')
    for e in errors[:10]:
        print('  PAGE ERROR', e)
    sys.exit(1 if failures or errors else 0)


if __name__ == '__main__':
    main()
