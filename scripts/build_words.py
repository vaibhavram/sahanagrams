# Builds data/words.json from the English Speller Database (SCOWL) and Open English WordNet.
# Usage: python3 scripts/build_words.py <wordlist/data/scowl-pre.txt> <english-wordnet/src/yaml> <out.json>
#
# Output: {"fam": [...]} where each entry is a space-separated group of lowercase words:
#   "*word words ..."  an inflection family on the everyday list
#   "word words ..."   an inflection family on the full list only
#   "~word words ..."  a derivation group (WORK/WORKER), used only to block related-form steals. Spelling
#                      variants (HONOR/HONOUR, CHIMERA/CHIMAERA) are groups like these too (Vaibhav, 2026-12-02)
#
# scowl-pre.txt format (see the README of https://github.com/en-wl/wordlist), one lemma per line:
#   SIZES: [VARIANT-INFO: ]LEMMA [<POS>] [{defn note}] [(usage note)][: ENTRY, ENTRY...] [# comment]
#   e.g. "35 [12dicts] 40 [3esl] ...: A Cv DV: color <n>: colors, color's"
#        "35 ...: die <v> {expire}"   then   "35 ...: - <v> {expire}: died, dying, dies"
#        "35 ...: pair <n>: (pairs | ~: pair)"
import sys, re, json, glob, yaml

src, wn_dir, out = sys.argv[1], sys.argv[2], sys.argv[3]

FULL_MAX = 70      # SCOWL size: largest size in the full list (plus anything in ENABLE)
EVERYDAY_MAX = 50  # SCOWL size: largest size on the everyday list
# variant levels: preferred spelling 0, then . = ? v ~ V (acceptable) @ (archaic) - (uncommon) x (misspelling)
LEVEL = {'': 0, '.': 1, '=': 2, '?': 3, 'v': 4, '~': 5, 'V': 6, '@': 7, '-': 8, 'x': 9}
ACCEPTABLE = 6     # spellings up to this level are valid words
VARIANT_RE = re.compile(r'^\+?((?:[_ABZCD][.=?v~V@x-]?)(?: [_ABZCD][.=?v~V@x-]?)*): (.*)$')
LEMMA_RE = re.compile(r'^([-@!]?)(\S+?)([*@~!†-]?)(?: <([^>]*)>)?(?: \{[^}]*\})?(?: \(([^)]*)\))?(?:: (.*))?$')

def variant_levels(info):
    """(best level for any spelling, best level for American/neutral spelling)"""
    toks = [(t[0], LEVEL.get(t[1:], 9)) for t in info.split(' ')]
    us = [lv for sp, lv in toks if sp in '_A']
    return min(lv for _, lv in toks), (min(us) if us else 99)

def split_entries(s):
    """'a, (b | ~: c), d' -> ['a', '(b | ~: c)', 'd'] (commas inside brackets don't split)"""
    out, depth, cur = [], 0, ''
    for ch in s:
        if ch == '(': depth += 1
        elif ch == ')': depth -= 1
        if ch == ',' and depth == 0:
            out.append(cur.strip()); cur = ''
        else:
            cur += ch
    if cur.strip(): out.append(cur.strip())
    return out

def derived_words(entry):
    """Words from one inflection entry as (main, extra). Extra forms are valid but rare, so they go in
    the full list only: rarer variants, and forms SCOWL marks uncommon (-), infrequent (!) or
    inapplicable (~, e.g. ABANDONMENTS, IRES). Archaic forms, misspellings and possessives are dropped."""
    alts = entry[1:-1].split('|') if entry.startswith('(') and entry.endswith(')') else [entry]
    main, extra = [], []
    for alt in alts:
        alt, lv = alt.strip(), 0
        m = re.match(r'^([_ABZCD]?[.=?v~V@x-]?): (.*)$', alt)
        if m:
            lv, alt = LEVEL.get(m.group(1).lstrip('_ABZCD'), 9), m.group(2)
            if lv > ACCEPTABLE: continue
        m = re.match(r'^([a-z]+)([*!~-]?)$', alt)
        if not m: continue
        (extra if lv > 4 or m.group(2) in ('!', '~', '-') else main).append(m.group(1))
    return main, extra

fams, famlvl, extras = {}, {}, {}
lemma, by_marker = None, {}
# spelling variants: SCOWL puts a word's spellings in one block, each line marked with its variant info
# (A Cv DV: honor / B C D: honour). Two or more kept lemmas in a block are spellings of one word.
variant_sets, block = [], set()
def end_block():
    global block
    if len(block) > 1: variant_sets.append(block)
    block = set()
for raw in open(src, encoding='utf-8'):
    line = re.sub(r'\s+#.*$', '', raw.rstrip('\n'))
    if not line.strip() or line.startswith('#'):
        lemma, by_marker = None, {}
        end_block()
        continue
    if ': ' not in line: continue
    head, rest = line.split(': ', 1)
    marker, any_lv, us_lv = None, 0, 0
    m = VARIANT_RE.match(rest)
    if m:
        marker, rest = m.group(1), m.group(2)
        any_lv, us_lv = variant_levels(marker)
    m = LEMMA_RE.match(rest)
    if not m: continue
    group_ann, word, ann, pos, usage, infl = m.groups()
    pos, usage = pos or '', usage or ''
    if word == '-' and not group_ann:
        # more forms of the lemma above (of the same spelling, in a variant group)
        if marker is not None: lemma = by_marker.get(marker)
    else:
        ok =(re.fullmatch(r'[a-z]+', word) and 'upper' not in pos and 'abbr' not in pos
              and group_ann not in ('-', '@') and ann not in ('-', '@', '~'))
        lemma = word if ok else None
        if marker is not None: by_marker[marker] = lemma
    nums = [int(x) for x in re.findall(r'(?<!\[)\b(\d+)\b', head)]
    lv = min(nums) if nums else 999
    enable = '[enable]' in head
    if lemma is None or not (lv <= FULL_MAX or enable): continue
    if any_lv > ACCEPTABLE: continue                 # archaic, uncommon or misspelt spelling
    if 'offensive' in usage: continue                # slurs: in neither list
    if us_lv > ACCEPTABLE or 'vulgar' in usage:      # British-only spellings, vulgar words: full list only
        lv = max(lv, EVERYDAY_MAX + 1)
    if marker is not None and word != '-': block.add(lemma)
    f = fams.setdefault(lemma, set())
    x = extras.setdefault(lemma, set())
    famlvl[lemma] = min(famlvl.get(lemma, 999), lv)
    if word != '-': f.add(lemma)
    if infl:
        for e in split_entries(infl):
            main, extra = derived_words(e)
            f.update(main); x.update(extra)

# Roman numerals (XXIII, LXIV, VIII) are in SCOWL as everyday words; they aren't words for this game.
# MIX and MMM look like numerals but are real words.
NUMERAL_RE = re.compile(r'^m{0,4}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$')
NOT_NUMERALS = {'mix', 'mmm'}
# words Vaibhav took out by hand (2026-11-30): not real words for this game
BLOCKED = {'nth', 'psst', 'pwn', 'pwns'}
# families Vaibhav moved to the full list only (2026-11-30): real words, but not everyday ones
NOT_EVERYDAY = {'dado'}
def keep(w): return len(w) >= 3 and w not in BLOCKED and (w in NOT_NUMERALS or not NUMERAL_RE.match(w))

for k in list(fams):
    fams[k] = set(w for w in fams[k] if keep(w))
    extras[k] = set(w for w in extras.get(k, ()) if keep(w)) - fams[k]
    if not fams[k] and not extras[k]: del fams[k]
# word -> lemmas
w2l = {}
for l, ws in fams.items():
    for w in ws: w2l.setdefault(w, set()).add(l)
# WordNet derivations
Loader = getattr(yaml, 'CSafeLoader', yaml.SafeLoader)
deriv = {}
for fn in glob.glob(wn_dir + '/entries-*.yaml'):
    data = yaml.load(open(fn, encoding='utf-8'), Loader=Loader)
    for lem, poses in data.items():
        L = str(lem).lower()
        if not re.fullmatch(r'[a-z]+', L): continue
        for pos, ent in poses.items():
            for s in ent.get('sense', []) or []:
                for key in (s.get('derivation', []) or []) + (s.get('pertainym', []) or []):
                    T = key.split('%')[0].lower()
                    if re.fullmatch(r'[a-z]+', T) and T != L:
                        deriv.setdefault(L, set()).add(T)
end_block()
groups = set()
# spelling variants block each other like related forms: all their forms in one group
for vs in variant_sets:
    ws = set()
    for l in vs:
        if l in fams: ws |= fams[l]
    if len([l for l in vs if l in fams and fams[l]]) > 1: groups.add(tuple(sorted(ws)))
nvariant = len(groups)
for L, Ts in deriv.items():
    if L not in fams: continue
    for T in Ts:
        if T not in fams: continue
        groups.add(tuple(sorted(fams[L] | fams[T])))
lines = []
for l, ws in sorted(fams.items()):
    if ws: lines.append(('*' if famlvl[l] <= EVERYDAY_MAX and l not in NOT_EVERYDAY else '') + ' '.join(sorted(ws)))
    # rare forms: a second, full-list-only family, so they're valid and still count as the same family
    if extras[l]: lines.append(' '.join(sorted(ws | extras[l])))
lines += ['~' + ' '.join(g) for g in sorted(groups)]
json.dump({"source": "ESDB/SCOWL (en-wl/wordlist) + Open English WordNet derivations", "fam": lines}, open(out, 'w'), separators=(',', ':'))
print(len(fams), 'families,', sum(1 for l in fams if famlvl[l] <= EVERYDAY_MAX), 'everyday,', len(groups), 'derivation groups (', nvariant, 'of them spelling variants),', len(w2l), 'words')
