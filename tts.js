const NS = {
    XML: 'http://www.w3.org/XML/1998/namespace',
    SSML: 'http://www.w3.org/2001/10/synthesis',
}

const blockTags = new Set([
    'article', 'aside', 'audio', 'blockquote', 'caption',
    'details', 'dialog', 'div', 'dl', 'dt', 'dd',
    'figure', 'footer', 'form', 'figcaption',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li',
    'main', 'math', 'nav', 'ol', 'p', 'pre', 'section', 'tr',
])

const getLang = el => {
    const x = el.lang || el?.getAttributeNS?.(NS.XML, 'lang')
    return x ? x : el.parentElement ? getLang(el.parentElement) : null
}

const getAlphabet = el => {
    const x = el?.getAttributeNS?.(NS.XML, 'lang')
    return x ? x : el.parentElement ? getAlphabet(el.parentElement) : null
}

// A segment ending in one of these is merged into the next instead of ending a
// sentence: titles, an initial or dotted capitals (J. R. R., U.S.), and labels
// that precede a number. Only abbreviations that come before a capital or a
// digit need listing; the segmenter never breaks before a lowercase word.
const endsWithAbbreviation = /[\s.](?:Mrs?|Ms|Dr|Prof|Rev|St|Mt|Jr|Sr|No|Vol|Ch|Fig|pp?|[A-Z])\.\s*$/
// The same words after an opening quote, bracket or dash (“Mr. Bennet”). Only a
// number makes "No." one there: “No. I won't.” is two sentences.
const endsWithOpenedAbbreviation = /(?:^|[\s—–])[\p{Ps}\p{Pi}\p{Pf}"']*(?:Mrs?|Ms|Dr|Prof|Rev|St|Mt|Vol|Ch|Fig|pp?|[A-Z]|(No))\.\s*$/u

// More of them for one language, under its ISO 639 code: to cover another
// language, add its entry. A word listed in lowercase also matches capitalised.
const words = str => new Set(str.split(' '))
const abbreviationsByLang = {
    ro: {
        always: words('dl dna dra dr sf prof univ ing arh av col lt str bd jud com șos şos î d Gh Șt Şt Al Ed'),
        // Also words or names, or units after a number, which can end a
        // sentence (din cap., Alin., 30 sec.): merged only into a number
        beforeNumber: words('nr pag pg cap vol fig art alin sec bl sc et ap'),
        // Pronouns that start a sentence: I-a spus, L-am, I se, I s-a
        notNumber: /^(?:[ILV]-\p{Ll}|I\s+(?:(?:se|le|te)(?!\p{L})|[slmt]-))/u,
    },
}
const lastWordBeforeDot = /(?:^|[^\p{L}\p{N}])(\p{L}+)\.\s*$/u
// 12, XII or (2)
const startsWithNumber = /^\(?(?:\d|(?:[IVXL]|[IVXLCDM]{2,})(?![\p{L}\p{N}]))/u

// Returns whether a segment ends in an abbreviation, so that its sentence goes
// on in the next one
const getAbbreviationTest = lang => {
    const abbreviations = lang && abbreviationsByLang[new Intl.Locale(lang).language]
    return (segment, next) => {
        if (endsWithAbbreviation.test(' ' + segment)) return true
        const opened = segment.match(endsWithOpenedAbbreviation)
        if (opened && (!opened[1] || /^\d/.test(next))) return true
        const word = abbreviations && segment.normalize().match(lastWordBeforeDot)?.[1]
        if (!word) return false
        const isIn = set => set.has(word) || set.has(word[0].toLowerCase() + word.slice(1))
        return isIn(abbreviations.always)
            || isIn(abbreviations.beforeNumber) && startsWithNumber.test(next)
                && !abbreviations.notNumber?.test(next)
    }
}

// UAX #29 can't tell an opening quote from a closing one, so it keeps a
// quote or bracket that directly follows 。！？ (and any closing quotes
// after it) in the sentence that ends there. CJK text puts no space
// between sentences, so 摔。“臭小子。” segments as 摔。“ | 臭小子。”, and
// “你好。”“我很好。” as “你好。”“ | 我很好。”. Move that run of opening
// quotes and brackets (Ps/Pi) to the start of the next sentence, where
// CJK typesetting puts it. Only full-width sentence ends qualify: German
// closes a quote with “, which is Pi.
const openersAfterSentenceEnd = /[。！？][\p{Pe}\p{Pf}]*([\p{Ps}\p{Pi}]+)$/u

const relocateTrailingOpeners = rawSegments => {
    const segments = rawSegments.map(({ index, segment, isWordLike }) =>
        ({ index, segment, isWordLike }))
    for (let i = 0; i < segments.length - 1; i++) {
        const run = segments[i].segment.match(openersAfterSentenceEnd)?.[1]
        if (!run) continue
        segments[i].segment = segments[i].segment.slice(0, -run.length)
        segments[i + 1].index -= run.length
        segments[i + 1].segment = run + segments[i + 1].segment
    }
    return segments
}

// Scripts set without spaces between words, and their punctuation
const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303F\\uFF00-\\uFFEF'
const cjkAtEnd = new RegExp(`[${CJK}]$`, 'u')
const cjkAtStart = new RegExp(`^[${CJK}]`, 'u')

// A <br> is not read, and a book needs no space beside it: the last word of a
// line ran into the first of the next (Chapter One<br>The Storm). Returns
// whether the text before each node needs a space to end in. The lines of a PDF
// (pdf.js marks each <br> as presentational) are joined in joinPDFLines().
const getLineStarts = nodes => {
    const isBreak = node => node.localName === 'br' && node.getAttribute('role') !== 'presentation'
    const walker = nodes[0]?.ownerDocument.createTreeWalker(nodes[0].getRootNode(),
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION)
    if (walker) walker.currentNode = nodes[0]
    return nodes.map((node, i) => {
        if (!i) return false
        let broken = false
        while (walker.nextNode() && walker.currentNode !== node) broken ||= isBreak(walker.currentNode)
        const before = nodes[i - 1].nodeValue
        return broken && !/[\s\-‐\u00AD]$/.test(before) && !/^\s/.test(node.nodeValue)
            && !cjkAtEnd.test(before) && !cjkAtStart.test(node.nodeValue)
    })
}

const getSegmenter = (lang, granularity = 'word') => {
    const segmenter = new Intl.Segmenter(lang || undefined, { granularity })
    const granularityIsWord = granularity === 'word'
    const continuesInNext = getAbbreviationTest(lang)
    return function* (texts, makeRange, nodes) {
        // The space counts as part of the text before it, and no range has it
        const isLineStart = getLineStarts(nodes)
        const strs = texts.map((text, i) => isLineStart[i + 1] ? text + ' ' : text)
        const str = strs.join('').replace(/\r\n/g, '  ').replace(/\r/g, ' ').replace(/\n/g, ' ')
        let name = 0
        let strIndex = -1
        let sum = 0
        const rawSegments = Array.from(segmenter.segment(str))
        const segments = granularityIsWord
            ? rawSegments : relocateTrailingOpeners(rawSegments)
        const mergedSegments = []
        for (let i = 0, j = 0; i < segments.length; i++) {
            const current = segments[i]
            const next = segments[i + 1]
            if (!next || !continuesInNext(current.segment, next.segment)) {
                const mergedSegment = {
                    index: segments[j].index,
                    segment: '',
                    isWordLike: (i == j) ? current.isWordLike : true,
                }
                while (j <= i) {
                    mergedSegment.segment += segments[j++].segment
                }
                mergedSegments.push(mergedSegment)
            }
        }

        for (const { index, segment, isWordLike } of mergedSegments) {
            if (granularityIsWord && !isWordLike) continue
            while (sum <= index) sum += strs[++strIndex].length
            const startIndex = strIndex
            const startOffset = index - (sum - strs[strIndex].length)
            const end = index + segment.length - 1
            if (end < str.length) while (sum <= end) sum += strs[++strIndex].length
            const endIndex = strIndex
            const endOffset = end - (sum - strs[strIndex].length) + 1
            yield [(name++).toString(),
                makeRange(startIndex, startOffset,
                    endIndex, Math.min(endOffset, texts[endIndex].length))]
        }
    }
}

const fragmentToSSML = (fragment, nodeFilter, inherited) => {
    const ssml = document.implementation.createDocument(NS.SSML, 'speak')
    const { lang } = inherited
    if (lang) ssml.documentElement.setAttributeNS(NS.XML, 'lang', lang)

    const convert = (node, parent, inheritedAlphabet) => {
        if (!node) return
        // Text nodes go through the filter too: the text walker that produces
        // the marks already honours it, and content that is skipped there (a
        // bare ruby base inside <ruby>, say) must not reach the speech either,
        // or the two disagree about what is being read.
        if (node.nodeType === 3 || node.nodeType === 4) {
            if (nodeFilter && nodeFilter(node) === NodeFilter.FILTER_REJECT) return
            return node.nodeType === 3
                ? ssml.createTextNode(node.textContent)
                : ssml.createCDATASection(node.textContent)
        }
        if (node.nodeType !== 1 && node.nodeType !== 11) return
        if (nodeFilter && nodeFilter(node) === NodeFilter.FILTER_REJECT) return

        let el
        const nodeName = node.nodeName.toLowerCase()
        if (nodeName === 'foliate-mark') {
            el = ssml.createElementNS(NS.SSML, 'mark')
            el.setAttribute('name', node.dataset.name)
        }
        else if (nodeName === 'br')
            el = ssml.createElementNS(NS.SSML, 'break')
        else if (nodeName === 'em' || nodeName === 'strong')
            el = ssml.createElementNS(NS.SSML, 'emphasis')

        const lang = node.lang || node.getAttributeNS?.(NS.XML, 'lang')
        if (lang) {
            if (!el) el = ssml.createElementNS(NS.SSML, 'lang')
            el.setAttributeNS(NS.XML, 'lang', lang)
        }

        const alphabet = node.getAttributeNS?.(NS.SSML, 'alphabet') || inheritedAlphabet
        if (!el) {
            const ph = node.getAttributeNS?.(NS.SSML, 'ph')
            if (ph) {
                el = ssml.createElementNS(NS.SSML, 'phoneme')
                if (alphabet) el.setAttribute('alphabet', alphabet)
                el.setAttribute('ph', ph)
            }
        }

        if (!el) el = parent

        let child = node.firstChild
        while (child) {
            const childEl = convert(child, el, alphabet)
            if (childEl && el !== childEl) el.append(childEl)
            child = child.nextSibling
        }
        return el
    }
    convert(fragment, ssml.documentElement, inherited.alphabet)
    return ssml
}

// The marks go into a copy owned by a document of its own: a document updates
// every one of its live ranges on each mutation, and a section can hold a
// range for each of its thousands of sentences (a read-aloud timeline does)
let markDocument
const getFragmentWithMarks = (range, textWalker, nodeFilter, granularity) => {
    const lang = getLang(range.commonAncestorContainer)
    const alphabet = getAlphabet(range.commonAncestorContainer)

    const segmenter = getSegmenter(lang, granularity)
    markDocument ??= document.implementation.createHTMLDocument('')
    const fragment = markDocument.importNode(range.cloneContents(), true)

    // the space that getSegmenter() counts, for the voice
    const lineStarts = textWalker(fragment, (strs, makeRange, nodes) => {
        const isLineStart = getLineStarts(nodes)
        return nodes.filter((_, i) => isLineStart[i])
    }, nodeFilter)
    for (const node of lineStarts) node.before(' ')

    // we need ranges on both the original document (for highlighting)
    // and the document fragment (for inserting marks)
    // so unfortunately need to do it twice, as you can't copy the ranges
    const entries = [...textWalker(range, segmenter, nodeFilter)]
    const fragmentEntries = [...textWalker(fragment, segmenter, nodeFilter)]

    for (const [name, range] of fragmentEntries) {
        const mark = document.createElement('foliate-mark')
        mark.dataset.name = name
        range.insertNode(mark)
    }
    const ssml = fragmentToSSML(fragment, nodeFilter, { lang, alphabet })
    return { entries, ssml }
}

const rangeIsEmpty = range => !range.toString().trim()

// A line-end hyphen of a PDF text layer, set aside so that the word it breaks
// is read whole. An element, not a text node, so it survives the copy that
// receives the marks.
const LINE_HYPHEN = 'foliate-line-hyphen'
// Korean has spaces, but a printed line can end within a word
const NO_SPACE = `[${CJK}\\p{Script=Hangul}]`
const noSpaceAtEnd = new RegExp(`${NO_SPACE}$`, 'u')
const noSpaceAtStart = new RegExp(`^${NO_SPACE}`, 'u')

const skipLineHyphens = nodeFilter => nodeFilter && (node =>
    node.nodeType === 1 && node.localName === LINE_HYPHEN
        ? NodeFilter.FILTER_REJECT : nodeFilter(node))

// pdf.js ends each printed line with a <br> and no space, and the <br> is not
// read (#3771), so the last word of a line ran into the first of the next.
// Join each wrap for reading: with a space, or without the hyphen of a word
// hyphenated across the break when the next line goes on in lowercase
// (explanator-ily), keeping it before a capital (Javier-Castellanos). The
// space is a text node of its own beside the <br>, where it doesn't render.
const joinPDFLines = (doc, textLayer) => {
    const walker = doc.createTreeWalker(textLayer, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    const wraps = []
    let last = null, br = null
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.nodeType === 1) {
            if (node.localName === 'br') br = last ? { br: node, before: last } : null
            continue
        }
        if (!node.nodeValue) continue
        if (br) wraps.push({ ...br, after: node })
        br = null
        last = node
    }
    for (const { br, before, after } of wraps) {
        const a = before.nodeValue, b = after.nodeValue
        if (/\s$/.test(a) || /^\s/.test(b) || before.parentNode.localName === LINE_HYPHEN) continue
        if (/[-‐]$/.test(a) && /^\p{Ll}/u.test(b)) {
            const hyphen = doc.createElement(LINE_HYPHEN)
            before.splitText(a.length - 1)
            before.nextSibling.replaceWith(hyphen)
            hyphen.textContent = a.slice(-1)
            continue
        }
        if (/[-‐­]$/.test(a) || noSpaceAtEnd.test(a) || noSpaceAtStart.test(b)) continue
        br.before(doc.createTextNode(' '))
    }
}

// For PDF text layers, split content into sentence-level blocks so TTS
// reads one sentence at a time instead of the whole page in one block.
// Text nodes are split at sentence boundaries so that every block range
// aligns with node edges — this prevents the text walker from including
// text outside the sentence in word marks.
function* getPDFSentenceBlocks(doc, textLayer) {
    joinPDFLines(doc, textLayer)
    const collectNodes = () => {
        const w = doc.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT)
        const res = []
        for (let n = w.nextNode(); n; n = w.nextNode()) res.push(n)
        return res
    }

    let nodes = collectNodes()
    if (!nodes.length) return

    const fullText = nodes.map(n => n.nodeValue).join('')
    if (!fullText.trim()) return

    // Find sentence boundary positions, none after an abbreviation (as in
    // getSegmenter)
    const lang = getLang(textLayer) || undefined
    const segmenter = new Intl.Segmenter(lang, { granularity: 'sentence' })
    const continuesInNext = getAbbreviationTest(lang)
    const boundaries = new Set()
    const segments = relocateTrailingOpeners([...segmenter.segment(fullText)])
    for (let i = 1; i < segments.length; i++)
        if (!continuesInNext(segments[i - 1].segment, segments[i].segment))
            boundaries.add(segments[i].index)

    // Split text nodes at sentence boundaries so ranges align with node edges.
    // Process in reverse order to preserve earlier character positions.
    let cum = 0
    const nodeStarts = nodes.map(n => { const s = cum; cum += n.nodeValue.length; return s })

    for (const pos of [...boundaries].sort((a, b) => b - a)) {
        for (let i = 0; i < nodes.length; i++) {
            const start = nodeStarts[i]
            const end = start + nodes[i].nodeValue.length
            if (pos > start && pos < end) {
                nodes[i].splitText(pos - start)
                break
            }
        }
    }

    // Re-collect nodes after splits and group into sentence blocks
    nodes = collectNodes()
    cum = 0
    let groupStart = 0
    let blockCount = 0

    for (let i = 0; i < nodes.length; i++) {
        cum += nodes[i].nodeValue.length
        const isEnd = i === nodes.length - 1 || boundaries.has(cum)
        if (isEnd) {
            const range = doc.createRange()
            range.setStart(nodes[groupStart], 0)
            range.setEnd(nodes[i], nodes[i].nodeValue.length)
            if (!rangeIsEmpty(range)) {
                blockCount++
                yield range
            }
            groupStart = i + 1
        }
    }
}

function* getBlocks(doc, nodeFilter) {
    const root = doc.body
        ?? doc.querySelector('body')
        ?? doc.documentElement

    // For PDF text layers, yield sentence-level blocks
    const textLayer = root.querySelector?.('.textLayer')
    if (textLayer) {
        yield* getPDFSentenceBlocks(doc, textLayer)
        return
    }

    let last
    let sawBlock = false
    let sawSkipped = false
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
    let node = walker.nextNode()
    while (node) {
        const name = node.tagName.toLowerCase()
        // A rejected block element (e.g. a footnote/endnote aside) must not be
        // read: skip its whole subtree and end the preceding block before it
        // so its text doesn't leak into the adjacent block. Inline rejects are
        // left to the text walker in getFragmentWithMarks().
        if (blockTags.has(name)
                && nodeFilter?.(node) === NodeFilter.FILTER_REJECT) {
            sawSkipped = true
            if (last) {
                last.setEndBefore(node)
                if (!rangeIsEmpty(last)) yield last
                last = null
            }
            const skipped = node
            do node = walker.nextNode()
            while (node && (skipped.compareDocumentPosition(node)
                & Node.DOCUMENT_POSITION_CONTAINED_BY))
            continue
        }
        if (blockTags.has(name)) {
            if (last) {
                last.setEndBefore(node)
                if (!rangeIsEmpty(last)) {
                    yield last
                    last = null
                }
            }
            // Reuse the range of an empty block: a document updates every
            // live range on each mutation, and a single-file book (or a chunk
            // of one, with its placeholders) can have thousands of them
            last ??= doc.createRange()
            last.setStart(node, 0)
            sawBlock = true
        }
        node = walker.nextNode()
    }
    if (last) {
        last.setEndAfter(root.lastChild ?? root)
        if (!rangeIsEmpty(last)) yield last
    } else if (!sawBlock && !sawSkipped) {
        last = doc.createRange()
        last.setStart(root.firstChild ?? root, 0)
        last.setEndAfter(root.lastChild ?? root)
        if (!rangeIsEmpty(last)) yield last
    }
}

// Enumerate every TTS segment of the document in order without touching any
// TTS instance state. blockIndex/markName match what a TTS instance produces
// for the same granularity, so callers (e.g. a playback timeline) can
// correlate the enumeration with live marks and use each range with from().
export function* getSentences(doc, textWalker, nodeFilter, granularity = 'sentence') {
    nodeFilter = skipLineHyphens(nodeFilter)
    let blockIndex = 0
    for (const range of getBlocks(doc, nodeFilter)) {
        const lang = getLang(range.commonAncestorContainer)
        const segmenter = getSegmenter(lang, granularity)
        for (const [name, segRange] of textWalker(range, segmenter, nodeFilter))
            yield { blockIndex, markName: name, range: segRange }
        blockIndex++
    }
}

class ListIterator {
    #arr = []
    #iter
    #index = -1
    #f
    constructor(iter, f = x => x) {
        this.#iter = iter
        this.#f = f
    }
    current() {
        if (this.#arr[this.#index]) return this.#f(this.#arr[this.#index])
    }
    first() {
        const newIndex = 0
        if (this.#arr[newIndex]) {
            this.#index = newIndex
            return this.#f(this.#arr[newIndex])
        }
    }
    prev() {
        const newIndex = this.#index - 1
        if (this.#arr[newIndex]) {
            this.#index = newIndex
            return this.#f(this.#arr[newIndex])
        }
    }
    next() {
        const newIndex = this.#index + 1
        if (this.#arr[newIndex]) {
            this.#index = newIndex
            return this.#f(this.#arr[newIndex])
        }
        while (true) {
            const { done, value } = this.#iter.next()
            if (done) break
            this.#arr.push(value)
            if (this.#arr[newIndex]) {
                this.#index = newIndex
                return this.#f(this.#arr[newIndex])
            }
        }
    }
    find(f) {
        const index = this.#arr.findIndex(x => f(x))
        if (index > -1) {
            this.#index = index
            return this.#f(this.#arr[index])
        }
        while (true) {
            const { done, value } = this.#iter.next()
            if (done) break
            this.#arr.push(value)
            if (f(value)) {
                this.#index = this.#arr.length - 1
                return this.#f(value)
            }
        }
    }
}

export class TTS {
    #list
    #ranges
    #lastMark
    #serializer = new XMLSerializer()
    constructor(doc, textWalker, nodeFilter, highlight, granularity) {
        nodeFilter = skipLineHyphens(nodeFilter)
        this.doc = doc
        this.highlight = highlight
        this.#list = new ListIterator(getBlocks(doc, nodeFilter), range => {
            const { entries, ssml } = getFragmentWithMarks(range, textWalker, nodeFilter, granularity)
            this.#ranges = new Map(entries)
            return [ssml, range]
        })
    }
    #getMarkElement(doc, mark) {
        if (!mark) return null
        return doc.querySelector(`mark[name="${CSS.escape(mark)}"`)
    }
    #speak(doc, getNode) {
        if (!doc) return
        if (!getNode) return this.#serializer.serializeToString(doc)
        const ssml = document.implementation.createDocument(NS.SSML, 'speak')
        ssml.documentElement.replaceWith(ssml.importNode(doc.documentElement, true))
        let node = getNode(ssml)?.previousSibling
        while (node) {
            const next = node.previousSibling ?? node.parentNode?.previousSibling
            node.parentNode.removeChild(node)
            node = next
        }
        const ssmlStr = this.#serializer.serializeToString(ssml)
        return ssmlStr
    }
    start() {
        this.#lastMark = null
        const [doc] = this.#list.first() ?? []
        if (!doc) return this.next()
        return this.#speak(doc, ssml => this.#getMarkElement(ssml, this.#lastMark))
    }
    resume() {
        const [doc] = this.#list.current() ?? []
        if (!doc) return this.next()
        return this.#speak(doc, ssml => this.#getMarkElement(ssml, this.#lastMark))
    }
    prev(paused) {
        this.#lastMark = null
        const [doc, range] = this.#list.prev() ?? []
        if (paused && range) this.highlight(range.cloneRange())
        return this.#speak(doc)
    }
    next(paused) {
        this.#lastMark = null
        const [doc, range] = this.#list.next() ?? []
        if (paused && range) this.highlight(range.cloneRange())
        return this.#speak(doc)
    }
    prevMark(paused) {
        const marks = Array.from(this.#ranges.keys())
        if (marks.length === 0) return

        const currentIndex = this.#lastMark ? marks.indexOf(this.#lastMark) : -1
        if (currentIndex > 0) {
            const prevMarkName = marks[currentIndex - 1]
            const range = this.#ranges.get(prevMarkName)
            if (range) {
                this.#lastMark = prevMarkName
                if (paused) this.highlight(range.cloneRange())

                const [doc] = this.#list.current() ?? []
                return this.#speak(doc, ssml => this.#getMarkElement(ssml, prevMarkName))
            }
        } else {
            const [doc, range] = this.#list.prev() ?? []
            if (doc && range) {
                const prevMarks = Array.from(this.#ranges.keys())
                if (prevMarks.length > 0) {
                    const lastMarkName = prevMarks[prevMarks.length - 1]
                    const lastMarkRange = this.#ranges.get(lastMarkName)
                    if (lastMarkRange) {
                        this.#lastMark = lastMarkName
                        if (paused) this.highlight(lastMarkRange.cloneRange())
                        return this.#speak(doc, ssml => this.#getMarkElement(ssml, lastMarkName))
                    }
                } else {
                    this.#lastMark = null
                    if (paused) this.highlight(range.cloneRange())
                    return this.#speak(doc)
                }
            }
        }
    }
    nextMark(paused) {
        const marks = Array.from(this.#ranges.keys())
        if (marks.length === 0) return

        const currentIndex = this.#lastMark ? marks.indexOf(this.#lastMark) : -1
        if (currentIndex >= 0 && currentIndex < marks.length - 1) {
            const nextMarkName = marks[currentIndex + 1]
            const range = this.#ranges.get(nextMarkName)
            if (range) {
                this.#lastMark = nextMarkName
                if (paused) this.highlight(range.cloneRange())
                const [doc] = this.#list.current() ?? []
                return this.#speak(doc, ssml => this.#getMarkElement(ssml, nextMarkName))
            }
        } else {
            const [doc, range] = this.#list.next() ?? []
            if (doc && range) {
                const nextMarks = Array.from(this.#ranges.keys())
                if (nextMarks.length > 0) {
                    const firstMarkName = nextMarks[0]
                    const firstMarkRange = this.#ranges.get(firstMarkName)
                    if (firstMarkRange) {
                        this.#lastMark = firstMarkName
                        if (paused) this.highlight(firstMarkRange.cloneRange())
                        return this.#speak(doc, ssml => this.#getMarkElement(ssml, firstMarkName))
                    }
                } else {
                    this.#lastMark = null
                    if (paused) this.highlight(range.cloneRange())
                    return this.#speak(doc)
                }
            }
        }
    }
    from(range) {
        this.#lastMark = null
        const [doc] = this.#list.find(range_ =>
            range.compareBoundaryPoints(Range.END_TO_START, range_) <= 0)
        // Pick the mark whose sentence contains the selection: the last mark
        // that begins at or before it. Taking the first mark beginning at or
        // after the selection skipped to the next sentence whenever the
        // selected word was not its sentence's first word.
        let mark
        for (const [name, range_] of this.#ranges.entries()) {
            if (range.compareBoundaryPoints(Range.START_TO_START, range_) < 0) break
            mark = name
        }
        return this.#speak(doc, ssml => this.#getMarkElement(ssml, mark))
    }
    getLastRange() {
        if (this.#lastMark) {
            const range = this.#ranges.get(this.#lastMark)
            if (range) return range.cloneRange()
        }
    }
    setMark(mark) {
        const range = this.#ranges.get(mark)
        if (range) {
            this.#lastMark = mark
            this.highlight(range.cloneRange())
            return range
        }
    }
}
