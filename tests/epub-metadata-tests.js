import { parseEpubMetadataFromXML } from '../epub.js'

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
    console.assert(metadata.identifier === 'urn:uuid:1', 'identifier inside dc-metadata',
        metadata.identifier)
    console.assert(metadata.belongsTo?.series?.name === 'Series', 'meta inside x-metadata',
        metadata.belongsTo)
}
