# Test fixtures

Live sets used by `tests/golden.py` and the check scripts. They are kept unmodified, so the goldens stay valid. Adding a fixture means recording new goldens for it (`golden.py --update -k <name>`) in its own commit.

| Folder | Source | Licence |
|---|---|---|
| `abletoolz/` | 14 version skeletons (Live 9.0 to 12.4) from [elixirbeats/abletoolz](https://github.com/elixirbeats/abletoolz), `test/version_fixtures/skeletons/`, commit `69b1ae1` | MPL-2.0, see `abletoolz/LICENSE` |
| `dawtool/` | 5 sets from [offlinemark/dawtool](https://github.com/offlinemark/dawtool), `tests/als/`, commit `44f3e19`: Live 8, Live 9, Live 12 and dense automation cases | BSD-3-Clause, see `dawtool/LICENSE` |
| `synth/` | `L11-auto` is `abletoolz/11.0.12` and `L9-auto` is `dawtool/live9-patch-2-0point`, each with dense synthetic track automation added for stress-testing the automation code | as their sources |

The file stem (the name without `.als`) must be unique across all folders, because the check scripts find originals by stem.
