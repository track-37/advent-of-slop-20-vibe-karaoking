#!/usr/bin/env python3
"""Parse an Open Hymnal ABC file into a JSON template for the Day-20 lyric-following app.

The template is the "reference map" the in-browser aligner matches a live singer against:
  - per-syllable pitch class (0-11, C=0), key signature applied,
  - per-syllable duration in default-note units,
  - lyric text per line (hyphenated syllables joined into words),
  - line boundaries from the hymn's meter (%OHMETRICAL).

The melody is taken from whichever voice carries `w:` lyric lines. `*` lyric tokens mark
ornament notes (no syllable) and are dropped from the syllable stream.

Usage: python3 make-template.py input.abc output.json [--title T] [--tune NAME]
"""
import json
import re
import sys

LETTER_PC = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}

KEY_SHARPS = {
    "D": {"F": 1, "C": 1},
    "A": {"F": 1, "C": 1, "G": 1},
    "E": {"F": 1, "C": 1, "G": 1, "D": 1},
    "B": {"F": 1, "C": 1, "G": 1, "D": 1, "A": 1},
    "F": {"B": -1},
    "Bb": {"B": -1, "E": -1},
    "Eb": {"B": -1, "E": -1, "A": -1},
    "Ab": {"B": -1, "E": -1, "A": -1, "D": -1},
    "G": {"F": 1},
}

OCTAVE_UP = chr(39)
OCTAVE_DOWN = ","


def parse_key(keystr):
    return KEY_SHARPS.get(keystr.strip().split()[0], {})


def read_duration(s, i):
    n = len(s)
    beats = 1.0
    if i < n and s[i].isdigit():
        num = ""
        while i < n and s[i].isdigit():
            num += s[i]
            i += 1
        if i < n and s[i] == "/" and i + 1 < n and s[i + 1].isdigit():
            i += 1
            den = ""
            while i < n and s[i].isdigit():
                den += s[i]
                i += 1
            beats = int(num) / int(den)
        else:
            beats = float(num)
    while i < n and s[i] == "/":
        beats /= 2.0
        i += 1
    return beats, i


def parse_notes(music):
    music = re.sub(r"![^!]*!", "", music)
    s = music
    i = 0
    n = len(s)
    notes = []
    while i < n:
        c = s[i]
        if c in " \t|:[]" or c == "(" or c == ")":
            i += 1
            continue
        if c in "zZ":
            i += 1
            beats, i = read_duration(s, i)
            notes.append({"pc": None, "beats": beats, "rest": True})
            continue
        if c in (OCTAVE_DOWN, OCTAVE_UP):
            i += 1
            continue
        acc = 0
        has_acc = False
        if c in "#=_":
            acc = {"#": 1, "=": 0, "_": -1}[c]
            has_acc = True
            i += 1
            if i >= n:
                break
            c = s[i]
        if c not in "ABCDEFGabcdefg":
            i += 1
            continue
        letter = c.upper()
        i += 1
        while i < n and (s[i] == OCTAVE_DOWN or s[i] == OCTAVE_UP):
            i += 1
        beats, i = read_duration(s, i)
        notes.append({"pc": None, "beats": beats, "letter": letter,
                      "acc": acc, "has_acc": has_acc, "rest": False})
    return notes


def apply_accidentals(notes, keyshift):
    for nt in notes:
        if nt.get("pc") is not None or nt.get("rest"):
            continue
        if nt.get("has_acc"):
            nt["pc"] = (LETTER_PC[nt["letter"]] + nt["acc"]) % 12
        else:
            nt["pc"] = (LETTER_PC[nt["letter"]] + keyshift.get(nt["letter"], 0)) % 12
    return notes


def parse_lyrics(wline):
    s = wline.strip()
    if s.startswith("w:"):
        s = s[2:]
    tokens = s.split()
    out = []
    for idx, tok in enumerate(tokens):
        if idx == 0:
            tok = re.sub(r"^\d+\.", "", tok)
            tok = tok.lstrip("~")
        out.append(None if (tok == "*" or tok == "") else tok)
    return out


def join_syllables(sylls):
    parts = [s["text"] for s in sylls]
    out = ""
    i = 0
    n = len(parts)
    while i < n:
        word = parts[i]
        while word.endswith("-") and i + 1 < n:
            i += 1
            word = word[:-1] + parts[i]
        if out:
            out += " "
        out += word
        i += 1
    return out


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    opts = {}
    for a in sys.argv[1:]:
        if a.startswith("--") and "=" in a:
            k, v = a[2:].split("=", 1)
            opts[k] = v
    inp = args[0]
    outp = args[1] if len(args) > 1 else None

    with open(inp, encoding="utf-8") as f:
        lines = f.read().splitlines()

    keyshift = {}
    meter = None
    title = None
    timesig = None
    key = None
    tempo = None
    for ln in lines:
        if ln.startswith("K:"):
            key = ln[2:].strip().split()[0]
            keyshift = parse_key(key)
        elif ln.startswith("T:"):
            title = ln[2:].strip()
        elif ln.startswith("M:"):
            timesig = re.split(r"\s*%", ln[2:])[0].strip()
        elif ln.startswith("Q:"):
            m = re.search(r"=\s*(\d+)", ln)
            if m and tempo is None:
                tempo = int(m.group(1))
        om = re.match(r"%OHMETRICAL\s+([\d\s]+)", ln)
        if om:
            meter = [int(x) for x in om.group(1).split()]
    # tempo may also be embedded in a music line as [Q:1/4=80]
    if tempo is None:
        for ln in lines:
            m = re.search(r"Q:\s*\d+/\d+\s*=\s*(\d+)", ln)
            if m:
                tempo = int(m.group(1))
                break

    # group each melody music line with its following w: lines
    groups = []
    i = 0
    n = len(lines)
    while i < n:
        if lines[i].startswith("[V:"):
            music = lines[i]
            j = i + 1
            wlines = []
            while j < n and lines[j].startswith("w:"):
                wlines.append(lines[j])
                j += 1
            if wlines:
                groups.append((music, wlines))
            i = j
        else:
            i += 1

    num_verses = max(len(g[1]) for g in groups)
    verse_notes = [[] for _ in range(num_verses)]
    mismatches = []
    for music, wlines in groups:
        notes = apply_accidentals(parse_notes(music), keyshift)
        for v in range(len(wlines)):
            toks = parse_lyrics(wlines[v])
            if len(toks) != len(notes):
                mismatches.append((v + 1, len(toks), len(notes), music[:50]))
            for k, nt in enumerate(notes):
                verse_notes[v].append((nt, toks[k] if k < len(toks) else None))

    verses = []
    for v in range(num_verses):
        syl = [{"text": tok, "pc": nt["pc"], "beats": nt["beats"]}
               for nt, tok in verse_notes[v] if tok is not None and nt.get("pc") is not None]
        lines_out = []
        idx = 0
        if meter:
            for count in meter:
                chunk = syl[idx:idx + count]
                idx += count
                if chunk:
                    lines_out.append({"text": join_syllables(chunk), "syllables": chunk})
            if idx < len(syl):
                lines_out.append({"text": join_syllables(syl[idx:]), "syllables": syl[idx:]})
        else:
            lines_out = [{"text": join_syllables(syl), "syllables": syl}]
        verses.append({"number": v + 1, "lines": lines_out})

    result = {
        "id": opts.get("id", re.sub(r"[^a-z0-9]+", "-", (title or "song").lower()).strip("-")),
        "title": title or opts.get("title", "Song"),
        "tune": opts.get("tune"),
        "key": key,
        "meter": meter,
        "timeSignature": timesig,
        "tempo": tempo,
        "source": "Open Hymnal Project (public domain)",
        "verses": verses,
    }

    txt = json.dumps(result, indent=1)
    if outp:
        with open(outp, "w", encoding="utf-8") as f:
            f.write(txt + "\n")
        print("wrote %s: %d verses, meter=%s, key=%s" % (outp, num_verses, meter, key))
    else:
        print(txt)
    if mismatches:
        print("NOTE-LYRIC MISMATCHES (verse, ntokens, nnotes, music):", file=sys.stderr)
        for m in mismatches:
            print("  ", m, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()