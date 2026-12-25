"""Verify the actual reader download with Python's independent ZIP and XML readers."""

import datetime
import json
import struct
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path


def verify(path, expected):
    raw = Path(path).read_bytes()
    names = [
        'mimetype', 'META-INF/container.xml', 'EPUB/package.opf',
        'EPUB/nav.xhtml', 'EPUB/article.xhtml',
    ]
    with zipfile.ZipFile(path) as archive:
        assert archive.namelist() == names
        assert archive.testzip() is None
        offset = 0
        for entry in archive.infolist():
            assert entry.header_offset == offset and not entry.extra
            header = struct.unpack_from('<IHHHHHIIIHH', raw, offset)
            assert header[0] == 0x04034B50 and header[2:4] == (0, 0)
            assert header[6:9] == (entry.CRC, entry.file_size, entry.file_size)
            assert header[10] == 0
            end = offset + 30 + header[9]
            assert raw[offset + 30:end] == entry.filename.encode('ascii')
            assert raw[end:end + entry.file_size] == archive.read(entry)
            offset = end + entry.file_size
        assert archive.read('mimetype') == b'application/epub+zip'
        assert offset == archive.start_dir
        end = struct.unpack_from('<IHHHHIIH', raw, len(raw) - 22)
        assert end[:5] == (0x06054B50, 0, 0, 5, 5)
        assert end[6] == offset and offset + end[5] == len(raw) - 22 and end[7] == 0
        container, package, nav, article = [ET.fromstring(archive.read(name)) for name in names[1:]]
    ns = {
        'c': 'urn:oasis:names:tc:opendocument:xmlns:container',
        'package': 'http://www.idpf.org/2007/opf',
        'dc': 'http://purl.org/dc/elements/1.1/',
        'h': 'http://www.w3.org/1999/xhtml',
    }
    assert container.find('c:rootfiles/c:rootfile', ns).attrib == {
        'full-path': 'EPUB/package.opf', 'media-type': 'application/oebps-package+xml',
    }
    assert package.attrib == {'version': '3.0', 'unique-identifier': 'publication'}
    metadata = package.find('package:metadata', ns)
    identifier = metadata.find('dc:identifier', ns)
    assert identifier.attrib == {'id': 'publication'}
    assert identifier.text == 'urn:uuid:' + expected['id'].removeprefix('item:')
    assert metadata.findtext('dc:title', namespaces=ns) == expected['title']
    assert metadata.findtext('dc:language', namespaces=ns) == 'und'
    modified = metadata.find('package:meta', ns)
    assert modified.attrib == {'property': 'dcterms:modified'}
    stamp = datetime.datetime.strptime(modified.text, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=datetime.timezone.utc)
    assert abs((datetime.datetime.now(datetime.timezone.utc) - stamp).total_seconds()) < 120
    assert [item.attrib for item in package.findall('package:manifest/package:item', ns)] == [
        {'id': 'navigation', 'href': 'nav.xhtml', 'media-type': 'application/xhtml+xml', 'properties': 'nav'},
        {'id': 'article', 'href': 'article.xhtml', 'media-type': 'application/xhtml+xml'},
    ]
    assert [item.attrib for item in package.findall('package:spine/package:itemref', ns)] == [{'idref': 'article'}]
    contents = nav.find('h:body/h:nav', ns)
    assert contents.attrib == {'{http://www.idpf.org/2007/ops}type': 'toc'}
    link = contents.find('h:ol/h:li/h:a', ns)
    assert link.attrib == {'href': 'article.xhtml'} and link.text == expected['title']
    assert article.findtext('h:head/h:title', namespaces=ns) == expected['title']
    body = article.find('h:body', ns)
    assert body.findtext('h:h1', namespaces=ns) == expected['title']
    source = body.find('h:p', ns)
    if expected['url'] is None:
        assert source is None
    else:
        assert source is not None and (source.text or '') == expected['url']
    content = body.find('h:div', ns)
    assert (content.text or '') == expected['text'] and len(content) == 0
    assert all(not element.attrib.keys() & {'href', 'src', 'onclick'} for element in article.iter())
    body_tags = ('h1', 'div') if expected['url'] is None else ('h1', 'p', 'div')
    assert [element.tag for element in body] == ['{' + ns['h'] + '}' + tag for tag in body_tags]


if __name__ == '__main__':
    verify(sys.argv[1], json.load(sys.stdin))
