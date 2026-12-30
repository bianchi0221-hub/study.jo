# korea-flight-map assets — credits & licenses

| File | What | Source | License |
|---|---|---|---|
| `stealth-fighter.glb` | Stealth Fighter Jet — 19,190 tris, 1.2 MB, 1.90 × 0.509 × 1.80 m, 3 embedded textures (base color / ORM / normal, JPEG), single mesh, glTF 2.0 with no extensions | Mint free 3D library — https://mint.gg/free-3d-models/stealth-fighter-jet (direct download, no login: https://mint.gg/free-3d-models/download/stealth-fighter-jet → https://cdn.mint.gg/owned-artifacts/0724d3cdefcfc97c3684dc0e549aee580a204f1054633ff777399eb6cf44ec0c) · sha256 `cd528ca89e5ca387311c3c130f999f25321cf47eae56d9d5362ea591e9b882bd` | **CC0 1.0 Universal** (public domain — commercial use OK, no attribution required; credited anyway in the in-app Settings → 크레딧) |
| `stealth-fighter-gear.glb` | Procedural landing gear rig (nose gear + two main gears), 304 tris, 12.9 KB | Built in-repo by `work/korea-flight-map/build_jet_glb.py` | Original work (same project) |
| `stealth-fighter-flame.glb` | Twin blue-orange afterburner plume (outer orange cone + inner blue-white core + exit discs), 544 tris, 17.7 KB | Built in-repo by `work/korea-flight-map/build_jet_glb.py` | Original work (same project) |
| `apache.glb` | **AH-64 Apache** attack helicopter (v3.3) — 443 KB, 7,705 vertices / 7,954 tris, single mesh + embedded 1024² JPEG atlas, glTF 2.0 binary (no extensions, no external URIs), bounds X ±0.95 · Y ±0.295 · Z ±0.68 (fuselage along X, nose −X, up +Y, left +Z), includes static X-pattern main rotor blades and tail stabilator/rotor stub | vibeassets — page https://vibeassets.io/a/jg6bj1ninj · direct download https://vibeassets.io/download/jg6bj1ninj (`Content-Disposition: heli.glb`, 445,988 bytes) · sha256 `d05b29428db98125a06e64a9de02d81939ec1debd81f21b4df5285443862c157` | **CC0 1.0 Universal** (public domain — credited in-app Settings → 크레딧) |

Apache model orientation: authored glTF Y-up with the nose along **−X**, up **+Y**, port side **+Z**.
CesiumJS loads glTF with `(Xc, Yc, Zc) = (−gz, −gx, gy)` (default `upAxis Y`, `forwardAxis Z`), so with the
`fitMat = RotZ(−90°) × Scale(8)` pre-multiply in `apache.js` → frame `(fwd, left, up)`:
nose `−X → +X(fwd)`, up `+Y → +Z(up)`, left `+Z → +Y(left)`, 1 unit = 8 m (fuselage ≈ 15.2 m, rotor radius 7.15 m).
Wheels sit at `−0.295 × 8 = −2.36 m` below the model origin (`M.GEAR_CLEAR`).
The spinning **4-blade main rotor** (hub at frame `fwd +1.68 m · up 2.10 m`, R 7.15 m + 4 blur-ghost blades)
and **4-blade tail rotor** (hub at `aft 6.96 m · left 0.34 m · up 0.94 m`, R 1.32 m) are procedural entities
built in `apache.js` (no extra asset), overlaid on the GLB's static blades so they visibly spin in flight.
