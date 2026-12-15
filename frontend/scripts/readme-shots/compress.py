#!/usr/bin/env python3
"""Shrink one README screenshot in place: a 256-colour palette PNG.

  compress.py <png> [--webp <out.webp> --width <px>]

libimagequant (through Pillow) keeps the window's accent colours and the
background gradient without visible banding at about a third of the size.
With --webp it also writes a scaled WebP copy (the website's example view).
Exits 3 when Pillow or its libimagequant support is missing; the caller then
keeps the lossless PNG.
"""

import argparse
import sys

try:
    from PIL import Image, features
except ImportError:
    sys.exit(3)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("png")
    parser.add_argument("--webp")
    parser.add_argument("--width", type=int, default=1500)
    args = parser.parse_args()
    if not features.check_feature("libimagequant"):
        sys.exit(3)
    image = Image.open(args.png).convert("RGB")
    if args.webp:
        height = round(image.height * args.width / image.width)
        image.resize((args.width, height), Image.Resampling.LANCZOS).save(args.webp, quality=82, method=6)
    palette = image.quantize(colors=256, method=Image.Quantize.LIBIMAGEQUANT, dither=Image.Dither.FLOYDSTEINBERG)
    palette.save(args.png, optimize=True)


if __name__ == "__main__":
    main()
