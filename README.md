# Ableton Set Scrambler

Chop, scramble, stretch and shuffle the arrangement of an Ableton Live set (Live 8–12). It can also reorder and duplicate devices, generate or mutate automation and tempo, and mutate MIDI notes. You pick one of eight seeded algorithms. Everything runs in your browser, and the same seed always gives the same result.

## Use it

Open the app at [jengo111.github.io/ableton-set-scrambler/app](https://jengo111.github.io/ableton-set-scrambler/app/) (or `app/index.html` from a local copy), drop an `.als` on the page, adjust the settings and download. Save the result **inside the original project folder**, next to your set, so Live finds the samples. Keep your original set: results haven't been verified in Live by the developers.

## Develop

`docs/als-kit-api.md` is the API reference for `app/als-kit.js`. Run the golden tests after every change:

```sh
python -m pip install -r tests/requirements.txt
python -m playwright install chromium
python tests/golden.py --quick
```
