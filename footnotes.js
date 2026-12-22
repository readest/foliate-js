import * as CFI from './epubcfi.js'

const getTypes = el => new Set([
    ...(el?.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type')?.split(' ') ?? []),
    ...(el?.attributes?.getNamedItem?.('epub:type')?.value?.split(' ') ?? []),
])
const getRoles = el => new Set(el?.getAttribute?.('role')?.split(' '))

const isSuper = el => {
    if (el.matches('sup')) return true
    const { verticalAlign } = getComputedStyle(el)
    return verticalAlign === 'super'
        || verticalAlign === 'top'
        || verticalAlign === 'text-top'
        // a raised offset; `0px` is the baseline
        || parseFloat(verticalAlign) > 0
}

const refTypes = ['biblioref', 'glossref', 'noteref']
const refRoles = ['doc-biblioref', 'doc-glossref', 'doc-noteref']
const isFootnoteReference = a => {
    const types = getTypes(a)
    const roles = getRoles(a)
    return {
        yes: refRoles.some(r => roles.has(r)) || refTypes.some(t => types.has(t)),
        maybe: () => !types.has('backlink') && !roles.has('doc-backlink')
            && (isSuper(a) || a.children.length === 1 && isSuper(a.children[0])
            || isSuper(a.parentElement)),
    }
}

export const isFootnoteBacklink = a => {
    if (!a) return false
    const types = getTypes(a)
    const roles = getRoles(a)
    if (types.has('backlink') || roles.has('doc-backlink')) return true
    if (a.classList?.contains?.('backlink') || a.classList?.contains?.('footnote-backref') || a.classList?.contains?.('reversefootnote')) return true
    const text = a.textContent?.trim() ?? ''
    return /^[（(［[【〔〈〖]?\s*(?:(?:本文|解説|上)[へに]?)?(?:戻る|もどる|back|return|jump back)\s*[）)］\]】〕〉〗]?$/i.test(text)
        || /^[\^↩↑←⏎]$/.test(text)
}

const FOOTNOTE_START_RE =
    /^\s*(?:[（(［[【〔〈〖]?\s*(?:[＊*※†‡]\s*[0-9０-９]*|(?:[a-zA-Z]{1,2}|(?:訳|原|編)?[注註](?:釈)?|Notes?)\s*[0-9０-９]+|[①-⑳㉑-㊿]|[0-9０-９]+)\s*[）)］\]】〕〉〗]?[.、．\s\u3000])/

const idPattern = id => id.replace(/\d+/g, '#')

export const isNextFootnote = (next, el) => {
    if (!next) return false
    if (next.matches?.('li, aside, dt')) return true
    const role = next.getAttribute?.('role') ?? ''
    if (/\bdoc-(?:footnote|endnote|biblioentry)\b/.test(role)) return true
    const epubType = next.getAttribute?.('epub:type') ?? ''
    if (/\b(?:footnote|endnote|rearnote)\b/.test(epubType)) return true
    // Another note's id is the note's own with a different number (fn1,
    // fn2, fn10). A paragraph with an unrelated id of its own (p0042) or one
    // that extends the note's (fn1-2) continues the note.
    if (next.id && (!el?.id || (next.id !== el.id && idPattern(next.id) === idPattern(el.id))))
        return true
    if (next.querySelector?.('a[id], a[name]')) return true
    if (FOOTNOTE_START_RE.test(next.textContent ?? '')) return true
    const anchors = Array.from(next.querySelectorAll?.('a') ?? [])
    if (anchors.length > 0 && !anchors.every(isFootnoteBacklink)) return true
    const elBacklink = el?.querySelector?.('a[href]')
    const nextBacklink = next.querySelector?.('a[href]')
    if (elBacklink && nextBacklink) {
        const elHref = elBacklink.getAttribute('href')
        const nextHref = nextBacklink.getAttribute('href')
        if (elHref && nextHref && elHref !== nextHref) return true
    }
    return false
}

export const getFootnoteRange = (doc, el) => {
    const range = doc.createRange()
    range.setStartBefore(el)
    let next = el.nextElementSibling
    while (next) {
        if (isNextFootnote(next, el)) break
        next = next.nextElementSibling
    }
    if (next) {
        range.setEndBefore(next)
    } else {
        range.setEndAfter(el.parentNode.lastChild)
    }
    return range
}

const decodeFragment = fragment => {
    try {
        return decodeURIComponent(fragment)
    } catch {
        return fragment
    }
}

const citesNote = (a, note) => {
    const href = a.getAttribute('href')
    // a Kindle book's link doesn't say what it points to: it may be the note
    if (/^(?:kindle|filepos):/i.test(href)) return true
    const id = decodeFragment(href.split('#')[1] ?? '')
    return !!id && [note, ...note.querySelectorAll('[id], [name]')]
        .some(el => el.id === id || el.getAttribute('name') === id)
}

// A long note can be its `<p class="note">` and plain paragraphs after it
// (readest/readest#9052). They are the note's only when they run on to the
// next note and cite neither note, as chapter text with notes set between
// its paragraphs does: return that note, or null to keep the paragraph alone. A
// note hidden in the text stays alone, to be shown inside a reset copy of it
const getNoteContinuationEnd = el => {
    if (el.hidden || el.ownerDocument.defaultView.getComputedStyle(el).display === 'none') return null
    const links = []
    let next = el.nextElementSibling
    for (; next?.matches('p:not(.note)'); next = next.nextElementSibling)
        links.push(...next.querySelectorAll('a[href]'))
    if (next === el.nextElementSibling || !next?.matches('.note') || !isNextFootnote(next, el))
        return null
    return links.some(a => citesNote(a, next) || citesNote(a, el)) ? null : next
}

const getReferencedType = el => {
    const types = getTypes(el)
    const roles = getRoles(el)
    return roles.has('doc-biblioentry') || types.has('biblioentry') ? 'biblioentry'
        : roles.has('definition') || types.has('glossdef') ? 'definition'
        : roles.has('doc-endnote') || types.has('endnote') || types.has('rearnote') ? 'endnote'
        : roles.has('doc-footnote') || types.has('footnote') ? 'footnote'
        : roles.has('note') || types.has('note') ? 'note' : null
}

const isInline = 'a, span, sup, sub, em, strong, i, b, small, big'
const isBlockWrapper = el => el?.matches(isInline)
    && Array.from(el.children).some(child => !child.matches(isInline))
const extractFootnote = (doc, anchor) => {
    let el = anchor(doc)
    const target = el
    // an inline target can wrap a whole note's blocks
    // (`<span id><div>54</div><p>…</p></span>`, FB2 converted to EPUB)
    if (isBlockWrapper(target)) return target
    while (el.matches(isInline)) {
        const parent = el.parentElement
        if (!parent) break
        el = parent
    }
    if (el === doc.body) {
        const sibling = target.nextElementSibling
        if (sibling && !sibling.matches(isInline)) return sibling
        throw new Error('Failed to extract footnote')
    }
    return el
}

const hasLocalBacklink = (note, reference, section, targetHref) => {
    const sourceHref = reference.getAttribute('href')
    if (!note.matches('p') || !sourceHref?.startsWith('#') || !section?.resolveHref) return false
    if (section.resolveHref(sourceHref) !== targetHref) return false
    // Some books place the return anchor immediately before the numbered link.
    let previous = reference.previousSibling
    while (previous?.nodeType === 8 || previous?.nodeType === 3 && !previous.textContent.trim())
        previous = previous.previousSibling
    const ids = [reference.id]
    if (previous?.matches?.('a[id]:not([href])') && !previous.textContent.trim()) ids.push(previous.id)
    const targetPath = targetHref.split('#')[0]
    return Array.from(note.querySelectorAll('a[href]')).some(a => {
        const href = a.getAttribute('href')
        if (!href.startsWith('#')) return false
        const resolved = section.resolveHref(href)
        if (typeof resolved !== 'string') return false
        const [path, fragment] = resolved.split('#')
        return path === targetPath && fragment && ids.includes(fragment)
    })
}

// An inline element wrapping a note's blocks (see extractFootnote) that opens
// with its reference's own number, followed by its text, confirms the
// reference as a backlink would
const isNumberedInlineNote = (note, reference) => {
    if (!isBlockWrapper(note)) return false
    const number = reference?.textContent?.match(/[0-9０-９]+/)?.[0]
    // the number's block can end with no whitespace before the note's
    // text, so put a space where the text moves to another block
    const blockOf = node => {
        let el = node.parentElement
        while (el !== note && el.matches(isInline)) el = el.parentElement
        return el
    }
    const walker = note.ownerDocument.createTreeWalker(note, 4 /* SHOW_TEXT */)
    let text = '', lastBlock = null
    while (walker.nextNode()) {
        const block = blockOf(walker.currentNode)
        text += (lastBlock && block !== lastBlock ? ' ' : '') + walker.currentNode.data
        lastBlock = block
    }
    const match = text.trim()
        .match(/^[（(［[【]?\s*([0-9０-９]+)\s*[）)］\]】]?[.、．\s]+\S/)
    return !!number && match?.[1] === number
}

const isTextish = node => node?.nodeType === 3 || node?.nodeType === 4

// Describe how an extracted fragment maps back onto the pristine section
// document, so a CFI computed against the mutated popup document (whose body
// is replaced with the fragment, inside `depth` copies of the elements it came
// from) can be translated into one that resolves in
// the original document, and vice versa. Only ranges with element-aligned
// boundaries in a single container element are supported (which covers every
// range built below except resolved CFI ranges); anything else returns null.
//
// The mapping works because a CFI child step's index depends only on the
// number of preceding *element* siblings (elements take even indices, text
// chunks the odd indices between them), so moving a contiguous, chunk-aligned
// run of children into an empty element shifts every first-level index by a
// constant `delta` and leaves all deeper steps untouched.
export const getExtractMapping = range => {
    try {
        const container = range.startContainer
        if (container !== range.endContainer || container.nodeType !== 1) return null
        const children = Array.from(container.childNodes)
        // a start boundary that splits a text chunk cannot be mapped: the cut
        // would change character offsets within the popup's first chunk
        if (isTextish(children[range.startOffset - 1])
            && isTextish(children[range.startOffset])) return null
        const countElements = nodes => nodes.filter(n => n.nodeType === 1).length
        const delta = 2 * countElements(children.slice(0, range.startOffset))
        const endElements = 2 * countElements(children.slice(0, range.endOffset))
        const collapsed = container.ownerDocument.createRange()
        collapsed.setStart(container, 0)
        collapsed.collapse(true)
        return {
            // collapsed CFI (document part only) of the container element
            containerCfi: CFI.fromRange(collapsed),
            // how many element copies the popup body wraps the fragment in
            // (see extractToBody), each the only child of the one above
            depth: getNoteAncestors(container.ownerDocument, container).length,
            delta,
            // first/last first-level indices (in original-document terms)
            // covered by the extracted range, for reverse mapping
            firstIndex: delta + (isTextish(children[range.startOffset]) ? 1 : 2),
            lastIndex: endElements + (isTextish(children[range.endOffset - 1]) ? 1 : 0),
        }
    } catch {
        return null
    }
}

// Placement a note's own elements can't keep in the popup: books hide them in
// the text (`display: none`), float them into the margin as side notes or size
// them as a share of the page.
const noteBoxReset = {
    'display': 'block', 'visibility': 'visible', 'position': 'static',
    'float': 'none', 'margin': '0', 'width': 'auto', 'height': 'auto',
    'min-width': '0', 'min-height': '0', 'max-width': 'none', 'max-height': 'none',
}

const getNoteAncestors = (doc, node) => {
    const ancestors = []
    for (let el = node.nodeType === 1 ? node : node.parentElement;
        el && el !== doc.body; el = el.parentElement) ancestors.unshift(el)
    return ancestors
}

// Move a note into the popup body. Books style a note through the elements it
// sits in (`aside.note p.pinyin`, a smaller size or a font set on the note
// element), so the note goes in inside shallow copies of them, from the body
// down, with only their placement reset
export const extractToBody = (doc, range) => {
    const ancestors = getNoteAncestors(doc, range.commonAncestorContainer)
    const frag = range.extractContents()
    doc.body.replaceChildren()
    let parent = doc.body
    for (const el of ancestors) {
        const copy = el.cloneNode(false)
        copy.removeAttribute('hidden')
        for (const [name, value] of Object.entries(noteBoxReset))
            copy.style?.setProperty(name, value, 'important')
        // its items lose their markers, so the indent kept for them goes too
        if (copy.matches('ol, ul'))
            copy.style?.setProperty('padding-inline-start', '0', 'important')
        parent.appendChild(copy)
        parent = copy
    }
    parent.appendChild(frag)
}

export class FootnoteHandler extends EventTarget {
    detectFootnotes = true
    #showFragment(book, { index, anchor, check, reference }, href) {
        const view = document.createElement('foliate-view')
        let loaded = false
        return new Promise((resolve, reject) => {
            view.addEventListener('load', e => {
                loaded = true
                try {
                    const { doc } = e.detail
                    const el = anchor(doc)
                    const type = getReferencedType(el)
                    const hidden = el?.matches?.('aside') && type === 'footnote'
                    let extract = null
                    if (el) {
                        let range
                        if (el.startContainer) {
                            range = el
                        } else if (el.matches('li, aside')) {
                            range = doc.createRange()
                            range.selectNodeContents(el)
                        } else if (el.matches('dt')) {
                            range = doc.createRange()
                            range.setStartBefore(el)
                            let sibling = el.nextElementSibling
                            let lastDD = null
                            while (sibling && sibling.matches('dd')) {
                                lastDD = sibling
                                sibling = sibling.nextElementSibling
                            }
                            range.setEndAfter(lastDD || el)
                        } else if (el.closest('li')) {
                            range = doc.createRange()
                            range.selectNodeContents(el.closest('li'))
                        } else if (el.closest('.note')) {
                            range = doc.createRange()
                            const note = el.closest('.note')
                            const end = note.matches('p') && getNoteContinuationEnd(note)
                            if (end) {
                                range.setStartBefore(note)
                                range.setEndBefore(end)
                            } else range.selectNodeContents(note)
                        } else if (check && el.children.length > 3) {
                            if (!hasLocalBacklink(el, reference, book.sections[index], href)
                                && !isNumberedInlineNote(el, reference)) {
                                reject(new Error('Failed to locate footnote content'))
                                return
                            }
                            range = doc.createRange()
                            range.selectNode(el)
                        } else if (el.querySelector('a')) {
                            range = getFootnoteRange(doc, el)
                        } else if (check && !isNumberedInlineNote(el, reference)) {
                            reject(new Error('Failed to locate footnote content'))
                            return
                        } else {
                            range = doc.createRange()
                            const hasContent = el.textContent?.trim() || el.children.length > 0
                            if (!hasContent && el.parentElement) {
                                range.selectNodeContents(el.parentElement)
                            } else {
                                range.selectNode(el)
                            }
                        }
                        extract = getExtractMapping(range)
                        extractToBody(doc, range)
                    } else {
                        // no anchor: the popup shows the whole pristine
                        // section, so the mapping is the identity over body
                        const r = doc.createRange()
                        r.selectNodeContents(doc.body)
                        extract = getExtractMapping(r)
                    }
                    const detail = { view, href, type, hidden, target: el, index, extract }
                    this.dispatchEvent(new CustomEvent('render', { detail }))
                    resolve()
                } catch (e) {
                    reject(e)
                }
            })
            view.open(book)
                .then(() => this.dispatchEvent(new CustomEvent('before-render', { detail: { view } })))
                // Go to the anchor, not just the section: a section too big
                // to render whole is shown in chunks (section-chunks.js), and
                // the anchor picks the one holding the note. The note is
                // extracted on load, then shown from the top.
                .then(() => view.renderer.goTo({
                    index, anchor: doc => loaded ? 0 : anchor(doc) }))
                .catch(reject)
        })
    }
    handle(book, e) {
        const { a, href, follow, check } = e.detail
        const { yes, maybe } = isFootnoteReference(a)
        if (yes || follow) {
            e.preventDefault()
            return Promise.resolve(book.resolveHref(href)).then(target =>
                this.#showFragment(book, target, href))
        }
        else if (this.detectFootnotes && (maybe() || check)) {
            e.preventDefault()
            // `check` guards a link the caller guessed is a note reference.
            // A superscript marker confirms it on its own, and checking it
            // would reject a note body with rich formatting.
            const strict = check && !maybe()
            return Promise.resolve(book.resolveHref(href)).then(({ index, anchor }) => {
                const target = { index, anchor: doc => extractFootnote(doc, anchor), check: strict, reference: a }
                return this.#showFragment(book, target, href)
            })
        }
    }
}
