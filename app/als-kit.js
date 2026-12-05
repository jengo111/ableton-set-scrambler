/* als-kit.js · v2.0 · the shared library behind the Ableton Set Scrambler.
   One file, no dependencies. <script src="als-kit.js"></script> puts everything on window.ALS:

     ALS.open, parse, serialize, encode, zip, deliver   read a set, write it back, hand files to the user
     ALS.rand, ALS.algos, ALS.algo                      seeded randomness and the eight decision algorithms
     ALS.scan, model, version                           read a set into plain objects
     ALS.clips                                          arrangement clip maths: slice, loop, move, resolve overlaps, write back
     ALS.auto                                           track automation: find it and move it with clips
     ALS.params                                         every automatable parameter: catalog, kinds, read and write automation
     ALS.notes                                          MIDI notes inside clips: read and rewrite safely
     ALS.devices                                        device chains: names, safe reordering, duplicating
     ALS.ids                                            renumber set-wide automation-target Ids in copied XML
     ALS.check                                          lint a set for things Live is likely to refuse
     ALS.ui                                             the shared page: stage, timeline, controls, downloads (ALS.ui.mount)

   docs/als-kit-api.md is the API reference.
   v2.0 removed the generator half of the kit (ALS.build, ALS.music, ALS.auto.write and the page's
   "generate" mode), which the scrambler never used. */
(function () {
  'use strict';
  const ALS = { kit: '2.0.0' };

  /* ============================ rand: seeded randomness ============================ */
  const PHI_I = 2 / (1 + Math.sqrt(5));
  const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  const fnv = (s) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  };
  const mulberry = (a) => () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const hash2 = (a, b) => {
    let h =
      Math.imul((a ^ 0x9e3779b9) | 0, 0x85ebca6b) ^ Math.imul((b + 0x632be5ab) | 0, 0xc2b2ae35);
    h ^= h >>> 16;
    h = Math.imul(h, 0x7feb352d);
    h ^= h >>> 15;
    h = Math.imul(h, 0x846ca68b);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
  const perlin = (seed) => {
    const gr = (i) => hash2(seed, i) * 2 - 1;
    return (x) => {
      const i = Math.floor(x),
        f = x - i,
        u = f * f * f * (f * (f * 6 - 15) + 10),
        a = gr(i) * f,
        b = gr(i + 1) * (f - 1);
      return a + (b - a) * u;
    };
  };
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const U1 = (x) => Math.min(Math.max(x, 0), 0.999999);

  /* grid lines strictly inside a span, keeping half a grid step from each edge */
  function candidates(s, e, g) {
    const out = [],
      m = g * 0.5;
    for (let j = Math.ceil((s + m) / g - 1e-9); j * g <= e - m + 1e-9; j++)
      out.push({ t: j * g, j });
    return out;
  }
  /* the most cuts an algorithm makes in one clip, so extreme settings can't exhaust memory */
  const MAXC = 256;
  ALS.rand = {
    MAXC,
    clamp01,
    fnv,
    mulberry,
    hash2,
    perlin,
    candidates,
    seed: (...parts) => fnv(parts.join('|')),
  };
  ALS.esc = esc;

  /* ============================ algorithms ============================
   Every instance gives: u() a stream of values in [0,1), gate(p,t) a yes/no at chance p (t = beat),
   fire(p,t,j) the same for grid line j, and cuts(s,e,g,p) the cut points inside [s,e] on grid g.
   Drunk, chaos and golden keep u, gate and fire on separate internal walks (a, b, c), so how many
   values one of them draws doesn't shift the others. An algorithm without its own cuts() gets one
   from ALS.algo that asks fire() about every grid line. Each make() call draws its starting state
   from mulberry(seed) in a fixed order: reordering those draws changes every output. */
  const ALGOS = [
    {
      id: 'white',
      name: 'White noise',
      blurb: 'Independent coin tosses. Even, unbiased damage.',
      make(seed) {
        const r = mulberry(seed);
        return { u: r, gate: (p) => r() < p, fire: (p) => r() < p };
      },
    },
    {
      id: 'drunk',
      name: 'Drunk walk',
      blurb: 'Brownian drift. Damage comes in streaks that build, then wander off.',
      param: { label: 'Step size', min: 2, max: 50, def: 12, div: 100, fmt: (v) => v.toFixed(2) },
      make(seed, step) {
        const r = mulberry(seed);
        const walk = (w) => {
          w += (r() - 0.5) * 2 * step;
          while (w < 0 || w > 1) w = w < 0 ? -w : 2 - w;
          return w;
        };
        let a = r(),
          b = r(),
          c = r();
        return {
          u: () => U1((a = walk(a))),
          gate: (p) => (b = walk(b)) < p,
          fire: (p) => (c = walk(c)) < p,
        };
      },
    },
    {
      id: 'chaos',
      name: 'Logistic chaos',
      blurb: 'x → r·x(1−x). Low r locks into repeating patterns. Near 4 it tips into chaos.',
      param: { label: 'r', min: 350, max: 400, def: 390, div: 100, fmt: (v) => v.toFixed(2) },
      make(seed, rr) {
        const r = mulberry(seed);
        const orbit = () => {
          let x = 0.1 + 0.8 * r();
          for (let i = 0; i < 50; i++) x = rr * x * (1 - x);
          return () => {
            x = rr * x * (1 - x);
            if (!(x > 1e-9 && x < 1 - 1e-9)) x = 0.1 + 0.8 * r();
            return x;
          };
        };
        const a = orbit(),
          b = orbit(),
          c = orbit();
        return { u: () => U1(a()), gate: (p) => b() < p, fire: (p) => c() < p };
      },
    },
    {
      id: 'weather',
      name: 'Perlin weather',
      blurb:
        'Smooth noise across the timeline. Some sections get wrecked and others barely touched.',
      param: {
        label: 'Front size',
        min: 1,
        max: 64,
        def: 8,
        div: 1,
        fmt: (v) => v + (v === 1 ? ' bar' : ' bars'),
      },
      make(seed, bars) {
        const r = mulberry(seed),
          n = perlin(seed ^ 0x5bd1e995),
          L = bars * 4;
        const f = (t) => clamp01(0.5 + 1.5 * (n(t / L) + 0.5 * n((2 * t) / L + 17.3)));
        let pos = r() * 100;
        return {
          u: () => {
            pos += 0.23;
            return U1(0.5 + 1.6 * n(pos));
          },
          gate: (p, t) => r() < p * 2 * f(t),
          fire: (p, t) => r() < p * 2 * f(t),
        };
      },
    },
    {
      id: 'euclid',
      name: 'Euclidean',
      blurb:
        'Bjorklund rhythms. Cuts and hits land on evenly spaced pulses, so the damage grooves.',
      param: { label: 'Steps per cycle', min: 3, max: 32, def: 16, div: 1, fmt: (v) => String(v) },
      make(seed, steps) {
        const r = mulberry(seed),
          rot = Math.floor(r() * steps);
        const hit = (p, i) => {
          const k = Math.round(clamp01(p) * steps),
            x = (((i + rot) % steps) + steps) % steps;
          return Math.floor(((x + 1) * k) / steps) - Math.floor((x * k) / steps) === 1;
        };
        let ev = 0;
        return { u: r, gate: (p) => hit(p, ev++), fire: (p, t, j) => hit(p, j) };
      },
    },
    {
      id: 'golden',
      name: 'Golden ratio',
      blurb:
        'Cuts at golden sections and choices from a φ sequence. It never clumps and never repeats.',
      make(seed) {
        const r = mulberry(seed);
        const st = (x) => {
          x += PHI_I;
          return x - Math.floor(x);
        };
        let a = r(),
          b = r(),
          c = r(),
          side = r();
        return {
          u: () => U1((a = st(a))),
          gate: (p) => (b = st(b)) < p,
          fire: (p) => (c = st(c)) < p,
          cuts(s, e, g, p) {
            const want = Math.min(MAXC, Math.round(p * candidates(s, e, g).length)),
              cuts = [];
            let segs = [[s, e]];
            for (let k = 0; k < want && segs.length; k++) {
              segs.sort((A, B) => B[1] - B[0] - (A[1] - A[0]));
              const [a0, b0] = segs[0];
              side = st(side);
              const x = a0 + (b0 - a0) * (side < 0.5 ? PHI_I : 1 - PHI_I);
              let c0 = null;
              for (const d of [0, 1, -1, 2, -2]) {
                const t = (Math.round(x / g) + d) * g;
                if (
                  t - a0 >= g * 0.5 - 1e-9 &&
                  b0 - t >= g * 0.5 - 1e-9 &&
                  t - s >= g * 0.5 &&
                  e - t >= g * 0.5
                ) {
                  c0 = t;
                  break;
                }
              }
              if (c0 === null) {
                segs.shift();
                k--;
                continue;
              }
              segs.splice(0, 1, [a0, c0], [c0, b0]);
              cuts.push(c0);
            }
            return cuts.sort((x, y) => x - y);
          },
        };
      },
    },
    {
      id: 'automaton',
      name: 'Cellular automaton',
      blurb: 'A one-dimensional automaton evolves every few bars. Live cells mark the damage.',
      param: { label: 'Rule', options: [30, 45, 54, 90, 110, 150], def: 30 },
      make(seed, rule) {
        const r = mulberry(seed),
          W = 64,
          rows = [];
        const fresh = () => {
          const a = new Uint8Array(W);
          for (let i = 0; i < W; i++) a[i] = r() < 0.5 ? 1 : 0;
          return a;
        };
        rows.push(fresh());
        const row = (gn) => {
          while (rows.length <= gn) {
            const p = rows[rows.length - 1],
              n = new Uint8Array(W);
            let live = 0;
            for (let i = 0; i < W; i++) {
              n[i] = (rule >> ((p[(i + W - 1) % W] << 2) | (p[i] << 1) | p[(i + 1) % W])) & 1;
              live += n[i];
            }
            rows.push(live ? n : fresh());
          }
          return rows[gn];
        };
        const cell = (j) => {
          j = Math.max(0, j);
          return row(Math.floor(j / W))[j % W];
        };
        let ev = 0,
          uc = 0;
        return {
          u: () => {
            let v = 0;
            for (let b = 0; b < 16; b++)
              v = (v << 1) | cell(W * 9 + ((uc++ * 7) % W) + W * Math.floor(uc / W));
            return U1((v + r()) / 65536);
          },
          gate: (p) => {
            const j = ev++;
            return cell(j) === 1 && hash2(seed, j) < p * 2;
          },
          fire: (p, t, j) => cell(j) === 1 && hash2(seed ^ 0x2545f491, j) < p * 2,
        };
      },
    },
    {
      id: 'breakcore',
      name: 'Recursive split',
      blurb: 'Halve, then halve again. Drill-and-bass subdivisions that get finer at random.',
      param: { label: 'Max depth', min: 1, max: 6, def: 4, div: 1, fmt: (v) => String(v) },
      make(seed, depth) {
        const r = mulberry(seed);
        return {
          u: r,
          gate: (p) => r() < p,
          fire: (p) => r() < p,
          cuts(s, e, g, p) {
            const cuts = [],
              ok = (t) => t - s >= g * 0.5 && e - t >= g * 0.5;
            const pts = [s];
            for (let b = Math.ceil((s + g * 0.5) / 4) * 4; b <= e - g * 0.5; b += 4) {
              if (r() < p * 1.4) {
                pts.push(b);
                cuts.push(b);
              }
            }
            pts.push(e);
            const split = (a, b, d) => {
              if (d >= depth || b - a < 2 * g - 1e-9 || r() >= clamp01(p * 1.5 * (1 - d * 0.08)))
                return;
              const m = Math.round((a + (b - a) / 2) / g) * g;
              if (m - a < g * 0.5 || b - m < g * 0.5 || !ok(m)) return;
              cuts.push(m);
              split(a, m, d + 1);
              split(m, b, d + 1);
            };
            for (let i = 0; i < pts.length - 1; i++) split(pts[i], pts[i + 1], 0);
            return [...new Set(cuts)].sort((x, y) => x - y);
          },
        };
      },
    },
  ];
  const AL = Object.fromEntries(ALGOS.map((a) => [a.id, a]));
  ALS.algos = ALGOS;
  ALS.algo = function (id, seed, raw) {
    const A = AL[id] || AL.white,
      pr = A.param;
    let v = pr ? (raw ?? pr.def) : 0;
    if (pr && !pr.options) v = v / pr.div;
    const inst = A.make(seed >>> 0, v);
    if (!inst.cuts)
      inst.cuts = (s, e, g, p) =>
        candidates(s, e, g)
          .filter((c) => inst.fire(p, c.t, c.j))
          .map((c) => c.t);
    return inst;
  };

  /* ============================ io: open, save, zip, deliver ============================ */
  async function gunzip(buf) {
    const s = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  async function gzip(bytes) {
    const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (b) => {
    let c = ~0;
    for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
    return ~c >>> 0;
  };
  function zip(files) {
    const enc = new TextEncoder(),
      parts = [],
      cen = [],
      d = new Date();
    let off = 0;
    const tm = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
      dt = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    for (const f of files) {
      const nm = enc.encode(f.name),
        crc = crc32(f.data),
        n = f.data.length,
        h = new DataView(new ArrayBuffer(30)),
        c = new DataView(new ArrayBuffer(46));
      [
        [0, 0x04034b50, 4],
        [4, 20],
        [6, 0x0800],
        [8, 0],
        [10, tm],
        [12, dt],
        [14, crc, 4],
        [18, n, 4],
        [22, n, 4],
        [26, nm.length],
        [28, 0],
      ].forEach(([o, v, s]) => (s === 4 ? h.setUint32(o, v, true) : h.setUint16(o, v, true)));
      [
        [0, 0x02014b50, 4],
        [4, 20],
        [6, 20],
        [8, 0x0800],
        [10, 0],
        [12, tm],
        [14, dt],
        [16, crc, 4],
        [20, n, 4],
        [24, n, 4],
        [28, nm.length],
        [30, 0],
        [32, 0],
        [34, 0],
        [36, 0],
        [38, 0, 4],
        [42, off, 4],
      ].forEach(([o, v, s]) => (s === 4 ? c.setUint32(o, v, true) : c.setUint16(o, v, true)));
      parts.push(new Uint8Array(h.buffer), nm, f.data);
      cen.push(new Uint8Array(c.buffer), nm);
      off += 30 + nm.length + n;
    }
    const size = cen.reduce((s, p) => s + p.length, 0),
      e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true);
    e.setUint16(8, files.length, true);
    e.setUint16(10, files.length, true);
    e.setUint32(12, size, true);
    e.setUint32(16, off, true);
    return new Blob([...parts, ...cen, new Uint8Array(e.buffer)]);
  }
  function parse(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length)
      throw new Error('The set could not be read: its XML is damaged.');
    return doc;
  }
  async function open(src, name) {
    const u8 =
      src instanceof Uint8Array
        ? src
        : new Uint8Array(src instanceof ArrayBuffer ? src : await src.arrayBuffer());
    name = name || src.name || 'set.als';
    let bytes = u8;
    if (u8[0] === 0x1f && u8[1] === 0x8b) bytes = await gunzip(u8);
    const xml = new TextDecoder('utf-8').decode(bytes);
    if (!/^\s*(<\?xml[^>]*>\s*)?<Ableton[\s>]/.test(xml.slice(0, 600)))
      throw new Error("That file isn't an Ableton Live set (.als).");
    const doc = parse(xml);
    scan(doc);
    return { xml, doc, name, base: name.replace(/\.(als|xml)$/i, '') };
  }
  function serialize(doc) {
    const xml = new XMLSerializer().serializeToString(doc).replace(/^\s*<\?xml[^>]*\?>\s*/, '');
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + xml;
  }
  const encode = (doc) => gzip(new TextEncoder().encode(serialize(doc)));
  const safeName = (s) =>
    s
      .replace(/[^\p{L}\p{N} ._-]+/gu, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'set';
  let dlApi = null;
  try {
    if (window.claude && window.claude.use)
      window.claude
        .use('downloads')
        .then((d) => {
          dlApi = d;
        })
        .catch(() => {});
  } catch (e) {}
  function anchorSave(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 4000);
  }
  /* Inside a Claude artifact only common file types can be saved, so sets travel in a .zip. Opened as a plain file, the page saves the .als directly. */
  async function deliver(files, zipName) {
    if (!dlApi && window.claude && window.claude.use) {
      try {
        dlApi = await window.claude.use('downloads');
      } catch (e) {}
    }
    if (dlApi) {
      try {
        await dlApi.save({ filename: zipName, data: zip(files) });
        return { ok: true, via: 'claude', zipped: true };
      } catch (err) {
        return { ok: false, via: 'claude', code: err && err.code };
      }
    }
    if (files.length === 1) anchorSave(new Blob([files[0].data]), files[0].name);
    else anchorSave(zip(files), zipName);
    return { ok: true, via: 'browser', zipped: files.length > 1 };
  }
  Object.assign(ALS, {
    open,
    parse,
    serialize,
    encode,
    zip,
    gzip,
    gunzip,
    safeName,
    deliver,
    inClaude: () => !!dlApi,
  });

  /* ============================ model: read a set into plain objects ============================ */
  const kids = (el) => (el ? [...el.children] : []);
  const kid = (el, t) => {
    if (!el) return null;
    for (const c of el.children) if (c.tagName === t) return c;
    return null;
  };
  const val = (el) => (el ? el.getAttribute('Value') : null);
  /* Live's XML is indented, and the output keeps that layout: whitespace text nodes between
     elements are copied from neighbours when elements are added, and removed along with them. */
  const isText = (n) => !!n && n.nodeType === 3;
  const textOf = (n, fallback) => (isText(n) ? n.nodeValue : fallback);
  const removeWithWs = (el) => {
    if (isText(el.previousSibling)) el.previousSibling.remove();
    el.remove();
  };
  const num = (el) => {
    const v = parseFloat(val(el));
    return Number.isFinite(v) ? v : NaN;
  };
  const KIND = {
    MidiTrack: 'midi',
    AudioTrack: 'audio',
    GroupTrack: 'group',
    ReturnTrack: 'return',
    MainTrack: 'main',
    MasterTrack: 'main',
  };
  const empty = (el) => {
    if (el) while (el.firstChild) el.removeChild(el.firstChild);
  };
  const CHAIN_PARENTS = new Set([
    'DeviceChain',
    'MidiToAudioDeviceChain',
    'AudioToAudioDeviceChain',
    'MidiToMidiDeviceChain',
  ]);
  function scan(doc) {
    const root = doc.documentElement;
    if (!root || root.tagName !== 'Ableton')
      throw new Error("This doesn't look like an Ableton Live set.");
    const live = kid(root, 'LiveSet');
    if (!live) throw new Error('No LiveSet inside this file.');
    const els = kids(kid(live, 'Tracks')),
      main = kid(live, 'MainTrack') || kid(live, 'MasterTrack');
    if (main) els.push(main);
    return {
      live,
      tracks: els.map((T) => {
        const dc = kid(T, 'DeviceChain'),
          ms = kid(dc, 'MainSequencer');
        let events = null;
        if (ms) {
          const h = kid(ms, 'Sample') || kid(ms, 'ClipTimeable'),
            aa = kid(h, 'ArrangerAutomation');
          events = kid(aa, 'Events');
        }
        const clips = events
          ? kids(events).filter((e) => e.tagName === 'AudioClip' || e.tagName === 'MidiClip')
          : [];
        const chains = [...T.getElementsByTagName('Devices')].filter((d) =>
          CHAIN_PARENTS.has(d.parentNode.tagName),
        );
        return { T, events, clips, chains };
      }),
    };
  }
  /* device element tags whose display name differs from the tag (others are split at capitals) */
  // prettier-ignore
  const NAMES = {
    Eq8: 'EQ Eight', Eq3: 'EQ Three', AutoFilter: 'Auto Filter', AutoPan: 'Auto Pan',
    Compressor2: 'Compressor', GlueCompressor: 'Glue Compressor',
    MultibandDynamics: 'Multiband Dynamics', StereoGain: 'Utility',
    PingPongDelay: 'Ping Pong Delay', FilterDelay: 'Filter Delay', GrainDelay: 'Grain Delay',
    Hybrid: 'Hybrid Reverb', Redux2: 'Redux', FrequencyShifter: 'Frequency Shifter',
    BeatRepeat: 'Beat Repeat', Chorus2: 'Chorus-Ensemble', PhaserNew: 'Phaser-Flanger',
    Vinyl: 'Vinyl Distortion', DrumBuss: 'Drum Buss', Resonator: 'Resonators',
    AudioEffectGroupDevice: 'Audio Effect Rack', InstrumentGroupDevice: 'Instrument Rack',
    DrumGroupDevice: 'Drum Rack', MidiEffectGroupDevice: 'MIDI Effect Rack',
    OriginalSimpler: 'Simpler', MultiSampler: 'Sampler', InstrumentVector: 'Wavetable',
    UltraAnalog: 'Analog', LoungeLizard: 'Electric', StringStudio: 'Tension',
    InstrumentImpulse: 'Impulse', InstrumentMeld: 'Meld', MidiArpeggiator: 'Arpeggiator',
    MidiChord: 'Chord', MidiNoteLength: 'Note Length', MidiPitcher: 'Pitch', MidiRandom: 'Random',
    MidiScale: 'Scale', MidiVelocity: 'Velocity', MxDeviceAudioEffect: 'Max Audio Effect',
    MxDeviceInstrument: 'Max Instrument', MxDeviceMidiEffect: 'Max MIDI Effect',
  };
  function devName(d) {
    const un = val(kid(d, 'UserName'));
    if (un) return un;
    const pd = kid(d, 'PluginDesc');
    if (pd) {
      for (const t of ['PlugName', 'Name'])
        for (const e of pd.getElementsByTagName(t)) if (val(e)) return val(e);
    }
    return NAMES[d.tagName] || d.tagName.replace(/([a-z])([A-Z])/g, '$1 $2');
  }
  /* Live 11+ stores a track's or clip's colour as Color, Live 10 and earlier as ColorIndex; -1 = none */
  function colorIndex(el) {
    const col = num(kid(el, 'Color')),
      ci = Number.isFinite(col) ? col : num(kid(el, 'ColorIndex'));
    return Number.isFinite(ci) ? ci : -1;
  }
  /* the name of a rack chain (a ...Branch element), or null */
  function branchName(b) {
    const nm = kid(b, 'Name');
    return val(nm) || val(kid(nm, 'EffectiveName')) || val(kid(nm, 'UserName'));
  }
  function trackName(T) {
    const n = kid(T, 'Name');
    return val(kid(n, 'UserName')) || val(kid(n, 'EffectiveName')) || '';
  }
  function readTempo(live) {
    for (const t of ['MainTrack', 'MasterTrack']) {
      const tp = kid(kid(kid(kid(live, t), 'DeviceChain'), 'Mixer'), 'Tempo');
      if (!tp) continue;
      const m = num(kid(tp, 'Manual'));
      if (m > 0) return m;
      const fe = tp.getElementsByTagName('FloatEvent')[0];
      const v = fe && parseFloat(fe.getAttribute('Value'));
      if (v > 0) return v;
    }
    return 120;
  }
  /* readClip(clip element, set tempo) → the clip as plain numbers (see "clips" below for the fields).
     k is content units per timeline beat: 1 for MIDI and warped audio, whose loop markers are in
     beats; for unwarped audio the markers are in seconds, so k is seconds per beat, taken from the
     clip's own marker span when it's unlooped (tempo automation makes the set tempo unreliable).
     maxC is how far unwarped content may be extended: to the end of the sample.
     locked marks clips whose numbers break the rules the clip maths relies on (non-finite or
     inverted spans, an unlooped clip with a start offset, looping unwarped audio). They are left
     exactly as they are. */
  function readClip(el, tempo) {
    const s = num(kid(el, 'CurrentStart')),
      e = num(kid(el, 'CurrentEnd')),
      L = kid(el, 'Loop'),
      g = (n) => num(kid(L, n));
    const on = val(kid(L, 'LoopOn')) === 'true',
      midi = el.tagName === 'MidiClip',
      w = kid(el, 'IsWarped'),
      warped = midi || !w || val(w) === 'true';
    const ls = g('LoopStart'),
      le = g('LoopEnd'),
      sr = Number.isFinite(g('StartRelative')) ? g('StartRelative') : 0;
    let k = 1,
      maxC = Infinity;
    if (!warped) {
      k = !on && e > s && le > ls ? (le - ls) / (e - s) : 60 / tempo;
      const sref = kid(el, 'SampleRef'),
        du = num(kid(sref, 'DefaultDuration')),
        rt = num(kid(sref, 'DefaultSampleRate'));
      maxC = du > 0 && rt > 0 ? Math.max(du / rt, le) : le;
    }
    const out = Number.isFinite(g('OutMarker')) ? g('OutMarker') : le,
      hls = Number.isFinite(g('HiddenLoopStart')) ? g('HiddenLoopStart') : ls,
      hle = Number.isFinite(g('HiddenLoopEnd')) ? g('HiddenLoopEnd') : le;
    const bad =
      ![s, e, ls, le, k].every(Number.isFinite) ||
      e <= s ||
      le <= ls ||
      (!on && Math.abs(sr) > 1e-9) ||
      (on && !warped);
    return {
      s,
      e,
      on,
      ls,
      le,
      sr,
      out,
      hls,
      hle,
      k,
      maxC,
      loopable: warped,
      midi,
      locked: bad,
      color: colorIndex(el),
      name: val(kid(el, 'Name')) || '',
    };
  }
  function buildModel(doc, name) {
    const sc = scan(doc),
      tempo = readTempo(sc.live),
      root = doc.documentElement;
    const tracks = sc.tracks.map((t, ti) => {
      const T = t.T,
        kind = KIND[T.tagName] || 'main';
      return {
        key: T.tagName + ':' + (T.getAttribute('Id') || '') + ':' + ti,
        name: trackName(T) || (kind === 'main' ? 'Main' : 'Track ' + (ti + 1)),
        kind,
        color: colorIndex(T),
        frozen: val(kid(T, 'Freeze')) === 'true',
        hasSeq: !!t.events,
        autoLanes: autoLists(T).length,
        clips: t.clips.map((c) => readClip(c, tempo)),
      };
    });
    const chains = [];
    sc.tracks.forEach((t, ti) =>
      t.chains.forEach((D, ci) => {
        let depth = 0,
          label = 'Track chain',
          p = D.parentNode;
        while (p && p !== t.T) {
          if (p.tagName === 'Branches') depth++;
          if (label === 'Track chain' && /Branch$/.test(p.tagName)) {
            const v = branchName(p);
            const rack = p.parentNode && p.parentNode.parentNode;
            const rn = rack ? devName(rack) : 'Rack';
            label = rn + (v && v !== rn ? ' › ' + v : '');
          }
          p = p.parentNode;
        }
        const pt = D.parentNode.tagName,
          kind =
            pt === 'MidiToAudioDeviceChain' || (pt === 'DeviceChain' && t.T.tagName === 'MidiTrack')
              ? 'midi'
              : 'free';
        chains.push({
          ti,
          ci,
          depth,
          label,
          kind,
          devs: kids(D).map((d) => ({ tag: d.tagName, name: devName(d) })),
        });
      }),
    );
    return {
      name,
      version: (root.getAttribute('Creator') || 'Ableton Live').replace('Ableton ', ''),
      tempo,
      tracks,
      chains,
    };
  }

  /* Two number formatters, both without exponents, because Live rejects "1e-7":
     fmt writes times and clip markers (up to 12 decimals); fmtV, in the auto section, writes
     automation values (12 significant digits). Swapping one for the other changes the output. */
  const fmt = (x) => {
    if (Math.abs(x) < 1e-9) return '0';
    if (Number.isInteger(x)) return String(x);
    let s = x.toFixed(12);
    if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  };
  function setV(el, t, v) {
    const e = kid(el, t);
    if (e) e.setAttribute('Value', v);
  }
  function version(doc) {
    const r = doc.documentElement,
      mv = r.getAttribute('MinorVersion') || '',
      m = /^(\d+)\.(\d+)/.exec(mv);
    return {
      major: m ? +m[1] : 0,
      minor: m ? +m[2] : 0,
      raw: mv,
      creator: r.getAttribute('Creator') || '',
    };
  }
  Object.assign(ALS, {
    scan,
    model: buildModel,
    version,
    trackName,
    tempoOf: (doc) => readTempo(scan(doc).live),
  });
  ALS.xml = { kids, kid, val, num, setV, fmt };

  /* ============================ clips: arrangement clip maths ============================
   A "piece" is a clip as plain numbers: a (start beat), d (length in beats), on (looping), ls/le (loop or content region),
   sr (start offset), out/hls/hle (end and hidden markers), k (content units per beat: 1 for MIDI and warped audio,
   seconds per beat for unwarped audio), ao/ph/per (where its sound sat on the original timeline, for automation),
   c/ci/ti (source clip, its index and track index), pristine (untouched), pri (who wins overlaps), f (flags for your UI). */
  function contentPos(P, p) {
    const pos = P.ls + P.sr + p * P.k;
    if (!P.on || pos < P.le) return pos;
    const L = P.le - P.ls;
    return P.ls + ((pos - P.le) % L);
  }
  const srcAt = (P, x) => P.ao + (P.per ? (P.ph + x) % P.per : P.ph + x);
  function sliceP(P, p, d, a) {
    const Q = {
      ...P,
      a: a === undefined ? P.a + p : a,
      d,
      pristine: false,
      ph: P.per ? (P.ph + p) % P.per : P.ph + p,
    };
    if (!P.on) {
      Q.ls = P.ls + p * P.k;
      Q.le = Q.ls + d * P.k;
      Q.sr = 0;
      Q.out = Q.le;
      Q.hls = Q.ls;
      Q.hle = Q.le;
    } else Q.sr = contentPos(P, p) - P.ls;
    return Q;
  }
  function loopify(P, fb, nd) {
    const cs = contentPos(P, 0),
      fc = Math.min(fb * P.k, P.le - cs);
    if (!(fc >= 0.0625 * P.k)) return null;
    return {
      ...P,
      on: true,
      ls: cs,
      le: cs + fc,
      sr: 0,
      out: cs + fc,
      hls: cs,
      hle: cs + fc,
      d: nd,
      pristine: false,
      ao: srcAt(P, 0),
      ph: 0,
      per: fc / P.k,
    };
  }
  function extendRaw(P, nd) {
    if (P.on) return { ...P, d: nd, pristine: false };
    const lim = Math.min(P.ls + nd * P.k, P.c.maxC);
    if (!(lim > P.le + 1e-6)) return null;
    return { ...P, d: (lim - P.ls) / P.k, le: lim, out: lim, hle: lim, pristine: false };
  }
  /* a whole source clip as a piece; locked clips get priority 9 so paint() never overwrites them */
  const whole = (c, ci, ti) => ({
    c,
    ci,
    ti,
    ao: c.s,
    ph: 0,
    per: 0,
    a: c.s,
    d: c.e - c.s,
    on: c.on,
    ls: c.ls,
    le: c.le,
    sr: c.sr,
    out: c.out,
    hls: c.hls,
    hle: c.hle,
    k: c.k,
    pri: c.locked ? 9 : 0,
    f: 0,
    pristine: true,
  });

  /* place pieces like Live does: a later, higher-priority piece overwrites whatever lies under it */
  function paint(ps, minLen) {
    const order = ps
      .map((p, i) => [p, i])
      .sort((x, y) => x[0].pri - y[0].pri || x[0].a - y[0].a || x[1] - y[1]);
    const placed = [],
      E = 1e-6;
    for (const [P] of order) {
      if (P.d < minLen - E && !P.pristine) continue;
      const b = P.a + P.d;
      let lo = 0,
        hi = placed.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (placed[m].a + placed[m].d <= P.a + E) lo = m + 1;
        else hi = m;
      }
      let j = lo;
      while (j < placed.length && placed[j].a < b - E) j++;
      const rep = [];
      if (j > lo) {
        const Q = placed[lo];
        if (Q.a < P.a - E) {
          const h = sliceP(Q, 0, P.a - Q.a);
          h.f = Q.f;
          if (h.d >= minLen) rep.push(h);
        }
      }
      rep.push(P);
      if (j > lo) {
        const Q = placed[j - 1],
          qb = Q.a + Q.d;
        if (qb > b + E) {
          const t = sliceP(Q, b - Q.a, qb - b);
          t.f = Q.f;
          if (t.d >= minLen) rep.push(t);
        }
      }
      placed.splice(lo, j - lo, ...rep);
    }
    return placed;
  }
  function writePiece(el, P) {
    el.setAttribute('Time', fmt(P.a));
    setV(el, 'CurrentStart', fmt(P.a));
    setV(el, 'CurrentEnd', fmt(P.a + P.d));
    const L = kid(el, 'Loop');
    setV(L, 'LoopStart', fmt(P.ls));
    setV(L, 'LoopEnd', fmt(P.le));
    setV(L, 'StartRelative', fmt(P.sr));
    setV(L, 'LoopOn', P.on ? 'true' : 'false');
    setV(L, 'OutMarker', fmt(P.out));
    setV(L, 'HiddenLoopStart', fmt(P.hls));
    setV(L, 'HiddenLoopEnd', fmt(P.hle));
    const F = kid(el, 'Fades');
    if (F) {
      const cap = P.d * P.k * 0.25;
      for (const n of ['FadeInLength', 'FadeOutLength']) {
        const v = num(kid(F, n));
        if (v > cap) setV(F, n, fmt(Math.max(0, cap)));
      }
    }
  }
  /* commit(doc, plan): plan.tracks[ti] = {pieces, changed}. Rewrites each changed track's arrangement from its pieces
   (pieces may come from other tracks: P.ti), keeps original clip Ids where it can, and with {autoFollow:true}
   rebuilds track automation under every changed piece. Returns {envelopes} = number of envelopes rewritten. */
  function commit(doc, plan, opts = {}) {
    const sc = scan(doc),
      src = sc.tracks.map((t) => t.clips.slice()),
      used = new Set();
    let next = 0,
      envN = 0;
    // New clip Ids start above every clip Id in the set. Live only needs them unique per lane.
    for (const c of doc.querySelectorAll('AudioClip[Id],MidiClip[Id]')) {
      const v = parseInt(c.getAttribute('Id'), 10);
      if (v >= next) next = v + 1;
    }
    sc.tracks.forEach((t, ti) => {
      const tp = plan.tracks[ti];
      if (!tp || !tp.changed || !t.events) return;
      const own = src[ti];
      const nl = textOf(own.length ? own[0].previousSibling : null, '\n');
      for (const el of own) removeWithWs(el);
      const tail = isText(t.events.lastChild) ? t.events.lastChild : null;
      for (const P of tp.pieces) {
        // src holds every track's clips as they were before any track was rewritten, so a piece
        // that jumped here from another track still copies its original clip element.
        const o = src[P.ti][P.ci],
          key = P.ti + ':' + P.ci,
          first = P.ti === ti && !used.has(key);
        if (first) used.add(key);
        const el = o.cloneNode(true);
        // The first piece of a clip on its own track keeps the clip's Id. Every other piece is a
        // copy: it gets a new Id and must not claim to be the song's tempo leader.
        if (o.hasAttribute('Id'))
          el.setAttribute('Id', first ? o.getAttribute('Id') : String(next++));
        if (!first) {
          setV(el, 'IsSongTempoLeader', 'false');
          setV(el, 'IsSongTempoMaster', 'false');
        }
        // clip envelopes point at the old track's parameters, so a piece that jumped loses them
        if (P.ti !== ti) empty(kid(kid(el, 'Envelopes'), 'Envelopes'));
        if (!P.pristine) writePiece(el, P);
        t.events.insertBefore(doc.createTextNode(nl), tail);
        t.events.insertBefore(el, tail);
      }
      if (!tp.pieces.length) empty(t.events);
      if (opts.autoFollow) envN += remapAuto(t.T, tp.pieces, ti, doc);
    });
    return { envelopes: envN };
  }
  ALS.clips = {
    read: readClip,
    whole,
    slice: sliceP,
    loopify,
    extendRaw,
    contentPos,
    srcAt,
    paint,
    write: writePiece,
    commit,
  };

  /* ============================ auto: track automation ============================ */
  const EVT = new Set(['FloatEvent', 'BoolEvent', 'EnumEvent']);
  /* Every automation list starts with a sentinel event at this time (minus two years in beats),
     holding the value before the first real breakpoint. Anything below -1e6 is treated as it. */
  const SENTINEL_T = -63072000;
  function autoLists(T) {
    const out = [];
    for (const ev of T.getElementsByTagName('Events')) {
      const pa = ev.parentNode,
        pt = pa.tagName;
      if (
        pt !== 'ArrangerAutomation' &&
        !(pt === 'Automation' && pa.parentNode.tagName === 'AutomationEnvelope')
      )
        continue;
      const ch = ev.children;
      if (ch.length < 2) continue;
      let ok = true;
      for (const c of ch)
        if (!EVT.has(c.tagName)) {
          ok = false;
          break;
        }
      if (!ok) continue;
      let p = pa,
        inClip = false;
      while (p && p !== T) {
        if (p.tagName === 'AudioClip' || p.tagName === 'MidiClip') {
          inClip = true;
          break;
        }
        p = p.parentNode;
      }
      if (!inClip) out.push(ev);
    }
    return out;
  }
  const fmtV = (v) => {
    if (Math.abs(v) < 1e-12) return '0';
    let s = Math.abs(v) >= 1e-4 ? String(+v.toPrecision(12)) : v.toFixed(15);
    if (/e/i.test(s)) s = v.toFixed(12);
    if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  };
  /* rebuild one envelope: inside each segment [t0,t1) play the original curve from s0 onward; elsewhere leave it as it was */
  /* How it works. R is the original breakpoint list (without the sentinel). The timeline is split
     into intervals: each segment plays the original curve shifted by sh = s0 - t0, and the gaps
     between segments keep the original (sh = 0). For every interval the output gets
       - a point at its start with the curve's value there (interpolated for FloatEvent),
       - every original breakpoint that falls inside it, moved by -sh,
       - a point at its end with the value just before the end, so the next interval can jump.
     LE/LT are binary searches for the last breakpoint at or before / strictly before a time.
     The "keep" pass then drops redundant points: a duplicate at the same time and value, and the
     middle of three points that have the same value or sit at the same time.
     Output events reuse the original elements where they can (keeping their extra attributes),
     and are renumbered from Id 0. Returns false, leaving the list alone, if it can't be parsed. */
  function rewriteEnv(evEl, segs, doc) {
    const els = [...evEl.children],
      tag = els[0].tagName,
      step = tag !== 'FloatEvent',
      hasId = els[0].hasAttribute('Id');
    const E = els.map((e) => {
      const t = parseFloat(e.getAttribute('Time')),
        vs = e.getAttribute('Value');
      return { t, vs, v: step ? vs : parseFloat(vs), el: e };
    });
    if (E.some((e) => !Number.isFinite(e.t) || (!step && !Number.isFinite(e.v)))) return false;
    const sent = E[0].t < -1e6 ? E[0] : null,
      R = sent ? E.slice(1) : E;
    if (!R.length) return false;
    const LE = (x) => {
      let lo = 0,
        hi = R.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (R[m].t <= x) lo = m + 1;
        else hi = m;
      }
      return lo - 1;
    };
    const LT = (x) => {
      let lo = 0,
        hi = R.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (R[m].t < x) lo = m + 1;
        else hi = m;
      }
      return lo - 1;
    };
    const at = (i, x) => {
      if (i < 0) return R[0];
      if (step || i === R.length - 1) return R[i];
      const a = R[i],
        b = R[i + 1];
      if (x <= a.t) return a;
      if (x >= b.t || b.t <= a.t) return b;
      const v = a.v + ((b.v - a.v) * (x - a.t)) / (b.t - a.t);
      return { v, vs: fmtV(v) };
    };
    const ivs = [];
    let prev = -Infinity;
    for (const s of segs) {
      if (s.t1 - s.t0 < 1e-9) continue;
      if (s.t0 > prev + 1e-9) ivs.push({ t0: prev, t1: s.t0, sh: 0 });
      ivs.push({ t0: s.t0, t1: s.t1, sh: s.s0 - s.t0 });
      prev = s.t1;
    }
    ivs.push({ t0: prev, t1: Infinity, sh: 0 });
    const out = [],
      push = (t, o, el) => out.push({ t, v: o.v, vs: o.vs, el: el || null });
    for (const iv of ivs) {
      const a = iv.t0 + iv.sh,
        b = iv.t1 + iv.sh;
      if (iv.t0 > -Infinity) push(iv.t0, at(LE(a), a));
      for (let i = LE(a) + 1; i < R.length && R[i].t < b; i++) push(R[i].t - iv.sh, R[i], R[i].el);
      if (iv.t1 < Infinity) push(iv.t1, at(LT(b), b));
    }
    const keep = [];
    for (const q of out) {
      keep.push(q);
      for (;;) {
        const n = keep.length;
        if (n < 2) break;
        const A = keep[n - 2],
          B = keep[n - 1];
        if (Math.abs(A.t - B.t) < 1e-9 && A.vs === B.vs) {
          keep.pop();
          continue;
        }
        if (n >= 3) {
          const Z = keep[n - 3];
          if (
            (step ? Z.vs === A.vs && A.vs === B.vs : Z.v === A.v && A.v === B.v) ||
            (Math.abs(Z.t - A.t) < 1e-9 && Math.abs(A.t - B.t) < 1e-9)
          ) {
            keep.splice(n - 2, 1);
            continue;
          }
        }
        break;
      }
    }
    const list = sent ? [{ t: sent.t, vs: sent.vs, el: sent.el, keepT: true }].concat(keep) : keep;
    const ws = textOf(els[0].previousSibling, '\n'),
      tail = textOf(evEl.lastChild, '');
    empty(evEl);
    const core = new Set(['Id', 'Time', 'Value']);
    list.forEach((q, k) => {
      let el;
      if (q.el) el = q.el.cloneNode(true);
      else el = els[0].cloneNode(false);
      if (!q.el || (list[k + 1] && !list[k + 1].el))
        for (const at2 of [...el.attributes]) if (!core.has(at2.name)) el.removeAttribute(at2.name);
      if (!(q.keepT || (q.el && Math.abs(parseFloat(q.el.getAttribute('Time')) - q.t) < 1e-12)))
        el.setAttribute('Time', fmt(q.t));
      el.setAttribute('Value', q.vs);
      if (hasId) el.setAttribute('Id', String(k));
      evEl.appendChild(doc.createTextNode(ws));
      evEl.appendChild(el);
    });
    if (tail) evEl.appendChild(doc.createTextNode(tail));
    return true;
  }
  /* remapAuto(track, pieces, ti, doc): one segment per stretch of timeline where a moved piece plays
     sound from elsewhere. A looped piece contributes one segment per repeat (at most 64), each
     pointing back at where its loop sat originally. Pieces that are pristine, came from another
     track or have nofollow keep whatever automation is under them. Returns envelopes rewritten. */
  function remapAuto(T, pieces, ti, doc) {
    const segs = [];
    for (const P of pieces) {
      if (P.pristine || P.ti !== ti || P.nofollow) continue;
      let x = 0,
        ph = P.per ? P.ph % P.per : P.ph,
        n = 0;
      while (x < P.d - 1e-9 && n++ < 64 && segs.length < 8000) {
        const len = P.per ? Math.min(P.per - ph, P.d - x) : P.d - x;
        if (len > 1e-9) segs.push({ t0: P.a + x, t1: P.a + x + len, s0: P.ao + ph });
        x += Math.max(len, 1e-9);
        ph = 0;
      }
    }
    if (!segs.length) return 0;
    segs.sort((a, b) => a.t0 - b.t0);
    let n = 0;
    for (const ev of autoLists(T)) if (rewriteEnv(ev, segs, doc)) n++;
    return n;
  }
  ALS.auto = {
    lists: autoLists,
    rewrite: rewriteEnv,
    remap: remapAuto,
  };

  /* ============================ params: every automatable parameter ============================
   A parameter is any element with an AutomationTarget child. Its kind decides the event type Live expects:
   a ModulationTarget sibling (or a fractional value with a range) = continuous → FloatEvent; true/false → BoolEvent;
   a whole number without a ModulationTarget = a choice list → EnumEvent (Live 10/11 don't store how many choices). */
  const EVTAG = { float: 'FloatEvent', bool: 'BoolEvent', enum: 'EnumEvent' },
    TAGKIND = { FloatEvent: 'float', BoolEvent: 'bool', EnumEvent: 'enum' };
  function paramKind(p) {
    const mv = val(kid(p, 'Manual')),
      rng = kid(p, 'MidiControllerRange'),
      int = mv !== null && /^-?\d+$/.test(mv);
    if (mv === 'true' || mv === 'false') return 'bool';
    if (kid(p, 'ModulationTarget') || (rng && mv !== null && !int)) return rng ? 'float' : 'other';
    return int ? 'enum' : 'other';
  }
  const isDevice = (el) =>
    !!(
      el &&
      el.parentNode &&
      el.parentNode.tagName === 'Devices' &&
      el.parentNode.parentNode &&
      CHAIN_PARENTS.has(el.parentNode.parentNode.tagName)
    );
  function deviceOf(el, T) {
    let q = el.parentNode;
    while (q && q !== T) {
      if (isDevice(q)) return q;
      q = q.parentNode;
    }
    return null;
  }
  const PSKIP = new Set([
    'ParameterList',
    'Branches',
    'DeviceChain',
    'AudioToAudioDeviceChain',
    'MidiToAudioDeviceChain',
    'MidiToMidiDeviceChain',
    'MixerDevice',
    'Mixer',
    'Sends',
  ]);
  const human = (t) =>
    t
      .replace(/\.(\d+)$/, (_, n) => ' ' + (+n + 1))
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/_/g, ' ')
      .replace(/^Parameter ([A-Z])$/, '$1');
  const MIXNAMES = {
    Speaker: 'Track on',
    Volume: 'Volume',
    Pan: 'Pan',
    SplitStereoPanL: 'Split pan L',
    SplitStereoPanR: 'Split pan R',
    CrossFadeState: 'Crossfade assign',
    CueVolume: 'Cue volume',
    CrossFade: 'Crossfader',
    GlobalGrooveAmount: 'Groove amount',
  };
  function paramName(p, dev) {
    if (p.tagName === 'ParameterValue') {
      const n = val(kid(p.parentNode, 'ParameterName'));
      return n || 'Parameter ' + (parseInt(val(kid(p.parentNode, 'ParameterId')), 10) + 1 || '');
    }
    const m = /^MacroControls\.(\d+)$/.exec(p.tagName);
    if (m && dev) return val(kid(dev, 'MacroDisplayNames.' + m[1])) || 'Macro ' + (+m[1] + 1);
    if (p.tagName === 'Send' && p.parentNode && p.parentNode.tagName === 'TrackSendHolder')
      return (
        'Send ' + String.fromCharCode(65 + kids(p.parentNode.parentNode).indexOf(p.parentNode))
      );
    const own = val(kid(p.parentNode, 'Name'));
    if (p.parentNode !== dev && /Parameter$/.test(p.parentNode.tagName) && own) return own;
    if (!dev && MIXNAMES[p.tagName]) return MIXNAMES[p.tagName];
    const parts = [];
    let q = p;
    while (q && q !== dev && !KIND[q.tagName]) {
      const t = q.tagName;
      if (/Branch$/.test(t)) parts.unshift(branchName(q) || 'Chain');
      else if (!PSKIP.has(t) && t !== 'DeviceChain') parts.unshift(human(t));
      q = q.parentNode;
    }
    return parts.join(' · ') || human(p.tagName);
  }
  function readEvents(ev) {
    if (!ev) return null;
    const els = kids(ev).filter((e) => EVT.has(e.tagName));
    if (!els.length) return null;
    const tag = els[0].tagName,
      cv = (x) => (tag === 'BoolEvent' ? x === 'true' : parseFloat(x));
    const all = els.map((e) => ({
        t: parseFloat(e.getAttribute('Time')),
        v: cv(e.getAttribute('Value')),
      })),
      sent = all[0].t < -1e6 ? all[0] : null;
    return { tag, sentinel: sent, points: sent ? all.slice(1) : all };
  }
  /* the AutomationTarget Id a Live 10+ AutomationEnvelope automates */
  const envTargetId = (env) => val(kid(kid(env, 'EnvelopeTarget'), 'PointeeId'));
  function envelopesById(T) {
    const m = new Map(),
      w = kid(kid(T, 'AutomationEnvelopes'), 'Envelopes');
    for (const e of kids(w)) {
      const id = envTargetId(e);
      if (id !== null) m.set(id, e);
    }
    return m;
  }
  /* the Events list holding a parameter's arrangement automation; with {create:true} a Live 10+ envelope is made if missing */
  function paramEvents(doc, T, p, o = {}) {
    const at = kid(p, 'AutomationTarget');
    if (!at) return null;
    const id = at.getAttribute('Id');
    if (version(doc).major >= 10) {
      const w = kid(kid(T, 'AutomationEnvelopes'), 'Envelopes');
      let env = kids(w).find((e) => envTargetId(e) === id);
      if (!env) {
        if (!o.create || !w) return null;
        let max = -1;
        for (const e of kids(w)) {
          const n = parseInt(e.getAttribute('Id'), 10);
          if (n > max) max = n;
        }
        env = doc.importNode(
          parse(
            `<AutomationEnvelope Id="${max + 1}"><EnvelopeTarget><PointeeId Value="${id}"/></EnvelopeTarget><Automation><Events/>${version(doc).major >= 11 ? '<AutomationTransformViewState><IsTransformPending Value="false"/><TimeAndValueTransforms/></AutomationTransformViewState>' : ''}</Automation></AutomationEnvelope>`,
          ).documentElement,
          true,
        );
        w.appendChild(doc.createTextNode(textOf(w.firstChild, '\n')));
        w.appendChild(env);
      }
      return kid(kid(env, 'Automation'), 'Events');
    }
    return kid(kid(p, 'ArrangerAutomation'), 'Events');
  }
  /* writeParam(doc, track, paramElement, [{t, v}]): replaces the parameter's automation. v: number, or boolean for switches. */
  function writeParam(doc, T, p, points, o = {}) {
    const ev = paramEvents(doc, T, p, { create: true });
    if (!ev) throw new Error(`No automation lane for ${p.tagName}.`);
    const old = readEvents(ev),
      tag = (old && old.tag) || EVTAG[o.kind || paramKind(p)],
      kind = TAGKIND[tag];
    if (!tag) throw new Error(`Parameter ${p.tagName} can’t be automated by the kit.`);
    const pts = [...points]
        .filter((q) => Number.isFinite(q.t) && q.t >= 0)
        .sort((a, b) => a.t - b.t),
      hasId = version(doc).major >= 10 || ev.getElementsByTagName(tag)[0]?.hasAttribute('Id');
    const fv = (x) =>
      kind === 'bool'
        ? String(x === true || x === 1 || x === 'true')
        : kind === 'enum'
          ? String(Math.round(x))
          : fmtV(x);
    const sentV = pts.length
      ? pts[0].v
      : old && old.sentinel
        ? old.sentinel.v
        : val(kid(p, 'Manual'));
    const ws = textOf(ev.firstChild, null);
    empty(ev);
    [{ t: SENTINEL_T, v: sentV }, ...pts].forEach((q, i) => {
      const e = doc.createElement(tag);
      if (hasId) e.setAttribute('Id', String(i));
      e.setAttribute('Time', q.t === SENTINEL_T ? String(SENTINEL_T) : fmt(q.t));
      e.setAttribute('Value', fv(q.v));
      if (ws) ev.appendChild(doc.createTextNode(ws));
      ev.appendChild(e);
    });
    return ev;
  }
  /* clearParam: no automation on this parameter any more (Live 9 keeps the single default event) */
  function clearParam(doc, T, p) {
    const ev = paramEvents(doc, T, p);
    if (!ev) return;
    if (version(doc).major >= 10) {
      removeWithWs(ev.parentNode.parentNode);
      return;
    }
    const r = readEvents(ev);
    if (r && r.points.length) writeParam(doc, T, p, [], { kind: paramKind(p) });
  }
  /* catalog(doc): every automatable parameter, grouped by track and device, with its range and current automation */
  function catalog(doc) {
    const sc = scan(doc),
      v = version(doc),
      byId = new Map(),
      tracks = [];
    let tempo = null;
    sc.tracks.forEach((t, ti) => {
      const T = t.T,
        env = v.major >= 10 ? envelopesById(T) : null,
        devs = new Map(),
        order = [];
      const mixer = { label: 'Mixer', tag: 'Mixer', depth: 0, params: [] };
      order.push(mixer);
      for (const d of T.getElementsByTagName('*'))
        if (isDevice(d)) {
          let depth = 0,
            q = d,
            lab = [devName(d)];
          while ((q = deviceOf(q, T))) {
            depth++;
            lab.unshift(devName(q));
          }
          const o = { label: lab.join(' › '), tag: d.tagName, depth, params: [] };
          devs.set(d, o);
          order.push(o);
        }
      for (const at of T.getElementsByTagName('AutomationTarget')) {
        const p = at.parentNode,
          d = deviceOf(p, T),
          mx =
            !d &&
            p.parentNode &&
            (p.parentNode.tagName === 'Mixer' || p.parentNode.tagName === 'TrackSendHolder');
        if (!d && !mx) continue;
        const id = at.getAttribute('Id');
        const rng = kid(p, 'MidiControllerRange'),
          mn = num(kid(rng, 'Min')),
          mxv = num(kid(rng, 'Max')),
          man = val(kid(p, 'Manual'));
        const ev =
          v.major >= 10
            ? env.has(id)
              ? kid(kid(env.get(id), 'Automation'), 'Events')
              : null
            : kid(kid(p, 'ArrangerAutomation'), 'Events');
        const r = readEvents(ev),
          kind = (r && TAGKIND[r.tag]) || paramKind(p);
        const km = kid(p, 'KeyMidi'),
          info = {
            id,
            ti,
            name: paramName(p, d),
            kind,
            min: kind === 'bool' ? 0 : mn,
            max: kind === 'bool' ? 1 : mxv,
            manual: kind === 'bool' ? man === 'true' : parseFloat(man),
            mapped: !!(km && val(kid(km, 'Channel')) === '16'),
            points: r && r.points.length ? r.points : null,
            tag: r ? r.tag : EVTAG[kind] || null,
          };
        if (
          !d &&
          p.parentNode.tagName === 'Mixer' &&
          (p.tagName === 'Tempo' || p.tagName === 'TimeSignature' || p.tagName === 'On')
        ) {
          if (p.tagName === 'Tempo') {
            tempo = info;
            byId.set(id, info);
          }
          continue;
        }
        if (kind === 'other') continue;
        info.device = (d ? devs.get(d) : mixer).label;
        (d ? devs.get(d) : mixer).params.push(info);
        byId.set(id, info);
      }
      tracks.push({
        ti,
        name: trackName(T) || T.tagName,
        devices: order.filter((o) => o.params.length),
      });
    });
    return { tracks, byId, tempo };
  }
  /* index(doc): AutomationTarget Id → {p: parameter element, T: its track}, for writing after a fresh parse */
  function paramIndex(doc) {
    const m = new Map();
    for (const t of scan(doc).tracks)
      for (const at of t.T.getElementsByTagName('AutomationTarget'))
        m.set(at.getAttribute('Id'), { p: at.parentNode, T: t.T });
    return m;
  }
  ALS.params = {
    catalog,
    kind: paramKind,
    TAGKIND,
    name: paramName,
    events: paramEvents,
    read: readEvents,
    write: writeParam,
    clear: clearParam,
    index: paramIndex,
    EVTAG,
  };

  /* ============================ notes: MIDI notes inside clips ============================
   read(clip) → [{t, d, key, vel, id, attrs}] (beats from the clip's content start). write(doc, clip, notes) rebuilds the key tracks:
   keeps each note's own attributes and NoteId, gives new notes fresh Ids, trims same-key overlaps and drops per-note
   expression lists of notes that are gone. locked(clip) is true for clips with MPE or probability groups. */
  const NOTE_ORDER = [
    'Time',
    'Duration',
    'Velocity',
    'VelocityDeviation',
    'OffVelocity',
    'Probability',
    'IsEnabled',
    'NoteId',
  ];
  function readNotes(clip) {
    const N = kid(clip, 'Notes'),
      out = [];
    if (!N) return out;
    for (const kt of kids(kid(N, 'KeyTracks'))) {
      const key = parseInt(val(kid(kt, 'MidiKey')), 10);
      for (const e of kids(kid(kt, 'Notes'))) {
        if (e.tagName !== 'MidiNoteEvent') continue;
        const a = {};
        for (const x of e.attributes) a[x.name] = x.value;
        out.push({
          t: parseFloat(a.Time),
          d: parseFloat(a.Duration),
          key,
          vel: parseFloat(a.Velocity),
          id: a.NoteId !== undefined ? +a.NoteId : null,
          attrs: a,
        });
      }
    }
    return out;
  }
  const notesLocked = (clip) => {
    const N = kid(clip, 'Notes');
    return (
      kids(kid(kid(N, 'PerNoteEventStore'), 'EventLists')).length > 0 ||
      kids(kid(N, 'NoteProbabilityGroups')).length > 0
    );
  };
  function writeNotes(doc, clip, notes) {
    const N = kid(clip, 'Notes'),
      KT = kid(N, 'KeyTracks');
    if (!KT) return;
    const gen = kid(N, 'NoteIdGenerator');
    const useId = !!gen;
    let next = parseInt(val(kid(gen, 'NextId')), 10) || 1;
    for (const n of notes) if (n.id != null && n.id >= next) next = n.id + 1;
    const byKey = new Map();
    for (const n of notes) {
      if (!(n.d > 0) || !Number.isFinite(n.t)) continue;
      const k = Math.max(0, Math.min(127, Math.round(n.key)));
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push({
        ...n,
        key: k,
        t: Math.max(0, n.t),
        d: Math.max(1 / 128, n.d),
        vel: Math.max(1, Math.min(127, n.vel)),
      });
    }
    empty(KT);
    let ki = 0;
    const used = new Set();
    for (const k of [...byKey.keys()].sort((a, b) => a - b)) {
      const arr = byKey.get(k).sort((a, b) => a.t - b.t || b.d - a.d),
        keep = [];
      for (const n of arr) {
        const pv = keep[keep.length - 1];
        if (pv && n.t - pv.t < 1 / 128) continue;
        if (pv && pv.t + pv.d > n.t) pv.d = n.t - pv.t;
        keep.push(n);
      }
      const kt = doc.createElement('KeyTrack');
      kt.setAttribute('Id', String(ki++));
      const ns = doc.createElement('Notes');
      for (const n of keep) {
        const a = { ...(n.attrs || {}) };
        a.Time = fmt(n.t);
        a.Duration = fmt(n.d);
        a.Velocity = fmt(Math.round(n.vel * 1e4) / 1e4);
        if (useId) {
          let id = n.id;
          if (id == null || used.has(id)) id = next++;
          used.add(id);
          a.NoteId = String(id);
        } else delete a.NoteId;
        const e = doc.createElement('MidiNoteEvent');
        for (const nm of [
          ...NOTE_ORDER.filter((x) => x in a),
          ...Object.keys(a).filter((x) => !NOTE_ORDER.includes(x)),
        ])
          e.setAttribute(nm, a[nm]);
        ns.appendChild(e);
      }
      kt.appendChild(ns);
      const mk = doc.createElement('MidiKey');
      mk.setAttribute('Value', String(k));
      kt.appendChild(mk);
      KT.appendChild(kt);
    }
    if (gen) setV(gen, 'NextId', String(next));
    const lists = kid(kid(N, 'PerNoteEventStore'), 'EventLists');
    if (lists)
      for (const l of kids(lists)) {
        const id = l.getAttribute('NoteId');
        if (id !== null && !used.has(+id)) l.remove();
      }
  }
  ALS.notes = { read: readNotes, write: writeNotes, locked: notesLocked };

  /* ============================ devices: chains ============================ */
  const isMidiFx = (t) => t.startsWith('Midi') || t === 'MxDeviceMidiEffect';
  function chainSegs(ch) {
    const n = ch.devs.length;
    if (ch.kind !== 'midi') return [[0, n, -1]];
    let i = 0;
    while (i < n && isMidiFx(ch.devs[i].tag)) i++;
    return [
      [0, i, i < n ? i : -1],
      [i + 1, n, -1],
    ];
  }
  /* reorder(doc, [{ti, ci, perm}]): perm lists the old device indexes in their new order for chain ci of track ti.
   Use segments(chain) from the model to keep MIDI effects before the instrument and audio effects after it. */
  /* rebuild(doc, [{ti, ci, order}]): order lists old device indexes in their new order; an entry {i, copy:k} (k ≥ 1) inserts a copy
   of device i. Copies get new device and automation-target Ids and lose MIDI-controller mappings (rack macro mappings stay).
   Returns [{ti, ci, i, copy, src, el, ids}] where ids maps each old target Id inside the device to its copy's. */
  function rebuildChains(doc, chains) {
    const sc = scan(doc),
      made = [];
    for (const c of chains) {
      const D = sc.tracks[c.ti].chains[c.ci],
        devs = kids(D),
        ws = [];
      let maxId = -1;
      for (const d of devs) {
        ws.push(textOf(d.previousSibling, '\n'));
        const v = parseInt(d.getAttribute('Id'), 10);
        if (v > maxId) maxId = v;
      }
      for (const d of devs) D.removeChild(d);
      const tail = D.lastChild;
      c.order.forEach((o, j) => {
        const i = typeof o === 'number' ? o : o.i,
          copy = typeof o === 'number' ? 0 : o.copy || 0;
        let el = devs[i];
        if (copy) {
          el = devs[i].cloneNode(true);
          if (el.hasAttribute('Id')) el.setAttribute('Id', String(++maxId));
          const ids = reId(el, doc);
          for (const k of [...el.getElementsByTagName('KeyMidi')]) {
            const ch = parseInt(val(kid(k, 'Channel')), 10);
            if (!(ch >= 16)) removeWithWs(k);
          }
          made.push({ ti: c.ti, ci: c.ci, i, copy, src: devs[i], el, ids });
        }
        D.insertBefore(doc.createTextNode(j < ws.length ? ws[j] : ws[ws.length - 1] || '\n'), tail);
        D.insertBefore(el, tail);
      });
      for (const n of [...D.childNodes]) if (isText(n) && isText(n.previousSibling)) n.remove();
    }
    return made;
  }
  ALS.devices = {
    isMidiFx,
    segments: chainSegs,
    rebuild: rebuildChains,
    name: devName,
    NAMES,
  };

  /* ============================ ids: set-wide automation-target Ids ============================
     Elements whose tag matches PT carry Ids that are unique across the whole set and must stay below
     LiveSet/NextPointeeId. Any copied subtree has to be renumbered with reId before it goes back in. */
  const PT = /(AutomationTarget|ModulationTarget|^ControllerTargets\.\d+|^Pointee)$/;
  const ALLOC = new WeakMap();
  function pointees(doc) {
    let a = ALLOC.get(doc);
    if (a) return a;
    const np = kid(kid(doc.documentElement, 'LiveSet'), 'NextPointeeId');
    let max = -1;
    for (const e of doc.getElementsByTagName('*'))
      if (PT.test(e.tagName)) {
        const v = parseInt(e.getAttribute('Id'), 10);
        if (v > max) max = v;
      }
    let next = Math.max(max + 1, parseInt(val(np), 10) || 0);
    a = {
      next() {
        const v = next++;
        if (np) np.setAttribute('Value', String(next));
        return v;
      },
    };
    ALLOC.set(doc, a);
    return a;
  }
  /* give every automation target inside node a fresh Id, and point PointeeId references inside node at the new Ids */
  function reId(node, doc) {
    const a = pointees(doc),
      map = new Map();
    for (const e of [node, ...node.getElementsByTagName('*')])
      if (PT.test(e.tagName) && e.hasAttribute('Id')) {
        const n = String(a.next());
        map.set(e.getAttribute('Id'), n);
        e.setAttribute('Id', n);
      }
    for (const e of node.getElementsByTagName('PointeeId')) {
      const v = e.getAttribute('Value');
      if (map.has(v)) e.setAttribute('Value', map.get(v));
    }
    return map;
  }
  ALS.ids = { reId, pointees };

  /* ============================ check: lint a set ============================
   Returns a list of plain-language problems. The page shell checks every export against the problems the
   original already had, so a tool only gets blamed for what it introduced. */
  function check(doc) {
    const P = [],
      add = (m) => {
        if (P.length < 300) P.push(m);
      };
    let sc;
    try {
      sc = scan(doc);
    } catch (e) {
      return [e.message];
    }
    const v = version(doc),
      live = sc.live,
      scenes = kids(kid(live, 'Scenes')).length,
      ids = new Set(),
      at = (x) => 'beat ' + +x.toFixed(3);
    let ret = false;
    for (const t of sc.tracks) {
      const T = t.T,
        nm = '“' + (trackName(T) || T.tagName) + '”';
      if (T.parentNode && T.parentNode.tagName === 'Tracks') {
        if (T.tagName === 'ReturnTrack') ret = true;
        else if (ret) add(`Track ${nm} sits after a return track`);
      }
      const id = T.getAttribute('Id');
      if (id !== null) {
        if (ids.has(id)) add(`Two tracks share Id ${id}`);
        ids.add(id);
      }
      const csl = kid(kid(kid(T, 'DeviceChain'), 'MainSequencer'), 'ClipSlotList');
      if (csl && scenes && kids(csl).length !== scenes)
        add(`Track ${nm} has ${kids(csl).length} clip slots for ${scenes} scenes`);
      let prevEnd = -Infinity;
      const cid = new Set();
      for (const c of t.clips) {
        const s = num(kid(c, 'CurrentStart')),
          e = num(kid(c, 'CurrentEnd')),
          tm = parseFloat(c.getAttribute('Time')),
          L = kid(c, 'Loop'),
          ls = num(kid(L, 'LoopStart')),
          le = num(kid(L, 'LoopEnd')),
          sr = num(kid(L, 'StartRelative')) || 0,
          on = val(kid(L, 'LoopOn')) === 'true';
        const warped = c.tagName === 'MidiClip' || val(kid(c, 'IsWarped')) !== 'false',
          w = `Track ${nm}, clip at ${at(s)}`;
        if (!(e > s)) add(`${w}: ends before it starts`);
        if (Math.abs(tm - s) > 1e-6) add(`${w}: Time and CurrentStart differ`);
        if (s < prevEnd - 1e-6) add(`${w}: overlaps the clip before it`);
        if (!(le > ls)) add(`${w}: empty loop or content region`);
        if (on && !warped) add(`${w}: unwarped audio can’t loop`);
        if (!on && Math.abs(sr) > 1e-9) add(`${w}: StartRelative set on an unlooped clip`);
        if (!on && warped && Math.abs(le - ls - (e - s)) > 1e-4)
          add(`${w}: content length doesn’t match clip length`);
        const ci = c.getAttribute('Id');
        if (ci !== null) {
          if (cid.has(ci)) add(`Track ${nm}: two arrangement clips share Id ${ci}`);
          cid.add(ci);
        }
        prevEnd = Math.max(prevEnd, e);
      }
      for (const c of T.getElementsByTagName('MidiClip')) {
        const keys = new Set(),
          nids = new Set();
        let maxN = 0;
        for (const kt of c.getElementsByTagName('KeyTrack')) {
          const k = val(kid(kt, 'MidiKey'));
          if (keys.has(k)) add(`Track ${nm}: a MIDI clip lists key ${k} twice`);
          keys.add(k);
        }
        for (const n of c.getElementsByTagName('MidiNoteEvent')) {
          if (!(parseFloat(n.getAttribute('Duration')) > 0))
            add(`Track ${nm}: a MIDI note has no length`);
          const vl = parseFloat(n.getAttribute('Velocity'));
          if (!(vl >= 0 && vl <= 127)) add(`Track ${nm}: a MIDI note velocity is outside 0–127`);
          const ni = n.getAttribute('NoteId');
          if (ni !== null) {
            if (nids.has(ni)) add(`Track ${nm}: two notes in one clip share NoteId ${ni}`);
            nids.add(ni);
            maxN = Math.max(maxN, +ni);
          }
        }
        const nx = kid(kid(kid(c, 'Notes'), 'NoteIdGenerator'), 'NextId');
        if (nx && nids.size && +val(nx) <= maxN)
          add(`Track ${nm}: a MIDI clip’s NextId isn’t above its note Ids`);
      }
      for (const D of t.chains) {
        const pt = D.parentNode.tagName;
        if (!(
          pt === 'MidiToAudioDeviceChain' ||
          (pt === 'DeviceChain' && T.tagName === 'MidiTrack')
        ))
          continue;
        let seen = false;
        for (const d of kids(D)) {
          if (isMidiFx(d.tagName)) {
            if (seen) {
              add(`Track ${nm}: a MIDI effect sits after the instrument`);
              break;
            }
          } else seen = true;
        }
      }
      for (const D of t.chains) {
        const di = new Set();
        for (const d of kids(D)) {
          const i = d.getAttribute('Id');
          if (i === null) continue;
          if (di.has(i)) {
            add(`Track ${nm}: two devices in one chain share Id ${i}`);
            break;
          }
          di.add(i);
        }
      }
      if (v.major >= 10) {
        const tg = new Map();
        for (const at of T.getElementsByTagName('AutomationTarget'))
          tg.set(at.getAttribute('Id'), at.parentNode);
        const seenE = new Set();
        for (const e of kids(kid(kid(T, 'AutomationEnvelopes'), 'Envelopes'))) {
          const id = envTargetId(e);
          if (seenE.has(id)) add(`Track ${nm}: two envelopes automate target ${id}`);
          seenE.add(id);
          const p = tg.get(id);
          if (!p) {
            add(`Track ${nm}: an envelope points at target ${id}, which isn’t on this track`);
            continue;
          }
          const evs = kids(kid(kid(e, 'Automation'), 'Events')),
            k = paramKind(p),
            want = EVTAG[k];
          if (want && evs.length && evs.some((x) => x.tagName !== want))
            add(`Track ${nm}: ${p.tagName} automation uses the wrong event type`);
          for (const x of evs) {
            const vv = x.getAttribute('Value');
            if (
              x.tagName === 'BoolEvent'
                ? !(vv === 'true' || vv === 'false')
                : x.tagName === 'EnumEvent'
                  ? !/^-?\d+$/.test(vv)
                  : !Number.isFinite(parseFloat(vv))
            ) {
              add(`Track ${nm}: ${p.tagName} automation has a bad value`);
              break;
            }
          }
        }
      }
      for (const c of T.getElementsByTagName('MidiClip'))
        for (const kt of c.getElementsByTagName('KeyTrack')) {
          let pe = -Infinity;
          const ns = kt.getElementsByTagName('MidiNoteEvent');
          for (const n of ns) {
            const st = parseFloat(n.getAttribute('Time'));
            if (st < pe - 1e-6) {
              add(`Track ${nm}: overlapping notes on key ${val(kid(kt, 'MidiKey'))}`);
              break;
            }
            pe = st + parseFloat(n.getAttribute('Duration'));
          }
        }
      for (const ev of autoLists(T)) {
        let pt = -Infinity;
        const eid = new Set();
        for (const e of kids(ev)) {
          const tt = parseFloat(e.getAttribute('Time'));
          if (tt < pt - 1e-9) {
            add(`Track ${nm}: automation events out of order`);
            break;
          }
          pt = tt;
          const i = e.getAttribute('Id');
          if (i !== null) {
            if (eid.has(i)) {
              add(`Track ${nm}: two automation events share Id ${i}`);
              break;
            }
            eid.add(i);
          }
        }
      }
    }
    if (v.major >= 10) {
      const seen = new Set();
      let max = -1;
      for (const e of doc.getElementsByTagName('*'))
        if (PT.test(e.tagName)) {
          const i = e.getAttribute('Id');
          if (seen.has(i)) add(`Automation target Id ${i} is used twice`);
          seen.add(i);
          const n = parseInt(i, 10);
          if (n > max) max = n;
        }
      const np = parseInt(val(kid(live, 'NextPointeeId')), 10);
      if (np && max >= np) add(`NextPointeeId (${np}) isn’t above the highest target Id (${max})`);
    }
    return P;
  }
  ALS.check = check;

  /* ============================ ui: the shared page ============================ */
  /* Live's 70 clip and track colours, indexed by the Color / ColorIndex value */
  // prettier-ignore
  const PAL = [
    '#FF94A6', '#FFA529', '#CC9927', '#F7F47C', '#BFFB00', '#1AFF2F', '#25FFA8', '#5CFFE8', '#8BC5FF', '#5480E4',
    '#92A7FF', '#D86CE4', '#E553A0', '#FFFFFF', '#FF3636', '#F66C03', '#99724B', '#FFF034', '#87FF67', '#3DC300',
    '#00BFAF', '#19E9FF', '#10A4EE', '#007DC0', '#886CE4', '#B677C6', '#FF39D4', '#D0D0D0', '#E2675A', '#FFA374',
    '#D3AD71', '#EDFFAE', '#D2E498', '#BAD074', '#9BC48D', '#D4FDE1', '#CDF1F8', '#B9C1E3', '#CDBBE4', '#AE98E5',
    '#E5DCE1', '#A9A9A9', '#C6928B', '#B78256', '#99836A', '#BFBA69', '#A6BE00', '#7DB04D', '#88C2BA', '#9BB3C4',
    '#85A5C2', '#8393CC', '#A595B5', '#BF9FBE', '#BC7196', '#7B7B7B', '#AF3333', '#A95131', '#724F41', '#DBC300',
    '#85961F', '#539F31', '#0A9C8E', '#236384', '#1A2F96', '#2F52A2', '#624BAD', '#A34BAD', '#CC2E6E', '#3C3C3C',
  ];
  const colOf = (i) => (i >= 0 ? PAL[Math.floor(i) % 70] : '#9a9a96');
  const CSS = `:root{color-scheme:light dark;--bg:light-dark(#fff,#111113);--ink:light-dark(#141414,#ecebe7);--mute:light-dark(#5b5b57,#9d9c97);--line:light-dark(#e4e3df,#2b2b2e);--card:light-dark(#f5f5f2,#19191c);--acc:#ff4b1f;--stage:#1c1c1e;--sink:#e8e7e3}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 Archivo,system-ui,sans-serif;overflow-x:clip}
.band{padding:clamp(24px,4vw,56px) max(5vw,16px)}.wrap{max-width:1240px;margin:0 auto}
h1{font-size:clamp(32px,5vw,48px);line-height:1.05;font-weight:800;font-stretch:118%;margin:0 0 10px;text-wrap:balance;letter-spacing:-.01em}
.lede{max-width:66ch;margin:0;color:var(--mute);font-size:17px}header.band{padding-bottom:28px}
.stage{background:var(--stage);color:var(--sink);padding-top:22px;padding-bottom:26px}
.bar{display:flex;flex-wrap:wrap;gap:10px 14px;align-items:center;margin-bottom:14px}
.file{display:flex;align-items:center;gap:12px;flex:1 1 320px}.file .btn{flex:none}
.fname{font-weight:700;font-size:17px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.meta{color:#a7a6a1;font-size:13px}
.btn{font:inherit;font-weight:700;border:0;border-radius:6px;min-height:44px;padding:0 18px;cursor:pointer;display:inline-flex;align-items:center;gap:8px;white-space:nowrap}
.btn:focus-visible,.lab:focus-visible,select:focus-visible,.seg input:focus-visible+span,.alg input:focus-visible+span,.sw input:focus-visible+span{outline:2px solid var(--acc);outline-offset:2px}
.ghostbtn{background:#333336;color:#eee}.ghostbtn:hover{background:#3d3d41}
.go{background:var(--acc);color:#111}.go:hover{filter:brightness(1.07)}.go:disabled{background:#4a4a4d;color:#9a9a96;cursor:not-allowed}
.vars{display:flex;align-items:center;gap:6px;font-size:14px;color:#c9c8c3}
.vars button{width:36px;min-height:36px;border:0;border-radius:6px;background:#333336;color:#eee;font:inherit;font-weight:700;cursor:pointer}
.vars output{min-width:1.4em;text-align:center;font-weight:700;color:#fff;font-variant-numeric:tabular-nums}
.chk{display:inline-flex;align-items:center;gap:8px;font-size:14px;color:#c9c8c3;min-height:44px;cursor:pointer}.chk input{accent-color:var(--acc);width:18px;height:18px}.chk.lt{color:inherit;display:flex}
.scroller{max-height:min(62vh,520px);overflow:auto;border-radius:8px;background:#19191b;border:1px solid #2e2e31;margin-top:8px}
.lanes{display:grid;grid-template-columns:clamp(96px,16vw,170px) minmax(0,1fr);position:relative}
.labels{position:sticky;left:0;z-index:1;background:#202022;border-right:1px solid #333;padding-top:22px}
.lab{display:flex;align-items:center;gap:7px;width:100%;height:26px;padding:0 8px;border:0;background:none;color:#dcdbd6;font:600 13px/1 Archivo,sans-serif;text-align:left}
button.lab{cursor:pointer}button.lab:hover{background:#2c2c2f}
.lab i{flex:none;width:9px;height:14px;border-radius:2px}.lab span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.lab small{font-weight:400;color:#8f8e89}
.lab[aria-pressed=false]{color:#77766f;text-decoration:line-through}.lab[aria-pressed=false] i{opacity:.3}
.cvwrap{position:relative}.cvwrap canvas{display:block;width:100%}
.legend{display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:10px;font-size:13px;color:#a7a6a1}.legend b{display:inline-block;width:18px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
.stats{font-size:14px;color:#d8d7d2;font-variant-numeric:tabular-nums}.stats strong{color:#fff}
#als-status{min-height:22px;font-size:14px;color:#ffb39f;margin-top:8px}#als-status .btn{min-height:36px;padding:0 12px;margin-left:8px;font-size:14px}
.ctl .cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:clamp(20px,3vw,40px)}
.ctl h2{font-size:22px;line-height:1.15;margin:0 0 4px;font-weight:800;font-stretch:110%}.ctl .sub{color:var(--mute);margin:0 0 16px;font-size:15px}
.algs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.alg{display:block;cursor:pointer}.alg input{position:absolute;opacity:0;pointer-events:none}
.alg span{display:block;height:100%;padding:10px 12px;border-radius:8px;background:var(--card);border:1.5px solid transparent}
.alg b{display:block;font-size:15px}.alg em{display:block;font-style:normal;font-size:13px;line-height:1.35;color:var(--mute);margin:2px 0 8px}
.alg svg{display:block;width:100%;height:12px;border-radius:2px}.alg input:checked+span{border-color:var(--acc);background:light-dark(#fff3ef,#2a1a15)}
.box{background:var(--card);border-radius:10px;padding:14px 16px 6px;margin-bottom:12px}.box legend{display:contents}fieldset{border:0;margin:0;padding:0}
.hd{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:2px}.hd h3{margin:0;font-size:17px}.hd p{margin:0;font-size:13px;color:var(--mute)}
.sw{position:relative;display:inline-block;width:46px;height:28px;flex:none;cursor:pointer}.sw input{position:absolute;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}
.sw span{position:absolute;inset:0;border-radius:14px;background:light-dark(#cfcec9,#3a3a3e);transition:background .15s}
.sw span::after{content:"";position:absolute;left:3px;top:3px;width:22px;height:22px;border-radius:50%;background:#fff;transition:transform .15s}
.sw input:checked+span{background:var(--acc)}.sw input:checked+span::after{transform:translateX(18px)}
.sl{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:0 10px;font-size:14px;padding:4px 0}.sl span{color:var(--mute)}
.sl output{font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap}.sl input{grid-column:1/-1;width:100%;height:30px;accent-color:var(--acc);margin:0}
fieldset[data-off] .sl{opacity:.4}[data-dep].dim{opacity:.4}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.field{display:block;font-size:14px;color:var(--mute);margin:12px 0 6px}
input[type=text],select{font:inherit;font-size:16px;color:var(--ink);background:var(--bg);border:1.5px solid var(--line);border-radius:6px;min-height:44px;padding:0 12px}input[type=text]{flex:1 1 140px}
.dice{background:var(--ink);color:var(--bg)}
.seg{display:flex;flex-wrap:wrap;gap:4px}.seg label{cursor:pointer}.seg input{position:absolute;opacity:0;pointer-events:none}
.seg span{display:inline-flex;align-items:center;min-height:40px;padding:0 11px;border-radius:6px;background:var(--card);font-size:14px;font-weight:600}
.box .seg span{background:var(--bg)}.seg input:checked+span{background:var(--ink);color:var(--bg)}
.hint{font-size:13px;line-height:1.45;color:var(--mute);margin:2px 0 12px}.note{font-size:14px;color:var(--mute);margin:14px 0 0}.note b{color:var(--ink)}
.reset{background:none;border:0;color:var(--mute);font:inherit;font-size:14px;text-decoration:underline;cursor:pointer;min-height:44px;padding:0}
#als-drop{position:fixed;inset:0;z-index:9;display:none;place-items:center;background:rgba(20,20,22,.82);color:#fff;font-size:28px;font-weight:800;font-stretch:118%;border:4px dashed var(--acc)}
body.dragging #als-drop{display:grid}
.nm{display:flex;align-items:center;gap:8px;flex:1 1 240px;font-size:14px;color:#c9c8c3}.nm span{flex:none}
.nm input{flex:1 1 auto;width:100%;min-height:44px;padding:0 12px;border:1px solid #3a3a3e;border-radius:6px;background:#19191b;color:#f2f1ec;font:16px Archivo,system-ui,sans-serif}
.nm input::placeholder{color:#7d7c77}.nm input:focus-visible{outline:2px solid var(--acc);outline-offset:1px;border-color:transparent}
.nmhint{font-size:13px;color:#a7a6a1;margin:-6px 0 10px}.nmhint:empty{display:none}.nmhint b{color:#f2f1ec;font-weight:600}.nmhint .warn{color:#ffb199}
@media(max-width:600px){.algs{grid-template-columns:minmax(0,1fr)}.bar .go{flex:1 1 100%;justify-content:center}.nm{flex-basis:100%}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}`;
  function injectCSS() {
    if (document.getElementById('als-kit-css')) return;
    const s = document.createElement('style');
    s.id = 'als-kit-css';
    s.textContent = CSS;
    document.head.insertBefore(s, document.head.firstChild);
  }
  let CUR = null;
  /* words for the Reroll button's random seeds */
  // prettier-ignore
  const WORDS = [
    'tape', 'melt', 'bitrot', 'smear', 'ghost', 'static', 'fold', 'rust',
    'shard', 'warp', 'drift', 'crush', 'bleed', 'spill', 'fracture', 'dust',
  ];
  /* mount(TOOL): the page shell. docs/als-kit-api.md describes the TOOL contract. Returns {S(), update(), status(msg)}.
     In order below: settings (defaults merged with what localStorage remembers per TOOL.id), the stage
     bar, file names, settings binding, the timeline canvas, loading a set, exporting and downloading,
     and the window.ALSC test hooks that tests/golden.py drives. */
  function mount(TOOL) {
    injectCSS();
    const doc = document,
      $ = (id) => doc.getElementById(id);
    const key = 'als-tool:' + (TOOL.id || 'tool'),
      clone = (o) => JSON.parse(JSON.stringify(o));
    const DEF = clone(TOOL.defaults || {});
    if (DEF.seed === undefined) DEF.seed = 'tape-melt-07';
    if (DEF.vars === undefined) DEF.vars = 1;
    if (DEF.ghost === undefined) DEF.ghost = true;
    let S = clone(DEF);
    try {
      const sv = JSON.parse(localStorage.getItem(key) || 'null');
      if (sv)
        for (const k of Object.keys(DEF))
          if (sv[k] !== undefined)
            S[k] =
              DEF[k] && typeof DEF[k] === 'object' && !Array.isArray(DEF[k])
                ? { ...DEF[k], ...sv[k] }
                : sv[k];
    } catch (e) {}
    S.off = new Set();
    const st = {
        set: null,
        model: null,
        baseline: new Set(),
        preview: null,
        demo: TOOL.demo ? TOOL.demo() : null,
      },
      onUpdate = [],
      onReset = [],
      segs = [];
    const save = () => {
      try {
        const o = { ...S };
        delete o.off;
        localStorage.setItem(key, JSON.stringify(o));
      } catch (e) {}
    };
    let stage = $('stage');
    if (!stage) {
      stage = doc.createElement('section');
      stage.id = 'stage';
      doc.body.insertBefore(stage, doc.querySelector('.ctl'));
    }
    stage.classList.add('band', 'stage');
    stage.setAttribute('aria-label', 'Arrangement preview');
    stage.innerHTML = `<div class="wrap"><div class="bar"><div class="file"><label class="btn ghostbtn" for="als-file">Open .als</label><input id="als-file" type="file" accept=".als,.xml" hidden>
  <div><div class="fname" id="als-fname"></div><div class="meta" id="als-meta"></div></div></div>
  ${TOOL.ghost ? '<label class="chk"><input type="checkbox" id="als-ghost"> Show original</label>' : ''}
  <div class="vars" title="Each version uses the seed plus a number">Versions <button type="button" id="als-vminus" aria-label="Fewer versions">−</button><output id="als-vout">1</output><button type="button" id="als-vplus" aria-label="More versions">+</button></div>
  ${TOOL.nameField === false ? '' : '<label class="nm"><span>File name</span><input id="als-name" type="text" maxlength="120" spellcheck="false" autocomplete="off" enterkeyhint="done"></label>'}
  <button class="btn go" id="als-dl" disabled></button></div>
  <div class="nmhint" id="als-nmhint" aria-live="polite"></div>
  <div class="stats" id="als-stats"></div><div id="als-status" role="status" aria-live="polite"></div>
  <div class="scroller"><div class="lanes"><div class="labels" id="als-labels"></div><div class="cvwrap" id="als-cvwrap"><canvas id="als-cv"></canvas></div></div></div>
  <div class="legend" id="als-legend"></div><div id="als-extra"></div></div>`;
    if (!$('als-drop')) {
      const d = doc.createElement('div');
      d.id = 'als-drop';
      d.textContent = 'Drop your .als';
      doc.body.appendChild(d);
    }
    $('als-legend').innerHTML = (TOOL.legend || [])
      .map(([sw, l]) => `<span>${sw ? `<b style="${sw}"></b>` : ''}${l}</span>`)
      .join('');
    const status = (m) => {
      $('als-status').textContent = m || '';
    };
    const placeholder = () => {
      $('als-fname').textContent = TOOL.demoName || 'Demo set';
      $('als-meta').textContent =
        TOOL.demoMeta || 'Sample arrangement · drop your own .als anywhere on the page';
    };
    const dlLabel = () => {
      const b = $('als-dl');
      if (!st.set) {
        nameHint();
        b.disabled = true;
        b.textContent = 'Open a set to download';
        return;
      }
      b.disabled = false;
      const L = TOOL.labels || {};
      b.textContent =
        S.vars > 1
          ? L.many
            ? L.many(S.vars)
            : `Download ${S.vars} versions`
          : L.one || 'Download set';
      nameHint();
    };
    /* file names: a name typed in the File name box wins; otherwise TOOL.fileName / TOOL.zipName. Several versions get " 1", " 2"… after a typed name. */
    const typed = () => {
      const el = $('als-name');
      return el
        ? el.value
            .trim()
            .replace(/\.als$/i, '')
            .replace(/['’"`]/g, '')
            .replace(/[^\p{L}\p{N} ._-]+/gu, ' ')
            .replace(/\s+/g, ' ')
            .replace(/^[\s.-]+|[\s.]+$/g, '')
        : '';
    };
    const autoName = (v) => {
      const seed = S.vars > 1 ? S.seed + '-' + (v + 1) : S.seed;
      return TOOL.fileName
        ? TOOL.fileName(st.set.base, { ...S, seed })
        : `${st.set.base} - ${seed}`;
    };
    const outName = (v) => {
      const t = typed();
      return safeName(t ? (S.vars > 1 ? `${t} ${v + 1}` : t) : autoName(v)) + '.als';
    };
    const zipOut = () =>
      safeName(
        typed() ||
          (TOOL.zipName ? TOOL.zipName(st.set.base, S) : `${st.set.base} ${TOOL.id || 'tool'}`),
      ) + '.zip';
    function nameHint() {
      const el = $('als-name'),
        h = $('als-nmhint');
      if (!el) return;
      el.placeholder = st.set ? safeName(autoName(0)) : 'Name for the downloaded set';
      const t = typed();
      if (!t || !st.set) {
        h.textContent = '';
        return;
      }
      const zipped = ALS.inClaude() || !!(window.claude && window.claude.use),
        last = S.vars > 1 ? outName(S.vars - 1) : '';
      const same =
        S.vars === 1 && safeName(t).toLowerCase() === safeName(st.set.base).toLowerCase();
      h.innerHTML =
        `Saves as <b>${esc(outName(0))}</b>${last ? ` … <b>${esc(last)}</b>` : ''}${zipped ? ` in <b>${esc(zipOut())}</b>` : ''}.` +
        (same
          ? ' <span class="warn">That’s your original set’s name: saving it in the same folder would replace the original.</span>'
          : '');
    }
    if ($('als-name')) {
      $('als-name').addEventListener('input', nameHint);
      $('als-name').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.target.blur();
        }
      });
    }
    /* settings binding: [data-k="path.to.value"], data-f = output format, data-scale = slider units per value (default 100) */
    const getK = (k) => k.split('.').reduce((o, p) => (o == null ? o : o[p]), S),
      setK = (k, v) => {
        const ps = k.split('.'),
          last = ps.pop();
        ps.reduce((o, p) => o[p], S)[last] = v;
      };
    const FMT = {
      pct: (v) => Math.round(v * 100) + '%',
      mul: (v) => '×' + Math.round(v * 100) / 100,
      bars: (v) => Math.round(v * 100) / 100 + (v === 1 ? ' bar' : ' bars'),
      int: (v) => String(Math.round(v)),
      bpm: (v) => Math.round(v) + ' BPM',
      beats: (v) => v + (v === 1 ? ' beat' : ' beats'),
      ...(TOOL.formats || {}),
    };
    const scaleOf = (el) => (el.dataset.scale !== undefined ? +el.dataset.scale : 100),
      outFor = (el, v) => {
        const o = el.parentNode.querySelector('output');
        if (o && el.dataset.f) o.textContent = (FMT[el.dataset.f] || String)(v);
      };
    const deps = () =>
      doc
        .querySelectorAll('[data-dep]')
        .forEach((el) => el.classList.toggle('dim', !getK(el.dataset.dep)));
    const offs = () =>
      doc.querySelectorAll('fieldset[data-op]').forEach((f) => {
        const o = getK(f.dataset.op),
          on = o && typeof o === 'object' ? o.on : !!o;
        if (on) f.removeAttribute('data-off');
        else f.setAttribute('data-off', '');
      });
    function syncInputs() {
      doc.querySelectorAll('[data-k]').forEach((el) => {
        const v = getK(el.dataset.k);
        if (v === undefined) return;
        if (el.type === 'checkbox') el.checked = !!v;
        else if (el.tagName === 'SELECT') el.value = String(v);
        else if (el.type === 'range' || el.type === 'number') {
          el.value = Math.round(v * scaleOf(el));
          outFor(el, v);
        } else el.value = v;
      });
      offs();
      deps();
      $('als-vout').textContent = S.vars;
      if ($('als-ghost')) $('als-ghost').checked = S.ghost;
      segs.forEach((f) => f());
    }
    doc.addEventListener('input', (e) => {
      const el = e.target;
      if (!el.dataset || !el.dataset.k) return;
      let v;
      if (el.type === 'checkbox') v = el.checked;
      else if (el.tagName === 'SELECT') v = el.dataset.num !== undefined ? +el.value : el.value;
      else if (el.type === 'range' || el.type === 'number') v = +el.value / scaleOf(el);
      else v = el.value;
      setK(el.dataset.k, v);
      if (el.type === 'range') outFor(el, v);
      offs();
      deps();
      update();
    });
    doc.addEventListener('click', (e) => {
      const b = e.target.closest('[data-reroll],[data-reset]');
      if (!b) return;
      if (b.hasAttribute('data-reroll')) {
        const r = Math.random;
        S.seed =
          WORDS[Math.floor(r() * 16)] +
          '-' +
          WORDS[Math.floor(r() * 16)] +
          '-' +
          String(Math.floor(r() * 100)).padStart(2, '0');
        syncInputs();
        update();
      } else {
        const off = S.off;
        S = clone(DEF);
        S.off = off;
        syncInputs();
        onReset.forEach((f) => f());
        update();
      }
    });
    /* lanes and timeline */
    let laneSig = '';
    const ROW = 26,
      RULER = 22;
    function renderLabels(lanes) {
      const sig = lanes
        .map((l) => [l.name, l.color, l.note || '', l.key || ''].join('|'))
        .join('\n');
      if (sig !== laneSig) {
        laneSig = sig;
        $('als-labels').innerHTML = lanes
          .map((l, i) => {
            const tg = TOOL.laneToggles && l.key,
              tag = tg ? 'button' : 'div';
            return `<${tag} ${tg ? 'type="button" ' : ''}class="lab" data-i="${i}"${tg ? ` aria-pressed="${!S.off.has(l.key)}"` : ''} title="${esc(l.name)}${l.note ? ' · ' + esc(l.note) : ''}"><i style="background:${l.color}"></i><span>${esc(l.name)}${l.note ? ` <small>${esc(l.note)}</small>` : ''}</span></${tag}>`;
          })
          .join('');
      } else
        $('als-labels')
          .querySelectorAll('button.lab')
          .forEach((b) => {
            const l = lanes[+b.dataset.i];
            if (l) b.setAttribute('aria-pressed', String(!S.off.has(l.key)));
          });
    }
    $('als-labels').addEventListener('click', (e) => {
      const b = e.target.closest('button.lab');
      if (!b || !st.preview) return;
      const l = st.preview.lanes[+b.dataset.i];
      if (!l || !l.key) return;
      if (S.off.has(l.key)) S.off.delete(l.key);
      else S.off.add(l.key);
      b.setAttribute('aria-pressed', String(!S.off.has(l.key)));
      update();
    });
    function draw() {
      const lanes = st.preview ? st.preview.lanes : [],
        cv = $('als-cv'),
        W = $('als-cvwrap').clientWidth || 600,
        H = RULER + lanes.length * ROW + 4,
        dpr = Math.min(window.devicePixelRatio || 1, 2);
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
      cv.style.height = H + 'px';
      const x = cv.getContext('2d');
      x.setTransform(dpr, 0, 0, dpr, 0, 0);
      let end = 16;
      lanes.forEach((l) => {
        (l.ghost || []).forEach((c) => (end = Math.max(end, c.a + c.d)));
        (l.pieces || []).forEach((p) => (end = Math.max(end, p.a + p.d)));
        if (l.curve) for (const q of l.curve.pts || []) end = Math.max(end, q.t);
      });
      end *= 1.02;
      const X = (b) => (b / end) * W;
      x.fillStyle = '#19191b';
      x.fillRect(0, 0, W, H);
      const bars = end / 4,
        step = [1, 2, 4, 8, 16, 32, 64, 128, 256].find((s) => (bars / s) * 44 < W) || 512;
      x.font = '600 11px Archivo,sans-serif';
      x.textBaseline = 'middle';
      for (let b = 0; b <= bars; b += step) {
        const px = Math.round(X(b * 4)) + 0.5;
        x.fillStyle = '#2d2d30';
        x.fillRect(px, RULER, 1, H - RULER);
        if (W > 380 || b % (step * 2) === 0) {
          x.fillStyle = '#8f8e89';
          x.fillText(String(b + 1), px + 3, RULER / 2);
        }
      }
      lanes.forEach((l, i) => {
        const y = RULER + i * ROW,
          off = !!l.off;
        x.fillStyle = i % 2 ? '#252527' : '#29292c';
        x.fillRect(0, y, W, ROW);
        if (off) {
          x.fillStyle = 'rgba(0,0,0,.28)';
          x.fillRect(0, y, W, ROW);
        }
        if ((TOOL.ghost && S.ghost) || off)
          (l.ghost || []).forEach((c) => {
            x.strokeStyle = off ? 'rgba(255,255,255,.12)' : 'rgba(255,255,255,.38)';
            x.lineWidth = 1;
            x.strokeRect(X(c.a) + 0.5, y + 3.5, Math.max(1, X(c.a + c.d) - X(c.a) - 1), ROW - 7);
          });
        if (l.sep) {
          x.fillStyle = '#3a3a3e';
          x.fillRect(0, y, W, 1);
        }
        if (l.curve && !off) {
          const c = l.curve,
            lo = c.min,
            hi = c.max,
            sp = hi - lo || 1,
            Y = (v) => y + ROW - 5 - ((Math.max(lo, Math.min(hi, +v)) - lo) / sp) * (ROW - 10);
          const line = (pts, style, dash) => {
            if (!pts || !pts.length) return;
            x.beginPath();
            x.setLineDash(dash || []);
            x.strokeStyle = style;
            x.lineWidth = 1.4;
            let py = Y(pts[0].v);
            x.moveTo(0, py);
            for (const q of pts) {
              const nx = X(q.t),
                ny = Y(q.v);
              if (c.step) x.lineTo(nx, py);
              x.lineTo(nx, ny);
              py = ny;
            }
            x.lineTo(W, py);
            x.stroke();
            x.setLineDash([]);
          };
          line(c.orig, 'rgba(255,255,255,.32)', [3, 3]);
          line(c.pts, l.color || '#fff');
          return;
        }
        if (off) return;
        let kmin = 127,
          kmax = 0;
        for (const p of l.pieces || [])
          for (const n of p.notes || []) {
            if (n.key < kmin) kmin = n.key;
            if (n.key > kmax) kmax = n.key;
          }
        (l.pieces || []).forEach((p) => {
          const x0 = X(p.a),
            w = Math.max(1, X(p.a + p.d) - x0 - (X(p.a + p.d) - x0 > 3 ? 1 : 0));
          x.globalAlpha = p.dim ? 0.55 : 0.95;
          x.fillStyle = p.color || l.color;
          x.fillRect(x0, y + 4, w, ROW - 8);
          x.globalAlpha = 1;
          x.fillStyle = 'rgba(0,0,0,.25)';
          x.fillRect(x0, y + 4, w, 4);
          if (p.ticks && p.ticks.period > 0) {
            let tk = p.ticks.first,
              n = 0;
            x.fillStyle = 'rgba(0,0,0,.55)';
            while (tk < p.a + p.d - 1e-6 && n++ < 400) {
              const px = X(tk);
              if (px - x0 > 1) x.fillRect(px, y + 8, 1, ROW - 12);
              tk += p.ticks.period;
            }
          }
          if (p.notes && p.notes.length && w > 3) {
            const span = Math.max(1, kmax - kmin),
              per = p.loop || p.d;
            x.fillStyle = 'rgba(0,0,0,.6)';
            for (let r = 0; r < p.d - 1e-9; r += per)
              for (const n of p.notes) {
                const t = p.a + r + n.t;
                if (t >= p.a + p.d || n.t >= per) continue;
                const nx = X(t),
                  nw = Math.max(1, X(Math.min(t + n.d, p.a + p.d)) - nx);
                x.fillRect(nx, y + ROW - 6 - ((n.key - kmin) / span) * (ROW - 15), nw, 1.5);
              }
          }
          if (p.mark === 'jumped') {
            x.setLineDash([3, 2]);
            x.strokeStyle = '#fff';
            x.lineWidth = 1.5;
            x.strokeRect(x0 + 0.75, y + 4.75, Math.max(1, w - 1.5), ROW - 9.5);
            x.setLineDash([]);
          } else if (p.mark === 'moved') {
            x.strokeStyle = '#ff4b1f';
            x.lineWidth = 1.5;
            x.strokeRect(x0 + 0.75, y + 4.75, Math.max(1, w - 1.5), ROW - 9.5);
          }
          if (w > 46 && p.label) {
            x.save();
            x.beginPath();
            x.rect(x0, y, w - 3, ROW);
            x.clip();
            x.fillStyle = '#111';
            x.font = '600 11px Archivo,sans-serif';
            x.fillText(p.label, x0 + 4, y + ROW / 2 + 2);
            x.restore();
          }
        });
      });
    }
    let lastW = 0;
    const ro = new ResizeObserver(() => {
      const w = $('als-cvwrap').clientWidth;
      if (w !== lastW) {
        lastW = w;
        draw();
      }
    });
    ro.observe($('als-cvwrap'));
    const ctx = () => ({ model: st.model, set: st.set, demo: !st.set, update, status });
    let raf = 0;
    function update() {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        st.preview = TOOL.preview(st.model || st.demo, S, ctx()) || { lanes: [] };
        renderLabels(st.preview.lanes || []);
        draw();
        $('als-stats').innerHTML = st.preview.stats || '';
        if (TOOL.renderExtra) TOOL.renderExtra($('als-extra'), st.preview, S, ctx());
        save();
        dlLabel();
        onUpdate.forEach((f) => f());
      });
    }
    /* loading */
    async function load(u8, name) {
      status('Reading ' + name + '…');
      const set = await open(u8, name),
        m = buildModel(set.doc, name);
      if (st.set && st.set.name !== name && $('als-name')) $('als-name').value = '';
      st.set = set;
      st.model = m;
      S.off = new Set();
      st.baseline = new Set(check(set.doc));
      if (TOOL.onLoad) TOOL.onLoad(m, S, ctx());
      const nClips = m.tracks.reduce((s, t) => s + t.clips.length, 0);
      $('als-fname').textContent = name;
      $('als-meta').textContent = TOOL.meta
        ? TOOL.meta(m, set)
        : [
            m.version,
            Math.round(m.tempo * 100) / 100 + ' BPM',
            m.tracks.length + ' tracks',
            nClips + ' arrangement clips',
            m.chains.length + ' device chains',
          ]
            .filter(Boolean)
            .join(' · ');
      const frozen = m.tracks.filter((t) => t.frozen).length,
        locked = m.tracks.reduce((s, t) => s + t.clips.filter((c) => c.locked).length, 0);
      status(
        [
          frozen ? frozen + ' frozen track' + (frozen > 1 ? 's' : '') + ' left alone.' : '',
          locked
            ? locked + ' clip' + (locked > 1 ? 's' : '') + ' with unusual timing left alone.'
            : '',
        ]
          .filter(Boolean)
          .join(' '),
      );
      dlLabel();
      update();
      return m;
    }
    async function openFile(f) {
      try {
        await load(new Uint8Array(await f.arrayBuffer()), f.name);
      } catch (err) {
        status(err.message || String(err));
      }
    }
    $('als-file').addEventListener('change', (e) => {
      if (e.target.files[0]) openFile(e.target.files[0]);
      e.target.value = '';
    });
    let dragN = 0;
    addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragN++;
      doc.body.classList.add('dragging');
    });
    addEventListener('dragleave', () => {
      if (--dragN <= 0) {
        dragN = 0;
        doc.body.classList.remove('dragging');
      }
    });
    addEventListener('dragover', (e) => e.preventDefault());
    addEventListener('drop', (e) => {
      e.preventDefault();
      dragN = 0;
      doc.body.classList.remove('dragging');
      const f = e.dataTransfer.files[0];
      if (f) openFile(f);
    });
    /* exporting */
    async function exportFiles(force) {
      if (!st.set) throw new Error('Open a set first.');
      const files = [];
      for (let v = 0; v < S.vars; v++) {
        const seed = S.vars > 1 ? S.seed + '-' + (v + 1) : S.seed;
        status(`${TOOL.verb || 'Building'} ${v + 1} of ${S.vars}…`);
        const d = parse(st.set.xml),
          S2 = { ...S, seed };
        await TOOL.build(d, S2, { ...ctx(), variation: v, seed });
        const probs = check(d).filter((m) => !st.baseline.has(m));
        if (probs.length && !force) {
          const err = new Error(probs[0]);
          err.problems = probs;
          throw err;
        }
        files.push({ name: outName(v), data: await encode(d) });
      }
      return files;
    }
    function showProblems(p) {
      const el = $('als-status');
      el.textContent = '';
      const s = doc.createElement('span');
      s.textContent = `This version may not open in Live: ${p.slice(0, 3).join('; ')}${p.length > 3 ? ` (and ${p.length - 3} more)` : ''}.`;
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'btn ghostbtn';
      b.textContent = 'Download anyway';
      b.addEventListener('click', () => download(true));
      el.append(s, b);
    }
    async function download(force) {
      if (!st.set) return;
      const b = $('als-dl');
      b.disabled = true;
      try {
        const files = await exportFiles(force),
          n = files.length;
        if (ALS.inClaude() || (window.claude && window.claude.use))
          status('Waiting for you to confirm the download…');
        const r = await deliver(files, zipOut());
        if (r.via === 'claude')
          status(
            r.ok
              ? `Saved a .zip with ${n} set${n > 1 ? 's' : ''}. ${TOOL.afterSave || 'Unzip it into your project folder, next to the original.'}`
              : r.code === 'declined'
                ? 'Download cancelled.'
                : r.code === 'host_unavailable'
                  ? 'This app can’t save files. Open this page in a browser on your computer.'
                  : 'The download didn’t go through (' + (r.code || 'error') + '). Try again.',
          );
        else
          status(
            `Done. ${TOOL.afterSaveDirect || `Save ${n > 1 ? 'them' : 'it'} inside your project folder, next to the original.`}`,
          );
      } catch (err) {
        if (err.problems) showProblems(err.problems);
        else status('Something went wrong: ' + (err.message || err));
      } finally {
        dlLabel();
      }
    }
    $('als-dl').addEventListener('click', () => download(false));
    $('als-vminus').addEventListener('click', () => {
      S.vars = Math.max(1, S.vars - 1);
      $('als-vout').textContent = S.vars;
      dlLabel();
      save();
    });
    $('als-vplus').addEventListener('click', () => {
      S.vars = Math.min(8, S.vars + 1);
      $('als-vout').textContent = S.vars;
      dlLabel();
      save();
    });
    if ($('als-ghost'))
      $('als-ghost').addEventListener('change', (e) => {
        S.ghost = e.target.checked;
        draw();
        save();
      });
    CUR = { S: () => S, update, status, getK, setK, onUpdate, onReset, segs };
    placeholder();
    window.ALSC = {
      loadBytes: (u8, n) => load(u8, n),
      exportFiles: (force) => exportFiles(force),
      setName: (n) => {
        if ($('als-name')) {
          $('als-name').value = n;
          nameHint();
        }
      },
      zipName: () => zipOut(),
      get S() {
        return S;
      },
      set S(v) {
        S = v;
        if (!S.off) S.off = new Set();
      },
      get model() {
        return st.model;
      },
      preview: () => TOOL.preview(st.model || st.demo, S, ctx()),
      DEF: () => {
        const o = clone(DEF);
        o.off = new Set();
        return o;
      },
      ...(TOOL.expose
        ? TOOL.expose(
            () => S,
            () => st,
          )
        : {}),
    };
    (async () => {
      if (TOOL.init) TOOL.init(S, ctx());
      syncInputs();
      dlLabel();
      update();
    })();
    return { S: () => S, update, status };
  }
  /* seg(element | id, [[value, label], …], 'path.to.value'): a row of radio pills bound to a setting */
  function seg(el, opts, k) {
    el = typeof el === 'string' ? document.getElementById(el) : el;
    const name = 'seg-' + k.replace(/\W/g, '');
    el.classList.add('seg');
    el.setAttribute('role', 'radiogroup');
    const draw = () => {
      el.innerHTML = opts
        .map(
          ([v, l]) =>
            `<label><input type="radio" name="${name}" value="${esc(String(v))}"${String(CUR.getK(k)) === String(v) ? ' checked' : ''}><span>${l}</span></label>`,
        )
        .join('');
    };
    draw();
    CUR.segs.push(draw);
    el.addEventListener('change', (e) => {
      const o = opts.find(([v]) => String(v) === e.target.value);
      CUR.setK(k, o ? o[0] : e.target.value);
      CUR.update();
    });
  }
  /* algoPicker(cardsElement, paramElement): the eight algorithm cards plus the selected one's parameter. Uses S.algo and S.params. */
  function algoPicker(el, pel) {
    el = typeof el === 'string' ? document.getElementById(el) : el;
    pel = typeof pel === 'string' ? document.getElementById(pel) : pel;
    const S = () => CUR.S();
    if (!AL[S().algo]) S().algo = 'white';
    if (!S().params) S().params = {};
    const strip = (id) => {
      const s = S(),
        inst = ALS.algo(id, fnv(s.seed + '|strip'), s.params[id]),
        cuts = inst.cuts(0, 16, 0.25, 0.4),
        b = [0, ...cuts, 16];
      let h = '';
      for (let i = 0; i < b.length - 1; i++)
        h += `<rect x="${b[i] * 10}" y="0" width="${Math.max(0.6, (b[i + 1] - b[i]) * 10 - 0.8)}" height="12" fill="${i % 2 ? '#ff4b1f' : 'currentColor'}" opacity="${i % 2 ? 1 : 0.55}"/>`;
      return `<svg viewBox="0 0 160 12" preserveAspectRatio="none" aria-hidden="true">${h}</svg>`;
    };
    function param() {
      const s = S(),
        A = AL[s.algo],
        pr = A.param;
      if (!pr) {
        pel.innerHTML = '';
        return;
      }
      const v = s.params[A.id] ?? pr.def;
      pel.innerHTML = pr.options
        ? `<label class="field" for="als-prm">${pr.label}</label><select id="als-prm">${pr.options.map((o) => `<option value="${o}"${o === v ? ' selected' : ''}>Rule ${o}</option>`).join('')}</select>`
        : `<label class="sl" style="margin-top:10px"><span>${pr.label}</span><output>${pr.fmt(pr.div === 1 ? v : v / pr.div)}</output><input id="als-prm" type="range" min="${pr.min}" max="${pr.max}" value="${v}"></label>`;
    }
    function cards() {
      el.classList.add('algs');
      el.innerHTML = ALGOS.map(
        (a) =>
          `<label class="alg"><input type="radio" name="algo" value="${a.id}"${a.id === S().algo ? ' checked' : ''}><span><b>${a.name}</b><em>${a.blurb}</em>${strip(a.id)}</span></label>`,
      ).join('');
      param();
    }
    el.addEventListener('change', (e) => {
      if (e.target.name === 'algo') {
        S().algo = e.target.value;
        param();
        CUR.update();
      }
    });
    pel.addEventListener('input', (e) => {
      if (e.target.id !== 'als-prm') return;
      const s = S(),
        A = AL[s.algo],
        pr = A.param;
      s.params[A.id] = +e.target.value;
      const o = e.target.parentNode.querySelector('output');
      if (o) o.textContent = pr.fmt(pr.div === 1 ? +e.target.value : +e.target.value / pr.div);
      CUR.update();
    });
    let tm = 0;
    const refresh = () => {
      clearTimeout(tm);
      tm = setTimeout(() => {
        el.querySelectorAll('.alg input').forEach((i) => {
          const sv = i.nextElementSibling.querySelector('svg');
          if (sv) sv.outerHTML = strip(i.value);
        });
      }, 120);
    };
    cards();
    CUR.onUpdate.push(refresh);
    CUR.onReset.push(cards);
    return { refresh, render: cards };
  }
  ALS.ui = {
    mount,
    seg,
    algoPicker,
    colOf,
    PAL,
    css: CSS,
    S: () => CUR && CUR.S(),
    update: () => CUR && CUR.update(),
    status: (m) => CUR && CUR.status(m),
  };

  window.ALS = ALS;
})();
