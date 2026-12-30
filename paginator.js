import { Loupe } from './loupe.js'
import { CHUNK_ATTRIBUTE, splitSection } from './section-chunks.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// A section bigger than this is rendered as chunks of about CHUNK_SIZE bytes
// (readest#1711): one huge document takes minutes to lay out and paint.
const CHUNK_THRESHOLD = 512 * 1024
const CHUNK_SIZE = 256 * 1024
// Marks the empty blocks that move a page break to the next spread. They are
// `foliate-spacer` elements, so the book's type selectors don't match them.
const SPREAD_SPACER = 'data-foliate-spread-spacer'
const SECTION_SWIPE_DISTANCE = 48
// Finger travel past a single-section boundary before the next chapter loads.
const SECTION_PULL_SLOP = 8

// A nested table/code scroller or an editable field owns its input even when
// the chapter around it is already at an edge.
const ownsScrollInput = (event, horizontal) => {
    let element = event.target?.nodeType === 1 ? event.target : event.target?.parentElement
    if (element?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])'))
        return true
    const doc = element?.ownerDocument
    for (; element && element !== doc.body && element !== doc.documentElement;
        element = element.parentElement) {
        const style = doc.defaultView.getComputedStyle(element)
        const overflow = horizontal ? style.overflowX : style.overflowY
        const room = horizontal ? element.scrollWidth - element.clientWidth
            : element.scrollHeight - element.clientHeight
        if (/auto|scroll/.test(overflow) && room > 1) return true
    }
    return false
}

// A microtask (or rAF alone) resumes before paint. Give input and rendering a
// turn between the style, host-load, and pagination phases of a chapter load.
const yieldToFrame = () => document.hidden ? wait(0)
    : new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))

// WebKit before Safari 17 (iOS <= 16) resolves the `document.fonts.ready`
// promise synchronously while purging still-loading `@font-face`s during a
// style resolver rebuild (CSSFontFaceSet::purge). Script execution is
// disallowed in the middle of style resolution, so the resolution trips a
// release assert and kills the WebContent process (DeferredPromise::callFunction
// under CSSFontSelector::buildStarted in the .ips crash log).
// The deferring guard only landed in WebKit 616 (Safari/iOS 17), the same
// release that shipped URL.canParse. The JS promise is created lazily on
// first access of `.ready`, so on affected engines never touch it and poll
// `fonts.status` instead.
export const fontsReady = doc => {
    const fonts = doc?.fonts
    const win = doc?.defaultView
    if (!fonts || !win) return Promise.resolve()
    const buggyWebKit = win.navigator?.userAgent?.includes('AppleWebKit/605')
        && typeof win.URL?.canParse !== 'function'
    if (!buggyWebKit) return fonts.ready
    return new Promise(resolve => {
        const poll = () => fonts.status === 'loaded'
            ? resolve() : win.setTimeout(poll, 100)
        poll()
    })
}

const debounce = (f, wait, immediate) => {
    let timeout
    return (...args) => {
        const later = () => {
            timeout = null
            if (!immediate) f(...args)
        }
        const callNow = immediate && !timeout
        if (timeout) clearTimeout(timeout)
        timeout = setTimeout(later, wait)
        if (callNow) f(...args)
    }
}

// How long a continuous run of scrolled-mode scroll events may last before a
// relocate is forced mid-scroll, so reading progress keeps updating while the
// scrolling never pauses (readest#5635).
const SCROLL_RELOCATE_MAX_WAIT = 1000

// Transforms ALL children of the container so multi-view layouts
// animate as a unified whole. Extra elements (e.g. background) are
// also transformed so they slide in sync with the content.
// Returns a handle so a newer turn or a touch can take the animation over
// mid-flight: `interrupt('visual')` freezes the views where they are on screen
// (the compositor's live transform) and rests the scroll offset there;
// `interrupt('abort')` drops the transforms and leaves the offset at the start
// for the caller to reposition. `shouldReapplyClamp(interrupted)` gates the
// next-frame re-apply below, so a turn that was already superseded doesn't
// yank the offset back.
/**
 * @param {HTMLElement} element
 * @param {'scrollLeft' | 'scrollTop'} scrollProp
 * @param {number} startValue
 * @param {number} endValue
 * @param {number} duration
 * @param {HTMLElement[]} [extraElements]
 * @param {{ shouldReapplyClamp?: ((interrupted: boolean) => boolean) | null }} [options]
 */
export const startCssAnimateScroll = (element, scrollProp, startValue, endValue, duration,
    extraElements = [], { shouldReapplyClamp = null } = {}) => {
    const done = { targetOffset: endValue, promise: Promise.resolve(false), interrupt: () => endValue }
    if (document.hidden) {
        element[scrollProp] = endValue
        return done
    }

    const children = [...element.children]
    if (!children.length) {
        element[scrollProp] = endValue
        return done
    }

    const allElements = [...children, ...extraElements]
    const isHorizontal = scrollProp === 'scrollLeft'
    const delta = endValue - startValue
    const transformProp = isHorizontal ? 'translateX' : 'translateY'

    // Prepare all elements for animation
    for (const el of allElements) {
        el.style.willChange = 'transform'
        el.style.transform = `${transformProp}(0px)`
        el.style.transition = 'none'
    }

    // Force reflow to apply initial state
    element.getBoundingClientRect()

    // Start animation on all elements
    for (const el of allElements) {
        el.style.transition = `transform ${duration}ms cubic-bezier(0.25, 0.46, 0.45, 0.94)`
        el.style.transform = `${transformProp}(${-delta}px)`
    }

    let resolved = false
    let resolve
    const promise = new Promise(r => resolve = r)
    const first = children[0]
    let fallbackTimer
    const finish = (targetPos, interrupted, assignScroll = true) => {
        if (resolved) return targetPos
        resolved = true
        first.removeEventListener('transitionend', onTransitionEnd)
        clearTimeout(fallbackTimer)

        for (const el of allElements) {
            el.style.willChange = ''
            el.style.transform = ''
            el.style.transition = ''
        }
        if (!assignScroll) {
            resolve(interrupted)
            return targetPos
        }

        // Apply final (or interrupted on-screen) scroll position
        element[scrollProp] = targetPos
        const landed = element[scrollProp]
        // Translating the children shrank the container's scrollable overflow
        // by the animated distance, and WebKit (iOS 18) still reports that
        // shrunken extent when the transforms are cleared in this same task —
        // so the assignment above is clamped. Mid-book the clamp lands far
        // beyond the target and is invisible; on the last page of the book,
        // where the target *is* the maximum scroll offset, it lands a full page
        // short and the page visibly snaps back (readest#5663).
        if (Math.abs(landed - targetPos) > 0.5) {
            // Forcing a layout here is not enough — the extent it reports is
            // restored, but the scroll clamp still uses the stale one for the
            // rest of the task. The next frame is past the compositor's
            // animation teardown, so re-apply there, keeping whatever a
            // finger has dragged since.
            requestAnimationFrame(() => {
                if (!shouldReapplyClamp || shouldReapplyClamp(interrupted))
                    element[scrollProp] = targetPos + (element[scrollProp] - landed)
                resolve(interrupted)
            })
            return targetPos
        }
        resolve(interrupted)
        return targetPos
    }

    // Listen for transition end on the first child
    const onTransitionEnd = (e) => {
        if (e.target === first && e.propertyName === 'transform') finish(endValue, false)
    }
    first.addEventListener('transitionend', onTransitionEnd)

    // Fallback timeout in case transitionend doesn't fire
    fallbackTimer = setTimeout(() => finish(endValue, false), duration + 50)

    const interrupt = (mode = 'visual') => {
        if (resolved) return endValue
        if (mode === 'abort') return finish(startValue, true, false)
        const transform = getComputedStyle(first).transform
        const translate = transform && transform !== 'none'
            ? new DOMMatrix(transform)[isHorizontal ? 'm41' : 'm42'] : 0
        const min = Math.min(startValue, endValue)
        const max = Math.max(startValue, endValue)
        return finish(Math.max(min, Math.min(max, startValue - translate)), true)
    }
    return { targetOffset: endValue, promise, interrupt }
}

// Two-phase page-turn slide for vertical (vertical-rl/lr) paginated books.
// Their pages read horizontally but CSS fragmentation stacks them along the
// vertical scroll axis, so the outgoing and incoming page can never be on
// screen side by side (readest#624). Instead the outgoing page exits
// horizontally along the page progression, the scroll offset jumps while the
// viewport shows only the page background, and the incoming page follows in
// from the opposite edge. `startX` continues from a finger drag already in
// progress; `isStale` lets a newer turn supersede this one: when it reports
// true, this animation stops touching the DOM. Like startCssAnimateScroll it
// returns { targetOffset, promise, interrupt }: interrupt('visual') rests the
// views where they are on screen and returns that translateX, 'abort' clears
// them for the caller to place. The promise resolves true when interrupted.
// `extraElements` move with the views, as in startCssAnimateScroll.
const slideTurnAnimation = (element, scrollProp, endValue, exitSign, width, duration, isStale, onSwap, startX = 0,
    extraElements = []) => {
    let resolve
    const promise = new Promise(r => resolve = r)
    const done = { targetOffset: endValue, promise, interrupt: () => 0 }
    if (document.hidden || !element.children.length) {
        element[scrollProp] = endValue
        resolve(false)
        return done
    }
    const children = [...element.children, ...extraElements]
    const half = duration / 2
    const exitTarget = exitSign * width
    // Scale the exit by the distance the drag already covered so a released
    // drag continues at the same pace instead of restarting from rest.
    const exitDuration = Math.max(16, half * Math.min(1, Math.abs(exitTarget - startX) / width))
    const setAll = (transition, transform) => {
        for (const el of children) {
            el.style.transition = transition
            el.style.transform = transform
        }
    }
    const cleanup = () => {
        for (const el of children) {
            el.style.willChange = ''
            el.style.transition = ''
            el.style.transform = ''
        }
    }
    let timer
    for (const el of children) el.style.willChange = 'transform'
    // Phase 1: the outgoing page accelerates off-screen.
    setAll('none', `translateX(${startX}px)`)
    element.getBoundingClientRect()
    setAll(`transform ${exitDuration}ms cubic-bezier(0.55, 0, 1, 0.45)`, `translateX(${exitTarget}px)`)
    timer = setTimeout(() => {
        if (isStale()) return resolve(true)
        // Midpoint: swap pages while everything is off-screen.
        element[scrollProp] = endValue
        onSwap?.()
        setAll('none', `translateX(${-exitSign * width}px)`)
        element.getBoundingClientRect()
        // Phase 2: the incoming page decelerates into place.
        setAll(`transform ${half}ms cubic-bezier(0, 0.55, 0.45, 1)`, 'translateX(0px)')
        timer = setTimeout(() => {
            if (isStale()) return resolve(true)
            cleanup()
            resolve(false)
        }, half + 20)
    }, exitDuration + 10)
    done.interrupt = (mode = 'visual') => {
        clearTimeout(timer)
        resolve(true)
        if (mode === 'abort') {
            cleanup()
            return 0
        }
        const transform = getComputedStyle(children[0]).transform
        const x = transform && transform !== 'none' ? new DOMMatrix(transform).m41 : 0
        setAll('none', `translateX(${x}px)`)
        return x
    }
    return done
}

// Layered page-turn styles (readest#555). The `slide` and `curl` turn styles
// need the outgoing and incoming page on screen at once as separate layers,
// which the rigid column strip inside one iframe cannot provide. The View
// Transitions API can: the browser rasterizes the outgoing page (overlays and
// annotations included) as a snapshot that animates over the live, stationary
// incoming page — an Apple Books style slide or curl. The choreography lives
// in a document-level stylesheet because the ::view-transition pseudo tree
// attaches to the document root, not to the paginator's shadow root.
const VIEW_TRANSITION_CLASSES = [
    'foliate-vt', 'foliate-vt-slide', 'foliate-vt-curl',
    'foliate-vt-scrub',
    'foliate-vt-forward', 'foliate-vt-backward',
    'foliate-vt-left', 'foliate-vt-right',
    'foliate-vt-eat-left', 'foliate-vt-eat-right',
]

const RELEASE_VELOCITY_WINDOW_MS = 90
const RELEASE_PAUSE_THRESHOLD_MS = 80
const SLIDE_RELEASE_PROJECTION_MS = 240
// Fraction of a page a drag-follow swipe must cover for the release to
// commit the turn on displacement alone, when the finger is too slow to
// register as a flick.
const DRAG_TURN_DISTANCE_RATIO = 0.06
const LAYERED_EDGE_REGION = 0.18
const LAYERED_EARLY_CLAIM_PX = 6
const LAYERED_EARLY_SAMPLE_INTERVAL_MS = 80
const LAYERED_VERTICAL_REJECT_PX = 8
const LAYERED_FALLBACK_CLAIM_PX = 24
const LAYERED_FALLBACK_DOMINANCE = 1.5

const updateReleaseSample = (state, distance, time) => {
    const previous = state.releaseSamples.at(-1)
    if (!previous || distance !== previous.distance) state.lastMovementTime = time
    if (previous?.time === time) previous.distance = distance
    else state.releaseSamples.push({ distance, time })

    const cutoff = time - RELEASE_VELOCITY_WINDOW_MS
    while (state.releaseSamples.length > 2
        && state.releaseSamples[1].time < cutoff) state.releaseSamples.shift()
}

const getReleaseVelocity = state => {
    const latest = state.releaseSamples.at(-1)
    if (!latest || latest.time - state.lastMovementTime > RELEASE_PAUSE_THRESHOLD_MS) return 0

    const cutoff = latest.time - RELEASE_VELOCITY_WINDOW_MS
    const before = state.releaseSamples[0]
    const after = state.releaseSamples.find(sample => sample.time >= cutoff)
    if (!before || !after) return 0

    const startTime = Math.max(cutoff, before.time)
    if (latest.time <= startTime) return 0
    const interval = after.time - before.time
    const startDistance = interval > 0 && startTime > before.time
        ? before.distance
            + (after.distance - before.distance) * (startTime - before.time) / interval
        : after.distance
    return (latest.distance - startDistance) / (latest.time - startTime)
}

// Release speed controls the remaining settle rate for both layered styles.
// Slide can carry more momentum than the heavier curl.
const LAYERED_SETTLE_CONFIG = {
    slide: { minSpeed: 0.2, maxSpeed: 1, maxRate: 2 },
    curl: { minSpeed: 0.3, maxSpeed: 1.5, maxRate: 1.5 },
}

const layeredSettlePlaybackRate = (style, speed) => {
    const config = LAYERED_SETTLE_CONFIG[style]
    if (!config || !(speed > config.minSpeed)) return 1
    const { minSpeed, maxSpeed, maxRate } = config
    const amount = Math.min(1, (speed - minSpeed) / (maxSpeed - minSpeed))
    return 1 + amount * (maxRate - 1)
}

const updatePlaybackRate = (animation, rate) => {
    if (rate === 1) return
    try {
        animation.updatePlaybackRate(rate)
        return
    } catch { /* unsupported for this UA animation */ }
    try { animation.playbackRate = rate } catch { /* unsupported */ }
}

const injectViewTransitionStyles = () => {
    const id = 'foliate-view-transition-styles'
    if (document.getElementById(id)) return
    const style = document.createElement('style')
    style.id = id
    style.textContent = `
    .foliate-vt::view-transition {
        pointer-events: none;
    }
    /* Only the page turn animates; keep the root snapshot inert. */
    .foliate-vt::view-transition-old(root),
    .foliate-vt::view-transition-new(root) {
        animation: none;
    }
    /* The turn layers must OCCLUDE, not blend: the UA pairs old/new with
       mix-blend-mode: plus-lighter for its default cross-fade, which turns
       the still page ghostly under a moving page. Also back both layers
       with the page colour, since snapshots of textured themes or books
       without a background are transparent. */
    .foliate-vt::view-transition-old(foliate-turn),
    .foliate-vt::view-transition-new(foliate-turn) {
        animation: none;
        background: var(--foliate-vt-bg, Canvas);
        mix-blend-mode: normal;
    }
    /* Slide: the moving page travels over the still page with a soft edge
       shadow, like the Apple Books slide. Forward moves the outgoing
       snapshot out on top; backward brings the incoming snapshot in on
       top of the still outgoing page. */
    .foliate-vt-slide.foliate-vt-forward::view-transition-old(foliate-turn) {
        z-index: 1;
        animation: foliate-turn-slide-out-left 300ms cubic-bezier(0.25, 0.46, 0.45, 0.94) both;
        box-shadow: 0 0 24px rgba(0, 0, 0, 0.35);
    }
    .foliate-vt-slide.foliate-vt-forward.foliate-vt-right::view-transition-old(foliate-turn) {
        animation-name: foliate-turn-slide-out-right;
    }
    .foliate-vt-slide.foliate-vt-backward::view-transition-new(foliate-turn) {
        animation: foliate-turn-slide-in-left 300ms cubic-bezier(0.25, 0.46, 0.45, 0.94) both;
        box-shadow: 0 0 24px rgba(0, 0, 0, 0.35);
    }
    .foliate-vt-slide.foliate-vt-backward.foliate-vt-right::view-transition-new(foliate-turn) {
        animation-name: foliate-turn-slide-in-right;
    }
    /* Finger-tracked turns map distance directly to animation time. Declare
       linear timing at the CSS source because some Android WebViews expose
       UA pseudo animations but reject KeyframeEffect.updateTiming(). */
    .foliate-vt-scrub::view-transition-old(foliate-turn),
    .foliate-vt-scrub::view-transition-new(foliate-turn) {
        animation-timing-function: linear !important;
    }
    @keyframes foliate-turn-slide-out-left { to { transform: translateX(-100%); } }
    @keyframes foliate-turn-slide-out-right { to { transform: translateX(100%); } }
    @keyframes foliate-turn-slide-in-left { from { transform: translateX(-100%); } }
    @keyframes foliate-turn-slide-in-right { from { transform: translateX(100%); } }
    /* Curl: a fold line travels across the page, peeling it off the still
       page underneath like the Apple Books / Kindle curl. The fold is an
       oversized gradient mask slid across the OLD snapshot (mask-position is
       animatable; gradients themselves are not), so the page dissolves over
       a soft band at the traveling edge — the lifted-page falloff. Chrome
       paints masks on the static old snapshot but not on the live new layer,
       so backward turns also choreograph the old page: it recedes from the
       spine side, which reads the same as the incoming page unfolding.
       Filters and shadows are applied before masking and would be cut off
       with the page, hence the soft edge. A flat snapshot cannot mesh-bend
       like a native curl; this is the closest two-layer approximation. */
    /* The curl consumes the old page along a CURVED fold: a transparent
       disc grows out of the page's outer-bottom corner (the corner a reader
       lifts), so the fold edge is an arc sweeping across the page toward
       the spine — the bent-page line of a corner curl. Backward turns grow
       the arc from the spine-side corner instead, receding the old page so
       the previous page appears to unfold (eat side precomputed on the
       root). The fold edge is an animated gradient STOP (registered custom
       property) re-rasterized each frame against the element box:
       mask-position/mask-size animations paint unreliably on
       view-transition pseudos. The 6% band is the lifted-page falloff. */
    @property --foliate-fold {
        syntax: '<percentage>';
        inherits: false;
        initial-value: 0%;
    }
    .foliate-vt-curl.foliate-vt-eat-right::view-transition-old(foliate-turn) {
        z-index: 1;
        -webkit-mask-image: radial-gradient(circle at 108% 108%, transparent calc(var(--foliate-fold) - 6%), black var(--foliate-fold));
        mask-image: radial-gradient(circle at 108% 108%, transparent calc(var(--foliate-fold) - 6%), black var(--foliate-fold));
        animation: foliate-turn-curl-fold 450ms cubic-bezier(0.3, 0.1, 0.4, 1) both;
    }
    .foliate-vt-curl.foliate-vt-eat-left::view-transition-old(foliate-turn) {
        z-index: 1;
        -webkit-mask-image: radial-gradient(circle at -8% 108%, transparent calc(var(--foliate-fold) - 6%), black var(--foliate-fold));
        mask-image: radial-gradient(circle at -8% 108%, transparent calc(var(--foliate-fold) - 6%), black var(--foliate-fold));
        animation: foliate-turn-curl-fold 450ms cubic-bezier(0.3, 0.1, 0.4, 1) both;
    }
    .foliate-vt-curl::view-transition-new(foliate-turn) {
        animation: none;
    }
    @keyframes foliate-turn-curl-fold {
        from { --foliate-fold: 0%; }
        to { --foliate-fold: 118%; }
    }
    `
    document.head.append(style)
}

const lerp = (min, max, x) => x * (max - min) + min
const easeOutQuad = x => 1 - (1 - x) * (1 - x)
// rAF animation of a scalar (used for the native scroll offset). Unlike the
// CSS-transform animate, this never composites the whole section as a
// single layer, so it doesn't block when the section exceeds the GPU texture
// limit — it just changes scroll offset each frame (incremental/tiled).
// Returns the same kind of handle as startCssAnimateScroll; `interrupt()`
// cancels the next frame and leaves the offset where the last frame put it.
export const startRafAnimateScroll = (a, b, duration, ease, render) => {
    if (document.hidden) {
        render(lerp(a, b, 1))
        return { targetOffset: b, promise: Promise.resolve(false), interrupt: () => b }
    }
    let start, rafId, resolve
    let pos = a
    let done = false
    const promise = new Promise(r => resolve = r)
    const step = now => {
        if (document.hidden) {
            done = true
            render(pos = lerp(a, b, 1))
            return resolve(false)
        }
        start ??= now
        const fraction = Math.min(1, (now - start) / duration)
        render(pos = lerp(a, b, ease(fraction)))
        if (fraction < 1) rafId = requestAnimationFrame(step)
        else {
            done = true
            resolve(false)
        }
    }
    rafId = requestAnimationFrame(step)
    const interrupt = () => {
        if (done) return pos
        done = true
        cancelAnimationFrame(rafId)
        resolve(true)
        return pos
    }
    return { targetOffset: b, promise, interrupt }
}
const rafAnimateScroll = (...args) => startRafAnimateScroll(...args).promise

// A CSS-transform page-turn must composite the whole section as one layer. Once
// that layer is past the GPU texture limit (large sections; worse at high DPR on
// Android) Blink blocks the UI for ~1s preparing it before the turn snaps. Above
// this accumulated rendered-view size, animate the native scroll offset instead.
const RAF_ANIMATE_SCROLL_THRESHOLD = 20000

// collapsed range doesn't return client rects sometimes (or always?)
// try make get a non-collapsed range or element
const uncollapse = range => {
    if (!range?.collapsed) return range
    const { endOffset, endContainer } = range
    if (endContainer.nodeType === 1) {
        const node = endContainer.childNodes[endOffset]
        if (node?.nodeType === 1) return node
        return endContainer
    }
    if (endOffset + 1 < endContainer.length) range.setEnd(endContainer, endOffset + 1)
    else if (endOffset > 1) range.setStart(endContainer, endOffset - 1)
    else return endContainer.parentNode
    return range
}

// The rect of an anchor's client rects that a page shows: when the start of a
// range is immediately after a hyphen in the previous column, there is an
// extra zero width rect in that column
const pageRect = rects => Array.from(rects)
    .find(r => r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0) || rects[0]

const makeRange = (doc, node, start, end = start) => {
    const range = doc.createRange()
    range.setStart(node, start)
    range.setEnd(node, end)
    return range
}

// use binary search to find an offset value in a text node
const bisectNode = (doc, node, cb, start = 0, end = node.nodeValue.length) => {
    if (end - start === 1) {
        const result = cb(makeRange(doc, node, start), makeRange(doc, node, end))
        return result < 0 ? start : end
    }
    const mid = Math.floor(start + (end - start) / 2)
    const result = cb(makeRange(doc, node, start, mid), makeRange(doc, node, mid, end))
    return result < 0 ? bisectNode(doc, node, cb, start, mid)
        : result > 0 ? bisectNode(doc, node, cb, mid, end) : mid
}

const { SHOW_ELEMENT, SHOW_TEXT, SHOW_CDATA_SECTION,
    FILTER_ACCEPT, FILTER_REJECT, FILTER_SKIP } = NodeFilter

const filter = SHOW_ELEMENT | SHOW_TEXT | SHOW_CDATA_SECTION

// needed cause there seems to be a bug in `getBoundingClientRect()` in Firefox
// where it fails to include rects that have zero width and non-zero height
// (CSSOM spec says "rectangles [...] of which the height or width is not zero")
// which makes the visible range include an extra space at column boundaries
const getBoundingClientRect = target => {
    let top = Infinity, right = -Infinity, left = Infinity, bottom = -Infinity
    for (const rect of target.getClientRects()) {
        left = Math.min(left, rect.left)
        top = Math.min(top, rect.top)
        right = Math.max(right, rect.right)
        bottom = Math.max(bottom, rect.bottom)
    }
    return new DOMRect(left, top, right - left, bottom - top)
}

const getVisibleRange = (doc, start, end, mapRect) => {
    // A resize/scroll callback can fire after the view's document has been
    // torn down (e.g. during teardown, or while an async section load is still
    // settling); there is nothing to measure without a body.
    if (!doc?.body) return
    // first get all visible nodes
    const acceptNode = node => {
        const name = node.localName?.toLowerCase()
        // ignore all scripts, styles, and their children
        if (name === 'script' || name === 'style') return FILTER_REJECT
        // ignore cfi-inert nodes (e.g. injected a11y skip-links) and their
        // subtree: they are invisible to CFI, so anchoring the visible range on
        // one yields a degenerate CFI and can crash `fromRange` when such a node
        // is the only child of its parent (content-less background sections).
        if (node.nodeType === 1 && node.hasAttribute?.('cfi-inert')) return FILTER_REJECT
        // hidden placeholders of a chunk (section-chunks.js)
        if (node.nodeType === 1 && node.hasAttribute(CHUNK_ATTRIBUTE)) return FILTER_REJECT
        if (node.nodeType === 1) {
            const { left, right } = mapRect(node.getBoundingClientRect())
            if (left === 0 && right === 0) return FILTER_REJECT
            // no need to check child nodes if it's completely out of view
            if (right < start || left > end) return FILTER_REJECT
            // elements must be completely in view to be considered visible
            // because you can't specify offsets for elements
            if (left >= start && right <= end) return FILTER_ACCEPT
            // TODO: it should probably allow elements that do not contain text
            // because they can exceed the whole viewport in both directions
            // especially in scrolled mode
        } else {
            // ignore empty text nodes
            if (!node.nodeValue?.trim()) return FILTER_SKIP
            // create range to get rect
            const range = doc.createRange()
            range.selectNodeContents(node)
            const { left, right } = mapRect(range.getBoundingClientRect())
            // it's visible if any part of it is in view
            if (left === 0 && right === 0) return FILTER_REJECT
            if (right >= start && left <= end) return FILTER_ACCEPT
        }
        return FILTER_SKIP
    }
    const nodes = []
    // A chunk of a huge section holds a run of its own top-level nodes between
    // hidden placeholders (section-chunks.js), tens of thousands of them in a
    // flat section; walk only that run
    const isPlaceholder = node => node.nodeType === 1 && node.hasAttribute(CHUNK_ATTRIBUTE)
    let first = doc.body.firstChild, last = doc.body.lastChild
    while (first && isPlaceholder(first)) first = first.nextSibling
    while (last && isPlaceholder(last)) last = last.previousSibling
    for (let child = first; child; child = child.nextSibling) {
        const type = child.nodeType
        if (type === 1 || type === 3 || type === 4) {
            const result = acceptNode(child)
            if (result === FILTER_ACCEPT) nodes.push(child)
            if (result !== FILTER_REJECT) {
                const walker = doc.createTreeWalker(child, filter, { acceptNode })
                for (let node = walker.nextNode(); node; node = walker.nextNode())
                    nodes.push(node)
            }
        }
        if (child === last) break
    }

    // we're only interested in the first and last visible nodes
    let from = nodes[0] ?? doc.body
    const to = nodes[nodes.length - 1] ?? from

    // find the offset at which visibility changes
    const findStart = node => node.nodeType === 1 ? 0
        : bisectNode(doc, node, (a, b) => {
            const p = mapRect(getBoundingClientRect(a))
            const q = mapRect(getBoundingClientRect(b))
            if (p.right < start && q.left > start) return 0
            return q.left > start ? -1 : 1
        })
    let startOffset = findStart(from)
    // A text node can pass the overlap test above with none of its characters
    // in view: with no gap between columns, a line of the previous page ends on
    // the page edge, or its hanging space runs past it. A range starting at its
    // end anchors on the previous page (readest#7631), so when its last
    // character ends before the page (within a pixel of layout rounding),
    // start at the next visible node.
    const endsBefore = node => {
        const last = node.nodeValue.trimEnd().length
        return last > 0 && mapRect(getBoundingClientRect(
            makeRange(doc, node, last - 1, last))).right < start + 1
    }
    for (let i = 1; from.nodeType !== 1 && startOffset === from.nodeValue.length
        && i < nodes.length && endsBefore(from); i++) {
        from = nodes[i]
        startOffset = findStart(from)
    }
    const endOffset = to.nodeType === 1 ? 0
        : bisectNode(doc, to, (a, b) => {
            const p = mapRect(getBoundingClientRect(a))
            const q = mapRect(getBoundingClientRect(b))
            if (p.right < end && q.left > end) return 0
            return q.left > end ? -1 : 1
        })

    const range = doc.createRange()
    range.setStart(from, startOffset)
    range.setEnd(to, endOffset)
    return range
}

const selectionIsBackward = sel => {
    const range = document.createRange()
    range.setStart(sel.anchorNode, sel.anchorOffset)
    range.setEnd(sel.focusNode, sel.focusOffset)
    return range.collapsed
}

const setSelectionTo = (target, collapse) => {
    let range
    if (target.startContainer) range = target.cloneRange()
    else if (target.nodeType) {
        range = document.createRange()
        range.selectNode(target)
    }
    if (range) {
        const sel = range.startContainer.ownerDocument?.defaultView.getSelection()
        if (sel) {
            sel.removeAllRanges()
            if (collapse === -1) range.collapse(true)
            else if (collapse === 1) range.collapse()
            sel.addRange(range)
        }
    }
}

// Whether a view's bounding rect overlaps the visible region of its container.
// Used by #syncA11y to mark only the pre-loaded views that lie outside the
// viewport as `aria-hidden`. Views still visible to sighted users (e.g. the
// right column in a dual-page spread that belongs to a different section
// than the left column) stay exposed to assistive tech.
// See readest/readest#4243 and readest/readest#4259.
export const isViewVisibleInContainer = (viewRect, containerRect) =>
    viewRect.right > containerRect.left
    && viewRect.left < containerRect.right
    && viewRect.bottom > containerRect.top
    && viewRect.top < containerRect.bottom

export const getDirection = doc => {
    const { defaultView } = doc
    // A view's iframe document can be blank/detached while a section loads or
    // the view is torn down, leaving body null; getComputedStyle(null) then
    // throws "parameter 1 is not of type 'Element'" (READEST-2X). Fall back to
    // horizontal-ltr until real content is present.
    if (!defaultView || !doc.body) return { vertical: false, rtl: false }
    let { writingMode, direction } = defaultView.getComputedStyle(doc.body)
    // Some EPUBs set writing-mode on the first child of body instead of body itself
    if (!writingMode || writingMode === 'horizontal-tb') {
        const firstChild = doc.body.querySelector(':scope > :not([cfi-inert])')
        if (firstChild) {
            const childStyle = defaultView.getComputedStyle(firstChild)
            if (childStyle.writingMode === 'vertical-rl'
                || childStyle.writingMode === 'vertical-lr') {
                writingMode = childStyle.writingMode
            }
        }
    }
    const vertical = writingMode === 'vertical-rl'
        || writingMode === 'vertical-lr'
    // `vertical-rl` (Japanese/Chinese vertical) advances columns right-to-left
    // even though its computed `direction` stays `ltr`, so the writing mode
    // itself marks it RTL and page turns follow the horizontal-rtl convention
    // (readest#624). Mirrors getDirection in the app's libs/document.ts.
    const rtl = writingMode === 'vertical-rl'
        || doc.body.dir === 'rtl'
        || direction === 'rtl'
        || doc.documentElement.dir === 'rtl'
    return { vertical, rtl }
}

// The root styles only a spread of vertical pages sets
const ACROSS_PROPERTIES = ['column-height', 'column-wrap', 'row-gap',
    '-webkit-column-axis', '-webkit-column-progression']

// Multi-column boxes stack their columns along the inline axis, which is the
// vertical one in vertical writing, so the next page of a vertical book can
// only sit beside the current one through a column layout that runs across:
// multicol rows (`column-wrap`, Blink) or WebKit's own column axis, the one
// its paginated mode uses. Firefox has neither.
export const getVerticalSpreadSupport = () => {
    if (CSS.supports('column-wrap', 'wrap') && CSS.supports('column-height', '1px')) return 'wrap'
    if (CSS.supports('-webkit-column-axis', 'horizontal')) return 'axis'
    return null
}

// The spine's `page-progression-direction` is a publication-wide declaration,
// so it outranks the direction of any single content document: an LTR colophon
// in a Japanese book still pages right-to-left. Only `ltr` and `rtl` are
// binding — an absent attribute or the `default` keyword leaves the choice to
// the Reading System, which falls back to the document.
export const getPageProgressionRTL = (bookDir, documentRTL) =>
    bookDir === 'rtl' ? true : bookDir === 'ltr' ? false : documentRTL

const getBackground = doc => {
    // Same blank/detached-document guard as getDirection (READEST-2X).
    if (!doc.defaultView || !doc.body) return ''
    const bodyStyle = doc.defaultView.getComputedStyle(doc.body)
    return bodyStyle.backgroundColor === 'rgba(0, 0, 0, 0)'
        && bodyStyle.backgroundImage === 'none'
        ? doc.defaultView.getComputedStyle(doc.documentElement).background
        : bodyStyle.background
}

// Compute the background segments for paginated mode. Each rendered view yields
// one segment positioned so it tracks its content on screen
// (segStart = inset + viewOffset - scrollPos). Because the paginator rebuilds
// these on every scroll, the backgrounds stay glued to the content while the
// user drags a swipe; when two sections with different backgrounds are both on
// screen the seam falls on the real content boundary instead of one flat colour
// spanning the viewport.
//
// Each segment is clamped to the content area [containerStart, containerEnd] so
// a coloured page stays inside its own column and never bleeds into the outer
// margin gutters (the --_outer-min tracks that keep the left/right margins in
// step with the centre gap). Otherwise a body-coloured page would spill its
// colour into the outer gutter while an adjacent transparent/image page did not,
// shifting the spread off-centre (~250px wide on a desktop, readest#4394). In
// single-column mode the gutters are zero, so the clamp still fills the viewport
// edge to edge. `views` is the sorted list of { size, bg } with bg already
// resolved ('' = transparent → no segment).
export const computeBackgroundSegments = (views, scrollPos, bgSize, inset, containerSize) => {
    const containerStart = inset
    const containerEnd = inset + containerSize
    const segments = []
    let offset = 0
    for (const view of views) {
        const segStart = inset + offset - scrollPos
        const segEnd = segStart + view.size
        offset += view.size
        if (segEnd <= 0 || segStart >= bgSize) continue // off screen
        if (!view.bg) continue // transparent → let the host/theme show through
        const start = Math.max(segStart, containerStart)
        const end = Math.min(segEnd, containerEnd)
        if (end <= start) continue // entirely in an outer gutter
        segments.push({ start, size: end - start, bg: view.bg })
    }
    return segments
}

// When a host background texture is active (mounted on the reader container as
// `.foliate-viewer::before`), a page whose own background is transparent must
// NOT paint a fill — an opaque fill would occlude the texture. Returns '' (no
// fill, so the texture shows through) for a transparent page under a texture,
// and the resolved colour otherwise. Shared by scrolled-mode view elements and
// paginated-mode segments so both modes treat textures identically (readest#4399).
export const textureAwareBackground = (resolved, hasTexture) => {
    // A page that paints an image (e.g. a cover set via body `background-image`)
    // is NOT transparent — it should occlude the texture, not be dropped. The
    // computed `background` shorthand always serializes the transparent
    // background-*color* first (`rgba(0, 0, 0, 0) url(...) ...`), so the
    // colour-prefix check below would otherwise misclassify a cover as
    // transparent and hide it behind the texture (verified on Android WebView).
    const hasImage = /\burl\(/i.test(resolved ?? '')
    const isTransparent = !hasImage && (!resolved
        || /^\s*(transparent|rgba\(0,\s*0,\s*0,\s*0\))/.test(resolved))
    return hasTexture && isTransparent ? '' : resolved
}

const makeMarginals = (length, part) => Array.from({ length }, () => {
    const div = document.createElement('div')
    const child = document.createElement('div')
    div.append(child)
    child.setAttribute('part', part)
    return div
})

const setStyles = (el, styles) => {
    // el is doc.documentElement, which is null while a view's document is blank
    // or detached mid-render/teardown (READEST-1H). Nothing to style then.
    if (!el) return
    const { style } = el
    for (const [k, v] of Object.entries(styles)) style.setProperty(k, v)
}

const setStylesImportant = (el, styles) => {
    if (!el) return
    const { style } = el
    for (const [k, v] of Object.entries(styles)) style.setProperty(k, v, 'important')
}

// Whether a node is in the normal flow: no positioned or floated box holds it
const inFlow = (node, body) => {
    const win = body.ownerDocument.defaultView
    for (let el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        el && el !== body; el = el.parentElement) {
        const { position, float } = win.getComputedStyle(el)
        if (position === 'absolute' || position === 'fixed' || float !== 'none') return false
    }
    return true
}

// The space above an image that opens its section, with no shown text or
// block in the flow before it: the top margins (adjoining ones collapse into
// the largest positive plus the most negative; a border, a padding or a new
// formatting context keeps them apart), borders and paddings of the blocks
// it opens, and its own top margin. At the start of a section none of that
// can go to a previous page, so an image clamped to the page height ends
// below the page: WebKit cuts its bottom onto the next page, and Chromium
// moves it there and leaves the first page blank (readest/readest#6676).
const getLeadingSpace = (doc, el) => {
    const texts = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
    const range = doc.createRange()
    for (let node; (node = texts.nextNode())
        && el.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING;) {
        if (!node.data.trim()) continue
        // text with no box (a hidden heading, a <style>) or out of the flow
        // (a positioned label) takes no space above the image
        range.selectNodeContents(node)
        if (range.getClientRects().length && inFlow(node, doc.body)) return 0
    }
    // after a block in the flow with a height there's a break before the
    // image, and the engines move it whole to the next page, where its margin
    // is dropped. A positioned or floated box (the reader's skip link) isn't
    // in the flow.
    const win = doc.defaultView
    for (let node = el; node !== doc.body; node = node.parentElement)
        for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
            const { display } = win.getComputedStyle(sib)
            if (!display.startsWith('inline') && display !== 'contents'
                && inFlow(sib, doc.body) && sib.getBoundingClientRect().height) return 0
        }
    const blocks = []
    for (let node = el.parentElement; node && node !== doc.documentElement; node = node.parentElement)
        blocks.unshift(node)
    let space = 0, positive = 0, negative = 0
    for (const node of blocks) {
        const { display, overflowX, overflowY, marginTop, borderTopWidth, paddingTop }
            = win.getComputedStyle(node)
        if (display === 'inline' || display === 'contents') continue
        const margin = parseFloat(marginTop) || 0
        positive = Math.max(positive, margin)
        negative = Math.min(negative, margin)
        const edge = (parseFloat(borderTopWidth) || 0) + (parseFloat(paddingTop) || 0)
        const ownContext = (display !== 'block' && display !== 'list-item')
            || ![overflowX, overflowY].every(o => o === 'visible' || o === 'clip')
        if (edge || ownContext) {
            space += positive + negative + edge
            positive = negative = 0
        }
    }
    // an inline image's own margin sits inside its line; a block one's joins
    // the margins of the blocks it opens
    const { display, marginTop } = win.getComputedStyle(el)
    const margin = parseFloat(marginTop) || 0
    if (display.startsWith('inline')) return space + positive + negative + margin
    return space + Math.max(positive, margin) + Math.min(negative, margin)
}

// The first image shown in the flow of a section
const getOpeningImage = (doc, els = doc.body.querySelectorAll('img, svg, video, canvas')) =>
    [...els].find(el => el.getClientRects().length && inFlow(el, doc.body))

class View {
    #observer = new ResizeObserver(() => this.expand(true))
    #element = document.createElement('div')
    #iframe = document.createElement('iframe')
    #contentRange = document.createRange()
    // the opening image fitted to its first page, with the clamp and the
    // inline alignment it had before
    #fitted = null
    #clippingImageSize = null
    #overlayer
    #vertical = false
    // How a vertical document lays its pages side by side in a spread, or
    // null when its pages stack down (see getVerticalSpreadSupport)
    #across = null
    #rtl = false
    // The document's own inline direction, read before any of our overrides
    // touch it. `#rtl` is the book's page progression, which can disagree.
    #docDirection = 'ltr'
    // The document `load()` has taken `#docDirection` from. A re-render can
    // reach this view earlier, while the iframe holds a section whose load
    // event has not fired yet; see `render()`.
    #loadedDoc = null
    #directionStyle = null
    #column = true
    #size
    #columnCount = 1
    #layout = {}
    #contentPages = 0
    // The pages of the text, from its start, that spread spacers leave blank
    #blankPages = []
    #bgImageSize = null
    #breakTargets = []
    // Blank pages, possibly half of one, before the content: see expand()
    #lead = 0
    // The page of a spread (0 the first) that the last expand() started the
    // text on, paginated
    textSide = null
    // How far the content runs along the pages, as `expand()` measured it, with what that depends
    // on (`key`): the last few, as a load measures a section before and after `expand()` sizes its
    // root. Measuring takes the boxes of all the section's text, a few hundred ms on an e-ink
    // reader, and a load measures a section up to three times (render, fonts, resize). Kept in
    // `#pageCache` (`{ get, put }`), so the section's next open need not measure it.
    #measured = []
    #pageCache
    // What the last expand() of a paginated layout was for (a `#measured` key)
    #expandedKey = null
    fontReady = Promise.resolve()
    // Scrolled: whether a font came in between the last two expand()s, and how
    // many were in at the last one
    fontsCame = false
    #fontsIn = 0
    // Settles when the load in progress ends, the view rendered or dropped
    loading = Promise.resolve()
    loadEnded = true
    // While the container puts off laying the rendered view out (its
    // `beforeExpand` returned false), settles once it has
    relayout = null
    // The anchor a jump started a spread at (#startSpreadAtTarget)
    spreadTarget = null
    // The page the reader turned back to, where a spread starts again after
    // each new style or size until they turn on (#pairFromPage)
    spreadStart = null
    #endLoad = null
    constructor({ container, onExpand, beforeExpand, onFonts, spread, pageCache }) {
        this.container = container
        this.onExpand = onExpand
        this.onFonts = onFonts
        this.#pageCache = pageCache
        // Called before expand() gives the view its new size
        this.beforeExpand = beforeExpand
        // Where the view starts in the strip and its spine spread property:
        // () => ({ startColumn, pageSpread, continued })
        this.spread = spread
        this.#iframe.setAttribute('part', 'filter')
        this.#element.append(this.#iframe)
        Object.assign(this.#element.style, {
            boxSizing: 'content-box',
            position: 'relative',
            overflow: 'hidden',
            flex: '0 0 auto',
            width: '100%', height: '100%',
            display: 'flex',
            justifyContent: 'flex-start',
            alignItems: 'center',
        })
        // Hidden but laid out, rather than `display: none`. A section's own
        // scripts run while the document loads, before this view has rendered,
        // and a display:none subtree has no boxes at all, so anything the book
        // measures then comes back zero. The IDPF `trees` sample sizes its
        // canvas backing store from the element's own width, so it ended up
        // 0x0 and drew nothing at all (readest/readest#6041). `visibility:
        // hidden` still paints nothing while giving those scripts real
        // geometry to measure.
        Object.assign(this.#iframe.style, {
            overflow: 'hidden',
            border: '0',
            visibility: 'hidden',
            width: '100%', height: '100%',
        })
        // `allow-scripts` is needed for events because of WebKit bug
        // https://bugs.webkit.org/show_bug.cgi?id=218086
        this.#iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts')
        this.#iframe.setAttribute('scrolling', 'no')
    }
    get element() {
        return this.#element
    }
    get document() {
        return this.#iframe.contentDocument
    }
    get contentPages() {
        return this.#contentPages
    }
    // The text's pages leave out the blank pages spacers put before a page
    // break. Which spacers a break needs depends on how the spreads pair up,
    // so a place counted in text pages keeps its number either way.
    get textPages() {
        return this.#contentPages - this.#blankPages.length
    }
    // A page of the text, from its start, as the text page it shows
    textPageOf(page) {
        return page - this.#blankPages.filter(blank => blank < page).length
    }
    // and back
    pageOfText(textPage) {
        let page = textPage
        for (const blank of this.#blankPages) if (blank <= page) page++
        return page
    }
    // Whole blank pages before the content
    get leadPages() {
        return Math.floor(this.#lead)
    }
    // Whether the iframe shows the section this view loaded and laid out.
    // Until then it holds its initial about:blank, then the incoming section.
    get rendered() {
        return this.#loadedDoc != null && this.document === this.#loadedDoc
    }
    async load(src, data, afterLoad, beforeRender, waitForIdle) {
        if (typeof src !== 'string') throw new Error(`${src} is not string`)
        this.loadEnded = false
        return this.loading = new Promise(done => {
            const resolve = this.#endLoad = () => {
                this.loadEnded = true
                done()
            }
            this.#iframe.addEventListener('load', async () => {
                // A background fetch can finish after a swipe has started.
                // Defer its style/layout work, not just the start of preloading.
                if (waitForIdle) await waitForIdle()
                const doc = this.document
                if (!doc?.documentElement || !doc.body) return resolve()
                await afterLoad?.(doc)
                const kept = await this.#pageCache?.get()
                this.#measured = Array.isArray(kept) ? kept : []
                await yieldToFrame()
                // A finger can have gone down since the wait above
                if (waitForIdle) await waitForIdle()
                if (this.document !== doc) return resolve()

                this.#iframe.setAttribute('aria-label', doc.title)
                // it needs to be visible for Firefox to get computed style
                this.#iframe.style.visibility = 'visible'
                const { vertical, rtl } = getDirection(doc)
                this.docBackground = getBackground(doc)
                doc.body.style.background = 'none'
                // Resolve the body background image's natural size BEFORE the
                // first render so the scrolled-mode view is sized to fit it
                // from the start. Sizing it lazily — expanding only once the
                // image loads — grows the view *after* navigation has already
                // scrolled to it. On reopen that growth lands above the saved
                // position (e.g. a preloaded previous section's full-page
                // illustration) and, with no reliable cross-iframe scroll
                // anchoring on WebKit, drifts the viewport to the chapter
                // start. Awaiting a local EPUB resource here is near-instant.
                let bgRendered = false
                const bgUrl = this.docBackground
                    ?.match(/url\(["']?([^"')]+)["']?\)/)?.[1]
                if (bgUrl && !this.container.noBackground) {
                    const img = new Image()
                    let resolveWait
                    const waited = new Promise(res => { resolveWait = res })
                    img.onload = () => {
                        this.#bgImageSize = {
                            width: img.naturalWidth,
                            height: img.naturalHeight,
                        }
                        // If the image only resolves after this view has
                        // already rendered (slower than the bounded wait
                        // below), grow to fit it now — the original lazy path,
                        // kept as a fallback rather than the norm.
                        if (bgRendered && !this.#column) this.expand()
                        resolveWait()
                    }
                    // A missing or broken image just renders without the
                    // background, exactly as before.
                    img.onerror = () => resolveWait()
                    img.src = bgUrl
                    // Bound the wait so a missing, broken, or hung image (one
                    // that fires neither load nor error) can never block the
                    // section from rendering.
                    let timer
                    await Promise.race([
                        waited,
                        new Promise(res => { timer = setTimeout(res, 3000) }),
                    ])
                    clearTimeout(timer)
                    if (waitForIdle) await waitForIdle()
                }
                // Awaiting the background image yields control, so the view may
                // have been torn down or reloaded meanwhile — don't render into
                // a stale document.
                if (this.document !== doc) return resolve()
                this.#iframe.style.visibility = 'hidden'

                this.#vertical = vertical
                this.#rtl = rtl
                this.#docDirection =
                    doc.defaultView.getComputedStyle(doc.documentElement).direction === 'rtl'
                        ? 'rtl' : 'ltr'
                this.#loadedDoc = doc

                this.#contentRange.selectNodeContents(doc.body)
                const layout = beforeRender?.({ vertical, rtl })
                this.#iframe.style.visibility = 'visible'
                this.render(layout)
                bgRendered = true
                this.#observer.observe(doc.body)

                // the resize observer above doesn't work in Firefox
                // (see https://bugzilla.mozilla.org/show_bug.cgi?id=1832939)
                // until the bug is fixed we can at least account for font load
                this.fontReady = fontsReady(doc).then(() => this.expand())
                // That settles before the host's own fonts are asked for, and
                // one of those can leave the body its size. WebKit doesn't send
                // `loadingdone`.
                doc.fonts?.addEventListener('loading', () => doc.fonts.ready.then(() => {
                    // Paginated, Firefox has not counted the pages again yet
                    if (this.#column) this.expand(true)
                    this.onFonts?.()
                }))

                resolve()
            }, { once: true })
            if (data) {
                this.#iframe.srcdoc = data
            } else {
                this.#iframe.src = src
            }
        })
    }
    render(layout) {
        if (!layout || !this.document?.documentElement) return
        // A resize or an attribute change re-renders every view that already
        // has a document, and the iframe reports the incoming section as its
        // document as soon as it commits — well before the load event where
        // `#docDirection` is taken. Rendering it there would stamp the
        // progression override onto a document whose own direction has not
        // been read yet, and that read would then come back as the override
        // itself: the view would look like it already agrees with the book,
        // the override would be dropped, and the section's columns would run
        // against the scroll for good. The load handler renders it anyway.
        if (this.document !== this.#loadedDoc) return
        if (layout.rtl != null) this.#rtl = layout.rtl
        this.#column = layout.flow !== 'scrolled'
        this.#across = this.#vertical && this.#column ? layout.across ?? null : null
        this.#layout = layout
        // Column boxes are laid out along the multi-column container's inline
        // direction, so a section whose own direction disagrees with the book's
        // page progression would run its columns against the scroll and open on
        // its last page. Give the multicol box the progression instead, and hand
        // the document's own direction back to the content. Vertical writing
        // paginates along `scrollTop` with the host grid left alone, and there
        // `direction` picks the line-stacking axis rather than the column order,
        // so leave it — as scrolled flow, which has no columns to order, does.
        this.#setProgressionDirection(
            this.#column && !this.#vertical ? this.#rtl ? 'rtl' : 'ltr' : null)
        for (const name of ACROSS_PROPERTIES) this.document.documentElement?.style.removeProperty(name)
        if (this.#column) this.columnize(layout)
        else this.scrolled(layout)
    }
    scrolled({ width, height, marginTop, marginRight, marginBottom, marginLeft, gap, columnWidth }) {
        const vertical = this.#vertical
        const doc = this.document
        this.#removeSpacers()
        this.#lead = 0
        doc.documentElement.style.transform = ''
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'column-width': 'auto',
            'height': 'auto',
            'width': 'auto',
        })
        const availableWidth = Math.trunc(width - marginLeft - marginRight)
        const availableHeight = Math.trunc(height - marginTop - marginBottom)
        const sidePaddingLeft = marginLeft / 2 + gap / 2
        const sidePaddingRight = marginRight / 2 + gap / 2
        setStyles(doc.documentElement, {
            // The strip scrolls along a vertical section's block axis, so its
            // side margins can only show before its first and after its last line.
            'padding': vertical
                ? `${marginTop * 1.5}px ${marginRight}px ${marginBottom * 1.5}px ${marginLeft}px`
                : `0px ${sidePaddingRight}px 0px ${sidePaddingLeft}px`,
            '--page-margin-top': `${vertical ? marginTop * 1.5 : marginTop}px`,
            '--page-margin-right': `${vertical ? marginRight : sidePaddingRight}px`,
            '--page-margin-bottom': `${vertical ? marginBottom * 1.5 : marginBottom}px`,
            '--page-margin-left': `${vertical ? marginLeft : sidePaddingLeft}px`,
            '--full-width': `${Math.trunc(width)}`,
            '--full-height': `${Math.trunc(height)}`,
            '--available-width': `${availableWidth}`,
            '--available-height': `${availableHeight}`,
        })
        setStylesImportant(doc.body, {
            [vertical ? 'max-height' : 'max-width']: `${columnWidth}px`,
            'margin': 'auto',
            // Prevent position:absolute/fixed on body from coupling its
            // size to the iframe, which causes diverging expand() loops
            'position': 'static',
        })
        this.setImageSize(availableWidth, availableHeight)
        this.expand()
    }
    // In an HTML document the principal writing mode — the one the root
    // element's own box uses, and with it the order of its column boxes — is
    // taken from `body`, not from the root (CSS Writing Modes §8.1). So the
    // progression has to be written onto `body`, which is also where the text
    // direction lives; a rule one level down gives the content back the
    // direction the book authored, leaving elements that declare one alone.
    #setProgressionDirection(direction) {
        const doc = this.document
        if (!doc?.head) return
        if (!direction || direction === this.#docDirection) {
            doc.documentElement.style.removeProperty('direction')
            doc.body?.style.removeProperty('direction')
            this.#directionStyle?.remove()
            this.#directionStyle = null
            return
        }
        setStylesImportant(doc.documentElement, { 'direction': direction })
        if (doc.body) setStylesImportant(doc.body, { 'direction': direction })
        // The view outlives its documents, so a style element kept from the
        // previous section is detached by the time this one renders.
        if (this.#directionStyle?.ownerDocument !== doc) {
            this.#directionStyle = doc.createElement('style')
            doc.head.append(this.#directionStyle)
        }
        this.#directionStyle.textContent =
            `body > *:not([dir]) { direction: ${this.#docDirection}; }`
    }
    columnize({ width, height, marginTop, marginRight, marginBottom, marginLeft, gap, columnWidth, columnCount, columnGap }) {
        const vertical = this.#vertical
        this.#size = this.#pagesDown ? height : width
        this.#columnCount = columnCount || 1

        const doc = this.document
        if (this.#across) return this.#columnizeAcross({ width, height, marginTop, marginRight, marginBottom, marginLeft })
        const {
            columnGap: horizontalColumnGap, sidePaddingLeft, sidePaddingRight,
            columnWidth: columnWidthHint, availableWidth: horizontalAvailableWidth,
        } = getHorizontalColumnMetrics({
            width, marginLeft, marginRight, gap, columnWidth, columnCount,
            columnGap: vertical ? null : columnGap,
        })
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'column-width': `${columnWidthHint}px`,
            'column-gap': vertical ? `${(marginTop + marginBottom) * 1.5}px` : `${horizontalColumnGap}px`,
            'column-fill': 'auto',
            ...(vertical
                ? { 'width': `${width}px` }
                : { 'height': `${height}px` }),
            'overflow': 'hidden',
            // force wrap long words
            'overflow-wrap': 'break-word',
            // reset some potentially problematic props
            'position': 'static', 'border': '0', 'margin': '0',
            'max-height': 'none', 'max-width': 'none',
            'min-height': 'none', 'min-width': 'none',
            // fix glyph clipping in WebKit
            '-webkit-line-box-contain': 'block glyphs replaced',
        })
        // Along the pagination axis every page is a tile of `size / columnCount`
        // and the root's own side padding sits inside that tile, so the column's
        // content box is the tile minus the padding. `--available-*` and the
        // image clamp must use the content box: sized to the whole tile, a
        // replaced element runs across the column gap and its trailing edge
        // paints down the margin of the next page (readest/readest#6221).
        // `--full-*` keeps the whole tile, which is what a bleed spans.
        const pageWidth = Math.trunc(width / this.#columnCount)
        const pageHeight = Math.trunc(height / this.#columnCount)
        const availableWidth = vertical
            ? Math.trunc(width - marginLeft / 2 - marginRight / 2 - gap)
            : horizontalAvailableWidth
        const availableHeight = vertical
            ? Math.trunc(height / this.#columnCount - marginTop * 1.5 - marginBottom * 1.5)
            : Math.trunc(height - marginTop - marginBottom)
        setStyles(doc.documentElement, {
            'padding': vertical
                ? `${marginTop * 1.5}px ${marginRight}px ${marginBottom * 1.5}px ${marginLeft}px`
                : `${marginTop}px ${sidePaddingRight}px ${marginBottom}px ${sidePaddingLeft}px`,
            '--page-margin-top': `${vertical ? marginTop * 1.5 : marginTop}px`,
            '--page-margin-right': `${vertical ? marginRight : sidePaddingRight}px`,
            '--page-margin-bottom': `${vertical ? marginBottom * 1.5 : marginBottom}px`,
            '--page-margin-left': `${vertical ? marginLeft : sidePaddingLeft}px`,
            '--full-width': `${vertical ? availableWidth : pageWidth}`,
            '--full-height': `${vertical ? pageHeight : availableHeight}`,
            '--available-width': `${availableWidth}`,
            '--available-height': `${availableHeight}`,
        })
        setStylesImportant(doc.body, {
            'max-height': 'none',
            'max-width': 'none',
            'margin': '0',
            // Prevent position:absolute/fixed on body from coupling its
            // size to the iframe, which causes diverging expand() loops
            'position': 'static',
        })
        this.#finishColumns(availableWidth, availableHeight)
    }
    #finishColumns(availableWidth, availableHeight) {
        // expand() left the root at the old page's size: lay the columns out,
        // and count them, at the new one
        const { style } = this.document.documentElement
        const side = this.#pagesDown ? 'height' : 'width'
        if (style[side]) style[side] = `${this.#size / this.#columnCount}px`
        this.setImageSize(availableWidth, availableHeight)
        this.#demoteUnfragmentableBoxes(availableWidth, availableHeight)
        // a break the new styles no longer apply mustn't keep its spacers
        this.#removeSpacers()
        if (this.#columnCount > 1) this.#breakTargets = this.#findBreakTargets()
        this.expand()
    }
    // Pages of vertical text side by side, the right one first in vertical-rl.
    // Each page keeps the side margins of a vertical page, so the gutter
    // between two pages is both margins.
    #columnizeAcross({ width, height, marginTop, marginRight, marginBottom, marginLeft }) {
        const doc = this.document
        // Pages step by exactly `width / columnCount`, as expand() counts
        // them: a whole-pixel page would drift off that grid page by page
        const pageWidth = width / this.#columnCount
        const columnSize = pageWidth - marginLeft - marginRight
        const availableWidth = Math.trunc(columnSize)
        const availableHeight = Math.trunc(height - marginTop * 1.5 - marginBottom * 1.5)
        const pageGap = `${marginLeft + marginRight}px`
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            ...(this.#across === 'wrap' ? {
                // one column to a row, a row to a page
                'column-width': `${availableHeight}px`,
                'column-height': `${columnSize}px`,
                'column-wrap': 'wrap',
                'column-gap': '0px',
                'row-gap': pageGap,
            } : {
                'column-width': `${columnSize}px`,
                '-webkit-column-axis': 'horizontal',
                '-webkit-column-progression': 'normal',
                'column-gap': pageGap,
            }),
            'column-fill': 'auto',
            'height': `${height}px`,
            'overflow': 'hidden',
            'overflow-wrap': 'break-word',
            'position': 'static', 'border': '0', 'margin': '0',
            'max-height': 'none', 'max-width': 'none',
            'min-height': 'none', 'min-width': 'none',
            '-webkit-line-box-contain': 'block glyphs replaced',
        })
        setStyles(doc.documentElement, {
            'padding': `${marginTop * 1.5}px ${marginRight}px ${marginBottom * 1.5}px ${marginLeft}px`,
            '--page-margin-top': `${marginTop * 1.5}px`,
            '--page-margin-right': `${marginRight}px`,
            '--page-margin-bottom': `${marginBottom * 1.5}px`,
            '--page-margin-left': `${marginLeft}px`,
            '--full-width': `${Math.trunc(pageWidth)}`,
            '--full-height': `${availableHeight}`,
            '--available-width': `${availableWidth}`,
            '--available-height': `${availableHeight}`,
        })
        setStylesImportant(doc.body, {
            'max-height': 'none',
            'max-width': 'none',
            'margin': '0',
            'position': 'static',
        })
        this.#finishColumns(availableWidth, availableHeight)
    }
    // Only a layout of several pages to a spread has spacers
    #removeSpacers() {
        this.#breakTargets = []
        for (const spacer of this.document.querySelectorAll(`[${SPREAD_SPACER}]`)) spacer.remove()
    }
    // The blocks a forced column break puts at the start of a page: those that
    // break before themselves, and those after one that breaks after itself.
    #findBreakTargets() {
        const doc = this.document
        const view = doc.defaultView
        const inFlow = el => {
            const { display, position, float } = view.getComputedStyle(el)
            return display !== 'none' && display !== 'contents'
                && float === 'none' && (position === 'static' || position === 'relative')
        }
        const isBlock = el => inFlow(el)
            && /^(block|flex|grid|table|list-item|flow-root)/.test(view.getComputedStyle(el).display)
        // Only the elements a rule or a style attribute can give a break:
        // computing the style of every element takes ~20 ms in a big section
        const selectors = ['[style*="break" i]']
        const visit = rules => {
            for (const rule of rules) {
                if (rule.styleSheet) visit(rule.styleSheet.cssRules)
                else if (rule.cssRules && !rule.selectorText) visit(rule.cssRules)
                else if (rule.style?.breakBefore === 'column' || rule.style?.breakAfter === 'column'
                    // a value from a custom property is only known per element
                    || /break-(before|after)\s*:[^;]*var\(/i.test(rule.style?.cssText))
                    selectors.push(rule.selectorText)
            }
        }
        for (const sheet of doc.styleSheets) {
            try { visit(sheet.cssRules) } catch { /* cross-origin sheet */ }
        }
        const candidates = new Set()
        for (const selector of selectors) {
            // a pseudo-element selector, say, matches no element
            try { for (const el of doc.body.querySelectorAll(selector)) candidates.add(el) } catch {}
        }
        // The first shown, in-flow element or non-blank text after `el` and
        // its descendants
        const nextContent = el => {
            let node = el
            for (;;) {
                while (node !== doc.body && !node.nextSibling) node = node.parentNode
                if (node === doc.body) return null
                node = node.nextSibling
                if (node.nodeType === Node.ELEMENT_NODE
                    ? !node.hasAttribute(SPREAD_SPACER) && inFlow(node) && node.getClientRects().length
                    : node.nodeType === Node.TEXT_NODE && node.textContent.trim()) return node
            }
        }
        const targets = new Set()
        for (const el of candidates) {
            if (el.hasAttribute(SPREAD_SPACER)) continue
            const { breakBefore, breakAfter } = view.getComputedStyle(el)
            if (breakBefore === 'column' && isBlock(el)) targets.add(el)
            if (breakAfter !== 'column' || !isBlock(el)) continue
            // inline content or text after the break starts the page in an
            // anonymous block
            const next = nextContent(el)
            if (next) targets.add(next)
        }
        // Several selectors' matches, and the targets after breaks, come out
        // of document order
        return [...targets].sort((a, b) =>
            a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
    }
    // The page of the text a node starts on, from the text's start
    #pageOf(node, columnSize) {
        let rects
        if (node.nodeType === Node.TEXT_NODE) {
            const range = this.document.createRange()
            range.selectNodeContents(node)
            rects = range.getClientRects()
        } else rects = node.getClientRects()
        const rect = rects[0]
        if (!rect) return null
        const rootRect = this.document.documentElement.getBoundingClientRect()
        const offset = this.#pagesDown ? rect.top - rootRect.top
            : this.#rtl ? rootRect.right - rect.right : rect.left - rootRect.left
        return Math.floor(offset * this.#zoom / columnSize + 0.01)
    }
    // In a spread, a forced break starts the next spread rather than the next
    // page, as facing pages do in print (readest#6873): a block it would put on
    // a later page of a spread gets empty pages before it, one spacer each.
    // Spacers are invisible to CFIs. They go before the outermost element the
    // block starts, which keeps the block's `:first-child`; a sibling selector
    // (`h2 + p`, `:nth-child()`) across the spacer stops matching. Runs on
    // every expand, and leaves the document alone once each target starts a
    // spread.
    #alignBreakTargets(columnSize, firstColumn) {
        const doc = this.document
        const startsParent = el => {
            for (let n = el.parentElement.firstChild; n !== el; n = n.nextSibling)
                if (n.nodeType === Node.ELEMENT_NODE
                    || n.nodeType === Node.TEXT_NODE && n.textContent.trim()) return false
            return true
        }
        const anchorOf = el => {
            while (el.parentElement !== doc.body && startsParent(el)) el = el.parentElement
            return el
        }
        const pageOf = node => this.#pageOf(node, columnSize)
        const spacersBefore = el => {
            const spacers = []
            for (let s = el.previousElementSibling; s?.hasAttribute(SPREAD_SPACER);
                s = s.previousElementSibling) spacers.push(s)
            return spacers
        }
        const spacer = doc.createElement('foliate-spacer')
        spacer.setAttribute(SPREAD_SPACER, '')
        spacer.setAttribute('cfi-inert', '')
        spacer.setAttribute('aria-hidden', 'true')
        setStylesImportant(spacer, {
            'display': 'block', 'height': '0', 'margin': '0', 'padding': '0',
            'border': '0', 'break-before': 'column', 'break-after': 'column',
        })
        // Read every page from one layout: a spacer adds a page, so a target
        // moves by the spacers added before it
        const pages = this.#breakTargets.map(el => el.isConnected ? pageOf(el) : null)
        const changes = pages.map(() => 0)
        let added = 0
        for (const [i, el] of this.#breakTargets.entries()) {
            if (pages[i] == null) continue
            const anchor = anchorOf(el)
            const spacers = spacersBefore(anchor)
            const unpadded = pages[i] + added - spacers.length
            const needed = (this.#columnCount - (firstColumn + unpadded) % this.#columnCount)
                % this.#columnCount
            if (needed === spacers.length) continue
            for (const s of spacers.slice(needed)) s.remove()
            for (let n = spacers.length; n < needed; n++) anchor.before(spacer.cloneNode())
            changes[i] = needed - spacers.length
            added += changes[i]
        }
        // A break that doesn't move the block (inside a flex or grid box, say)
        // can't be padded: past the target before it, a target moves by its
        // own spacers. All that don't are dropped and the rest padded again.
        let shifted = 0
        const stuck = new Set(this.#breakTargets.filter((el, i) => {
            if (pages[i] == null) return false
            const own = pageOf(el) - pages[i] - shifted
            shifted += own
            return own !== changes[i]
        }))
        if (!stuck.size) return
        for (const el of stuck) for (const s of spacersBefore(anchorOf(el))) s.remove()
        this.#breakTargets = this.#breakTargets.filter(t => !stuck.has(t))
        this.#alignBreakTargets(columnSize, firstColumn)
    }
    // Atomic inline-level boxes (inline-block / inline-flex / inline-grid /
    // inline-table) cannot be fragmented across columns. When an EPUB declares
    // such a display on a tall block container, the box overflows the page and
    // every column past the first is clipped, so whole sections silently vanish
    // (e.g. a chapter that jumps straight to its references). Detect the
    // vertical overflow this causes in paginated mode and demote the offending
    // boxes to their fragmentable block-level equivalents so the content
    // paginates normally. The querySelectorAll scan only runs when the document
    // actually overflows its column, which is the (rare) bug case.
    //
    // `overflow: hidden` does the same: it makes a scroll container, which never
    // breaks across columns either, so a book that styles its blockquotes that
    // way (to contain a floated figure) loses the end of every quote taller than
    // the page (readest/readest#8528). `overflow: clip` clips the same box
    // without being a scroll container, and a flow-root display keeps the
    // formatting context hidden gave a block or list item, so its floats and
    // margins stay inside. Only a box whose content runs past the page needs
    // it: one the book sized to the viewport (a 100vh cover wrapper) has
    // nothing to lose, and breaking it would add a page holding an empty
    // strip. auto and scroll are left alone: those boxes are meant to scroll.
    //
    // A vertical book in a landscape spread pages across, so its pages break
    // along the horizontal axis: there a box wider than the page runs over the
    // pages after it and the text that follows is laid on top of it. That
    // doesn't overflow the root, so the scan runs on every layout there.
    #demoteUnfragmentableBoxes(availableWidth, availableHeight) {
        const doc = this.document
        const root = doc?.documentElement
        if (!root) return
        const across = Boolean(this.#across)
        if (!across && root.scrollHeight <= root.clientHeight + 1) return
        const tooBig = across
            ? rect => rect.width > availableWidth
            : rect => rect.height > availableHeight
        const view = doc.defaultView
        const fragmentable = {
            'inline-block': 'block',
            'inline-flex': 'flex',
            'inline-grid': 'grid',
            'inline-table': 'table',
        }
        const ownContext = { 'block': 'flow-root', 'list-item': 'flow-root list-item' }
        const pageBottom = root.getBoundingClientRect().bottom
            - parseFloat(view.getComputedStyle(root).paddingBottom)
        const range = doc.createRange()
        for (const el of doc.body.querySelectorAll('*')) {
            const { display, overflowX, overflowY } = view.getComputedStyle(el)
            const replacement = fragmentable[display]
            const clips = overflowX === 'hidden' && overflowY === 'hidden'
            if (!replacement && !clips) continue
            if (!tooBig(el.getBoundingClientRect())) continue
            if (replacement) setStylesImportant(el, { display: replacement })
            if (!clips) continue
            range.selectNodeContents(el)
            const content = range.getBoundingClientRect()
            if (across ? !tooBig(content) : content.bottom <= pageBottom) continue
            const context = ownContext[replacement ?? display]
            setStylesImportant(el, { overflow: 'clip', ...(context && { display: context }) })
        }
    }
    // What `#contentRange` covers, with each box that clips its content
    // standing for the content. Empty when no box does.
    #getUnclippedRects() {
        const { body, defaultView } = this.document
        const range = this.document.createRange()
        range.selectNodeContents(body)
        const notChunk = `:not([${CHUNK_ATTRIBUTE}])`
        const rects = Array.from(body.querySelectorAll(`:scope > ${notChunk}`),
            el => el.getBoundingClientRect())
        let clipped
        for (const el of body.querySelectorAll(notChunk)) {
            if (clipped?.contains(el)) continue
            if (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) continue
            const { overflowX, overflowY } = defaultView.getComputedStyle(el)
            if (overflowX === 'visible' || overflowY === 'visible') continue
            clipped = el
            range.setEndBefore(el)
            rects.push(range.getBoundingClientRect(), el.getBoundingClientRect())
            range.selectNodeContents(body)
            range.setStartAfter(el)
        }
        if (!clipped) return []
        rects.push(range.getBoundingClientRect())
        return rects.filter(({ width, height }) => width || height)
    }
    setImageSize(availableWidth, availableHeight) {
        const { width, height, marginTop, marginRight, marginBottom, marginLeft } = this.#layout
        const vertical = this.#vertical
        const doc = this.document
        const pageFullscreen = doc.documentElement.hasAttribute('data-duokan-page-fullscreen')
        // The fullscreen treatment pins the image with position:absolute and
        // height:100% so it fills the fixed-height page. That only works in
        // paginated (columnized) mode; in scrolled mode the container height is
        // `auto`, so height:100% resolves to 0 and the cover collapses out of
        // sight (#4379). Apply it only when columnized.
        const applyFullscreen = pageFullscreen && this.#column
        // `canvas` belongs with the other replaced elements: a book is free to
        // size one past the page box, and without the clamp it spills over the
        // column rule and paints on top of the next column's text
        // (readest/readest#6041).
        const els = doc.body.querySelectorAll('img, svg, video, canvas')
        this.#unfitOpeningImage()
        // clear previous inline constraints so we read CSS-authored values,
        // not stale pixel values from a previous resize (#3634)
        for (const el of els) {
            el.style.removeProperty('max-width')
            el.style.removeProperty('max-height')
        }
        // Read every element's style before writing any of them. The margins
        // below are resolved values, so reading one flushes layout, and writing
        // the previous element's clamp dirtied it again — interleaving the two
        // costs a full re-fragmentation of the section per element. A Duokan
        // book marks each footnote with an inline <img>, so a volume kept in one
        // XHTML file reaches thousands of them and paged mode froze for minutes
        // (readest/readest#6155). Batched, the whole pass costs one layout.
        const clippingHeights = new Map()
        const getClippingHeight = parent => {
            if (!clippingHeights.has(parent)) {
                const { overflowY, paddingTop, paddingBottom } = doc.defaultView.getComputedStyle(parent)
                const height = overflowY === 'hidden' || overflowY === 'clip'
                    ? parent.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom)
                    : Infinity
                clippingHeights.set(parent, height > 0 ? height : Infinity)
            }
            return clippingHeights.get(parent)
        }
        // In a spread of vertical pages, the boxes around an image can push it
        // down past the end of the page: a figure's margin, a frame, an indent.
        // Such an image gets the height from where it starts to the end of the
        // page, less the space those boxes keep below it (readest/readest#9390).
        const pageEnd = height - marginBottom * 1.5
        const getHeightToPageEnd = el => {
            const { top, bottom } = el.getBoundingClientRect()
            if (bottom <= pageEnd) return null
            let space = pageEnd - top
            for (let box = el; box !== doc.documentElement; box = box.parentElement) {
                const style = doc.defaultView.getComputedStyle(box)
                // WebKit gives a box that overflows its parent a negative one
                space -= Math.max(0, parseFloat(style.marginBottom))
                if (box !== el) space -= parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth)
            }
            return space > 0 ? space : null
        }
        const measured = []
        for (const el of els) {
            // preserve max size if they are already set in CSS
            const { height: imageHeight, maxHeight, maxWidth, position, transform, marginLeft: elMarginLeft, marginRight: elMarginRight,
                marginTop: elMarginTop, marginBottom: elMarginBottom }
                = doc.defaultView.getComputedStyle(el)
            // Preserve crops that explicitly size or offset the image.
            const authoredHeight = el.style.height || el.style.blockSize || el.getAttribute('height')
            // A fluid height can need fitting even when the figure limits the width.
            // For undeclared heights, keep smaller authored crops as they are.
            const needsFitting = authoredHeight === 'auto'
                || (!authoredHeight && parseFloat(imageHeight) >= availableHeight)
            // A leading margin or a transform shifts which part of the image is
            // shown. WebKit uses a negative trailing margin to keep image lines
            // together.
            const offset = parseFloat(elMarginTop) < 0 || transform !== 'none'
            const clippingHeight = this.#column && !vertical && !applyFullscreen
                && el.localName === 'img' && position === 'static' && needsFitting && !offset
                ? getClippingHeight(el.parentElement) : Infinity
            const heightToPageEnd = this.#across && !applyFullscreen && position === 'static'
                ? getHeightToPageEnd(el) : null
            measured.push({ el, maxHeight, maxWidth, clippingHeight, heightToPageEnd,
                elMarginLeft, elMarginRight, elMarginTop, elMarginBottom })
        }
        // Keep refitting once a figure clipped: a restyle can turn its clipping
        // off and back on without a new layout. In a spread of vertical pages it
        // can push any image past the end of the page.
        if (this.#across || this.#clippingImageSize || [...clippingHeights.values()].some(Number.isFinite))
            this.#clippingImageSize = [availableWidth, availableHeight]
        // The space above the first shown image in the flow, if it opens its
        // section
        const first = getOpeningImage(doc, els)
        const leading = first && this.#column && !vertical && !applyFullscreen
            ? getLeadingSpace(doc, first) : 0
        // `100%` caps the border box, and the element's own margins sit
        // outside it, so an element the book sized at or past the column
        // still hangs its margins over the edge — the IDPF `trees` canvas
        // carries `margin: 1em` and spilled exactly 2em past the column
        // rule (readest/readest#6041). Cap the margin box instead.
        const fill = (a, b) => {
            const margins = (parseFloat(a) || 0) + (parseFloat(b) || 0)
            return margins > 0 ? `calc(100% - ${margins}px)` : '100%'
        }
        for (const m of measured) {
            const { el, clippingHeight, heightToPageEnd, elMarginLeft, elMarginRight, elMarginTop, elMarginBottom } = m
            const verticalMargins = (parseFloat(elMarginTop) || 0) + (parseFloat(elMarginBottom) || 0)
            // A publisher's clipping wrapper can be shorter than the page.
            const imageHeight = Math.max(1, clippingHeight - Math.max(0, verticalMargins))
            let { maxHeight, maxWidth } = m
            if (parseInt(maxWidth) > availableWidth) {
                maxWidth = `${availableWidth}px`
            }
            if (parseInt(maxHeight) > availableHeight) {
                maxHeight = `${availableHeight}px`
            }
            setStylesImportant(el, {
                'max-height': vertical
                    ? (heightToPageEnd ? `${heightToPageEnd}px`
                        : maxHeight !== 'none' && maxHeight !== '0px' ? maxHeight
                        : fill(elMarginTop, elMarginBottom))
                    : `${Math.min(height - (applyFullscreen ? 0 : (marginTop + marginBottom)), imageHeight)}px`,
                'max-width': vertical
                    ? `${(this.#across ? width / this.#columnCount : width) - (applyFullscreen ? 0 : (marginLeft + marginRight))}px`
                    : (maxWidth !== 'none' && maxWidth !== '0px' ? maxWidth
                        : fill(elMarginLeft, elMarginRight)),
                'object-fit': 'contain',
                'page-break-inside': 'avoid',
                'break-inside': 'avoid',
                'box-sizing': 'border-box',
            })
            if (applyFullscreen) {
                setStylesImportant(doc.documentElement, {
                    position: 'relative',
                })
                setStylesImportant(el, {
                    position: 'absolute',
                    inset: '0',
                    width: '100%',
                    height: '100%',
                    margin: '0',
                    // fit the whole page while keeping the aspect ratio
                    // ('contain' set for all images above); black bars fill
                    // the leftover space like Duokan's native full-page render
                    'background-color': '#000',
                })
                // a page closer to a 20:9 phone than a 4:3 print cover shows
                // the book's tall `~slim` variant (readest/readest#6513)
                const slim = el.getAttribute('data-duokan-slim-src')
                if (slim) {
                    if (!el.hasAttribute('data-duokan-src'))
                        el.setAttribute('data-duokan-src', el.getAttribute('src'))
                    const src = height / width > 1.7 ? slim : el.getAttribute('data-duokan-src')
                    if (el.getAttribute('src') !== src) el.setAttribute('src', src)
                }
                let ancestor = el.parentElement
                while (ancestor && ancestor !== doc.body) {
                    setStylesImportant(ancestor, {
                        width: '100%',
                        height: '100%',
                        margin: '0',
                        padding: '0',
                        // a positioned wrapper (e.g. from duokan-bleed handling)
                        // would become the containing block for the pinned image,
                        // whose height:100% then resolves against the wrapper's
                        // zero height and the cover vanishes (#5263)
                        position: 'static',
                    })
                    ancestor = ancestor.parentElement
                }
            } else if (pageFullscreen) {
                // Scrolled mode for a fullscreen-cover doc: undo any absolute
                // pinning left over from a previous paginated render so the
                // image flows normally, bounded by the max-height set above
                // (#4379). Without this, toggling paginated -> scrolled keeps
                // the stale position:absolute/height:100% and the cover stays
                // collapsed.
                doc.documentElement.style.removeProperty('position')
                for (const prop of ['position', 'inset', 'width', 'height', 'margin', 'background-color']) {
                    el.style.removeProperty(prop)
                }
                const original = el.getAttribute('data-duokan-src')
                if (original) el.setAttribute('src', original)
                let ancestor = el.parentElement
                while (ancestor && ancestor !== doc.body) {
                    for (const prop of ['width', 'height', 'margin', 'padding', 'position']) {
                        ancestor.style.removeProperty(prop)
                    }
                    ancestor = ancestor.parentElement
                }
            }
        }
        this.#fitOpeningImage(first, leading)
    }
    // An image that opens its section and fills the page gives up the space
    // above it, and the descent of its line below it, to fit on the first
    // page. Its height is read with the clamps in place, so a width clamp
    // that keeps it short counts; that costs one more layout, only for a
    // section that opens with an image.
    #fitOpeningImage(first, leading) {
        const { height, marginTop, marginBottom } = this.#layout
        const pageHeight = height - marginTop - marginBottom
        if (!(leading > 0) || parseFloat(
            this.document.defaultView.getComputedStyle(first).height) + leading <= pageHeight) return
        const { style } = first
        this.#fitted = { el: first, clamp: style.getPropertyValue('max-height'),
            value: style.getPropertyValue('vertical-align'),
            priority: style.getPropertyPriority('vertical-align') }
        setStylesImportant(first, { 'max-height': `${pageHeight - leading}px`, 'vertical-align': 'top' })
    }
    #unfitOpeningImage() {
        if (!this.#fitted) return
        const { el, clamp, value, priority } = this.#fitted
        el.style.setProperty('max-height', clamp, 'important')
        el.style.setProperty('vertical-align', value, priority)
        this.#fitted = null
    }
    // Restyles can change a clipping figure's height or the space above the
    // opening image without a new layout.
    refitImages() {
        const doc = this.document
        if (!doc?.body || doc !== this.#loadedDoc || !this.#layout.height || !this.#column
            || (this.#vertical && !this.#across)
            || doc.documentElement.hasAttribute('data-duokan-page-fullscreen')) return
        if (this.#clippingImageSize) {
            this.setImageSize(...this.#clippingImageSize)
            return
        }
        this.#unfitOpeningImage()
        const first = getOpeningImage(doc)
        if (first) this.#fitOpeningImage(first, getLeadingSpace(doc, first))
    }
    // Pages follow each other down the vertical scroll axis
    get #pagesDown() {
        return this.#vertical && !this.#across
    }
    get #zoom() {
        // Safari does not zoom the client rects, while Chrome, Edge and Firefox does
        if (/^((?!chrome|android).)*AppleWebKit/i.test(navigator.userAgent) && !window.chrome) {
            return window.getComputedStyle(this.document.body).zoom || 1.0
        }
        return 1.0
    }
    // `resized`: called for a resize notification. The first one comes right after a load renders
    // the section, for the size it was just laid out at; nothing moved then, and expanding again
    // would only make the reader re-anchor and relocate at the same page.
    expand(resized) {
        // Font-ready callbacks can run while a preload yields between phases.
        // Its range and page geometry are not initialized until first render.
        if (!this.document?.documentElement || this.document !== this.#loadedDoc) return
        if (!this.#column && this.beforeExpand?.() === false) return
        const { documentElement } = this.document
        if (this.#column) {
            const side = this.#pagesDown ? 'height' : 'width'
            const otherSide = this.#pagesDown ? 'width' : 'height'
            const columnSize = this.#size / this.#columnCount
            const count = this.#columnCount
            const { startColumn = 0, pageSpread, continued, endColumn, textSide } = this.spread?.() ?? {}
            // A spine page-spread property puts the section's first page on
            // that side of a spread (the left page is the first one, or the
            // right one right to left); `center` starts a spread
            const toSpread = (count - startColumn % count) % count
            const secondPage = pageSpread === (this.#rtl ? 'left' : 'right') ? 1 : 0
            let lead = count > 1 && pageSpread ? (toSpread + secondPage) % count : 0
            // A jump put its text on that page of a spread (#textSides)
            if (count > 1 && !pageSpread && textSide != null)
                lead = ((textSide - startColumn) % count + count) % count
            // Its spine spread property or page breaks put its pages on their
            // sides of a spread
            const keepsSide = !!pageSpread || this.#breakTargets.length > 0
            if (this.#breakTargets.length) this.#alignBreakTargets(columnSize, startColumn + lead)
            const rootRect = documentElement.getBoundingClientRect()
            // Content that grows or shrinks changes the body's box, which spans its columns.
            const bodyRect = this.document.body.getBoundingClientRect()
            // Aligned break targets move the content by where the section starts.
            const key = JSON.stringify([this.#layout, this.#vertical, this.#across, this.#rtl,
                this.#zoom, rootRect.width, rootRect.height, bodyRect.width, bodyRect.height,
                this.#breakTargets.length ? startColumn + lead : 0])
            if (resized && key === this.#expandedKey) return
            // Asked only now: with nothing to lay out there is no finger to wait for
            if (this.beforeExpand?.() === false) return
            this.#expandedKey = key
            let measured = this.#measured.find(m => m.key === key)
            if (!measured) {
                const contentRect = this.#contentRange.getBoundingClientRect()
                // offset caused by column break at the start of the page
                // which seem to be supported only by WebKit and only for horizontal writing
                const contentStart = this.#pagesDown ? 0
                    : this.#rtl ? rootRect.right - contentRect.right : contentRect.left - rootRect.left
                let contentSize = (contentStart + contentRect[side]) * this.#zoom
                // The range also counts the text a scroll box hides, such as the end
                // of a wide equation, table or code block, though it is on no page.
                // Measure without it when it reaches a page that neither the body's
                // box nor the last block does.
                const sizeOf = rect => this.#zoom * (this.#pagesDown ? rect.bottom - rootRect.top
                    : this.#rtl ? rootRect.right - rect.left : rect.right - rootRect.left)
                const { body } = this.document
                let last = body.lastElementChild
                while (last?.hasAttribute(CHUNK_ATTRIBUTE)) last = last.previousElementSibling
                const flowSize = Math.max(...[body, last ?? body]
                    .map(el => sizeOf(el.getBoundingClientRect())))
                if (Math.ceil(contentSize / columnSize) > Math.ceil(flowSize / columnSize)) {
                    const rects = this.#getUnclippedRects()
                    if (rects.length) contentSize = Math.min(contentSize, Math.max(...rects.map(sizeOf)))
                }
                // The range reaches the body's children and the text, so an image
                // floated onto the next page of a spread, past where the text
                // around it ends, is left out (Kusamakura's cover)
                if (this.#across) for (const el of this.document.body?.querySelectorAll('img, svg, video') ?? []) {
                    if (el.ownerDocument.defaultView.getComputedStyle(el).float === 'none') continue
                    const r = el.getBoundingClientRect()
                    if (r.width && r.height) contentSize = Math.max(contentSize,
                        (this.#rtl ? rootRect.right - r.left : r.right - rootRect.left) * this.#zoom)
                }
                measured = { key, size: contentSize }
                this.#measured = [measured, ...this.#measured].slice(0, 4)
                this.#pageCache?.put(this.#measured)
            }
            const contentSize = measured.size
            // Size content by individual columns, not full spreads.
            // This allows adjacent sections to share a spread when a
            // section doesn't fill all available columns.
            const pageCount = Math.ceil(contentSize / columnSize)
            this.#contentPages = pageCount
            this.#blankPages = this.#breakTargets.length ? [...this.document
                .querySelectorAll(`[${SPREAD_SPACER}]`)].map(el => this.#pageOf(el, columnSize))
                .filter(page => page != null) : []
            // A section loaded in front of the others ends on the side of a
            // spread the next one started on, so the pages after it keep
            // theirs: blank pages go before it, or after it when its own pages
            // keep their sides
            const ends = endColumn != null && count > 1
            const toEnd = columns => ((endColumn - startColumn - columns) % count + count) % count
            if (ends && !keepsSide) lead = toEnd(pageCount)
            // A `center` section has its spreads to itself, and one shorter
            // than a spread sits in the middle of it (readest#6676)
            const center = count > 1 && pageSpread === 'center' && !continued
            this.#lead = lead + (center && pageCount < count ? (count - pageCount) / 2 : 0)
            this.textSide = (startColumn + this.leadPages) % count
            let columns = center
                ? Math.ceil((startColumn + lead + pageCount) / count) * count - startColumn
                : lead + pageCount
            if (ends) columns += toEnd(columns)
            const expandedSize = columns * columnSize
            // Shift the content past the blank pages. The document's own rects
            // include the shift, so selections and anchors map as before.
            const shift = this.#lead * columnSize
            documentElement.style.transform = !shift ? ''
                : this.#pagesDown ? `translateY(${shift}px)`
                : `translateX(${this.#rtl ? -shift : shift}px)`
            this.#element.style.padding = '0'
            this.#iframe.style[side] = `${expandedSize}px`
            this.#element.style[side] = `${expandedSize}px`
            this.#iframe.style[otherSide] = '100%'
            this.#element.style[otherSide] = '100%'
            // One column per "page" — overflow columns extend into adjacent pages
            documentElement.style[side] = `${columnSize}px`
            if (this.#overlayer) {
                this.#overlayer.element.style.margin = '0'
                this.#overlayer.element.style.left = '0'
                this.#overlayer.element.style.top = '0'
                this.#overlayer.element.style[side] = `${expandedSize}px`
                this.#overlayer.redraw()
            }
        } else {
            this.#expandedKey = null
            const fontsIn = [...this.document.fonts ?? []]
                .filter(font => font.status === 'loaded').length
            this.fontsCame = fontsIn !== this.#fontsIn
            this.#fontsIn = fontsIn
            const side = this.#vertical ? 'width' : 'height'
            const otherSide = this.#vertical ? 'height' : 'width'
            const contentSize = documentElement.getBoundingClientRect()[side]
            let expandedSize = contentSize
            // If the section has a background image, ensure the view is
            // at least as large as the image scaled to fit the cross axis
            if (this.#bgImageSize) {
                const crossSize = this.#element.getBoundingClientRect()[otherSide]
                if (crossSize > 0) {
                    const { width: imgW, height: imgH } = this.#bgImageSize
                    const scaledSize = this.#vertical
                        ? imgW * crossSize / imgH
                        : imgH * crossSize / imgW
                    expandedSize = Math.max(expandedSize, scaledSize)
                }
            }
            this.#element.style.padding = '0'
            this.#iframe.style[side] = `${expandedSize}px`
            this.#element.style[side] = `${expandedSize}px`
            this.#iframe.style[otherSide] = '100%'
            this.#element.style[otherSide] = '100%'
            if (this.#overlayer) {
                this.#overlayer.element.style.margin = '0'
                this.#overlayer.element.style.left = '0'
                this.#overlayer.element.style.top = '0'
                this.#overlayer.element.style[side] = `${expandedSize}px`
                this.#overlayer.redraw()
            }
        }
        this.onExpand()
    }
    set overlayer(overlayer) {
        this.#overlayer = overlayer
        this.#element.append(overlayer.element)
    }
    get overlayer() {
        return this.#overlayer
    }
    #loupe = new Loupe()
    // Show a magnifier loupe inside the iframe document.
    // winX/winY are in main-window (screen) coordinates.
    showLoupe(winX, winY, options) {
        const doc = this.document
        if (!doc) return
        this.#loupe.show(doc, winX, winY, {
            ...options,
            overlayer: this.#overlayer,
            build: () => {
                // Wrap the clone in a div that replicates documentElement's inline
                // styles (column-width, column-gap, padding, height, etc.) so text
                // flows with the same column layout as the original document.
                const htmlWrapper = doc.createElement('div')
                htmlWrapper.style.cssText = doc.documentElement.style.cssText
                // expand() constrains documentElement's page-axis dimension to one
                // page size (width for horizontal, height for vertical).  Override
                // with the full scroll dimension so all columns are rendered.
                if (this.#pagesDown)
                    htmlWrapper.style.height = `${doc.documentElement.scrollHeight}px`
                else
                    htmlWrapper.style.width = `${doc.documentElement.scrollWidth}px`
                htmlWrapper.append(doc.body.cloneNode(true))
                return htmlWrapper
            },
        })
    }
    hideLoupe() {
        this.#loupe.hide()
    }
    destroy() {
        if (this.document?.body) this.#observer.unobserve(this.document.body)
        this.hideLoupe()
        // A removed iframe never fires load
        this.#endLoad?.()
    }
}

// Horizontal metrics of a paginated column layout: the CSS column gap, the
// root's side padding, the `column-width` hint and the content width of one
// column. The document is one multi-column flow that the container scrolls
// through a page at a time, so a page tiles only when the side paddings add
// up to the column gap: by default each side takes a quarter of its margin
// plus a quarter of the gap and the centre gets the sum, which makes every
// page edge look the same. A `column-gap` override sets the centre gap and
// splits it evenly over the two sides; the outer edge of the text is kept by
// the host grid instead (getColumnGapHostTracks). The width hint shrinks with
// the gap: the browser fits floor((content + gap) / (hint + gap)) columns, so
// the derived hint under a wider gap collapses the spread to a single column.
export const getHorizontalColumnMetrics = ({ width, marginLeft, marginRight, gap, columnWidth, columnCount, columnGap }) => {
    const multi = columnCount > 1
    if (!multi || !Number.isFinite(columnGap) || columnGap < 0) {
        const sidePaddingLeft = multi ? marginLeft / 4 + gap / 4 : marginLeft / 2 + gap / 2
        const sidePaddingRight = multi ? marginRight / 4 + gap / 4 : marginRight / 2 + gap / 2
        return {
            columnGap: multi ? (marginLeft + marginRight) / 4 + gap / 2 : (marginLeft + marginRight) / 2 + gap,
            sidePaddingLeft,
            sidePaddingRight,
            columnWidth: Math.trunc(columnWidth),
            availableWidth: Math.trunc(width / columnCount - sidePaddingLeft - sidePaddingRight),
        }
    }
    const sidePadding = columnGap / 2
    const column = Math.trunc(width / columnCount - columnGap)
    return { columnGap, sidePaddingLeft: sidePadding, sidePaddingRight: sidePadding, columnWidth: column, availableWidth: column }
}

// How the host grid keeps the text's outer edge under a `column-gap`
// override. #container spans the margin tracks, so the only host space
// outside a page is the flexible outer track, whose minimum matches the
// page's derived side padding: by default the outer edge of the text is
// about the derived gap wide (outer minimum + side padding), the same as the
// centre. Under an override the side padding becomes half the gap, so the
// outer minimum gives up the difference and the container cap grows by the
// whole of it: a capped spread widens rather than squeezing its columns, and
// an uncapped one takes the room from the outer tracks. The minimum cannot
// go below zero, so past twice the derived gap the outer edge moves inward
// with half the gap: on a page the gutter is at most about twice the outer
// edge. `hostGap` is the gap percentage resolved against the host, which is
// what the grid's own tracks use; the page's padding resolves it against
// the container instead, so the edge can drift by a pixel or two.
export const getColumnGapHostTracks = ({ columnGap, marginLeft, marginRight, hostGap }) => {
    const derivedLeft = marginLeft / 4 + hostGap / 4
    const derivedRight = marginRight / 4 + hostGap / 4
    return {
        outerMinLeft: Math.max(0, 2 * derivedLeft - columnGap / 2),
        outerMinRight: Math.max(0, 2 * derivedRight - columnGap / 2),
        capExtra: columnGap - derivedLeft - derivedRight,
    }
}

// NOTE: everything here assumes the so-called "negative scroll type" for RTL
export class Paginator extends HTMLElement {
    static observedAttributes = [
        'flow', 'gap', 'column-gap', 'margin-top', 'margin-bottom', 'margin-left', 'margin-right',
        'max-inline-size', 'max-block-size', 'max-column-count',
        'no-preload', 'no-background', 'no-continuous-scroll', 'end-page',
    ]
    #root = this.attachShadow({ mode: 'open' })
    #observer = new ResizeObserver(() => this.render())
    #top
    #background
    #container
    #header
    #footer
    #outer
    #outerMoving
    // The page after the book's last one, for what the host puts in the
    // `end-page` slot, with the `end-page` attribute. It holds no text: the
    // reading position stays on the last page of the book.
    #endPage
    #located // what the last relocate on a page of the book reported
    #outerContent
    #outerObserver = new ResizeObserver(() => this.#clipOuter())
    #views = new Map() // Map<sectionIndex, View>
    #viewSizes = new Map() // last measured size of each view, for its growth
    #anchorOnFrameResize = null // { anchor } to restore once the primary's iframe takes a resize
    #textInView = null // { view, text, at, from } where the last relocate, scrolled, left the text
    #heldThroughResize = null // { anchor, text, at } to keep in place if the text reflows again after a resize
    #primaryIndex = -1
    // Internally `index` is a render unit: a whole section, or one chunk of a
    // section too big to render whole. Spine indices only cross the public API.
    #units = [] // Array<{ spine, chunk, count }>
    #firstUnit = [] // spine index -> its first unit
    #bookSections = []
    #chunkCache = new Map() // spine index -> Promise<splitSection result>
    #splits = new Map() // spine index -> splitSection result, once resolved
    // Pages follow each other down the scroll axis: vertical writing, unless
    // a spread lays its pages side by side (getVerticalSpreadSupport)
    #vertical = false
    // The writing mode of the sections on show; the other one can't join them
    #verticalText = false
    // Its block direction: right to left in vertical-rl
    #textRTL = false
    #rtl = false
    #marginTop = 0
    #marginBottom = 0
    #marginRight = 0
    #anchor = 0 // anchor view to a fraction (0-1), Range, or Element
    #turnedTo = null // the last #anchor that is the page of a turn or scroll
    #anchoredAt = null
    #locked = false // while true, prevent any further navigation
    #turns = null // the turn holding the lock, and the turn kept to follow it
    #turnLoading = false // that turn waits for a section to load
    #keptTurn = null
    #jump = null // a jump still loading: a turn asked for meanwhile goes from where it lands
    #turn = 0 // counts page turns: the latest one holds #locked
    #turnAt = 0 // when the latest turn started
    #turnShown = false // the page the latest turn scrolled to is on screen
    #pagePreview = null
    #previewShift = 0
    #cancelPagePreview = null
    #heldTurn = null // a turn the host draws and has yet to make (holdTurn)
    #styles
    #styleMap = new WeakMap()
    #mediaQuery = matchMedia('(prefers-color-scheme: dark)')
    #mediaQueryListener
    #scrollBounds
    #touchState
    #touchScrolled
    // Scrolled, in WebKit: a finger is down, or the page it scrolled hasn't
    // come to rest. iOS scrolls to where the finger is, so an offset set from
    // script lasts one frame, and one set while the page glides after a flick
    // stops it. No section before the text in view may come or go meanwhile:
    // each one that did moved the text by its size.
    #fingerScrolls = false
    // Until `scrollend`, where there is one. A finger that catches a gliding
    // page sends no touch events, and may rest on it with no scroll events.
    #scrolling = false
    #settleScroll
    #scriptPosition // where script last set the scroll offset
    #webkit
    #turnNeedsLayout = false
    #singleSectionTurnPending = false
    #lastVisibleRange
    // A view inserted before the page moves the container without scrolling
    // the text. Keep the focus check in the same coordinates across that move.
    #pageShift = 0
    get #focusPosition() {
        return this.containerPosition - this.#pageShift
    }
    #visibleRangeAt = null
    // Container position the last #afterScroll measured, if it also detected
    // the primary view: the container's debounced scroll listener then has
    // nothing left to do at that position.
    #relocatedAt = null
    // A scroll that landed on a view still loading, with nothing to report
    // there yet: `{ reason }`, relocated once that view renders.
    #pendingRelocate = null
    // Container position the last anchor or navigation relocate measured,
    // which left detecting the primary view to the debounced scroll listener.
    #anchorRelocatedAt = null
    // The reason of a page turn's relocate that waits for the turned page to
    // paint (#scrollTo), or of a section's first display (#display);
    // #flushRelocate runs it early when needed.
    #turnRelocate = null
    // Set while #display scrolls to its anchor: the relocate waits.
    #revealing = false
    // What #paintPaginatedBackground last painted, to skip painting it again.
    #paintedBackground = null
    #scrollLocked = false
    #subpixelOffset = 0
    #isAnimating = false
    // Generation counter for slideTurnAnimation and the push turn: a newer
    // turn bumps it so an in-flight animation stops touching the DOM.
    #slideTurnId = 0
    // The in-flight push turn's handle (startCssAnimateScroll /
    // startRafAnimateScroll), so a touch or a newer turn can take it over.
    #activeScrollAnim = null
    // Target page offset of the turn a touch took over: a tap or a short drag
    // settles there instead of on the page the turn started from.
    #interruptedSnapTarget = null
    // A swipe waiting for the section it heads into to load (see snap)
    #waitingSwipe = null
    // Bumped by every programmatic scroll, so a WebKit clamp re-apply from an
    // earlier turn (startCssAnimateScroll) doesn't land on top of it.
    #scrollGen = 0
    #goToCount = 0
    // Horizontal drag offset (px) applied to the views while a finger tracks
    // a page turn on a vertical book; consumed as the slide's start position
    // when the turn commits, or settled back to 0 when it doesn't.
    #dragTranslateX = 0
    // Active finger-tracked layered turn (readest#555): a paused view
    // transition whose animations are scrubbed by the drag.
    #vtDrag = null
    // A released layered turn still owns the global View Transition until its
    // commit/cancel cleanup and terminal lifecycle event complete.
    #vtFinishing = null
    #vtProgrammatic = null
    #vtNamedHost = null
    // Snapshot of the invariant inputs #replaceBackground needs (theme/texture
    // style, background+container geometry, per-view size+colour). Set once when
    // a scroll animation starts so the per-frame repaint reuses it instead of
    // forcing a fresh style+layout read every frame; null when not animating.
    #bgAnimContext = null
    #filling = false // true while #fillVisibleArea is running
    #loadedNearby = false // a section loaded since shows near the page in view
    #fillPromise = null // tracks in-progress #fillVisibleArea for awaiting
    #loadingSections = [] // the sections #loadAdjacentSection is loading
    #turnsWaiting = 0 // page turns waiting for #fillPromise
    #hurry = null // resolves when a page turn starts waiting for #fillPromise
    #wakeIdle = null
    #loadSettled = null // resolves when the next adjacent section load settles
    #settleLoad = null
    #stabilizing = false // true while #display is stabilizing layout
    #layingOut = false // true while render() lays every view out right away
    #rendered = false // true after first #display completes
    #lastLayout = null // cached layout from the last #beforeRender call
    #columnGap = null // px; set by `column-gap`, overrides the centre gap of a spread
    // Cache of section index → vertical (boolean). Populated as views
    // are loaded so we can check direction *before* loading a section.
    #directionCache = new Map()
    #pageCache = null
    constructor() {
        super()
        this.#root.innerHTML = `<style>
        :host {
            display: block;
            container-type: size;
        }
        :host, #top {
            box-sizing: border-box;
            position: relative;
            overflow: hidden;
            width: 100%;
            height: 100%;
        }
        #top {
            --_gap: 7%;
            --_margin-top: 48px;
            --_margin-right: 48px;
            --_margin-bottom: 48px;
            --_margin-left: 48px;
            --_max-inline-size: 720px;
            --_max-block-size: 1440px;
            --_max-column-count: 2;
            --_max-column-count-portrait: var(--_max-column-count);
            --_max-column-count-spread: var(--_max-column-count);
            --_half-gap: calc(var(--_gap) / 2);
            --_half-margin-left: calc(var(--_margin-left) / 2);
            --_half-margin-right: calc(var(--_margin-right) / 2);
            --_max-width: calc(var(--_max-inline-size) * var(--_max-column-count-spread));
            --_max-height: var(--_max-block-size);
            --_column-count: 1;
            --_outer-min-left: calc((var(--_column-count) - 1) * (var(--_margin-left) / 4 + var(--_gap) / 4));
            --_outer-min-right: calc((var(--_column-count) - 1) * (var(--_margin-right) / 4 + var(--_gap) / 4));
            /* A column-gap override lowers the outer minimums and widens the
               cap so the text keeps its outer edge; see getColumnGapHostTracks. */
            --_gap-cap-extra: 0px;
            display: grid;
            grid-template-columns:
                minmax(var(--_outer-min-left), 1fr)
                var(--_margin-left)
                minmax(0, calc(var(--_max-width) - var(--_gap) + var(--_gap-cap-extra)))
                var(--_margin-right)
                minmax(var(--_outer-min-right), 1fr);
            grid-template-rows:
                minmax(var(--_margin-top), 1fr)
                minmax(0, var(--_max-height))
                minmax(var(--_margin-bottom), 1fr);
            &.vertical {
                --_max-column-count-spread: var(--_max-column-count-portrait);
                --_max-width: var(--_max-block-size);
                --_max-height: calc(var(--_max-inline-size) * var(--_max-column-count-spread));
            }
            @container (orientation: portrait) {
                & {
                    --_max-column-count-spread: var(--_max-column-count-portrait);
                }
                &.vertical {
                    --_max-column-count-spread: var(--_max-column-count);
                }
            }
        }
        #background {
            grid-column: 1 / -1;
            grid-row: 1 / -1;
            position: relative;
            overflow: hidden;
        }
        #container {
            grid-column: 2 / 5;
            grid-row: 1 / -1;
            overflow: hidden;
            display: flex;
            flex-direction: row;
            transition: opacity 50ms ease-in;
        }
        #container.vertical {
            flex-direction: column;
        }
        /* Pads the views out to whole pages; see #padLastPage(). */
        :host(:not([flow="scrolled"])) #container::after {
            content: '';
            flex: 0 0 var(--_last-page-padding, 0px);
            order: 1;
        }
        #end-page {
            /* above the background, as the views are */
            position: relative;
            flex: 0 0 100%;
            order: 2;
            min-width: 0;
            overflow: hidden;
        }
        #end-page[hidden] {
            display: none;
        }
        :host([flow="scrolled"]) #container:not(.vertical) #end-page {
            flex-basis: auto;
        }
        /* Apple WebKit (iOS/macOS) composites large, persistent layers without
           the ~1s Blink freeze Android Chromium hits at high DPR (the reason
           these promotion hints were dropped and rafAnimateScroll was added).
           When the host opts in, restore persistent compositor layers for the
           container and each view so the GPU cssAnimateScroll page-turn stays
           smooth on 120Hz ProMotion instead of promoting a layer on-demand
           every turn (readest#4768). Paginated mode only; scrolled mode does
           its own compositing below. */
        :host([gpu-composite]:not([flow="scrolled"])) #container,
        :host([gpu-composite]:not([flow="scrolled"])) #container > * {
            transform: translateZ(0);
        }
        :host([flow="scrolled"]) #container {
            grid-column: 2 / 5;
            grid-row: 1 / -1;
            overflow: auto;
            overflow-anchor: auto;
            flex-direction: column;
            /* Composite the scroll container so its scrollbar repaints on the
               compositor thread; the main-thread scrollbar fails to
               re-invalidate after content-size changes (adjacent-section
               preloading right after open), so on Windows' always-on
               scrollbars it vanishes shortly after the book opens
               (readest#4470). Scoped to scrolled mode to leave the paginated
               page-turn path un-composited. */
            transform: translateZ(0);
        }
        :host([flow="scrolled"]) #container.vertical {
            flex-direction: row;
        }
        /* See outerLayer. */
        #outer {
            grid-column: 1 / -1;
            grid-row: 1 / -1;
            position: relative;
            pointer-events: none;
        }
        #outer div {
            position: absolute;
        }
        #header {
            grid-column: 3 / 4;
            grid-row: 1;
        }
        #footer {
            grid-column: 3 / 4;
            grid-row: 3;
            align-self: end;
        }
        #header {
            display: grid;
            height: var(--_margin-top);
        }
        #footer {
            display: grid;
            height: var(--_margin-bottom);
        }
        :is(#header, #footer) > * {
            display: flex;
            align-items: center;
            min-width: 0;
        }
        :is(#header, #footer) > * > * {
            width: 100%;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
            text-align: center;
            font-size: .75em;
            opacity: .6;
        }
        </style>
        <div id="top">
            <div id="background" part="filter"></div>
            <div id="header"></div>
            <div id="container" part="container">
                <div id="end-page" hidden><slot name="end-page"></slot></div>
            </div>
            <div id="footer"></div>
            <div id="outer"><div><div></div></div></div>
        </div>
        `

        this.#top = this.#root.getElementById('top')
        this.#background = this.#root.getElementById('background')
        this.#container = this.#root.getElementById('container')
        this.#endPage = this.#root.getElementById('end-page')
        // Off in WebKit, rather than only not trusted, so the strip isn't
        // corrected twice once WebKit does anchor it (#foldsStripChange).
        // Chromium names AppleWebKit too, and then Chrome.
        this.#webkit = /AppleWebKit(?!.*Chrome)/.test(navigator.userAgent)
        if (this.#webkit) this.#container.style.overflowAnchor = 'none'
        this.#header = this.#root.getElementById('header')
        this.#footer = this.#root.getElementById('footer')
        this.#outer = this.#root.getElementById('outer')
        this.#outerMoving = this.#outer.firstElementChild
        this.#outerContent = this.#outerMoving.firstElementChild
        this.#outerObserver.observe(this.#outer)
        this.#outerObserver.observe(this.#container)

        this.#observer.observe(this.#container)
        const scrolledScrollRelocate = () => {
            if (this.#stabilizing) return
            // Navigation or reflow may leave the offset unchanged, or its
            // scroll event may coalesce with a reader's scroll. Ignore only
            // events that still end at the position we already reported: a run
            // of them lands here more than once.
            if (this.#anchoredAt != null
                && Math.abs(this.containerPosition - this.#anchoredAt) < 1) return
            this.#anchoredAt = null
            this.#afterScroll('scroll')
        }
        // Start time of the current unbroken run of scroll events, for the
        // periodic mid-scroll relocate below; null when no run is in progress.
        let scrollBurstStart = null
        const debouncedScroll = debounce(() => {
            if (this.#pagePreview) return
            // Under a finger or a turn the page is between two places, and
            // neither is the reader's yet. Taking the section it moves into for
            // the primary one here has a restyle lay that out and move the page
            // mid-swipe (readest#9394): look once the page is at rest.
            if (!this.scrolled && this.#busy) {
                debouncedScroll()
                return
            }
            scrollBurstStart = null
            const rested = this.#fingerScrolls && !this.#touchState?.active && !this.#scrolling
            if (rested) this.#fingerScrolls = false
            if (this.scrolled && !this.#isAnimating) {
                scrolledScrollRelocate()
                // Backward preloading is handled eagerly in the (non-debounced)
                // scroll listener below, mirroring the forward buffer, except
                // for what a finger held back.
                if (rested) {
                    this.#trimDistantViews()
                    Promise.resolve(this.#filling ? this.#fillPromise : null)
                        .then(() => this.#preloadBehind())
                }
            } else if (!this.scrolled && !this.#stabilizing) {
                // As in scrolled mode, a scroll that settles while a navigation
                // renders its target is not the reader's position: detecting the
                // primary view from it would trim the target as off screen.
                // A page turn relocates as it scrolls; its own scroll event
                // lands here too and needs no second pass.
                if (this.#relocatedAt != null
                    && Math.abs(this.containerPosition - this.#relocatedAt) < 1) return
                // The scroll of an anchor or navigation relocate (opening a
                // book at its position) needs a second pass only if the
                // primary view it left undetected is another one.
                let place = null
                if (this.#anchoredHere()) {
                    const primary = this.#primaryIndex
                    // A section that starts beside the end of the one before
                    // is not the primary one, but it is where the reader is.
                    place = this.#anchorInView()
                    this.#detectPrimaryView()
                    this.#syncA11y()
                    if (this.#primaryIndex === primary) return
                }
                this.#afterScroll('container-scroll', place)
            }
        }, 250)
        this.#settleScroll = debouncedScroll
        this.#container.addEventListener('scrollend', () => {
            this.#scrolling = false
            if (this.#fingerScrolls) this.#settleScroll()
        })
        this.#container.addEventListener('scroll', () => {
            this.#scrolling = 'onscrollend' in window
            // The browser can scroll the container too (focus, a find).
            this.#syncOuter()
            if (this.#pagePreview) return
            if (!this.#isAnimating) this.dispatchEvent(new Event('scroll'))
            // Keep the per-view backgrounds glued to the content while a swipe
            // drag scrolls the container (no animation runs then). During the
            // snap animation #isAnimating is set and the destination background
            // is already in place, so the rebuild is skipped.
            if (!this.scrolled && !this.#isAnimating) this.#replaceBackground()
            // Preload forward when fewer than minPages ahead. Skip while a finger
            // drag is in progress: loading a section runs columnize/expand on the
            // main thread, which drops frames mid-swipe (readest#4785). The buffer
            // is still 4+ pages deep during a one-page drag, and the scroll that
            // settles the gesture re-fires this with the finger already up, so the
            // top-up just moves off the active drag instead of being skipped.
            if (!this.noPreload && !this.noContinuousScroll && !this.#filling
                && !this.#stabilizing && !this.#touchScrolled) {
                const minPages = 5
                const pagesAhead = this.size > 0
                    ? Math.floor((this.#renderedViewSize - this.#renderedEnd) / this.size)
                    : 0
                if (pagesAhead < minPages) {
                    const sorted = this.#sortedViews
                    const lastIndex = sorted[sorted.length - 1]?.[0]
                    if (lastIndex != null) {
                        const nextIdx = this.#adjacentIndex(1, lastIndex)
                        if (nextIdx != null && !this.#views.has(nextIdx) && this.#isSameDirection(nextIdx)) {
                            this.#filling = true
                            this.#fillPromise = this.#loadAdjacentSection(nextIdx, { preload: true })
                                .finally(() => this.#endFill())
                        }
                    }
                }
            }
            this.#preloadBehind()
            // A scroll that never pauses — the Auto Scroll reading mode, a
            // held scroll key — resets the trailing debounce forever, so the
            // scrolled-mode relocate (and with it reading progress) would only
            // fire once the scrolling stopped (readest#5635). Relocate at most
            // once per SCROLL_RELOCATE_MAX_WAIT while the run of scroll events
            // lasts; the debounced call still reports the final position and
            // ends the run. Skipped during a finger drag for the same reason
            // preloading is: the measurement drops frames mid-swipe, and the
            // release settles through the debounce anyway (readest#4785).
            if (this.scrolled && !this.#isAnimating && !this.#touchScrolled) {
                const now = Date.now()
                if (scrollBurstStart == null) scrollBurstStart = now
                else if (now - scrollBurstStart >= SCROLL_RELOCATE_MAX_WAIT) {
                    scrollBurstStart = now
                    scrolledScrollRelocate()
                }
            }
            debouncedScroll()
        })

        // Capture, and added before the host's: a host that takes over a touch
        // stops its end from reaching #onTouchEnd.
        const onFingerUp = () => {
            if (!this.#fingerScrolls) return
            if (this.#touchState) this.#touchState.active = false
            // A finger that lifts from a page at rest makes no scroll event
            this.#settleScroll()
        }
        const opts = { passive: false }
        this.addEventListener('touchend', onFingerUp, true)
        this.addEventListener('touchcancel', onFingerUp, true)
        this.addEventListener('touchstart', this.#onTouchStart.bind(this), opts)
        this.addEventListener('touchmove', this.#onTouchMove.bind(this), opts)
        this.addEventListener('touchend', this.#onTouchEnd.bind(this))
        this.addEventListener('touchcancel', this.#onTouchCancel.bind(this))
        this.addEventListener('load', ({ detail: { doc } }) => {
            doc.addEventListener('touchend', onFingerUp, true)
            doc.addEventListener('touchcancel', onFingerUp, true)
            doc.addEventListener('touchstart', this.#onTouchStart.bind(this), opts)
            doc.addEventListener('touchmove', this.#onTouchMove.bind(this), opts)
            doc.addEventListener('touchend', this.#onTouchEnd.bind(this))
            doc.addEventListener('touchcancel', this.#onTouchCancel.bind(this))
        })

        this.addEventListener('relocate', ({ detail }) => {
            if (detail.reason === 'selection') setSelectionTo(this.#anchor, 0)
            else if (detail.reason === 'navigation') {
                if (this.#anchor === 1) setSelectionTo(detail.range, 1)
                else if (typeof this.#anchor === 'number')
                    setSelectionTo(detail.range, -1)
                else setSelectionTo(this.#anchor, -1)
            }
        })
        const checkPointerSelection = debounce((range, sel) => {
            if (!sel.rangeCount) return
            const selRange = sel.getRangeAt(0)
            const backward = selectionIsBackward(sel)
            if (backward && selRange.compareBoundaryPoints(Range.START_TO_START, range) < 0)
                this.prev()
            else if (!backward && selRange.compareBoundaryPoints(Range.END_TO_END, range) > 0)
                this.next()
        }, 700)
        this.addEventListener('load', ({ detail: { doc } }) => {
            let isPointerSelecting = false
            doc.addEventListener('pointerdown', () => isPointerSelecting = true)
            doc.addEventListener('pointerup', () => isPointerSelecting = false)
            let isKeyboardSelecting = false
            doc.addEventListener('keydown', () => isKeyboardSelecting = true)
            // A key let go in another window (Alt+Tab) sends no keyup here: what
            // the pointer then selects is not the keyboard's (readest#10068).
            doc.addEventListener('pointerdown', () => isKeyboardSelecting = false)
            doc.addEventListener('keyup', () => isKeyboardSelecting = false)
            doc.addEventListener('selectionchange', () => {
                if (this.scrolled) return
                const range = this.#lastVisibleRange
                if (!range) return
                const sel = doc.getSelection()
                if (!sel.rangeCount) return
                // FIXME: this won't work on Android WebView, disable for now
                if (!isPointerSelecting && isPointerSelecting && sel.type === 'Range')
                    checkPointerSelection(range, sel)
                else if (isKeyboardSelecting) {
                    const selRange = sel.getRangeAt(0).cloneRange()
                    const backward = selectionIsBackward(sel)
                    if (!backward) selRange.collapse()
                    this.#scrollToAnchor(selRange)
                }
            })
            // Focusing an element on another page (Tab, a screen reader)
            // scrolls the container to wherever the element sits, between
            // pages. Turn to its page instead. Focus that scrolled nothing,
            // such as the window becoming active again, stays put.
            doc.addEventListener('focusin', e => {
                if (this.scrolled || e.target === doc.body) return
                // Compare with where the paginator was before the focus: on a
                // slow frame the debounced scroll listener can measure the
                // browser's scroll first and make it look settled.
                const measuredAt = this.#visibleRangeAt
                if (measuredAt == null) return
                const gen = this.#scrollGen
                // WebKit scrolls for focus from a zero-delay timer, which can
                // run after the next frame: check that frame and the one after.
                const check = last => {
                    // A page turn since focus moved the container itself.
                    if (gen !== this.#scrollGen) return
                    if (Math.abs(this.#focusPosition - measuredAt) >= 1)
                        this.#scrollToAnchor(e.target)
                    else if (!last) requestAnimationFrame(() => check(true))
                }
                requestAnimationFrame(() => check(false))
            })
        })

        this.#mediaQueryListener = () => {
            const view = this.#primaryView
            if (!view) return
            this.#replaceBackground()
        }
        this.#mediaQuery.addEventListener('change', this.#mediaQueryListener)
    }
    get #primaryView() {
        return this.#views.get(this.#primaryIndex)
    }
    get #sortedViews() {
        return [...this.#views.entries()].sort(([a], [b]) => a - b)
    }
    get primaryIndex() {
        return this.#spineOf(this.#primaryIndex)
    }
    setAttribute(name, value) {
        // The scrolled-mode scroll handler is debounced, so #anchor and
        // #primaryIndex can lag behind the user's actual viewport by up to
        // ~250ms. Toggling out of scrolled mode within that window made
        // render() restore the stale anchor — reverting the position to a
        // previously visible section. Flush the pending scroll state here,
        // before the attribute change so the layout is still in scrolled
        // mode and `this.scrolled` (which reads the attribute) is still true.
        if (name === 'flow'
            && this.scrolled
            && String(value) !== 'scrolled'
            && this.#views.size > 0) {
            this.#flushScrolledState()
        }
        super.setAttribute(name, value)
    }
    #flushScrolledState() {
        this.#flushRelocate()
        if (this.#views.size > 1) this.#detectPrimaryView()
        const result = this.#getVisibleRange()
        if (result?.range && !result.range.collapsed) this.#anchor = result.range
    }
    attributeChangedCallback(name, _, value) {
        switch (name) {
            case 'flow':
                this.render()
                break
            case 'column-gap': {
                const px = parseFloat(value)
                this.#columnGap = Number.isFinite(px) ? px : null
                this.render()
                break
            }
            case 'gap':
            case 'margin-top':
            case 'margin-bottom':
            case 'margin-left':
            case 'margin-right':
            case 'max-block-size':
            case 'max-column-count':
                this.#top.style.setProperty('--_' + name, value)
                this.render()
                break
            case 'max-inline-size':
                // needs explicit `render()` as it doesn't necessarily resize
                this.#top.style.setProperty('--_' + name, value)
                this.render()
                break
            case 'no-continuous-scroll':
                if (this.noContinuousScroll) {
                    for (const [i] of this.#views) {
                        if (i !== this.#primaryIndex) this.#destroyView(i)
                    }
                }
                break
            case 'end-page':
                this.#syncEndPage()
                break
        }
    }
    // Where a section's measured extent is kept between opens (see View's `#measured`):
    // `{ get(index) => Promise<entry | null>, put(index, entry) }`, or null.
    setPageCache(cache) {
        this.#pageCache = cache
    }
    open(book) {
        this.bookDir = book.dir
        this.#bookSections = book.sections
        this.#units = []
        this.#firstUnit = []
        this.#chunkCache.clear()
        this.#splits.clear()
        const splits = this.#splits
        this.sections = book.sections.flatMap((section, spine) => {
            this.#firstUnit[spine] = this.#units.length
            const count = section.size > CHUNK_THRESHOLD && section.loadContent
                ? Math.ceil(section.size / CHUNK_SIZE) : 1
            if (count === 1) {
                this.#units.push({ spine, chunk: 0, count })
                return [section]
            }
            return Array.from({ length: count }, (_, chunk) => {
                this.#units.push({ spine, chunk, count })
                return {
                    ...section,
                    size: section.size / count,
                    loadContent: async () => (await this.#splitSection(spine))?.chunk(chunk),
                    // chunks share the section's resources; keep them loaded
                    unload: () => {},
                    // a chunk with nothing to show is skipped, once known
                    get linear() {
                        return splits.get(spine)?.isEmpty(chunk) ? 'no' : section.linear
                    },
                }
            })
        })
        // The book outlives this paginator (a reader may cache it for the next
        // open), so the listener is removed in `destroy()`; left on, it would keep
        // the destroyed paginator and its iframes alive
        this.#transformTarget?.removeEventListener('data', this.#transformCSS)
        this.#transformTarget = book.transformTarget
        this.#transformTarget?.addEventListener('data', this.#transformCSS)
    }
    // The open book got more sections after its last one: the views on show
    // stay, and the next section loads behind them, ready for a swipe or scroll
    extend(book) {
        this.open(book)
        this.#syncEndPage()
        // A load still running may be past looking for more sections
        this.#fillPromise = Promise.resolve(this.#filling ? this.#fillPromise : null)
            .then(() => this.#preloadNext())
    }
    #transformTarget
    #transformCSS = ({ detail }) => {
        if (detail.type !== 'text/css') return
        detail.data = Promise.resolve(detail.data).then(data => data
            // unprefix as most of the props are (only) supported unprefixed
            .replace(/([{\s;])-epub-/gi, '$1')
            // `page-break-*` unsupported in columns; replace with `column-break-*`
            .replace(/page-break-(after|before|inside)\s*:/gi, (_, x) =>
                `-webkit-column-break-${x}:`)
            .replace(/break-(after|before|inside)\s*:\s*(avoid-)?page/gi, (_, x, y) =>
                `break-${x}: ${y ?? ''}column`))
    }
    #splitSection(spine) {
        let split = this.#chunkCache.get(spine)
        if (!split) {
            const { count } = this.#units[this.#firstUnit[spine]]
            split = Promise.resolve(this.#bookSections[spine].loadContent())
                .then(html => html ? splitSection(html, count) : null)
                .catch(e => (console.warn(e), null))
                .then(result => (this.#splits.set(spine, result), result))
            this.#chunkCache.set(spine, split)
        }
        return split
    }
    #spineOf(index) {
        return this.#units[index]?.spine ?? index
    }
    // Map a public { index: spine, anchor } target to the unit holding it
    async #toUnitTarget(target) {
        const { index, anchor } = target
        const unit = this.#firstUnit[index]
        if (unit == null) return { ...target, index: -1 }
        const { count } = this.#units[unit]
        if (count === 1) return { ...target, index: unit }
        if (typeof anchor === 'number' || typeof anchor === 'function') {
            const split = await this.#splitSection(index)
            if (!split) return { ...target, index: unit }
            const { chunk, anchor: fraction } = split.locate(anchor)
            return { ...target, index: unit + chunk, anchor: fraction ?? anchor }
        }
        // A Range or node from a rendered chunk: go to that chunk
        const doc = (anchor?.startContainer ?? anchor)?.ownerDocument
        for (const [i, view] of this.#views)
            if (doc && view.document === doc) return { ...target, index: i }
        return { ...target, index: unit }
    }
    // Where a view starts in the strip, in pages, and the spread property of
    // the section it starts (a later chunk starts none)
    #viewSpread(index) {
        const unit = this.#units[index]
        return {
            startColumn: Math.round(this.#getViewOffset(index) / (this.size / this.columnCount)),
            pageSpread: unit?.chunk === 0 ? this.sections[index]?.pageSpread : undefined,
            continued: this.#continuesSection(index),
            endColumn: this.#endColumns.get(index),
            textSide: this.#textSides.get(index),
        }
    }
    // The views #preloadPrev loaded in front of the others, each with the
    // column of a spread it ends on: the one the text after it starts on.
    // Each keeps that when it gets another number of pages: moving the page
    // by a column instead could turn it onto the section before.
    #endColumns = new Map()
    // The page of a spread (0 the first) that the text of a view a jump laid
    // out alone starts on (#startSpreadAtTarget). It stays there as the
    // sections before the view load.
    #textSides = new Map()
    // Before a new style or size, which gives the views other numbers of
    // pages. The ones after the page in view go on from each other's end. So
    // does the one it is in, if loaded in front: it needn't end where the next
    // one started, and its spreads can start at the page the reader turned to.
    #pairFromPage() {
        const index = this.#primaryIndex
        const view = this.#primaryView
        for (const sides of [this.#endColumns, this.#textSides])
            for (const i of sides.keys()) if (i > index) sides.delete(i)
        if (view?.textSide == null || !this.#endColumns.delete(index)
            || !this.#pairsFreely(index)) return
        this.#textSides.set(index, view.textSide)
        if (this.#anchor === this.#turnedTo
            && this.#viewOfAnchor(this.#anchor)?.view === view) view.spreadStart = this.#anchor
    }
    // Once views got other numbers of pages, start a spread at `spreadStart`
    // and close the gaps between them. One loaded in front still ends on the
    // side of a spread that the text after it starts on (#endColumns), but
    // starts on another, after a blank page. The view before it ends there
    // then, and so on to the first, the only one to start with blank pages.
    #pairPages() {
        if (this.scrolled || this.columnCount < 2 || this.#relayingOut) return
        const pairs = this.#sortedViews.map(([, view], i, views) =>
            ({ view, before: views[i - 1] })).slice(1).reverse()
        const isApart = ({ view, before: [index] }) => view.textSide != null
            && this.#endColumns.has(index) && this.#endColumns.get(index) !== view.textSide
        const startsSpread = () => this.#anchor === this.#primaryView?.spreadStart
        if (!pairs.some(isApart)
            && !(startsSpread() && this.#sideOf(this.#primaryIndex, this.#anchor))) return
        // As a view before the page waits to lay out (#createView)
        if (this.#busy && !this.#layingOut) {
            this.#whenIdle().then(() => this.#pairPages())
            return
        }
        const place = this.#pagePlace()
        const pages = this.#primaryView?.textPages
        this.#pairFromPage()
        // What reflowed one view can have reflowed the others too
        this.#layOutViewsAfter(-1)
        this.#relayingOut = true
        try {
            if (startsSpread()) this.#startSpreadAt(this.#primaryIndex, this.#anchor)
            for (const pair of pairs) if (isApart(pair)) {
                const [index, view] = pair.before
                this.#endColumns.set(index, pair.view.textSide)
                view.expand()
            }
        } finally {
            this.#relayingOut = false
        }
        this.#layOutViewsAfter(-1)
        this.#padLastPage()
        if (startsSpread()) this.#scrollToAnchor(this.#anchor)
        // If the primary view itself reflowed, it went to its anchor (onExpand)
        else if (place && this.#primaryView.textPages === pages) this.#restorePage(place)
    }
    // A view that changed its number of pages moves every later view's start
    // and so the side of a spread each later page falls on: lay those out
    // again, in order (#viewSpread)
    #viewColumns = new Map()
    #relayingOut = false
    #layOutViewsAfter(index) {
        if (this.scrolled || this.columnCount < 2 || this.#relayingOut) return
        const columns = Math.round(this.#views.get(index)?.element
            .getBoundingClientRect()[this.sideProp] / (this.size / this.columnCount))
        if (this.#views.has(index) && this.#viewColumns.get(index) === columns) return
        if (this.#views.has(index)) this.#viewColumns.set(index, columns)
        this.#relayingOut = true
        try {
            for (const [i, view] of this.#sortedViews) if (i > index) {
                view.expand()
                this.#viewColumns.set(i, Math.round(view.element
                    .getBoundingClientRect()[this.sideProp] / (this.size / this.columnCount)))
            }
        } finally {
            this.#relayingOut = false
        }
    }
    // Whether a later chunk of the same section has something to show
    #continuesSection(index) {
        const { spine, chunk, count } = this.#units[index] ?? {}
        if (!(chunk < count - 1)) return false
        const split = this.#splits.get(spine)
        for (let c = chunk + 1; c < count; c++) if (!split?.isEmpty(c)) return true
        return false
    }
    // `keepPage`: the view goes in before the page in view, which stays put
    // as the view lays out (#preloadPrev)
    #createView(index, keepPage = false) {
        // Destroy existing view for this index if any
        const existing = this.#views.get(index)
        if (existing) {
            existing.destroy()
            this.#container.removeChild(existing.element)
            this.#views.delete(index)
        }
        // Any other view in front of those #preloadPrev loaded would leave
        // their blank pages between them
        if (!keepPage) for (const i of this.#endColumns.keys())
            if (index < i) this.#endColumns.delete(i)
        if (!keepPage) for (const i of this.#textSides.keys())
            if (index <= i) this.#textSides.delete(i)
        let offsetBeforeExpand = null
        let textBeforeExpand = null
        let place = null
        const cache = this.#pageCache
        const view = new View({
            container: this,
            spread: () => this.#viewSpread(index),
            beforeExpand: () => {
                offsetBeforeExpand = index < this.#primaryIndex && this.#foldsStripChange()
                    ? this.containerPosition : null
                // The text in view, unless the reader has scrolled on since. Told
                // before the view's new size: a shorter strip can clamp the offset.
                const seen = this.#textInView
                textBeforeExpand = this.scrolled && seen?.view === view
                    && Math.abs(this.#renderedStart - this.#getViewOffset(index) - seen.from) < 1
                    ? seen : null
                const before = !this.scrolled && !this.#relayingOut
                    && index < this.#primaryIndex
                // In more columns #layOutViewsAfter keeps the page
                place = before && (keepPage || this.columnCount < 2) ? this.#pagePlace() : null
                // A turn or a finger moving the page can't have it shift under
                // them: lay the view out once they are done. render() doesn't
                // wait: at the old size the view holds a broken number of pages,
                // and an iPad tells the end of a touch that dragged a selection
                // handle only once the next one starts.
                if (before && this.#busy && !this.#layingOut) {
                    view.relayout ??= this.#whenIdle().then(() => {
                        view.relayout = null
                        if (this.#views.get(index) !== view) return
                        // Turned back onto its last page meanwhile: that is
                        // another page once the view has its new length
                        const end = this.#getViewOffset(index)
                            + view.element.getBoundingClientRect()[this.sideProp]
                        const atEnd = index === this.#primaryIndex && this.#renderedEnd > end - 1
                        if (atEnd) this.#anchor = 1
                        view.expand()
                        // onExpand leaves the page alone while sections load
                        if (atEnd && this.#filling) this.#scrollToAnchor(1)
                    })
                    return false
                }
            },
            pageCache: cache && {
                get: () => cache.get(index),
                put: entry => cache.put(index, entry),
            },
            onExpand: () => {
                this.#layOutViewsAfter(index)
                this.#padLastPage()
                if (place) this.#restorePage(place)
                if (!this.#layingOut) this.#pairPages()
                // The primary view, or one before it, reflowed: what the
                // last relocate measured may no longer be on the page.
                if (index <= this.#primaryIndex) this.#relocatedAt = this.#anchorRelocatedAt = null
                this.#keepReadingPositionOnStripChange(index, offsetBeforeExpand)
                // An expand for another reason, a late image, can come before
                // the iframe takes its new width: wait for the one at that width.
                if (index === this.#primaryIndex && this.#anchorOnFrameResize
                    && !this.#frameWidthStale(view)) {
                    const { anchor } = this.#anchorOnFrameResize
                    this.#anchorOnFrameResize = null
                    // A jump or a scroll since that render set its own anchor.
                    if (anchor === this.#anchor) this.#scrollToAnchor(anchor)
                }
                const held = this.#heldThroughResize
                if (held && index <= this.#primaryIndex && held.anchor === this.#anchor) {
                    const moved = this.#textAt(held.text) - held.at
                    if (Math.abs(moved) > 0.5)
                        this.#scrollTo(Math.abs(this.containerPosition) + moved, 'anchor')
                }
                // Scrolled, nothing else holds the text when a font that comes
                // in late reflows it.
                if (textBeforeExpand && view.fontsCame) {
                    const moved = this.#textAt(textBeforeExpand.text) - textBeforeExpand.at
                    if (Math.abs(moved) > 0.5)
                        this.#scrollTo(this.#renderedStart + moved, 'anchor')
                }
                // Only the primary view's resize should adjust scroll;
                // non-primary views (preloaded/adjacent) must not scroll
                if (this.#filling || this.#stabilizing || this.scrolled) return
                if (this.#primaryIndex === index) {
                    this.#flushRelocate()
                    this.#scrollToAnchor(this.#anchor)
                }
            },
            // Paginated, a font that comes in late can move the place a jump
            // went to onto another page and keep the section's length, which
            // expands nothing. A page the reader has turned to since stays.
            onFonts: () => this.#whenIdle().then(() => {
                if (this.scrolled || this.#primaryIndex !== index
                    || this.#views.get(index) !== view || this.#anchoredAt == null
                    || Math.abs(this.containerPosition - this.#anchoredAt) >= 1) return
                // The spread the jump started there may start a page before it now
                if (this.columnCount > 1 && this.#anchor === view.spreadTarget)
                    this.#startSpreadAt(index, this.#anchor)
                // A jump under way goes to its place once it is laid out (#anchoredHere)
                this.#relocatedAt = this.#anchorRelocatedAt = null
                if (!this.#stabilizing) this.#scrollToAnchor(this.#anchor)
            }),
        })
        this.#views.set(index, view)
        const sorted = this.#sortedViews
        const myPos = sorted.findIndex(([i]) => i === index)
        const nextEntry = sorted[myPos + 1]
        this.#container.insertBefore(view.element, nextEntry?.[1].element ?? this.#endPage)
        this.#syncA11y()
        return view
    }
    // A view before the primary that grows or is dropped moves the text in view
    // along the strip. Scroll anchoring follows that in a horizontal strip
    // (scrollTop), not in a vertical one (scrollLeft), so fold the change in
    // there. WebKit doesn't anchor a horizontal strip either: iOS 16 has no
    // scroll anchoring at all (readest#7896), and iOS 27 says `auto` but only
    // anchors a whole document, not an element that scrolls.
    #foldsStripChange() {
        return this.scrolled && this.#views.has(this.#primaryIndex)
            && (this.#vertical || getComputedStyle(this.#container).overflowAnchor !== 'auto')
    }
    #keepReadingPositionOnStripChange(index, offsetBefore) {
        if (!this.#foldsStripChange()) return
        const view = this.#views.get(index)
        if (!view) return
        const size = view.element.getBoundingClientRect()[this.sideProp]
        const previous = this.#viewSizes.get(index)
        this.#viewSizes.set(index, size)
        // Shift from the offset before the view's new size: at the strip end
        // the browser clamps the offset to a shorter strip, which already moved it.
        if (index < this.#primaryIndex && previous != null && Math.abs(size - previous) > 0.5)
            this.containerPosition = (offsetBefore ?? this.containerPosition)
                + (this.#vertical ? -1 : 1) * (size - previous)
    }
    // Where the page in view is, paginated, to keep it there while a view
    // before it changes size: the far edge of the primary view, which the
    // views after it don't move
    #pagePlace() {
        const primary = this.#primaryView
        if (!primary) return null
        const edge = () => {
            const rect = primary.element.getBoundingClientRect()
            return this.#vertical ? rect.bottom : this.#rtl ? rect.left : rect.right
        }
        return { edge, at: edge(), position: this.containerPosition, bounds: this.#scrollBounds?.[0] }
    }
    // Back on that page, by whole pages: a view before it holds whole ones
    #restorePage({ edge, at, position, bounds }) {
        const moved = this.containerPosition + edge() - at - position
        this.containerPosition = position + Math.round(moved / this.size) * this.size
        const shift = this.containerPosition - position
        this.#pageShift += shift
        if (this.#scrollBounds && bounds != null)
            this.#scrollBounds[0] = bounds + shift
        // What a finger on the page measured as it went down
        this.#bgAnimContext = null
    }
    // A turn animates, a finger is down, a drag it let go of has yet to settle
    // or a page preview shows: the page must not move under them. A key turn
    // moves it under a resting finger anyway, so that finger doesn't hold back
    // the layout the turn waits for.
    get #busy() {
        return this.#isAnimating || this.#touchState?.active && !this.#turnNeedsLayout
            || this.#touchScrolled || !!this.#touchState?.releasing || !!this.#pagePreview
    }
    async #whenIdle() {
        while (this.#busy) await yieldToFrame()
    }
    // A view before the page is blank until its section renders, and holds
    // only its first page until a layout put off for a turn or a finger gives
    // it all of them: what a turn onto it waits for, or null. Laid out again,
    // it has them already.
    #untilLaidOut(view) {
        const putOff = () => view.contentPages ? null : view.relayout
        return view.rendered || view.loadEnded ? putOff() : view.loading.then(putOff)
    }
    // What a turn back onto a spread waits for, or null: the view it starts
    // in, or where that one starts with a blank page, the view before, whose
    // last page goes there
    #untilSpreadLaidOut(spread) {
        const start = spread * this.size
        const views = this.#sortedViews
        const at = views.findIndex(([index]) => index === this.#viewAt(start))
        if (at < 0) return null
        const [index, view] = views[at]
        const before = view.leadPages && this.#getViewOffset(index) >= start - 1
            ? views[at - 1]?.[1] : null
        return this.#untilLaidOut(view) ?? (before && this.#untilLaidOut(before))
    }
    // Hide off-screen pre-loaded views from the accessibility tree so
    // screen-reader swipe-next does not wander into them (which would land
    // several pages into the next section instead of its first paragraph).
    //
    // Only `aria-hidden` is used — `inert` would also block pointer events
    // and text selection, which breaks visible non-primary views such as
    // the right column of a dual-page spread when each column belongs to
    // a different section (readest/readest#4243, readest/readest#4259).
    //
    // Visible non-primary views stay exposed to assistive tech because a
    // sighted user can read them on the same spread.
    #syncA11y() {
        const containerRect = this.#container.getBoundingClientRect()
        for (const [index, view] of this.#views) {
            const isPrimary = index === this.#primaryIndex
            const isVisible = isPrimary
                || isViewVisibleInContainer(
                    view.element.getBoundingClientRect(), containerRect)
            if (isVisible) view.element.removeAttribute('aria-hidden')
            else view.element.setAttribute('aria-hidden', 'true')
        }
    }
    #destroyView(index) {
        const view = this.#views.get(index)
        if (!view) return
        // Dropping a view before the primary moves the text in view by its
        // size. Where scroll anchoring doesn't follow that, shift by that size
        // rather than re-anchor: #anchor lags a scroll in progress.
        const shift = index < this.#primaryIndex && this.#foldsStripChange()
            ? view.element.getBoundingClientRect()[this.sideProp] : 0
        // Shift from the offset before the removal: at the strip end the
        // browser clamps the offset to the shorter strip, which already moved it.
        const position = shift ? this.containerPosition : 0
        view.destroy()
        this.#container.removeChild(view.element)
        this.#views.delete(index)
        this.#viewSizes.delete(index)
        this.#viewColumns.delete(index)
        this.#endColumns.delete(index)
        this.#textSides.delete(index)
        this.#layOutViewsAfter(index)
        if (shift) this.containerPosition = position + (this.#vertical ? 1 : -1) * shift
        this.#padLastPage()
        this.sections[index]?.unload?.()
    }
    #destroyAllViews() {
        for (const [index] of this.#views) this.#destroyView(index)
    }
    #clearViewsExcept(keepIndices) {
        for (const [index] of this.#views) {
            if (!keepIndices.has(index)) this.#destroyView(index)
        }
    }
    // Check if a section has the same writing direction as current primary.
    // Returns true if same or unknown (not yet cached).
    #isSameDirection(index) {
        if (!this.#directionCache.has(index)) return true
        return this.#directionCache.get(index) === this.#verticalText
    }
    // Read the theme/texture style off the primary section's <html> and return a
    // resolver that maps a view's raw background onto the active theme. This is a
    // forced style read (getComputedStyle), so callers in the animation hot path
    // do it once via #computePaginatedBgContext rather than every frame.
    #readBackgroundStyle(doc) {
        const htmlStyle = doc.defaultView.getComputedStyle(doc.documentElement)
        const themeBgColor = htmlStyle.getPropertyValue('--theme-bg-color')
        const overrideColor = htmlStyle.getPropertyValue('--override-color') === 'true'
        const bgTextureId = htmlStyle.getPropertyValue('--bg-texture-id')
        const isDarkMode = htmlStyle.getPropertyValue('color-scheme') === 'dark'
        const fallbackBg = themeBgColor || ''
        const hasTexture = !!bgTextureId && bgTextureId !== 'none'

        const resolveBackground = (background) => {
            if (!background) return fallbackBg
            if (themeBgColor) {
                const parsed = background.split(/\s(?=(?:url|rgb|hsl|#[0-9a-fA-F]{3,6}))/)
                if ((isDarkMode || overrideColor) && (bgTextureId === 'none' || !bgTextureId)) {
                    parsed[0] = themeBgColor
                }
                return parsed.join(' ')
            }
            return background
        }
        return { fallbackBg, hasTexture, resolveBackground }
    }
    // Snapshot every input #paintPaginatedBackground needs that stays constant for
    // the duration of a scroll animation: the theme/texture style, the
    // background+container geometry, and each rendered view's size and resolved
    // background. Returns null when there is nothing to paint (no primary doc,
    // backgrounds disabled, or scrolled mode). Built once per animation so the
    // per-frame repaint never re-runs getComputedStyle or one
    // getBoundingClientRect per view — those forced reads, multiplied by the views
    // preloaded at a chapter boundary, are what dropped frames mid-swipe
    // (readest#4785).
    #computePaginatedBgContext() {
        const doc = this.#primaryView?.document
        if (!doc?.documentElement) return null
        if (this.noBackground) return null
        if (this.scrolled) return null
        const { fallbackBg, hasTexture, resolveBackground } = this.#readBackgroundStyle(doc)
        const bgRect = this.#background.getBoundingClientRect()
        const containerRect = this.#container.getBoundingClientRect()
        const startEdge = this.#vertical ? 'top' : 'left'
        const bgSize = bgRect[this.sideProp]
        const inset = containerRect[startEdge] - bgRect[startEdge]
        const containerSize = containerRect[this.sideProp]
        const views = this.#sortedViews.map(([, view]) => ({
            size: view.element.getBoundingClientRect()[this.sideProp],
            bg: textureAwareBackground(resolveBackground(view.docBackground), hasTexture),
        }))
        return { fallbackBg, hasTexture, bgSize, inset, containerSize, views }
    }
    // Paint one full-bleed background segment per rendered view from a previously
    // computed context, positioned so each tracks its content on screen at the
    // given scroll position. Rebuilding on every scroll keeps the backgrounds
    // glued to the content during a swipe drag — so when two sections with
    // different backgrounds are both visible, each half shows its own colour
    // instead of one flat colour flashing across the viewport. Only writes layout
    // (no reads), so it is safe to run every animation frame.
    #paintPaginatedBackground(ctx, atPosition) {
        const scrollPos = Math.abs(atPosition ?? this.#renderedStart)
        const segments = computeBackgroundSegments(
            ctx.views, scrollPos, ctx.bgSize, ctx.inset, ctx.containerSize)
        // A page turn paints the backgrounds several times (as it scrolls, from
        // the scroll event, as it relocates); rebuilding the same segments is
        // a change to the page all the same.
        const painted = JSON.stringify([ctx.hasTexture, ctx.fallbackBg, this.#vertical, segments])
        if (painted === this.#paintedBackground) return
        this.#paintedBackground = painted
        // Reset any inline backgrounds left over from a previous mode so the
        // host's texture isn't occluded after toggling.
        this.#background.style.background = ''
        for (const [, view] of this.#sortedViews) {
            view.element.style.background = ''
        }

        this.#background.innerHTML = ''
        this.#background.style.display = ''
        // Under a texture, leave the container transparent so the host texture
        // shows through the gaps a transparent page no longer fills (readest#4399).
        this.#background.style.background = ctx.hasTexture ? '' : ctx.fallbackBg

        const posProp = this.#vertical ? 'top' : 'left'
        const sizeProp = this.#vertical ? 'height' : 'width'
        const crossPosProp = this.#vertical ? 'left' : 'top'
        const crossSizeProp = this.#vertical ? 'width' : 'height'
        for (const { start, size, bg } of segments) {
            const seg = document.createElement('div')
            seg.style.position = 'absolute'
            seg.style[posProp] = `${start}px`
            seg.style[sizeProp] = `${size}px`
            seg.style[crossPosProp] = '0'
            seg.style[crossSizeProp] = '100%'
            seg.style.background = bg
            seg.style.backgroundAttachment = 'initial'
            this.#background.appendChild(seg)
        }
    }
    // Update the #background grid so each column shows the correct section's
    // background. Pass atPosition to pre-compute for a destination scroll
    // position (e.g. before an animation starts). During a scroll animation the
    // invariant context is snapshotted in #bgAnimContext and reused here so the
    // per-frame repaint stays read-free.
    #replaceBackground(atPosition) {
        const doc = this.#primaryView?.document
        if (!doc?.documentElement) return
        if (this.noBackground) return

        if (this.scrolled) {
            // In scrolled mode, set background directly on each view element
            // so it scrolls with the content. The static #background provides
            // the fallback color for margins and gaps between views.
            const { fallbackBg, hasTexture, resolveBackground } = this.#readBackgroundStyle(doc)
            this.#paintedBackground = null
            this.#background.style.background = ''
            this.#background.innerHTML = ''
            this.#background.style.display = ''
            this.#background.style.background = hasTexture ? '' : fallbackBg
            for (const [, view] of this.#sortedViews) {
                const resolved = resolveBackground(view.docBackground)
                view.element.style.background = textureAwareBackground(resolved, hasTexture)
            }
            return
        }

        const ctx = this.#bgAnimContext ?? this.#computePaginatedBgContext()
        if (!ctx) return
        this.#paintPaginatedBackground(ctx, atPosition)
    }
    #beforeRender({ vertical: verticalText, rtl: documentRTL }) {
        const flow = this.getAttribute('flow')
        const hostRect = this.getBoundingClientRect()
        // A vertical book in a landscape spread pages across, like a printed
        // one, where the engine can lay its pages out that way
        // One scroll container holds the views of several sections at once, so
        // the progression cannot be per-document: a section that flipped it
        // would reverse the sections mounted beside it. The publication-wide
        // declaration settles it for the whole book; only a book that declares
        // nothing still follows its documents.
        const rtl = getPageProgressionRTL(this.bookDir, documentRTL)
        // The pages of a spread run the way the lines stack, so a book that
        // pages against its writing mode keeps its pages stacked down
        const across = verticalText && flow !== 'scrolled' && hostRect.width > hostRect.height
            && parseInt(getComputedStyle(this.#top).getPropertyValue('--_max-column-count')) > 1
            && rtl === documentRTL
            ? getVerticalSpreadSupport() : null
        const vertical = verticalText && !across
        // If writing-mode is about to change, destroy all non-primary
        // views BEFORE updating global state. This prevents stale views
        // with the wrong direction from remaining in the container while
        // flex-direction / scrollProp / sideProp flip.
        if (this.#rendered && verticalText !== this.#verticalText) {
            for (const [i] of this.#views) {
                if (i !== this.#primaryIndex) this.#destroyView(i)
            }
        }
        this.#verticalText = verticalText
        this.#textRTL = documentRTL
        this.#vertical = vertical
        this.#rtl = rtl
        this.#top.classList.toggle('vertical', vertical)
        this.#container.classList.toggle('vertical', vertical)

        const style = getComputedStyle(this.#top)
        const maxInlineSize = parseFloat(style.getPropertyValue('--_max-inline-size'))
        const maxColumnCount = parseInt(style.getPropertyValue('--_max-column-count-spread'))
        const marginTop = parseFloat(style.getPropertyValue('--_margin-top'))
        const marginRight = parseFloat(style.getPropertyValue('--_margin-right'))
        const marginBottom = parseFloat(style.getPropertyValue('--_margin-bottom'))
        const marginLeft = parseFloat(style.getPropertyValue('--_margin-left'))
        this.#marginTop = marginTop
        this.#marginBottom = marginBottom
        this.#marginRight = marginRight

        // Compute the column count from the host (Paginator) size rather than
        // the #container size. The container width depends on --_column-count
        // via the grid template (the outer 1fr tracks have a non-zero min for
        // multi-column spreads), so deriving the column count from container
        // size at threshold widths creates a feedback loop where the layout
        // oscillates between 1 and 2 columns on resize.
        const hostSize = vertical ? hostRect.height : hostRect.width
        // `min-column-ratio` is the part of the max inline size that each column
        // needs at least. Without it, two columns can get only half of it each.
        const minColumnSize = maxInlineSize * parseFloat(this.getAttribute('min-column-ratio') ?? 0)
        const oneColumn = hostSize > maxInlineSize && hostSize < minColumnSize * 2
        const divisor = flow === 'scrolled'
            ? 1
            : across ? 2 : Math.min(
                maxColumnCount + (vertical ? 1 : 0),
                oneColumn ? 1 : Math.ceil(Math.floor(hostSize) / Math.floor(maxInlineSize)),
            )
        // Set --_column-count BEFORE measuring the container so the read
        // below reflects the grid template that will actually be used.
        this.#top.style.setProperty('--_column-count', divisor)
        // Same for the `column-gap` override's tracks (see getColumnGapHostTracks).
        const columnGap = flow !== 'scrolled' && !verticalText && divisor > 1 ? this.#columnGap : null
        for (const name of ['--_max-width', '--_max-height']) this.#top.style.removeProperty(name)
        // or the one column would take the width of all there may be
        if (oneColumn && !vertical && flow !== 'scrolled')
            this.#top.style.setProperty('--_max-width', 'var(--_max-inline-size)')
        if (across) {
            // a vertical page's width is its block size, its height the lines
            this.#top.style.setProperty('--_max-width', 'calc(var(--_max-block-size) * 2)')
            this.#top.style.setProperty('--_max-height', 'var(--_max-inline-size)')
            // the pages' own side margins are the outer edges of the spread
            this.#top.style.setProperty('--_outer-min-left', '0px')
            this.#top.style.setProperty('--_outer-min-right', '0px')
            this.#top.style.setProperty('--_gap-cap-extra', '0px')
        } else if (columnGap != null) {
            const hostGap = parseFloat(style.getPropertyValue('--_gap')) / 100 * hostSize
            const tracks = getColumnGapHostTracks({ columnGap, marginLeft, marginRight, hostGap })
            this.#top.style.setProperty('--_outer-min-left', `${tracks.outerMinLeft}px`)
            this.#top.style.setProperty('--_outer-min-right', `${tracks.outerMinRight}px`)
            this.#top.style.setProperty('--_gap-cap-extra', `${tracks.capExtra}px`)
        } else {
            this.#top.style.removeProperty('--_outer-min-left')
            this.#top.style.removeProperty('--_outer-min-right')
            this.#top.style.setProperty('--_gap-cap-extra', '0px')
        }

        const { width, height } = this.#container.getBoundingClientRect()
        const size = vertical ? height : width

        const g = parseFloat(style.getPropertyValue('--_gap')) / 100
        // The gap will be a percentage of the #container, not the whole view.
        // This means the outer padding will be bigger than the column gap. Let
        // `a` be the gap percentage. The actual percentage for the column gap
        // will be (1 - a) * a. Let us call this `b`.
        //
        // To make them the same, we start by shrinking the outer padding
        // setting to `b`, but keep the column gap setting the same at `a`. Then
        // the actual size for the column gap will be (1 - b) * a. Repeating the
        // process again and again, we get the sequence
        //     x₁ = (1 - b) * a
        //     x₂ = (1 - x₁) * a
        //     ...
        // which converges to x = (1 - x) * a. Solving for x, x = a / (1 + a).
        // So to make the spacing even, we must shrink the outer padding with
        //     f(x) = x / (1 + x).
        // But we want to keep the outer padding, and make the inner gap bigger.
        // So we apply the inverse, f⁻¹ = -x / (x - 1) to the column gap.
        const gap = -g / (g - 1) * size

        if (flow === 'scrolled') {
            // FIXME: vertical-rl only, not -lr
            this.setAttribute('dir', vertical ? 'rtl' : 'ltr')
            this.#top.style.padding = '0'
            const columnWidth = maxInlineSize

            this.heads = null
            this.feet = null
            this.#header.replaceChildren()
            this.#footer.replaceChildren()

            this.columnCount = 1
            this.#replaceBackground()

            const layout = { width, height, flow, marginTop, marginRight, marginBottom, marginLeft, gap, columnWidth, columnCount: 1, rtl: this.#rtl }
            this.#lastLayout = layout
            return layout
        }

        const columnWidth = vertical
            ? (size / divisor - marginTop * 1.5 - marginBottom * 1.5)
            : (size / divisor - gap - marginRight / 2 - marginLeft / 2)
        // `dir` mirrors the horizontal scroll coordinates (negative scrollLeft
        // for RTL). Vertical books page along scrollTop, which never flips, so
        // an RTL writing mode must not reverse the host grid there.
        this.setAttribute('dir', this.#rtl && !vertical ? 'rtl' : 'ltr')

        // set background to `doc` background
        // this is needed because the iframe does not fill the whole element
        this.columnCount = divisor
        this.#replaceBackground()

        const marginalDivisor = vertical
            ? Math.min(2, Math.ceil(Math.floor(width) / Math.floor(maxInlineSize)))
            : divisor
        const marginalStyle = {
            gridTemplateColumns: `repeat(${marginalDivisor}, 1fr)`,
            gap: `${columnGap ?? gap}px`,
            direction: this.bookDir === 'rtl' ? 'rtl' : 'ltr',
        }
        Object.assign(this.#header.style, marginalStyle)
        Object.assign(this.#footer.style, marginalStyle)
        const heads = makeMarginals(marginalDivisor, 'head')
        const feet = makeMarginals(marginalDivisor, 'foot')
        this.heads = heads.map(el => el.children[0])
        this.feet = feet.map(el => el.children[0])
        this.#header.replaceChildren(...heads)
        this.#footer.replaceChildren(...feet)

        const layout = { width, height, marginTop, marginRight, marginBottom, marginLeft, gap, columnWidth, columnCount: divisor, columnGap, rtl: this.#rtl, across }
        this.#lastLayout = layout
        return layout
    }
    render() {
        // Restore the real viewport before reflow anchors it at a new size.
        this.#cancelPagePreview?.()
        if (this.#views.size === 0) return
        this.#flushRelocate()
        if (!this.#primaryView) return
        // a resize can land while a navigation is still stabilizing
        const stabilizing = this.#stabilizing
        this.#stabilizing = true
        const lastLayout = JSON.stringify(this.#lastLayout)
        const layout = this.#beforeRender({
            vertical: this.#verticalText,
            rtl: this.#textRTL,
        })
        const changed = JSON.stringify(layout) !== lastLayout
        if (changed) this.#landTurn()
        this.#pairFromPage()
        const primaryView = this.#primaryView
        // Only a turn that goes on, in the same layout, holds the views before it
        this.#layingOut = changed || !this.#isAnimating
        for (const [, view] of this.#views) {
            if (view.document) view.render(layout)
        }
        // Each was laid out after views that still had the old size
        this.#layOutViewsAfter(-1)
        this.#pairPages()
        this.#layingOut = false
        // Scroll synchronously to prevent visible layout shift during resize.
        // RAF deferral is only needed for initial display and mode switches
        // (handled by #display), not for resize re-renders.
        this.#scrollToAnchor(this.#anchor)
        // WebKit on iOS 16 gives the iframes a narrower reader's width only
        // after this render, so the text rewraps after the anchor above was
        // applied. Anchor again when the primary view expands at the new
        // width (readest#7896).
        const frame = primaryView.document?.defaultView
        const kept = this.scrolled && !this.#vertical && this.#frameWidthStale(primaryView)
            ? { anchor: this.#anchor } : null
        this.#anchorOnFrameResize = kept
        // A body capped at the column width may not rewrap at the new width,
        // and then the primary doesn't expand for it. Forget the anchor two
        // frames after the iframe takes the width, once that expand is over.
        // An expand that changes the iframe's height fires a resize too.
        const forgetOnWidth = () => {
            if (this.#anchorOnFrameResize !== kept) return
            if (this.#frameWidthStale(primaryView))
                return frame.addEventListener('resize', forgetOnWidth, { once: true })
            requestAnimationFrame(() => requestAnimationFrame(() => {
                if (this.#anchorOnFrameResize === kept) this.#anchorOnFrameResize = null
            }))
        }
        if (kept) frame.addEventListener('resize', forgetOnWidth, { once: true })
        // The app can change the book's rules for the same resize, such as
        // `(orientation: ...)` and vw/vh, and the text then reflows once more
        // under the offset set above. Scroll anchoring doesn't make up for
        // that, so hold the text in view for the two frames it takes: not the
        // anchor itself, as a fraction is elsewhere in a section that grew.
        // Paginated, every expand of the primary anchors again.
        const text = this.scrolled ? this.#anchorInView() : null
        const held = text ? { anchor: this.#anchor, text, at: this.#textAt(text) } : null
        this.#heldThroughResize = held
        if (held) requestAnimationFrame(() => requestAnimationFrame(() => {
            if (this.#heldThroughResize === held) this.#heldThroughResize = null
        }))
        this.#stabilizing = stabilizing
        this.dispatchEvent(new Event('stabilized'))
    }
    // How far down the page in view a range or element starts, scrolled.
    // NaN if it isn't laid out.
    #textAt(text) {
        const owner = this.#viewOfAnchor(text)
        const rect = pageRect(uncollapse(text)?.getClientRects() ?? [])
        if (!owner || !rect) return NaN
        return this.#getViewOffset(owner.index) + this.#getRectMapper(owner.view)(rect).left
            - Math.abs(this.containerPosition)
    }
    // Whether a view's iframe still has the reader's width from before a resize
    #frameWidthStale(view) {
        const frame = view.document?.defaultView
        return !!frame?.frameElement
            && Math.abs(frame.frameElement.getBoundingClientRect().width - frame.innerWidth) > 1
    }
    get scrolled() {
        return this.getAttribute('flow') === 'scrolled'
    }
    get noPreload() {
        return this.hasAttribute('no-preload')
    }
    get noBackground() {
        return this.hasAttribute('no-background')
    }
    get noContinuousScroll() {
        return this.scrolled && this.hasAttribute('no-continuous-scroll')
    }
    // The layered turn styles (slide/curl, readest#555) rasterize the outgoing
    // page with the View Transitions API; when the engine lacks it the caller
    // falls through to the push/two-phase animations, so old WebViews keep
    // working page turns.
    get #layeredTurn() {
        const style = this.getAttribute('turn-style')
        return (style === 'slide' || style === 'curl')
            && typeof document.startViewTransition === 'function'
            ? style : null
    }
    get scrollProp() {
        const { scrolled } = this
        return this.#vertical ? (scrolled ? 'scrollLeft' : 'scrollTop')
            : scrolled ? 'scrollTop' : 'scrollLeft'
    }
    get sideProp() {
        const { scrolled } = this
        return this.#vertical ? (scrolled ? 'width' : 'height')
            : scrolled ? 'height' : 'width'
    }
    get size() {
        return this.#container.getBoundingClientRect()[this.sideProp]
    }
    get viewSize() {
        const primaryView = this.#primaryView
        if (!primaryView) return 0
        return primaryView.element.getBoundingClientRect()[this.sideProp]
    }
    get start() {
        return this.#renderedStart - this.#getViewOffset(this.#primaryIndex)
    }
    get end() {
        return this.#renderedEnd - this.#getViewOffset(this.#primaryIndex)
    }
    get page() {
        const page = Math.floor(((this.start + this.end) / 2) / this.size)
        return this.#onEndPage ? page - 1 : page
    }
    get pages() {
        const primaryView = this.#primaryView
        if (!primaryView) return 0
        const viewSize = primaryView.element.getBoundingClientRect()[this.sideProp]
        return Math.round(viewSize / this.size)
    }
    get containerPosition() {
        return this.#container[this.scrollProp]
    }
    get isOverflowX() {
        return false
    }
    get isOverflowY() {
        return false
    }
    get #renderedViewSize() {
        if (this.#views.size === 0) return 0
        let total = 0
        for (const [, view] of this.#views)
            total += view.element.getBoundingClientRect()[this.sideProp]
        return total
    }
    get #renderedStart() {
        return Math.abs(this.#container[this.scrollProp])
    }
    get #renderedEnd() {
        return this.#renderedStart + this.size
    }
    get #renderedPage() {
        return Math.floor(((this.#renderedStart + this.#renderedEnd) / 2) / this.size)
    }
    get #viewPages() {
        // A partial last page is a page. The tolerance absorbs layout-unit
        // rounding, which can leave a half page a hair under half (readest#7303).
        return Math.ceil(this.#renderedViewSize / this.size - 0.01)
    }
    get #renderedPages() {
        return this.#viewPages + (this.#endPage.hidden ? 0 : 1)
    }
    // Scrolled, the length of the strip: the views and what follows them
    get #stripSize() {
        return this.#renderedViewSize + this.#endPage.getBoundingClientRect()[this.sideProp]
    }
    // Scrolled, the end page is not a page of its own
    get #onEndPage() {
        return !this.scrolled && !this.#endPage.hidden && this.#renderedPage >= this.#viewPages
    }
    #syncEndPage() {
        const last = this.#sortedViews.at(-1)?.[0]
        this.#endPage.hidden = !this.hasAttribute('end-page')
            || last == null || this.#adjacentIndex(1, last) != null
    }
    // Sections are sized by columns so the next one can start beside the
    // previous one's end, which leaves the book's last section ending partway
    // into a page. Pad the views to whole pages, or the browser clamps the
    // turn to the last page short of it (readest#7303).
    #padLastPage() {
        const padding = this.scrolled || !this.size ? 0
            : this.#viewPages * this.size - this.#renderedViewSize
        this.#container.style.setProperty('--_last-page-padding', `${Math.max(0, padding)}px`)
        this.#syncEndPage()
    }
    set containerPosition(newVal) {
        // Still where script last put it: script scrolls the page, no finger or
        // glide does. Auto Scroll does so without the pause that tells it rests.
        if (this.#fingerScrolls && !this.#touchState?.active
            && this.containerPosition === this.#scriptPosition) this.#fingerScrolls = false
        this.#container[this.scrollProp] = newVal
        this.#scriptPosition = this.containerPosition
        this.#syncOuter()
    }
    // A layer for what belongs beside the pages, as ink drawn in the outer
    // margins of a screen wider than them. It moves with the pages: a drag, a
    // turn's animation and the scroll offset move it as they move the views.
    // It shows only beside the pages, where the views, which clip what they
    // hold, can't paint, so what a host paints in it on the pages too shows
    // once a drag or a turn carries it past their edge.
    get outerLayer() {
        return this.#outerContent
    }
    // Where the views are clipped, on whole device pixels as the clip is.
    #clipOuter() {
        const snap = x => Math.round(x * devicePixelRatio) / devicePixelRatio
        const { left } = this.#outer.getBoundingClientRect()
        const pages = this.#container.getBoundingClientRect()
        const [l, r] = [snap(pages.left) - left, snap(pages.right) - left]
        this.#outer.style.clipPath = 'polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, '
            + `${l}px 0, ${l}px 100%, ${r}px 100%, ${r}px 0, ${l}px 0)`
    }
    #syncOuter() {
        const offset = this.#container[this.scrollProp] + this.#subpixelOffset
        const axis = this.scrollProp === 'scrollLeft' ? 'X' : 'Y'
        this.#outerContent.style.transform = `translate${axis}(${-offset}px)`
    }
    // Scroll offsets quantize to whole CSS pixels in both Blink and WebKit
    // (`scrollTop = 100.5` reads back 100 or 101), so a slow continuous scroll
    // such as Auto Scroll advances in visible one-pixel steps: at 5px/s that is
    // one jump every 200ms. The whole pixels stay in the scroll position, which
    // everything else reads; this carries only the sub-pixel remainder, as a
    // composited transform on the scrollport itself.
    //
    // The transform goes on #container rather than its children on purpose: a
    // transform on the children shifts their border boxes and shrinks the
    // container's scrollable overflow, which desynchronizes the scroll math
    // (readest#5663). Transforming the scrollport moves it as a whole and
    // leaves its scrollable overflow untouched.
    get subpixelOffset() {
        return this.#subpixelOffset
    }
    set subpixelOffset(offset) {
        const value = Number.isFinite(offset) ? offset : 0
        if (value === this.#subpixelOffset) return
        this.#subpixelOffset = value
        // Scrolling forward by `value` moves the content back by the same
        // amount. Vertical writing pages along the inline axis in scrolled mode.
        const axis = this.scrollProp === 'scrollLeft' ? 'X' : 'Y'
        this.#container.style.transform = value
            ? `translate${axis}(${-value}px) translateZ(0)` : ''
        this.#syncOuter()
    }
    get scrollLocked() {
        return this.#scrollLocked
    }
    set scrollLocked(value) {
        this.#scrollLocked = value
    }

    scrollBy(dx, dy) {
        // #scrollBounds is populated by #scrollToPage and stays unset until
        // the first page settles. A swipe that lands before that happens
        // (for example a fast swipe right after the reader mounts, or
        // before a section has finished loading) would otherwise blow up
        // on the destructuring below — bail out and let the next settled
        // scroll re-enable swipe-driven motion.
        if (!this.#scrollBounds) return
        const delta = this.#vertical ? dy : dx
        const [offset, a, b] = this.#scrollBounds
        // RTL flips the forward/backward allowances only on the horizontal
        // scroll axis (negative scrollLeft); vertical books page along
        // scrollTop where forward is always positive.
        const rtl = this.#rtl && !this.#vertical
        const min = rtl ? offset - b : offset - a
        const max = rtl ? offset + a : offset + b
        this.containerPosition = Math.max(min, Math.min(max,
            this.containerPosition + delta))
    }

    // vx, vy: velocity at the end of the swipe (pixels per ms)
    // dx, dy: total distance swiped
    // dt: total time of the swipe (ms)
    snap(vx, vy, dx, dy, dt) {
        const interruptedTarget = this.#interruptedSnapTarget
        this.#interruptedSnapTarget = null
        // Same guard as scrollBy: an early swipe whose touchend fires
        // before the first #scrollToPage seeds #scrollBounds would crash
        // on the destructuring. Skip the snap; the next settled scroll
        // populates the bounds and subsequent swipes work normally.
        if (!this.#scrollBounds) return
        // Page-turn swipes are horizontal in every writing mode: vertical-rl
        // books turn pages right-to-left like printed Japanese books
        // (readest#624), vertical-lr left-to-right. Vertical gestures belong
        // to the host's toolbar toggle, including a sideways lift-off flick.
        // Settle any horizontal drag started before the gesture turned vertical.
        if (this.#vertical && Math.abs(dx) <= Math.abs(dy)) {
            // A touch that caught a turn still lets it finish.
            if (interruptedTarget != null) this.#scrollTo(interruptedTarget, 'snap')
            else this.#settleDrag()
            return
        }
        const horizontal = Math.abs(vx) * 2 > Math.abs(vy)
        const pages = this.#renderedPages
        // The page the gesture started from, and the one it turns to
        let base, page
        if (this.#vertical && !this.#layeredTurn
            && this.hasAttribute('animated') && !this.hasAttribute('eink')) {
            // Drag-follow gestures on vertical books (readest#624): the views
            // tracked the finger, so judge the turn like a paged carousel by
            // where the drag ended plus the release flick, instead of the
            // displacement heuristic below (which over-commits once content
            // visibly follows the finger).
            const width = this.#container.getBoundingClientRect().width
            const forwardSign = this.#rtl ? 1 : -1
            // A touch that took over an in-flight turn is judged, as in the
            // horizontal branch below, from that turn's target page by the
            // finger's own travel, not by where the views froze mid-slide.
            const caught = interruptedTarget != null
            const dragged = caught ? -dx : this.#dragTranslateX
            // Flick direction in translate space: a rightward finger (vx < 0)
            // drags the views right.
            const flick = Math.abs(vx) > 0.3 ? -Math.sign(vx) : 0
            let turn
            if (Math.abs(dragged) > width / 2) {
                // Past halfway: commit unless flicked back the other way.
                turn = flick === -Math.sign(dragged) ? 0 : Math.sign(dragged)
            } else if (flick && (!dragged || flick === Math.sign(dragged))) {
                turn = flick
            } else {
                turn = 0
            }
            base = caught
                ? Math.round(Math.abs(interruptedTarget) / this.size)
                : this.#renderedPage
            page = base + turn * forwardSign
        } else {
            const velocity = vx
            const avgVelocity = dx / dt
            // Without drag-follow (eink, animation off,
            // layered turn styles) the scroll position never moves with the
            // finger; judge the whole gesture by displacement (avgVelocity)
            // like the eink path.
            const snapping = this.hasAttribute('animated') && !this.hasAttribute('eink')
                && !this.#vertical && !this.#layeredTurn
            // Drag-follow releases are judged by the release flick, so their
            // alignment uses the flick (last-sample) velocities. Displacement-
            // judged releases weigh the WHOLE gesture and their alignment must
            // too: the last-sample ratio is lift-off jitter — a vertical swipe
            // whose finger hooks sideways in its final milliseconds read as
            // horizontal, and the displacement heuristic amplified the tiny
            // net x-drift into a random page turn (layered slide on Android).
            const aligned = snapping ? horizontal : Math.abs(dx) > Math.abs(dy)
            // Horizontal swipes advance against the page progression.
            const sign = this.#rtl ? -1 : 1
            const [offset, a, b] = this.#scrollBounds
            const size = this.size
            base = Math.round(Math.abs(offset) / size)
            const start = this.#renderedStart
            const end = this.#renderedEnd
            const min = Math.abs(offset) - a
            const max = Math.abs(offset) + b
            const v =  snapping ? velocity : avgVelocity
            const d = v * sign * size * (aligned ? 1 : 0)
            const velocityBased = isNaN(d) ? 0 : snapping ? d * 2 : d * 10
            // A slow but deliberate drag still turns the page. The drag-follow
            // release above is judged by its flick velocity alone (`d * 2`), so
            // a finger that drags most of a page across and then eases to a
            // stop before lifting scores ~0 and springs back: the page visibly
            // followed the finger, yet nothing commits, and the reader has to
            // flick hard to turn. Judge that release by the displacement the
            // reader actually saw. Alignment uses the displacement ratio, not
            // `aligned`, for the same reason it does on the displacement path:
            // at low speed the lift-off velocities are jitter.
            const distanceBased = snapping
                && Math.abs(dx) > Math.abs(dy)
                && Math.abs(dx) > size * DRAG_TURN_DISTANCE_RATIO
                ? Math.sign(dx) * sign * size
                : 0
            // Whichever offset commits more strongly wins, so a fast flick
            // keeps its existing multi-page reach.
            const snapOffset = Math.abs(velocityBased) > Math.abs(distanceBased)
                ? velocityBased : distanceBased
            // A touch that took over an in-flight turn is judged from that
            // turn's target page, not from where the views froze mid-slide:
            // a tap or short drag lands where the turn was going, and a
            // committed swipe turns one page on from there.
            const center = interruptedTarget != null
                ? Math.abs(interruptedTarget) + size / 2
                : (start + end) / 2
            page = Math.floor(Math.max(min, Math.min(max, center + snapOffset)) / size)
        }
        const dir = page < 0 ? -1 : page >= pages ? 1 : null
        const doGoTo = dir => {
            const sorted = this.#sortedViews
            const edgeIndex = dir < 0
                ? sorted[0]?.[0] ?? this.#primaryIndex
                : sorted[sorted.length - 1]?.[0] ?? this.#primaryIndex
            return this.#adjacentUnit(dir, edgeIndex).then(index => this.#goTo({
                index,
                anchor: dir < 0 ? () => 1 : () => 0,
            }))
        }
        // Out of range, a vertical book's drag settles first
        if (dir && this.#vertical) {
            const sorted = this.#sortedViews
            const edgeIndex = dir < 0
                ? sorted[0]?.[0] ?? this.#primaryIndex
                : sorted[sorted.length - 1]?.[0] ?? this.#primaryIndex
            // Book boundary: nowhere to go, so land a caught turn or
            // settle the drag back.
            if (this.#adjacentIndex(dir, edgeIndex) == null) return interruptedTarget != null
                ? this.#scrollTo(interruptedTarget, 'snap') : this.#settleDrag()
            this.#settleDrag(true)
        }
        // The section the swipe heads into can still be loading: past the
        // views while a fill loads it, or before the page and not rendered or
        // laid out yet (readest#9008). Back on the page, wait for it as a key
        // turn does, then turn (readest#8798). It lays out once the settle is
        // over. A touch, a turn or a jump made meanwhile drops the swipe.
        const toLoad = dir ?? (page < base && this.#hasPageToLoad(page) ? -1 : null)
        const loading = toLoad ? (this.#filling || this.#prevPreloading) && this.#fillToWaitFor(toLoad)
            || toLoad < 0 && this.columnCount > 1 && this.#prevToPreload() != null
            && this.#loadSpreadBefore()
            : page < base && this.#untilSpreadLaidOut(page)
        if (loading) {
            if (this.#vertical) this.#settleDrag(true)
            else this.#scrollTo(this.#scrollBounds[0], 'snap')
            const turn = dir ?? -1
            const swipe = this.#waitingSwipe = {}
            const count = this.#goToCount
            const turnAfter = loading => loading.then(() => this.#whenIdle()).then(() => {
                if (this.#waitingSwipe !== swipe || count !== this.#goToCount) return
                const page = this.#currentPage + turn
                // Another section can have gone in on that spread meanwhile
                const more = turn < 0 && page >= 0 && this.#untilSpreadLaidOut(page)
                if (more) return turnAfter(more)
                this.#waitingSwipe = null
                return page >= 0 && page < this.#renderedPages
                    ? this.#scrollToPage(page, 'snap') : doGoTo(turn)
            })
            return turnAfter(loading)
        }
        // Out of range — skip animation, go straight to adjacent section
        if (dir) return doGoTo(dir)
        this.#scrollToPage(page, 'snap')
    }
    #canHandleSingleSection(event) {
        if (!this.noContinuousScroll || this.#locked || this.#stabilizing
            || this.#singleSectionTurnPending || this.#isAnimating || this.#scrollLocked
            || this.#pagePreview || event.defaultPrevented
            || (globalThis.visualViewport?.scale ?? 1) > 1) return false
        const doc = this.#primaryView?.document
        return Boolean(doc && doc.getSelection()?.isCollapsed !== false
            && !ownsScrollInput(event, this.#vertical))
    }
    #atSectionBoundary(dir) {
        // WebKit can report rubber-band offsets beyond either end.
        const position = this.#vertical ? -this.containerPosition : this.containerPosition
        const max = Math.max(0, this.#stripSize - this.size)
        return dir < 0 ? position <= 2 : position >= max - 2
    }
    #turnSingleSection(dir, event) {
        if (!this.#canHandleSingleSection(event) || !this.#atSectionBoundary(dir)
            || this.#adjacentIndex(dir) == null) return false
        const max = Math.max(0, this.#stripSize - this.size)
        const position = Math.max(0, Math.min(max,
            this.#vertical ? -this.containerPosition : this.containerPosition))
        this.containerPosition = this.#vertical ? -position : position
        this.#singleSectionTurnPending = true
        this.#locked = true
        const navigate = async () => {
            if (this.#fillPromise) await this.#fillPromise
            const index = await this.#adjacentUnit(dir)
            if (index != null) await this.#goTo({ index, anchor: dir < 0 ? () => 1 : () => 0 })
        }
        navigate().catch(error => console.warn(error)).finally(() => {
            this.#locked = false
            this.#singleSectionTurnPending = false
        })
        return true
    }
    // With Paging Animation on, a swipe heading out of a single-section
    // boundary loads the adjacent chapter beside this one, and the finger then
    // scrolls across into it (readest#6792).
    #startSectionPull(dir, along) {
        if (!this.hasAttribute('animated') || this.hasAttribute('eink')) return null
        const index = this.#adjacentIndex(dir)
        if (index == null) return null
        // The pull is measured from where the finger is once the chapter is in.
        const pull = { dir, index, from: null, along, last: along }
        this.#stabilizing = true
        pull.loading = this.#loadAdjacentSection(index).then(() => {
            // A prepended chapter shifts the scroll position: take the
            // boundary once the chapter is in.
            if (!this.#views.has(index)) return
            pull.from = this.containerPosition
            pull.along = pull.last
        })
        return pull
    }
    #dragSectionPull(pull, along) {
        pull.last = along
        if (pull.from == null) return
        const pulled = Math.max(0, Math.min(this.size, pull.dir * (along - pull.along)))
        this.containerPosition = pull.from + (this.#vertical ? -1 : 1) * pull.dir * pulled
    }
    // Ease onto the adjacent chapter, or back, then drop the chapter left
    // behind without moving the one that stays.
    async #settleSectionPull(pull, commit) {
        this.#locked = true
        try {
            await pull.loading
            if (pull.from == null) {
                this.#stabilizing = false
                if (commit) await this.#goTo({ index: pull.index, anchor: pull.dir < 0 ? () => 1 : () => 0 })
                return
            }
            const sign = this.#vertical ? -1 : 1
            const extent = this.#stripSize - this.size
            const to = commit ? pull.from + sign * pull.dir * this.size : pull.from
            const target = sign * Math.max(0, Math.min(extent, sign * to))
            await rafAnimateScroll(this.containerPosition, target, 250, easeOutQuad,
                position => this.containerPosition = position)
            const keep = commit ? pull.index : this.#primaryIndex
            const drop = commit ? this.#primaryIndex : pull.index
            const edge = () => this.#views.get(keep).element.getBoundingClientRect()[this.#vertical ? 'x' : 'y']
            const before = edge()
            this.#destroyView(drop)
            this.containerPosition += edge() - before
            if (commit) {
                this.#primaryIndex = keep
                this.#syncA11y()
                await this.#scrollToAnchor(pull.dir < 0 ? 1 : 0)
            }
        } catch (error) {
            console.warn(error)
        } finally {
            this.#stabilizing = false
            this.#locked = false
        }
    }
    #touchAlong(touch, state) {
        return this.#vertical ? touch.screenX - state.x : state.y - touch.screenY
    }
    #singleSectionTouchDirection(event, state, distance = SECTION_SWIPE_DISTANCE) {
        if (this.hasAttribute('no-swipe')) return 0
        const boundary = state?.singleSectionBoundary
        const touch = event.changedTouches?.[0]
        if (!boundary || !touch || boundary.index !== this.#primaryIndex
            || boundary.vertical !== this.#vertical) return 0
        const along = this.#touchAlong(touch, state)
        const across = this.#vertical ? state.y - touch.screenY : touch.screenX - state.x
        if (Math.abs(along) < distance || Math.abs(along) <= Math.abs(across))
            return 0
        const dir = Math.sign(along)
        return (dir < 0 ? boundary.start : boundary.end) && this.#atSectionBoundary(dir) ? dir : 0
    }
    #onTouchStart(e) {
        this.#waitingSwipe = null
        if (this.scrolled && this.#webkit) this.#fingerScrolls = true
        const previousState = this.#touchState
        const replacementTouch = Boolean(previousState?.active)
        if (replacementTouch) this.#rejectLayeredGesture(previousState)
        const multiTouch = e.touches.length > 1
        const touch = e.changedTouches[0]
        const currentTarget = e.currentTarget
        const isInnerDocument = currentTarget?.nodeType === 9
        const bounds = isInnerDocument
            ? { left: 0, width: currentTarget.documentElement?.clientWidth ?? 0 }
            : this.getBoundingClientRect()
        const localX = (touch?.clientX ?? 0) - bounds.left
        // Hosts can reserve a left-side control strip (for example, a vertical
        // brightness gesture) without disabling horizontal pagination there.
        // Only the low-slop fast paths are withheld; the normal fallback stays.
        const reservedLeftRatio = Math.max(0, Math.min(0.5,
            Number(this.getAttribute('turn-gesture-left-inset')) || 0))
        const earlyClaimBlocked = bounds.width > 0
            && localX <= bounds.width * reservedLeftRatio
        const edgeDirection = bounds.width > 0
            ? !earlyClaimBlocked && localX <= bounds.width * LAYERED_EDGE_REGION ? -1
                : localX >= bounds.width * (1 - LAYERED_EDGE_REGION) ? 1 : 0
            : 0
        const blocked = Boolean(multiTouch || this.#vtFinishing || this.#vtProgrammatic)
        this.#touchState = {
            x: touch?.screenX, y: touch?.screenY,
            t: e.timeStamp,
            vx: 0, xy: 0,
            dx: 0, dy: 0,
            dt: 0,
            releaseSamples: [{ distance: 0, time: e.timeStamp }],
            lastMovementTime: e.timeStamp,
            active: true,
            blocked,
            singleSectionBoundary: !blocked && touch && this.#canHandleSingleSection(e) ? {
                start: this.#atSectionBoundary(-1), end: this.#atSectionBoundary(1),
                index: this.#primaryIndex, vertical: this.#vertical,
            } : null,
            layeredGesture: blocked ? 'rejected' : 'pending',
            layeredEarlyClaimBlocked: earlyClaimBlocked,
            layeredEdgeDirection: edgeDirection,
            layeredHorizontalDirection: 0,
            layeredHorizontalSamples: 0,
            layeredHorizontalSampleTime: null,
        }
        if (replacementTouch || multiTouch) this.#touchScrolled = false
        // A touch takes over an in-flight push turn at the offset it shows on
        // screen, so a quick second swipe drags from there instead of waiting
        // out the first turn's 300ms, and a tap finishes it. A horizontal
        // release is then judged from the interrupted turn's target (see snap).
        if (!this.scrolled && !this.#layeredTurn && this.#activeScrollAnim) {
            const { targetOffset } = this.#interruptScrollAnim('visual')
            const { size } = this
            if (this.#vertical) this.#interruptedSnapTarget = targetOffset
            else if (size > 0) {
                const page = Math.round(Math.abs(targetOffset) / size)
                const sorted = this.#sortedViews
                const noPrev = this.#adjacentIndex(-1, sorted[0]?.[0] ?? this.#primaryIndex) == null
                const noNext = this.#adjacentIndex(1, sorted[sorted.length - 1]?.[0] ?? this.#primaryIndex) == null
                this.#interruptedSnapTarget = targetOffset
                this.#scrollBounds = [targetOffset,
                    noPrev && page <= 0 ? 0 : size,
                    noNext && page >= this.#renderedPages - 1 ? 0 : size]
            }
        }
        // Hint to browser that scrolling will occur for better GPU layer management
        const pv = this.#primaryView
        if (pv?.element) {
            pv.element.style.willChange = 'transform'
        }
        // A touch on a vertical book takes over any in-flight page-turn slide
        // or settle: freeze the views where they are and let the drag continue
        // from that offset. Also re-syncs the drag offset to the rendered
        // transform so a stale value can never leak into the next gesture.
        if (this.#vertical && !this.scrolled && !this.#layeredTurn) {
            this.#slideTurnId++
            this.#isAnimating = false
            const children = this.#moving
            const transform = children[0] && getComputedStyle(children[0]).transform
            const m41 = transform && transform !== 'none' ? new DOMMatrix(transform).m41 : 0
            this.#dragTranslateX = m41
            for (const el of children) {
                if (!m41 && !el.style.transform && !el.style.transition) continue
                el.style.transition = 'none'
                el.style.transform = m41 ? `translateX(${m41}px)` : ''
            }
        }
        // Snapshot the invariant background paint inputs for the whole drag. The
        // layout is settled at the start of a gesture and only the scroll offset
        // changes while the finger moves, so every per-move #replaceBackground()
        // reuses this instead of forcing a fresh style+layout read each frame
        // (readest#4785). Cleared in #onTouchEnd; the snap that follows rebuilds
        // its own.
        this.#bgAnimContext = this.scrolled ? null : this.#computePaginatedBgContext()
    }
    #onTouchMove(e) {
        const state = this.#touchState
        if (!state?.active || state.blocked) return
        if (e.touches.length > 1) {
            if (this.#touchScrolled) e.preventDefault()
            state.singleSectionBoundary = null
            if (state.pull) this.#settleSectionPull(state.pull, false)
            state.pull = null
            this.#rejectLayeredGesture(state)
            return
        }
        if (state.pinched) {
            this.#rejectLayeredGesture(state)
            return
        }
        state.pinched = globalThis.visualViewport.scale > 1
        if (state.pinched) {
            this.#rejectLayeredGesture(state)
            return
        }
        if (this.scrolled) {
            // A swipe that began at a single-section boundary takes over the
            // scroll once it heads past that boundary (readest#6792).
            if (state.pull) {
                e.preventDefault()
                this.#dragSectionPull(state.pull, this.#touchAlong(e.changedTouches[0], state))
                return
            }
            if (!state.singleSectionBoundary) return
            if (!this.#canHandleSingleSection(e)) {
                state.singleSectionBoundary = null
                return
            }
            const dir = this.#singleSectionTouchDirection(e, state, SECTION_PULL_SLOP)
            if (dir) state.pull = this.#startSectionPull(dir, this.#touchAlong(e.changedTouches[0], state))
            if (state.pull || this.#singleSectionTouchDirection(e, state)) e.preventDefault()
            return
        }
        // When the host opts out of swipe-to-paginate, let touch events reach
        // native behavior (text selection, etc.) without us tracking or
        // pre-empting them.
        if (this.hasAttribute('no-swipe')) {
            this.#rejectLayeredGesture(state)
            return
        }
        // Two chapters can share the page, each with a selection of its own:
        // the one under the finger counts too (readest/readest#9817)
        const selecting = [this.#primaryView?.document, e.currentTarget].some(doc => {
            const selection = doc?.getSelection?.()
            return selection?.rangeCount > 0 && !selection.isCollapsed
        })
        if (selecting) {
            this.#rejectLayeredGesture(state)
            return
        }
        const touch = e.changedTouches[0]
        const isStylus = touch.touchType === 'stylus'
        if (!isStylus) e.preventDefault()
        if (this.#scrollLocked) {
            this.#rejectLayeredGesture(state)
            return
        }
        const x = touch.screenX, y = touch.screenY
        const dx = state.x - x, dy = state.y - y
        const dt = e.timeStamp - state.t
        state.x = x
        state.y = y
        state.t = e.timeStamp
        state.vx = dx / dt
        state.vy = dy / dt
        state.dx += dx
        state.dy += dy
        state.dt += dt
        updateReleaseSample(state, state.dx, e.timeStamp)
        this.#touchScrolled = true
        if (!this.hasAttribute('animated') || this.hasAttribute('eink')) return
        // Layered turn styles track the finger by scrubbing a paused view
        // transition: the outgoing snapshot follows the drag over the still
        // incoming page, then commits or reverses on release.
        if (this.#layeredTurn) {
            if (!this.#vtDrag) this.#layeredDragStart(state, dx, dy)
            const drag = this.#vtDrag
            if (drag) {
                // Net finger travel along the forward direction (rtl books
                // advance with a rightward finger).
                const along = this.#rtl ? -state.dx : state.dx
                const totalDistance = drag.forward ? along : -along
                // Slide begins visually flat at the point where the gesture
                // arena awards ownership. The consumed recognition distance
                // still contributes to release intent below, but no longer
                // appears as a first-frame jump. Curl preserves its existing
                // touchstart-relative fold.
                const visualDistance = drag.style === 'slide'
                    ? totalDistance - drag.visualOriginDistance
                    : totalDistance
                drag.progress = Math.max(0, Math.min(1,
                    visualDistance / drag.width))
                this.#vtDragScrub()
            }
            return
        }
        if (!this.#vertical && Math.abs(state.dx) >= Math.abs(state.dy) && !this.hasAttribute('eink') && (!isStylus || Math.abs(dx) > 1)) {
            this.scrollBy(dx, 0)
        } else if (this.#vertical && Math.abs(state.dx) >= Math.abs(state.dy) && (!isStylus || Math.abs(dx) > 1)) {
            // Vertical books track a horizontal finger by translating the
            // views sideways: their pages stack along the vertical scroll
            // axis, so the scroll offset itself cannot follow the finger
            // (readest#624). The turn commits or settles on release in snap().
            this.#dragBy(dx)
        }
    }
    // Prepare the document for a layered page turn: choreography classes on
    // the root and the view-transition-name on the turn boundary. The host
    // app can mark a wider boundary with [data-view-transition-root] (e.g.
    // a wrapper that also contains its page header and footer, so the
    // furniture turns with the page in both layers); otherwise the outermost
    // shadow host in the document tree is named, since shadow-internal names
    // are tree-scoped away from the document-level pseudo selectors.
    #vtSetup(style, forward, scrubbing = false) {
        injectViewTransitionStyles()
        const html = document.documentElement
        const side = this.#rtl ? 'right' : 'left'
        // Which side the curl fold consumes the old page from: the outer
        // edge going forward, the spine going backward.
        const eatSide = (forward !== this.#rtl) ? 'right' : 'left'
        const classes = ['foliate-vt', `foliate-vt-${style}`,
            forward ? 'foliate-vt-forward' : 'foliate-vt-backward',
            `foliate-vt-${side}`, `foliate-vt-eat-${eatSide}`]
        if (scrubbing) classes.push('foliate-vt-scrub')
        let namedHost = this
        while (namedHost.getRootNode() instanceof ShadowRoot) {
            namedHost = namedHost.getRootNode().host
        }
        namedHost = namedHost.closest('[data-view-transition-root]') ?? namedHost
        namedHost.style.viewTransitionName = 'foliate-turn'
        this.#vtNamedHost = namedHost
        // Back the turn layers with the page colour: snapshots of books or
        // themes without an opaque background (e.g. textured themes) would
        // otherwise blend the two pages instead of occluding.
        const doc = this.#primaryView?.document
        const themeBg = doc?.documentElement
            ? doc.defaultView.getComputedStyle(doc.documentElement)
                .getPropertyValue('--theme-bg-color').trim()
            : ''
        html.style.setProperty('--foliate-vt-bg', themeBg || 'Canvas')
        html.classList.remove(...VIEW_TRANSITION_CLASSES)
        html.classList.add(...classes)
        return namedHost
    }
    #vtCleanup() {
        const html = document.documentElement
        html.classList.remove(...VIEW_TRANSITION_CLASSES)
        html.style.removeProperty('--foliate-vt-bg')
        this.#vtNamedHost?.style.removeProperty('view-transition-name')
        this.#vtNamedHost = null
    }
    // Permanently yield this touch sequence to another gesture owner. If the
    // layered snapshot already exists, cancel it through the normal lifecycle
    // instead of letting later samples (or a replacement finger) scrub it.
    #rejectLayeredGesture(state = this.#touchState) {
        if (state) {
            state.layeredGesture = 'rejected'
            state.layeredHorizontalDirection = 0
            state.layeredHorizontalSamples = 0
            state.layeredHorizontalSampleTime = null
        }
        const drag = this.#vtDrag
        if (!drag) return
        this.#vtDrag = null
        this.#finishLayeredDrag(drag, false)
    }
    // Begin a finger-tracked layered turn (readest#555). Edge-originated
    // gestures can claim on their first clear inward move. In the middle, two
    // consecutive horizontal samples can claim after 6px; a vertical gesture
    // locks out the turn before a landing wobble can become a page animation.
    // Ambiguous trajectories retain the established 24px + 1.5x fallback.
    // Once claimed, the existing `before-capture` lifecycle event explicitly
    // transfers ownership to the layered turn.
    #layeredDragStart(state, dx, dy) {
        if (this.#vtDrag || this.#vtFinishing || this.#vtProgrammatic || !this.#scrollBounds) return
        const style = this.#layeredTurn
        if (!style) return
        if (state.layeredGesture !== 'pending') return

        const absDx = Math.abs(state.dx)
        const absDy = Math.abs(state.dy)
        if (absDy >= LAYERED_VERTICAL_REJECT_PX && absDy > absDx) {
            state.layeredGesture = 'rejected'
            return
        }

        const direction = Math.sign(dx)
        const locallyHorizontal = direction !== 0 && Math.abs(dx) > Math.abs(dy)
        const clearlyHorizontal = locallyHorizontal
            && Math.abs(dx) >= Math.abs(dy) * LAYERED_FALLBACK_DOMINANCE
        const cumulativelyHorizontal = absDx
            >= absDy * LAYERED_FALLBACK_DOMINANCE
        if (locallyHorizontal && cumulativelyHorizontal) {
            const recentSample = state.layeredHorizontalSampleTime != null
                && state.t - state.layeredHorizontalSampleTime
                    <= LAYERED_EARLY_SAMPLE_INTERVAL_MS
            if (state.layeredHorizontalDirection === direction && recentSample) {
                state.layeredHorizontalSamples++
            } else {
                state.layeredHorizontalDirection = direction
                state.layeredHorizontalSamples = 1
            }
            state.layeredHorizontalSampleTime = state.t
        } else {
            state.layeredHorizontalDirection = 0
            state.layeredHorizontalSamples = 0
            state.layeredHorizontalSampleTime = null
        }

        const edgeClaim = state.layeredEdgeDirection !== 0
            && !state.layeredEarlyClaimBlocked
            && direction === state.layeredEdgeDirection
            && Math.sign(state.dx) === state.layeredEdgeDirection
            && clearlyHorizontal
            && cumulativelyHorizontal
        const earlyCenterClaim = state.layeredEdgeDirection === 0
            && !state.layeredEarlyClaimBlocked
            && state.layeredHorizontalSamples >= 2
            && absDx >= LAYERED_EARLY_CLAIM_PX
            && Math.sign(state.dx) === state.layeredHorizontalDirection
        const fallbackClaim = absDx >= LAYERED_FALLBACK_CLAIM_PX
            && absDx >= absDy * LAYERED_FALLBACK_DOMINANCE
        if (!edgeClaim && !earlyCenterClaim && !fallbackClaim) return

        // Finger travel along the forward direction decides which neighbor
        // page gets snapshotted.
        const along = this.#rtl ? -state.dx : state.dx
        const forward = along > 0
        state.layeredGesture = 'claimed'
        // Gesture ownership is independent of whether an adjacent page exists.
        // At a book boundary the turn cannot start, but the host must still
        // suppress the browser's synthesized click for this horizontal drag.
        // Keep this separate from layered-turn-state so the established
        // snapshot lifecycle remains unchanged.
        this.dispatchEvent(new CustomEvent('layered-turn-gesture-claimed', {
            detail: { style, forward },
        }))
        const pages = this.#renderedPages
        const target = this.#renderedPage + (forward ? 1 : -1)
        if (target < 0 || target >= pages) return
        const offset = this.size * (this.#rtl && !this.#vertical ? -target : target)
        ++this.#slideTurnId
        this.#isAnimating = true
        this.dispatchEvent(new CustomEvent('layered-turn-state', {
            detail: { phase: 'before-capture', style, forward },
        }))
        const startPosition = this.containerPosition
        let turnRoot
        let transition
        try {
            turnRoot = this.#vtSetup(style, forward, true)
            transition = document.startViewTransition(() => {
                this.containerPosition = offset
                if (!this.scrolled) {
                    this.#bgAnimContext = null
                    this.#replaceBackground()
                }
                // The old snapshot now owns the visible toolbar. Let the host hide
                // the live copy synchronously before the new snapshot is captured,
                // so its regular opacity transition cannot run beside the page.
                this.dispatchEvent(new CustomEvent('layered-turn-state', {
                    detail: { phase: 'covered', style, forward },
                }))
            })
        } catch {
            // A synchronous setup/capture failure must release both the global
            // View Transition styling and the host's before-capture ownership.
            // Reject the rest of this touch so touchend cannot reinterpret it
            // as a legacy snap after the layered lifecycle has already ended.
            state.layeredGesture = 'rejected'
            this.containerPosition = startPosition
            this.#vtCleanup()
            this.#isAnimating = false
            this.dispatchEvent(new CustomEvent('layered-turn-state', {
                detail: { phase: 'finished', style, forward, committed: false },
            }))
            return
        }
        const drag = {
            transition, offset, startPosition, forward,
            style, progress: 0, anims: null,
            visualOriginDistance: style === 'slide'
                ? Math.max(0, forward ? along : -along) : 0,
            // Progress must use the width of the actual named snapshot. The
            // inner content container can be narrower because of page margins;
            // using it makes the sheet gradually outrun the finger.
            width: turnRoot.getBoundingClientRect().width
                || this.#container.getBoundingClientRect().width,
        }
        this.#vtDrag = drag
        transition.ready.then(() => {
            if (this.#vtDrag !== drag && this.#vtFinishing !== drag) return
            const anims = document.getAnimations().filter(a =>
                a.effect?.pseudoElement?.includes('(foliate-turn)'))
            for (const a of anims) {
                // CSS is authoritative for linear scrubbing. Keep this as a
                // best-effort fallback for engines that expose mutable pseudo
                // animation effects.
                try { a.effect.updateTiming({ easing: 'linear' }) } catch { /* UA animation */ }
                a.pause()
            }
            drag.anims = anims
            this.#vtDragScrub(drag)
            this.dispatchEvent(new CustomEvent('layered-turn-state', {
                detail: { phase: 'ready', style, forward },
            }))
        }, () => {
            // Capture failed or was skipped; release falls back to snap().
            if (this.#vtDrag === drag || this.#vtFinishing === drag) drag.failed = true
        })
    }
    #vtDragScrub(drag = this.#vtDrag) {
        if (!drag?.anims) return
        for (const a of drag.anims) {
            const duration = a.effect.getTiming().duration
            a.currentTime = drag.progress * 0.999
                * (typeof duration === 'number' ? duration : 300)
        }
    }
    // Resolve a finger-tracked layered turn: play the paused animations to
    // the end to commit, or reverse them and put the live content back to
    // cancel. The scroll offset already sits on the target page during the
    // drag (the snapshot hides it), so cancel restores it under the overlay
    // before the transition is skipped.
    async #finishLayeredDrag(drag, commit, playbackRate = 1) {
        if (this.#vtFinishing === drag) return
        this.#vtFinishing = drag
        const { transition, offset, startPosition, style, forward } = drag
        const finalPosition = commit ? offset : startPosition
        Object.assign(drag, { targetOffset: finalPosition, reason: 'snap' })
        const { size } = this
        const id = ++this.#slideTurnId
        this.#isAnimating = true
        try {
            // The update callback owns the old/new snapshot boundary. Await it
            // before any terminal event so `covered` can never arrive after a
            // very fast release has already announced cancellation.
            try { await transition.updateCallbackDone } catch { /* skipped */ }
            try { await transition.ready } catch { /* capture failed */ }
            if (id !== this.#slideTurnId) return

            const anims = drag.anims
            if (anims) for (const a of anims) updatePlaybackRate(a, playbackRate)
            if (commit) {
                if (anims) for (const a of anims) a.play()
                try {
                    await transition.finished
                } catch { /* skipped */ }
            } else {
                if (anims) {
                    for (const a of anims) a.reverse()
                    try {
                        await Promise.all(anims.map(a => a.finished))
                    } catch { /* superseded */ }
                }
                if (id !== this.#slideTurnId) return
                // Restore the pre-turn page under the overlay, then drop it.
                if (!drag.landed) this.containerPosition = startPosition
                this.dispatchEvent(new CustomEvent('layered-turn-state', {
                    detail: { phase: 'cancelled', style, forward, committed: false },
                }))
                // Give the host two rendering opportunities to paint restored
                // chrome underneath the now-flat snapshot before it is removed.
                await new Promise(resolve => requestAnimationFrame(() =>
                    requestAnimationFrame(resolve)))
                if (id !== this.#slideTurnId) return
                try { transition.skipTransition() } catch { /* already done */ }
                try {
                    await transition.finished
                } catch { /* skipped */ }
            }
            if (id !== this.#slideTurnId) return
            this.#vtCleanup()
            this.#isAnimating = false
            if (drag.landed) this.#scrollToAnchor(this.#anchor)
            else {
                this.containerPosition = finalPosition
                this.#scrollBounds = [
                    finalPosition,
                    this.atStart ? 0 : size,
                    this.atEnd ? 0 : size,
                ]
                this.#afterScroll('snap')
            }
            this.dispatchEvent(new CustomEvent('layered-turn-state', {
                detail: { phase: 'finished', style, forward, committed: commit },
            }))
        } finally {
            if (this.#vtFinishing === drag) this.#vtFinishing = null
        }
    }
    // What a drag or a turn moves: the views, and the outer layer beside them.
    get #moving() {
        return [...this.#container.children, this.#outerMoving]
    }
    #dragBy(dx) {
        if (!this.#scrollBounds) return
        const [, a, b] = this.#scrollBounds
        const width = this.#container.getBoundingClientRect().width
        // Exit direction of a forward turn: vertical-rl pages exit right.
        const forwardSign = this.#rtl ? 1 : -1
        const max = (forwardSign > 0 ? b : a) > 0 ? width : 0
        const min = (forwardSign > 0 ? a : b) > 0 ? -width : 0
        this.#dragTranslateX = Math.max(min, Math.min(max, this.#dragTranslateX - dx))
        for (const el of this.#moving) {
            el.style.transition = 'none'
            el.style.transform = `translateX(${this.#dragTranslateX}px)`
        }
    }
    // Animate a released drag back to rest when the page did not turn, and
    // drop the inline drag styles once the views are back in place. Pass
    // instant=true to drop them without the settle animation.
    #settleDrag(instant) {
        const startX = this.#dragTranslateX
        this.#dragTranslateX = 0
        const children = this.#moving
        if (!children.some(el => el.style.transform)) return
        const cleanup = () => {
            for (const el of children) {
                el.style.willChange = ''
                el.style.transition = ''
                el.style.transform = ''
            }
        }
        if (!startX || instant) return cleanup()
        const id = ++this.#slideTurnId
        for (const el of children) {
            el.style.transition = 'transform 150ms ease-out'
            el.style.transform = 'translateX(0px)'
        }
        setTimeout(() => {
            if (id !== this.#slideTurnId) return
            cleanup()
        }, 170)
    }
    #onTouchEnd(e) {
        // Remove will-change hint to free GPU resources
        // if (this.#view?.element) {
        //     this.#view.element.style.willChange = 'auto'
        // }

        // The drag is over: drop the drag-time paint snapshot so the snap
        // animation (or any other repaint) rebuilds a fresh context.
        this.#bgAnimContext = null
        const state = this.#touchState
        if (state) state.active = false
        if (state?.blocked) {
            this.#touchScrolled = false
            // A second finger may have joined a touch that took over a turn.
            this.#resumeInterruptedTurn()
            return
        }

        if (this.scrolled) {
            this.#touchScrolled = false
            const touch = e?.changedTouches?.[0]
            if (state?.pull) this.#settleSectionPull(state.pull, Boolean(touch)
                && state.pull.dir * this.#touchAlong(touch, state) >= SECTION_SWIPE_DISTANCE)
            else {
                const dir = this.#singleSectionTouchDirection(e, state)
                if (dir) this.#turnSingleSection(dir, e)
            }
            return
        }

        if (!this.#touchScrolled) {
            // A tap that never dragged may still have taken over a mid-flight
            // transform in #onTouchStart; finish the push turn it froze, or put
            // the views back to rest.
            if (!this.#resumeInterruptedTurn()
                && this.#vertical && !this.scrolled && this.#dragTranslateX) this.#settleDrag()
            return
        }
        this.#touchScrolled = false
        if (this.scrolled) return
        if (this.hasAttribute('no-swipe')) return
        const layeredRejected = this.#layeredTurn
            && state?.layeredGesture === 'rejected'
        // Vertical books still need snap() to settle any horizontal drag.
        if (layeredRejected && !this.#vertical) return

        // A finger that rested before lifting has no flick momentum; the
        // last touchmove velocity is stale by the rest duration.
        if (state && e && e.timeStamp - state.t > RELEASE_PAUSE_THRESHOLD_MS) {
            state.vx = 0
            state.vy = 0
        }
        const releaseTouch = e?.changedTouches?.[0]
        let releaseDx = state?.dx ?? 0
        let releaseDy = state?.dy ?? 0
        if (state && releaseTouch) {
            // A quick lift can carry the final sample only in changedTouches.
            // Use that point consistently for Slide's velocity, progress, and
            // whole-gesture horizontal-intent guard.
            releaseDx += state.x - releaseTouch.screenX
            releaseDy += state.y - releaseTouch.screenY
        }
        // Also stamp an unchanged final position. Besides making a deliberate
        // pause velocity-free, this is defensive against non-standard UAs
        // that omit touchend.changedTouches.
        if (state) updateReleaseSample(state, releaseDx, e.timeStamp)

        // A finger-tracked layered turn resolves here. Slide projects recent
        // release velocity onto its current progress; Curl keeps the existing
        // last-move flick-or-halfway rule. A page-turn commit also requires
        // the WHOLE gesture to be predominantly horizontal: a finger
        // landing with a sideways wobble can start the drag before any
        // vertical distance accumulates, and the lift-off flick velocity is
        // jitter — judged alone they turned the page randomly on vertical
        // toolbar-toggle swipes (Android WebView report).
        const drag = this.#vtDrag
        if (drag) {
            this.#vtDrag = null
            // Keep Curl's established whole-gesture guard exactly as-is;
            // Slide uses the actual lift-off point required by its projection.
            const gestureDx = drag.style === 'slide' ? releaseDx : (state?.dx ?? 0)
            const gestureDy = drag.style === 'slide' ? releaseDy : (state?.dy ?? 0)
            const gestureAligned = state
                ? Math.abs(gestureDx) > Math.abs(gestureDy) : true
            const alongV = this.#rtl ? -(state?.vx ?? 0) : (state?.vx ?? 0)
            const recentVx = state ? getReleaseVelocity(state) : 0
            const recentAlongV = this.#rtl ? -recentVx : recentVx
            const progressVelocity = recentAlongV * (drag.forward ? 1 : -1)
            const releaseAlong = this.#rtl ? -releaseDx : releaseDx
            const releaseDistance = drag.forward ? releaseAlong : -releaseAlong
            const releaseProgress = Math.max(0, Math.min(1,
                releaseDistance / drag.width))
            const releaseVisualProgress = Math.max(0, Math.min(1,
                (releaseDistance - drag.visualOriginDistance) / drag.width))
            const projectedProgress = releaseProgress
                + progressVelocity * SLIDE_RELEASE_PROJECTION_MS / drag.width
            const curlFlick = Math.abs(alongV) > 0.3
                ? Math.sign(alongV) * (drag.forward ? 1 : -1) : 0
            const commit = gestureAligned && (drag.style === 'slide'
                ? projectedProgress > 0.5
                : curlFlick > 0 ? true : curlFlick < 0 ? false : drag.progress > 0.5)
            // Do not scrub a gesture that ended vertically: flashing its final
            // horizontal component here would defeat the intent guard. A valid
            // Slide release settles from the actual lift-off position; Curl's
            // existing progress and commit mapping remain unchanged.
            if (gestureAligned && drag.style === 'slide') {
                drag.progress = releaseVisualProgress
                this.#vtDragScrub(drag)
            }
            const targetDirection = (drag.forward ? 1 : -1) * (commit ? 1 : -1)
            // Settle pacing uses a short release window; the decision above
            // uses it for the lighter Slide gesture while Curl keeps its
            // original last-sample commit rule.
            const releaseSpeed = recentAlongV * targetDirection
            const playbackRate = layeredSettlePlaybackRate(drag.style, releaseSpeed)
            this.#finishLayeredDrag(drag, commit, playbackRate)
            return
        }

        // XXX: Firefox seems to report scale as 1... sometimes...?
        // at this point I'm basically throwing `requestAnimationFrame` at
        // anything that doesn't work
        const snapState = state
        // Until the snap, the page is still where the drag left it
        if (snapState) snapState.releasing = true
        requestAnimationFrame(() => {
            if (snapState) snapState.releasing = false
            if (globalThis.visualViewport.scale === 1 && snapState
                && this.#touchState === snapState) {
                const { vx, vy, dx, dy, dt } = snapState
                // Direction ownership is final for this touch sequence. Once
                // vertical wins the layered arena, discard later horizontal
                // hooks; snap() settles any horizontal drag in vertical books.
                this.snap(layeredRejected ? 0 : vx, vy,
                    layeredRejected ? 0 : dx, dy, dt)
            } else if (this.#touchState === snapState) {
                // No snap (pinch-zoomed): don't leave a taken-over turn frozen
                // mid-slide.
                this.#resumeInterruptedTurn()
            }
        })
    }
    #onTouchCancel() {
        this.#bgAnimContext = null
        const state = this.#touchState
        if (state) {
            state.active = false
            state.singleSectionBoundary = null
            if (state.pull) this.#settleSectionPull(state.pull, false)
            state.pull = null
        }
        if (state?.blocked) {
            this.#touchScrolled = false
            // A second finger may have joined a touch that took over a turn.
            this.#resumeInterruptedTurn()
            return
        }

        const drag = this.#vtDrag
        if (drag) {
            this.#vtDrag = null
            this.#touchScrolled = false
            this.#finishLayeredDrag(drag, false)
            return
        }

        const wasScrolled = this.#touchScrolled
        this.#touchScrolled = false
        if (!wasScrolled && this.#resumeInterruptedTurn()) return
        if (this.scrolled || this.hasAttribute('no-swipe')) return
        if (this.#layeredTurn && state?.layeredGesture === 'rejected'
            && !this.#vertical) return
        if (this.#vertical) {
            // A touch that caught a turn still lets it finish.
            if (!this.#resumeInterruptedTurn()) this.#settleDrag()
        } else if (wasScrolled && this.#scrollBounds) {
            this.#scrollTo(this.#scrollBounds[0], 'snap')
        }
    }
    // allows one to process rects as if they were LTR and horizontal
    #getRectMapper(view) {
        if (this.scrolled) {
            const size = view ? view.element.getBoundingClientRect()[this.sideProp] : this.#renderedViewSize
            const marginTop = this.#marginTop
            const marginBottom = this.#marginBottom
            // A vertical section starts after its right padding (see
            // `scrolled()`). Shift both edges by it: a stretched rect would
            // count text before an anchor as visible.
            const marginRight = this.#marginRight
            return this.#vertical
                ? ({ left, right }) =>
                    ({ left: size - right - marginRight, right: size - left - marginRight })
                : ({ top, bottom }) => ({ left: top - marginTop, right: bottom - marginBottom })
        }
        // For RTL the mapper mirrors a rect within the iframe-local
        // coordinate space of the *target view* (each view is a separate
        // document with its own column layout), not across the whole
        // container. Using `#renderedPages * size` (= total width of all
        // loaded views) was correct only when a single view was loaded;
        // once #fillVisibleArea pre-loads adjacent sections the total
        // width grows but the per-view rect coordinates do not change,
        // so the mapper would scroll the same anchor to a different
        // (further-right) container offset on every re-anchor — driving
        // the page off the user's saved position. Use the supplied
        // view's width when available, falling back to the primary view.
        const targetView = view ?? this.#primaryView
        const viewSize = targetView
            ? targetView.element.getBoundingClientRect()[this.sideProp]
            : this.#renderedViewSize
        // Vertical books map the block axis (top/bottom) onto the scroll
        // axis regardless of page progression: vertical-rl is RTL but its
        // scrollTop still grows forward, so the RTL mirror below only
        // applies to horizontal writing.
        return this.#vertical
            ? ({ top, bottom }) => ({ left: top, right: bottom })
            : this.#rtl
                ? ({ left, right }) =>
                    ({ left: viewSize - right, right: viewSize - left })
                : f => f
    }
    // The loaded view whose document holds an element or range anchor
    #viewOfAnchor(anchor) {
        const doc = (anchor?.startContainer ?? anchor)?.ownerDocument
        if (!doc) return null
        for (const [index, view] of this.#views)
            if (view.document === doc) return { index, view }
        return null
    }
    async #scrollToRect(rect, reason, owner) {
        if (this.scrolled) {
            // rect is local to the anchor's own view: mirror it through that
            // view's size, not every mounted view's (readest#7555), and add
            // that view's offset to get container coordinates.
            const localOffset = this.#getRectMapper(owner?.view ?? this.#primaryView)(rect).left - 3
            const viewOffset = this.#getViewOffset(owner?.index ?? this.#primaryIndex)
            return this.#scrollTo(viewOffset + localOffset, reason)
        }
        // rect is local to the anchor's own view (a focused element can sit in
        // a preloaded neighbor): add that view's offset, not the primary's.
        const localOffset = this.#getRectMapper(owner?.view)(rect).left
        const viewOffset = this.#getViewOffset(owner?.index ?? this.#primaryIndex)
        const containerOffset = viewOffset + localOffset
        return this.#scrollToPage(Math.floor(containerOffset / this.size + 0.01), reason)
    }
    // Stop the in-flight push turn: 'visual' rests the views where they are on
    // screen, 'abort' leaves the offset for the caller to set.
    #interruptScrollAnim(mode) {
        const anim = this.#activeScrollAnim
        if (!anim) return null
        this.#activeScrollAnim = null
        anim.interruptId = ++this.#slideTurnId
        anim.interruptGen = this.#scrollGen
        const x = anim.interrupt(mode)
        // A vertical turn rests at a translateX, which a drag or the next turn continues from.
        if (this.#vertical && !this.scrolled) this.#dragTranslateX = x
        this.#isAnimating = false
        this.#bgAnimContext = null
        return anim
    }
    // A turn in flight goes to an offset of the layout it started in. Before
    // that layout changes, land it, so that its page is the one kept. A slide
    // or curl plays on over the page, and leaves it where it is by then.
    #landTurn() {
        if (this.scrolled) return
        if (this.#vtDrag) this.#rejectLayeredGesture(this.#touchState)
        const held = this.#heldTurn
        const turn = this.#interruptScrollAnim('abort')
            ?? this.#vtProgrammatic ?? this.#vtFinishing ?? held
        if (!turn || turn.landed) return
        turn.landed = true
        if (turn === held) {
            const offset = this.#getViewOffset(held.index) + held.offset
            turn.targetOffset = this.#rtl ? -offset : offset
        }
        // The page's new size can reach past the end of the old strip
        this.#container.style.setProperty('--_last-page-padding', `${this.size}px`)
        this.containerPosition = turn.targetOffset
        this.#afterScroll(turn.reason)
    }
    // Finish a push turn that a touch took over and let go of without
    // dragging it anywhere.
    #resumeInterruptedTurn() {
        const target = this.#interruptedSnapTarget
        if (target == null) return false
        this.#interruptedSnapTarget = null
        this.#scrollTo(target, 'snap')
        return true
    }
    #trackScrollAnim(anim, id, offset, reason) {
        const { size } = this
        anim.reason = reason
        this.#activeScrollAnim = anim
        return anim.promise.then(interrupted => {
            // The animation put the scroll offset where it landed.
            this.#syncOuter()
            if (this.#activeScrollAnim === anim) this.#activeScrollAnim = null
            if (interrupted || id !== this.#slideTurnId) return
            this.#isAnimating = false
            this.#bgAnimContext = null
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
        })
    }
    async #scrollTo(offset, reason, smooth) {
        this.#flushRelocate()
        const { size } = this
        const animate = (reason === 'snap' || smooth)
            && this.hasAttribute('animated') && !this.hasAttribute('eink')
        if (this.#activeScrollAnim) {
            // The in-flight turn owns the offset until it lands, so a section
            // resizing mid-slide doesn't re-anchor it back to where it began.
            // A newer turn takes it over from where it is on screen.
            if (!animate && reason === 'anchor') return
            this.#interruptScrollAnim(animate ? 'visual' : 'abort')
        }
        // Any other scroll supersedes a turn a touch froze.
        this.#interruptedSnapTarget = null
        const gen = ++this.#scrollGen
        // Near-equality, not exact: on fractional device-pixel-ratio screens
        // (e.g. 2.75) the container scroll rests a sub-pixel off the page
        // offset, and an exact check made every same-page settle miss this
        // short-circuit and run a full animation — with the layered turn
        // styles, a visible full-page view-transition flash on every
        // vertical toolbar-toggle swipe.
        if (Math.abs(this.containerPosition - offset) < 1) {
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            // A released drag that stays on the same page settles back to rest.
            if (this.#vertical && !this.scrolled) this.#settleDrag()
            this.#afterScroll(reason)
            return
        }
        // FIXME: vertical-rl only, not -lr
        if (this.scrolled && this.#vertical) offset = -offset
        if (animate) {
            // Layered turn styles: snapshot the outgoing page and animate it
            // over the live, stationary incoming page (readest#555). Works
            // for every writing mode since the snapshot is axis-agnostic —
            // but only for actual page changes: a sub-page settle must not
            // snapshot and re-slide the page it is already resting on.
            const turning = Math.abs(offset - this.containerPosition) > size / 2
            const layered = !this.scrolled && turning ? this.#layeredTurn : null
            if (layered) return this.#viewTransitionTurn(offset, reason, layered)
            const startPosition = this.containerPosition
            this.#isAnimating = true
            // Vertical paginated books page along scrollTop but read
            // horizontally, so a scroll-axis slide would move perpendicular to
            // the page turn. Run the two-phase horizontal slide instead:
            // vertical-rl turns forward exit to the right (page progression),
            // vertical-lr to the left (readest#624).
            if (!this.scrolled && this.#vertical) {
                this.#bgAnimContext = null
                // Oversized sections would composite as one giant layer to
                // animate the transform (the freeze rafAnimateScroll exists to
                // avoid), and a native scroll animation cannot move
                // horizontally here, so swap instantly.
                if (!this.hasAttribute('gpu-composite')
                    && this.#renderedViewSize > RAF_ANIMATE_SCROLL_THRESHOLD) {
                    this.#isAnimating = false
                    this.#settleDrag(true)
                    this.containerPosition = offset
                    this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
                    this.#afterScroll(reason)
                    return
                }
                const id = ++this.#slideTurnId
                const forward = offset > startPosition
                const exitSign = (this.#rtl ? 1 : -1) * (forward ? 1 : -1)
                const width = this.#container.getBoundingClientRect().width
                // Continue from a finger drag already in progress.
                const dragStartX = this.#dragTranslateX
                this.#dragTranslateX = 0
                const anim = slideTurnAnimation(
                    this.#container, this.scrollProp, offset, exitSign, width, 300,
                    () => id !== this.#slideTurnId,
                    // Reposition the background segments for the new scroll
                    // offset while both pages are off-screen.
                    () => {
                        this.#replaceBackground()
                        this.#syncOuter()
                    },
                    dragStartX,
                    [this.#outerMoving],
                )
                return this.#trackScrollAnim(anim, id, offset, reason)
            }
            const id = ++this.#slideTurnId
            // Snapshot the invariant paint inputs once; every per-frame
            // #replaceBackground below reuses this instead of forcing a fresh
            // style+layout read each frame (readest#4785).
            this.#bgAnimContext = this.scrolled ? null : this.#computePaginatedBgContext()
            // For a large section the CSS-transform animation blocks the UI while
            // Blink composites the oversized layer; animate the native scroll
            // offset instead (incremental/tiled, like a swipe), keeping the
            // per-page backgrounds synced each frame. Hosts that composite large
            // layers without that freeze (Apple WebKit, via the gpu-composite
            // opt-in) skip this main-thread fallback and keep the smooth GPU
            // cssAnimateScroll path even for large sections (readest#4768).
            if (!this.hasAttribute('gpu-composite')
                && this.#renderedViewSize > RAF_ANIMATE_SCROLL_THRESHOLD) {
                const anim = startRafAnimateScroll(startPosition, offset, 300, easeOutQuad, x => {
                    this.containerPosition = x
                    if (!this.scrolled) this.#replaceBackground()
                })
                return this.#trackScrollAnim(anim, id, offset, reason)
            }
            // Slide the per-view backgrounds in lockstep with the content. The
            // content animates via a transform on each view; we re-sync the
            // backgrounds to that animated offset every frame so each page's
            // colour stays glued to its content as it slides. Pre-setting the
            // destination instead made the outgoing page lose its background the
            // instant the animation started, flashing the wrong colour across
            // the part of the screen it still covered until it slid off.
            if (!this.scrolled) {
                this.#replaceBackground(startPosition)
                const child = this.#container.children[0]
                const syncBackground = () => {
                    if (!this.#isAnimating || id !== this.#slideTurnId) return
                    const transform = child && getComputedStyle(child).transform
                    const tx = transform && transform !== 'none'
                        ? new DOMMatrix(transform)[this.#vertical ? 'm42' : 'm41'] : 0
                    this.#replaceBackground(startPosition - tx)
                    requestAnimationFrame(syncBackground)
                }
                requestAnimationFrame(syncBackground)
            }
            // Use GPU-accelerated scroll animation for smoother experience on high refresh rate screens
            const anim = startCssAnimateScroll(
                this.#container,
                this.scrollProp,
                startPosition,
                offset,
                300,
                [this.#outerMoving],
                {
                    // Re-apply a clamped offset only while no newer turn has
                    // taken over since.
                    shouldReapplyClamp: interrupted => interrupted
                        ? this.#slideTurnId === anim.interruptId && this.#scrollGen === anim.interruptGen
                        : this.#slideTurnId === id && this.#scrollGen === gen,
                },
            )
            return this.#trackScrollAnim(anim, id, offset, reason)
        } else {
            if (this.#vertical && !this.scrolled) this.#settleDrag(true)
            this.containerPosition = offset
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            if (reason === 'page' && !this.scrolled) {
                // Show the turned page before measuring it: the visible
                // range, its CFI and the host's relocate handlers change
                // nothing on it. The container's scroll event must not
                // measure it meanwhile.
                this.#replaceBackground()
                this.#relocatedAt = this.containerPosition
                this.#turnRelocate = reason
                const turn = this.#turn
                requestAnimationFrame(() => {
                    if (turn === this.#turn) this.#turnShown = true
                })
                await yieldToFrame()
                // A turn that came in since sends its own relocate
                if (turn === this.#turn) this.#flushRelocate()
                return
            }
            this.#afterScroll(reason)
        }
    }
    // Runs a page turn's relocate now if it is still waiting for the turned
    // page to paint: what re-anchors or scrolls next needs its anchor.
    #flushRelocate() {
        const reason = this.#turnRelocate
        if (reason == null) return
        this.#turnRelocate = null
        this.#afterScroll(reason)
    }
    // Turn the page with a View Transitions snapshot (readest#555): the live
    // content jumps to the destination inside the transition callback, then
    // the rasterized outgoing page slides away or curls open ON TOP of it, so
    // the incoming page stays perfectly still underneath (Apple Books style).
    // Forward turns move the old snapshot out; backward turns bring the new
    // snapshot in over the still page. The choreography is selected with
    // classes on the document root, where the ::view-transition pseudo tree
    // lives.
    async #viewTransitionTurn(offset, reason, style) {
        // A layered transition has exclusive ownership of the document-level
        // pseudo tree. Ignore overlapping navigation until its lifecycle has
        // reached cleanup; otherwise the newer generation strands the older
        // turn before it can dispatch `finished`.
        if (this.#vtDrag || this.#vtFinishing || this.#vtProgrammatic) return
        // An accepted keyboard/tap turn owns navigation for the remainder of
        // any finger that is still down. Permanently reject a pending arena
        // candidate so its later move cannot reuse the pre-turn start point
        // and launch a second layered turn after this transition finishes.
        if (this.#touchState?.active) this.#rejectLayeredGesture(this.#touchState)
        const { size } = this
        const startPosition = this.containerPosition
        // RTL horizontal scroll coordinates are negative; compare magnitudes.
        const forward = Math.abs(offset) > Math.abs(startPosition)
        const id = ++this.#slideTurnId
        this.#isAnimating = true
        this.#settleDrag(true)
        this.#vtSetup(style, forward)
        const active = { targetOffset: offset, reason }
        const transition = document.startViewTransition(() => {
            if (!active.landed) this.containerPosition = offset
            if (!this.scrolled) {
                this.#bgAnimContext = null
                this.#replaceBackground()
            }
        })
        active.transition = transition
        this.#vtProgrammatic = active
        try {
            try {
                await transition.finished
            } catch {
                // Interrupted or skipped; the newer turn owns the cleanup.
            }
            if (id !== this.#slideTurnId) return
            this.#vtCleanup()
            this.#isAnimating = false
            if (active.landed) return await this.#scrollToAnchor(this.#anchor)
            // A neighbor view finishing its load mid-transition re-anchors the
            // container to the stale pre-turn anchor; re-assert the destination
            // like the push animation does at its end.
            this.containerPosition = offset
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
        } finally {
            if (this.#vtProgrammatic === active) this.#vtProgrammatic = null
        }
    }
    async #scrollToPage(page, reason, smooth) {
        // Negative offsets are an artifact of RTL horizontal scroll
        // coordinates; vertical books page along scrollTop, always positive.
        const offset = this.size * (this.#rtl && !this.#vertical ? -page : page)
        return this.#scrollTo(offset, reason, smooth)
    }
    async scrollToAnchor(anchor, select, smooth) {
        return this.#scrollToAnchor(anchor, select ? 'selection' : 'navigation', smooth)
    }
    // `focus` is `{ from }`, the element that held focus when the navigation
    // began, or null to leave focus alone.
    async #scrollToAnchor(anchor, reason = 'anchor', smooth = false, focus = null) {
        this.#flushRelocate()
        this.#anchor = anchor
        if (anchor === this.#endPage) return this.scrolled
            ? this.#scrollTo(Math.max(0, this.#stripSize - this.size), reason)
            : this.#scrollToPage(this.#renderedPages - 1, reason)
        const rects = uncollapse(anchor)?.getClientRects?.()
        // if anchor is an element or a range
        if (rects) {
            const rect = pageRect(rects)
            // An anchor can have no client rects at all: a range over content
            // that is entirely absolutely positioned (e.g. a Duokan fullscreen
            // cover pins its only image) has no in-flow boxes. Bailing without
            // scrolling would leave #scrollBounds unseeded, and scrollBy/snap
            // then silently drop every swipe on the page (#5263). Settle on
            // the primary section's start instead.
            if (!rect) return this.scrolled
                ? this.#scrollTo(this.#getViewOffset(this.#primaryIndex), reason)
                : this.#scrollToPage(this.#getPagesBeforeView(this.#primaryIndex), reason)
            await this.#scrollToRect(rect, reason, this.#viewOfAnchor(anchor))
            this.#focusDestination(focus, anchor)
            return
        }
        // if anchor is a fraction
        if (this.scrolled) {
            // In scrolled mode with multi-view, offset to the primary view's position
            const primaryOffset = this.#getViewOffset(this.#primaryIndex)
            const primaryView = this.#primaryView
            const primarySize = primaryView
                ? primaryView.element.getBoundingClientRect()[this.sideProp] : this.#renderedViewSize
            await this.#scrollTo(primaryOffset + anchor * primarySize, reason, smooth)
            this.#focusDestination(focus)
            return
        }
        // In paginated mode, account for pages before the primary section
        const primaryView = this.#primaryView
        if (!primaryView) return
        const pagesBeforePrimary = this.#getPagesBeforeView(this.#primaryIndex)
        const textPages = primaryView.textPages
        // Same as the rect-less bail above: a section that measured zero
        // content pages must still settle so #scrollBounds gets seeded.
        if (!textPages) return this.#scrollToPage(pagesBeforePrimary, reason)
        // textPages is in column units; convert to spread page for scrolling
        const column = this.#textColumn(this.#primaryIndex)
            + primaryView.pageOfText(Math.round(anchor * (textPages - 1)))
        await this.#scrollToPage(Math.floor(column / this.columnCount), reason, smooth)
        this.#focusDestination(focus)
    }
    // Focus the destination of a navigation the user asked for, so keyboard
    // and screen-reader users land there, unless they moved focus somewhere
    // else while it loaded. Without an element or range (a TOC entry for a
    // section's start), the destination is where the target section's
    // visible part starts, even when a short section leaves the viewport's
    // centre to the next one.
    #focusDestination(focus, anchor) {
        if (!focus || (document.activeElement !== focus.from && !this.#bookMayTakeFocus())) return
        let node = anchor?.focus ? anchor : anchor?.startContainer
        if (!node) {
            const view = this.#primaryView
            node = view?.document && this.#getVisibleRangeIn(view,
                this.#getViewOffset(this.#primaryIndex))?.startContainer
        }
        if (node?.nodeType === Node.TEXT_NODE) node = node.parentElement
        if (!node?.focus) return
        // a link or button keeps its place in the tab order and its focus ring
        if (node.tabIndex < 0) {
            node.tabIndex = -1
            node.style.outline = 'none'
        }
        node.focus({ preventScroll: true })
    }
    // Get the pixel offset of a view within the container
    #getViewOffset(index) {
        let offset = 0
        for (const [i, view] of this.#sortedViews) {
            if (i === index) return offset
            offset += view.element.getBoundingClientRect()[this.sideProp]
        }
        return offset
    }
    // Get number of full pages (spreads) before a given view.
    // Uses floor so the view's first column is always on or after
    // the returned page — never rounded past it. The 0.01 tolerance
    // absorbs sub-pixel drift on fractional-DPR devices where
    // getBoundingClientRect() accumulates ~0.0001px errors.
    #getPagesBeforeView(index) {
        return Math.floor(this.#getViewOffset(index) / this.size + 0.01)
    }
    // The page of the strip a view's text starts on: past the blank pages a
    // spine spread property or a jump puts before it, and on the second page
    // of a spread when the view starts beside the end of the one before
    #textColumn(index) {
        const view = this.#views.get(index)
        return Math.round(this.#getViewOffset(index) / (this.size / this.columnCount))
            + (view?.leadPages ?? 0)
    }
    // What is on screen of a view that starts `offset` into the container
    #getVisibleRangeIn(view, offset) {
        const start = this.#renderedStart - offset
        const end = this.#renderedEnd - offset
        const mapRect = this.#getRectMapper(view)
        // Scrolled, the mapper counts text within the top margin as scrolled
        // past. Nothing is when the section starts on screen: take it from its
        // first line, or the place saved is a line or more further on, and
        // reopening there cuts the first line off (readest#9125). Nodes with
        // no box keep their empty rect, which getVisibleRange skips.
        if (this.scrolled && start < 1)
            return getVisibleRange(view.document, -Infinity, end, rect =>
                rect.left || rect.top || rect.width || rect.height ? mapRect(rect) : rect)
        return getVisibleRange(view.document, start, end, mapRect)
    }
    #getVisibleRange() {
        const targetView = this.#primaryView
        if (!targetView?.document) return
        const viewOffset = this.#getViewOffset(this.#primaryIndex)
        if (this.scrolled) {
            // In scrolled mode several sections can share the viewport at a
            // section boundary, and the primary view may even be scrolled out
            // of view. Prefer the view that covers the viewport centre — that
            // is the section the reader is actually reading, so its title is
            // the one to show. Falling back to the first overlapping view (the
            // old behaviour) would report a thin sliver at the top edge, whose
            // chapter title no longer matches the dominant content
            // (readest#4436). Keep that first valid range as a fallback for
            // when no loaded view covers the centre (e.g. at the very top or
            // bottom of the book).
            const center = this.#renderedStart + this.size / 2
            let fallback
            let collapsed
            let loading
            for (const [index, v] of this.#sortedViews) {
                if (!v.document) continue
                const off = this.#getViewOffset(index)
                const vSize = v.element.getBoundingClientRect()[this.sideProp]
                // Skip views entirely outside the viewport
                if (off + vSize <= this.#renderedStart || off >= this.#renderedEnd) continue
                // A view still loading shows nothing yet, but it will
                if (!v.rendered) {
                    loading ??= index
                    continue
                }
                const range = this.#getVisibleRangeIn(v, off)
                if (!range) continue
                const coversCenter = center >= off && center < off + vSize
                // A section with no accepted node in view (an image-only cover
                // whose <svg>/<img> is clipped by the viewport, a text-less
                // background page) collapses onto <body>. Prefer any view with
                // real content, but keep the collapsed range as a last resort:
                // dropping it left an image-only cover with no relocate at all
                // on open, so the host never got a location to record or sync
                // reading progress from. Paginated mode relocates on the same
                // collapsed range.
                if (range.collapsed) {
                    if (!collapsed || coversCenter) collapsed = { range, index }
                    continue
                }
                if (coversCenter) return { range, index }
                fallback ??= { range, index }
            }
            return fallback ?? (loading != null ? { index: loading } : collapsed)
        }
        if (!targetView.rendered) return { index: this.#primaryIndex }
        const range = this.#getVisibleRangeIn(targetView, viewOffset)
        return range ? { range, index: this.#primaryIndex } : undefined
    }
    // The anchor as a place that holds whichever section is the primary one: a
    // fraction counts in the primary one, so take what is on screen of it.
    #anchorInView() {
        if (typeof this.#anchor !== 'number') return this.#anchor
        const range = this.#getVisibleRange()?.range
        return range?.collapsed ? null : range
    }
    // Whether the current Range anchor starts inside the visible range.
    // Fraction and Element anchors are never considered visible, so they
    // keep being replaced by the visible range as before.
    #anchorIsVisible(range) {
        const anchor = this.#anchor
        if (!anchor?.startContainer) return false
        const node = anchor.startContainer
        // comparePoint throws for a node rooted outside the range's document,
        // i.e. an anchor in another section or in a torn-down document.
        if (!node.isConnected || node.ownerDocument !== range.startContainer.ownerDocument)
            return false
        try {
            return range.comparePoint(node, anchor.startOffset) === 0
        } catch {
            // The anchored text node has been shortened since (IndexSizeError).
            return false
        }
    }
    // Determine which view is primary based on scroll position
    #detectPrimaryView() {
        if (this.#views.size <= 1) return
        const index = this.#viewAt(this.#renderedStart)
        if (index == null || index === this.#primaryIndex) return
        this.#primaryIndex = index
        this.#syncA11y()
        this.#trimDistantViews()
        this.#replaceBackground()
        this.#fillPromise = this.#preloadNext()
    }
    // The loaded view a position falls in
    #viewAt(start) {
        let offset = 0
        for (const [index, view] of this.#sortedViews) {
            const viewSize = view.element.getBoundingClientRect()[this.sideProp]
            if (start < offset + viewSize - 1) return index
            offset += viewSize
        }
    }
    // Preload backward when fewer than minPages behind, mirroring the
    // forward buffer so scrolling up never dead-ends at the top with the
    // previous section unloaded (readest/readest#4112). The
    // #loadAdjacentSection scroll compensation keeps the viewport
    // anchored as the section is inserted above.
    #preloadBehind() {
        if (this.scrolled && !this.noPreload && !this.noContinuousScroll
            && !this.#filling && !this.#stabilizing && !this.#fingerScrolls) {
            const minPages = 5
            const pagesBehind = this.size > 0
                ? Math.floor(this.#renderedStart / this.size)
                : 0
            if (pagesBehind < minPages) {
                const sorted = this.#sortedViews
                const firstIndex = sorted[0]?.[0]
                if (firstIndex != null) {
                    const prevIdx = this.#adjacentIndex(-1, firstIndex)
                    if (prevIdx != null && !this.#views.has(prevIdx) && this.#isSameDirection(prevIdx)) {
                        this.#filling = true
                        this.#fillPromise = this.#loadAdjacentSection(prevIdx, { preload: true })
                            .finally(() => this.#endFill())
                    }
                }
            }
        }
    }
    // `samePages`: no section loaded shows within two pages of the one in view,
    // so the pictures a host keeps of those pages still match them (readest#9719)
    #endFill() {
        const samePages = !this.#loadedNearby
        this.#filling = this.#loadedNearby = false
        this.dispatchEvent(new CustomEvent('stabilized', { detail: { samePages } }))
    }
    // Pre-load adjacent sections from the current primary so the
    // next/prev sections are ready when the user paginates.
    // Does NOT re-scroll to avoid fighting with the user's current
    // scroll position.
    async #preloadNext() {
        if (this.noPreload || this.noContinuousScroll) return
        const count = this.#goToCount
        this.#filling = true
        try {
            const { size } = this
            const minPages = 5
            const maxSections = 8
            // Load forward sections until we have enough pages ahead
            let iterations = 0
            while (this.#views.size < maxSections && iterations < maxSections) {
                iterations++
                const pagesAhead = size > 0
                    ? Math.floor((this.#renderedViewSize - this.#renderedEnd) / size)
                    : 0
                if (pagesAhead >= minPages) break
                const sorted = this.#sortedViews
                const lastIndex = sorted[sorted.length - 1]?.[0]
                if (lastIndex == null) break
                const nextIdx = this.#adjacentIndex(1, lastIndex)
                if (nextIdx == null) break
                // Stop preloading at writing-mode boundaries
                if (!this.#isSameDirection(nextIdx)) break
                await this.#loadAdjacentSection(nextIdx, { preload: true })
                if (!this.#views.has(nextIdx)) break
            }
            // Wait a frame so ResizeObserver callbacks fire while
            // #filling is still true, preventing onExpand from
            // re-scrolling to a stale anchor position.
            await new Promise(r => requestAnimationFrame(r))
        } finally {
            this.#endFill()
        }
        // The turn into another section that started this preload couldn't
        // start the load of the one before (#afterScroll skips it while
        // #filling): with sections a page long, every turn back is such a
        // turn (readest#8887)
        this.#startPreloadPrev(count)
    }
    // Paginated, the section before the views loaded, once the page in view
    // is fewer than 5 pages from their start: turning back into it is then a
    // page turn rather than a navigation, as scrolling up is in scrolled mode
    // (readest#8748)
    #prevToPreload() {
        if (this.scrolled || this.noPreload || this.noContinuousScroll || !this.size
            || this.#renderedStart >= this.size * 5) return null
        const first = this.#sortedViews[0]?.[0]
        const index = first == null ? null : this.#adjacentIndex(-1, first)
        return index != null && this.#isSameDirection(index)
            && this.#failedPrev.get(index) !== this.#goToCount ? index : null
    }
    // Sections that failed to load before the page, by the jump they failed
    // for: tried again on the next jump, not on every turn
    #failedPrev = new Map()
    // The #preloadPrev a turn started, with the jump it runs for: one at a
    // time, as two would load the same sections
    #prevPreload = null
    // Still running for the current jump: a turn back waits for it
    get #prevPreloading() {
        const preload = this.#prevPreload
        return preload?.count === this.#goToCount ? preload.promise : null
    }
    #startPreloadPrev(count = this.#goToCount) {
        if (count !== this.#goToCount || this.#prevPreloading || this.#filling
            || this.#stabilizing || this.#prevToPreload() == null) return
        this.#filling = true
        const promise = this.#preloadPrev(count).finally(() => {
            if (this.#prevPreload?.promise === promise) this.#prevPreload = null
            this.#endFill()
        })
        this.#prevPreload = { count, promise }
        this.#fillPromise = promise
    }
    // `count`: the #goToCount it runs for; a jump since has its own place.
    // A section split as it loads can turn out to end in empty chunks: go on
    // to the one before them.
    async #preloadPrev(count = this.#goToCount) {
        for (let index, tried; count === this.#goToCount
            && (index = this.#prevToPreload()) != null && index !== tried;) {
            tried = index
            await this.#loadAdjacentSection(index, { keepPage: true, count })
        }
    }
    // Whether the first page of a spread is blank only until the section before
    // loads. The place saved on it would be that of its second page.
    #hasPageToLoad(spread) {
        return spread === 0 && this.columnCount > 1
            && !!this.#sortedViews[0]?.[1].leadPages && this.#prevToPreload() != null
    }
    // For a turn back past the views loaded, the sections that fill the spread
    // before the page, loaded without moving it. A jump into the last of them
    // would start a spread there, beside the page the turn leaves.
    async #loadSpreadBefore() {
        const count = this.#goToCount
        for (let index, tried; count === this.#goToCount
            && (this.#currentPage < 1 || this.#hasPageToLoad(this.#currentPage - 1))
            && (index = this.#prevToPreload()) != null && index !== tried;) {
            tried = index
            await this.#loadAdjacentSection(index, { needed: true, keepPage: true, count })
            const view = this.#views.get(index)
            if (view) await this.#untilLaidOut(view)
        }
    }
    #anchoredHere() {
        return this.#anchorRelocatedAt != null
            && Math.abs(this.containerPosition - this.#anchorRelocatedAt) < 1
    }
    // `place`: the anchor to keep, rather than take the page's start for it
    #afterScroll(reason, place = null) {
        // A section's first display relocates once its page is painted (#display)
        if (this.#revealing) {
            this.#turnRelocate = reason
            // The focus the display gives its destination is checked against
            // this page, not the one before the jump (focusin)
            this.#visibleRangeAt = this.#focusPosition
            return
        }
        this.#relocatedAt = this.#anchorRelocatedAt = null
        // Off screen, focus must not scroll to what it holds
        this.#endPage.inert = !this.scrolled && !this.#onEndPage
        if (this.#onEndPage) {
            this.#anchor = this.#endPage
            this.#relocatedAt = this.containerPosition
            this.#replaceBackground()
            if (this.#located) this.dispatchEvent(new CustomEvent('relocate',
                { detail: { ...this.#located, reason } }))
            return
        }
        // In multi-view, detect which section is primary
        if (this.#views.size > 1) {
            if (reason !== 'anchor' && reason !== 'navigation') this.#detectPrimaryView()
            // Scrolling can bring a previously off-screen view into the
            // viewport (e.g. the next section's first column joining the
            // current section's last column in a dual-page spread) without
            // changing which view is primary. Re-sync a11y attributes so
            // a newly visible view stops being aria-hidden. A jump needs it
            // too: it picks the primary view before the strip moves there.
            this.#syncA11y()
        }
        this.#startPreloadPrev()
        const { range, index: visibleIndex } = this.#getVisibleRange() || {}
        if (!range) {
            // A turn or scroll can outrun a section's load onto its blank
            // placeholder: relocate once it renders. Paginated, keep the
            // reader at its start for any re-anchoring, as a navigation would.
            if (visibleIndex != null) {
                this.#pendingRelocate ??= { reason }
                if (!this.scrolled && reason !== 'selection'
                    && reason !== 'navigation' && reason !== 'anchor') this.#anchor = 0
            }
            return
        }
        this.#pendingRelocate = null
        this.#lastVisibleRange = range
        this.#visibleRangeAt = this.#focusPosition
        // Anchor and navigation relocates skip primary detection, which the
        // debounced scroll listener still provides.
        if (reason !== 'anchor' && reason !== 'navigation')
            this.#relocatedAt = this.containerPosition
        else this.#anchorRelocatedAt = this.containerPosition
        // don't set new anchor if relocation was to scroll to anchor
        if (reason === 'selection' || reason === 'navigation' || reason === 'anchor')
            this.#anchoredAt = this.containerPosition
        // The scroll that re-anchoring itself performs (a resize re-render)
        // lands here through the debounced container scroll listener. Taking
        // the reflowed page's visible range as the new anchor then moves the
        // anchor to that page's start, which precedes the old anchor whenever
        // the two layouts' page boundaries differ, so the next resize back
        // settles one page earlier every time (readest#5808). A container
        // scroll that keeps the anchor on the page is not a navigation away
        // from it: keep the anchor.
        else if (place) this.#anchor = place
        else if (reason !== 'container-scroll' || !this.#anchorIsVisible(range)) {
            // A page with no text and no whole element on it (inside a tall
            // block, or the sliver one a hair wider than the page leaves) has
            // a range collapsed onto the section's start, and re-anchoring on
            // that goes back to the first page (readest#8764). Hold the page
            // by its place in the section, as #scrollToAnchor reads a fraction.
            if (range.collapsed && !this.scrolled) {
                const view = this.#primaryView
                const page = view.textPageOf(this.#renderedPage * this.columnCount
                    - this.#textColumn(this.#primaryIndex))
                this.#anchor = view.textPages > 1
                    ? Math.max(0, Math.min(1, page / (view.textPages - 1))) : 0
            } else this.#anchor = this.#turnedTo = range
        }
        // A fraction is elsewhere in a section that grew: take the text there.
        const text = typeof this.#anchor === 'number' ? range : this.#anchor
        const owner = this.scrolled && !text.collapsed ? this.#viewOfAnchor(text) : null
        this.#textInView = owner && {
            view: owner.view, text, at: this.#textAt(text),
            from: this.#renderedStart - this.#getViewOffset(owner.index),
        }

        const index = visibleIndex ?? this.#primaryIndex
        const primaryView = this.#primaryView
        const detail = { reason, range, index }
        if (this.scrolled) {
            // The relocated index may differ from #primaryIndex (the centre of
            // the viewport can sit in a different view than its top edge), so
            // size the fraction against the relocated view to keep it in sync.
            const indexView = this.#views.get(index) ?? primaryView
            const primaryOffset = this.#getViewOffset(index)
            const primarySize = indexView
                ? indexView.element.getBoundingClientRect()[this.sideProp] : this.#renderedViewSize
            detail.fraction = primarySize > 0
                ? Math.max(0, Math.min(1, (this.#renderedStart - primaryOffset) / primarySize)) : 0
        } else if (this.#renderedPages > 0 && primaryView) {
            this.#header.style.visibility = this.#renderedPage > 0 ? 'visible' : 'hidden'
            const { localPage, fraction, size } = this.#pageFraction(index, primaryView)
            detail.fraction = fraction
            detail.size = size
            if (reason === 'container-scroll' && localPage === 0) return
        }
        // Update per-column backgrounds for the current scroll position
        if (!this.scrolled) this.#replaceBackground()
        this.#located = this.#inSection(detail)
        this.dispatchEvent(new CustomEvent('relocate', { detail: this.#located }))
    }
    // Where the page on screen starts in a view's text, and how much of it
    // the page holds
    #pageFraction(index, view) {
        // page is in spread units, text pages are in column units
        const localPage = this.#renderedPage - this.#getPagesBeforeView(index)
        const textPage = view.textPageOf(this.#renderedPage * this.columnCount
            - this.#textColumn(index))
        const { textPages } = view
        return {
            localPage,
            fraction: textPages > 0 ? Math.max(0, Math.min(1, textPage / textPages)) : 0,
            size: textPages > 0 ? this.columnCount / textPages : 1,
        }
    }
    // Report a chunk's position as a position in its whole section
    #inSection(detail) {
        const { spine, chunk, count } = this.#units[detail.index] ?? {}
        if (count > 1) {
            const split = this.#splits.get(spine)
            detail.fraction = split ? split.fraction(chunk, detail.fraction ?? 0)
                : (chunk + (detail.fraction ?? 0)) / count
            if (detail.size != null) detail.size /= count
        }
        detail.index = spine ?? detail.index
        return detail
    }
    // What relocate would report for the page on screen, without its side
    // effects, and the page, pages and atEnd the getters will read once its
    // view is primary. A page preview shows them in the host's page chrome.
    #previewLocation() {
        const index = this.#viewAt(this.#renderedStart)
        const view = this.#views.get(index)
        if (!view?.document || !view.rendered) return null
        const viewOffset = this.#getViewOffset(index)
        const start = this.#renderedStart - viewOffset
        const end = start + this.size
        const range = getVisibleRange(view.document, start, end, this.#getRectMapper(view))
        if (!range) return null
        const { fraction, size } = this.#pageFraction(index, view)
        const viewSize = view.element.getBoundingClientRect()[this.sideProp]
        return {
            ...this.#inSection({ range, index, fraction, size }),
            page: Math.floor(((start + end) / 2) / this.size),
            pages: Math.round(viewSize / this.size),
            atEnd: this.atLastPage,
        }
    }
    // A jump that lays out its section alone starts a spread at its target.
    // A section starts beside the end of the one before, so which of its pages
    // pair up depends on the sections laid out before it. A place is saved as
    // where its spread starts, and reopens on that spread only if the jump
    // starts one there (readest#9160). The section before takes the blank
    // pages this leaves once it loads (#endColumns). Not where the pairing is
    // known without the sections before: in the book's first section, one
    // after a `center` section, or one with a spine spread property.
    #startSpreadAtTarget(index, anchor) {
        const count = this.columnCount
        const view = this.#views.get(index)
        if (this.scrolled || count < 2 || !view || this.#views.size > 1
            || this.noPreload || this.noContinuousScroll
            || !this.#pairsFreely(index)) return
        view.spreadTarget = anchor
        this.#startSpreadAt(index, anchor)
    }
    // Whether which of its pages pair up depends on the sections before it
    #pairsFreely(index) {
        const prev = this.#adjacentIndex(-1, index)
        return prev != null && this.sections[prev].pageSpread !== 'center'
            && !this.#viewSpread(index).pageSpread
    }
    // The page of a spread (0 the first) that `anchor` is on in a view, or
    // null where it has no box
    #sideOf(index, anchor) {
        const rects = uncollapse(anchor)?.getClientRects?.()
        const rect = rects && pageRect(rects)
        if (!rect) return null
        const columnOf = offset => Math.floor(offset / (this.size / this.columnCount) + 0.01)
        return (columnOf(this.#getViewOffset(index))
            + columnOf(this.#getRectMapper(this.#views.get(index))(rect).left)) % this.columnCount
    }
    // Turn the spreads by the pages between the one `anchor` is on and the
    // first of its spread, in the sections already loaded before it too
    #startSpreadAt(index, anchor) {
        const count = this.columnCount
        const side = this.#sideOf(index, anchor)
        if (!side) return
        const turned = column => (column + count - side) % count
        this.#textSides.set(index, turned(this.#views.get(index).textSide))
        for (const [i, column] of this.#endColumns) this.#endColumns.set(i, turned(column))
        for (const [i, each] of this.#sortedViews) if (i <= index) each.expand()
    }
    // `count` is the jump's #goToCount: a jump made since goes where it was asked to
    async #display(promise, count) {
        this.#stabilizing = true
        this.#container.style.opacity = '0'
        const { index, src, data, anchor, onLoad, select, focus } = await promise
        if (count !== this.#goToCount) {
            if (src) this.sections[index]?.unload?.()
            return
        }
        this.#primaryIndex = index
        this.#syncA11y()
        const hasFocus = this.#primaryView?.document?.hasFocus()
        if (src) {
            const view = this.#createView(index)
            const afterLoad = doc => {
                if (doc.head) {
                    const $styleBefore = doc.createElement('style')
                    doc.head.prepend($styleBefore)
                    const $style = doc.createElement('style')
                    doc.head.append($style)
                    this.sections[index].spineProperties?.forEach(
                        prop => doc.documentElement.setAttribute('data-' + prop, ''))
                    this.#styleMap.set(doc, [$styleBefore, $style])
                }
                return onLoad?.({ doc, index })
            }
            const beforeRender = this.#beforeRender.bind(this)
            await view.load(src, data, afterLoad, beforeRender)
            if (this.#views.get(index) !== view) return
            if (!view.document?.documentElement || !view.document.body) {
                this.#destroyView(index)
                this.#primaryIndex = this.#sortedViews[0]?.[0] ?? -1
                this.#container.style.opacity = '1'
                this.#stabilizing = false
                this.dispatchEvent(new Event('stabilized'))
                return
            }
            // Cache direction for future preload boundary checks
            if (view.document) {
                const dir = getDirection(view.document)
                this.#directionCache.set(index, dir.vertical)
            }
            this.dispatchEvent(new CustomEvent('create-overlayer', {
                detail: {
                    doc: view.document, index: this.#spineOf(index),
                    attach: overlayer => view.overlayer = overlayer,
                },
            }))
        }
        const primaryView = this.#primaryView
        const resolvedAnchor = (typeof anchor === 'function'
            ? anchor(primaryView?.document) : anchor) ?? 0
        if (src) this.#startSpreadAtTarget(index, resolvedAnchor)
        // Scrolled, load the previous section first, so the user can scroll
        // backward into it immediately. Paginated, it loads once the page is
        // shown (#preloadPrev): before that, it would take the first page of a
        // spread that a section shorter than one starts (readest#9160)
        if (this.scrolled && !this.noPreload && !this.noContinuousScroll && primaryView) {
            const sorted = this.#sortedViews
            const firstIndex = sorted[0]?.[0]
            if (firstIndex != null) {
                const prevIdx = this.#adjacentIndex(-1, firstIndex)
                if (prevIdx != null && this.#isSameDirection(prevIdx)) {
                    await this.#loadAdjacentSection(prevIdx, { needed: true })
                }
            }
        }
        if (count !== this.#goToCount) return
        // Show the page before measuring it, as a page turn does: the visible
        // range, its CFI and the host's relocate handlers change nothing on
        // it, and they take a few hundred ms on a Kindle.
        this.#revealing = true
        try {
            await this.#scrollToAnchor(resolvedAnchor, select ? 'selection' : 'navigation', false, focus)
        } finally {
            this.#revealing = false
        }
        if (hasFocus && this.#bookMayTakeFocus()) this.focusView()
        // Reveal content now that primary section is positioned
        if (!this.scrolled && this.#turnRelocate != null) this.#replaceBackground()
        this.#container.style.opacity = '1'
        if (this.#turnRelocate != null) {
            await yieldToFrame()
            // (a navigation meanwhile has run it already)
            this.#flushRelocate()
            // a later jump took over while the page painted: it goes on from here
            if (count !== this.#goToCount) return
        }
        this.#rendered = true
        this.dispatchEvent(new Event('stabilized'))
        // Load remaining adjacent sections progressively (non-blocking).
        // In scrolled mode, skip reanchor — browser scroll anchoring
        // preserves position when content is added above/below.
        this.#fillAfterJump(count, { reanchor: !this.scrolled })
    }
    #fillAfterJump(count, options) {
        if (count !== this.#goToCount) return
        // The strip is ready to scroll. Report the reader's position even
        // while the next chapter loads. Paginated layout still has to settle.
        if (this.scrolled) {
            this.#stabilizing = false
            // The reader can have scrolled on while the previous chapter
            // loaded. If not, prepending it can have shifted the strip since
            // the navigation reported this same spot.
            if (options.moved?.()) this.#afterScroll('scroll')
            else this.#anchoredAt = this.containerPosition
        }
        this.#fillPromise = this.#fillVisibleArea(options)
        this.#fillPromise.then(() => {
            // A previous jump's fill can finish during the next one. Its
            // scroll events must not replace the new jump's anchor.
            if (count === this.#goToCount) this.#stabilizing = false
        })
    }
    // A background load's next step waits for the frame on screen to be
    // painted and for a page preview to end, unless a turn waits for the load.
    // It does not wait for page turns to stop: a reader turning pages faster
    // than a section loads would reach its turn with the load not started,
    // and that turn would wait for all of it (about 4 s on a Kindle).
    async #whenFreeToLoad() {
        await yieldToFrame()
        while (!this.#turnsWaiting && this.#pagePreview) {
            this.#hurry ??= new Promise(resolve => { this.#wakeIdle = resolve })
            await Promise.race([this.#pagePreview, this.#hurry])
            await yieldToFrame()
        }
    }
    // Load an adjacent section without changing primary index. It starts
    // once the frame on screen is painted, and lets input in between preparing
    // the section and building its view: where nothing a load awaits yields to
    // the event loop (Readest Lite), the host's content transforms and the
    // document build each run as one task, up to a second on a Kindle, and a
    // page turn that came in waited for them. A preload for the pages ahead
    // (`preload`) also waits each time for a page preview to end. A section
    // the reader's position needs (`needed`) loads right away. `keepPage`:
    // paginated, a section before the views loaded that goes in without
    // moving the page in view (#preloadPrev), for the jump `count`. A page
    // turn waiting for the loads tries again as each one settles.
    #loadAdjacentSection(index, options) {
        if (this.#views.has(index) || !this.#canGoToIndex(index)) return Promise.resolve()
        const loading = this.#loadingSections
        loading.push(index)
        return this.#loadAdjacent(index, options).finally(() => {
            loading.splice(loading.indexOf(index), 1)
            // Not while another load of the section runs: this one can have
            // left the section to it, whose view hasn't rendered yet
            if (loading.includes(index)) return
            const settle = this.#settleLoad
            this.#loadSettled = this.#settleLoad = null
            settle?.()
        })
    }
    // The fill a turn past the loaded views waits for, as it can be loading
    // the section the turn heads into. None while it loads a section on the
    // other side, which it finishes before it gets to that one: a turn back
    // would wait for a slow next section (readest#8857).
    #fillToWaitFor(dir) {
        const sorted = this.#sortedViews
        const edge = (dir < 0 ? sorted[0] : sorted.at(-1))?.[0] ?? this.#primaryIndex
        if (this.#loadingSections.some(index => (index - edge) * dir < 0)) return null
        // Back, also the load of the sections before the page that the fill
        // starts as it ends (#preloadNext), or that runs on past it
        return dir < 0 ? this.#fillPromise?.then(() => this.#prevPreloading) : this.#fillPromise
    }
    async #loadAdjacent(index,
        { needed = false, preload = false, keepPage = false, count = this.#goToCount } = {}) {
        // A navigation while it waited may have moved away from the section
        const wanted = () => !this.#views.has(index)
            && [-1, 1].some(dir => this.#views.has(this.#adjacentIndex(dir, index)))
        const pause = () => preload ? this.#whenFreeToLoad() : yieldToFrame()
        if (!needed) {
            await pause()
            if (!wanted()) return
        }
        const unit = this.#units[index]
        if (unit?.count > 1) await this.#splitSection(unit.spine)
        const section = this.sections[index]
        if (!section || section.linear === 'no') return
        let startBefore = 0
        try {
            const src = await section.load()
            const data = await section.loadContent?.()
            if (!needed) {
                await pause()
                if (!wanted()) {
                    section.unload?.()
                    return
                }
            }
            // Between turns: a turn or a drag moves the page from where it was
            if (keepPage) {
                // It ends beside where the text after it starts, which isn't
                // known while another load still lays that section out
                const next = this.#sortedViews[0]?.[1]
                if (next) await this.#untilLaidOut(next)
                await this.#whenIdle()
            }
            // A jump while the section loaded can leave it apart from the
            // views now loaded. Joined on anyway, it would hide the sections
            // between them (readest/readest#7883). Until the jump's target
            // loads, no views are left at all.
            const sorted = this.#sortedViews
            const firstIndex = sorted[0]?.[0]
            if (firstIndex == null || index !== this.#adjacentIndex(-1, firstIndex)
                && index !== this.#adjacentIndex(1, sorted.at(-1)[0])
                // Still the one to load before them, with no jump since
                || keepPage && (count !== this.#goToCount || this.#prevToPreload() !== index)) {
                section.unload?.()
                return
            }
            // Detect a prepend: a section being inserted *above* every currently
            // loaded view in scrolled mode. The browser suppresses scroll
            // anchoring while scrollTop is 0, so the inserted section would push
            // the visible content down and the viewport would drift into the
            // previous section (readest/readest#4112). Capture the scroll position
            // before the insertion so it can be restored once the view renders.
            const isPrepend = this.scrolled && firstIndex != null && index < firstIndex
            // A finger went down since: it loads again once the page rests
            const held = () => preload && isPrepend && this.#fingerScrolls
            if (held()) {
                section.unload?.()
                return
            }
            startBefore = isPrepend ? this.#renderedStart : 0
            // It ends on the side of a spread the text after it starts on,
            // which a spine spread property already keeps. A `center` section
            // fills its spreads: that text keeps its own blank pages.
            const { pageSpread, continued } = this.#viewSpread(index)
            if (keepPage && !this.#viewSpread(firstIndex).pageSpread
                && !(pageSpread === 'center' && !continued))
                this.#endColumns.set(index, this.#views.get(firstIndex).leadPages)
            const place = keepPage ? this.#pagePlace() : null
            const view = this.#createView(index, keepPage)
            if (place) this.#restorePage(place)
            // Dropped before the page in view, the view leaves it in place too
            const drop = async () => {
                if (keepPage) await this.#whenIdle()
                if (this.#views.get(index) !== view) return
                const place = keepPage && index < this.#primaryIndex ? this.#pagePlace() : null
                this.#destroyView(index)
                if (place) this.#restorePage(place)
            }
            const compensatePrepend = () => {
                if (!isPrepend) return
                const addedSize = view.element.getBoundingClientRect()[this.sideProp]
                const correction = startBefore + addedSize - this.#renderedStart
                if (Math.abs(correction) > 0.5)
                    this.containerPosition += (this.#vertical ? -1 : 1) * correction
            }
            // The empty view is already viewport-sized. Anchor its insertion
            // before yielding to the iframe load, or the placeholder paints a
            // blank screen over the page in view until the section renders.
            compensatePrepend()
            const afterLoad = async doc => {
                if (doc.head) {
                    const $styleBefore = doc.createElement('style')
                    doc.head.prepend($styleBefore)
                    const $style = doc.createElement('style')
                    doc.head.append($style)
                    section.spineProperties?.forEach(
                        prop => doc.documentElement.setAttribute('data-' + prop, ''))
                    this.#styleMap.set(doc, [$styleBefore, $style])
                }
                // A preload needs its own styles, not a restyle and font-ready
                // remeasurement of every chapter the reader can already see.
                this.#applyStyles(doc)
                await yieldToFrame()
                if (this.#views.get(index) !== view || view.document !== doc) return
                // A section in the other writing mode can't sit beside the primary one.
                // Drop it before host listeners read its direction as the book's.
                const { vertical } = getDirection(doc)
                this.#directionCache.set(index, vertical)
                if (vertical !== this.#verticalText) {
                    await drop()
                    return
                }
                this.dispatchEvent(new CustomEvent('load',
                    { detail: { doc, index: this.#spineOf(index) } }))
            }
            // Adjacent sections reuse the primary view's cached layout
            // — they must NOT call #beforeRender, which would modify
            // global state (direction, CSS classes, dir attribute, etc.).
            // Read as the section renders: a resize while it loaded changed
            // the layout, and left out this view (readest/readest#9816).
            const beforeRender = () => {
                // Keep any scrolling since the placeholder went in; only its
                // change in size when the content renders needs compensating.
                if (isPrepend)
                    startBefore = this.#renderedStart
                        - view.element.getBoundingClientRect()[this.sideProp]
                return this.#lastLayout
            }
            await view.load(src, data, afterLoad, beforeRender, async () => {
                // touchend queues the snap in rAF. Require two idle frames so
                // we cannot slip layout between finger release and that snap.
                // Stop waiting when navigation has discarded this view.
                for (let idleFrames = 0; idleFrames < 2 && this.#views.get(index) === view;) {
                    // Near the viewport this is required content, not spare
                    // buffer. Holding it back exposes an unrendered placeholder
                    // and can make boundary navigation skip the section.
                    if (!held() && this.#getViewOffset(index) <= this.#renderedEnd + this.size) return
                    // A hidden page runs no frames, and has no touch or
                    // animation to wait out.
                    if (document.hidden) return
                    await new Promise(resolve => requestAnimationFrame(resolve))
                    idleFrames = this.#touchState?.active || this.#isAnimating || held() ? 0 : idleFrames + 1
                }
            })
            if (this.#views.get(index) !== view) return
            if (!view.document?.documentElement || !view.document.body) {
                if (keepPage) this.#failedPrev.set(index, count)
                await drop()
                return
            }
            // Check again after the host's 'load' listeners: they can change
            // the section's writing mode (e.g. by repairing namespaced
            // attributes a book's selectors match). Mixed-direction views
            // corrupt scroll/page calculations.
            const { vertical } = getDirection(view.document)
            this.#directionCache.set(index, vertical)
            if (vertical !== this.#verticalText) {
                await drop()
                return
            }
            // Keep the previously visible content anchored: the new view added
            // `addedSize` px above it, so the scroll position must grow by the
            // same amount. This corrects the browser's scroll-anchoring
            // suppression at scrollTop 0 and is a no-op when anchoring already
            // handled the shift (correction ≈ 0).
            compensatePrepend()
            const start = this.#getViewOffset(index)
            const end = start + view.element.getBoundingClientRect()[this.sideProp]
            if (start < this.#renderedEnd + this.size * 2 - 1
                && end > this.#renderedStart - this.size * 2 + 1) this.#loadedNearby = true
            this.dispatchEvent(new CustomEvent('create-overlayer', {
                detail: {
                    doc: view.document, index: this.#spineOf(index),
                    attach: overlayer => view.overlayer = overlayer,
                },
            }))
            // A turn or scroll that outran a view's load relocates now.
            // Scrolled, from where the reader is. Paginated, from the view's
            // start: a page before it can show its first column, blank then.
            if (this.#pendingRelocate) {
                const { reason } = this.#pendingRelocate
                if (this.scrolled) this.#afterScroll(reason)
                else if (index === this.#primaryIndex) this.#scrollToAnchor(this.#anchor, reason)
            }
        } catch (e) {
            this.#loadedNearby = true
            if (keepPage) this.#failedPrev.set(index, count)
            console.warn(e)
            console.warn(new Error(`Failed to load adjacent section ${index}`))
        }
    }
    // Fill adjacent sections until at least `minPages` pages exist
    // beyond the current viewport in each direction (forward always,
    // backward, paginated, through #preloadPrev).
    // When reanchor is false (background pre-loading), skip re-scrolling
    // to avoid fighting with the user's current scroll position.
    // `moved`: whether the reader has scrolled on since the jump landed.
    async #fillVisibleArea({ reanchor = true, moved } = {}) {
        if (this.noPreload || this.noContinuousScroll) return
        const count = this.#goToCount
        // A fill or preload still running loads the sections before the page
        // it began at: fill this jump's place after it
        while (this.#filling) await yieldToFrame()
        if (count !== this.#goToCount) return
        this.#filling = true
        try {
            const { size } = this
            if (!size) return
            const minPages = 5
            const maxSections = 8
            let loaded = false

            // Load forward sections until we have enough pages ahead
            let iterations = 0
            while (this.#views.size < maxSections && iterations < maxSections) {
                iterations++
                const pagesAhead = Math.floor(
                    (this.#renderedViewSize - this.#renderedEnd) / size)
                if (pagesAhead >= minPages) break
                const sorted = this.#sortedViews
                const lastIndex = sorted[sorted.length - 1]?.[0]
                if (lastIndex == null) break
                const nextIdx = this.#adjacentIndex(1, lastIndex)
                if (nextIdx == null) break
                // Stop at writing-mode boundaries
                if (!this.#isSameDirection(nextIdx)) break
                await this.#loadAdjacentSection(nextIdx)
                loaded = true
                if (!this.#views.has(nextIdx)) break
            }
            await this.#preloadPrev(count)
            // Loading more of the strip can let a jump reach a paragraph
            // that was clamped at the end. Only finish it if still there.
            if (this.scrolled && moved?.()) return
            // Nothing to correct if no section loaded and the page the anchor
            // relocate measured is still on screen, with nothing reflowed.
            if (reanchor && (loaded || !this.#anchoredHere())) {
                this.#flushRelocate()
                this.#scrollToAnchor(this.#anchor)
            }
        } finally {
            this.#filling = this.#loadedNearby = false
            // Emit stabilized so post-layout processing (e.g. warichu)
            // runs for newly loaded adjacent sections.
            this.dispatchEvent(new Event('stabilized'))
        }
    }
    // Trim views whose content is entirely more than 10 pages away
    // from the current viewport, after the primary and before it.
    #trimDistantViews() {
        const { size } = this
        if (!size) return
        const maxDistance = size * 10
        const viewportEnd = this.#renderedEnd
        for (const [index, view] of this.#sortedViews) {
            if (index <= this.#primaryIndex) continue
            const offset = this.#getViewOffset(index)
            if (offset - viewportEnd > maxDistance) {
                this.#destroyView(index)
            }
        }
        // Reading forward never released the sections already read: a long
        // session kept every one of them mounted, and the WebContent process
        // grew past WebKit's memory threshold, so its 30s memory check ran a
        // full GC on the main thread and Auto Scroll hitched each time. Drop
        // the views that end farther than the same distance behind; the
        // backward preload brings them back when scrolling up nears them,
        // and a page turn past the first loaded view when paginated.
        const primary = this.#views.get(this.#primaryIndex)
        if (!primary) return
        // Paginated, a turn animation or a drag moves the page from where it
        // started: shifting it under them would land on another page. A
        // later turn releases them instead.
        if (!this.scrolled && (this.#isAnimating || this.#touchScrolled)) return
        if (this.#fingerScrolls) return
        const edge = () => primary.element.getBoundingClientRect()[this.sideProp === 'width' ? 'x' : 'y']
        const viewportStart = this.#renderedStart
        const behind = []
        let release = 0
        let end = 0
        for (const [index, view] of this.#sortedViews) {
            if (index >= this.#primaryIndex) break
            end += view.element.getBoundingClientRect()[this.sideProp]
            if (viewportStart - end > maxDistance) {
                behind.push(index)
                // Paginated, release only views that end on a page boundary:
                // the views left then keep their pages and their sides of a
                // spread, and the current page stays aligned.
                if (this.scrolled || Math.abs(end / size - Math.round(end / size)) < 0.01)
                    release = behind.length
            }
        }
        if (!release) return
        const position = this.containerPosition
        const before = edge()
        // #destroyView lays out the views after it again for their sides of a
        // spread, which a release on a page boundary leaves as they were.
        this.#relayingOut = true
        try {
            for (const index of behind.slice(0, release)) this.#destroyView(index)
        } finally {
            this.#relayingOut = false
        }
        // Keep the text in view where it was, whether or not scroll
        // anchoring or #destroyView (in a vertical strip) already followed
        // the removal.
        this.containerPosition += edge() - before
        // The bounds a swipe and its snap are held to were taken where the
        // last turn landed: they move with the text.
        if (!this.scrolled && this.#scrollBounds)
            this.#scrollBounds[0] += this.containerPosition - position
    }
    #canGoToIndex(index) {
        return index >= 0 && index <= this.sections.length - 1
    }
    async #goTo({ index, anchor, select, focus: wantsFocus }) {
        const focus = wantsFocus ? { from: document.activeElement } : null
        const count = ++this.#goToCount
        if (this.#pagePreview) await this.#pagePreview
        const section = this.sections[index]
        if (!section) return
        // A preload of the target can still hold a blank document, which
        // neither the anchor nor the writing direction can be read from.
        // A jump made meanwhile goes where it was asked to.
        const preload = this.#views.get(index)
        if (preload && !preload.rendered) {
            await preload.loading
            if (count !== this.#goToCount) return
        }
        this.#interruptedSnapTarget = null
        this.#interruptScrollAnim('abort')
        this.#scrollGen++
        // Check if the target section has a different writing-mode.
        // If direction changes, we must destroy all views and do a full
        // rebuild via #display — mixed-direction views cannot coexist.
        let directionChanged = false
        if (this.#views.has(index)) {
            const view = this.#views.get(index)
            if (view?.document) {
                const { vertical } = getDirection(view.document)
                directionChanged = vertical !== this.#verticalText
            }
        } else if (this.#directionCache.has(index)) {
            directionChanged = this.#directionCache.get(index) !== this.#verticalText
        }
        // When direction is unknown (not cached), #beforeRender will
        // detect and clean up stale views if a change actually occurs.

        if (this.#views.has(index) && !directionChanged) {
            // View already loaded — reuse it without
            // clearing/reloading. Just change primary and scroll.
            this.#stabilizing = true
            // Continuous scrolled mode keeps the target view rendered, so we
            // scroll straight to it without fading the container — fading
            // produced a hard blank-screen flash on adjacent navigation
            // (readest/readest#4112 follow-up). Paginated mode and discrete
            // no-continuous-scroll still fade to hide the page reposition.
            const blank = !this.scrolled || this.noContinuousScroll
            if (blank) this.#container.style.opacity = '0'
            const hasFocus = this.#primaryView?.document?.hasFocus()
            this.#primaryIndex = index
            this.#syncA11y()
            this.#trimDistantViews()
            // In noContinuousScroll mode, destroy all non-primary views
            if (this.noContinuousScroll) {
                for (const [i] of this.#views) {
                    if (i !== index) this.#destroyView(i)
                }
            }
            const primaryView = this.#primaryView
            const resolvedAnchor = (typeof anchor === 'function'
                ? anchor(primaryView.document) : anchor) ?? 0
            // Scrolled, pre-load the previous section so scrolling up reveals
            // it instead of dead-ending at the top (the debounced
            // backward-preload can't cover this — it bails while navigation is
            // stabilizing). It loads after the scroll so the transition stays
            // instant, with #loadAdjacentSection compensation keeping the
            // viewport anchored as the section is inserted above. Paginated,
            // #preloadPrev loads it without moving the page.
            const loadPrev = async () => {
                if (this.noPreload || this.noContinuousScroll) return
                const firstIndex = this.#sortedViews[0]?.[0]
                if (firstIndex == null) return
                const prevIdx = this.#adjacentIndex(-1, firstIndex)
                if (prevIdx != null && this.#isSameDirection(prevIdx))
                    await this.#loadAdjacentSection(prevIdx, { needed: true })
            }
            if (count !== this.#goToCount) return
            await this.#scrollToAnchor(resolvedAnchor, select ? 'selection' : 'navigation', false, focus)
            // Measured within the section: one going in before it shifts the
            // strip, not the reader.
            const place = () => this.#renderedStart - this.#getViewOffset(index)
            const landed = place()
            const moved = () => Math.abs(place() - landed) >= 1
            if (this.scrolled) await loadPrev()
            if (blank) this.#container.style.opacity = '1'
            if (hasFocus && this.#bookMayTakeFocus()) this.focusView()
            this.#fillAfterJump(count, { moved })
        } else {
            // When direction changes, clear ALL views — no reuse possible
            // across writing-mode boundaries. When direction is unknown
            // (not yet cached), keep nearby views; #beforeRender will
            // clean up if the loaded section turns out to differ.
            if (directionChanged) {
                this.#destroyAllViews()
            } else {
                // Keep the loaded views up to two sections away that join up
                // with the target. One past a section that isn't loaded would
                // sit straight against the target in the strip, and scrolling
                // across that edge would skip the section (readest#7883).
                const keep = new Set([index])
                if (!this.noContinuousScroll) for (const dir of [-1, 1]) {
                    let i = this.#adjacentIndex(dir, index)
                    while (i != null && Math.abs(i - index) <= 2 && this.#views.has(i)) {
                        keep.add(i)
                        i = this.#adjacentIndex(dir, i)
                    }
                }
                this.#clearViewsExcept(keep)
            }
            // The previous section was released when its view was destroyed.
            const onLoad = async detail => {
                this.#applyStyles(detail.doc)
                await yieldToFrame()
                if (this.#views.get(index)?.document !== detail.doc) return
                this.dispatchEvent(new CustomEvent('load',
                    { detail: { ...detail, index: this.#spineOf(detail.index) } }))
            }
            await this.#display(Promise.resolve(section.load())
                .then(async src => {
                    const data = await section.loadContent?.()
                    return { index, src, data, anchor, onLoad, select, focus }
                }).catch(e => {
                    console.warn(e)
                    console.warn(new Error(`Failed to load section ${index}`))
                    return {}
                }), count)
        }
    }
    async goTo(target) {
        if (this.#pagePreview) await this.#pagePreview
        return this.#jumpTo(async () => {
            const resolved = await this.#toUnitTarget(await target)
            return this.#canGoToIndex(resolved.index) ? resolved : null
        })
    }
    async #goToUnit(getIndex) {
        return this.#jumpTo(async () => {
            const index = await getIndex()
            return this.#canGoToIndex(index) ? { index } : null
        })
    }
    // A jump asked for during a turn goes once the turn lands, in place of a
    // turn kept to follow it (readest#8950)
    async #jumpTo(getTarget) {
        this.#keptTurn = null
        while (this.#locked) await yieldToFrame()
        const jump = this.#jump = getTarget().then(target => target && this.#goTo(target))
        try {
            return await jump
        } finally {
            if (this.#jump === jump) this.#jump = null
        }
    }
    #scrollPrev(distance) {
        if (this.#views.size === 0) return true
        if (this.scrolled) {
            if (this.#renderedStart > 0) return this.#scrollTo(
                Math.max(0, this.#renderedStart - (distance ?? this.size)), null, true)
            return !this.atStart
        }
        const page = this.#currentPage - 1
        // Out of range — stop at the book's start, or skip animation and go
        // straight to the previous section
        if (page < 0) return this.#adjacentIndex(-1,
            this.#sortedViews[0]?.[0] ?? this.#primaryIndex) == null ? undefined : true
        if (this.#hasPageToLoad(page)) return true
        return this.#scrollToPage(page, 'page', true)
    }
    #scrollNext(distance) {
        if (this.#views.size === 0) return true
        if (this.scrolled) {
            if (this.#stripSize - this.#renderedEnd > 2) return this.#scrollTo(
                Math.min(this.#stripSize, distance ? this.#renderedStart + distance : this.#renderedEnd), null, true)
            return !this.atEnd
        }
        // A section still loading shows one blank page: turning on from it
        // would skip all its pages. Stay until it renders.
        if (this.#primaryView?.rendered === false) return false
        const page = this.#currentPage + 1
        const pages = this.#renderedPages
        // Out of range — stop at the book's end, or skip animation and go
        // straight to the next section
        const sorted = this.#sortedViews
        if (page >= pages) return this.#adjacentIndex(1,
            sorted[sorted.length - 1]?.[0] ?? this.#primaryIndex) == null ? undefined : true
        return this.#scrollToPage(page, 'page', true)
    }
    // The page a push turn in flight is going to, so a turn started meanwhile
    // continues from there rather than from where the first one began.
    get #currentPage() {
        const anim = this.#activeScrollAnim
        return anim && !this.scrolled && this.size > 0
            ? Math.round(Math.abs(anim.targetOffset) / this.size)
            : this.#renderedPage
    }
    get atStart() {
        const sorted = this.#sortedViews
        const firstIndex = sorted[0]?.[0] ?? this.#primaryIndex
        if (this.scrolled) return this.#adjacentIndex(-1, firstIndex) == null && this.#renderedStart <= 0
        return this.#adjacentIndex(-1, firstIndex) == null && this.#renderedPage <= 0
    }
    get atEnd() {
        return this.#isAtEnd(this.#stripSize, this.#renderedPages)
    }
    // The end of the text is on screen, or the end page after it
    get atLastPage() {
        return this.#isAtEnd(this.#renderedViewSize, this.#viewPages)
    }
    #isAtEnd(size, pages) {
        const sorted = this.#sortedViews
        const lastIndex = sorted[sorted.length - 1]?.[0] ?? this.#primaryIndex
        if (this.#adjacentIndex(1, lastIndex) != null) return false
        return this.scrolled ? size - this.#renderedEnd <= 2 : this.#renderedPage >= pages - 1
    }
    #adjacentIndex(dir, fromIndex) {
        if (fromIndex === undefined) fromIndex = this.#primaryIndex
        for (let index = fromIndex + dir; this.#canGoToIndex(index); index += dir)
            if (this.sections[index]?.linear !== 'no') return index
    }
    // Which chunks of a section are empty is known once it is split
    async #adjacentUnit(dir, fromIndex) {
        const index = this.#adjacentIndex(dir, fromIndex)
        const unit = this.#units[index]
        if (unit?.count > 1 && !this.#splits.has(unit.spine)) {
            await this.#splitSection(unit.spine)
            return this.#adjacentIndex(dir, fromIndex)
        }
        return index
    }
    // A tap or key (`discrete`) may turn again once the page the last turn
    // scrolled to is on screen, at most every 100 ms, rather than be dropped
    // while that turn waits a frame to send its relocate: a few hundred ms on
    // a Kindle. A relocate the last turn has not sent yet is dropped. A wheel
    // turn waits for the lock.
    async #turnPage(dir, distance, { discrete = false } = {}) {
        if (this.#pagePreview) await this.#pagePreview
        if (this.#locked) {
            // A turn asked for while one waits for a section to load goes once
            // that one lands. Only the last one asked for is kept, so a held
            // key stops within a page of its release (readest#8950).
            if (this.#turnLoading) {
                this.#keptTurn = [dir, distance]
                return this.#turns
            }
            if (!discrete || !this.#turnShown
                || performance.now() - this.#turnAt < 100) return
            this.#turnRelocate = null
        }
        this.#turns = this.#takeTurns(dir, distance)
        return this.#turns
    }
    async #takeTurns(...turn) {
        this.#locked = true
        let overtaken = false
        try {
            while (this.#jump) await this.#whileLoading(this.#jump.catch(() => {}))
            turn = this.#keptTurn ?? turn
            do {
                this.#keptTurn = null
                const taken = await this.#takeTurn(...turn)
                // A tap took a turn after this one, and holds the lock
                overtaken = taken !== this.#turn
                turn = !overtaken && this.#keptTurn
            } while (turn)
        } finally {
            if (!overtaken) this.#locked = false
        }
    }
    // Presses made meanwhile are kept (#turnPage)
    async #whileLoading(promise) {
        this.#turnLoading = true
        try {
            return await promise
        } finally {
            this.#turnLoading = false
        }
    }
    async #takeTurn(dir, distance) {
        this.#waitingSwipe = null
        const turn = ++this.#turn
        this.#turnAt = performance.now()
        this.#turnShown = false
        const prev = dir === -1
        const scroll = async () => {
            // A section loaded before the page is blank until it renders, and
            // one page long until laid out: wait for it rather than turn onto
            // that page. Another can go in before it meanwhile.
            for (let laidOut; prev && !this.scrolled && this.#currentPage > 0
                && (laidOut = this.#untilSpreadLaidOut(this.#currentPage - 1));) {
                this.#turnNeedsLayout = true
                try {
                    await this.#whileLoading(laidOut)
                } finally {
                    this.#turnNeedsLayout = false
                }
            }
            return prev ? this.#scrollPrev(distance) : this.#scrollNext(distance)
        }
        let shouldGo = await scroll()
        // Not while a finger rests on the page, which the loads before it
        // wait out.
        const fill = shouldGo && !this.#busy && this.#fillToWaitFor(dir)
        if (fill) {
            // Wait for in-progress background loading: it may already be
            // loading the section we need, and once it is in, the turn goes
            // onto its page rather than past it; a load held back for the
            // page turns goes on now. Try the turn again as each section load
            // settles, not only once all have: loading goes on past the next
            // section until five pages are ready, five loads after one-page
            // sections. Count the waiting turns: a tap may start the next
            // turn before this one returns, and this one ending must not
            // hold that turn's load back.
            this.#turnsWaiting++
            this.#wakeIdle?.()
            this.#hurry = this.#wakeIdle = null
            try {
                let filling = true
                const done = () => { filling = false }
                const filled = fill.then(done, done)
                while (shouldGo && filling) {
                    this.#loadSettled ??= new Promise(resolve => { this.#settleLoad = resolve })
                    await this.#whileLoading(Promise.race([filled, this.#loadSettled]))
                    shouldGo = await scroll()
                }
            } finally {
                this.#turnsWaiting--
            }
        }
        if (shouldGo && prev && !this.scrolled && this.columnCount > 1) {
            this.#turnNeedsLayout = true
            try {
                await this.#whileLoading(this.#loadSpreadBefore())
            } finally {
                this.#turnNeedsLayout = false
            }
            shouldGo = await scroll()
        }
        if (shouldGo) {
            const sorted = this.#sortedViews
            const edgeIndex = prev
                ? sorted[0]?.[0] ?? this.#primaryIndex
                : sorted[sorted.length - 1]?.[0] ?? this.#primaryIndex
            await this.#whileLoading(this.#adjacentUnit(dir, edgeIndex)
                .then(index => this.#goTo({ index, anchor: prev ? () => 1 : () => 0 })))
        }
        return turn
    }
    async prev(distance, options) {
        return await this.#turnPage(-1, distance, options)
    }
    // Stable within one layout, including when loaded views are prepended.
    // A preview never calls #afterScroll: reading progress/history stay put.
    getPageTurnKey(delta = 0) {
        if (this.scrolled || this.#vertical || !this.size) return null
        const page = this.#renderedPage + delta
        const offset = page * this.size
        if (!this.#endPage.hidden && page === this.#viewPages) return 'end'
        if (offset < 0 || offset >= this.#renderedViewSize - 1) return null
        for (const [index, view] of this.#sortedViews) {
            const start = this.#getViewOffset(index)
            const end = start + view.element.getBoundingClientRect()[this.sideProp]
            if (offset >= start - 1 && offset < end - 1)
                return `${index}:${Math.round((offset - start) / this.size)}`
        }
        return null
    }
    // How far a page preview has scrolled the views from the page in view
    get previewShift() {
        return this.#previewShift
    }
    async previewPage(forward, capture, signal) {
        if (signal?.aborted || this.#pagePreview || this.#locked || this.#stabilizing || this.#touchScrolled) return null
        const delta = forward ? 1 : -1
        const key = this.getPageTurnKey(delta)
        if (!key) return null // unloaded sections use normal navigation
        let release
        this.#pagePreview = new Promise(resolve => { release = resolve })
        this.#locked = true
        this.#turnShown = false
        const position = this.containerPosition
        let restored = false
        let cancelled = false
        const aborted = Symbol('preview-aborted')
        let stopCapture
        const interrupted = new Promise(resolve => { stopCapture = resolve })
        const restore = () => {
            if (restored) return
            restored = true
            this.containerPosition = position
            this.#previewShift = 0
            this.#replaceBackground()
            this.dispatchEvent(new CustomEvent('preview', { detail: null }))
        }
        const cancel = () => { cancelled = true; restore(); stopCapture(aborted) }
        this.#cancelPagePreview = cancel
        signal?.addEventListener('abort', cancel, { once: true })
        const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        try {
            const page = this.#renderedPage + delta
            this.containerPosition = this.size * (this.#rtl ? -page : page)
            this.#previewShift = this.containerPosition - position
            this.#replaceBackground()
            // Lets the host's page chrome show this page until restore
            this.dispatchEvent(new CustomEvent('preview', { detail: this.#previewLocation() }))
            await paint()
            if (signal?.aborted || cancelled) return null
            // Encoding may continue off thread after contact. It must not hold
            // the viewport/navigation lock; the caller discards its late pixels.
            const value = await Promise.race([capture(), interrupted])
            return value === aborted ? null : { key, value }
        } finally {
            signal?.removeEventListener('abort', cancel)
            restore()
            // Drain the restoring scroll event before re-enabling relocation.
            await paint()
            this.#pagePreview = null
            this.#cancelPagePreview = null
            this.#locked = false
            release()
        }
    }
    // For a host that draws a turn itself and calls next() or prev() only once
    // that has ended: a new layout in the meantime makes the turn here first,
    // or it would go on from the old page laid out anew, past text not shown
    // yet. Returns a function that ends this and tells whether it was made.
    holdTurn(forward) {
        const [index, page] = this.getPageTurnKey(forward ? 1 : -1)?.split(':').map(Number) ?? []
        // Nothing to hold before an unloaded section or the page after the last
        const turn = page >= 0 ? { index, offset: page * this.size, reason: 'page' } : null
        this.#heldTurn = turn
        return () => {
            if (this.#heldTurn === turn) this.#heldTurn = null
            return !!turn?.landed
        }
    }
    async next(distance, options) {
        return await this.#turnPage(1, distance, options)
    }
    async pan(dx, dy) {
        if (this.#locked) return
        this.#locked = true
        this.scrollBy(dx, dy)
        this.#locked = false
    }
    async prevSection() {
        return this.#goToUnit(() => this.#adjacentUnit(-1))
    }
    async nextSection() {
        return this.#goToUnit(() => this.#adjacentUnit(1))
    }
    firstSection() {
        return this.#goToUnit(() => this.sections.findIndex(section => section.linear !== 'no'))
    }
    lastSection() {
        return this.#goToUnit(() => this.sections.findLastIndex(section => section.linear !== 'no'))
    }
    getContents() {
        const contents = []
        for (const [index, view] of this.#sortedViews) {
            if (!view.document) continue
            const content = {
                index: this.#spineOf(index),
                overlayer: view.overlayer,
                doc: view.document,
                contentPages: view.contentPages,
            }
            // Several chunks of one section can be rendered, and callers pick
            // the section's document by spine index: list the primary chunk
            // ahead of the others
            if (index === this.#primaryIndex) {
                const first = contents.findIndex(c => c.index === content.index)
                if (first >= 0) {
                    contents.splice(first, 0, content)
                    continue
                }
            }
            contents.push(content)
        }
        return contents
    }
    #applyStyles(doc) {
        const $$styles = this.#styleMap.get(doc)
        if (!$$styles) return
        const [$beforeStyle, $style] = $$styles
        const styles = this.#styles
        if (Array.isArray(styles)) {
            const [beforeStyle, style] = styles
            $beforeStyle.textContent = beforeStyle
            $style.textContent = style
        } else $style.textContent = styles
    }
    setStyles(styles) {
        this.#styles = styles
        this.#pairFromPage()
        // In scrolled mode onExpand leaves the scroll offset alone, so a
        // restyle that reflows the text (a font size change) would keep the
        // offset and lose the text in view. Re-anchor to it once reflowed.
        // While the page is where the last anchoring left it, hold that anchor,
        // as a resize does: the range in view can start a line before it, and
        // taking that each time moves the place back a line per restyle.
        // A section still loading (the host can restyle it from `load`) shows
        // no text to hold yet, and the jump that loads it sets its own anchor.
        const restyled = this.#primaryView
        const held = this.#anchoredAt != null
            && Math.abs(this.containerPosition - this.#anchoredAt) < 1
        const visible = !this.scrolled || !restyled?.rendered ? null
            : held ? this.#anchorInView() : this.#getVisibleRange()?.range
        const sizeBefore = visible ? restyled.element.getBoundingClientRect()[this.sideProp] : 0
        const reflows = []
        for (const [, view] of this.#views) {
            if (!this.#styleMap.has(view.document)) continue
            this.#applyStyles(view.document)

            // needed because the resize observer doesn't work in Firefox
            reflows.push(fontsReady(view.document).then(() => {
                view.refitImages()
                view.expand()
            }))
        }
        if (visible) Promise.all(reflows).then(() => {
            if (!this.scrolled || this.#primaryView !== restyled
                || !(visible.startContainer ?? visible).isConnected) return
            const size = restyled.element.getBoundingClientRect()[this.sideProp]
            if (Math.abs(size - sizeBefore) > 0.5) this.#scrollToAnchor(visible)
        })

        // NOTE: needs `requestAnimationFrame` in Chromium
        const primaryView = this.#primaryView
        if (primaryView) {
            requestAnimationFrame(() => this.#replaceBackground())
        }
    }
    // A section load can drop the focus the book had. Give it back only
    // when nothing else took it meanwhile: a dialog, the sidebar or a text
    // field that holds it keeps it.
    #bookMayTakeFocus() {
        const active = document.activeElement
        return !active || active === document.body || active === document.documentElement
            || active === this || active === this.getRootNode()?.host
    }
    focusView() {
        this.#primaryView?.document?.defaultView?.focus()
    }
    showLoupe(winX, winY, { isVertical, color, gap, margin, radius, magnification }) {
        this.#primaryView?.showLoupe(winX, winY, { isVertical, color, gap, margin, radius, magnification })
    }
    hideLoupe() {
        this.#primaryView?.hideLoupe()
    }
    destroy() {
        const transition = (this.#vtDrag ?? this.#vtFinishing)?.transition
            ?? this.#vtProgrammatic?.transition
        this.#vtDrag = null
        this.#vtFinishing = null
        this.#vtProgrammatic = null
        this.#interruptScrollAnim('abort')
        this.#interruptedSnapTarget = null
        // No touchend comes from a section that is gone
        this.#touchState = null
        this.#touchScrolled = false
        this.#slideTurnId++
        if (transition || this.#vtNamedHost) {
            transition?.ready?.catch(() => {})
            transition?.updateCallbackDone?.catch(() => {})
            try { transition?.skipTransition() } catch { /* already done */ }
            this.#vtCleanup()
            this.#isAnimating = false
        }
        this.#observer.unobserve(this)
        this.#outerObserver.disconnect()
        // A jump waiting for a preload goes nowhere once the views are gone
        this.#goToCount++
        this.#destroyAllViews()
        this.#mediaQuery.removeEventListener('change', this.#mediaQueryListener)
        this.#transformTarget?.removeEventListener('data', this.#transformCSS)
        this.#transformTarget = null
    }
}

customElements.define('foliate-paginator', Paginator)
