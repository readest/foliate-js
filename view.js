import * as CFI from './epubcfi.js'
import { TOCProgress, SectionProgress, PageProgress } from './progress.js'
import { Overlayer } from './overlayer.js'
import { textWalker } from './text-walker.js'
import { CHUNK_ATTRIBUTE } from './section-chunks.js'

const SEARCH_PREFIX = 'foliate-search:'

const NOTE_PREFIX = 'foliate-note:'

const isZip = async file => {
    const arr = new Uint8Array(await file.slice(0, 4).arrayBuffer())
    return arr[0] === 0x50 && arr[1] === 0x4b && arr[2] === 0x03 && arr[3] === 0x04
}

const isPDF = async file => {
    const arr = new Uint8Array(await file.slice(0, 5).arrayBuffer())
    return arr[0] === 0x25
        && arr[1] === 0x50 && arr[2] === 0x44 && arr[3] === 0x46
        && arr[4] === 0x2d
}

const isCBZ = ({ name, type }) =>
    type === 'application/vnd.comicbook+zip' || name.endsWith('.cbz')

const isFB2 = ({ name, type }) =>
    type === 'application/x-fictionbook+xml' || name.endsWith('.fb2')

const isFBZ = ({ name, type }) =>
    type === 'application/x-zip-compressed-fb2'
    || name.endsWith('.fb2.zip') || name.endsWith('.fbz')

const makeZipLoader = async file => {
    const { configure, ZipReader, BlobReader, TextWriter, BlobWriter } =
        await import('./vendor/zip.js')
    configure({ useWebWorkers: false })
    const reader = new ZipReader(new BlobReader(file))
    const entries = await reader.getEntries()
    const map = new Map(entries.map(entry => [entry.filename, entry]))
    const load = f => (name, ...args) =>
        map.has(name) ? f(map.get(name), ...args) : null
    const loadText = load(entry => entry.getData(new TextWriter()))
    const loadBlob = load((entry, type) => entry.getData(new BlobWriter(type)))
    const getSize = name => map.get(name)?.uncompressedSize ?? 0
    return { entries, loadText, loadBlob, getSize }
}

const getFileEntries = async entry => entry.isFile ? entry
    : (await Promise.all(Array.from(
        await new Promise((resolve, reject) => entry.createReader()
            .readEntries(entries => resolve(entries), error => reject(error))),
        getFileEntries))).flat()

const makeDirectoryLoader = async entry => {
    const entries = await getFileEntries(entry)
    const files = await Promise.all(
        entries.map(entry => new Promise((resolve, reject) =>
            entry.file(file => resolve([file, entry.fullPath]),
                error => reject(error)))))
    const map = new Map(files.map(([file, path]) =>
        [path.replace(entry.fullPath + '/', ''), file]))
    const decoder = new TextDecoder()
    const decode = x => x ? decoder.decode(x) : null
    const getBuffer = name => map.get(name)?.arrayBuffer() ?? null
    const loadText = async name => decode(await getBuffer(name))
    const loadBlob = name => map.get(name)
    const getSize = name => map.get(name)?.size ?? 0
    return { loadText, loadBlob, getSize }
}

export class ResponseError extends Error {}
export class NotFoundError extends Error {}
export class UnsupportedTypeError extends Error {}

const fetchFile = async url => {
    const res = await fetch(url)
    if (!res.ok) throw new ResponseError(
        `${res.status} ${res.statusText}`, { cause: res })
    return new File([await res.blob()], new URL(res.url).pathname)
}

export const makeBook = async file => {
    if (typeof file === 'string') file = await fetchFile(file)
    let book
    if (file.isDirectory) {
        const loader = await makeDirectoryLoader(file)
        const { EPUB } = await import('./epub.js')
        book = await new EPUB(loader).init()
    }
    else if (!file.size) throw new NotFoundError('File not found')
    else if (await isZip(file)) {
        const loader = await makeZipLoader(file)
        if (isCBZ(file)) {
            const { makeComicBook } = await import('./comic-book.js')
            book = makeComicBook(loader, file)
        }
        else if (isFBZ(file)) {
            const { makeFB2 } = await import('./fb2.js')
            const { entries } = loader
            const entry = entries.find(entry => entry.filename.endsWith('.fb2'))
            const blob = await loader.loadBlob((entry ?? entries[0]).filename)
            book = await makeFB2(blob)
        }
        else {
            const { EPUB } = await import('./epub.js')
            book = await new EPUB(loader).init()
        }
    }
    else if (await isPDF(file)) {
        const { makePDF } = await import('./pdf.js')
        book = await makePDF(file)
    }
    else {
        const { isMOBI, MOBI } = await import('./mobi.js')
        if (await isMOBI(file)) {
            const fflate = await import('./vendor/fflate.js')
            book = await new MOBI({ unzlib: fflate.unzlibSync }).open(file)
        }
        else if (isFB2(file)) {
            const { makeFB2 } = await import('./fb2.js')
            book = await makeFB2(file)
        }
    }
    if (!book) throw new UnsupportedTypeError('File type not supported')
    return book
}

class CursorAutohider {
    #timeout
    #el
    #check
    #state
    constructor(el, check, state = {}) {
        this.#el = el
        this.#check = check
        this.#state = state
        if (this.#state.hidden) this.hide()
        this.#el.addEventListener('mousemove', ({ screenX, screenY }) => {
            // check if it actually moved
            if (screenX === this.#state.x && screenY === this.#state.y) return
            this.#state.x = screenX, this.#state.y = screenY
            this.show()
            if (this.#timeout) clearTimeout(this.#timeout)
            if (check()) this.#timeout = setTimeout(this.hide.bind(this), 1000)
        }, false)
    }
    cloneFor(el) {
        return new CursorAutohider(el, this.#check, this.#state)
    }
    #hasSelection() {
        const selection = this.#el.ownerDocument?.getSelection()
        return selection ? !selection.isCollapsed : false
    }
    hide() {
        // The pointer is what the reader aims a selection with, so leave it
        // alone while one stands: a paused drag, or a double-click word
        // select (which fires no mousemove at all), would otherwise blank it.
        if (this.#hasSelection()) return
        this.#el.style.cursor = 'none'
        this.#state.hidden = true
    }
    show() {
        this.#el.style.removeProperty('cursor')
        this.#state.hidden = false
    }
}

class History extends EventTarget {
    #arr = []
    #index = -1
    pushState(x) {
        const last = this.#arr[this.#index]
        if (last === x || last?.fraction && last.fraction === x.fraction) return
        this.#arr[++this.#index] = x
        this.#arr.length = this.#index + 1
        this.dispatchEvent(new Event('index-change'))
    }
    replaceState(x) {
        const index = this.#index
        this.#arr[index] = x
    }
    back() {
        const index = this.#index
        if (index <= 0) return
        const detail = { state: this.#arr[index - 1] }
        this.#index = index - 1
        this.dispatchEvent(new CustomEvent('popstate', { detail }))
        this.dispatchEvent(new Event('index-change'))
    }
    forward() {
        const index = this.#index
        if (index >= this.#arr.length - 1) return
        const detail = { state: this.#arr[index + 1] }
        this.#index = index + 1
        this.dispatchEvent(new CustomEvent('popstate', { detail }))
        this.dispatchEvent(new Event('index-change'))
    }
    get canGoBack() {
        return this.#index > 0
    }
    get canGoForward() {
        return this.#index < this.#arr.length - 1
    }
    clear() {
        this.#arr = []
        this.#index = -1
    }
}

const languageInfo = lang => {
    if (!lang) return {}
    try {
        const canonical = Intl.getCanonicalLocales(lang)[0]
        const locale = new Intl.Locale(canonical)
        const isCJK = ['zh', 'ja', 'kr'].includes(locale.language)
        const direction = (locale.getTextInfo?.() ?? locale.textInfo)?.direction
        return { canonical, locale, isCJK, direction }
    } catch (e) {
        console.warn(e)
        return {}
    }
}

export class View extends HTMLElement {
    #root = this.attachShadow({ mode: 'open' })
    #sectionProgress
    #tocProgress
    #pageProgress
    #cfiProgress
    #relocated // what the renderer last reported
    #searchResults = new Map()
    #overlayerListeners = new WeakMap()
    #hoveredDoc = null
    #cursorAutohider = new CursorAutohider(this, () =>
        this.hasAttribute('autohide-cursor'))
    isFixedLayout = false
    lastLocation
    history = new History()
    constructor() {
        super()
        this.history.addEventListener('popstate', ({ detail }) =>
            this.goToHistoryState(detail.state))
    }
    // Back and Forward land here: go to a history entry without pushing one.
    // It resolves once the renderer has gone there, so a wrapper can tell when
    // the jump ends.
    async goToHistoryState(state) {
        // a book can resolve a target asynchronously (KF8's resolveHref)
        const resolved = await this.resolveNavigation(state)
        await this.renderer.goTo({ ...resolved, focus: true })
    }
    async open(book) {
        if (typeof book === 'string'
        || typeof book.arrayBuffer === 'function'
        || book.isDirectory) book = await makeBook(book)
        this.book = book
        this.language = languageInfo(book.metadata?.language)

        await this.#initProgress()
        this.#cfiProgress = new PageProgress(book, this.resolveNavigation.bind(this))

        this.isFixedLayout = this.book.rendition?.layout === 'pre-paginated'
        if (this.isFixedLayout) {
            await import('./fixed-layout.js')
            this.renderer = document.createElement('foliate-fxl')
        } else {
            await import('./paginator.js')
            this.renderer = document.createElement('foliate-paginator')
        }
        this.renderer.setAttribute('exportparts', 'head,foot,filter,container')
        // What the host puts in the view's `end-page` slot goes on the page
        // after the book's last one (the renderer's `end-page` attribute)
        const endPage = document.createElement('slot')
        endPage.name = endPage.slot = 'end-page'
        this.renderer.append(endPage)
        this.renderer.addEventListener('load', e => this.#onLoad(e.detail))
        this.renderer.addEventListener('relocate', e => this.#onRelocate(e.detail))
        // A page painted for a capture, then null once the reading position is back
        this.renderer.addEventListener('preview', ({ detail }) => this.#emit('preview',
            detail && { ...this.#locate(detail), cfi: this.getCFI(detail.index, detail.range),
                range: detail.range, page: detail.page, pages: detail.pages, atEnd: detail.atEnd }))
        this.renderer.addEventListener('create-overlayer', e =>
            e.detail.attach(this.#createOverlayer(e.detail)))
        this.renderer.open(book)
        this.#root.append(this.renderer)

        if (book.sections.some(section => section.mediaOverlay)) {
            const activeClass = book.media.activeClass
            const playbackActiveClass = book.media.playbackActiveClass
            this.mediaOverlay = book.getMediaOverlay()
            let lastActive
            this.mediaOverlay.addEventListener('highlight', e => {
                const resolved = this.resolveNavigation(e.detail.text)
                this.renderer.goTo(resolved)
                    .then(() => {
                        const { doc } = this.renderer.getContents()
                            .find(x => x.index = resolved.index)
                        const el = resolved.anchor(doc)
                        el.classList.add(activeClass)
                        if (playbackActiveClass) el.ownerDocument
                            .documentElement.classList.add(playbackActiveClass)
                        lastActive = new WeakRef(el)
                    })
            })
            this.mediaOverlay.addEventListener('unhighlight', () => {
                const el = lastActive?.deref()
                if (el) {
                    el.classList.remove(activeClass)
                    if (playbackActiveClass) el.ownerDocument
                        .documentElement.classList.remove(playbackActiveClass)
                }
            })
        }
    }
    async #initProgress() {
        const { book } = this
        if (!book.splitTOCHref || !book.getTOCFragment) return
        const ids = book.sections.map(s => s.id)
        const splitHref = book.splitTOCHref.bind(book)
        const getFragment = book.getTOCFragment.bind(book)
        const tocProgress = new TOCProgress()
        await tocProgress.init({
            toc: book.toc ?? [], ids, splitHref, getFragment })
        const pageProgress = new TOCProgress()
        await pageProgress.init({
            toc: book.pageList ?? [], ids, splitHref, getFragment })
        this.#sectionProgress = new SectionProgress(book.sections, 1500, 1600)
        this.#tocProgress = tocProgress
        this.#pageProgress = pageProgress
    }
    // The open book got more sections after its last one, as a feed gets new
    // articles. The page on show stays; only its place in the book is new.
    async extend() {
        this.renderer.extend(this.book)
        await this.#initProgress()
        if (this.#relocated) this.#onRelocate({ ...this.#relocated, reason: 'anchor' })
    }
    close() {
        this.renderer?.destroy()
        this.renderer?.remove()
        this.#relocated = null
        this.#sectionProgress = null
        this.#tocProgress = null
        this.#pageProgress = null
        this.#cfiProgress = null
        this.#searchResults = new Map()
        this.lastLocation = null
        this.history.clear()
        this.tts = null
        this.mediaOverlay = null
    }
    goToTextStart() {
        return this.goTo(this.book.landmarks
            ?.find(m => m.type.includes('bodymatter') || m.type.includes('text'))
            ?.href ?? this.book.sections.findIndex(s => s.linear !== 'no'))
    }
    async init({ lastLocation, showTextStart }) {
        const resolved = lastLocation ? this.resolveNavigation(lastLocation) : null
        if (resolved) {
            await this.renderer.goTo(resolved)
            this.history.pushState(lastLocation)
        }
        else if (showTextStart) await this.goToTextStart()
        else {
            this.history.pushState(0)
            await this.next()
        }
    }
    #emit(name, detail, cancelable) {
        return this.dispatchEvent(new CustomEvent(name, { detail, cancelable }))
    }
    #locate({ range, index, fraction, size }) {
        const progress = this.#sectionProgress?.getProgress(index, fraction, size) ?? {}
        const tocItem = this.#tocProgress?.getProgress(index, range)
        const pageItem = this.#pageProgress?.getProgress(index, range)
        return { ...progress, tocItem, pageItem }
    }
    #onRelocate(detail) {
        this.#relocated = detail
        const { reason, range, index } = detail
        const location = this.#locate(detail)
        const cfi = this.getCFI(index, range)
        this.lastLocation = { ...location, cfi, range }
        // A page that is gone gets no mouse events to end the hover with
        if (this.#hoveredDoc
        && !this.renderer.getContents().some(({ doc }) => doc === this.#hoveredDoc))
            this.#hoverAnnotation(null)
        if (reason === 'snap' || reason === 'page' || reason === 'scroll')
            this.history.replaceState(cfi)
        this.#emit('relocate', this.lastLocation)
    }
    #onLoad({ doc, index }) {
        // set language and dir if not already set
        doc.documentElement.lang ||= this.language.canonical ?? ''
        if (!this.language.isCJK)
            doc.documentElement.dir ||= this.language.direction ?? ''

        this.#handleLinks(doc, index)
        this.#cursorAutohider.cloneFor(doc.documentElement)

        this.#emit('load', { doc, index })
    }
    #handleLinks(doc, index) {
        const { book } = this
        const section = book.sections[index]
        doc.addEventListener('click', e => {
            const a = e.target.closest('a[href]')
            if (!a) return
            e.preventDefault()
            const href_ = a.getAttribute('href')
            const href = section?.resolveHref?.(href_) ?? href_
            if (book?.isExternal?.(href))
                Promise.resolve(this.#emit('external-link', { a, href }, true))
                    .then(x => x ? globalThis.open(href, '_blank') : null)
                    .catch(e => console.error(e))
            else {
                let internalHref = href
                if (!book.resolveHref(href)) {
                    const hashIndex = href_.indexOf('#')
                    if (hashIndex >= 0) {
                        const hash = href_.slice(hashIndex)
                        internalHref = section?.resolveHref?.(hash) ?? href
                    }
                }
                Promise.resolve(this.#emit('link', { a, href: internalHref }, true))
                    .then(x => x ? this.goTo(internalHref, { focus: true }) : null)
                    .catch(e => console.error(e))
            }
        })
    }
    async addAnnotation(annotation, remove) {
        const { value } = annotation
        if (value.startsWith(SEARCH_PREFIX)) {
            const cfi = value.replace(SEARCH_PREFIX, '')
            const { index, anchor } = await this.resolveNavigation(cfi)
            const obj = this.#getOverlayer(index, anchor)
            if (obj) {
                const { overlayer, doc } = obj
                if (remove) {
                    overlayer.remove(value)
                    return
                }
                const range = doc ? anchor(doc) : anchor
                if (range) overlayer.add(value, range, Overlayer.outline)
            }
            return
        } else if (value.startsWith(NOTE_PREFIX)) {
            const cfi = value.replace(NOTE_PREFIX, '')
            const { index, anchor } = await this.resolveNavigation(cfi)
            const obj = this.#getOverlayer(index, anchor)
            if (obj) {
                const { overlayer, doc } = obj
                if (remove) {
                    overlayer.remove(value)
                    return
                }
                const range = doc ? anchor(doc) : anchor
                if (range) {
                    const draw = (func, opts) => overlayer.add(value, range, func, opts)
                    this.#emit('draw-annotation', { draw, annotation, doc, range })
                }
            }
            return
        }
        const { index, anchor } = await this.resolveNavigation(value)
        const obj = this.#getOverlayer(index, anchor)
        if (obj) {
            const { overlayer, doc } = obj
            overlayer.remove(value)
            if (!remove) {
                const range = doc ? anchor(doc) : anchor
                if (range) {
                    const draw = (func, opts) => overlayer.add(value, range, func, opts)
                    this.#emit('draw-annotation', { draw, annotation, doc, range })
                }
            }
        }
        const label = this.#tocProgress?.getProgress(index)?.label ?? ''
        return { index, label }
    }
    deleteAnnotation(annotation) {
        return this.addAnnotation(annotation, true)
    }
    #getOverlayer(index, anchor) {
        const candidates = this.renderer.getContents()
            .filter(x => x.index === index && x.overlayer)
        // A chunked section can have several chunks rendered at once; take the
        // one holding the target rather than one of its placeholders
        if (candidates.length > 1 && typeof anchor === 'function')
            return candidates.find(({ doc }) => {
                try {
                    const target = anchor(doc)
                    const node = target?.startContainer ?? target
                    const el = node?.nodeType === 1 ? node : node?.parentElement
                    return el && !el.closest(`[${CHUNK_ATTRIBUTE}]`)
                } catch { return false }
            }) ?? candidates[0]
        return candidates[0]
    }
    // Whether the mouse is over an annotation; `hover-annotation` tells when
    // it changes
    get annotationHovered() {
        return !!this.#hoveredDoc
    }
    #hoverAnnotation(doc) {
        if (doc === this.#hoveredDoc) return
        this.#hoveredDoc?.body?.style.removeProperty('cursor')
        if (doc) doc.body.style.cursor = 'pointer'
        this.#hoveredDoc = doc
        this.#emit('hover-annotation')
    }
    #createOverlayer({ doc, index }) {
        const overlayer = new Overlayer(doc)
        // A refreshed page gets a new overlayer: drop the old one's listeners,
        // or a highlight deleted since still answers clicks.
        this.#overlayerListeners.get(doc)?.abort()
        const listeners = new AbortController()
        this.#overlayerListeners.set(doc, listeners)
        const { signal } = listeners
        doc.addEventListener('click', e => {
            const [value, range, rect] = overlayer.hitTest(e)
            if (value && !value.startsWith(SEARCH_PREFIX)) {
                this.#emit('show-annotation', { value, index, range, rect })
            }
        }, { signal })

        let lastHitTestTime = 0
        const THROTTLE_MS = 200
        const isAndroid = /Android/i.test(navigator.userAgent)

        doc.addEventListener('mousemove', (e) => {
            if (isAndroid) return
            const now = performance.now()
            // While over an annotation, test every move: the one that leaves
            // it can be the last before the mouse rests or leaves the page
            if (!this.#hoveredDoc && now - lastHitTestTime < THROTTLE_MS) return
            lastHitTestTime = now
            const [value] = overlayer.hitTest(e)
            this.#hoverAnnotation(value && !value.startsWith(SEARCH_PREFIX) ? doc : null)
        }, { signal })
        doc.documentElement.addEventListener('mouseleave', () =>
            this.#hoverAnnotation(null), { signal })
        // A <details> that opens or closes moves the text after it, and
        // seldom resizes a paginated page, which is what redraws otherwise.
        // `toggle` does not bubble.
        doc.addEventListener('toggle', () => overlayer.redraw(), { capture: true, signal })
        // So does a font that arrives after the page is shown: it can move a line
        // break and leave the page its size (readest/readest#9765).
        doc.fonts?.addEventListener('loadingdone', () => overlayer.redraw(), { signal })
        // A box that scrolls in the page, like the frame of a wide table, takes
        // its text out from under the marks. `scroll` does not bubble.
        doc.addEventListener('scroll', ({ target }) => {
            if (target !== doc) overlayer.redraw(target)
        }, { capture: true, passive: true, signal })

        const list = this.#searchResults.get(index)
        if (list) for (const item of list) this.addAnnotation(item)

        this.#emit('create-overlay', { index })
        return overlayer
    }
    async showAnnotation(annotation) {
        const { value } = annotation
        const resolved = await this.goTo(value)
        if (resolved) {
            const { index, anchor } = resolved
            const { doc } =  this.#getOverlayer(index, anchor)
            const range = anchor(doc)
            this.#emit('show-annotation', { value, index, range })
        }
    }
    getCFI(index, range) {
        const baseCFI = this.book.sections[index].cfi ?? CFI.fake.fromIndex(index)
        if (!range) return baseCFI
        return CFI.joinIndir(baseCFI, CFI.fromRange(range))
    }
    resolveCFI(cfi) {
        if (this.book.resolveCFI)
            return this.book.resolveCFI(cfi)
        else {
            const parts = CFI.parse(cfi)
            const index = CFI.fake.toIndex((parts.parent ?? parts).shift())
            const anchor = doc => CFI.toRange(doc, parts)
            return { index, anchor }
        }
    }
    resolveNavigation(target) {
        try {
            if (typeof target === 'number') return { index: target }
            if (typeof target.fraction === 'number') {
                const [index, anchor] = this.#sectionProgress.getSection(target.fraction)
                return { index, anchor }
            }
            if (CFI.isCFI.test(target)) return this.resolveCFI(target)
            return this.book.resolveHref(target)
        } catch (e) {
            console.error(e)
            console.error(`Could not resolve target ${target}`)
        }
    }
    // `focus` moves focus to the destination: pass it for a navigation the
    // user asked for (a TOC entry, a link), never for one that runs on its own
    // (restoring the reading position, sync, read aloud).
    async goTo(target, { focus = false } = {}) {
        try {
            // a book can resolve a target asynchronously (KF8's resolveHref)
            const resolved = await this.resolveNavigation(target)
            await this.renderer.goTo(focus ? { ...resolved, focus } : resolved)
            this.history.pushState(target)
            return resolved
        } catch(e) {
            console.error(e)
            console.error(`Could not go to ${target}`)
        }
    }
    async goToFraction(frac) {
        const [index, anchor] = this.#sectionProgress.getSection(frac)
        await this.renderer.goTo({ index, anchor })
        this.history.pushState({ fraction: frac })
    }
    async select(target) {
        try {
            const obj = await this.resolveNavigation(target)
            await this.renderer.goTo({ ...obj, select: true })
            this.history.pushState(target)
        } catch(e) {
            console.error(e)
            console.error(`Could not go to ${target}`)
        }
    }
    deselect() {
        for (const { doc } of this.renderer.getContents())
            doc.defaultView.getSelection().removeAllRanges()
    }
    getSectionFractions() {
        return (this.#sectionProgress?.sectionFractions ?? [])
            .map(x => x + Number.EPSILON)
    }
    getProgressOf(index, range) {
        const tocItem = this.#tocProgress?.getProgress(index, range)
        const pageItem = this.#pageProgress?.getProgress(index, range)
        return { tocItem, pageItem }
    }
    async getCFIProgress(cfi) {
        const progress = await this.#cfiProgress?.getProgress(cfi)
        if (!progress || progress.index === -1) return null
        return this.#sectionProgress?.getProgress(progress.index, progress.fraction)
    }
    async getTOCItemOf(target) {
        try {
            const { index, anchor } = await this.resolveNavigation(target)
            const doc = await this.book.sections[index].createDocument()
            const frag = anchor(doc)
            const isRange = frag instanceof Range
            const range = isRange ? frag : doc.createRange()
            if (!isRange) range.selectNodeContents(frag)
            return this.#tocProgress?.getProgress(index, range)
        } catch(e) {
            console.error(e)
            console.error(`Could not get ${target}`)
        }
    }
    async prev(distance, options) {
        await this.renderer.prev(distance, options)
    }
    async next(distance, options) {
        await this.renderer.next(distance, options)
    }
    async pan(dx, dy) {
        await this.renderer.pan(dx, dy)
    }
    isOverflowX() {
        return this.renderer.isOverflowX
    }
    isOverflowY() {
        return this.renderer.isOverflowY
    }
    goLeft() {
        return this.book.dir === 'rtl' ? this.next() : this.prev()
    }
    goRight() {
        return this.book.dir === 'rtl' ? this.prev() : this.next()
    }
    // A matcher result carries a primary `range` (nav/excerpt anchor) and, for
    // nearby-words, per-word `subRanges` to highlight each matched word.
    #toSearchMatch(index, { range, excerpt, subRanges }) {
        const cfi = this.getCFI(index, range)
        if (subRanges?.length)
            return { cfi, cfis: subRanges.map(r => this.getCFI(index, r)), excerpt }
        return { cfi, excerpt }
    }
    async * #searchSection(matcher, query, index) {
        const doc = await this.book.sections[index].createDocument()
        for (const match of matcher(doc, query))
            yield this.#toSearchMatch(index, match)
    }
    async * #searchBook(matcher, query) {
        const { sections } = this.book
        for (const [index, { createDocument }] of sections.entries()) {
            if (!createDocument) continue
            const doc = await createDocument()
            const subitems = Array.from(matcher(doc, query), match => this.#toSearchMatch(index, match))
            const progress = (index + 1) / sections.length
            yield { progress }
            if (subitems.length) yield { index, subitems }
        }
    }
    async * search(opts) {
        this.clearSearch()
        const { searchMatcher } = await import('./search.js')
        const { sections } = this.book
        const { query, index, results } = opts
        const matcher = searchMatcher(textWalker,
            { defaultLocale: this.language, ...opts })

        const iter = results?.length
            ? (async function* () {
                for (const result of results) {
                    if (result.subitems) {
                        const progress = (result.index + 1) / sections.length
                        yield { progress }
                        yield { index: result.index, subitems: result.subitems }
                    } else {
                        yield { cfi: result.cfi, cfis: result.cfis, excerpt: result.excerpt }
                    }
                }
            })()
            : index != null
                ? this.#searchSection(matcher, query, index)
                : this.#searchBook(matcher, query)

        const list = []
        const seen = new Set()
        this.#searchResults.set(index, list)
        // Add one annotation per unique CFI (a nearby-words match carries several
        // via `cfis`); dedupe so overlapping CFIs don't collide in #searchResults.
        const addHighlights = (cfis, sink, sinkSeen, draw = true) => {
            for (const cfi of cfis) {
                if (sinkSeen.has(cfi)) continue
                sinkSeen.add(cfi)
                const item = { value: SEARCH_PREFIX + cfi }
                sink.push(item)
                if (draw) this.addAnnotation(item)
            }
        }

        for await (const result of iter) {
            if (result.subitems){
                const sectionList = []
                const sectionSeen = new Set()
                // Drawing a highlight resolves its CFI against the package
                // document, which takes milliseconds in a book with thousands
                // of sections. A section that isn't rendered draws its own
                // from #searchResults when its overlay is created.
                const rendered = this.renderer.getContents()
                    .some(x => x.index === result.index && x.overlayer)
                for (const item of result.subitems)
                    addHighlights(item.cfis ?? [item.cfi], sectionList, sectionSeen, rendered)
                this.#searchResults.set(result.index, sectionList)
                yield {
                    index: result.index,
                    label: this.#tocProgress?.getProgress(result.index)?.label ?? '',
                    subitems: result.subitems,
                }
            }
            else {
                if (result.cfi) addHighlights(result.cfis ?? [result.cfi], list, seen)
                yield result
            }
        }
        yield 'done'
    }
    clearSearch() {
        // Only a rendered section has highlights to remove; resolving each
        // result's CFI would load the document of every section with one
        const overlayers = this.renderer.getContents().map(x => x.overlayer).filter(Boolean)
        for (const list of this.#searchResults.values())
            for (const { value } of list) for (const o of overlayers) o.remove(value)
        this.#searchResults.clear()
    }
    async initTTS(granularity = 'word', nodeFilter, highlighter) {
        const contents = this.renderer.getContents()
        const primaryIndex = this.renderer.primaryIndex
        const primary = contents.find(x => x.index === primaryIndex) ?? contents[0]
        const doc = primary?.doc
        if (!doc) return
        if (this.tts && this.tts.doc === doc) return
        const { TTS } = await import('./tts.js')
        this.tts = new TTS(doc, textWalker, nodeFilter, highlighter || (range =>
            this.renderer.scrollToAnchor(range, true)), granularity)
    }
    startMediaOverlay() {
        const contents = this.renderer.getContents()
        const primaryIndex = this.renderer.primaryIndex
        const primary = contents.find(x => x.index === primaryIndex) ?? contents[0]
        const { index } = primary ?? {}
        return this.mediaOverlay.start(index)
    }
}

customElements.define('foliate-view', View)
