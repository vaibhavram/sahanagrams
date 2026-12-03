# Builds data/defs.db: a short definition for every word in data/words.json, from Open English WordNet.
# Usage: python3 scripts/build_defs.py <english-wordnet/src/yaml> [data/words.json] [data/defs.db]
# (english-wordnet: https://github.com/globalwordnet/english-wordnet, the same source build_words.py uses)
#
# Table defs(word, base, senses):
#   word   - uppercase, as played (RAINS)
#   base   - the word the definitions are for: itself, or the base form when WordNet only has that
#            (RAINS -> RAIN), found through the word's inflection family in words.json
#   senses - JSON [[part of speech, definition], ...]: up to 2 per part of speech, 3 in all,
#            the most-used part of speech first, each in WordNet's order (most common first)
import sys, os, re, json, glob, sqlite3, io, yaml

wn_dir = sys.argv[1]
words_path = sys.argv[2] if len(sys.argv) > 2 else 'data/words.json'
out = sys.argv[3] if len(sys.argv) > 3 else 'data/defs.db'
Loader = getattr(yaml, 'CSafeLoader', yaml.SafeLoader)
load = lambda fn: yaml.load(io.open(fn, encoding='utf-8'), Loader=Loader)

# synset id -> first definition
synset_def = {}
for fn in glob.glob(wn_dir + '/*.yaml'):
    base = os.path.basename(fn)
    if base.startswith('entries-') or base == 'frames.yaml': continue
    for sid, syn in load(fn).items():
        d = (syn.get('definition') or [None])[0]
        if d: synset_def[sid] = re.sub(r'\s+', ' ', str(d)).strip()

POS = {'n': 'noun', 'v': 'verb', 'a': 'adjective', 's': 'adjective', 'r': 'adverb'}
PER_POS, MAX = 2, 3
# lowercase lemma -> senses
lemma_senses = {}
for fn in sorted(glob.glob(wn_dir + '/entries-*.yaml')):
    for lem, poses in load(fn).items():
        L = str(lem)
        if not re.fullmatch(r'[a-z]+', L): continue  # skip names (Rain), phrases and hyphenated words
        # each part of speech's senses; the one with the most senses (a rough sign of how the word is
        # mostly used: RUN's verbs before its nouns) goes first, ties: adjective, verb, noun, adverb
        groups, seen = {}, set()
        for pos, ent in poses.items():
            p = POS.get(pos, pos)
            g = groups.setdefault(p, [0, []])
            for s in ent.get('sense', []) or []:
                d = synset_def.get(s.get('synset'))
                if not d or d in seen: continue
                seen.add(d); g[0] += 1
                if len(g[1]) < PER_POS: g[1].append(d)
        tie = ['adjective', 'verb', 'noun', 'adverb']
        senses = [[p, d] for p, (n, ds) in sorted(groups.items(), key=lambda kv: (-kv[1][0], tie.index(kv[0]) if kv[0] in tie else 9)) for d in ds]
        if senses: lemma_senses[L] = senses[:MAX]

# the word list, and each word's inflection families
fams = [e.lstrip('*').split() for e in json.load(io.open(words_path, encoding='utf-8'))['fam'] if not e.startswith('~')]
fam_of = {}
for f in fams:
    for w in f: fam_of.setdefault(w, []).append(f)

rows = []
for w in sorted(fam_of):
    if w in lemma_senses: base = w
    else:
        # the shortest family member WordNet has (RAINS -> RAIN, GEESE -> GOOSE)
        cands = sorted(set(m for f in fam_of[w] for m in f if m in lemma_senses), key=lambda m: (len(m), m))
        if not cands: continue
        base = cands[0]
    rows.append((w.upper(), base.upper(), json.dumps(lemma_senses[base], separators=(',', ':'), ensure_ascii=False) if base == w else None))

if os.path.exists(out): os.remove(out)
db = sqlite3.connect(out)
# senses are stored once, on the base word's row; other forms point at it
db.execute('CREATE TABLE defs (word TEXT PRIMARY KEY, base TEXT NOT NULL, senses TEXT) WITHOUT ROWID')
db.executemany('INSERT INTO defs VALUES (?,?,?)', rows)
# a base form that isn't itself in the word list still needs its senses
have = set(r[0] for r in rows)
extra = sorted(set(r[1] for r in rows if r[1] not in have))
db.executemany('INSERT INTO defs VALUES (?,?,?)', [(b, b, json.dumps(lemma_senses[b.lower()], separators=(',', ':'), ensure_ascii=False)) for b in extra])
db.commit()
db.execute('VACUUM')
db.close()
print(len(fam_of), 'words,', len(rows), 'with a definition,', sum(1 for r in rows if r[0] == r[1]), 'of their own,', len(extra), 'extra base forms')
