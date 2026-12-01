const createSVGElement = tag =>
    document.createElementNS('http://www.w3.org/2000/svg', tag)

let overlayerCounter = 0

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
// starts its own, and so does the far cell of a table row. A drop cap's float
// box neither hosts a strip nor joins one: it spans the lines it floats
// beside (two with the usual 2em letter at a 1.2 line-height), so folding it
// with the line rects would paint those lines over. Such rects are marked
// `tall` when collected (#getRects), which can only tell them apart from
// ordinary tall inline boxes with the element at hand.
const mergeLineRects = (rects, vertical) => {
    const [start, end, crossStart, crossEnd] = vertical
        ? ['top', 'bottom', 'left', 'right'] : ['left', 'right', 'top', 'bottom']
    const size = r => Math.max(r[crossEnd] - r[crossStart], 1)
    const merged = []
    for (const rect of rects) {
        const line = merged[merged.length - 1]
        let sameLine = false
        if (line && line.page?.left === rect.page?.left && line.page?.top === rect.page?.top) {
            const big = Math.max(size(line), size(rect))
            const gap = Math.max(line[start], rect[start]) - Math.min(line[end], rect[end])
            sameLine = !line.tall && !rect.tall
                && size(rect) < 2 * size(line) && gap > -big && gap < 2 * big
                && Math.min(line[crossEnd], rect[crossEnd]) > Math.max(line[crossStart], rect[crossStart])
        }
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

export class Overlayer {
    #svg = createSVGElement('svg')
    #map = new Map()
    #doc = null
    #clipPath = null
    #clipPathPath = null
    #clipPathId
    #inkContext = null

    constructor(doc) {
        this.#doc = doc
        this.#clipPathId = `foliate-loupe-clip-${overlayerCounter++}`
        Object.assign(this.#svg.style, {
            position: 'absolute', top: '0', left: '0',
            width: '100%', height: '100%',
            pointerEvents: 'none',
        })

        // Create a clipPath to cut a hole for the loupe.
        // We use clip-rule="evenodd" with a large outer rect and inner circle
        // to create the hole effect efficiently without mask compositing.
        const defs = createSVGElement('defs')
        this.#clipPath = createSVGElement('clipPath')
        this.#clipPath.setAttribute('id', this.#clipPathId)
        this.#clipPath.setAttribute('clipPathUnits', 'userSpaceOnUse')

        this.#clipPathPath = createSVGElement('path')
        this.#clipPathPath.setAttribute('clip-rule', 'evenodd')
        this.#clipPathPath.setAttribute('fill-rule', 'evenodd') // for older renderers

        this.#clipPath.append(this.#clipPathPath)
        defs.append(this.#clipPath)
        this.#svg.append(defs)
    }

    setHole(cx, cy, w, h, r) {
        // Define a path with a large outer rect and a capsule-shaped hole.
        // The capsule is a rounded rectangle (stadium shape) centred at (cx, cy).
        const outer = 'M -2000000 -2000000 H 4000000 V 4000000 H -2000000 Z'
        const hw = w / 2, hh = h / 2
        const cr = Math.min(r, hw, hh) // clamp corner radius
        const inner = `M ${cx - hw + cr} ${cy - hh}`
            + ` H ${cx + hw - cr}`
            + ` A ${cr} ${cr} 0 0 1 ${cx + hw} ${cy - hh + cr}`
            + ` V ${cy + hh - cr}`
            + ` A ${cr} ${cr} 0 0 1 ${cx + hw - cr} ${cy + hh}`
            + ` H ${cx - hw + cr}`
            + ` A ${cr} ${cr} 0 0 1 ${cx - hw} ${cy + hh - cr}`
            + ` V ${cy - hh + cr}`
            + ` A ${cr} ${cr} 0 0 1 ${cx - hw + cr} ${cy - hh} Z`
        this.#clipPathPath.setAttribute('d', `${outer} ${inner}`)

        this.#svg.setAttribute('clip-path', `url(#${this.#clipPathId})`)
        this.#svg.style.webkitClipPath = `url(#${this.#clipPathId})`
    }

    clearHole() {
        this.#svg.removeAttribute('clip-path')
        this.#svg.style.webkitClipPath = ''
        this.#clipPathPath.removeAttribute('d')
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
            splitRanges.push(subRange)
        }
        return splitRanges.length === 0 ? [range] : splitRanges
    }
    #getRects(range) {
        const zoom = this.#zoom
        const root = this.#doc.documentElement.getBoundingClientRect()
        const rects = []
        for (const subRange of this.#splitRange(range)) {
            // A PDF text layer (pdf.js) sets each run of text in a transparent
            // span as tall as the PDF's glyphs, in whatever font the system
            // gives its generic family. A text rect is as tall as that font's
            // ascent plus descent: 1.1 em with Roboto or Liberation Sans, but
            // 1.45 em with Noto Sans CJK, the fallback on a Chinese-locale
            // Linux without them, so highlights ran into the lines above and
            // below (readest/readest#7853). Keep each rect to its span's box.
            // pdf.js sets `data-main-rotation` on every text layer it renders,
            // so a book's own `textLayer` class is left alone.
            const { startContainer } = subRange
            const box = startContainer.nodeType === Node.TEXT_NODE
                ? startContainer.parentElement
                    ?.closest('.textLayer[data-main-rotation] span')?.getBoundingClientRect()
                : null
            for (const textRect of subRange.getClientRects()) {
                const rect = box ? {
                    left: Math.max(textRect.left, box.left),
                    top: Math.max(textRect.top, box.top),
                    right: Math.min(textRect.right, box.right),
                    bottom: Math.min(textRect.bottom, box.bottom),
                } : textRect
                // A drop cap floats its letter beside the first lines of the
                // paragraph, so the range's rect for the letter is the float
                // box, spread over the lines it floats beside. Mark it, so
                // `mergeLineRects` neither hosts a line strip with it nor
                // folds the lines into it, and tint that box as it stands:
                // the box is the height the letter reserves, so the tint
                // follows the glyph at any font-size instead of hanging off
                // one fixed edge. Vertical lines span their whole column, so
                // height alone means nothing there.
                let clipped = rect
                let tall = false
                if (!box && startContainer.nodeType === Node.TEXT_NODE) {
                    // The line height to measure against is the surrounding
                    // paragraph's: walk past inline runs and floats (a floated
                    // drop-cap span carries the letter's own scaled
                    // line-height) to the block that owns the line boxes.
                    let block = startContainer.parentElement
                    while (block) {
                        const bcs = getComputedStyle(block)
                        if (bcs.display !== 'inline' && bcs.float === 'none') break
                        block = block.parentElement
                    }
                    const cs = block && getComputedStyle(block)
                    if (cs && !cs.writingMode.startsWith('vertical')) {
                        const lineHeight = parseFloat(cs.lineHeight)
                            || parseFloat(cs.fontSize) * 1.5
                        if (rect.bottom - rect.top > 1.6 * lineHeight) {
                            tall = true
                            clipped = this.#dropCapBox(startContainer.parentElement, rect)
                        }
                    }
                }
                const scaled = {
                    left: clipped.left * zoom,
                    top: clipped.top * zoom,
                    right: clipped.right * zoom,
                    bottom: clipped.bottom * zoom,
                    width: (clipped.right - clipped.left) * zoom,
                    height: (clipped.bottom - clipped.top) * zoom,
                }
                if (tall) {
                    scaled.tall = true
                    scaled.inkBottom = clipped.inkBottom * zoom
                }
                scaled.page = pageOf(root, scaled)
                rects.push(scaled)
            }
        }
        // Level a drop cap's top with the first line's own rects, so the
        // letter's tint and the line beside it start on the same edge. The
        // float box usually starts there already; a CJK glyph's line box sits
        // a pixel or two above it, and only the measured rect can tell.
        // Without a line rect to level with — a selection of the letter alone
        // — the box top stands.
        for (const rect of rects) {
            if (!rect.tall) continue
            const tops = rects
                .filter(r => r !== rect && !r.tall
                    && r.left <= rect.right + 12 && r.right >= rect.left - 12
                    && r.top < rect.bottom && r.bottom > rect.top)
                .map(r => r.top)
            if (tops.length) {
                rect.top = Math.min(Math.min(...tops), rect.bottom - 1)
                rect.height = rect.bottom - rect.top
            }
        }
        // The float box ends on the letter's own line-height grid, which need
        // not be where the body lines end: a 2em letter runs a few pixels past
        // the second line, and a 3.2em one reaches into the fourth. Land the
        // bottom on the first body-line bottom that still holds the glyph's
        // ink, so the tint ends flush with a line of text and never cuts the
        // letter. Step the grid off the first line's rect: the range may stop
        // before the line the letter itself reaches. Never past the box.
        for (const rect of rects) {
            if (!rect.tall || rect.inkBottom == null) continue
            const lines = rects
                .filter(r => r !== rect && !r.tall
                    && r.left <= rect.right + 12 && r.right >= rect.left - 12
                    && r.top < rect.bottom && r.bottom > rect.top)
                .sort((a, b) => a.top - b.top)
            if (!lines.length) continue
            // one line only: its own box is about 78% of the paragraph's line
            const lineHeight = lines.length > 1
                ? lines[1].top - lines[0].top
                : (lines[0].bottom - lines[0].top) * 1.28
            if (!(lineHeight > 0)) continue
            for (let k = 0; k < 12; k++) {
                const candidate = lines[0].bottom + k * lineHeight
                if (candidate >= rect.inkBottom - 0.5 && candidate <= rect.bottom) {
                    rect.bottom = candidate
                    rect.height = rect.bottom - rect.top
                    break
                }
            }
        }
        return rects
    }
    // The box a drop cap tints. Its float box is the letter's own line box —
    // the height the letter reserves, the space the lines beside it are
    // pushed against — so the tint spans it whole, top to bottom, for a 2em
    // letter and a 3.5em one alike, with the glyph set inside it by the
    // font's own leading. An earlier rule is gone with it: the tint no longer
    // stops at the glyph's ink, which left the bottom margin at zero while the
    // top kept the line's ascent, an imbalance that grew with the letter's
    // size. The top is levelled with the first line afterwards (#getRects).
    // The box is a guard rail for engines that size a float's rect by its
    // line-height rather than by the font box, as Chromium does: past 2.4x
    // the glyph's ink, and only when the glyph is a real letter rather than a
    // low small-cap or a punctuation mark, the tint is pulled back to the ink
    // plus 0.4em a side. In Chromium neither padding nor line-height inflates
    // the rect, so it stays dormant there.
    #dropCapBox(el, rect) {
        const ink = this.#inkBox(el, rect)
        if (!ink) return rect
        const inkHeight = ink.bottom - ink.top
        const boxHeight = rect.bottom - rect.top
        if (!(inkHeight > 0)) return rect
        const pad = ink.fontSize * 0.4
        const shrink = boxHeight > 2.4 * inkHeight && inkHeight >= 0.55 * ink.fontSize
        return {
            left: rect.left,
            right: rect.right,
            // normally the box as it stands, widened by a glyph whose ink runs
            // past it; in the engine case above, the ink and its own leading
            top: shrink ? Math.max(rect.top, ink.top - pad) : Math.min(rect.top, ink.top),
            bottom: shrink
                ? Math.min(rect.bottom, ink.bottom + pad) : Math.max(rect.bottom, ink.bottom),
            // passed on so the collected rect can land on a body line's
            // bottom without cutting the glyph
            inkBottom: ink.bottom,
        }
    }
    // The glyph's ink inside a drop cap's float box, never past the box
    // itself: a line-height below 1 can push the ink out of it. Measured with
    // the ::first-letter font — or the floated span's own, when a book floats
    // a span directly.
    #inkBox(el, rect) {
        // The letter can come from the ::first-letter pseudo of the paragraph
        // — which a sentence <span> inside it does not report — or be a
        // floated span of its own. Walk to the nearest block box for the
        // pseudo and keep whichever of the two names the bigger font.
        let block = el
        while (block && getComputedStyle(block).display === 'inline')
            block = block.parentElement
        let style = getComputedStyle(el)
        if (block) {
            const firstLetter = getComputedStyle(block, '::first-letter')
            if (firstLetter.float !== 'none'
                && parseFloat(firstLetter.fontSize) >= parseFloat(style.fontSize))
                style = firstLetter
        }
        const fontSize = parseFloat(style.fontSize)
        const text = (el.textContent ?? '').trimStart()
        if (!fontSize || !text) return null
        this.#inkContext ??= this.#doc.createElement('canvas').getContext('2d')
        const context = this.#inkContext
        context.font =
            `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
        const {
            fontBoundingBoxAscent: fontAscent = fontSize * 0.8,
            fontBoundingBoxDescent: fontDescent = fontSize * 0.2,
            actualBoundingBoxAscent: inkAscent = 0,
            actualBoundingBoxDescent: inkDescent = 0,
        } = context.measureText(text[0])
        // The float box centers the font box between its edges; the glyph's
        // ink hangs off the baseline that box places inside it.
        const halfLeading = (rect.bottom - rect.top - (fontAscent + fontDescent)) / 2
        const baseline = rect.top + halfLeading + fontAscent
        return {
            left: rect.left,
            right: rect.right,
            top: Math.max(rect.top, baseline - inkAscent),
            bottom: Math.min(rect.bottom, baseline + inkDescent),
            fontSize,
        }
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
    redraw() {
        for (const obj of this.#map.values()) {
            const { range, draw, options, element } = obj
            this.#svg.removeChild(element)
            const rects = this.#getRects(range)
            const el = draw(rects, options)
            this.#svg.append(el)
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
        const { color = 'red', width: strokeWidth = 2, padding = 0, writingMode } = options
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
        const { color = 'red', width: strokeWidth = 2, writingMode } = options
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
    static squiggly(rects, options = {}) {
        const { color = 'red', width: strokeWidth = 2, padding = 0, writingMode } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', 'none')
        g.setAttribute('stroke', color)
        g.setAttribute('stroke-width', strokeWidth)
        const block = strokeWidth * 1.5
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr')
            for (const { right, top, height } of rects) {
                const el = createSVGElement('path')
                const n = Math.round(height / block / 1.5)
                const inline = height / n
                const ls = Array.from({ length: n },
                    (_, i) => `l${i % 2 ? -block : block} ${inline}`).join('')
                el.setAttribute('d', `M${right - strokeWidth / 2 + padding} ${top}${ls}`)
                g.append(el)
            }
        else for (const { left, bottom, width } of rects) {
            const el = createSVGElement('path')
            const n = Math.round(width / block / 1.5)
            const inline = width / n
            const ls = Array.from({ length: n },
                (_, i) => `l${inline} ${i % 2 ? block : -block}`).join('')
            el.setAttribute('d', `M${left} ${bottom + strokeWidth / 2 + padding}${ls}`)
            g.append(el)
        }
        return g
    }
    // A dashed line along the same edge as `underline`. The stroke is set as a
    // style, not an attribute, so `color` may be a CSS variable.
    static dashedUnderline(rects, options = {}) {
        const { color = 'red', width: strokeWidth = 1, padding = 0, writingMode,
            opacity = 1, dash = [strokeWidth * 2, strokeWidth * 2] } = options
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

        const lines = mergeLineRects(rects, vertical)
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

