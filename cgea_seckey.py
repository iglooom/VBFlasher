#!/usr/bin/env python3
"""SecurityAccess keygens for the CGEA IPMA (Delphi/Aptiv RH850 + EyeQ3, 0x706).

The CGEA camera generation (core hardware JX7T-14F403-*, apps N1BT/JX7T/L1TT/
LB5T/LM2T-14F397) does NOT use the universal 3-byte Ford LFSR (ford_seckey).
It uses 16-byte seeds and HMAC-SHA1 with two 12-byte ASCII secrets that sit
back to back ("DELPHIIPMA0130AMPIIHPLED") in every app and in the PBL:

  application, level 3 (extended session 10 03, 27 03/04):
      key16 = HMAC-SHA1(b"30AMPIIHPLED", b"zaCK" + seed16)[4:20]
      VERIFIED: 3/3 UCDS captured pairs (IPMA/EyeQ3/hs2_ipma_ucds.log)

  primary bootloader, level 1 (programming session 10 02, 27 01/02):
      key18 = HMAC-SHA1(b"DELPHIIPMA01", seed16 + b"JaKe")[0:18]
      VERIFIED live 2026-11-08 (67 02, then SBL load + start).
      The PBL compares all 18 bytes: FUN_00001168 runs a 9-byte body twice
      via the RH850 LOOP instruction, which Ghidra mis-decodes as mulhi.

Level 1 is offered only by the PBL (27 01 in session 03 -> NRC 7E), level 3
only by the application (27 03 in session 02 -> NRC 12), so the level fully
selects the algorithm. Provenance: IPMA/EyeQ3/README.md section 7.

ALGOS maps the ecu_db SecretRule.algo name to (seed length, keygen).
"""
import hashlib
import hmac

APP_PREFIX = b"zaCK"
PBL_SUFFIX = b"JaKe"


def key_app(seed16: bytes, secret: bytes) -> bytes:
    seed16 = bytes(seed16)
    if len(seed16) != 16:
        raise ValueError(f"CGEA seed must be 16 bytes, got {len(seed16)}")
    return hmac.new(bytes(secret), APP_PREFIX + seed16, hashlib.sha1).digest()[4:20]


def key_pbl(seed16: bytes, secret: bytes) -> bytes:
    seed16 = bytes(seed16)
    if len(seed16) != 16:
        raise ValueError(f"CGEA seed must be 16 bytes, got {len(seed16)}")
    return hmac.new(bytes(secret), seed16 + PBL_SUFFIX, hashlib.sha1).digest()[0:18]


ALGOS = {
    "cgea_app": (16, key_app),
    "cgea_pbl": (16, key_pbl),
}

SECRET_L1 = b"DELPHIIPMA01"
SECRET_L3 = b"30AMPIIHPLED"

# (algo, secret, seed hex, key hex) -- every pair was accepted by a real module
VECTORS = [
    ("cgea_app", SECRET_L3, "cc9463e0311da02a8e56e929a7a851d5",
     "959f5af1047a68f00d17b8c45145af80"),
    ("cgea_app", SECRET_L3, "58d213a50dc22ea83a0a1013e3822cb5",
     "41e1ebbc50642b8eee73bfa50d5a0a7e"),
    ("cgea_app", SECRET_L3, "a404bdf0a9e0270aa6b44e70df0c539b",
     "aaf7772d6ba1ab5ee345711d523c5598"),
    # SYNC 4 APIM (VMCU 14G676) level 3, live on NU5T-14G681-KB 2026-11-20
    ("cgea_app", bytes.fromhex("6034AC8A267F94B894BD71AE"),
     "1f699cca29c352f71a8f30dc666c6cdd", "172b1fef7292da7b08210e192c7a0ab5"),
    ("cgea_app", bytes.fromhex("6034AC8A267F94B894BD71AE"),
     "e8cac9102a82ace5d287fc32c6886d7b", "3b77144394421d1514369674450a09fa"),
    # SYNC 4 APIM level 1 (programming session 10 02), live 2026-11-20
    ("cgea_pbl", bytes.fromhex("A758F5EE7019B6A13421F813"),
     "6f183043aa6c98ac50fef86d3b71811a", "901e3e4b76da194571e2e080bc5cbdf351b7"),
    ("cgea_pbl", SECRET_L1, "10524001e531f401321d4f667bfae457",
     "7325a3e9ca302318920e25ed70680f93808f"),
    # WACM NL1T-14G588 (LGE, 0x725) level 3, live 2026-12-21 (67 04)
    ("cgea_app", bytes.fromhex("42C548FA4EA4E23B24CB117A"),
     "0e537a10a25bc09d64ad573d51bed86e", "de7bc5df960083f61ae626afa14f367e"),
    # WACM NL1T-14G588 level 1 (programming session 10 02), live 2026-12-23
    ("cgea_pbl", bytes.fromhex("9DD3327C218D356F9BC81294"),
     "69a30be57a9a14d7eacdfe811b11ec36", "dcc5de2b7bc8fccf3b3878db9966ea10c048"),
    # TCU LB5T-14G145-SA (0x754): one secret for both levels, live 2026-12-23
    ("cgea_app", bytes.fromhex("D5F7A5B22A57660BC8A18E26"),
     "80ada4aa957dc460223fd66fab351b25", "4c287eddac78c31825be831648813edd"),
    ("cgea_pbl", bytes.fromhex("D5F7A5B22A57660BC8A18E26"),
     "35e1485e03d45853ef353057a27e67bd", "dacc76915d2e43cf4dd29e4ed270d5226273"),
]


def selftest() -> bool:
    ok = True
    for algo, sec, seed, key in VECTORS:
        got = ALGOS[algo][1](bytes.fromhex(seed), sec).hex()
        good = got == key
        ok = ok and good
        print(f"  {'PASS' if good else 'FAIL'}  {algo} seed {seed[:8]}.. -> {got}")
    return ok


if __name__ == "__main__":
    raise SystemExit(0 if selftest() else 1)
