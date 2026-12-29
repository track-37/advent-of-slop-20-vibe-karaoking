# Vibe karaoking

**Advent of AI Slop, day 20.** Sing *Joy to the World* a cappella, from memory, and the hymn's
words follow you: the line you're on lights white, the next two show gray below, and the verse
tag updates as you go. No backing track, no reference recording — the page listens to your voice
and works out where in the tune you are.

It's a prototype of a tool churches could actually use: instead of a human pressing *next* on a
slide remote (or a timeline that drifts when the band repeats a chorus), the slides follow the
singing. The door's task was "turn any song into karaoke"; this entry answers it with the honest
version — a known melody plus a live singer, which is the corner of the problem that is actually
solvable in a browser with no server.

## How it works

The whole pipeline runs in the page, no server, no API keys:

1. **Capture** — `getUserMedia` with `echoCancellation`, `noiseSuppression` and `autoGainControl`
   all **off** (browser DSP distorts sustained sung tones and AGC pumps gain between syllables),
   polled through an `AnalyserNode` on `requestAnimationFrame`.
2. **Pitch** — [YIN](https://doi.org/10.1121/1.1457712) per frame: difference function →
   cumulative-mean-normalised difference → thresholded valley → parabolic interpolation. The
   valley depth doubles as the voicing gate. Pure TypeScript, unit-testable.
3. **Align & pace** — two trackers, fused. The **pitch** path online-dynamic-time-warps the singer's
   **pitch classes** against the template: matching on pitch classes with one bootstrapped global
   key offset makes it **key-invariant** and **octave-agnostic**, the DTW warp makes it
   **tempo-free**, and unvoiced frames never advance the path. The **rhythm** path detects syllable
   onsets (energy envelope + adaptive median/MAD threshold + debounce) and advances a syllable
   cursor one step per onset. A fused position lets onsets drive the pace while a confident pitch
   track caps runaway and rescues onset-silent passages — so a wobbly fundamental can't make the
   words race ahead of the singer.
4. **Lines** — a hysteresis state machine only moves the highlight on sustained evidence, which is
   what makes line-level tracking stable where word-level would flicker.
5. **Display** — current line white with a soft glow, next two gray, roll-up on each advance.

A **debug overlay** (press `d`, or the *debug* button) shows the live pitch contour, the aligner's
position in the song, confidence, and the estimated key — so you can see *why* a line advanced.

The template is generated, not hand-written: `tools/make-template.py` parses the Open Hymnal ABC
score into `src/data/joy-to-the-world.json`. Regenerate with:

```sh
python3 tools/make-template.py tools/joy-to-the-world.abc src/data/joy-to-the-world.json --tune=ANTIOCH --id=joy-to-the-world
```

A synthetic-singer test suite (`tools/test-align.ts`) renders the melody as a harmonic tone with
vibrato and runs the real pipeline across 12 keys, 60–140 bpm, added noise, pauses and octave-down
singing — 88–95% line accuracy, every line visited in order:

```sh
node tools/test-align.ts 4 0 100 0 0 0   # verses keyOff tempo noise pauseEvery octave
```

## Sources

- **Melody & lyrics:** *Joy to the World*, words Isaac Watts (1719), tune **ANTIOCH** (attributed
  to Handel, set by Lowell Mason, 1836) — public domain. The note/lyric template comes from the
  [Open Hymnal Project](https://openhymnal.org/) ABC score
  (`068.Joy_To_The_World-Antioch.abc`, bundled as `tools/joy-to-the-world.abc`), which carries all
  four verses with per-syllable lyric alignment. See also
  [Hymnary.org](https://hymnary.org/text/joy_to_the_world_the_lord_is_come).
- **Methods:** YIN pitch tracking (de Cheveigné & Kawahara, 2002); online DTW score following
  (Dixon, 2005); the karaoke industry's known-melody-template approach (SingStar/UltraStar note
  tracks); singing-voice onset detection (Faghih et al., *Applied Sciences* 12:7391, 2022 —
  energy+flux fusion with an adaptive threshold for soft singing onsets; Toh et al., ISMIR 2008 —
  multi-feature fusion for solo-singing onsets). Feasibility research: `research/day20-feasibility.md`
  and `research/day20-plan.md` in the workspace.

## How it was made

- **Model:** Claude (Qwen-class agent run), via OpenCode.
- **Agent:** OpenCode, working from the workspace plan; three parallel research passes (pitch
  models, lyric-sync/query-by-humming, church/hymn/runtime) fed the design.
- **Tokens** (session `ses_d42d02ec2ffdXfhVen2p9HJMaX`, as of the final push):
  1,244,202 in / 75,733 out / 170,667 reasoning / 30,155,740 cache-read.

## Commands

```sh
pnpm install
pnpm dev      # http://localhost:5173/
pnpm build    # typecheck + build to dist/; must pass before a push
```

## Known limits (v1)

- One singer, one known melody. Congregational multi-voice / PA-room audio is out of scope (the
  matcher is input-agnostic, so a desk feed could replace the mic later).
- The pitch tracker is classic DSP (YIN). It degrades in heavy reverb/noise; a tiny neural pitch
  net (@audio/neural-pitch, 12 KB, MIT) is the planned drop-in behind the same interface.
- "Any song from YouTube" is deliberately not attempted: YouTube's terms forbid extracting audio.
  The generalisable path is any hymn with a notated melody (Open Hymnal ships 346 in ABC).