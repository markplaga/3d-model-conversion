# 3D Model Conversion

A browser studio for making, cleaning up and converting 3D models. The workflow follows
AI 3D studios such as Tripo Studio: create, split into parts, retopologise, texture,
unwrap, rig, export. Apart from the optional AI engines, everything runs on your device.

![The Create tool turning a drawing of a duck into a rounded 3D model](docs/screenshot.png)

## Run it

There is no build step. Serve the folder with any static server (GitHub Pages works):

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. Opening `index.html` directly does not work, because
browsers block JavaScript modules on `file://`.

## Tools

| Tool | What it does |
| --- | --- |
| Create | Image to 3D on your device (inflate, extrude, relief), or with AI. Multi-view carving from 2 to 5 outlines. Text to 3D with AI. |
| Parts | Splits a model by shape or colour. Merge, rename, hide, delete, or paint boundaries. Closes cut surfaces for printing. |
| Retopo | Rebuilds the surface as closed, all-quad topology, or reduces triangles while keeping UVs and textures. |
| Texture | Material presets, colour, roughness, metal, image wrapping, bumps from an image. |
| UV | Unwraps, packs and bakes existing colours into the new layout. |
| Rig | Fits a two-legged or four-legged skeleton with draggable joints, then plays built-in motions. |
| Repair | Checks for open edges, closes holes, smooths, rebuilds as one solid, turns the model. |
| Export | GLB, FBX, OBJ, STL, 3MF, PLY, USDZ at real size. Converts many files at once. |
| Library | Saves every model in this browser, with its last 12 versions. |

Opens GLB, glTF, OBJ (with MTL and textures), STL, PLY, 3MF, FBX, DAE and USDZ.

### Format notes

- FBX, OBJ and PLY keep quads. Other formats store triangles.
- Only GLB keeps the skeleton and motions.
- STL and 3MF are written Z-up in millimetres, GLB and USDZ in metres, FBX in centimetres.
  OBJ and PLY files do not state a unit, so they are read as millimetres; correct the size in Export.

## AI engines

AI generation calls public Hugging Face Spaces from your browser. The image or prompt you
submit is sent to that Space. They are free, but have queues and usage limits, and their owners can
change or remove them. A Hugging Face token (optional) raises the limit.
TRELLIS.2 asks for a long GPU slot, which free accounts may be refused; Hunyuan3D asks for less.

| Use | Space | Licence |
| --- | --- | --- |
| Image to 3D | `microsoft/TRELLIS.2` | MIT |
| Image to 3D | `tencent/Hunyuan3D-2.1` | Tencent, non-commercial |
| Multi-view | `tencent/Hunyuan3D-2mv` | Tencent, non-commercial |
| Text to image, before 3D | `black-forest-labs/FLUX.1-schnell` | MIT Space, Apache 2.0 model |

## Development

```bash
npm install
npm test                  # geometry tests
node test/browser.cjs     # full app test, needs Playwright with Chromium
npm run vendor            # rebuild vendor/lib.js after changing a dependency
```

`js/geometry.js`, `segment.js`, `uv.js` and `shapes.js` are plain maths with no browser code.
`vendor/lib.js` bundles three.js, meshoptimizer, fflate and the Gradio client.
