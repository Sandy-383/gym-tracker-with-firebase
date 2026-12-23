"""Build every app icon from one source picture.

    python scripts/make-icons.py [resources/icon.png]

The source is a square-ish picture with the artwork on a dark background and a
thin rounded frame near the edge. The frame is faded out and the artwork is
re-centred on a plain background at the size each platform expects:

  Android adaptive icon  launcher shapes (circle, squircle...) crop the outer
                         third, so the artwork stays inside the 66dp safe zone
  Android legacy icons   square and round PNGs for old launchers
  Web / PWA              icons/icon-180 (iPhone), -192, -512, maskable-512, -32
"""
import os
import sys

from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, sys.argv[1] if len(sys.argv) > 1 else 'resources/icon.png')
RES = os.path.join(ROOT, 'android', 'app', 'src', 'main', 'res')
WEB = os.path.join(ROOT, 'icons')

FRAME_INSET = 0.065   # share of the side taken by the frame line + its rounding
FEATHER = 0.035       # soft edge so the cut-out blends into the background


def load_art():
    src = Image.open(SRC).convert('RGB')
    side = min(src.size)
    src = src.crop(((src.width - side) // 2, (src.height - side) // 2,
                    (src.width + side) // 2, (src.height + side) // 2))

    # Background colour: median of a thin ring just inside the frame.
    px = src.load()
    ring = []
    a, b = int(side * 0.09), int(side * 0.11)
    for i in range(a, side - a, 3):
        for j in (a, b, side - a - 1, side - b - 1):
            ring.append(px[i, j]); ring.append(px[j, i])
    bg = tuple(sorted(c[k] for c in ring)[len(ring) // 2] for k in range(3))

    # Artwork = everything inside the frame, with a feathered rounded edge.
    inset = int(side * FRAME_INSET)
    mask = Image.new('L', (side, side), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (inset, inset, side - inset, side - inset), radius=int(side * 0.16), fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(side * FEATHER / 2))
    art = src.convert('RGBA')
    art.putalpha(mask)

    # How far the visible artwork reaches from the centre (for safe-zone sizing).
    lum = src.convert('L').load()
    inside = mask.load()   # ignore anything the fade removes (frame corners)
    c = side / 2
    reach = 0
    for y in range(inset, side - inset, 2):
        for x in range(inset, side - inset, 2):
            if lum[x, y] > 70 and inside[x, y] > 200:
                reach = max(reach, ((x - c) ** 2 + (y - c) ** 2) ** 0.5)
    return art, bg, reach / side


ART, BG, REACH = load_art()


def compose(size, reach, shape='square', radius=0.0):
    """Artwork centred on the background, scaled so its furthest point sits at
    `reach` x size from the centre. shape: square | rounded | circle."""
    big = size * 4   # draw large, then shrink: smoother edges at small sizes
    canvas = Image.new('RGBA', (big, big), BG + (255,))
    art_side = int(big * reach / REACH)
    art = ART.resize((art_side, art_side), Image.LANCZOS)
    off = (big - art_side) // 2
    if off >= 0:
        canvas.alpha_composite(art, (off, off))
    else:   # artwork larger than the canvas: use its middle
        canvas.alpha_composite(art.crop((-off, -off, -off + big, -off + big)))
    if shape != 'square':
        m = Image.new('L', (big, big), 0)
        d = ImageDraw.Draw(m)
        if shape == 'circle':
            d.ellipse((0, 0, big - 1, big - 1), fill=255)
        else:
            d.rounded_rectangle((0, 0, big - 1, big - 1), radius=int(big * radius), fill=255)
        canvas.putalpha(m)
    return canvas.resize((size, size), Image.LANCZOS)


def save(img, *parts):
    path = os.path.join(*parts)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path, optimize=True)
    print('  ' + os.path.relpath(path, ROOT))


DENSITIES = {'ldpi': 0.75, 'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}

print(f'Source {os.path.relpath(SRC, ROOT)}  background #{BG[0]:02x}{BG[1]:02x}{BG[2]:02x}  reach {REACH:.2f}')
for name, k in DENSITIES.items():
    folder = os.path.join(RES, 'mipmap-' + name)
    # Adaptive foreground is 108dp; the launcher shows the middle 72dp and only
    # promises the middle 66dp circle, so the artwork reaches 31% from centre.
    save(compose(round(108 * k), 0.31), folder, 'ic_launcher_foreground.png')
    save(compose(round(48 * k), 0.44, 'rounded', 0.18), folder, 'ic_launcher.png')
    save(compose(round(48 * k), 0.42, 'circle'), folder, 'ic_launcher_round.png')
    stale = os.path.join(folder, 'ic_launcher_background.png')
    if os.path.exists(stale):
        os.remove(stale)   # background is now a plain colour (values/ic_launcher_background.xml)

save(compose(180, 0.44), WEB, 'icon-180.png')          # iPhone rounds the corners itself
save(compose(192, 0.44), WEB, 'icon-192.png')
save(compose(512, 0.44), WEB, 'icon-512.png')
save(compose(512, 0.38), WEB, 'icon-maskable-512.png')  # maskable safe zone: 40% radius
save(compose(32, 0.47, 'rounded', 0.2), WEB, 'icon-32.png')
save(compose(128, 0.47), WEB, 'brand-128.png')          # in-app header + loading screen (CSS rounds it)

with open(os.path.join(RES, 'values', 'ic_launcher_background.xml'), 'w', newline='\n') as f:
    f.write('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
            f'    <color name="ic_launcher_background">#{BG[0]:02X}{BG[1]:02X}{BG[2]:02X}</color>\n</resources>\n')
print('  android/.../values/ic_launcher_background.xml')

# Launch screen (Android 11 and older; 12+ builds its own from the launcher
# icon on windowSplashScreenBackground): the icon centred on the same colour.
for folder in sorted(os.listdir(RES)):
    path = os.path.join(RES, folder, 'splash.png')
    if not folder.startswith('drawable') or not os.path.exists(path):
        continue
    w, h = Image.open(path).size
    splash = Image.new('RGBA', (w, h), BG + (255,))
    icon = compose(int(min(w, h) * 0.34), 0.44, 'rounded', 0.22)
    splash.alpha_composite(icon, ((w - icon.width) // 2, (h - icon.height) // 2))
    save(splash.convert('RGB'), path)
