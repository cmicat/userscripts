# Store and Highlight Visited Links

A lightweight, high-performance userscript that remembers the links you visit and highlights them across webpages—even after your browser clears its native history.

## Why Use This Script?

Modern browsers automatically purge browsing history after a set period (for example, 30 days on iOS Safari or 90 days on Chrome), causing `:visited` links to lose their styling.

This script saves a compact, hashed record of visited URLs inside your userscript manager's local storage for every site, so that your visited link highlights persist indefinitely. The URLs saved by this script will not be cleared when clearing browser's history; they will persist until you clear your userscript manager's storage.

---

## Compatibility

1. Desktop (Chrome, Edge, other Chromium-base browsers): [Tampermonkey](https://www.tampermonkey.net/) 
2. iOS/iPadOS (Safari) :[Userscripts](https://apps.apple.com/us/app/userscripts/id1463298887) ("Userscripts" is a userscript manager)
3. Other browsers and userscript managers should also be supported.

## Features

- **Persistent Visited Highlighting:** Keeps visited links styled (`#808080` gray text by default), even after browser history expires or is cleared. This script does not expire stored URLs.
- **Smart Text-Only Styling:** Uses the modern CSS Custom Highlight API (`::highlight`) to color only the visible text inside links—avoiding coloring icons or SVG discoloration.
- **Fast & Memory-Efficient:**
  - Stores compact 22-character Base64 of 128 bit MurmurHash3 hashes instead of raw URLs (~4,654 links per 100 KiB chunk).
  - Uses asynchronous GM APIs (`GM.getValue` / `GM.setValue`). This prevents forcing userscript managers to load unused values in memory in advance. GreaseMonkey and Userscripts support this. Some other userscript managers will still load everything in memory.
- **Multi-Tab & Background Link Support:** Tracks left mouse clicks, middle mouse clicks, one-finger taps, and two-finger taps immediately. Syncs links opened via right mouse clicks or long presses as soon as you switch tabs.
- **Dynamic Page Support:** Uses a debounced `MutationObserver` to handle dynamic pages.

## Privacy

1. All data is saved locally. No data is sent to remote servers.
2. Only hashed URLs are persisted. The full URLs are not persisted in storage.
3. Data is isolated by `<topLevelSite, frameSite>` to avoid cross-site sniffing. While this is not as strict as [Google Chrome's `<topLevelSite, frameOrigin>` partitioning](https://developer.chrome.com/blog/visited-links), [combining with Public Suffix List](https://publicsuffix.org/learn/) and ignoring opaque origins, this data isolation should be good enough for this userscript. Visiting a link on `site-a.com` will highlight that link across `site-a.com` (and its subdomains), rather than leaking to `site-b.com`.

## Known Limitations

- **Single-Page Applications (SPAs):** URL changes triggered purely via JavaScript (`history.pushState` / `replaceState`) without clicking a standard `<a href="...">` link are not tracked.
- **Sandboxed Pages & Local Files:** Pages with opaque origins (such as `file://`, `data:`, or strictly sandboxed iframes) are intentionally skipped.
- **Right mouse clicks and long presses:** Due to browser API limitation, right mouse clicks and long presses can only be tracked indirectly. When visit `site-b.com` from `site-a.com` via these opening methods, the link will not be highlighted.
- **Site compatibility:** This script will override a page's default :visited link style, and the result style might not be optimal.

---

## Customization

### Changing the Highlight Color

By default, visited link text is highlighted in gray (`#808080`). To use a different color (such as purple or red), open the script in your userscript manager and edit `#CSS_FOR_VISITED_LINKS`.
