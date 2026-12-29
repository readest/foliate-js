import 'construct-style-sheets-polyfill'
import { Loupe } from './loupe.js'

const parseViewport = str => str
    ?.split(/[,;\s]/) // NOTE: technically, only the comma is valid
    ?.filter(x => x)
    ?.map(x => x.split('=').map(x => x.trim()))

// A bitmap spine item is loaded as the browser's own image document, whose
// synthetic meta (`width=device-width, minimum-scale=0.1`) has no page size,
// and some comic converters write `width=(None, None), height=(None, None)`;
// only a numeric width and height describe a fixed page
const getPageSize = str => {
    const props = Object.fromEntries(parseViewport(str) ?? [])
    if (parseFloat(props.width) > 0 && parseFloat(props.height) > 0) return props
}

const getImageSize = async src => {
    const img = new Image()
    img.src = src
    await img.decode().catch(() => {})
    return { width: img.naturalWidth, height: img.naturalHeight }
}

export const getViewport = async (doc, viewport) => {
    // use `viewBox` for SVG
    if (doc.documentElement.localName === 'svg') {
        const [, , width, height] = doc.documentElement
            .getAttribute('viewBox')?.split(/\s/) ?? []
        return { width, height }
    }

    // get `viewport` `meta` element
    const meta = getPageSize(doc.querySelector('meta[name="viewport"]')
        ?.getAttribute('content'))
    if (meta) return meta

    // fallback to book's viewport
    if (typeof viewport === 'string') {
        const size = getPageSize(viewport)
        if (size) return size
    } else if (viewport?.width && viewport.height) return viewport

    // if no viewport (possibly with image directly in spine), get image size
    const img = doc.querySelector('img')
    if (img) return { width: img.naturalWidth, height: img.naturalHeight }

    // an SVG <image> without width and height is laid out at the image's own
    // size, which is not known yet when the document's load event fires
    const image = doc.querySelector('svg image')
    const src = image?.getAttribute('href') ?? image?.getAttribute('xlink:href')
    if (src) {
        const { width, height } = await getImageSize(src)
        if (width > 0 && height > 0) return { width, height }
    }

    // just show *something*, i guess...
    console.warn(new Error('Missing viewport properties'))
    return { width: 1000, height: 2000 }
}

const isWebKit = /AppleWebKit(?!.*Chrome)/.test(navigator.userAgent)

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

export const captureScrollModeAnchor = (pages, scrollPos, fallbackIndex = -1) => {
    const fallbackPage = pages.find(page => page.index === fallbackIndex)
    // The page at the position, or the next one when the position sits in the
    // gap before it, or a fraction of a pixel short of its start once Android
    // WebView rounds a jump's offset to device pixels. Falling back to the
    // reader's page there moved the reader a page on every page load
    // (readest #8358). The offset before a page is kept as a negative
    // fraction of it, so it restores in place while the page keeps its size.
    const currentPage = pages.find(page =>
        page.size > 0 && scrollPos < page.start + page.size)
        ?? fallbackPage
        ?? pages.find(page => page.size > 0)

    if (!currentPage) return null
    return {
        index: currentPage.index,
        fraction: currentPage.size > 0
            ? Math.min((scrollPos - currentPage.start) / currentPage.size, 1)
            : 0,
        scrollPos,
    }
}

export const restoreScrollModeAnchor = (pages, anchor, maxScrollPos) => {
    if (!anchor) return 0
    const page = pages.find(candidate => candidate.index === anchor.index)
    if (!page || page.size <= 0) return clamp(anchor.scrollPos, 0, maxScrollPos)
    return clamp(page.start + page.size * anchor.fraction, 0, maxScrollPos)
}

export const scrollGapToCss = (value) => {
    const n = parseFloat(value)
    return Number.isFinite(n) && n >= 0 ? `${n}px` : null
}

// Where each scroll-mode page sits along the strip. Only the pages near the
// viewport are in the DOM: one placeholder per page made every frame cost time
// in proportion to the page count on WebKit, and a 2752-page PDF scrolled at a
// few frames a second on iOS. The offsets are computed instead, the way a flex
// column lays them out: a `gap` margin on both sides of every page, each page
// after the first pulled `overlap` onto the one before it.
export const layoutScrollPages = ({ sizes, gap, overlap }) => {
    const starts = []
    let pos = gap
    for (const size of sizes) {
        starts.push(pos)
        pos += size + 2 * gap - overlap
    }
    return { starts, sizes, total: sizes.length ? pos - gap + overlap : 0 }
}

// Indices [from, to) of the pages overlapping the span [lo, hi) of the strip.
export const findScrollPageRange = ({ starts, sizes }, lo, hi) => {
    const first = test => {
        let a = 0, b = starts.length
        while (a < b) {
            const mid = (a + b) >> 1
            if (test(mid)) b = mid
            else a = mid + 1
        }
        return a
    }
    return [first(i => starts[i] + sizes[i] > lo), first(i => starts[i] >= hi)]
}

// Decide which scroll-mode pages to begin loading and which to evict, given the
// reader's current page and each page's load state. `visible` is set by
// #updateScrollWindow (true while the page sits within the widened preload
// margin). Visible idle pages closest to the reader load first, bounded by how
// many loads may run at once; loaded pages farthest from the reader are evicted
// once over the in-memory cap, but a visible page is never torn out from under
// the reader. Prioritising the nearest page and bounding concurrency keeps a
// fast fling from kicking off a full-resolution canvas render for every page it
// flies past — that thrashes the main thread and spikes WebView memory
// (readest#4795), the same pressure the PDF range-read throttle guards against
// (readest#3470).
export const planScrollModePages = ({
    pages, currentIndex, maxLoaded, maxConcurrent, loadingCount,
}) => {
    const dist = page => Math.abs(page.index - currentIndex)

    const budget = Math.max(0, maxConcurrent - loadingCount)
    const load = budget === 0 ? [] : pages
        .filter(page => page.visible && page.state === 'idle')
        .sort((a, b) => dist(a) - dist(b))
        .slice(0, budget)
        .map(page => page.index)

    const loaded = pages.filter(page => page.state === 'loaded')
    const evict = loaded.length <= maxLoaded ? [] : loaded
        .filter(page => !page.visible)
        .sort((a, b) => dist(b) - dist(a))
        .slice(0, loaded.length - maxLoaded)
        .map(page => page.index)

    return { load, evict }
}

// Where a pinch puts the start edge of the pages along one axis, in view
// coordinates. What was at `from` when the pinch began stays under the fingers,
// now at `to`, as far as the committed layout can scroll. Pages that fit the
// view have nowhere to go: `rest` is the share of the spare room the layout
// leaves before them.
export const computePinchStart = ({ start, size, view, ratio, from, to, rest = 0.5 }) => {
    const room = view - size * ratio
    return room >= 0 ? room * rest : clamp(to - (from - start) * ratio, room, 0)
}

// Whether pages of `size` overflow a client box of `box`, the rounded size they
// were fitted to: pages that fill it can add up to a fraction over it.
const overflows = (size, box) => Math.round(size) > box

// Scroll offsets to apply to the host (`overflow:auto`) after rendering a
// paginated page. Horizontal is re-centered so the page sits in the middle of
// the viewport, unless the horizontal pan lock is on: there the offset the
// reader panned to is carried over, so a zoomed page whose side margins are
// cropped out of view stays cropped across page turns (#5976). Vertical is
// reset to the top only on a page turn: a tall fit-width page overflows the
// host vertically, and without the reset the freshly-shown page inherits the
// previous page's offset and opens scrolled to the bottom (#4683). Plain
// re-renders (resize, zoom, theme) keep the reader's current vertical position
// within the page.
export const computePaginatedScroll = ({
    elementWidth, containerWidth, scrollTop, scrollLeft, pageTurn, lockPanX,
}) => ({
    scrollLeft: lockPanX ? scrollLeft : (elementWidth - containerWidth) / 2,
    scrollTop: pageTurn ? 0 : scrollTop,
})

// Translate a vertical wheel tick into a horizontal scroll delta for
// horizontal scroll mode (pdf.js behavior, readest#4995). Returns null when
// the tick belongs to native scrolling instead: vertical mode, pinch zoom
// (ctrl+wheel), horizontal-dominant trackpad pans, or a strip with vertical
// overflow to consume (a zoomed page pans vertically first). Translating is
// safe with respect to the readest#4727 double-scroll: with no vertical
// overflow the browser cannot natively consume a vertical delta, so the
// translated scroll cannot stack on a native one.
export const computeScrollWheelDelta = ({
    deltaX, deltaY, ctrlKey, horizontal, rtl, verticalOverflow,
}) => {
    if (!horizontal || ctrlKey || verticalOverflow) return null
    if (Math.abs(deltaY) <= Math.abs(deltaX)) return null
    return { left: rtl ? -deltaY : deltaY }
}

// Visual shift (CSS px) to apply to the right page of a two-page spread to hide
// the one-pixel white spine seam (#4857). The two page iframes are independent
// compositor layers, each scaled by a (usually non-integer) factor. At a
// fractional devicePixelRatio the spine between them lands on a fractional
// device pixel, so each layer's edge there is anti-aliased against transparency
// and the reader background bleeds through as a thin white seam. Pulling the
// top-most (right) page onto the left by exactly one device pixel makes each
// soft edge sit over the neighbour's opaque content instead of the background.
// Returns 0 for layouts with no touching spine (single/centred/portrait page or
// a blank-padded slot). The pages stay adjacent at every zoom, so the overlap
// applies at sub-100% zoom too.
export const computeSpreadSpineOverlap = ({
    center = false, portrait = false, leftBlank = false, rightBlank = false,
    devicePixelRatio = 1,
} = {}) => {
    if (center || portrait || leftBlank || rightBlank) return 0
    return -1 / (devicePixelRatio || 1)
}

// Overlap (CSS px) between neighbouring scroll-mode pages, the scroll-flow
// counterpart of `computeSpreadSpineOverlap` (readest#6484). With a zero gap
// (Webtoon Mode) each zoomed page is a scaled compositor layer whose edge lands
// on a fractional device pixel and is anti-aliased against transparency, so the
// scroll background shows through as a thin line between the images. Pulling
// every page onto the previous one puts each soft edge over the neighbour's
// opaque content. It takes two device pixels: at a fractional
// devicePixelRatio the resampled edge can be soft across two rows. Pages with
// a gap between them never touch.
export const computeScrollPageOverlap = ({ gap = 4, devicePixelRatio = 1 } = {}) =>
    gap === 0 ? 2 / (devicePixelRatio || 1) : 0

// Page columns the reader cell is showing, for the captured page curl
// (readest#6239). Two means the curl turns just the outer page as a leaf hinged
// at the spine (readest#6106): the shader reflects that leaf about the cell's
// horizontal centre, which is where the spine actually is, because
// `computeSpreadInlineMargins` pushes both pages together and centres the pair.
// Every other shape — a centred page, the lone page portrait shows, a
// blank-padded slot, a spread that has not been laid out yet, scroll mode —
// has no spine to hinge on and curls as one sheet — hence the `true` blank
// defaults, which make a spread nobody has laid out yet report one column. This
// is deliberately the same notion of "spread" as `computeSpreadSpineOverlap`.
export const computeSpreadColumnCount = ({
    center = false, portrait = false, scrolled = false,
    leftBlank = true, rightBlank = true,
} = {}) => center || portrait || scrolled || leftBlank || rightBlank ? 1 : 2

// Inline margins for the two pages of a spread. In landscape both pages are
// shown and pushed together at the spine: the left page hugs the right edge
// (`margin-inline-start: auto`) and the right page hugs the left edge
// (`margin-inline-end: auto`), so the pair sits centred. In portrait only one
// page of the spread is shown; a one-sided auto margin would strand that lone
// page in one half of the viewport whenever it is narrower than the viewport
// (readest#4984), so both margins are auto to centre it. Both inline margins are
// always set explicitly (the opposite side cleared to '') so a re-render after
// an orientation change fully overwrites the previous layout's margins — frames
// are re-styled in place, not recreated, on rotation.
export const computeSpreadInlineMargins = (portrait) => portrait
    ? {
        left: { marginInlineStart: 'auto', marginInlineEnd: 'auto' },
        right: { marginInlineStart: 'auto', marginInlineEnd: 'auto' },
    }
    : {
        left: { marginInlineStart: 'auto', marginInlineEnd: '' },
        right: { marginInlineStart: '', marginInlineEnd: 'auto' },
    }

// A loupe over a PDF page copies only the part it shows, off the canvases on
// screen: the page's whole bitmap can take tens of megabytes. The reader's
// colors for a page go by this id.
const buildCanvasCopy = doc => {
    const layer = doc.createElement('div')
    layer.id = 'canvas'
    layer.style.position = 'absolute'
    const canvas = doc.createElement('canvas')
    canvas.style.cssText = 'display: block; width: 100%; height: 100%'
    layer.append(canvas)
    return layer
}
const drawCanvasCopy = (page, layer, { left, top, width, height, zoom }) => {
    Object.assign(layer.style, {
        left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`,
    })
    const canvas = layer.firstChild
    canvas.width = Math.ceil(width * zoom * devicePixelRatio)
    canvas.height = Math.ceil(height * zoom * devicePixelRatio)
    const context = canvas.getContext('2d')
    context.scale(canvas.width / width, canvas.height / height)
    // The sharper copy of what is on screen comes after the page, and covers it
    for (const source of page.querySelectorAll('canvas')) {
        const rect = source.getBoundingClientRect()
        if (source.width && source.height) context.drawImage(source,
            rect.left - left, rect.top - top, rect.width, rect.height)
    }
}

// Align the SVG overlayer's coord system with the iframe's unscaled content.
// When the iframe is visually scaled via CSS transform (non-PDF path),
// getClientRects() inside the iframe returns positions in the iframe's native
// coord system, so the SVG must use a matching viewBox to scale rects to the
// on-screen size. PDFs re-render their text layer at scale via onZoom, so
// rects are already in scaled coords and no viewBox is needed.
export const applyOverlayerViewBox = (frame, overlayer) => {
    if (!overlayer?.element) return
    const el = overlayer.element
    if (frame?.onZoom) {
        el.removeAttribute('viewBox')
        el.removeAttribute('preserveAspectRatio')
    } else {
        const w = frame?.width ?? frame?.vpWidth
        const h = frame?.height ?? frame?.vpHeight
        if (w && h) {
            el.setAttribute('viewBox', `0 0 ${w} ${h}`)
            el.setAttribute('preserveAspectRatio', 'none')
        }
    }
}

export class FixedLayout extends HTMLElement {
    static observedAttributes = ['zoom', 'scale-factor', 'spread', 'flow', 'scroll-gap', 'scroll-direction', 'scroll-zoom', 'free-scroll', 'lock-pan-x', 'end-page']
    #root = this.attachShadow({ mode: 'open' })
    #observer = new ResizeObserver(() => this.#render())
    #spreads
    // The page after the book's last one, for what the host puts in the
    // `end-page` slot, with the `end-page` attribute. Paginated it is a spread
    // of its own, scrolled it is at the end of the strip. It isn't a page of
    // the book: `index` goes on naming the one turned from.
    #endPage = document.createElement('div')
    #endSection = { load: () => ({ end: true }) }
    #indexBeforeEnd = -1
    // The section that turning one page put first on a spread: the pages around
    // it, up to the nearest wide page, are paired from it (see turnOnePage).
    #pairedFrom = null
    // The latest navigation to another spread.
    #navigation = null
    #index = -1
    defaultViewport
    spread
    #portrait = false
    #left
    #right
    #center
    #side
    #zoom
    #scaleFactor = 1.0
    #scrollLocked = false
    // Horizontal offset handed over by #showSpread for the next #render().
    #pannedX = null
    // Horizontal offset of the vertical scroll strip while the pan lock holds
    // it (see #syncScrollPanLock); null while the host scrolls on x itself.
    #lockedPanX = null
    // Pan handed in through `panX` before there was a page to apply it to.
    #pendingPanX = null
    // Whether the last page turn went back: a page fitted to the height then
    // opens at its end (see #entryPanX).
    #turningBack = false
    #isOverflowX = false
    #isOverflowY = false
    #loadingSpreads = new Map()
    // Frames of spreads that wait for a frame to load. One taken out of the
    // document never does, so destroy() lets go of their pages.
    #framingSpreads = new Set()
    #pageTurn = null
    #destroyed = false
    #layoutBox = null
    // Border box of the last committed layout, for #holdScale.
    #zoomBox = null
    #prerenderedSpreads = new Map()
    #spreadAccessTime = new Map()
    #spreadAccessTick = 0
    // Counter for the keys stale cached spreads move to on a regroup.
    #staleSpreads = 0
    #maxConcurrentPreloads = 1
    #maxCachedSpreads = 3
    #overlayers = new Map()
    #pageColors = {}
    #preloadQueue = []
    #activePreloads = 0
    // Scroll mode fields
    #scrollMode = false
    #scrollHorizontal = false
    #scrollPages = []
    // The latest navigation: a select still waiting for its page goes ahead
    // only while it is the latest (see #select).
    #selectToken = null
    // Pages whose placeholder is in the DOM: the ones near the viewport, plus
    // any still loading or loaded (detaching an iframe would unload it).
    #scrollMounted = new Set()
    #scrollLayout = layoutScrollPages({ sizes: [], gap: 0, overlap: 0 })
    // Length of the pages across the scroll axis.
    #scrollCross = 0
    #scrollContainer = null
    #scrollLoadGen = new Map()
    // Live rendered-canvas cap. Each PDF page canvas is sized to the on-screen
    // page box × devicePixelRatio (~7 MB at dpr 3), so this is the dominant
    // memory ceiling — keep it just above the visible window plus preload lead.
    #scrollMaxLoaded = 12
    // Cap on concurrent page loads. A fast fling crosses many pages; without a
    // bound it would start a full-resolution render for every one, thrashing the
    // main thread and spiking memory. Nearest-to-viewport pages load first.
    #scrollMaxConcurrent = 3
    // A PDF page draws itself after its frame loads, and pdf.js builds every
    // page on one worker thread, so pages drawn side by side only delay the
    // one in view: opening a scanned book drew it ninth, ten seconds in on a
    // tablet (readest #8358). Once a page turns out to draw itself, pages load
    // one at a time, each holding its slot until drawn.
    #scrollDrawsPages = false
    #scrollLoadingCount = 0
    #scrollIdleTimer = null
    #scrollCurrentIndex = -1
    // Where the strip put #scrollCurrentIndex at its start, until it scrolls away.
    #scrollPlacedAt = null
    // True while the host is actively scrolling. Pages load interactive only
    // when idle so a page that finishes loading mid-scroll can't flip its iframe
    // interactive and let its own pointer handlers hijack the native scroll.
    #scrolling = false
    // Fit Page in the vertical strip (see #stopsAtPages): whether a swipe stops
    // at the next page now, whether a finger is down, and the wheel gesture.
    // A swipe goes no further than the pages in its reach.
    #swipeStops = false
    #swipeReach = [0, Infinity]
    // Where the strip rested and the finger came down for this swipe, and the
    // stop it may go to (see #setSwipeLimit).
    #swipeFrom = null
    #swipeLimit = null
    #touching = false
    // Whether the mouse is dragging the strip (see #dragByPicture)
    #dragging = false
    #turnStarted = false
    #wheelGesture = { handled: 0, happened: 0, travel: 0, spent: false, speeds: [], high: 0, low: 0 }
    // The live pinch: where it began and the box of the pages then, in view
    // coordinates. In scroll mode it also suppresses page load/eviction so the
    // placeholder layout (and thus scrollTop) can't drift mid-pinch, which would
    // make the live preview and the committed zoom land in different places.
    #pinch = null
    // The spot of a page the fingers let go of and where on screen that was,
    // captured from the live (still-transformed) preview at pinch end. The
    // commit re-render scrolls the spot back there, so the zoom lands where the
    // preview showed it. Using the real getBoundingClientRect (not fraction
    // maths) sidesteps gap/page-boundary and header-offset errors.
    #pinchAnchor = null
    #capturePinchAnchor({ x, y }) {
        // What is drawn under the point, which is the last page there: a page
        // that loaded during the pinch is drawn at its own size, which its
        // placeholder takes on only once the zoom is laid out, and reaches
        // under the next page, or shows through it where that hasn't loaded.
        // Failing that, the nearest page.
        const pages = this.#scrollMode
            ? Array.from(this.#scrollMounted).sort((a, b) => a.index - b.index)
                .map(page => ({ el: page.frame?.element ?? page.el, drawn: !!page.frame }))
            : this.#shownFrames().map(frame => ({ el: frame.element, drawn: true }))
        let nearest = Infinity
        this.#pinchAnchor = null
        for (const { el, drawn } of pages) {
            const { left, top, right, bottom, width, height } = el.getBoundingClientRect()
            const outside = Math.max(left - x, x - right, top - y, y - bottom)
            const distance = drawn && outside <= 0 ? -Infinity : outside
            if (distance > nearest) continue
            nearest = distance
            this.#pinchAnchor = { el, x, y, fx: (x - left) / width, fy: (y - top) / height }
        }
    }
    // `width` and `height` are the client box the pages were laid out for. If
    // the zoom brought scrollbars in, the box has changed and the pages are
    // laid out again (#observer), so the anchor stays for that.
    #restorePinchAnchor(width = this.clientWidth, height = this.clientHeight) {
        const { el, x, y, fx, fy } = this.#pinchAnchor
        if (width === this.clientWidth && height === this.clientHeight) this.#pinchAnchor = null
        if (!el.isConnected) return
        const rect = el.getBoundingClientRect()
        const dx = rect.left + fx * rect.width - x
        this.scrollTop += rect.top + fy * rect.height - y
        if (this.#lockedPanX !== null) this.#setLockedPanX(this.#lockedPanX + dx)
        else this.scrollLeft += dx
    }
    #getScrollModePageMetrics() {
        const { starts, sizes } = this.#scrollLayout
        return this.#scrollPages.map(page => ({
            index: page.index,
            start: starts[page.index] ?? 0,
            size: sizes[page.index] ?? 0,
        }))
    }
    #captureScrollModeAnchor() {
        if (!this.#scrollPages.length) return null
        const fallbackIndex = this.#scrollCurrentIndex >= 0
            ? this.#scrollCurrentIndex : this.#getScrollIndex()
        return captureScrollModeAnchor(
            this.#getScrollModePageMetrics(),
            this.#scrollProgression(),
            fallbackIndex,
        )
    }
    #restoreScrollModeAnchor(anchor) {
        if (!anchor || !this.#scrollPages.length) return
        const maxScrollPos = Math.max(0, this.#scrollTotalLength() - this.#scrollViewLength())
        const restoredPos = restoreScrollModeAnchor(
            this.#getScrollModePageMetrics(),
            anchor,
            maxScrollPos,
        )
        // Only write when the position actually moves. Assigning scrollLeft/Top
        // unconditionally aborts any in-progress `behavior: 'smooth'` scroll
        // (e.g. a next()/prev() page turn) even when the value lands on the
        // exact spot the animation is already at — and #render()'s mandatory
        // initial ResizeObserver callback can land in the same tick as a page
        // turn requested right after open(), silently freezing it.
        if (Math.abs(restoredPos - this.#scrollProgression()) > 0.5) {
            this.#setScrollProgression(restoredPos)
        }
        this.#scrollCurrentIndex = anchor.index
        // A re-render keeps a page the strip was put at, also once the
        // offset has been rounded to whole pixels.
        const placed = anchor.fraction === 0 || (this.#scrollPlacedAt !== null
            && Math.abs(anchor.scrollPos - this.#scrollPlacedAt) < 1)
        this.#scrollPlacedAt = placed ? restoredPos : null
    }
    // Length of the viewport along the scroll axis.
    #scrollViewLength() {
        return this.#scrollHorizontal ? this.clientWidth : this.clientHeight
    }
    // Total scrollable length along the scroll axis.
    #scrollTotalLength() {
        return this.#scrollHorizontal ? this.scrollWidth : this.scrollHeight
    }
    // Distance read from the book start along the reading direction, the
    // coordinate space of the page layout. RTL horizontal reading starts at
    // the right edge and progresses into negative scrollLeft.
    #scrollProgression() {
        if (!this.#scrollHorizontal) return this.scrollTop
        return this.rtl ? -this.scrollLeft : this.scrollLeft
    }
    #setScrollProgression(pos) {
        if (!this.#scrollHorizontal) this.scrollTop = pos
        else this.scrollLeft = this.rtl ? -pos : pos
    }
    constructor() {
        super()

        const sheet = new CSSStyleSheet()
        this.#root.adoptedStyleSheets = [sheet]
        sheet.replaceSync(`:host {
            width: 100%;
            height: 100%;
            display: flex;
            justify-content: flex-start;
            align-items: center;
            overflow: auto;
            /* The book places its pages (left page, then right) and its scroll
               offsets; an RTL page around the renderer must not reverse them.
               Horizontal RTL scrolling sets an inline direction over this. */
            direction: ltr;
            /* One finger scrolls natively, and the rest are for JS (see
               #followFingers), so the browser does not zoom the window. */
            touch-action: pan-x pan-y;
        }
        @supports (justify-content: safe center) {
          :host {
            justify-content: safe center;
          }
        }
        /* A page fitted to the view is sized from clientWidth, which rounds the
           host's width (392.73px is 393px at 2.75x), so it can overflow by a
           sliver. A touch scrolled that sliver, one device pixel, and the page
           jumped as a finger landed. Only an axis a page really overflows,
           such as a zoomed page, is left scrollable. */
        :host(:not([flow="scrolled"]):not([overflowing-x])) {
            overflow-x: hidden;
        }
        :host(:not([flow="scrolled"]):not([overflowing-y])) {
            overflow-y: hidden;
        }
        :host([flow="scrolled"]) {
            display: block;
            /* Not on the strip, which a pinch scales down inside the view: the
               color around the pages has to stay at its sides (readest#9596). */
            background-color: var(--scroll-bg-color);
            background-opacity: var(--scroll-bg-opacity);
            overflow-y: auto;
            /* auto (not hidden) so a zoomed page wider than the viewport can be
               panned horizontally; collapses to no scrollbar when pages fit. */
            overflow-x: auto;
        }
        :host([flow="scrolled"]) .scroll-page {
            touch-action: pan-x pan-y;
        }
        /* Horizontal pan lock: the finger only moves the page up and down, so a
           zoomed-in page panned to hide its wide side margins can't drift back
           out of alignment with every slightly-diagonal swipe (#5976). Two
           fingers stay unlisted, so pinch is still delivered to JS. Exempt
           horizontal scroll flow, where x is the reading axis and locking it
           would strand the reader. */
        :host([lock-pan-x]:not([flow="scrolled"][scroll-direction="horizontal"])),
        :host([lock-pan-x]:not([flow="scrolled"][scroll-direction="horizontal"])) .scroll-page {
            touch-action: pan-y;
        }
        /* iOS ignores touch-action for a swipe that lands while the strip is
           still coasting from the previous fling, so vertical scroll flow drops
           the horizontal scroll range altogether: the host stops scrolling on
           x and the strip is shifted by the offset the reader panned to
           (#6407). */
        :host([lock-pan-x][flow="scrolled"]:not([scroll-direction="horizontal"])) {
            overflow-x: hidden;
        }
        :host([lock-pan-x][flow="scrolled"]:not([scroll-direction="horizontal"])) .scroll-container {
            translate: var(--locked-pan-x, 0px) 0;
        }
        /* Sized by #layoutScrollPages to the whole strip, but at least the
           viewport so unzoomed pages stay centered. */
        :host([flow="scrolled"]) .scroll-container {
            position: relative;
            min-height: 100%;
            min-width: 100%;
        }
        /* Placed along the strip by #placeScrollPage and centered across it.
           In Webtoon Mode each page overlaps the previous one to hide the
           anti-aliased seam (readest#6484); later pages come later in the DOM,
           so they paint on top. The pages are not clipped (no overflow:
           hidden) because the clip of a box on a fractional device pixel is
           itself anti-aliased and reopens the seam. */
        :host([flow="scrolled"]) .scroll-page {
            position: absolute;
            left: 0;
            right: 0;
            margin-inline: auto;
        }
        :host([flow="scrolled"]) .scroll-page iframe {
            pointer-events: none;
        }
        :host([flow="scrolled"]) .end-page {
            position: absolute;
            top: 100%;
            left: 0;
            right: 0;
        }
        :host([flow="scrolled"][scroll-direction="horizontal"]) .end-page {
            top: 0;
            bottom: 0;
            left: auto;
            right: auto;
            inset-inline-start: 100%;
        }
        /* Fit Page: a page smaller than the view sits in the middle of it, and
           a swipe stops at every page (#setSwipeStops). */
        .whole-pages .scroll-page {
            display: grid;
            align-content: center;
        }
        .whole-pages :is(.scroll-page, .end-page) {
            scroll-snap-align: start;
            scroll-snap-stop: always;
        }
        /* A page taller than the view has a stop at each end too. A swipe can
           end anywhere on it, but not on one shown in parts, which has only
           those. */
        .whole-pages .scroll-page.tall::before,
        .whole-pages .scroll-page.tall::after,
        .whole-pages .scroll-page.in-parts::before,
        .whole-pages .scroll-page.in-parts::after {
            content: '';
            position: absolute;
            inset: 0 0 auto;
            height: 1px;
            scroll-snap-align: start;
            scroll-snap-stop: always;
        }
        .whole-pages .scroll-page.tall::after,
        .whole-pages .scroll-page.in-parts::after {
            inset: auto 0 0;
            scroll-snap-align: end;
        }
        .whole-pages .scroll-page.in-parts,
        .whole-pages .scroll-page.out-of-reach,
        .whole-pages .scroll-page.out-of-reach::before,
        .whole-pages .scroll-page.out-of-reach::after {
            scroll-snap-align: none;
        }
        :host([flow="scrolled"][scroll-direction="horizontal"]) .scroll-page {
            left: auto;
            right: auto;
            top: 0;
            bottom: 0;
            margin: auto 0;
        }`)

        this.#endPage.className = 'end-page'
        this.#endPage.innerHTML = '<slot name="end-page"></slot>'

        this.#observer.observe(this)
        this.#followFingers(this)
    }
    attributeChangedCallback(name, oldValue, value) {
        // A resize can move the scale factor off its attribute (#holdScale),
        // so a scale factor is compared with the one in use. Setting `spread`
        // again pairs the pages again after a section's `pageSpread` changed.
        if (name === 'scale-factor' ? parseFloat(value) / 100 === this.#scaleFactor
            : name !== 'spread' && oldValue === value) return
        if (this.#pageTurn && !this.#pageTurn.committing) this.cancelPageTurn()
        switch (name) {
            case 'zoom':
                this.#zoom = !['fit-page', 'fit-width', 'fit-height'].includes(value)
                    ? parseFloat(value) : value
                this.#render()
                break
            case 'scale-factor':
                this.#scaleFactor = parseFloat(value) / 100
                this.#render()
                break
            case 'spread':
                this.#respread(value)
                break
            case 'flow':
                if (value === 'scrolled' && !this.#scrollMode) {
                    // Capture index from paginated mode BEFORE setting scroll flag
                    const savedIndex = this.index
                    this.#scrollMode = true
                    if (this.book) this.#initScrollMode(savedIndex)
                } else if (value !== 'scrolled' && this.#scrollMode) {
                    this.#destroyScrollMode()
                    this.#scrollMode = false
                    // Pages kept from before scrolled mode may have the strip's `touch-action`.
                    this.#applyPanLockToFrames()
                    this.#render()
                }
                break
            case 'scroll-gap':
            case 'scroll-zoom':
                if (this.#scrollContainer) this.#renderScrollMode()
                break
            case 'free-scroll':
                this.#setSwipeStops(false)
                if (this.#scrollContainer && this.#stopsAtPages)
                    this.#restOnScrollPage(this.#getScrollIndex(), this.#turnBehavior)
                break
            case 'lock-pan-x':
                this.#applyPanLockToFrames()
                this.#syncScrollPanLock()
                break
            case 'end-page':
                if (this.#spreads) this.#regroup()
                if (this.#scrollContainer) this.#renderScrollMode()
                break
            case 'scroll-direction': {
                const horizontal = value === 'horizontal'
                if (horizontal === this.#scrollHorizontal) break
                this.#scrollHorizontal = horizontal
                if (this.#scrollMode && this.book) {
                    // Rebuild the strip on the new axis, preserving the page.
                    const savedIndex = this.#scrollCurrentIndex >= 0 ? this.#scrollCurrentIndex : 0
                    this.#destroyScrollMode(false)
                    this.#initScrollMode(savedIndex)
                }
                break
            }
        }
    }
    // The pan lock exempts horizontal scroll flow, as the stylesheet does.
    get #panLocked() {
        return this.hasAttribute('lock-pan-x')
            && !(this.getAttribute('flow') === 'scrolled'
                && this.getAttribute('scroll-direction') === 'horizontal')
    }
    // `touch-action` doesn't cross an iframe boundary: a touch that lands on page
    // content is governed by that document's own value, so the host's `pan-y`
    // alone still leaves the page pannable sideways (#5976), and its
    // `pan-x pan-y` lets the browser pinch-zoom on top of ours. Mirror it inside
    // every frame.
    #applyPanLock(doc) {
        if (!doc?.documentElement) return
        doc.documentElement.style.touchAction = this.#panLocked ? 'pan-y' : 'pan-x pan-y'
    }
    #applyPanLockToFrames() {
        for (const iframe of this.#root.querySelectorAll('iframe'))
            this.#applyPanLock(iframe.contentDocument)
    }
    // A mouse drags a page that overflows the view by its picture, as it does a
    // PDF page by the blank parts of its text layer (see pdf.js). Text is left
    // to select, and a picture the book itself lets be dragged to the book. A
    // page that fits takes the drag too: once WebKit has dragged a picture
    // itself, it sends no `pointerdown` for the next press.
    #dragByPicture(doc) {
        let picture = null
        let startX, startY, lastX, lastY
        // Whether the last press moved by more than a click's jitter
        let dragged = false
        doc.addEventListener('pointerdown', e => {
            dragged = false
            if (e.pointerType !== 'mouse' || e.button !== 0 || e.defaultPrevented
                || !e.target.closest('img, svg')
                || e.target.closest('text, foreignObject, [draggable="true"]')) return
            picture = e.target
            startX = lastX = e.screenX
            startY = lastY = e.screenY
            // Until the drag ends, also past the edge of the page
            picture.setPointerCapture(e.pointerId)
        })
        doc.addEventListener('pointermove', e => {
            if (!picture) return
            // Let go where the page didn't see it, as in a menu
            if (!(e.buttons & 1)) return picture.releasePointerCapture(e.pointerId)
            // The reader leaves a drag whose moves are cancelled to the pan
            e.preventDefault()
            const pans = this.#scrollMode || this.#isOverflowX || this.#isOverflowY
            this.#dragging = this.#scrollMode
            if (pans && !this.#panLocked) this.scrollLeft -= e.screenX - lastX
            if (pans) this.scrollTop -= e.screenY - lastY
            lastX = e.screenX
            lastY = e.screenY
            if (Math.hypot(lastX - startX, lastY - startY) <= 5) return
            dragged = true
            if (pans) picture.style.cursor = 'grabbing'
        })
        doc.addEventListener('lostpointercapture', () => {
            if (!picture) return
            picture.style.cursor = ''
            picture = null
            if (this.#dragging) this.#awaitScrollRest()
            this.#dragging = false
        })
        // The browser would drag the picture itself, or select across it. The
        // press still clears what was selected.
        doc.addEventListener('dragstart', e => {
            if (picture) e.preventDefault()
        })
        doc.addEventListener('selectstart', e => {
            if (!picture) return
            e.preventDefault()
            doc.getSelection().removeAllRanges()
        })
        // Letting go is a click to the browser, which turns the page or follows
        // a link around the picture
        doc.addEventListener('click', e => {
            if (!dragged) return
            dragged = false
            e.preventDefault()
            e.stopImmediatePropagation()
        }, true)
    }
    // The touches down on the pages, by pointer, as last seen, and whether
    // there have been two at once since the first came down.
    #fingers = new Map()
    #manyFingers = false
    #fingersRest = { x: 0, y: 0 }
    // The browser scrolls nothing with two fingers here: the `touch-action`
    // that keeps its pinch-zoom off the pages turns its two-finger scroll off
    // too. Nor does it scroll with the finger left down once the other lifts.
    // A finger on a page other than the first finger's only sends pointer
    // events to its own page, and pages that are scrolling take none, so it
    // lands on the host. So the pages are moved here, from the host and every
    // page, by as far as the middle of the fingers goes, except while they
    // preview a zoom.
    #followFingers(target) {
        target.addEventListener('pointerdown', e => {
            if (e.pointerType !== 'touch') return
            if (e.isPrimary) {
                this.#fingers.clear()
                this.#manyFingers = false
                this.#fingersRest = { x: 0, y: 0 }
            }
            this.#fingers.set(e.pointerId, e)
            if (this.#fingers.size > 1) this.#manyFingers = true
        })
        target.addEventListener('pointermove', e => {
            const last = this.#fingers.get(e.pointerId)
            if (!last) return
            this.#fingers.set(e.pointerId, e)
            if (!this.#manyFingers || this.#pinch) return
            const { size } = this.#fingers
            const dx = this.#panLocked ? 0 : (e.screenX - last.screenX) / size
            const dy = (e.screenY - last.screenY) / size
            // The browser rounds the scroll to its pixels, which would drop
            // the fractions of slow moves, so they are carried to the next
            // move. Past the edge, nothing is.
            const rest = this.#fingersRest
            const x = this.scrollLeft - dx + rest.x
            const y = this.scrollTop - dy + rest.y
            this.scrollLeft = x
            this.scrollTop = y
            rest.x = Math.abs(x - this.scrollLeft) < 1 ? x - this.scrollLeft : 0
            rest.y = Math.abs(y - this.scrollTop) < 1 ? y - this.scrollTop : 0
            // A zoom yet to be laid out puts the spot the fingers let go of
            // back where they let go, so that moves on with them.
            if (this.#pinchAnchor) {
                this.#pinchAnchor.x += dx
                this.#pinchAnchor.y += dy
            }
        })
        const lift = e => {
            this.#fingers.delete(e.pointerId)
            if (!this.#fingers.size) this.#manyFingers = false
        }
        target.addEventListener('pointerup', lift)
        target.addEventListener('pointercancel', lift)
        // A scroll cancels the pointer with the finger still down, so a swipe
        // is followed by its touch. A tap isn't one: it may turn the page.
        target.addEventListener('touchstart', e => {
            this.#swipeFrom = this.#swipeStops || this.#scrolling || this.#turning ? null
                : { pos: this.scrollTop, y: e.changedTouches[0]?.screenY }
        }, { passive: true })
        target.addEventListener('touchmove', () => {
            if (!this.#touching) this.#setSwipeReach()
            this.#touching = true
            this.#setSwipeStops(!this.#manyFingers)
        }, { passive: true })
        const release = e => {
            if (e.touches.length) return
            this.#touching = false
            if (!this.#swipeStops) return
            this.#setSwipeLimit(e.changedTouches[0])
            this.#awaitScrollRest()
        }
        target.addEventListener('touchend', release)
        target.addEventListener('touchcancel', release)
    }
    // Hand the horizontal offset between the host's scrollLeft and the strip's
    // translate as the lock's overflow-x rule turns on or off, so the page
    // stays where the reader panned it.
    #syncScrollPanLock() {
        const locked = !!this.#scrollContainer && !this.#scrollHorizontal
            && this.hasAttribute('lock-pan-x')
        if (locked === (this.#lockedPanX !== null)) return
        if (locked) {
            this.#setLockedPanX(this.scrollLeft)
            this.scrollLeft = 0
            this.#applyPendingPanX()
        } else {
            const x = this.#lockedPanX
            this.#clearLockedPanX()
            this.scrollLeft = x
        }
    }
    // Horizontal pan as a fraction of the page's horizontal overflow (0 = left
    // edge, 1 = right edge), so the reader can store where a zoomed page was
    // panned under the lock and restore it when the book is reopened. null when
    // nothing overflows sideways, or in horizontal scroll flow, where x is the
    // reading axis. Setting it before the first page renders defers it until
    // there is one.
    get panX() {
        if (this.#scrollMode && this.#scrollHorizontal) return null
        const max = this.#maxPanX()
        if (!(max > 0)) return null
        return (this.#lockedPanX ?? this.scrollLeft) / max
    }
    set panX(fraction) {
        this.#pendingPanX = fraction
        this.#applyPendingPanX()
    }
    #maxPanX() {
        const width = this.#lockedPanX !== null
            ? this.#scrollContainer.offsetWidth : this.scrollWidth
        return width - this.clientWidth
    }
    #applyPendingPanX() {
        if (this.#pendingPanX === null) return
        if (this.#scrollMode ? !this.#scrollContainer?.offsetWidth : !this.#side) return
        const fraction = this.#pendingPanX
        this.#pendingPanX = null
        if (this.#scrollMode && this.#scrollHorizontal) return
        const max = this.#maxPanX()
        if (!(max > 0)) return
        if (this.#lockedPanX !== null) this.#setLockedPanX(fraction * max)
        else this.scrollLeft = fraction * max
    }
    // A page fitted to the height is read across, so it opens at the edge the
    // reader comes in from: where reading starts, or where it ends after a turn
    // back. As a `panX`.
    #entryPanX(back = this.#turningBack) {
        return back !== !!this.rtl ? 1 : 0
    }
    #setLockedPanX(x) {
        const max = Math.max(0, this.#scrollContainer.offsetWidth - this.clientWidth)
        this.#lockedPanX = clamp(x, 0, max)
        this.style.setProperty('--locked-pan-x', `${-this.#lockedPanX}px`)
    }
    #clearLockedPanX() {
        this.#lockedPanX = null
        this.style.removeProperty('--locked-pan-x')
    }
    async #createFrame({ index, src: srcOption, detached = false }) {
        const srcOptionIsString = typeof srcOption === 'string'
        const src = srcOptionIsString ? srcOption : srcOption?.src
        const data = srcOptionIsString ? null : srcOption?.data
        const onZoom = srcOptionIsString ? null : srcOption?.onZoom
        if (srcOption?.end) {
            // The strip has it while scrolled
            if (!this.#scrollMode) this.#hideEndPage()
            return { end: true, element: this.#endPage }
        }
        const element = document.createElement('div')
        element.setAttribute('dir', 'ltr')
        element.style.position = 'relative'
        const iframe = document.createElement('iframe')
        element.append(iframe)
        Object.assign(iframe.style, {
            border: '0',
            display: 'none',
            overflow: 'hidden',
        })
        // `allow-scripts` is needed for events because of WebKit bug
        // https://bugs.webkit.org/show_bug.cgi?id=218086
        iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts')
        iframe.setAttribute('scrolling', 'no')
        iframe.setAttribute('part', 'filter')
        this.#root.append(element)

        if (detached) {
            Object.assign(element.style, {
                position: 'fixed',
                visibility: 'hidden',
                pointerEvents: 'none',
            })
        }

        if (srcOption?.failed) return { failed: true, element, iframe }
        if (!src) return { blank: true, element, iframe }
        return new Promise(resolve => {
            iframe.addEventListener('load', async () => {
                const doc = iframe.contentDocument
                this.#applyPanLock(doc)
                this.#followFingers(doc.defaultView)
                this.#dragByPicture(doc)
                iframe.dataset.sectionIndex = index
                this.dispatchEvent(new CustomEvent('load', { detail: { doc, index } }))
                const { width, height } = await getViewport(doc, this.defaultViewport)
                resolve({
                    element, iframe,
                    width: parseFloat(width),
                    height: parseFloat(height),
                    onZoom,
                    detached,
                })
            }, { once: true })
            if (data) {
                iframe.srcdoc = data
            } else {
                iframe.src = src
            }
        })
    }
    // Among the pages that are loaded and not on screen
    #hideEndPage() {
        this.#endPage.style.cssText = 'position: fixed; visibility: hidden; pointer-events: none'
        this.#root.append(this.#endPage)
    }
    // The view box the scale factor applies to. A reader saves it with the
    // zoom and hands it back before the book opens, so a manual zoom keeps
    // its glyph size from one session to the next.
    get zoomBox() {
        return this.#zoomBox
    }
    set zoomBox(box) {
        this.#zoomBox = box
    }
    // The scale factor in use, in percent: a resize can move it off the
    // 'scale-factor' attribute.
    get scaleFactor() {
        return this.#scaleFactor * 100
    }
    // With a manual zoom (a scale factor other than 1), a resize keeps the
    // glyphs at their size on screen: the scale factor takes up the change in
    // the fit scale. At 1 (plain Fit Page / Fit Width) the page re-fits. The
    // fit is compared from the border box (`fitAt`), so a scrollbar coming or
    // going never moves the zoom. A 'zoom-box' event (detail: the box and the
    // scale factor in percent) reports each new box. A hidden view (0×0) has
    // no fit to hold against and is skipped. Returns the scale factor to
    // render at.
    #holdScale(fitAt) {
        const { width, height } = this.getBoundingClientRect()
        if (!width || !height) return this.#scaleFactor
        const last = this.#zoomBox
        if (last?.width === width && last?.height === height) return this.#scaleFactor
        this.#zoomBox = { width, height }
        if (last && this.#scaleFactor !== 1)
            this.#scaleFactor *= fitAt(last) / fitAt(this.#zoomBox) || 1
        this.dispatchEvent(new CustomEvent('zoom-box', {
            detail: { width, height, scaleFactor: this.#scaleFactor * 100 },
        }))
        return this.#scaleFactor
    }
    // for unfolded devices with slightly taller height than width also use landscape layout
    #isPortrait({ width, height }) {
        return this.spread !== 'both' && this.spread !== 'portrait' && height > width * 1.2
    }
    // The scale fitting the shown page or spread in a box of this size.
    #fitScale({ left, right, center, target }, portrait, width, height) {
        if (typeof this.#zoom === 'number' && !isNaN(this.#zoom)) return this.#zoom
        const blankWidth = left.width ?? right.width ?? 0
        const blankHeight = left.height ?? right.height ?? 0
        if (this.#zoom === 'fit-height') {
            const pageHeight = portrait || center ? target.height ?? blankHeight
                : Math.max(left.height ?? blankHeight, right.height ?? blankHeight)
            return pageHeight ? height / pageHeight : 1
        }
        return (this.#zoom === 'fit-width'
            ? (portrait || center
                ? width / (target.width ?? blankWidth)
                : width / ((left.width ?? blankWidth) + (right.width ?? blankWidth)))
            : (portrait || center
                ? Math.min(
                    width / (target.width ?? blankWidth),
                    height / (target.height ?? blankHeight))
                : Math.min(
                    width / ((left.width ?? blankWidth) + (right.width ?? blankWidth)),
                    height / Math.max(
                        left.height ?? blankHeight,
                        right.height ?? blankHeight)))
        ) || 1
    }
    #render(side = this.#side, pageTurn = false, preview = null,
        scaleFactor = preview ? this.#pageTurnScaleFactor : this.#scaleFactor) {
        if (this.#pageTurn && !preview) {
            const box = this.getBoundingClientRect(), before = this.#pageTurn.box
            if (box.width === before.width && box.height === before.height) return []
            this.cancelPageTurn()
        }
        if (this.#scrollMode) {
            this.#renderScrollMode()
            return []
        }
        if (!side) return []
        // The offset the reader panned to, read before transform()'s resizes
        // let the browser clamp it. #showSpread hands over its own snapshot:
        // by the time a page turn reaches us its frame swap has already
        // clamped the live value to 0 (#5976).
        const keepPanX = this.#pannedX !== null
        const pannedX = this.#pannedX ?? this.scrollLeft
        if (!preview) this.#pannedX = null
        const frames = preview ?? { left: this.#left, right: this.#right, center: this.#center }
        const left = frames.left ?? {}, center = frames.center
        const right = center ?? frames.right ?? {}
        const shown = preview ? this.#shownFrames() : []
        const target = side === 'left' ? left : right
        const { width, height } = this.getBoundingClientRect()
        if (!preview) this.#layoutBox = { width, height }
        const portrait = this.#isPortrait({ width, height })
        if (!preview) this.#portrait = portrait
        if (center?.end) {
            // It has the view to itself at every zoom
            Object.assign(center.element.style,
                { display: 'block', width: `${this.clientWidth}px`, height: `${this.clientHeight}px` })
            if (!preview) this.#setOverflow(false, false)
            return []
        }
        const blankWidth = left.width ?? right.width ?? 0
        const blankHeight = left.height ?? right.height ?? 0
        // Fit to the client box: a page taller than the view gets a classic
        // scrollbar, which takes its room from the border box.
        const { clientWidth, clientHeight } = this
        const pages = { left, right, center, target }
        let scale = this.#fitScale(pages, portrait, clientWidth, clientHeight)

        // A page turn clears the shown pages while the next ones load: with no
        // page size to fit, the hold waits for them.
        if (!preview && (target.width ?? blankWidth)) scaleFactor = this.#holdScale(box =>
            this.#fitScale(pages, this.#isPortrait(box), box.width, box.height))
        scale *= scaleFactor
        // Read before the pages below change size. Under the pan lock a turn
        // carries the offset over itself.
        if (!preview && this.#zoom === 'fit-height' && (target.width ?? blankWidth)
            && !this.#pinchAnchor && !(pageTurn && keepPanX))
            this.#pendingPanX ??= (pageTurn ? null : this.panX) ?? this.#entryPanX()

        const renderPromises = []
        const transform = ({frame, styles}) => {
            let { element, iframe, width, height, blank, failed, onZoom } = frame
            if (!iframe) return
            if (shown.includes(frame)) return { width: element.clientWidth, height: element.clientHeight }
            if (onZoom) {
                const p = onZoom({ doc: frame.iframe.contentDocument, scale, pageColors: this.#pageColors })
                if (p?.then) {
                    // onZoom (e.g. pdf.js) may rebuild the text layer DOM,
                    // invalidating Range objects stored in the overlayer. After
                    // the rebuild, re-emit create-overlayer so listeners can
                    // re-anchor annotations against the fresh DOM.
                    const refreshed = p.then(() => this.#refreshOverlayerForFrame(frame))
                    // A resize can start a draw without awaiting its result.
                    refreshed.catch(error => console.warn('Failed to render page', error))
                    frame.rendered = refreshed
                    renderPromises.push(refreshed)
                }
            }
            const iframeScale = onZoom ? scale : 1
            const zoomedOut = scaleFactor < 1.0
            // Centering a zoomed-out page inside its box only works for the PDF
            // path, whose iframe is natively sized to the (scaled) box. Non-PDF
            // fixed layout keeps the iframe at its native size and shrinks it
            // with `transform: scale`, so flex-centering the un-scaled iframe
            // pushes it out of view and blanks the page (#4857). Keep those in
            // normal block flow at every zoom.
            const centerInBox = zoomedOut && onZoom
            Object.assign(iframe.style, {
                width: `${width * iframeScale}px`,
                height: `${height * iframeScale}px`,
                transform: onZoom ? 'none' : `scale(${scale})`,
                transformOrigin: 'top left',
                display: blank || failed ? 'none' : 'block',
            })
            Object.assign(element.style, {
                width: `${(width ?? blankWidth) * scale}px`,
                height: `${(height ?? blankHeight) * scale}px`,
                // PDF.js paints opaque paper into a transparent iframe. Keep
                // its backing opaque too, including when WebKit merges moving
                // layers after a turn, or a cached layer edge shows as a line.
                backgroundColor: onZoom ? this.#pageColors?.background || '#ffffff' : element.style.backgroundColor,
                flexShrink: '0',
                // Preparing a portrait sibling must preserve its hidden layout state.
                display: preview && element.style.display === 'none'
                    ? 'none' : centerInBox ? 'flex' : 'block',
                marginBlock: centerInBox ? undefined : 'auto',
                alignItems: centerInBox ? 'center' : undefined,
                justifyContent: centerInBox ? 'center' : undefined,
                ...styles,
            })
            if (portrait && frame !== target) {
                element.style.display = 'none'
            }

            // position and redraw overlayer to match the scaled iframe
            const sectionIndex = iframe.dataset.sectionIndex != null
                ? parseInt(iframe.dataset.sectionIndex) : undefined
            if (sectionIndex != null) {
                const overlayer = this.#overlayers.get(sectionIndex)
                if (overlayer) {
                    Object.assign(overlayer.element.style, {
                        position: 'absolute',
                        top: '0',
                        left: '0',
                        width: `${(width ?? blankWidth) * scale}px`,
                        height: `${(height ?? blankHeight) * scale}px`,
                    })
                    applyOverlayerViewBox({
                        onZoom,
                        width: width ?? blankWidth,
                        height: height ?? blankHeight,
                    }, overlayer)
                    overlayer.redraw()
                }
            }

            const container= element.parentNode?.host
            if (!container) return
            const containerWidth = container.clientWidth
            const containerHeight = container.clientHeight
            const { scrollLeft, scrollTop } = computePaginatedScroll({
                elementWidth: element.clientWidth,
                containerWidth,
                scrollTop: container.scrollTop,
                scrollLeft: pannedX,
                pageTurn,
                lockPanX: this.hasAttribute('lock-pan-x'),
            })
            if (!preview) {
                container.scrollLeft = scrollLeft
                container.scrollTop = scrollTop
            }

            // The page's own size, not its rounded clientWidth: two pages of a
            // spread that fits can each round up and add up to a pixel more.
            // A page hidden in portrait takes no room.
            const hidden = portrait && frame !== target
            return {
                width: hidden ? 0 : (width ?? blankWidth) * scale,
                height: hidden ? 0 : (height ?? blankHeight) * scale,
                containerWidth,
                containerHeight,
            }
        }
        if (center) {
            const dimensions = transform({frame: center, styles: { marginInline: 'auto' }})
            if (!dimensions) return renderPromises
            const {width, height, containerWidth, containerHeight} = dimensions
            if (!preview) this.#setOverflow(overflows(width, containerWidth), overflows(height, containerHeight))
        } else {
            // Hide the 1px white spine seam on a two-page spread by overlapping
            // the right page onto the left by one device pixel (#4857). Always
            // set `transform` (to 'none' when not overlapping) so a stale shift
            // from a previous render is cleared when the layout changes.
            const overlapX = computeSpreadSpineOverlap({
                portrait,
                leftBlank: Boolean(left.blank),
                rightBlank: Boolean(right.blank),
                devicePixelRatio: window.devicePixelRatio || 1,
            })
            // In portrait only the target page is shown; centre it instead of
            // hugging the spine, which would strand it in one half of the
            // viewport (#4984).
            const margins = computeSpreadInlineMargins(portrait)
            const leftDimensions = transform({frame: left, styles: margins.left})
            const rightDimensions = transform({frame: right, styles: {
                ...margins.right,
                transform: overlapX ? `translateX(${overlapX}px)` : 'none',
            }})
            if (!leftDimensions || !rightDimensions) return renderPromises
            const {width: leftWidth, height: leftHeight, containerWidth, containerHeight} = leftDimensions
            const {width: rightWidth, height: rightHeight} = rightDimensions
            if (!preview) this.#setOverflow(overflows(leftWidth + rightWidth, containerWidth),
                overflows(Math.max(leftHeight, rightHeight), containerHeight))
        }
        // A pinch commit overrides the default re-centring above: scroll the
        // spread back to where the live preview showed it so the zoom doesn't
        // jump. See pinchEnd.
        if (!preview && this.#pinchAnchor) this.#restorePinchAnchor(clientWidth, clientHeight)
        if (!preview) this.#applyPendingPanX()
        return renderPromises
    }
    async #loadSpreadFrames(index, preload = false) {
        const key = `spread-${index}`
        const cached = this.#prerenderedSpreads.get(key)
        if (cached) {
            const frames = Object.values(cached)
            const shown = [this.#left, this.#right, this.#center]
            if (!frames.some(frame => frame.failed) || frames.some(frame => shown.includes(frame))) return cached
            // Coming back to a page that failed to load asks for it again.
            this.#discardFrames(cached, true)
            this.#prerenderedSpreads.delete(key)
        }
        if (this.#loadingSpreads.has(key)) return this.#loadingSpreads.get(key)
        const spread = this.#spreads[index]
        const loading = (async () => {
            const frames = {}
            const inputs = {}
            try {
                for (const side of spread.center ? ['center'] : ['left', 'right']) {
                    const section = spread[side]
                    frames[side] = { release: section?.retain?.() }
                    const index = this.book.sections.indexOf(section)
                    try { inputs[side] = { index, src: await section?.load?.() } }
                    catch (error) {
                        // Not kept: turning to the page asks for it again.
                        if (preload) return null
                        console.warn('Failed to load page', index, error)
                        inputs[side] = { index, src: { failed: true } }
                    }
                }
                if (this.#regroup(preload) === false) return null
                if (this.#destroyed || this.#spreads[index] !== spread) return null
                this.#framingSpreads.add(frames)
                for (const [side, input] of Object.entries(inputs))
                    Object.assign(frames[side], await this.#createFrame({ ...input, detached: true }))
                if (this.#destroyed || this.#spreads[index] !== spread) return null
                // A page that failed to load is left empty, the size of the one beside it.
                const { width = 1000, height = 1400 } = Object.values(frames).find(frame => frame.width) ?? {}
                for (const frame of Object.values(frames)) if (frame.failed) Object.assign(frame, { width, height })
                this.#prerenderedSpreads.set(key, frames)
                this.#touchSpread(key)
                return frames
            } finally {
                this.#framingSpreads.delete(frames)
                if (this.#prerenderedSpreads.get(key) !== frames) this.#discardFrames(frames)
            }
        })()
        this.#loadingSpreads.set(key, loading)
        try { return await loading }
        finally { this.#loadingSpreads.delete(key) }
    }

    async #showSpread(index, side, drawFirst) {
        const spread = this.#spreads[index]
        const navigation = this.#navigation
        this.#left = null
        this.#right = null
        this.#center = null

        const frames = await this.#loadSpreadFrames(index)
        if (!frames) return false
        if (drawFirst) {
            await Promise.all(this.#render(side, false, frames, this.#scaleFactor))
            if (this.#destroyed || navigation !== this.#navigation
                || this.#spreads[index] !== spread) return false
        }
        this.#touchSpread(`spread-${index}`)
        this.#center = frames.center
        this.#left = frames.left
        this.#right = frames.right

        // Scroll mode began while the page loaded (a flow switch as the book
        // opens): its strip is the view now, and the sweep below would hide it.
        if (this.#scrollMode) return true

        this.#side = frames.center ? 'center' : this.#left?.blank ? 'right'
            : this.#right?.blank ? 'left' : side
        const visibleFrames = frames.center
            ? [this.#center?.element]
            : [this.#left?.element, this.#right?.element]

        // Making the outgoing frames fixed collapses the host's scrollable
        // width, so the browser clamps the scroll offset to 0 before #render()
        // gets to read it. Under the horizontal pan lock that offset is the
        // one thing the page turn has to preserve, so snapshot it first.
        // A page that had nothing to pan leaves no offset to preserve.
        if (this.hasAttribute('lock-pan-x') && this.panX !== null) this.#pannedX = this.scrollLeft
        // Fixed, as a hidden page drawn at another zoom would otherwise widen
        // what this one can scroll.
        Array.from(this.#root.children).forEach(child => {
            const isVisible = visibleFrames.includes(child)
            Object.assign(child.style, {
                position: isVisible ? 'relative' : 'fixed',
                visibility: isVisible ? 'visible' : 'hidden',
                pointerEvents: isVisible ? 'auto' : 'none',
            })
        })

        // Render layout and await any async onZoom callbacks (e.g. PDF text
        // layer rendering) so the document is fully populated before overlayers
        // try to resolve CFIs against it. Pass pageTurn so a tall fit-width page
        // starts at the top instead of inheriting the previous page's scroll.
        const renderPromises = this.#render(this.#side, true)
        if (renderPromises.length) await Promise.all(renderPromises)

        const showingFrames = frames.center
            ? [this.#center]
            : [this.#left, this.#right]
        for (const frame of showingFrames) this.#ensureOverlayerForFrame(frame)
        return true
    }
    #ensureOverlayerForFrame(frame) {
        if (!frame?.iframe) return
        const index = frame.iframe.dataset.sectionIndex != null
            ? parseInt(frame.iframe.dataset.sectionIndex) : undefined
        const doc = frame.iframe.contentDocument
        const overlay = this.#overlayers.get(index)?.element
        if (index == null || !doc || overlay?.parentNode === frame.element) return
        // The page was on screen in another spread's frame.
        overlay?.remove()
        this.dispatchEvent(new CustomEvent('create-overlayer', {
            detail: {
                doc, index,
                attach: overlayer => {
                    this.#overlayers.set(index, overlayer)
                    frame.element.append(overlayer.element)
                    applyOverlayerViewBox(frame, overlayer)
                },
            },
        }))
    }

    #initScrollMode(targetIndex = 0) {
        const currentIndex = targetIndex

        // Hide all paginated content
        for (const child of Array.from(this.#root.children)) {
            child.style.display = 'none'
        }
        // A page gets a new overlayer when it is shown again. The old one would
        // stay in it at its old size, for the view to scroll to.
        for (const { element } of this.#overlayers.values()) element?.remove()
        this.#overlayers.clear()

        this.#scrollContainer = document.createElement('div')
        this.#scrollContainer.className = 'scroll-container'
        this.#root.append(this.#scrollContainer)

        // RTL books read right to left: direction rtl on the host (the
        // scrolling element itself) is what puts scrollLeft into the browser's
        // negative-scrollLeft RTL convention — that convention is keyed off the
        // scrolling box's own computed direction, not a descendant's. It also
        // lays the flex row from the right edge and makes the leftward overflow
        // reachable (overflow only grows toward the inline-end side). The
        // container inherits this. Page content stays LTR via the per-frame
        // dir attribute.
        this.style.direction = this.#scrollHorizontal && this.rtl ? 'rtl' : ''

        const sections = this.book.sections
        const viewport = this.defaultViewport
        const vw = viewport?.width ?? 1000
        const vh = viewport?.height ?? 1400
        this.#scrollPages = sections.map((section, i) => {
            const el = document.createElement('div')
            el.className = 'scroll-page'
            el.dataset.index = i
            return { el, index: i, section, state: 'idle', visible: false, frame: null, vpWidth: vw, vpHeight: vh }
        })

        // The first layout lands on the target page through the fallback of
        // the scroll anchor, so only the pages around it are mounted.
        if (currentIndex >= 0 && currentIndex < this.#scrollPages.length)
            this.#scrollCurrentIndex = currentIndex
        this.#renderScrollMode()
        this.#syncScrollPanLock()

        this.addEventListener('scroll', this.#handleScrollEvent)
        if (this.#scrollHorizontal) {
            // passive: false because a translated tick must preventDefault so the
            // (no-op) native vertical scroll cannot also fire elastic overscroll.
            this.addEventListener('wheel', this.#handleScrollWheel, { passive: false })
        } else this.addEventListener('wheel', this.#handleTurnWheel, { passive: false })
    }
    // Mount the pages within ~2 viewports of the viewport and flag them
    // visible, giving the ~400 ms-per-page render enough lead time to finish
    // before a page scrolls into view; unmount the rest unless they hold a
    // frame. #scheduleScrollPages decides what to actually load (nearest
    // first, bounded concurrency) and evict.
    #updateScrollWindow() {
        // WebKit counts the stops, and goes to another page when one before it
        // comes or goes: a swipe leaves the pages be while it has the next one.
        if (this.#swipeStops) {
            const index = this.#getScrollIndex()
            const near = this.#scrollPages.slice(Math.max(0, index - 1), index + 2)
            if (near.every(page => this.#scrollMounted.has(page))) return
        }
        const view = this.#scrollViewLength()
        const pos = this.#scrollProgression()
        const [from, to] = findScrollPageRange(this.#scrollLayout, pos - 2 * view, pos + 3 * view)
        let changed = false
        for (const page of this.#scrollMounted) {
            if (page.index >= from && page.index < to) continue
            if (page.visible) changed = true
            page.visible = false
            // Scrolling back to a page that failed to load asks for it again.
            if (page.state !== 'loading' && page.state !== 'loaded') this.#teardownScrollPage(page)
        }
        for (let i = from; i < to; i++) {
            const page = this.#scrollPages[i]
            if (!page.visible) changed = true
            page.visible = true
            if (!this.#scrollMounted.has(page)) this.#mountScrollPage(page)
        }
        if (changed) this.#scheduleScrollPages()
    }
    // Insert in index order: a later page paints over an earlier one where
    // they overlap, and readers of `.scroll-page` expect strip order.
    #mountScrollPage(page) {
        let next = null
        for (const other of this.#scrollMounted)
            if (other.index > page.index && (!next || other.index < next.index)) next = other
        this.#scrollContainer.insertBefore(page.el, next?.el
            ?? (this.#endStop === null ? null : this.#endPage))
        this.#scrollMounted.add(page)
        this.#placeScrollPage(page)
    }
    #placeScrollPage(page) {
        const scale = this.#scrollPageScale(page)
        const start = `${this.#scrollLayout.starts[page.index]}px`
        const isTall = this.#getLengthLeft(page.index) > 1
        Object.assign(page.el.style, {
            width: `${page.vpWidth * scale}px`,
            height: `${this.#fitsScrollPages ? this.#scrollLayout.sizes[page.index] : page.vpHeight * scale}px`,
        })
        if (this.#scrollHorizontal) page.el.style.insetInlineStart = start
        else page.el.style.top = start
        page.el.classList.toggle('tall', isTall)
        page.el.classList.toggle('in-parts', this.#getPartStops(page.index).length > 0)
        this.#markSwipeReach(page)
    }
    #markSwipeReach({ el, index }) {
        const [first, last] = this.#swipeReach
        el.classList.toggle('out-of-reach', index < first || index > last)
    }
    // What a page zoomed taller than the view has more than it can show at once.
    #getLengthLeft(index) {
        return this.#scrollLayout.sizes[index] - this.clientHeight
    }
    // The next part of a page, or its end, can be so near that the finger lifts
    // past it, and the browser would go on to the next page: while there is
    // more of the page to come, the swipe ends on this one. A few px are not
    // more: the last swipe can have come to rest that far off its stop.
    #setSwipeReach() {
        if (!this.#scrollMode || !this.#stopsAtPages) return
        const index = this.#getScrollIndex()
        // A page with one stop has no more to come.
        const all = this.#getStops(index)
        const stops = all.length > 1 ? all : []
        this.#swipeReach = [
            stops.some(stop => stop < this.scrollTop - 5) ? index : 0,
            stops.some(stop => stop > this.scrollTop + 5) ? index : Infinity,
        ]
        for (const page of this.#scrollMounted) this.#markSwipeReach(page)
    }
    // A busy browser learns of the stops late. If the finger has lifted by then,
    // the strip can be past the next one, and goes on to another. So keep the
    // first stop past where the finger let go, for the strip to go back to.
    // Not for a swipe that began while the strip was still moving. iOS has no
    // touch events for one, only for the first swipe of several in a row, and
    // doesn't go past a stop.
    #setSwipeLimit(touch) {
        this.#swipeLimit = null
        if (!this.#swipeFrom || !touch || isWebKit) return
        const travel = this.#swipeFrom.y - touch.screenY
        const step = Math.sign(travel)
        const lifted = this.#swipeFrom.pos + travel
        const [first, last] = this.#swipeReach
        const stops = this.#scrollPages.slice(first, last + 1).flatMap(({ index }) =>
            this.#getStops(index).map((pos, nth) => ({ index, nth, pos, step })))
        if (step < 0) stops.reverse()
        this.#swipeLimit = stops.find(({ pos }) => (pos - lifted) * step > 1) ?? stops.at(-1)
    }
    // Fit Page in the vertical strip: every page fits the view whole and has it
    // to itself. Pages with no gap between them (Webtoon Mode) are one long
    // picture, with no page to fit.
    get #fitsScrollPages() {
        return !this.#scrollHorizontal
            && this.getAttribute('scroll-zoom') === 'fit-page'
            && this.getAttribute('scroll-gap') !== '0'
    }
    // Then the strip also moves a page at a time, unless the reader is moving
    // it on its own (`free-scroll`), as auto scroll does.
    get #stopsAtPages() {
        return this.#fitsScrollPages && !this.hasAttribute('free-scroll')
    }
    // Where a swipe stops on a page: at each part, or at both ends of a page
    // zoomed taller than the view.
    #getStops(index) {
        const start = this.#scrollLayout.starts[index]
        const left = this.#getLengthLeft(index)
        const parts = this.#getPartStops(index)
        const stops = parts.length ? parts : left > 1 ? [start, start + left] : [start]
        return this.#endStop !== null && index === this.#scrollPages.length - 1
            ? [...stops, this.#endStop] : stops
    }
    // Where the end page starts on the strip, or null
    get #endStop() {
        return this.#scrollContainer?.contains(this.#endPage)
            ? Math.max(this.#scrollLayout.total, this.#scrollViewLength()) : null
    }
    // Where Fit Page stops on a page shown in parts, one below the other
    // (`doc.pageParts`): at each part, unless one is zoomed taller than the view.
    #getPartStops(index) {
        const page = this.#scrollPages[index]
        if (!page.parts || !this.#fitsScrollPages) return []
        const scale = this.#scrollPageScale(page)
        if (page.parts.some(part => part.height * scale > this.clientHeight + 1)) return []
        const start = this.#scrollLayout.starts[index]
        const end = start + this.#scrollLayout.sizes[index] - this.clientHeight
        return page.parts.map(part => Math.min(start + part.y * scale, end))
    }
    // What Fit Page fits into the view: the page, or each part of it.
    #getFitHeight(page) {
        return page.parts ? Math.max(...page.parts.map(part => part.height)) : page.vpHeight
    }
    // Scale fitting a page to the strip's cross axis, or whole into the view.
    #scrollPageScale(page) {
        const fitsHeight = this.clientHeight
            / (this.#fitsScrollPages ? this.#getFitHeight(page) : page.vpHeight)
        const fitsWidth = this.clientWidth / page.vpWidth
        return (this.#scrollHorizontal ? fitsHeight
            : this.#fitsScrollPages ? Math.min(fitsWidth, fitsHeight) : fitsWidth) * this.#scaleFactor
    }
    // Recompute where every page sits, size the strip, and move the mounted
    // pages into place. The gap scales with the zoom so the committed layout
    // matches the pinch preview, whose transform scales the whole container,
    // gaps included.
    #layoutScrollPages() {
        const horizontal = this.#scrollHorizontal
        const { clientWidth, clientHeight } = this
        const wholePages = this.#fitsScrollPages
        const sizes = this.#scrollPages.map(page => {
            const size = (horizontal ? page.vpWidth : page.vpHeight) * this.#scrollPageScale(page)
            return wholePages ? Math.max(size, clientHeight) : size
        })
        const gap = parseFloat(scrollGapToCss(this.getAttribute('scroll-gap')) ?? 4)
        this.#scrollLayout = layoutScrollPages({
            sizes,
            gap: gap * this.#scaleFactor,
            overlap: computeScrollPageOverlap({ gap, devicePixelRatio: window.devicePixelRatio || 1 }),
        })
        const total = `${this.#scrollLayout.total}px`
        // Whole pages can all be narrower than the view: the widest counts.
        this.#scrollCross = wholePages
            ? this.#scrollPages.reduce((max, page) => Math.max(max, page.vpWidth * this.#scrollPageScale(page)), 0)
            : (horizontal ? clientHeight : clientWidth) * this.#scaleFactor
        const cross = `${this.#scrollCross}px`
        const middle = wholePages && ((this.#lockedPanX ?? this.scrollLeft) + clientWidth / 2)
            / this.#scrollContainer.offsetWidth
        this.#scrollContainer.classList.toggle('whole-pages', wholePages)
        this.#scrollContainer.style.width = horizontal ? total : cross
        this.#scrollContainer.style.height = horizontal ? cross : total
        if (this.hasAttribute('end-page')) {
            this.#endPage.style.cssText = horizontal ? `width: ${clientWidth}px`
                : wholePages ? `height: ${clientHeight}px` : ''
            if (!this.#scrollContainer.contains(this.#endPage)) this.#scrollContainer.append(this.#endPage)
        } else this.#endPage.remove()
        if (wholePages) {
            // They sit in the middle of the strip, however wide the widest one
            // is: what is in the middle of the view stays there.
            const x = middle * this.#scrollContainer.offsetWidth - clientWidth / 2
            if (this.#lockedPanX !== null) this.#setLockedPanX(x)
            else this.scrollLeft = x
        }
        for (const page of this.#scrollMounted) this.#placeScrollPage(page)
    }
    // Load the nearest visible idle pages and evict the farthest off-screen ones,
    // honouring the concurrency and in-memory caps. Re-run whenever visibility or
    // load state changes so a finished load immediately pulls in the next page.
    #scheduleScrollPages() {
        // While pinching, loading/evicting pages would resize placeholders and
        // drift the scroll position, breaking the preview-to-commit alignment.
        if (this.#pinch) return
        const currentIndex = this.#getScrollIndex()
        const { load, evict } = planScrollModePages({
            pages: this.#scrollPages,
            currentIndex,
            maxLoaded: this.#scrollMaxLoaded,
            maxConcurrent: this.#scrollDrawsPages ? 1 : this.#scrollMaxConcurrent,
            loadingCount: this.#scrollLoadingCount,
        })
        // See #updateScrollWindow.
        if (!this.#swipeStops)
            for (const index of evict) this.#teardownScrollPage(this.#scrollPages[index])
        for (const index of load) this.#loadScrollPage(this.#scrollPages[index])
    }
    #handleScrollEvent = () => {
        // Drop iframe interaction while the host is actively scrolling so the
        // scroll stays native-smooth (the iframe's own pointer handlers can't
        // hijack it), then restore it on settle so text selection and taps work
        // again.
        this.#updateScrollWindow()
        this.#scrolling = true
        this.#setScrollIframeInteraction(false)
        this.#awaitScrollRest()
    }
    #awaitScrollRest(last) {
        if (this.#scrollIdleTimer) clearTimeout(this.#scrollIdleTimer)
        this.#scrollIdleTimer = setTimeout(() => {
            // Pages coming in can hold the scroll events up for longer than
            // that: a turn or a swipe is over when it has stopped moving.
            if (this.#turning || this.#swipeStops) {
                if (this.scrollTop !== last) return this.#awaitScrollRest(this.scrollTop)
                if (this.#turning) {
                    this.#scrollToPage(this.#scrollCurrentIndex, undefined, this.#scrollPlacedAt)
                    // The browser still adds what it had scrolled of the turn
                    // and not shown yet: look again whether it is there.
                    this.#turnStarted = true
                    if (!this.#turning) return this.#awaitScrollRest()
                }
            }
            this.#turnStarted = false
            const scrolled = this.#scrolling
            this.#scrolling = false
            this.#setScrollIframeInteraction(true)
            if (!this.#touching && !this.#dragging) {
                const limit = this.#swipeLimit
                this.#setSwipeStops(false)
                if (this.#stopsAtPages && !this.#pinch) {
                    const pos = limit && this.#getStops(limit.index)[limit.nth]
                    if (limit && (this.scrollTop - pos) * limit.step > 5)
                        this.#scrollToPage(limit.index, this.#turnBehavior, pos)
                    else this.#restOnScrollPage(this.#getScrollIndex(), this.#turnBehavior)
                    // It isn't at rest until it is there: reported before, the
                    // place would be the reader's, and the way back would end
                    // there on a busy machine. A swipe that still pushes on at
                    // the end of the strip cancels this without a scroll event.
                    if (this.#turning) return this.#awaitScrollRest()
                }
            }
            // Report location only after scroll settles to avoid
            // expensive React re-renders on every frame
            if (scrolled) this.#reportScrollLocation()
        }, 150)
    }
    // Let the browser stop a swipe at the next page. Only until it has: the
    // pages around it come, go and change size at rest (see #updateScrollWindow).
    #setSwipeStops(on) {
        on &&= this.#scrollMode && this.#stopsAtPages
        if (on === this.#swipeStops) return
        this.#swipeStops = on
        this.#swipeLimit = null
        this.style.scrollSnapType = on ? 'y mandatory' : ''
        if (on) this.#scrollPlacedAt = null
        if (!on && this.#scrollContainer) {
            this.#updateScrollWindow()
            this.#scheduleScrollPages()
        }
    }
    // Whether a turn of Fit Page is still on its way to its page.
    get #turning() {
        return this.#turnStarted && this.#scrollPlacedAt !== null
            && Math.abs(this.#scrollPlacedAt - this.scrollTop) >= 1
    }
    // Rest on a whole page or part of one, or anywhere on one zoomed taller than
    // the view.
    #restOnScrollPage(index, behavior) {
        const { starts, sizes } = this.#scrollLayout
        const isOff = pos => Math.abs(pos - this.scrollTop)
        // More of the end page is on screen than of the last page
        const endStop = this.#endStop
        if (endStop !== null && this.scrollTop > endStop - this.clientHeight / 2) {
            if (isOff(endStop) >= 1) this.#scrollToPage(index, behavior, endStop)
            return
        }
        const stops = this.#getPartStops(index)
        const pos = stops.length ? stops.reduce((a, b) => isOff(b) < isOff(a) ? b : a)
            : clamp(this.scrollTop, starts[index], starts[index] + sizes[index] - this.clientHeight)
        if (Math.abs(pos - this.scrollTop) >= 1) this.#scrollToPage(index, behavior, pos)
    }
    // Go on by a page, after what is left to show of one zoomed taller than the
    // view. A turn during the last one goes on from the page that is headed for.
    #turnScrollPage(step, distance = this.clientHeight) {
        const { index, pos, end, left, onEndPage } = this.#leftOfScrollPage(step)
        const stops = this.#getPartStops(index).filter(stop => (stop - pos) * step > 1)
        if (stops.length) this.#scrollToPage(index, this.#turnBehavior, stops.at(step > 0 ? 0 : -1))
        else if (onEndPage && step < 0) this.#scrollToPage(index, this.#turnBehavior, end(index))
        else if (left > 1) this.#scrollToPage(index, this.#turnBehavior, pos + step * Math.min(left, distance))
        else if (this.#scrollPages[index + step])
            this.#scrollToPage(index + step, this.#turnBehavior, step > 0 ? undefined : end(index - 1))
        else if (step > 0 && this.#endStop !== null)
            this.#scrollToPage(index, this.#turnBehavior, this.#endStop)
    }
    #leftOfScrollPage(step) {
        const { starts, sizes } = this.#scrollLayout
        const placed = this.#scrollPlacedAt
        const index = placed === null ? this.#getScrollIndex() : this.#scrollCurrentIndex
        const pos = placed ?? this.scrollTop
        const end = index => starts[index] + sizes[index] - this.clientHeight
        const onEndPage = this.#endStop !== null && pos >= this.#endStop - 1
        return { index, pos, end, onEndPage,
            left: onEndPage ? 0 : step > 0 ? end(index) - pos : pos - starts[index] }
    }
    // One wheel gesture turns one page: a notch, or a trackpad swipe with the
    // momentum after it. One that scrolled a page taller than the view ends
    // with that page.
    #handleTurnWheel = e => {
        if (!this.#stopsAtPages || e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
        // While the page is busy, say drawing the page just turned to, the next
        // event is handled late, and the browser merges those behind it into
        // one that happened late. Only a pause in both times ends a gesture.
        // Each page's document has a clock of its own.
        const handled = performance.now()
        const happened = (e.view ?? window).performance.timeOrigin + e.timeStamp
        const last = this.#wheelGesture
        const paused = Math.min(handled - last.handled, happened - last.happened) > 200
        // Lines count as 40 px
        const distance = e.deltaY * (e.deltaMode ? 40 : 1)
        // A trackpad is swiped anew before the momentum of the last swipe, which
        // only dies down, has ended: the wheel was slowing down and speeds up.
        // The middle of five speeds, in px per ms, leaves out a stray one.
        const speeds = [...paused ? [] : last.speeds,
            Math.abs(distance) / clamp(happened - last.happened, 8, 200)].slice(-5)
        const speed = speeds.length < 5 ? 0 : [...speeds].sort((a, b) => a - b)[2]
        const swiped = last.spent && last.low < last.high * 0.6 && speed > last.low * 1.75 + 0.2
        if (paused || swiped) this.#wheelGesture = { travel: 0, spent: false, high: 0, low: 0 }
        const gesture = Object.assign(this.#wheelGesture, { handled, happened, speeds })
        gesture.low = speed > gesture.high ? speed : Math.min(gesture.low, speed)
        gesture.high = Math.max(gesture.high, speed)
        const step = Math.sign(e.deltaY)
        const { index, left } = this.#leftOfScrollPage(step)
        if (left > 1 && !this.#getPartStops(index).length) {
            gesture.spent = true
            this.#scrollPlacedAt = null
            return
        }
        e.preventDefault()
        // Less than 30 px is a brush of the trackpad.
        gesture.travel += distance
        if (gesture.spent || Math.abs(gesture.travel) < 30) return
        gesture.spent = true
        this.#turnScrollPage(step)
    }
    #handleScrollWheel = e => {
        const delta = computeScrollWheelDelta({
            deltaX: e.deltaX, deltaY: e.deltaY, ctrlKey: e.ctrlKey,
            horizontal: this.#scrollHorizontal, rtl: this.rtl,
            verticalOverflow: this.scrollHeight > this.clientHeight + 1,
        })
        if (!delta) return
        e.preventDefault()
        this.scrollBy({ left: delta.left, behavior: 'auto' })
    }
    #setScrollIframeInteraction(enabled) {
        const value = enabled ? 'auto' : ''
        for (const page of this.#scrollMounted) {
            if (page.frame?.iframe) {
                page.frame.iframe.style.pointerEvents = value
            }
        }
    }
    #destroyScrollMode(navigate = true) {
        // A pinch on the strip ends with it: no strip loads pages during one.
        if (this.#pinch) this.#clearPinch()
        // Use the cached scroll index because by the time attributeChangedCallback
        // fires, the CSS has already switched from block/scroll to flex layout,
        // making #getScrollIndex() return incorrect positions
        const currentIndex = this.#scrollCurrentIndex >= 0
            ? this.#scrollCurrentIndex : this.#getScrollIndex()
        this.removeEventListener('scroll', this.#handleScrollEvent)
        this.removeEventListener('wheel', this.#handleScrollWheel)
        this.removeEventListener('wheel', this.#handleTurnWheel)
        if (this.#scrollIdleTimer) {
            clearTimeout(this.#scrollIdleTimer)
            this.#scrollIdleTimer = null
        }
        // Clean up all scroll page frames and overlayers
        for (const page of this.#scrollPages) {
            this.#teardownScrollPage(page)
        }
        this.#scrollPages = []
        // The next strip is measured afresh, or entering scrolled mode again
        // would place the reader by this one's pages (page 1 at the top).
        this.#scrollLayout = layoutScrollPages({ sizes: [], gap: 0, overlap: 0 })
        this.#scrollMounted.clear()
        this.#scrollLoadGen.clear()
        this.#scrollLoadingCount = 0
        this.#scrollCurrentIndex = -1
        if (this.#scrollContainer) {
            // A spread kept from before the strip can hold it
            if (this.#endStop !== null) this.#hideEndPage()
            this.#scrollContainer.remove()
            this.#scrollContainer = null
        }

        // Reset scroll position left over from scroll mode
        this.#clearLockedPanX()
        this.scrollTop = 0
        this.scrollLeft = 0
        // Must run even when navigate is false (axis rebuild): otherwise a
        // horizontal-RTL -> vertical switch would leave the host direction
        // rtl and the vertical re-init would inherit it.
        this.style.removeProperty('direction')

        if (navigate) {
            // Restore paginated content
            for (const child of Array.from(this.#root.children)) {
                child.style.display = ''
            }

            // Navigate to the page we were on
            if (currentIndex >= 0) {
                const section = this.book.sections[currentIndex]
                if (section) {
                    const spread = this.getSpreadOf(section)
                    if (spread) {
                        this.#index = -1
                        this.goToSpread(spread.index, spread.side, 'page')
                    }
                }
            }
        }
    }
    // Create an iframe directly inside the page placeholder (no reparenting)
    async #createScrollFrame(pageData, srcOption) {
        const srcOptionIsString = typeof srcOption === 'string'
        const src = srcOptionIsString ? srcOption : srcOption?.src
        const data = srcOptionIsString ? null : srcOption?.data
        const onZoom = srcOptionIsString ? null : srcOption?.onZoom

        const element = document.createElement('div')
        element.setAttribute('dir', 'ltr')
        element.style.position = 'relative'
        const iframe = document.createElement('iframe')
        element.append(iframe)
        Object.assign(iframe.style, {
            border: '0',
            display: 'none',
            overflow: 'hidden',
        })
        iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts')
        iframe.setAttribute('scrolling', 'no')
        iframe.setAttribute('part', 'filter')
        // Place directly in the placeholder — no root append + reparent
        pageData.el.append(element)

        if (!src) return { blank: true, element, iframe }
        return new Promise(resolve => {
            iframe.addEventListener('load', async () => {
                const doc = iframe.contentDocument
                this.#applyPanLock(doc)
                this.#followFingers(doc.defaultView)
                this.#dragByPicture(doc)
                iframe.dataset.sectionIndex = pageData.index
                this.dispatchEvent(new CustomEvent('load', { detail: { doc, index: pageData.index } }))
                const { width, height } = await getViewport(doc, this.defaultViewport)
                resolve({
                    element, iframe,
                    width: parseFloat(width),
                    height: parseFloat(height),
                    onZoom,
                })
            }, { once: true })
            if (data) {
                iframe.srcdoc = data
            } else {
                iframe.src = src
            }
        })
    }
    async #loadScrollPage(pageData) {
        if (pageData.state !== 'idle') return
        pageData.state = 'loading'
        this.#scrollLoadingCount++

        // Generation counter to detect stale loads
        const gen = (this.#scrollLoadGen.get(pageData.index) || 0) + 1
        this.#scrollLoadGen.set(pageData.index, gen)

        let release = pageData.section.retain?.()
        try {
            const src = await pageData.section.load?.()
            // Bail if cancelled or mode changed
            if (this.#scrollLoadGen.get(pageData.index) !== gen || !this.#scrollMode) {
                pageData.state = 'idle'
                return
            }
            // No content for this page: mark terminal so the post-completion
            // reschedule does not re-pick it forever (a visible idle page is
            // always a load candidate).
            if (!src) { pageData.state = 'error'; return }

            // Torn down with the page from here on: its frame, taken out of the
            // document, would never load and return here.
            pageData.release = release
            release = null
            const frame = await this.#createScrollFrame(pageData, src)
            this.#scrollDrawsPages = !!frame.onZoom
            // Bail if cancelled during frame creation
            if (this.#scrollLoadGen.get(pageData.index) !== gen || !this.#scrollMode) {
                frame.element?.remove()
                pageData.state = 'idle'
                return
            }

            pageData.frame = frame
            pageData.state = 'loaded'
            // A turn of Fit Page still on its way goes on to its page.
            const scrollAnchor = this.#turning ? null : this.#captureScrollModeAnchor()
            // Update dimensions from actual page viewport
            if (frame.width && frame.height && (frame.width !== pageData.vpWidth
                || frame.height !== pageData.vpHeight)) {
                pageData.vpWidth = frame.width
                pageData.vpHeight = frame.height
                pageData.parts = frame.iframe?.contentDocument.pageParts
                // Under a pinch that would move the pages away from the
                // fingers; its end lays them out.
                if (!this.#pinch) this.#layoutScrollPages()
            }
            this.#renderScrollPage(pageData)
            this.#restoreScrollModeAnchor(scrollAnchor)
            this.#updateScrollWindow()

            // Make the page interactive right away when idle so text selection
            // and taps work without first scrolling. While scrolling, leave it
            // inert (the scroll-settle handler turns it back on) so its pointer
            // handlers can't hijack the native scroll.
            if (!this.#scrolling && !this.#pinch && frame.iframe) {
                frame.iframe.style.pointerEvents = 'auto'
            }

            // Create overlayer
            const doc = frame.iframe.contentDocument
            if (doc) {
                this.dispatchEvent(new CustomEvent('create-overlayer', {
                    detail: {
                        doc, index: pageData.index,
                        attach: overlayer => {
                            this.#overlayers.set(pageData.index, overlayer)
                            frame.element.append(overlayer.element)
                            applyOverlayerViewBox(frame, overlayer)
                        },
                    },
                }))
                // During the brief idle window after scrolling settles the
                // iframe is interactive (pointer-events: auto), so the first
                // wheel tick of a new gesture lands on it (readest#4727).
                // Vertical mode: the browser already chains that tick to the
                // host scroller natively (a single smooth scroll, matching the
                // page margins) — so JS must NOT scroll the host itself, or the
                // manual scroll stacks on top of the native one and the page
                // jumps twice as far in an instant lurch. Horizontal mode: the
                // host only overflows horizontally, so native chaining cannot
                // consume a vertical tick at all — without translating it here,
                // the first tick of every gesture over a page is simply lost.
                // computeScrollWheelDelta returns null whenever `horizontal` is
                // false, so this never scrolls in the vertical case, and its
                // other guards (pinch, vertical overflow, horizontal-dominant
                // pans) keep this a no-op wherever native handling still
                // applies — so the translated scroll can never stack on a
                // native one either.
                doc.addEventListener('wheel', this.#handleTurnWheel, { passive: false })
                doc.addEventListener('wheel', e => {
                    // A pinch (ctrl+wheel) doesn't scroll, so nothing would
                    // settle to give the pages their input back, and the rest
                    // of the gesture would miss them.
                    if (e.ctrlKey || e.defaultPrevented) return
                    this.#setScrollIframeInteraction(false)
                    const delta = computeScrollWheelDelta({
                        deltaX: e.deltaX, deltaY: e.deltaY, ctrlKey: e.ctrlKey,
                        horizontal: this.#scrollHorizontal, rtl: this.rtl,
                        verticalOverflow: this.scrollHeight > this.clientHeight + 1,
                    })
                    if (delta) this.scrollBy({ left: delta.left, behavior: 'auto' })
                }, { passive: true })
            }
            // See #scrollDrawsPages. A failed draw leaves the page loaded.
            await frame.rendered?.catch(() => {})
        } catch (e) {
            console.warn('Failed to load scroll page', pageData.index, e)
            // Terminal state: leaving it 'idle' would let the post-completion
            // reschedule retry a persistently failing page in a tight async loop.
            pageData.state = 'error'
        } finally {
            release?.()
            this.#scrollLoadingCount = Math.max(0, this.#scrollLoadingCount - 1)
            // A concurrency slot freed up: pull in the next nearest page (and
            // apply any pending eviction now that this page's state has settled).
            if (this.#scrollMode) this.#scheduleScrollPages()
        }
    }
    // Remove a loaded scroll page's frame and overlayer
    #teardownScrollPage(pageData) {
        // Bump generation to cancel any in-progress load
        const gen = (this.#scrollLoadGen.get(pageData.index) || 0) + 1
        this.#scrollLoadGen.set(pageData.index, gen)

        if (pageData.frame) {
            const idx = pageData.index
            this.#overlayers.delete(idx)
            pageData.frame.element?.remove()
        }
        pageData.release?.()
        pageData.release = null
        pageData.frame = null
        pageData.state = 'idle'
        if (!pageData.visible && this.#scrollMounted.delete(pageData)) pageData.el.remove()
    }
    #renderScrollMode() {
        // Fit pages to the client box: a classic scrollbar along the strip takes
        // room from the border box, and pages that fill it overflow sideways.
        const { clientWidth: hostWidth, clientHeight: hostHeight } = this
        if (!this.#scrollContainer || !(this.#scrollHorizontal ? hostHeight : hostWidth)) return
        // The page being read. The position can't tell: it is still the old
        // layout's, and the size of the view may already be the new one.
        const index = this.#scrollCurrentIndex
        // Every page fits the strip's cross axis, so that length stands in for
        // the fit scale. Fit Page has a scale per page.
        const page = this.#fitsScrollPages && this.#scrollPages[index]
        this.#holdScale(box => page
            ? Math.min(box.width / page.vpWidth, box.height / this.#getFitHeight(page))
            : this.#scrollHorizontal ? box.height : box.width)
        // A pinch commit restores the spot under the fingers (both axes) so the
        // zoom lands exactly where the live preview showed it; every other
        // re-render keeps the reader's vertical position via the top anchor.
        const scrollAnchor = this.#pinchAnchor ? null : this.#captureScrollModeAnchor()
        this.#layoutScrollPages()
        for (const page of this.#scrollMounted) {
            if (page.state === 'loaded' && page.frame) {
                this.#renderScrollPage(page)
            }
        }
        // Clamp the locked offset to the resized strip, as the browser would
        // clamp scrollLeft.
        if (this.#lockedPanX !== null) this.#setLockedPanX(this.#lockedPanX)
        this.#applyPendingPanX()
        if (this.#pinchAnchor) this.#restorePinchAnchor(hostWidth, hostHeight)
        else this.#restoreScrollModeAnchor(scrollAnchor)
        if (this.#stopsAtPages && index >= 0)
            this.#restOnScrollPage(scrollAnchor ? index : this.#getScrollIndex())
        this.#updateScrollWindow()
        // After a pinch, which holds page loads back, also when that left the
        // window as it was.
        this.#scheduleScrollPages()
    }
    #renderScrollPage(pageData) {
        const { clientWidth: hostWidth, clientHeight: hostHeight } = this
        if (!(this.#scrollHorizontal ? hostHeight : hostWidth) || !pageData.frame) return
        const { vpWidth: vw, vpHeight: vh, frame } = pageData
        const scale = this.#scrollPageScale(pageData)

        if (frame.onZoom) {
            const p = frame.onZoom({
                doc: frame.iframe.contentDocument,
                scale,
                pageColors: this.#pageColors,
            })
            if (p?.then) {
                // A render that finds the page already drawn returns at once,
                // so wait on every render begun: the text layer is in place
                // once they all settle.
                const refreshed = p.then(() => this.#refreshOverlayerForFrame(frame))
                frame.rendered = Promise.all([frame.rendered, refreshed])
                frame.rendered.catch(error => console.warn('Failed to render scroll page', error))
            }
            Object.assign(frame.iframe.style, {
                width: `${vw * scale}px`,
                height: `${vh * scale}px`,
                transform: 'none',
                display: 'block',
            })
        } else {
            Object.assign(frame.iframe.style, {
                width: `${vw}px`,
                height: `${vh}px`,
                transform: `scale(${scale})`,
                transformOrigin: 'top left',
                display: 'block',
            })
        }
        Object.assign(frame.element.style, {
            width: `${vw * scale}px`,
            height: `${vh * scale}px`,
        })

        const overlayer = this.#overlayers.get(pageData.index)
        if (overlayer) {
            Object.assign(overlayer.element.style, {
                position: 'absolute',
                top: '0',
                left: '0',
                width: `${vw * scale}px`,
                height: `${vh * scale}px`,
            })
            applyOverlayerViewBox(frame, overlayer)
            overlayer.redraw()
        }
    }
    // The page under the middle of the viewport, or the one after the gap
    // the middle falls in.
    #getScrollIndex() {
        if (!this.#scrollPages.length) return -1
        const mid = this.#scrollProgression() + this.#scrollViewLength() / 2
        const [index] = findScrollPageRange(this.#scrollLayout, mid, mid)
        return Math.min(index, this.#scrollPages.length - 1)
    }
    // An e-ink screen draws each step of a smooth scroll, and smears.
    get #turnBehavior() {
        return this.hasAttribute('eink') ? 'instant' : 'smooth'
    }
    #scrollToPage(index, behavior, start = this.#scrollLayout.starts[index] ?? 0) {
        // The pages a jump needs come in with it (see #updateScrollWindow).
        this.#setSwipeStops(false)
        if (behavior) this.scrollTo(this.#scrollHorizontal
            ? { left: this.rtl ? -start : start, behavior }
            : { top: start, behavior })
        else {
            this.#setScrollProgression(start)
            this.#updateScrollWindow()
        }
        this.#turnStarted = this.#fitsScrollPages && behavior === 'smooth'
        this.#scrollCurrentIndex = index
        this.#scrollPlacedAt = Math.min(start,
            Math.max(0, this.#scrollTotalLength() - this.#scrollViewLength()))
    }
    #reportScrollLocation() {
        // A page the strip was put at stays the reader's page until the strip
        // scrolls away: with pages smaller than half the view, the middle of
        // it is on the next page, and reporting that moved the reader on a
        // page each time a book was opened (readest #8949).
        const placed = this.#scrollPlacedAt !== null
            && Math.abs(this.#scrollProgression() - this.#scrollPlacedAt) < 1
        if (!placed) this.#scrollPlacedAt = null
        const index = placed ? this.#scrollCurrentIndex : this.#getScrollIndex()
        if (index < 0) return
        this.#scrollCurrentIndex = index
        this.dispatchEvent(new CustomEvent('relocate', { detail:
            { reason: 'scroll', range: null, index, fraction: 0, size: 1 } }))
    }
    #goLeft() {
        if (this.#center || this.#left?.blank) return
        if (this.#portrait && this.#left?.element?.style?.display === 'none') {
            this.#side = 'left'
            this.#render(this.#side, true)
            this.#reportLocation('page')
            return true
        }
    }
    #goRight() {
        if (this.#center || this.#right?.blank) return
        if (this.#portrait && this.#right?.element?.style?.display === 'none') {
            this.#side = 'right'
            this.#render(this.#side, true)
            this.#reportLocation('page')
            return true
        }
    }
    open(book) {
        this.book = book
        this.#pairedFrom = null
        this.defaultViewport = book.rendition?.viewport
        this.rtl = book.dir === 'rtl'

        this.#spread()
        if (this.#scrollMode) this.#initScrollMode()
    }
    #spread(mode) {
        const book = this.book
        const { rendition } = book
        const rtl = this.rtl
        const ltr = !rtl
        this.spread = mode || rendition?.spread
        const pairedSides = this.#getPairedSides()

        if (this.spread === 'none')
            this.#spreads = book.sections.map(section => ({ center: section }))
        else this.#spreads = book.sections.reduce((arr, section, i) => {
            const last = arr[arr.length - 1]
            const pageSpread = pairedSides.get(section) ?? section.pageSpread
            const newSpread = () => {
                const spread = {}
                arr.push(spread)
                return spread
            }
            if (pageSpread === 'center') {
                const spread = last.center || last.left || last.right ? newSpread() : last
                spread.center = section
            }
            else if (pageSpread === 'left') {
                const spread = last.center || last.left || ltr && i ? newSpread() : last
                spread.left = section
            }
            else if (pageSpread === 'right') {
                const spread = last.center || last.right || rtl && i ? newSpread() : last
                spread.right = section
            }
            else if (ltr) {
                if (last.center || last.right) newSpread().left = section
                else if (last.left || !i) last.right = section
                else last.left = section
            }
            else {
                if (last.center || last.left) newSpread().right = section
                else if (last.right || !i) last.left = section
                else last.right = section
            }
            return arr
        }, [{}])
        if (this.hasAttribute('end-page')) this.#spreads.push({ center: this.#endSection })
    }
    #getPairedSides() {
        const sides = new Map()
        const { sections } = this.book
        const from = sections.indexOf(this.#pairedFrom)
        const [near, far] = this.rtl ? ['right', 'left'] : ['left', 'right']
        for (const step of [1, -1])
            for (let i = from; sections[i] && sections[i].pageSpread !== 'center'; i += step)
                sides.set(sections[i], (i - from) % 2 ? far : near)
        return sides
    }
    #respread(spreadMode) {
        this.cancelPageTurn()
        this.#pairedFrom = null
        this.#turningBack = false
        if (this.#index === -1) return
        const section = this.book.sections[this.index]
        const onEndPage = this.#spreads[this.#index]?.center === this.#endSection
        this.#spread(spreadMode)
        const index = onEndPage ? this.#spreads.length - 1 : this.getSpreadOf(section).index
        this.#index = -1
        for (const frames of this.#prerenderedSpreads.values()) this.#discardFrames(frames)
        this.#prerenderedSpreads.clear()
        this.#spreadAccessTime.clear()
        this.#overlayers.clear()
        this.goToSpread(index, this.rtl ? 'right' : 'left', 'page')
    }
    // A section can find out as it loads that it is a spread of its own: a
    // streamed comic measures a page when its image arrives, and a wide one
    // marks itself `pageSpread: 'center'`. Regroup from the first spread that
    // changed; the spreads before it keep their objects and cached frames, so
    // a spread object still at its index is still current.
    // Returns false when it leaves the grouping alone (see keepShown).
    #regroup(keepShown = false) {
        const old = this.#spreads
        this.#spread(this.spread)
        const same = (a, b) => a && b
            && a.left === b.left && a.right === b.right && a.center === b.center
        let from = 0
        while (from < old.length && same(old[from], this.#spreads[from])) from++
        if (from === old.length && from === this.#spreads.length) {
            this.#spreads = old
            return
        }
        const spreads = [...old.slice(0, from), ...this.#spreads.slice(from)]
        // A spread that survives intact (a wide page before it only shifted
        // it) keeps its frames at its new index. A backward preload can shift
        // the spread on screen this way, so #index follows it too.
        const newIndexOf = index => index < from ? index
            : spreads.findIndex((spread, i) => i >= from && same(spread, old[index]))
        const shown = this.#index >= from ? newIndexOf(this.#index) : this.#index
        // A preload must not split the spread on screen: no index would name
        // the pages shown. Leave the grouping to the navigation that loads it.
        if (keepShown && this.#index >= 0 && shown < 0) {
            this.#spreads = old
            return false
        }
        this.#spreads = spreads
        if (shown >= 0) this.#index = shown
        // Any other spread on screen has to outlive the turn that leaves it
        // (readest#6239). So nothing is removed here: the frames move out of
        // reach of the new indices, and the trim evicts them by age.
        const moved = []
        for (const key of [...this.#prerenderedSpreads.keys()]) {
            const index = Number(/^spread-(\d+)$/.exec(key)?.[1] ?? -1)
            if (index < from) continue
            moved.push([newIndexOf(index), this.#prerenderedSpreads.get(key),
                this.#spreadAccessTime.get(key) ?? 0])
            this.#prerenderedSpreads.delete(key)
            this.#spreadAccessTime.delete(key)
        }
        for (const [index, frames, time] of moved) {
            const key = index >= 0 ? `spread-${index}` : `stale-${++this.#staleSpreads}`
            this.#prerenderedSpreads.set(key, frames)
            this.#spreadAccessTime.set(key, time)
        }
    }
    // After a regroup, go where the page a turn aimed at now sits: the page on
    // `side` of the spread it was headed for.
    #goToPageOf(spread, side, reason, drawFirst) {
        const section = spread.center ?? spread[side] ?? spread.left ?? spread.right
        const target = this.getSpreadOf(section)
        this.#index = -1
        return this.goToSpread(target.index, target.side, reason, drawFirst)
    }
    get columnCount() {
        return computeSpreadColumnCount({
            center: !!this.#center,
            portrait: this.#portrait,
            scrolled: this.#scrollMode,
            leftBlank: !this.#left || !!this.#left.blank,
            rightBlank: !this.#right || !!this.#right.blank,
        })
    }
    get index() {
        if (this.#scrollMode) return this.#scrollCurrentIndex >= 0
            ? this.#scrollCurrentIndex : this.#getScrollIndex()
        if (this.#index < 0 || !this.#spreads) return -1
        const spread = this.#spreads[this.#index]
        if (!spread) return -1
        if (spread.center === this.#endSection) return this.#indexBeforeEnd
        const section = spread.center ?? (this.#side === 'left'
            ? spread.left ?? spread.right : spread.right ?? spread.left)
        return this.book.sections.indexOf(section)
    }
    #showIndex(index) {
        if (this.#spreads[index].center === this.#endSection && this.#index >= 0)
            this.#indexBeforeEnd = this.index
        this.#index = index
    }
    get pageColors() {
        return this.#pageColors
    }
    // The reader assigns this on every page load; re-rendering for colors that
    // did not change re-rendered every loaded page and rebuilt its overlayer.
    set pageColors(value) {
        const old = this.#pageColors
        if (old?.background === value?.background && old?.foreground === value?.foreground
            && old?.keepImages === value?.keepImages) return
        this.cancelPageTurn()
        this.#pageColors = value
        this.#render()
    }
    get scrolled() {
        return this.#scrollMode
    }
    get scrollLocked() {
        return this.#scrollLocked
    }
    set scrollLocked(value) {
        this.#scrollLocked = value
    }
    #setOverflow(x, y) {
        this.#isOverflowX = x
        this.#isOverflowY = y
        this.toggleAttribute('overflowing-x', x)
        this.toggleAttribute('overflowing-y', y)
    }
    get isOverflowX() {
        return this.#isOverflowX
    }
    get isOverflowY() {
        return this.#isOverflowY
    }
    get atStart() {
        if (this.#scrollMode) return this.#scrollProgression() <= 0
        return this.getPageTurnKey(-1) === null
    }
    get atEnd() {
        if (this.#scrollMode)
            return this.#scrollProgression() + this.#scrollViewLength()
                >= this.#scrollTotalLength() - 2
        return this.getPageTurnKey(1) === null
    }
    // The end of the last page is on screen, or the end page after it
    get atLastPage() {
        if (this.#scrollMode) return this.#scrollProgression() + this.#scrollViewLength()
            >= Math.max(this.#scrollLayout.total, this.#scrollViewLength()) - 2
        const next = this.getPageTurnKey(1)
        return next === null || next === 'end'
    }
    // A flat turn moves the existing iframe elements. They are never detached,
    // copied to bitmaps, or redrawn while the finger is down.
    #syncTurnLayout() {
        const box = this.getBoundingClientRect()
        if (box.width !== this.#layoutBox?.width || box.height !== this.#layoutBox?.height) this.#render()
    }
    async preparePageTurn(forward) {
        if (!this.#pageTurn) this.#syncTurnLayout()
        return !!(await this.#preparePageTurn(forward))
    }
    get #pageTurnScaleFactor() {
        return this.#zoom === 'fit-page' ? Math.min(1, this.#scaleFactor) : 1
    }
    async #preparePageTurn(forward, turn) {
        const key = this.getPageTurnKey(forward ? 1 : -1)
        if (!key || this.#scrollMode || this.#destroyed) return false
        const [indexText, explicitSide] = key.split(':')
        const index = key === 'end' ? this.#spreads.length - 1 : Number(indexText)
        return this.#prepareTurnTo(forward, index, explicitSide || undefined, turn)
    }
    async #prepareTurnTo(forward, index, explicitSide, turn) {
        // Pin the destination while it loads and draws: a preload finishing
        // meanwhile trims the cache, and must not detach these frames.
        if (turn) turn.index = index
        const spread = this.#spreads[index]
        const frames = await this.#loadSpreadFrames(index)
        if (!frames) {
            if (this.#destroyed) return false
            // The load regrouped the spreads: turn to where the page it aimed
            // at now sits, as #goToPageOf does for navigation.
            const near = explicitSide ?? (forward !== this.rtl ? 'left' : 'right')
            const target = this.getSpreadOf(spread.center ?? spread[near] ?? spread.left ?? spread.right)
            if (!target) return false
            const portrait = this.#portrait && !this.#spreads[target.index].center
            return this.#prepareTurnTo(forward, target.index, portrait ? target.side : undefined, turn)
        }
        const side = explicitSide ?? (frames.center ? 'center'
            : frames.left?.blank ? 'right' : frames.right?.blank ? 'left'
            : forward !== this.rtl ? 'left' : 'right')
        const scaleFactor = this.#pageTurnScaleFactor
        await Promise.all(this.#render(side, true, frames))
        return { index, side, frames, scaleFactor }
    }
    async beginPageTurn(forward) {
        if (this.#pageTurn || this.#scrollMode) return false
        this.#syncTurnLayout()
        const lockedPanX = this.hasAttribute('lock-pan-x') ? this.panX : null
        const panX = this.#zoom === 'fit-height' ? lockedPanX ?? this.#entryPanX(!forward) : 0
        const turn = {
            outgoing: this.#shownFrames(), incoming: [], saved: [], incomingStyles: [], progress: 0,
            forward, ready: false, committing: false, animations: [],
            style: { position: this.style.position, overflow: this.style.overflow }, scrollLeft: this.scrollLeft, scrollTop: this.scrollTop,
            panX,
            box: this.getBoundingClientRect(),
        }
        this.#pageTurn = turn
        try {
            const prepared = await this.#preparePageTurn(forward, turn)
            await Promise.all(turn.outgoing.map(frame => frame.rendered))
            if (this.#pageTurn !== turn) return false
            if (!prepared) { this.cancelPageTurn(); return false }
            Object.assign(turn, prepared)
            turn.overlap = turn.outgoing.some(frame => frame.onZoom)
                ? 2 / (window.devicePixelRatio || 1) : 0
            const { frames, side } = prepared
            turn.incoming = frames.center ? [frames.center]
                : this.#portrait ? [frames[side]] : [frames.left, frames.right].filter(Boolean)
            const width = this.clientWidth, height = this.clientHeight
            turn.width = width
            turn.height = height
            const origin = this.getBoundingClientRect()
            // Snapshot the entire spread before taking any page out of flex layout.
            // Otherwise the remaining page is measured after it has already moved.
            const outgoingRects = turn.outgoing.map(frame => frame.element.getBoundingClientRect())
            for (const [i, frame] of turn.outgoing.entries()) {
                const rect = outgoingRects[i]
                turn.saved.push({ frame, style: frame.element.style.cssText })
                const x = rect.left - origin.left, y = rect.top - origin.top
                Object.assign(frame.element.style, {
                    position: 'absolute', left: `${x}px`, top: `${y}px`, margin: '0',
                    clipPath: `inset(${Math.max(0, -y)}px ${Math.max(0, x + rect.width - width)}px ${Math.max(0, y + rect.height - height)}px ${Math.max(0, -x)}px)`,
                    willChange: 'transform', transform: 'translate3d(0,0,0)',
                })
                frame.element.dataset.pageTurnView = 'outgoing'
            }
            const totalWidth = turn.incoming.reduce((sum, frame) => sum + parseFloat(frame.element.style.width), 0)
            let x = Math.max(0, (width - totalWidth) / 2) - turn.panX * Math.max(0, totalWidth - width)
            for (const frame of turn.incoming) {
                const w = parseFloat(frame.element.style.width), h = parseFloat(frame.element.style.height)
                turn.incomingStyles.push({ frame, style: frame.element.style.cssText })
                const overlap = frame === frames.right && !this.#portrait
                    ? computeSpreadSpineOverlap({ portrait: false, leftBlank: !!frames.left?.blank,
                        rightBlank: !!frames.right?.blank, devicePixelRatio: window.devicePixelRatio || 1 }) : 0
                const left = x + overlap, top = Math.max(0, (height - h) / 2)
                Object.assign(frame.element.style, {
                    position: 'absolute', left: `${left}px`, top: `${top}px`,
                    margin: '0', display: 'block', visibility: 'visible', pointerEvents: 'none',
                    willChange: 'transform', clipPath: `inset(${Math.max(0, -top)}px ${Math.max(0, left + w - width)}px ${Math.max(0, top + h - height)}px ${Math.max(0, -left)}px)`,
                    zIndex: '1',
                })
                frame.element.dataset.pageTurnView = 'incoming'
                x += w
                this.#refreshOverlayerForFrame(frame)
                this.#ensureOverlayerForFrame(frame)
            }
            Object.assign(this.style, { position: 'relative', overflow: 'clip' })
            this.scrollLeft = 0
            this.scrollTop = 0
            turn.ready = true
            this.movePageTurn(turn.progress)
            return true
        } catch (error) {
            if (this.#pageTurn === turn) this.cancelPageTurn()
            throw error
        }
    }
    movePageTurn(progress) {
        const turn = this.#pageTurn
        if (!turn) return
        turn.progress = Math.max(0, Math.min(1, progress))
        if (!turn.ready) return
        for (const frame of turn.outgoing)
            frame.element.style.transform = this.#pageTurnTransform(turn, turn.progress, 0)
        for (const frame of turn.incoming)
            frame.element.style.transform = this.#pageTurnTransform(turn, turn.progress, -1)
    }
    #pageTurnTransform(turn, progress, offset) {
        const sign = turn.forward !== this.rtl ? -1 : 1
        // Cover fractional-pixel gaps while both surfaces are visible, tapering
        // to zero at either endpoint so the original landing geometry is exact.
        const overlap = offset ? Math.min(turn.overlap,
            progress * turn.width, (1 - progress) * turn.width) : 0
        return `translate3d(${sign * ((progress + offset) * turn.width + overlap)}px,0,0)`
    }
    async endPageTurn(commit, duration = 200) {
        const turn = this.#pageTurn
        if (!turn?.ready) { this.cancelPageTurn(); return false }
        const from = turn.progress, target = commit ? 1 : 0
        if (duration > 0 && from !== target) {
            const edge = turn.overlap / turn.width
            // Include the overlap's breakpoints: interpolating just its two
            // endpoints would uncover the seam while the release still moves.
            const poses = [from, ...[edge, 1 - edge]
                .filter(p => p > Math.min(from, target) && p < Math.max(from, target))
                .sort((a, b) => commit ? a - b : b - a), target]
            for (const [frames, offset] of [[turn.outgoing, 0], [turn.incoming, -1]]) {
                for (const frame of frames) {
                    const animation = frame.element.animate(poses.map(progress => ({
                        transform: this.#pageTurnTransform(turn, progress, offset),
                        offset: Math.abs((progress - from) / (target - from)),
                    })), { duration, easing: 'cubic-bezier(0.2,0,0.2,1)', fill: 'both' })
                    turn.animations.push(animation)
                }
            }
            await Promise.all(turn.animations.map(animation => animation.finished.catch(() => {})))
        }
        if (this.#pageTurn !== turn) return false
        if (!commit) { this.cancelPageTurn(); return false }
        this.movePageTurn(1)
        for (const animation of turn.animations) animation.cancel()
        turn.committing = true
        // As goToSpread does: the spread being left outranks the preloads made
        // while it was shown, so the trim keeps it for a turn back.
        this.#touchSpread(`spread-${this.#index}`)
        this.#showIndex(turn.index)
        this.#side = turn.side
        this.#left = turn.frames.left
        this.#right = turn.frames.right
        this.#center = turn.frames.center
        this.#scaleFactor = turn.scaleFactor
        this.setAttribute('scale-factor', String(turn.scaleFactor * 100))
        this.#restorePageTurnStyles(turn)
        const activeElements = Object.values(turn.frames).map(frame => frame.element)
        for (const element of this.#root.children) {
            if (!activeElements.includes(element)) Object.assign(element.style, {
                position: 'absolute', display: 'none', visibility: 'hidden', pointerEvents: 'none',
            })
        }
        for (const frame of Object.values(turn.frames)) {
            Object.assign(frame.element.style, {
                position: 'relative', left: '', top: '',
                display: turn.incoming.includes(frame)
                    ? frame.onZoom && turn.scaleFactor < 1 ? 'flex' : 'block' : 'none',
                visibility: 'visible', pointerEvents: 'auto',
            })
        }
        this.#setOverflow(
            overflows(turn.incoming.reduce((sum, frame) => sum + parseFloat(frame.element.style.width), 0),
                this.clientWidth),
            turn.incoming.some(frame => overflows(parseFloat(frame.element.style.height), this.clientHeight)))
        this.#turningBack = !turn.forward
        this.scrollLeft = turn.panX * (this.scrollWidth - this.clientWidth)
        this.scrollTop = 0
        this.#pageTurn = null
        // A portrait turn shows one page of the spread; its sibling is shown
        // later without #showSpread, so it needs its overlayer now.
        for (const frame of Object.values(turn.frames)) this.#ensureOverlayerForFrame(frame)
        this.#touchSpread(`spread-${turn.index}`)
        this.#reportLocation('page')
        this.#preloadNextSpreads()
        return true
    }
    cancelPageTurn() {
        const turn = this.#pageTurn
        if (!turn) return
        this.#pageTurn = null
        for (const animation of turn.animations) animation.cancel()
        this.#restorePageTurnStyles(turn)
        this.scrollLeft = turn.scrollLeft
        this.scrollTop = turn.scrollTop
    }
    #restorePageTurnStyles(turn) {
        Object.assign(this.style, turn.style)
        for (const { frame, style } of [...turn.saved, ...turn.incomingStyles]) {
            frame.element.style.cssText = style
            delete frame.element.dataset.pageTurnView
        }
    }

    // Names the page next()/prev() would show, as the paginator does. A
    // portrait view shows one side of a spread at a time, so the side is part
    // of the key there.
    getPageTurnKey(delta = 0) {
        const spreads = this.#spreads
        if (this.#scrollMode || !spreads?.[this.#index] || Math.abs(delta) > 1) return null
        // Turning one page puts other pages at the same index.
        const paired = this.#pairedFrom ? `:${this.book.sections.indexOf(this.#pairedFrom)}` : ''
        const key = (index, side) => {
            if (spreads[index].center === this.#endSection) return 'end'
            return this.#portrait && !spreads[index].center
                ? `${index}:${side}${paired}` : paired ? `${index}:${paired}` : `${index}`
        }
        if (!delta) return key(this.#index, this.#side)
        // next() first reveals the hidden page of a portrait spread.
        const toward = delta > 0 !== this.rtl ? 'right' : 'left'
        const frame = toward === 'left' ? this.#left : this.#right
        if (this.#portrait && !this.#center && this.#side !== toward && frame && !frame.blank)
            return key(this.#index, toward)
        const index = this.#index + delta
        const spread = spreads[index]
        if (!spread) return null
        // goToSpread lands on the near side, or the only side a blank leaves.
        const side = spread.center ? 'center' : !spread.left ? 'right' : !spread.right ? 'left'
            : toward === 'left' ? 'right' : 'left'
        return key(index, side)
    }
    // The section on screen, as the paginator names its primary view: callers
    // pick the document they act on from getContents() by it. Without it they
    // fell back to the first frame, the left page of a two-page spread.
    get primaryIndex() {
        return this.index
    }
    #reportLocation(reason) {
        this.dispatchEvent(new CustomEvent('relocate', { detail:
            { reason, range: null, index: this.index, fraction: 0, size: 1 } }))
    }
    getSpreadOf(section) {
        const spreads = this.#spreads
        for (let index = 0; index < spreads.length; index++) {
            const { left, right, center } = spreads[index]
            if (left === section) return { index, side: 'left' }
            if (right === section) return { index, side: 'right' }
            if (center === section) return { index, side: 'center' }
        }
    }
    // `drawFirst`: no preload has drawn the pages, so leave the ones on screen
    // there until these are drawn.
    async goToSpread(index, side, reason, drawFirst = false) {
        this.cancelPageTurn()
        if (index < 0 || index > this.#spreads.length - 1) return
        if (index === this.#index) {
            // Moving to the other page of the spread on screen (a portrait view
            // shows one at a time): the side has to change with the page, or
            // `index` keeps naming the page left behind, and the move is a
            // relocation like any other.
            const moved = side != null && side !== this.#side
            if (moved) this.#side = side
            const rendering = this.#render(side, moved && this.#zoom === 'fit-height')
            if (rendering?.length) await Promise.all(rendering)
            if (moved) this.#reportLocation(reason)
            return
        }
        // The spread being left is the one the reader may still be touching: a
        // captured page turn navigates under its overlay with the finger down on
        // the outgoing frame, and detaching that iframe ends the touch sequence
        // with no touchend, freezing the turn (readest#6239). Its stamp dates
        // from when it was shown — older than every preload made since, so the
        // trim in #preloadNextSpreads evicted it on each backward turn. Bump it
        // now; the trim then drops a stale preload instead.
        if (this.#index >= 0) this.#touchSpread(`spread-${this.#index}`)
        this.#showIndex(index)
        const navigation = this.#navigation = {}
        const spread = this.#spreads[index]
        if (!await this.#showSpread(index, side, drawFirst)) {
            // A navigation made since goes elsewhere: don't take it back here.
            if (!this.#destroyed && navigation === this.#navigation)
                return this.#goToPageOf(spread, side, reason, drawFirst)
            return
        }

        this.#reportLocation(reason)
        this.#preloadNextSpreads()
    }
    #preloadNextSpreads() {
        this.#cleanupPreloadCache()

        for (const targetIndex of [this.#index + 1, this.#index - 1]) {
            const cacheKey = `spread-${targetIndex}`
            if (this.#prerenderedSpreads.has(cacheKey)) continue
            const spread = this.#spreads[targetIndex]
            if (!spread) continue
            this.#preloadQueue.push({ targetIndex, spread, cacheKey })
        }

        this.#processPreloadQueue()
    }

    async #processPreloadQueue() {
        if (this.#destroyed) return
        while (this.#preloadQueue.length > 0 && this.#activePreloads < this.#maxConcurrentPreloads) {
            const task = this.#preloadQueue.shift()
            if (!task) break

            const { spread, cacheKey, targetIndex } = task
            if (this.#prerenderedSpreads.has(cacheKey)) continue
            // A page that loads wide regroups the spreads, which can leave
            // this task holding a spread that is no longer at its index.
            const isStale = () => this.#spreads[targetIndex] !== spread
            this.#activePreloads++
            Promise.resolve().then(async () => {
                try {
                    const frames = await this.#loadSpreadFrames(targetIndex, true)
                    if (isStale()) return this.#preloadNextSpreads()
                    // A swipe onto this spread draws it at its own zoom.
                    if (!frames || this.#pageTurn?.index === targetIndex) return
                    const side = frames.center ? 'center' : frames.left?.blank ? 'right' : 'left'
                    // Draw at the zoom a tap turn keeps; a swipe turn while
                    // zoomed in lands at fit-page and draws again.
                    await Promise.all(this.#render(side, false, frames, this.#scaleFactor))
                } catch {
                    // The reader can have turned to the spread while it was
                    // being drawn: what is on screen stays there.
                    if (isStale() || targetIndex === this.#index
                        || targetIndex === this.#pageTurn?.index) return
                    this.#discardFrames(this.#prerenderedSpreads.get(cacheKey))
                    this.#prerenderedSpreads.delete(cacheKey)
                } finally {
                    this.#activePreloads--
                    this.#processPreloadQueue()
                    if (!this.#activePreloads && !this.#preloadQueue.length) this.#cleanupPreloadCache()
                }
            })
        }
    }
    // Most-recently-used ordering for the spread cache. A counter, not a clock:
    // the trim sorts by this value, and two stamps in the same millisecond fell
    // back to Map insertion order, which ranked the current spread oldest.
    #touchSpread(cacheKey) {
        this.#spreadAccessTime.set(cacheKey, ++this.#spreadAccessTick)
    }
    #cleanupPreloadCache() {
        const maxSpreads = this.#maxCachedSpreads
        if (this.#prerenderedSpreads.size <= maxSpreads) {
            return
        }

        const pinned = new Set([`spread-${this.#index}`, `spread-${this.#pageTurn?.index}`])
        // The spread being left stays on screen while the next one is drawn.
        const isShown = key => Object.values(this.#prerenderedSpreads.get(key))
            .some(({ element }) => element?.style.visibility === 'visible')
        const framesByAge = Array.from(this.#prerenderedSpreads.keys())
            .filter(key => !pinned.has(key) && !isShown(key))
            .map(key => ({
                key,
                accessTime: this.#spreadAccessTime.get(key) || 0,
            }))
            .sort((a, b) => a.accessTime - b.accessTime)

        const numToRemove = this.#prerenderedSpreads.size - maxSpreads
        const framesToDelete = framesByAge.slice(0, numToRemove).map(item => item.key)

        if (framesToDelete.length > 0) {
            framesToDelete.forEach(key => {
                const frames = this.#prerenderedSpreads.get(key)
                this.#discardFrames(frames, true)

                this.#prerenderedSpreads.delete(key)
                this.#spreadAccessTime.delete(key)
            })
        }
    }
    #discardFrames(frames, removeOverlays = false) {
        if (!frames) return
        for (const frame of Object.values(frames)) {
            if (removeOverlays) this.#removeOverlayerForFrame(frame)
            if (!frame.end || !this.#scrollMode) frame.element?.remove()
            frame.release?.()
            frame.release = null
        }
    }
    #removeOverlayerForFrame(frame) {
        if (!frame?.iframe) return
        const idx = frame.iframe.dataset.sectionIndex != null
            ? parseInt(frame.iframe.dataset.sectionIndex) : undefined
        // The page may be on screen in another spread's frame, with its own.
        if (idx != null && this.#overlayers.get(idx)?.element?.parentNode === frame.element)
            this.#overlayers.delete(idx)
    }
    // Drop a frame's overlayer and re-emit create-overlayer so listeners can
    // re-add annotations. Called after a text layer rebuild (e.g. pdf.js
    // onZoom) which invalidates Range objects stored in the overlayer.
    #refreshOverlayerForFrame(frame) {
        if (!frame?.iframe) return
        const index = frame.iframe.dataset.sectionIndex != null
            ? parseInt(frame.iframe.dataset.sectionIndex) : undefined
        if (index == null) return
        const stale = this.#overlayers.get(index)
        if (!stale) return
        // Only refresh for frames currently visible; hidden frames keep their
        // overlayer untouched until they are shown again.
        const isVisible = frame.element?.parentNode
            && frame.element.style.visibility !== 'hidden'
        if (!isVisible) return
        stale.element?.remove()
        this.#overlayers.delete(index)
        const doc = frame.iframe.contentDocument
        if (!doc) return
        this.dispatchEvent(new CustomEvent('create-overlayer', {
            detail: {
                doc, index,
                attach: overlayer => {
                    this.#overlayers.set(index, overlayer)
                    frame.element.append(overlayer.element)
                },
            },
        }))
    }
    async select(target) {
        await this.goTo(target)
        // TODO
    }
    async goTo(target) {
        const token = this.#selectToken = {}
        const resolved = await target
        // view.select() of a CFI selects its range; of a page number (KOSync)
        // it only goes to the page.
        const select = resolved.select && typeof resolved.anchor === 'function'
        if (this.#scrollMode) {
            const page = this.#scrollPages[resolved.index]
            // A selection scrolls itself into view, so a page already loaded
            // isn't jumped back to its top first.
            if (page && !(select && page.frame)) this.#scrollToPage(resolved.index)
        } else {
            const { book } = this
            const section = book.sections[resolved.index]
            if (!section) return
            this.#turningBack = false
            const { index, side } = this.getSpreadOf(section)
            await this.goToSpread(index, side)
        }
        if (select) await this.#select(resolved, token)
    }
    // Select the target on its page, as the paginator does for view.select(),
    // and report it as a 'selection' relocation. A scrolled page loads only as
    // it nears the view and a PDF page renders its text layer after loading,
    // so wait for both. Any navigation meanwhile supersedes this select.
    async #select({ index, anchor }, token) {
        const doc = await this.#renderedDoc(index)
        if (!doc || token !== this.#selectToken) return
        const range = anchor(doc)
        const sel = doc.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        // Centre the match when it was off screen, as browser find does, and
        // leave the view alone when it was already showing.
        const el = range.startContainer.parentElement
        const { scrollTop, scrollLeft } = this
        el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        if (this.scrollTop !== scrollTop || this.scrollLeft !== scrollLeft)
            el?.scrollIntoView({ block: 'center', inline: 'center' })
        this.dispatchEvent(new CustomEvent('relocate', { detail:
            { reason: 'selection', range: null, index, fraction: 0, size: 1 } }))
    }
    async #renderedDoc(index) {
        if (!this.#scrollMode) return this.getContents().find(c => c.index === index)?.doc
        for (let tries = 0; tries < 100; tries++) {
            const frame = this.#scrollPages[index]?.frame
            if (frame) {
                await frame.rendered
                return frame.iframe.contentDocument
            }
            await new Promise(resolve => setTimeout(resolve, 50))
        }
    }
    async next(distance) {
        this.cancelPageTurn()
        this.#selectToken = null
        if (this.#scrollMode) {
            if (this.#scrollHorizontal) {
                const d = distance || this.clientWidth
                this.scrollBy({ left: this.rtl ? -d : d, behavior: this.#turnBehavior })
            } else if (this.#fitsScrollPages) this.#turnScrollPage(1, distance)
            else {
                this.scrollBy({ top: distance || this.clientHeight, behavior: this.#turnBehavior })
            }
            return
        }
        this.#turningBack = false
        const s = this.rtl ? this.#goLeft() : this.#goRight()
        if (!s) return this.goToSpread(this.#index + 1, this.rtl ? 'right' : 'left', 'page')
    }
    async prev(distance) {
        this.cancelPageTurn()
        this.#selectToken = null
        if (this.#scrollMode) {
            if (this.#scrollHorizontal) {
                const d = distance || this.clientWidth
                this.scrollBy({ left: this.rtl ? d : -d, behavior: this.#turnBehavior })
            } else if (this.#fitsScrollPages) this.#turnScrollPage(-1, distance)
            else {
                this.scrollBy({ top: -(distance || this.clientHeight), behavior: this.#turnBehavior })
            }
            return
        }
        this.#turningBack = true
        const s = this.rtl ? this.#goRight() : this.#goLeft()
        if (!s) return this.goToSpread(this.#index - 1, this.rtl ? 'left' : 'right', 'page')
    }
    // Turn a two-page view by one page: the page on the far side moves to the
    // near side and the page after it comes in beside it, or the reverse. Later
    // turns keep these pairs. Anywhere two pages can't be shown that way, next
    // to a wide page or with one page in view, this turns as next() and prev().
    async turnOnePage(forward) {
        const { sections } = this.book
        const spread = this.#spreads[this.#index]
        const [near, far] = this.rtl ? ['right', 'left'] : ['left', 'right']
        const first = forward && spread?.[far] ? sections.indexOf(spread[far])
            : sections.indexOf(spread?.[near] ?? spread?.[far]) + (forward ? 1 : -1)
        const pairs = !this.#scrollMode && !this.#portrait && this.spread !== 'none'
            && spread && !spread.center
            && [sections[first], sections[first + 1]].every(s => s && s.pageSpread !== 'center')
        if (!pairs) return forward ? this.next() : this.prev()

        this.cancelPageTurn()
        this.#selectToken = null
        this.#turningBack = !forward
        this.#pairedFrom = sections[first]
        this.#regroup()
        return this.#goToPageOf({ [near]: sections[first] }, near, 'page', true)
    }
    nextSection() {
        this.#selectToken = null
        if (!this.#scrollMode) return
        const currentIndex = this.#getScrollIndex()
        this.#scrollToPage(Math.min(currentIndex + 1, this.#scrollPages.length - 1), this.#turnBehavior)
    }
    prevSection() {
        this.#selectToken = null
        if (!this.#scrollMode) return
        const currentIndex = this.#getScrollIndex()
        this.#scrollToPage(Math.max(currentIndex - 1, 0), this.#turnBehavior)
    }
    async pan(dx, dy) {
        if (this.#scrollMode) {
            this.scrollBy({ top: dy, left: dx, behavior: 'auto' })
            return
        }
        if (this.#scrollLocked) return
        this.#scrollLocked = true

        const transform = frame => {
            let { element, iframe } = frame
            if (!iframe || !element) return

            const scrollableContainer = element.parentNode.host
            scrollableContainer.scrollLeft += dx
            scrollableContainer.scrollTop += dy
        }

        transform(this.#center ?? this.#right ?? {})
        this.#scrollLocked = false
    }
    getContents() {
        if (this.#scrollMode) {
            return this.#scrollPages
                .filter(p => p.state === 'loaded' && p.frame?.iframe)
                .map(p => ({
                    doc: p.frame.iframe.contentDocument,
                    index: p.index,
                    overlayer: this.#overlayers.get(p.index),
                }))
        }
        return Array.from(this.#root.querySelectorAll('iframe'))
            .filter(frame => {
                const parent = frame.parentElement
                return parent && parent.style.visibility !== 'hidden'
            })
            .map(frame => {
                const index = frame.dataset.sectionIndex != null
                    ? parseInt(frame.dataset.sectionIndex) : undefined
                return {
                    doc: frame.contentDocument,
                    index,
                    overlayer: index != null ? this.#overlayers.get(index) : undefined,
                }
            })
    }
    #loupe = new Loupe()
    // Show a magnifier over the page at a point in window coordinates
    showLoupe(winX, winY, options) {
        const page = this.getContents().find(({ doc }) => {
            const rect = doc?.defaultView?.frameElement.getBoundingClientRect()
            return rect && winX >= rect.left && winX <= rect.right
                && winY >= rect.top && winY <= rect.bottom
        })
        if (!page) return this.hideLoupe()
        const { doc, overlayer } = page
        const frame = doc.defaultView.frameElement
        const rect = frame.getBoundingClientRect()
        const host = this.getBoundingClientRect()
        const layer = doc.querySelector('#canvas')
        this.#loupe.show(doc, winX, winY, {
            ...options,
            overlayer,
            // A page zoomed in on goes past the screen
            bounds: {
                left: Math.max(rect.left, host.left), top: Math.max(rect.top, host.top),
                right: Math.min(rect.right, host.right), bottom: Math.min(rect.bottom, host.bottom),
            },
            // PDF pages are drawn at the size they are shown at
            scale: layer ? 1 : rect.width / frame.offsetWidth,
            build: () => layer ? buildCanvasCopy(doc) : doc.body.cloneNode(true),
            draw: layer ? (copy, area) => drawCanvasCopy(layer, copy, area) : null,
        })
    }
    hideLoupe() {
        this.#loupe.hide()
    }
    // Preview a zoom by `ratio`, without laying the pages out again, as the
    // fingers move. `point` is the middle between them, or the mouse pointer,
    // in window coordinates; without it the zoom is about the view's centre.
    // `glide` eases into a zoom that comes in steps, such as mouse wheel notches.
    pinchZoom(ratio, point, glide = false) {
        // A page turned to meanwhile takes over the zoom. The one before it is
        // hidden, or not displayed if both are on one spread.
        const { visibility, display } = this.#pinch?.elements[0].style ?? {}
        if (visibility === 'hidden' || display === 'none') this.#clearPinch()
        const elements = this.#pinch?.elements ?? (this.#scrollMode
            ? [this.#scrollContainer].filter(Boolean)
            : this.#shownFrames().map(frame => frame.element)
                .filter(element => element.style.visibility !== 'hidden'))
        if (!elements.length) return
        const { clientWidth, clientHeight, scrollLeft, scrollTop } = this
        const host = this.getBoundingClientRect()
        const viewLeft = host.left + this.clientLeft
        const viewTop = host.top + this.clientTop
        const x = point ? point.x - viewLeft : clientWidth / 2
        const y = point ? point.y - viewTop : clientHeight / 2
        if (!this.#pinch) {
            // Scale the pages as one about their shared corner, which is how
            // the committed zoom lays them out. Scaling each page about its
            // own pulled the two pages of a spread apart, and the release
            // jumped sideways (readest#6941). A page's own transform, the spine
            // overlap of a spread (#4857), is a shift that stays as it is, so
            // the pages are measured where they are laid out, and it is kept
            // outermost.
            const transforms = elements.map(el => el.style.transform)
            const rects = elements.map(el => {
                const { left, top, right, bottom } = el.getBoundingClientRect()
                const { m41: x, m42: y } = new DOMMatrixReadOnly(getComputedStyle(el).transform)
                return { left: left - x, top: top - y, right: right - x, bottom: bottom - y }
            })
            const box = this.#scrollMode ? this.#scrollStripBox(rects[0]) : {
                left: Math.min(...rects.map(rect => rect.left)),
                top: Math.min(...rects.map(rect => rect.top)),
                right: Math.max(...rects.map(rect => rect.right)),
                bottom: Math.max(...rects.map(rect => rect.bottom)),
            }
            // `will-change` scales the pages as they are drawn, instead of
            // drawing them again for every step.
            elements.forEach((el, i) => Object.assign(el.style, {
                willChange: 'transform',
                transformOrigin: `${box.left - rects[i].left}px ${box.top - rects[i].top}px`,
            }))
            this.toggleAttribute('pinching', true)
            this.#pinch = {
                elements, transforms, x, y, scrollLeft, scrollTop,
                left: box.left - viewLeft, width: box.right - box.left,
                top: box.top - viewTop, height: box.bottom - box.top,
            }
        }
        const pinch = this.#pinch
        pinch.ratio = ratio
        pinch.point = { x: x + viewLeft, y: y + viewTop }
        // Paginated pages are centred; the strip starts where reading does.
        const along = !this.#scrollMode ? 0.5 : this.#scrollHorizontal && this.rtl ? 1 : 0
        const [restX, restY] = this.#scrollHorizontal ? [along, 0.5] : [0.5, along]
        const left = computePinchStart({
            start: pinch.left, size: pinch.width, view: clientWidth, ratio,
            from: pinch.x, to: this.#panLocked ? pinch.x : x, rest: restX,
        })
        const top = computePinchStart({
            start: pinch.top, size: pinch.height, view: clientHeight, ratio,
            from: pinch.y, to: y, rest: restY,
        })
        // The browser can scroll the strip under the fingers as well.
        const dx = left - pinch.left + scrollLeft - pinch.scrollLeft
        const dy = top - pinch.top + scrollTop - pinch.scrollTop
        elements.forEach((el, i) => {
            const own = pinch.transforms[i] === 'none' ? '' : pinch.transforms[i]
            Object.assign(el.style, {
                transition: glide ? 'transform 150ms ease-out' : '',
                transform: `${own} translate(${dx}px, ${dy}px) scale(${ratio})`,
            })
        })
    }
    // The box of the pages in the strip, whose container is never smaller than
    // the view: across the strip they sit in the middle of it, along the strip
    // at its start.
    #scrollStripBox({ left, top, right, bottom }) {
        const { total } = this.#scrollLayout
        if (this.#scrollHorizontal) {
            const inset = (bottom - top - this.#scrollCross) / 2
            const x = this.rtl ? right - total : left
            return { left: x, right: x + total, top: top + inset, bottom: bottom - inset }
        }
        const inset = (right - left - this.#scrollCross) / 2
        return { left: left + inset, right: right - inset, top, bottom: top + total }
    }
    // The paginated pages on screen. Portrait shows one page of a spread and
    // hides the other with display: none, which has no rect to anchor on.
    #shownFrames() {
        const frames = this.#center ? [this.#center] : [this.#left, this.#right]
        return frames.filter(frame => frame?.element?.offsetWidth)
    }
    #clearPinch() {
        this.#pinch.elements.forEach((element, i) => {
            element.style.removeProperty('transition')
            element.style.transform = this.#pinch.transforms[i]
            element.style.removeProperty('transform-origin')
            element.style.removeProperty('will-change')
        })
        this.#pinch = null
    }
    // Pass `commit` false when no zoom change follows (the pinch came back to
    // where it started): the next unrelated render would scroll back to the
    // anchor, so render now, as the pages may still have moved with the
    // fingers. A cancelled pinch ends at another zoom and leaves the pages
    // where they were.
    pinchEnd(commit = true) {
        const pinch = this.#pinch
        this.toggleAttribute('pinching', false)
        if (pinch) {
            if (commit || pinch.ratio === 1) this.#capturePinchAnchor(pinch.point)
            this.#clearPinch()
        }
        if (!commit && (this.#scrollMode || this.#pinchAnchor)) this.#render()
        // Pages that loaded during the pinch take no pointer input yet.
        if (this.#scrollMode && !this.#scrolling) this.#setScrollIframeInteraction(true)
    }
    get size() {
        // The app turns pages by `size - scrollingOverlap`; in horizontal
        // scroll mode a page step is one viewport width.
        return this.#scrollMode && this.#scrollHorizontal ? this.clientWidth : this.clientHeight
    }
    get viewSize() {
        return this.#scrollMode ? this.#scrollTotalLength() : this.clientHeight
    }
    get start() {
        return this.#scrollMode ? this.#scrollProgression() : 0
    }
    get end() {
        return this.#scrollMode
            ? this.#scrollProgression() + this.#scrollViewLength()
            : this.clientHeight
    }
    get page() {
        if (this.#scrollMode) return this.#scrollCurrentIndex >= 0
            ? this.#scrollCurrentIndex : this.#getScrollIndex()
        return this.#index
    }
    get pages() {
        if (this.#scrollMode) return this.#scrollPages.length
        return this.#spreads?.length ?? 0
    }
    get containerPosition() {
        // Reading progression from the book start (see #scrollProgression), so
        // relative scroll consumers (auto scroll, middle-click autoscroll) can
        // `+= delta` to advance in reading order on every axis and direction.
        // Paginated fixed layout pages via spreads; keep returning 0 there.
        return this.#scrollMode ? this.#scrollProgression() : 0
    }
    set containerPosition(newVal) {
        // Mirror the paginator's read/write containerPosition contract (see
        // READEST-11). No-op when paginated.
        if (!this.#scrollMode) return
        if (this.#scrollHorizontal) this.scrollLeft = this.rtl ? -newVal : newVal
        else this.scrollTop = newVal
    }
    get sideProp() {
        if (this.#scrollMode) return this.#scrollHorizontal ? 'width' : 'height'
        return 'width'
    }
    destroy() {
        this.#destroyed = true
        this.#preloadQueue = []
        this.cancelPageTurn()
        this.#observer.unobserve(this)
        if (this.#scrollMode) {
            this.removeEventListener('scroll', this.#handleScrollEvent)
            this.removeEventListener('wheel', this.#handleScrollWheel)
            this.removeEventListener('wheel', this.#handleTurnWheel)
            if (this.#scrollIdleTimer) {
                clearTimeout(this.#scrollIdleTimer)
                this.#scrollIdleTimer = null
            }
            for (const page of this.#scrollPages) {
                this.#teardownScrollPage(page)
            }
            this.#scrollPages = []
            this.#scrollMounted.clear()
            this.#scrollLoadGen.clear()
            this.#scrollLoadingCount = 0
            if (this.#scrollContainer) {
                this.#scrollContainer.remove()
                this.#scrollContainer = null
            }
        }
        for (const frames of [...this.#prerenderedSpreads.values(), ...this.#framingSpreads])
            this.#discardFrames(frames)
        this.#prerenderedSpreads.clear()
        this.#spreadAccessTime.clear()
        this.#overlayers.clear()
    }
}

customElements.define('foliate-fxl', FixedLayout)
