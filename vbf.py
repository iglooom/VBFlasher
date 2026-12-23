#!/usr/bin/env python3
"""VBF container parsing + UDS/ISO-TP transport for VBFlasher.

The VBF parser is the probe-to-EOF variant from pscm_flash.py / ipma_flash.py
(handles the Hexview 0x20 separator; refuses a walk that leaves trailing bytes).
The transport is the hardware-proven ISO-TP client: TX/RX padding to DLC=8,
0x78 responsePending as CONTINUE with a clock that restarts on every pending
frame, 0x21 busyRepeatRequest retry.
"""
import binascii
import hashlib
import os
import re
import socket
import struct
import sys
import threading
import time
import zlib

# ---- ISO-TP socket options (linux/can/isotp.h) --------------------------
CAN_ISOTP = 6
SOL_CAN_ISOTP = 106
CAN_ISOTP_OPTS = 1
CAN_ISOTP_TX_PADDING = 0x004
CAN_ISOTP_RX_PADDING = 0x008

NRC = {
    0x10: "generalReject", 0x11: "serviceNotSupported",
    0x12: "subFunctionNotSupported", 0x13: "incorrectMessageLength",
    0x21: "busyRepeatRequest", 0x22: "conditionsNotCorrect",
    0x24: "requestSequenceError", 0x31: "requestOutOfRange",
    0x33: "securityAccessDenied", 0x35: "invalidKey",
    0x36: "exceedNumberOfAttempts", 0x37: "requiredTimeDelayNotExpired",
    0x70: "uploadDownloadNotAccepted", 0x71: "transferDataSuspended",
    0x72: "generalProgrammingFailure", 0x73: "wrongBlockSequenceCounter",
    0x78: "responsePending", 0x7E: "subFunctionNotSupportedInActiveSession",
    0x7F: "serviceNotSupportedInActiveSession",
}

# NRC 0x21 busyRepeatRequest retry policy. The ECU is ALIVE and answering but
# not ready to serve this request; retrying is correct, retrying forever is not
# (see Ecu.req). Linear back-off: attempt n sleeps n * BUSY_BACKOFF, so the
# default budget spans ~1.65 s before the negative is handed to the caller.
BUSY_RETRIES = 5
BUSY_BACKOFF = 0.11


def did_status(r):
    """Describe the outcome of a `22 <DID>` read for the operator.

    Distinguishes the three cases an ident read can land in, which look
    identical ("-") if you only report the decoded value:
      * no answer at all  -> the module really is silent on this bus
      * a negative        -> the module is ALIVE and deliberately refusing
      * a positive        -> None (nothing to report)
    """
    if r is None:
        return "no response"
    if len(r) >= 3 and r[0] == 0x7F:
        nrc = r[2]
        return "refused: NRC %02X %s" % (nrc, NRC.get(nrc, "?"))
    if not r or r[0] != 0x62:
        return "unexpected: " + fmt(r)
    return None


def human(n):
    for u, d in (("MiB", 1 << 20), ("KiB", 1 << 10)):
        if n >= d:
            return "%.1f %s" % (n / d, u)
    return "%d B" % n


def fmt(r):
    if r is None:
        return "<timeout>"
    if len(r) >= 3 and r[0] == 0x7F:
        return f"NRC {r[2]:02X} {NRC.get(r[2], '?')}"
    return r.hex().upper()


# DTC status-byte bits (ISO 14229 DTCStatusMask)
DTC_STATUS_BITS = [
    (0x01, "testFailed"),
    (0x02, "testFailedThisOpCycle"),
    (0x04, "pendingDTC"),
    (0x08, "confirmedDTC"),
    (0x10, "testNotCompletedSinceLastClear"),
    (0x20, "testFailedSinceLastClear"),
    (0x40, "testNotCompletedThisOpCycle"),
    (0x80, "warningIndicatorRequested"),
]


def dtc_code(dtc: int) -> str:
    """Format a 3-byte UDS DTC as the standard code, e.g. 0x030100 -> 'P0301-00'.

    The high TWO bytes are the ISO 15031 code (letter + 4 digits); the low byte
    is the failure-type / subtype, shown after a dash.
    """
    code16 = (dtc >> 8) & 0xFFFF
    fail = dtc & 0xFF
    letter = "PCBU"[(code16 >> 14) & 0x3]
    d1 = (code16 >> 12) & 0x3
    rest = code16 & 0x0FFF
    return f"{letter}{d1}{rest:03X}-{fail:02X}"


def dtc_status_str(status: int) -> str:
    on = [name for bit, name in DTC_STATUS_BITS if status & bit]
    return ", ".join(on) if on else "-"


# "actual" fault = any real-fault bit set, i.e. NOT just the not-completed
# housekeeping bits (testNotCompletedSinceLastClear 0x10,
# testNotCompletedThisOpCycle 0x40). A bench/offline module reports mostly
# 0x50 (both not-completed) — those are noise, not present faults.
DTC_NOTCOMPLETED_MASK = 0x10 | 0x40


def dtc_is_actual(status: int) -> bool:
    return (status & ~DTC_NOTCOMPLETED_MASK) != 0


# --------------------------------------------------------------------------
# LZSS (data_format_identifier = 0x10)
# --------------------------------------------------------------------------
# Ford/Volvo compress a block with LZSS (Okumura, EI=10, EJ=4, P=1; 1 KiB ring
# initialised to 0x20). The stored block crc16 and the erase region are over the
# DECOMPRESSED bytes, but the RequestDownload transmits the COMPRESSED bytes
# verbatim with dataFormatIdentifier 0x10 (the ECU decompresses internally).
# Verified byte-for-byte against the UCDS IPC flash capture
# (ucds_flash_rebuild.log): 34 10 44 <addr> <compressed-len>, payload == on-disk
# compressed block, erase = decompressed size.
_LZSS_EI, _LZSS_EJ, _LZSS_P = 10, 4, 1
_LZSS_N = 1 << _LZSS_EI


def lzss_decode(c):
    """Decode a Ford/Volvo LZSS block.

    Flat (distance, length) LZ77 decode. The format's 1 KiB ring buffer is not
    materialised: a ring cell is BY CONSTRUCTION the output byte 1..1024
    positions back, so a match is a plain back-copy into the output and the
    hot path becomes a C-level `bytearray` slice-extend instead of a Python
    per-byte loop. The pre-initialised ring (all 0x20) only matters for a match
    that reaches before the start of the output; that case is handled
    explicitly and yields 0x20, exactly as a real ring would.

    The bit reader keeps an int accumulator and takes 9 or 15 bits at a time
    instead of looping once per bit, which was the actual cost: the previous
    per-bit `bits()` helper ran ~15 Python calls per output byte and decoded a
    16 MiB payload in ~12 s.

    Equivalence with the straightforward ring implementation
    (`_lzss_decode_ref`) is asserted by selftest over every compressed file in
    the corpus plus 4000 randomised streams, including matches into the virgin
    ring. Do not "simplify" the distance arithmetic without re-running it.
    """
    out = bytearray()
    append = out.append
    acc = nb = idx = 0
    L = len(c)
    while True:
        # 1 flag bit
        if nb < 1:
            if idx >= L:
                break
            acc = (acc << 8) | c[idx]
            idx += 1
            nb = 8
        nb -= 1
        flag = (acc >> nb) & 1
        acc &= (1 << nb) - 1
        if flag:
            # literal: 8 bits
            while nb < 8:
                if idx >= L:
                    return bytes(out)
                acc = (acc << 8) | c[idx]
                idx += 1
                nb += 8
            nb -= 8
            append((acc >> nb) & 0xFF)
            acc &= (1 << nb) - 1
        else:
            # match: EI position bits + EJ length bits
            while nb < _LZSS_EI + _LZSS_EJ:
                if idx >= L:
                    return bytes(out)
                acc = (acc << 8) | c[idx]
                idx += 1
                nb += 8
            nb -= _LZSS_EI + _LZSS_EJ
            tok = (acc >> nb) & ((1 << (_LZSS_EI + _LZSS_EJ)) - 1)
            acc &= (1 << nb) - 1
            i = tok >> _LZSS_EJ
            if i == 0:                      # end marker
                break
            i -= 1
            n = (tok & ((1 << _LZSS_EJ) - 1)) + 2
            cur = len(out)
            # ring index i == output position (cur - dist); dist in 1..N
            dist = (cur - i) % _LZSS_N or _LZSS_N
            src = cur - dist
            if src >= 0 and dist >= n:
                # non-overlapping and fully inside the output: C-level copy
                out += out[src:src + n]
            else:
                # overlapping run, or a reach into the 0x20-filled virgin ring
                for k in range(n):
                    s = src + k
                    append(0x20 if s < 0 else out[s])
    return bytes(out)


def _lzss_decode_ref(c):
    """Literal transcription of the Okumura reference decoder, with a real
    1 KiB ring. Kept ONLY as the oracle the selftest compares lzss_decode()
    against — it is ~4x slower and must not be used on the flash path.
    """
    out = bytearray()
    buf = bytearray(b" " * _LZSS_N)
    r = 0
    idx = 0
    mask = 0
    cur = 0

    def bits(n):
        nonlocal idx, mask, cur
        x = 0
        for _ in range(n):
            if mask == 0:
                if idx >= len(c):
                    return None
                cur = c[idx]
                idx += 1
                mask = 128
            x = (x << 1) | (1 if cur & mask else 0)
            mask >>= 1
        return x

    while True:
        b = bits(1)
        if b is None:
            break
        if b:
            ch = bits(8)
            if ch is None:
                break
            out.append(ch)
            buf[r] = ch
            r = (r + 1) & (_LZSS_N - 1)
        else:
            i = bits(_LZSS_EI)
            j = bits(_LZSS_EJ)
            if i is None or j is None or i == 0:
                break
            i -= 1
            for k in range(j + 2):
                ch = buf[(i + k) & (_LZSS_N - 1)]
                out.append(ch)
                buf[r] = ch
                r = (r + 1) & (_LZSS_N - 1)
    return bytes(out)


# --------------------------------------------------------------------------
# LZSS encoder — needed ONLY to re-pack a payload after blank-skipping it, so
# a compressed part can still be sent compressed (dfi 0x10) without expanding
# it on the wire. See Vbf.flash_blocks(recompress=True).
#
# Format constraints, all recovered from the decoder above and asserted by
# selftest roundtrip:
#   * literal  = 1 + 8 bits
#   * match    = 0 + EI(10) bits (ring index + 1) + EJ(4) bits (len - 2)
#   * index 0 is the END MARKER, so ring position 1023 is NOT addressable and
#     a match there must be emitted as literals
#   * length is 2..17; a 2-byte match costs 15 bits vs 18 for two literals, so
#     MIN_MATCH is 2
# Matching runs directly in the plaintext because the decoder's ring cell is by
# construction the output byte 1..1024 back — the same identity the decoder
# relies on — which also makes overlapping matches correct for free.
# --------------------------------------------------------------------------
_LZSS_MAX_MATCH = (1 << _LZSS_EJ) + 1          # j+2, j max 15 -> 17
_LZSS_MIN_MATCH = 2


def lzss_encode(data, max_cands=8):
    """LZSS-compress `data` into a stream `lzss_decode()` reproduces exactly.

    Greedy, with the `max_cands` most recent candidate positions examined per
    match (a full longest-match sweep measured ~3% better and ~40x slower, and
    this already matches Ford's own packer byte-for-byte in ratio on identical
    input — see the selftest).

    NOT bit-identical to Ford's encoder output, and it does not need to be: the
    ECU only has to decode it. Never use it to rebuild a file whose stored
    CRC-16/CRC-32 must stay valid — those cover the DECOMPRESSED bytes, which
    this preserves, but the container's block length would change.
    """
    if not isinstance(data, (bytes, bytearray)):
        data = bytes(data)
    data = bytes(data)
    rfind = data.rfind
    out = bytearray()
    acc = nb = 0
    cur = 0
    L = len(data)
    while cur < L:
        best_len = 0
        best_ring = -1
        avail = L - cur
        if avail >= _LZSS_MIN_MATCH:
            limit = _LZSS_MAX_MATCH if avail > _LZSS_MAX_MATCH else avail
            lo = cur - _LZSS_N if cur > _LZSS_N else 0
            key = data[cur:cur + _LZSS_MIN_MATCH]
            end = cur + _LZSS_MIN_MATCH - 1     # sources up to cur-1
            cands = 0
            while cands < max_cands:
                p = rfind(key, lo, end)
                if p < 0:
                    break
                cands += 1
                end = p + _LZSS_MIN_MATCH - 1
                ring = p & (_LZSS_N - 1)
                if ring == _LZSS_N - 1:
                    continue                    # index would be 0: reserved
                n = _LZSS_MIN_MATCH
                while n < limit and data[p + n] == data[cur + n]:
                    n += 1
                if n > best_len:
                    best_len, best_ring = n, ring
                    if n == limit:
                        break
        if best_len >= _LZSS_MIN_MATCH:
            # 0 + ring+1 + len-2, packed MSB-first
            acc = (acc << 15) | ((best_ring + 1) << _LZSS_EJ) \
                | (best_len - 2)
            nb += 15
            cur += best_len
        else:
            acc = (acc << 9) | 0x100 | data[cur]
            nb += 9
            cur += 1
        while nb >= 8:
            nb -= 8
            out.append((acc >> nb) & 0xFF)
            acc &= (1 << nb) - 1
    # end marker: flag 0 + index 0 (+ length bits, which the decoder never reads)
    acc = (acc << 15)
    nb += 15
    while nb >= 8:
        nb -= 8
        out.append((acc >> nb) & 0xFF)
        acc &= (1 << nb) - 1
    if nb:
        out.append((acc << (8 - nb)) & 0xFF)
    return bytes(out)


# --------------------------------------------------------------------------
# VBF
# --------------------------------------------------------------------------
def strip_comments(text):
    """Blank out // line and /* */ block comments in a VBF header.

    Replaces comment bytes with spaces so every surviving offset is unchanged
    (nothing downstream indexes into it today, but a shifted header is a
    classic source of off-by-one bugs). Quoted strings are honoured, so a
    `description = { "http://..." }` is never truncated.
    """
    out = list(text)
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c == '"':
            i += 1
            while i < n and text[i] != '"':
                i += 2 if text[i] == "\\" else 1
            i += 1
        elif c == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] not in "\r\n":
                out[i] = " "
                i += 1
        elif c == "/" and i + 1 < n and text[i + 1] == "*":
            j = text.find("*/", i + 2)
            j = n if j < 0 else j + 2
            for k in range(i, j):
                if text[k] not in "\r\n":
                    out[k] = " "
            i = j
        else:
            i += 1
    return "".join(out)


class Vbf:
    def __init__(self, path):
        self.path = path
        self._unpacked = {}          # (start,len,crc) -> LZSS-decoded bytes
        with open(path, "rb") as fh:
            raw = fh.read()
        self.raw = raw
        depth, he = 0, None
        for i, c in enumerate(raw):
            if c == 0x7B:
                depth += 1
            elif c == 0x7D:
                depth -= 1
                if depth == 0:
                    he = i + 1
                    break
        if he is None:
            raise ValueError(f"{path}: no header braces found")
        self.header_text = raw[:he].decode("latin-1")
        # Parse the CODE, never the comments. Ford ships VBFs whose `erase`
        # block is COMMENTED OUT (`// erase = { { 0x00902000, 0x0000640d } };`
        # in F1FT-14F398-AG) — a regex over the raw header happily matches it
        # and the flasher then sends an erase the SBL rejects with
        # NRC 31 requestOutOfRange. Strip // and /* */ (respecting strings)
        # first; whatever survives is what the file actually declares.
        self.header_code = strip_comments(self.header_text)
        h = self.header_code

        def field(name):
            m = re.search(name + r"\s*=\s*([^;]+);", h)
            return m.group(1).strip().strip('"').strip() if m else None

        self.part = (field("sw_part_number") or "").strip('"').strip()
        self.ptype = (field("sw_part_type") or "").strip().upper()
        ecu = field("ecu_address")
        self.ecu = int(ecu, 16) if ecu else None
        m = re.search(r"\bcall\s*=\s*0x([0-9A-Fa-f]+)", h)
        self.call = int(m.group(1), 16) if m else None
        m = re.search(r"file_checksum\s*=\s*0x([0-9A-Fa-f]+)", h)
        self.file_checksum = int(m.group(1), 16) if m else None
        m = re.search(r"data_format_identifier\s*=\s*0x([0-9A-Fa-f]+)", h)
        self.dfi = int(m.group(1), 16) if m else None

        self.erase = []
        m = re.search(r"erase\s*=\s*\{(.*?)\}\s*;", h, re.S)
        if m:
            nums = [int(x, 16) for x in
                    re.findall(r"0x([0-9A-Fa-f]+)", m.group(1))]
            self.erase = list(zip(nums[0::2], nums[1::2]))

        # `omit = { {addr,len}, ... }`: regions that must NOT be erased or
        # written even though they appear in `erase`/the block walk. Ford uses
        # it to protect the boot block and other reserved areas; the SBL
        # rejects an erase of an omitted region with NRC 31 requestOutOfRange.
        # Ground-truth: the OEM tool (pcm_BUNEEV capture) erases/downloads
        # exactly the NON-omitted regions.
        self.omit = []
        m = re.search(r"omit\s*=\s*\{(.*?)\}\s*;", h, re.S)
        if m:
            nums = [int(x, 16) for x in
                    re.findall(r"0x([0-9A-Fa-f]+)", m.group(1))]
            self.omit = list(zip(nums[0::2], nums[1::2]))

        # block walk: the start offset whose walk consumes the file EXACTLY
        self.blocks = None
        for ds in range(he, he + 8):
            off, blocks, ok = ds, [], True
            while off < len(raw):
                if off + 8 > len(raw):
                    ok = False
                    break
                addr, ln = struct.unpack_from(">II", raw, off)
                if ln == 0 or off + 8 + ln + 2 > len(raw):
                    ok = False
                    break
                crc = struct.unpack_from(">H", raw, off + 8 + ln)[0]
                blocks.append(dict(start=addr, length=ln,
                                   data=raw[off + 8:off + 8 + ln], crc=crc))
                off += 8 + ln + 2
            if ok and off == len(raw) and blocks:
                self.data_start, self.blocks = ds, blocks
                break
        if self.blocks is None:
            raise ValueError(f"{path}: no block walk consumes the file to EOF")

    def _block_flash_data(self, b):
        """The bytes the block's crc16 covers and that the ECU ends up with:
        LZSS-decompressed when data_format_identifier is 0x10, else the raw
        on-disk data. NOTE: this is NOT what goes on the wire — the compressed
        on-disk bytes (b["data"]) are transmitted verbatim with dfi 0x10.

        Memoised: unpacking a 32 MiB payload costs seconds and the planner,
        the integrity check and the blank-skip analysis all ask for it.
        """
        if self.dfi == 0x10:
            key = (b["start"], b["length"], b["crc"])
            hit = self._unpacked.get(key)
            if hit is None:
                hit = lzss_decode(b["data"])
                self._unpacked[key] = hit
            return hit
        return b["data"]

    def check(self):
        """Return a list of integrity problems (empty == good)."""
        p = []
        for i, b in enumerate(self.blocks):
            data = self._block_flash_data(b)
            c = binascii.crc_hqx(data, 0xFFFF)
            if c != b["crc"]:
                p.append(f"block {i} @0x{b['start']:08X}: "
                         f"CRC-16 stored {b['crc']:#06x} != calc {c:#06x}")
        if self.file_checksum is not None:
            c = zlib.crc32(self.raw[self.data_start:]) & 0xFFFFFFFF
            if c != self.file_checksum:
                p.append(f"file CRC-32 stored {self.file_checksum:#010x} "
                         f"!= calc {c:#010x}")
        return p

    def total_payload(self):
        return sum(b["length"] for b in self.blocks)

    def _is_omitted(self, addr, length):
        """True if [addr, addr+length) overlaps any omit region."""
        for oa, ol in self.omit:
            if addr < oa + ol and oa < addr + length:
                return True
        return False

    def flash_erase(self):
        """Erase regions actually sent to the ECU (omit regions removed)."""
        return [(a, l) for (a, l) in self.erase if not self._is_omitted(a, l)]

    def compressed(self):
        """True if the on-disk block data is LZSS-packed (dfi 0x10)."""
        return self.dfi == 0x10

    def wire_dfi(self, decompress=False):
        """dataFormatIdentifier for the 0x34 RequestDownload.

        Normally the header's own value (0x10 LZSS / 0x00 raw) because the
        on-disk bytes go on the wire verbatim. With `decompress` the payload is
        expanded host-side, so the ECU must be told it is receiving plain
        bytes — 0x00.
        """
        if decompress and self.compressed():
            return 0x00
        return self.dfi or 0x00

    def _expand(self, blocks, decompress):
        """Return `blocks` as they should go on the wire.

        With `decompress`, an LZSS container's blocks are expanded here and
        `length` becomes the UNPACKED length — i.e. exactly what goes on the
        wire when paired with `wire_dfi(decompress=True)` (0x00). The on-disk
        length is kept as `stored_length`. For a raw container the flag is a
        no-op. See download_blocks() for why the default is verbatim.
        """
        if not (decompress and self.compressed()):
            return blocks
        out = []
        for b in blocks:
            d = self._block_flash_data(b)
            out.append(dict(b, data=d, length=len(d),
                            stored_length=b["length"]))
        return out

    def wire_blocks(self, decompress=False):
        """Every block as transmitted, no omit filtering (used for SBL->RAM)."""
        return self._expand(self.blocks, decompress)

    def _split_blank_runs(self, blocks, min_run, fill=0xFF, align=0x100):
        """Split each block around runs of >= `min_run` `fill` bytes.

        A freshly erased NOR/NAND cell reads 0xFF, so a long 0xFF run inside a
        payload is almost always padding the erase already produced: writing it
        is a no-op that still costs wire time. Splitting a block there turns one
        0x34/0x36*/0x37 download into several, each covering only the non-blank
        spans, and skips the gaps entirely.

        SAFETY, two conditions, both enforced here:

        1. Every dropped gap must lie inside a region this part ERASES
           (`_erase_covers`). Outside an erase region the pre-existing flash
           content is unknown, so 0xFF is a value we must actually write.
        2. Each kept fragment's start/end is aligned OUTWARD to `align` bytes,
           so a fragment never begins or ends mid-word/mid-page. Programming
           granularity is per-word/page on every flash controller in scope and
           a partial write is refused or silently padded; growing the kept span
           only ever writes bytes the file already contains.

        Fragments keep the parent's `crc`, which no longer describes them — so
        check() must run on the unsplit blocks (it does: it uses self.blocks).
        Each fragment carries `split_from` (parent load address) and
        `split_skipped` (bytes dropped from that parent) for reporting.
        """
        out = []
        for b in blocks:
            d, base, n = b["data"], b["start"], len(b["data"])
            # Find blank runs with the regex engine: a byte-at-a-time Python
            # scan over a 32 MiB payload costs seconds.
            gaps = []
            for m in re.finditer(bytes([fill]) + b"{" + str(min_run).encode()
                                 + b",}", d):
                g0, g1 = m.start(), m.end()
                if align > 1:
                    # Shrink the gap to a window whose ABSOLUTE bounds are
                    # aligned (the keep spans therefore grow outward, never
                    # inward). base is included so a block loaded at an
                    # unaligned address still yields aligned fragments.
                    a0, a1 = base + g0, base + g1
                    a0 = -(-a0 // align) * align
                    a1 = a1 // align * align
                    g0, g1 = a0 - base, a1 - base
                if g1 - g0 >= min_run and self._erase_covers(base + g0,
                                                             g1 - g0):
                    gaps.append((g0, g1))
            if not gaps:
                out.append(b)
                continue
            spans, pos = [], 0
            for g0, g1 in gaps:
                if g0 > pos:
                    spans.append((pos, g0))
                pos = g1
            if pos < n:
                spans.append((pos, n))
            skipped = sum(g1 - g0 for g0, g1 in gaps)
            for s0, s1 in spans:
                out.append(dict(b, start=base + s0, data=d[s0:s1],
                                length=s1 - s0, split_from=base,
                                split_skipped=skipped))
        return out

    def _erase_covers(self, addr, length):
        """True if [addr, addr+length) lies entirely inside one erase region
        that is actually sent (omit regions do NOT count — they are not
        erased, so their content is not guaranteed blank)."""
        for a, l in self.flash_erase():
            if a <= addr and addr + length <= a + l:
                return True
        return False

    def flash_blocks(self, decompress=False, skip_blank=0, blank_byte=0xFF,
                     recompress=False):
        """Blocks actually downloaded to the ECU (omit regions removed).

        `skip_blank` (bytes, 0 = off) splits each block around runs of >= that
        many erased 0xFF bytes covered by the part's erase map. `blank_byte`
        must be 0xFF when skipping; a different canvas value could pass a
        reassembly check while the real flash gap still contains 0xFF.
        See _split_blank_runs().

        `recompress` re-packs each resulting fragment with lzss_encode() so a
        compressed container can be blank-skipped and STILL transmitted
        compressed (dfi 0x10), with the ECU doing the decompression as usual.
        This is what makes --skip-blank useful without --decompress: the
        expanded payload is only ever a host-side intermediate. Each fragment
        then carries `plain_length` (the decompressed size the ECU will write,
        needed for the erase bookkeeping) while `length`/`data` are the
        compressed bytes that go on the wire.
        """
        if skip_blank and blank_byte != 0xFF:
            raise ValueError(
                "blank skipping requires the erased-flash value 0xFF; "
                "a different --blank-byte would leave the skipped gap as 0xFF")
        blocks = self._expand(
            [b for b in self.blocks
             if not self._is_omitted(b["start"], b["length"])],
            decompress or recompress)
        if skip_blank:
            if self.compressed() and not (decompress or recompress):
                raise ValueError(
                    f"{self.path}: skip_blank requires decompress=True or "
                    f"recompress=True on a compressed (dfi 0x10) container — "
                    f"offsets inside LZSS data are not flash addresses")
            blocks = self._split_blank_runs(blocks, skip_blank, blank_byte)
        if recompress and self.compressed():
            out = []
            for b in blocks:
                packed = lzss_encode(b["data"])
                out.append(dict(b, data=packed, length=len(packed),
                                plain_length=len(b["data"])))
            blocks = out
        return blocks

    def blank_skip_report(self, decompress=False, skip_blank=0,
                          blank_byte=0xFF, align=0x100):
        """(sent, full, fragments, parents) byte/count totals for skip_blank.

        `full` is what the same option set would send with skip_blank off, so
        `full - sent` is the saving. Used by the planner and by the selftest.
        """
        full = self.flash_blocks(decompress=decompress)
        part = self.flash_blocks(decompress=decompress, skip_blank=skip_blank,
                                 blank_byte=blank_byte)
        return (sum(b["length"] for b in part),
                sum(b["length"] for b in full),
                len(part), len(full))

    def verify_blank_skip(self, decompress=False, skip_blank=0,
                          blank_byte=0xFF, recompress=False):
        """Prove the split is lossless: reassembling the fragments over a
        `blank_byte`-filled canvas must reproduce the unsplit payload exactly.

        Returns a list of problems (empty == the skip is provably safe). This
        is the acceptance test for the strategy — it catches a mis-aligned
        bound, an off-by-one span and a dropped non-blank byte, which is
        exactly the class of bug that would write a hole into live flash.

        With `recompress` the fragments carry LZSS bytes, so each one is
        DECODED first — which additionally proves the encoder round-trips
        through the very decoder the ECU implements. A fragment whose decode
        does not match the plaintext it was built from is reported, so a
        broken re-pack can never reach a module.
        """
        probs = []
        full = self.flash_blocks(decompress=True) if (decompress or recompress)\
            else self.flash_blocks()
        part = self.flash_blocks(decompress=decompress, skip_blank=skip_blank,
                                 blank_byte=blank_byte, recompress=recompress)
        for fb in full:
            canvas = bytearray([blank_byte]) * fb["length"]
            lo, hi = fb["start"], fb["start"] + fb["length"]
            for pb in part:
                plain = pb["data"]
                if recompress and self.compressed():
                    plain = lzss_decode(pb["data"])
                    if len(plain) != pb.get("plain_length", len(plain)):
                        probs.append(
                            f"fragment @0x{pb['start']:08X}: re-compressed "
                            f"data decodes to {len(plain)} B, expected "
                            f"{pb['plain_length']} B — the LZSS re-pack is "
                            f"not round-tripping")
                        continue
                if pb["start"] < lo or pb["start"] + len(plain) > hi:
                    continue
                off = pb["start"] - lo
                canvas[off:off + len(plain)] = plain
            if bytes(canvas) != fb["data"]:
                first = next((i for i, (x, y) in
                              enumerate(zip(canvas, fb["data"])) if x != y), 0)
                probs.append(
                    f"block @0x{fb['start']:08X}: reassembly differs from the "
                    f"full payload at +0x{first:X} "
                    f"(0x{canvas[first]:02X} != 0x{fb['data'][first]:02X}) — "
                    f"the blank-skip would leave a hole in flash")
        for pb in part:
            if pb["length"] <= 0:
                probs.append(f"empty fragment @0x{pb['start']:08X}")
        return probs

    def sha256(self):
        """SHA-256 of the whole VBF file (as on disk)."""
        return hashlib.sha256(self.raw).hexdigest()

    def describe(self):
        o = [f"=== {os.path.basename(self.path)}  ({len(self.raw)} bytes)",
             f"   sha256           {self.sha256()}",
             f"   sw_part_number   {self.part}",
             f"   sw_part_type     {self.ptype}",
             f"   ecu_address      "
             + (f"0x{self.ecu:03X}" if self.ecu is not None else "?")]
        if self.file_checksum is not None:
            o.append(f"   file_checksum    0x{self.file_checksum:08X}")
        if self.call is not None:
            o.append(f"   call             0x{self.call:08X}")
        o.append(f"   erase regions    {len(self.erase)}")
        for a, l in self.erase:
            o.append(f"        0x{a:08X} len 0x{l:06X} ({human(l)})")
        o.append(f"   data blocks      {len(self.blocks)}")
        for i, b in enumerate(self.blocks):
            o.append(f"        blk{i} load=0x{b['start']:08X} "
                     f"len=0x{b['length']:06X} ({human(b['length'])}) "
                     f"crc16=0x{b['crc']:04X}")
        o.append(f"   total payload    {human(self.total_payload())}")
        return "\n".join(o)


# --------------------------------------------------------------------------
# transport
# --------------------------------------------------------------------------
def iface_is_up(iface):
    try:
        with open(f"/sys/class/net/{iface}/flags") as f:
            return bool(int(f.read().strip(), 16) & 0x1)
    except OSError:
        return None  # unknown (e.g. vcan quirk) — let send() surface it


def open_isotp(iface, txid, rxid):
    """ISO-TP socket with TX+RX padding to DLC=8 (Ford ECUs ignore short DLC)."""
    s = socket.socket(socket.AF_CAN, socket.SOCK_DGRAM, CAN_ISOTP)
    s.setsockopt(SOL_CAN_ISOTP, CAN_ISOTP_OPTS,
                 struct.pack("=IIBBBB",
                             CAN_ISOTP_TX_PADDING | CAN_ISOTP_RX_PADDING,
                             0, 0, 0, 0, 0))
    s.bind((iface, rxid, txid))
    return s


class Ecu:
    """UDS over ISO-TP. responsePending is a CONTINUE; the wait ends only on
    pending_timeout seconds of TOTAL SILENCE (the clock restarts on each 0x78).
    """

    # Largest 36 TransferData request the TRANSPORT can carry, in bytes, or
    # None for "no limit beyond what the ECU declares". A SocketCAN ISO-TP
    # socket segments any length, so the default keeps the wire bytes exactly
    # as they were; a serial adapter (STN1170: 2046 B) sets this and
    # download_blocks / download_raw_block then use the smaller of the two.
    max_request = None

    def __init__(self, iface, txid, rxid, execute=False, logfile=None):
        self.iface, self.txid, self.rxid = iface, txid, rxid
        self.execute = execute
        self.logfile = logfile
        self.sent = []
        self.last_did_status = None
        # Serialises ALL access to the ISO-TP socket. The TesterPresent
        # keepalive runs on its own thread and, when it has no separate
        # broadcast socket, writes to THIS socket. A 3E 80 injected between a
        # FirstFrame and its ConsecutiveFrames corrupts the segmented send;
        # the kernel aborts the transfer and the next recv() raises
        # OSError [Errno 70] Communication error on send. See Keepalive.
        self.lock = threading.RLock()
        self.s = open_isotp(iface, txid, rxid) if execute else None

    def _log(self, line):
        if self.logfile:
            self.logfile.write(line + "\n")
            self.logfile.flush()

    def req(self, hexstr, timeout=5.0, pending_timeout=30.0, what="",
            busy_retries=BUSY_RETRIES):
        # The lock spans the WHOLE transaction (send + all recvs), not just the
        # send: a keepalive slipped in while we are waiting for a response
        # would still interleave with the ECU's flow control on the next send.
        with self.lock:
            return self._req(hexstr, timeout, pending_timeout, what,
                             busy_retries)

    def _req(self, hexstr, timeout=5.0, pending_timeout=30.0, what="",
             busy_retries=BUSY_RETRIES):
        hexstr = hexstr.replace(" ", "").upper()
        req_sid = int(hexstr[0:2], 16)
        pos_sid = (req_sid + 0x40) & 0xFF
        self.sent.append(hexstr)
        self._log(f"{time.strftime('%H:%M:%S')} -> {hexstr}"
                  + (f"   ({what})" if what else ""))
        if not self.execute:
            return None
        self.s.send(bytes.fromhex(hexstr))
        pend = 0
        busy = 0
        # First response is bounded by `timeout`. Only AFTER the ECU says
        # 0x78 responsePending do we extend the budget to `pending_timeout`
        # (and each pending restarts that clock). Otherwise a silent/asleep
        # module would make EVERY request block for the full pending_timeout.
        self.s.settimeout(timeout)
        while True:
            try:
                r = self.s.recv(4096)
            except socket.timeout:
                self._log(f"{time.strftime('%H:%M:%S')} <- <timeout after "
                          f"{pend} pending>")
                return None
            except OSError as e:
                self._log(f"{time.strftime('%H:%M:%S')} <- OSError {e.errno}")
                raise
            if len(r) >= 3 and r[0] == 0x7F and r[2] == 0x78:
                pend += 1
                self._log(f"{time.strftime('%H:%M:%S')} <- responsePending "
                          f"#{pend}")
                self.s.settimeout(pending_timeout)   # extend; clock restarts
                continue
            if len(r) >= 3 and r[0] == 0x7F and r[2] == 0x21:
                # busyRepeatRequest: the ECU is alive but not ready. Retry a
                # BOUNDED number of times, then RETURN the negative so the
                # caller can decide. An unbounded retry here hangs the tool
                # forever against a module that is permanently busy — the
                # observed failure was an IPC answering every ident DID with
                # `7F 22 21`, producing an endless 22 F124 / 7F 22 21 storm on
                # the bus and a flasher that never reached the plan. A dead or
                # bootloader-resident module is exactly the case where this
                # must fail fast and legibly.
                busy += 1
                if busy > busy_retries:
                    self._log(f"{time.strftime('%H:%M:%S')} <- busyRepeat "
                              f"x{busy}, giving up: {fmt(r)}")
                    return r
                self._log(f"{time.strftime('%H:%M:%S')} <- busyRepeatRequest "
                          f"#{busy}, retrying")
                time.sleep(BUSY_BACKOFF * busy)      # linear back-off
                self.s.send(bytes.fromhex(hexstr))
                self.s.settimeout(timeout)
                continue
            # Drain STALE frames: a frame that is neither the positive
            # response to THIS request (pos_sid) nor a negative response to
            # THIS request (7F <req_sid> ..) is a leftover from an earlier
            # request the ECU answered late/twice (e.g. a duplicated 50 02
            # programmingSession still queued when we're waiting on 27 01's
            # seed). Returning it derails the sequence; skip and keep reading.
            if len(r):
                is_pos = r[0] == pos_sid
                is_neg = r[0] == 0x7F and len(r) >= 2 and r[1] == req_sid
                if not (is_pos or is_neg):
                    self._log(f"{time.strftime('%H:%M:%S')} <- <stale, "
                              f"skipped> {fmt(r)}")
                    continue
            self._log(f"{time.strftime('%H:%M:%S')} <- {fmt(r)}")
            return r

    def wake(self, tries=8, timeout=0.5, what="wake"):
        """Poke a possibly-asleep bus with 3E 00 until a module answers.

        A sleeping CAN bus commonly drops the first few frames while the
        transceivers wake, so retry with a SHORT per-attempt timeout rather
        than one long blocking read. Returns the response (any) or None after
        `tries` attempts. Never raises — a non-answer here is not fatal; the
        real 10 02 that follows is the true test.
        """
        if not self.execute:
            self._log(f"{time.strftime('%H:%M:%S')} -> 3E00 ({what} x{tries})")
            return None
        for i in range(1, tries + 1):
            r = self.req("3E00", timeout=timeout, pending_timeout=timeout,
                         what=f"{what} {i}/{tries}")
            if r is not None:
                return r
            time.sleep(0.05)
        return None

    def expect(self, hexstr, want_sid, what, **kw):
        r = self.req(hexstr, what=what, **kw)
        if not self.execute:
            return None
        ok = r is not None and len(r) and r[0] == want_sid
        print("   %-4s %-28s %s" % ("OK" if ok else "FAIL", what, fmt(r)))
        if not ok:
            raise SystemExit(f"aborted at {what}: {fmt(r)}")
        return r

    def read_did(self, did, timeout=3.0):
        """Return the decoded string value of a 22 <DID> read, or None."""
        r = self.req("22" + did, timeout=timeout, what="22 " + did)
        self.last_did_status = did_status(r)
        if r and r[0] == 0x62:
            return r[3:].decode("latin-1", "replace").rstrip("\x00 ")
        return None

    def read_dtcs(self, status_mask=0xFF, timeout=20.0):
        """UDS 19 02 reportDTCByStatusMask. Returns (dtcs, avail_mask).

        dtcs is a list of (dtc_3byte_int, status_byte). A positive response is
        `59 02 <availabilityMask> [ <b2 b1 b0 status> ... ]`.

        NOTE the generous default timeout: a full DTC dump can be >1 KB and
        many ECUs pace their consecutive frames ~30 ms apart regardless of the
        STmin we request, so a big response (e.g. a PCM with ~290 DTCs = 1171
        bytes) takes >5 s to reassemble. A tight 5 s window made the kernel
        time out mid-reassembly and looked like 'module silent'.
        """
        r = self.req("1902%02X" % status_mask, timeout=timeout,
                     what="19 02 reportDTCByStatusMask")
        if not (r and r[0] == 0x59 and len(r) >= 3):
            return None, None
        avail = r[2]
        body = r[3:]
        dtcs = []
        for i in range(0, len(body) - 3, 4):
            dtc = (body[i] << 16) | (body[i + 1] << 8) | body[i + 2]
            dtcs.append((dtc, body[i + 3]))
        return dtcs, avail

    def read_dtc_count(self, status_mask=0xFF, timeout=5.0):
        """UDS 19 01 reportNumberOfDTCByStatusMask. Returns count or None."""
        r = self.req("1901%02X" % status_mask, timeout=timeout,
                     what="19 01 reportNumberOfDTCByStatusMask")
        # 59 01 <availMask> <fmt> <countHi countLo>
        if r and r[0] == 0x59 and len(r) >= 6:
            return (r[4] << 8) | r[5]
        return None

    def clear_dtcs(self, group=0xFFFFFF, timeout=8.0):
        """UDS 14 ClearDiagnosticInformation for a 3-byte group (default all).
        Returns True on the 0x54 positive response."""
        payload = "14%06X" % (group & 0xFFFFFF)
        r = self.req(payload, timeout=timeout,
                     what="14 clearDiagnosticInformation")
        return bool(r and r[0] == 0x54)

    def reset(self, mode=0x01, timeout=8.0):
        """UDS 11 ECUReset. mode 0x01 = hardReset (default), 0x03 = soft.
        Returns True on the 0x51 positive response."""
        r = self.req("11%02X" % mode, timeout=timeout,
                     what="11 %02X ECUReset" % mode)
        return bool(r and r[0] == 0x51)


def functional_broadcast(iface, payloads, can_id=0x7DF, repeat=1,
                         gap=0.02, log=None):
    """Send functionally-addressed UDS requests to EVERY module at once on the
    broadcast ID (default 0x7DF), as single frames padded to DLC=8.

    Responses are NOT collected: a functional request is answered by every
    module simultaneously and a single raw socket cannot reliably pair them.
    This is fire-and-forget, exactly like the flasher's --quiet-bus arming.
    `payloads` is a list of byte sequences, e.g. [[0x14,0xFF,0xFF,0xFF]].
    """
    sock = _raw_can(iface)
    try:
        for payload in payloads:
            for _ in range(repeat):
                sock.send(_frame(can_id, _single(payload)))
                if log:
                    log.write(f"{time.strftime('%H:%M:%S')} ~> {can_id:03X}#"
                              f"{bytes(_single(payload)).hex().upper()}\n")
                    log.flush()
                time.sleep(gap)
    finally:
        sock.close()


# --------------------------------------------------------------------------
# functional bus quiet + broadcast TesterPresent (ported from bcmflash.py)
# --------------------------------------------------------------------------
def _raw_can(iface):
    s = socket.socket(socket.AF_CAN, socket.SOCK_RAW, socket.CAN_RAW)
    s.bind((iface,))
    return s


def _frame(can_id, payload):
    data = bytes(payload)
    return struct.pack("=IB3x8s", can_id, 8, data.ljust(8, b"\x00"))


def _single(payload):
    p = bytes(payload)
    return bytes([len(p)]) + p


class BusQuiet:
    """Silence other modules with functional 7DF#02 10 82 (programmingSession),
    undone with 7DF#02 11 81 (functional hardReset). UNCONFIRMED at runtime —
    the response is suppressed. Off by default. Ported verbatim in behaviour
    from the vehicle-validated BCM implementation.
    """
    ARM_REPEAT = 20

    def __init__(self, iface, can_id=0x7DF, execute=False, enabled=False):
        self.iface, self.can_id = iface, can_id
        self.execute, self.enabled = execute, enabled
        self.armed = False
        self.sock = None

    def _raw(self, data):
        if not self.execute:
            return
        if self.sock is None:
            self.sock = _raw_can(self.iface)
        self.sock.send(_frame(self.can_id, _single(data)))

    def arm(self):
        if not self.enabled:
            return self
        print(f"   quiet-bus: {self.can_id:03X}#02 10 82 x{self.ARM_REPEAT} "
              "(functional programmingSession, NO confirmation)")
        for _ in range(self.ARM_REPEAT):
            self._raw([0x10, 0x82])
            time.sleep(0.02)
        self.armed = True
        return self

    def restore(self):
        if not (self.enabled and self.armed):
            return
        print(f"   quiet-bus restore: {self.can_id:03X}#02 11 81 "
              "(functional hardReset, ALL modules)")
        try:
            for _ in range(3):
                self._raw([0x11, 0x81])
                time.sleep(0.05)
        except Exception as e:  # noqa: BLE001
            print(f"   !! quiet-bus restore FAILED: {e}; S3 timeout will free "
                  "the modules in ~5 s")
        self.armed = False
        if self.sock:
            self.sock.close()
            self.sock = None


class Keepalive:
    """Periodic TesterPresent 3E 80. On the physical ISO-TP socket by default;
    pass can_id (e.g. 0x7DF) for a broadcast frame on a separate raw socket.
    """
    def __init__(self, ecu, period=1.5, can_id=None):
        self.ecu, self.period, self.can_id = ecu, period, can_id
        self.sent = 0
        self.skipped = 0
        self._stop = threading.Event()
        self._t = None
        self._raw = None

    def start(self):
        if not self.ecu.execute or self.period <= 0:
            return self
        if self.can_id is not None:
            self._raw = _raw_can(self.ecu.iface)

        def run():
            while not self._stop.wait(self.period):
                try:
                    if self._raw is not None:
                        # Separate raw socket, different CAN id: cannot
                        # interleave with the target's ISO-TP transfer.
                        self._raw.send(_frame(self.can_id, _single([0x3E, 0x80])))
                        self.sent += 1
                    else:
                        # PHYSICAL keepalive shares the target's ISO-TP socket.
                        # It MUST NOT be written between a FirstFrame and its
                        # ConsecutiveFrames — that corrupts the segmented send
                        # and the kernel kills the transfer with
                        # OSError [Errno 70] Communication error on send.
                        # Take the same lock req() holds for a whole
                        # transaction. Never BLOCK on it: during a flash the
                        # socket is busy almost continuously, and a queued
                        # keepalive would fire the instant the lock is released
                        # (i.e. between two 36 TransferData requests), adding
                        # latency for no benefit. A skipped keepalive is
                        # harmless — S3 is refreshed by the TransferData
                        # traffic itself.
                        if not self.ecu.lock.acquire(blocking=False):
                            self.skipped += 1
                            continue
                        try:
                            self.ecu.s.send(bytes.fromhex("3E80"))
                            self.sent += 1
                        finally:
                            self.ecu.lock.release()
                except OSError:
                    return
        self._t = threading.Thread(target=run, daemon=True)
        self._t.start()
        return self

    def stop(self):
        self._stop.set()
        if self._t:
            self._t.join(timeout=self.period + 1.0)
            self._t = None
        if self._raw:
            self._raw.close()
            self._raw = None


class PblFlood:
    """Background flood of functional programmingSession frames (7DF#02 10 82).

    This is how FORScan catches a primary bootloader (ABS captures
    forscan_recovery.log / forscan_recovery2.log): the request carries the
    suppressPositiveResponse bit (0x80 | session 0x02 = 0x82), is addressed
    FUNCTIONALLY on 0x7DF, and is repeated every ~12 ms with NO wait for a
    reply. Two things fall out of that:

      * the power-up window cannot be missed — the tester never blocks on a
        response, so it is hammering at ~83 requests/second instead of the few
        per second a request/response loop manages;
      * every OTHER module on the bus is held in programmingSession and goes
        quiet, which is what makes the window catchable at all. A busy bus is
        the main reason a recovery attempt fails.

    Runs on its own raw socket and thread, so a physical ISO-TP probe can be
    issued on the target's socket while the flood continues (FORScan's capture
    shows exactly that interleaving). Fire-and-forget: nothing is collected.
    """

    def __init__(self, iface, can_id=0x7DF, interval=0.012, execute=True,
                 log=None, payload=(0x10, 0x82)):
        self.iface, self.can_id = iface, can_id
        self.interval = interval
        self.execute = execute
        self.log = log
        self.payload = bytes(payload)
        self.sent = 0
        self._stop = threading.Event()
        self._t = None
        self._sock = None

    def start(self):
        if not self.execute or self.interval <= 0:
            return self
        self._sock = _raw_can(self.iface)
        sock = self._sock
        frame = _frame(self.can_id, _single(self.payload))

        def run():
            while not self._stop.is_set():
                try:
                    sock.send(frame)
                except OSError:
                    return
                self.sent += 1
                if self._stop.wait(self.interval):
                    return

        self._t = threading.Thread(target=run, daemon=True)
        self._t.start()
        return self

    def stop(self):
        self._stop.set()
        if self._t:
            self._t.join(timeout=max(self.interval, 0.05) + 1.0)
            self._t = None
        if self._sock:
            self._sock.close()
            self._sock = None
        # ONE summary line, never one line per frame: a 12 ms flood would
        # otherwise add thousands of useless lines to the run log.
        if self.log and self.sent:
            self.log.write(f"{time.strftime('%H:%M:%S')} ~> {self.can_id:03X}#"
                           f"{self.payload.hex().upper()} x{self.sent} "
                           f"(PBL flood, {self.interval * 1000:.0f} ms)\n")
            self.log.flush()

    def __enter__(self):
        return self.start()

    def __exit__(self, *exc):
        self.stop()
        return False


# --------------------------------------------------------------------------
# flash progress: reserve the bottom terminal row while normal output scrolls
# above it. Non-interactive output stays free of terminal control sequences.
# --------------------------------------------------------------------------
class FlashProgress:
    def __init__(self, total, interval=1.0):
        self.total = total
        self.done = 0
        self.stage = "starting"
        self.interval = interval
        self.stream = sys.stdout
        self.enabled = self.stream.isatty() and os.environ.get("TERM") != "dumb"
        self.size = None
        self.last_draw = 0.0
        self.stage_started = None
        self.stage_bytes = 0
        self.started = None
        self.finished = None
        self.transfer_bytes = 0
        self.transfer_time = 0.0
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._ticker = None

    def start(self):
        self.started = time.monotonic()
        if not self.enabled:
            return
        self.draw(force=True)
        # Redraw on a timer so the elapsed clock and ETA keep moving during
        # long silent stages (erase, checksum) with no byte traffic.
        self._stop.clear()
        self._ticker = threading.Thread(target=self._tick, daemon=True)
        self._ticker.start()

    def _tick(self):
        period = max(0.1, self.interval)
        while not self._stop.wait(period):
            self.draw(force=True)

    @staticmethod
    def _clock(seconds):
        seconds = max(0, int(seconds))
        h, rem = divmod(seconds, 3600)
        m, s = divmod(rem, 60)
        return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"

    def _eta(self, now, pct):
        """Remaining time at the CURRENT transfer rate.

        Extrapolating from the whole run would fold in erase/handshake time,
        which does not repeat for the bytes still to come; the live stage rate
        is what those bytes will actually be moved at.
        """
        if pct >= 100:
            return self._clock(0)
        if self.stage_started is None or not self.total:
            return "--:--"
        elapsed = now - self.stage_started
        if elapsed <= 0 or self.stage_bytes <= 0:
            return "--:--"
        return self._clock((self.total - self.done)
                           / (self.stage_bytes / elapsed))

    def _bank_stage(self):
        """Fold the finished transfer stage into the overall throughput totals."""
        if self.stage_started is not None:
            self.transfer_bytes += self.stage_bytes
            self.transfer_time += max(0.0, time.monotonic() - self.stage_started)
        self.stage_started = None
        self.stage_bytes = 0

    def stage_name(self, name):
        self._bank_stage()
        self.stage = name
        if name in ("SBL -> RAM", "download"):
            self.stage_started = time.monotonic()
        self.draw(force=True)

    def advance(self, count):
        self.done += count
        self.stage_bytes += count
        self.draw()

    def draw(self, force=False):
        if not self.enabled:
            return
        # The ticker thread and the transfer loop both draw; serialise so the
        # escape sequences of two footer repaints can never interleave.
        with self._lock:
            self._draw(force)

    def _draw(self, force):
        now = time.monotonic()
        if not force and now - self.last_draw < self.interval:
            return
        try:
            cols, rows = os.get_terminal_size(self.stream.fileno())
        except OSError:
            cols, rows = 80, 24
        if cols < 12 or rows < 3:
            return
        if self.size != (cols, rows):
            # Keep stdout's scrolling inside rows 1..rows-1; the last row is
            # reserved for this bar even when expect() prints block counters.
            self.stream.write(f"\x1b[1;{rows - 1}r\x1b[{rows - 1};1H")
            self.size = cols, rows
        pct = min(100, 100 * self.done / self.total) if self.total else 100
        if self.stage_started is None:
            speed = "-- KiB/s"
        else:
            elapsed = now - self.stage_started
            speed = (f"{self.stage_bytes / elapsed / 1024:.1f} KiB/s"
                     if elapsed > 0 else "0.0 KiB/s")
        # Elapsed time since flash start on the far left, ETA on the far right;
        # speed sits left of the bar and percentage right of it. On narrow
        # terminals drop speed first, then ETA, then the elapsed clock.
        percent = f" {pct:5.1f}% "
        speed_label = f" {speed} "
        elapsed_label = (f" {self._clock(now - self.started)}"
                         if self.started is not None else "")
        # Only a running transfer moves the byte counter, so only then does the
        # extrapolation mean anything; erase/finalise/reset stall pct and would
        # show a stale, steadily growing ETA.
        eta_label = (f" ETA {self._eta(now, pct)} "
                     if self.stage_started is not None else "")
        for _ in range(3):
            fixed = (len(elapsed_label) + len(speed_label) + len(percent)
                     + len(eta_label) + 4)
            if cols >= fixed + 1:
                break
            if speed_label:
                speed_label = ""
            elif eta_label:
                eta_label = ""
            else:
                elapsed_label = ""
        stage_width = max(0, cols - len(elapsed_label) - len(speed_label)
                          - len(percent) - len(eta_label) - 4)
        label = elapsed_label + f" {self.stage}"[:stage_width] + speed_label
        width = max(0, cols - len(label) - len(percent) - len(eta_label) - 3)
        filled = min(width, int(width * pct / 100))
        line = (f"{label}[\x1b[97m{'█' * filled}\x1b[39m"
                f"{'-' * (width - filled)}]{percent}{eta_label}")
        # Default terminal background; colour only the filled part white.
        self.stream.write(f"\x1b7\x1b[{rows};1H\x1b[49m{line}"
                          "\x1b[K\x1b8")
        self.stream.flush()
        self.last_draw = now

    def close(self):
        if self.finished is None:
            self.finished = time.monotonic()
        self._bank_stage()
        self._stop.set()
        if self._ticker:
            self._ticker.join(timeout=max(0.1, self.interval) + 1.0)
            self._ticker = None
        with self._lock:
            if self.size:
                rows = self.size[1]
                self.stream.write(f"\x1b7\x1b[{rows};1H\x1b[2K\x1b8\x1b[r"
                                  f"\x1b[{rows};1H")
                self.stream.flush()
                self.size = None

    def summary(self):
        """Total wall time and average transfer speed, for the final report.

        Two figures: overall (bytes moved / whole run, i.e. what the flash
        actually costs including erase and handshakes) and transfer-only
        (bytes moved / time spent inside 34/36/37 stages).
        """
        if self.started is None:
            return None
        end = self.finished if self.finished is not None else time.monotonic()
        total = max(0.0, end - self.started)
        # advance() only runs for a TTY footer; fall back to the planned size.
        moved = self.done or self.total
        lines = [f"    elapsed:   {self._clock(total)}"
                 f" ({total:.1f}s), {human(moved)} transferred"]
        if total > 0:
            lines.append(f"    avg speed: {moved / total / 1024:.1f} KiB/s "
                         f"overall"
                         + (f", {self.transfer_bytes / self.transfer_time / 1024:.1f}"
                            f" KiB/s during transfers"
                            if self.transfer_time > 0 and self.transfer_bytes
                            else ""))
        return "\n".join(lines)


# --------------------------------------------------------------------------
# download stage: 34 RequestDownload -> 36 TransferData (chunked) -> 37 exit
# --------------------------------------------------------------------------
def transfer_exit_crc(resp):
    """Return the CRC-16 a 0x77 TransferExit response echoes, or None.

    Ground truth (UCDS CCM flash, CCM/GV6T/uscds.log + ucds_flash.log): this
    module answers RequestTransferExit with `77 <crc16-hi> <crc16-lo>`, where
    the value is CRC-16/CCITT-FALSE over the bytes it just received — it
    matched the VBF's own stored block CRC on all three transfers of the
    capture (SBL 0xC404, app blocks 0x226F and 0xDDEF). That makes the echo a
    free end-to-end check that what landed in flash is what we sent. Other
    bootloaders answer a bare `77`, so absence is not an error.
    """
    if resp is None or len(resp) < 3 or resp[0] != 0x77:
        return None
    return (resp[1] << 8) | resp[2]


def _cap_request(ecu, chunk):
    """Clamp one 36 TransferData request to what the transport can carry.

    The payload per transfer is the ECU's declared maxNumberOfBlockLength
    minus the 36 + blockSequenceCounter header. A serial adapter adds a second
    ceiling of its own (an ELS27's STN1170 sends at most 2046 B), and a BCM
    declaring 3170-byte blocks would otherwise overrun it mid-message.
    `Ecu.max_request` is None by default, so nothing changes for SocketCAN.
    """
    cap = getattr(ecu, "max_request", None)
    if cap is None or cap - 2 >= chunk:
        return chunk
    if cap - 2 <= 0:
        raise SystemExit(f"transport max_request {cap} leaves no room for the "
                         f"36 TransferData header")
    print(f"      adapter caps the request at {cap} B -> {cap - 2} payload "
          f"B/transfer (ECU allows {chunk + 2})")
    return cap - 2


def download_blocks(ecu, blocks, tag, progress_interval=2.0, dfi=0x00,
                    progress=None, exit_crc=False, force=False):
    total = sum(b["length"] for b in blocks)
    done = 0
    t0 = time.time()
    for bi, b in enumerate(blocks):
        # dataFormatIdentifier: 0x00 raw, 0x10 LZSS-compressed. When compressed,
        # the on-disk (compressed) bytes and length go on the wire verbatim; the
        # ECU decompresses internally. (Verified vs. the UCDS IPC flash capture:
        # 34 10 44 <addr> <compressed-len>.)
        # The caller may instead expand the payload host-side and pass dfi=0x00
        # with the unpacked blocks (Vbf.flash_blocks(decompress=True) +
        # Vbf.wire_dfi(decompress=True)) for a boot loader that does not
        # implement the 0x10 format. Either way this function just sends
        # b["data"]/b["length"] as given — they must agree with `dfi`.
        rd = ("34" + f"{dfi:02X}" + "44"
              + struct.pack(">I", b["start"]).hex()
              + struct.pack(">I", b["length"]).hex())
        r = ecu.expect(rd, 0x74, f"{tag} blk{bi} 34 RequestDownload",
                       timeout=10.0)
        # maxNumberOfBlockLength is DECLARED by the ECU in the 0x74 response.
        chunk = 0x80
        if ecu.execute and r is not None and len(r) >= 3:
            if r[1] == 0x20 and len(r) >= 4:
                chunk = ((r[2] << 8) | r[3]) - 2
            elif r[1] == 0x10:
                chunk = r[2] - 2
            if chunk <= 0:
                raise SystemExit(f"nonsensical maxNumberOfBlockLength {r.hex()}")
            print(f"      ECU declares {chunk + 2} -> {chunk} payload B/transfer")
        chunk = _cap_request(ecu, chunk)
        bc, off = 1, 0
        t_last = time.time()
        while off < b["length"]:
            piece = b["data"][off:off + chunk]
            if ecu.execute:
                rr = ecu.req((bytes([0x36, bc & 0xFF]) + piece).hex(),
                             timeout=10.0)
                if rr is None or rr[0] != 0x76:
                    raise SystemExit(f"{tag} TransferData blk{bi} bc={bc}: "
                                     f"{fmt(rr)}")
            off += len(piece)
            done += len(piece)
            if progress is not None:
                progress.advance(len(piece))
                if off >= b["length"]:
                    progress.draw(force=True)
            bc = (bc + 1) & 0xFF
            now = time.time()
            # Non-TTY callers keep the original periodic text progress.
            if ecu.execute and progress is None and (
                    now - t_last >= progress_interval or off >= b["length"]):
                t_last = now
                el = now - t0
                pct = 100.0 * done / total if total else 100.0
                print("\r      %s %5.1f%%  %s/%s  %.1f KiB/s   "
                      % (tag, pct, human(done), human(total),
                         (done / el / 1024) if el else 0), end="", flush=True)
        if ecu.execute and progress is None:
            print()
        r = ecu.expect("37", 0x77, f"{tag} blk{bi} 37 TransferExit",
                       timeout=15.0)
        if ecu.execute:
            got = transfer_exit_crc(r)
            if got is None:
                if exit_crc:
                    msg = (f"{tag} blk{bi}: 37 TransferExit answered {fmt(r)} "
                           f"with no CRC-16; this ECU is registered as echoing "
                           f"one, so the transfer is UNVERIFIED.")
                    if force:
                        print(f"      WARNING (--force): {msg}")
                    else:
                        raise SystemExit(msg + " Use --force to continue.")
            else:
                # The ECU CRCs what it received. Accept either the CRC of the
                # bytes we put on the wire or the block's stored CRC: for a
                # compressed block sent verbatim the stored CRC covers the
                # DECOMPRESSED payload the ECU ends up with, not the wire bytes.
                sent = binascii.crc_hqx(b["data"][:b["length"]], 0xFFFF)
                ok = {sent}
                if b.get("crc") is not None:
                    ok.add(b["crc"])
                if got in ok:
                    print(f"      TransferExit CRC-16 0x{got:04X} OK "
                          f"(matches the transmitted payload)")
                else:
                    msg = (f"{tag} blk{bi}: the ECU computed CRC-16 0x{got:04X} "
                           f"over what it received, but we sent 0x{sent:04X}"
                           + (f" (block declares 0x{b['crc']:04X})"
                              if b.get("crc") is not None else "")
                           + ". The data in flash does NOT match the file.")
                    if force:
                        print(f"      WARNING (--force): {msg}")
                    else:
                        raise SystemExit(msg)


# --------------------------------------------------------------------------
# generic raw memory read / write (used by the memread / memwrite commands).
# The SBL must already be loaded and running; these are the exact services the
# UCDS PSCM EEPROM capture used: 35 RequestUpload and 34/FF00/0304 for write.
# --------------------------------------------------------------------------
def upload_block(ecu, addr, length, addr_len_fmt=0x44, progress_interval=2.0,
                 tag="read"):
    """35 RequestUpload -> 36 TransferData(read) x N -> 37 TransferExit.

    Returns the uploaded bytes. The ECU declares maxNumberOfBlockLength in its
    0x75 response; each 0x36 reply carries SID+bc then <chunk> payload bytes.
    """
    # 35 <dataFormatIdentifier=00> <addressAndLengthFormatIdentifier> <addr><len>
    rq = ("3500%02X" % addr_len_fmt + struct.pack(">I", addr).hex()
          + struct.pack(">I", length).hex())
    r = ecu.expect(rq, 0x75, f"{tag} 35 RequestUpload @0x{addr:08X}",
                   timeout=10.0)
    chunk = 0x80
    if ecu.execute and r is not None and len(r) >= 3:
        if r[1] == 0x20 and len(r) >= 4:
            chunk = ((r[2] << 8) | r[3]) - 2
        elif r[1] == 0x10:
            chunk = r[2] - 2
        if chunk <= 0:
            raise SystemExit(f"nonsensical maxNumberOfBlockLength {r.hex()}")
        print(f"      ECU declares {chunk + 2} -> {chunk} payload B/transfer")
    out = bytearray()
    bc = 1
    t0 = t_last = time.time()
    while len(out) < length:
        rr = ecu.req("36%02X" % (bc & 0xFF), timeout=10.0)
        if rr is None or rr[0] != 0x76:
            raise SystemExit(f"{tag} TransferData(read) bc={bc}: {fmt(rr)}")
        # 76 <bc> <payload...>
        out += rr[2:]
        bc = (bc + 1) & 0xFF
        now = time.time()
        if ecu.execute and (now - t_last >= progress_interval
                            or len(out) >= length):
            t_last = now
            el = now - t0
            pct = 100.0 * len(out) / length if length else 100.0
            print("\r      %s %5.1f%%  %s/%s  %.1f KiB/s   "
                  % (tag, pct, human(min(len(out), length)), human(length),
                     (len(out) / el / 1024) if el else 0), end="", flush=True)
    if ecu.execute:
        print()
    ecu.expect("37", 0x77, f"{tag} 37 TransferExit", timeout=15.0)
    return bytes(out[:length])


def download_raw_block(ecu, addr, data, addr_len_fmt=0x44,
                       progress_interval=2.0, tag="write"):
    """34 RequestDownload -> 36 TransferData x N -> 37 TransferExit for a raw
    (addr, bytes) region. Mirrors download_blocks but for a single arbitrary
    memory block rather than a VBF block table."""
    length = len(data)
    # 34 <dataFormatIdentifier=00> <addressAndLengthFormatIdentifier> <addr><len>
    rq = ("3400%02X" % addr_len_fmt + struct.pack(">I", addr).hex()
          + struct.pack(">I", length).hex())
    r = ecu.expect(rq, 0x74, f"{tag} 34 RequestDownload @0x{addr:08X}",
                   timeout=10.0)
    chunk = 0x80
    if ecu.execute and r is not None and len(r) >= 3:
        if r[1] == 0x20 and len(r) >= 4:
            chunk = ((r[2] << 8) | r[3]) - 2
        elif r[1] == 0x10:
            chunk = r[2] - 2
        if chunk <= 0:
            raise SystemExit(f"nonsensical maxNumberOfBlockLength {r.hex()}")
        print(f"      ECU declares {chunk + 2} -> {chunk} payload B/transfer")
    chunk = _cap_request(ecu, chunk)
    bc, off = 1, 0
    t0 = t_last = time.time()
    while off < length:
        piece = data[off:off + chunk]
        if ecu.execute:
            rr = ecu.req((bytes([0x36, bc & 0xFF]) + piece).hex(), timeout=10.0)
            if rr is None or rr[0] != 0x76:
                raise SystemExit(f"{tag} TransferData bc={bc}: {fmt(rr)}")
        off += len(piece)
        bc = (bc + 1) & 0xFF
        now = time.time()
        if ecu.execute and (now - t_last >= progress_interval or off >= length):
            t_last = now
            el = now - t0
            pct = 100.0 * off / length if length else 100.0
            print("\r      %s %5.1f%%  %s/%s  %.1f KiB/s   "
                  % (tag, pct, human(off), human(length),
                     (off / el / 1024) if el else 0), end="", flush=True)
    if ecu.execute:
        print()
    ecu.expect("37", 0x77, f"{tag} 37 TransferExit", timeout=15.0,
               pending_timeout=30.0)


def erase_region(ecu, addr, length, erase_timeout=60.0, tag="erase"):
    """31 01 FF00 <addr><len> eraseMemory (Ford standard routine FF00)."""
    ecu.expect("3101FF00" + struct.pack(">I", addr).hex()
               + struct.pack(">I", length).hex(), 0x71,
               f"{tag} 31 01 FF00 @0x{addr:08X}", timeout=15.0,
               pending_timeout=erase_timeout)


def verify_routine(ecu, erase_timeout=60.0):
    """31 01 0304 checkMemory / finalise routine."""
    ecu.expect("31010304", 0x71, "31 01 0304 checkMemory", timeout=15.0,
               pending_timeout=erase_timeout)
