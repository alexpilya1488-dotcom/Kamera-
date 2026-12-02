"""Генерирует все иконки из логотипа: веб (PWA) и Android (android-res/).
Запуск: python3 tools/make-icons.py путь/к/логотипу.png  (PNG с прозрачным фоном)
"""
import os, sys
from PIL import Image, ImageDraw, ImageFilter

SRC = sys.argv[1]
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, 'www/assets/icons')
RES = os.path.join(ROOT, 'android-res')
BG_IN, BG_OUT = (74, 30, 38), (20, 12, 16)   # тёплое свечение -> тёмно-сливовый

def clean(im):
    """Убираем полупрозрачную «дымку» вокруг логотипа и обрезаем по контуру."""
    im = im.convert('RGBA')
    a = im.getchannel('A').point(lambda v: 0 if v < 90 else (255 if v > 200 else v))
    a = a.filter(ImageFilter.MinFilter(3)).filter(ImageFilter.GaussianBlur(0.6))
    im.putalpha(a)
    return im.crop(a.getbbox())

def glow_bg(w, h):
    bg = Image.new('RGB', (w, h), BG_OUT)
    g = Image.new('L', (w, h), 0)
    r = int(max(w, h) * .55)
    ImageDraw.Draw(g).ellipse((w/2 - r, h/2 - r, w/2 + r, h/2 + r), fill=255)
    g = g.filter(ImageFilter.GaussianBlur(r * .45))
    bg.paste(Image.new('RGB', (w, h), BG_IN), (0, 0), g)
    return bg

def place(canvas, logo, frac):
    w, h = canvas.size
    s = frac * min(w, h) / max(logo.size)
    lg = logo.resize((max(1, round(logo.width * s)), max(1, round(logo.height * s))), Image.LANCZOS)
    canvas.paste(lg, ((w - lg.width) // 2, (h - lg.height) // 2), lg)
    return canvas

def rounded(im, radius_frac=.22):
    m = Image.new('L', im.size, 0)
    ImageDraw.Draw(m).rounded_rectangle((0, 0, im.width - 1, im.height - 1), radius=int(im.width * radius_frac), fill=255)
    out = im.convert('RGBA'); out.putalpha(m); return out

def circle(im):
    m = Image.new('L', im.size, 0)
    ImageDraw.Draw(m).ellipse((0, 0, im.width - 1, im.height - 1), fill=255)
    out = im.convert('RGBA'); out.putalpha(m); return out

def save(im, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    im.save(path, optimize=True)

logo = clean(Image.open(SRC))

# ---- веб ----
lg = logo.copy(); lg.thumbnail((720, 720), Image.LANCZOS)
os.makedirs(WEB, exist_ok=True); lg.save(f'{WEB}/logo.webp', 'WEBP', quality=88, method=6)
for n in (192, 512):
    save(rounded(place(glow_bg(n, n), logo, .76)), f'{WEB}/icon-{n}.png')
    save(place(glow_bg(n, n), logo, .58), f'{WEB}/maskable-{n}.png')   # безопасная зона 80%
save(place(glow_bg(180, 180), logo, .74), f'{WEB}/apple-touch-icon.png')
save(rounded(place(glow_bg(64, 64), logo, .86)), f'{WEB}/favicon.png')

# ---- Android ----
dens = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}
for d, k in dens.items():
    n = round(48 * k)
    save(rounded(place(glow_bg(n, n), logo, .78), .18), f'{RES}/mipmap-{d}/ic_launcher.png')
    save(circle(place(glow_bg(n, n), logo, .68)), f'{RES}/mipmap-{d}/ic_launcher_round.png')
    f = round(108 * k)   # адаптивная иконка: видимая часть ~66dp из 108dp
    save(place(Image.new('RGBA', (f, f), (0, 0, 0, 0)), logo, .56), f'{RES}/mipmap-{d}/ic_launcher_foreground.png')
splash = {'mdpi': (320, 480), 'hdpi': (480, 800), 'xhdpi': (720, 1280), 'xxhdpi': (960, 1600), 'xxxhdpi': (1280, 1920)}
for d, (w, h) in splash.items():
    save(place(glow_bg(w, h), logo, .5), f'{RES}/drawable-port-{d}/splash.png')
    save(place(glow_bg(h, w), logo, .5), f'{RES}/drawable-land-{d}/splash.png')
save(place(glow_bg(480, 320), logo, .5), f'{RES}/drawable/splash.png')
os.makedirs(f'{RES}/values', exist_ok=True)
open(f'{RES}/values/ic_launcher_background.xml', 'w').write(
    '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#4A1E26</color>\n</resources>\n')
print('ok')
