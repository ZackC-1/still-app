# Rebuild every store image folder from the saved canvas files in ./canvas.
#
# Run from anywhere inside an installed checkout (pnpm install puts Playwright in place):
#   uv run --with pillow python -I export.py <output folder>
#
# It renders each artboard with tools/render.mjs (Playwright from the still-app repo), then
# writes the files under the same folder and file names as the set uploaded on 2 Dec 2026.
# Checked on 2 Dec 2026: the output matched all 49 uploaded files pixel for pixel.
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
CANVAS = HERE / 'canvas'
RENDER = HERE / 'tools' / 'render.mjs'

IPHONE = ['result', 'before-and-after', 'where-it-works', 'instagram', 'youtube', 'facebook', 'tiktok', 'turn-it-on', 'still-pro']
MAC = ['result', 'before-and-after', 'turn-it-on', 'instagram', 'youtube', 'facebook', 'tiktok', 'sync', 'still-pro']
BROWSER = ['result', 'youtube-before-and-after', 'instagram-and-facebook', 'turn-it-on', 'still-pro']

# The header and search boards carry a dashed safe-area guide that must not be in the export.
GUIDE = re.compile(r'<div style="[^"]*1px dashed rgba\(255,255,255,0\.55\)[^"]*"></div>')
LABEL = re.compile(r'<p style="[^"]*">Safe area guide · remove before export</p>')


def render(scale, names, work, src=None):
    raw, html = work / f'raw-{scale}', work / 'html'
    raw.mkdir(exist_ok=True)
    html.mkdir(exist_ok=True)
    subprocess.run(['node', str(RENDER), str(src or CANVAS / 'project'), str(CANVAS), str(raw), str(html), *names],
                   check=True, env={**__import__('os').environ, 'SCALE': str(scale)}, stdout=subprocess.DEVNULL)
    return {n: Image.open(raw / f'{n}.png').convert('RGB') for n in names}


def save(im, path, size):
    assert im.size == size, (path, im.size, size)
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path)


def main(out):
    out = Path(out).resolve()
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)

        phone = render(3, [f'c-iphone-0{n}' for n in range(1, 10)], work)
        for n, name in enumerate(IPHONE, 1):
            im = phone[f'c-iphone-0{n}']
            save(im, out / 'iphone-6.9-inch' / f'0{n}-{name}.png', (1320, 2868))
            save(im.resize((1206, 2622), Image.LANCZOS), out / 'iphone-6.3-inch' / f'0{n}-{name}.png', (1206, 2622))

        pad = render(4, [f'c-ipad-0{n}' for n in range(1, 10)], work)
        for n, name in enumerate(IPHONE, 1):
            save(pad[f'c-ipad-0{n}'], out / 'ipad-13-inch' / f'0{n}-{name}.png', (2064, 2752))

        clean = work / 'no-guide'
        clean.mkdir()
        for board in ('c-header', 'c-search'):
            s = (CANVAS / 'project' / f'{board}.dc.html').read_text()
            s, a = GUIDE.subn('', s)
            s, b = LABEL.subn('', s)
            assert a == 1 and b <= 1, (board, a, b)
            (clean / f'{board}.dc.html').write_text(s)
        hs = render(4, ['c-header', 'c-search'], work, src=clean)
        save(hs['c-header'].crop((0, 1, 3840, 1647)), out / 'header-and-search' / 'header-3840x1646.png', (3840, 1646))
        save(hs['c-search'], out / 'header-and-search' / 'search-3840x2560.png', (3840, 2560))

        desk = render(2.25, [f'c-{s}-0{n}' for s, k in (('mac', 9), ('chrome', 5), ('firefox', 5)) for n in range(1, k + 1)], work)
        for n, name in enumerate(MAC, 1):
            save(desk[f'c-mac-0{n}'], out / 'mac-app-store' / f'0{n}-{name}.png', (2880, 1800))
        for store, folder in (('chrome', 'chrome-web-store'), ('firefox', 'firefox-add-ons')):
            for n, name in enumerate(BROWSER, 1):
                save(desk[f'c-{store}-0{n}'].resize((1280, 800), Image.LANCZOS), out / folder / f'0{n}-{name}.png', (1280, 800))

        tile = render(4, ['c-chrome-tile'], work)['c-chrome-tile']
        save(tile.resize((440, 280), Image.LANCZOS), out / 'chrome-web-store' / 'small-promo-tile-440x280.png', (440, 280))
    print('wrote', sum(1 for _ in out.rglob('*.png')), 'files to', out)


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('usage: python export.py <output folder>')
    main(sys.argv[1])
