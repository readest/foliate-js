const findIndices = (arr, f) => arr
    .map((x, i, a) => f(x, i, a) ? i : null).filter(x => x != null)
const splitAt = (arr, is) => [-1, ...is, arr.length].reduce(({ xs, a }, b) =>
    ({ xs: xs?.concat([arr.slice(a + 1, b)]) ?? [], a: b }), {}).xs
const concatArrays = (a, b) =>
    a.slice(0, -1).concat([a[a.length - 1].concat(b[0])]).concat(b.slice(1))

const isNumber = /\d/
export const isCFI = /^epubcfi\((.*)\)$/
const escapeCFI = str => str.replace(/[\^[\](),;=]/g, '^$&')

const wrap = x => isCFI.test(x) ? x : `epubcfi(${x})`
const unwrap = x => x.match(isCFI)?.[1] ?? x
const lift = f => (...xs) =>
    `epubcfi(${f(...xs.map(x => x.match(isCFI)?.[1] ?? x))})`
export const joinIndir = lift((...xs) => xs.join('!'))

const tokenizer = str => {
    const tokens = []
    let state, escape, value = ''
    const push = x => (tokens.push(x), state = null, value = '')
    const cat = x => (value += x, escape = false)
    for (const char of Array.from(str.trim()).concat('')) {
        if (char === '^' && !escape) {
            escape = true
            continue
        }
        if (state === '!') push(['!'])
        else if (state === ',') push([','])
        else if (state === '/' || state === ':') {
            if (isNumber.test(char)) {
                cat(char)
                continue
            } else push([state, parseInt(value)])
        } else if (state === '~') {
            if (isNumber.test(char) || char === '.') {
                cat(char)
                continue
            } else push(['~', parseFloat(value)])
        } else if (state === '@') {
            if (char === ':') {
                push(['@', parseFloat(value)])
                state = '@'
                continue
            }
            if (isNumber.test(char) || char === '.') {
                cat(char)
                continue
            } else push(['@', parseFloat(value)])
        } else if (state === '[') {
            if (char === ';' && !escape) {
                push(['[', value])
                state = ';'
            } else if (char === ',' && !escape) {
                push(['[', value])
                state = '['
            } else if (char === ']' && !escape) push(['[', value])
            else cat(char)
            continue
        } else if (state?.startsWith(';')) {
            if (char === '=' && !escape) {
                state = `;${value}`
                value = ''
            } else if (char === ';' && !escape) {
                push([state, value])
                state = ';'
            } else if (char === ']' && !escape) push([state, value])
            else cat(char)
            continue
        }
        if (char === '/' || char === ':' || char === '~' || char === '@'
        || char === '[' || char === '!' || char === ',') state = char
    }
    return tokens
}

const findTokens = (tokens, x) => findIndices(tokens, ([t]) => t === x)

const parser = tokens => {
    const parts = []
    let state
    for (const [type, val] of tokens) {
        if (type === '/') parts.push({ index: val })
        else {
            const last = parts[parts.length - 1]
            if (type === ':') last.offset = val
            else if (type === '~') last.temporal = val
            else if (type === '@') last.spatial = (last.spatial ?? []).concat(val)
            else if (type === ';s') last.side = val
            else if (type === '[') {
                if (state === '/' && val) last.id = val
                else {
                    last.text = (last.text ?? []).concat(val)
                    continue
                }
            }
        }
        state = type
    }
    return parts
}

// split at step indirections, then parse each part
const parserIndir = tokens =>
    splitAt(tokens, findTokens(tokens, '!')).map(parser)

export const parse = cfi => {
    const tokens = tokenizer(unwrap(cfi))
    const commas = findTokens(tokens, ',')
    if (!commas.length) return parserIndir(tokens)
    const [parent, start, end] = splitAt(tokens, commas).map(parserIndir)
    return { parent, start, end }
}

const partToString = ({ index, id, offset, temporal, spatial, text, side }) => {
    const param = side ? `;s=${side}` : ''
    return `/${index}`
        + (id ? `[${escapeCFI(id)}${param}]` : '')
        // "CFI expressions [..] SHOULD include an explicit character offset"
        + (offset != null && index % 2 ? `:${offset}` : '')
        + (temporal ? `~${temporal}` : '')
        + (spatial ? `@${spatial.join(':')}` : '')
        + (text || (!id && side) ? '['
            + (text?.map(escapeCFI)?.join(',') ?? '')
            + param + ']' : '')
}

const toInnerString = parsed => parsed.parent
    ? [parsed.parent, parsed.start, parsed.end].map(toInnerString).join(',')
    : parsed.map(parts => parts.map(partToString).join('')).join('!')

export const toString = parsed => wrap(toInnerString(parsed))

export const collapse = (x, toEnd) => typeof x === 'string'
    ? toString(collapse(parse(x), toEnd))
    : x.parent ? concatArrays(x.parent, x[toEnd ? 'end' : 'start']) : x

// create range CFI from two CFIs
export const buildRange = (from, to) => {
    if (typeof from === 'string') from = parse(from)
    if (typeof to === 'string') to = parse(to)
    from = collapse(from)
    to = collapse(to, true)
    // ranges across multiple documents are not allowed; handle local paths only
    const localFrom = from[from.length - 1], localTo = to[to.length - 1]
    const localParent = [], localStart = [], localEnd = []
    let pushToParent = true
    const len = Math.max(localFrom.length, localTo.length)
    for (let i = 0; i < len; i++) {
        const a = localFrom[i], b = localTo[i]
        pushToParent &&= a?.index === b?.index && !a?.offset && !b?.offset
        if (pushToParent) localParent.push(a)
        else {
            if (a) localStart.push(a)
            if (b) localEnd.push(b)
        }
    }
    // copy non-local paths from `from`
    const parent = from.slice(0, -1).concat([localParent])
    return toString({ parent, start: [localStart], end: [localEnd] })
}

export const compare = (a, b) => {
    if (typeof a === 'string') a = parse(a)
    if (typeof b === 'string') b = parse(b)
    if (a.start || b.start) return compare(collapse(a), collapse(b))
        || compare(collapse(a, true), collapse(b, true))

    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const p = a[i] ?? [], q = b[i] ?? []
        const maxIndex = Math.max(p.length, q.length) - 1
        for (let i = 0; i <= maxIndex; i++) {
            const x = p[i], y = q[i]
            if (!x) return -1
            if (!y) return 1
            if (x.index > y.index) return 1
            if (x.index < y.index) return -1
            if (i === maxIndex) {
                // TODO: compare temporal & spatial offsets
                if (x.offset > y.offset) return 1
                if (x.offset < y.offset) return -1
            }
        }
    }
    return 0
}

const isTextNode = node => node?.nodeType === 3 || node?.nodeType === 4
const isElementNode = node => node?.nodeType === 1
// cfi-inert: the node AND its subtree are invisible to CFI (e.g. injected a11y
// skip-links). cfi-skip: only the node itself is invisible — its children are
// hoisted into its parent, so they keep the indices they'd have without the
// wrapper (e.g. a layout-only <div> that wraps a table/equation for scrolling).
const isInertNode = (node) => node.hasAttribute?.('cfi-inert')
const isSkipNode = (node) => node.hasAttribute?.('cfi-skip')

// CFI-relevant children: text + elements, with cfi-inert nodes removed and
// cfi-skip wrappers spliced out (their own children hoisted in place, recursively).
// One pass without intermediate arrays: a single-file book can put tens of
// thousands of elements under <body>, and every CFI step indexes its parent.
const rawChildNodes = (node, nodes = []) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
        // "content other than element and character data is ignored"
        if (!isTextNode(child) && !isElementNode(child)) continue
        if (isInertNode(child)) continue
        if (isSkipNode(child)) rawChildNodes(child, nodes)
        else nodes.push(child)
    }
    return nodes
}

const getChildNodes = (node, filter) => {
    const nodes = rawChildNodes(node)
    return filter ? nodes.map(node => {
        const accept = filter(node)
        if (accept === NodeFilter.FILTER_REJECT) return null
        else if (accept === NodeFilter.FILTER_SKIP) return getChildNodes(node, filter)
        else return node
    }).flat().filter(x => x) : nodes
}

// child nodes are organized such that the result is always
//     [element, text, element, text, ..., element],
// regardless of the actual structure in the document;
// so multiple text nodes need to be combined, and nonexistent ones counted;
// see "Step Reference to Child Element or Character Data (/)" in EPUB CFI spec
const indexChildNodes = (node, filter) => {
    const children = getChildNodes(node, filter)
    // "'virtual' elements": "0 is a valid index"
    const nodes = ['before']
    // "the first chunk is located before the first child element"
    if (isElementNode(children[0])) nodes.push('first')
    let last
    for (const child of children) {
        if (last === undefined) nodes.push(child)
        // "there is one chunk between each pair of child elements"
        else if (isTextNode(child)) {
            if (Array.isArray(last)) last.push(child)
            else if (isTextNode(last)) nodes[nodes.length - 1] = [last, child]
            else nodes.push(child)
        } else {
            if (isElementNode(last)) nodes.push(null, child)
            else nodes.push(child)
        }
        last = nodes[nodes.length - 1]
    }
    // "the last chunk is located after the last child element"
    if (isElementNode(children[children.length - 1])) nodes.push('last')
    nodes.push('after') // "n+2 is a valid index"
    return nodes
}

// Without a filter, and with no cfi-skip child, an element's CFI children are
// its own but the cfi-inert ones: element k (from 1) of the others is at index
// 2k and the text after it at 2k + 1. A step then needs those elements, not a
// walk of all its children: a long chapter puts hundreds of paragraphs in one
// parent (and a single-file book thousands in <body>, after the reader's
// cfi-inert skip link), and where each DOM call is a native one (Readest Lite)
// walking them twice per conversion took ~0.13 s on a Kindle. `cache` keeps
// them for other ranges until the chapter changes.
const ownElements = (node, filter, cache) => {
    if (filter || !isElementNode(node)) return null
    if (cache?.has(node)) return cache.get(node)
    let elements = node.children
    const inert = []
    for (const el of node.querySelectorAll('[cfi-inert], [cfi-skip]')) {
        if (el.parentNode !== node) continue
        if (!isInertNode(el)) {
            elements = null
            break
        }
        inert.push(el)
    }
    if (elements && inert.length)
        elements = Array.prototype.filter.call(elements, el => !inert.includes(el))
    if (!elements?.length) elements = null
    cache?.set(node, elements)
    return elements
}

// a child that starts a new CFI chunk
const isIndexedElement = node => isElementNode(node) && !isInertNode(node)

// indexChildNodes(node)[index], from the node's own elements
const childAt = (node, elements, index) => {
    const count = elements.length
    if (index === 0) return 'before'
    if (index === 2 * count + 2) return 'after'
    if (index % 2 === 0) return elements[index / 2 - 1]
    const k = (index - 1) / 2
    if (k > count) return undefined
    const texts = []
    for (let x = k ? elements[k - 1].nextSibling : node.firstChild;
        x && !isIndexedElement(x); x = x.nextSibling)
        if (isTextNode(x)) texts.push(x)
    if (texts.length) return texts.length === 1 ? texts[0] : texts
    return k === 0 ? 'first' : k === count ? 'last' : null
}

const partsToNode = (node, parts, filter, cache) => {
    const { id } = parts[parts.length - 1]
    if (id) {
        const el = node.ownerDocument.getElementById(id)
        if (el) return { node: el, offset: 0 }
    }
    for (const { index } of parts) {
        const elements = node ? ownElements(node, filter, cache) : null
        const newNode = !node ? null : elements
            ? childAt(node, elements, index) : indexChildNodes(node, filter)[index]
        // handle non-existent nodes
        if (newNode === 'first') return { node: node.firstChild ?? node }
        if (newNode === 'last') return { node: node.lastChild ?? node }
        if (newNode === 'before') return { node, before: true }
        if (newNode === 'after') return { node, after: true }
        node = newNode
    }
    const { offset } = parts[parts.length - 1]
    if (!Array.isArray(node)) return { node, offset }
    // get underlying text node and offset from the chunk, as if its text nodes
    // were one: without an offset it's the start, and an offset past the end is
    // past the last one's (readest/readest#9389)
    const at = offset || 0
    let sum = 0
    for (const n of node) {
        const { length } = n.nodeValue
        if (sum + length >= at || n === node[node.length - 1])
            return { node: n, offset: at - sum }
        sum += length
    }
}

// The index of an element or text `node` among its parent's own elements (see
// ownElements), with its offset as if the chunk's text nodes were merged.
const indexAmong = (elements, node, offset) => {
    const position = x => Array.prototype.indexOf.call(elements, x)
    if (isElementNode(node)) {
        const i = position(node)
        return i < 0 ? null : { index: 2 * (i + 1), offset }
    }
    if (!isTextNode(node)) return null
    let x = node.previousSibling
    for (; x && !isIndexedElement(x); x = x.previousSibling)
        if (isTextNode(x)) offset += x.nodeValue.length
    const i = x ? position(x) : -1
    return x && i < 0 ? null : { index: 2 * (i + 1) + 1, offset }
}

const nodeToParts = (node, offset, filter, cache) => {
    const { id } = node
    // A cfi-skip wrapper is invisible to CFI, so index this node within the
    // wrapper's nearest non-skip ancestor — where rawChildNodes has hoisted it —
    // rather than within the wrapper. Otherwise its index would be computed
    // relative to the wrapper and not match the same node without the wrapper.
    let parentNode = node.parentNode
    while (parentNode && isSkipNode(parentNode)) parentNode = parentNode.parentNode
    const elements = ownElements(parentNode, filter, cache)
    const found = elements ? indexAmong(elements, node, offset) : null
    let part = found && { id, ...found }
    if (!part) {
        const indexed = indexChildNodes(parentNode, filter)
        const index = indexed.findIndex(x =>
            Array.isArray(x) ? x.some(x => x === node) : x === node)
        // adjust offset as if merging the text nodes in the chunk
        const chunk = indexed[index]
        if (Array.isArray(chunk)) {
            let sum = 0
            for (const x of chunk) {
                if (x === node) {
                    sum += offset
                    break
                } else sum += x.nodeValue.length
            }
            offset = sum
        }
        part = { id, index, offset }
    }
    return (parentNode !== node.ownerDocument.documentElement
        ? nodeToParts(parentNode, null, filter, cache).concat(part) : [part])
        // remove ignored nodes
        .filter(x => x.index !== -1)
}

// An inert node has no step, so a boundary in one (a selection dragged to a Word
// Lens hint ends in it) lost its steps and kept its offset, which put it near the
// start of the paragraph (readest/readest#9389). Move it to just before the node.
const outOfInert = (node, offset) => {
    for (let inert; (inert = (isElementNode(node) ? node : node.parentNode)
        ?.closest?.('[cfi-inert]'));) {
        node = inert.parentNode
        offset = Array.prototype.indexOf.call(node.childNodes, inert)
    }
    return [node, offset]
}

// nodeToParts keeps an offset only for text, so a boundary between an
// element's children, (element, i), is written as the element and read back
// as its start. As a range's end that drops everything before it: a selection
// dragged past the last line of a PDF text layer ends after the layer's last
// child and came back collapsed (readest/readest#6578). Move such an end into
// the child before it, past any inert one (a spread spacer before a page
// break, readest/readest#6873). A cfi-skip wrapper has no step of its own, so
// an end at its start is an end before it (readest/readest#9190).
const endInsideChild = (node, offset) => {
    while (isElementNode(node) && (offset > 0 || isSkipNode(node))) {
        if (offset === 0) {
            offset = Array.prototype.indexOf.call(node.parentNode.childNodes, node)
            node = node.parentNode
            continue
        }
        const child = node.childNodes[offset - 1]
        if (isInertNode(child)) {
            offset--
            continue
        }
        if (!(isTextNode(child) || isElementNode(child))) break
        node = child
        offset = isTextNode(child) ? child.nodeValue.length : child.childNodes.length
    }
    return [node, offset]
}

// The same for a range's start, which read back as the element's start pulls
// in everything before it: WebKit reports a selection that starts right after
// an inline element as (parent, i), and its highlight was drawn from the start
// of the paragraph (readest/readest#7482). Move such a start to the start of
// the child after it, or into the child before it when there is none. A start
// at (element, 0) already reads back as itself, but a cfi-skip wrapper has no
// step of its own: a start on one, or at its start (a page that begins with a
// table, readest/readest#9190), moves to the start of its first child.
const startInsideChild = (node, offset) => {
    if (!isElementNode(node) || offset === 0 && !isSkipNode(node)) return [node, offset]
    const isContent = x => (isTextNode(x) || isElementNode(x)) && !isInertNode(x)
    // past any inert child (a spread spacer before a page break)
    let i = offset
    while (node.childNodes[i] && isInertNode(node.childNodes[i])) i++
    const next = node.childNodes[i]
    if (!isContent(next)) return endInsideChild(node, offset)
    return isSkipNode(next) ? startInsideChild(next, 0) : [next, 0]
}

// Reopening a chapter resolves its highlights against the same ancestors.
// A translation or a page spacer can change the indices before the observer
// callback runs, so also check for pending records at the start of each range.
const chapterCaches = new WeakMap()
const rangeCache = (root, filter) => {
    if (filter || !root || typeof MutationObserver !== 'function'
        || !MutationObserver.prototype.takeRecords) return new Map()
    let entry = chapterCaches.get(root)
    if (!entry) {
        const observer = new MutationObserver(() => {
            observer.disconnect()
            chapterCaches.delete(root)
        })
        observer.observe(root, {
            subtree: true, childList: true, attributeFilter: ['cfi-inert', 'cfi-skip'],
        })
        entry = { observer, cache: new WeakMap() }
        chapterCaches.set(root, entry)
    }
    if (entry.observer.takeRecords().length) entry.cache = new WeakMap()
    return entry.cache
}

export const fromRange = (range, filter) => {
    const cache = rangeCache(range.startContainer.getRootNode?.(), filter)
    const start = nodeToParts(
        ...startInsideChild(...outOfInert(range.startContainer, range.startOffset)), filter, cache)
    if (range.collapsed) return toString([start])
    const end = nodeToParts(
        ...endInsideChild(...outOfInert(range.endContainer, range.endOffset)), filter, cache)
    return buildRange([start], [end])
}

export const toRange = (doc, parts, filter) => {
    try {
        const startParts = collapse(parts)
        const endParts = collapse(parts, true)

        const root = doc.documentElement
        const cache = rangeCache(doc, filter)
        const start = partsToNode(root, startParts[0], filter, cache)
        const end = partsToNode(root, endParts[0], filter, cache)

        if (!start?.node || !end?.node) return null

        const range = doc.createRange()

        if (start.before) range.setStartBefore(start.node)
        else if (start.after) range.setStartAfter(start.node)
        else range.setStart(start.node, start.offset)

        if (end.before) range.setEndBefore(end.node)
        else if (end.after) range.setEndAfter(end.node)
        else range.setEnd(end.node, end.offset)
        return range
    } catch {
        return null
    }
}

// faster way of getting CFIs for sorted elements in a single parent
export const fromElements = elements => {
    const results = []
    const { parentNode } = elements[0]
    const parts = nodeToParts(parentNode)
    for (const [index, node] of indexChildNodes(parentNode).entries()) {
        const el = elements[results.length]
        if (node === el)
            results.push(toString([parts.concat({ id: el.id, index })]))
    }
    return results
}

export const toElement = (doc, parts) =>
    partsToNode(doc.documentElement, collapse(parts)).node

// turn indices into standard CFIs when you don't have an actual package document
export const fake = {
    fromIndex: index => wrap(`/6/${(index + 1) * 2}`),
    toIndex: parts => parts?.at(-1).index / 2 - 1,
}

// get CFI from Calibre bookmarks
// see https://github.com/johnfactotum/foliate/issues/849
export const fromCalibrePos = pos => {
    const [parts] = parse(pos)
    const item = parts.shift()
    parts.shift()
    return toString([[{ index: 6 }, item], parts])
}
export const fromCalibreHighlight = ({ spine_index, start_cfi, end_cfi }) => {
    const pre = fake.fromIndex(spine_index) + '!'
    return buildRange(pre + start_cfi.slice(2), pre + end_cfi.slice(2))
}
