#!/usr/bin/env python3
"""Invariants for the automation, note and device-copy features. Works on any preset.

  python tests/golden.py --keep /tmp/out -k ... # write outputs first
  python tests/check_features.py /tmp/out

Each output must be named <fixture stem>__<anything>.als; the original is found by stem
under tests/fixtures. Live 8 outputs are skipped: Live 8 sets have no AutomationTarget
Ids, which this script uses to tell device copies from originals.

Checks: global pointee Ids unique and below NextPointeeId, envelope event types and values
valid for each parameter, note data valid (no same-key overlaps, NoteIds below the
generator), device Ids unique per chain, MIDI effects before the instrument, device copies
identical to an original apart from Ids and minus user MIDI mappings, and nothing outside
the intended changes altered. Written during development; terse by design. Requires lxml.
"""
from pathlib import Path
FIXTURES = Path(__file__).resolve().parent / 'fixtures'
import gzip, glob, json, os, re, sys
from lxml import etree
from collections import Counter
PT=re.compile(r'(AutomationTarget|ModulationTarget|^ControllerTargets\.\d+|^Pointee)$')
CHAIN=('DeviceChain','MidiToAudioDeviceChain','AudioToAudioDeviceChain','MidiToMidiDeviceChain')
bad=Counter(); ex={}; st=Counter()
def flag(k,m): bad[k]+=1; ex.setdefault(k,m)
def load(p):
    raw=open(p,'rb').read(); return etree.fromstring(gzip.decompress(raw) if raw[:2]==b'\x1f\x8b' else raw, etree.XMLParser(huge_tree=True))
def V(e,p):
    x=e.find(p) if e is not None else None; return None if x is None else x.get('Value')
def tracks(r): return list(r.find('LiveSet/Tracks'))+[x for x in (r.find('LiveSet/MainTrack'),r.find('LiveSet/MasterTrack')) if x is not None]
def kind(p):
    mv=V(p,'Manual'); rng=p.find('MidiControllerRange') is not None; it=mv is not None and re.fullmatch(r'-?\d+',mv) is not None
    if mv in('true','false'): return 'bool'
    if p.find('ModulationTarget') is not None or (rng and mv is not None and not it): return 'float' if rng else 'other'
    return 'enum' if it else 'other'
TAG={'float':'FloatEvent','bool':'BoolEvent','enum':'EnumEvent'}
def rng(p):
    """stored range, low end first (some are stored max-first); None when absent or Min equals Max"""
    r=p.find('MidiControllerRange')
    if r is None: return None
    a,b=float(r.find('Min').get('Value')),float(r.find('Max').get('Value'))
    return (min(a,b),max(a,b)) if a!=b else None
def isdev(e): return e.getparent() is not None and e.getparent().tag=='Devices' and e.getparent().getparent() is not None and e.getparent().getparent().tag in CHAIN
def badvals(T,major):
    """automation value/type problems on one track, as a set of strings"""
    out=set(); tg={at.get('Id'):at.getparent() for at in T.iter('AutomationTarget')}
    lists=[]
    if major>=10:
        w=T.find('AutomationEnvelopes/Envelopes')
        for e in (w if w is not None else []):
            pid=V(e,'EnvelopeTarget/PointeeId'); p=tg.get(pid)
            if p is None: out.add(f'env target {pid} not on track'); continue
            lists.append((p,e.find('Automation/Events')))
    else:
        for p in tg.values():
            ev=p.find('ArrangerAutomation/Events')
            if ev is not None and len(ev)>1: lists.append((p,ev))
    for p,ev in lists:
        evs=list(ev); k=kind(p)
        if not evs: continue
        if float(evs[0].get('Time'))>-1e6: out.add(f'{p.tag}: no sentinel')
        ts=[float(x.get('Time')) for x in evs]
        if any(ts[i]<ts[i-1] for i in range(1,len(ts))): out.add(f'{p.tag}: unsorted')
        ids=[x.get('Id') for x in evs]
        if ids[0] is not None and len(set(ids))!=len(ids): out.add(f'{p.tag}: dup event ids')
        if k in TAG and any(x.tag!=TAG[k] for x in evs): out.add(f'{p.tag}: tag {evs[0].tag} for {k}')
        r=rng(p)
        for x in evs:
            v=x.get('Value')
            if x.tag=='BoolEvent' and v not in('true','false'): out.add(f'{p.tag}: bool value {v}')
            elif x.tag=='EnumEvent' and not re.fullmatch(r'-?\d+',v): out.add(f'{p.tag}: enum value {v}')
            elif x.tag=='FloatEvent':
                fv=float(v)
                if r and not (r[0]-1e-6<=fv<=r[1]+1e-6): out.add(f'{p.tag}: value {v} outside {r}')
            if x.tag=='EnumEvent' and r and not (r[0]-1e-6<=float(v)<=r[1]+1e-6): out.add(f'{p.tag}: enum {v} outside {r}')
    return out
def noteprobs(T):
    out=set()
    for c in T.iter('MidiClip'):
        keys=[V(kt,'MidiKey') for kt in c.iter('KeyTrack')]
        if len(keys)!=len(set(keys)): out.add('dup key')
        ids=[]
        for kt in c.iter('KeyTrack'):
            pe=-1e18
            for n in kt.iter('MidiNoteEvent'):
                t=float(n.get('Time')); d=float(n.get('Duration')); v=float(n.get('Velocity'))
                if t<pe-1e-6: out.add('overlap')
                pe=t+d
                if not d>0: out.add('dur')
                if not 0<=v<=127: out.add('vel')
                if n.get('NoteId') is not None: ids.append(int(n.get('NoteId')))
        if len(ids)!=len(set(ids)): out.add('noteid dup')
        nx=V(c,'Notes/NoteIdGenerator/NextId')
        if ids and nx is not None and int(nx)<=max(ids): out.add('nextid')
        for l in c.iter('PerNoteEventList'):
            if l.get('NoteId') is not None and int(l.get('NoteId')) not in ids: out.add('mpe orphan')
    return out
def strip_copy(d):
    d=etree.fromstring(etree.tostring(d))
    for e in d.iter():
        if PT.search(e.tag) and e.get('Id') is not None: e.set('Id','X')
        if e.tag=='PointeeId': e.set('Value','X')
    for k in list(d.iter('KeyMidi')):
        if int(V(k,'Channel') or 16)<16: k.getparent().remove(k)
    for ev in d.iter('Events'):
        if ev.getparent().tag=='ArrangerAutomation':
            for c in list(ev)[1:]: ev.remove(c)
            for c in list(ev)[:1]: c.set('Value','X')
    d.set('Id','X')
    for x in d.iter():
        if x.text is not None and not x.text.strip(): x.text=None
        if x.tail is not None and not x.tail.strip(): x.tail=None
    return etree.tostring(d,method='c14n')
def canon_rest(r,orig_ids):
    r=etree.fromstring(etree.tostring(r))
    ls=r.find('LiveSet')
    npi=ls.find('NextPointeeId')
    if npi is not None: npi.set('Value','X')
    for ev in list(r.iter('Events')):
        pa=ev.getparent()
        if pa.tag=='ArrangerAutomation':
            if any(a.tag=='MainSequencer' for a in pa.iterancestors()):
                for c in list(ev): ev.remove(c)
            else:
                for c in list(ev)[1:]: ev.remove(c)
                for c in list(ev)[:1]: c.set('Value','X')
    for w in r.iter('AutomationEnvelopes'):
        e=w.find('Envelopes')
        if e is not None:
            for c in list(e): e.remove(c)
    for D in list(r.iter('Devices')):
        if D.getparent().tag not in CHAIN: continue
        kids=list(D)
        for c in kids: D.remove(c)
        if orig_ids: keep=[c for c in kids if not (c.find('On/AutomationTarget') is not None and c.find('On/AutomationTarget').get('Id') not in orig_ids)]
        else:
            def k8(c):
                c2=etree.fromstring(etree.tostring(c));c2.set('Id','X')
                for e in c2.iter():
                    if PT.search(e.tag) and e.get('Id') is not None: e.set('Id','X')
                return etree.tostring(c2,method='c14n')
            seen={}
            for c in kids:
                seen.setdefault(k8(c),c)
            keep=list(seen.values())
            for c in keep:
                c.set('Id','X')
                for e in c.iter():
                    if PT.search(e.tag) and e.get('Id') is not None: e.set('Id','X')
        for c in sorted(keep,key=lambda x:(x.tag,x.get('Id') or '')): D.append(c)
    for x in r.iter():
        if x.text is not None and not x.text.strip(): x.text=None
        if x.tail is not None and not x.tail.strip(): x.tail=None
    return etree.tostring(r,method='c14n')
if len(sys.argv)<2: sys.exit(__doc__)
ORIG={p.stem:str(p) for p in FIXTURES.rglob('*.als')}
OUTS=sorted(glob.glob(sys.argv[1]+'/*.als'))
for out in OUTS:
    tag=os.path.basename(out)
    o=load(ORIG[tag.split('__')[0]]); n=load(out)
    if (n.get('MinorVersion') or '').startswith('8.'): st['skipped-live8']+=1; continue
    m=re.match(r'(\d+)',n.get('MinorVersion')); major=int(m.group(1)) if m else 0
    oids={at.get('Id') for at in o.iter('AutomationTarget')}
    # global ids
    ids=[e.get('Id') for e in n.iter() if PT.search(e.tag) and e.get('Id') is not None]
    oall=[e.get('Id') for e in o.iter() if PT.search(e.tag) and e.get('Id') is not None]
    if len(ids)-len(set(ids))>len(oall)-len(set(oall)): flag('pointee-dup',tag)
    npi=V(n,'LiveSet/NextPointeeId')
    if npi and max(int(i) for i in ids)>=int(npi): flag('nextpointee',tag)
    ot,nt=tracks(o),tracks(n)
    if len(ot)!=len(nt): flag('trackcount',tag); continue
    for To,Tn in zip(ot,nt):
        nm=V(Tn,'Name/EffectiveName')
        new=badvals(Tn,major)-badvals(To,major)
        for x in new: flag('automation',f'{tag} {nm}: {x}')
        newn=noteprobs(Tn)-noteprobs(To)
        for x in newn: flag('notes',f'{tag} {nm}: {x}')
        # chains: ids, order, copies
        for D in Tn.iter('Devices'):
            if D.getparent().tag not in CHAIN: continue
            devs=list(D); di=[d.get('Id') for d in devs if d.get('Id') is not None]
            if len(di)!=len(set(di)): flag('device-id-dup',f'{tag} {nm}')
            par=D.getparent().tag
            midi=par=='MidiToAudioDeviceChain' or (par=='DeviceChain' and Tn.tag=='MidiTrack')
            if midi:
                seen=False
                for d in devs:
                    fx=d.tag.startswith('Midi') or d.tag=='MxDeviceMidiEffect'
                    if fx and seen: flag('midi-order',f'{tag} {[x.tag for x in devs]}')
                    if not fx: seen=True
            originals={}
            for d in devs:
                on=d.find('On/AutomationTarget')
                if on is not None and on.get('Id') not in oids:
                    st['copies']+=1
                    if any(int(V(k,'Channel') or 16)<16 for k in d.iter('KeyMidi')): flag('copy-keeps-midi-map',tag)
                    sc=strip_copy(d)
                    if not any(strip_copy(x)==sc for x in To.iter(d.tag) if isdev(x)): flag('copy-differs',f'{tag} {d.tag}')
        st['tracks']+=1
    # envelopes / tempo stats
    for e in n.iter('AutomationEnvelope'): st['envelopes']+=1
    if canon_rest(o,oids)!=canon_rest(n,oids):
        a,b=canon_rest(o,oids),canon_rest(n,oids); i=next(i for i in range(min(len(a),len(b))) if a[i]!=b[i])
        flag('other-changes',f'{tag} at {i}: {a[i-100:i+80]!r} || {b[i-100:i+80]!r}')
print('files',len(OUTS),dict(st))
for k,v in bad.items(): print(k,v,ex[k])
if not bad: print('FEATURE CHECKS PASSED')
sys.exit(1 if bad else 0)
