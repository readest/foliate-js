const createSVGElement = tag =>
    document.createElementNS('http://www.w3.org/2000/svg', tag)

// The page a rect sits in. The paginator sizes the root to a single page and
// lets the rest overflow it, so the root box tiles the pages along either
// axis, in either direction; in scrolled mode the root is the whole document.
const pageOf = (root, { left, top, right, bottom }) => {
    if (!(root.width > 0 && root.height > 0)) return null
    const x = root.left + Math.floor(((left + right) / 2 - root.left) / root.width) * root.width
    const y = root.top + Math.floor(((top + bottom) / 2 - root.top) / root.height) * root.height
    return { left: x, top: y, right: x + root.width, bottom: y + root.height }
}

// An OCR text layer (scanned PDFs) boxes every word on its own, each a little
// off its neighbours, so a highlight drew a box per word, with gaps and
// stepped edges between them (readest/readest#6578). Fold consecutive rects
// of a line into one strip: a rect joins the line when it overlaps it across
// the line and sits close along it. A comma or a note number joins however
// small it is; a rect over twice the line's size, like a tall inline image,
// starts its own, and so does the far cell of a table row. A rect never joins
// across a float's edge: a drop cap spans the lines it floats beside, so
// joining it with the first line painted over the next (readest/readest#8178).
// Nor does a rect join when it is the same size as the rect before it but not
// level with it. Boxes in one font are all one size, and with line spacing
// tighter than the font's box, consecutive lines overlap (by over half the
// box for Noto Sans Arabic at line spacing 1.2), so a selection whose end on
// the second line sat near its start on the first painted both lines in full
// (readest/readest#8117).
const mergeLineRects = (rects, vertical) => {
    const [start, end, crossStart, crossEnd] = vertical
        ? ['top', 'bottom', 'left', 'right'] : ['left', 'right', 'top', 'bottom']
    const size = r => Math.max(r[crossEnd] - r[crossStart], 1)
    const merged = []
    let prev
    for (const rect of rects) {
        const line = merged[merged.length - 1]
        let sameLine = false
        if (line && line.page?.left === rect.page?.left && line.page?.top === rect.page?.top) {
            const big = Math.max(size(line), size(rect))
            const gap = Math.max(line[start], rect[start]) - Math.min(line[end], rect[end])
            const twin = Math.abs(size(rect) - size(prev)) < 0.01
            sameLine = line.float === rect.float
                && size(rect) < 2 * size(line) && gap > -big && gap < 2 * big
                && Math.min(line[crossEnd], rect[crossEnd]) > Math.max(line[crossStart], rect[crossStart])
                && !(twin && Math.abs(rect[crossStart] - prev[crossStart]) > size(rect) / 4)
        }
        prev = rect
        if (!sameLine) {
            merged.push({ ...rect })
            continue
        }
        line.left = Math.min(line.left, rect.left)
        line.top = Math.min(line.top, rect.top)
        line.right = Math.max(line.right, rect.right)
        line.bottom = Math.max(line.bottom, rect.bottom)
        line.width = line.right - line.left
        line.height = line.bottom - line.top
    }
    return merged
}

// What a text node's rects float with, for mergeLineRects: `floated`, an
// element the node sits in that floats, which takes all of them; or `letter`,
// a block whose floated ::first-letter a range starting at `offset` begins
// with, which takes only the first rect, the letter's box.
const LETTER = /[^\s\p{P}]/u
const floatOf = (node, offset) => {
    let el = node.parentElement
    for (; el; el = el.parentElement) {
        const { cssFloat, display } = getComputedStyle(el)
        if (cssFloat !== 'none') return { floated: el }
        if (display !== 'inline') break
    }
    if (!el || LETTER.test(node.data.slice(0, offset))) return {}
    const walker = node.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    walker.currentNode = node
    for (let prev = walker.previousNode(); prev; prev = walker.previousNode())
        if (LETTER.test(prev.data)) return {}
    return getComputedStyle(el, '::first-letter').cssFloat === 'none' ? {} : { letter: el }
}

// Whether a node is not shown though it still has a layout: in a closed
// <details>, or under `content-visibility: hidden`. A range there keeps the
// rects it would have if shown. The element that hides its content keeps its
// own box, so `checkVisibility` holds for it and only fails further down. An
// element with `display: contents` has no box either, yet its content shows
// wherever it does.
const isHidden = node => {
    const parent = node.parentElement
    if (!parent?.checkVisibility) return false
    const skipped = parent.localName === 'details' && !parent.open
        ? node !== parent.querySelector(':scope > summary')
        : getComputedStyle(parent).contentVisibility === 'hidden'
    if (skipped) return true
    if (parent.checkVisibility()) return false
    return getComputedStyle(parent).display !== 'contents' || isHidden(parent)
}

const intersect = (a, b) => ({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
})

// The part of the page where the content of `el` shows, or null for all of it:
// a box that scrolls, like the frame of a wide table, cuts off the text outside
// it, which keeps its rects. `clips` holds what was found for each element, as
// a range can run over thousands of text nodes.
export const getClip = (el, clips) => {
    if (!el?.parentElement || el === el.ownerDocument.body) return null
    if (clips.has(el)) return clips.get(el)
    const style = getComputedStyle(el)
    let clip = getClip(el.parentElement, clips)
    // a box does not cut off what is positioned from an element outside it
    if (clip && /absolute|fixed/.test(style.position)) clip = getClip(el.offsetParent, clips)
    if (/auto|scroll/.test(style.overflow)) {
        // Glyphs can be taller than their line and stick out of a box that has
        // nothing to scroll to, like a formula in the text. An inline box has
        // no client size.
        const slack = parseFloat(style.fontSize) / 2
        const { clientWidth, clientHeight } = el
        const x = clientWidth && el.scrollWidth - clientWidth > slack
        const y = clientHeight && el.scrollHeight - clientHeight > slack
        if (x || y) {
            // inside the border and the scrollbars; the box can be scaled
            const box = el.getBoundingClientRect()
            const scale = box.width / el.offsetWidth || 1
            const left = box.left + el.clientLeft * scale
            const top = box.top + el.clientTop * scale
            const inner = {
                left: x ? left : -Infinity,
                top: y ? top : -Infinity,
                right: x ? left + clientWidth * scale : Infinity,
                bottom: y ? top + clientHeight * scale : Infinity,
            }
            clip = clip ? intersect(clip, inner) : inner
        }
    }
    clips.set(el, clip)
    return clip
}

// How far the text of a PDF text layer is turned, clockwise: with the whole
// layer, as on a page with a /Rotate, and by its own run. In quarter turns, which
// a file can have a hair off.
const getTurn = run => {
    const { a, b } = new DOMMatrix(getComputedStyle(run.closest('.textLayer')).transform)
    const own = parseFloat(getComputedStyle(run).getPropertyValue('--rotate')) || 0
    const turn = Math.atan2(b, a) * 180 / Math.PI + own
    return (Math.round(turn / 90) * 90 + 360) % 360
}

// Where a rect is once the page is turned clockwise about its origin
const turnRect = ({ left, top, right, bottom }, turn) => {
    const [l, t, r, b] = turn === 90 ? [-bottom, left, -top, right]
        : turn === 180 ? [-right, -bottom, -left, -top] : [top, -right, bottom, -left]
    return { left: l, top: t, right: r, bottom: b, width: r - l, height: b - t }
}

// Marks are drawn for lines of upright text. For turned text, `draw` them where
// they would be with it upright, and turn them with it.
const isTurned = rects => rects.some(rect => rect.turn)
const drawTurned = (draw, rects, options) => {
    const marks = [...new Set(rects.map(rect => rect.turn))].map(turn => {
        const turned = rects.filter(rect => rect.turn === turn)
        if (!turn) return draw(turned, options)
        const mark = draw(turned.map(rect => ({
            ...turnRect(rect, 360 - turn),
            page: rect.page && turnRect(rect.page, 360 - turn),
        })), options)
        mark.setAttribute('transform', `rotate(${turn})`)
        return mark
    })
    if (marks.length === 1) return marks[0]
    const g = createSVGElement('g')
    g.append(...marks)
    return g
}

// For marks drawn at a place across the line, `at` from its start (0) to its
// end (1): the rects with the edges the line has itself, which the box it
// scrolls in may have cut, without the lines where that place is out of view.
const onLine = (rects, writingMode, at) => {
    const [start, end, size] = writingMode === 'vertical-rl' || writingMode === 'vertical-lr'
        ? ['left', 'right', 'width'] : ['top', 'bottom', 'height']
    return rects.flatMap(rect => {
        const { whole } = rect
        if (!whole) return [rect]
        const place = whole[start] + whole[size] * at
        // a pixel of leeway, as client sizes are rounded
        return place < rect[start] - 1 || place > rect[end] + 1 ? []
            : [{ ...rect, [start]: whole[start], [end]: whole[end], [size]: whole[size] }]
    })
}

export class Overlayer {
    #svg = createSVGElement('svg')
    #map = new Map()
    #doc = null

    constructor(doc) {
        this.#doc = doc
        Object.assign(this.#svg.style, {
            position: 'absolute', top: '0', left: '0',
            width: '100%', height: '100%',
            pointerEvents: 'none',
        })
    }

    // Cut a capsule-shaped hole for the loupe, centred at (cx, cy), in CSS pixels.
    // As a CSS shape: with a reference to an SVG clipPath, WebKit draws all
    // highlights again whenever the hole moves.
    setHole(cx, cy, w, h, r) {
        const { width, height } = this.#svg.getBoundingClientRect()
        const hw = w / 2, hh = h / 2
        const cr = Math.min(r, hw, hh) // clamp corner radius
        const hole = `M ${cx - hw + cr} ${cy - hh}`
            + ` H ${cx + hw - cr}`
            + ` A ${cr} ${cr} 0 0 1 ${cx + hw} ${cy - hh + cr}`
            + ` V ${cy + hh - cr}`
            + ` A ${cr} ${cr} 0 0 1 ${cx + hw - cr} ${cy + hh}`
            + ` H ${cx - hw + cr}`
            + ` A ${cr} ${cr} 0 0 1 ${cx - hw} ${cy + hh - cr}`
            + ` V ${cy - hh + cr}`
            + ` A ${cr} ${cr} 0 0 1 ${cx - hw + cr} ${cy - hh} Z`
        this.#svg.style.clipPath = `path(evenodd, "M 0 0 H ${width} V ${height} H 0 Z ${hole}")`
    }

    clearHole() {
        this.#svg.style.clipPath = ''
    }

    get element() {
        return this.#svg
    }
    get #zoom() {
        // Safari does not zoom the client rects, while Chrome, Edge and Firefox does
        if (/^((?!chrome|android).)*AppleWebKit/i.test(navigator.userAgent) && !window.chrome) {
            return window.getComputedStyle(this.#doc.body).zoom || 1.0
        }
        return 1.0
    }
    // Split a range into per-text-node sub-ranges (plus replaced elements
    // like images), so `getClientRects()` only ever returns line-level boxes.
    // Collecting rects on the whole range would also include the border boxes
    // of fully contained block elements, over-highlighting blank space.
    #splitRange(range) {
        const ancestor = range.commonAncestorContainer
        if (ancestor.nodeType !== Node.ELEMENT_NODE
            && ancestor.nodeType !== Node.DOCUMENT_NODE) return [range]
        const doc = ancestor.ownerDocument ?? ancestor
        // Comparing a node with the range costs as much as the node's index
        // among its siblings, so walk only from the range's start to the first
        // node past its end, not over every child of the common ancestor: in a
        // flat document (a single-file book) that ancestor is <body>.
        let past = false
        const walker = doc.createTreeWalker(ancestor,
            NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
                acceptNode: node => {
                    if (range.comparePoint(node, 0) > 0) {
                        past = true
                        return NodeFilter.FILTER_ACCEPT
                    }
                    if (!range.intersectsNode(node)) return NodeFilter.FILTER_REJECT
                    // Ruby annotations sit on their own line above (or beside)
                    // the base, so their rects would draw a second detached box
                    // over the furigana. Never paint them — not the book's own
                    // ruby, not injected glosses.
                    const el = node.nodeType === Node.TEXT_NODE
                        ? node.parentElement : node
                    if (el?.closest?.('rt, rp, rtc, [cfi-inert]'))
                        return NodeFilter.FILTER_REJECT
                    if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT
                    return node.matches?.('img, svg')
                        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
                },
            })
        const { startContainer, startOffset } = range
        const start = startContainer.nodeType === Node.TEXT_NODE
            || startContainer.nodeType === Node.CDATA_SECTION_NODE
            ? startContainer : startContainer.childNodes[startOffset]
        if (start && start !== ancestor && ancestor.contains(start)) {
            // the node right before `start`, so that `start` comes next
            let before = start.previousSibling
            if (before) while (before.lastChild) before = before.lastChild
            walker.currentNode = before ?? start.parentNode
        }
        const splitRanges = []
        let lastLine
        for (let node = walker.nextNode(); node && !past; node = walker.nextNode()) {
            const subRange = doc.createRange()
            if (node.nodeType === Node.TEXT_NODE) {
                subRange.selectNodeContents(node)
                if (subRange.compareBoundaryPoints(Range.START_TO_START, range) < 0) {
                    subRange.setStart(range.startContainer, range.startOffset)
                }
                if (subRange.compareBoundaryPoints(Range.END_TO_END, range) > 0) {
                    subRange.setEnd(range.endContainer, range.endOffset)
                }
                // A range can start at the very end of a text node or end at
                // the very start of one, as a selection that starts at an
                // inline element does in Chromium. That piece holds no text,
                // yet its zero-width rect sat at the previous text's end, so a
                // note bubble, drawn at the first rect, landed on the previous
                // note's bubble (readest/readest#7800).
                if (subRange.collapsed) continue
            } else subRange.selectNode(node)
            // Each word of a PDF line can have a wrapper (see `alignWords` in
            // pdf.js), but marks and note bubbles are drawn once per line.
            const line = node.parentElement?.closest('foliate-word')?.parentElement
            if (line && line === lastLine) {
                splitRanges.at(-1).setEnd(subRange.endContainer, subRange.endOffset)
                continue
            }
            lastLine = line
            splitRanges.push(subRange)
        }
        return splitRanges.length === 0 ? [range] : splitRanges
    }
    #getRects(range) {
        const docZoom = this.#zoom
        const scaled = ({ left, top, right, bottom }, zoom = docZoom) => ({
            left: left * zoom,
            top: top * zoom,
            right: right * zoom,
            bottom: bottom * zoom,
            width: (right - left) * zoom,
            height: (bottom - top) * zoom,
        })
        const root = this.#doc.documentElement.getBoundingClientRect()
        const rects = []
        const clips = new Map()
        for (const subRange of this.#splitRange(range)) {
            const { startContainer } = subRange
            if (isHidden(startContainer.childNodes[subRange.startOffset]
                ?? startContainer)) continue
            const clip = getClip(startContainer.nodeType === Node.ELEMENT_NODE
                ? startContainer : startContainer.parentElement, clips)
            const frame = clip && scaled(clip)
            // A PDF text layer (pdf.js) sets each run of text in a transparent
            // span as tall as the PDF's glyphs, in whatever font the system
            // gives its generic family. A text rect is as tall as that font's
            // ascent plus descent: 1.1 em with Roboto or Liberation Sans, but
            // 1.45 em with Noto Sans CJK, the fallback on a Chinese-locale
            // Linux without them, so highlights ran into the lines above and
            // below (readest/readest#7853). Keep each rect to its span's box.
            // pdf.js sets `data-main-rotation` on every text layer it renders,
            // so a book's own `textLayer` class is left alone.
            const run = startContainer.nodeType === Node.TEXT_NODE
                ? startContainer.parentElement?.closest('.textLayer[data-main-rotation] span')
                : null
            const box = run?.getBoundingClientRect()
            const turn = run ? getTurn(run) : 0
            const { floated, letter } = box || startContainer.nodeType !== Node.TEXT_NODE
                ? {} : floatOf(startContainer, subRange.startOffset)
            // WebKit gives the space that ends a wrapped word a rect of its own
            const textRects = box && startContainer.parentElement.closest('foliate-word')
                ? [subRange.getBoundingClientRect()] : Array.from(subRange.getClientRects())
            for (const [i, textRect] of textRects.entries()) {
                const whole = scaled(box ? intersect(textRect, box) : textRect)
                const tag = floated ?? (i === 0 ? letter : undefined)
                if (tag) whole.float = tag
                if (turn) whole.turn = turn
                const rect = frame ? intersect(whole, frame) : whole
                whole.page = pageOf(root, rect)
                if (!frame) {
                    rects.push(whole)
                    continue
                }
                if (rect.left >= rect.right || rect.top >= rect.bottom) continue
                // Marks pad and merge rects, but never paint past the `page`.
                whole.page = whole.page ? intersect(whole.page, frame) : frame
                rects.push({ ...whole, ...scaled(rect, 1), whole })
            }
        }
        return rects
    }
    add(key, range, draw, options) {
        if (this.#map.has(key)) this.remove(key)
        if (typeof range === 'function') range = range(this.#svg.getRootNode())
        const rects = this.#getRects(range)
        const element = draw(rects, options)
        this.#svg.append(element)
        this.#map.set(key, { range, draw, options, element, rects })
    }
    remove(key) {
        if (!this.#map.has(key)) return
        this.#svg.removeChild(this.#map.get(key).element)
        this.#map.delete(key)
    }
    // Draws all marks again, or only those that reach into `box`
    redraw(box) {
        for (const obj of this.#map.values()) {
            const { range, draw, options, element } = obj
            if (box && !range.intersectsNode(box)) continue
            const rects = this.#getRects(range)
            const el = draw(rects, options)
            // in its place, so that the marks stay stacked as they were
            element.replaceWith(el)
            obj.element = el
            obj.rects = rects
        }
    }
    hitTest({ x, y }) {
        const arr = Array.from(this.#map.entries())
        // loop in reverse to hit more recently added items first
        for (let i = arr.length - 1; i >= 0; i--) {
            const tolerance = 5
            const [key, obj] = arr[i]
            for (const { left, top, right, bottom } of obj.rects) {
                if (
                    top <= y + tolerance &&
                    left <= x + tolerance &&
                    bottom > y - tolerance &&
                    right > x - tolerance
                ) {
                    return [key, obj.range, { left, top, right, bottom }]
                }
            }
        }
        return []
    }
    static underline(rects, options = {}) {
        if (isTurned(rects)) return drawTurned(Overlayer.underline, rects, options)
        const { color = 'red', width: strokeWidth = 2, padding = 0, writingMode } = options
        rects = onLine(rects, writingMode, 1)
        const g = createSVGElement('g')
        g.setAttribute('fill', color)
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr')
            for (const { right, top, height } of rects) {
                const el = createSVGElement('rect')
                el.setAttribute('x', right - strokeWidth / 2 + padding)
                el.setAttribute('y', top)
                el.setAttribute('height', height)
                el.setAttribute('width', strokeWidth)
                g.append(el)
            }
        else for (const { left, bottom, width } of rects) {
            const el = createSVGElement('rect')
            el.setAttribute('x', left)
            el.setAttribute('y', bottom - strokeWidth / 2 + padding)
            el.setAttribute('height', strokeWidth)
            el.setAttribute('width', width)
            g.append(el)
        }
        return g
    }
    static strikethrough(rects, options = {}) {
        if (isTurned(rects)) return drawTurned(Overlayer.strikethrough, rects, options)
        const { color = 'red', width: strokeWidth = 2, writingMode } = options
        rects = onLine(rects, writingMode, .5)
        const g = createSVGElement('g')
        g.setAttribute('fill', color)
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr')
            for (const { right, left, top, height } of rects) {
                const el = createSVGElement('rect')
                el.setAttribute('x', (right + left) / 2)
                el.setAttribute('y', top)
                el.setAttribute('height', height)
                el.setAttribute('width', strokeWidth)
                g.append(el)
            }
        else for (const { left, top, bottom, width } of rects) {
            const el = createSVGElement('rect')
            el.setAttribute('x', left)
            el.setAttribute('y', (top + bottom) / 2)
            el.setAttribute('height', strokeWidth)
            el.setAttribute('width', width)
            g.append(el)
        }
        return g
    }
    // A smooth wave with a crest every 9 stroke widths, `block` from crest to
    // trough. Each half wave is a quadratic curve (`q`, then `t` mirrors it),
    // starting and ending on the centre line, so the pieces of a line meet.
    static squiggly(rects, options = {}) {
        if (isTurned(rects)) return drawTurned(Overlayer.squiggly, rects, options)
        const { color = 'red', width: strokeWidth = 2, padding = 0, writingMode } = options
        rects = onLine(rects, writingMode, 1)
        const g = createSVGElement('g')
        g.setAttribute('fill', 'none')
        g.setAttribute('stroke', color)
        g.setAttribute('stroke-width', strokeWidth)
        const block = strokeWidth * 1.5
        const half = strokeWidth * 4.5
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr')
            for (const { right, top, height } of rects) {
                const el = createSVGElement('path')
                const n = Math.ceil(height / half)
                const h = height / n
                const qs = Array.from({ length: n },
                    (_, i) => i ? `t0 ${h}` : `q${block} ${h / 2} 0 ${h}`).join('')
                el.setAttribute('d', `M${right - strokeWidth / 2 + padding + block / 2} ${top}${qs}`)
                g.append(el)
            }
        else for (const { left, bottom, width } of rects) {
            const el = createSVGElement('path')
            const n = Math.ceil(width / half)
            const h = width / n
            const qs = Array.from({ length: n },
                (_, i) => i ? `t${h} 0` : `q${h / 2} ${-block} ${h} 0`).join('')
            el.setAttribute('d', `M${left} ${bottom + strokeWidth / 2 + padding - block / 2}${qs}`)
            g.append(el)
        }
        return g
    }
    // A dashed line along the same edge as `underline`. The stroke is set as a
    // style, not an attribute, so `color` may be a CSS variable.
    static dashedUnderline(rects, options = {}) {
        if (isTurned(rects)) return drawTurned(Overlayer.dashedUnderline, rects, options)
        const { color = 'red', width: strokeWidth = 1, padding = 0, writingMode,
            opacity = 1, dash = [strokeWidth * 2, strokeWidth * 2] } = options
        rects = onLine(rects, writingMode, 1)
        const g = createSVGElement('g')
        g.style.stroke = color
        g.setAttribute('stroke-opacity', opacity)
        g.setAttribute('stroke-width', strokeWidth)
        g.setAttribute('stroke-dasharray', dash.join(' '))
        const vertical = writingMode === 'vertical-rl' || writingMode === 'vertical-lr'
        for (const { left, right, top, bottom } of rects) {
            const el = createSVGElement('line')
            const [x1, y1, x2, y2] = vertical
                ? [right + padding, top, right + padding, bottom]
                : [left, bottom + padding, right, bottom + padding]
            el.setAttribute('x1', x1)
            el.setAttribute('y1', y1)
            el.setAttribute('x2', x2)
            el.setAttribute('y2', y2)
            g.append(el)
        }
        return g
    }
    static highlight(rects, options = {}) {
        if (isTurned(rects)) return drawTurned(Overlayer.highlight, rects, options)
        const {
            color = 'red',
            padding = 0,
            radius = 4,
            radiusPadding = 2,
            vertical = false,
        } = options

        const g = createSVGElement('g')
        g.setAttribute('fill', color)
        g.style.opacity = 'var(--overlayer-highlight-opacity, .3)'
        g.style.mixBlendMode = 'var(--overlayer-highlight-blend-mode, normal)'

        const lines = mergeLineRects(rects.map(rect => rect.whole ?? rect), vertical)
        for (const [index, { left, top, height, width, page }] of lines.entries()) {
            const isFirst = index === 0
            const isLast = index === lines.length - 1

            let x, y, w, h

            let radiusTopLeft, radiusTopRight, radiusBottomRight, radiusBottomLeft

            if (vertical) {
                x = left - padding
                y = top - padding - (isFirst ? radiusPadding : 0)
                w = width + padding * 2
                h = height + padding * 2 + (isFirst ? radiusPadding : 0) + (isLast ? radiusPadding : 0)
                radiusTopLeft = isFirst ? radius : 0
                radiusTopRight = isFirst ? radius : 0
                radiusBottomRight = isLast ? radius : 0
                radiusBottomLeft = isLast ? radius : 0
            } else {
                x = left - padding - (isFirst ? radiusPadding : 0)
                y = top - padding
                w = width + padding * 2 + (isFirst ? radiusPadding : 0) + (isLast ? radiusPadding : 0)
                h = height + padding * 2
                radiusTopLeft = isFirst ? radius : 0
                radiusTopRight = isLast ? radius : 0
                radiusBottomRight = isLast ? radius : 0
                radiusBottomLeft = isFirst ? radius : 0
            }

            // The caps pad past the rects, and with the page margins and gap
            // at zero the pages touch: the 2px after a column-wide image
            // painted a stripe the height of the image down the edge of the
            // next page (readest/readest#6128). Never paint past the rect's
            // own page.
            if (page) {
                const right = Math.min(x + w, page.right)
                const bottom = Math.min(y + h, page.bottom)
                x = Math.max(x, page.left)
                y = Math.max(y, page.top)
                w = right - x
                h = bottom - y
                if (w <= 0 || h <= 0) continue
            }

            const rtl = Math.min(radiusTopLeft, w / 2, h / 2)
            const rtr = Math.min(radiusTopRight, w / 2, h / 2)
            const rbr = Math.min(radiusBottomRight, w / 2, h / 2)
            const rbl = Math.min(radiusBottomLeft, w / 2, h / 2)

            if (rtl === 0 && rtr === 0 && rbr === 0 && rbl === 0) {
                const el = createSVGElement('rect')
                el.setAttribute('x', x)
                el.setAttribute('y', y)
                el.setAttribute('height', h)
                el.setAttribute('width', w)
                g.append(el)
            } else {
                const el = createSVGElement('path')
                const d = `
                M ${x + rtl} ${y}
                L ${x + w - rtr} ${y}
                ${rtr > 0 ? `Q ${x + w} ${y} ${x + w} ${y + rtr}` : `L ${x + w} ${y}`}
                L ${x + w} ${y + h - rbr}
                ${rbr > 0 ? `Q ${x + w} ${y + h} ${x + w - rbr} ${y + h}` : `L ${x + w} ${y + h}`}
                L ${x + rbl} ${y + h}
                ${rbl > 0 ? `Q ${x} ${y + h} ${x} ${y + h - rbl}` : `L ${x} ${y + h}`}
                L ${x} ${y + rtl}
                ${rtl > 0 ? `Q ${x} ${y} ${x + rtl} ${y}` : `L ${x} ${y}`}
                Z
            `.trim().replace(/\s+/g, ' ')
                el.setAttribute('d', d)
                g.append(el)
            }
        }
        return g
    }
    static outline(rects, options = {}) {
        const { color = 'red', width: strokeWidth = 3, padding = 0, radius = 3 } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', 'none')
        g.setAttribute('stroke', color)
        g.setAttribute('stroke-width', strokeWidth)
        for (const { left, top, height, width } of rects) {
            const el = createSVGElement('rect')
            el.setAttribute('x', left - padding)
            el.setAttribute('y', top - padding)
            el.setAttribute('height', height + padding * 2)
            el.setAttribute('width', width + padding * 2)
            el.setAttribute('rx', radius)
            g.append(el)
        }
        return g
    }
    static bubble(rects, options = {}) {
        const { color = '#fbbf24', writingMode, opacity = 0.85, size = 20, padding = 10 } = options
        const isVertical = writingMode === 'vertical-rl' || writingMode === 'vertical-lr'
        const g = createSVGElement('g')
        g.style.opacity = opacity
        if (rects.length === 0) return g
        rects.splice(1)
        const firstRect = rects[0]
        const x = isVertical ? firstRect.right - size + padding : firstRect.right - size + padding
        const y = isVertical ? firstRect.bottom - size + padding : firstRect.top - size + padding
        firstRect.top = y - padding
        firstRect.right = x + size + padding
        firstRect.bottom = y + size + padding
        firstRect.left = x - padding
        const bubble = createSVGElement('path')
        const s = size
        const r = s * 0.15
        // Speech bubble shape with a small tail
        // Main rounded rectangle body
        const d = `
            M ${x + r} ${y}
            h ${s - 2 * r}
            a ${r} ${r} 0 0 1 ${r} ${r}
            v ${s * 0.65 - 2 * r}
            a ${r} ${r} 0 0 1 ${-r} ${r}
            h ${-s * 0.3}
            l ${-s * 0.15} ${s * 0.2}
            l ${s * 0.05} ${-s * 0.2}
            h ${-s * 0.6 + 2 * r}
            a ${r} ${r} 0 0 1 ${-r} ${-r}
            v ${-s * 0.65 + 2 * r}
            a ${r} ${r} 0 0 1 ${r} ${-r}
            z
        `.replace(/\s+/g, ' ').trim()

        bubble.setAttribute('d', d)
        bubble.setAttribute('fill', color)
        bubble.setAttribute('stroke', 'rgba(0, 0, 0, 0.2)')
        bubble.setAttribute('stroke-width', '1')
        // Add horizontal lines inside to represent text
        const lineGroup = createSVGElement('g')
        lineGroup.setAttribute('stroke', 'rgba(0, 0, 0, 0.3)')
        lineGroup.setAttribute('stroke-width', '1.5')
        lineGroup.setAttribute('stroke-linecap', 'round')
        const lineY1 = y + s * 0.18
        const lineY2 = y + s * 0.33
        const lineY3 = y + s * 0.48
        const lineX1 = x + s * 0.2
        const lineX2 = x + s * 0.8
        const line1 = createSVGElement('line')
        line1.setAttribute('x1', lineX1)
        line1.setAttribute('y1', lineY1)
        line1.setAttribute('x2', lineX2)
        line1.setAttribute('y2', lineY1)
        const line2 = createSVGElement('line')
        line2.setAttribute('x1', lineX1)
        line2.setAttribute('y1', lineY2)
        line2.setAttribute('x2', lineX2)
        line2.setAttribute('y2', lineY2)
        const line3 = createSVGElement('line')
        line3.setAttribute('x1', lineX1)
        line3.setAttribute('y1', lineY3)
        line3.setAttribute('x2', x + s * 0.6)
        line3.setAttribute('y2', lineY3)
        lineGroup.append(line1, line2, line3)

        if (isVertical) {
            const centerX = x + s / 2
            const centerY = y + s / 2
            bubble.setAttribute('transform', `rotate(90 ${centerX} ${centerY})`)
            lineGroup.setAttribute('transform', `rotate(90 ${centerX} ${centerY})`)
        }

        g.append(bubble)
        g.append(lineGroup)
        return g
    }
    // make an exact copy of an image in the overlay
    // one can then apply filters to the entire element, without affecting them;
    // it's a bit silly and probably better to just invert images twice
    // (though the color will be off in that case if you do heu-rotate)
    static copyImage([rect], options = {}) {
        const { src } = options
        const image = createSVGElement('image')
        const { left, top, height, width } = rect
        image.setAttribute('href', src)
        image.setAttribute('x', left)
        image.setAttribute('y', top)
        image.setAttribute('height', height)
        image.setAttribute('width', width)
        return image
    }
}

