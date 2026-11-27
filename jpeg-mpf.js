const XMP_PREFIX = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0');
const textDecoder = new TextDecoder('utf-8', { fatal: false });
const GAIN_MAP_RE = /hdrgm:Version|Item:Semantic=["']GainMap["']|HDRGainMap/i;
const MOTION_PHOTO_RE = /GCamera:MotionPhoto|GCamera:MicroVideo|Item:Semantic=["']MotionPhoto["']/i;
const SCAN_READ_WINDOW = 65536;
const MAX_XMP_SCAN_BYTES = 65536;

function makeResult(overrides = {}) {
    return {
        hasMpf: false,
        hasGainMap: false,
        hasMotionPhoto: false,
        mpfSegmentsRemoved: 0,
        trailerBytesRemoved: 0,
        trailingBytes: 0,
        data: null,
        error: null,
        ...overrides,
    };
}

function toBytesAndView(input) {
    if (input instanceof ArrayBuffer) {
        const bytes = new Uint8Array(input);
        return { bytes, view: new DataView(input) };
    }
    if (ArrayBuffer.isView(input)) {
        const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
        return { bytes, view };
    }
    return null;
}

function matchesAt(bytes, offset, pattern) {
    if (offset + pattern.length > bytes.length) {
        return false;
    }
    for (let i = 0; i < pattern.length; i++) {
        if (bytes[offset + i] !== pattern[i]) {
            return false;
        }
    }
    return true;
}

function inspectXmpFlags(bytes, start, length, state) {
    if (state.hasGainMap && state.hasMotionPhoto) {
        return;
    }
    const sliceLen = Math.min(length, MAX_XMP_SCAN_BYTES);
    if (sliceLen <= 0) {
        return;
    }
    const text = textDecoder.decode(bytes.subarray(start, start + sliceLen));
    if (!state.hasGainMap && GAIN_MAP_RE.test(text)) {
        state.hasGainMap = true;
    }
    if (!state.hasMotionPhoto && MOTION_PHOTO_RE.test(text)) {
        state.hasMotionPhoto = true;
    }
}

function isMpfSignatureAt(bytes, offset) {
    return (
        offset + 4 <= bytes.length &&
        bytes[offset] === 0x4d &&
        bytes[offset + 1] === 0x50 &&
        bytes[offset + 2] === 0x46 &&
        bytes[offset + 3] === 0x00
    );
}

/**
 * Parses a JPEG buffer, detects APP2 MPF metadata, and optionally builds a
 * cleaned JPEG buffer containing the complete primary image without APP2 MPF
 * segments or trailing secondary images.
 *
 * Refuses to modify or return cleaned bytes on truncated, malformed, or
 * non-MPF JPEGs (such as Motion Photos without APP2 MPF).
 */
export function cleanMPF(input, { returnCleaned = true } = {}) {
    const normalized = toBytesAndView(input);
    if (!normalized) {
        return makeResult({ error: 'invalid_input' });
    }

    const { bytes, view } = normalized;
    const len = bytes.byteLength;

    if (len < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
        return makeResult({ error: 'not_jpeg' });
    }

    let offset = 2;
    let currentChunkStart = 0;
    const chunks = [];
    let mpfSegmentsRemoved = 0;
    const flags = { hasGainMap: false, hasMotionPhoto: false };
    let hasSos = false;
    let foundEoi = false;
    let parseError = null;

    while (offset < len) {
        const markerStart = offset;
        if (bytes[offset] !== 0xff) {
            parseError = 'lost_sync';
            break;
        }

        // Skip any 0xFF fill bytes preceding the marker code.
        while (offset + 1 < len && bytes[offset + 1] === 0xff) {
            offset++;
        }

        if (offset + 1 >= len) {
            parseError = 'truncated_marker';
            break;
        }

        const code = bytes[offset + 1];
        if (code === 0x00) {
            parseError = 'invalid_marker';
            break;
        }

        if (code === 0xd8) {
            parseError = 'unexpected_soi';
            break;
        }

        if (code === 0xd9) {
            if (!hasSos) {
                parseError = 'eoi_before_sos';
                break;
            }
            offset += 2;
            foundEoi = true;
            if (returnCleaned && offset > currentChunkStart) {
                chunks.push(bytes.subarray(currentChunkStart, offset));
            }
            break;
        }

        // Standalone markers without length field: TEM (0x01) and RST0..RST7 (0xD0..0xD7).
        if (code === 0x01 || (code >= 0xd0 && code <= 0xd7)) {
            offset += 2;
            continue;
        }

        // All other ITU-T T.81 markers carry a 2-byte big-endian segment length.
        if (offset + 4 > len) {
            parseError = 'truncated_segment_header';
            break;
        }

        const segLen = view.getUint16(offset + 2);
        if (segLen < 2 || offset + 2 + segLen > len) {
            parseError = 'truncated_segment';
            break;
        }

        const payloadStart = offset + 4;
        const payloadLen = segLen - 2;

        if (code === 0xe1 && payloadLen > XMP_PREFIX.length && matchesAt(bytes, payloadStart, XMP_PREFIX)) {
            inspectXmpFlags(
                bytes,
                payloadStart + XMP_PREFIX.length,
                payloadLen - XMP_PREFIX.length,
                flags
            );
        } else if (code === 0xe2 && segLen >= 6 && isMpfSignatureAt(bytes, payloadStart)) {
            mpfSegmentsRemoved++;
            if (returnCleaned) {
                if (markerStart > currentChunkStart) {
                    chunks.push(bytes.subarray(currentChunkStart, markerStart));
                }
                currentChunkStart = offset + 2 + segLen;
            }
            offset += 2 + segLen;
            continue;
        }

        if (code === 0xda) {
            hasSos = true;
            offset += 2 + segLen;

            // Scan entropy-coded scan data until a non-stuffed, non-restart marker.
            let scanError = null;
            while (offset < len) {
                if (bytes[offset] !== 0xff) {
                    offset++;
                    continue;
                }

                let ffEnd = offset + 1;
                while (ffEnd < len && bytes[ffEnd] === 0xff) {
                    ffEnd++;
                }

                if (ffEnd >= len) {
                    scanError = 'truncated_entropy';
                    break;
                }

                const nextByte = bytes[ffEnd];
                // 0x00 is byte-stuffed literal 0xFF; RST0..RST7 and TEM remain within the scan.
                if (nextByte === 0x00 || nextByte === 0x01 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
                    offset = ffEnd + 1;
                    continue;
                }

                // Reached an inter-scan marker or EOI; return to outer marker loop at `offset`.
                break;
            }

            if (scanError || offset >= len) {
                parseError = scanError || 'truncated_entropy';
                break;
            }
            continue;
        }

        offset += 2 + segLen;
    }

    if (parseError) {
        return makeResult({
            hasGainMap: flags.hasGainMap,
            hasMotionPhoto: flags.hasMotionPhoto,
            error: parseError,
        });
    }

    if (!foundEoi || !hasSos) {
        return makeResult({
            hasGainMap: flags.hasGainMap,
            hasMotionPhoto: flags.hasMotionPhoto,
            error: 'incomplete_jpeg',
        });
    }

    const trailingBytes = len - offset;

    // Require at least one APP2 MPF header so non-MPF trailers (e.g. Motion Photos) stay intact.
    if (mpfSegmentsRemoved === 0) {
        return makeResult({
            hasGainMap: flags.hasGainMap,
            hasMotionPhoto: flags.hasMotionPhoto,
            trailingBytes,
        });
    }

    if (!returnCleaned) {
        return makeResult({
            hasMpf: true,
            hasGainMap: flags.hasGainMap,
            hasMotionPhoto: flags.hasMotionPhoto,
            mpfSegmentsRemoved,
            trailerBytesRemoved: trailingBytes,
        });
    }

    let totalLength = 0;
    for (const chunk of chunks) {
        totalLength += chunk.byteLength;
    }

    if (totalLength < 4) {
        return makeResult({ error: 'invalid_output' });
    }

    const output = new Uint8Array(totalLength);
    let writePos = 0;
    for (const chunk of chunks) {
        output.set(chunk, writePos);
        writePos += chunk.byteLength;
    }

    if (
        output[0] !== 0xff ||
        output[1] !== 0xd8 ||
        output[totalLength - 2] !== 0xff ||
        output[totalLength - 1] !== 0xd9
    ) {
        return makeResult({ error: 'invalid_output' });
    }

    return makeResult({
        hasMpf: true,
        hasGainMap: flags.hasGainMap,
        hasMotionPhoto: flags.hasMotionPhoto,
        mpfSegmentsRemoved,
        trailerBytesRemoved: trailingBytes,
        data: output.buffer,
    });
}

export function detectMPF(input, returnCleaned = false) {
    return cleanMPF(input, { returnCleaned });
}

/**
 * Fast header-only scanner for File/Blob objects.
 * Reads small slices across JPEG marker headers and seeks past large non-MPF
 * segments (EXIF, ICC, etc.), stopping as soon as SOS is reached.
 */
export async function scanFileForMpf(file) {
    const empty = { hasMpf: false, hasGainMap: false, hasMotionPhoto: false };
    if (!file || typeof file.slice !== 'function' || file.size < 4) {
        return empty;
    }

    const fileSize = file.size;
    let winStart = 0;
    let winBytes = new Uint8Array(0);

    async function ensureBytes(pos, minLen) {
        if (pos < 0 || pos + minLen > fileSize) {
            return false;
        }
        if (pos >= winStart && pos + minLen <= winStart + winBytes.length) {
            return true;
        }
        const readEnd = Math.min(fileSize, Math.max(pos + SCAN_READ_WINDOW, pos + minLen));
        const sliceBuffer = await file.slice(pos, readEnd).arrayBuffer();
        winStart = pos;
        winBytes = new Uint8Array(sliceBuffer);
        return winBytes.length >= minLen;
    }

    if (!(await ensureBytes(0, 4))) {
        return empty;
    }
    if (winBytes[0] !== 0xff || winBytes[1] !== 0xd8) {
        return empty;
    }

    let pos = 2;
    let hasMpf = false;
    const flags = { hasGainMap: false, hasMotionPhoto: false };

    while (pos < fileSize - 1) {
        if (!(await ensureBytes(pos, 2))) {
            return empty;
        }

        if (winBytes[pos - winStart] !== 0xff) {
            return empty;
        }

        while (winBytes[pos - winStart + 1] === 0xff) {
            pos++;
            if (!(await ensureBytes(pos, 2))) {
                return empty;
            }
        }

        const code = winBytes[pos - winStart + 1];
        if (code === 0x00 || code === 0xd8 || code === 0xd9) {
            return empty;
        }

        if (code === 0x01 || (code >= 0xd0 && code <= 0xd7)) {
            pos += 2;
            continue;
        }

        if (!(await ensureBytes(pos, 4))) {
            return empty;
        }

        const idx = pos - winStart;
        const segLen = (winBytes[idx + 2] << 8) | winBytes[idx + 3];
        if (segLen < 2 || pos + 2 + segLen > fileSize) {
            return empty;
        }

        if (code === 0xda) {
            return {
                hasMpf,
                hasGainMap: flags.hasGainMap,
                hasMotionPhoto: flags.hasMotionPhoto,
            };
        }

        const payloadStart = pos + 4;
        const payloadLen = segLen - 2;

        if (code === 0xe2 && segLen >= 6) {
            if (!(await ensureBytes(payloadStart, 4))) {
                return empty;
            }
            if (isMpfSignatureAt(winBytes, payloadStart - winStart)) {
                hasMpf = true;
            }
        } else if (code === 0xe1 && payloadLen > XMP_PREFIX.length) {
            if (!(await ensureBytes(payloadStart, XMP_PREFIX.length))) {
                return empty;
            }
            if (matchesAt(winBytes, payloadStart - winStart, XMP_PREFIX)) {
                const xmpStart = payloadStart + XMP_PREFIX.length;
                const xmpLen = Math.min(payloadLen - XMP_PREFIX.length, MAX_XMP_SCAN_BYTES);
                if (await ensureBytes(xmpStart, xmpLen)) {
                    inspectXmpFlags(winBytes, xmpStart - winStart, xmpLen, flags);
                }
            }
        }

        pos += 2 + segLen;
    }

    return empty;
}
