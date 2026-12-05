#!/usr/bin/env python3
"""Clip-level invariants for scrambled sets (default and heavy presets).

  python tests/golden.py --keep /tmp/out      # write outputs first
  python tests/check_clips.py /tmp/out

Each output must be named <fixture stem>__<anything>.als; the original is found by stem
under tests/fixtures. Outputs from the 'features' preset are skipped, because device
copies break the "same devices" rule this script enforces (use check_features.py).

Checks: Time == CurrentStart, positive lengths, no overlaps per track, loop/StartRelative
rules (unlooped clips: StartRelative 0 and loop length == clip length; unwarped audio
never loops), content stays inside the original clip's content range (unwarped audio may
run to the sample's end), clips stay on tracks of the right type, jumped clips carry no
clip envelopes, no exponents in numbers, device chains keep the same devices with MIDI
effects before the instrument, and nothing else in the file changed.
Written during development; terse by design. Requires lxml.
"""
import sys
from pathlib import Path
FIXTURES = Path(__file__).resolve().parent / 'fixtures'
import gzip, glob, os, sys, re
from lxml import etree
from collections import defaultdict, Counter
orig_path={p.stem:str(p) for p in FIXTURES.rglob('*.als')}
def load(fn):
    raw=open(fn,'rb').read()
    if raw[:2]==b'\x1f\x8b': raw=gzip.decompress(raw)
    return etree.fromstring(raw, etree.XMLParser(huge_tree=True, remove_blank_text=True)), raw
def arr_events(root):
    for ev in root.iter('Events'):
        if ev.getparent() is not None and ev.getparent().tag=='ArrangerAutomation':
            anc=[a.tag for a in ev.iterancestors()]
            if 'MainSequencer' in anc and ('Sample' in anc or 'ClipTimeable' in anc):
                yield ev
def V(c,path):
    e=c.find(path); return e.get('Value') if e is not None else None
def F(c,path): return float(V(c,path))
problems=Counter(); details=defaultdict(list)
def bad(kind,msg):
    problems[kind]+=1
    if len(details[kind])<4: details[kind].append(msg)
if len(sys.argv)<2: sys.exit(__doc__)
files=sorted(f for f in glob.glob(sys.argv[1]+'/*.als') if '__features' not in os.path.basename(f))
for fn in files:
    base=os.path.basename(fn); sname=base.split('__')[0]
    try: root,raw=load(fn)
    except Exception as ex: bad('parse',f'{base}: {ex}'); continue
    if not raw.startswith(b'<?xml version="1.0" encoding="UTF-8"?>'): bad('decl',base)
    oroot,_=load(orig_path[sname])
    # gather original clip info per track index
    otr=list(oroot.find('LiveSet/Tracks'))+[x for x in [oroot.find('LiveSet/MainTrack'),oroot.find('LiveSet/MasterTrack')] if x is not None]
    ntr=list(root.find('LiveSet/Tracks'))+[x for x in [root.find('LiveSet/MainTrack'),root.find('LiveSet/MasterTrack')] if x is not None]
    if len(otr)!=len(ntr): bad('trackcount',base)
    import hashlib
    def ckey(c):
        x=c.find('SampleRef/FileRef') if c.tag=='AudioClip' else c.find('Notes')
        return (c.tag,hashlib.sha1(etree.tostring(x) if x is not None else b'').hexdigest(),V(c,'Name'))
    GK={}
    for T0 in otr:
        for c in T0.iter('AudioClip','MidiClip'):
            if not any(a.tag=='ArrangerAutomation' for a in c.iterancestors()): continue
            k=ckey(c); ls,le,sr=F(c,'Loop/LoopStart'),F(c,'Loop/LoopEnd'),F(c,'Loop/StartRelative')
            GK.setdefault(k,[1e18,-1e18,set()]); GK[k][0]=min(GK[k][0],min(ls,ls+sr)); GK[k][1]=max(GK[k][1],le); GK[k][2].add(T0.tag)
    ids=[c.get('Id') for c in root.iter('AudioClip','MidiClip') if c.get('Id') is not None and any(a.tag=='ArrangerAutomation' for a in c.iterancestors())]
    for to,tn in zip(otr,ntr):
        def evs(t):
            ms=t.find('DeviceChain/MainSequencer')
            if ms is None: return None
            h=ms.find('Sample') if ms.find('Sample') is not None else ms.find('ClipTimeable')
            return h.find('ArrangerAutomation/Events') if h is not None else None
        eo,en=evs(to),evs(tn)
        if eo is None: continue
        oc=list(eo); nc=list(en)
        # content ranges per sample/name in original
        okw={}
        for c in oc:
            key=(c.tag,V(c,'Name'))
            ls,le=F(c,'Loop/LoopStart'),F(c,'Loop/LoopEnd'); sr=F(c,'Loop/StartRelative')
            lo=min(ls,ls+sr); okw.setdefault(key,[1e18,-1e18]); okw[key][0]=min(okw[key][0],lo); okw[key][1]=max(okw[key][1],le)
            w=c.find('IsWarped'); 
        okeys={(c.tag,V(c,'Name')) for c in oc}
        lids=[c.get('Id') for c in nc]
        if None not in lids and len(set(lids))!=len(lids): bad('dup-id-list',f'{base} {lids}')
        prev_end=-1e18
        for c in nc:
            s,e=F(c,'CurrentStart'),F(c,'CurrentEnd'); t=float(c.get('Time'))
            if abs(t-s)>1e-9: bad('time!=start',f'{base} {t} {s}')
            if not e>s: bad('len<=0',f'{base} {s} {e}')
            if s<prev_end-1e-6: bad('overlap',f'{base} track {V(tn,"Name/EffectiveName")} {s} < {prev_end}')
            if s<0: bad('negative',base)
            prev_end=e
            on=V(c,'Loop/LoopOn')=='true'
            ls,le,sr=F(c,'Loop/LoopStart'),F(c,'Loop/LoopEnd'),F(c,'Loop/StartRelative')
            warped = c.tag=='MidiClip' or V(c,'IsWarped') in (None,'true')
            if not le>ls: bad('loop<=0',f'{base} {ls} {le}')
            if on and not warped: bad('unwarped-looped',base)
            if not on and abs(sr)>1e-9: bad('unlooped-sr',f'{base} sr={sr}')
            if not on and warped and abs((le-ls)-(e-s))>1e-6: bad('unlooped-len',f'{base} {c.tag} {(le-ls)} vs {(e-s)}')
            if on and not (sr < le-ls+1e-9): bad('sr-range',f'{base} sr={sr} L={le-ls}')
            key=ckey(c)
            if key not in GK: bad('unknown-clip',f'{base} {key}')
            else:
                lo,hi,kinds=GK[key]
                if tn.tag not in kinds: bad('wrong-track-type',f'{base} {c.tag} on {tn.tag}')
                ownkeys={ckey(x) for x in oc}
                if key not in ownkeys:
                    env=c.find('Envelopes/Envelopes')
                    if env is not None and len(env): bad('jumped-with-envelopes',base)
                cs=ls+sr
                # content must stay within the original content range (unwarped may extend to sample end)
                if (min(ls,cs)<lo-1e-6) : bad('content<orig',f'{base} {key} {min(ls,cs)} < {lo}')
                if le>hi+1e-6 and warped: bad('content>orig',f'{base} {key} {le} > {hi}')
                if not warped and le>hi+1e-6:
                    sref=c.find('SampleRef'); du=float(V(sref,'DefaultDuration')); rt=float(V(sref,'DefaultSampleRate'))
                    if le>du/rt+1e-6: bad('unwarped>sample',f'{base} {le} > {du/rt}')
            for x in [V(c,'CurrentStart'),V(c,'CurrentEnd'),V(c,'Loop/LoopStart'),V(c,'Loop/LoopEnd'),V(c,'Loop/StartRelative'),c.get('Time')]:
                if x is not None and re.search(r'[eE]',x): bad('exponent',f'{base} {x}')
    pass
    # device chains: same multiset, MIDI rules
    od=[d for d in oroot.iter('Devices') if d.getparent().tag in ('DeviceChain','MidiToAudioDeviceChain','AudioToAudioDeviceChain','MidiToMidiDeviceChain')]
    nd=[d for d in root.iter('Devices') if d.getparent().tag in ('DeviceChain','MidiToAudioDeviceChain','AudioToAudioDeviceChain','MidiToMidiDeviceChain')]
    if len(od)!=len(nd): bad('chaincount',f'{base} {len(od)} {len(nd)}')
    # chains may be reordered so compare by multiset of (tag,Id) per chain using document order of the *track-level* containers is unstable -> compare global multiset
    oc=Counter((d.tag,d.get('Id')) for ch in od for d in ch); ncn=Counter((d.tag,d.get('Id')) for ch in nd for d in ch)
    if oc!=ncn: bad('device-multiset',base)
    for ch in nd:
        par=ch.getparent().tag
        trk=next(a for a in ch.iterancestors() if a.tag in ('MidiTrack','AudioTrack','GroupTrack','ReturnTrack','MainTrack','MasterTrack','PreHearTrack'))
        midi = par=='MidiToAudioDeviceChain' or (par=='DeviceChain' and trk.tag=='MidiTrack')
        tags=[d.tag for d in ch]
        if midi:
            seen_non=False
            for t in tags:
                isfx=t.startswith('Midi') or t=='MxDeviceMidiEffect'
                if isfx and seen_non: bad('midi-order',f'{base} {tags}')
                if not isfx: seen_non=True
            inst={'OriginalSimpler','MultiSampler','InstrumentVector','UltraAnalog','Operator','Collision','LoungeLizard','StringStudio','InstrumentImpulse','InstrumentGroupDevice','DrumGroupDevice','MxDeviceInstrument','Drift','InstrumentMeld'}
            idx=[i for i,t in enumerate(tags) if t in inst]
            fx=[i for i,t in enumerate(tags) if not(t.startswith('Midi') or t=='MxDeviceMidiEffect')]
            if idx and fx and idx[0]!=fx[0]: bad('instrument-not-first',f'{base} {tags}')
    # everything else unchanged: strip arrangement events + device children, compare canonical
    def canon(r):
        r=etree.fromstring(etree.tostring(r))
        for e in r.iter():
            if e.text is not None and not e.text.strip(): e.text=None
            if e.tail is not None and not e.tail.strip(): e.tail=None
        for ev in list(arr_events(r)):
            for c in list(ev): ev.remove(c)
        for ev in list(r.iter('Events')):
            pa=ev.getparent()
            if (pa.tag=='ArrangerAutomation' or (pa.tag=='Automation' and pa.getparent().tag=='AutomationEnvelope')) and not any(a.tag in('AudioClip','MidiClip') for a in ev.iterancestors()):
                if len(ev) and all(c.tag in('FloatEvent','BoolEvent','EnumEvent') for c in ev):
                    for c in list(ev)[1:]: ev.remove(c)
        for d in r.iter('Devices'):
            ch=sorted(list(d),key=lambda x:(x.tag,x.get('Id') or ''))
            for c in list(d): d.remove(c)
            for c in ch: d.append(c)
        return etree.tostring(r, method='c14n')
    if canon(oroot)!=canon(root): 
        a,b2=canon(oroot),canon(root)
        i=next(i for i in range(min(len(a),len(b2))) if a[i]!=b2[i]) if a!=b2 else 0
        bad('other-changes',f'{base} at {i}: {a[i-80:i+80]!r} || {b2[i-80:i+80]!r}')
print('files checked',len(files))
for k,v in problems.items():
    print(k,v); [print('   ',d) for d in details[k]]
if not problems: print('ALL CHECKS PASSED')
sys.exit(1 if problems else 0)
