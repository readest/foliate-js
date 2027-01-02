const pdfjsPath = path => `/vendor/pdfjs/${path}`
// The worker fetches decoder data itself and resolves a relative URL against its
// own script, which is a blob: URL when Readest wraps the worker; the JBIG2/CCITT
// decoder then fails to load and every scanned page renders blank.
const pdfjsURL = path => new URL(pdfjsPath(path), location.href).href

let pdfjsLib
let pdfjsLibPromise
const loadPDFJS = async () => {
    if (!pdfjsLibPromise) {
        pdfjsLibPromise = import('@pdfjs/pdf.min.mjs').then(() => {
            pdfjsLib = globalThis.pdfjsLib
            const workerSrc = pdfjsLib.GlobalWorkerOptions.workerSrc
            if (!workerSrc || workerSrc === './pdf.worker.mjs') {
                pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsPath('pdf.worker.min.mjs')
            }
            return pdfjsLib
        })
    }
    return pdfjsLibPromise
}

// pdf.js draws a page a slice at a time, each slice in an animation frame. A
// hidden page (screen off, background tab) runs no animation frames, so a page
// turn waited until the app was shown, and Read Aloud with it (readest #8533).
// Wait for the frame here instead: a slice draws on the next frame, or at once
// when the page is hidden or hides while it waits. The flag is private: should
// pdf.js drop it, pages draw on its own frames, only not while hidden.
const drawNextSlice = draw => {
    if (document.hidden) return draw()
    const go = () => {
        cancelAnimationFrame(frame)
        document.removeEventListener('visibilitychange', go)
        draw()
    }
    const frame = requestAnimationFrame(go)
    document.addEventListener('visibilitychange', go)
}
const startRender = (page, params) => {
    const task = page.render(params)
    const internal = task._internalRenderTask
    if (internal?._useRequestAnimationFrame) {
        internal._useRequestAnimationFrame = false
        task.onContinue = drawNextSlice
    }
    return task
}

// A reader can show a page as parts of it, one below the other, such as the
// halves of a double page: `doc.pageParts`, set when the page loads, lists the
// `left`, `top`, `width` and `height` of each in the page's points, and the `y`
// it goes to. The bitmap is drawn that way, and what lies over the page is moved
// with the part it is on, in the same order in the DOM, so selections, CFIs and
// Read Aloud are those of the whole page.
const getPartsSize = (parts, scale) => ({
    width: Math.max(...parts.map(part => part.width)) * scale,
    height: Math.max(...parts.map(part => part.y + part.height)) * scale,
})

// Draw a page into a canvas, at `x`, `y` in it
const drawPage = (page, parts, canvasContext, scale, x = 0, y = 0) => {
    const start = (x, y) => startRender(page, { canvasContext,
        viewport: page.getViewport({ scale, offsetX: x, offsetY: y }) })
    if (!parts) return start(x, y)
    let task, cancelled
    const draw = async () => {
        for (const part of parts) {
            if (cancelled) throw new Error('Rendering cancelled')
            canvasContext.save()
            canvasContext.beginPath()
            canvasContext.rect(x, y + part.y * scale, part.width * scale, part.height * scale)
            canvasContext.clip()
            task = start(x - part.left * scale, y + (part.y - part.top) * scale)
            await task.promise.finally(() => canvasContext.restore())
        }
    }
    const promise = draw()
    return { promise, task, cancel: () => {
        cancelled = true
        task.cancel()
    } }
}

// Move an element over the page, whose middle is at `x`, with the part it is on
const moveWithPart = (el, parts, x) => {
    const far = ({ left, width }) => Math.max(left - x, x - left - width)
    const { left, top, y } = parts.reduce((a, b) => far(b) < far(a) ? b : a)
    const scaled = points => `calc(${points}px * var(--total-scale-factor))`
    el.style.marginLeft = scaled(-left)
    el.style.marginTop = scaled(y - top)
}

const DC_NS = 'http://purl.org/dc/elements/1.1/'
const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'
const XMP_NS = 'http://ns.adobe.com/xap/1.0/'
const CALIBRE_NS = 'http://calibre-ebook.com/xmp-namespace'
const CALIBRE_SI_NS = 'http://calibre-ebook.com/xmp-namespace-series-index'

/** @typedef {string | number[] | Uint8Array | null | undefined} PDFMetadataValue */
/** @typedef {Record<string, PDFMetadataValue>} PDFInfo */

// PDF 32000-1, Table D.2. This mirrors pdf.js's stringToPDFString so Info
// dictionary values read natively have the same Unicode representation as
// values returned by PDFDocumentProxy.getMetadata().
const PDF_STRING_TRANSLATE_TABLE = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0x2d8, 0x2c7, 0x2c6, 0x2d9, 0x2dd, 0x2db, 0x2da, 0x2dc,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x2022, 0x2020, 0x2021, 0x2026, 0x2014, 0x2013, 0x192, 0x2044,
    0x2039, 0x203a, 0x2212, 0x2030, 0x201e, 0x201c, 0x201d, 0x2018,
    0x2019, 0x201a, 0x2122, 0xfb01, 0xfb02, 0x141, 0x152, 0x160,
    0x178, 0x17d, 0x131, 0x142, 0x153, 0x161, 0x17e, 0, 0x20ac,
]

/** @param {number[] | Uint8Array} value */
const toUint8Array = value => value instanceof Uint8Array ? value : new Uint8Array(value)

const removeEscapeSequences = value => {
    let result = ''
    let escaping = false
    for (const char of value) {
        if (char.charCodeAt(0) === 0x1b) {
            escaping = !escaping
        } else if (!escaping) {
            result += char
        }
    }
    return result
}

/** @param {PDFMetadataValue} value */
export const decodePDFString = value => {
    if (value == null || typeof value === 'string') return value
    let bytes = toUint8Array(value)
    let encoding
    if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be'
    else if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le'
    else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) encoding = 'utf-8'
    if (encoding) {
        if (encoding.startsWith('utf-16') && bytes.length % 2 === 1) bytes = bytes.slice(0, -1)
        try {
            return removeEscapeSequences(new TextDecoder(encoding, { fatal: true }).decode(bytes))
        } catch {
            // Match pdf.js: fall through to PDFDocEncoding when BOM decoding fails.
        }
    }
    const chars = []
    for (let i = 0; i < bytes.length; i++) {
        const byte = bytes[i]
        if (byte === 0x1b) {
            while (++i < bytes.length && bytes[i] !== 0x1b) {
                // Skip the escape sequence.
            }
            continue
        }
        const code = PDF_STRING_TRANSLATE_TABLE[byte]
        chars.push(String.fromCharCode(code || byte))
    }
    return chars.join('')
}

/** @param {PDFMetadataValue} value */
const decodeXMP = value => {
    if (!value) return null
    const raw = typeof value === 'string'
        ? value
        : new TextDecoder('utf-8').decode(toUint8Array(value))
    return raw.replace(/^[^<]+/, '').replaceAll(/>\\376\\377([^<]+)/g, (all, codes) => {
        const bytes = codes.replaceAll(/\\([0-3])([0-7])([0-7])/g,
            (code, d1, d2, d3) => String.fromCharCode(d1 * 64 + d2 * 8 + d3))
            .replaceAll(/&(amp|apos|gt|lt|quot);/g, (str, name) => ({
                amp: '&', apos: "'", gt: '>', lt: '<', quot: '"',
            })[name])
        const chars = ['>']
        for (let i = 0; i < bytes.length; i += 2) {
            const code = bytes.charCodeAt(i) * 256 + bytes.charCodeAt(i + 1)
            chars.push(code >= 32 && code < 127 && code !== 60 && code !== 62 && code !== 38
                ? String.fromCharCode(code)
                : `&#x${(0x10000 + code).toString(16).substring(1)};`)
        }
        return chars.join('')
    })
}

const parseXMP = raw => {
    if (!raw) return { doc: null, values: new Map() }
    let doc
    try {
        doc = new DOMParser().parseFromString(raw, 'application/xml')
    } catch {
        return { doc: null, values: new Map() }
    }
    if (doc.getElementsByTagName('parsererror').length) {
        return { doc: null, values: new Map() }
    }
    const values = new Map()
    for (const description of doc.getElementsByTagNameNS(RDF_NS, 'Description')) {
        // XMP allows a simple property as an attribute or a child element.
        const createDate = description.getAttributeNS(XMP_NS, 'CreateDate')
            || description.getElementsByTagNameNS(XMP_NS, 'CreateDate').item(0)?.textContent
        if (createDate) values.set('xmp:createdate', createDate.trim())
        for (const entry of description.children) {
            if (entry.namespaceURI !== DC_NS) continue
            const name = `dc:${entry.localName.toLowerCase()}`
            if (name === 'dc:creator' || name === 'dc:subject') {
                const container = entry.firstElementChild
                const items = container
                    ? Array.from(container.children)
                        .filter(item => item.namespaceURI === RDF_NS && item.localName === 'li')
                        .map(item => item.textContent.trim())
                    : []
                values.set(name, items)
            } else {
                values.set(name, entry.textContent.trim())
            }
        }
    }
    return { doc, values }
}

const getInfo = (info, name) =>
    decodePDFString(info?.[name] ?? info?.[name.toLowerCase()]) ?? undefined

// Keep the calendar date as written: converting its time zone can move it to
// another day. The first of several dates wins. A year below 1000 is calibre's
// 0101-01-01 for an unknown date, which it writes in local time.
const getDate = value => value?.match(/^[1-9]\d{3}(-\d\d(-\d\d)?)?/)?.[0]

const getCalibreSeries = doc => {
    const series = doc?.getElementsByTagNameNS(CALIBRE_NS, 'series').item(0)
    const name = series?.getElementsByTagNameNS(RDF_NS, 'value').item(0)?.textContent?.trim()
    if (!name) return null
    const position = series.getElementsByTagNameNS(CALIBRE_SI_NS, 'series_index')
        .item(0)?.textContent?.trim()
    return position ? { name, position } : { name }
}

/**
 * Normalize PDF Info/XMP into the metadata shape used by the full reader.
 * @param {{ info?: PDFInfo, xmp?: PDFMetadataValue }} [input]
 */
export const parsePDFMetadata = ({ info = {}, xmp = null } = {}) => {
    const raw = decodeXMP(xmp)
    const { doc, values } = parseXMP(raw)
    const metadata = {
        title: values.get('dc:title') ?? getInfo(info, 'Title'),
        author: values.get('dc:creator') ?? getInfo(info, 'Author'),
        contributor: values.get('dc:contributor'),
        description: values.get('dc:description') ?? getInfo(info, 'Subject'),
        language: values.get('dc:language'),
        publisher: values.get('dc:publisher'),
        published: getDate(values.get('dc:date')) ?? getDate(values.get('xmp:createdate')),
        subject: values.get('dc:subject'),
        identifier: values.get('dc:identifier'),
        source: values.get('dc:source'),
        rights: values.get('dc:rights'),
    }
    const series = getCalibreSeries(doc)
    if (series) metadata.belongsTo = { series }
    return metadata
}

const fetchText = async url => await (await fetch(url)).text()

// The OS accessibility "font size" setting scales every piece of WebView-rendered
// text (including this transparent selection/highlight text layer) but leaves the
// page's canvas bitmap untouched. Only the glyph *size* (a font-size) is scaled;
// the text layer's positions are percentages of the `--total-scale-factor`-sized
// container and are not. Left uncorrected the glyphs render `fontScale`x larger
// than the ones baked into the canvas, so selection and highlight rectangles
// overshoot the text into the blank margins and sit too low (readest #4480).
// Measure the scale here so render() can divide it back out of the glyph-size
// lever only. offsetHeight of a 100px/line-height-1 box reflects the OS font
// scaling but not devicePixelRatio or CSS transforms, so it isolates it.
const getFontScale = doc => {
    const probe = doc.createElement('div')
    probe.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;'
        + 'font-size:100px;line-height:1;text-size-adjust:none;-webkit-text-size-adjust:none'
    probe.textContent = 'x'
    doc.body.append(probe)
    const fontScale = probe.offsetHeight / 100
    probe.remove()
    return fontScale > 0 ? fontScale : 1
}

// pdf.js ends every printed line with a <br>, but Blink lays a <br> out in the
// text layer's own line flow whatever its CSS position: they stack down the
// layer's left edge, one line each, whichever line they end. A press in the
// margin then resolves to one of them, a spot in the text far from the pointer,
// and a selection across lines gets boxes at the page edge that the reader
// anchors its popup and handles to (readest #7505). Wrapped in a positioned
// span, a <br> leaves that flow and sits at the end of its line, and it still
// breaks the line in copied text. Measured after the text layer is laid out,
// so a layer built while hidden gets them at its first render with a size;
// a rotated page keeps pdf.js's layout. So does WebKit: its <br> has no box, so
// it is in nobody's way, and once wrapped, a word pressed at a line's start on
// an iPhone was selected from the end of the line above.
const placeLineBreaks = container => {
    if (container.querySelector('.endOfLine')) return
    const box = container.getBoundingClientRect()
    if (!box.width || !box.height || Number(container.dataset.mainRotation)) return
    if (!container.querySelector('br')?.getBoundingClientRect().height) return
    const breaks = []
    for (const br of container.querySelectorAll('br')) {
        let line = br.previousElementSibling
        // Skip other breaks, and the marker a selection moves to a line's end
        while (line?.localName === 'br' || line?.className === 'endOfContent')
            line = line.previousElementSibling
        const rect = line?.getBoundingClientRect()
        const x = !rect ? box.left
            : getComputedStyle(line).direction === 'rtl' ? rect.left : rect.right
        breaks.push([br, (x - box.left) / box.width, ((rect?.top ?? box.top) - box.top) / box.height])
    }
    for (const [br, x, y] of breaks) {
        const end = br.ownerDocument.createElement('span')
        end.className = 'endOfLine'
        end.style.left = `${x * 100}%`
        end.style.top = `${y * 100}%`
        // Read Aloud puts a space before the <br>; it must not take up room
        end.style.whiteSpace = 'normal'
        br.replaceWith(end)
        end.append(br)
    }
}

let textLayerBuilderCSS = null
let annotationLayerBuilderCSS = null

// Track active render tasks per iframe document to cancel superseded renders
const activeRenderTasks = new WeakMap()
const pendingPageRenders = new WeakMap()
// Generation counter per document to detect stale renders after async gaps
const renderGenerations = new WeakMap()
// What each document was last rendered for, so an identical re-render can be
// skipped instead of drawn again (see `render`)
const renderedFor = new WeakMap()
// The text layer built for each document, rescaled instead of rebuilt
const textLayers = new WeakMap()

// Set on the fixed-layout host while its pages preview a zoom.
const isPinching = doc => doc.defaultView?.frameElement?.getRootNode().host
    ?.hasAttribute('pinching')

// Set up panning and selection event handlers once per iframe document
export const setupPanningEvents = (doc) => {
    if (doc._readestEventsInitialized) return
    doc._readestEventsInitialized = true

    const container = doc.querySelector('.textLayer')
    if (!container) return

    let isPanning = false
    // Whether the last press has panned the page, by more than a click's jitter
    let hasPanned = false
    let startX = 0
    let startY = 0
    let lastX = 0
    let lastY = 0
    let scrollParent = null
    let isPointerSelecting = false

    const findScrollableParent = (element) => {
        let current = element
        while (current) {
            if (current !== document.body && current.nodeType === 1) {
                const style = window.getComputedStyle(current)
                const overflow = style.overflow + style.overflowY + style.overflowX
                if (/(auto|scroll)/.test(overflow)) {
                    if (current.scrollHeight > current.clientHeight ||
                        current.scrollWidth > current.clientWidth) {
                        return current
                    }
                }
            }
            if (current.parentElement) {
                current = current.parentElement
            } else if (current.parentNode && current.parentNode.host) {
                current = current.parentNode.host
            } else {
                break
            }
        }
        return window
    }

    // See `.blank` in the page's style. iOS can pick the pressed word just after
    // the finger is lifted, and nothing tells that it won't.
    let pressEnd
    const endPress = () => {
        clearTimeout(pressEnd)
        pressEnd = setTimeout(() => container.classList.remove('pressing'), 300)
    }
    container.onpointercancel = endPress

    container.onpointerdown = (e) => {
        clearTimeout(pressEnd)
        container.classList.toggle('pressing', e.pointerType !== 'mouse')
        const selection = doc.getSelection()
        const hasTextSelection = selection && selection.toString().length > 0

        const elementUnderCursor = doc.elementFromPoint(e.clientX, e.clientY)
        const hasTextUnderneath = !!elementUnderCursor?.closest('span, p')?.textContent.trim()

        if (!hasTextUnderneath && !hasTextSelection) {
            // A finger is left to scroll the page natively, and more of them
            // to the renderer.
            if (e.pointerType === 'touch') return
            isPanning = true
            startX = lastX = e.screenX
            startY = lastY = e.screenY

            const iframe = doc.defaultView?.frameElement
            if (iframe) {
                scrollParent = findScrollableParent(iframe)
                // The page is drawn a frame behind the pointer, so a quick drag
                // near its edge can run past it for a moment; keep the pointer
                // until the drag ends (readest #7009).
                container.setPointerCapture(e.pointerId)
                container.style.cursor = 'grabbing'
            }
        } else {
            isPointerSelecting = true
            container.classList.add('selecting')
        }
    }

    // The browser still runs a panning drag's default action, which selects
    // text from where the drag started (readest #6959). A page with nothing
    // to scroll doesn't pan, so a drag there still selects.
    doc.addEventListener('selectstart', (e) => {
        if (isPanning && scrollParent && scrollParent !== window) e.preventDefault()
    })

    // Letting go of the page is a click to the browser, and the reader turns the
    // page on one near its side. A pan cut short sends none, so the next press
    // anywhere, as on a link, starts afresh.
    doc.addEventListener('pointerdown', () => {
        hasPanned = false
    }, true)
    doc.addEventListener('click', (e) => {
        if (hasPanned) e.stopImmediatePropagation()
        hasPanned = false
    }, true)

    container.onpointermove = (e) => {
        if (isPanning && scrollParent) {
            // The drag may still select where there is nothing to scroll
            if (scrollParent !== window) {
                e.preventDefault()
                // Only the left button's release is a click
                if (e.buttons & 1 && Math.hypot(e.screenX - startX, e.screenY - startY) > 5)
                    hasPanned = true
            }

            // Move by the pointer's step, not by its distance from the start
            // of the drag, so a drag past the end of the document pans back as
            // soon as it turns (readest #7009).
            const dx = e.screenX - lastX
            const dy = e.screenY - lastY
            lastX = e.screenX
            lastY = e.screenY
            // Panning a zoomed page is a script write, not native scrolling, so
            // `touch-action` cannot constrain it. The renderer mirrors the
            // horizontal pan lock onto this document's root element (#5976);
            // read it back so a drag that is only slightly diagonal can't shift
            // the page sideways again.
            const lockX = doc.documentElement.style.touchAction === 'pan-y'

            if (scrollParent === window) {
                window.scrollBy(lockX ? 0 : -dx, -dy)
            } else {
                if (!lockX) scrollParent.scrollLeft -= dx
                scrollParent.scrollTop -= dy
            }
        }
    }

    // A selection point in a gap between text spans hit-tests the bare text
    // layer and snaps to the end of the page. `selecting` spreads
    // `.endOfContent` over the gaps, and it is moved right next to the end of
    // the selection that is moving, so a point on it holds the selection where
    // it is (pdf.js's text_layer_builder does the same). Keep this for as long
    // as there is a selection, not just while a pointer is down on the layer:
    // Android drags its native selection handles without sending any pointer
    // event to the page, and Chromium 148+ only spares mouse drags the jump.
    let prevRange = null
    const syncSelecting = () => {
        const selection = doc.getSelection()
        const active = isPointerSelecting || (!!selection && !selection.isCollapsed)
        container.classList.toggle('selecting', active)
        const end = container.querySelector('.endOfContent')
        if (!end) return
        if (!active || !selection?.rangeCount) {
            prevRange = null
            end.style.userSelect = ''
            if (container.lastChild !== end) container.append(end)
            return
        }
        const range = selection.getRangeAt(0)
        const modifyStart = prevRange
            && (range.compareBoundaryPoints(Range.END_TO_END, prevRange) === 0
                || range.compareBoundaryPoints(Range.START_TO_END, prevRange) === 0)
        let anchor = modifyStart ? range.startContainer : range.endContainer
        if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode
        // An end at the very start of a node belongs to the text before it.
        if (!modifyStart && range.endOffset === 0) {
            do {
                while (anchor && anchor !== container && !anchor.previousSibling)
                    anchor = anchor.parentNode
                anchor = anchor === container ? null : anchor?.previousSibling
            } while (anchor && (anchor === end || !anchor.childNodes.length))
        }
        // Next to the line, not among its words, where it would be scaled
        anchor = anchor?.closest?.('.textLayer span') ?? anchor
        if (!anchor || anchor === end || anchor === container || !container.contains(anchor)) return
        prevRange = range.cloneRange()
        end.setAttribute('cfi-inert', '')
        end.style.userSelect = 'text'
        // Moving it is a DOM mutation of its own; skip one that changes nothing.
        if (modifyStart ? end.nextSibling === anchor : end.previousSibling === anchor) return
        anchor.parentNode.insertBefore(end, modifyStart ? anchor : anchor.nextSibling)
    }
    doc.addEventListener('selectionchange', syncSelecting)

    container.onpointerup = () => {
        endPress()
        if (isPanning) {
            isPanning = false
            scrollParent = null
            container.style.cursor = 'grab'
        } else {
            isPointerSelecting = false
            syncSelecting()
        }
    }

    // Also ends a pan the browser takes over or cancels.
    container.onlostpointercapture = () => {
        if (isPanning) {
            isPanning = false
            scrollParent = null
            container.style.cursor = 'grab'
        }
    }

    doc.addEventListener('selectionchange', () => {
        const selection = doc.getSelection()
        if (selection && !selection.isCollapsed) container.classList.remove('pressing')
        if (selection && selection.toString().length > 0) {
            container.style.cursor = 'text'
        } else if (!isPanning) {
            container.style.cursor = 'grab'
        }
    })

    container.style.cursor = 'grab'
}

// iOS kills the WKWebView content process when it exceeds a per-process memory
// high-water limit (~2 GB). A device crash log for readest #5118 shows the
// foreground WebContent process reaching 2.1 GB while paging a PDF, right before
// the reader "closed". Both a page's canvas bitmap and its WebKit backing layer
// are allocated at the render scale, so their memory grows with the SQUARE of the
// device pixel ratio. Phones report dpr 3, which is the tipping factor.
// Rendering at 2x instead of 3x is still retina-sharp but uses ~2.25x less memory
// per page (the crisp, selectable text layer is a separate DOM layer, unaffected).
const MAX_RENDER_DPR = 2
// Hard ceiling on a single page's bitmap area (~3.1 Mpx ≈ 12.6 MB) so a large
// tablet page can't blow the budget even after the dpr clamp.
const MAX_CANVAS_PIXELS = 2048 * 1536
// Ceiling on a decoded image (4 bytes per pixel), a few times the page budget so
// zooming still has detail. Scanned scores carry 1-bit ~9000x12000 px pages that
// pdf.js would otherwise decode to ~430 MB bitmaps; iOS holds those in the WebKit
// GPU process, which jetsam kills past ~300 MB until WebKit gives up on the page
// and the reader reloads (readest #6521). pdf.js downscales anything larger, and
// Readest's worker hook does so without the full-size intermediate bitmap.
const MAX_IMAGE_BYTES = 4 * MAX_CANVAS_PIXELS * 4

// Only mobile WebViews get that budget. Desktop browsers have no per-process
// memory ceiling, and a page fitted to a desktop window is several times the
// budget on its own, so clamping there bought nothing and cost sharpness: the
// raster ended up coarser than the screen, the browser upscaled it into the CSS
// box, and PDF text looked blurry (readest #5251). What grows without bounds is
// a page zoomed in on: some 270 MB at 450%, and putting that on screen froze
// the next zoom. Hold it to a few screens, as the pdf.js viewer does; the
// detail canvas below keeps the part on screen sharp.
const MAX_DESKTOP_SCREENS = 3

// iPadOS reports a desktop ("Macintosh") user agent, so touch points are what
// give a tablet away.
const isMobileWebView = () => {
    const ua = navigator.userAgent
    return /Android|iPhone|iPad|iPod/i.test(ua)
        || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)
}

// The device pixel ratio to rasterise this page at: the real dpr, at least 1
// (CSS resolution). On desktop it is lowered past MAX_DESKTOP_SCREENS; on mobile
// it is clamped by both MAX_RENDER_DPR and the per-canvas pixel budget.
const getRenderDpr = (page, zoom) => {
    let dpr = devicePixelRatio || 1
    const { width, height } = page.getViewport({ scale: zoom || 1 })
    if (!isMobileWebView()) {
        // Both in CSS px, so the dpr cancels out. Some webviews report no screen.
        const max = MAX_DESKTOP_SCREENS * screen.width * screen.height || Infinity
        return Math.max(1, dpr) * Math.min(1, Math.sqrt(max / (width * height)))
    }
    dpr = Math.min(dpr, MAX_RENDER_DPR)
    const area = width * height * dpr * dpr
    if (area > MAX_CANVAS_PIXELS) dpr *= Math.sqrt(MAX_CANVAS_PIXELS / area)
    return Math.max(1, dpr)
}

// The part of the page on screen, in the page document's CSS px, or null: the
// frame's box clipped by the window and by every ancestor that clips overflow
// (the fixed-layout host scrolls a zoomed page). Preloaded spreads are hidden.
// `margin` adds what is just off the screen, in screens on each side.
const CLIPS = ['auto', 'scroll', 'hidden', 'clip']
const getParent = el => el.parentElement ?? el.parentNode?.host
// Where the page starts in its frame: a reader that crops the margins shifts it
// up and to the left.
const getPageOrigin = doc => doc.querySelector('#canvas')?.getBoundingClientRect() ?? { left: 0, top: 0 }
const getVisibleRect = (doc, margin = 0) => {
    const frame = doc.defaultView?.frameElement
    const win = frame?.ownerDocument.defaultView
    if (!win || win.getComputedStyle(frame).visibility === 'hidden') return null
    const box = frame.getBoundingClientRect()
    // Mid-pinch the frame is scaled by a transform; the re-render comes next.
    if (Math.abs(box.width - frame.offsetWidth) > 1) return null
    // innerWidth/innerHeight are rounded to whole CSS px; at a fractional dpr
    // (1080 px / 2.75) that would leave a coarse strip at the screen edge.
    const vv = win.visualViewport
    let [left, top, right, bottom] = [0, 0,
        vv?.width ?? win.innerWidth, vv?.height ?? win.innerHeight]
    for (let el = getParent(frame); el; el = getParent(el)) {
        const { overflowX, overflowY } = win.getComputedStyle(el)
        const r = el.getBoundingClientRect()
        if (CLIPS.includes(overflowX)) [left, right] = [Math.max(left, r.left), Math.min(right, r.right)]
        if (CLIPS.includes(overflowY)) [top, bottom] = [Math.max(top, r.top), Math.min(bottom, r.bottom)]
    }
    const x = (right - left) * margin, y = (bottom - top) * margin
    ;[left, top, right, bottom] = [Math.max(left - x, box.left), Math.max(top - y, box.top),
        Math.min(right + x, box.right), Math.min(bottom + y, box.bottom)]
    if (right <= left || bottom <= top) return null
    const origin = getPageOrigin(doc)
    return { box: { left: box.left + origin.left, top: box.top + origin.top },
        left, top, right, bottom }
}

// The full-page bitmap is held to a budget, so it is coarser than the screen on
// a phone (dpr 3, clamped to 2), a tablet (over the pixel budget) or a zoomed
// page, more so the further the reader zooms in (readest #7100). Each page
// also gets a "detail" canvas over just the part that is on screen, drawn at
// the full device pixel ratio, like the pdf.js viewer's detail view. Its size
// is bounded by the screen, whatever the zoom, and it is dropped once the page
// leaves the screen. Documents are held weakly: once a reader closes, nothing
// renders or scrolls to prune them, and each still holds its page's bitmap.
//
// On desktop it reaches past the screen once the reader scrolls, and is drawn
// again before they get to its edge, so the page comes in sharp. It is as large
// as the page bitmap may be. A zoom only draws what is on screen, to stay quick.
const getDetailMargin = () => isMobileWebView() ? 0 : (Math.sqrt(MAX_DESKTOP_SCREENS) - 1) / 2
const detailDocs = new Set()
const detailSources = new WeakMap()
// The zoom a page is shown at, where its last drawing is stretched to a new one
const stretchedZooms = new WeakMap()
const details = new WeakMap()
const pendingDetails = new WeakMap()
const scrollWatched = new WeakSet()
let detailTimer = null
const isPageTurning = doc => doc.defaultView?.frameElement?.parentElement
    ?.hasAttribute('data-page-turn-view')

const cancelPendingDetail = doc => {
    pendingDetails.get(doc)?.task.cancel()
    pendingDetails.delete(doc)
}

const dropDetail = doc => {
    cancelPendingDetail(doc)
    const detail = details.get(doc)
    if (!detail) return
    detail.element.remove()
    detail.canvas.width = detail.canvas.height = 0
    details.delete(doc)
}

const updateDetail = async (doc, margin = 0) => {
    // A retained turn moves the existing canvases. Re-cropping the detail to
    // the moving viewport cuts a new edge into the page and exposes a seam.
    if (isPageTurning(doc)) return
    // Keep the page sharp under the fingers, and look again once they lift.
    if (isPinching(doc)) return scheduleDetails()
    const source = detailSources.get(doc)
    // Where the page bitmap already matches the screen, there is nothing to add.
    if (!(source?.renderDpr < devicePixelRatio) || !getVisibleRect(doc, getDetailMargin()))
        return dropDetail(doc)
    // Less than a device pixel, for what rounding adds at a fractional dpr.
    const slack = 0.01
    const covers = (detail, { box, left, top, right, bottom }) => detail?.source === source
        && detail.dpr === devicePixelRatio
        && left - box.left >= detail.left - slack && right - box.left <= detail.right + slack
        && top - box.top >= detail.top - slack && bottom - box.top <= detail.bottom + slack
    const needed = getVisibleRect(doc, margin / 2)
    if (!needed) return
    if (covers(details.get(doc), needed)) return cancelPendingDetail(doc)
    // One that still covers the screen is let finish, then looked at again, or
    // a fast scroll would cancel each in turn and show none.
    if (covers(pendingDetails.get(doc), getVisibleRect(doc) ?? needed)) return
    cancelPendingDetail(doc)
    const { page, zoom, renderDpr, colorMatrix, imageRects } = source
    const dpr = devicePixelRatio
    // Whole device pixels on screen, so the bitmap maps 1:1 onto them.
    const { box, ...area } = getVisibleRect(doc, margin)
    const x0 = Math.floor(area.left * dpr), x1 = Math.ceil(area.right * dpr)
    const y0 = Math.floor(area.top * dpr), y1 = Math.ceil(area.bottom * dpr)
    const left = x0 / dpr - box.left, top = y0 / dpr - box.top
    const canvas = document.createElement('canvas')
    canvas.width = x1 - x0
    canvas.height = y1 - y0
    Object.assign(canvas.style, {
        display: 'block',
        width: `${canvas.width / dpr}px`,
        height: `${canvas.height / dpr}px`,
    })
    // Readest blends PDF canvases into the theme (`mix-blend-mode`), which would
    // let the coarse page show through, so the detail gets a copy of the page's
    // background to blend with. Cutting the coarse page away under it instead
    // takes a mask, and pieces of the page went missing while zooming, wherever
    // the browser had yet to draw that mask.
    const element = document.createElement('div')
    Object.assign(element.style, {
        position: 'absolute',
        left: `${left}px`,
        top: `${top}px`,
        isolation: 'isolate',
        backgroundColor: 'inherit',
        pointerEvents: 'none',
    })
    element.append(canvas)
    const task = drawPage(page, doc.pageParts, canvas.getContext('2d'), zoom * dpr,
        -left * dpr, -top * dpr)
    const right = left + canvas.width / dpr, bottom = top + canvas.height / dpr
    const pending = { source, dpr, element, canvas, task, left, top, right, bottom }
    pendingDetails.set(doc, pending)
    try {
        await task.promise
    } catch {
        if (pendingDetails.get(doc) === pending) pendingDetails.delete(doc)
        canvas.width = canvas.height = 0
        return
    }
    if (pendingDetails.get(doc) !== pending) return
    pendingDetails.delete(doc)
    if (isPageTurning(doc)) return
    if (isPinching(doc)) return scheduleDetails()
    if (colorMatrix) {
        const k = dpr / renderDpr
        applyPageColors(canvas, colorMatrix, imageRects.map(([a, b, c, d]) =>
            [a * k - left * dpr, b * k - top * dpr, c * k - left * dpr, d * k - top * dpr]))
    }
    // The last one stayed until now, so the page never shows coarse in between.
    dropDetail(doc)
    details.set(doc, pending)
    doc.querySelector('#canvas')?.append(element)
    if (margin) updateDetail(doc, margin)
}

const updateDetails = () => {
    detailTimer = null
    for (const ref of detailDocs) {
        const doc = ref.deref()
        if (doc?.defaultView) updateDetail(doc)
        else detailDocs.delete(ref)
    }
}

// Only the pages that scroll: another book beside them stays as it is.
const updateScrolledDetails = scroller => {
    for (const ref of detailDocs) {
        const doc = ref.deref()
        let el = doc?.defaultView?.frameElement
        while (el && el !== scroller) el = getParent(el)
        if (el) updateDetail(doc, getDetailMargin())
    }
}

const scheduleDetails = () => {
    clearTimeout(detailTimer)
    detailTimer = setTimeout(updateDetails, 150)
}

const setDetailSource = (doc, source) => {
    dropDetail(doc)
    const frame = doc.defaultView?.frameElement
    if (!detailSources.has(doc)) {
        const ref = new WeakRef(doc)
        detailDocs.add(ref)
        // Keep a ready detail fixed during the gesture, cancel pending work,
        // and refresh after either landing or cancellation without a scroll.
        if (frame?.parentElement) new MutationObserver(() => {
            const doc = ref.deref()
            if (!doc) return
            if (isPageTurning(doc)) {
                cancelPendingDetail(doc)
            } else scheduleDetails()
        }).observe(frame.parentElement, {
            attributes: true, attributeFilter: ['data-page-turn-view'],
        })
    }
    detailSources.set(doc, source)
    // Follow the reader panning or scrolling a zoomed page.
    for (let el = frame && getParent(frame); el; el = getParent(el)) {
        if (scrollWatched.has(el)) continue
        scrollWatched.add(el)
        el.addEventListener('scroll', () => isMobileWebView()
            ? scheduleDetails() : updateScrolledDetails(el), { passive: true })
    }
    // Pages drawn one after another don't put off the detail of the first.
    detailTimer ??= setTimeout(updateDetails, 150)
}

// Rec. 709 luma weights
const LUMA = [0.2126, 0.7152, 0.0722]

const parseHexColor = color => {
    const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color ?? '')?.[1]
    if (!hex) return null
    const full = hex.length === 3 ? [...hex].map(c => c + c).join('') : hex
    return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16) / 255)
}

// pdf.js's own `pageColors` filter decodes the page to linear light and then
// posterizes it into six flat tones, which crushes photos and shading
// (readest #6548). Instead, map each pixel's luma linearly onto the
// foreground -> background ramp and keep its chroma (its offset from gray):
// text and paper take the theme, shading stays smooth, and a blue link stays
// blue. Both steps are linear in RGB, so the mapping is one feColorMatrix.
export const getPageColorMatrix = ({ foreground, background } = {}) => {
    const fg = parseHexColor(foreground)
    const bg = parseHexColor(background)
    if (!fg || !bg) return null
    if (fg.every(v => v === 0) && bg.every(v => v === 1)) return null
    return [0, 1, 2].flatMap(i => [
        ...LUMA.map((w, j) => (i === j ? 1 : 0) + (bg[i] - fg[i] - 1) * w), 0, fg[i],
    ]).concat([0, 0, 0, 1, 0])
}

const pageColorFilters = new Map()
const getPageColorFilter = matrix => {
    const values = matrix.join(' ')
    let id = pageColorFilters.get(values)
    if (!id) {
        // The filter has to live in the document the canvas is created in.
        id = `foliate-pdf-page-colors-${pageColorFilters.size}`
        const div = document.createElement('div')
        div.style.cssText = 'position:absolute;width:0;height:0;visibility:hidden;contain:strict'
        div.innerHTML = `<svg width="0" height="0"><filter id="${id}"
            color-interpolation-filters="sRGB"><feColorMatrix type="matrix"
            values="${values}"/></filter></svg>`
        document.body.append(div)
        pageColorFilters.set(values, id)
    }
    return `url(#${id})`
}

const multiply = ([a, b, c, d, e, f], [a2, b2, c2, d2, e2, f2]) => [
    a * a2 + c * b2, b * a2 + d * b2,
    a * c2 + c * d2, b * c2 + d * d2,
    a * e2 + c * f2 + e, b * e2 + d * f2 + f,
]

// Replays the transforms of a page's operator list the way pdf.js's
// CanvasGraphics applies them. What a caller keeps on `state` is saved and
// restored along with them.
const replay = function* ({ fnArray, argsArray }, baseTransform) {
    const { OPS } = pdfjsLib
    const stack = []
    let state = { ctm: baseTransform }
    const save = () => {
        stack.push(state)
        state = { ...state }
    }
    for (let i = 0; i < fnArray.length; i++) {
        const args = argsArray[i]
        switch (fnArray[i]) {
            case OPS.save:
            case OPS.beginGroup:
                save()
                break
            case OPS.restore:
            case OPS.endGroup:
            case OPS.paintFormXObjectEnd:
            case OPS.endAnnotation:
                state = stack.pop() ?? state
                break
            case OPS.transform:
                state.ctm = multiply(state.ctm, args)
                break
            case OPS.paintFormXObjectBegin:
                save()
                if (args[0]) state.ctm = multiply(state.ctm, args[0])
                break
            case OPS.beginAnnotation:
                save()
                state.ctm = multiply(multiply(baseTransform, args[2]), args[3])
                break
            default:
                yield [fnArray[i], args, state]
        }
    }
}

// The device-space boxes of the raster images a page paints. Image masks are
// left out: they are filled with the current color, like text, and get themed
// with it.
const getImageRects = (operatorList, baseTransform) => {
    const { OPS } = pdfjsLib
    const rects = []
    for (const [fn, , { ctm }] of replay(operatorList, baseTransform)) {
        if (fn !== OPS.paintImageXObject && fn !== OPS.paintInlineImageXObject) continue
        // images are painted into the unit square
        const [a, b, c, d, e, f] = ctm
        const xs = [e, a + e, c + e, a + c + e]
        const ys = [f, b + f, d + f, b + d + f]
        rects.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)])
    }
    return rects
}

const IDENTITY = [1, 0, 0, 1, 0, 0]

// The text of each glyph a page draws, where it starts and ends on its baseline,
// in the page's own units and in drawing order, and what it is drawn with.
const getGlyphs = (operatorList, commonObjs) => {
    const { OPS } = pdfjsLib
    const glyphs = []
    const moveLine = (state, x, y) =>
        state.matrix = state.lineMatrix =
            multiply(state.lineMatrix ?? IDENTITY, [1, 0, 0, 1, x, y])
    for (const [fn, args, state] of replay(operatorList, IDENTITY)) {
        switch (fn) {
            case OPS.beginText:
                state.matrix = state.lineMatrix = IDENTITY
                break
            case OPS.setTextMatrix:
                state.matrix = state.lineMatrix = args[0]
                break
            case OPS.setLeadingMoveText:
                state.leading = -args[1]
                moveLine(state, ...args)
                break
            case OPS.moveText:
                moveLine(state, ...args)
                break
            case OPS.nextLine:
                moveLine(state, 0, -(state.leading ?? 0))
                break
            case OPS.setLeading:
                state.leading = args[0]
                break
            case OPS.setCharSpacing:
                state.charSpacing = args[0]
                break
            case OPS.setWordSpacing:
                state.wordSpacing = args[0]
                break
            case OPS.setHScale:
                state.hScale = args[0] / 100
                break
            case OPS.setTextRise:
                state.rise = args[0]
                break
            case OPS.setFont:
                state.font = commonObjs.has(args[0]) ? commonObjs.get(args[0]) : null
                state.fontSize = args[1]
                break
            case OPS.showText: {
                const { font, fontSize, charSpacing = 0, wordSpacing = 0, hScale = 1, rise = 0,
                    matrix = IDENTITY } = state
                if (!font || font.vertical) break
                const [a, b, c, d, e, f] = multiply(state.ctm, matrix)
                const at = x => [a * x + c * rise + e, b * x + d * rise + f]
                const unit = fontSize * (font.fontMatrix?.[0] ?? 0.001)
                let x = 0
                for (const glyph of args[0]) {
                    if (typeof glyph === 'number') {
                        x -= glyph * fontSize / 1000 * hScale
                        continue
                    }
                    const end = x + glyph.width * unit * hScale
                    const text = pdfjsLib.normalizeUnicode(glyph.unicode).replace(/[\s\p{Cf}]+/gu, '')
                    if (text) glyphs.push({ text, start: at(x), end: at(end), font, char: glyph.fontChar })
                    x = end + (charSpacing + (glyph.isSpace ? wordSpacing : 0)) * hScale
                }
                state.matrix = multiply(matrix, [1, 0, 0, 1, x, 0])
            }
        }
    }
    return glyphs
}

// Scripts whose letters stand apart. Letter spacing would pull joined ones, or
// a letter and its marks, away from each other.
const SPACEABLE = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Common}]+$/u
// How far off, in ems, the words of a line may be before it is spaced.
const MAX_DRIFT = 0.05

// Where the words of a text item are drawn, along its baseline: its glyphs are
// the next ones in drawing order, from the spot the item starts at. Null when
// the text or the width is not the item's to the letter.
const getDrawnWords = ({ str, transform, width }, glyphs, from) => {
    const [a, b, , , x, y] = transform
    const near = (p, q) => Math.abs(p - q) < 0.01
    let i = from
    while (i < glyphs.length && !(near(glyphs[i].start[0], x) && near(glyphs[i].start[1], y))) i++
    const scale = Math.hypot(a, b)
    const along = ([px, py]) => ((px - x) * a + (py - y) * b) / scale
    const words = []
    for (const { 0: word, index } of str.matchAll(/\S+/g)) {
        let start, end
        for (let n = 0; n < word.length;) {
            const glyph = glyphs[i++]
            if (!glyph || !word.startsWith(glyph.text, n)) return null
            start ??= along(glyph.start)
            end = along(glyph.end)
            n += glyph.text.length
        }
        words.push({ index, word, start, end })
    }
    return Math.abs(words.at(-1).end - width) < scale * 0.01 ? { words, next: i } : null
}

// pdf.js sets each line of text in a stand-in font and stretches it to the
// width of the drawn one, so the words inside the line drift from where they
// are drawn, by most of a letter in justified text. Give each word of such a
// line the letter spacing and the space after it that put it in place. The
// wrappers this takes are invisible to CFIs, and as the line keeps its width,
// `update()` can still rescale it.
const alignWords = (items, divs, glyphs, scale, fontScale) => {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    // Kern letters with the spaces next to them, as the page does
    ctx.fontKerning = 'normal'
    let next = 0
    items.forEach((item, i) => {
        const div = divs[i]
        const { str, dir, transform } = item
        const stretch = parseFloat(div?.style.getPropertyValue('--scale-x'))
        if (!stretch || dir !== 'ltr' || !str.trim() || !SPACEABLE.test(str)) return
        const drawn = getDrawnWords(item, glyphs, next)
        if (!drawn) return
        next = drawn.next

        const { words } = drawn
        const size = Math.hypot(transform[2], transform[3])
        const font = `${size * scale}px ${div.style.fontFamily}`
        if (ctx.font !== font) ctx.font = font
        // In ems of the line before it is stretched, as its spacing is
        const measure = text => ctx.measureText(text).width / (size * scale)
        const isOff = (x, drawnX) => Math.abs(x - drawnX) * stretch > MAX_DRIFT
        let x = 0
        let off = words[0].index > 0
        for (const word of words) {
            word.start /= size * stretch
            word.end /= size * stretch
            word.width = measure(word.word)
            word.advance = measure(`${word.word} `)
            off ||= isOff(x, word.start) || isOff(x + word.width, word.end)
            x += word.advance
        }
        if (!off) return

        const wrap = (text, letterSpacing, wordSpacing) => {
            const el = div.ownerDocument.createElement('foliate-word')
            el.setAttribute('cfi-skip', '')
            // The font size is divided by the OS's font scaling (see
            // getFontScale), which scales the letters back but not the spacing
            el.style.letterSpacing = `${(letterSpacing * fontScale).toFixed(4)}em`
            el.style.wordSpacing = `${(wordSpacing * fontScale).toFixed(4)}em`
            el.textContent = text
            return el
        }
        const wrappers = words.map(({ index, word, start, end, width, advance }, k) => {
            const after = words[k + 1]
            const letterSpacing = (end - start - width) / Array.from(word).length
            return wrap(str.slice(index, after?.index), letterSpacing,
                after ? after.start - end - (advance - width) - letterSpacing : 0)
        })
        // An item starts at its first letter, even where a space comes before it
        if (words[0].index) wrappers.unshift(wrap(str.slice(0, words[0].index), 0, -measure(' ')))
        div.replaceChildren(...wrappers)
    })
    canvas.width = canvas.height = 0
}

// Math fonts hang their tall brackets, roots and sums from the baseline, while
// the text layer sets every text a font size high, on top of it. Note on such a
// text where its ink is, as parts of the height of its box from the top.
const markTallGlyphs = (items, divs, glyphs, viewport) => {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    const inks = new Map()
    const getInk = (font, char) => {
        if (!inks.has(font)) inks.set(font, new Map())
        const known = inks.get(font)
        if (!known.has(char)) {
            ctx.font = `100px "${font.loadedName}"`
            const { actualBoundingBoxAscent: up, actualBoundingBoxDescent: down } = ctx.measureText(char)
            known.set(char, down > 60 ? [up / 100, down / 100] : null)
        }
        return known.get(char)
    }
    const keyOf = (x, y) => `${x.toFixed(1)} ${y.toFixed(1)}`
    const tall = new Map()
    for (const { start, font, char } of glyphs) {
        const ink = font.loadedName && getInk(font, char)
        if (ink) tall.set(keyOf(...start), ink)
    }
    canvas.width = canvas.height = 0
    if (!tall.size) return
    const { pageY, pageHeight } = viewport.rawDims
    items.forEach(({ transform: [a, b, c, d, x, y] }, i) => {
        const ink = tall.get(keyOf(x, y))
        const top = divs[i]?.style.top
        if (!ink || b || c || a <= 0 || d <= 0 || !top?.endsWith('%')) return
        const baseline = (pageY + pageHeight - y - parseFloat(top) / 100 * pageHeight) / d
        divs[i].dataset.ink = [baseline - ink[0], baseline + ink[1]].map(n => n.toFixed(3)).join(' ')
    })
}

// An image covering this much of the page is a scan of it: theme it like a
// page, or a scanned book would stay white in a dark theme.
const MAX_KEPT_IMAGE_COVERAGE = 0.5

const getKeptImageRects = (imageRects, width, height) => imageRects.filter(([x0, y0, x1, y1]) =>
    (x1 - x0) * (y1 - y0) < width * height * MAX_KEPT_IMAGE_COVERAGE)

// Images that meet edge to edge, such as a scan stored as a stack of strips,
// are joined into one: rounded inward one by one, the pixel row or column
// where two of them meet would be themed as if it were paper.
const joinAdjacentRects = rects => {
    const near = (a, b) => Math.abs(a - b) < 0.5
    const join = (a, b) => {
        if (near(a[0], b[0]) && near(a[2], b[2]) && a[1] <= b[3] + 0.5 && b[1] <= a[3] + 0.5)
            return [Math.max(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[3], b[3])]
        if (near(a[1], b[1]) && near(a[3], b[3]) && a[0] <= b[2] + 0.5 && b[0] <= a[2] + 0.5)
            return [Math.min(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2]), Math.min(a[3], b[3])]
        return null
    }
    const joined = [...rects]
    for (let i = 0; i < joined.length; i++) {
        for (let j = 0; j < joined.length; j++) {
            const rect = i !== j && join(joined[i], joined[j])
            if (!rect) continue
            joined[i] = rect
            joined.splice(j, 1)
            // Compare the joined rect with every other one again.
            i = -1
            break
        }
    }
    return joined
}

// The parts of pixel rect `r` outside pixel rect `c`.
const subtractRect = (r, c) => {
    const [x0, y0, x1, y1] = r
    if (c[0] >= x1 || c[2] <= x0 || c[1] >= y1 || c[3] <= y0) return [r]
    const top = Math.max(y0, c[1])
    const bottom = Math.min(y1, c[3])
    return [
        [x0, y0, x1, top],
        [x0, bottom, x1, y1],
        [x0, top, Math.max(x0, c[0]), bottom],
        [Math.min(x1, c[2]), top, x1, bottom],
    ].filter(([a, b, e, f]) => e > a && f > b)
}

// Theme the canvas, except where `imageRects` (canvas pixels) say images are.
const applyPageColors = (canvas, matrix, imageRects) => {
    const { width, height } = canvas
    // Round inward: an edge pixel the image only partly covers is blended with
    // the paper, and keeping it would outline the image in the paper color.
    const toPixels = ([x0, y0, x1, y1]) => [Math.max(0, Math.ceil(x0)), Math.max(0, Math.ceil(y0)),
        Math.min(width, Math.floor(x1)), Math.min(height, Math.floor(y1))]
    const isEmpty = ([x0, y0, x1, y1]) => x1 <= x0 || y1 <= y0
    const joined = joinAdjacentRects(imageRects).map(toPixels).filter(rect => !isEmpty(rect))
    // A joined picture spans only the extent its strips share, so what a strip
    // covers beyond it, such as an edge column, is kept on its own.
    const rest = imageRects.map(toPixels).flatMap(rect =>
        joined.reduce((parts, j) => parts.flatMap(part => subtractRect(part, j)), [rect]))
    const kept = [...joined, ...rest].filter(rect => !isEmpty(rect))
        .map(([x, y, x1, y1]) => {
            const w = x1 - x
            const h = y1 - y
            const copy = document.createElement('canvas')
            copy.width = w
            copy.height = h
            copy.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, w, h)
            return { copy, x, y }
        })
    const ctx = canvas.getContext('2d')
    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.filter = getPageColorFilter(matrix)
    ctx.drawImage(canvas, 0, 0)
    ctx.filter = 'none'
    for (const { copy, x, y } of kept) {
        ctx.drawImage(copy, x, y)
        copy.width = copy.height = 0
    }
    ctx.restore()
}

// Render one region of a page on its own, without page colors.
const renderRegion = async (page, scale, [x0, y0, x1, y1]) => {
    const x = Math.floor(x0)
    const y = Math.floor(y0)
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(x1) - x
    canvas.height = Math.ceil(y1) - y
    const viewport = page.getViewport({ scale, offsetX: -x, offsetY: -y })
    try {
        await startRender(page, { canvasContext: canvas.getContext('2d'), viewport }).promise
        return await new Promise(resolve => canvas.toBlob(resolve))
    } finally {
        canvas.width = canvas.height = 0
    }
}

// The operator list pdf.js is rendering for `renderTask`. PDFPageProxy keeps no
// public handle on it, but it stays reachable through the page's intent states.
const getRenderOperatorList = (page, renderTask) => {
    for (const { renderTasks, operatorList } of page._intentStates?.values() ?? [])
        for (const task of renderTasks ?? [])
            if (task.task === renderTask) return operatorList
}

// pdf.js keeps a page's decoded images until `page.cleanup()`, and the page
// cache below holds 16 pages. A scanned page decodes to a full-size bitmap,
// about 50 MB for a 4080x3007 scan, so 16 of them got the Android WebView
// killed in the background (readest #8358). Hold them only while a frame
// shows the page: when the reader drops a frame, stop drawing into it and
// release the page once no other frame shows it.
const frameCounts = new Map()
const watchedDocs = new WeakSet()
const watchFrame = (page, doc, signal) => {
    if (watchedDocs.has(doc) || !doc.defaultView) return
    watchedDocs.add(doc)
    frameCounts.set(page, (frameCounts.get(page) ?? 0) + 1)
    // A book can close before its frames go away. Neither a queued zoom
    // nor a scheduled detail may start after the PDF worker has stopped.
    const release = e => {
        // A frame put in the back/forward cache is shown again on Back.
        if (e.persisted || !watchedDocs.delete(doc)) return
        doc.defaultView?.removeEventListener('pagehide', release)
        signal.removeEventListener('abort', release)
        renderGenerations.delete(doc)
        redraws.get(doc)?.(false)
        redraws.delete(doc)
        activeRenderTasks.get(doc)?.cancel()
        dropDetail(doc)
        detailSources.delete(doc)
        const count = frameCounts.get(page) - 1
        if (count) return frameCounts.set(page, count)
        frameCounts.delete(page)
        page.cleanup()
    }
    doc.defaultView.addEventListener('pagehide', release)
    signal.addEventListener('abort', release)
}

// A zoom or resize draws every loaded page again, up to a dozen in scrolled
// mode. Drawn side by side they freeze the screen and delay the pages in view,
// so they take turns, nearest to the middle of the view first.
const redraws = new Map()
let isRedrawing = false
const getDistance = doc => {
    const frame = doc.defaultView?.frameElement
    if (!frame) return Infinity
    const { left, top, right, bottom } = frame.getBoundingClientRect()
    const view = frame.getRootNode().host?.getBoundingClientRect()
        ?? new DOMRect(0, 0, innerWidth, innerHeight)
    const x = view.left + view.width / 2, y = view.top + view.height / 2
    return Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom))
}
const startRedraw = () => {
    if (isRedrawing || !redraws.size) return
    const [doc] = [...redraws.keys()].sort((a, b) => getDistance(a) - getDistance(b))
    const start = redraws.get(doc)
    redraws.delete(doc)
    isRedrawing = true
    start(true)
}
// Resolves to false when a newer render of the page takes its place.
const waitToRedraw = doc => new Promise(resolve => {
    redraws.get(doc)?.(false)
    redraws.set(doc, resolve)
    // Once the renderer has laid out and scrolled the pages.
    queueMicrotask(startRedraw)
})
const endRedraw = () => {
    isRedrawing = false
    startRedraw()
}

// Both canvas tasks and streaming text layers hold on to page resources
// until cancelled, even if the source stops supplying bytes.
const waitForRender = async (task, signal) => {
    const promise = task.promise ?? task.render()
    const cancel = () => task.cancel()
    if (signal.aborted) cancel()
    signal.addEventListener('abort', cancel)
    try {
        await promise
    } finally {
        signal.removeEventListener('abort', cancel)
    }
}

const render = async (page, doc, zoom, pageColors, signal) => {
    if (!doc) return
    watchFrame(page, doc, signal)

    // fixed-layout re-renders from a ResizeObserver on any layout change,
    // including the one a page turn itself causes, so the same page gets
    // rendered twice per turn (readest #6071). Skip the work when nothing that
    // affects the output has changed.
    const signature = [zoom, pageColors?.background, pageColors?.foreground,
        pageColors?.keepImages, getFontScale(doc)].join('|')
    const rendered = renderedFor.get(doc)
    // A page turn or resize can bring the page on screen without changing it.
    if (rendered?.page === page && rendered.signature === signature) return scheduleDetails()

    // Increment generation to invalidate any in-progress render for this doc
    const generation = (renderGenerations.get(doc) || 0) + 1
    renderGenerations.set(doc, generation)
    renderedFor.set(doc, { page, signature, generation })
    // Let a later render retry after this one bails without replacing the DOM.
    // A newer render overwrites the entry with its own generation, so only the
    // render that still owns it clears it.
    const forget = () => {
        if (renderedFor.get(doc)?.generation === generation) renderedFor.delete(doc)
    }

    // Cancel any in-progress render task for this document
    const existingTask = activeRenderTasks.get(doc)
    if (existingTask) {
        existingTask.cancel()
        activeRenderTasks.delete(doc)
    }

    // Rasterise the page bitmap over-sampled (clamped for the iOS content-process
    // memory budget, see getRenderDpr / readest #5118) but lay the whole DOM out
    // at the true display size. The <canvas> element natively downscales its
    // bitmap to its CSS box, so the raster stays crisp WITHOUT scaling the
    // document. Scaling the document with `transform` promotes the whole page to
    // one over-sized GPU IOSurface that OOM-kills the iOS WebContent process on
    // zoom; scaling it with `zoom` throws off getBoundingClientRect, misplacing
    // text selection and the annotation toolbar. Neither is used: the text and
    // annotation layers live in real display coordinates.
    const renderDpr = getRenderDpr(page, zoom)
    const renderScale = zoom * renderDpr
    doc.documentElement.style.setProperty('--total-scale-factor', zoom)
    doc.documentElement.style.setProperty('--user-unit', '1')
    doc.documentElement.style.setProperty('--scale-round-x', '1px')
    doc.documentElement.style.setProperty('--scale-round-y', '1px')
    // The bitmap viewport is over-sampled; the display viewport drives the CSS
    // box, the text layer and the annotation layer (all in display coordinates).
    const renderViewport = page.getViewport({ scale: renderScale })
    const displayViewport = page.getViewport({ scale: zoom })
    const parts = doc.pageParts
    const bitmapSize = parts ? getPartsSize(parts, renderScale) : renderViewport
    const displaySize = parts ? getPartsSize(parts, zoom) : displayViewport

    // Until the page is drawn again, show its last bitmap at the new size.
    const shown = doc.querySelector('#canvas canvas')
    if (shown) {
        // No detail either, which would be drawn for the old size.
        dropDetail(doc)
        detailSources.set(doc, null)
        stretchedZooms.set(doc, zoom)
        shown.style.width = `${displaySize.width}px`
        shown.style.height = `${displaySize.height}px`
        if (!await waitToRedraw(doc)) return
        if (renderGenerations.get(doc) !== generation || !doc.defaultView) {
            forget()
            return endRedraw()
        }
    }

    // the canvas must be in the `PDFDocument`'s `ownerDocument`
    // (`globalThis.document` by default); that's where the fonts are loaded
    const canvas = document.createElement('canvas')
    // The CSS box must cover the whole page box, so the left page of a two-page
    // spread stays flush to the spine instead of exposing a one-pixel white seam
    // (#4587). At the full device pixel ratio the bitmap is rounded UP to whole
    // device pixels and the box sized to match, so it maps 1:1 onto the screen:
    // a box a fraction of a pixel off the bitmap makes the browser resample it,
    // which blurs glyph edges at Windows scales such as 125% and 150% (readest
    // #6928). A clamped render dpr can't map 1:1, so its integer-truncated bitmap
    // is scaled to the un-truncated display size.
    if (renderDpr === devicePixelRatio) {
        canvas.width = Math.ceil(bitmapSize.width - 1e-3)
        canvas.height = Math.ceil(bitmapSize.height - 1e-3)
        canvas.style.width = `${canvas.width / renderDpr}px`
        canvas.style.height = `${canvas.height / renderDpr}px`
    } else {
        canvas.width = bitmapSize.width
        canvas.height = bitmapSize.height
        canvas.style.width = `${displaySize.width}px`
        canvas.style.height = `${displaySize.height}px`
    }
    const colorMatrix = pageColors && getPageColorMatrix(pageColors)
    let renderTask, operatorList

    try {
        const canvasContext = canvas.getContext('2d')
        renderTask = drawPage(page, parts, canvasContext, renderScale)
        activeRenderTasks.set(doc, renderTask)
        operatorList = getRenderOperatorList(page, renderTask.task ?? renderTask)
        await renderTask.promise
    } catch {
        // Render was cancelled or failed — release canvas bitmap memory
        canvas.width = 0
        canvas.height = 0
        forget()
        return
    } finally {
        if (activeRenderTasks.get(doc) === renderTask) {
            activeRenderTasks.delete(doc)
        }
        if (shown) endRedraw()
    }

    const imageRects = operatorList ? getImageRects(operatorList, renderViewport.transform) : []
    let keptImageRects = colorMatrix && pageColors.keepImages
        ? getKeptImageRects(imageRects, ...(parts ? [renderViewport.width, renderViewport.height]
            : [canvas.width, canvas.height])) : []
    if (parts) keptImageRects = parts.flatMap(part => {
        const [left, top, right, bottom, y] = [part.left, part.top, part.left + part.width,
            part.top + part.height, part.y - part.top].map(v => v * renderScale)
        return keptImageRects
            .map(([x0, y0, x1, y1]) => [Math.max(x0, left) - left, Math.max(y0, top) + y,
                Math.min(x1, right) - left, Math.min(y1, bottom) + y])
            .filter(([x0, y0, x1, y1]) => x1 > x0 && y1 > y0)
    })
    if (colorMatrix) applyPageColors(canvas, colorMatrix, keptImageRects)

    // Bail out if a newer render has started or iframe was removed
    if (renderGenerations.get(doc) !== generation || !doc.defaultView) {
        canvas.width = 0
        canvas.height = 0
        forget()
        return
    }

    const canvasElement = doc.querySelector('#canvas')
    if (!canvasElement) {
        canvas.width = 0
        canvas.height = 0
        forget()
        return
    }

    // Release old canvas bitmap memory before replacing
    const oldCanvas = canvasElement.querySelector('canvas')
    if (oldCanvas) {
        oldCanvas.width = 0
        oldCanvas.height = 0
    }
    canvasElement.replaceChildren(doc.adoptNode(canvas))
    setDetailSource(doc, { page, zoom, renderDpr, colorMatrix, imageRects: keptImageRects })
    stretchedZooms.delete(doc)

    // The page is one canvas under a text layer that covers all of it, so
    // nothing marks where its images are. Let the reader find the one under a
    // point and render it on its own to copy or save (readest #6558).
    doc.getImageAt = (x, y) => {
        // At the zoom shown, which is ahead of the bitmap while a redraw waits.
        const shownZoom = stretchedZooms.get(doc) ?? zoom
        const origin = getPageOrigin(doc)
        const [px, py] = [x - origin.left, y - origin.top].map(v => v / shownZoom)
        const part = parts?.find(part => py >= part.y && py < part.y + part.height)
        if (parts && !part) return null
        const [dx, dy] = [px + (part?.left ?? 0), py + (part ? part.top - part.y : 0)]
            .map(v => v * renderScale)
        const rect = [...imageRects].reverse()
            .find(([x0, y0, x1, y1]) => dx >= x0 && dx < x1 && dy >= y0 && dy < y1)
        if (!rect) return null
        // On desktop, as sharp as the screen even where the page bitmap is not.
        const dpr = isMobileWebView() ? getRenderDpr(page, shownZoom) : Math.max(1, devicePixelRatio)
        const k = shownZoom * dpr / renderScale
        return () => renderRegion(page, renderScale * k, rect.map(v => v * k))
    }

    // Build the text layer once per page and rescale it on later renders. A
    // rebuild detaches every Range held into it, so a resize, rotation or zoom
    // made TTS skip the rest of the page it was reading.
    const container = doc.querySelector('.textLayer')
    const fontScale = getFontScale(doc)
    const kept = textLayers.get(doc)
    const rebuild = kept?.page !== page || kept.building
    if (!rebuild) kept.textLayer.update({ viewport: displayViewport })
    else {
        // A text layer still streaming in would add its text to this one
        if (kept?.building) kept.textLayer.cancel()
        // Clear text layer before re-rendering to prevent DOM accumulation
        container.replaceChildren()
        const items = []
        const textLayer = new pdfjsLib.TextLayer({
            textContentSource: (await page.streamTextContent()).pipeThrough(new TransformStream({
                transform: (chunk, controller) => {
                    items.push(...chunk.items)
                    controller.enqueue(chunk)
                },
            })),
            container, viewport: displayViewport,
        })
        const built = { page, textLayer, building: true }
        textLayers.set(doc, built)
        // A newer render cancels this one's stream, which rejects
        await waitForRender(textLayer, signal).catch(e => {
            if (renderGenerations.get(doc) === generation) throw e
        })

        // Bail out if superseded after async text layer render
        if (renderGenerations.get(doc) !== generation) {
            forget()
            return
        }
        built.building = false
        for (const span of container.querySelectorAll('span'))
            if (!span.textContent.trim()) span.classList.add('blank')
        if (parts) {
            doc.documentElement.toggleAttribute('data-page-parts', true)
            const { width, height } = getPartsSize(parts, 1)
            container.style.setProperty('--parts-width', `${width}px`)
            container.style.setProperty('--parts-height', `${height}px`)
            const viewport = page.getViewport({ scale: 1 })
            items.forEach(({ transform: [a, b, , , x, y], width }, i) => {
                const half = width / 2 / Math.hypot(a, b) || 0
                const [middle] = viewport.convertToViewportPoint(x + a * half, y + b * half)
                moveWithPart(textLayer.textDivs[i], parts, middle)
            })
        }
        if (operatorList) {
            const glyphs = getGlyphs(operatorList, page.commonObjs)
            markTallGlyphs(items, textLayer.textDivs, glyphs, displayViewport)
            alignWords(items, textLayer.textDivs, glyphs, zoom * devicePixelRatio, fontScale)
        }
    }

    // Counteract the OS font-size accessibility scaling on the text layer's glyph
    // size only (see getFontScale). `--text-scale-factor` feeds `font-size` and
    // nothing else, so dividing it leaves positions (which scale with
    // `--total-scale-factor`) aligned with the canvas at any font-size setting.
    if (fontScale !== 1) container.style.setProperty('--text-scale-factor',
        `calc(var(--total-scale-factor) * var(--min-font-size) / ${fontScale})`)
    placeLineBreaks(container)
    if (rebuild) {
        // hide "offscreen" canvases appended to document when rendering text layer
        // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/pdf_viewer.css#L51-L58
        for (const hiddenCanvas of document.querySelectorAll('.hiddenCanvasElement'))
            Object.assign(hiddenCanvas.style, {
                position: 'absolute',
                top: '0',
                left: '0',
                width: '0',
                height: '0',
                display: 'none',
            })

        // fix text selection
        // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/text_layer_builder.js#L105-L107
        const endOfContent = document.createElement('div')
        endOfContent.className = 'endOfContent'
        // iOS selects an element without children as one thing. An end of the
        // selection in this one, which is as large as the page, highlighted the
        // whole page and made the handle as tall (readest #10300).
        endOfContent.append(document.createElement('wbr'))
        container.append(endOfContent)
    }

    // Set up panning/selection event handlers once per document
    setupPanningEvents(doc)

    // Clear annotation layer before re-rendering to prevent DOM accumulation
    const div = doc.querySelector('.annotationLayer')
    div.replaceChildren()
    const linkService = {
        goToDestination: () => {},
        getDestinationHash: dest => JSON.stringify(dest),
        // pdf.js AnnotationLayer calls getAnchorUrl for named-action / GoTo link
        // annotations; without it the render rejects with "getAnchorUrl is not a
        // function" (READEST-2M). Match pdf.js SimpleLinkService, which returns ''.
        getAnchorUrl: () => '',
        addLinkAttributes: (link, url) => link.href = url,
    }
    await new pdfjsLib.AnnotationLayer({ page, viewport: displayViewport, div, linkService }).render({
        annotations: await page.getAnnotations(),
    })
    if (parts) for (const el of div.children) {
        const { left, width } = el.style
        moveWithPart(el, parts, (parseFloat(left) + parseFloat(width) / 2) / 100
            * displayViewport.width / zoom)
    }
}

const renderPage = async (page, getImageBlob, signal) => {
    const viewport = page.getViewport({ scale: 1 })
    if (getImageBlob) {
        const canvas = document.createElement('canvas')
        canvas.height = viewport.height
        canvas.width = viewport.width
        const canvasContext = canvas.getContext('2d')
        await waitForRender(startRender(page, { canvasContext, viewport }), signal)
        return new Promise(resolve => canvas.toBlob(blob => {
            // Release canvas bitmap memory after extracting the blob
            canvas.width = 0
            canvas.height = 0
            resolve(blob)
        }))
    }
    // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/text_layer_builder.css
    if (textLayerBuilderCSS == null) {
        textLayerBuilderCSS = await fetchText(pdfjsPath('text_layer_builder.css'))
    }
    // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/annotation_layer_builder.css
    if (annotationLayerBuilderCSS == null) {
        annotationLayerBuilderCSS = await fetchText(pdfjsPath('annotation_layer_builder.css'))
    }
    const data = `
        <!DOCTYPE html>
        <html lang="en">
        <meta charset="utf-8">
        <meta name="viewport" content="width=${viewport.width}, height=${viewport.height}">
        <style>
        html, body {
            margin: 0;
            padding: 0;
        }
        ${textLayerBuilderCSS}
        ${annotationLayerBuilderCSS}
        /* A justified line can have each word and each space in a run of its own.
           iOS then takes the word under a finger to start with the line. It finds
           the word when the spaces can't be selected (readest #10300). They can
           again once there is a selection, whose text would lack them. */
        @supports (-webkit-touch-callout: none) {
            .textLayer.pressing > .blank {
                -webkit-user-select: none;
            }
        }
        /* The text layer is rounded down to whole pixels and clips what is in
           it. The strip it leaves at the page's edges is not text, and on iOS a
           handle dragged over it selected from the top of the page instead
           (readest #10300). Fixed, the cover takes the whole page. */
        .textLayer.selecting .endOfContent {
            position: fixed;
            inset: 0;
        }
        /* A turned layer is transformed, which keeps the cover inside it. */
        .textLayer.selecting:not([data-main-rotation="0"]) {
            overflow: visible;
        }
        .textLayer.selecting:not([data-main-rotation="0"]) .endOfContent {
            inset: -1px;
        }
        /* The text and links of a page shown in parts go past its own box, and
           the space between them has to take a drag there too. */
        [data-page-parts] :is(.textLayer, .annotationLayer) {
            overflow: visible;
        }
        [data-page-parts] .textLayer::before,
        [data-page-parts] .textLayer.selecting .endOfContent {
            content: '';
            position: absolute;
            inset: 0 auto auto 0;
            width: calc(var(--parts-width) * var(--total-scale-factor));
            height: calc(var(--parts-height) * var(--total-scale-factor));
        }
        </style>
        <div id="canvas"></div>
        <div class="textLayer"></div>
        <div class="annotationLayer"></div>
    `
    const src = URL.createObjectURL(new Blob([data], { type: 'text/html' }))
    const onZoom = ({ doc, scale, pageColors }) => {
        if (!doc) return
        // A duplicate render can be skipped while its first bitmap/text layer
        // is still drawing. Its caller must await that work too before exposing
        // the page or capturing it for a turn.
        const previous = pendingPageRenders.get(doc)
        const current = render(page, doc, scale, pageColors, signal)
        const ready = Promise.all([previous, current]).then(() => {})
        pendingPageRenders.set(doc, ready)
        return ready.finally(() => {
            if (pendingPageRenders.get(doc) === ready) pendingPageRenders.delete(doc)
        })
    }
    return { src, data, onZoom }
}

const makeTOCItem = async (item, pdf) => {
    let pageIndex = undefined

    if (item.dest) {
        try {
            const dest = typeof item.dest === 'string'
                ? await pdf.getDestination(item.dest)
                : item.dest
            if (dest?.[0]) {
                pageIndex = await pdf.getPageIndex(dest[0])
            }
        } catch (e) {
            console.warn('Failed to get page index for TOC item:', item.title, e)
        }
    }

    return {
        label: item.title,
        href: item.dest ? JSON.stringify(item.dest) : '',
        index: pageIndex,
        subitems: item.items?.length
            ? await Promise.all(item.items.map(i => makeTOCItem(i, pdf)))
            : null,
    }
}

// Cache of decoded pdf.js page objects and their rendered HTML blobs. These are
// cheap (page metadata + a small blob URL, not the large canvas bitmap, which
// lives in the visible iframe, nor the page's decoded images, which are
// released with its last frame) so this can comfortably exceed the live-canvas
// cap in fixed-layout's scroll mode, sparing a re-parse when the reader scrolls
// back over a recently seen page.
const MAX_CACHED_PAGES = 16

// Maximum number of range reads to keep in flight at once. While parsing a
// large PDF's cross-reference and object streams, pdf.js can request hundreds
// of byte ranges in a single burst. A real HTTP transport is implicitly
// throttled by the browser's per-host connection limit (~6); the custom file
// schemes readest serves these reads through (Android's `rangefile` /
// `shouldInterceptRequest`, iOS' native file bridge) have no such limit, so
// firing every request at once floods the native handler and exhausts the
// WebView's heap, crashing on 50 MB+ PDFs (readest #3470). Throttle here.
const MAX_CONCURRENT_RANGES = 6
// Four 64 KiB chunks per slot cap six simultaneous batches at 1.5 MiB.
const MAX_BATCH_BYTES = 256 * 1024
const closed = new DOMException('PDF closed', 'AbortError')

const readRange = async (part, length) => {
    const bytes = await part.arrayBuffer()
    if (bytes.byteLength !== length) throw new Error('Incomplete PDF range')
    return bytes
}

// Each reply transfers its buffer to the worker. For browser files, fill those
// buffers directly rather than keeping a second copy of the entire batch.
const readBatch = async (part, begin, end, ranges) => {
    if (ranges.length === 1) return [await readRange(part, end - begin)]
    if (!part.stream || part.stream !== Blob.prototype.stream) {
        const bytes = await readRange(part, end - begin)
        return ranges.map(([a, b]) => bytes.slice(a - begin, b - begin))
    }
    const reader = part.stream().getReader({ mode: 'byob' })
    try {
        ranges.sort(([a], [b]) => a - b)
        return await Promise.all(ranges.map(async ([a, b]) => {
            const size = b - a
            const { value } = await reader.read(new Uint8Array(size), { min: size })
            if (value?.byteLength !== size) throw new Error('Incomplete PDF range')
            return value.buffer
        }))
    } finally {
        reader.releaseLock()
    }
}

export const makePDF = async file => {
    await loadPDFJS()
    const transport = new pdfjsLib.PDFDataRangeTransport(file.size, [])
    let active = 0
    let canBatch = true
    let opened = false
    const queue = []
    // PDFDataRangeTransport has no error callback. A missing range can keep
    // even a page's text or render promise pending after the worker stops.
    const controller = new AbortController()
    const { signal } = controller
    const guard = fn => async (...args) => {
        if (signal.aborted) throw signal.reason
        let cancel
        const aborted = new Promise((_, reject) => { cancel = () => reject(signal.reason) })
        signal.addEventListener('abort', cancel)
        try {
            return await Promise.race([fn(...args), aborted])
        } finally {
            signal.removeEventListener('abort', cancel)
        }
    }
    // A worker waiting for a failed read may never acknowledge Terminate.
    // Only take ownership of a worker created for this document.
    const port = pdfjsLib.GlobalWorkerOptions.workerPort
    const worker = pdfjsLib.PDFWorker?.create?.({ port })
    let pdf
    const destroy = (error = closed) => {
        if (signal.aborted) return
        queue.length = 0
        controller.abort(error)
        const release = () => {
            if (!port && worker && !worker.destroyed) worker.destroy()
        }
        // PDF.js normally clears these after Terminate. If the worker is
        // stuck, even cleanup() waits for a reply. Release only this
        // document's fonts, SVG filters and listener on the main thread.
        const fallback = () => {
            const target = loadingTask._transport
            try {
                target?.fontLoader?.clear?.()
                target?.filterFactory?.destroy?.()
                target?.messageHandler?.destroy?.()
            } catch (e) {
                console.warn('Failed to release PDF resources', e)
            } finally {
                release()
            }
        }
        // On a failed open, PDF.js can resume parsing after Terminate and
        // throw inside the worker. Only stop a worker we own directly.
        if (!pdf && !port && globalThis.Worker && worker?.port instanceof Worker) return fallback()
        const timeout = setTimeout(fallback, 1000)
        loadingTask.destroy().then(release, fallback).finally(() => clearTimeout(timeout))
    }
    transport.abort = () => destroy()
    const read = async () => {
        const first = queue.shift()
        let [begin, end] = first
        const ranges = [first]
        // Only join adjacent requests that are already waiting. Never wait
        // for another request or read gaps between sparse page objects.
        while (canBatch && queue.length) {
            const [low, high] = queue[0]
            if (end - begin + high - low > MAX_BATCH_BYTES) break
            if (end === low) end = high
            else if (begin === high) begin = low
            else break
            ranges.push(queue.shift())
        }
        let parts
        try {
            parts = await readBatch(file.slice(begin, end), begin, end, ranges)
        } catch {
            // Retry once at the original sizes in the same slot. Don't keep
            // asking this provider for larger reads if it cannot serve them.
            if (ranges.length > 1) canBatch = false
            for (const [low, high, tries = 0] of ranges) {
                if (signal.aborted) return
                try {
                    const part = await readRange(file.slice(low, high), high - low)
                    if (!signal.aborted) transport.onDataRange(low, part)
                } catch (error) {
                    if (!opened) throw error
                    // PDF.js keeps waiting and never asks again. Read it again
                    // later, so that an open book streamed from a server
                    // outlives a dropped connection.
                    setTimeout(() => transport.requestDataRange(low, high, tries + 1),
                        Math.min(1000 * 2 ** tries, 10000))
                }
            }
            return
        }
        for (const [i, [low]] of ranges.entries()) {
            if (signal.aborted) return
            transport.onDataRange(low, parts[i])
        }
    }
    const pump = () => {
        while (active < MAX_CONCURRENT_RANGES && queue.length) {
            active++
            read().catch(destroy).finally(() => { active--; pump() })
        }
    }
    transport.requestDataRange = (begin, end, tries) => {
        if (signal.aborted) return
        queue.push([begin, end, tries])
        pump()
    }
    const loadingTask = pdfjsLib.getDocument({
        worker,
        range: transport,
        wasmUrl: pdfjsURL(''),
        cMapUrl: pdfjsURL('cmaps/'),
        standardFontDataUrl: pdfjsURL('standard_fonts/'),
        isEvalSupported: false,
        // Readest's worker hook shrinks those images as it decodes them. It runs
        // in a blob: worker, which on iOS can't fetch tauri:// URLs, so the page
        // fetches the decoder data (JBIG2/CCITT wasm, CMaps, fonts) for it.
        ...(isMobileWebView()
            ? { canvasMaxAreaInBytes: MAX_IMAGE_BYTES, useWorkerFetch: false }
            : {}),
        // Android has none of the system fonts pdf.js tries for a standard font
        // the PDF doesn't embed (Times New Roman, Arial...), so it would fall
        // back to a wider generic font squeezed into the PDF's glyph widths.
        // Draw them from pdf.js' bundled fonts instead, as its own viewer does
        // on Android (pdf.js #18210; readest #8356).
        ...(/Android/.test(navigator.userAgent) ? { useSystemFonts: false } : {}),
    })
    try {
        pdf = await guard(() => loadingTask.promise)()
        const book = await guard(makeBook)(pdf, signal, guard, destroy)
        opened = true
        return book
    } catch (error) {
        destroy(error)
        throw error
    }
}

const makeBook = async (pdf, signal, guard, destroy) => {
    // Get viewport dimensions from first page for fixed-layout rendering
    const firstPage = await pdf.getPage(1)
    const firstViewport = firstPage.getViewport({ scale: 1 })
    const book = { rendition: {
        layout: 'pre-paginated',
        viewport: { width: firstViewport.width, height: firstViewport.height },
    } }

    const { metadata, info } = await pdf.getMetadata() ?? {}
    book.metadata = parsePDFMetadata({ info, xmp: metadata?.getRaw?.() })

    // PDFs bound right-to-left (Japanese photo books, manga) declare it in the
    // catalog's ViewerPreferences; surface it as book.dir so the fixed-layout
    // renderer pairs and orders two-page spreads right-to-left.
    const viewerPreferences = await pdf.getViewerPreferences().catch(() => null)
    const direction = viewerPreferences?.get?.('Direction')
        ?? viewerPreferences?.Direction
    if (direction === 'R2L') book.dir = 'rtl'

    const outline = await pdf.getOutline()
    book.toc = outline ? await Promise.all(outline.map(item => makeTOCItem(item, pdf))) : null

    // Page labels (PDF 32000-1 §12.4.2) are the numbers printed on the pages
    // -- roman-numeral front matter, a body that restarts at 1 -- and are what
    // the book's own TOC means by "page 139", as opposed to the physical index
    // into the file. Expose them as the page list so they reach readers through
    // the same `pageItem` channel as an EPUB page-list nav. Like PDF.js, ignore
    // labels that merely restate the physical page numbers or are all empty.
    const labels = await pdf.getPageLabels().catch(() => null)
    book.pageList = labels?.some((label, i) => label && label !== String(i + 1))
        ? labels.map((label, i) => ({ label, href: JSON.stringify(i), index: i }))
        : null

    const cache = new Map()
    const pageCache = new Map()
    const getPage = async (i) => {
        const cached = pageCache.get(i)
        if (cached) {
            // Move to end for LRU ordering
            pageCache.delete(i)
            pageCache.set(i, cached)
            return cached
        }
        const page = await pdf.getPage(i + 1)
        if (signal.aborted) throw signal.reason
        pageCache.set(i, page)

        // Evict oldest pages when over limit, freeing internal page data
        while (pageCache.size > MAX_CACHED_PAGES) {
            const oldestKey = pageCache.keys().next().value
            const oldPage = pageCache.get(oldestKey)
            pageCache.delete(oldestKey)
            oldPage?.cleanup()
        }

        return page
    }
    book.sections = Array.from({ length: pdf.numPages }).map((_, i) => ({
        id: i,
        load: guard(async () => {
            const cached = cache.get(i)
            if (cached) {
                // Move to end for LRU ordering
                cache.delete(i)
                cache.set(i, cached)
                return cached
            }
            const url = await renderPage(await getPage(i), false, signal)
            if (signal.aborted) {
                URL.revokeObjectURL(url.src)
                throw signal.reason
            }
            const zoom = guard(url.onZoom)
            url.onZoom = options => zoom(options).catch(error => {
                if (error !== closed) throw error
            })
            cache.set(i, url)

            // Evict oldest render results when over limit
            while (cache.size > MAX_CACHED_PAGES) {
                const oldestKey = cache.keys().next().value
                const oldEntry = cache.get(oldestKey)
                cache.delete(oldestKey)
                if (oldEntry?.src) URL.revokeObjectURL(oldEntry.src)
            }

            return url
        }),
        createDocument: guard(async () => {
            const page = await getPage(i)
            const doc = document.implementation.createHTMLDocument('')

            const canvas = doc.createElement('div')
            canvas.id = 'canvas'
            doc.body.appendChild(canvas)

            const textLayer = doc.createElement('div')
            textLayer.className = 'textLayer'
            doc.body.appendChild(textLayer)

            const annotationLayer = doc.createElement('div')
            annotationLayer.className = 'annotationLayer'
            doc.body.appendChild(annotationLayer)

            // TextLayer requires canvas 2d context for font metrics;
            // fall back to manual span construction when unavailable
            const probe = doc.createElement('canvas')
            if (probe.getContext?.('2d')) {
                const textLayerInstance = new pdfjsLib.TextLayer({
                    textContentSource: await page.streamTextContent(),
                    container: textLayer, viewport: page.getViewport({ scale: 1 }),
                })
                await waitForRender(textLayerInstance, signal)
            } else {
                const content = await page.getTextContent()
                for (const item of content.items) {
                    if (item.str) {
                        const span = doc.createElement('span')
                        span.textContent = item.str
                        textLayer.appendChild(span)
                    }
                }
            }
            return doc
        }),
        size: 1000,
    }))
    book.isExternal = uri => /^\w+:/i.test(uri)
    // TOC hrefs are JSON-encoded destinations (named or explicit); page-list
    // hrefs are JSON-encoded page indices.
    book.resolveHref = guard(async href => {
        const parsed = JSON.parse(href)
        if (typeof parsed === 'number') return { index: parsed }
        const dest = typeof parsed === 'string'
            ? await pdf.getDestination(parsed) : parsed
        const index = await pdf.getPageIndex(dest[0])
        return { index }
    })
    book.splitTOCHref = guard(async href => {
        if (!href) return [null, null]
        const parsed = JSON.parse(href)
        if (typeof parsed === 'number') return [parsed, null]
        const dest = typeof parsed === 'string'
            ? await pdf.getDestination(parsed) : parsed
        try {
            const index = await pdf.getPageIndex(dest[0])
            return [index, null]
        } catch (e) {
            console.warn('Error getting page index for href', href, e)
            return [null, null]
        }
    })
    book.getTOCFragment = doc => doc.documentElement
    book.getCover = guard(async () => renderPage(await pdf.getPage(1), true, signal))
    // Render a page to a small JPEG for thumbnail previews, with its longer
    // edge scaled to `maxSize` pixels.
    book.getPageThumbnail = guard(async (index, maxSize) => {
        const page = await pdf.getPage(index + 1)
        const { width, height } = page.getViewport({ scale: 1 })
        const viewport = page.getViewport({ scale: maxSize / Math.max(width, height) })
        const canvas = document.createElement('canvas')
        canvas.width = Math.ceil(viewport.width)
        canvas.height = Math.ceil(viewport.height)
        try {
            const task = startRender(page, { canvasContext: canvas.getContext('2d'), viewport })
            await waitForRender(task, signal)
        } catch (e) {
            canvas.width = 0
            canvas.height = 0
            throw e
        } finally {
            // pdf.js shares page objects, so leave pages the reader holds alone
            if (!pageCache.has(index)) page.cleanup()
        }
        return new Promise(resolve => canvas.toBlob(blob => {
            canvas.width = 0
            canvas.height = 0
            resolve(blob)
        }, 'image/jpeg', 0.8))
    })
    signal.addEventListener('abort', () => {
        // Clean up all cached canvases and revoke blob URLs
        for (const [, entry] of cache) {
            if (entry?.src) URL.revokeObjectURL(entry.src)
        }
        cache.clear()
        for (const [, page] of pageCache) {
            page?.cleanup()
        }
        pageCache.clear()
    }, { once: true })
    book.destroy = () => { destroy() }
    return book
}
