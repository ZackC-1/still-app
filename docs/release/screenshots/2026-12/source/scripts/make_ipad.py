# Build the iPad artboards (516 x 688, export 4x = 2064 x 2752) from the approved iPhone frames.
import sys, re
root = sys.argv[1]
W, H = 516, 688
K = H / 956.0
LEFT = (W - 440 * K) / 2
EXT = LEFT / K   # how far the iPad canvas extends past the iPhone frame on each side, in iPhone units
for n in range(1, 10):
    s = open(f'{root}/c-iphone-0{n}.dc.html').read()
    head = 'width: 440px; height: 956px; position: relative; overflow: hidden; '
    assert s.count('<div style="' + head) == 1, n
    i = s.index('<div style="' + head); j = s.index('>', i) + 1
    rootstyle = s[i + len('<div style="'):j - 2]
    rest = rootstyle[len(head):]            # background, color, font-family
    bg = re.search(r'background: [^;]+\)\s*;', rest) or re.search(r'background: .*?;(?= color)', rest)
    k = s.rindex('</div>', 0, s.index('</x-dc>'))
    inner = s[j:k]
    if n == 1:
        a = 'style="position: absolute; left: 0; top: 0; width: 440px; height: 956px; object-fit: cover; object-position: 60% 50%;'
        assert inner.count(a) == 1
        inner = inner.replace(a, f'style="position: absolute; left: {-EXT:.1f}px; top: 0; width: {440 + 2 * EXT:.1f}px; height: 956px; object-fit: cover; object-position: 50% 50%;')
        b = '<div style="position: absolute; left: 0; top: 0; width: 440px; height: 300px;'
        assert inner.count(b) == 1
        inner = inner.replace(b, f'<div style="position: absolute; left: {-EXT:.1f}px; top: 0; width: {440 + 2 * EXT:.1f}px; height: 300px;')
    new_root = (f'<div style="width: {W}px; height: {H}px; position: relative; overflow: hidden; {rest}">'
                f'<div style="position: absolute; left: {LEFT:.2f}px; top: 0; width: 440px; height: 956px; transform: scale({K:.5f}); transform-origin: 0 0;">')
    out = s[:i] + new_root + inner + '</div></div>' + s[k + len('</div>'):]
    out = out.replace('"$preview":{"width":440,"height":956}', f'"$preview":{{"width":{W},"height":{H}}}')
    t = re.search(r'<title>(.*?)</title>', out).group(1)
    out = out.replace(f'<title>{t}</title>', f'<title>{t.replace("iPhone", "iPad")}</title>')
    assert '"width":516' in out
    open(f'{root}/c-ipad-0{n}.dc.html', 'w').write(out)
    print(n, t.replace('iPhone', 'iPad'), len(out))
