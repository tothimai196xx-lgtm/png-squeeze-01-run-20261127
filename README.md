# png-squeeze — squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/tothimai196xx-lgtm/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/tothimai196xx-lgtm/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for the make.fun bounty
[**png-squeeze-01-run-20261127**](https://make.fun/bounty/png-squeeze-01-run-20261127)
("Squeeze screenshots into the smallest PNG, 27 November 2026").
One program reads 8 screenshots of 1280×720 RGBA and rewrites each as
the smallest lossless PNG it can, in one run, with no network.

## How it works

`main.ts` (Node 22, built-ins only) does five things per image:

1. **Decode** the stored RGBA input PNG (zlib inflate + PNG unfiltering).
2. **Analyse** the pixels: distinct colours, grey (R=G=B), fully opaque.
   Pick the cheapest colour representation — palette (≤256 colours),
   grey / grey+alpha, RGB, or RGBA.
3. **Filter, brute force per scanline**: all five PNG filters are scored
   two ways per row — sum of absolute signed filtered bytes, and a
   histogram-peakedness (entropy proxy) — keeping the best row per rule.
4. **Try fixed filters too**: one filter for every row. On screenshots
   with large flat areas, filter 0 (None) routinely beats adaptive
   filtering, because identical raw rows give the LZ77 matcher long
   cross-row matches that filter switching destroys.
5. **Deflate** every candidate at zlib level 9 (memLevel 9), default and
   `Z_FILTERED` strategies, and keep the smallest PNG. Output holds only
   IHDR, PLTE, tRNS, IDAT, IEND chunks, bit depth 8, no interlacing.

Deterministic: fixed candidate set, no clock, no randomness — two runs
write byte-identical files.

## Local result (practice set, kit `grade-local --driver process`)

| instance | theme | bytes | scale | points |
|----------|-------|------:|------:|-------:|
| i001 | flat  | 12,496 | 13,547 | 718.4 |
| i002 | rich  | 52,273 | 55,063 | 700.4 |
| i003 | alpha | 108,894 | 107,892 | 660.5 |
| i004 | grey  | 111,651 | 110,521 | 659.8 |
| i005 | flat  | 16,553 | 18,669 | 742.2 |
| i006 | rich  | 179,080 | 185,295 | 689.0 |
| i007 | alpha | 60,890 | 64,285 | 701.9 |
| i008 | grey  | 24,900 | 26,807 | 714.1 |
| **total** | | **566,737** | 578,079 | **698,291** |

House baseline fixed-paeth 1.0.0 on the same set: 708,151 bytes,
420,399 points. This entry beats it by 141,414 bytes / 277,892 points.
All 8 instances answered (`passed: 1`), local run ~16 s for the set
(60 s wall budget).

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `$MAKEFUN_INPUT_DIR/<id>/image.png` (default `/input`), writes
`$MAKEFUN_OUTPUT_DIR/<id>/image.png` (default `/output`).

## License

MIT — see [LICENSE](LICENSE).
