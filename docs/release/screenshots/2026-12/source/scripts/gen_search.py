"""Search result image, rebuilt 2 Dec: words and phone fill Apple's art safe area (542 x 258 at 209,191 on the
960 x 640 board = 2168 x 1030 at 836,765), supporting tiles fill the rest of the frame. Usage: gen_search.py <project dir>"""
import sys, re
P = sys.argv[1]; f = f'{P}/c-search.dc.html'; s = open(f, encoding='utf-8').read()
a = s.index('<div style="width: 960px'); b = s.index('</x-dc>')
ICON = dict(ig='7a2083eb3a725d429b0dacb1b3d6c0cc', yt='0368f36122604974fd1fc1fdd68952a7', fb='2a40231751e4e7d8a1eb69c145312e7a', tt='c2c00892dca0c8626f1415c0101b5d85')
SH = '<svg width="{n}" height="{n}" viewBox="0 0 24 24" fill="#ffffff" aria-hidden="true"><path d="M7 4l12 8-12 8z"></path></svg>'
RE = '<svg width="{n}" height="{n}" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"></rect><path d="M3 9h18M9 3l3 6M15 3l3 6"></path><path d="M10.5 12.5v5l4.5-2.5z" fill="#ffffff"></path></svg>'
KIND = dict(
    yt=dict(bg='#1c1c1c', label='Shorts', pill='background: #ff0033; letter-spacing: 0.01em;', svg=SH, alt='A real YouTube Short, removed by Still'),
    ig=dict(bg='#0c1014', label='Reels', pill='background: linear-gradient(90deg, #f9a03f 0%, #e1306c 55%, #a531c9 100%);', svg=RE, alt='A real Instagram Reel, removed by Still', bar='717a80f90932a67566af1e90ee0cc836', site='instagram.com'),
    fb=dict(bg='#ffffff', label='Reels', pill='background: #1877f2;', svg=RE, alt='A real Facebook Reel, removed by Still', bar='687291deb77be4467eefd2bbc2b09682', site='facebook.com'))
def tile(kind, asset, x, y, w, rot, z=4, dim=1.0):
    k = KIND[kind]; h = round(w * 1.81); ih = round(w * 1.5); pw = w - 10; ph = round(pw * 0.2475, 1); fs = max(9, round(w * 0.11)); r = round(w * 0.13)
    if kind == 'yt': bar = f'<img src="/_blob/7adc0d2d50fd6acd7ee9cfe79bf6faee" alt="Safari address bar showing youtube.com" style="position: absolute; left: 5px; top: {ih + 4}px; width: {pw}px; height: {ph}px;">'
    else: bar = (f'<div style="position: absolute; left: 5px; top: {ih + 4}px; width: {pw}px; height: {ph}px; border-radius: {round(ph / 2, 1)}px; overflow: hidden;"><img src="/_blob/{k["bar"]}" alt="Safari address bar showing {k["site"]}" '
                 f'style="position: absolute; left: {round(-0.3667 * pw, 1)}px; top: {round(-3.3986 * pw, 1)}px; width: {round(1.7347 * pw, 1)}px; height: {round(3.772 * pw, 1)}px;"></div>')
    bs = round(w * 0.42); op = '' if dim == 1 else f' filter: brightness({dim});'
    t = (f'<div style="position: absolute; left: {x}px; top: {y}px; width: {w}px; height: {h}px; border-radius: {r}px; overflow: hidden; background: {k["bg"]}; box-shadow: 0 24px 48px rgba(2,6,30,0.6), inset 0 0 0 1px rgba(255,255,255,0.18); transform: rotate({rot}deg); z-index: {z};{op}">'
         f'<img src="/_blob/{asset}" alt="{k["alt"]}" style="position: absolute; left: 0; top: 0; width: {w}px; height: {ih}px; object-fit: cover;"><div style="position: absolute; left: 0; right: 0; top: 0; height: {round(w * 0.45)}px; background: linear-gradient(180deg, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0) 100%);"></div>'
         f'<div style="position: absolute; left: 6px; top: 6px; display: flex; align-items: center; gap: 3px; padding: 3px 7px 3px 5px; border-radius: 999px; font-size: {fs}px; font-weight: 800; color: #ffffff; box-shadow: 0 4px 10px rgba(0,0,0,0.35); {k["pill"]}">{k["svg"].format(n=fs + 1)}{k["label"]}</div>{bar}</div>')
    t += (f'<div style="position: absolute; left: {round(x + w / 2 - bs / 2)}px; top: {round(y + ih / 2 - bs / 2)}px; width: {bs}px; height: {bs}px; border-radius: 50%; background: #e5243b; box-shadow: 0 10px 24px rgba(2,6,30,0.5), 0 0 0 2px rgba(255,255,255,0.9); display: grid; place-items: center; z-index: {z + 1};">'
          f'<svg width="{round(bs * 0.47)}" height="{round(bs * 0.47)}" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg></div>')
    return t
def ring(x, y, d): return f'<div style="position: absolute; left: {x}px; top: {y}px; width: {d}px; height: {d}px; border-radius: 50%; border: 1.5px solid rgba(141,160,255,0.6); box-shadow: 0 0 60px rgba(90,116,255,0.55), inset 0 0 60px rgba(90,116,255,0.3);"></div>'
PW = 206; PH = round(PW * 334 / 160); PX, PY = 538, 105; k = PW / 160
o = '<div style="width: 960px; height: 640px; position: relative; overflow: hidden; background: radial-gradient(90% 100% at 64% 100%, #2238b8 0%, #101a5c 45%, #060a1c 100%); color: #ffffff; font-family: InterVariable, system-ui, sans-serif;">\n'
o += ring(250, 330, 900)
# words: fill the left of the safe area
o += ('<div style="position: absolute; left: 221px; top: 201px; width: 330px; z-index: 6;"><p style="margin: 0; font-size: 58px; line-height: 1.0; letter-spacing: -0.05em; font-weight: 800; white-space: nowrap;">Shorts and<br>Reels, <span style="color: #8da0ff;">gone</span></p>'
      '<p style="margin: 14px 0 0; font-size: 20px; line-height: 1.25; font-weight: 600; color: rgba(238,241,250,0.94);">You deleted the apps.<br>Still covers the browser</p>'
      '<div style="margin-top: 15px; display: flex; align-items: center; gap: 10px;">' + ''.join(f'<img src="/_blob/{ICON[i]}" alt="" style="width: 32px; height: 32px;">' for i in ('ig', 'yt', 'fb', 'tt')) + '</div></div>')
# phone: the focal image, centered on the safe area's height, bleeding above and below it
o += (f'<div style="position: absolute; left: {PX - 60}px; top: {PY + 40}px; width: {PW + 120}px; height: {PH - 80}px; border-radius: 50%; background: radial-gradient(ellipse, rgba(90,116,255,0.45) 0%, rgba(90,116,255,0) 66%); z-index: 2;"></div>'
      f'<div style="position: absolute; left: {PX}px; top: {PY}px; width: {PW}px; height: {PH}px; perspective: 1500px; z-index: 3;"><div style="width: {PW}px; height: {PH}px; box-sizing: border-box; padding: 5px; border-radius: {round(31 * k)}px; background: linear-gradient(145deg, #e4ecf5 0%, #a7b9cc 32%, #f1f5f9 52%, #8ea2b7 78%, #c9d6e3 100%); box-shadow: 0 50px 90px rgba(0,0,0,0.6), inset 0 0 0 1px rgba(255,255,255,0.35); transform: rotateY(-16deg) rotateX(6deg) rotateZ(4deg);">'
      f'<div style="width: 100%; height: 100%; box-sizing: border-box; padding: 3px; border-radius: {round(27 * k)}px; background: #05070d;"><div style="width: 100%; height: 100%; border-radius: {round(25 * k) - 2}px; overflow: hidden; background: #ffffff; position: relative;">'
      f'<img src="/_blob/96e569544e7ac1f4188f3173b5445aa8" alt="YouTube search in Safari with Still on: regular videos only" style="position: absolute; left: 0; top: 0; width: 100%; height: 100%; object-fit: cover;"><div style="position: absolute; top: 8px; left: 50%; margin-left: -21px; width: 42px; height: 13px; border-radius: 7px; background: #000000;"></div></div></div></div></div>')
o += ('<div style="position: absolute; left: 492px; top: 392px; width: 214px; box-sizing: border-box; padding: 13px 15px; background: #2a47e8; color: #ffffff; border-radius: 18px; box-shadow: 0 26px 50px rgba(2,6,30,0.6); display: flex; align-items: center; justify-content: space-between; z-index: 7;"><p style="margin: 0; font-size: 17px; font-weight: 700; letter-spacing: -0.01em;">Still is active</p>'
      '<div style="width: 42px; height: 25px; border-radius: 12.5px; background: rgba(255,255,255,0.95); position: relative; flex-shrink: 0;"><div style="position: absolute; top: 3px; right: 3px; width: 19px; height: 19px; border-radius: 50%; background: #2a47e8;"></div></div></div>')
# thrown-off tiles: outside the safe area, big near the phone, smaller toward the edges
T = [('yt', 'e8a565d42664a542eb3b96a4d036c66b', 772, 40, 128, 15, 4, 1), ('ig', '6a81b6a0138feac6e0332e07bc3b188b', 806, 318, 118, -11, 4, 1), ('yt', '7c11376eb56f4cf279787acdb181951d', 754, 486, 80, 9, 3, 1),
     ('fb', '27bfdf127f86a782063ff209363bdfe8', 52, 388, 112, 10, 4, 1), ('ig', '49b0d19f8d1471ca314e9ac3e226fbfa', 44, 48, 100, -13, 4, 1), ('yt', '7f2da9bec756d5ccbc395958270ebc2b', 338, 478, 84, -7, 2, 0.8), ('fb', '27bfdf127f86a782063ff209363bdfe8', 0, 0, 0, 0, 0, 0)]
for t in T[:6]: o += tile(*t)
o += '<div style="position: absolute; left: 209px; top: 191px; width: 542px; height: 258px; box-sizing: border-box; border: 1px dashed rgba(255,255,255,0.55); border-radius: 4px; pointer-events: none; z-index: 9;"></div><p style="position: absolute; left: 209px; top: 176px; margin: 0; font-size: 8px; letter-spacing: 0.04em; color: rgba(255,255,255,0.6); z-index: 9;">Safe area guide · remove before export</p>\n</div>\n'
open(f, 'w', encoding='utf-8').write(s[:a] + o + s[b:])
