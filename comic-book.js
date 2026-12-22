// Read series metadata from a ComicInfo.xml entry, if present.
// Spec: https://anansi-project.github.io/docs/comicinfo/intro
const readComicInfoXML = async ({ entries, loadBlob }) => {
    const entry = entries.find(e => e.filename.toLowerCase() === 'comicinfo.xml')
        ?? entries.find(e => e.filename.split('/').pop()?.toLowerCase() === 'comicinfo.xml')
    if (!entry) return null
    let text
    try {
        text = await (await loadBlob(entry.filename)).text()
    } catch {
        return null
    }
    let doc
    try {
        doc = new DOMParser().parseFromString(text, 'application/xml')
    } catch {
        return null
    }
    if (!doc || doc.getElementsByTagName('parsererror').length) return null
    const get = name => doc.getElementsByTagName(name).item(0)?.textContent?.trim() || undefined
    const getPositiveInteger = name => {
        const value = Number.parseInt(get(name), 10)
        return Number.isFinite(value) && value > 0 ? value : undefined
    }
    const getSubjects = () => [...new Set([get('Genre'), get('Tags')]
        .flatMap(value => value?.split(/[,;|]/).map(x => x.trim()).filter(Boolean) ?? []))]
    const getPublished = () => {
        const year = getPositiveInteger('Year')
        if (!year) return undefined
        const month = getPositiveInteger('Month')
        const day = getPositiveInteger('Day')
        const yyyy = String(year).padStart(4, '0')
        if (!month || month > 12) return yyyy
        const yyyyMm = `${yyyy}-${String(month).padStart(2, '0')}`
        if (!day || day > 31) return yyyyMm
        return `${yyyyMm}-${String(day).padStart(2, '0')}`
    }
    const subjects = getSubjects()
    let cover
    const spreads = new Set()
    for (const page of doc.getElementsByTagName('Page')) {
        const image = page.getAttribute('Image')
        if (!/^\d+$/.test(image)) continue
        if (page.getAttribute('Type') === 'FrontCover') cover ??= Number(image)
        if (/^(true|1)$/i.test(page.getAttribute('DoublePage'))) spreads.add(Number(image))
    }
    return {
        title: get('Title'),
        rtl: get('Manga') === 'YesAndRightToLeft',
        folder: entry.filename.slice(0, entry.filename.lastIndexOf('/') + 1),
        cover, spreads,
        publisher: get('Publisher'),
        language: get('LanguageISO'),
        author: get('Writer'),
        translator: get('Translator'),
        published: getPublished(),
        description: get('Summary'),
        subject: subjects.length ? subjects : undefined,
        identifier: get('Web'),
        series: get('Series'),
        seriesPosition: get('Number'),
        seriesVolume: get('Volume'),
        seriesTotal: get('Count'),
    }
}

const readComicBookInfo = async ({ getComment }) => {
    let info
    try {
        info = JSON.parse(await getComment() || '')['ComicBookInfo/1.0']
    } catch {
        return null
    }
    if (!info) return null
    const year = info.publicationYear
    const month = info.publicationMonth
    const mm = month && month >= 1 && month <= 12 ? String(month).padStart(2, '0') : null
    return {
        title: info.title,
        publisher: info.publisher,
        language: info.language || info.lang,
        author: info.credits ? info.credits.map(c => `${c.person} (${c.role})`).join(', ') : '',
        published: year && month ? `${year}-${mm}` : undefined,
        series: info.series,
        seriesPosition: info.issue == null ? undefined : String(info.issue),
    }
}

export const makeComicBook = async ({ entries, loadBlob, getSize, getComment }, file) => {
    const cache = new Map()
    const urls = new Map()
    const load = async name => {
        if (cache.has(name)) return cache.get(name)
        const src = URL.createObjectURL(await loadBlob(name))
        const page = URL.createObjectURL(
            new Blob([`<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin: 0"><img src="${src}"></body></html>`], { type: 'text/html' }))
        urls.set(name, [src, page])
        cache.set(name, page)
        return page
    }
    const unload = name => {
        urls.get(name)?.forEach?.(url => URL.revokeObjectURL(url))
        urls.delete(name)
        cache.delete(name)
    }

    const exts = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg', '.jxl', '.avif']
    // Compare paths segment by segment: sorting whole paths as strings puts
    // "Chapter 0060 (2)/001.jpg" before "Chapter 0060/001.jpg" (a space sorts
    // before a slash), showing part 2 of a split chapter first. Numeric
    // collation also keeps "2.jpg" ahead of "10.jpg".
    const collator = new Intl.Collator([], { numeric: true })
    const comparePaths = (a, b) => {
        const as = a.split('/'), bs = b.split('/')
        const len = Math.min(as.length, bs.length)
        for (let i = 0; i < len; i++) {
            const cmp = collator.compare(as[i], bs[i])
            if (cmp) return cmp
        }
        return as.length - bs.length
    }
    // Match extensions case-insensitively (001.JPG), and skip the resource
    // forks a Finder-made zip carries (__MACOSX/._001.jpg) and other dotfiles.
    const isPage = name => {
        if (name.startsWith('__MACOSX/')) return false
        const base = name.split('/').pop().toLowerCase()
        return !base.startsWith('.') && exts.some(ext => base.endsWith(ext))
    }
    const files = entries
        .map(entry => entry.filename)
        .filter(isPage)
        .sort(comparePaths)
    if (!files.length) throw new Error('No supported image files in archive')

    const book = {}
    // Prefer ComicInfo.xml (Anansi standard) over ComicBookInfo (JSON in zip comment).
    // Fields missing from the preferred source fall through to the secondary one.
    const xml = await readComicInfoXML({ entries, loadBlob })
    const cbi = await readComicBookInfo({ getComment })
    const merged = { ...(cbi || {}), ...(xml || {}) }
    book.metadata = {
        title: merged.title || file.name,
        publisher: merged.publisher,
        language: merged.language,
        author: merged.author,
        translator: merged.translator,
        published: merged.published,
        description: merged.description,
        subject: merged.subject,
        identifier: merged.identifier,
    }
    if (merged.series) {
        const series = { name: merged.series }
        if (merged.seriesPosition) series.position = merged.seriesPosition
        if (merged.seriesTotal) series.total = merged.seriesTotal
        if (merged.seriesVolume) series.volume = merged.seriesVolume
        book.metadata.belongsTo = { series }
    }
    if (xml?.rtl) book.dir = 'rtl'
    // ComicInfo.xml numbers the pages from its own folder: beside one chapter
    // of several, its numbers don't name pages of the book.
    const marks = xml && files.every(name => name.startsWith(xml.folder)) ? xml : null
    book.getCover = () => loadBlob(files[marks?.cover] ?? files[0])
    book.sections = files.map((name, index) => ({
        id: name,
        load: () => load(name),
        unload: () => unload(name),
        size: getSize(name),
        pageSpread: marks?.spreads.has(index) ? 'center' : undefined,
    }))
    book.toc = []
    for (const [index, href] of files.entries()) {
        const split = href.lastIndexOf('/') + 1
        const page = { label: href.slice(split), href, index }
        if (!split) {
            book.toc.push(page)
            continue
        }
        const folder = href.slice(0, split)
        if (book.toc.at(-1)?.href !== folder)
            book.toc.push({ label: folder.slice(0, -1), href: folder, index, subitems: [] })
        book.toc.at(-1).subitems.push(page)
    }
    book.rendition = { layout: 'pre-paginated' }
    book.resolveHref = href => ({
        index: href?.endsWith?.('/')
            ? book.toc.find(item => item.href === href)?.index ?? -1
            : files.indexOf(href),
    })
    book.splitTOCHref = href => [href, null]
    book.getTOCFragment = doc => doc.documentElement
    book.destroy = () => {
        for (const arr of urls.values())
            for (const url of arr) URL.revokeObjectURL(url)
    }
    return book
}
