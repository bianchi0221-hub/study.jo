# yeoksam-vworld assets — credits & licenses (ported from korea-flight-map v2.4)

| File | What | Source | License |
|---|---|---|---|
| `stealth-fighter.glb` | Stealth Fighter Jet — 19,190 tris, 1.2 MB, 1.90 × 0.509 × 1.80 m, 3 embedded textures (base color / ORM / normal, JPEG), single mesh, glTF 2.0 with no extensions | Mint free 3D library — https://mint.gg/free-3d-models/stealth-fighter-jet (direct download, no login: https://mint.gg/free-3d-models/download/stealth-fighter-jet → https://cdn.mint.gg/owned-artifacts/0724d3cdefcfc97c3684dc0e549aee580a204f1054633ff777399eb6cf44ec0c) · sha256 `cd528ca89e5ca387311c3c130f999f25321cf47eae56d9d5362ea591e9b882bd` | **CC0 1.0 Universal** (public domain — commercial use OK, no attribution required; credited anyway in the in-app Settings → 크레딧) |
| `stealth-fighter-gear.glb` | Procedural landing gear rig (nose gear + two main gears), 304 tris, 12.9 KB | Built in-repo by `work/korea-flight-map/build_jet_glb.py` | Original work (same project) |
| `stealth-fighter-flame.glb` | Twin blue-orange afterburner plume (outer orange cone + inner blue-white core + exit discs), 544 tris, 17.7 KB | Built in-repo by `work/korea-flight-map/build_jet_glb.py` | Original work (same project) |

Model orientation: the Mint GLB is authored glTF Y-up with the nose along **+Z**. CesiumJS loads glTF with
`(Xc, Yc, Zc) = (gz, gx, gy)`, so `+Xc = nose` (forward), `+Yc = left`, `+Zc = up` — matching the flight-model
frame `(sim.fwd, sim.left, sim.up)` used by `updateModels()` with no rotation needed. It is uniform-scaled
×7.2 and lifted +0.72 m in `JET_FIT` so the belly clears the wheel line (`-GEAR_H = -2.30 m`).
