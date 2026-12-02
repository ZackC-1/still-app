# Source for the December 2026 store images

This folder holds what is needed to rebuild or change the store images in the folders next to it: the design boards, the pictures they use and the scripts that turn them into store-size files. [`../MANIFEST.md`](../MANIFEST.md) lists every image, its size and where it is uploaded.

## Rebuild every image

Run this from an installed checkout (`pnpm install` provides Playwright). It takes about two minutes and writes all 49 files, with the same folder and file names as the uploaded set, into the folder you name.

```sh
uv run --with pillow python -I docs/release/screenshots/2026-12/source/export.py /path/to/a/new/folder
```

Checked on December 2, 2026: the rebuilt files matched the uploaded files pixel for pixel. Write to a new folder first and compare before replacing anything in the store folders.

## What is here

- `canvas/project/`: the 42 artboards and `canvas.json`, the index of the design canvas they were drawn on. The artboards are the version the store files were made from.
- `canvas/`: the pictures, icons and font those artboards use, saved under their canvas ids. These are the foundational images: screenshots of the supported sites with Still off and on, the Shorts and Reels tiles, the Still menu and the Still icon.
- `export.py`: renders every artboard and writes the store folders.
- `tools/render.mjs`: turns one artboard into a PNG. `export.py` calls it.
- `scripts/`: the scripts that build one set from another. `make_ipad.py` makes the iPad boards from the iPhone boards, `make_store.py` makes the Mac, Chrome and Firefox boards, `make_tile.py` makes the Chrome promo tile and `gen_search.py` lays out the search result image. `split.py` is shared by the others.
- `SPECS.md`: the size rules read from each store on December 1, 2026. Check them again before a new upload.

## What is not here

- The raw, unedited screenshots. Some show real names, photos and posts, so they stay outside this repository. The pictures in `canvas/` are the edited copies, with private details covered or replaced by made-up ones.
- The header video that the `c-header-video` board points to. That board is kept so the canvas index stays whole; `export.py` does not use it.

## Change an image

1. Edit the artboard file in `canvas/project/` (for example `c-iphone-04.dc.html`).
2. If an iPhone frame changed, rebuild the sets made from it: `python3 -I scripts/make_ipad.py canvas/project`, then `python3 -I scripts/make_store.py canvas/project scripts`.
3. Run `export.py` into a new folder and look at the result.
4. Copy the checked files over the store folders and update `MANIFEST.md`.

The header and search boards carry a dashed safe-area guide. `export.py` removes it; do not delete it from the boards.

## Rules for these images

- Never invent a review, a rating or a number inside an image. The quoted review is a real App Store review.
- Faces and pages shown are public accounts’ published content, or the owner’s own feed with names replaced and private details covered. Recheck any new screenshot before it goes into an image.
- Service logos identify the site Still changes and imply no endorsement.
- Say “every supported surface”, never “everywhere”, and never suggest Still works inside the native apps.
