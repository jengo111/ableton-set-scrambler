# Ableton tool kit (`als-kit.js`)

The library behind the scrambler. It reads, changes and checks Ableton Live sets (`.als`) entirely inside the browser tab: sets are opened, rebuilt and saved without anything being installed or uploaded. `app/index.html` loads it with a plain `<script>` tag and passes a TOOL object to `ALS.ui.mount`.

Version 2.0 dropped the generator half of the kit (`ALS.build`, `ALS.music`, `ALS.auto.write`/`target`/`dbToGain`, `ALS.devices.reorder`, `ALS.rand.euclid` and the page's "generate" mode), because the scrambler never used it. The only piece it still needed, renumbering automation-target Ids in copied XML, now lives in `ALS.ids`. Versions of `als-kit.js` before 2.0 still have it, if a generator tool is ever wanted.

Open the page straight from disk in Chrome, Edge, Firefox or Safari 16.4+. Keep `als-kit.js` in the same folder.

---

## How the page is put together

1. **Settings.** Every setting lives in `TOOL.defaults`. Each control in the HTML carries `data-k="path.to.setting"`; the kit binds, formats, remembers and resets them.
2. **Logic as plain data.** A plan function (the scrambler's `makePlan(model, S)`) returns numbers, not XML. The same inputs must give the same output, so it uses seeded randomness only (`ALS.algo`, `ALS.rand`).
3. **`preview` and `build`.** `preview` turns the plan into timeline lanes. `build` writes it into a fresh copy of the set with `ALS.clips.commit`, `ALS.params.write`, `ALS.notes.write` and `ALS.devices.rebuild`.

The kit does the rest: opening, drag and drop, versions, the timeline, checking the result, and downloading.

### The TOOL object

```js
ALS.ui.mount({
  id: 'my-tool',               // settings are remembered per id
  defaults: { seed: 'abc-01', algo: 'white', params: {}, amount: .5 },
  preview(model, S, ctx) { return { lanes: [...], stats: 'html' }; },   // fast, runs on every change
  build(doc, S, ctx) { /* change doc */ },                              // runs once per version on download

  // optional
  ghost: true,                 // draw the original clips as outlines, with a "Show original" switch
  laneToggles: true,           // track names become on/off buttons; the set of switched-off track keys is S.off
  demo: () => model,           // a model to preview before any set is open
  legend: [[cssForSwatch, 'label'], ...],
  labels: { one: 'Download …', many: n => `Download ${n} …` },
  fileName: (base, S) => `${base} - ${S.seed}`,   // without .als
  zipName: base => `${base} my-tool`,
  nameField: false,            // hide the File name box (shown by default)
  verb: 'Building',            // status while exporting: "Building 1 of 3…"
  afterSave, afterSaveDirect,  // the line shown after a download
  formats: { name: v => '…' }, // extra data-f output formats
  init(S, ctx) {},             // create seg(), algoPicker() and other controls here
  onLoad(model, S, ctx) {},
  renderExtra(el, preview, S, ctx) {},   // a panel under the timeline (the scrambler's chain diffs)
  expose: (getS, getState) => ({}),      // extra test hooks on window.ALSC
});
```

`ctx` is `{ model, set, demo, update, status }`. In `build`, it also has `variation` and `seed`: when there is more than one version, each gets the seed plus `-1`, `-2` and so on.

**File names.** The bar has a File name box. Left empty, files are named by `fileName` and `zipName`, and the box shows that name as its placeholder. A typed name replaces both: one version saves as `Name.als`, several as `Name 1.als`, `Name 2.als`…, and inside Claude they travel in `Name.zip`. A trailing `.als` is ignored, quotes are dropped and other characters that don't belong in a file name become spaces. A line under the bar shows the final names and warns when a name matches the open set's, since saving it next to the original would replace it. The box clears when a different set is opened.

**Lanes** for the timeline: `{ name, color, key?, note?, off?, sep?, ghost: [{a, d}], pieces: [{a, d, color, dim?, mark?: 'moved'|'jumped', ticks?: {first, period}, notes?: [{t, d, key}], loop?, label?}] }`. Times are in beats. `notes` draws a mini piano roll, repeated every `loop` beats.

An **automation lane** draws a curve instead of clips: `{ name, note?, color, sep?, curve: { pts: [{t, v}], orig?: [{t, v}], min, max, step? } }`. `orig` is drawn dashed behind the new curve, `step` draws steps instead of ramps, and `sep` puts a divider above the lane.

### Binding controls

| Markup | Effect |
|---|---|
| `<input type="range" data-k="chop.amt" data-f="pct">` | value = slider ÷ 100. `data-scale="1"` for raw numbers. Formats: `pct`, `mul`, `bars`, `int`, `bpm`, `beats`. |
| `<input type="checkbox" data-k="auto.on">` | boolean |
| `<select data-k="scale">` | text value; add `data-num` to store numbers |
| `<input type="text" data-k="seed">` + `<button data-reroll>` | the seed and a reroll button |
| `<fieldset data-op="chop">` | dims its sliders while `S.chop.on` (or `S.chop`) is off |
| `<div data-dep="disp.cross">` | dims while that setting is off |
| `<button data-reset>` | restores the defaults |
| `ALS.ui.seg('grid', [[.25,'1/16'], [1,'1/4']], 'grid')` | a row of radio pills; values keep their type |
| `ALS.ui.algoPicker('algs', 'paramrow')` | the eight algorithm cards, bound to `S.algo` and `S.params` |

---

## Library reference

### Files: `ALS.open`, `encode`, `deliver`
- `await ALS.open(fileOrBytes, name)` → `{ xml, doc, name, base }`. Accepts gzipped `.als` or raw XML.
- `ALS.parse(xml)` → DOM document. Re-parse `xml` to get a fresh copy for every export.
- `await ALS.encode(doc)` → gzipped bytes ready to save as `.als`.
- `await ALS.deliver([{name, data}], zipName)`. Inside a Claude artifact, sets travel in a `.zip`, because only common file types can be saved there. Opened from disk, a single `.als` downloads directly.

### Randomness: `ALS.algo`, `ALS.rand`
- `ALS.algo(id, seed, rawParam)` returns an instance with `u()`, `gate(p, t)`, `fire(p, t, j)` and `cuts(start, end, grid, p)`. The ids are `white`, `drunk`, `chaos`, `weather`, `euclid`, `golden`, `automaton` and `breakcore`.
- `ALS.rand.seed('a', 'b', 3)` returns a 32-bit seed. Make one instance per track and purpose, so toggling one thing doesn't reshuffle everything.
- The other helpers are `perlin(seed)`, `mulberry(seed)`, `hash2(a, b)`, `clamp01(x)` and `candidates(start, end, grid)`.

### Reading: `ALS.model`
`ALS.model(doc, name)` returns `{ version, tempo, tracks, chains }`.

- **Each track** is `{ key, name, kind, color, frozen, hasSeq, autoLanes, clips }`.
- **Each clip** is `{ s, e, on, ls, le, sr, out, hls, hle, k, maxC, loopable, midi, locked, color, name }`, holding the values Live stores.
- **Each chain** is `{ ti, ci, depth, label, kind, devs: [{tag, name}] }`.
- **Lower level:** `ALS.scan(doc)` gives the XML elements behind the model, `ALS.version(doc)` gives `{major, minor}`, and `ALS.xml` has small DOM helpers.

### Changing clips: `ALS.clips`
A **piece** is a clip as plain numbers, made with `whole(clip, clipIndex, trackIndex)`:

- `a`, `d`: start and length on the timeline, in beats
- `on`, `ls`, `le`, `sr`, `out`, `hls`, `hle`: looping, loop or content region, start offset, end and hidden markers
- `k`: content units per beat (1 for MIDI and warped audio, seconds per beat for unwarped audio)
- `ao`, `ph`, `per`: where its sound originally sat, used by automation following
- `ti`, `ci`, `c`: source track, clip index and clip
- `pristine`: untouched (written back byte for byte)
- `pri`: who wins overlaps
- `f`: free flags for your preview

The operations are:
- `slice(P, offset, length, newStart?)`: a window of a piece that plays exactly the same sound.
- `loopify(P, loopBeats, newLength)`: turns a piece into a loop of its first `loopBeats`. MIDI and warped audio only.
- `extendRaw(P, newLength)`: lengthens unwarped audio into the rest of its sample.
- `paint(pieces, minLength)`: resolves overlaps the way Live does. Higher `pri`, then later start, overwrites.
- `commit(doc, {tracks:[{pieces, changed}]}, {autoFollow})`: rewrites each changed track's arrangement. A piece can move to another track if you put it in that track's list. With `autoFollow`, track automation under each changed piece is rebuilt from where its sound came from. Set `P.nofollow = true` on a piece to leave the automation under its new position as it was.

### Automation that follows clips: `ALS.auto`
- `remap(track, pieces, ti, doc)`, `rewrite(events, segments, doc)` and `lists(track)` are what `commit` uses internally to move track automation along with the pieces. To write a parameter's automation, use `ALS.params.write`.

### Every parameter: `ALS.params`
- `catalog(doc)` returns `{ tracks: [{ti, name, devices: [{label, params}]}], byId, tempo }`.
  - **Each parameter** is `{ id, ti, name, device, kind, min, max, manual, mapped, points, tag }`.
  - `id` is its AutomationTarget Id: stable within a set and unchanged by a fresh parse, so it works as a key.
  - `kind` is `float`, `bool` or `enum`. `points` is its current arrangement automation, or `null`.
  - `mapped` means a rack macro controls it, so Live won't let it be automated.
  - The track mixer appears as a device called "Mixer". The tempo is kept separately, under `tempo`.
- `index(doc)` maps AutomationTarget Id → `{p, T}` (the parameter element and its track) in a freshly parsed copy.
- `write(doc, T, p, [{t, v}])` replaces the parameter's automation with the right event type, creating the Live 10+ envelope if needed. On Live 9 it writes inside the parameter.
- `read(events)` and `events(doc, T, p)` give the current points. `clear(doc, T, p)` removes the automation.
- `kind(p)` classifies a parameter element (the rule is under "Rules that keep a set loadable").

### MIDI notes: `ALS.notes`
- `read(clip)` returns `[{t, d, key, vel, id, attrs}]`. Times are beats from the clip's content start.
- `write(doc, clip, notes)` rebuilds the key tracks:
  - each note keeps its own attributes and NoteId, and new notes get fresh NoteIds;
  - notes on the same key are trimmed so they don't overlap, and one that would start less than 1/128 beat after the previous is dropped;
  - per-note expression lists of notes that are gone are removed.
- `locked(clip)` is true for clips with MPE data or probability groups. Change those notes, but don't add or remove any.

### Device chains: `ALS.devices`
- `segments(chain)` returns the index ranges that can be shuffled. On MIDI chains the instrument is a fixed pivot: MIDI effects stay before it, audio effects after it.
- `rebuild(doc, [{ti, ci, order}])` puts the devices of chain `ci` on track `ti` in a new order. `order` lists the old indexes in their new order, and an entry `{i, copy: k}` (k ≥ 1) inserts a copy of device `i`.
  - Copies get new device and automation-target Ids. They keep rack macro mappings but lose MIDI-controller mappings.
  - It returns `[{ti, ci, i, copy, src, el, ids}]`. `ids` maps each original target Id to the copy's, so you can give copies their own automation.
- `name(deviceElement)` and `NAMES` give friendly device names.

### Ids: `ALS.ids`
- `reId(node, doc)` gives every automation target inside `node` a fresh set-wide Id and points `PointeeId` references inside `node` at the new numbers. It returns a Map of old Id → new Id. `ALS.devices.rebuild` calls it for every device copy.
- `pointees(doc)` is the Id allocator behind it. It starts above both the highest Id in the set and `NextPointeeId`, and bumps `NextPointeeId` as it hands Ids out.

### Checking: `ALS.check(doc)`
Returns plain-language problems: overlapping or inverted clips, bad loop regions, looping unwarped audio, duplicate clip or track Ids, misplaced return tracks, clip slots that don't match the scenes, duplicate or out-of-range note data, MIDI effects after an instrument, unsorted automation, duplicate automation-target Ids and a stale `NextPointeeId`.

The page shell runs it on every export. It compares the result against the problems the original already had, so a tool is only blamed for what it introduced. If something new turns up, the user sees it and can still choose **Download anyway**.

---

## Rules that keep a set loadable

These came from reading real sets saved by Live 8 to 12. Every helper above follows them; follow them too if you edit XML directly.

**Clips**
- `Time` always equals `CurrentStart`. Clips in one arrangement lane never overlap and are kept in time order.
- **Unlooped clip:** `LoopEnd − LoopStart` equals the clip's length in content units, and `StartRelative` is 0. Content units are beats for MIDI and warped audio and seconds for unwarped audio. Derive the ratio from the clip itself, because tempo automation makes the global tempo unreliable.
- **Looped clip:** the loop is `[LoopStart, LoopEnd)`, the start marker is `LoopStart + StartRelative` (which can be negative), and the timeline length is free.
- Unwarped audio never loops.
- Clip `Id`s are unique within a lane, not across the set. New clips take the highest existing Id + 1.
- Duplicated clips must not keep `IsSongTempoLeader`.
- A clip that moves to another track loses its clip envelopes, because they point at the old track's parameters.

**Ids and tracks**
- Every `AutomationTarget`, every `…ModulationTarget`, every `ControllerTargets.N` and every `Pointee` has a set-wide unique `Id`, and all of them sit below `LiveSet/NextPointeeId`. Copying anything that contains them means renumbering them and pointing any `PointeeId` inside the copy at the new numbers.
- Track `Id`s are unique. Return tracks come last.
- Every track has one clip slot per scene.
- Grouped tracks follow their group. New tracks get `TrackGroupId = -1`.

**Automation**
- A Live 10+ envelope lives in the track's `AutomationEnvelopes`. It names its target by `PointeeId` and starts with a sentinel event at `Time="-63072000"`.
- Events are sorted, two events at the same time make a step, and event `Id`s count up from 0.
- Live 11+ adds `AutomationTransformViewState` after the events.
- Live 9 keeps automation inside each parameter instead. Only lists with more than the sentinel event are real automation: never write events into the empty ones, or every parameter becomes automated.

**MIDI**
- Notes are grouped by `KeyTrack`, one per key.
- Live 11 writes every note attribute and a `NoteId`. Live 12 writes only the non-default ones plus `NoteId`. Live 10 has no `NoteId`.
- `NoteIdGenerator/NextId` must be above every `NoteId`.
- New clips get `GrooveId = -1`, so they don't point at a groove that isn't there.
- Keep existing NoteIds when changing notes. Per-note expression (`PerNoteEventStore`) and probability groups point at them.
- Notes on one key mustn't overlap.

**Devices**
- Chain order is the XML order of the `Devices` element's children. Device `Id`s are unique within one chain.
- On MIDI tracks, and in instrument and drum rack chains, MIDI effects come before the instrument and audio effects after it. Never copy the instrument: a chain holds one.
- A copied device needs every automation target renumbered, or it fights the original for its automation.
- In a parameter's `KeyMidi`, channel 16 is a rack macro mapping, which is relative to the rack and safe to copy. Channels 0–15 are the user's MIDI-controller mappings, which belong on one parameter only.
- Live 8 has no automation-target Ids at all, so copies there are plain clones.

**Parameters**
- Live chooses the event type from the parameter, and a mismatch is a likely refusal:
  - a `ModulationTarget` sibling, or a fractional value with a `MidiControllerRange`, means continuous: **FloatEvent**;
  - `true`/`false` means a switch: **BoolEvent**;
  - a whole number with no `ModulationTarget` means a choice list: **EnumEvent**.
- An existing envelope's own event type always wins.
- Live 10 and 11 don't record how many options a choice list has, so only use values it has already shown. Live 12 adds a range.
- Keep float values inside `MidiControllerRange`. For the tempo, that range is the tempo lane's.
- A parameter mapped to a rack macro can't be automated.

**Keep the work bounded**
- Very aggressive settings can create tens of thousands of clips or envelope points, and the browser tab runs out of memory before Live complains.
- The examples cap slices per clip (256), pieces per track (6,000), loop repeats followed by automation (64 per piece) and automation segments per track (8,000).

---

## Versions and what has been tested

- The scrambler works with sets from Live 8 to 12.
- It is tested against the 21 real and derived sets in `tests/fixtures` (Live 8–12), including synthetic sets with dense automation. The Python checks covered timing, overlaps, Ids, note data, automation values sampled against the original curves, and confirmed that nothing outside the intended changes was altered.
- **Nothing has been opened in Live itself.** Keep the original and try results on copies.
- Device copies renumber every automation target inside the copy. Racks with macro mappings, Max for Live devices and plugins with parameter mappings have not been tested this way.

## Publishing a tool as a Claude artifact

Publish the page as `index.html` together with `als-kit.js`, then declare the `downloads` capability for the artifact. The kit detects the artifact viewer and saves through it. Results arrive as a `.zip`, because `.als` isn't on the list of file types the viewer can save.
