# Store image specs, checked 1 Dec 2026

Each line was read from the store's own documentation on 1 Dec 2026. Check again before the final render.

## Apple screenshots
Source: https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications

- Up to 10 per device size, .jpeg, .jpg or .png, no alpha channel or transparency.
- iPhone, large display: 1320 x 2868 is accepted (also 1290 x 2796 and 1260 x 2736). The canvas frames are 440 x 956 and export at 3x to 1320 x 2868.
- iPhone, medium display: 1206 x 2622 or 1179 x 2556. Apple's page now names this size as the required one ("at least one screenshot for iPhone with Dynamic Island (medium display)"), and says larger sets are scaled down when a size is missing. Render both 1320 x 2868 and 1206 x 2622 so either slot can be filled. The two shapes differ by under 2 pixels in height.
- iPad 13-inch: 2064 x 2752 (or 2048 x 2732). Required because Still runs on iPad.
- Mac: 2880 x 1800 (16:10; 1280 x 800, 1440 x 900 and 2560 x 1600 also accepted).
- New: iPhone Duo screenshots become required in April 2027 only for apps built with the iOS 27.1 SDK or later. Not needed for this set.

## Apple header and search image
Source: https://developer.apple.com/help/app-store-connect/reference/app-information/creative-assets-specifications/

- Product page header image: exactly 3840 x 1646 (21:9), .png, no alpha. Art safe area 1646 x 661 at x 1097, y 493. The dashed guide on the canvas board (drawn at one quarter size) matches this.
- Product page header video: 3840 x 1646, 30 or 60 fps, 5 to 30 seconds, .mov, .m4v or .mp4. Muted by default, loops.
- Search results image: 3:2, from 1920 x 1280 to 3840 x 2560, .jpeg, .jpg or .png, no alpha. Art safe area at full size 2168 x 1030 at x 836, y 765. The canvas guide matches.
- One search image and one header per language.

## Chrome Web Store
Source: https://developer.chrome.com/docs/webstore/images

- Screenshots: 1280 x 800 (or 640 x 400), at least 1 and at most 5, square corners, no padding.
- Small promo tile: 440 x 280. Marquee: 1400 x 560 (only needed to be featured in the marquee).
- Promo tiles: Google asks for little or no text, saturated color, edges that hold on a light gray page, and a design that still reads at half size. A plain screenshot is not wanted there.

## Firefox Add-ons
Source: https://extensionworkshop.com/documentation/develop/create-an-appealing-listing/

- Screenshots: 1280 x 800 recommended (the largest size shown); other sizes should keep 1.6:1. No fixed limit on the count.
- One set of images for all languages; the captions can be translated. Mozilla recommends keeping words out of the images and putting them in the captions.
