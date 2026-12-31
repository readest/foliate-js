export const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303F\\uFF00-\\uFFEF'
const cjkAtEnd = new RegExp(`[${CJK}]$`, 'u')
const cjkAtStart = new RegExp(`^[${CJK}]`, 'u')

// Whether a <br> between these two texts is read as a space. A book needs none
// beside it: the last word of a line ran into the first of the next (Chapter
// One<br>The Storm). Not after a hyphen, nor in Chinese and Japanese, which
// books also break within words.
export const isSpaceAtBreak = (before, after) =>
    !!before && !!after && !/[\s\-‐\u00AD]$/.test(before) && !/^\s/.test(after)
        && !cjkAtEnd.test(before) && !cjkAtStart.test(after)

// The <br>s that count. The lines of a PDF (pdf.js marks each <br> as
// presentational) are joined in joinPDFLines().
export const BREAK = 'br:not([role="presentation"])'
