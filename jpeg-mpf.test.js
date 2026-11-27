import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanMPF, detectMPF, scanFileForMpf } from './jpeg-mpf.js';

const encoder = new TextEncoder();

function concatBytes(...parts) {
    const normalized = parts.map(p => (p instanceof Uint8Array ? p : new Uint8Array(p)));
    const total = normalized.reduce((sum, arr) => sum + arr.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const arr of normalized) {
        out.set(arr, offset);
        offset += arr.length;
    }
    return out;
}

function segment(markerByte, payload = new Uint8Array(0)) {
    const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    const len = body.length + 2;
    if (len > 0xffff) {
        throw new RangeError(`JPEG segment length ${len} exceeds 65535`);
    }
    const out = new Uint8Array(4 + body.length);
    out[0] = 0xff;
    out[1] = markerByte;
    out[2] = (len >> 8) & 0xff;
    out[3] = len & 0xff;
    out.set(body, 4);
    return out;
}

function makeMpfSegment(extra = [0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]) {
    return segment(0xe2, concatBytes(encoder.encode('MPF\0'), extra));
}

function makeIccSegment(size = 32) {
    const padding = new Uint8Array(size).fill(0x41);
    return segment(0xe2, concatBytes(encoder.encode('ICC_PROFILE\0'), padding));
}

function makeXmpSegment(xml) {
    return segment(0xe1, encoder.encode(`http://ns.adobe.com/xap/1.0/\0${xml}`));
}

function makeBaselineParts({ extraHeaders = [], entropy = [0x11, 0x22, 0x33, 0x44] } = {}) {
    const soi = new Uint8Array([0xff, 0xd8]);
    const app0 = segment(0xe0, encoder.encode('JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00'));
    const dqt = segment(0xdb, new Uint8Array(65).fill(0x10));
    const sof0 = segment(0xc0, [0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00]);
    const dht = segment(0xc4, [0x00, 0x01, 0x02, 0x03]);
    const sos = segment(0xda, [0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
    const eoi = new Uint8Array([0xff, 0xd9]);

    const cleanBytes = concatBytes(soi, app0, ...extraHeaders, dqt, sof0, dht, sos, entropy, eoi);
    return { soi, app0, dqt, sof0, dht, sos, entropy: new Uint8Array(entropy), eoi, cleanBytes };
}

test('clean baseline JPEG is left untouched', () => {
    const { cleanBytes } = makeBaselineParts();
    const res = cleanMPF(cleanBytes.buffer);
    assert.equal(res.hasMpf, false);
    assert.equal(res.error, null);
    assert.equal(res.data, null);
    assert.equal(res.mpfSegmentsRemoved, 0);
    assert.equal(res.trailingBytes, 0);
});

test('strips APP2 MPF and trailing secondary JPEG while preserving primary image byte-for-byte', () => {
    const { soi, app0, dqt, sof0, dht, sos, entropy, eoi, cleanBytes } = makeBaselineParts();
    const mpf = makeMpfSegment();
    const secondaryJpeg = makeBaselineParts({ entropy: [0xaa, 0xbb] }).cleanBytes;
    const withMpf = concatBytes(soi, app0, mpf, dqt, sof0, dht, sos, entropy, eoi, secondaryJpeg);

    const detectOnly = detectMPF(withMpf.buffer, false);
    assert.equal(detectOnly.hasMpf, true);
    assert.equal(detectOnly.data, null);
    assert.equal(detectOnly.mpfSegmentsRemoved, 1);
    assert.equal(detectOnly.trailerBytesRemoved, secondaryJpeg.length);

    const cleaned = cleanMPF(withMpf.buffer);
    assert.equal(cleaned.hasMpf, true);
    assert.equal(cleaned.error, null);
    assert.equal(cleaned.mpfSegmentsRemoved, 1);
    assert.equal(cleaned.trailerBytesRemoved, secondaryJpeg.length);
    assert.deepEqual(new Uint8Array(cleaned.data), cleanBytes);
});

test('strips APP2 MPF when there is no trailing image', () => {
    const { soi, app0, dqt, sof0, dht, sos, entropy, eoi, cleanBytes } = makeBaselineParts();
    const mpf = makeMpfSegment();
    const input = concatBytes(soi, app0, mpf, dqt, sof0, dht, sos, entropy, eoi);

    const res = cleanMPF(input);
    assert.equal(res.hasMpf, true);
    assert.equal(res.error, null);
    assert.equal(res.trailerBytesRemoved, 0);
    assert.deepEqual(new Uint8Array(res.data), cleanBytes);
});

test('preserves APP2 ICC_PROFILE while stripping APP2 MPF', () => {
    const icc = makeIccSegment(64);
    const { soi, app0, dqt, sof0, dht, sos, entropy, eoi, cleanBytes } = makeBaselineParts({
        extraHeaders: [icc],
    });
    const mpf = makeMpfSegment();
    const input = concatBytes(soi, app0, icc, mpf, dqt, sof0, dht, sos, entropy, eoi);

    const res = cleanMPF(input);
    assert.equal(res.hasMpf, true);
    assert.equal(res.error, null);
    assert.deepEqual(new Uint8Array(res.data), cleanBytes);
});

test('does not truncate at embedded thumbnail EOI inside APP1 EXIF', () => {
    const embeddedThumb = concatBytes([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
    const exifWithThumb = segment(0xe1, concatBytes(encoder.encode('Exif\0\0'), embeddedThumb));
    const { soi, app0, dqt, sof0, dht, sos, entropy, eoi, cleanBytes } = makeBaselineParts({
        extraHeaders: [exifWithThumb],
    });
    const mpf = makeMpfSegment();
    const trailer = makeBaselineParts().cleanBytes;
    const input = concatBytes(soi, app0, exifWithThumb, mpf, dqt, sof0, dht, sos, entropy, eoi, trailer);

    const res = cleanMPF(input);
    assert.equal(res.hasMpf, true);
    assert.equal(res.error, null);
    assert.deepEqual(new Uint8Array(res.data), cleanBytes);
});

test('progressive/multi-scan JPEG preserves all scans past inter-scan markers containing 0xFF 0xD9', () => {
    const soi = new Uint8Array([0xff, 0xd8]);
    const app0 = segment(0xe0, encoder.encode('JFIF\0\x01\x01'));
    const mpf = makeMpfSegment();
    const sof2 = segment(0xc2, [0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00]);
    const sos1 = segment(0xda, [0x01, 0x01, 0x00, 0x00, 0x00, 0x00]);
    const scan1Data = new Uint8Array([0x12, 0xff, 0x00, 0x34]);

    // Inter-scan segments containing literal 0xFF 0xD9 bytes inside payloads
    const interDht = segment(0xc4, [0x00, 0xff, 0xd9, 0x55]);
    const interDqt = segment(0xdb, [0x01, 0xff, 0xd9, 0x66]);
    const interDri = segment(0xdd, [0xff, 0xd9]);
    const interCom = segment(0xfe, [0x41, 0xff, 0xd9, 0x42]);

    const sos2 = segment(0xda, [0x01, 0x01, 0x00, 0x01, 0x3f, 0x00]);
    const scan2Data = new Uint8Array([0x77, 0x88, 0x99]);
    const eoi = new Uint8Array([0xff, 0xd9]);
    const trailer = makeBaselineParts().cleanBytes;

    const expected = concatBytes(
        soi,
        app0,
        sof2,
        sos1,
        scan1Data,
        interDht,
        interDqt,
        interDri,
        interCom,
        sos2,
        scan2Data,
        eoi
    );
    const input = concatBytes(
        soi,
        app0,
        mpf,
        sof2,
        sos1,
        scan1Data,
        interDht,
        interDqt,
        interDri,
        interCom,
        sos2,
        scan2Data,
        eoi,
        trailer
    );

    const res = cleanMPF(input);
    assert.equal(res.hasMpf, true);
    assert.equal(res.error, null);
    assert.deepEqual(new Uint8Array(res.data), expected);
});

test('handles byte-stuffed 0xFF 0x00, RST0..RST7 markers, and 0xFF fill bytes before MPF and EOI', () => {
    const entropy = new Uint8Array([
        0x10, 0xff, 0x00, 0xd9, // escaped FF followed by D9 data byte (not EOI!)
        0xff, 0xd0, 0x20,       // RST0
        0xff, 0xd7, 0x30,       // RST7
        0xff, 0x01, 0x40,       // TEM
    ]);
    const { soi, app0, dqt, sof0, dht, sos, eoi } = makeBaselineParts({ entropy });
    const mpfWithFill = concatBytes([0xff, 0xff], makeMpfSegment());
    const eoiWithFill = concatBytes([0xff, 0xff], eoi);
    const trailer = makeBaselineParts().cleanBytes;

    const expected = concatBytes(soi, app0, dqt, sof0, dht, sos, entropy, eoiWithFill);
    const input = concatBytes(soi, app0, mpfWithFill, dqt, sof0, dht, sos, entropy, eoiWithFill, trailer);

    const res = cleanMPF(input);
    assert.equal(res.hasMpf, true);
    assert.equal(res.error, null);
    assert.deepEqual(new Uint8Array(res.data), expected);
});

test('handles rare length-bearing markers (DNL 0xFFDC, DHP 0xFFDE, EXP 0xFFDF) after APP2 MPF', () => {
    const dnl = segment(0xdc, [0x00, 0x10]);
    const dhp = segment(0xde, [0x08, 0x00, 0x10, 0x00, 0x10, 0x01]);
    const exp = segment(0xdf, [0x11]);
    const { soi, app0, dqt, sof0, dht, sos, entropy, eoi, cleanBytes } = makeBaselineParts({
        extraHeaders: [dnl, dhp, exp],
    });
    const mpf = makeMpfSegment();
    const input = concatBytes(soi, app0, mpf, dnl, dhp, exp, dqt, sof0, dht, sos, entropy, eoi);

    const res = cleanMPF(input);
    assert.equal(res.hasMpf, true);
    assert.equal(res.error, null);
    assert.deepEqual(new Uint8Array(res.data), cleanBytes);
});

test('preserves non-MPF Motion Photos and trailing null padding untouched', () => {
    const motionXmp = makeXmpSegment('<x:xmpmeta GCamera:MotionPhoto="1"/>');
    const { cleanBytes } = makeBaselineParts({ extraHeaders: [motionXmp] });
    const mp4Trailer = concatBytes([0x00, 0x00, 0x00, 0x18], encoder.encode('ftypmp42\0\0\0\0'));
    const motionPhoto = concatBytes(cleanBytes, mp4Trailer);

    const res1 = cleanMPF(motionPhoto);
    assert.equal(res1.hasMpf, false);
    assert.equal(res1.hasMotionPhoto, true);
    assert.equal(res1.data, null);
    assert.equal(res1.trailingBytes, mp4Trailer.length);
    assert.equal(res1.error, null);

    const withPadding = concatBytes(cleanBytes, new Uint8Array(16));
    const res2 = cleanMPF(withPadding);
    assert.equal(res2.hasMpf, false);
    assert.equal(res2.data, null);
    assert.equal(res2.trailingBytes, 16);
});

test('flags Ultra HDR gain map and MotionPhoto XMP when APP2 MPF is present', () => {
    const hdrXmp = makeXmpSegment('<rdf:Description hdrgm:Version="1.0" Item:Semantic="GainMap"/>');
    const { soi, app0, dqt, sof0, dht, sos, entropy, eoi } = makeBaselineParts({
        extraHeaders: [hdrXmp],
    });
    const hdrMpf = concatBytes(soi, app0, hdrXmp, makeMpfSegment(), dqt, sof0, dht, sos, entropy, eoi);

    const resHdr = cleanMPF(hdrMpf);
    assert.equal(resHdr.hasMpf, true);
    assert.equal(resHdr.hasGainMap, true);
    assert.equal(resHdr.hasMotionPhoto, false);
    assert.ok(resHdr.data instanceof ArrayBuffer);

    const motionXmp = makeXmpSegment('<rdf:Description Item:Semantic="MotionPhoto"/>');
    const motionMpf = concatBytes(soi, app0, motionXmp, makeMpfSegment(), dqt, sof0, dht, sos, entropy, eoi);
    const resMotion = cleanMPF(motionMpf);
    assert.equal(resMotion.hasMpf, true);
    assert.equal(resMotion.hasMotionPhoto, true);
    assert.equal(resMotion.hasGainMap, false);
});

test('refuses to corrupt truncated or malformed JPEGs even after seeing APP2 MPF', () => {
    const { soi, app0, dqt, sof0, dht, sos, entropy } = makeBaselineParts();
    const mpf = makeMpfSegment();

    // 1. Missing EOI (truncated entropy)
    const missingEoi = concatBytes(soi, app0, mpf, dqt, sof0, dht, sos, entropy);
    assert.equal(cleanMPF(missingEoi).hasMpf, false);
    assert.equal(cleanMPF(missingEoi).data, null);
    assert.ok(cleanMPF(missingEoi).error);

    // 2. APP2 MPF followed by lost sync before SOS
    const lostSync = concatBytes(soi, app0, mpf, [0x01, 0x02, 0x03, 0x04]);
    assert.equal(cleanMPF(lostSync).hasMpf, false);
    assert.equal(cleanMPF(lostSync).data, null);
    assert.equal(cleanMPF(lostSync).error, 'lost_sync');

    // 3. APP2 MPF followed by truncated segment length
    const truncSeg = concatBytes(soi, app0, mpf, [0xff, 0xe0, 0x00, 0x20, 0x01, 0x02]);
    assert.equal(cleanMPF(truncSeg).hasMpf, false);
    assert.equal(cleanMPF(truncSeg).data, null);
    assert.equal(cleanMPF(truncSeg).error, 'truncated_segment');

    // 4. Invalid segment length (< 2)
    const badLen = concatBytes(soi, app0, mpf, [0xff, 0xfe, 0x00, 0x01, 0xff, 0xd9]);
    assert.equal(cleanMPF(badLen).hasMpf, false);
    assert.equal(cleanMPF(badLen).data, null);
    assert.equal(cleanMPF(badLen).error, 'truncated_segment');

    // 5. EOI before SOS
    const eoiEarly = concatBytes(soi, app0, mpf, [0xff, 0xd9]);
    assert.equal(cleanMPF(eoiEarly).hasMpf, false);
    assert.equal(cleanMPF(eoiEarly).data, null);
    assert.equal(cleanMPF(eoiEarly).error, 'eoi_before_sos');

    // 6. Unexpected SOI before EOI
    const nestedSoi = concatBytes(soi, app0, mpf, [0xff, 0xd8], dqt, sof0, dht, sos, entropy, [0xff, 0xd9]);
    assert.equal(cleanMPF(nestedSoi).hasMpf, false);
    assert.equal(cleanMPF(nestedSoi).data, null);
    assert.equal(cleanMPF(nestedSoi).error, 'unexpected_soi');

    // 7. Non-JPEG / empty / invalid inputs
    assert.equal(cleanMPF(encoder.encode('PNG\r\n')).error, 'not_jpeg');
    assert.equal(cleanMPF(new Uint8Array(0)).error, 'not_jpeg');
    assert.equal(cleanMPF(null).error, 'invalid_input');
});

test('accepts Uint8Array views with non-zero byteOffset', () => {
    const { soi, app0, dqt, sof0, dht, sos, entropy, eoi, cleanBytes } = makeBaselineParts();
    const mpf = makeMpfSegment();
    const jpegWithMpf = concatBytes(soi, app0, mpf, dqt, sof0, dht, sos, entropy, eoi);

    const backing = new Uint8Array(jpegWithMpf.length + 30).fill(0x7f);
    backing.set(jpegWithMpf, 17);
    const view = backing.subarray(17, 17 + jpegWithMpf.length);

    const res = cleanMPF(view);
    assert.equal(res.hasMpf, true);
    assert.equal(res.error, null);
    assert.deepEqual(new Uint8Array(res.data), cleanBytes);
});

test('scanFileForMpf scans File/Blob headers across chunk boundaries and large skipped segments', async () => {
    const { soi, app0, dqt, sof0, dht, sos, entropy, eoi, cleanBytes } = makeBaselineParts();

    // Clean JPEG Blob
    assert.deepEqual(await scanFileForMpf(new Blob([cleanBytes])), {
        hasMpf: false,
        hasGainMap: false,
        hasMotionPhoto: false,
    });

    // Large >200 KB header forcing multiple 64 KB seeks/windows + APP1 XMP after skipped segments
    const bigExif1 = segment(0xe1, concatBytes(encoder.encode('Exif\0\0'), new Uint8Array(55_000).fill(0x22)));
    const bigExif2 = segment(0xe1, concatBytes(encoder.encode('Exif\0\0'), new Uint8Array(55_000).fill(0x33)));
    const bigIcc1 = makeIccSegment(55_000);
    const bigIcc2 = makeIccSegment(55_000);
    const hdrXmp = makeXmpSegment('<rdf:Description hdrgm:Version="1.0"/>');
    const bigScan = new Uint8Array(100_000).fill(0x11);
    const largeHdrJpeg = concatBytes(
        soi,
        app0,
        bigExif1,
        bigExif2,
        bigIcc1,
        bigIcc2,
        makeMpfSegment(),
        hdrXmp,
        dqt,
        sof0,
        dht,
        sos,
        bigScan,
        eoi
    );

    assert.deepEqual(await scanFileForMpf(new Blob([largeHdrJpeg])), {
        hasMpf: true,
        hasGainMap: true,
        hasMotionPhoto: false,
    });

    // Large header where MotionPhoto XMP appears after APP2 MPF
    const motionXmp = makeXmpSegment('<rdf:Description GCamera:MotionPhoto="1"/>');
    const motionAfterMpf = concatBytes(soi, app0, makeMpfSegment(), bigIcc1, bigIcc2, motionXmp, dqt, sof0, dht, sos, entropy, eoi);
    assert.deepEqual(await scanFileForMpf(new Blob([motionAfterMpf])), {
        hasMpf: true,
        hasGainMap: false,
        hasMotionPhoto: true,
    });

    // Motion photo without APP2 MPF
    const nonMpfMotion = concatBytes(cleanBytes, encoder.encode('ftypmp42'));
    assert.deepEqual(await scanFileForMpf(new Blob([nonMpfMotion])), {
        hasMpf: false,
        hasGainMap: false,
        hasMotionPhoto: false,
    });

    // Corrupt / truncated blobs
    const truncatedHeader = concatBytes(soi, app0, makeMpfSegment());
    assert.deepEqual(await scanFileForMpf(new Blob([truncatedHeader])), {
        hasMpf: false,
        hasGainMap: false,
        hasMotionPhoto: false,
    });
    assert.deepEqual(await scanFileForMpf(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])])), {
        hasMpf: false,
        hasGainMap: false,
        hasMotionPhoto: false,
    });
    assert.deepEqual(await scanFileForMpf(new Blob([new Uint8Array([0x01, 0x02])])), {
        hasMpf: false,
        hasGainMap: false,
        hasMotionPhoto: false,
    });
});
