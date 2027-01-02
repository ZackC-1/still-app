# Chrome small promo tile (440 x 280): two real blocked tiles and the Still switch, no other words.
import sys, re
sys.path.insert(0, sys.argv[2])
from split import split
root = sys.argv[1]
def wrap(kids, k, tx, ty, z):
    return f'<div style="position: absolute; left: {tx:.1f}px; top: {ty:.1f}px; width: 440px; height: 956px; transform: scale({k}); transform-origin: 0 0; z-index: {z};">' + ''.join(kids) + '</div>'
s, _, k1 = split(f'{root}/c-iphone-01.dc.html'); _, _, k4 = split(f'{root}/c-iphone-04.dc.html'); _, _, k5 = split(f'{root}/c-iphone-05.dc.html')
k1 = [x[0] for x in k1]; k4 = [x[0] for x in k4]; k5 = [x[0] for x in k5]
body = '<div style="position: absolute; left: -900px; top: 150px; width: 2400px; height: 2400px; border-radius: 50%; border: 1.5px solid rgba(141,160,255,0.55); box-shadow: 0 0 60px rgba(90,116,255,0.45), inset 0 0 60px rgba(90,116,255,0.25);"></div>'
import re as _re
def strip_pill(t):
    m = _re.search(r'<img [^>]*alt="Safari address bar showing [^"]*"[^>]*>', t)
    if m:
        a, b = m.start(), m.end()
        if t[:a].endswith('overflow: hidden;">'):
            a = t.rfind('<div', 0, a); b = t.index('</div>', b) + 6
        t = t[:a] + t[b:]
    w = float(_re.search(r'width: ([\d.]+)px', t).group(1))
    return _re.sub(r'height: [\d.]+px;', f'height: {round(w * 1.5)}px;', t, count=1)
k4[4] = strip_pill(k4[4]); k5[4] = strip_pill(k5[4])
body += wrap(k4[4:6], 0.82, 30 - 0.82 * 6, 30 - 0.82 * 290, 3)       # Reels tile + badge
body += wrap(k5[4:6], 0.74, 122 - 0.74 * 294, 92 - 0.74 * 300, 4)    # Shorts tile + badge
body += wrap([k1[5]], 0.62, 226 - 0.62 * 60, 118 - 0.62 * 782, 6)    # Still is active switch
head = '<div style="width: 440px; height: 956px; position: relative; overflow: hidden; '
i = s.index(head); j = s.index('>', i) + 1; e = s.rindex('</div>', 0, s.index('</x-dc>'))
rest = s[i + len(head):j - 2].replace('radial-gradient(120% 60% at 50% 100%, #2238b8 0%, #101a5c 50%, #060a1c 100%)', 'radial-gradient(120% 90% at 60% 100%, #2a47e8 0%, #1a2a9c 45%, #0b123c 100%)')
out = s[:i] + f'<div style="width: 440px; height: 280px; position: relative; overflow: hidden; {rest}">' + body + s[e:]
out = out.replace('"$preview":{"width":440,"height":956}', '"$preview":{"width":440,"height":280}')
t = re.search(r'<title>(.*?)</title>', out).group(1); out = out.replace(f'<title>{t}</title>', '<title>C · Chrome small promo tile · 440 × 280</title>')
open(f'{root}/c-chrome-tile.dc.html', 'w').write(out); print('tile ok')
