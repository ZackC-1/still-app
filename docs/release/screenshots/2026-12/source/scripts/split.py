# Split an artboard's root into its top-level children (start, end offsets, first-tag style).
import re
from html.parser import HTMLParser
VOID = {'img', 'br', 'input', 'meta', 'link', 'hr'}
class P(HTMLParser):
    def __init__(s, src):
        super().__init__(convert_charrefs=False); s.src = src; s.depth = 0; s.kids = []; s.cur = None
        s.lines = [0]
        for m in re.finditer('\n', src): s.lines.append(m.end())
    def off(s):
        l, c = s.getpos(); return s.lines[l - 1] + c
    def handle_starttag(s, tag, attrs):
        if s.depth == 0: s.cur = [s.off(), None, tag, dict(attrs).get('style', '')]
        if tag in VOID:
            if s.depth == 0:
                s.cur[1] = s.off() + len(s.get_starttag_text()); s.kids.append(s.cur); s.cur = None
        else: s.depth += 1
    def handle_endtag(s, tag):
        if tag in VOID: return
        s.depth -= 1
        if s.depth == 0:
            s.cur[1] = s.src.index('>', s.off()) + 1; s.kids.append(s.cur); s.cur = None
def split(path):
    s = open(path).read()
    head = '<div style="width: 440px; height: 956px; position: relative; overflow: hidden; '
    i = s.index(head); j = s.index('>', i) + 1; k = s.rindex('</div>', 0, s.index('</x-dc>'))
    inner = s[j:k]; p = P(inner); p.feed(inner); p.close()
    return s, inner, [(inner[a:b], tag, st) for a, b, tag, st in p.kids]
def num(st, key):
    m = re.search(r'(?:^|; )' + key + r': (-?[\d.]+)px', st); return float(m.group(1)) if m else None
if __name__ == '__main__':
    import sys
    for n in range(1, 10):
        s, inner, kids = split(f'{sys.argv[1]}/c-iphone-0{n}.dc.html')
        print('FRAME', n, len(kids), 'joined ok' if ''.join(k[0] for k in kids).replace('\n', '') == inner.replace('\n', '') else 'MISMATCH')
        for html, tag, st in kids:
            txt = re.sub(r'<[^>]+>', ' ', html); txt = re.sub(r'\s+', ' ', txt).strip()[:50]
            src = re.search(r'/_blob/(\w{6})', html)
            print('  ', tag, 'L', num(st, 'left'), 'T', num(st, 'top'), 'W', num(st, 'width'), 'H', num(st, 'height'), 'R', num(st, 'right'), 'z', (re.search(r'z-index: (\d+)', st) or [0, '-'])[1], ('rot' if 'rotate(' in st else ''), src.group(1) if src else '', '|', txt)
