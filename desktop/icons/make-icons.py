"""Generates the DeepSeek Agent desktop icons from the official DeepSeek logo.

Source logo: https://github.com/deepseek-ai.png (avatar of DeepSeek's official GitHub organization).
Usage: python -I make-icons.py <logo.png> <upstream icons/prod dir> <output dir>
Requires Pillow. Every PNG in the upstream icon folder is recreated at the same size, plus a
multi-resolution icon.ico. The result is committed in desktop/icons/prod and copied over the
upstream icons by desktop/build-desktop.ps1.
"""
import sys
from pathlib import Path
from PIL import Image, ImageDraw

logo_path, upstream, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)

BASE = 1024
logo = Image.open(logo_path).convert("RGBA")
# The avatar has a white background with ~12% margin; scale it to fill the tile nicely.
logo = logo.resize((int(BASE * 0.98), int(BASE * 0.98)), Image.LANCZOS)

tile = Image.new("RGBA", (BASE, BASE), (0, 0, 0, 0))
mask = Image.new("L", (BASE, BASE), 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, BASE - 1, BASE - 1], radius=int(BASE * 0.22), fill=255)
background = Image.new("RGBA", (BASE, BASE), (255, 255, 255, 255))
offset = (BASE - logo.width) // 2
background.alpha_composite(logo, (offset, offset))
tile.paste(background, (0, 0), mask)

for png in sorted(upstream.glob("*.png")):
    with Image.open(png) as ref:
        size = ref.size
    tile.resize(size, Image.LANCZOS).save(out / png.name)
    print(f"{png.name} {size[0]}x{size[1]}")

tile.resize((256, 256), Image.LANCZOS).save(
    out / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
)
print("icon.ico")
