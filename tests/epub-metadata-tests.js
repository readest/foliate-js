import { EPUB, parseEpubMetadataFromXML } from '../epub.js'

// EPUB 2 allows the deprecated `dc-metadata` and `x-metadata` wrappers
// (OPF 2.0.1, section 2.2)
{
    const { metadata } = parseEpubMetadataFromXML(`<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">
  <metadata>
    <dc-metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:title>Wrapped</dc:title>
      <dc:creator>夏目漱石</dc:creator>
      <dc:language>ja</dc:language>
      <dc:identifier id="uid">urn:uuid:1</dc:identifier>
    </dc-metadata>
    <x-metadata>
      <meta name="calibre:series" content="Series"/>
    </x-metadata>
  </metadata>
  <manifest/>
  <spine/>
</package>`)
    console.assert(metadata.title === 'Wrapped', 'title inside dc-metadata', metadata.title)
    console.assert(metadata.language === 'ja', 'language inside dc-metadata', metadata.language)
    console.assert(metadata.author === '夏目漱石', 'creator inside dc-metadata', metadata.author)
    console.assert(metadata.belongsTo?.series?.name === 'Series', 'meta inside x-metadata',
        metadata.belongsTo)
}

// EPUB 2 allows the deprecated OEB 1 media types for XHTML and CSS
// (OPS 2.0.1, section 1.4.1.2)
{
    const files = {
        'META-INF/container.xml': '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        'content.opf': '<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>OEB</dc:title><dc:language>en</dc:language><dc:identifier id="uid">urn:uuid:1</dc:identifier></metadata><manifest><item id="c1" href="c1.xhtml" media-type="text/x-oeb1-document"/><item id="css" href="style.css" media-type="text/x-oeb1-css"/></manifest><spine><itemref idref="c1"/></spine></package>',
        'c1.xhtml': '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>One</title></head><body><p>One</p></body></html>',
        'style.css': 'p { margin: 0 }',
    }
    const book = await new EPUB({
        entries: Object.keys(files).map(filename => ({ filename })),
        loadText: name => files[name] ?? null,
        loadBlob: name => files[name] == null ? null : new Blob([files[name]]),
        getSize: name => files[name]?.length ?? 0,
    }).init()
    const doc = await book.sections[0].createDocument()
    console.assert(doc.querySelector('p')?.textContent === 'One',
        'OEB 1 document parsed as XHTML')
    console.assert(book.resources.getItemByHref('style.css')?.mediaType === 'text/css',
        'OEB 1 CSS read as CSS')
}
