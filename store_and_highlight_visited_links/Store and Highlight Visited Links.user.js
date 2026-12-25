// ==UserScript==
// @name         Store and Highlight Visited Links
// @namespace    https://github.com/cmicat/userscripts
// @homepageURL  https://github.com/cmicat/userscripts
// @supportURL   https://github.com/cmicat/userscripts
// @version      0.4.0
// @description  Store the hash of visited links in userscript manager's storage, and highlight these links in webpages. The highlighting will survive after browser history erasure, such as erasure caused by browser history retention limit. Compatible with: (1) Desktop Chrome + Tampermonkey (2) iOS Safari + Userscripts ("Userscripts" is a userscript manager)
// @author       cmicat
// @license      MIT
// @match        *://*/*
// @require      https://cdn.jsdelivr.net/npm/murmurhash3js@3.0.1/murmurhash3js.min.js#sha256-4oWrDBOgi4h0gw6nxAfFjaoPFRpLBre24eoCYoqfKvI=
// @require      https://cdn.jsdelivr.net/npm/tldts@7.6.10/dist/index.umd.min.js#sha256-0c++JLvaBS89VgqOUVFBKXERb0OxRWh3pX0bCwYfcyA=
// @grant        GM.getValue
// @grant        GM.setValue
// @run-at       document-start
// @run-in       normal-tabs
// ==/UserScript==

/*
# Imported JS Libraries

- murmurhash3js
    https://github.com/pid/murmurHash3js/
    https://www.npmjs.com/package/murmurhash3js
    https://www.jsdelivr.com/package/npm/murmurhash3js

- tldts
    https://github.com/remusao/tldts
    https://www.npmjs.com/package/tldts
    https://www.jsdelivr.com/package/npm/tldts
 */

(async function () {
    'use strict';

    // Modified from: https://greasyfork.org/en/scripts/596248-universal-visited-link-sync-highlighter

    /*
     * Performance & Storage Architecture Notes:
     *
     * 1. Native Async Storage (GM.getValue / GM.setValue):
     *    - Avoids legacy synchronous GM_* preloading emulation, preventing the extension
     *      from loading the entire database into every tab's memory before script startup.
     *
     * 2. Partitioned Storage (Top-Level Site + Frame Site):
     *    - Isolates storage keys per <topLevelSite, frameSite> pair,
     *      modified from Chrome's :visited link partitioning model.
     *    - Opaque origins ("null", such as sandboxed documents/iframes without allow-same-origin) are skipped.
     *
     * 3. Two-Tier Chunked Storage (100 KiB Cap per Chunk):
     *    - Splits each partition's history into immutable archived chunks and one active chunk.
     *    - Archived chunks are loaded once in parallel on initial page load and cached in
     *      memory; only the active chunk (<= 100 KiB) is synced and rewritten on writes or
     *      tab focus changes.
     *    - Cross-tab write mutexes/queues are intentionally omitted: GM.* APIs lack atomic
     *      compareAndSet, so multi-tab concurrency cannot be strictly guaranteed, and human
     *      click intervals make same-domain write races negligible.
     *
     * 4. Synchronous 128-Bit MurmurHash3 + Packed Base64 Encoding:
     *    - Hashes URLs synchronously via MurmurHash3 (working identically on http:// and
     *      https:// without Web Crypto async/Secure-Context overhead).
     *    - Packs each 16-byte hash into a fixed 22-character unpadded Base64 string and
     *      concatenates entries without JSON delimiters, fitting 4,654 URLs per 100 KiB chunk.
     *    - Hash fragments (#...) are intentionally omitted.
     *
     * 5. O(1) In-Memory Lookups & Targeted DOM Observation:
     *    - Uses JavaScript Sets for O(1) visited-link checks.
     *    - Debounces MutationObserver callbacks (200 ms) and scans only newly added nodes or
     *      mutated `href` attributes rather than re-querying the entire document or polling.
     *    - History API hooks (pushState/replaceState) are intentionally omitted: SPA websites are
     *      not targeted, and standard link clicks are already captured via pointer listeners.
     */

    const DEBUG = false;

    class Hasher {

        // 128-bit (16 bytes) encoded as unpadded Base64 = 22 chars
        static HASH_LEN = 22;

        static #cleanUrl(url) {
            return new URL(url, document.baseURI).toString();
        }

        // Convert 32-char hex MurmurHash3 output (16 bytes) into 22-char unpadded Base64
        static #hex128ToBase64(hex) {
            let binary = '';
            for (let i = 0; i < 32; i += 2) {
                binary += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
            }
            return btoa(binary).slice(0, Hasher.HASH_LEN);
        }

        static hashString(str) {
            const hex = murmurHash3.x86.hash128(str);
            return Hasher.#hex128ToBase64(hex);
        }

        // Synchronously compute 22-char Base64 MurmurHash3 for a URL
        static hashUrl(url) {
            const cleaned = Hasher.#cleanUrl(url);
            return this.hashString(cleaned);
        }
    }

    class PartitionKey {

        /*
         * # Opaque Partition Key Cases (origin === "null")
         * Chrome Behavior: Never stores or highlights `:visited` links if either `topLevelSite` or `frameOrigin`
         * is opaque.
         * This script: Never stores or highlights `custom-visited` links if either `topLevelSite` or `frameSite`
         * is opaque.
         *
         * # Difference of the Partition Key Format between Google Chrome and This Script
         * ## Google Chrome
         * Google Chrome uses (topLevelSite, frameOrigin) as the partition key.
         * ## This Script
         * This script uses (topLevelSite, frameSite) as the partition key. This lessens the data isolation
         * between sites, making links in different subdomains of one site share the visited status.
         * The data isolation is good enough for a visited link tracking userscript:
         * 1. By using Public Suffix List (powered by tldts), most multi-tenant public suffixes are already
         * processed.
         * 2. For public suffixes that are not in the Public Suffix List, if the server sends HTTP header
         * `Content-Security-Policy: sandbox` (without `allow-same-origin`), the topLevelSite and frameSite
         * will be opaque. Therefore, the recording and highlighting will be disabled.
         *
         * # References
         * 1. [Making :visited more private](https://developer.chrome.com/blog/visited-links)
         * 2. [components/visitedlink/common/visitedlink_common.h](https://source.chromium.org/chromium/chromium/src/+/main:components/visitedlink/common/visitedlink_common.h;l=214-223;drc=8a0332eb5414b0ec15fc5d5dbf0cae2abe2b782a)
         * 3. [components/visitedlink/common/visitedlink_common.cc](https://source.chromium.org/chromium/chromium/src/+/main:components/visitedlink/common/visitedlink_common.cc;l=135-163;drc=8a0332eb5414b0ec15fc5d5dbf0cae2abe2b782a)
         * 4. [Explainer: Partitioning :visited links history](https://github.com/explainers-by-googlers/Partitioning-visited-links-history/blob/main/README.md)
         */

        topLevelSite;
        frameSite;

        constructor(topLevelSite, frameSite) {
            this.topLevelSite = topLevelSite;
            this.frameSite = frameSite;
        }

        static readPartitionKey() {
            const topLevelSite = PartitionKey.#getTopLevelSite();
            if (topLevelSite === 'null') {
                /*
                 * When `topLevelSite` is Opaque:
                 *    a) Top-Level Document:
                 *       - Served with HTTP header `Content-Security-Policy: sandbox` (without `allow-same-origin`).
                 *       - Non-network URLs: `data:` URLs, `file://` URLs, or `about:blank` opened with `noopener`.
                 *    b) Inside `<iframe>`:
                 *       - Embedded inside an opaque top-level document (`ancestorOrigins` ends with `"null"`).
                 *       - `<iframe sandbox>` (without `allow-same-origin`): In browser internals, `topLevelSite` stays intact,
                 *         but browsers mask `window.location.ancestorOrigins` entries as `"null"` so it also appears opaque to JS.
                 */
                console.warn("topLevelSite is opaque, skip highlighting");
                return null;
            }

            const frameSite = PartitionKey.#getFrameSite();
            if (frameSite === 'null') {
                /*
                 * When `frameSite` is Opaque:
                 *    a) Top-Level Document:
                 *       - Served with HTTP header `Content-Security-Policy: sandbox` (without `allow-same-origin`).
                 *       - Non-network URLs: `data:` URLs, `file://` URLs, or `about:blank` opened with `noopener`.
                 *    b) Inside `<iframe>`:
                 *       - `<iframe sandbox>` (without `allow-same-origin`), including `<iframe srcdoc sandbox>`.
                 *       - Loaded via a `data:` URL.
                 */
                console.warn("frameSite is opaque, skip highlighting");
                return null;
            }

            return new PartitionKey(topLevelSite, frameSite);
        }

        static #getTopLevelOrigin() {
            if (!isInIframe) {
                // Top level document
                return window.location.origin;
            }

            const ancestors = window.location.ancestorOrigins;
            if (ancestors && ancestors.length > 0) {
                return ancestors[ancestors.length - 1];
            }

            return 'null';
        }

        static #getTopLevelSite() {
            const topLevelOrigin = PartitionKey.#getTopLevelOrigin();
            return PartitionKey.#parseSiteFromOrigin(topLevelOrigin);
        }

        static #getFrameSite() {
            const frameOrigin = window.location.origin;
            return PartitionKey.#parseSiteFromOrigin(frameOrigin);
        }

        static #parseSiteFromOrigin(origin) {
            if (origin === 'null') {
                return 'null';
            }

            const url = new URL(origin);
            url.hostname = PartitionKey.#getBaseDomain(origin);
            return url.toString();
        }

        /**
         * Get base domain from hostname.
         * "www.service.example.com" => "example.com"
         *
         * Currently, public suffixes can be 1-6 levels. This function supports all of them.
         * See:
         * 1. https://publicsuffix.org/learn/
         * 2. https://tld-list.com/tlds-from-a-z
         *
         * Supported hostnames:
         * 1. "localhost"
         * 2. IP addresses: IPv4 & IPv6
         * 3. English domain names
         * 4. Internationalized domain names
         *
         * When input is a domain name, such as case 3 and case 4, the output is called
         * [Registrable domain (eTLD+1)]{@link https://developer.mozilla.org/en-US/docs/Glossary/Registrable_domain}
         */
        static #getBaseDomain(url) {
            const result = tldts.parse(
                url,
                {
                    allowIcannDomains: true,
                    allowPrivateDomains: true,
                    extractHostname: true,
                    validateHostname: true,
                    detectIp: true,
                    detectSpecialUse: false,
                }
            );

            // IP addresses and "localhost" are not DNS domain names, "result.domain" will be null.
            if (result.isIp || result.hostname === "localhost") {
                return result.hostname;
            }

            // The domain is invalid.
            if (result.domain === null) {
                throw new Error(`"${url}" has invalid domain, should not happen.`);
            }

            return result.domain;
        }
    }

    class Storage {

        // 4654 * 22 bytes = 102,388 bytes (~100 KiB)
        static #MAX_CHUNK_ITEMS = 4654;

        #keyPrefix;
        #metaKey;

        // Stores 22-char Base64 hashes
        #archivedSet = new Set();
        // Stores 22-char Base64 hashes
        #activeSet = new Set();
        #activeChunkIndex = 0;

        constructor(partitionKey) {
            // "v" is the shorthand for "visited"
            const combinedKey = `${partitionKey.topLevelSite}|${partitionKey.frameSite}`;
            const hashKey = Hasher.hashString(combinedKey);
            if (DEBUG) {
                GM.setValue(`debug|${hashKey}`, combinedKey);
            }
            this.#keyPrefix = `v|${hashKey}`;
            this.#metaKey = `${this.#keyPrefix}|meta`;
        }

        static async newInstance() {
            const key = PartitionKey.readPartitionKey();
            if (key === null) {
                return null;
            }
            const storage = new Storage(key);
            await storage.syncChunks();
            return storage;
        }

        // Pack Set of 22-char Base64 hashes into a single concatenated string
        static #packHashes(set) {
            return [...set].join('');
        }

        // Unpack concatenated 22-char Base64 string into a target Set
        static #unpackHashes(packedStr, targetSet) {
            if (!packedStr || typeof packedStr !== 'string') return;
            for (let i = 0; i + Hasher.HASH_LEN <= packedStr.length; i += Hasher.HASH_LEN) {
                targetSet.add(packedStr.slice(i, i + Hasher.HASH_LEN));
            }
        }

        async #readActiveIndex() {
            // Do not write meta entry for the first chunk, so we can save some additional space
            // when a site only has one chunk.
            const metaRaw = await GM.getValue(this.#metaKey, '{"activeIndex":0}');
            return JSON.parse(metaRaw).activeIndex || 0;
        }

        // return Promise
        #writeActiveIndex(index) {
            return GM.setValue(this.#metaKey, JSON.stringify({activeIndex: index}));
        }

        #getChunkKey(idx) {
            return `${this.#keyPrefix}|chunk|${idx}`;
        }

        async #readChunk(idx) {
            const chunkKey = this.#getChunkKey(idx);
            // A visited site might have no visited link. In this case, do not store the default value to save space.
            const packed = await GM.getValue(chunkKey, '');

            const set = new Set();
            Storage.#unpackHashes(packed, set);
            return set;
        }

        // return Promise
        #writeChunk(idx, chunkSet) {
            const chunkKey = this.#getChunkKey(idx);
            const serialized = Storage.#packHashes(chunkSet);
            return GM.setValue(chunkKey, serialized);
        }

        // Sync ONLY the chunks for the current partition
        async syncChunks() {
            const latestIndex = await this.#readActiveIndex();

            // Read older chunks
            if (latestIndex > this.#activeChunkIndex) {
                const allPromises = [];
                for (let i = this.#activeChunkIndex; i < latestIndex; i++) {
                    allPromises.push(this.#readChunk(i));
                }

                const allResults = await Promise.all(allPromises);
                allResults.forEach(result => setAddAll(this.#archivedSet, result));

                this.#activeChunkIndex = latestIndex;
            }

            this.#activeSet = await this.#readChunk(this.#activeChunkIndex);
        }

        isHashVisited(hash) {
            return hash !== '' && (this.#activeSet.has(hash) || this.#archivedSet.has(hash));
        }

        // Save 22-char Base64 hash; roll over to a new chunk at 4,654 items (~100 KiB)
        async saveUrl(url) {
            if (shouldIgnoreUrl(url)) {
                return;
            }

            const hash = Hasher.hashUrl(url);
            if (this.isHashVisited(hash)) return;

            await this.syncChunks();
            if (this.isHashVisited(hash)) return;

            if (this.#activeSet.size >= Storage.#MAX_CHUNK_ITEMS) {
                this.#activeSet.forEach(h => this.#archivedSet.add(h));
                this.#activeChunkIndex += 1;
                this.#activeSet = new Set([hash]);
                await this.#writeActiveIndex(this.#activeChunkIndex);
            } else {
                this.#activeSet.add(hash);
            }

            await this.#writeChunk(this.#activeChunkIndex, this.#activeSet);
        }
    }

    class LinkTextHighlighter {
        static #INJECTED_CSS_ID = "universal-visited-style";
        static #CSS_CLASS_NAME = "custom-visited";

        static #CSS_FOR_VISITED_LINKS = `
            ::highlight(${LinkTextHighlighter.#CSS_CLASS_NAME}) {
                color: #808080 !important;
            }
        `;

        // Precompiled regex: matches any visible Unicode character (excludes whitespace and control chars)
        static #HAS_VISIBLE_CHAR_REGEX = /[^\p{White_Space}\p{C}]/u;

        #visitedHighlight = new Highlight();

        // Track already highlighted <a> elements, the hash of the href that they are associated with,
        // and their created Range objects, so stale ranges can be removed if `href` changes dynamically.
        // Map<HTMLAnchorElement, { hash: string, ranges: Range[] }>
        #highlighted = new WeakMap();

        constructor() {
            CSS.highlights.set(LinkTextHighlighter.#CSS_CLASS_NAME, this.#visitedHighlight);
        }

        #clearHighlightForLink(a) {
            const entry = this.#highlighted.get(a);
            if (!entry) return;

            for (let i = 0; i < entry.ranges.length; i++) {
                this.#visitedHighlight.delete(entry.ranges[i]);
            }
            this.#highlighted.delete(a);
        }

        #highlightTextInLink(a) {
            const ranges = [];
            const walker = document.createTreeWalker(
                a,
                NodeFilter.SHOW_TEXT,
                {
                    acceptNode(node) {
                        const parent = node.parentElement;
                        if (!parent) return NodeFilter.FILTER_REJECT;

                        // Skip non-rendered tags
                        const tag = parent.tagName;
                        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') {
                            return NodeFilter.FILTER_REJECT;
                        }

                        // Only accept text nodes containing at least one visible character
                        return LinkTextHighlighter.#HAS_VISIBLE_CHAR_REGEX.test(node.nodeValue)
                            ? NodeFilter.FILTER_ACCEPT
                            : NodeFilter.FILTER_REJECT;
                    }
                }
            );

            let textNode;
            while ((textNode = walker.nextNode())) {
                /*
                It is possible to have this DOM structure:
                `<a><svg></svg><i></i>text</a>`; `<svg></svg>` and `<i></i>` do not have text in them.

                If we set 'custom-visited' on <a> element itself, <svg> and <i> elements will also be highlighted.
                Using CSS highlights API on text range only solves this problem.
                 */
                const range = new Range();
                range.selectNodeContents(textNode);
                this.#visitedHighlight.add(range);
                ranges.push(range);
            }

            return ranges;
        }

        #processLink(a) {
            const currentHref = a.href;
            if (shouldIgnoreUrl(currentHref)) {
                this.#clearHighlightForLink(a);
                return;
            }

            const hash = Hasher.hashUrl(currentHref);
            const existing = this.#highlighted.get(a);

            // Skip if this exact <a> element was already highlighted and its href has not changed
            if (existing && existing.hash === hash) return;

            // Remove stale highlight ranges if the element's href changed
            if (existing) {
                this.#clearHighlightForLink(a);
            }

            if (storage.isHashVisited(hash)) {
                const ranges = this.#highlightTextInLink(a);
                this.#highlighted.set(a, {hash, ranges});
            }
        }

        highlightVisitedLinks(root = document) {
            if (!root || !root.querySelectorAll) return;

            // Check if `root` itself is an <a> element
            if (root.matches && root.matches('a[href]')) {
                this.#processLink(root);
            }

            // Check all descendant <a> elements
            const links = root.querySelectorAll('a[href]');
            for (let i = 0; i < links.length; i++) {
                this.#processLink(links[i]);
            }
        }

        // GreaseMonkey does not have GM.addStyle API, so this is done manually.
        injectCSS() {
            if (document.getElementById(LinkTextHighlighter.#INJECTED_CSS_ID)) return;
            const style = document.createElement('style');
            style.id = LinkTextHighlighter.#INJECTED_CSS_ID;
            style.textContent = LinkTextHighlighter.#CSS_FOR_VISITED_LINKS;
            (document.head || document.documentElement).appendChild(style);
        }
    }

    const isInIframe = window.parent !== window.self;
    const storage = await Storage.newInstance();
    const linkTextHighlighter = new LinkTextHighlighter();

    function setAddAll(targetSet, sourceSet) {
        sourceSet.forEach(element => targetSet.add(element));
    }

    function shouldIgnoreUrl(url) {
        return !url || (!url.startsWith('http:') && !url.startsWith('https:'));
    }

    function listenToPointerEvents() {
        async function handleLinkInteraction(e) {
            const link = e.target.closest('a[href]');

            if (link) {
                await storage.saveUrl(link.href);
                linkTextHighlighter.highlightVisitedLinks(link);
            }
        }

        async function handleLeftMouseClick(e) {
            await handleLinkInteraction(e);
        }

        async function handleMiddleMouseClick(e) {
            if (e.button !== 1) {
                return;
            }

            await handleLinkInteraction(e);
        }

        // Desktop / Mouse / Left click
        // Mobile / Touch / One-finger tap: Open link in foreground tab
        // iOS Safari / Touch / Two-finger tap: Open link in background tab
        window.addEventListener('click', handleLeftMouseClick, true);

        // Desktop / Mouse / Middle click
        // "auxclick" eventType does not send event on Windows Chrome.
        window.addEventListener('mouseup', handleMiddleMouseClick, true);

        /*
         * Right click can be tracked by 'contextmenu', but it is not possible to track whether
         * the user opens the link by clicking the button in the context menu or not.
         * Therefore, we cannot track links opened by right mouse clicks in this webpage directly.
         *
         * Similarly, for iOS Safari, "Long-press / Open in Background" is also not supported directly.
         *
         * The above is indirectly supported by this combination:
         * 1. The new tab calls `saveUrl(window.location.href)` upon document load.
         * 2. When switching tabs/windows, the visited link status will be resynced.
         *   See `listenToTabAndWindowEvents()`.
         */
    }

    function listenToTabAndWindowEvents() {
        async function syncAndHighlight() {
            await storage.syncChunks();
            linkTextHighlighter.highlightVisitedLinks();
        }

        window.addEventListener('focus', syncAndHighlight);
        window.addEventListener('pageshow', syncAndHighlight);
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) {
                syncAndHighlight();
            }
        });
    }

    function registerMutationObserver() {
        // Debounced MutationObserver scanning ONLY newly added nodes and mutated `href` attributes
        let pendingNodes = new Set();
        let debounceTimer = null;

        function processPendingNodes() {
            debounceTimer = null;
            pendingNodes.forEach(node => {
                if (node.isConnected) {
                    linkTextHighlighter.highlightVisitedLinks(node);
                }
            });
            pendingNodes.clear();
        }

        function mutationCallback(mutations) {
            for (let i = 0; i < mutations.length; i++) {
                const mutation = mutations[i];
                if (mutation.type === 'attributes') {
                    pendingNodes.add(mutation.target);
                } else {
                    const added = mutation.addedNodes;
                    for (let j = 0; j < added.length; j++) {
                        if (added[j].nodeType === Node.ELEMENT_NODE) {
                            pendingNodes.add(added[j]);
                        }
                    }
                }
            }

            if (pendingNodes.size > 0 && !debounceTimer) {
                // Use 200ms delay to aggregate multiple updates in one operation.
                debounceTimer = setTimeout(processPendingNodes, 200);
            }
        }

        function initObserver() {
            linkTextHighlighter.injectCSS();
            linkTextHighlighter.highlightVisitedLinks();

            if (document.body) {
                const observer = new MutationObserver(mutationCallback);
                observer.observe(document.body, {
                    childList: true,
                    subtree: true,
                    attributes: true,
                    attributeFilter: ['href']
                });
            }
        }

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', initObserver);
        } else {
            initObserver();
        }
    }

    async function main() {
        if (!storage) {
            return;
        }

        if (!isInIframe) {
            /*
            Save current page if it is not embedded in an <iframe>.
            URL of iframe does not need to be saved, because they are highly unlike to be references in other pages.
            This aligns with browsers' history logic: Browsers only save the top visited page's URL, not every
            embedded iframe's URL.
            For links clicked in iframes, their URLs will still be saved.
             */
            await storage.saveUrl(window.location.href);
        }

        // Capture link interactions
        listenToPointerEvents();

        // Sync active chunk on tab switch/focus
        listenToTabAndWindowEvents();

        // Update link status for dynamically loaded pages
        registerMutationObserver();
    }

    await main();
})();
