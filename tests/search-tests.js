import { searchMatcher } from '../search.js'
import { textWalker } from '../text-walker.js'

// Contains with diacritics preserves source text, including its spelling and
// text-node boundaries, even when locale lowercasing expands or drops a dot.
for (const [lang, html, query, expected] of [
    ['en', 'İstanbul. A har<i>bor</i> here.', 'HARBOR', 'harbor'],
    ['en', 'From <b>İstanbul</b> today.', 'İSTANBUL', 'İstanbul'],
    ['en', 'İ\u0301zmir is a port.', '\u0301', '\u0301'],
    ['tr', 'I\u0307stanbul. Bu li<b>man</b> açıktır.', 'LİMAN', 'liman'],
    ['tr', 'Gezimiz I\u0307stanbul içinde.', 'İSTANBUL', 'I\u0307stanbul'],
    ['lt', 'I\u0301rašas. Čia yra uostas.', 'UOSTAS', 'uostas'],
    ['en', 'A plain <b>harbor</b> here.', 'HARBOR', 'harbor'],
]) {
    const doc = new DOMParser().parseFromString('<p>' + html + '</p>', 'text/html')
    doc.documentElement.lang = lang
    const matcher = searchMatcher(textWalker, { mode: 'contains', matchDiacritics: true })
    const results = [...matcher(doc, query)]
    console.assert(results.length === 1 && results[0].range.toString() === expected
        && results[0].excerpt.match === expected, 'Source range and excerpt:', lang, query)
}
