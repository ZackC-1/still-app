# Desktop store sets (1280 x 800 boards): one set per store, each inside that store's browser.
# mac = Safari on a MacBook, chrome = Chrome, firefox = Firefox. Reuses pieces of the approved iPhone frames.
import sys, re
sys.path.insert(0, sys.argv[2])
from split import split
root = sys.argv[1]
W, H = 1280, 800
LX, DY, HS = 70, 55, 1.3
YT_ON, YT_OFF = 'bb71e723766df7655bb5ce7cc83c5dbe', '90c86e9b1aa7901210c9fc4028eb0913'
YT_SHORTS = '83858f72a8a91e03b08c773e12a3fc5d'
POPUP, IG, FB, ICON = 'b247cc25bdf994f27e40f85762b29279', '2a6255599b699f1ed098942bcf959701', 'c91e22a180853dea4624f0a66b441428', 'ee5547ea1c83fecc19b13cf268410bcd'
SITE = {'youtube.com': ('0368f36122604974fd1fc1fdd68952a7', 'sourdough bread - YouTube'), 'instagram.com': ('7a2083eb3a725d429b0dacb1b3d6c0cc', 'Instagram'),
        'facebook.com': ('2a40231751e4e7d8a1eb69c145312e7a', 'Facebook'), 'tiktok.com': ('c2c00892dca0c8626f1415c0101b5d85', 'TikTok')}
STORES = {
    'mac': dict(kind='safari', label='Mac', lead='Your Mac', frames=[1, 2, 8, 4, 5, 6, 7, 3, 9], review=True,
                foot=('Works in Safari on your Mac', 'Also in Safari on iPhone and iPad'), foot3=('Works in Safari on your Mac', 'Also in Safari on iPhone and iPad'),
                sync='Sign-in is optional. It keeps your settings<br>the same on your Mac, iPhone and iPad.'),
    'chrome': dict(kind='chrome', label='Chrome', lead='Chrome', frames=[1, 2, 'R', 8, 9], review=False, foot=('Works as a Chrome extension<br>in your browser', None)),
    'firefox': dict(kind='firefox', label='Firefox', lead='Firefox', frames=[1, 2, 'R', 8, 9], review=False,
                    foot=('Works as a Firefox extension<br>in your browser', None), foot3=('Works as a Firefox extension<br>in your browser', 'Also in Chrome and Safari'),
                    sync='Sign-in is optional. It keeps your settings<br>the same on each of your devices.'),
}
XSVG = '<svg width="{p}" height="{p}" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>'
def wrap(kids, k, tx, ty, z):
    return f'<div style="position: absolute; left: {tx:.1f}px; top: {ty:.1f}px; width: 440px; height: 956px; transform: scale({k}); transform-origin: 0 0; z-index: {z};">' + ''.join(kids) + '</div>'
def at(kid, k, x, y, cx, cy, z=6): return wrap([kid], k, x - k * cx, y + DY - k * cy, z)
def left_text(h): return h.replace('text-align: center', 'text-align: left')
def badge(cx, cy, size, z=7):
    return (f'<div style="position: absolute; left: {cx - size / 2:.0f}px; top: {cy - size / 2:.0f}px; width: {size}px; height: {size}px; border-radius: 50%; background: #e5243b; box-shadow: 0 8px 18px rgba(2,6,30,0.45), 0 0 0 2px rgba(255,255,255,0.9); display: grid; place-items: center; z-index: {z};">' + XSVG.format(p=round(size * 0.5)) + '</div>')
def ic(d, s=9, c='#5f6368', sw=2):
    return f'<svg width="{s}" height="{s}" viewBox="0 0 24 24" fill="none" stroke="{c}" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex-shrink: 0;">{d}</svg>'
BACK, FWD = '<path d="M15 5l-7 7 7 7"></path>', '<path d="M9 5l7 7-7 7"></path>'
RELOAD = '<path d="M20 12a8 8 0 1 1-2.3-5.7"></path><path d="M20 4v5h-5"></path>'
LOCK = '<rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path>'
PLUS, CLOSE = '<path d="M12 5v14M5 12h14"></path>', '<path d="M6 6l12 12M18 6L6 18"></path>'
SIDEBAR = '<rect x="3" y="5" width="18" height="14" rx="3"></rect><path d="M9 5v14"></path>'
SHARE = '<path d="M12 15V4M8 8l4-4 4 4"></path><path d="M5 12v8h14v-8"></path>'
PUZZLE = '<path d="M10 4h4v3h5v5h-2.5v2H19v5h-5v-2.5h-2V19H6v-5h2.5v-2H6V7h4z"></path>'
MENU = '<path d="M4 7h16M4 12h16M4 17h16"></path>'
KEBAB = '<circle cx="12" cy="5" r="1.4" fill="#5f6368"></circle><circle cx="12" cy="12" r="1.4" fill="#5f6368"></circle><circle cx="12" cy="19" r="1.4" fill="#5f6368"></circle>'
SHIELD = '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"></path>'
DOTS = '<div style="display: flex; gap: 4px; flex-shrink: 0;">' + ''.join(f'<span style="width: 8px; height: 8px; border-radius: 50%; background: {c};"></span>' for c in ('#ff5f57', '#febc2e', '#28c840')) + '</div>'
STILL = f'<img src="/_blob/{ICON}" alt="" style="width: 12px; height: 12px; border-radius: 3px; flex-shrink: 0;">'
def toolbar(kind, domain, title=None):
    fav, t0 = SITE[domain]; title = title or t0
    fav = f'<img src="/_blob/{fav}" alt="" style="width: 8px; height: 8px; flex-shrink: 0;">'
    if kind == 'safari':
        return (f'<div style="height: 26px; background: #f1f2f5; border-bottom: 1px solid #dfe1e7; display: flex; align-items: center; gap: 8px; padding: 0 10px; box-sizing: border-box;">{DOTS}{ic(SIDEBAR, 10)}{ic(BACK)}{ic(FWD, c="#b4b8c2")}'
                f'<div style="flex-grow: 1; display: flex; justify-content: center;"><div style="width: 52%; height: 16px; border-radius: 6px; background: #e2e4ea; display: flex; align-items: center; justify-content: center; gap: 4px; font-size: 8.5px; font-weight: 500; color: #2b2f3a;">{ic(LOCK, 7, "#6b7080")}{domain}</div></div>'
                f'{STILL}{ic(SHARE)}{ic(PLUS)}</div>'), 26
    if kind == 'chrome':
        return (f'<div style="background: #dfe3e8;"><div style="height: 17px; display: flex; align-items: flex-end; gap: 6px; padding: 0 10px; box-sizing: border-box;"><div style="align-self: center;">{DOTS}</div>'
                f'<div style="margin-left: 6px; width: 132px; height: 14px; box-sizing: border-box; padding: 0 7px; border-radius: 7px 7px 0 0; background: #ffffff; display: flex; align-items: center; gap: 4px; font-size: 7px; font-weight: 500; color: #3c4043;">{fav}<span style="flex-grow: 1; white-space: nowrap; overflow: hidden;">{title}</span>{ic(CLOSE, 6)}</div><div style="align-self: center;">{ic(PLUS, 8)}</div></div>'
                f'<div style="height: 21px; background: #ffffff; border-bottom: 1px solid #dadce0; display: flex; align-items: center; gap: 7px; padding: 0 9px; box-sizing: border-box;">{ic(BACK)}{ic(FWD, c="#bdc1c6")}{ic(RELOAD)}'
                f'<div style="flex-grow: 1; height: 15px; border-radius: 8px; background: #eef1f5; display: flex; align-items: center; gap: 5px; padding: 0 8px; box-sizing: border-box; font-size: 8px; font-weight: 500; color: #202124;">{ic(LOCK, 7)}{domain}</div>'
                f'{STILL}{ic(PUZZLE)}<span style="width: 11px; height: 11px; border-radius: 50%; background: #c4c9d2; flex-shrink: 0;"></span>{ic(KEBAB)}</div></div>'), 38
    return (f'<div style="background: #f0f0f4;"><div style="height: 18px; display: flex; align-items: center; gap: 6px; padding: 0 10px; box-sizing: border-box;">{DOTS}'
            f'<div style="margin-left: 6px; width: 132px; height: 13px; box-sizing: border-box; padding: 0 6px; border-radius: 4px; background: #ffffff; box-shadow: 0 0 2px rgba(0,0,0,0.35); display: flex; align-items: center; gap: 4px; font-size: 7px; font-weight: 500; color: #15141a;">{fav}<span style="flex-grow: 1; white-space: nowrap; overflow: hidden;">{title}</span>{ic(CLOSE, 6, "#5b5b66")}</div>{ic(PLUS, 8, "#5b5b66")}</div>'
            f'<div style="height: 20px; background: #f9f9fb; border-bottom: 1px solid #e0e0e6; display: flex; align-items: center; gap: 7px; padding: 0 9px; box-sizing: border-box;">{ic(BACK, c="#5b5b66")}{ic(FWD, c="#c0c0c8")}{ic(RELOAD, c="#5b5b66")}'
            f'<div style="flex-grow: 1; margin: 0 14px; height: 14px; border-radius: 4px; background: #eeeef2; display: flex; align-items: center; gap: 5px; padding: 0 7px; box-sizing: border-box; font-size: 8px; font-weight: 500; color: #15141a;">{ic(SHIELD, 7, "#5b5b66")}{ic(LOCK, 7, "#5b5b66")}{domain}</div>'
            f'{STILL}{ic(PUZZLE, c="#5b5b66")}{ic(MENU, c="#5b5b66")}</div></div>'), 38
def page_img(asset, alt, w, ph, iw=None):
    iw = iw or w
    return f'<div style="width: {w}px; height: {ph}px; overflow: hidden; position: relative; background: #ffffff;"><img src="/_blob/{asset}" alt="{alt}" style="position: absolute; left: 0; top: 0; width: {iw}px; height: {iw / 1.6:.1f}px;"></div>'
def blocked_page(w, ph):
    return (f'<div style="width: {w}px; height: {ph}px; background: #ffffff; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; color: #0b1430;">'
            f'<img src="/_blob/{ICON}" alt="Still" style="width: 64px; height: 64px;"><p style="margin: 0; font-size: 24px; line-height: 1.3; font-weight: 700; letter-spacing: -0.02em;">TikTok stays closed.</p></div>')
def macbook(kind, x, y, w, domain, page, z=3):
    sw = w - 20; tb, th = toolbar(kind, domain); full = 24 + round(sw / 1.6); ph = full - th; lh = 20 + full; bw = round(w * 1.13)
    return (f'<div style="position: absolute; left: {x}px; top: {y}px; width: {w}px; z-index: {z};">'
            f'<div style="width: {w}px; height: {lh}px; box-sizing: border-box; padding: 10px; border-radius: 20px 20px 4px 4px; background: #14171f; box-shadow: 0 50px 90px rgba(0,0,0,0.6), inset 0 0 0 1.5px #5a6172;">'
            f'<div style="width: {sw}px; height: {full}px; border-radius: 8px 8px 2px 2px; overflow: hidden; background: #ffffff;">{tb}{page(sw, ph)}</div></div>'
            f'<div style="width: {bw}px; height: 14px; margin-left: {-(bw - w) / 2:.0f}px; border-radius: 2px 2px 16px 16px; background: linear-gradient(180deg, #dfe3ea 0%, #a9afbb 60%, #7d8390 100%); position: relative;"><div style="position: absolute; left: 50%; top: 0; width: 96px; height: 6px; margin-left: -48px; border-radius: 0 0 8px 8px; background: #8b919d;"></div></div></div>'), th
def window(kind, x, y, w, domain, page, z=3, title=None):
    tb, th = toolbar(kind, domain, title); full = 24 + round(w / 1.6)
    return (f'<div style="position: absolute; left: {x}px; top: {y}px; width: {w}px; height: {full}px; border-radius: 12px; overflow: hidden; background: #ffffff; box-shadow: 0 40px 80px rgba(0,0,0,0.55), inset 0 0 0 1px rgba(255,255,255,0.25); z-index: {z};">{tb}{page(w, full - th)}</div>'), th
def strip_pill(t):
    # desktop tiles: drop the iPhone address-bar strip under the video crop
    m = re.search(r'<img [^>]*alt="Safari address bar showing [^"]*"[^>]*>', t)
    if m:
        a, b = m.start(), m.end()
        if t[:a].endswith('overflow: hidden;">'):
            a = t.rfind('<div', 0, a); b = t.index('</div>', b) + 6
        t = t[:a] + t[b:]
    w = float(re.search(r'width: ([\d.]+)px', t).group(1))
    return re.sub(r'height: [\d.]+px;', f'height: {round(w * 1.5)}px;', t, count=1)
def tiles(kids, i, k, x, y, z=5):
    st = kids[i][2]; L = float(re.search(r'left: (-?[\d.]+)px', st).group(1)); T = float(re.search(r'top: (-?[\d.]+)px', st).group(1))
    return wrap([strip_pill(kids[i][0]), kids[i + 1][0]], k, x - k * L, y - k * T, z)
def sub(h, old, new):
    assert old in h, old
    return h.replace(old, new)
def footer(h, l1, l2, old1='Works in your mobile and desktop web browser', old2='Not within native apps'):
    h = sub(left_text(h), old1, l1)
    if l2: return sub(h, old2, l2)
    out = re.sub(r'<p [^>]*>' + re.escape(old2) + '</p>', '', h); assert out != h
    return out
ARC = 'position: absolute; top: 240px; width: 2400px; height: 2400px; border-radius: 50%; border: 1.5px solid rgba(141,160,255,0.55); box-shadow: 0 0 60px rgba(90,116,255,0.45), inset 0 0 60px rgba(90,116,255,0.25);'
def arcs(n):
    L = -200 - 1360 * (n - 1)
    while L < -2400: L += 2600
    L2 = L + 2600 if L + 2600 < W else L - 2600
    return f'<div style="{ARC} left: {L}px;"></div><div style="{ARC} left: {L2}px;"></div>'
F = {n: split(f'{root}/c-iphone-0{n}.dc.html') for n in range(1, 10)}
K = {n: F[n][2] for n in F}
def h(n, i): return K[n][i][0]
MX, MY, MW = 640, 215, 590
# Layout rules (2 Dec, owner comment): type 5% larger; the words and the device share one midline, a little above
# the middle of the frame, so the space above and below them is equal; the device group grows 5% with the type.
LX, TS, CS, MID = 64, 1.365, 1.26, 395
HH = {1: 154, 2: 126, 3: 201, 4: 183, 5: 136, 6: 136, 7: 136, 8: 132, 9: 137}
def column(items, mid=MID):
    # items: (html, scale, own left, own top, own height, gap before[, x])
    total = sum(it[4] * it[1] + it[5] for it in items); y = mid - total / 2; out = ''
    for it in items:
        html, k, cx, cy, hgt, gap = it[:6]; x = it[6] if len(it) > 6 else LX
        y += gap; out += wrap([html], k, x - k * cx, y - k * cy, 6); y += hgt * k
    return out
def group(html, k=1.0508, o=(1230, 422), d=(2, -27), z=3):
    return f'<div style="position: absolute; left: 0; top: 0; width: {W}px; height: {H}px; transform: translate({d[0]}px, {d[1]}px) scale({k}); transform-origin: {o[0]}px {o[1]}px; z-index: {z};">{html}</div>'
def build(st, n, pos):
    kind = st['kind']; b = arcs(pos)
    yt = lambda w, ph: page_img(YT_ON, f'YouTube search in {st["label"] if kind != "safari" else "Safari"} with Still on: no Shorts shelf', w, ph)
    fh = 44 if st['foot'][1] or '<br>' in st['foot'][0] else 21
    icons = (sub(h(2, 16), 'justify-content: center', 'justify-content: flex-start'), TS, 24, 866, 40)
    def site(domain, page, card, ch):
        mb, _ = macbook(kind, MX, MY, MW, domain, page)
        return column([(h(n, 2), TS, 24, 56, HH[n], 0), (h(n, card), CS, 40, 776, ch, 52)]) + group(mb + tiles(K[n], 4, 1.0, 590, 407) + tiles(K[n], 6, 1.0, 1146, 127))
    if n == 1:
        mb, _ = macbook(kind, MX, MY, MW, 'youtube.com', yt)
        b += column([(sub(h(1, 4), 'Your phone,<br>', st['lead'] + ',<br>'), TS, 24, 56, HH[1], 0), (h(1, 5), TS, 60, 782, 64, 40), (footer(h(1, 6), *st['foot']), TS, 24, 866, fh, 32)])
        b += group(mb + tiles(K[4], 4, 1.0, 594, 415) + tiles(K[5], 4, 0.9, 1140, 121) + tiles(K[7], 6, 1.0, 1150, 455) + tiles(K[6], 6, 0.9, 600, 131))
    elif n == 2:
        IW = 600; s = IW / 2560
        off = lambda w, ph: page_img(YT_SHORTS, 'YouTube with Still off: a page filled with attention-grabbing Shorts', w, ph, IW)
        on = lambda w, ph: page_img(YT_ON, 'YouTube search with Still on: full-length videos, no Shorts', w, ph, IW)
        w1, th = window(kind, 590, 170, 480, 'youtube.com', off, 3, 'life hacks - YouTube'); w2, _ = window(kind, 760, 440, 480, 'youtube.com', on, 4)
        b += column([(h(2, 3), TS, 24, 56, HH[2], 0), (h(2, 15), TS, 60, 776, 64, 44), (h(2, 16), TS, 24, 866, 40, 34, LX + 160 * TS - 196 * TS)])
        g = w1 + badge(590 + 353 * s, 170 + th + 165 * s, 22) + badge(590 + 71 * s, 170 + th + 345 * s, 22)
        g += ''.join(badge(590 + x * s, 170 + th + 470 * s, 36) for x in (411, 882, 1354, 1825)) + w2
        g += wrap([h(2, 4)], 1.21, 590 - 1.21 * 62, 124 - 1.21 * 258, 6) + wrap([h(2, 5)], 1.21, 1137 - 1.21 * 282, 394 - 1.21 * 258, 6)
        b += group(g, 1.0, (0, 0), (0, -49))
    elif n == 3:
        mb, _ = macbook(kind, MX, MY, MW, 'youtube.com', yt)
        head = sub(h(3, 2), 'You deleted the apps. <span style="color: #8da0ff;">Still covers the browser</span>', 'Set it once, <span style="color: #8da0ff;">synced across your devices</span>')
        head = sub(head, 'Works in Safari, Chrome and Firefox.<br>Block settings sync across your devices.', st['sync'])
        foot = footer(h(3, 7), *st['foot3'], old1='Safari on iPhone, iPad and Mac', old2='Chrome and Firefox on your computer')
        b += column([(head, TS, 24, 56, HH[3], 0), (foot, TS, 24, 868, 66 if '<br>' in st['foot3'][0] else 44, 48)]) + group(mb + wrap([h(3, 6)], 1.3, 560 - 1.3 * 18, 555 - 1.3 * 718, 5))
    elif n == 4: b += site('instagram.com', lambda w, ph: page_img(IG, 'Instagram on the computer with Still on: posts, no Reels', w, ph), 8, 128)
    elif n == 5: b += site('youtube.com', yt, 10, 128)
    elif n == 6: b += site('facebook.com', lambda w, ph: page_img(FB, 'Facebook on the computer with Still on: photo posts, no Reels', w, ph), 8, 128)
    elif n == 7: b += site('tiktok.com', blocked_page, 8, 72)
    elif n == 8:
        mb, th = macbook(kind, MX + 10, MY, MW, 'youtube.com', yt)
        foot = footer(h(8, 6), *st['foot'])
        if st['review']: b += column([(h(8, 2), TS, 24, 56, HH[8], 0), (h(8, 5), CS, 40, 722, 118, 40), (foot, TS, 24, 866, fh, 40)])
        else: b += column([(h(8, 2), TS, 24, 56, HH[8], 0), icons + (44,), (foot, TS, 24, 866, fh, 44)])
        b += group(mb + (f'<img src="/_blob/{POPUP}" alt="The Still menu in the browser: Still is active, with a switch for each site" style="position: absolute; left: 975px; top: {MY + 10 + th + 8}px; width: 290px; height: 295px; border-radius: 16px; background: #ffffff; box-shadow: 0 40px 80px rgba(0,0,0,0.55), 0 0 0 1px rgba(11,20,48,0.08); z-index: 5;">'))
    elif n == 9:
        b += column([(h(9, 2), TS, 24, 56, HH[9], 0), (h(9, 9), 1.31, 40, 776, 116, 52)])
        ph = []
        for i in (6, 7, 8):
            t = h(9, i)
            t = t.replace('background: linear-gradient(145deg, #e4ecf5 0%, #a7b9cc 32%, #f1f5f9 52%, #8ea2b7 78%, #c9d6e3 100%);', 'background: #ffffff;', 1).replace('border-radius: 33px;', 'border-radius: 16px;', 1)
            t = t.replace('border-radius: 29px; background: #05070d;', 'border-radius: 13px; background: #ffffff;', 1).replace('border-radius: 26px; overflow: hidden;', 'border-radius: 11px; overflow: hidden;', 1)
            t = t.replace('<div style="position: absolute; top: 26px; left: 4px; right: 4px;', '<div style="position: absolute; top: 5px; left: 4px; right: 4px;', 1)
            t = t.replace('<div style="position: absolute; top: 7px; left: 53px; width: 34px; height: 11px; border-radius: 6px; background: #000000;"></div>', '', 1)
            assert '#05070d' not in t and 'top: 26px' not in t, i
            ph.append(t)
        k = 1.386; b += wrap([h(9, 3), h(9, 4), h(9, 5)] + ph, k, 945 - k * 220, 398 - k * 478, 3)
    return b
def build_reels(st, pos):
    # one frame for both Meta sites: Instagram and Facebook with Still on, their Reels thrown out
    kind = st['kind']; b = arcs(pos)
    head = sub(sub(h(6, 2), f'<img src="/_blob/{SITE["facebook.com"][0]}" alt="" style="width: 26px; height: 26px;">', ''), 'Facebook Reels, removed', 'Instagram and Facebook Reels, removed')
    def simple(card):
        i = card.index('<div style="height: 1px; background: #e6e9f1;"></div>'); return card[:i] + '</div>'
    b += column([(head, TS, 24, 56, 132, 0), (simple(h(4, 8)), CS, 40, 776, 72, 44), (simple(h(6, 8)), CS, 40, 776, 72, 16)])
    ig = lambda w, ph: page_img(IG, 'Instagram with Still on: posts, no Reels', w, ph)
    fb = lambda w, ph: page_img(FB, 'Facebook with Still on: photo posts, no Reels', w, ph)
    w1, _ = window(kind, 590, 150, 480, 'instagram.com', ig, 3); w2, _ = window(kind, 760, 440, 480, 'facebook.com', fb, 4)
    g = w1 + w2 + tiles(K[4], 4, 0.9, 1040, 110, 5) + tiles(K[4], 6, 0.8, 1165, 250, 5) + tiles(K[6], 4, 0.9, 640, 500, 5) + tiles(K[6], 6, 0.8, 565, 620, 5)
    return b + group(g, 1.0, (0, 0), (0, -42))
for key, st in STORES.items():
    for pos, n in enumerate(st['frames'], 1):
        reels = n == 'R'; n = 6 if reels else n
        s = F[n][0]; body = build_reels(st, pos) if reels else build(st, n, pos)
        # desktop Instagram frames: the big thrown-off Reel is the owner's desktop capture of 2 Dec
        if reels or n == 4: assert '49b0d19f8d1471ca314e9ac3e226fbfa' in body; body = body.replace('49b0d19f8d1471ca314e9ac3e226fbfa', '28a1d615f537f750123c6ec8bc02b63f')
        # desktop Facebook frames: both thrown-off Reels come from the owner's desktop Still-off capture of 2 Dec
        if reels or n == 6:
            for o_, n_ in (('27bfdf127f86a782063ff209363bdfe8', 'a024b6d1c8ea1628d0893e4e49e73bbc'), ('5a7e7555b6e23c2ed5d473787e28a37f', '9e31c24594a33aea0ebba3699659e657')): assert o_ in body; body = body.replace(o_, n_)
        for bad in ('native apps', 'mobile and desktop', 'deleted the apps', 'Your phone', 'Safari address bar'): assert bad not in body, (key, n, bad)
        head440 = '<div style="width: 440px; height: 956px; position: relative; overflow: hidden; '
        i = s.index(head440); j = s.index('>', i) + 1; e = s.rindex('</div>', 0, s.index('</x-dc>'))
        out = s[:i] + f'<div style="width: {W}px; height: {H}px; position: relative; overflow: hidden; {s[i + len(head440):j - 2]}">' + body + s[e:]
        out = sub(out, '"$preview":{"width":440,"height":956}', f'"$preview":{{"width":{W},"height":{H}}}')
        t = re.search(r'<title>(.*?)</title>', out).group(1); nt = t.replace(f'iPhone 0{n}', f'{st["label"]} 0{pos}'); assert nt != t
        if reels: nt = nt.replace('Facebook', 'Instagram and Facebook')
        out = out.replace(f'<title>{t}</title>', f'<title>{nt}</title>')
        open(f'{root}/c-{key}-0{pos}.dc.html', 'w').write(out); print(f'c-{key}-0{pos}', '|', nt)
