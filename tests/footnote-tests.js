import '../view.js'
import { FootnoteHandler } from '../footnotes.js'

const parser = new DOMParser()
const run = async ({ reference, backlink, accepts }) => {
    const html = `<!doctype html><p>Chapter text ${reference}</p><hr>
        <p><a href="${backlink}"></a><a id="note">1.</a> Note: <em>first</em>, <em>second</em>, and <em>third</em>.</p>
        <p id="unrelated">Unrelated text</p>`
    const source = parser.parseFromString(html, 'text/html')
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
    const section = {
        id: 'chapter.html', linear: 'yes', size: html.length,
        load: () => url,
        loadContent: () => html,
        resolveHref: href => decodeURIComponent(`chapter.html${href}`),
    }
    const book = {
        dir: 'ltr', sections: [section],
        resolveHref(href) {
            const [path, fragment] = href.split('#')
            return path === section.id ? { index: 0, anchor: doc => doc.getElementById(fragment) } : null
        },
    }
    const handler = new FootnoteHandler()
    let popup
    let navigation
    handler.addEventListener('before-render', ({ detail: { view } }) => {
        popup = view
        Object.assign(view.style, { display: 'block', width: '400px', height: '300px' })
        document.body.append(view)
        const goTo = view.renderer.goTo.bind(view.renderer)
        view.renderer.goTo = target => (navigation = goTo(target))
    })
    const event = new CustomEvent('link', {
        cancelable: true,
        detail: { a: source.querySelector('a[href="#note"]'), href: 'chapter.html#note', check: true },
    })
    try {
        const result = await handler.handle(book, event).then(() => null, error => error)
        console.assert(event.defaultPrevented, 'The handler should defer navigation during validation')
        if (accepts) {
            console.assert(!result, `Reciprocal note should open: ${result?.message}`)
            const documentText = popup?.renderer.getContents()[0]?.doc.body.textContent
            console.assert(documentText?.trim() === '1. Note: first, second, and third.',
                'Only the corresponding note paragraph should be shown')
        } else {
            console.assert(result?.message === 'Failed to locate footnote content',
                'An unrelated backlink should preserve fallback navigation')
        }
    } finally {
        // The test owns the provisional view, including the rejection path.
        // Let the renderer finish the load callback before tearing down its DOM.
        await navigation?.catch(() => {})
        popup?.close()
        popup?.remove()
        URL.revokeObjectURL(url)
    }
}

await run({ reference: '<a id="ref"></a><!-- Return marker --> <a href="#note">1</a>', backlink: '#ref', accepts: true })
await run({ reference: '<a id="ref"></a>Unrelated text <a href="#note">1</a>', backlink: '#ref', accepts: false })

// Notes set as `.note` elements: which text the popup takes for the note
const runNote = async ({ name, body, target, check = false, expected }) => {
    const html = `<!doctype html>${body}`
    const source = parser.parseFromString(html, 'text/html')
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
    const section = {
        id: 'chapter.html', linear: 'yes', size: html.length,
        load: () => url,
        loadContent: () => html,
    }
    const book = {
        dir: 'ltr', sections: [section],
        resolveHref(href) {
            const [path, fragment] = href.split('#')
            return path === section.id ? { index: 0, anchor: doc => doc.getElementById(fragment) } : null
        },
    }
    const handler = new FootnoteHandler()
    let popup
    let navigation
    handler.addEventListener('before-render', ({ detail: { view } }) => {
        popup = view
        Object.assign(view.style, { display: 'block', width: '400px', height: '300px' })
        document.body.append(view)
        const goTo = view.renderer.goTo.bind(view.renderer)
        view.renderer.goTo = target => (navigation = goTo(target))
    })
    const event = new CustomEvent('link', {
        cancelable: true,
        detail: { a: source.querySelector(`a[href="#${target}"]`), href: `chapter.html#${target}`, check },
    })
    try {
        const result = await handler.handle(book, event).then(() => null, error => error)
        console.assert(!result, `${name}: the note should open: ${result?.message}`)
        // the text the popup shows, not text it holds hidden
        const text = popup?.renderer.getContents()[0]?.doc.body.innerText
            ?.replace(/\s+/g, ' ').trim()
        console.assert(text === expected, `${name}: expected "${expected}", got "${text}"`)
    } finally {
        await navigation?.catch(() => {})
        popup?.close()
        popup?.remove()
        URL.revokeObjectURL(url)
    }
}

// A long note set as its `<p class="note">` and plain paragraphs after it
// (readest/readest#9052) takes those paragraphs, up to the next note
await runNote({
    name: 'note continued by plain paragraphs',
    body: `<p>Chapter text <sup><a href="#fn_186">186</a></sup></p>
        <p id="fn_186" class="note"><sup><a href="#ft_186">186</a></sup> First paragraph.</p>
        <p class="ind">Second paragraph.</p>
        <p class="ind">Third paragraph.</p>
        <p id="fn_187" class="note"><sup><a href="#ft_187">187</a></sup> The next note.</p>`,
    target: 'fn_186',
    expected: '186 First paragraph. Second paragraph. Third paragraph.',
})
// A link, a page anchor or a leading number doesn't end the note
await runNote({
    name: 'note continued by a paragraph with a cross-reference',
    body: `<p>Chapter text <sup><a href="#fn_116">116</a></sup></p>
        <p id="fn_116" class="note"><sup><a href="#ft_116">116</a></sup> First paragraph.</p>
        <p class="ind">Compare <a href="chapter6.html#chap6">Chapter 6</a>.</p>
        <p class="ind"><a id="page231"></a>In 1917 the note ends.</p>
        <p id="fn_117" class="note"><sup><a href="#ft_117">117</a></sup> The next note.</p>`,
    target: 'fn_116',
    expected: '116 First paragraph. Compare Chapter 6. In 1917 the note ends.',
})
await runNote({
    name: 'anchor inside a note continued by plain paragraphs',
    body: `<p>Chapter text <a role="doc-noteref" href="#fn1">1</a></p>
        <p class="note"><a id="fn1"></a>1. First paragraph.</p>
        <p>Second paragraph.</p>
        <p class="note"><a id="fn2"></a>2. The next note.</p>`,
    target: 'fn1',
    expected: '1. First paragraph. Second paragraph.',
})
// Chapter text between two notes cites the second one
await runNote({
    name: 'notes set between the paragraphs that cite them',
    body: `<p>Chapter text <sup><a href="#n1">1</a></sup></p>
        <p id="n1" class="note"><a href="#r1">1</a> Note one.</p>
        <p>The chapter goes on.</p>
        <p>More chapter text <sup><a id="r2" href="#n2">2</a></sup></p>
        <p id="n2" class="note"><a href="#r2">2</a> Note two.</p>`,
    target: 'n1',
    expected: '1 Note one.',
})
for (const [name, href, note] of [
    ['by an encoded id', '#%E6%B3%A82', '<p id="注2" class="note">2 Note two.</p>'],
    ['by a named anchor', '#n2', '<p class="note"><a name="n2"></a>2 Note two.</p>'],
    // a Kindle book's link doesn't say what it points to
    ['by a Kindle position', 'kindle:pos:fid:0001:off:000000012A', '<p id="n2" class="note">2 Note two.</p>'],
]) await runNote({
    name: `notes set between the paragraphs that cite them ${name}`,
    body: `<p>Chapter text <sup><a href="#n1">1</a></sup></p>
        <p id="n1" class="note">1 Note one.</p>
        <p>The chapter goes on <a href="${href}">2</a></p>
        ${note}`,
    target: 'n1',
    expected: '1 Note one.',
})
// A note set before the paragraph that cites it, as side notes are
await runNote({
    name: 'note set before the paragraph that cites it',
    body: `<p id="n1" class="note">1 Note one.</p>
        <p>Chapter text <sup><a href="#n1">1</a></sup></p>
        <p id="n2" class="note">2 Note two.</p>
        <p>More chapter text <sup><a href="#n2">2</a></sup></p>`,
    target: 'n1',
    expected: '1 Note one.',
})
// A `.note` that isn't a footnote doesn't mark the end of one
await runNote({
    name: 'note followed by chapter text and a remark',
    body: `<p>Chapter text <sup><a href="#n1">1</a></sup></p>
        <p id="n1" class="note">1 Note one.</p>
        <p>The chapter goes on.</p>
        <p class="note">Prices are in 1990 dollars.</p>`,
    target: 'n1',
    expected: '1 Note one.',
})
// Text after a note that doesn't run on to another note is not the note's
await runNote({
    name: 'note followed by chapter text',
    body: `<p id="ft_1">Chapter text <sup><a href="#fn_1">1</a></sup></p>
        <p id="fn_1" class="note"><a href="#ft_1">1</a> The note.</p>
        <p>The chapter goes on.</p>
        <h2>Next part</h2>
        <p>More chapter text.</p>`,
    target: 'fn_1',
    expected: '1 The note.',
})
await runNote({
    name: 'last note followed by chapter text',
    body: `<p>Chapter text <sup><a href="#n2">2</a></sup></p>
        <p id="n1" class="note"><a href="#r1">1</a> Note one.</p>
        <p id="n2" class="note"><a href="#r2">2</a> Note two.</p>
        <p>The chapter goes on.</p>`,
    target: 'n2',
    expected: '2 Note two.',
})
await runNote({
    name: 'notes split by a heading',
    body: `<p>Chapter text <sup><a href="#c1n12">12</a></sup></p>
        <p id="c1n12" class="note"><a href="#r12">12</a> Last note of chapter 1.</p>
        <h2>Notes to chapter 2</h2>
        <p id="c2n1" class="note"><a href="#r1">1</a> First note of chapter 2.</p>`,
    target: 'c1n12',
    expected: '12 Last note of chapter 1.',
})
// A `.note` block that is the target is the whole note
await runNote({
    name: 'note block as the target',
    body: `<p>Chapter text <sup><a href="#note-a">*</a></sup></p>
        <div class="note" id="note-a"><p><a href="#x">*</a> Note paragraph one.</p><p>Note paragraph two.</p></div>
        <p>The chapter goes on.</p>`,
    target: 'note-a',
    expected: '* Note paragraph one. Note paragraph two.',
})
// A note hidden in the text is shown, even with paragraphs after it
await runNote({
    name: 'note hidden in the text',
    body: `<style>.note, .note-more { display: none }</style>
        <p>Chapter text <sup><a href="#n1">1</a></sup></p>
        <p id="n1" class="note"><a href="#r1">1</a> The note.</p>
        <p class="note-more">More of the note.</p>
        <p id="n2" class="note"><a href="#r2">2</a> Another note.</p>`,
    target: 'n1',
    expected: '1 The note.',
})
// The `.note` class confirms a reference the caller only guessed at
await runNote({
    name: 'guessed reference to a note',
    body: `<p>Chapter text <a href="#n5">[5]</a></p>
        <p class="note" id="n5">5. Some note text.</p>
        <p class="note" id="n6">6. Another note.</p>`,
    target: 'n5',
    check: true,
    expected: '5. Some note text.',
})
