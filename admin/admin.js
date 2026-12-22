/*
 * FS-21/FS-28 synthetic staff-only admin console with production runtime
 * adapter support (fixture mode preserved as the default).
 *
 * WARNING: The production Supabase/Edge branch is implemented against the
 * reviewed synthetic admin API contract and has NOT been deployed or exercised
 * against a live Supabase project/Auth/Edge API or real credentials. Fixture
 * mode remains a fabricated local loopback console: the pasted synthetic admin
 * token stays only in this page's JavaScript memory (never browser storage,
 * cookies, URL or logs). Production session/auth handling lives in
 * admin-runtime.js under a single auth-only browser storage key (see README
 * for the XSS tradeoff). All rendered data is inserted with textContent/DOM APIs
 * (no HTML string injection); fixture requests are same-origin relative
 * /api/admin/* calls with credentials omitted, and production requests use the
 * runtime transport (Bearer + contract header, no cookies/fixture header).
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.FSAdmin = api;
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () {
        api._boot();
      });
    } else {
      api._boot();
    }
  }
})(
  typeof globalThis !== "undefined" ? globalThis : this,
  function () {
    "use strict";

    const CLIENT_CONTRACT = "fs15-api-v2";
    const MAX_PAIRS = 2000;
    const MAX_PROJECTION_BYTES = 15 * 1024 * 1024;
    const MAX_DECODED_TOTAL_BYTES = 32 * 1024 * 1024;
    const MAX_MANIFEST_BYTES = 48 * 1024 * 1024;
    const MAX_METADATA_BYTES = 65536;
    const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    const HEALING_WINDOWS = [
      "6_weeks",
      "3_months",
      "6_months",
      "12_months",
      "other",
      "unspecified",
    ];
    const STATUS_VALUES = ["available", "staged", "retired"];
    const ORIENTATION_OPTIONS = [
      { value: "", label: "unspecified (omit)" },
      { value: "standard", label: "standard" },
      { value: "rotated_90", label: "rotated_90" },
      { value: "rotated_180", label: "rotated_180" },
      { value: "rotated_270", label: "rotated_270" },
    ];
    const ORIENTATION_VALUES = ORIENTATION_OPTIONS.map(function (option) {
      return option.value;
    });
    const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"];
    const SAFE_INT_MAX_TEXT = "9007199254740991";

    // ------------------------------------------------------------------
    // Pure helpers (exported for Node unit tests; no DOM dependency)
    // ------------------------------------------------------------------

    function escapeHtml(value) {
      return String(value === null || value === undefined ? "" : value).replace(
        /[&<>"']/g,
        function (ch) {
          switch (ch) {
            case "&":
              return "&amp;";
            case "<":
              return "&lt;";
            case ">":
              return "&gt;";
            case '"':
              return "&quot;";
            case "'":
              return "&#39;";
            default:
              return ch;
          }
        }
      );
    }

    function isPlainObject(value) {
      return value !== null && typeof value === "object" && !Array.isArray(value);
    }

    function isValidCode(value) {
      return typeof value === "string" && ID_RE.test(value);
    }

    function hasControlChars(value) {
      return /[\x00-\x1f\x7f]/.test(value);
    }

    const PG_INT4_MAX = 2147483647;
    const MAX_COMMENTS_CHARS = 2000;

    function asUint8(value) {
      if (value instanceof Uint8Array) {
        return value;
      }
      if (typeof ArrayBuffer !== "undefined" && value instanceof ArrayBuffer) {
        return new Uint8Array(value);
      }
      if (Array.isArray(value)) {
        return Uint8Array.from(value);
      }
      return null;
    }

    function startsWithBytes(bytes, signature) {
      if (!bytes || bytes.length < signature.length) {
        return false;
      }
      for (let i = 0; i < signature.length; i += 1) {
        if (bytes[i] !== signature[i]) {
          return false;
        }
      }
      return true;
    }

    function readUint32BE(bytes, offset) {
      return (
        ((bytes[offset] << 24) |
          (bytes[offset + 1] << 16) |
          (bytes[offset + 2] << 8) |
          bytes[offset + 3]) >>>
        0
      );
    }

    function readUint16BE(bytes, offset) {
      return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
    }

    function readUint32LE(bytes, offset) {
      return (
        (bytes[offset] |
          (bytes[offset + 1] << 8) |
          (bytes[offset + 2] << 16) |
          (bytes[offset + 3] << 24)) >>>
        0
      );
    }

    function readUint16LE(bytes, offset) {
      return (bytes[offset] | (bytes[offset + 1] << 8)) >>> 0;
    }

    function fourCc(bytes, offset) {
      return String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3]
      );
    }

    const HEIF_BRANDS = [
      "heic",
      "heix",
      "hevc",
      "hevx",
      "heim",
      "heis",
      "hevm",
      "hevs",
      "mif1",
      "msf1",
      "heif",
    ];
    const AVIF_BRANDS = ["avif"];

    // ISO base media file format: size(4) + "ftyp" + major_brand(4) +
    // minor_version(4) + compatible_brands(4*n). Read both the major brand and
    // every compatible brand so HEIC/HEIF/AVIF content is named even when it is
    // declared only as a compatible brand.
    function readIsoBrands(bytes) {
      if (!bytes || bytes.length < 12) {
        return null;
      }
      if (fourCc(bytes, 4) !== "ftyp") {
        return null;
      }
      const major = fourCc(bytes, 8).toLowerCase();
      const brands = [major];
      const boxSize = readUint32BE(bytes, 0);
      const limit = Math.min(
        boxSize >= 16 ? boxSize : bytes.length,
        bytes.length
      );
      for (let offset = 16; offset + 4 <= limit; offset += 4) {
        brands.push(fourCc(bytes, offset).toLowerCase());
      }
      return { major: major, brands: brands };
    }

    function classifyIsoBrand(bytes) {
      const info = readIsoBrands(bytes);
      if (!info) {
        return null;
      }
      let isAvif = false;
      let isHeif = false;
      for (const brand of info.brands) {
        if (AVIF_BRANDS.indexOf(brand) !== -1) {
          isAvif = true;
        }
        if (HEIF_BRANDS.indexOf(brand) !== -1) {
          isHeif = true;
        }
      }
      if (isAvif) {
        return "avif";
      }
      if (isHeif) {
        return "heic";
      }
      return null;
    }

    // Content sniffing for the single-pair import. The server remains
    // authoritative; this preflight gives a specific reason before submitting
    // content the server would reject as invalid_library_import.
    function detectImageType(value) {
      const bytes = asUint8(value);
      if (!bytes || bytes.length === 0) {
        return {
          ok: false,
          kind: "empty",
          mime: null,
          error: "That file is empty. Choose a PNG, JPEG or WebP image.",
        };
      }
      if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
        return { ok: true, kind: "png", mime: "image/png", error: null };
      }
      if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
        return { ok: true, kind: "jpeg", mime: "image/jpeg", error: null };
      }
      if (
        bytes.length >= 12 &&
        startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
      ) {
        return { ok: true, kind: "webp", mime: "image/webp", error: null };
      }
      const isoKind = classifyIsoBrand(bytes);
      if (isoKind === "avif") {
        return {
          ok: false,
          kind: "avif",
          mime: null,
          error: "AVIF isn't supported; export the image as JPEG or PNG.",
        };
      }
      if (isoKind === "heic") {
        return {
          ok: false,
          kind: "heic",
          mime: null,
          error: "HEIC/HEIF isn't supported; export the image as JPEG or PNG.",
        };
      }
      return {
        ok: false,
        kind: "unknown",
        mime: null,
        error: "That file isn't a PNG, JPEG or WebP image.",
      };
    }

    // Structural preflight for the cached bytes. This is a low-risk client
    // sanity check (signature/IHDR/SOF/RIFF framing, dimensions, bounded
    // trailing bytes and a PNG decoded-size estimate); the server remains
    // authoritative for CRC, inflation and every bound. FS-39 mirrored limits:
    // 64 MiB estimated decoded PNG per image, 64 KiB benign trailing data after
    // PNG IEND / JPEG EOI. It makes no claim to replace server validation.
    const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
    const PNG_BIT_DEPTHS = {
      0: [1, 2, 4, 8, 16],
      2: [8, 16],
      3: [1, 2, 4, 8],
      4: [8, 16],
      6: [8, 16],
    };
    const MAX_IMAGE_DIMENSION = 16384;
    const MAX_PNG_DECODED_BYTES = 64 * 1024 * 1024;
    const MAX_TRAILING_BYTES = 64 * 1024;

    function pngExpectedScanlineBytes(width, height, bitDepth, colorType, interlace) {
      const channels = PNG_CHANNELS[colorType];
      if (!channels) {
        return null;
      }
      const bitsPerPixel = channels * bitDepth;
      const passes = [];
      if (interlace === 0) {
        passes.push([width, height]);
      } else if (interlace === 1) {
        const layout = [
          [0, 0, 8, 8],
          [4, 0, 8, 8],
          [0, 4, 4, 8],
          [2, 0, 4, 4],
          [0, 2, 2, 4],
          [1, 0, 2, 2],
          [0, 1, 1, 2],
        ];
        for (const pass of layout) {
          const pw =
            width > pass[0]
              ? Math.floor((width - pass[0] + pass[2] - 1) / pass[2])
              : 0;
          const ph =
            height > pass[1]
              ? Math.floor((height - pass[1] + pass[3] - 1) / pass[3])
              : 0;
          if (pw > 0 && ph > 0) {
            passes.push([pw, ph]);
          }
        }
      } else {
        return null;
      }
      let expected = 0;
      for (const pass of passes) {
        const rowBytes = Math.floor((pass[0] * bitsPerPixel + 7) / 8);
        expected += pass[1] * (1 + rowBytes);
      }
      return expected;
    }

    function structureResult(format) {
      return {
        ok: false,
        format: format,
        width: null,
        height: null,
        bitDepth: null,
        colorType: null,
        estimatedDecodedBytes: null,
        trailingBytes: 0,
        error: null,
      };
    }

    function preflightPng(bytes, result) {
      const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      if (!startsWithBytes(bytes, signature)) {
        result.error = "This file is not a valid PNG (bad signature); re-export the image.";
        return result;
      }
      let pos = 8;
      let seenIhdr = false;
      let seenIdat = false;
      let seenIend = false;
      let width = null;
      let height = null;
      let bitDepth = null;
      let colorType = null;
      let interlace = 0;
      let chunkIndex = 0;
      while (pos + 12 <= bytes.length) {
        const length = readUint32BE(bytes, pos);
        const type = fourCc(bytes, pos + 4);
        if (length > MAX_PROJECTION_BYTES || pos + 12 + length > bytes.length) {
          result.error = "This PNG has an invalid chunk length; re-export the image.";
          return result;
        }
        if (chunkIndex === 0 && type !== "IHDR") {
          result.error = "This PNG does not start with an IHDR chunk; re-export the image.";
          return result;
        }
        if (type === "IHDR") {
          if (seenIhdr || length !== 13) {
            result.error = "This PNG has an invalid IHDR chunk; re-export the image.";
            return result;
          }
          width = readUint32BE(bytes, pos + 8);
          height = readUint32BE(bytes, pos + 12);
          bitDepth = bytes[pos + 16];
          colorType = bytes[pos + 17];
          const compression = bytes[pos + 18];
          const filter = bytes[pos + 19];
          interlace = bytes[pos + 20];
          if (
            width < 1 ||
            height < 1 ||
            width > MAX_IMAGE_DIMENSION ||
            height > MAX_IMAGE_DIMENSION
          ) {
            result.error =
              "This PNG has unsupported image dimensions; re-export the image.";
            return result;
          }
          if (
            !PNG_BIT_DEPTHS[colorType] ||
            PNG_BIT_DEPTHS[colorType].indexOf(bitDepth) === -1 ||
            compression !== 0 ||
            filter !== 0 ||
            (interlace !== 0 && interlace !== 1)
          ) {
            result.error = "This PNG has unsupported IHDR fields; re-export the image.";
            return result;
          }
          seenIhdr = true;
        } else if (type === "IDAT") {
          if (!seenIhdr || length === 0) {
            result.error = "This PNG has an invalid IDAT chunk; re-export the image.";
            return result;
          }
          seenIdat = true;
        } else if (type === "IEND") {
          if (length !== 0 || !seenIhdr || !seenIdat) {
            result.error = "This PNG has an invalid IEND chunk; re-export the image.";
            return result;
          }
          seenIend = true;
          pos += 12 + length;
          if (bytes.length - pos > MAX_TRAILING_BYTES) {
            result.error =
              "This PNG has more than 64 KiB of data after IEND; re-export the " +
              "image so the file ends at the image data.";
            return result;
          }
          // Benign trailing data is ignored for structure; the uploaded bytes
          // (including this tail) are retained by the server.
          result.trailingBytes = bytes.length - pos;
          break;
        }
        pos += 12 + length;
        chunkIndex += 1;
      }
      if (!(seenIhdr && seenIdat && seenIend)) {
        result.error =
          "This PNG structure is incomplete (missing IHDR, IDAT or IEND); re-export the image.";
        return result;
      }
      result.width = width;
      result.height = height;
      result.bitDepth = bitDepth;
      result.colorType = colorType;
      const estimated = pngExpectedScanlineBytes(
        width,
        height,
        bitDepth,
        colorType,
        interlace
      );
      result.estimatedDecodedBytes = estimated;
      if (estimated !== null && estimated > MAX_PNG_DECODED_BYTES) {
        result.error =
          "This " +
          width +
          "×" +
          height +
          " PNG would decode to about " +
          formatBytes(estimated) +
          ", above the server's 64 MiB per-image decoded limit. " +
          "Re-export at a smaller resolution or bit depth.";
        return result;
      }
      result.ok = true;
      return result;
    }

    // Return the index just past the first true EOI in entropy data, or -1.
    // Mirrors the server scan: 0xFF00 stuffing, restart markers, fill 0xFF and
    // length-prefixed marker segments (progressive scans).
    function scanJpegEntropy(bytes, start) {
      let index = start;
      while (index < bytes.length) {
        if (bytes[index] !== 0xff) {
          index += 1;
          continue;
        }
        let markerIndex = index + 1;
        while (markerIndex < bytes.length && bytes[markerIndex] === 0xff) {
          markerIndex += 1;
        }
        if (markerIndex >= bytes.length) {
          return -1;
        }
        const code = bytes[markerIndex];
        if (code === 0x00) {
          index = markerIndex + 1;
          continue;
        }
        if (code === 0xd9) {
          return markerIndex + 1;
        }
        if (code === 0x01 || (code >= 0xd0 && code <= 0xd7)) {
          index = markerIndex + 1;
          continue;
        }
        if (code === 0xd8) {
          return -1;
        }
        if (markerIndex + 2 >= bytes.length) {
          return -1;
        }
        const seglen = readUint16BE(bytes, markerIndex + 1);
        if (seglen < 2 || markerIndex + 1 + seglen > bytes.length) {
          return -1;
        }
        index = markerIndex + 1 + seglen;
      }
      return -1;
    }

    function preflightJpeg(bytes, result) {
      if (!startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
        result.error = "This file is not a valid JPEG (bad signature); re-export the image.";
        return result;
      }
      const sofMarkers = {
        0xc0: true,
        0xc1: true,
        0xc2: true,
        0xc3: true,
        0xc5: true,
        0xc6: true,
        0xc7: true,
        0xc9: true,
        0xca: true,
        0xcb: true,
        0xcd: true,
        0xce: true,
        0xcf: true,
      };
      let pos = 2;
      let seenSof = false;
      let width = null;
      let height = null;
      while (pos < bytes.length) {
        if (bytes[pos] !== 0xff) {
          result.error = "This JPEG has an invalid marker; re-export the image.";
          return result;
        }
        let markerIndex = pos + 1;
        while (markerIndex < bytes.length && bytes[markerIndex] === 0xff) {
          markerIndex += 1;
        }
        if (markerIndex >= bytes.length) {
          break;
        }
        const marker = bytes[markerIndex];
        pos = markerIndex + 1;
        if (marker === 0xd9) {
          result.error =
            "This JPEG ends before any image scan data; re-export the image.";
          return result;
        }
        if (marker === 0xd8) {
          result.error = "This JPEG has a duplicate SOI marker; re-export the image.";
          return result;
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          continue;
        }
        if (pos + 2 > bytes.length) {
          result.error = "This JPEG is truncated; re-export the image.";
          return result;
        }
        const seglen = readUint16BE(bytes, pos);
        if (seglen < 2 || pos + seglen > bytes.length) {
          result.error = "This JPEG has an invalid segment length; re-export the image.";
          return result;
        }
        if (sofMarkers[marker]) {
          if (seenSof || seglen < 11) {
            result.error = "This JPEG has an invalid SOF segment; re-export the image.";
            return result;
          }
          const components = bytes[pos + 7];
          if (components < 1 || seglen !== 8 + 3 * components) {
            result.error =
              "This JPEG has an invalid SOF component count; re-export the image.";
            return result;
          }
          height = readUint16BE(bytes, pos + 3);
          width = readUint16BE(bytes, pos + 5);
          if (
            width < 1 ||
            height < 1 ||
            width > MAX_IMAGE_DIMENSION ||
            height > MAX_IMAGE_DIMENSION
          ) {
            result.error =
              "This JPEG has unsupported image dimensions; re-export the image.";
            return result;
          }
          seenSof = true;
        } else if (marker === 0xda) {
          if (!seenSof || seglen < 8) {
            result.error = "This JPEG has an invalid SOS segment; re-export the image.";
            return result;
          }
          const eoiEnd = scanJpegEntropy(bytes, pos + seglen);
          if (eoiEnd < 0) {
            result.error =
              "This JPEG is missing a readable final EOI marker; re-export the image.";
            return result;
          }
          if (bytes.length - eoiEnd > MAX_TRAILING_BYTES) {
            result.error =
              "This JPEG has more than 64 KiB of data after the EOI marker; " +
              "re-export the image so the file ends at the image data.";
            return result;
          }
          result.trailingBytes = bytes.length - eoiEnd;
          result.width = width;
          result.height = height;
          result.ok = true;
          return result;
        }
        pos += seglen;
      }
      result.error =
        "This JPEG structure is incomplete (missing SOF/SOS markers); re-export the image.";
      return result;
    }

    function preflightWebp(bytes, result) {
      if (
        bytes.length < 20 ||
        fourCc(bytes, 0) !== "RIFF" ||
        fourCc(bytes, 8) !== "WEBP"
      ) {
        result.error = "This file is not a valid WebP image; re-export the image.";
        return result;
      }
      const declaredSize = readUint32LE(bytes, 4);
      if (declaredSize !== bytes.length - 8) {
        result.error =
          "This WebP RIFF size does not match the file length; the file may be " +
          "truncated or corrupted. Re-export the image.";
        return result;
      }
      let pos = 12;
      let firstChunk = true;
      let chunkCount = 0;
      let width = null;
      let height = null;
      while (pos < bytes.length) {
        if (bytes.length - pos < 8) {
          result.error = "This WebP chunk is truncated; re-export the image.";
          return result;
        }
        const tag = fourCc(bytes, pos);
        const size = readUint32LE(bytes, pos + 4);
        if (size > MAX_PROJECTION_BYTES || pos + 8 + size > bytes.length) {
          result.error = "This WebP has an invalid chunk size; re-export the image.";
          return result;
        }
        const payload = pos + 8;
        if (firstChunk) {
          if (tag === "VP8X") {
            if (size !== 10) {
              result.error = "This WebP has an invalid VP8X chunk; re-export the image.";
              return result;
            }
            width =
              1 +
              (bytes[payload + 4] |
                (bytes[payload + 5] << 8) |
                (bytes[payload + 6] << 16));
            height =
              1 +
              (bytes[payload + 7] |
                (bytes[payload + 8] << 8) |
                (bytes[payload + 9] << 16));
          } else if (tag === "VP8 ") {
            if (
              size < 10 ||
              bytes[payload + 3] !== 0x9d ||
              bytes[payload + 4] !== 0x01 ||
              bytes[payload + 5] !== 0x2a
            ) {
              result.error = "This WebP has an invalid VP8 chunk; re-export the image.";
              return result;
            }
            width = readUint16LE(bytes, payload + 6) & 0x3fff;
            height = readUint16LE(bytes, payload + 8) & 0x3fff;
          } else if (tag === "VP8L") {
            if (size < 5 || bytes[payload] !== 0x2f) {
              result.error = "This WebP has an invalid VP8L chunk; re-export the image.";
              return result;
            }
            const bits = readUint32LE(bytes, payload + 1);
            width = (bits & 0x3fff) + 1;
            height = ((bits >>> 14) & 0x3fff) + 1;
          } else {
            result.error =
              "This WebP starts with an unsupported chunk (" +
              tag +
              "); re-export the image.";
            return result;
          }
          if (
            width < 1 ||
            height < 1 ||
            width > MAX_IMAGE_DIMENSION ||
            height > MAX_IMAGE_DIMENSION
          ) {
            result.error =
              "This WebP has unsupported image dimensions; re-export the image.";
            return result;
          }
          firstChunk = false;
        }
        const padded = size + (size & 1);
        pos += 8 + padded;
        chunkCount += 1;
      }
      if (pos !== bytes.length || firstChunk || chunkCount === 0) {
        result.error = "This WebP structure is incomplete; re-export the image.";
        return result;
      }
      result.width = width;
      result.height = height;
      result.ok = true;
      return result;
    }

    function preflightImageStructure(value, kind) {
      const bytes = asUint8(value);
      const format =
        kind === "png" ? "PNG" : kind === "jpeg" ? "JPEG" : kind === "webp" ? "WebP" : null;
      const result = structureResult(format);
      if (!bytes || bytes.length === 0) {
        result.error = "That file is empty. Choose a PNG, JPEG or WebP image.";
        return result;
      }
      if (kind === "png") {
        return preflightPng(bytes, result);
      }
      if (kind === "jpeg") {
        return preflightJpeg(bytes, result);
      }
      if (kind === "webp") {
        return preflightWebp(bytes, result);
      }
      result.error = "That file isn't a PNG, JPEG or WebP image.";
      return result;
    }

    function describeImageStructure(entry) {
      if (!entry) {
        return "";
      }
      const parts = [entry.kind ? String(entry.kind).toUpperCase() : "IMAGE"];
      const structure = entry.structure || {};
      if (structure.width && structure.height) {
        parts.push(structure.width + "×" + structure.height);
      }
      parts.push("file " + formatBytes(entry.bytes ? entry.bytes.length : 0));
      if (
        structure.estimatedDecodedBytes !== null &&
        structure.estimatedDecodedBytes !== undefined
      ) {
        parts.push("est. decoded " + formatBytes(structure.estimatedDecodedBytes));
      }
      if (structure.trailingBytes) {
        parts.push(
          "trailing " + formatBytes(structure.trailingBytes) + " ignored (≤64 KiB allowed)"
        );
      }
      return parts.join(" · ");
    }

    function projectionContentError(ap, lateral) {
      if (!ap || !lateral || !ap.base64 || !lateral.base64) {
        return "";
      }
      if (ap.base64 === lateral.base64) {
        return "AP and lateral images are identical; check the assignment";
      }
      return "";
    }

    // Deterministic encounter code suffix. Disallowed characters become "_",
    // leading non-alphanumerics and trailing separators are trimmed, and the
    // remaining text must start with a letter or digit.
    function slugTimepoint(value) {
      const text = String(value === null || value === undefined ? "" : value);
      let slug = text.replace(/[^A-Za-z0-9._:-]/g, "_");
      slug = slug.replace(/_+/g, "_");
      slug = slug.replace(/^[^A-Za-z0-9]+/, "");
      slug = slug.replace(/[^A-Za-z0-9]+$/, "");
      return slug;
    }

    function deriveEncounterCode(patientCode, timepoint) {
      const patient = typeof patientCode === "string" ? patientCode : "";
      if (!isValidCode(patient)) {
        return {
          ok: false,
          value: null,
          error:
            "Patient ID must start with a letter or digit and use only letters, digits, dot, colon, underscore or dash (maximum 128 characters).",
        };
      }
      const slug = slugTimepoint(timepoint);
      if (!slug) {
        return {
          ok: false,
          value: null,
          error:
            "Timepoint must contain at least one letter or digit so an encounter code can be formed.",
        };
      }
      const code = patient + "__" + slug;
      if (code.length > 128) {
        return {
          ok: false,
          value: null,
          error:
            "Patient ID and Timepoint together exceed the 128-character encounter code limit.",
        };
      }
      if (!isValidCode(code)) {
        return {
          ok: false,
          value: null,
          error: "Timepoint cannot form a valid encounter code.",
        };
      }
      return { ok: true, value: code, error: null };
    }

    function parsePostopDayText(text) {
      const raw = String(text === null || text === undefined ? "" : text).trim();
      if (raw === "") {
        return { ok: true, value: null, error: null };
      }
      if (!/^\d+$/.test(raw)) {
        return {
          ok: false,
          value: null,
          error: "Postoperative day must be a whole number or blank.",
        };
      }
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 0 || value > PG_INT4_MAX) {
        return {
          ok: false,
          value: null,
          error: "Postoperative day must be an integer from 0 to 2147483647.",
        };
      }
      return { ok: true, value: value, error: null };
    }

    function buildCommentsMetadata(comments) {
      const trimmed = String(
        comments === null || comments === undefined ? "" : comments
      ).trim();
      return trimmed ? { comments: trimmed } : {};
    }

    function validateImportPairFields(input) {
      const data = isPlainObject(input) ? input : {};
      const errors = {};
      const patient =
        typeof data.patient === "string" ? data.patient : "";
      const timepoint =
        typeof data.timepoint === "string" ? data.timepoint : "";
      if (!patient) {
        errors.patient = "Patient ID is required.";
      } else if (!isValidCode(patient)) {
        errors.patient =
          "Patient ID must start with a letter or digit and use only letters, digits, dot, colon, underscore or dash (maximum 128 characters).";
      }
      if (!timepoint) {
        errors.timepoint = "Timepoint is required.";
      } else if (timepoint.length > 128) {
        errors.timepoint = "Timepoint must be at most 128 characters.";
      } else if (hasControlChars(timepoint)) {
        errors.timepoint = "Timepoint must not contain control characters.";
      } else if (!errors.patient) {
        const derived = deriveEncounterCode(patient, timepoint);
        if (!derived.ok) {
          errors.timepoint = derived.error;
        }
      }

      const postop = parsePostopDayText(data.postoperativeDayText);
      if (!postop.ok) {
        errors.postoperativeDay = postop.error;
      }

      const fracture = String(
        data.fracture === null || data.fracture === undefined
          ? ""
          : data.fracture
      ).trim();
      if (fracture.length > 128) {
        errors.fracture = "Fracture location must be at most 128 characters.";
      } else if (hasControlChars(fracture)) {
        errors.fracture = "Fracture location must not contain control characters.";
      }

      const fixation = String(
        data.fixation === null || data.fixation === undefined
          ? ""
          : data.fixation
      ).trim();
      if (fixation.length > 128) {
        errors.fixation = "Fixation method must be at most 128 characters.";
      } else if (hasControlChars(fixation)) {
        errors.fixation = "Fixation method must not contain control characters.";
      }

      const comments = String(
        data.comments === null || data.comments === undefined
          ? ""
          : data.comments
      ).trim();
      if (comments.length > MAX_COMMENTS_CHARS) {
        errors.comments = "Comments must be at most 2000 characters.";
      } else if (hasControlChars(comments)) {
        errors.comments = "Comments must not contain control characters.";
      }

      return {
        ok: Object.keys(errors).length === 0,
        errors: errors,
        normalized: {
          patient: patient,
          timepoint: timepoint,
          postopDay: postop.value,
          fractureLocation: fracture || null,
          fixationMethod: fixation || null,
          comments: comments,
        },
      };
    }

    function utf8ByteLength(value) {
      const str = String(value);
      if (typeof TextEncoder !== "undefined") {
        return new TextEncoder().encode(str).length;
      }
      if (typeof Buffer !== "undefined") {
        return Buffer.byteLength(str, "utf8");
      }
      return str.length;
    }

    function compareCodePoints(a, b) {
      const aa = Array.from(a);
      const bb = Array.from(b);
      const count = Math.min(aa.length, bb.length);
      for (let i = 0; i < count; i += 1) {
        const ca = aa[i].codePointAt(0);
        const cb = bb[i].codePointAt(0);
        if (ca !== cb) {
          return ca < cb ? -1 : 1;
        }
      }
      if (aa.length === bb.length) {
        return 0;
      }
      return aa.length < bb.length ? -1 : 1;
    }

    function canonicalAsciiString(text) {
      let out = '"';
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code === 0x22) {
          out += '\\"';
        } else if (code === 0x5c) {
          out += "\\\\";
        } else if (code === 0x08) {
          out += "\\b";
        } else if (code === 0x0c) {
          out += "\\f";
        } else if (code === 0x0a) {
          out += "\\n";
        } else if (code === 0x0d) {
          out += "\\r";
        } else if (code === 0x09) {
          out += "\\t";
        } else if (code < 0x20 || code >= 0x7f) {
          out += "\\u" + code.toString(16).padStart(4, "0");
        } else {
          out += text[i];
        }
      }
      return out + '"';
    }

    // Mirrors synthetic study_backend _canonical_json metadata counting:
    // sorted keys, no whitespace, ASCII-escaped strings (ensure_ascii=True),
    // so the 64 KB bound counts canonical ASCII characters/bytes. Number
    // formatting for exotic floats can still differ from Python; the backend
    // remains authoritative.
    function canonicalAsciiJson(value) {
      if (value === null) {
        return "null";
      }
      if (typeof value === "boolean") {
        return value ? "true" : "false";
      }
      if (typeof value === "number") {
        if (!Number.isFinite(value)) {
          throw new Error("invalid number");
        }
        return JSON.stringify(value);
      }
      if (typeof value === "string") {
        return canonicalAsciiString(value);
      }
      if (Array.isArray(value)) {
        return (
          "[" +
          value
            .map(function (item) {
              return canonicalAsciiJson(item);
            })
            .join(",") +
          "]"
        );
      }
      if (typeof value === "object") {
        const keys = Object.keys(value).sort(compareCodePoints);
        return (
          "{" +
          keys
            .map(function (key) {
              return (
                canonicalAsciiString(key) + ":" + canonicalAsciiJson(value[key])
              );
            })
            .join(",") +
          "}"
        );
      }
      throw new Error("unsupported JSON value");
    }

    function isIntegerTokenOutOfSafeRange(raw) {
      if (!/^-?\d+$/.test(raw)) {
        return true;
      }
      const digits = (raw[0] === "-" ? raw.slice(1) : raw).replace(
        /^0+(?=\d)/,
        ""
      );
      if (digits.length !== SAFE_INT_MAX_TEXT.length) {
        return digits.length > SAFE_INT_MAX_TEXT.length;
      }
      return digits > SAFE_INT_MAX_TEXT;
    }

    // Pre-scan batch config JSON before JSON.parse: detects duplicate object
    // keys at any depth (decoding JSON string escapes) and rejects seed
    // literals outside the JavaScript safe integer range (or non-integer
    // seed literals) instead of silently rounding them.
    function scanBatchConfigJson(text) {
      let index = 0;
      const length = text.length;

      function fail(message) {
        throw { scanFailure: message };
      }

      function skipWs() {
        while (index < length) {
          const code = text.charCodeAt(index);
          if (
            code === 0x20 ||
            code === 0x09 ||
            code === 0x0a ||
            code === 0x0d
          ) {
            index += 1;
          } else {
            break;
          }
        }
      }

      function readStringRaw() {
        if (text[index] !== '"') {
          fail("Invalid JSON string.");
        }
        const start = index;
        index += 1;
        while (index < length) {
          const code = text.charCodeAt(index);
          if (code === 0x5c) {
            index += 2;
          } else if (code === 0x22) {
            index += 1;
            return text.slice(start, index);
          } else if (code < 0x20) {
            fail("Invalid JSON string.");
          } else {
            index += 1;
          }
        }
        fail("Unterminated JSON string.");
      }

      function checkSeedToken(raw) {
        if (!/^-?\d+$/.test(raw)) {
          fail(
            "Seed must be written as an integer literal within the JavaScript safe integer range (-9007199254740991..9007199254740991); use the backend CLI for wider 64-bit seeds."
          );
        }
        if (isIntegerTokenOutOfSafeRange(raw)) {
          fail(
            "Seed " +
              raw +
              " is outside the JavaScript safe integer range (-9007199254740991..9007199254740991). This browser console refuses it to avoid silent rounding; use the backend CLI for wider 64-bit seeds."
          );
        }
      }

      function parseValue(context) {
        skipWs();
        if (index >= length) {
          fail("Unexpected end of JSON.");
        }
        const ch = text[index];
        if (ch === "{") {
          parseObject(Boolean(context && context.root));
          return;
        }
        if (ch === "[") {
          parseArray();
          return;
        }
        if (ch === '"') {
          readStringRaw();
          return;
        }
        if (ch === "-" || (ch >= "0" && ch <= "9")) {
          const start = index;
          while (index < length && /[-+0-9.eE]/.test(text[index])) {
            index += 1;
          }
          const raw = text.slice(start, index);
          if (context && context.seed) {
            checkSeedToken(raw);
          }
          return;
        }
        if (text.startsWith("true", index)) {
          index += 4;
          return;
        }
        if (text.startsWith("false", index)) {
          index += 5;
          return;
        }
        if (text.startsWith("null", index)) {
          index += 4;
          return;
        }
        fail("Invalid JSON value.");
      }

      function parseObject(isRoot) {
        index += 1;
        skipWs();
        const keys = new Set();
        if (text[index] === "}") {
          index += 1;
          return;
        }
        while (true) {
          skipWs();
          if (text[index] !== '"') {
            fail("Invalid JSON object key.");
          }
          const rawKey = readStringRaw();
          let key;
          try {
            key = JSON.parse(rawKey);
          } catch (err) {
            fail("Invalid JSON string.");
          }
          if (keys.has(key)) {
            fail(
              "Duplicate JSON key " +
                JSON.stringify(key) +
                " is not allowed in batch config."
            );
          }
          keys.add(key);
          skipWs();
          if (text[index] !== ":") {
            fail("Expected ':' after JSON object key.");
          }
          index += 1;
          parseValue(isRoot && key === "seed" ? { seed: true } : null);
          skipWs();
          if (text[index] === ",") {
            index += 1;
            continue;
          }
          if (text[index] === "}") {
            index += 1;
            return;
          }
          fail("Expected ',' or '}' in JSON object.");
        }
      }

      function parseArray() {
        index += 1;
        skipWs();
        if (text[index] === "]") {
          index += 1;
          return;
        }
        while (true) {
          parseValue(null);
          skipWs();
          if (text[index] === ",") {
            index += 1;
            continue;
          }
          if (text[index] === "]") {
            index += 1;
            return;
          }
          fail("Expected ',' or ']' in JSON array.");
        }
      }

      try {
        skipWs();
        if (text[index] === "{") {
          parseObject(true);
        } else {
          parseValue(null);
        }
        skipWs();
        if (index < length) {
          fail("Unexpected content after JSON value.");
        }
      } catch (err) {
        if (err && typeof err.scanFailure === "string") {
          return { ok: false, error: err.scanFailure };
        }
        return { ok: false, error: "Batch config is not valid JSON." };
      }
      return { ok: true, error: null };
    }

    function bytesToBase64(input) {
      const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
      if (typeof Buffer !== "undefined") {
        return Buffer.from(u8).toString("base64");
      }
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < u8.length; i += chunk) {
        binary += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
      }
      return btoa(binary);
    }

    function base64DecodedLength(value) {
      if (typeof value !== "string" || !value) {
        return { ok: false, bytes: 0, error: "empty" };
      }
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
        return { ok: false, bytes: 0, error: "alphabet" };
      }
      if (value.length % 4 !== 0) {
        return { ok: false, bytes: 0, error: "padding" };
      }
      const padding = value.endsWith("==")
        ? 2
        : value.endsWith("=")
          ? 1
          : 0;
      if (value.length < 4 || value.length === padding) {
        return { ok: false, bytes: 0, error: "padding" };
      }
      return {
        ok: true,
        bytes: (value.length / 4) * 3 - padding,
        error: null,
      };
    }

    function parsePairFilenames(fileNames) {
      const result = { pairs: [], errors: [] };
      if (!Array.isArray(fileNames) || fileNames.length === 0) {
        result.errors.push("Select one or more image files first.");
        return result;
      }
      const seenFiles = new Set();
      const groups = new Map();
      const conflicted = new Set();
      const order = [];
      for (const rawName of fileNames) {
        const name = typeof rawName === "string" ? rawName : "";
        if (!name || /[\\/\x00-\x1f\x7f]/.test(name)) {
          result.errors.push(
            "Invalid filename: " + (name || "(empty)") + "."
          );
          continue;
        }
        if (seenFiles.has(name)) {
          result.errors.push("Duplicate selected filename: " + name + ".");
          continue;
        }
        seenFiles.add(name);
        const dot = name.lastIndexOf(".");
        if (dot <= 0) {
          result.errors.push(
            "Filename does not match <patient>__<visit>__AP|LAT.ext: " + name + "."
          );
          continue;
        }
        const ext = name.slice(dot + 1).toLowerCase();
        if (IMAGE_EXTENSIONS.indexOf(ext) === -1) {
          result.errors.push("Unsupported image extension for " + name + ".");
          continue;
        }
        const stem = name.slice(0, dot);
        const parts = stem.split("__");
        if (parts.length !== 3) {
          result.errors.push(
            "Filename must contain exactly two '__' separators: " + name + "."
          );
          continue;
        }
        const patient = parts[0];
        const visit = parts[1];
        const projToken = parts[2].toUpperCase();
        if (projToken !== "AP" && projToken !== "LAT") {
          result.errors.push(
            "Projection token must be AP or LAT in filename: " + name + "."
          );
          continue;
        }
        if (!isValidCode(patient) || !isValidCode(visit)) {
          result.errors.push(
            "Filename codes must match [A-Za-z0-9][A-Za-z0-9._:-]{0,127}: " + name + "."
          );
          continue;
        }
        const projection = projToken === "AP" ? "AP" : "lateral";
        const key = patient + "\u0000" + visit;
        if (!groups.has(key)) {
          groups.set(key, { patient_code: patient, visit_code: visit, files: {} });
          order.push(key);
        }
        const group = groups.get(key);
        if (group.files[projection]) {
          result.errors.push(
            "Multiple " +
              (projection === "AP" ? "AP" : "LAT") +
              " files for " +
              patient +
              " / " +
              visit +
              "."
          );
          conflicted.add(key);
          continue;
        }
        group.files[projection] = name;
      }
      for (const key of order) {
        if (conflicted.has(key)) {
          continue;
        }
        const group = groups.get(key);
        if (!group.files.AP || !group.files.lateral) {
          result.errors.push(
            "Unpaired files for " +
              group.patient_code +
              " / " +
              group.visit_code +
              ": missing " +
              (!group.files.AP ? "AP" : "LAT") +
              "."
          );
          continue;
        }
        let encounterCode = group.patient_code + "__" + group.visit_code;
        if (encounterCode.length > 128) {
          result.errors.push(
            "Default encounter code for " +
              group.patient_code +
              " / " +
              group.visit_code +
              " exceeds 128 characters; edit it in the row."
          );
          encounterCode = "";
        }
        result.pairs.push({
          patient_code: group.patient_code,
          visit_code: group.visit_code,
          encounter_code: encounterCode,
          visit_label: group.visit_code,
          AP: group.files.AP,
          lateral: group.files.lateral,
        });
      }
      return result;
    }

    function parseNonNegativeIntText(text, label) {
      const raw = String(text === null || text === undefined ? "" : text).trim();
      if (raw === "") {
        return { ok: true, value: null, error: null };
      }
      if (!/^\d+$/.test(raw)) {
        return {
          ok: false,
          value: null,
          error: label + " must be a non-negative integer or blank.",
        };
      }
      const num = Number(raw);
      if (!Number.isSafeInteger(num) || num < 0) {
        return { ok: false, value: null, error: label + " is out of range." };
      }
      return { ok: true, value: num, error: null };
    }

    function metadataBoundErrorPrefix(mode) {
      return mode === "supabase"
        ? "Metadata exceeds the 64 KB size bound (canonical ASCII JSON count)."
        : "Metadata exceeds the 64 KB synthetic bound (canonical ASCII JSON count).";
    }

    function parseMetadataInput(text, mode) {
      if (typeof text !== "string" || !text.trim()) {
        return { ok: true, value: {}, error: null };
      }
      let value;
      try {
        value = JSON.parse(text);
      } catch (err) {
        return {
          ok: false,
          value: null,
          error: "Metadata must be valid JSON.",
        };
      }
      if (!isPlainObject(value)) {
        return {
          ok: false,
          value: null,
          error: "Metadata must be a JSON object.",
        };
      }
      let canonical;
      try {
        canonical = canonicalAsciiJson(value);
      } catch (err) {
        return { ok: false, value: null, error: "Metadata is not valid JSON." };
      }
      if (canonical.length > MAX_METADATA_BYTES) {
        return {
          ok: false,
          value: null,
          error: metadataBoundErrorPrefix(mode),
        };
      }
      return { ok: true, value: value, error: null };
    }

    function normalizeOptionalText(value, label, maxLen) {
      if (value === null || value === undefined || value === "") {
        return { ok: true, value: null, error: null };
      }
      if (typeof value !== "string") {
        return { ok: false, value: null, error: label + " must be text." };
      }
      if (!value || value.length > maxLen) {
        return {
          ok: false,
          value: null,
          error: label + " must be 1-" + maxLen + " characters.",
        };
      }
      if (hasControlChars(value)) {
        return {
          ok: false,
          value: null,
          error: label + " must not contain control characters.",
        };
      }
      return { ok: true, value: value, error: null };
    }

    function buildImportManifest(input, mode) {
      const errors = [];
      const out = {
        ok: false,
        errors: errors,
        manifest: null,
        decoded_bytes: 0,
      };
      const production = mode === "supabase";
      if (!isPlainObject(input)) {
        errors.push("Import input must be an object.");
        return out;
      }
      const allowDuplicate =
        input.allowDuplicate === undefined ? false : input.allowDuplicate;
      if (typeof allowDuplicate !== "boolean") {
        errors.push("allow_duplicate must be an explicit boolean.");
        return out;
      }
      let label = null;
      if (input.label !== undefined && input.label !== null && input.label !== "") {
        if (
          typeof input.label !== "string" ||
          input.label.length > 200 ||
          hasControlChars(input.label)
        ) {
          errors.push(
            "Batch label must be at most 200 characters without control characters."
          );
        } else {
          label = input.label;
        }
      }
      const pairsIn = input.pairs;
      if (!Array.isArray(pairsIn) || pairsIn.length === 0) {
        errors.push("At least one pair row is required.");
        return out;
      }
      if (pairsIn.length > MAX_PAIRS) {
        errors.push(
          production
            ? "Pair count exceeds the size bound of " +
                MAX_PAIRS +
                " pairs per import."
            : "Pair count exceeds the synthetic bound of " +
                MAX_PAIRS +
                " pairs per import."
        );
        return out;
      }
      const seenEncounters = new Set();
      let decodedTotal = 0;
      const manifestPairs = [];

      pairsIn.forEach(function (pair, index) {
        const prefix = "Pair " + (index + 1) + ": ";
        if (!isPlainObject(pair)) {
          errors.push(prefix + "row is invalid.");
          return;
        }
        const patientCode =
          typeof pair.patient_code === "string" ? pair.patient_code : "";
        const encounterCode =
          typeof pair.encounter_code === "string" ? pair.encounter_code : "";
        if (!isValidCode(patientCode)) {
          errors.push(
            prefix +
              "patient code must match [A-Za-z0-9][A-Za-z0-9._:-]{0,127}."
          );
        }
        if (!isValidCode(encounterCode)) {
          errors.push(
            prefix +
              "encounter code must match [A-Za-z0-9][A-Za-z0-9._:-]{0,127}."
          );
        } else if (seenEncounters.has(encounterCode)) {
          errors.push(
            prefix + "duplicate encounter code " + encounterCode + " in this import."
          );
        } else {
          seenEncounters.add(encounterCode);
        }

        const visitLabel = normalizeOptionalText(
          pair.visit_label,
          "visit label",
          128
        );
        if (!visitLabel.ok) {
          errors.push(prefix + visitLabel.error);
        }
        const fracture = normalizeOptionalText(
          pair.fracture_location,
          "fracture location",
          128
        );
        if (!fracture.ok) {
          errors.push(prefix + fracture.error);
        }
        const fixation = normalizeOptionalText(
          pair.fixation_method,
          "fixation method",
          128
        );
        if (!fixation.ok) {
          errors.push(prefix + fixation.error);
        }

        let visitIndex = null;
        if (pair.visit_index !== undefined && pair.visit_index !== null) {
          if (!Number.isSafeInteger(pair.visit_index) || pair.visit_index < 0) {
            errors.push(prefix + "visit index must be a non-negative integer.");
          } else {
            visitIndex = pair.visit_index;
          }
        }
        let postopDay = null;
        if (pair.postoperative_day !== undefined && pair.postoperative_day !== null) {
          if (
            !Number.isSafeInteger(pair.postoperative_day) ||
            pair.postoperative_day < 0
          ) {
            errors.push(
              prefix + "postoperative day must be a non-negative integer."
            );
          } else {
            postopDay = pair.postoperative_day;
          }
        }
        const healing =
          pair.healing_window === undefined ? "unspecified" : pair.healing_window;
        if (HEALING_WINDOWS.indexOf(healing) === -1) {
          errors.push(prefix + "healing window is invalid.");
        }
        const status = pair.status === undefined ? "available" : pair.status;
        if (STATUS_VALUES.indexOf(status) === -1) {
          errors.push(prefix + "status must be available, staged or retired.");
        }
        const metadata =
          pair.metadata === undefined || pair.metadata === null
            ? {}
            : pair.metadata;
        if (!isPlainObject(metadata)) {
          errors.push(prefix + "metadata must be a JSON object.");
        } else {
          let canonical = null;
          try {
            canonical = canonicalAsciiJson(metadata);
          } catch (err) {
            errors.push(prefix + "metadata is not valid JSON.");
          }
          if (canonical !== null && canonical.length > MAX_METADATA_BYTES) {
            errors.push(
              prefix +
                (production
                  ? "metadata exceeds the 64 KB size bound (canonical ASCII JSON count)."
                  : "metadata exceeds the 64 KB synthetic bound (canonical ASCII JSON count).")
            );
          }
        }

        const projectionsIn = isPlainObject(pair.projections)
          ? pair.projections
          : {};
        const projectionOut = {};
        for (const projection of ["AP", "lateral"]) {
          const rawProjection = projectionsIn[projection];
          let rawBase64 = rawProjection;
          let rawOrientation = null;
          if (isPlainObject(rawProjection)) {
            rawBase64 = rawProjection.base64;
            rawOrientation = rawProjection.orientation;
          }
          const orientation = normalizeOptionalText(
            rawOrientation,
            projection + " orientation",
            64
          );
          if (!orientation.ok) {
            errors.push(prefix + orientation.error);
          }
          if (typeof rawBase64 !== "string") {
            errors.push(prefix + projection + " base64 image content is required.");
            projectionOut[projection] = null;
            continue;
          }
          const decoded = base64DecodedLength(rawBase64);
          if (!decoded.ok) {
            errors.push(prefix + projection + " base64 image content is invalid.");
            projectionOut[projection] = null;
            continue;
          }
          if (decoded.bytes < 1 || decoded.bytes > MAX_PROJECTION_BYTES) {
            errors.push(
              prefix +
                projection +
                " image must be 1.." +
                MAX_PROJECTION_BYTES +
                " decoded bytes."
            );
          }
          decodedTotal += decoded.bytes;
          if (decodedTotal > MAX_DECODED_TOTAL_BYTES) {
            if (
              !errors.some(function (msg) {
                return msg.indexOf("decoded-byte cap") !== -1;
              })
            ) {
              errors.push(
                "Decoded image content exceeds the 32 MiB import decoded-byte cap."
              );
            }
          }
          const projItem = { base64: rawBase64 };
          if (orientation.ok && orientation.value !== null) {
            projItem.orientation = orientation.value;
          }
          projectionOut[projection] = projItem;
        }

        if (errors.length === 0) {
          manifestPairs.push({
            patient_code: patientCode,
            encounter_code: encounterCode,
            visit_label: visitLabel.value,
            visit_index: visitIndex,
            postoperative_day: postopDay,
            healing_window: healing,
            fracture_location: fracture.value,
            fixation_method: fixation.value,
            metadata: metadata,
            status: status,
            projections: projectionOut,
          });
        }
      });

      out.decoded_bytes = decodedTotal;
      if (errors.length > 0) {
        return out;
      }
      const manifest = {
        synthetic: true,
        allow_duplicate: allowDuplicate,
      };
      if (label !== null) {
        manifest.label = label;
      }
      manifest.pairs = manifestPairs;
      let serializedManifest;
      try {
        serializedManifest = JSON.stringify(manifest);
      } catch (err) {
        errors.push("Import manifest could not be serialized.");
        return out;
      }
      if (utf8ByteLength(serializedManifest) > MAX_MANIFEST_BYTES) {
        errors.push(
          production
            ? "Import JSON exceeds the 48 MiB admin body limit."
            : "Import JSON exceeds the synthetic 48 MiB admin body limit."
        );
        return out;
      }
      out.ok = true;
      out.manifest = manifest;
      return out;
    }

    function parseBatchConfigText(text) {
      if (typeof text !== "string" || !text.trim()) {
        return {
          ok: false,
          value: null,
          snapshot: "",
          error: "Batch config JSON is required.",
        };
      }
      // Detect duplicate keys and out-of-range seed literals BEFORE
      // JSON.parse so numbers are never silently rounded and duplicate keys
      // are not silently collapsed.
      const scan = scanBatchConfigJson(text);
      if (!scan.ok) {
        return {
          ok: false,
          value: null,
          snapshot: text,
          error: scan.error,
        };
      }
      let value;
      try {
        value = JSON.parse(text);
      } catch (err) {
        return {
          ok: false,
          value: null,
          snapshot: text,
          error: "Batch config is not valid JSON.",
        };
      }
      if (!isPlainObject(value)) {
        return {
          ok: false,
          value: null,
          snapshot: text,
          error: "Batch config must be a JSON object.",
        };
      }
      if (
        Object.prototype.hasOwnProperty.call(value, "seed") &&
        (typeof value.seed !== "number" || !Number.isSafeInteger(value.seed))
      ) {
        return {
          ok: false,
          value: null,
          snapshot: text,
          error:
            "Seed must be an integer within the JavaScript safe integer range (-9007199254740991..9007199254740991); use the backend CLI for wider 64-bit seeds.",
        };
      }
      return { ok: true, value: value, snapshot: text, error: null };
    }

    function canGenerateBatch(previewState, currentText) {
      return Boolean(
        previewState &&
          previewState.input === currentText &&
          previewState.feasible === true &&
          isPlainObject(previewState.payload) &&
          previewState.payload.feasible === true
      );
    }

    function previewManifestHashMismatches(previewPayload, manifest) {
      const mismatches = [];
      if (!isPlainObject(previewPayload) || !isPlainObject(manifest)) {
        return mismatches;
      }
      for (const field of ["config_sha256", "library_membership_sha256"]) {
        if (
          typeof previewPayload[field] === "string" &&
          previewPayload[field] !== manifest[field]
        ) {
          mismatches.push(field);
        }
      }
      return mismatches;
    }

    function buildExampleBatchConfig(reviewerId) {
      const rid = isValidCode(reviewerId)
        ? reviewerId
        : "REPLACE_WITH_REVIEWER_ID";
      return JSON.stringify(
        {
          config_version: "fs19-batch-config-v1",
          label: "provisional pilot planning example (not approved)",
          seed: 123,
          allowed_b_conditions: ["B1", "B2", "B5", "B7"],
          phase_order: [
            "B7_origins",
            "primary",
            "pair_first_halves",
            "B2_origins",
            "B5_origins",
            "B1_origins",
            "B_repeats",
            "pair_second_halves",
            "remaining_A1",
          ],
          early_b7_origins: true,
          reviewers: [
            {
              reader_id: rid,
              quotas: {
                A1: 8,
                A2: 2,
                A3: 2,
                A4_pairs: 1,
                A5_pairs: 1,
                A6: { AP: 1, lateral: 1 },
                B1: 1,
                B2: 1,
                B5: 1,
                B7: 1,
              },
            },
          ],
        },
        null,
        2
      );
    }

    function parseDailyGoalInput(text) {
      const raw = String(text === null || text === undefined ? "" : text).trim();
      if (!raw) {
        return {
          ok: false,
          value: null,
          error: "Recommended daily goal is required (integer 0–10000).",
        };
      }
      if (!/^\d+$/.test(raw)) {
        return {
          ok: false,
          value: null,
          error: "Recommended daily goal must be an integer from 0 to 10000.",
        };
      }
      const num = Number(raw);
      if (!Number.isSafeInteger(num) || num < 0 || num > 10000) {
        return {
          ok: false,
          value: null,
          error: "Recommended daily goal must be an integer from 0 to 10000.",
        };
      }
      return { ok: true, value: num, error: null };
    }

    function isValidDisplayName(value) {
      if (typeof value !== "string") {
        return false;
      }
      // Align with the reviewer name-prefill parser: C0/C1 controls, bidi
      // controls (U+061C, U+200E/U+200F, U+202A-U+202E, U+2066-U+2069),
      // zero-width U+200B, BOM U+FEFF and U+2028/U+2029 are rejected, and the
      // trimmed display name must be non-empty and at most 200 characters.
      if (
        /[\u0000-\u001F\u007F-\u009F\u061C\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029\uFEFF]/.test(
          value
        )
      ) {
        return false;
      }
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > 200) {
        return false;
      }
      return true;
    }

    function extractOneTimeCredential(payload) {
      if (!isPlainObject(payload)) {
        return null;
      }
      for (const field of ["access_key", "session_token"]) {
        if (typeof payload[field] === "string" && payload[field]) {
          return payload[field];
        }
      }
      return null;
    }

    function validateEncounterUpdateInput(input, mode) {
      const errors = [];
      const out = { ok: false, errors: errors, body: null };
      if (!isPlainObject(input)) {
        errors.push("Encounter update input must be an object.");
        return out;
      }
      const encounterCode =
        typeof input.encounter_code === "string"
          ? input.encounter_code.trim()
          : "";
      if (!isValidCode(encounterCode)) {
        errors.push("Encounter code is invalid.");
      }
      let visitLabel = null;
      if (input.visit_label !== undefined && input.visit_label !== null) {
        if (typeof input.visit_label !== "string") {
          errors.push("Visit label must be text or blank.");
        } else if (input.visit_label.trim() !== "") {
          const trimmed = input.visit_label.trim();
          if (trimmed.length > 128) {
            errors.push("Visit label must be at most 128 characters.");
          } else if (hasControlChars(trimmed)) {
            errors.push("Visit label must not contain control characters.");
          } else {
            visitLabel = trimmed;
          }
        }
      }
      function nullableNonNegativeInt(value, label) {
        if (value === undefined || value === null || value === "") {
          return null;
        }
        if (value === "blank") {
          return null;
        }
        if (typeof value === "number") {
          if (!Number.isSafeInteger(value) || value < 0) {
            errors.push(label + " must be a non-negative integer or blank.");
            return null;
          }
          return value;
        }
        const parsed = parseNonNegativeIntText(value, label);
        if (!parsed.ok) {
          errors.push(parsed.error);
          return null;
        }
        return parsed.value;
      }
      const visitIndex = nullableNonNegativeInt(input.visit_index, "Visit index");
      const postopDay = nullableNonNegativeInt(
        input.postoperative_day,
        "Postoperative day"
      );
      let healingWindow = null;
      if (
        input.healing_window === undefined ||
        input.healing_window === null ||
        input.healing_window === ""
      ) {
        healingWindow = null;
      } else if (
        typeof input.healing_window !== "string" ||
        HEALING_WINDOWS.indexOf(input.healing_window) === -1
      ) {
        errors.push("Healing window is invalid.");
      } else {
        healingWindow = input.healing_window;
      }
      let metadata = input.metadata;
      if (metadata === undefined || metadata === null) {
        metadata = {};
      }
      if (!isPlainObject(metadata)) {
        errors.push("Metadata must be a JSON object.");
      } else {
        let canonical = null;
        try {
          canonical = canonicalAsciiJson(metadata);
        } catch (err) {
          errors.push("Metadata is not valid JSON.");
        }
        if (canonical !== null && canonical.length > MAX_METADATA_BYTES) {
          errors.push(metadataBoundErrorPrefix(mode));
        }
      }
      if (errors.length > 0) {
        return out;
      }
      return {
        ok: true,
        errors: errors,
        body: {
          encounter_code: encounterCode,
          visit_label: visitLabel,
          visit_index: visitIndex,
          postoperative_day: postopDay,
          healing_window: healingWindow,
          metadata: metadata,
        },
      };
    }

    function encounterVisitText(enc) {
      if (!isPlainObject(enc)) {
        return "";
      }
      const label =
        enc.visit_label === null || enc.visit_label === undefined
          ? ""
          : String(enc.visit_label);
      const index =
        enc.visit_index === null || enc.visit_index === undefined
          ? "—"
          : String(enc.visit_index);
      return label + " / index " + index;
    }

    function filterAndSortEncounters(items, options) {
      const opts = isPlainObject(options) ? options : {};
      const list = Array.isArray(items) ? items.slice() : [];
      const search =
        typeof opts.search === "string" ? opts.search.trim().toLowerCase() : "";
      let filtered = list;
      if (search) {
        filtered = list.filter(function (enc) {
          if (!isPlainObject(enc)) {
            return false;
          }
          const haystack = [
            enc.patient_code,
            enc.encounter_code,
            enc.status,
            enc.visit_label,
            enc.visit_index,
            enc.healing_window,
          ]
            .map(function (value) {
              return value === null || value === undefined ? "" : String(value);
            })
            .join(" ")
            .toLowerCase();
          return haystack.indexOf(search) !== -1;
        });
      }
      const sortKey =
        opts.sortKey === "encounter" ||
        opts.sortKey === "status" ||
        opts.sortKey === "visit"
          ? opts.sortKey
          : "patient";
      const direction = opts.sortDir === "desc" ? -1 : 1;
      function valueFor(enc) {
        if (!isPlainObject(enc)) {
          return "";
        }
        if (sortKey === "patient") {
          return enc.patient_code === null || enc.patient_code === undefined
            ? ""
            : String(enc.patient_code);
        }
        if (sortKey === "encounter") {
          return enc.encounter_code === null || enc.encounter_code === undefined
            ? ""
            : String(enc.encounter_code);
        }
        if (sortKey === "status") {
          return enc.status === null || enc.status === undefined
            ? ""
            : String(enc.status);
        }
        const label =
          enc.visit_label === null || enc.visit_label === undefined
            ? ""
            : String(enc.visit_label);
        const idx =
          enc.visit_index === null ||
          enc.visit_index === undefined ||
          !Number.isFinite(Number(enc.visit_index))
            ? "999999999"
            : String(Number(enc.visit_index)).padStart(10, "0");
        return label + "\u0000" + idx;
      }
      const decorated = filtered.map(function (enc, index) {
        return { enc: enc, index: index, key: valueFor(enc) };
      });
      decorated.sort(function (a, b) {
        const ka = a.key;
        const kb = b.key;
        if (ka < kb) {
          return -1 * direction;
        }
        if (ka > kb) {
          return 1 * direction;
        }
        return a.index - b.index;
      });
      return decorated.map(function (item) {
        return item.enc;
      });
    }

    function formatExportDate(value) {
      let date;
      if (value instanceof Date) {
        date = value;
      } else if (typeof value === "string" || typeof value === "number") {
        date = new Date(value);
      } else {
        date = new Date();
      }
      if (isNaN(date.getTime())) {
        return null;
      }
      const year = String(date.getUTCFullYear()).padStart(4, "0");
      const month = String(date.getUTCMonth() + 1).padStart(2, "0");
      const day = String(date.getUTCDate()).padStart(2, "0");
      return year + month + day;
    }

    function buildExportFilename(scope, nowOrDate) {
      if (scope !== "pilot" && scope !== "formal" && scope !== "all") {
        return null;
      }
      const stamp = formatExportDate(
        nowOrDate === undefined || nowOrDate === null ? new Date() : nowOrDate
      );
      if (!stamp) {
        return null;
      }
      return "fracturescore-" + scope + "-export-" + stamp + ".json";
    }

    function summarizeExportBundle(payload) {
      const summary = {};
      if (!isPlainObject(payload)) {
        return summary;
      }
      const scope = payload.scope ?? payload.export_scope ?? null;
      if (scope !== null && scope !== undefined) {
        summary.scope = String(scope);
      }
      const timestamp =
        payload.exported_at ?? payload.generated_at ?? payload.created_at ?? null;
      if (timestamp !== null && timestamp !== undefined) {
        summary.exported_at = String(timestamp);
      }
      let counts = null;
      if (isPlainObject(payload.counts)) {
        counts = payload.counts;
      } else if (isPlainObject(payload.summary)) {
        counts = payload.summary;
      } else if (isPlainObject(payload.row_counts)) {
        counts = payload.row_counts;
      } else if (isPlainObject(payload.tables)) {
        counts = {};
        for (const key of Object.keys(payload.tables)) {
          const table = payload.tables[key];
          if (Array.isArray(table)) {
            counts[key] = table.length;
          } else if (isPlainObject(table) && Array.isArray(table.rows)) {
            counts[key] = table.rows.length;
          } else if (typeof table === "number") {
            counts[key] = table;
          }
        }
      } else if (isPlainObject(payload.data)) {
        counts = {};
        for (const key of Object.keys(payload.data)) {
          if (Array.isArray(payload.data[key])) {
            counts[key] = payload.data[key].length;
          }
        }
      } else {
        counts = {};
        for (const key of Object.keys(payload)) {
          if (Array.isArray(payload[key])) {
            counts[key] = payload[key].length;
          }
        }
      }
      if (isPlainObject(counts)) {
        for (const key of Object.keys(counts)) {
          const val = counts[key];
          if (
            typeof val === "number" ||
            typeof val === "string" ||
            typeof val === "boolean"
          ) {
            summary[key] = val;
          }
        }
      }
      return summary;
    }

    function describeApiError(status, payload, mode) {
      const production = mode === "supabase";
      const error =
        isPlainObject(payload) && typeof payload.error === "string"
          ? payload.error
          : "";
      const base = { duplicates: [], errors: [], code: error };
      if (status === 401 || error === "unauthorized") {
        return Object.assign(base, {
          kind: "unauthorized",
          message: production
            ? "Not authorized. Sign in again with an authorized admin account."
            : "Not authorized. The synthetic admin token was rejected or cleared.",
        });
      }
      if (status === 403 || error === "forbidden") {
        return Object.assign(base, {
          kind: "forbidden",
          message: "Administrator access is required for this account.",
        });
      }
      if (status === 426 || error === "client_outdated") {
        return Object.assign(base, {
          kind: "contract",
          message: "Client contract rejected (outdated client).",
        });
      }
      if (error === "duplicate_found") {
        return Object.assign(base, {
          kind: "duplicate",
          message:
            "Possible duplicates were found; nothing was written. Review the matches and explicitly acknowledge to resubmit with allow_duplicate=true.",
          duplicates:
            isPlainObject(payload) && Array.isArray(payload.possible_duplicates)
              ? payload.possible_duplicates
              : [],
        });
      }
      if (error === "invalid_library_import") {
        return Object.assign(base, {
          kind: "import",
          message: production
            ? "Import rejected: invalid manifest, metadata, image format/bounds or size limits. Nothing was written."
            : "Import rejected: invalid manifest, metadata, image format/bounds or synthetic caps. Nothing was written.",
        });
      }
      if (error === "invalid_batch_config") {
        return Object.assign(base, {
          kind: "batch",
          message:
            "Batch config rejected. Check fields, reviewer ids, quotas, allowed_b_conditions and phase_order.",
        });
      }
      if (error === "insufficient_library") {
        return Object.assign(base, {
          kind: "insufficient",
          message:
            "Insufficient eligible or unassigned library resources; nothing was written.",
          errors:
            isPlainObject(payload) && Array.isArray(payload.errors)
              ? payload.errors
              : [],
        });
      }
      if (error === "invalid_request") {
        return Object.assign(base, {
          kind: "request",
          message: "Request rejected as invalid (HTTP " + status + ").",
        });
      }
      if (error === "payload_too_large" || status === 413) {
        return Object.assign(base, {
          kind: "size",
          message: production
            ? "Request body exceeds the admin size limit."
            : "Request body exceeds the synthetic admin 48 MiB limit.",
        });
      }
      if (error === "request_timeout" || status === 408) {
        return Object.assign(base, {
          kind: "timeout",
          message: "Request timed out.",
        });
      }
      if (error === "not_available" || error === "not_found" || status === 404) {
        return Object.assign(base, {
          kind: "not_found",
          message: "Requested record or endpoint was not found.",
        });
      }
      if (status === 502 || error === "upstream_unavailable") {
        return Object.assign(base, {
          kind: "backend",
          message: production
            ? "Service unavailable. Nothing was confirmed; try again."
            : "Synthetic backend unavailable on loopback.",
        });
      }
      return Object.assign(base, {
        kind: "http",
        message: "Request failed (HTTP " + status + ").",
      });
    }

    function describeDuplicate(item) {
      if (!isPlainObject(item)) {
        return String(item === null || item === undefined ? "" : item);
      }
      const parts = [];
      parts.push(typeof item.kind === "string" ? item.kind : "duplicate");
      if (item.target_encounter_code) {
        parts.push("target " + String(item.target_encounter_code));
      }
      if (item.projection) {
        parts.push("projection " + String(item.projection));
      }
      if (item.encounter_code) {
        parts.push("matches " + String(item.encounter_code));
      }
      if (item.patient_code) {
        parts.push("patient " + String(item.patient_code));
      }
      if (item.status) {
        parts.push("status " + String(item.status));
      }
      if (item.assigned === true) {
        parts.push("assigned");
      }
      if (item.assignment_id) {
        parts.push("assignment " + String(item.assignment_id));
      }
      if (item.library_asset_id) {
        parts.push("asset " + String(item.library_asset_id));
      }
      if (item.pair_sha256) {
        parts.push("pair sha256 " + String(item.pair_sha256).slice(0, 12));
      }
      if (item.sha256) {
        parts.push("sha256 " + String(item.sha256).slice(0, 12));
      }
      return parts.join(" · ");
    }

    function formatBytes(value) {
      const num = Number(value);
      if (!Number.isFinite(num) || num < 0) {
        return "—";
      }
      if (num < 1024) {
        return String(Math.round(num)) + " B";
      }
      if (num < 1024 * 1024) {
        return (num / 1024).toFixed(1) + " KiB";
      }
      return (num / (1024 * 1024)).toFixed(2) + " MiB";
    }

    // ------------------------------------------------------------------
    // Browser controller (only runs when document exists)
    // ------------------------------------------------------------------

    function _boot() {
      const state = {
        mode: "fixture",
        runtime: null,
        runtimeLib: null,
        reviewerAppUrl: null,
        sessionActive: false,
        authBusy: false,
        restoreInFlight: false,
        token: "",
        pendingOneTimeToken: "",
        loaded: {
          inventory: false,
          encounters: false,
          reviewers: false,
          batches: false,
          settings: false,
          progress: false,
        },
        settingsPayload: null,
        settingsStudy: null,
        exportScopeTouched: false,
        encounters: {
          items: [],
          page: 0,
          pageSize: 25,
          search: "",
          sortKey: "patient",
          sortDir: "asc",
          editingCode: null,
        },
        encounterActionBusy: false,
        encounterUpdateInFlight: false,
        settingsSaveInFlight: false,
        reviewers: [],
        progress: [],
        importFiles: { AP: null, lateral: null },
        importFileSeq: { AP: 0, lateral: 0 },
        importTouched: {},
        lastImportPreflight: "",
        fieldSeq: 0,
        pendingDuplicateManifest: null,
        importBusy: false,
        importSeq: 0,
        batchPreview: null,
        batchResultShown: false,
        batchConfigChangedDuringGenerate: false,
        previewSeq: 0,
        previewInFlight: false,
        previewController: null,
        generateInFlight: false,
        sessionEpoch: 0,
        inFlightControllers: new Set(),
        connectInFlight: false,
        credentialMutations: new Set(),
        mutationSeq: 0,
        unsubscribeSessionChange: null,
      };

      function byId(id) {
        return document.getElementById(id);
      }

      const els = {
        unavailableView: byId("unavailableView"),
        syntheticBanner: byId("syntheticBanner"),
        fixturePill: byId("fixturePill"),
        studyStatusPill: byId("studyStatusPill"),
        appSubtitle: byId("appSubtitle"),
        sessionView: byId("sessionView"),
        sessionHeading: byId("sessionHeading"),
        fixtureSession: byId("fixtureSession"),
        productionSession: byId("productionSession"),
        sessionForm: byId("sessionForm"),
        adminToken: byId("adminToken"),
        connectBtn: byId("connectBtn"),
        sessionStatus: byId("sessionStatus"),
        prodLoginForm: byId("prodLoginForm"),
        adminEmail: byId("adminEmail"),
        adminPassword: byId("adminPassword"),
        prodLoginBtn: byId("prodLoginBtn"),
        prodLoginStatus: byId("prodLoginStatus"),
        consoleView: byId("consoleView"),
        disconnectBtn: byId("disconnectBtn"),
        inventoryStatus: byId("inventoryStatus"),
        inventoryContent: byId("inventoryContent"),
        refreshInventoryBtn: byId("refreshInventoryBtn"),
        settingsStatus: byId("settingsStatus"),
        refreshSettingsBtn: byId("refreshSettingsBtn"),
        settingsPilotBadge: byId("settingsPilotBadge"),
        settingsStudySummary: byId("settingsStudySummary"),
        settingsVersionSummary: byId("settingsVersionSummary"),
        settingsWindowsSummary: byId("settingsWindowsSummary"),
        settingsResolvedSummary: byId("settingsResolvedSummary"),
        settingsForm: byId("settingsForm"),
        dailyGoalInput: byId("dailyGoalInput"),
        saveDailyGoalBtn: byId("saveDailyGoalBtn"),
        progressStatus: byId("progressStatus"),
        progressContent: byId("progressContent"),
        refreshProgressBtn: byId("refreshProgressBtn"),
        revisedStatus: byId("revisedStatus"),
        revisedContent: byId("revisedContent"),
        refreshRevisedBtn: byId("refreshRevisedBtn"),
        revisedAdminStatus: byId("revisedAdminStatus"),
        revisedRefreshLibraryBtn: byId("revisedRefreshLibraryBtn"),
        revisedLibraryContent: byId("revisedLibraryContent"),
        revisedPatientInput: byId("revisedPatientInput"),
        revisedTimepointInput: byId("revisedTimepointInput"),
        revisedApInput: byId("revisedApInput"),
        revisedLateralInput: byId("revisedLateralInput"),
        revisedImportBtn: byId("revisedImportBtn"),
        revisedImportStatus: byId("revisedImportStatus"),
        revisedBatchConfig: byId("revisedBatchConfig"),
        revisedPreviewBtn: byId("revisedPreviewBtn"),
        revisedConfirm: byId("revisedConfirm"),
        revisedActivateBtn: byId("revisedActivateBtn"),
        revisedBatchStatus: byId("revisedBatchStatus"),
        revisedBatchContent: byId("revisedBatchContent"),
        importHeading: byId("importHeading"),
        importDescription: byId("importDescription"),
        importPairForm: byId("importPairForm"),
        importPatientInput: byId("importPatientInput"),
        importTimepointInput: byId("importTimepointInput"),
        importPostopInput: byId("importPostopInput"),
        importFractureInput: byId("importFractureInput"),
        importFixationInput: byId("importFixationInput"),
        importCommentsInput: byId("importCommentsInput"),
        importPatientError: byId("importPatientError"),
        importTimepointError: byId("importTimepointError"),
        importEncounterHint: byId("importEncounterHint"),
        importPostopError: byId("importPostopError"),
        importFractureError: byId("importFractureError"),
        importFixationError: byId("importFixationError"),
        importCommentsError: byId("importCommentsError"),
        importSizeError: byId("importSizeError"),
        importReadiness: byId("importReadiness"),
        apDropzone: byId("apDropzone"),
        lateralDropzone: byId("lateralDropzone"),
        apFileInput: byId("apFileInput"),
        lateralFileInput: byId("lateralFileInput"),
        apPreview: byId("apPreview"),
        lateralPreview: byId("lateralPreview"),
        apFilled: byId("apFilled"),
        lateralFilled: byId("lateralFilled"),
        apFileName: byId("apFileName"),
        lateralFileName: byId("lateralFileName"),
        apTechDetail: byId("apTechDetail"),
        lateralTechDetail: byId("lateralTechDetail"),
        apRemoveBtn: byId("apRemoveBtn"),
        lateralRemoveBtn: byId("lateralRemoveBtn"),
        apDropStatus: byId("apDropStatus"),
        lateralDropStatus: byId("lateralDropStatus"),
        importBtn: byId("importBtn"),
        importStatus: byId("importStatus"),
        importResultContent: byId("importResultContent"),
        duplicatePanel: byId("duplicatePanel"),
        duplicateSummary: byId("duplicateSummary"),
        duplicateList: byId("duplicateList"),
        duplicateAck: byId("duplicateAck"),
        duplicateResubmitBtn: byId("duplicateResubmitBtn"),
        encountersStatus: byId("encountersStatus"),
        refreshEncountersBtn: byId("refreshEncountersBtn"),
        encSearchInput: byId("encSearchInput"),
        encSortSelect: byId("encSortSelect"),
        encSortDirBtn: byId("encSortDirBtn"),
        encounterEditPanel: byId("encounterEditPanel"),
        encounterEditForm: byId("encounterEditForm"),
        encEditEncounterCode: byId("encEditEncounterCode"),
        encEditVisitLabel: byId("encEditVisitLabel"),
        encEditVisitIndex: byId("encEditVisitIndex"),
        encEditPostopInput: byId("encEditPostopInput"),
        encEditHealingSelect: byId("encEditHealingSelect"),
        encEditMetadataInput: byId("encEditMetadataInput"),
        encEditSaveBtn: byId("encEditSaveBtn"),
        encEditCancelBtn: byId("encEditCancelBtn"),
        encEditStatus: byId("encEditStatus"),
        encPrevBtn: byId("encPrevBtn"),
        encNextBtn: byId("encNextBtn"),
        encPageLabel: byId("encPageLabel"),
        encountersTableWrap: byId("encountersTableWrap"),
        reviewerForm: byId("reviewerForm"),
        readerIdInput: byId("readerIdInput"),
        siteCodeInput: byId("siteCodeInput"),
        reviewersDescription: byId("reviewersDescription"),
        fullNameField: byId("fullNameField"),
        fullNameInput: byId("fullNameInput"),
        addReviewerBtn: byId("addReviewerBtn"),
        reviewerStatus: byId("reviewerStatus"),
        reviewerTokenPanel: byId("reviewerTokenPanel"),
        reviewerTokenHeading: byId("reviewerTokenHeading"),
        reviewerTokenDescription: byId("reviewerTokenDescription"),
        newReviewerToken: byId("newReviewerToken"),
        copyReviewerTokenBtn: byId("copyReviewerTokenBtn"),
        dismissReviewerTokenBtn: byId("dismissReviewerTokenBtn"),
        copyTokenStatus: byId("copyTokenStatus"),
        reviewerLoginEmailWrap: byId("reviewerLoginEmailWrap"),
        reviewerLoginEmail: byId("reviewerLoginEmail"),
        reviewerInstallLinkWrap: byId("reviewerInstallLinkWrap"),
        reviewerInstallLink: byId("reviewerInstallLink"),
        copyReviewerLinkBtn: byId("copyReviewerLinkBtn"),
        copyLinkStatus: byId("copyLinkStatus"),
        refreshReviewersBtn: byId("refreshReviewersBtn"),
        reviewersTableWrap: byId("reviewersTableWrap"),
        batchConfig: byId("batchConfig"),
        batchStudyStatus: byId("batchStudyStatus"),
        loadBatchExampleBtn: byId("loadBatchExampleBtn"),
        previewBatchBtn: byId("previewBatchBtn"),
        generateBatchBtn: byId("generateBatchBtn"),
        batchPreviewStatus: byId("batchPreviewStatus"),
        batchPreviewContent: byId("batchPreviewContent"),
        batchesStatus: byId("batchesStatus"),
        refreshBatchesBtn: byId("refreshBatchesBtn"),
        batchesList: byId("batchesList"),
        exportHeading: byId("exportHeading"),
        fixtureExportGuidance: byId("fixtureExportGuidance"),
        productionExport: byId("productionExport"),
        exportScopeSelect: byId("exportScopeSelect"),
        downloadExportBtn: byId("downloadExportBtn"),
        exportStatus: byId("exportStatus"),
        exportSummary: byId("exportSummary"),
      };


      function h(tag, props) {
        const node = document.createElement(tag);
        if (props) {
          for (const key of Object.keys(props)) {
            const value = props[key];
            if (value === undefined || value === null || value === false) {
              continue;
            }
            if (key === "text") {
              node.textContent = String(value);
            } else if (key === "className") {
              node.className = String(value);
            } else if (
              key === "checked" ||
              key === "disabled" ||
              key === "hidden" ||
              key === "multiple" ||
              key === "readOnly"
            ) {
              node[key] = Boolean(value);
            } else if (key === "value") {
              node.value = String(value);
            } else if (key === "on") {
              for (const evName of Object.keys(value)) {
                node.addEventListener(evName, value[evName]);
              }
            } else if (value === true) {
              node.setAttribute(key, "");
            } else {
              node.setAttribute(key, String(value));
            }
          }
        }
        for (let i = 2; i < arguments.length; i += 1) {
          const child = arguments[i];
          if (child === null || child === undefined) {
            continue;
          }
          if (Array.isArray(child)) {
            for (const nested of child) {
              if (nested !== null && nested !== undefined) {
                node.append(
                  nested instanceof Node
                    ? nested
                    : document.createTextNode(String(nested))
                );
              }
            }
          } else {
            node.append(
              child instanceof Node ? child : document.createTextNode(String(child))
            );
          }
        }
        return node;
      }

      function clearNode(node) {
        if (!node) {
          return;
        }
        while (node.firstChild) {
          node.removeChild(node.firstChild);
        }
      }

      // Production/fixture template selection happens BEFORE interpolation so
      // interpolated IDs/names are never rewritten by copy replacement. Only
      // fixed template copy is mode-aware; inserted values are appended as-is.
      function modeAwareCopy(fixtureTemplate, productionTemplate, values) {
        const template =
          state.mode === "supabase" ? productionTemplate : fixtureTemplate;
        if (typeof template !== "string") {
          return "";
        }
        if (!isPlainObject(values)) {
          return template;
        }
        return template.replace(/\{([A-Za-z0-9_]+)\}/g, function (match, key) {
          return Object.prototype.hasOwnProperty.call(values, key)
            ? String(values[key])
            : match;
        });
      }

      function setLiveAnnouncement(message) {
        const live = byId("liveRegion");
        if (live) {
          live.textContent = message;
        }
      }

      function setStatus(node, message, kind, options) {
        if (!node) {
          return;
        }
        node.textContent = message || "";
        node.className =
          "status" +
          (kind === "ok"
            ? " status-ok"
            : kind === "error"
              ? " status-error"
              : kind === "info"
                ? " status-info"
                : "");
        // FS38-15: background refresh/readiness updates can still update their
        // visible status text but must not replace a pending import result in
        // the single shared #liveRegion. Callers opt out only for those
        // post-import refreshes.
        if (message && !(options && options.announce === false)) {
          setLiveAnnouncement(message);
        }
      }

      function kvTable(obj, emptyText) {
        const table = h("table", { className: "kv-table" });
        const tbody = h("tbody", {});
        const entries =
          isPlainObject(obj) && Object.keys(obj).length
            ? Object.keys(obj).map(function (k) {
                return [k, obj[k]];
              })
            : [];
        if (!entries.length) {
          table.append(
            h("tbody", {}, h("tr", {}, h("td", { className: "muted", text: emptyText || "none" })))
          );
          return table;
        }
        for (const entry of entries) {
          const key = entry[0];
          let val = entry[1];
          if (isPlainObject(val) || Array.isArray(val)) {
            try {
              val = JSON.stringify(val);
            } catch (err) {
              val = String(val);
            }
          } else if (val === null || val === undefined) {
            val = "none";
          } else {
            val = String(val);
          }
          tbody.append(
            h(
              "tr",
              {},
              h("th", { scope: "row", text: String(key) }),
              h("td", { className: "cell-wrap", text: val })
            )
          );
        }
        table.append(tbody);
        return table;
      }

      function metricCard(label, value) {
        let display = value;
        if (display === null || display === undefined) {
          display = "—";
        } else if (typeof display === "object") {
          display = JSON.stringify(display);
        } else {
          display = String(display);
        }
        return h(
          "div",
          { className: "metric-card" },
          h("div", { className: "metric-label", text: label }),
          h("div", { className: "metric-value", text: display })
        );
      }

      function dataBlock(title, contentNode) {
        return h(
          "div",
          { className: "data-block" },
          h("h3", { text: title }),
          contentNode
        );
      }

      function makeField(labelText, control) {
        state.fieldSeq += 1;
        if (!control.id) {
          control.id = "field-" + state.fieldSeq;
        }
        return h(
          "div",
          { className: "field" },
          h("label", { htmlFor: control.id, text: labelText }),
          control
        );
      }

      function makeSelect(options, selectedValue, id) {
        const select = h("select", {});
        if (id) {
          select.id = id;
        }
        for (const option of options) {
          if (isPlainObject(option)) {
            select.append(
              h("option", {
                value: option.value === undefined ? "" : option.value,
                text:
                  option.label === undefined
                    ? String(option.value)
                    : option.label,
              })
            );
          } else {
            select.append(h("option", { value: option, text: option }));
          }
        }
        select.value = selectedValue;
        return select;
      }

      function abortInFlight() {
        const controllers = Array.from(state.inFlightControllers);
        state.inFlightControllers.clear();
        for (const controller of controllers) {
          try {
            controller.abort();
          } catch (err) {
            // Ignore best-effort abort errors.
          }
        }
      }

      function beginSessionEpoch() {
        state.sessionEpoch += 1;
        abortInFlight();
        return state.sessionEpoch;
      }

      function productionAdminFetch(path, options) {
        const opts = options || {};
        const handle401 = opts.handle401 !== false;
        const epoch = state.sessionEpoch;
        if (!state.runtime || !state.runtime.ok) {
          return Promise.resolve({
            ok: false,
            status: 0,
            payload: null,
            network: true,
            timeout: false,
            aborted: false,
            stale: false,
          });
        }
        let controller = opts.abortController || null;
        if (!controller && typeof AbortController !== "undefined") {
          controller = new AbortController();
        }
        if (controller) {
          if (controller.signal && controller.signal.aborted) {
            return Promise.resolve({
              ok: false,
              status: 0,
              payload: null,
              network: false,
              timeout: false,
              aborted: true,
              stale: epoch !== state.sessionEpoch,
            });
          }
          state.inFlightControllers.add(controller);
        }
        function cleanup() {
          if (controller) {
            state.inFlightControllers.delete(controller);
          }
        }
        return state.runtime
          .apiRequest(path, {
            method: opts.method || "GET",
            body: opts.body,
            abortController: controller,
            timeoutMs: opts.timeoutMs,
            allowRefresh: handle401,
          })
          .then(
            function (res) {
              cleanup();
              if (epoch !== state.sessionEpoch) {
                return {
                  ok: false,
                  status: 0,
                  payload: null,
                  network: false,
                  timeout: false,
                  aborted: true,
                  stale: true,
                };
              }
              const mapped = {
                ok: !!res.ok,
                status: res.status || 0,
                payload: res.payload === undefined ? null : res.payload,
                network: !!res.network,
                timeout: !!res.timeout,
                aborted: !!res.aborted,
                staleUnauthorized: !!res.staleUnauthorized,
                stale: false,
              };
              if (
                mapped.status === 401 &&
                handle401 &&
                mapped.staleUnauthorized !== true
              ) {
                handleUnauthorized(epoch, res.authGeneration);
              }
              return mapped;
            },
            function () {
              cleanup();
              if (epoch !== state.sessionEpoch) {
                return {
                  ok: false,
                  status: 0,
                  payload: null,
                  network: false,
                  timeout: false,
                  aborted: true,
                  stale: true,
                };
              }
              return {
                ok: false,
                status: 0,
                payload: null,
                network: true,
                timeout: false,
                aborted: false,
                stale: false,
              };
            }
          );
      }

      function adminFetch(path, options) {
        if (state.mode === "supabase") {
          return productionAdminFetch(path, options);
        }
        const opts = options || {};
        const method = opts.method || "GET";
        const handle401 = opts.handle401 !== false;
        const epoch = state.sessionEpoch;
        if (!state.token) {
          return Promise.resolve({
            ok: false,
            status: 0,
            payload: null,
            network: true,
            timeout: false,
            aborted: false,
            stale: false,
          });
        }
        const headers = {
          "X-FS-Admin-Session": state.token,
          "X-FS-Client-Contract": CLIENT_CONTRACT,
          Accept: "application/json",
        };
        const request = {
          method: method,
          headers: headers,
          credentials: "omit",
          cache: "no-store",
        };
        if (opts.body !== undefined && opts.body !== null) {
          headers["Content-Type"] = "application/json";
          request.body = JSON.stringify(opts.body);
        }
        let controller = null;
        let timer = null;
        let timedOut = false;
        if (opts.abortController) {
          controller = opts.abortController;
        } else if (typeof AbortController !== "undefined") {
          controller = new AbortController();
        }
        if (controller) {
          if (controller.signal.aborted) {
            return Promise.resolve({
              ok: false,
              status: 0,
              payload: null,
              network: false,
              timeout: false,
              aborted: true,
              stale: epoch !== state.sessionEpoch,
            });
          }
          request.signal = controller.signal;
          state.inFlightControllers.add(controller);
          timer = setTimeout(function () {
            timedOut = true;
            try {
              controller.abort();
            } catch (err) {
              // Ignore best-effort abort errors.
            }
          }, opts.timeoutMs || 120000);
        }
        function finish(result) {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (controller) {
            state.inFlightControllers.delete(controller);
          }
          return result;
        }
        return fetch(path, request)
          .then(function (response) {
            return response.text().then(function (text) {
              if (epoch !== state.sessionEpoch) {
                return {
                  ok: false,
                  status: 0,
                  payload: null,
                  network: false,
                  timeout: false,
                  aborted: true,
                  stale: true,
                };
              }
              let payload = null;
              try {
                payload = text ? JSON.parse(text) : null;
              } catch (err) {
                payload = null;
              }
              if (response.status === 401 && handle401) {
                handleUnauthorized(epoch);
                return {
                  ok: false,
                  status: 401,
                  payload: payload,
                  network: false,
                  timeout: false,
                  aborted: false,
                  stale: false,
                };
              }
              return {
                ok: response.ok,
                status: response.status,
                payload: payload,
                network: false,
                timeout: false,
                aborted: false,
                stale: false,
              };
            });
          })
          .catch(function () {
            if (epoch !== state.sessionEpoch) {
              return {
                ok: false,
                status: 0,
                payload: null,
                network: false,
                timeout: false,
                aborted: true,
                stale: true,
              };
            }
            if (timedOut) {
              return {
                ok: false,
                status: 0,
                payload: null,
                network: true,
                timeout: true,
                aborted: true,
                stale: false,
              };
            }
            const wasAborted = Boolean(
              controller && controller.signal && controller.signal.aborted
            );
            return {
              ok: false,
              status: 0,
              payload: null,
              network: !wasAborted,
              timeout: false,
              aborted: wasAborted,
              stale: false,
            };
          })
          .then(finish);
      }

      function resultIsStale(result, epoch) {
        return (
          !result ||
          result.stale === true ||
          (epoch !== undefined && epoch !== state.sessionEpoch)
        );
      }

      function handleUnauthorized(expectedEpoch, authGeneration) {
        if (expectedEpoch !== undefined && expectedEpoch !== state.sessionEpoch) {
          return false;
        }
        if (state.mode === "supabase") {
          let cleared = true;
          if (
            state.runtime &&
            typeof state.runtime.clearSessionIfGeneration === "function"
          ) {
            cleared = state.runtime.clearSessionIfGeneration(authGeneration);
          } else if (
            state.runtime &&
            typeof state.runtime.clearSession === "function"
          ) {
            state.runtime.clearSession();
          }
          if (!cleared) {
            // Stale 401: a newer same-subject session (e.g. rotated R2) is
            // still valid; preserve it and the signed-in console.
            return false;
          }
          beginSessionEpoch();
          state.token = "";
          state.pendingOneTimeToken = "";
          state.sessionActive = false;
          clearConsoleData();
          showSession(
            "Session expired or not authorized. Sign in again with an authorized admin account.",
            "error"
          );
          return true;
        }
        beginSessionEpoch();
        state.token = "";
        state.pendingOneTimeToken = "";
        clearConsoleData();
        showSession(
          "Session rejected (401). The synthetic admin token was cleared from memory.",
          "error"
        );
        return true;
      }

      function failureMessage(result) {
        if (result.network || result.timeout) {
          return state.mode === "supabase"
            ? "Service unavailable. Nothing was confirmed; try again."
            : "Synthetic backend unavailable on loopback. Nothing was confirmed; try again.";
        }
        return describeApiError(result.status, result.payload, state.mode).message;
      }

      function collectInFlightMutations() {
        const mutations = [];
        if (state.importBusy === true) {
          mutations.push({
            label: "library import",
            recheck: "check library inventory and encounters",
          });
        }
        if (state.settingsSaveInFlight === true) {
          mutations.push({
            label: "recommended daily-goal save",
            recheck: "recheck study settings and the daily goal",
          });
        }
        if (state.encounterActionBusy === true) {
          mutations.push({
            label: "encounter status change",
            recheck: "recheck library encounter status",
          });
        }
        if (state.encounterUpdateInFlight === true) {
          mutations.push({
            label: "encounter update",
            recheck: "recheck library encounter details",
          });
        }
        if (state.credentialMutations && state.credentialMutations.size > 0) {
          let hasDeactivate = false;
          let hasOtherCredential = false;
          state.credentialMutations.forEach(function (token) {
            if (
              typeof token === "string" &&
              token.indexOf("reviewer-deactivate:") === 0
            ) {
              hasDeactivate = true;
            } else {
              hasOtherCredential = true;
            }
          });
          if (hasDeactivate) {
            mutations.push({
              label: "reviewer deactivation",
              recheck: "recheck reviewer active status",
            });
          }
          if (hasOtherCredential) {
            mutations.push({
              label: "reviewer credential request",
              recheck: "recheck reviewers and credentials",
            });
          }
        }
        if (state.generateInFlight === true) {
          mutations.push({
            label: "batch generation",
            recheck: "check existing batches",
          });
        }
        return mutations;
      }

      function summarizeMutations(mutations) {
        return {
          labels: mutations
            .map(function (item) {
              return item.label;
            })
            .join(", "),
          rechecks: mutations
            .map(function (item) {
              return item.recheck;
            })
            .join("; "),
        };
      }

      function handleRuntimeSessionChange(change) {
        if (state.mode !== "supabase") {
          return;
        }
        const type =
          change && typeof change.type === "string" ? change.type : "";
        const identityChanged = Boolean(
          change &&
            (change.identityChanged === true ||
              type === "identity_changed" ||
              type === "identity")
        );
        if (type !== "signed_out" && !identityChanged) {
          // Same-subject session_updated refreshes: preserve current UI/data.
          return;
        }
        const mutations = collectInFlightMutations();
        const summary = summarizeMutations(mutations);
        const mutationNote =
          mutations.length > 0
            ? " In-flight " +
              summary.labels +
              (mutations.length === 1 ? " was" : " were") +
              " aborted; outcome uncertain: after signing in, " +
              summary.rechecks +
              " before retrying; do not blindly resubmit."
            : "";
        state.pendingOneTimeToken = "";
        beginSessionEpoch();
        state.sessionActive = false;
        clearConsoleData();
        const baseMessage =
          type === "signed_out"
            ? "Session signed out in another tab. Sign in again."
            : "Session identity changed in another tab. Sign in again.";
        showSession(
          baseMessage + mutationNote,
          mutations.length > 0 ? "error" : "info"
        );
      }

      function confirmAction(message) {
        if (
          typeof window !== "undefined" &&
          window &&
          typeof window.confirm === "function"
        ) {
          return window.confirm(message) === true;
        }
        return true;
      }

      function beginCredentialMutation(label) {
        state.mutationSeq += 1;
        const token = String(label) + ":" + state.mutationSeq;
        state.credentialMutations.add(token);
        return token;
      }

      function endCredentialMutation(token) {
        if (token) {
          state.credentialMutations.delete(token);
        }
      }

      function showSession(message, kind) {
        els.consoleView.hidden = true;
        els.disconnectBtn.hidden = true;
        els.sessionView.hidden = false;
        if (state.mode === "supabase") {
          // Drop staff-only announcements before announcing any sign-in guidance.
          setLiveAnnouncement("");
          els.adminPassword.value = "";
          setStatus(els.prodLoginStatus, message || "", kind || "");
          return;
        }
        els.adminToken.value = "";
        setStatus(els.sessionStatus, message || "", kind || "");
      }

      function clearConsoleData() {
        clearNode(els.inventoryContent);
        setStatus(els.inventoryStatus, "", "");
        clearNode(els.settingsStudySummary);
        clearNode(els.settingsVersionSummary);
        clearNode(els.settingsWindowsSummary);
        clearNode(els.settingsResolvedSummary);
        setStatus(els.settingsStatus, "", "");
        els.settingsPilotBadge.hidden = true;
        els.settingsPilotBadge.textContent = "";
        els.dailyGoalInput.value = "";
        els.saveDailyGoalBtn.disabled = false;
        state.settingsSaveInFlight = false;
        clearNode(els.progressContent);
        setStatus(els.progressStatus, "", "");
        clearNode(els.encountersTableWrap);
        setStatus(els.encountersStatus, "", "");
        clearNode(els.reviewersTableWrap);
        setStatus(els.reviewerStatus, "", "");
        clearNode(els.batchesList);
        setStatus(els.batchesStatus, "", "");
        clearNode(els.batchPreviewContent);
        setStatus(els.batchPreviewStatus, "", "");
        clearNode(els.importResultContent);
        setStatus(els.importStatus, "", "");
        clearNode(els.duplicateList);
        els.duplicateSummary.textContent = "";
        els.duplicatePanel.hidden = true;
        els.duplicateAck.checked = false;
        els.duplicateResubmitBtn.disabled = true;
        state.importSeq += 1;
        state.importBusy = false;
        state.pendingDuplicateManifest = null;
        state.lastImportPreflight = "";
        resetImportFilesAndFields();
        setStatus(els.importStatus, "", "");
        updateDuplicateResubmitState();
        state.previewSeq += 1;
        if (state.previewController) {
          try {
            state.previewController.abort();
          } catch (err) {
            // Ignore best-effort abort errors.
          }
        }
        state.previewController = null;
        state.previewInFlight = false;
        state.generateInFlight = false;
        state.batchPreview = null;
        state.batchResultShown = false;
        state.batchConfigChangedDuringGenerate = false;
        els.batchConfig.value = "";
        updateBatchButtons();
        els.reviewerTokenPanel.hidden = true;
        els.newReviewerToken.textContent = "";
        setStatus(els.copyTokenStatus, "", "");
        state.pendingOneTimeToken = "";
        els.readerIdInput.value = "";
        els.siteCodeInput.value = "S01";
        els.fullNameInput.value = "";
        els.addReviewerBtn.disabled = false;
        state.connectInFlight = false;
        els.connectBtn.disabled = false;
        els.prodLoginBtn.disabled = false;
        state.authBusy = false;
        state.encounters.items = [];
        state.encounters.page = 0;
        state.encounters.search = "";
        state.encounters.sortKey = "patient";
        state.encounters.sortDir = "asc";
        state.encounters.editingCode = null;
        state.encounterActionBusy = false;
        state.encounterUpdateInFlight = false;
        els.encSearchInput.value = "";
        els.encSortSelect.value = "patient";
        els.encSortDirBtn.textContent = "Ascending";
        els.encEditSaveBtn.disabled = false;
        els.encounterEditPanel.hidden = true;
        els.encEditEncounterCode.textContent = "";
        els.encEditVisitLabel.value = "";
        els.encEditVisitIndex.value = "";
        els.encEditPostopInput.value = "";
        els.encEditHealingSelect.value = "unspecified";
        els.encEditMetadataInput.value = "";
        setStatus(els.encEditStatus, "", "");
        els.encPrevBtn.disabled = true;
        els.encNextBtn.disabled = true;
        els.encPageLabel.textContent = "";
        state.reviewers = [];
        state.progress = [];
        state.settingsPayload = null;
        state.settingsStudy = null;
        state.exportScopeTouched = false;
        state.credentialMutations = new Set();
        els.exportScopeSelect.value = "pilot";
        els.downloadExportBtn.disabled = false;
        setStatus(els.exportStatus, "", "");
        clearNode(els.exportSummary);
        els.studyStatusPill.hidden = true;
        els.studyStatusPill.textContent = "";
        els.reviewerLoginEmailWrap.hidden = true;
        els.reviewerLoginEmail.textContent = "";
        els.reviewerInstallLinkWrap.hidden = true;
        els.reviewerInstallLink.textContent = "";
        setStatus(els.copyLinkStatus, "", "");
        state.loaded = {
          inventory: false,
          encounters: false,
          reviewers: false,
          batches: false,
          settings: false,
          progress: false,
        };
      }

      function disconnect() {
        if (state.mode === "supabase") {
          const mutations = collectInFlightMutations();
          const summary = summarizeMutations(mutations);
          if (mutations.length > 0) {
            const proceed = confirmAction(
              "Sign out while " +
                summary.labels +
                " " +
                (mutations.length === 1 ? "is" : "are") +
                " in flight? The request will be aborted and its outcome may be uncertain. After signing in, " +
                summary.rechecks +
                " before retrying."
            );
            if (!proceed) {
              return;
            }
          }
          let guidance = "";
          if (mutations.length > 0) {
            guidance =
              "Signed out during in-flight " +
              summary.labels +
              ". Outcome uncertain: after signing in, " +
              summary.rechecks +
              " before retrying; do not blindly resubmit.";
          }
          state.pendingOneTimeToken = "";
          beginSessionEpoch();
          state.sessionActive = false;
          clearConsoleData();
          showSession(guidance, guidance ? "error" : "");
          if (state.runtime && typeof state.runtime.signOut === "function") {
            state.runtime.signOut().catch(function () {});
          }
          return;
        }
        beginSessionEpoch();
        state.token = "";
        state.pendingOneTimeToken = "";
        clearConsoleData();
        showSession(
          "Disconnected. Synthetic admin token cleared from memory.",
          "info"
        );
      }

      function loadDashboardSections() {
        loadSettings();
        loadProgress();
        loadRevised();
        loadEncounters();
        loadReviewers();
        loadBatches();
      }

      // -- Inventory ------------------------------------------------------
      function renderInventory(inv) {
        clearNode(els.inventoryContent);
        const metrics = h("div", { className: "metrics-grid" });
        metrics.append(
          metricCard("Eligible pairs", inv.eligible_pairs),
          metricCard("Available pairs", inv.available_pairs),
          metricCard("Available encounters", inv.available_encounters),
          metricCard("Available unassigned encounters", inv.available_unassigned_encounters),
          metricCard("Total pairs", inv.total_pairs),
          metricCard("Total encounters", inv.total_encounters),
          metricCard("Unique patients", inv.unique_patients),
          metricCard("Import batches", inv.import_batches),
          metricCard("Projection assets (total)", isPlainObject(inv.projection_asset_counts) ? inv.projection_asset_counts.total : null),
          metricCard("Staged encounters", inv.staged_encounters),
          metricCard("Retired encounters", inv.retired_encounters)
        );

        const grid = h("div", { className: "data-grid" });
        grid.append(
          dataBlock(
            "Available pairs / encounters",
            kvTable(
              {
                eligible_pairs: inv.eligible_pairs,
                available_pairs: inv.available_pairs,
                available_encounters: inv.available_encounters,
                available_unassigned_encounters: inv.available_unassigned_encounters,
                projection_asset_counts: inv.projection_asset_counts,
              },
              "none"
            )
          ),
          dataBlock(
            "Status counts",
            kvTable(inv.counts_by_status, "none")
          ),
          dataBlock(
            "Longitudinal trajectory counts (metadata only)",
            kvTable(inv.trajectory_counts, "none")
          ),
          dataBlock("Counts by visit label", kvTable(inv.by_visit_label, "none")),
          dataBlock("Counts by visit index", kvTable(inv.by_visit_index, "none")),
          dataBlock("Counts by healing window", kvTable(inv.by_healing_window, "none"))
        );

        const dup = isPlainObject(inv.duplicate_flags) ? inv.duplicate_flags : {};
        const dupWrap = h("div", {});
        const hasDup = dup.has_duplicates === true;
        dupWrap.append(
          h(
            "p",
            {},
            h("span", {
              className: "badge " + (hasDup ? "badge-danger" : "badge-ok"),
              text: hasDup ? "duplicates flagged" : "no duplicate flags",
            })
          ),
          kvTable(
            {
              duplicate_projection_sha_groups: dup.duplicate_projection_sha_groups,
              duplicate_projection_asset_count: dup.duplicate_projection_asset_count,
              duplicate_pair_sha_groups: dup.duplicate_pair_sha_groups,
              duplicate_pair_count: dup.duplicate_pair_count,
              duplicate_encounter_codes: Array.isArray(dup.duplicate_encounter_codes)
                ? dup.duplicate_encounter_codes
                : [],
            },
            "none"
          )
        );
        if (Array.isArray(dup.duplicate_projection_groups) && dup.duplicate_projection_groups.length) {
          const details = h("details", {});
          details.append(
            h("summary", { text: "Duplicate projection SHA groups" }),
            h("pre", {
              className: "json-view",
              text: JSON.stringify(dup.duplicate_projection_groups, null, 2),
            })
          );
          dupWrap.append(details);
        }
        if (Array.isArray(dup.duplicate_pair_groups) && dup.duplicate_pair_groups.length) {
          const details = h("details", {});
          details.append(
            h("summary", { text: "Duplicate pair SHA groups" }),
            h("pre", {
              className: "json-view",
              text: JSON.stringify(dup.duplicate_pair_groups, null, 2),
            })
          );
          dupWrap.append(details);
        }
        grid.append(dataBlock("Duplicate flags", dupWrap));

        els.inventoryContent.append(metrics, grid);
      }

      function loadInventory(prefetched, options) {
        const epoch = state.sessionEpoch;
        const announce = !(options && options.announce === false);
        if (!(options && options.skipBatchInvalidation === true)) {
          invalidateBatchAfterLibraryChange(
            "Inventory refreshed — preview invalidated; run Preview again before generating."
          );
        }
        setStatus(els.inventoryStatus, "Loading inventory…", "info", {
          announce: announce,
        });
        const promise = prefetched
          ? Promise.resolve({ ok: true, status: 200, payload: prefetched, network: false })
          : adminFetch("/api/admin/library/inventory");
        return promise.then(function (result) {
          if (resultIsStale(result, epoch) || result.status === 401) {
            return;
          }
          if (!result.ok || !isPlainObject(result.payload)) {
            setStatus(
              els.inventoryStatus,
              failureMessage(result),
              "error",
              { announce: announce }
            );
            return;
          }
          state.loaded.inventory = true;
          renderInventory(result.payload);
          setStatus(
            els.inventoryStatus,
            modeAwareCopy(
              "Inventory loaded from synthetic backend (not approved eligibility or enrollment rules).",
              "Inventory loaded from admin API (not approved eligibility or enrollment rules)."
            ),
            "ok",
            { announce: announce }
          );
        });
      }

      // -- Study settings / daily goal -----------------------------------
      function updateStudyStatus() {
        const payload = state.settingsPayload;
        const study =
          isPlainObject(payload) && isPlainObject(payload.study)
            ? payload.study
            : null;
        const version =
          isPlainObject(payload) && isPlainObject(payload.study_version)
            ? payload.study_version
            : null;
        const versionState =
          version && typeof version.state === "string"
            ? version.state.toLowerCase()
            : "";
        const isPilot = Boolean(
          (study && study.is_pilot === true) ||
            versionState === "pilot" ||
            versionState === "pilot_only"
        );
        const studyCode =
          study && typeof study.study_code === "string" && study.study_code
            ? study.study_code
            : study && typeof study.study_id === "string" && study.study_id
              ? study.study_id
              : "";
        if (study || version) {
          els.studyStatusPill.hidden = false;
          els.studyStatusPill.textContent =
            (isPilot ? "PILOT" : "STUDY") +
            (studyCode ? " · " + studyCode : "");
          els.studyStatusPill.className =
            "pill pill-study" + (isPilot ? " pill-pilot" : "");
          els.settingsPilotBadge.hidden = false;
          els.settingsPilotBadge.textContent = isPilot ? "PILOT" : "FORMAL";
          els.settingsPilotBadge.className =
            "badge " + (isPilot ? "badge-warn" : "badge-ok");
        } else {
          els.studyStatusPill.hidden = true;
          els.studyStatusPill.textContent = "";
          els.studyStatusPill.className = "pill pill-study";
          els.settingsPilotBadge.hidden = true;
          els.settingsPilotBadge.textContent = "";
        }
        if (!state.exportScopeTouched) {
          els.exportScopeSelect.value = isPilot ? "pilot" : "formal";
        }
        let statusText = modeAwareCopy(
          "Study metadata unavailable; the fixture backend exposes daily_goal only. Frozen Arm B window/session settings are PROVISIONAL and not approved.",
          "Study metadata unavailable; settings do not include study/version details. Frozen Arm B window/session settings are PROVISIONAL and not approved."
        );
        if (study || version) {
          const parts = [];
          parts.push(
            "Study " +
              (studyCode || "(unknown code)") +
              " · " +
              (isPilot ? "PILOT" : "formal study")
          );
          if (version && version.study_version !== undefined) {
            parts.push("study version " + String(version.study_version));
          }
          if (version && version.state !== undefined) {
            parts.push("state " + String(version.state));
          }
          statusText =
            parts.join(" · ") +
            ". Frozen Arm B window/session settings are PROVISIONAL and not approved; each generated batch freezes its resolved eligibility config/hash.";
        }
        els.batchStudyStatus.textContent = statusText;
      }

      function renderSettings(payload) {
        clearNode(els.settingsStudySummary);
        clearNode(els.settingsVersionSummary);
        clearNode(els.settingsWindowsSummary);
        clearNode(els.settingsResolvedSummary);
        state.settingsPayload = isPlainObject(payload) ? payload : {};
        state.loaded.settings = true;
        const data = state.settingsPayload;
        const study = isPlainObject(data.study) ? data.study : null;
        const version = isPlainObject(data.study_version)
          ? data.study_version
          : null;
        const settings = isPlainObject(data.settings) ? data.settings : null;
        updateStudyStatus();
        if (study) {
          els.settingsStudySummary.append(
            dataBlock(
              "Study",
              kvTable(
                {
                  study_id: study.study_id,
                  study_code: study.study_code,
                  title: study.title,
                  is_pilot: study.is_pilot,
                },
                "none"
              )
            )
          );
        } else {
          els.settingsStudySummary.append(
            dataBlock(
              "Study",
              h("div", {}, h("p", {
                className: "muted small",
                text: modeAwareCopy(
                  "Study metadata is not returned by the fixture backend.",
                  "Study metadata is not included in the settings response."
                ),
              }), kvTable({ daily_goal: data.daily_goal }, "none"))
            )
          );
        }
        if (version) {
          els.settingsVersionSummary.append(
            dataBlock(
              "Study version",
              kvTable(
                {
                  study_version: version.study_version,
                  state: version.state,
                  protocol_version: version.protocol_version,
                  app_version: version.app_version,
                  randomization_version: version.randomization_version,
                },
                "none"
              )
            )
          );
        } else {
          els.settingsVersionSummary.append(
            dataBlock(
              "Study version",
              h("p", {
                className: "muted small",
                text: modeAwareCopy(
                  "Study/version metadata is not returned by this backend.",
                  "Study/version metadata is not included in the settings response."
                ),
              })
            )
          );
        }
        const summary = {};
        if (data.settings_version !== undefined) {
          summary.settings_version = data.settings_version;
        }
        if (data.daily_goal !== undefined) {
          summary.daily_goal = data.daily_goal;
        }
        if (settings) {
          if (settings.session_gap_seconds !== undefined) {
            summary.session_gap_seconds = settings.session_gap_seconds;
          }
          if (settings.allowed_conditions !== undefined) {
            summary.allowed_conditions = settings.allowed_conditions;
          }
          if (settings.windows !== undefined) {
            summary.windows = settings.windows;
          }
        }
        els.settingsWindowsSummary.append(
          dataBlock(
            "Settings and windows (read-only)",
            Object.keys(summary).length
              ? kvTable(summary, "none")
              : h("p", {
                  className: "muted small",
                  text: modeAwareCopy(
                    "Window/session settings are not returned by this backend.",
                    "Window/session settings are not included in the settings response."
                  ),
                })
          )
        );
        if (data.resolved_config !== undefined) {
          let resolvedText = "";
          try {
            resolvedText = JSON.stringify(data.resolved_config, null, 2);
          } catch (err) {
            resolvedText = String(data.resolved_config);
          }
          els.settingsResolvedSummary.append(
            dataBlock(
              "Resolved config (read-only)",
              h("pre", { className: "json-view", text: resolvedText })
            )
          );
        }
        const goalCandidate =
          typeof data.daily_goal === "number"
            ? data.daily_goal
            : settings && typeof settings.daily_goal === "number"
              ? settings.daily_goal
              : null;
        els.dailyGoalInput.value =
          goalCandidate === null ? "" : String(goalCandidate);
        els.saveDailyGoalBtn.disabled = false;
        setStatus(
          els.settingsStatus,
          "Settings loaded. Recommended daily goal is a recommendation, not a cap.",
          "ok"
        );
      }

      function loadSettings() {
        const epoch = state.sessionEpoch;
        setStatus(els.settingsStatus, "Loading study settings…", "info");
        return adminFetch("/api/admin/settings").then(function (result) {
          if (resultIsStale(result, epoch) || result.status === 401) {
            return;
          }
          if (!result.ok || !isPlainObject(result.payload)) {
            setStatus(els.settingsStatus, failureMessage(result), "error");
            return;
          }
          renderSettings(result.payload);
        });
      }

      function saveDailyGoal(event) {
        if (event) {
          event.preventDefault();
        }
        const epoch = state.sessionEpoch;
        const parsed = parseDailyGoalInput(els.dailyGoalInput.value);
        if (!parsed.ok) {
          setStatus(els.settingsStatus, parsed.error, "error");
          return;
        }
        els.saveDailyGoalBtn.disabled = true;
        state.settingsSaveInFlight = true;
        setStatus(els.settingsStatus, "Saving recommended daily goal…", "info");
        adminFetch("/api/admin/settings", {
          method: "POST",
          body: { daily_goal: parsed.value },
        }).then(function (result) {
          state.settingsSaveInFlight = false;
          if (resultIsStale(result, epoch) || result.status === 401) {
            return;
          }
          els.saveDailyGoalBtn.disabled = false;
          if (!result.ok || !isPlainObject(result.payload)) {
            setStatus(els.settingsStatus, failureMessage(result), "error");
            return;
          }
          let merged;
          if (result.payload.study || result.payload.settings) {
            merged = result.payload;
          } else {
            merged = Object.assign(
              {},
              isPlainObject(state.settingsPayload)
                ? state.settingsPayload
                : {},
              result.payload
            );
          }
          renderSettings(merged);
          setStatus(
            els.settingsStatus,
            "Recommended daily goal saved (" +
              String(parsed.value) +
              "). This is a recommendation, not a cap.",
            "ok"
          );
        });
      }

      // -- Reviewer progress ---------------------------------------------
      function renderProgress(payload) {
        clearNode(els.progressContent);
        state.progress = Array.isArray(payload.reviewers)
          ? payload.reviewers
          : [];
        state.loaded.progress = true;
        if (isPlainObject(payload.study)) {
          const study = payload.study;
          els.progressContent.append(
            h("p", {
              className: "muted small",
              text:
                "Study: " +
                String(study.study_code ?? study.study_id ?? "unknown") +
                (study.is_pilot === true ? " (PILOT)" : ""),
            })
          );
        }
        if (!state.progress.length) {
          els.progressContent.append(
            h("div", {
              className: "empty-note",
              text: "No reviewer progress rows returned.",
            })
          );
          return;
        }
        const table = h("table", { className: "data-table" });
        const thead = h("thead", {});
        const headRow = h("tr", {});
        for (const label of [
          "Reader ID",
          "Display name",
          "Site",
          "Active",
          "Assigned",
          "Completed",
          "Remaining",
          "Completed today",
          "Future scheduled",
          "Available now",
          "Daily goal",
          "Last activity",
        ]) {
          headRow.append(h("th", { scope: "col", text: label }));
        }
        thead.append(headRow);
        const tbody = h("tbody", {});
        function display(value) {
          return value === null || value === undefined ? "—" : String(value);
        }
        for (const rowData of state.progress) {
          const reviewer = isPlainObject(rowData) ? rowData : {};
          const active = reviewer.active === true;
          const availableNow =
            reviewer.available_now === true
              ? "yes"
              : reviewer.available_now === false
                ? "no"
                : "—";
          tbody.append(
            h(
              "tr",
              {},
              h("td", { className: "cell-wrap", text: display(reviewer.reader_id) }),
              h("td", { className: "cell-wrap", text: display(reviewer.full_name) }),
              h("td", { text: display(reviewer.site_code) }),
              h(
                "td",
                {},
                h("span", {
                  className: "badge " + (active ? "badge-ok" : "badge-warn"),
                  text: active ? "active" : "inactive",
                })
              ),
              h("td", { text: display(reviewer.assigned) }),
              h("td", { text: display(reviewer.completed) }),
              h("td", { text: display(reviewer.remaining) }),
              h("td", { text: display(reviewer.completed_today) }),
              h("td", { text: display(reviewer.future_scheduled_tasks) }),
              h("td", { text: availableNow }),
              h("td", { text: display(reviewer.daily_goal) }),
              h("td", { className: "cell-wrap", text: display(reviewer.last_activity_at) })
            )
          );
        }
        table.append(thead, tbody);
        els.progressContent.append(table);
      }

      function loadProgress() {
        const epoch = state.sessionEpoch;
        setStatus(els.progressStatus, "Loading reviewer progress…", "info");
        return adminFetch("/api/admin/reviewers/progress").then(function (result) {
          if (resultIsStale(result, epoch) || result.status === 401) {
            return;
          }
          if (
            !result.ok ||
            !isPlainObject(result.payload) ||
            !Array.isArray(result.payload.reviewers)
          ) {
            if (state.mode === "fixture" && result.status === 404) {
              clearNode(els.progressContent);
              setStatus(
                els.progressStatus,
                "Progress monitoring is not available from the fixture backend (endpoint not implemented in fixture mode).",
                "error"
              );
              return;
            }
            setStatus(els.progressStatus, failureMessage(result), "error");
            return;
          }
          renderProgress(result.payload);
          setStatus(
            els.progressStatus,
            "Loaded " + state.progress.length + " reviewer progress row(s) (counts only; no scores or rankings).",
            "ok"
          );
        });
      }

      // -- Revised study v2 (research_v2) ---------------------------------
      function revisedCell(value) {
        if (value === null || value === undefined) return "—";
        return String(value);
      }

      function revisedTable(headers, rows) {
        const table = document.createElement("table");
        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        headers.forEach(function (h) {
          const th = document.createElement("th");
          th.textContent = h;
          headRow.append(th);
        });
        thead.append(headRow);
        table.append(thead);
        const tbody = document.createElement("tbody");
        rows.forEach(function (row) {
          const tr = document.createElement("tr");
          row.forEach(function (cell) {
            const td = document.createElement("td");
            td.textContent = revisedCell(cell);
            tr.append(td);
          });
          tbody.append(tr);
        });
        table.append(tbody);
        return table;
      }

      function renderRevised(snapshot, progress) {
        clearNode(els.revisedContent);
        if (isPlainObject(snapshot)) {
          els.revisedContent.append(revisedTable(
            ["A1 matched", "A2 matched", "A3 matched", "Reliability", "Patients", "Pairs", "Reviewers", "Complete seq", "Incomplete seq", "AP-first", "Lateral-first", "Reserve used", "Reserve left"],
            [[
              snapshot.a1ComparisonsCompleted, snapshot.a2ComparisonsCompleted,
              snapshot.a3ComparisonsCompleted, snapshot.reliabilityComparisonsCompleted,
              snapshot.uniquePatients, snapshot.uniqueRadiographPairs, snapshot.uniqueReviewers,
              snapshot.completeSequences, snapshot.incompleteSequences,
              snapshot.apFirstAssignments, snapshot.lateralFirstAssignments,
              snapshot.reserveConsumed, snapshot.reserveRemaining
            ]]
          ));
          const meta = document.createElement("p");
          meta.className = "muted";
          meta.textContent = "Snapshot " + (snapshot.generatedAt || "") + " · sha256 " +
            String(snapshot.snapshotSha256 || "").slice(0, 16) +
            "… (reproducible; collection continues).";
          els.revisedContent.append(meta);
        }
        const reviewers = isPlainObject(progress) && Array.isArray(progress.reviewers) ? progress.reviewers : [];
        if (!reviewers.length) return;
        els.revisedContent.append(revisedTable(
          ["Reviewer", "Primary", "Additional", "Primary tasks", "Matched done", "Reliability done", "Reserve used", "Reserve left", "Feasible"],
          reviewers.map(function (r) {
            return [
              r.pseudonymousCode, r.primaryAssignments, r.additionalAssignments,
              r.primaryTasksCompleted + "/" + r.primaryTasksAssigned,
              r.matchedComparisonsCompleted, r.reliabilityComparisonsCompleted,
              r.reserveConsumed, r.reserveRemaining, r.feasible ? "yes" : "no"
            ];
          })
        ));
      }

      function loadRevised() {
        const epoch = state.sessionEpoch;
        setStatus(els.revisedStatus, "Loading revised study report…", "info");
        return Promise.all([
          adminFetch("/api/admin/revised/snapshot"),
          adminFetch("/api/admin/revised/progress")
        ]).then(function (results) {
          const snapRes = results[0];
          if (resultIsStale(snapRes, epoch) || snapRes.status === 401) return;
          if (!snapRes.ok || snapRes.status === 404) {
            setStatus(
              els.revisedStatus,
              snapRes.status === 404
                ? "Revised study reporting is not available from this backend."
                : failureMessage(snapRes),
              "error"
            );
            return;
          }
          const snapshot = isPlainObject(snapRes.payload) ? snapRes.payload.snapshot : null;
          const progress = isPlainObject(results[1].payload) ? results[1].payload.study : null;
          renderRevised(snapshot, progress);
          setStatus(
            els.revisedStatus,
            "Loaded revised study snapshot and per-reviewer progress (counts only; no scores, rankings or reserve labels).",
            "ok"
          );
        });
      }


      // -- Revised study administration (library + assignment batches) ------
      let revisedPreviewed = null;
      function revisedFileToBase64(file) {
        return new Promise(function (resolve, reject) {
          const reader = new FileReader();
          reader.onload = function () { resolve(String(reader.result).split(",")[1]); };
          reader.onerror = function () { reject(new Error("read")); };
          reader.readAsDataURL(file);
        });
      }
      function renderRevisedLibrary(payload) {
        clearNode(els.revisedLibraryContent);
        if (!isPlainObject(payload)) return;
        const summary = document.createElement("p");
        summary.className = "muted";
        summary.textContent = "Encounters: " + payload.encounters + " · patients: " + payload.patients + " · validated pairs: " + payload.validatedPairs;
        els.revisedLibraryContent.append(summary);
        const list = Array.isArray(payload.encountersList) ? payload.encountersList : [];
        if (list.length) {
          els.revisedLibraryContent.append(revisedTable(
            ["Encounter", "Patient", "Timepoint", "Status", "Assets", "Validated"],
            list.map(function (e) { return [e.encounter_code, e.patient_code, e.visit_index, e.library_status, e.assets, e.validated_assets]; })
          ));
        }
      }
      function loadRevisedLibrary() {
        setStatus(els.revisedAdminStatus, "Loading revised-study library…", "info");
        return adminFetch("/api/admin/revised/library").then(function (result) {
          if (result.status === 401) return;
          if (!result.ok) { setStatus(els.revisedAdminStatus, result.status === 404 ? "Revised library is not available from this backend." : failureMessage(result), "error"); return; }
          renderRevisedLibrary(result.payload);
          setStatus(els.revisedAdminStatus, "Library loaded.", "ok");
        });
      }
      function submitRevisedImport() {
        const patient = els.revisedPatientInput.value.trim();
        const timepoint = els.revisedTimepointInput.value.trim();
        const apFile = els.revisedApInput.files && els.revisedApInput.files[0];
        const lateralFile = els.revisedLateralInput.files && els.revisedLateralInput.files[0];
        if (!patient || !timepoint || !apFile || !lateralFile) { setStatus(els.revisedImportStatus, "Patient ID, timepoint and both images are required.", "error"); return; }
        setStatus(els.revisedImportStatus, "Importing pair…", "info");
        Promise.all([revisedFileToBase64(apFile), revisedFileToBase64(lateralFile)]).then(function (b64) {
          return adminFetch("/api/admin/revised/library/import", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ pairs: [{ patientCode: patient, timepoint: timepoint, apBase64: b64[0], lateralBase64: b64[1] }] }),
          });
        }).then(function (result) {
          if (result.status === 401) return;
          if (!result.ok || !isPlainObject(result.payload)) { setStatus(els.revisedImportStatus, result.status === 404 ? "Revised import is not available from this backend." : failureMessage(result), "error"); return; }
          const p = result.payload;
          setStatus(els.revisedImportStatus, "Imported " + (p.importedPairs || 0) + " pair(s); skipped " + ((p.skipped || []).length) + ".", (p.importedPairs ? "ok" : "error"));
          loadRevisedLibrary();
        }).catch(function () { setStatus(els.revisedImportStatus, "Import failed.", "error"); });
      }
      function renderRevisedBatch(payload) {
        clearNode(els.revisedBatchContent);
        if (!isPlainObject(payload)) return;
        els.revisedBatchContent.append(revisedTable(
          ["Reviewers", "Available pairs", "Common core", "Distributed", "Assignments", "Tasks", "Reliability repeats", "AP-first", "Lateral-first", "Reserves", "Feasible"],
          [[payload.reviewers, payload.availablePairs, payload.commonCorePairs, payload.distributedPairs, payload.assignments, payload.tasks, payload.reliabilityRepeats, payload.AP_first, payload.lateral_first, payload.reserves, payload.feasible ? "yes" : "no"]]
        ));
        if (Array.isArray(payload.warnings) && payload.warnings.length) {
          const warn = document.createElement("p");
          warn.className = "warn-inline";
          warn.textContent = "Warnings: " + payload.warnings.join("; ");
          els.revisedBatchContent.append(warn);
        }
      }
      function revisedBatchConfigValue() {
        const parsed = JSON.parse(els.revisedBatchConfig.value);
        return parsed;
      }
      function previewRevisedBatch() {
        let config;
        try { config = revisedBatchConfigValue(); } catch (error) { setStatus(els.revisedBatchStatus, "Batch config is not valid JSON.", "error"); return; }
        revisedPreviewed = null; els.revisedActivateBtn.disabled = true;
        setStatus(els.revisedBatchStatus, "Computing preview…", "info");
        adminFetch("/api/admin/revised/batch/preview", {
          method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(config),
        }).then(function (result) {
          if (result.status === 401) return;
          if (!result.ok || !isPlainObject(result.payload)) { setStatus(els.revisedBatchStatus, result.status === 404 ? "Revised batch preview is not available from this backend." : failureMessage(result), "error"); return; }
          renderRevisedBatch(result.payload);
          revisedPreviewed = config;
          setStatus(els.revisedBatchStatus, result.payload.feasible ? "Feasible. Set the confirmation checkbox to activate." : "Infeasible configuration — activation is refused.", result.payload.feasible ? "ok" : "error");
        });
      }
      function syncRevisedActivate() {
        els.revisedActivateBtn.disabled = !(revisedPreviewed && els.revisedConfirm.checked);
      }
      function activateRevisedBatch() {
        if (!revisedPreviewed) { setStatus(els.revisedBatchStatus, "Preview the batch first.", "error"); return; }
        if (!els.revisedConfirm.checked) { setStatus(els.revisedBatchStatus, "Confirm the previewed configuration before activating.", "error"); return; }
        setStatus(els.revisedBatchStatus, "Activating batch…", "info");
        adminFetch("/api/admin/revised/batch/create", {
          method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ config: revisedPreviewed, confirm: true }),
        }).then(function (result) {
          if (result.status === 401) return;
          if (!result.ok || !isPlainObject(result.payload)) { setStatus(els.revisedBatchStatus, failureMessage(result), "error"); return; }
          const p = result.payload;
          setStatus(els.revisedBatchStatus, "Activated: " + p.assignments + " assignments, " + p.tasks + " tasks, " + p.reserves + " reserves.", "ok");
          revisedPreviewed = null; els.revisedConfirm.checked = false; els.revisedActivateBtn.disabled = true;
          loadRevisedLibrary();
        });
      }

      // -- Single-pair import --------------------------------------------
      function importFileLabel(which) {
        return which === "AP" ? "AP image" : "Lateral image";
      }

      function importFileNodes(which) {
        if (which === "AP") {
          return {
            dropzone: els.apDropzone,
            input: els.apFileInput,
            preview: els.apPreview,
            filled: els.apFilled,
            fileName: els.apFileName,
            techDetail: els.apTechDetail,
            removeBtn: els.apRemoveBtn,
            status: els.apDropStatus,
          };
        }
        return {
          dropzone: els.lateralDropzone,
          input: els.lateralFileInput,
          preview: els.lateralPreview,
          filled: els.lateralFilled,
          fileName: els.lateralFileName,
          techDetail: els.lateralTechDetail,
          removeBtn: els.lateralRemoveBtn,
          status: els.lateralDropStatus,
        };
      }

      function setInputInvalid(input, invalid) {
        if (!input) {
          return;
        }
        if (invalid) {
          if (typeof input.setAttribute === "function") {
            input.setAttribute("aria-invalid", "true");
          }
        } else if (typeof input.removeAttribute === "function") {
          input.removeAttribute("aria-invalid");
        }
      }

      function setImportFieldError(node, input, message) {
        if (node) {
          node.textContent = message || "";
          node.hidden = !message;
        }
        setInputInvalid(input, Boolean(message));
      }

      function clearImportFieldErrors() {
        setImportFieldError(els.importPatientError, els.importPatientInput, "");
        setImportFieldError(els.importTimepointError, els.importTimepointInput, "");
        setImportFieldError(els.importPostopError, els.importPostopInput, "");
        setImportFieldError(els.importFractureError, els.importFractureInput, "");
        setImportFieldError(els.importFixationError, els.importFixationInput, "");
        setImportFieldError(els.importCommentsError, els.importCommentsInput, "");
        setImportFieldError(els.importSizeError, null, "");
      }

      function renderImportFieldErrors(validation, force) {
        const touched = state.importTouched || {};
        const errors = validation.errors || {};
        const show = function (key) {
          return force === true || touched[key] === true;
        };
        setImportFieldError(
          els.importPatientError,
          els.importPatientInput,
          show("patient") ? errors.patient || "" : ""
        );
        setImportFieldError(
          els.importTimepointError,
          els.importTimepointInput,
          show("timepoint") ? errors.timepoint || "" : ""
        );
        setImportFieldError(
          els.importPostopError,
          els.importPostopInput,
          show("postoperativeDay") ? errors.postoperativeDay || "" : ""
        );
        setImportFieldError(
          els.importFractureError,
          els.importFractureInput,
          show("fracture") ? errors.fracture || "" : ""
        );
        setImportFieldError(
          els.importFixationError,
          els.importFixationInput,
          show("fixation") ? errors.fixation || "" : ""
        );
        setImportFieldError(
          els.importCommentsError,
          els.importCommentsInput,
          show("comments") ? errors.comments || "" : ""
        );
      }

      function collectImportInput() {
        return {
          patient: els.importPatientInput.value,
          timepoint: els.importTimepointInput.value,
          postoperativeDayText: els.importPostopInput.value,
          fracture: els.importFractureInput.value,
          fixation: els.importFixationInput.value,
          comments: els.importCommentsInput.value,
        };
      }

      function importCombinedSizeError() {
        const ap = state.importFiles.AP;
        const lateral = state.importFiles.lateral;
        if (!ap || !lateral || !ap.bytes || !lateral.bytes) {
          return "";
        }
        const total = ap.bytes.length + lateral.bytes.length;
        if (total > MAX_DECODED_TOTAL_BYTES) {
          // Defensive server/API parity only: a single 15 MiB + 15 MiB pair
          // cannot reach this, so it is not a per-pair UI requirement.
          return (
            "The two images total " +
            formatBytes(total) +
            "; the combined server/API decoded cap is 32 MiB."
          );
        }
        return "";
      }

      function importPairContentError() {
        return projectionContentError(
          state.importFiles.AP,
          state.importFiles.lateral
        );
      }

      // Subtle derived-code hint under Timepoint. It is not a status/live
      // region; the shared #liveRegion stays the single announcement channel.
      function renderImportEncounterHint() {
        const node = els.importEncounterHint;
        if (!node) {
          return;
        }
        // Keep the form clean; the derived encounter code is still enforced
        // by validation and the existing-encounter guard.
        node.textContent = "";
        node.hidden = true;
      }

      function findExistingEncounter(encounterCode) {
        const code =
          typeof encounterCode === "string" ? encounterCode : "";
        if (
          !code ||
          !state.encounters ||
          !Array.isArray(state.encounters.items)
        ) {
          return null;
        }
        for (const item of state.encounters.items) {
          if (
            item &&
            typeof item === "object" &&
            item.encounter_code === code
          ) {
            return item;
          }
        }
        return null;
      }

      function submittedEncounterCode(manifest) {
        if (
          isPlainObject(manifest) &&
          Array.isArray(manifest.pairs) &&
          manifest.pairs.length === 1 &&
          isPlainObject(manifest.pairs[0]) &&
          typeof manifest.pairs[0].encounter_code === "string"
        ) {
          return manifest.pairs[0].encounter_code;
        }
        return "";
      }

      function existingEncounterMessage(encounterCode) {
        return (
          "This Patient ID + Timepoint already exists in the library as " +
          "encounter " +
          encounterCode +
          ". Nothing was written. Choose a different Timepoint, or " +
          "review/retire the existing encounter in Encounters; retiring it " +
          "does not free the encounter code. Reusing the code or " +
          "replacing/deleting the existing encounter requires a separate " +
          "authorized backend workflow."
        );
      }

      function updateImportButtonState() {
        const validation = validateImportPairFields(collectImportInput());
        renderImportEncounterHint();
        const ap = state.importFiles.AP;
        const lateral = state.importFiles.lateral;
        const filesReady = Boolean(ap && lateral && ap.bytes && lateral.bytes);
        const preflightError =
          importPairContentError() || importCombinedSizeError();
        setImportFieldError(els.importSizeError, null, preflightError);
        const ready =
          !state.importBusy && filesReady && validation.ok && !preflightError;
        els.importBtn.disabled = !ready;
        if (state.importBusy) {
          setStatus(els.importReadiness, "Importing this pair…", "info");
        } else if (ready) {
          setStatus(els.importReadiness, "Ready to import this pair.", "ok");
        } else {
          setStatus(
            els.importReadiness,
            "Choose both images and complete the required fields to enable Import Pairs.",
            "info"
          );
        }
        return {
          validation: validation,
          filesReady: filesReady,
          sizeError: preflightError,
        };
      }

      function revokePreview(entry) {
        if (
          entry &&
          entry.previewUrl &&
          typeof URL !== "undefined" &&
          typeof URL.revokeObjectURL === "function"
        ) {
          try {
            URL.revokeObjectURL(entry.previewUrl);
          } catch (err) {
            // Ignore best-effort revoke errors.
          }
        }
      }

      // Any import form/file change invalidates a pending 409 acknowledgement
      // so an edited or replaced pair can never be resubmitted under the old
      // allow_duplicate acknowledgement.
      function cancelPendingDuplicate() {
        state.pendingDuplicateManifest = null;
        els.duplicatePanel.hidden = true;
        els.duplicateAck.checked = false;
        clearNode(els.duplicateList);
        els.duplicateSummary.textContent = "";
        updateDuplicateResubmitState();
      }

      function resetImportFile(which) {
        cancelPendingDuplicate();
        revokePreview(state.importFiles[which]);
        state.importFiles[which] = null;
        state.importFileSeq[which] += 1;
        const nodes = importFileNodes(which);
        clearNode(nodes.preview);
        nodes.preview.hidden = true;
        nodes.filled.hidden = true;
        nodes.fileName.textContent = "";
        nodes.fileName.hidden = true;
        nodes.techDetail.textContent = "";
        nodes.techDetail.hidden = true;
        nodes.removeBtn.hidden = true;
        nodes.input.value = "";
        nodes.dropzone.classList.toggle("has-file", false);
        nodes.dropzone.classList.toggle("dropzone-error", false);
        nodes.dropzone.classList.toggle("dragover", false);
        setStatus(nodes.status, "", "");
        updateImportButtonState();
      }

      function setImportFileError(which, message) {
        cancelPendingDuplicate();
        revokePreview(state.importFiles[which]);
        state.importFiles[which] = null;
        state.importFileSeq[which] += 1;
        const nodes = importFileNodes(which);
        clearNode(nodes.preview);
        nodes.preview.hidden = true;
        nodes.filled.hidden = true;
        nodes.fileName.textContent = "";
        nodes.fileName.hidden = true;
        nodes.techDetail.textContent = "";
        nodes.techDetail.hidden = true;
        nodes.removeBtn.hidden = true;
        nodes.input.value = "";
        nodes.dropzone.classList.toggle("has-file", false);
        nodes.dropzone.classList.toggle("dropzone-error", true);
        // FS38-15: update the readiness text first (it mirrors into the shared
        // live region), then announce the specific file/validation error last
        // so the error is the final shared live-region announcement.
        updateImportButtonState();
        setStatus(nodes.status, message, "error");
      }

      function showImportPreview(which, file, entry) {
        const nodes = importFileNodes(which);
        if (
          typeof document === "undefined" ||
          typeof document.createElement !== "function"
        ) {
          return;
        }
        clearNode(nodes.preview);
        nodes.preview.hidden = true;
        function reveal(node) {
          clearNode(nodes.preview);
          nodes.preview.append(node);
          nodes.preview.hidden = false;
        }
        // Canvas rendering avoids blob:/data: URLs, so the thumbnail also works
        // under a strict "img-src 'self'" content policy.
        if (file && typeof createImageBitmap === "function") {
          const token = state.importFileSeq[which];
          Promise.resolve()
            .then(function () {
              return createImageBitmap(file);
            })
            .then(function (bitmap) {
              if (
                token !== state.importFileSeq[which] ||
                state.importFiles[which] !== entry
              ) {
                if (typeof bitmap.close === "function") {
                  bitmap.close();
                }
                return;
              }
              try {
                const canvas = document.createElement("canvas");
                const width = Number(bitmap.width) || 1;
                const height = Number(bitmap.height) || 1;
                const scale = Math.min(360 / width, 160 / height, 1);
                canvas.width = Math.max(1, Math.round(width * scale));
                canvas.height = Math.max(1, Math.round(height * scale));
                const ctx =
                  typeof canvas.getContext === "function"
                    ? canvas.getContext("2d")
                    : null;
                if (!ctx) {
                  if (typeof bitmap.close === "function") {
                    bitmap.close();
                  }
                  return;
                }
                ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
                if (typeof bitmap.close === "function") {
                  bitmap.close();
                }
                reveal(canvas);
              } catch (err) {
                if (typeof bitmap.close === "function") {
                  bitmap.close();
                }
              }
            })
            .catch(function () {
              // Thumbnail is best-effort; filename/type remain visible.
            });
          return;
        }
        if (
          typeof Blob === "undefined" ||
          !(file instanceof Blob) ||
          typeof URL === "undefined" ||
          typeof URL.createObjectURL !== "function"
        ) {
          return;
        }
        try {
          entry.previewUrl = URL.createObjectURL(file);
          const img = document.createElement("img");
          img.src = entry.previewUrl;
          img.alt = "";
          reveal(img);
        } catch (err) {
          entry.previewUrl = null;
        }
      }

      function friendlyFileSize(bytes) {
        const value = Number(bytes);
        if (!Number.isFinite(value) || value < 1) {
          return "";
        }
        if (value >= 1048576) {
          const mb = value / 1048576;
          return (mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)) + " MB";
        }
        return Math.max(1, Math.round(value / 1024)) + " KB";
      }

      function loadImportFile(which, file) {
        const label = importFileLabel(which);
        resetImportFile(which);
        if (!file) {
          return;
        }
        const nodes = importFileNodes(which);
        const declaredSize = Number(file.size);
        if (!Number.isFinite(declaredSize) || declaredSize < 1) {
          setImportFileError(which, label + " is empty. Choose an image file.");
          return;
        }
        if (declaredSize > MAX_PROJECTION_BYTES) {
          setImportFileError(
            which,
            label +
              " is " +
              formatBytes(declaredSize) +
              "; each file must be 15 MiB or smaller."
          );
          return;
        }
        if (typeof file.arrayBuffer !== "function") {
          setImportFileError(
            which,
            "This browser could not read the " + label.toLowerCase() + "."
          );
          return;
        }
        const token = state.importFileSeq[which];
        setStatus(nodes.status, "Reading " + label.toLowerCase() + "…", "info");
        file
          .arrayBuffer()
          .then(function (buffer) {
            if (token !== state.importFileSeq[which]) {
              return;
            }
            const bytes = asUint8(buffer);
            if (!bytes || bytes.length < 1) {
              setImportFileError(which, label + " is empty. Choose an image file.");
              return;
            }
            if (bytes.length > MAX_PROJECTION_BYTES) {
              setImportFileError(
                which,
                label +
                  " is " +
                  formatBytes(bytes.length) +
                  "; each file must be 15 MiB or smaller."
              );
              return;
            }
            const detected = detectImageType(bytes);
            if (!detected.ok) {
              setImportFileError(which, detected.error);
              return;
            }
            const structure = preflightImageStructure(bytes, detected.kind);
            if (!structure.ok) {
              setImportFileError(which, structure.error);
              return;
            }
            const entry = {
              name: file.name ? String(file.name) : label,
              bytes: bytes,
              kind: detected.kind,
              mime: detected.mime,
              base64: bytesToBase64(bytes),
              structure: structure,
              previewUrl: null,
            };
            state.importFiles[which] = entry;
            showImportPreview(which, file, entry);
            nodes.filled.hidden = false;
            if (typeof nodes.filled.removeAttribute === "function") {
              nodes.filled.removeAttribute("hidden");
            }
            nodes.fileName.textContent = entry.name;
            nodes.fileName.hidden = false;
            if (typeof nodes.fileName.removeAttribute === "function") {
              nodes.fileName.removeAttribute("hidden");
            }
            nodes.techDetail.textContent = friendlyFileSize(bytes.length);
            nodes.techDetail.hidden = false;
            if (typeof nodes.techDetail.removeAttribute === "function") {
              nodes.techDetail.removeAttribute("hidden");
            }
            nodes.removeBtn.hidden = false;
            nodes.dropzone.classList.toggle("has-file", true);
            nodes.dropzone.classList.toggle("dropzone-error", false);
            setStatus(nodes.status, "", "");
            updateImportButtonState();
          })
          .catch(function () {
            if (token !== state.importFileSeq[which]) {
              return;
            }
            setImportFileError(
              which,
              "Could not read the " + label.toLowerCase() + ". Choose it again."
            );
          });
      }

      function openImportPicker(which) {
        importFileNodes(which).input.click();
      }

      function wireDropzone(which) {
        const nodes = importFileNodes(which);
        nodes.dropzone.addEventListener("click", function (event) {
          // Programmatic input.click() bubbles back to this handler; avoid a
          // recursive picker loop.
          if (event && event.target === nodes.input) {
            return;
          }
          openImportPicker(which);
        });
        nodes.input.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") {
            event.stopPropagation();
          }
        });
        nodes.dropzone.addEventListener("keydown", function (event) {
          if (
            event.key === "Enter" ||
            event.key === " " ||
            event.key === "Spacebar"
          ) {
            if (typeof event.preventDefault === "function") {
              event.preventDefault();
            }
            openImportPicker(which);
          }
        });
        ["dragenter", "dragover"].forEach(function (type) {
          nodes.dropzone.addEventListener(type, function (event) {
            if (typeof event.preventDefault === "function") {
              event.preventDefault();
            }
            nodes.dropzone.classList.toggle("dragover", true);
          });
        });
        nodes.dropzone.addEventListener("dragleave", function (event) {
          if (typeof event.preventDefault === "function") {
            event.preventDefault();
          }
          nodes.dropzone.classList.toggle("dragover", false);
        });
        nodes.dropzone.addEventListener("drop", function (event) {
          if (typeof event.preventDefault === "function") {
            event.preventDefault();
          }
          nodes.dropzone.classList.toggle("dragover", false);
          const files = event.dataTransfer && event.dataTransfer.files;
          if (files && files.length) {
            loadImportFile(which, files[0]);
          }
        });
        nodes.input.addEventListener("change", function () {
          const file =
            nodes.input.files && nodes.input.files[0]
              ? nodes.input.files[0]
              : null;
          if (file) {
            loadImportFile(which, file);
          }
        });
        nodes.removeBtn.addEventListener("click", function () {
          resetImportFile(which);
        });
      }

      function markImportFieldTouched(key) {
        state.importTouched[key] = true;
      }

      function refreshImportValidation() {
        const validation = validateImportPairFields(collectImportInput());
        renderImportFieldErrors(validation, false);
        updateImportButtonState();
        return validation;
      }

      function resetImportFilesAndFields() {
        resetImportFile("AP");
        resetImportFile("lateral");
        els.importPatientInput.value = "";
        els.importTimepointInput.value = "";
        els.importPostopInput.value = "";
        els.importFractureInput.value = "";
        els.importFixationInput.value = "";
        els.importCommentsInput.value = "";
        state.importTouched = {};
        clearImportFieldErrors();
        updateImportButtonState();
      }

      function setImportBusy(busy) {
        state.importBusy = busy;
        updateDuplicateResubmitState();
        updateImportButtonState();
      }

      function updateDuplicateResubmitState() {
        els.duplicateResubmitBtn.disabled = !(
          !state.importBusy &&
          els.duplicateAck.checked === true &&
          state.pendingDuplicateManifest !== null &&
          els.duplicatePanel.hidden === false
        );
      }

      function renderImportResult(payload) {
        clearNode(els.importResultContent);
        if (!isPlainObject(payload)) {
          return;
        }
        const block = h("div", { className: "data-block" });
        block.append(
          h("h3", { text: "Import result" }),
          kvTable(
            {
              status: payload.status,
              import_batch_id: payload.import_batch_id,
              imported_encounters: payload.imported_encounters,
              imported_projection_assets: payload.imported_projection_assets,
              encounter_codes: payload.encounter_codes,
              duplicate_detected_count: payload.duplicate_detected_count,
              duplicate_acknowledged_count: payload.duplicate_acknowledged_count,
              duplicate_acknowledged: payload.duplicate_acknowledged,
              created_at: payload.created_at,
            },
            "none"
          )
        );
        if (
          Array.isArray(payload.possible_duplicates) &&
          payload.possible_duplicates.length
        ) {
          const list = h("ul", { className: "duplicate-list" });
          for (const item of payload.possible_duplicates) {
            list.append(h("li", { text: describeDuplicate(item) }));
          }
          block.append(h("h3", { text: "Acknowledged duplicate matches" }), list);
        }
        els.importResultContent.append(block);
      }

      function importSuccessStatus(payload) {
        const dupNote = payload.duplicate_detected_count
          ? " Duplicate matches detected " +
            payload.duplicate_detected_count +
            ", acknowledged " +
            payload.duplicate_acknowledged_count +
            "."
          : "";
        return (
          "Imported " +
          payload.imported_encounters +
          " encounter(s) and " +
          payload.imported_projection_assets +
          " projection asset(s) in " +
          payload.import_batch_id +
          ". This pair is now in the library. No assignments were created — preview and " +
          "generate an assignment batch (Preview → Generate) before reviewers see it." +
          dupNote
        );
      }

      function handleImportResult(result, submittedManifest, run, epoch) {
        if (
          run !== state.importSeq ||
          resultIsStale(result, epoch) ||
          result.status === 401
        ) {
          return;
        }
        if (result.network) {
          setImportBusy(false);
          setStatus(
            els.importStatus,
            "Image upload failed. Reason: service unavailable. Try again.",
            "error"
          );
          return;
        }
        if (
          result.ok &&
          isPlainObject(result.payload) &&
          result.payload.status === "imported"
        ) {
          setImportBusy(false);
          state.pendingDuplicateManifest = null;
          els.duplicatePanel.hidden = true;
          els.duplicateAck.checked = false;
          clearNode(els.duplicateList);
          els.duplicateSummary.textContent = "";
          state.lastImportPreflight = "";
          resetImportFilesAndFields();
          clearNode(els.importResultContent);
          invalidateBatchAfterLibraryChange(
            "Library changed by import — preview invalidated; run Preview again before generating."
          );
          // FS38-15: announce the import result last and keep the background
          // inventory/encounter refreshes from overwriting it (their visible
          // status text still updates).
          setStatus(els.importStatus, "Images uploaded successfully.", "ok");
          loadInventory(undefined, { skipBatchInvalidation: true, announce: false });
          loadEncounters({ skipBatchInvalidation: true, announce: false });
          return;
        }
        setImportBusy(false);
        if (
          result.status === 409 &&
          isPlainObject(result.payload) &&
          result.payload.error === "duplicate_found"
        ) {
          const info = describeApiError(result.status, result.payload, state.mode);
          state.pendingDuplicateManifest = submittedManifest;
          clearNode(els.duplicateList);
          for (const item of info.duplicates) {
            els.duplicateList.append(h("li", { text: describeDuplicate(item) }));
          }
          els.duplicateSummary.textContent =
            "These images may already be in the library. Nothing was uploaded. " +
            "Review the match(es) below, then acknowledge to upload anyway.";
          els.duplicateAck.checked = false;
          els.duplicatePanel.hidden = false;
          updateDuplicateResubmitState();
          setStatus(
            els.importStatus,
            "Image upload failed. Reason: possible duplicate pair. Nothing was uploaded.",
            "error"
          );
          return;
        }
        state.pendingDuplicateManifest = null;
        els.duplicatePanel.hidden = true;
        els.duplicateAck.checked = false;
        updateDuplicateResubmitState();
        const info = describeApiError(result.status, result.payload, state.mode);
        const reason =
          info.kind === "import"
            ? "server rejected the image pair" +
              (info.code ? " (" + info.code + ")" : "")
            : info.message;
        const message = "Image upload failed. Reason: " + reason;
        if (info.kind === "import") {
          const code = submittedEncounterCode(submittedManifest);
          if (!code) {
            setStatus(els.importStatus, message, "error");
            return;
          }
          // The backend rejects an existing encounter code before it runs
          // duplicate detection, so a repeat import can otherwise look like an
          // image/manifest failure. Re-read the library read-only and show the
          // existing-encounter message when the code is now present.
          setStatus(
            els.importStatus,
            "Image upload failed. Checking for an existing encounter…",
            "info"
          );
          loadEncounters({ skipBatchInvalidation: true }).then(
            function (refresh) {
              if (run !== state.importSeq) {
                return;
              }
              if (epoch !== state.sessionEpoch) {
                // Never let a refresh revive UI after sign-out/epoch change.
                return;
              }
              if (refresh && refresh.ok && findExistingEncounter(code)) {
                setStatus(
                  els.importStatus,
                  "Image upload failed. Reason: encounter " +
                    code +
                    " already exists. Choose a different Timepoint.",
                  "error"
                );
                return;
              }
              setStatus(els.importStatus, message, "error");
            }
          );
          return;
        }
        setStatus(els.importStatus, message, "error");
      }

      function importPairInput() {
        const validation = validateImportPairFields(collectImportInput());
        if (
          !validation.ok ||
          !state.importFiles.AP ||
          !state.importFiles.lateral
        ) {
          return { validation: validation, pair: null };
        }
        const derived = deriveEncounterCode(
          validation.normalized.patient,
          validation.normalized.timepoint
        );
        if (!derived.ok) {
          validation.ok = false;
          validation.errors.timepoint = derived.error;
          return { validation: validation, pair: null };
        }
        return {
          validation: validation,
          pair: {
            patient_code: validation.normalized.patient,
            encounter_code: derived.value,
            visit_label: validation.normalized.timepoint,
            visit_index: null,
            postoperative_day: validation.normalized.postopDay,
            healing_window: "unspecified",
            fracture_location: validation.normalized.fractureLocation,
            fixation_method: validation.normalized.fixationMethod,
            metadata: buildCommentsMetadata(validation.normalized.comments),
            status: "available",
            projections: {
              AP: { base64: state.importFiles.AP.base64 },
              lateral: { base64: state.importFiles.lateral.base64 },
            },
          },
        };
      }

      function submitImportForm(event) {
        if (event && typeof event.preventDefault === "function") {
          event.preventDefault();
        }
        if (state.importBusy) {
          return;
        }
        [
          "patient",
          "timepoint",
          "postoperativeDay",
          "fracture",
          "fixation",
          "comments",
        ].forEach(function (key) {
          markImportFieldTouched(key);
        });
        const validation = validateImportPairFields(collectImportInput());
        renderImportFieldErrors(validation, true);
        updateImportButtonState();
        if (!validation.ok) {
          setStatus(
            els.importStatus,
            "Fix the highlighted fields before importing.",
            "error"
          );
          const focusOrder = [
            ["patient", els.importPatientInput],
            ["timepoint", els.importTimepointInput],
            ["postoperativeDay", els.importPostopInput],
            ["fracture", els.importFractureInput],
            ["fixation", els.importFixationInput],
            ["comments", els.importCommentsInput],
          ];
          for (const item of focusOrder) {
            if (
              validation.errors[item[0]] &&
              item[1] &&
              typeof item[1].focus === "function"
            ) {
              item[1].focus();
              break;
            }
          }
          return;
        }
        if (!state.importFiles.AP || !state.importFiles.lateral) {
          setStatus(
            els.importStatus,
            "Choose both an AP and a lateral image before importing.",
            "error"
          );
          return;
        }
        const derived = deriveEncounterCode(
          validation.normalized.patient,
          validation.normalized.timepoint
        );
        if (derived.ok && findExistingEncounter(derived.value)) {
          // The server rejects a repeat encounter code before duplicate
          // handling and without honoring allow_duplicate. Block here with a
          // specific message instead of letting it look like an image error.
          setStatus(
            els.importStatus,
            existingEncounterMessage(derived.value),
            "error"
          );
          if (
            els.importTimepointInput &&
            typeof els.importTimepointInput.focus === "function"
          ) {
            els.importTimepointInput.focus();
          }
          return;
        }
        doImport();
      }

      function doImport() {
        if (state.importBusy) {
          return;
        }
        const epoch = state.sessionEpoch;
        const run = ++state.importSeq;
        setImportBusy(true);
        state.pendingDuplicateManifest = null;
        els.duplicatePanel.hidden = true;
        els.duplicateAck.checked = false;
        clearNode(els.duplicateList);
        els.duplicateSummary.textContent = "";
        clearNode(els.importResultContent);
        updateDuplicateResubmitState();
        const builtInput = importPairInput();
        const validation = builtInput.validation;
        const ap = state.importFiles.AP;
        const lateral = state.importFiles.lateral;
        if (!validation.ok || !ap || !lateral || !builtInput.pair) {
          setImportBusy(false);
          renderImportFieldErrors(validation, true);
          setStatus(
            els.importStatus,
            "The pair is not ready to import. Fix the highlighted fields.",
            "error"
          );
          return;
        }
        const preflightError =
          importPairContentError() || importCombinedSizeError();
        if (preflightError) {
          setImportBusy(false);
          setImportFieldError(els.importSizeError, null, preflightError);
          setStatus(els.importStatus, preflightError, "error");
          return;
        }
        setStatus(els.importStatus, "Validating image content and sizes…", "info");
        const built = buildImportManifest(
          { allowDuplicate: false, pairs: [builtInput.pair] },
          state.mode
        );
        if (!built.ok || !built.manifest) {
          setImportBusy(false);
          const reason = (built.errors || ["Import validation failed."]).join(" ");
          setStatus(
            els.importStatus,
            "Client preflight rejected this pair: " + reason,
            "error"
          );
          return;
        }
        state.lastImportPreflight =
          "Client check: AP " +
          describeImageStructure(ap) +
          "; lateral " +
          describeImageStructure(lateral) +
          ".";
        setStatus(
          els.importStatus,
          modeAwareCopy(
            "Uploading 1 pair to the synthetic backend…",
            "Uploading 1 pair to the admin API…"
          ),
          "info"
        );
        adminFetch("/api/admin/library/import", {
          method: "POST",
          body: built.manifest,
        }).then(function (result) {
          if (run !== state.importSeq || resultIsStale(result, epoch)) {
            return;
          }
          handleImportResult(result, built.manifest, run, epoch);
        });
      }

      function doDuplicateResubmit() {
        if (
          state.importBusy ||
          !els.duplicateAck.checked ||
          !state.pendingDuplicateManifest
        ) {
          return;
        }
        const epoch = state.sessionEpoch;
        const run = ++state.importSeq;
        const manifest = Object.assign({}, state.pendingDuplicateManifest, {
          allow_duplicate: true,
        });
        setImportBusy(true);
        setStatus(
          els.importStatus,
          "Resubmitting with explicit allow_duplicate=true…",
          "info"
        );
        adminFetch("/api/admin/library/import", {
          method: "POST",
          body: manifest,
        }).then(function (result) {
          if (run !== state.importSeq || resultIsStale(result, epoch)) {
            return;
          }
          handleImportResult(result, manifest, run, epoch);
        });
      }

      // -- Encounters -----------------------------------------------------
      function projectionSummary(projection) {
        if (!isPlainObject(projection)) {
          return "missing";
        }
        const parts = [];
        if (projection.mime_type) {
          parts.push(String(projection.mime_type));
        }
        if (projection.width !== undefined && projection.height !== undefined) {
          parts.push(String(projection.width) + "×" + String(projection.height));
        }
        if (projection.orientation) {
          parts.push("orientation " + String(projection.orientation));
        }
        if (projection.qa_status) {
          parts.push("qa " + String(projection.qa_status));
        }
        if (typeof projection.sha256 === "string") {
          parts.push("sha " + projection.sha256.slice(0, 12) + "…");
        }
        return parts.length ? parts.join(" · ") : "present";
      }

      function renderEncounters() {
        clearNode(els.encountersTableWrap);
        const allItems = state.encounters.items;
        const items = filterAndSortEncounters(allItems, {
          search: state.encounters.search,
          sortKey: state.encounters.sortKey,
          sortDir: state.encounters.sortDir,
        });
        const pageSize = state.encounters.pageSize;
        const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
        if (state.encounters.page >= totalPages) {
          state.encounters.page = totalPages - 1;
        }
        if (state.encounters.page < 0) {
          state.encounters.page = 0;
        }
        els.encPrevBtn.disabled = state.encounters.page <= 0;
        els.encNextBtn.disabled = state.encounters.page >= totalPages - 1;
        els.encPageLabel.textContent =
          "Page " +
          (state.encounters.page + 1) +
          " of " +
          totalPages +
          " · " +
          items.length +
          " encounter" +
          (items.length === 1 ? "" : "s") +
          (items.length !== allItems.length
            ? " (filtered from " + allItems.length + ")"
            : "");
        if (!allItems.length) {
          els.encountersTableWrap.append(
            h("div", {
              className: "empty-note",
              text: "No library encounters imported yet.",
            })
          );
          return;
        }
        if (!items.length) {
          els.encountersTableWrap.append(
            h("div", {
              className: "empty-note",
              text: "No encounters match the current search.",
            })
          );
          return;
        }
        const start = state.encounters.page * pageSize;
        const pageItems = items.slice(start, start + pageSize);
        const table = h("table", { className: "data-table" });
        const thead = h("thead", {});
        const headRow = h("tr", {});
        for (const label of [
          "Patient",
          "Encounter",
          "Visit",
          "Postop day",
          "Healing window",
          "Status",
          "Duplicates",
          "Base-assigned readers",
          "Projections",
          "Pair checksum",
          "Metadata",
          "Import batch",
          "Actions",
        ]) {
          headRow.append(h("th", { scope: "col", text: label }));
        }
        thead.append(headRow);
        const tbody = h("tbody", {});
        for (const enc of pageItems) {
          const row = h("tr", {});
          const status = typeof enc.status === "string" ? enc.status : "";
          const statusClass =
            status === "available"
              ? "badge badge-ok"
              : status === "staged"
                ? "badge badge-warn"
                : "badge";
          const dupCount = Number(enc.duplicate_detected_count) || 0;
          const dupAck = Number(enc.duplicate_acknowledged_count) || 0;
          const dupText = dupCount
            ? "detected " +
              dupCount +
              " · acknowledged " +
              dupAck +
              " · scope " +
              String(enc.duplicate_acknowledgement_scope || "none")
            : "none";
          const projections = isPlainObject(enc.projections)
            ? enc.projections
            : {};
          const readers = Array.isArray(enc.base_assigned_readers)
            ? enc.base_assigned_readers.join(", ")
            : "";
          let metadataText = "";
          try {
            metadataText = JSON.stringify(enc.metadata === undefined ? {} : enc.metadata);
          } catch (err) {
            metadataText = "";
          }
          const restore = status === "retired";
          const statusBtn = h("button", {
            type: "button",
            className: restore ? "secondary" : "danger",
            text: restore ? "Restore" : "Retire",
          });
          statusBtn.addEventListener("click", function () {
            const nextStatus = restore ? "available" : "retired";
            if (
              nextStatus === "retired" &&
              !confirmAction(
                "Retire encounter " +
                  String(enc.encounter_code || "") +
                  "? Existing assignments and observations are untouched."
              )
            ) {
              return;
            }
            setEncounterStatus(enc, nextStatus, statusBtn);
          });
          const editBtn = h("button", {
            type: "button",
            className: "secondary",
            text: "Edit",
          });
          editBtn.addEventListener("click", function () {
            openEncounterEdit(enc);
          });
          row.append(
            h("td", { className: "cell-wrap", text: String(enc.patient_code ?? "") }),
            h("td", { className: "cell-wrap", text: String(enc.encounter_code ?? "") }),
            h("td", {
              className: "cell-wrap",
              text: encounterVisitText(enc),
            }),
            h("td", {
              text:
                enc.postoperative_day === null || enc.postoperative_day === undefined
                  ? "unknown (null)"
                  : String(enc.postoperative_day),
            }),
            h("td", { text: String(enc.healing_window ?? "") }),
            h("td", {}, h("span", { className: statusClass, text: status || "—" })),
            h("td", {
              className: "cell-wrap",
              text: dupText,
            }),
            h("td", { className: "cell-wrap", text: readers || "—" }),
            h(
              "td",
              { className: "cell-wrap sha" },
              h("div", { text: "AP: " + projectionSummary(projections.AP) }),
              h("div", { text: "lateral: " + projectionSummary(projections.lateral) })
            ),
            h("td", {
              className: "cell-wrap sha",
              text: typeof enc.pair_sha256 === "string" ? enc.pair_sha256.slice(0, 16) + "…" : "—",
            }),
            h("td", { className: "cell-wrap sha", text: metadataText || "{}" }),
            h("td", { className: "cell-wrap", text: String(enc.import_batch_id ?? "") }),
            h(
              "td",
              {},
              h("div", { className: "reviewer-actions" }, statusBtn, editBtn)
            )
          );
          tbody.append(row);
        }
        table.append(thead, tbody);
        els.encountersTableWrap.append(table);
      }

      function loadEncounters(options) {
        const epoch = state.sessionEpoch;
        const announce = !(options && options.announce === false);
        if (!(options && options.skipBatchInvalidation === true)) {
          invalidateBatchAfterLibraryChange(
            "Encounters refreshed — preview invalidated; run Preview again before generating."
          );
        }
        setStatus(els.encountersStatus, "Loading library encounters…", "info", {
          announce: announce,
        });
        return adminFetch("/api/admin/library/encounters").then(function (result) {
          if (resultIsStale(result, epoch) || result.status === 401) {
            return null;
          }
          if (
            !result.ok ||
            !isPlainObject(result.payload) ||
            !Array.isArray(result.payload.encounters)
          ) {
            setStatus(els.encountersStatus, failureMessage(result), "error", {
              announce: announce,
            });
            return result;
          }
          state.encounters.items = result.payload.encounters;
          state.encounters.page = 0;
          state.loaded.encounters = true;
          renderEncounters();
          setStatus(
            els.encountersStatus,
            "Loaded " + state.encounters.items.length + " library encounter(s).",
            "ok",
            { announce: announce }
          );
          return result;
        });
      }

      function setEncounterStatus(enc, nextStatus, button) {
        if (state.encounterActionBusy) {
          return;
        }
        const epoch = state.sessionEpoch;
        state.encounterActionBusy = true;
        if (button) {
          button.disabled = true;
        }
        const code = String(enc.encounter_code ?? "");
        adminFetch("/api/admin/library/encounters/status", {
          method: "POST",
          body: { encounter_code: code, status: nextStatus },
        }).then(function (result) {
          if (resultIsStale(result, epoch) || result.status === 401) {
            state.encounterActionBusy = false;
            if (button) {
              button.disabled = false;
            }
            return;
          }
          state.encounterActionBusy = false;
          if (!result.ok) {
            if (button) {
              button.disabled = false;
            }
            const message =
              result.status === 400 || result.status === 404 || result.status === 409
                ? "Status change refused for " +
                  code +
                  ": the encounter may be missing or constrained. Nothing was changed."
                : failureMessage(result);
            setStatus(els.encountersStatus, message, "error");
            return;
          }
          invalidateBatchAfterLibraryChange(
            "Library changed by encounter status update — preview invalidated; run Preview again before generating."
          );
          const successMessage =
            "Encounter " +
            code +
            " status set to " +
            nextStatus +
            ".";
          loadEncounters({ skipBatchInvalidation: true }).then(function () {
            if (epoch === state.sessionEpoch) {
              setStatus(els.encountersStatus, successMessage, "ok");
            }
          });
          loadInventory(undefined, { skipBatchInvalidation: true });
        });
      }

      function openEncounterEdit(enc) {
        state.encounters.editingCode =
          typeof enc.encounter_code === "string" ? enc.encounter_code : null;
        els.encEditEncounterCode.textContent = String(enc.encounter_code ?? "");
        els.encEditVisitLabel.value =
          enc.visit_label === null || enc.visit_label === undefined
            ? ""
            : String(enc.visit_label);
        els.encEditVisitIndex.value =
          enc.visit_index === null || enc.visit_index === undefined
            ? ""
            : String(enc.visit_index);
        els.encEditPostopInput.value =
          enc.postoperative_day === null || enc.postoperative_day === undefined
            ? ""
            : String(enc.postoperative_day);
        els.encEditHealingSelect.value =
          typeof enc.healing_window === "string" &&
          HEALING_WINDOWS.indexOf(enc.healing_window) !== -1
            ? enc.healing_window
            : "unspecified";
        let metadataText = "{}";
        try {
          metadataText = JSON.stringify(
            enc.metadata === undefined ? {} : enc.metadata
          );
        } catch (err) {
          metadataText = "{}";
        }
        els.encEditMetadataInput.value = metadataText;
        setStatus(els.encEditStatus, "", "");
        els.encounterEditPanel.hidden = false;
      }

      function cancelEncounterEdit() {
        state.encounters.editingCode = null;
        els.encEditSaveBtn.disabled = false;
        els.encounterEditPanel.hidden = true;
        els.encEditEncounterCode.textContent = "";
        els.encEditVisitLabel.value = "";
        els.encEditVisitIndex.value = "";
        els.encEditPostopInput.value = "";
        els.encEditHealingSelect.value = "unspecified";
        els.encEditMetadataInput.value = "";
        setStatus(els.encEditStatus, "", "");
      }

      function saveEncounterEdit(event) {
        if (event) {
          event.preventDefault();
        }
        const code = state.encounters.editingCode;
        if (!code) {
          setStatus(els.encEditStatus, "Select an encounter to edit first.", "error");
          return;
        }
        const metadata = parseMetadataInput(
          els.encEditMetadataInput.value,
          state.mode
        );
        if (!metadata.ok) {
          setStatus(els.encEditStatus, metadata.error, "error");
          return;
        }
        const validated = validateEncounterUpdateInput(
          {
            encounter_code: code,
            visit_label: els.encEditVisitLabel.value,
            visit_index: els.encEditVisitIndex.value,
            postoperative_day: els.encEditPostopInput.value,
            healing_window: els.encEditHealingSelect.value,
            metadata: metadata.value,
          },
          state.mode
        );
        if (!validated.ok) {
          setStatus(els.encEditStatus, validated.errors.join(" "), "error");
          return;
        }
        const epoch = state.sessionEpoch;
        els.encEditSaveBtn.disabled = true;
        state.encounterUpdateInFlight = true;
        setStatus(els.encEditStatus, "Saving encounter changes…", "info");
        adminFetch("/api/admin/library/encounters/update", {
          method: "POST",
          body: validated.body,
        }).then(function (result) {
          state.encounterUpdateInFlight = false;
          if (resultIsStale(result, epoch) || result.status === 401) {
            els.encEditSaveBtn.disabled = false;
            return;
          }
          els.encEditSaveBtn.disabled = false;
          if (!result.ok) {
            const message =
              result.status === 400 || result.status === 404 || result.status === 409
                ? "Update refused: the encounter may be assigned or immutable, or the submitted fields are invalid. Nothing was changed."
                : failureMessage(result);
            setStatus(els.encEditStatus, message, "error");
            return;
          }
          invalidateBatchAfterLibraryChange(
            "Library changed by encounter update — preview invalidated; run Preview again before generating."
          );
          const successMessage = "Encounter " + code + " updated.";
          cancelEncounterEdit();
          loadEncounters({ skipBatchInvalidation: true }).then(function () {
            if (epoch === state.sessionEpoch) {
              setStatus(els.encountersStatus, successMessage, "ok");
            }
          });
          loadInventory(undefined, { skipBatchInvalidation: true });
        });
      }

      // -- Reviewers ------------------------------------------------------
      function clearOneTimePanel() {
        state.pendingOneTimeToken = "";
        els.newReviewerToken.textContent = "";
        els.reviewerTokenPanel.hidden = true;
        els.reviewerLoginEmail.textContent = "";
        els.reviewerLoginEmailWrap.hidden = true;
        els.reviewerInstallLink.textContent = "";
        els.reviewerInstallLinkWrap.hidden = true;
        setStatus(els.copyTokenStatus, "", "");
        setStatus(els.copyLinkStatus, "", "");
      }

      function showOneTimeToken(token, message, epoch, extras) {
        if (epoch !== undefined && epoch !== state.sessionEpoch) {
          return;
        }
        // Always clear any previous one-time credential/link/email/panel state
        // before validation so a failed or missing credential can never leave an
        // older key copyable.
        clearOneTimePanel();
        if (typeof token !== "string" || !token) {
          setStatus(
            els.reviewerStatus,
            "Backend response did not include a one-time credential.",
            "error"
          );
          return;
        }
        const info = extras || {};
        const production = state.mode === "supabase";
        state.pendingOneTimeToken = token;
        els.newReviewerToken.textContent = token;
        els.reviewerTokenHeading.textContent = production
          ? "One-time reviewer access key"
          : "One-time synthetic reviewer token";
        els.reviewerTokenDescription.textContent = production
          ? "Copy this one-time access key now. It is shown once and is not persisted, logged or stored by this console. Send it to the reviewer separately from any personalized installation link."
          : "Copy this fabricated session token now. It is shown once by the backend and is not persisted, logged or stored by this console.";
        const loginEmail =
          typeof info.loginEmail === "string" ? info.loginEmail : "";
        if (loginEmail) {
          els.reviewerLoginEmail.textContent = loginEmail;
          els.reviewerLoginEmailWrap.hidden = false;
        } else {
          els.reviewerLoginEmail.textContent = "";
          els.reviewerLoginEmailWrap.hidden = true;
        }
        let link = null;
        if (
          production &&
          state.reviewerAppUrl &&
          typeof info.fullName === "string" &&
          state.runtimeLib &&
          typeof state.runtimeLib.buildReviewerInstallLink === "function"
        ) {
          link = state.runtimeLib.buildReviewerInstallLink(
            state.reviewerAppUrl,
            info.fullName
          );
        }
        if (link) {
          els.reviewerInstallLink.textContent = link;
          els.reviewerInstallLinkWrap.hidden = false;
          setStatus(els.copyLinkStatus, "", "");
        } else {
          els.reviewerInstallLink.textContent = "";
          els.reviewerInstallLinkWrap.hidden = true;
          setStatus(els.copyLinkStatus, "", "");
        }
        els.reviewerTokenPanel.hidden = false;
        setStatus(els.copyTokenStatus, "", "");
        setStatus(els.reviewerStatus, message, "ok");
      }

      function dismissOneTimeToken() {
        clearOneTimePanel();
      }

      function copyOneTimeToken() {
        if (!state.pendingOneTimeToken) {
          setStatus(els.copyTokenStatus, "No token to copy.", "error");
          return;
        }
        const token = state.pendingOneTimeToken;
        const epoch = state.sessionEpoch;
        if (
          typeof navigator !== "undefined" &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === "function"
        ) {
          navigator.clipboard
            .writeText(token)
            .then(function () {
              if (epoch !== state.sessionEpoch) {
                return;
              }
              setStatus(els.copyTokenStatus, "Token copied to clipboard.", "ok");
            })
            .catch(function () {
              if (epoch !== state.sessionEpoch) {
                return;
              }
              setStatus(
                els.copyTokenStatus,
                "Clipboard unavailable — select and copy the token text manually.",
                "error"
              );
            });
          return;
        }
        setStatus(
          els.copyTokenStatus,
          "Clipboard unavailable — select and copy the token text manually.",
          "error"
        );
      }

      function copyReviewerLink() {
        const link = els.reviewerInstallLink.textContent;
        if (!link) {
          setStatus(els.copyLinkStatus, "No installation link to copy.", "error");
          return;
        }
        const epoch = state.sessionEpoch;
        if (
          typeof navigator !== "undefined" &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === "function"
        ) {
          navigator.clipboard
            .writeText(link)
            .then(function () {
              if (epoch !== state.sessionEpoch) {
                return;
              }
              setStatus(els.copyLinkStatus, "Installation link copied to clipboard.", "ok");
            })
            .catch(function () {
              if (epoch !== state.sessionEpoch) {
                return;
              }
              setStatus(
                els.copyLinkStatus,
                "Clipboard unavailable — select and copy the link text manually.",
                "error"
              );
            });
          return;
        }
        setStatus(
          els.copyLinkStatus,
          "Clipboard unavailable — select and copy the link text manually.",
          "error"
        );
      }

      function renderReviewers() {
        clearNode(els.reviewersTableWrap);
        if (!state.reviewers.length) {
          els.reviewersTableWrap.append(
            h("div", {
              className: "empty-note",
              text: "No reviewers yet.",
            })
          );
          return;
        }
        const table = h("table", { className: "data-table" });
        const thead = h("thead", {});
        const headRow = h("tr", {});
        for (const label of [
          "Reader ID",
          "Display name",
          "Site",
          "Created at",
          "Active",
          "Active tokens",
          "Actions",
        ]) {
          headRow.append(h("th", { scope: "col", text: label }));
        }
        thead.append(headRow);
        const tbody = h("tbody", {});
        for (const reviewer of state.reviewers) {
          const active = reviewer.active === true;
          const actionBtn = h("button", {
            type: "button",
            className: active ? "danger" : "primary",
            text: active ? "Deactivate" : "Revive",
          });
          actionBtn.addEventListener("click", function () {
            if (active) {
              if (
                !confirmAction(
                  "Deactivate reviewer " +
                    String(reviewer.reader_id || "") +
                    "? Sign-in is revoked; existing assignments and observations are untouched."
                )
              ) {
                return;
              }
              deactivateReviewer(reviewer.reader_id, actionBtn);
            } else {
              if (
                !confirmAction(
                  "Revive reviewer " +
                    String(reviewer.reader_id || "") +
                    " and issue a new one-time credential?"
                )
              ) {
                return;
              }
              reviveReviewer(reviewer.reader_id, reviewer.full_name, actionBtn);
            }
          });
          const actionNodes = [actionBtn];
          if (state.mode === "supabase") {
            const resetBtn = h("button", {
              type: "button",
              className: "secondary",
              text: "Reset key",
            });
            resetBtn.addEventListener("click", function () {
              if (
                !confirmAction(
                  "Reset access key for " +
                    String(reviewer.reader_id || "") +
                    "? The previous key stops working immediately."
                )
              ) {
                return;
              }
              resetReviewerKey(reviewer, resetBtn);
            });
            actionNodes.push(resetBtn);
          }
          tbody.append(
            h(
              "tr",
              {},
              h("td", { className: "cell-wrap", text: String(reviewer.reader_id ?? "") }),
              h("td", {
                className: "cell-wrap",
                text:
                  typeof reviewer.full_name === "string" && reviewer.full_name
                    ? reviewer.full_name
                    : "—",
              }),
              h("td", { text: String(reviewer.site_code ?? "") }),
              h("td", { className: "cell-wrap", text: String(reviewer.created_at ?? "") }),
              h(
                "td",
                {},
                h("span", {
                  className: "badge " + (active ? "badge-ok" : "badge-warn"),
                  text: active ? "active" : "inactive",
                })
              ),
              h("td", { text: String(reviewer.active_token_count ?? "") }),
              h(
                "td",
                {},
                h("div", { className: "reviewer-actions" }, actionNodes)
              )
            )
          );
        }
        table.append(thead, tbody);
        els.reviewersTableWrap.append(table);
      }

      function loadReviewers() {
        const epoch = state.sessionEpoch;
        setStatus(els.reviewerStatus, "Loading reviewers…", "info");
        return adminFetch("/api/admin/reviewers").then(function (result) {
          if (resultIsStale(result, epoch) || result.status === 401) {
            return;
          }
          if (
            !result.ok ||
            !isPlainObject(result.payload) ||
            !Array.isArray(result.payload.reviewers)
          ) {
            setStatus(els.reviewerStatus, failureMessage(result), "error");
            return;
          }
          state.reviewers = result.payload.reviewers;
          state.loaded.reviewers = true;
          renderReviewers();
          setStatus(
            els.reviewerStatus,
            "Loaded " + state.reviewers.length + " reviewer(s).",
            "ok"
          );
        });
      }

      function deactivateReviewer(readerId, button) {
        const epoch = state.sessionEpoch;
        if (button) {
          button.disabled = true;
        }
        const mutationToken = beginCredentialMutation("reviewer-deactivate");
        adminFetch("/api/admin/reviewers/deactivate", {
          method: "POST",
          body: { reader_id: readerId },
        }).then(function (result) {
          endCredentialMutation(mutationToken);
          if (resultIsStale(result, epoch) || result.status === 401) {
            return;
          }
          if (!result.ok || !isPlainObject(result.payload)) {
            if (button) {
              button.disabled = false;
            }
            setStatus(
              els.reviewerStatus,
              result.network
                ? failureMessage(result)
                : result.status === 400
                  ? "Reviewer request rejected (check reader ID)."
                  : failureMessage(result),
              "error"
            );
            return;
          }
          setStatus(
            els.reviewerStatus,
            "Reviewer deactivated: " +
              String(result.payload.reader_id) +
              " (revoked " +
              String(result.payload.revoked_tokens ?? 0) +
              " active token(s); existing assignments, progress and observations are untouched).",
            "ok"
          );
          loadReviewers();
        });
      }

      function reviveReviewer(readerId, fullName, button) {
        const epoch = state.sessionEpoch;
        if (button) {
          button.disabled = true;
        }
        clearOneTimePanel();
        const mutationToken = beginCredentialMutation("reviewer-revive");
        adminFetch("/api/admin/reviewers/revive", {
          method: "POST",
          body: { reader_id: readerId },
        }).then(function (result) {
          endCredentialMutation(mutationToken);
          if (resultIsStale(result, epoch) || result.status === 401) {
            return;
          }
          if (!result.ok || !isPlainObject(result.payload)) {
            if (button) {
              button.disabled = false;
            }
            setStatus(
              els.reviewerStatus,
              result.network
                ? failureMessage(result)
                : result.status === 400
                  ? "Revive rejected: reviewer is already active or request is invalid."
                  : failureMessage(result),
              "error"
            );
            return;
          }
          const credential = extractOneTimeCredential(result.payload);
          showOneTimeToken(
            credential,
            "Reviewer revived: " +
              String(result.payload.reader_id) +
              (state.mode === "supabase"
                ? ". New one-time access key shown once below; previous credentials remain revoked."
                : ". New synthetic token shown once below; old tokens remain revoked."),
            epoch,
            {
              fullName:
                typeof result.payload.full_name === "string"
                  ? result.payload.full_name
                  : fullName,
              loginEmail: result.payload.login_email,
            }
          );
          loadReviewers();
        });
      }

      function resetReviewerKey(reviewer, button) {
        if (state.mode !== "supabase") {
          setStatus(
            els.reviewerStatus,
            "Access key reset is not supported in fixture mode.",
            "error"
          );
          return;
        }
        const epoch = state.sessionEpoch;
        const readerId = reviewer && reviewer.reader_id ? reviewer.reader_id : "";
        if (button) {
          button.disabled = true;
        }
        clearOneTimePanel();
        const mutationToken = beginCredentialMutation("reviewer-reset-key");
        adminFetch("/api/admin/reviewers/reset-key", {
          method: "POST",
          body: { reader_id: readerId },
        }).then(function (result) {
          endCredentialMutation(mutationToken);
          if (resultIsStale(result, epoch) || result.status === 401) {
            if (button) {
              button.disabled = false;
            }
            return;
          }
          if (button) {
            button.disabled = false;
          }
          if (
            !result.ok ||
            !isPlainObject(result.payload) ||
            result.payload.success !== true ||
            typeof result.payload.access_key !== "string" ||
            !result.payload.access_key
          ) {
            const missingCredential =
              result.ok &&
              isPlainObject(result.payload) &&
              result.payload.success === true;
            if (missingCredential) {
              showOneTimeToken(null, "", epoch);
              setStatus(
                els.reviewerStatus,
                "Reset key response did not include a one-time access key; no key is shown.",
                "error"
              );
              return;
            }
            const message =
              result.status === 400 || result.status === 404 || result.status === 409
                ? "Reset key refused for " +
                  String(readerId) +
                  ": the reviewer may be missing or the request is invalid. No key was changed."
                : failureMessage(result);
            setStatus(els.reviewerStatus, message, "error");
            return;
          }
          showOneTimeToken(
            result.payload.access_key,
            "Access key reset for " +
              String(readerId) +
              ". New key shown once below; the previous key is no longer valid.",
            epoch,
            {
              fullName:
                typeof result.payload.full_name === "string"
                  ? result.payload.full_name
                  : reviewer && typeof reviewer.full_name === "string"
                    ? reviewer.full_name
                    : undefined,
              loginEmail: result.payload.login_email,
            }
          );
          loadReviewers();
        });
      }

      function addReviewer(event) {
        if (event) {
          event.preventDefault();
        }
        const epoch = state.sessionEpoch;
        const readerId = els.readerIdInput.value.trim();
        const siteCode = els.siteCodeInput.value.trim() || "S01";
        if (!isValidCode(readerId) || !isValidCode(siteCode)) {
          setStatus(
            els.reviewerStatus,
            "Reader ID and site code must match [A-Za-z0-9][A-Za-z0-9._:-]{0,127}.",
            "error"
          );
          return;
        }
        let fullName = "";
        const body = { reader_id: readerId, site_code: siteCode };
        if (state.mode === "supabase") {
          fullName = els.fullNameInput.value.trim();
          if (!isValidDisplayName(fullName)) {
            setStatus(
              els.reviewerStatus,
              "Reviewer display name is required in production (1-200 characters, no control characters).",
              "error"
            );
            return;
          }
          body.full_name = fullName;
        }
        els.addReviewerBtn.disabled = true;
        clearOneTimePanel();
        const mutationToken = beginCredentialMutation("reviewer-create");
        adminFetch("/api/admin/reviewers", {
          method: "POST",
          body: body,
        }).then(function (result) {
          endCredentialMutation(mutationToken);
          if (resultIsStale(result, epoch) || result.status === 401) {
            els.addReviewerBtn.disabled = false;
            return;
          }
          els.addReviewerBtn.disabled = false;
          if (!result.ok || !isPlainObject(result.payload)) {
            setStatus(
              els.reviewerStatus,
              result.network
                ? failureMessage(result)
                : result.status === 400
                  ? "Reviewer not created (reader ID may already exist or is invalid)."
                  : failureMessage(result),
              "error"
            );
            return;
          }
          els.readerIdInput.value = "";
          els.fullNameInput.value = "";
          const credential = extractOneTimeCredential(result.payload);
          showOneTimeToken(
            credential,
            "Reviewer created: " +
              String(result.payload.reader_id) +
              " (" +
              String(result.payload.site_code) +
              "). One-time credential shown once below.",
            epoch,
            {
              fullName:
                typeof result.payload.full_name === "string"
                  ? result.payload.full_name
                  : fullName,
              loginEmail: result.payload.login_email,
            }
          );
          loadReviewers();
        });
      }

      // -- Batches --------------------------------------------------------
      function cancelPendingPreview() {
        state.previewSeq += 1;
        const controller = state.previewController;
        state.previewController = null;
        state.previewInFlight = false;
        if (controller) {
          try {
            controller.abort();
          } catch (err) {
            // Ignore best-effort abort errors.
          }
        }
      }

      function updateBatchButtons() {
        els.previewBatchBtn.disabled =
          state.previewInFlight || state.generateInFlight;
        els.generateBatchBtn.disabled =
          state.previewInFlight ||
          state.generateInFlight ||
          !canGenerateBatch(state.batchPreview, els.batchConfig.value);
        // FS21-10: prevent editing the config or replacing it with the example
        // while a Generate request is in flight; the request uses its own
        // snapshot and any programmatic change is noted on completion.
        els.batchConfig.disabled = state.generateInFlight;
        els.loadBatchExampleBtn.disabled = state.generateInFlight;
      }

      // FS21-09: invalidate accepted/pending preview whenever library state may
      // have changed (local import, inventory/encounter refresh, return to the
      // Batch panel). A generated result card may be preserved only for the
      // internal refresh immediately following Generate when explicitly asked.
      function invalidateBatchAfterLibraryChange(reason, options) {
        const opts = options || {};
        const hadPreviewState =
          state.batchPreview !== null || state.previewInFlight;
        state.batchPreview = null;
        cancelPendingPreview();
        if (state.generateInFlight) {
          updateBatchButtons();
          return;
        }
        const preserveGenerated =
          opts.preserveGeneratedResult === true && state.batchResultShown === true;
        if (!preserveGenerated) {
          clearNode(els.batchPreviewContent);
          state.batchResultShown = false;
        }
        updateBatchButtons();
        if (reason && (hadPreviewState || opts.alwaysMessage === true)) {
          setStatus(els.batchPreviewStatus, reason, "info");
        }
      }

      function updateGenerateButton() {
        updateBatchButtons();
      }

      function invalidateBatchPreview(message) {
        state.batchPreview = null;
        state.batchResultShown = false;
        clearNode(els.batchPreviewContent);
        updateBatchButtons();
        if (message) {
          setStatus(els.batchPreviewStatus, message, "info");
        }
      }

      function applyBatchTextChange(message) {
        if (state.generateInFlight) {
          // FS21-10: controls are disabled while generating; if text changes
          // programmatically, record it so the completion can show a snapshot
          // note. The submitted request still uses its original snapshot.
          state.batchConfigChangedDuringGenerate = true;
          state.batchPreview = null;
          state.batchResultShown = false;
          updateBatchButtons();
          setStatus(
            els.batchPreviewStatus,
            "Generating immutable batch… (config text changed during generation; the in-flight result corresponds to the submitted snapshot, and this config needs a new Preview before generating again.)",
            "info"
          );
          return;
        }
        cancelPendingPreview();
        state.batchPreview = null;
        state.batchResultShown = false;
        clearNode(els.batchPreviewContent);
        updateBatchButtons();
        if (message) {
          setStatus(els.batchPreviewStatus, message, "info");
        }
      }

      function badgeForFeasible(feasible) {
        return h("span", {
          className: "badge " + (feasible ? "badge-ok" : "badge-danger"),
          text: feasible ? "feasible" : "not feasible",
        });
      }

      function renderBatchPreview(payload) {
        state.batchResultShown = false;
        clearNode(els.batchPreviewContent);
        const wrap = h("div", {});
        wrap.append(
          h(
            "p",
            {},
            badgeForFeasible(payload.feasible === true),
            " ",
            h("span", {
              className: "muted small",
              text: "Read-only preflight — Generate writes only after explicit click.",
            })
          )
        );
        if (Array.isArray(payload.errors) && payload.errors.length) {
          const list = h("ul", { className: "duplicate-list" });
          for (const err of payload.errors) {
            list.append(h("li", { text: String(err) }));
          }
          wrap.append(h("h3", { text: "Refusals / errors" }), list);
        }
        wrap.append(
          kvTable(
            {
              batch_id: payload.batch_id,
              batch_version: payload.batch_version,
              config_version: payload.config_version,
              seed: payload.seed,
              planned_assignments_total: payload.planned_assignments_total,
              planned_condition_totals: payload.planned_condition_totals,
              reviewer_ids: payload.reviewer_ids,
              phase_order: payload.phase_order,
              early_b7_origins: payload.early_b7_origins,
              config_sha256: payload.config_sha256,
              library_membership_sha256: payload.library_membership_sha256,
              is_pilot: payload.is_pilot,
              eligibility_config_sha256: payload.eligibility_config_sha256,
              requires_writes: payload.requires_writes,
            },
            "none"
          )
        );
        if (isPlainObject(payload.reviewer_summaries)) {
          wrap.append(h("h3", { text: "Reviewer summaries" }));
          for (const readerId of Object.keys(payload.reviewer_summaries)) {
            const summary = payload.reviewer_summaries[readerId];
            const card = h("div", { className: "batch-card" });
            card.append(
              h(
                "p",
                {},
                h("strong", { text: String(readerId) }),
                " ",
                badgeForFeasible(isPlainObject(summary) && summary.sufficient === true)
              ),
              kvTable(isPlainObject(summary) ? summary : {}, "none")
            );
            wrap.append(card);
          }
        }
        const details = h("details", {});
        details.append(
          h("summary", { text: "Raw preview JSON" }),
          h("pre", {
            className: "json-view",
            text: JSON.stringify(payload, null, 2),
          })
        );
        wrap.append(details);
        els.batchPreviewContent.append(wrap);
      }

      function renderBatchManifestCard(manifest, headingPrefix) {
        const card = h("div", { className: "batch-card" });
        const summaryText =
          headingPrefix +
          " " +
          String(manifest.batch_id ?? "") +
          " · v" +
          String(manifest.batch_version ?? "") +
          (manifest.is_pilot === true ? " · PILOT" : "") +
          " · " +
          String(manifest.config_label ?? "(no label)") +
          " · " +
          String(manifest.total_assignments ?? "?") +
          " assignment(s)";
        const details = h("details", {});
        details.append(
          h("summary", { text: summaryText }),
          kvTable(
            {
              batch_id: manifest.batch_id,
              batch_version: manifest.batch_version,
              generator_version: manifest.generator_version,
              config_version: manifest.config_version,
              config_label: manifest.config_label,
              seed: manifest.seed,
              created_at: manifest.created_at,
              actor_ref: manifest.actor_ref,
              reviewer_ids: manifest.reviewer_ids,
              total_assignments: manifest.total_assignments,
              condition_totals: manifest.condition_totals,
              phase_order: manifest.phase_order,
              early_b7_origins: manifest.early_b7_origins,
              config_sha256: manifest.config_sha256,
              library_membership_sha256: manifest.library_membership_sha256,
              is_pilot: manifest.is_pilot,
              eligibility_config_sha256: manifest.eligibility_config_sha256,
            },
            "none"
          ),
          h("pre", {
            className: "json-view",
            text: JSON.stringify(manifest, null, 2),
          })
        );
        card.append(details);
        return card;
      }

      function renderBatches(payload) {
        clearNode(els.batchesList);
        if (!payload || !Array.isArray(payload.batches) || !payload.batches.length) {
          els.batchesList.append(
            h("div", {
              className: "empty-note",
              text: "No assignment batches generated yet.",
            })
          );
          return;
        }
        for (const manifest of payload.batches) {
          if (isPlainObject(manifest)) {
            els.batchesList.append(renderBatchManifestCard(manifest, "Batch"));
          }
        }
      }

      function loadBatches() {
        const epoch = state.sessionEpoch;
        setStatus(els.batchesStatus, "Loading assignment batches…", "info");
        return adminFetch("/api/admin/assignments/batches").then(function (result) {
          if (resultIsStale(result, epoch) || result.status === 401) {
            return;
          }
          if (!result.ok || !isPlainObject(result.payload)) {
            setStatus(els.batchesStatus, failureMessage(result), "error");
            return;
          }
          state.loaded.batches = true;
          renderBatches(result.payload);
          const count = Array.isArray(result.payload.batches)
            ? result.payload.batches.length
            : 0;
          setStatus(
            els.batchesStatus,
            "Loaded " + count + " assignment batch(es).",
            "ok"
          );
        });
      }

      function previewBatch() {
        if (state.previewInFlight || state.generateInFlight) {
          return;
        }
        const snapshot = els.batchConfig.value;
        const parsed = parseBatchConfigText(snapshot);
        if (!parsed.ok) {
          cancelPendingPreview();
          state.batchPreview = null;
          state.batchResultShown = false;
          clearNode(els.batchPreviewContent);
          updateBatchButtons();
          if (parsed.error) {
            setStatus(els.batchPreviewStatus, parsed.error, "error");
          }
          return;
        }
        cancelPendingPreview();
        const seq = state.previewSeq;
        const epoch = state.sessionEpoch;
        let controller = null;
        if (typeof AbortController !== "undefined") {
          controller = new AbortController();
        }
        state.previewController = controller;
        state.previewInFlight = true;
        state.batchPreview = null;
        state.batchResultShown = false;
        clearNode(els.batchPreviewContent);
        updateBatchButtons();
        setStatus(els.batchPreviewStatus, "Running read-only preview…", "info");
        const options = { method: "POST", body: parsed.value };
        if (controller) {
          options.abortController = controller;
        }
        adminFetch("/api/admin/assignments/batches/preview", options).then(function (result) {
          if (seq !== state.previewSeq || state.generateInFlight) {
            return;
          }
          if (resultIsStale(result, epoch)) {
            return;
          }
          if (result.aborted && !result.timeout) {
            state.previewInFlight = false;
            state.previewController = null;
            updateBatchButtons();
            return;
          }
          state.previewInFlight = false;
          state.previewController = null;
          if (result.status === 401) {
            return;
          }
          if (snapshot !== els.batchConfig.value) {
            state.batchPreview = null;
            state.batchResultShown = false;
            clearNode(els.batchPreviewContent);
            updateBatchButtons();
            setStatus(
              els.batchPreviewStatus,
              "Config changed — run Preview again before generating.",
              "info"
            );
            return;
          }
          if (!result.ok || !isPlainObject(result.payload)) {
            state.batchPreview = null;
            state.batchResultShown = false;
            clearNode(els.batchPreviewContent);
            updateBatchButtons();
            setStatus(els.batchPreviewStatus, failureMessage(result), "error");
            return;
          }
          const payload = result.payload;
          state.batchPreview = {
            input: snapshot,
            feasible: payload.feasible === true,
            payload: payload,
          };
          renderBatchPreview(payload);
          updateBatchButtons();
          setStatus(
            els.batchPreviewStatus,
            payload.feasible === true
              ? "Preview feasible (read-only; no writes). Generate is now enabled for this exact config."
              : "Preview is not feasible — resolve the refusal(s) before generating.",
            payload.feasible === true ? "ok" : "error"
          );
        });
      }

      function generateBatch() {
        if (state.generateInFlight || state.previewInFlight) {
          return;
        }
        const submittedText = els.batchConfig.value;
        if (!canGenerateBatch(state.batchPreview, submittedText)) {
          setStatus(
            els.batchPreviewStatus,
            "Run Preview for the exact current config first; Generate is disabled until a feasible preview.",
            "error"
          );
          updateBatchButtons();
          return;
        }
        const parsed = parseBatchConfigText(submittedText);
        if (!parsed.ok) {
          setStatus(els.batchPreviewStatus, parsed.error, "error");
          return;
        }
        const previewPayload = isPlainObject(state.batchPreview.payload)
          ? state.batchPreview.payload
          : null;
        const epoch = state.sessionEpoch;
        // Invalidate any pending/previous preview before starting Generate so
        // a stale preview response can never re-enable Generate afterwards.
        cancelPendingPreview();
        state.generateInFlight = true;
        state.batchConfigChangedDuringGenerate = false;
        state.batchPreview = null;
        state.batchResultShown = false;
        updateBatchButtons();
        setStatus(els.batchPreviewStatus, "Generating immutable batch…", "info");
        adminFetch("/api/admin/assignments/batches", {
          method: "POST",
          body: parsed.value,
        }).then(function (result) {
          if (resultIsStale(result, epoch)) {
            return;
          }
          const changedDuringGenerate =
            state.batchConfigChangedDuringGenerate ||
            submittedText !== els.batchConfig.value;
          state.batchConfigChangedDuringGenerate = false;
          state.generateInFlight = false;
          updateBatchButtons();
          const snapshotNote = changedDuringGenerate
            ? " Note: config text changed during generation; this result corresponds to the submitted snapshot, not the current textarea. Preview the current config before generating again."
            : "";
          if (result.status === 401) {
            return;
          }
          if (!result.ok || !isPlainObject(result.payload)) {
            state.batchPreview = null;
            state.batchResultShown = false;
            updateBatchButtons();
            const definitive = result.status === 400 || result.status === 409;
            if (definitive && result.status === 409 && isPlainObject(result.payload) && result.payload.error === "insufficient_library") {
              const info = describeApiError(result.status, result.payload);
              clearNode(els.batchPreviewContent);
              const list = h("ul", { className: "duplicate-list" });
              for (const err of info.errors) {
                list.append(h("li", { text: String(err) }));
              }
              els.batchPreviewContent.append(
                h("p", { text: info.message }),
                list
              );
              setStatus(
                els.batchPreviewStatus,
                info.message +
                  " Re-run Preview after resolving; nothing was written." +
                  snapshotNote,
                "error"
              );
            } else if (definitive) {
              clearNode(els.batchPreviewContent);
              setStatus(
                els.batchPreviewStatus,
                failureMessage(result) +
                  " Nothing was written; preview again after fixing." +
                  snapshotNote,
                "error"
              );
            } else {
              // Network/timeout/502/5xx/other non-definitive outcomes are
              // ambiguous: the batch may have been committed before the
              // response was lost. Never claim nothing was written.
              clearNode(els.batchPreviewContent);
              setStatus(
                els.batchPreviewStatus,
                modeAwareCopy(
                  "Outcome uncertain: the synthetic backend response failed or was lost (network/timeout/5xx/502). The batch may or may not have been generated. Refreshing the batch list — check existing batches before retrying; do not blindly resubmit.",
                  "Outcome uncertain: the admin API response failed or was lost (network/timeout/5xx/502). The batch may or may not have been generated. Refreshing the batch list — check existing batches before retrying; do not blindly resubmit."
                ) + snapshotNote,
                "error"
              );
              loadBatches();
              loadInventory(undefined, { skipBatchInvalidation: true });
              if (state.loaded.encounters) {
                loadEncounters({ skipBatchInvalidation: true });
              }
            }
            return;
          }
          const manifest = result.payload;
          const mismatches = previewManifestHashMismatches(previewPayload, manifest);
          state.batchPreview = null;
          state.batchResultShown = true;
          updateBatchButtons();
          clearNode(els.batchPreviewContent);
          if (mismatches.length) {
            els.batchPreviewContent.append(
              h("div", {
                className: "warn-inline",
                text:
                  "Warning: preview and generated manifest hashes differ (" +
                  mismatches.join(", ") +
                  "). The config or library membership may have changed between Preview and Generate (including external concurrent changes). Review existing batches and run Preview again before generating further batches.",
              })
            );
          }
          els.batchPreviewContent.append(
            renderBatchManifestCard(manifest, "Generated batch")
          );
          let generatedStatus =
            "Generated " +
            String(manifest.batch_id) +
            " (version " +
            String(manifest.batch_version) +
            ") with " +
            String(manifest.total_assignments) +
            " assignment(s). Preview again before generating another batch.";
          if (mismatches.length) {
            generatedStatus +=
              " Warning: preview and generated manifest hashes differ (" +
              mismatches.join(", ") +
              "); review existing batches and re-preview before further generation.";
          }
          generatedStatus += snapshotNote;
          setStatus(
            els.batchPreviewStatus,
            generatedStatus,
            mismatches.length ? "error" : "ok"
          );
          loadBatches();
          loadInventory(undefined, { skipBatchInvalidation: true });
          if (state.loaded.encounters) {
            loadEncounters({ skipBatchInvalidation: true });
          }
        });
      }

      function loadExampleTemplate() {
        if (state.generateInFlight) {
          return;
        }
        let reviewerId = "REPLACE_WITH_REVIEWER_ID";
        if (state.reviewers.length) {
          const active = state.reviewers.find(function (r) {
            return r && r.active === true;
          });
          const chosen = active || state.reviewers[0];
          if (chosen && isValidCode(chosen.reader_id)) {
            reviewerId = chosen.reader_id;
          }
        }
        els.batchConfig.value = buildExampleBatchConfig(reviewerId);
        applyBatchTextChange(
          "Inserted provisional example template (not approved). Adjust fields and run Preview before generating."
        );
      }

      // -- Export / runtime modes / session / boot -----------------------
      function downloadExport() {
        if (state.mode !== "supabase") {
          setStatus(
            els.exportStatus,
            "Export download is available in production mode only; use the CLI guidance for the fixture.",
            "error"
          );
          return;
        }
        const scope = els.exportScopeSelect.value;
        if (scope !== "pilot" && scope !== "formal" && scope !== "all") {
          setStatus(els.exportStatus, "Select a valid export scope (pilot, formal or all).", "error");
          return;
        }
        const epoch = state.sessionEpoch;
        els.downloadExportBtn.disabled = true;
        setStatus(els.exportStatus, "Requesting " + scope + " export…", "info");
        adminFetch("/api/admin/export", {
          method: "POST",
          body: { scope: scope },
        }).then(function (result) {
          if (resultIsStale(result, epoch) || result.status === 401) {
            els.downloadExportBtn.disabled = false;
            return;
          }
          els.downloadExportBtn.disabled = false;
          if (
            !result.ok ||
            result.payload === null ||
            result.payload === undefined
          ) {
            setStatus(els.exportStatus, failureMessage(result), "error");
            return;
          }
          const payload = result.payload;
          let sourceDate = null;
          if (isPlainObject(payload)) {
            sourceDate =
              payload.exported_at ??
              payload.generated_at ??
              payload.created_at ??
              null;
          }
          const filename = buildExportFilename(
            scope,
            sourceDate === null ? new Date() : sourceDate
          );
          if (!filename) {
            setStatus(
              els.exportStatus,
              "Export bundle could not be named; no download was started.",
              "error"
            );
            return;
          }
          let jsonText = null;
          try {
            jsonText = JSON.stringify(payload, null, 2);
          } catch (err) {
            jsonText = null;
          }
          if (
            typeof jsonText !== "string" ||
            typeof Blob === "undefined" ||
            typeof URL === "undefined" ||
            typeof URL.createObjectURL !== "function" ||
            typeof document === "undefined" ||
            typeof document.createElement !== "function"
          ) {
            setStatus(
              els.exportStatus,
              "Browser download is unavailable in this environment; no file was saved.",
              "error"
            );
            return;
          }
          let objectUrl = null;
          let anchor = null;
          let appended = false;
          try {
            const blob = new Blob([jsonText], { type: "application/json" });
            objectUrl = URL.createObjectURL(blob);
            anchor = document.createElement("a");
            anchor.href = objectUrl;
            anchor.download = filename;
            anchor.rel = "noopener";
            anchor.setAttribute("hidden", "");
            if (document.body && typeof document.body.appendChild === "function") {
              document.body.appendChild(anchor);
              appended = true;
            }
            if (typeof anchor.click === "function") {
              anchor.click();
            }
          } catch (err) {
            setStatus(
              els.exportStatus,
              "Export bundle could not be downloaded. Nothing was saved.",
              "error"
            );
            return;
          } finally {
            if (
              appended &&
              document.body &&
              typeof document.body.removeChild === "function"
            ) {
              try {
                document.body.removeChild(anchor);
              } catch (err) {
                // Ignore cleanup failure.
              }
            }
            if (objectUrl && typeof URL.revokeObjectURL === "function") {
              try {
                URL.revokeObjectURL(objectUrl);
              } catch (err) {
                // Ignore cleanup failure.
              }
            }
          }
          clearNode(els.exportSummary);
          els.exportSummary.append(
            dataBlock(
              "Export summary",
              kvTable(summarizeExportBundle(payload), "none")
            )
          );
          setStatus(
            els.exportStatus,
            "Downloaded " +
              filename +
              ". Exports remain restricted to authorized research staff.",
            "ok"
          );
        });
      }

      function applyUnavailableUI() {
        setLiveAnnouncement("");
        setStatus(els.prodLoginStatus, "", "");
        els.unavailableView.hidden = false;
        els.sessionView.hidden = true;
        els.consoleView.hidden = true;
        els.syntheticBanner.hidden = true;
        els.fixturePill.hidden = true;
        els.studyStatusPill.hidden = true;
        els.fixtureSession.hidden = true;
        els.productionSession.hidden = true;
        els.appSubtitle.textContent = "Research Admin";
        try {
          document.title = "FractureScore · Admin console unavailable";
        } catch (err) {
          // Ignore title assignment failures in minimal hosts.
        }
      }

      function applyFixtureUI() {
        els.unavailableView.hidden = true;
        els.sessionView.hidden = false;
        els.consoleView.hidden = true;
        els.syntheticBanner.hidden = false;
        els.fixturePill.hidden = false;
        els.studyStatusPill.hidden = true;
        els.fixtureSession.hidden = false;
        els.productionSession.hidden = true;
        els.fullNameField.hidden = true;
        els.fixtureExportGuidance.hidden = false;
        els.productionExport.hidden = true;
        els.exportHeading.textContent = "Staff-only export (CLI only)";
        els.importHeading.textContent = "Import synthetic image pairs";
        els.importDescription.textContent = "";
        els.importDescription.hidden = true;
        els.reviewersDescription.textContent =
          "Pseudonymous synthetic reviewers from /api/admin/reviewers. New or revived one-time credentials are displayed once and never stored by this console. Production accounts require a display name; fixture reviewers keep using the fixture token flow.";
        els.sessionHeading.textContent = "Staff session (synthetic fixture)";
        els.readerIdInput.placeholder = "synthetic-surgeon-2";
        els.encEditMetadataInput.placeholder = "";
        els.disconnectBtn.textContent = "Disconnect & clear token";
        els.appSubtitle.textContent = "Staff admin console";
        try {
          document.title = "FractureScore · Synthetic Admin Fixture";
        } catch (err) {
          // Ignore title assignment failures in minimal hosts.
        }
      }

      function applyProductionUI(modeInfo) {
        els.unavailableView.hidden = true;
        els.sessionView.hidden = false;
        els.consoleView.hidden = true;
        els.syntheticBanner.hidden = true;
        els.fixturePill.hidden = true;
        els.studyStatusPill.hidden = true;
        els.fixtureSession.hidden = true;
        els.productionSession.hidden = false;
        els.fullNameField.hidden = false;
        els.fixtureExportGuidance.hidden = true;
        els.productionExport.hidden = false;
        els.exportHeading.textContent = "Staff export";
        els.importHeading.textContent = "Import Image Pairs";
        els.importDescription.textContent = "";
        els.importDescription.hidden = true;
        els.reviewersDescription.textContent =
          "Reviewers from /api/admin/reviewers. New or revived one-time credentials are displayed once and never stored by this console. Production accounts require a display name.";
        els.sessionView.classList.toggle("production-login", true);
        els.sessionHeading.textContent = "Research Admin sign in";
        els.readerIdInput.placeholder = "SYN-R1";
        els.encEditMetadataInput.placeholder = '{"site": "S01"}';
        els.disconnectBtn.textContent = "Sign out";
        els.appSubtitle.textContent = "Research Admin";
        els.reviewerTokenHeading.textContent = "One-time reviewer access key";
        state.reviewerAppUrl =
          (modeInfo && modeInfo.reviewerAppUrl) || null;
        try {
          document.title = "FractureScore · Research Admin";
        } catch (err) {
          // Ignore title assignment failures in minimal hosts.
        }
      }

      function resolveModeAndApply() {
        const root =
          typeof globalThis !== "undefined"
            ? globalThis
            : typeof window !== "undefined"
              ? window
              : {};
        const runtimeLib = root.FSAdminRuntime;
        const rawConfig = root.FS_ADMIN_RUNTIME_CONFIG;
        if (
          !runtimeLib ||
          typeof runtimeLib.parseAdminRuntimeConfig !== "function"
        ) {
          state.mode = "unavailable";
          applyUnavailableUI();
          return false;
        }
        const origin =
          typeof location !== "undefined" &&
          location &&
          typeof location.origin === "string"
            ? location.origin
            : undefined;
        let parsed = null;
        try {
          parsed = runtimeLib.parseAdminRuntimeConfig(rawConfig, origin);
        } catch (err) {
          parsed = null;
        }
        if (!parsed || parsed.ok !== true) {
          state.mode = "unavailable";
          applyUnavailableUI();
          return false;
        }
        state.runtimeLib = runtimeLib;
        if (parsed.mode === "fixture") {
          state.mode = "fixture";
          applyFixtureUI();
          return true;
        }
        let runtime = null;
        try {
          runtime = runtimeLib.createAdminRuntime(rawConfig, {
            locationOrigin: origin,
            fetch: function (url, init) {
              return fetch(url, init);
            },
          });
        } catch (err) {
          runtime = null;
        }
        if (!runtime || runtime.ok !== true) {
          state.mode = "unavailable";
          applyUnavailableUI();
          return false;
        }
        state.mode = "supabase";
        state.runtime = runtime;
        if (typeof runtime.onSessionChange === "function") {
          if (typeof state.unsubscribeSessionChange === "function") {
            state.unsubscribeSessionChange();
          }
          state.unsubscribeSessionChange = runtime.onSessionChange(
            handleRuntimeSessionChange
          );
        }
        state.reviewerAppUrl =
          (typeof runtime.getConfig === "function" &&
            runtime.getConfig() &&
            runtime.getConfig().reviewerAppUrl) ||
          parsed.reviewerAppUrl ||
          null;
        applyProductionUI(parsed);
        return true;
      }

      function enterProductionConsole() {
        els.sessionView.hidden = true;
        els.consoleView.hidden = false;
        els.disconnectBtn.hidden = false;
        state.sessionActive = true;
        setStatus(els.prodLoginStatus, "", "");
        loadInventory();
        loadDashboardSections();
      }

      function productionSignIn(event) {
        if (event) {
          event.preventDefault();
        }
        if (
          state.mode !== "supabase" ||
          !state.runtime ||
          !state.runtime.ok ||
          state.authBusy
        ) {
          return;
        }
        const email = els.adminEmail.value.trim();
        const password = els.adminPassword.value;
        if (!email || !password) {
          setStatus(
            els.prodLoginStatus,
            "Enter your admin email and password.",
            "error"
          );
          return;
        }
        const epoch = beginSessionEpoch();
        state.authBusy = true;
        els.prodLoginBtn.disabled = true;
        setStatus(els.prodLoginStatus, "Signing in…", "info");
        state.runtime.signIn(email, password).then(
          function (result) {
            els.adminPassword.value = "";
            if (epoch !== state.sessionEpoch) {
              return;
            }
            state.authBusy = false;
            els.prodLoginBtn.disabled = false;
            if (!result || result.ok !== true) {
              setStatus(
                els.prodLoginStatus,
                (state.runtimeLib &&
                  state.runtimeLib.SIGN_IN_FAILED_MESSAGE) ||
                  "Sign-in failed. Check your email and password.",
                "error"
              );
              return;
            }
            enterProductionConsole();
          },
          function () {
            els.adminPassword.value = "";
            if (epoch !== state.sessionEpoch) {
              return;
            }
            state.authBusy = false;
            els.prodLoginBtn.disabled = false;
            setStatus(
              els.prodLoginStatus,
              (state.runtimeLib &&
                state.runtimeLib.SIGN_IN_FAILED_MESSAGE) ||
                "Sign-in failed. Check your email and password.",
              "error"
            );
          }
        );
      }

      function restoreProductionSession() {
        if (
          state.mode !== "supabase" ||
          !state.runtime ||
          !state.runtime.ok
        ) {
          return;
        }
        const epoch = state.sessionEpoch;
        state.restoreInFlight = true;
        const restoreMessage = "Restoring your session…";
        // Avoid flashing restore copy on an ordinary signed-out visit.
        const restoreNotice = setTimeout(function () {
          if (epoch === state.sessionEpoch && !els.prodLoginStatus.textContent) {
            setStatus(els.prodLoginStatus, restoreMessage, "info");
          }
        }, 250);
        function clearRestoreNotice() {
          if (els.prodLoginStatus.textContent === restoreMessage) {
            setStatus(els.prodLoginStatus, "", "");
            const live = byId("liveRegion");
            if (live && live.textContent === restoreMessage) {
              live.textContent = "";
            }
          }
        }
        Promise.resolve(state.runtime.restoreSession()).then(
          function (result) {
            clearTimeout(restoreNotice);
            if (epoch !== state.sessionEpoch) {
              state.restoreInFlight = false;
              return;
            }
            state.restoreInFlight = false;
            clearRestoreNotice();
            if (result && result.ok === true) {
              if (!state.sessionActive) {
                enterProductionConsole();
              }
              return;
            }
            if (result && result.hadSession === true) {
              showSession(
                "Session expired. Sign in again with an authorized admin account.",
                "error"
              );
            }
          },
          function () {
            clearTimeout(restoreNotice);
            if (epoch === state.sessionEpoch) {
              state.restoreInFlight = false;
              clearRestoreNotice();
            }
          }
        );
      }

      function connect(event) {
        if (event) {
          event.preventDefault();
        }
        if (state.connectInFlight) {
          return;
        }
        const raw = els.adminToken.value.trim();
        if (!raw) {
          setStatus(
            els.sessionStatus,
            "Paste the synthetic admin token printed by the seed-demo / admin-token output.",
            "error"
          );
          return;
        }
        if (raw.length < 16 || raw.length > 256) {
          setStatus(
            els.sessionStatus,
            "Admin token must be 16–256 characters.",
            "error"
          );
          return;
        }
        const epoch = beginSessionEpoch();
        state.connectInFlight = true;
        state.token = raw;
        els.adminToken.value = "";
        els.connectBtn.disabled = true;
        setStatus(els.sessionStatus, "Testing connection with inventory fetch…", "info");
        adminFetch("/api/admin/library/inventory", { handle401: false }).then(function (result) {
          if (resultIsStale(result, epoch)) {
            return;
          }
          state.connectInFlight = false;
          els.connectBtn.disabled = false;
          if (epoch !== state.sessionEpoch) {
            return;
          }
          if (!result.ok || !isPlainObject(result.payload)) {
            state.token = "";
            const message =
              result.status === 401
                ? "Connection rejected (401). Check the synthetic admin token; token cleared."
                : result.status === 426
                  ? "Connection rejected: client contract outdated (426)."
                  : failureMessage(result);
            setStatus(els.sessionStatus, message, "error");
            return;
          }
          els.sessionView.hidden = true;
          els.consoleView.hidden = false;
          els.disconnectBtn.hidden = false;
          setStatus(els.sessionStatus, "", "");
          state.loaded.inventory = true;
          renderInventory(result.payload);
          setStatus(
            els.inventoryStatus,
            "Connected. Inventory loaded from synthetic backend.",
            "ok"
          );
          loadDashboardSections();
        });
      }

      // -- Event wiring ---------------------------------------------------
      if (!resolveModeAndApply()) {
        return;
      }
      els.sessionForm.addEventListener("submit", connect);
      els.prodLoginForm.addEventListener("submit", productionSignIn);
      els.disconnectBtn.addEventListener("click", disconnect);
      els.refreshInventoryBtn.addEventListener("click", function () {
        loadInventory();
      });
      els.refreshSettingsBtn.addEventListener("click", function () {
        loadSettings();
      });
      els.settingsForm.addEventListener("submit", saveDailyGoal);
      els.refreshProgressBtn.addEventListener("click", function () {
        loadProgress();
      });
      if (els.refreshRevisedBtn) {
        els.refreshRevisedBtn.addEventListener("click", function () {
          loadRevised();
        });
      }
      els.revisedRefreshLibraryBtn.addEventListener("click", loadRevisedLibrary);
      els.revisedImportBtn.addEventListener("click", submitRevisedImport);
      els.revisedPreviewBtn.addEventListener("click", previewRevisedBatch);
      els.revisedConfirm.addEventListener("change", syncRevisedActivate);
      els.revisedBatchConfig.addEventListener("input", function () { revisedPreviewed = null; els.revisedActivateBtn.disabled = true; });
      els.revisedActivateBtn.addEventListener("click", activateRevisedBatch);
      els.importPairForm.addEventListener("submit", submitImportForm);
      [
        ["patient", els.importPatientInput],
        ["timepoint", els.importTimepointInput],
        ["postoperativeDay", els.importPostopInput],
        ["fracture", els.importFractureInput],
        ["fixation", els.importFixationInput],
        ["comments", els.importCommentsInput],
      ].forEach(function (item) {
        item[1].addEventListener("input", function () {
          cancelPendingDuplicate();
          markImportFieldTouched(item[0]);
          refreshImportValidation();
        });
        item[1].addEventListener("blur", function () {
          markImportFieldTouched(item[0]);
          refreshImportValidation();
        });
      });
      wireDropzone("AP");
      wireDropzone("lateral");
      els.duplicateAck.addEventListener("change", updateDuplicateResubmitState);
      els.duplicateResubmitBtn.addEventListener("click", doDuplicateResubmit);
      els.refreshEncountersBtn.addEventListener("click", function () {
        loadEncounters();
      });
      els.encSearchInput.addEventListener("input", function () {
        state.encounters.search = els.encSearchInput.value;
        state.encounters.page = 0;
        renderEncounters();
      });
      els.encSortSelect.addEventListener("change", function () {
        state.encounters.sortKey = els.encSortSelect.value;
        state.encounters.page = 0;
        renderEncounters();
      });
      els.encSortDirBtn.addEventListener("click", function () {
        state.encounters.sortDir =
          state.encounters.sortDir === "asc" ? "desc" : "asc";
        els.encSortDirBtn.textContent =
          state.encounters.sortDir === "asc" ? "Ascending" : "Descending";
        state.encounters.page = 0;
        renderEncounters();
      });
      els.encounterEditForm.addEventListener("submit", saveEncounterEdit);
      els.encEditCancelBtn.addEventListener("click", cancelEncounterEdit);
      els.encPrevBtn.addEventListener("click", function () {
        if (state.encounters.page > 0) {
          state.encounters.page -= 1;
          renderEncounters();
        }
      });
      els.encNextBtn.addEventListener("click", function () {
        const visible = filterAndSortEncounters(state.encounters.items, {
          search: state.encounters.search,
          sortKey: state.encounters.sortKey,
          sortDir: state.encounters.sortDir,
        });
        const totalPages = Math.max(
          1,
          Math.ceil(visible.length / state.encounters.pageSize)
        );
        if (state.encounters.page < totalPages - 1) {
          state.encounters.page += 1;
          renderEncounters();
        }
      });
      els.reviewerForm.addEventListener("submit", addReviewer);
      els.refreshReviewersBtn.addEventListener("click", function () {
        loadReviewers();
      });
      els.copyReviewerTokenBtn.addEventListener("click", copyOneTimeToken);
      els.dismissReviewerTokenBtn.addEventListener("click", dismissOneTimeToken);
      els.copyReviewerLinkBtn.addEventListener("click", copyReviewerLink);
      els.batchConfig.addEventListener("input", function () {
        const hadPendingOrPreview =
          Boolean(state.batchPreview) || state.previewInFlight;
        applyBatchTextChange(
          hadPendingOrPreview
            ? "Config changed — run Preview again before generating."
            : ""
        );
      });
      els.loadBatchExampleBtn.addEventListener("click", loadExampleTemplate);
      els.previewBatchBtn.addEventListener("click", previewBatch);
      els.generateBatchBtn.addEventListener("click", generateBatch);
      els.refreshBatchesBtn.addEventListener("click", function () {
        invalidateBatchAfterLibraryChange(
          "Batches refreshed — preview invalidated; run Preview again before generating."
        );
        loadBatches();
      });
      els.exportScopeSelect.addEventListener("change", function () {
        state.exportScopeTouched = true;
      });
      els.downloadExportBtn.addEventListener("click", downloadExport);

      updateImportButtonState();
      updateBatchButtons();
      showSession("", "");
      if (state.mode === "supabase") {
        restoreProductionSession();
      }
    }

    return {
      CLIENT_CONTRACT: CLIENT_CONTRACT,
      MAX_PAIRS: MAX_PAIRS,
      MAX_PROJECTION_BYTES: MAX_PROJECTION_BYTES,
      MAX_DECODED_TOTAL_BYTES: MAX_DECODED_TOTAL_BYTES,
      MAX_MANIFEST_BYTES: MAX_MANIFEST_BYTES,
      MAX_METADATA_BYTES: MAX_METADATA_BYTES,
      ID_RE: ID_RE,
      HEALING_WINDOWS: HEALING_WINDOWS,
      ORIENTATION_VALUES: ORIENTATION_VALUES,
      PG_INT4_MAX: PG_INT4_MAX,
      MAX_COMMENTS_CHARS: MAX_COMMENTS_CHARS,
      escapeHtml: escapeHtml,
      isPlainObject: isPlainObject,
      isValidCode: isValidCode,
      utf8ByteLength: utf8ByteLength,
      canonicalAsciiJson: canonicalAsciiJson,
      bytesToBase64: bytesToBase64,
      base64DecodedLength: base64DecodedLength,
      detectImageType: detectImageType,
      preflightImageStructure: preflightImageStructure,
      describeImageStructure: describeImageStructure,
      projectionContentError: projectionContentError,
      slugTimepoint: slugTimepoint,
      deriveEncounterCode: deriveEncounterCode,
      parsePostopDayText: parsePostopDayText,
      buildCommentsMetadata: buildCommentsMetadata,
      validateImportPairFields: validateImportPairFields,
      parsePairFilenames: parsePairFilenames,
      parseNonNegativeIntText: parseNonNegativeIntText,
      parseMetadataInput: parseMetadataInput,
      buildImportManifest: buildImportManifest,
      parseBatchConfigText: parseBatchConfigText,
      canGenerateBatch: canGenerateBatch,
      previewManifestHashMismatches: previewManifestHashMismatches,
      buildExampleBatchConfig: buildExampleBatchConfig,
      parseDailyGoalInput: parseDailyGoalInput,
      isValidDisplayName: isValidDisplayName,
      extractOneTimeCredential: extractOneTimeCredential,
      validateEncounterUpdateInput: validateEncounterUpdateInput,
      filterAndSortEncounters: filterAndSortEncounters,
      buildExportFilename: buildExportFilename,
      summarizeExportBundle: summarizeExportBundle,
      describeApiError: describeApiError,
      describeDuplicate: describeDuplicate,
      formatBytes: formatBytes,
      _boot: _boot,
    };
  }
);
