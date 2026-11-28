import sys, re, json, glob, yaml
src, wn_dir, out = sys.argv[1], sys.argv[2], sys.argv[3]
def levels(head):
    nums = [int(x) for x in re.findall(r'(?<!\[)\b(\d+)\b', head)]
    return (min(nums) if nums else 999), ('[enable]' in head)
fams, famlvl = {}, {}
lemma = None
for line in open(src, encoding='utf-8'):
    line = line.rstrip('\n')
    if not line.strip(): lemma = None; continue
    if ': ' not in line: continue
    head, rest = line.split(': ', 1)
    m = re.match(r'(.+?) <([^>]*)>(?:: (.*))?$', rest)
    if not m: continue
    word, pos, infl = m.groups()
    if word != '-':
        lemma = word if ('upper' not in pos and 'abbr' not in pos) else None
        if lemma and not re.fullmatch(r'[a-z]+', lemma): lemma = None
    lv, en = levels(head)
    if lemma is None or not (lv <= 70 or en): continue
    f = fams.setdefault(lemma, set())
    famlvl[lemma] = min(famlvl.get(lemma, 999), lv)
    if word != '-': f.add(lemma)
    if infl:
        for w in infl.split(','):
            w = re.sub(r'[^a-z]', '', w.strip())
            if w: f.add(w)
for k in list(fams):
    fams[k] = set(w for w in fams[k] if len(w) >= 3)
    if not fams[k]: del fams[k]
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
groups = set()
for L, Ts in deriv.items():
    if L not in fams: continue
    for T in Ts:
        if T not in fams: continue
        groups.add(tuple(sorted(fams[L] | fams[T])))
lines = []
for l, ws in fams.items():
    lines.append(('*' if famlvl[l] <= 50 else '') + ' '.join(sorted(ws)))
lines += ['~' + ' '.join(g) for g in sorted(groups)]
json.dump({"source": "ESDB/SCOWL (en-wl/wordlist) + Open English WordNet derivations", "fam": lines}, open(out, 'w'), separators=(',', ':'))
print(len(fams), 'families', len(groups), 'derivation pairs', len(w2l), 'words')
def rel(a, b):
    A = [set(fams[l]) for l in w2l.get(a, [])] + [set(g) for g in groups if a in g]
    return any(b in s for s in A)
for a, b in [('work','worker'),('kind','kindly'),('cove','cover'),('shirk','shirking'),('cover','covered'),('happy','happiest'),('teach','teacher'),('heat','heater'),('care','racer'),('shirk','whisker'),('bake','baker'),('ear','earn')]:
    print(a, b, rel(a, b))
