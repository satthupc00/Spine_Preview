// ---------------------------------------------------------------------------
// Rendering layer: PIXI (WebGL) + pixi-spine.
//
// Everything Spine-specific — bone transform inherit modes, timeline semantics, additive/
// multiply/screen blend, clipping attachments, weighted meshes, IK, deform — is handled by the
// official Spine runtimes: pixi-spine for 3.7 … 4.1 json (it auto-detects the version), and
// @esotericsoftware/spine-pixi-v7 (spine42.js) for 4.2 and 4.3 json. Which one a file gets is
// decided from "skeleton.spine" in the json; a 4.2+ instance carries `_rt42 = true` (plus
// `_rt43 = true` for 4.3, whose bones / slots keep their values in `appliedPose`) and the same `spineData` / `skeleton` / `state` / `update(dt)` surface the rest of the app uses.
// This file only owns the *stage*: viewport, zoom/pan, per-instance placement, hit-testing,
// selection overlay, bone overlay and PNG extraction.
//
// Scene graph:
//   app.stage
//     └── content        <- zoom + pan live here (scale + position)
//     │     └── Spine    <- one per preview instance, positioned in world units
//     └── overlay        <- selection boxes, drawn in SCREEN space so the 1px stroke
//                           stays 1px at any zoom level
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const PIXI = require('pixi.js');
const { Spine, TextureAtlas } = require('pixi-spine');
// Json readers by version; all of them are part of pixi-spine.
const { detectSpineVersion, SPINE_VERSION } = require('@pixi-spine/loader-uni');
const JSON_RUNTIMES = {
  [SPINE_VERSION.VER37]: require('@pixi-spine/runtime-3.7'),
  [SPINE_VERSION.VER38]: require('@pixi-spine/runtime-3.8'),
  [SPINE_VERSION.VER40]: require('@pixi-spine/runtime-4.1'),
  [SPINE_VERSION.VER41]: require('@pixi-spine/runtime-4.1')
};
const { S42, S43 } = require('./spine42.js');

// NOTE ON Y AXIS: both runtimes already convert the skeleton's y-up space into PIXI's y-down
// display space themselves (yDown), so the container must NOT be flipped again — doing that
// rendered every skeleton upside down. Consequence: `content` is a plain y-down container, world
// coordinates used for instance positions / hit-testing / marquee are y-DOWN, and a bone's
// worldX / worldY are already in the Spine display object's local (y-down) space.

// "4.2.37" -> true when the json needs the 4.2 runtime (4.2 and newer).
function needsRuntime42(version) {
  const m = /^(\d+)\.(\d+)/.exec(String(version || ''));
  return !!m && (Number(m[1]) > 4 || (Number(m[1]) === 4 && Number(m[2]) >= 2));
}

function needsRuntime43(version) {
  const m = /^(\d+)\.(\d+)/.exec(String(version || ''));
  return !!m && (Number(m[1]) > 4 || (Number(m[1]) === 4 && Number(m[2]) >= 3));
}

// The object holding a bone's / slot's / constraint's current values: 4.3 splits it from the
// object itself, older runtimes don't.
function poseOf(obj) { return obj.appliedPose || obj; }

function toAssetUrl(absolutePath) {
  const normalized = String(absolutePath).replace(/\\/g, '/');
  const trimmed = normalized.startsWith('/') ? normalized.slice(1) : normalized;
  const encoded = trimmed.split('/').map((seg, i) => {
    // keep a Windows drive letter ("C:") readable instead of percent-encoding the colon
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) return seg;
    return encodeURIComponent(seg);
  }).join('/');
  return `spine-asset://asset/${encoded}`;
}

class SpineStage {
  constructor(containerEl) {
    this.containerEl = containerEl;
    const { width, height } = this._viewportSize();

    this.app = new PIXI.Application({
      width, height,
      antialias: true,

      // The WebGL surface is ALWAYS cleared to fully transparent; the visible background (solid
      // colour or checkerboard) is painted by CSS on the wrapper underneath. Driving it from CSS
      // instead of renderer.background means the Transparent toggle can't be defeated by how the
      // WebGL context negotiated its alpha channel — which is why toggling it did nothing before.
      backgroundAlpha: 0,
      autoDensity: true,
      resolution: window.devicePixelRatio || 1,
      autoStart: false // we drive rendering from renderer.js's own rAF loop
    });

    this._fixLightBlendAlpha();

    const view = this.app.view;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    view.style.position = 'absolute';
    view.style.inset = '0';
    view.style.zIndex = '0'; // #marquee-box and #preview-empty-hint sit above this
    containerEl.insertBefore(view, containerEl.firstChild);

    this.content = new PIXI.Container();
    this.overlay = new PIXI.Container();
    this.overlayGfx = new PIXI.Graphics();
    this.overlay.addChild(this.overlayGfx);
    this.app.stage.addChild(this.content);
    this.app.stage.addChild(this.overlay);
    this._labelPool = []; // PIXI.Text objects reused across frames
    this._labelsUsed = 0;
    this._boneLabelPool = []; // bone names (own pool: different text style)
    this._boneLabelsUsed = 0;

    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
  }

  _viewportSize() {
    const el = this.containerEl;
    return {
      width: Math.max(1, Math.round(el.clientWidth || 1)),
      height: Math.max(1, Math.round(el.clientHeight || 1))
    };
  }

  syncViewportSize() {
    const { width, height } = this._viewportSize();
    const r = this.app.renderer;
    if (r.screen.width !== width || r.screen.height !== height) r.resize(width, height);
  }

  // ---- asset loading ------------------------------------------------------
  // Returns SkeletonData, cached per json path so dropping the same skeleton five times shares
  // one texture and one parsed skeleton.
  async loadSkeletonData(jsonPath, atlasPath) {
    SpineStage._cache = SpineStage._cache || new Map();
    const cached = SpineStage._cache.get(jsonPath);
    if (cached) return cached;

    let json = null;
    try { json = JSON.parse(fs.readFileSync(jsonPath, 'utf-8')); } catch (e) { /* reported below */ }
    const version = json && json.skeleton && json.skeleton.spine;
    if (needsRuntime42(version)) {
      const data42 = await this._loadSkeletonData42(json, atlasPath, needsRuntime43(version));
      SpineStage._cache.set(jsonPath, data42);
      return data42;
    }

    // The page images are loaded first and handed to pixi-spine ready to draw, so a skeleton can
    // never show up without its art.
    const atlasText = fs.readFileSync(atlasPath, 'utf-8');
    const textures = new Map();
    let spineAtlas = null;
    const names = SpineStage.atlasPageNames(atlasText);
    for (const name of names) textures.set(name, await SpineStage._loadPage(path.join(path.dirname(atlasPath), name)));
    await new Promise((resolve, reject) => {
      spineAtlas = new TextureAtlas(atlasText, (name, done) => done(textures.get(name) || null), ok => (ok ? resolve() : reject(new Error('Không đọc được atlas'))));
    });
    // Parsed directly, not through PIXI.Assets: that remembers the options of the first load and
    // would quietly load the images a second time by itself.
    if (!json) throw new Error('File json không hợp lệ');
    const RT = JSON_RUNTIMES[detectSpineVersion(String(version || ''))];
    if (!RT) throw new Error(`Chưa hỗ trợ Spine ${version || '(không rõ phiên bản)'}`);
    const spineData = new RT.SkeletonJson(new RT.AtlasAttachmentLoader(spineAtlas)).readSkeletonData(json);
    // Atlases exported before Spine 4 don't say whether they are premultiplied: read it off the pixels.
    const pages = [...textures.values()];
    const flagged = spineAtlas.pages.some(p => p.pma);
    SpineStage._initPma(spineData, pages, flagged || (!/^\s*pma\s*:/m.test(atlasText) && SpineStage._looksPremultiplied(pages)));

    SpineStage._cache.set(jsonPath, spineData);
    return spineData;
  }

  // Spine 4.2 / 4.3: parse the atlas + json with the official runtime; page images come from
  // _loadPage.
  async _loadSkeletonData42(json, atlasPath, is43) {
    const RT = is43 ? S43 : S42;
    const atlas = new RT.TextureAtlas(fs.readFileSync(atlasPath, 'utf-8'));
    const dir = path.dirname(atlasPath);
    const pages = [];
    for (const page of atlas.pages) {
      const baseTexture = this._fitBaseTexture(await SpineStage._loadPage(path.join(dir, page.name)));
      page.setTexture(RT.SpineTexture.from(baseTexture));
      pages.push(baseTexture);
    }
    // Images the json uses but the atlas doesn't have: the runtimes refuse the whole file over one
    // of them. Stand in a transparent region so the rest opens, and list them as a warning.
    const missing = new Set();
    let blank = null;
    const realFind = atlas.findRegion.bind(atlas);
    atlas.findRegion = name => {
      const region = realFind(name);
      if (region) return region;
      missing.add(name);
      if (!blank) {
        const blankAtlas = new RT.TextureAtlas('blank\nsize:4,4\nfilter:Linear,Linear\nblank\nbounds:0,0,4,4\n');
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 4;
        blankAtlas.pages[0].setTexture(RT.SpineTexture.from(new PIXI.BaseTexture(canvas)));
        blank = blankAtlas.regions[0];
      }
      return blank;
    };
    const loader = new RT.AtlasAttachmentLoader(atlas);
    const data = new RT.SkeletonJson(loader).readSkeletonData(json);
    data._rt42 = true;
    data._rt43 = is43;
    data._missingRegions = [...missing];
    SpineStage._initPma(data, pages, atlas.pages.some(p => p.pma));
    return data;
  }

  // Image file names of an atlas, in order: the first line, and every line after an empty one.
  static atlasPageNames(text) {
    const names = [];
    let start = true;
    text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/).forEach(line => {
      if (!line.trim()) { start = true; return; }
      if (start) names.push(line.trim());
      start = false;
    });
    return names;
  }

  // One atlas page, always read fresh from disk (the query only defeats caching). It stays an
  // <img>, not an ImageBitmap: a bitmap has "premultiplied or not" baked in, and the Premultiply
  // alpha switch has to change that later.
  static async _loadPage(filePath) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = `${toAssetUrl(filePath)}?v=${(SpineStage._pageSeq = (SpineStage._pageSeq || 0) + 1)}`;
    try { await img.decode(); } catch (e) { throw new Error('Không tải được ảnh ' + path.basename(filePath)); }
    return new PIXI.BaseTexture(new PIXI.ImageResource(img, { createBitmap: false }));
  }

  // ---- premultiplied alpha -------------------------------------------------
  // On = the PNGs already have their colour multiplied by alpha, so upload them as they are;
  // off = straight alpha, multiplied while uploading. Belongs to the json (all its pages).
  static _initPma(spineData, pages, on) {
    spineData._pages = pages;
    spineData._pmaAuto = on;
    SpineStage.setPma(spineData, on);
  }

  static setPma(spineData, on) {
    spineData._pma = !!on;
    spineData._pages.forEach(bt => {
      bt.alphaMode = on ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK;
      bt.update(); // upload again
    });
  }

  // In a premultiplied image no colour channel can exceed alpha; in a straight one nearly every
  // soft edge breaks that. Looks at up to 1024x1024 samples per page.
  static _looksPremultiplied(pages) {
    let soft = 0, broken = 0;
    for (const bt of pages) {
      const w = bt.realWidth, h = bt.realHeight;
      const k = Math.min(1, 1024 / Math.max(w, h));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * k));
      canvas.height = Math.max(1, Math.round(h * k));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = false; // real pixels, no blends of neighbours
      ctx.drawImage(bt.resource.source, 0, 0, canvas.width, canvas.height);
      const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < d.length; i += 4) {
        const al = d[i + 3];
        if (al < 24 || al > 231) continue;
        soft++;
        if (Math.max(d[i], d[i + 1], d[i + 2]) > al + 12) broken++;
      }
    }
    return soft >= 100 && broken <= soft * 0.002;
  }

  // An atlas page larger than the graphics card accepts would draw as nothing: shrink it to fit.
  // Region UVs come from the page size written in the .atlas, so they stay right.
  _fitBaseTexture(baseTexture) {
    const gl = this.app.renderer.gl;
    const max = gl ? gl.getParameter(gl.MAX_TEXTURE_SIZE) : 0;
    const w = baseTexture.realWidth, h = baseTexture.realHeight;
    if (!max || (w <= max && h <= max)) return baseTexture;
    const k = max / Math.max(w, h);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(w * k));
    canvas.height = Math.max(1, Math.floor(h * k));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(baseTexture.resource.source, 0, 0, canvas.width, canvas.height);
    return new PIXI.BaseTexture(canvas);
  }

  // Spine editor version the skeleton was exported from, e.g. "3.7.94" / "4.2.37".
  static dataVersion(spineData) {
    return (spineData && spineData.version) || '';
  }

  static forgetSkeletonData(jsonPath) {
    if (SpineStage._cache) SpineStage._cache.delete(jsonPath);
  }

  // ---- instances ----------------------------------------------------------
  createSpine(spineData) {
    let spine;
    if (spineData._rt42) {
      const RT = spineData._rt43 ? S43 : S42;
      spine = new RT.Spine({ skeletonData: spineData, autoUpdate: false });
      spine.spineData = spineData; // same name pixi-spine uses
      spine._rt42 = true;
      spine._rt43 = !!spineData._rt43;
    } else {
      spine = new Spine(spineData);
    }
    spine.autoUpdate = false; // renderer.js advances time so scrubbing and pause stay exact
    this.content.addChild(spine);
    return spine;
  }

  // The draw order of the preview is the child order of `content`; reorder it to match the
  // instance array after any layer change.
  applyLayerOrder(orderedSpines) {
    orderedSpines.forEach((spine, i) => {
      if (spine && spine.parent === this.content) this.content.setChildIndex(spine, i);
    });
  }

  removeSpine(spine) {
    if (!spine) return;
    spine.parent && spine.parent.removeChild(spine);
    spine.destroy({ children: true });
  }

  // ---- viewport -----------------------------------------------------------
  setView(zoom, panX, panY) {
    this.zoom = zoom;
    this.panX = panX;
    this.panY = panY;
    const { width, height } = this._viewportSize();
    this.content.scale.set(zoom, zoom);
    this.content.position.set(width / 2 + panX, height / 2 + panY);
  }

  // Additive / screen slots must only ADD colour, never coverage. PIXI's default ADD writes
  // alpha too (ONE, ONE), so the black parts of a glow texture — which are meant to add nothing —
  // turned the transparent canvas opaque black and hid the background behind it. Keep the
  // destination alpha instead (ZERO, ONE); the colour maths stays exactly the same.
  _fixLightBlendAlpha() {
    const gl = this.app.renderer.gl;
    const modes = this.app.renderer.state.blendModes;
    const B = PIXI.BLEND_MODES;
    modes[B.ADD] = [gl.ONE, gl.ONE, gl.ZERO, gl.ONE];
    modes[B.ADD_NPM] = [gl.SRC_ALPHA, gl.ONE, gl.ZERO, gl.ONE];
    modes[B.SCREEN] = [gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ZERO, gl.ONE];
    modes[B.SCREEN_NPM] = [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_COLOR, gl.ZERO, gl.ONE];
  }

  // A solid background is cleared INTO the WebGL surface, not just painted by CSS underneath,
  // so additive / screen / multiply slots blend against the real background colour exactly like
  // in Spine. `null` = transparent (the CSS checkerboard shows through). PNG export renders into
  // its own RenderTexture, which clears to transparent regardless of this.
  setBackground(color) {
    const bg = this.app.renderer.background;
    if (color == null) {
      bg.alpha = 0;
    } else {
      bg.color = color;
      bg.alpha = 1;
    }
  }

  // Screen pixel -> world unit (y-up), the inverse of setView's transform.
  screenToWorld(px, py) {
    const { width, height } = this._viewportSize();
    return {
      x: (px - width / 2 - this.panX) / this.zoom,
      y: (py - height / 2 - this.panY) / this.zoom
    };
  }

  worldToScreen(wx, wy) {
    const { width, height } = this._viewportSize();
    return {
      x: wx * this.zoom + width / 2 + this.panX,
      y: wy * this.zoom + height / 2 + this.panY
    };
  }

  // ---- geometry -----------------------------------------------------------
  // Bounding box of what the skeleton actually draws this frame, in world units.
  // getBounds() is in screen space, so convert both corners back.
  worldBoundsOf(spine) {
    const b = spine.getBounds();
    const a = this.screenToWorld(b.x, b.y);
    const c = this.screenToWorld(b.x + b.width, b.y + b.height);
    return {
      minX: Math.min(a.x, c.x), maxX: Math.max(a.x, c.x),
      minY: Math.min(a.y, c.y), maxY: Math.max(a.y, c.y)
    };
  }

  // World position of the skeleton's root bone (case-insensitive, as agreed).
  rootWorldPos(spine) {
    const bones = spine.skeleton.bones;
    let root = null;
    for (const b of bones) {
      const n = (b.data && b.data.name) || '';
      if (n.toLowerCase() === 'root') { root = b; break; }
    }
    if (!root) root = bones[0];
    if (!root) return { x: spine.position.x, y: spine.position.y };
    // bone world coords are in the Spine display object's local space (already y-down); the
    // display object applies its own position + scale on top of that.
    const pose = poseOf(root);
    return {
      x: spine.position.x + pose.worldX * spine.scale.x,
      y: spine.position.y + pose.worldY * spine.scale.y
    };
  }

  // ---- selection overlay --------------------------------------------------
  clearOverlay() {
    this.overlayGfx.clear();
    this._labelPool.forEach(t => { t.visible = false; });
    this._labelsUsed = 0;
    this._boneLabelPool.forEach(t => { t.visible = false; });
    this._boneLabelsUsed = 0;
  }

  _takeLabel() {
    let label = this._labelPool[this._labelsUsed];
    if (!label) {
      label = new PIXI.Text('', new PIXI.TextStyle({ fontFamily: 'sans-serif', fontSize: 11 }));
      label.resolution = window.devicePixelRatio || 1;
      this._labelPool.push(label);
      this.overlay.addChild(label);
    }
    this._labelsUsed++;
    label.visible = true;
    return label;
  }

  _takeBoneLabel() {
    let label = this._boneLabelPool[this._boneLabelsUsed];
    if (!label) {
      label = new PIXI.Text('', new PIXI.TextStyle({
        fontFamily: 'Segoe UI, sans-serif', fontSize: 11, fill: 0xffffff, stroke: 0x1b1d21, strokeThickness: 3, lineJoin: 'round'
      }));
      label.resolution = window.devicePixelRatio || 1;
      this._boneLabelPool.push(label);
      this.overlay.addChild(label);
    }
    this._boneLabelsUsed++;
    label.visible = true;
    return label;
  }

  drawSelectionBox(spine, exportW, exportH, strokeColor) {
    const root = this.rootWorldPos(spine);
    const centre = this.worldToScreen(root.x, root.y);
    const w = exportW * this.zoom * spine.scale.x;
    const h = exportH * this.zoom * spine.scale.x;
    const left = Math.round(centre.x - w / 2) + 0.5;
    const top = Math.round(centre.y - h / 2) + 0.5;

    this.overlayGfx.lineStyle({ width: 1, color: strokeColor, alignment: 0.5 });
    this.overlayGfx.drawRect(left, top, w, h);

    // "256x512" caption above the box, same as the old Canvas 2D renderer drew.
    const label = this._takeLabel();
    label.text = `${exportW}x${exportH}`;
    label.style.fill = strokeColor;
    label.position.set(left, top - label.height - 2);
  }

  // Sequencer selection box: unlike Preview's drawSelectionBox (fixed export W/H), a Sequencer
  // layer has no export size configured, so this traces the instance's own actual rendered
  // bounds instead.
  drawBoundsSelection(spine, strokeColor) {
    const b = this.worldBoundsOf(spine);
    const a = this.worldToScreen(b.minX, b.minY);
    const c = this.worldToScreen(b.maxX, b.maxY);
    const left = Math.round(Math.min(a.x, c.x)) + 0.5;
    const top = Math.round(Math.min(a.y, c.y)) + 0.5;
    const w = Math.abs(c.x - a.x);
    const h = Math.abs(c.y - a.y);
    this.overlayGfx.lineStyle({ width: 1, color: strokeColor, alignment: 0.5 });
    this.overlayGfx.drawRect(left, top, w, h);
  }

  // Mesh overlay (Properties > Mesh): every visible mesh attachment as its triangles (so the
  // diagonal edges show too) with the hull outlined on top, and plain images as their quad.
  // Same screen-space mapping as drawBones.
  drawMesh(spine) {
    const g = this.overlayGfx;
    const sx = spine.scale.x * this.zoom, sy = spine.scale.y * this.zoom;
    const { width, height } = this._viewportSize();
    const ox = spine.position.x * this.zoom + width / 2 + this.panX;
    const oy = spine.position.y * this.zoom + height / 2 + this.panY;
    const TRI = 0xffa726, HULL = 0x35d0ff, QUAD = 0x6f9bff;
    const wv = this._meshVerts || (this._meshVerts = []);
    const seen = this._meshEdges || (this._meshEdges = new Set());
    for (const slot of poseOf(spine.skeleton.drawOrder)) {
      const slotPose = poseOf(slot);
      const att = slotPose.getAttachment ? slotPose.getAttachment() : slotPose.attachment;
      if (!att || (slot.bone && slot.bone.active === false)) continue;
      if (att.triangles && att.worldVerticesLength) {
        const n = att.worldVerticesLength;
        if (wv.length < n) wv.length = n;
        if (spine._rt43) att.computeWorldVertices(spine.skeleton, slot, 0, n, wv, 0, 2);
        else att.computeWorldVertices(slot, 0, n, wv, 0, 2);
        const tris = att.triangles, count = n >> 1;
        seen.clear();
        g.lineStyle({ width: 1, color: TRI, alpha: 0.75, native: true });
        for (let i = 0; i + 2 < tris.length; i += 3) {
          for (let e = 0; e < 3; e++) {
            const a = tris[i + e], b = tris[i + (e + 1) % 3];
            const key = a < b ? a * count + b : b * count + a;
            if (seen.has(key)) continue;
            seen.add(key);
            g.moveTo(ox + wv[a * 2] * sx, oy + wv[a * 2 + 1] * sy);
            g.lineTo(ox + wv[b * 2] * sx, oy + wv[b * 2 + 1] * sy);
          }
        }
        const hull = (att.hullLength || 0) >> 1;
        if (hull >= 3) {
          g.lineStyle({ width: 1, color: HULL, alpha: 0.95, native: true });
          g.moveTo(ox + wv[0] * sx, oy + wv[1] * sy);
          for (let i = 1; i < hull; i++) g.lineTo(ox + wv[i * 2] * sx, oy + wv[i * 2 + 1] * sy);
          g.lineTo(ox + wv[0] * sx, oy + wv[1] * sy);
        }
      } else if (att.regionUVs === undefined && att.width && (spine._rt43 ? att.getOffsets : att.uvs && att.offset)) {
        if (wv.length < 8) wv.length = 8;
        if (spine._rt43) {
          att.computeWorldVertices(slot, att.getOffsets(slotPose), wv, 0, 2);
        } else if (spine._rt42) {
          att.computeWorldVertices(slot, wv, 0, 2);
        } else {
          // pixi-spine draws images as sprites and leaves the attachment's vertex offsets
          // unset, so build the quad from the attachment's own placement on its bone.
          const m = slot.bone.matrix;
          const r = (att.rotation || 0) * Math.PI / 180, cos = Math.cos(r), sin = Math.sin(r);
          const hw = att.width * (att.scaleX == null ? 1 : att.scaleX) / 2;
          const hh = att.height * (att.scaleY == null ? 1 : att.scaleY) / 2;
          const corners = [-hw, -hh, -hw, hh, hw, hh, hw, -hh];
          for (let i = 0; i < 8; i += 2) {
            const lx = corners[i] * cos - corners[i + 1] * sin + (att.x || 0);
            const ly = corners[i] * sin + corners[i + 1] * cos + (att.y || 0);
            wv[i] = lx * m.a + ly * m.c + m.tx;
            wv[i + 1] = lx * m.b + ly * m.d + m.ty;
          }
        }
        g.lineStyle({ width: 1, color: QUAD, alpha: 0.8, native: true });
        g.moveTo(ox + wv[6] * sx, oy + wv[7] * sy);
        for (let i = 0; i < 4; i++) g.lineTo(ox + wv[i * 2] * sx, oy + wv[i * 2 + 1] * sy);
      }
    }
    g.lineStyle(0);
  }

  // Bone overlay (Properties > Bone): every bone as a Spine-style kite from its joint to its
  // tip, zero-length bones as a small ring; `withNames` writes each bone's name at its joint. Drawn in screen space so it stays crisp at any zoom.
  drawBones(spine, withNames = false) {
    const g = this.overlayGfx;
    const sx = spine.scale.x * this.zoom, sy = spine.scale.y * this.zoom;
    const { width, height } = this._viewportSize();
    const ox = spine.position.x * this.zoom + width / 2 + this.panX;
    const oy = spine.position.y * this.zoom + height / 2 + this.panY;
    const FILL = 0xd9d9d9, EDGE = 0x1b1d21;
    for (const bone of spine.skeleton.bones) {
      if (bone.active === false) continue; // 4.x: bone of a skin that is not applied
      // world x axis of the bone: pixi-spine keeps it in bone.matrix (a, b), spine-core in (a, c)
      const pose = poseOf(bone);
      const ax = spine._rt42 ? pose.a : bone.matrix.a;
      const ay = spine._rt42 ? pose.c : bone.matrix.b;
      const x0 = ox + pose.worldX * sx, y0 = oy + pose.worldY * sy;
      const len = bone.data.length || 0;
      const dx = ax * len * sx, dy = ay * len * sy;
      const px = Math.hypot(dx, dy);
      if (px >= 4) {
        const ux = dx / px, uy = dy / px;
        const w = Math.max(1.5, Math.min(5, px * 0.09)); // half width of the kite
        const k = Math.min(px * 0.18, 12);               // where it is widest
        const mx = x0 + ux * k, my = y0 + uy * k;
        g.lineStyle({ width: 1, color: EDGE, alpha: 0.9, alignment: 0.5 });
        g.beginFill(FILL, 0.55);
        g.drawPolygon([x0, y0, mx - uy * w, my + ux * w, x0 + dx, y0 + dy, mx + uy * w, my - ux * w]);
        g.endFill();
      }
      g.lineStyle({ width: 1, color: EDGE, alpha: 0.9, alignment: 0.5 });
      g.beginFill(FILL, 0.9);
      g.drawCircle(x0, y0, px >= 4 ? 2 : 3);
      g.endFill();
      if (withNames) {
        const label = this._takeBoneLabel();
        if (label.text !== bone.data.name) label.text = bone.data.name;
        label.position.set(Math.round(x0 + 5), Math.round(y0 - 15));
      }
    }
  }

  render() {
    this.app.renderer.render(this.app.stage);
  }

  // ---- PNG export ---------------------------------------------------------
  // Renders ONE instance alone, at its own scale, on a transparent background, into an
  // exportW x exportH canvas centred on its root bone. Runs on a throwaway renderer pinned to
  // resolution 1 so the output is exactly the requested pixel size regardless of the display's
  // devicePixelRatio.
  extractInstancePng(spine, exportW, exportH) {
    // Render into an explicit resolution-1 RenderTexture on the EXISTING renderer. Two reasons
    // not to spin up a second PIXI.Renderer: it would need its own WebGL context (browsers cap
    // those), and the skeleton's textures are already uploaded to this one. Going through a
    // RenderTexture also pins the output to exactly exportW x exportH no matter what
    // devicePixelRatio the display reports — extract.canvas() would otherwise multiply by the
    // renderer's own resolution and hand back a 2x image on a retina screen.
    const renderTexture = PIXI.RenderTexture.create({ width: exportW, height: exportH, resolution: 1 });

    const prevParent = spine.parent;
    const prevIndex = prevParent ? prevParent.getChildIndex(spine) : -1;
    const prevPos = { x: spine.position.x, y: spine.position.y };
    const prevScaleY = spine.scale.y;
    const holder = new PIXI.Container();

    try {
      holder.addChild(spine);

      const s = spine.scale.x;
      const bones = spine.skeleton.bones;
      const root = bones.find(b => ((b.data && b.data.name) || '').toLowerCase() === 'root') || bones[0];
      const rx = root ? poseOf(root).worldX : 0;
      const ry = root ? poseOf(root).worldY : 0;
      // Root bone dead centre of the export canvas.
      spine.position.set(exportW / 2 - rx * s, exportH / 2 - ry * spine.scale.y);

      this.app.renderer.render(holder, { renderTexture, clear: true });
      return SpineStage._lightAwarePng(this.app.renderer, renderTexture, exportW, exportH);
    } finally {
      holder.removeChild(spine);
      holder.destroy({ children: false });
      spine.position.set(prevPos.x, prevPos.y);
      spine.scale.y = prevScaleY;
      if (prevParent) {
        prevParent.addChildAt(spine, Math.max(0, Math.min(prevIndex, prevParent.children.length)));
      }
      renderTexture.destroy(true);
    }
  }

  // Additive / screen slots only add colour and never write alpha (see _fixLightBlendAlpha), so
  // over the transparent export background their glow ends up as colour with alpha 0 — and a
  // normal un-premultiply throws it away (sparkles vanished from exported PNGs). Read the raw
  // premultiplied pixels instead and give every pixel alpha = max(alpha, r, g, b): normal pixels
  // are unchanged (premultiplied colour never exceeds alpha), and added light keeps exactly its
  // brightness as coverage, so the PNG over black looks like Spine's additive result.
  static _lightAwarePng(renderer, renderTexture, w, h) {
    const { pixels } = renderer.extract._rawPixels(renderTexture);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(w, h);
    const out = img.data;
    const n = Math.min(out.length, pixels.length);
    for (let i = 0; i < n; i += 4) {
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      const a = Math.max(pixels[i + 3], r, g, b);
      if (a === 0) continue;
      const k = 255 / a;
      out[i] = Math.min(255, Math.round(r * k));
      out[i + 1] = Math.min(255, Math.round(g * k));
      out[i + 2] = Math.min(255, Math.round(b * k));
      out[i + 3] = a;
    }
    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL('image/png');
  }

  // ---- skin helpers ---------------------------------------------------------
  static skinNames(spine) {
    return spine.spineData.skins.map(s => s.name);
  }

  static currentSkin(spine) {
    const skin = spine.skeleton.skin;
    return skin ? skin.name : 'default';
  }

  // Switching skins swaps which attachments the slots point at; setSlotsToSetupPose() is required
  // afterwards or slots whose attachment doesn't exist in the new skin keep showing the old one.
  // update(0) then re-applies the current animation frame on top of the new attachments.
  static setSkin(spine, name) {
    if (spine._rt43) {
      spine.skeleton.setSkin(name);
      spine.skeleton.setupPoseSlots();
    } else {
      spine.skeleton.setSkinByName(name);
      spine.skeleton.setSlotsToSetupPose();
    }
    spine.update(0);
  }

  // ---- animation helpers (thin wrappers over AnimationState) --------------
  static animationNames(spine) {
    return spine.spineData.animations.map(a => a.name);
  }

  static animationDuration(spine, name) {
    const target = name || SpineStage.currentAnimation(spine);
    const anim = spine.spineData.animations.find(a => a.name === target);
    return anim ? anim.duration : 0;
  }

  static currentAnimation(spine) {
    const entry = spine.state.tracks[0];
    return entry && entry.animation ? entry.animation.name : null;
  }

  static play(spine, name) {
    spine.state.setAnimation(0, name, true); // animations always loop, per spec
    spine.update(0);
  }

  static currentTime(spine) {
    const entry = spine.state.tracks[0];
    if (!entry || !entry.animation) return 0;
    const dur = entry.animation.duration;
    return dur > 0 ? entry.trackTime % dur : entry.trackTime;
  }

  // `physicsDt` (4.2 only): seconds of playback this seek stands for. The Sequencer poses its
  // layers by time every frame, so while it plays it passes the frame's dt and physics keeps
  // simulating; a plain seek (scrub, first / last frame) leaves it 0 and physics is reset.
  static seek(spine, time, physicsDt = 0) {
    const entry = spine.state.tracks[0];
    if (!entry || !entry.animation) return;
    entry.trackTime = Math.max(0, Math.min(time, entry.animation.duration));
    SpineStage._applyPose(spine, physicsDt);
  }

  // Push the AnimationState's current times into the skeleton and the display object.
  // 4.2 physics is a simulation over time: with physicsDt > 0 it advances by that much, otherwise
  // the simulated bones are put back on the animated pose so nothing is left swinging from where
  // the playhead used to be.
  static _applyPose(spine, physicsDt = 0) {
    if (!spine._rt42) { spine.update(0); return; }
    const { Physics } = spine._rt43 ? S43 : S42;
    spine.update(0);
    if (physicsDt > 0) {
      spine.skeleton.update(physicsDt);
      spine.skeleton.updateWorldTransform(Physics.update);
    } else {
      spine.skeleton.updateWorldTransform(Physics.reset);
    }
  }

  static advance(spine, dt) {
    spine.update(dt);
  }

  // ---- Mixer crossfade -----------------------------------------------------
  // Drives AnimationState's own built-in single-track crossfade (TrackEntry.mixingFrom) instead
  // of posing the skeleton by hand: `current` = animB (the entry being mixed IN), with
  // `current.mixingFrom` = animA (the entry being mixed OUT). AnimationState already knows, per
  // bone property, whether that property belongs only to A, only to B, or both (`timelineMode`) and
  // falls each "unique" property back to the bind pose as the mix progresses — the naive
  // hand-rolled version (`Animation.apply()` called twice with no AnimationState involved) got this
  // wrong for every bone A sets that B doesn't touch (they kept A's leftover pose forever instead of
  // resting at bind pose), which is what made whole limbs look stuck through the overlap. Normally
  // `TrackEntry.mixTime` advances on its own forward-only timer via `state.update(dt)`; here it's
  // pointed at an arbitrary `alpha` directly instead, so arbitrary scrubbing works.
  // `alpha` is clamped strictly inside (0, 1): AnimationState auto-disposes `mixingFrom` the instant
  // `mixTime` reaches `mixDuration`, which — if hit while still scrubbing — would silently drop the
  // A side and start reading as pure B one frame early.
  // Crucially this calls the *real* `spine.update(0)` (not just `skeleton.updateWorldTransform()`),
  // which is what actually pushes the computed bone pose into the PIXI slot sprites
  // (`spine.slotContainers`) — skipping that step was the direct cause of the reported freeze: the
  // skeleton's internal pose was updating correctly every frame, but nothing pushed it to what PIXI
  // actually draws, so the last frame drawn before entering the overlap stayed on screen the whole
  // time.
  static playBlend(spine, animNameA, timeA, animNameB, timeB, alpha, physicsDt = 0) {
    const state = spine.state;
    const EPS = 0.001;
    let cur = state.tracks[0];
    const needsSetup = !cur || !cur.mixingFrom
      || cur.mixingFrom.animation.name !== animNameA
      || cur.animation.name !== animNameB;
    if (needsSetup) {
      state.data.setMix(animNameA, animNameB, 1);
      state.setAnimation(0, animNameA, true);
      spine.update(0); // must apply once before chaining B, else setAnimation() has nothing to mix from
      cur = state.setAnimation(0, animNameB, true);
    }
    const a = Math.max(EPS, Math.min(1 - EPS, alpha));
    cur.alpha = 1;
    cur.trackTime = Math.max(0, timeB);
    cur.mixTime = a * cur.mixDuration;
    if (cur.mixingFrom) {
      cur.mixingFrom.alpha = 1;
      cur.mixingFrom.trackTime = Math.max(0, timeA);
    }
    SpineStage._applyPose(spine, physicsDt);
  }
}

module.exports = { SpineStage, toAssetUrl, PIXI };
