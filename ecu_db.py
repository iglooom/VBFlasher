#!/usr/bin/env python3
"""ECU registry for VBFlasher — the ONLY place ECU-specific knowledge lives.

Adding a new ECU is a single EcuProfile entry in ECUS below; nothing else in
vbflasher.py hardcodes an address, secret, SBL or routine quirk.

Provenance of the data in this file
------------------------------------
* SecurityAccess secrets and SBL filenames come from the FoCCCus project
  (/home/gl/Dropbox/focus/FoCCCus/ford_c346.cpp getSecret()/getSblFilename()),
  which selects both from the F111 hardware/assembly string exactly as the
  design here does.
* Three secrets are additionally HARDWARE-relevant to this workspace and match
  the working per-ECU flashers verbatim:
      BCM  0x726  level1  16C0BF803D   (DV6T/F1FT/F1DT; replaces the older
                                        64000B0C59 the per-ECU BCM flasher
                                        used)
      PSCM 0x730  level1  00009B2533   (published; UNVERIFIED on the module)
      IPMA 0x706  level1  00009875CA   (solved from two captured flash sessions;
                                        works on both CV4T and F1FT modules)
      IPMA 0x706  level3  0000E727FB   (solved from two captured UCDS Direct
                                        Configuration sessions on F1FT-14F403-AE,
                                        seeds 3636B8/1C8ABA; required even to
                                        READ the config DIDs. See
                                        IPMA/Research/IPMA_camera_alignment.md)
      IPC  0x720  level3  0102030405   (DM5T-14F094 application: stored in
                                        live RAM at 0x400086D3 and confirmed
                                        from captured seed/key pairs)
      IPC  0x720  level1  EC6D038211   (DM5T-14F094 PBL: unlocked the live
                                        module and recovered the stock MCU
                                        application; the earlier 381-candidate
                                        miss was against the application, not
                                        this PBL security context)
      ABS  0x760  level1  42434D5932   (accepted in four FORScan flashes and
                                        recoveries; distinct captured seeds
                                        and keys have regression tests)
      CCM  0x764  level1  AACCCC3355   (keybag value, CONFIRMED by the UCDS
                                        flash capture CCM/GV6T/ucds_flash.log:
                                        seed AC47B6 -> key E0876D was accepted
                                        with 67 02)
* The seed->key algorithm is a SINGLE universal LFSR keygen parameterised by a
  5-byte big-endian secret. keygen_equivalence proved BCM==PSCM==IPMA keys are
  byte-identical under that mapping, so a per-ECU keygen is never needed — only
  the secret and SBL change.

A "secret" here is the 5-byte value fed to the keygen, most-significant byte
first (the FoCCCus QByteArray order). The keygen treats it big-endian.
"""
from dataclasses import dataclass, field
from typing import Optional


BUS_DEFAULT_IFACES = {
    "HS-CAN": "can0",
    "MS-CAN": "can1",
    # SYNC 3 infotainment bus (APIM / ACM / FCIM side of the cluster gateway).
    # Not part of the default ALL scan unless the interface exists.
    "I-CAN": "can2",
}


@dataclass
class SecretRule:
    """One secret, chosen by F111 hardware-string prefix and diag security level.

    hw_prefix : match when the live F111 string startswith this (''=any).
    level     : SecurityAccess level the secret is for (odd request level:
                1 = requestSeed 0x27 01, 3 = 0x27 03 ...). None = any level.
    secret    : hex string. 5 bytes, MSB first (as printed by FoCCCus
                fromHex()) for the default "ford" LFSR keygen; the raw secret
                bytes (e.g. 12 ASCII bytes) for the other algorithms.
    algo      : keygen, see seckey.ALGOS: "ford" (3-byte seed, ford_seckey),
                "cgea_app" / "cgea_pbl" (16-byte seed HMAC-SHA1, cgea_seckey).
    """
    hw_prefix: str
    level: Optional[int]
    secret: str
    # Optional SOFTWARE part prefix (live F188/F120/... or the VBF being
    # flashed). For modules whose F111 hardware string is not known yet but
    # whose generation is fixed by the software part (HVAC GJ5T = V850).
    sw_prefix: str = ""
    algo: str = "ford"


@dataclass
class BackupRegion:
    """One memory region of a full-module `backup`, chosen by F111 prefix.

    via = "sbl"  : 35 RequestUpload after the OEM SBL is running
          "rmba" : 23 ReadMemoryByAddress in the APPLICATION (session
                   `rmba_session`, unlocked at `rmba_level`), for regions the
                   SBL refuses (e.g. the primary bootloader itself)."""
    hw_prefix: str
    name: str
    addr: int
    length: int
    via: str = "sbl"
    note: str = ""
    # Erased cells read back RANDOM (Renesas RH850 data flash: a blank cell has
    # no defined value and the SBL's 37 CRC re-reads it). Such a region is read
    # `votes` times; bytes that disagree are reported as unstable (= blank)
    # instead of failing the CRC gate. Programmed records read back stable.
    blank_noise: bool = False
    votes: int = 3


@dataclass
class SblRule:
    """SBL VBF filename chosen by F111 hardware-string prefix (''=any/default).

    sw_prefix (optional) additionally / instead matches a SOFTWARE part number:
    the live software DIDs first, else the part numbers of the VBFs being
    flashed (see EcuProfile.pick_sbl)."""
    hw_prefix: str
    filename: str
    sw_prefix: str = ""


def _sw_match(prefix, sw):
    """True when prefix is blank or any software part starts with it."""
    if not prefix:
        return True
    return any((p or "").strip().upper().startswith(prefix.upper()) for p in sw)


def _rule_ok(r, hw, sw):
    return (not r.hw_prefix or hw.startswith(r.hw_prefix)) and _sw_match(r.sw_prefix, sw)


@dataclass
class EcuProfile:
    name: str
    txid: int                       # diagnostic request CAN ID
    bus: str                        # physical diagnostic bus: HS-CAN, MS-CAN or I-CAN
    rxid: Optional[int] = None      # response ID; default txid + 8 (Ford)
    aliases: tuple = ()             # short names, e.g. ("BCM",) — for CLI select
    # DIDs read (report only) at flash time; F111 drives SBL+secret selection.
    ident_dids: tuple = ("F188", "F120", "F124", "F125", "F108", "F10A", "F111", "F113",
                         "F18C", "F190")
    # Which DID carries the SOFTWARE part number, per VBF sw_part_type. EXE is
    # gated on equality with the VBF part; DATA is REPORT-ONLY (calibration part
    # numbers legitimately differ from F188/F124 — the IPMA lesson).
    ident_did_by_type: dict = field(default_factory=lambda: {"EXE": "F188",
                                                             "DATA": "F124",
                                                             "SBL": "F188"})
    secrets: tuple = ()             # tuple[SecretRule]
    sbls: tuple = ()                # tuple[SblRule]
    default_sbl: Optional[str] = None   # fallback SBL when no hw_prefix matches
    # SBL is started with routine 0301. Ford tools send the 4-byte call address;
    # the IPMA ground-truth capture sends only the HIGH 16 bits. Per-ECU.
    sbl_call_halfword: bool = False
    # Session in which the APPLICATION must be unlocked BEFORE 10 02, or None.
    # The V850 Visteon HCM answers 27 01 in programmingSession with NRC 7F
    # until the app has been unlocked in 10 03; after 10 02 its bootloader
    # then asks for a second, normal seed/key (same secret). Bench-proven.
    prog_preunlock_session: Optional[int] = None
    # Run routine 0304 (checkProgrammingDependencies / finalise) after the last
    # TransferExit and before reset. The DM5T IPC PBL stamps its boot marker here.
    finalize: bool = False
    # Some PBLs return a status after the positive routine response. Merely
    # seeing SID 71 is not proof that the application was accepted for boot.
    finalize_response: Optional[bytes] = None
    # Optional start-SBL routine response from the proven PBL. A custom
    # application may return a shorter 71 01 03 01 without starting the SBL.
    sbl_start_response: Optional[bytes] = None
    # This bootloader answers 37 RequestTransferExit with `77 <crc16>` over the
    # bytes it received, so the echo can be checked against the file. Set only
    # where a capture proves it; a bare `77` is normal elsewhere. A MISMATCHED
    # echo aborts on every ECU — this flag only makes its ABSENCE an error.
    transfer_exit_crc: bool = False
    # Full-module backup map (tuple[BackupRegion]) for the `backup` command,
    # plus the application session/level that serves 23 ReadMemoryByAddress.
    backup_regions: tuple = ()
    rmba_session: int = 0x03
    rmba_level: int = 3
    # Module-owned data regions that an OEM application file ERASES as part of
    # a normal reflash (tuple of (addr, length, name)). A VBF whose header
    # erase list leaves one of them standing keeps the module's stored data,
    # which is only coherent with the SAME software version that wrote it, so
    # the flash requires an exact identity match (override: --force).
    retained_regions: tuple = ()

    def retained_by(self, erase):
        """The retained_regions an erase list (tuple of (addr, len)) does NOT
        fully cover, i.e. the module data such a file leaves in place."""
        def covered(a, l):
            return any(ea <= a and a + l <= ea + el for ea, el in erase)
        return tuple(r for r in self.retained_regions if not covered(r[0], r[1]))

    def resp_id(self):
        return self.rxid if self.rxid is not None else self.txid + 8

    def default_iface(self):
        """Return the SocketCAN interface assigned to this ECU's physical bus."""
        try:
            return BUS_DEFAULT_IFACES[self.bus]
        except KeyError:
            raise ValueError(f"unsupported CAN bus {self.bus!r} for {self.name}")

    def pick_rule(self, hw: str, level: int, sw=()) -> Optional[SecretRule]:
        """SecretRule for F111 `hw` at `level`. `sw` = software part numbers
        (live ident, else the VBFs being flashed) for sw_prefix rules.
        Exact level first, then level-agnostic; the most specific rule wins
        (longest F111 prefix, then longest software prefix)."""
        hw = hw or ""
        for want_level in (level, None):
            best = None
            for r in self.secrets:
                if r.level != want_level or not _rule_ok(r, hw, sw):
                    continue
                key = (len(r.hw_prefix), len(r.sw_prefix))
                if best is None or key > (len(best.hw_prefix), len(best.sw_prefix)):
                    best = r
            if best is not None:
                return best
        return None

    def pick_secret(self, hw: str, level: int, sw=()) -> Optional[bytes]:
        r = self.pick_rule(hw, level, sw)
        return bytes.fromhex(r.secret) if r is not None else None

    def pick_algo(self, hw: str, level: int, sw=()) -> str:
        """Keygen name for the rule pick_secret would use ("ford" if none)."""
        r = self.pick_rule(hw, level, sw)
        return r.algo if r is not None else "ford"

    def pick_backup(self, hw: str) -> tuple:
        """Backup regions whose F111 prefix matches `hw` (longest prefix set)."""
        hw = hw or ""
        best = max((len(r.hw_prefix) for r in self.backup_regions
                    if hw.startswith(r.hw_prefix)), default=None)
        if best is None:
            return ()
        return tuple(r for r in self.backup_regions
                     if len(r.hw_prefix) == best and hw.startswith(r.hw_prefix))

    def pick_sbl(self, hw: str, sw=()) -> Optional[str]:
        """SBL for F111 `hw`; `sw` as in pick_secret. A rule with any prefix
        (F111 or software) beats the blank catch-all rule and default_sbl."""
        hw = hw or ""
        best = None
        for r in self.sbls:
            if not (r.hw_prefix or r.sw_prefix) or not _rule_ok(r, hw, sw):
                continue
            key = (len(r.hw_prefix), len(r.sw_prefix))
            if best is None or key > (len(best.hw_prefix), len(best.sw_prefix)):
                best = r
        if best is not None:
            return best.filename
        # then a blank-prefix (catch-all) SBL rule, then the profile default
        for r in self.sbls:
            if r.hw_prefix == "" and r.sw_prefix == "":
                return r.filename
        return self.default_sbl


# --------------------------------------------------------------------------
# The registry.  Keyed by diagnostic request CAN ID (== VBF ecu_address).
# --------------------------------------------------------------------------
ECUS = {
    0x720: EcuProfile(
        name="IPC (instrument cluster)", txid=0x720, bus="MS-CAN",
        aliases=("IPC",),
        secrets=(
            SecretRule("", 1, "621C067260"),
            SecretRule("", 3, "8408F57701"),
            SecretRule("EJ7T-14F094", 3, "0000DCBF06"),
            SecretRule("EJ7T-14F094", 1, "00004A7722"),
            # our own PPC firmware on the EJ7T board (F188 GLFW-14C026-NNN, IPC/ppc-fw cfg.c cfg_sec_secret):
            # application 27 03 = the Kuga 2 IPC level-3 secret (the LS7T DF3A1469C2 is accepted too)
            SecretRule("EJ7T-14F094", 3, "8408F57701", sw_prefix="GLFW-"),
            SecretRule("DM5T-14F094", 3, "0102030405"),
            SecretRule("DM5T-14F094", 1, "EC6D038211"),
        ),
        sbls=(
            SblRule("BM5T-14C226-C", "BM5T-14C025-AD.vbf"),
            SblRule("BM5T-14C226-A", "BM5T-14C025-AD.vbf"),
            SblRule("BM5T-14C226-B", "BM5T-14C025-BD.vbf"),
            SblRule("CM5T-14C226-B", "BM5T-14C025-BD.vbf"),
            SblRule("CM5T-14C226-EA", "CM5T-14C025-AC.vbf"),
            SblRule("CV4T-14F094-B", "CV4T-14C025-BC.vbf"),
            SblRule("F1ET-14F094-A", "F1ET-14C025-AB.vbf"),
            SblRule("GJ5T-14F094-B", "GJ5T-14C025-BB.vbf"),
            SblRule("EJ7T-14F094", "DP5T-14C025-CA.vbf"),
            SblRule("DM5T-14F094", "FM5T-14C025-AA.vbf"),
        ),
        # DM5T PBL writes its application boot-commit marker only after this
        # routine succeeds; without it the next reset returns to the PBL.
        # The same six-byte success response is captured on an EJ7T IPC.
        finalize=True,
        finalize_response=bytes.fromhex("710103041002"),
    ),
    0x726: EcuProfile(
        name="BCM (body control)", txid=0x726, bus="HS-CAN", rxid=0x72E,
        aliases=("BCM",),
        secrets=(
            SecretRule("BV6N", None, "F311454C73"),
            SecretRule("AV6N", None, "F311454C73"),
            SecretRule("DV6T", 1, "16C0BF803D"),
            SecretRule("DV6T", 3, "CD0D52F64D"),
            SecretRule("F1FT", 1, "16C0BF803D"),
            SecretRule("F1FT", 3, "CD0D52F64D"),
            SecretRule("F1DT", 1, "16C0BF803D"),
            SecretRule("F1DT", 3, "CD0D52F64D"),
        ),
        sbls=(
            SblRule("AV6N-14C245", "AV6N-14C097-AB.vbf"),
            SblRule("BV6N-14C245", "BV6N-14C097-AC.vbf"),
            SblRule("DV6T-14C245", "DV6T-14C097-AB.vbf"),
            SblRule("F1FT-14F119", "F1FT-14C097-AA.vbf"),
            SblRule("F1DT-14F119", "F1DT-14C097-AA.vbf"),
        ),
        default_sbl="DV6T-14C097-AB.vbf",
    ),
    0x727: EcuProfile(
        name="ACM (audio)", txid=0x727, bus="MS-CAN", aliases=("ACM",),
        # Kuga 2 / C520 Visteon ACM (R32C/118): F111 CV4T-14F188-TB, F188
        # CV4T-14D099-xx app, F124 CV4T-14D100-xx sound cal. Sits on I-CAN in
        # SYNC 3 cars (bench: --iface can2). SBL CV4T-14D101-AA loads to RAM
        # 0x580 and is called there. FoCCCus' ACM secret 13F129B301 (Focus
        # BM5T) is REJECTED by the CV4T PBL (seed 98028A -> NRC 35). The CV4T
        # application hardcodes 50C86A49F1 (fff2280c, keygen FUN_fff04e88 =
        # universal Ford LFSR, 2000/2000 random seeds equal to ford_seckey).
        secrets=(SecretRule("", None, "13F129B301"),
                 SecretRule("CV4T-14F188", None, "50C86A49F1")),
        # LIVE-PROVEN on CV4T-14F188-TB (can2, logs/20261103-151354_ACM_*):
        #   10 02 -> 50 02 00 19 01 F4 ; 27 01/02 with 50C86A49F1 -> 67 02
        #   34 00 44 00000580 0000029D -> 74 20 0402 (1024 B/transfer)
        #   37 -> 77 FA68 (SBL CRC) ; 31 01 0301 00000580 -> 71 01 0301 10
        #   31 01 FF00 FFFD0000 00028000 -> 71 01 FF00 10   (~1 s)
        #   34 00 44 FFFD0000 00027FF0, 161 x 36 (~8 s), 37 -> 77 F5F7
        #   31 01 0304 -> 71 01 0304 10 02 ; 11 01 -> 51 01, no DTCs after.
        # Response gates are NOT set profile-wide: the BM5T ACM PBL is unproven.
        sbls=(SblRule("BM5T-14C230", "AM5T-14C047-DC.vbf"),
              SblRule("CV4T-14F188", "CV4T-14D101-AA.vbf")),
        finalize=True,
    ),
    0x730: EcuProfile(
        name="PSCM (electric power steering)", txid=0x730, bus="HS-CAN",
        rxid=0x738, aliases=("PSCM", "EPAS"),
        secrets=(SecretRule("", 1, "00009B2533"),),
        default_sbl="BV6T-14C220-AA.vbf",
        finalize=True,
    ),
    0x764: EcuProfile(
        # Delphi ESR forward radar; also runs the ACC state machine.
        # Host CPU is V850 (GV6T-14D049-xx), plus a TI DSP (GV6T-14G012-AA).
        # SBL AE9T-14D051-AA loads to RAM at 0x03FF9000.
        name="CCM (cruise control module / ESR radar)", txid=0x764,
        bus="HS-CAN", rxid=0x76C, aliases=("CCM", "ESR", "ACC"),
        # GROUND TRUTH: UCDS flash captures in CCM/GV6T/. ucds_flash.log holds
        # the full prologue (an AD downgrade), uscds.log the BD download:
        #   22 F113 -> AG9N-9G768-BF      (hardware part; this module answers
        #                                  F113, NOT F111 — hw stays '' here,
        #                                  so keep every rule prefix blank)
        #   22 F188 -> GV6T-14D049-BD
        #   7DF 02 10 82  x71 @ ~50 ms, then 10 02 ~50 ms later
        #   10 02   -> 50 02 00 19 01 F4
        #   (UCDS waits ~1.0 s here before requestSeed)
        #   27 01   -> 67 01 AC47B6 ; 27 02 E0876D -> 67 02   (secret verified)
        #   34 00 44 03FF9000 00001500 -> 74 20 0082   (128-byte transfers)
        #   36 x42 (= 0x1500, byte-identical to sbl/AE9T-14D051-AA.vbf)
        #   37      -> 7F 37 78 then 77 C404
        #   31 01 0301 03FF9000 -> 71 01 0301 10       (FULL 4-byte call addr)
        #   31 01 FF00 00008000 00058000 -> 7F 31 78, 71 01 FF00 10
        #   31 01 FF00 00FF8000 00004000 -> 71 01 FF00 10
        #   31 01 FF00 00FFC800 00003800 -> 71 01 FF00 10
        #   34 00 44 00008000 00058000 -> 74 20 0082, then 36 x2816
        #   37      -> 77 226F        (= block 0's stored CRC-16)
        #   34 00 44 00FFC800 00003800 -> 74 20 0082, then 36 x112
        #   37      -> 77 DDEF        (= block 1's stored CRC-16)
        #   31 01 0304 -> 71 01 0304 10 02    (finalise ACCEPTED)
        #   11 01   -> 51 01
        #   keepalive: 7DF 02 3E 80 every ~2.0 s; the rest of the bus keeps
        #   transmitting normally throughout, so the 10 82 arm silences little.
        # Every 37 echoes `77 <crc16>` over the bytes the module received, and
        # all three matched the VBF's own stored block CRC (SBL C404, app 226F
        # and DDEF) -> a free end-to-end verification, enforced here.
        # Each 36 answers 7F 36 78 then 76 <seq> ~185 ms later: 0.68 KiB/s, so
        # the whole 366 KiB part took ~9.1 min on the wire. seq wraps FF -> 00.
        # The final 37 of block 0 went pending for 3.05 s; finalise took 0.47 s.
        default_sbl="AE9T-14D051-AA.VBF",
        # Level 1 is capture-verified. No other level has been captured; the
        # level-agnostic rule stays as the keybag fallback for those.
        secrets=(
            SecretRule("", 1, "AACCCC3355"),
            SecretRule("", None, "AACCCC3355"),
        ),
        sbl_call_halfword=False,
        # PBL answers 10 02 with 50 02 00 19 01 F4 (informational: the
        # --recovery catch accepts any 50 02 and lets later steps verify).
        sbl_start_response=bytes.fromhex("7101030110"),
        finalize=True,
        finalize_response=bytes.fromhex("710103041002"),
        transfer_exit_crc=True,
        # The OEM GV6T-14D049 header erases these two besides the application
        # (UCDS 31 01 FF00 x3 in the captures above). 0xFFC000-0xFFC7FF
        # (manufacturing) is never erased by any file. A file that skips one
        # of these (CCM/RE/work/qa45 *-keepEEE / *-apponly) must go onto the
        # same software version: see CCM/RE/CCM_CCSTAT4_PATCH.md section 4.
        retained_regions=(
            (0x00FF8000, 0x4000, "Emulation Flash (emulated EEPROM: "
                                 "alignment / configuration)"),
            (0x00FFC800, 0x3800, "calibration A/B banks"),
        ),
    ),
    0x706: EcuProfile(
        name="IPMA (front camera)", txid=0x706, bus="HS-CAN", rxid=0x70E,
        aliases=("IPMA",),
        ident_dids=("F113", "F188", "F120", "F124", "F125", "F108", "F10A",
                    "F111", "F18C", "F190"),
        # level 1 = flash/programming (27 01/02). level 3 = the Direct
        # Configuration DID set (27 03/04), which the IPMA requires even to
        # READ D700/D701/DE00-DE03/FD05-FD08. Keep the level-agnostic rule last
        # so any other level still resolves to the flash secret as before.
        #
        # CGEA generation (Delphi/Aptiv RH850 + Mobileye EyeQ3; core hardware
        # F111 JX7T-14F403-AA/BA/CA; apps N1BT/JX7T/L1TT/LB5T/LM2T-14F397).
        # Selected by the JX7T-14F403 F111 prefix, so the older F1FT/CV4T
        # generation keeps its LFSR rules untouched. Both levels use 16-byte
        # seeds and HMAC-SHA1 (cgea_seckey.py), secrets = the 12-byte ASCII
        # records "DELPHIIPMA01" / "30AMPIIHPLED":
        #   level 1 = PBL (10 02 only), key18, VERIFIED live 2026-11-08
        #   level 3 = application (10 03), key16, VERIFIED 3/3 UCDS pairs
        # SBL H1BT-14F399-AB -> 0xFEBD0000 len 0x2368, call 0xFEBD0000:
        #   34 -> 74 20 0FFF, 37 -> 77 E708 (= the block CRC-16),
        #   31 01 0301 FEBD0000 -> 71 01 0301 10. All on a bench JX7T-14F403-CA.
        # Read map (SBL 35 RequestUpload; probed with 0x10 windows, every
        # region gated byte-exact against the OEM file of the running part):
        #   0x00010000-0x00300000 RH850 code flash (app, cal, 32 KiB tail)
        #   0xFF200000-0xFF210000 RH850 data flash (EEPROM emulation)
        #   0xB0000000-0xB2000000 EyeQ3 flash (32 MiB, via the RH850)
        #   0x00000000 PBL and 0xFEBD0000 RAM -> NRC 31; the PBL is read by the
        #   APPLICATION's 23 24 (session 03, level 3) instead.
        # The SBL's 37 after an upload echoes CRC-16/CCITT-FALSE of the bytes
        # sent, a device-side check the backup enforces per segment. EXCEPT in
        # data flash: erased RH850 data-flash cells read random, so the echo
        # (computed over a second read) and repeat reads disagree there; that
        # region is read by majority vote (blank_noise).
        # WRITING (erase/flash) of the CGEA generation is NOT yet verified.
        secrets=(
            SecretRule("", 3, "0000E727FB"),
            SecretRule("", None, "00009875CA"),
            SecretRule("JX7T-14F403", 1, "44454C50484949504D413031",
                       algo="cgea_pbl"),
            SecretRule("JX7T-14F403", 3, "3330414D50494948504C4544",
                       algo="cgea_app"),
        ),
        sbls=(
            SblRule("JX7T-14F403", "H1BT-14F399-AB.vbf"),
        ),
        default_sbl="CV4T-14F399-AF.VBF",
        sbl_call_halfword=False,
        finalize=True,
        backup_regions=(
            BackupRegion("JX7T-14F403", "pbl", 0x00000000, 0x10000, via="rmba",
                         note="RH850 primary bootloader (boot block)"),
            BackupRegion("JX7T-14F403", "rh850_app", 0x00010000, 0x280000,
                         note="RH850 application (F188)"),
            BackupRegion("JX7T-14F403", "rh850_cal", 0x00290000, 0x68000,
                         note="RH850 calibration (F124)"),
            BackupRegion("JX7T-14F403", "rh850_tail", 0x002F8000, 0x8000,
                         note="RH850 code flash above the calibration"),
            BackupRegion("JX7T-14F403", "rh850_dflash", 0xFF200000, 0x10000,
                         note="RH850 data flash (EEPROM emulation)",
                         blank_noise=True),
            BackupRegion("JX7T-14F403", "eyeq3_app", 0xB0000000, 0x1FD0000,
                         note="EyeQ3 application area (F120)"),
            BackupRegion("JX7T-14F403", "eyeq3_cal", 0xB1FD0000, 0x30000,
                         note="EyeQ3 calibration (F125) to end of flash"),
        ),
    ),
    0x734: EcuProfile(
        name="HCM (headlamp control module)", txid=0x734, bus="HS-CAN",
        rxid=0x73C, aliases=("HCM",),
        # Address pair captured in ../CANBus/read_pid (3B03/3B05 reads on
        # can0); physical HS-CAN placement corroborated by CAN-HS.dbc.
        #
        # Two hardware generations answer on 0x734 (IDS IVS, C344/C346/C520):
        #  * Visteon EuCD HCM, NEC V850ES/Fx2: assy 7S71-/AM51-13K031-A*/CC,
        #    F111 7S71-14C243-BB (the live module REFUSES F111 with NRC 31,
        #    so selection is by software part), strategy 7S71-/AM51-14C084
        #    (A*, B*, C*, X*), SBL AM51-14C087-AA (payload byte-identical to
        #    7S71-14C087-AB, call 0xFFFFE254 = V850 iRAM). Reprog secret
        #    DACCCB6EB3 = IDS ffdata MODULE_REC HCM VMC_9938 (C520_EU MY13.25),
        #    VMC_9365/9366 (CD345), VMC_7365 (C344/C346 MY11).
        #  * Varroc GEN3 HCM: assy AM51-13K031-CA, F111 AM51-14F110-CA,
        #    strategy AM51-14C084-DA / GJ5T-14D063, SBL BK21-14D065-AA
        #    (call 0x03FFD000). Secret 08306155AA = ffdata VMC_11239 (C520_EU
        #    MY17) / VMC_8908 (C520 MY17-19). UNVERIFIED on a module.
        secrets=(
            SecretRule("", 1, "DACCCB6EB3", sw_prefix="AM51-14C084"),
            SecretRule("", 1, "DACCCB6EB3", sw_prefix="7S71-14C084"),
            SecretRule("7S71-14C243", 1, "DACCCB6EB3"),
            SecretRule("", 1, "08306155AA", sw_prefix="AM51-14C084-D"),
            SecretRule("", 1, "08306155AA", sw_prefix="GJ5T-14D063"),
            SecretRule("AM51-14F110", 1, "08306155AA"),
        ),
        sbls=(
            SblRule("", "AM51-14C087-AA.vbf", sw_prefix="AM51-14C084"),
            SblRule("", "AM51-14C087-AA.vbf", sw_prefix="7S71-14C084"),
            SblRule("7S71-14C243", "AM51-14C087-AA.vbf"),
            SblRule("", "BK21-14D065-AA.vbf", sw_prefix="AM51-14C084-D"),
            SblRule("", "BK21-14D065-AA.vbf", sw_prefix="GJ5T-14D063"),
            SblRule("AM51-14F110", "BK21-14D065-AA.vbf"),
        ),
        # Bench-proven on 7S71-13K031-CC / AM51-14C084-CB: 27 01 in 10 02
        # answers NRC 7F unless the app was unlocked in 10 03 first; the PBL
        # then issues its own seed (unlocked with the same DACCCB6EB3).
        prog_preunlock_session=0x03,
        # Bench-proven: every SBL block's 37 answered 77 <CRC-16 of the block>.
        transfer_exit_crc=True,
    ),
    0x797: EcuProfile(
        name="SASM (steering column / steering-wheel module)", txid=0x797, bus="HS-CAN",
        rxid=0x79F, aliases=("SASM", "SCCM"),
        # UCDS ident on this car: F188 F1FT-14C309-AC, F111 F1FT-14F077-BA,
        # F113 F1FT-3F818-BC; responds on HS-CAN 0x79F to a functional 7DF read.
        # IDS IVS (MY11..MY19 C344/C346/C520, every F1FT-3F818-* assembly):
        # SBL DV6T-14C311-AB ("Flash driver for NEC V850", call 0x03FFC0A4),
        # security_level_1 = 53 43 4D 52 45 (same byte order as the IPC row
        # 62 1C 06 72 60, which IDS also lists). BV6T-3F818-* assemblies use
        # SBL BV6T-14C311-AA and IDS lists no secret for them.
        # NOT yet proven on a live module (unlock / SBL start untested).
        secrets=(SecretRule("F1FT-14F077", 1, "53434D5245"),),
        sbls=(SblRule("F1FT-14F077", "DV6T-14C311-AB.vbf"),
              SblRule("BV6T-14F077", "BV6T-14C311-AA.VBF")),
    ),
    0x737: EcuProfile(
        name="RCM (restraints)", txid=0x737, bus="HS-CAN", aliases=("RCM",),
        secrets=(
            SecretRule("", 3, "50000A241D"),
            SecretRule("", None, "0000000000"),
        ),
        finalize=True,
    ),
    0x760: EcuProfile(
        name="ABS", txid=0x760, bus="HS-CAN", aliases=("ABS",),
        secrets=(
            SecretRule("", 1, "42434D5932"),
            SecretRule("", 3, "B83F247FFF"),
        ),
        sbls=(
            SblRule("BV61-14C227", "BV61-14C039-AA.vbf"),
            SblRule("F1FC-14F067", "E3B1-14C039-AA.vbf"),
            SblRule("CV61-14C227", "BV61-14C039-AA.vbf"),
        ),
        # All four captures transferred the BV61 SBL to 0x004003AC and
        # received 71 01 03 01 10 after starting it. Both full-application
        # and SIGCFG recoveries ended with 71 01 03 04 10 02, followed by
        # D100 changing from 02 to 01. These signatures are only evidenced
        # for the captured CV61/BV61 bootloader, NOT the F1FC variant; do not
        # impose profile-wide recovery/finalise response gates on both.
        #
        # FINALISE IS REQUIRED and is already on: 31 01 0304 -> 71 01 0304 10 02
        # appears in forscan_flash2, forscan_recovery and forscan_recovery2
        # (flash_mod's capture stops before it). It answers instantly, unlike
        # the CCM's 0.47 s. A functional 11 81 reset follows, then D100 flips
        # 02 -> 01 — that DID is a post-flash readback worth polling.
        #
        # This bootloader ALSO echoes a CRC-16 in 37 RequestTransferExit, and
        # it is the VBF's own stored block CRC. Verified against the files:
        #   77 2D63  BV61-14C039-AA   SBL  @0x004003AC len 0x4F4
        #   77 2079  CV61-14C381-AH   blk0 @0x00020000 len 0x4000
        #   77 919E  CV61-14C381-AE   blk0 @0x00020000 len 0x4000
        #   77 F1D1 / 5008 / EEC2 / E490   CV61-14C036-AH blk0..blk4
        # forscan_flash_mod echoed 3631 and EB59 for the 0xD8668 application
        # and the 0xFFFFFF02 trailer: an AH-derived PATCHED build that is not
        # any file currently on disk (AH-gate04 would give 47B9/292C). So the
        # echo pins down exactly which image is on the module.
        # transfer_exit_crc is deliberately NOT set here: that flag only makes
        # a MISSING echo an error, and absence is unproven for the F1FC
        # bootloader. The mismatch check runs unconditionally, so ABS already
        # gets the verification without risking a refused F1FC flash.
        # maxNumberOfBlockLength is 74 20 03FF -> 1021 payload bytes/transfer.
        finalize=True,
    ),
    0x7A5: EcuProfile(
        name="FCDIM / FDIM (display)", txid=0x7A5, bus="MS-CAN",
        aliases=("FCDIM", "FDIM"),
        secrets=(
            SecretRule("CM5T-14F180-C", None, "50C86A49F1"),
            SecretRule("BM5T-14D356-C", None, "50C86A49F1"),
            SecretRule("", None, "08306155AA"),
        ),
        sbls=(
            SblRule("AM5T-14D356-A", "AM5T-14D360-AB.vbf"),
            SblRule("AM5T-14D356-C", "AM5T-14D360-CB.vbf"),
            SblRule("AM5T-14D356-B", "BM5T-14D360-BB.vbf"),
            SblRule("DM5T-14D356-G", "DM5T-14D360-CA.vbf"),
            SblRule("BM5T-14D356-C", "BM5T-14D360-CA.vbf"),
            SblRule("CM5T-14F180-C", "BM5T-14D360-CB.vbf"),
        ),
    ),
    0x7A7: EcuProfile(
        name="FCIM (front controls / Mini EFP)", txid=0x7A7, bus="MS-CAN",
        aliases=("FCIM", "EFP", "BEZEL"),
        # TRW "Mini EFP" button panel of SYNC 3 Kugas, Renesas R8C/23 (M16C core,
        # on-chip CAN). Live: F188 F1CT-14F565-HC, F111 F1CT-14F571-HB, F113
        # F1CT-18K811-HC (first read on can2 / I-CAN). Diag 0x7A7 -> 0x7AF, now
        # registered on MS-CAN (can1) at the user's direction, 2026-11-14; also
        # takes the 0x7DF functional request (CAN slot table at 0x141AA of the app).
        # Application VBFs F1ET-14F565-HC / CJ5T-14F565-HG: 0x4000..0xBFFF +
        # 0x14000..0x1BFFF; SBL F1ET-14F567-HA (729 B, load + call 0x400).
        # Firmware analysis: /home/gl/Projects/ford/FCIM (Ghidra project ghidra/FCIM.gpr).
        # Secret INFERRED: the application's SecurityAccess table at 0x14954 (FUN_007296
        # picks 0x14954 + 5*index) holds 50C86A49F1 at index 0 (= the live-proven CV4T
        # ACM secret), index 2 33992D5248. Keygen not traced; 0x27 is refused outside
        # the programming session (NRC 7F in 10 03), so the first flash is the test.
        secrets=(SecretRule("", None, "50C86A49F1"),),
        sbls=(SblRule("", "F1ET-14F567-HA.vbf"),),
        finalize=True,
    ),
    0x725: EcuProfile(
        name="WACM (wireless accessory charging)", txid=0x725, bus="I-CAN",
        aliases=("WACM", "WCM"),
        # Kuga MK3 / CX482 part, first read on the bench (can3, 500 kbit),
        # 2026-12-21; on the bench wired to can2 since 2026-12-22 (the I-CAN
        # slot in BUS_DEFAULT_IFACES maps to can2; in-vehicle this module is
        # on MS-CAN). Functional
        # 7DF and physical 0x725 -> 0x72D, padding 0xCC. Live identity:
        #   F188 NL1T-14G583-AD  F124 NL1T-14G584-AA  F111 NL1T-14G588-AA
        #   F113 NL1T-19J235-AD  F110 DSNL1T-19J235-AD  F1E0 PXNL1T-19J235-AD
        # F120/F125/F108/F10A/F190 answer NRC 31, so they are not read.
        # Config DE00..DE04 read in the default session. The defs DB has only
        # the sibling spec DSNL1T-19J235-AE (85 DIDs, 79 answer on this AD
        # module, decoded values look sane). Writes need 10 03 + 27 03, and
        # 27 03 returns a 16-byte seed and takes a 16-byte key: the CGEA "zaCK"
        # HMAC-SHA1 app keygen (cgea_seckey.key_app). The LGE application builds
        # "zaCK"+seed at 0xA007B0A4 (NL1T-14G583-AD) and compares digest[4:20].
        # The 12-byte secret is the XOR of two flash constants (0x800BE7D2 and
        # 0x800BE7DE, read by 0xA009913A). Unlocked live 2026-12-21 (67 04),
        # then 2E DE01 accepted; re-verified on can2 2026-12-22 (seed
        # aa18b235... -> key b2c8bb5a..., 27 04 -> 67 04). No lockout
        # (MDX FALSE_ACCESS_ATTEMPTS 0). The seed sequence restarts identically
        # after every reset (aa18b235..).
        # 27 01 (programming) is served by the BOOTLOADER after 10 02 (50 02 00
        # 19 01 F4): 16-byte random seed, 18-byte key (cgea_pbl form), no
        # lockout. The secret is the MDX security_level_1 ENCRYPTED_BYTES of the
        # exact spec DSNL1T-19J235-AD, decoded with IDSdb/tools/
        # ids_security_decode.py (level 2 of the same file decodes to the known
        # level-3 secret). LIVE-PROVEN 2026-12-23: 27 02 -> 67 02,
        # then SBL load (77 E791 / 77 FEAD) and start 71 01 0301 10. The PBL
        # declares 4095-byte blocks. Flashing the application is NOT proven.
        secrets=(
            SecretRule("NL1T-14G588", 3, "42C548FA4EA4E23B24CB117A", algo="cgea_app"),
            SecretRule("NL1T-14G588", 1, "9DD3327C218D356F9BC81294", algo="cgea_pbl"),
        ),
        sbls=(SblRule("NL1T-14G588", "NL1T-14G585-AA.VBF"),),
        # The spec defines routine 0304 "Check Valid Application"; its reply on this
        # module is not captured yet, so no finalize_response gate.
        finalize=True,
        ident_dids=("F188", "F124", "F111", "F113", "F110", "F1E0", "F18C", "F17F"),
    ),
    0x754: EcuProfile(
        name="TCU (telematics control unit)", txid=0x754, bus="I-CAN",
        aliases=("TCU", "TEM"),
        # In-vehicle bus is HS3-CAN (Kuga 2023 wiring), i.e. the can2 slot; first
        # read on the bench wired to can0 (use --iface can0 there), 500 kbit,
        # 2026-12-23. Functional 7DF and physical 0x754 -> 0x75C, padding 0xCC.
        # Live identity:
        #   F188 LB5T-14G139-SR  F10A LB5T-14G144-SR  F111 LB5T-14G145-SA
        #   F113 LB5T-14G087-SD  F110 DSLB5T-14G087-AN (exact spec in the defs DB)
        # F120/F124/F125/F108/F17F/F190/F1E0 answer NRC 31, so they are not read.
        # Config DE00..DE08 read in the default session.
        # SecurityAccess: 16-byte seeds, CGEA HMAC-SHA1. IDS IVS (decoded, see
        # IDSdb/SECURITY_ENCRYPTION_DECODE.md) gives ONE secret for levels 1 and
        # 3 in every row of every LB5T-14G145-* hardware. Both LIVE-PROVEN on
        # LB5T-14G145-SA, bench, 2026-12-23 (pairs in cgea_seckey.VECTORS):
        #   10 03 -> 50 03 00 32 01 F4 ; 27 03/04 -> 67 04
        #   10 02 -> 50 02 00 19 01 F4 (PBL) ; 27 01/02 -> 67 02 ; 11 01 -> 51 01
        # The spec declares no false-access lockout (attempts 0, delay 0).
        # SBL per IDS for -SA, start LIVE-PROVEN 2026-12-23 (34 -> 74 20 0802,
        # 31 01 0301 FEBE0000 -> 71 01 0301 10). The PBL ENFORCES its signature
        # inside 31 01 0301. Block 0xFEBE2C00 = 256-byte signature, then at +0x100
        # count, address, length and SHA-256 of the code block. Bench matrix: one
        # signature bit flipped, one unused code byte changed, and the same byte
        # with the SHA-256 recomputed all load fine (34/36/37 OK) but the start
        # answers 7F 31 22; the stock file starts before and after. There is no
        # 31 01 0212 routine (NRC 31 in PBL and SBL), so nothing extra to send.
        # Flashing is proven on the bench (2026-12-23, stock data, finalise 10 02) for
        # the config 14G144 and the RH850 app block of 14G139. The Linux route is
        # proven with a 372 KiB package of our own; the 85 MiB image of 14G139 is
        # NOT flashed yet. The rest is read from the bootloader
        # (dumped 2026-12-23 over the RH850 console, ../TCU/backup/):
        #   - erase accepts only the exact VBF regions (0x20000/0xB8000,
        #     0xD8000/0x8000) or any request in the 0x10000000 region;
        #   - 0x10000000 (85 MiB, Linux for the MDM9607) is streamed to the modem.
        #     Its 37 waits up to 10 min for the install and sends 7F 37 78
        #     meanwhile. No signature check on it, only CRC and the modem's OK;
        #   - 31 01 0304 checks the RSA signatures of the RH850 app 14G139 and the
        #     config 14G144 and marks all blocks valid. Without it the module
        #     stays in the bootloader. Status 02 = valid, 01 = not valid (its
        #     console text prints the opposite word).
        # 23 and 35 answer NRC 11, so a backup goes over the console
        # (../TCU/rh850_console_dump.py). Full analysis: ../TCU/README.md. The
        # older 14G141 files in sbl/ (FA1T, HJ5T, JL3T, JX7T) are other hardware.
        secrets=(
            SecretRule("LB5T-14G145", 3, "D5F7A5B22A57660BC8A18E26", algo="cgea_app"),
            SecretRule("LB5T-14G145", 1, "D5F7A5B22A57660BC8A18E26", algo="cgea_pbl"),
        ),
        sbls=(SblRule("LB5T-14G145-SA", "LB5T-14G141-SA.VBF"),),
        finalize=True,
        finalize_response=bytes.fromhex("710103041002"),
        ident_dids=("F188", "F10A", "F111", "F113", "F110", "F18C"),
    ),
    0x7D0: EcuProfile(
        name="APIM", txid=0x7D0, bus="HS-CAN",
        aliases=("APIM",),
        secrets=(
            SecretRule("", 3, "9A78563412"),
            SecretRule("", 1, "08306155AA"),
            # SYNC 4 (F111 xU5T-14G681-*): 16-byte seeds, same HMAC-SHA1
            # constructions as the CGEA IPMA, own 12-byte secrets. The VMCU
            # (PowerPC VLE, 14G676) runs SecurityAccess: Dcm table @0x09154138
            # {getSeed, compareKey, seedLen 16} x2; compareKey 0x090950F2
            # (18-B key, "JaKe") copies K from 0x09152684, 0x090951E6 (16-B
            # key, "zaCK") from 0x09152690. Identical bytes in every VMCU
            # build MU5T-14G676-AA (2018) .. PU5T-14G676-DA: global secret.
            # See /home/gl/Projects/ford/sync4/SYNC4_security_access.md.
            *(SecretRule(p, 3, "6034AC8A267F94B894BD71AE", algo="cgea_app")
              for p in ("MU5T-14G681", "NU5T-14G681", "PU5T-14G681")),
            *(SecretRule(p, 1, "A758F5EE7019B6A13421F813", algo="cgea_pbl")
              for p in ("MU5T-14G681", "NU5T-14G681", "PU5T-14G681")),
        ),
        sbls=(
            SblRule("HL1T-14G380", "GB5T-14G376-AA.VBF"),
        ),
    ),
    0x7E0: EcuProfile(
        name="PCM (engine)", txid=0x7E0, bus="HS-CAN", rxid=0x7E8,
        aliases=("PCM", "ECM"),
        secrets=(
            SecretRule("AV61-12B684", 1, "A3B2C01492"),
            SecretRule("AV61-12B684", 3, "2431DEF946"),
            SecretRule("BV61-12B684-D", None, "083061A4C5"),
            SecretRule("CV6A-12B684", None, "083061A4C5"),
            # Application level 3 (10 03 + 27 03/04, e.g. 2F IO control) uses a
            # different secret: "DIODE". On-car proven on CV6A-12B684-CA
            # (27 04 -> 67 04, then 2F 0308 accepted); 083061A4C5 got NRC 35.
            SecretRule("CV6A-12B684", 3, "44494F4445"),
        ),
        sbls=(
            SblRule("AV61-12B684", "AV61-14C273-AA.vbf"),
            SblRule("BV61-12B684-D", "BB5A-14C273-AA.vbf"),
            SblRule("CV6A-12B684", "DL3A-14C273-AA.vbf"),
        ),
        finalize=True,
    ),
    0x7E1: EcuProfile(
        name="TCM (transmission)", txid=0x7E1, bus="HS-CAN", rxid=0x7E9,
        aliases=("TCM",),
        secrets=(SecretRule("", None, "415249414E"),),
        sbls=(SblRule("AE8P-14F085", "AE8P-7J244-AB.vbf"),),
        finalize=True,
    ),
    0x733: EcuProfile(
        name="DEATC / HVAC", txid=0x733, bus="MS-CAN",
        aliases=("DEATC", "HVAC"),
        # Two hardware generations answer on 0x733:
        #  * older (CJ5T-18D619 software, paged 0xE08000.. map, F111 AM5T-14C239):
        #    SBL AM5T-18D618-BB from FoCCCus getSblFilename(). Its secret is
        #    NOT from FoCCCus (getSecret() has no 0x733 case -> 0000000000);
        #    415249414E is the original registry guess, unverified.
        #  * Visteon V850E2/Fx4-L (GJ5T-18D619 software, app 0x8000..0x77FFF,
        #    see HVAC/docs/HVAC_GJ5T_firmware_reference.md). F111 is written at
        #    EOL into flash 0x7FC00 and is not known, so the generation is
        #    keyed on the SOFTWARE part. SBL F1ET-18D618-AA "Flash driver for
        #    V850 Fx4-L" (ecu 0x733, loads/calls 0xFEDF8000) - matching family,
        #    not capture-proven on GJ5T. Secrets: the GJ5T APPLICATION's own
        #    SecurityAccess table at 0xADE8 (AK; 0xACC8 AG, 0xADBC AH), keygen
        #    FUN_26232 = the universal Ford LFSR (200/200 random seeds equal to
        #    ford_seckey). Level 1 AFFE55EFFA, level 3 C346C346AA. That the PBL
        #    uses the application's level-1 secret is INFERRED (same supplier
        #    table); the first live 27 02 is the test.
        secrets=(
            SecretRule("", 1, "AFFE55EFFA", sw_prefix="GJ5T-18D619"),
            SecretRule("", 3, "C346C346AA", sw_prefix="GJ5T-18D619"),
            SecretRule("", None, "415249414E"),
        ),
        sbls=(
            SblRule("AM5T-14C239", "AM5T-18D618-BB.vbf"),
            SblRule("", "F1ET-18D618-AA.vbf", sw_prefix="GJ5T-18D619"),
        ),
        # Ford programming sequence ends with 31 01 0304; no HVAC capture yet,
        # so no response gate (finalize_response) is imposed.
        finalize=True,
    ),
    0x716: EcuProfile(
        name="GWM", txid=0x716, bus="HS-CAN", aliases=("GWM",),
        secrets=(
            SecretRule("", 1, "0000F64E88"),
            SecretRule("", 3, "00000D14EF"),
        ),
        sbls=(SblRule("", "CM5T-14F532-AA.vbf"),),
        ident_did_by_type={"EXE": "F188", "DATA": "F124",
                           "SIGCFG": "F108", "SBL": "F188"},
        finalize=True,
        # Captured PBL replies 50 02 00 19 01 F4; the custom application
        # replies 50 02 00 32 01 F4 and does not successfully flash. The
        # --recovery catch accepts either; sbl_start_response below is the
        # gate that rejects the custom application.
        # The PBL reports status 0x10 after launching the SBL. The custom
        # application responds 71 01 03 01 but never reaches the SBL erase.
        sbl_start_response=bytes.fromhex("7101030110"),
    ),
}


def get_profile(txid: int) -> Optional[EcuProfile]:
    return ECUS.get(txid)


def resolve(selector) -> Optional[EcuProfile]:
    """Resolve an ECU from a name alias ('PCM', 'bcm') or a CAN id.

    Accepts: an int (0x726 / 1830), a hex/dec string ('726', '0x726', '7E0'),
    or a case-insensitive name alias. Returns the EcuProfile or None.
    """
    if isinstance(selector, int):
        return ECUS.get(selector)
    s = str(selector).strip()
    if not s:
        return None
    # name alias (case-insensitive) — check before numeric, but a bare hex
    # token like '7E0' is also a valid alias-free id, so try alias first only
    # for non-pure-hex tokens... simplest: alias match wins if it exists.
    up = s.upper()
    for p in ECUS.values():
        if up == p.name.split()[0].upper() or up in {a.upper() for a in p.aliases}:
            return p
    # numeric id: accept 0x-prefixed hex, or bare hex (Ford diag IDs are hex)
    try:
        if s.lower().startswith("0x"):
            return ECUS.get(int(s, 16))
        # try hex first (matches CLI examples '726', '7E0'), then decimal
        for base in (16, 10):
            try:
                v = int(s, base)
            except ValueError:
                continue
            if v in ECUS:
                return ECUS[v]
        return None
    except ValueError:
        return None

