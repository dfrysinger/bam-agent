// 3D Slice Engine — binary toolpath decoder, custom instanced bead shaders, chunked
// shell/interior instancing, brick-mask region patching, raw active-layer patching,
// seam markers, lint finding outlines, minimap painting, and heatmap color modes.

import * as THREE from 'three';
import { reportTelemetry, setTelemetryBreadcrumb } from '../telemetry.js';
import {
  heatRgb,
  pointToSegDistSq2D,
  makeBeadGeometry,
  makeLeanBeadGeometry,
  makeJointCapGeometry,
  _MITER_OPEN_I8,
  _MITER_COS_LIMIT,
  _featHyBias,
  computeLayerMitersFromCoords,
} from './bead_geometry.js';

export const sliceEngineMethods = {
  _disposeSlice3DMeshes() {
    if (!this.slice3d) return;
    const s = this.slice3d;
    for (const ch of (s.shellChunks || [])) ch.mesh?.geometry?.dispose();
    for (const ch of (s.interiorChunks || [])) ch.mesh?.geometry?.dispose();
    s.shellMat?.dispose();
    s.interiorMat?.dispose();
    s.patchMaskTex?.dispose();
    if (s.hiResPatch) {
      s.hiResPatch.mesh?.geometry?.dispose();
      s.hiResPatch.mesh?.material?.dispose();
    }
    if (s.belowGeo) s.belowGeo.dispose();
    if (s.baseBelowGeo && s.baseBelowGeo !== s.belowGeo) s.baseBelowGeo.dispose();
    if (s.topMesh) {
      s.topMesh.geometry?.dispose();
      s.topMesh.material?.dispose();
      s.topMesh.dispose?.();
    }
    if (s.topJointMesh) {
      s.topJointMesh.geometry?.dispose();
      s.topJointMesh.material?.dispose();
      s.topJointMesh.dispose?.();
    }
    if (s.seamMesh) {
      s.seamMesh.geometry?.dispose();
      s.seamMesh.material?.dispose();
      s.seamMesh.dispose?.();
    }
    if (s.topSeamMesh) {
      s.topSeamMesh.material?.dispose();
      s.topSeamMesh.dispose?.();
    }
  },

  clearSlice3D({ keepViewMode = false } = {}) {
    this._disposeSlice3DMeshes();
    this.slice3dGroup.clear();
    this.slice3d = null;
    this._nozzlePoseOverride = null;
    this.highlightedFinding = null;
    this._clearFindingOutline();
    this.slice3dGroup.visible = false;
    this.nozzleGroup.visible = false;
    if (this._transitionTrail) this._transitionTrail.visible = false;
    if (this._amsStations) this._amsStations.visible = false;
    if (keepViewMode) {
      this.markDirty(2);
    } else {
      this.setView3DMode('model');
    }
  },

  loadSlice3D(arrayBuffer, { skipFit = false } = {}) {
    const _loadT0 = performance.now();
    this._disposeSlice3DMeshes();
    this.slice3dGroup.clear();
    this.slice3d = null;
    this._nozzlePoseOverride = null;

    const dv = new DataView(arrayBuffer);
    const hdrLen = dv.getUint32(0, true);
    const hdrText = new TextDecoder().decode(new Uint8Array(arrayBuffer, 4, hdrLen));
    const hdr = JSON.parse(hdrText);
    const n = hdr.seg_total || 0;
    const seamN = hdr.seam_total || 0;
    const isI16Coords = (hdr.coords_fmt === 'i16_001');
    const coordScale = isI16Coords ? 0.01 : 0;
    const coordOx = isI16Coords ? ((hdr.coord_origin && hdr.coord_origin[0]) || 0) : 0;
    const coordOy = isI16Coords ? ((hdr.coord_origin && hdr.coord_origin[1]) || 0) : 0;
    const offCoords = 4 + hdrLen;
    const offAttrs = offCoords + n * (isI16Coords ? 8 : 16);
    const offDims = offAttrs + n * 4;
    const offEnv = offDims + n * 4;
    const offSeams = offEnv + n * 4;
    const coords = isI16Coords
      ? new Int16Array(arrayBuffer, offCoords, n * 4)
      : new Float32Array(arrayBuffer, offCoords, n * 4);
    const attrs = new Uint8Array(arrayBuffer, offAttrs, n * 4);
    const dims = new Uint16Array(arrayBuffer, offDims, n * 2);
    const env = new Uint16Array(arrayBuffer, offEnv, n * 2);
    const seams = seamN > 0 ? new Float32Array(arrayBuffer, offSeams, seamN * 4) : new Float32Array(0);

    const estVramMb = Math.round(((n * 20) + (seamN * 80)) / (1024 * 1024) * 10) / 10;
    setTelemetryBreadcrumb({
      phase: 'load_slice_3d',
      segs: n,
      layers: hdr.layers?.length || 0,
      est_vram_mb: estVramMb,
    }, { forcePersist: true });

    if (this.buildPlateMode) {
      this.originOffset = { cx: 128.0, cy: 128.0, cz: 0.0 };
    } else if (this.partMeshes.size === 0 && hdr.bbox) {
      this.originOffset = {
        cx: (hdr.bbox[0] + hdr.bbox[2]) * 0.5,
        cy: (hdr.bbox[1] + hdr.bbox[3]) * 0.5,
        cz: 0,
      };
    }
    const { cx, cy, cz } = this.originOffset;
    const al = hdr.align_offset || [0, 0];
    this.sliceAlign = { dx: al[0] || 0, dy: al[1] || 0 };
    const adx = this.sliceAlign.dx;
    const ady = this.sliceAlign.dy;

    const isMob = typeof window !== 'undefined' && window.innerWidth <= 900;
    // Mitered closed prism geometry (20 verts / 12 tris) for BOTH base stack and hiResPatch:
    // adjacent segments weld vertex-for-vertex along their exact half-angle bisector -> zero cracks,
    // zero separate rounded caps, zero cutaway blobs, and ~2.2x fewer hiResPatch triangles on mobile!
    const fastBeadGeo = makeLeanBeadGeometry(THREE);
    const baseBelowGeo = fastBeadGeo;
    const beadGeo = makeBeadGeometry(THREE);
    const jointGeo = makeJointCapGeometry(THREE, 24);

    // Classify interior-only features (buried inside solid shells when >2..3 layers away from cut planes).
    // Note: Gap infill is intentionally excluded because slicers place it on exposed Top/Bottom surfaces too!
    const interiorFeatSet = new Set();
    (hdr.feat_names || []).forEach((nm, fi) => {
      const low = String(nm || '').toLowerCase();
      if (low.includes('inner wall') || low.includes('sparse infill') || low.includes('internal solid')) {
        interiorFeatSet.add(fi);
      }
    });

    // Reusable 64x64 RGBA DataTexture packing 16x16x16=4096 3D brick mask bytes (0=base, 128=shell, 255=shell+int)
    const patchMaskData = new Uint8Array(64 * 64 * 4);
    const patchMaskTex = new THREE.DataTexture(patchMaskData, 64, 64, THREE.RGBAFormat, THREE.UnsignedByteType);
    patchMaskTex.minFilter = THREE.NearestFilter;
    patchMaskTex.magFilter = THREE.NearestFilter;
    patchMaskTex.generateMipmaps = false;
    patchMaskTex.flipY = false;
    patchMaskTex.needsUpdate = true;

    // Shared dual-handle range + uncut-interior + zoom-patch 3D brick mask exclusion uniforms
    const sliceCutUniforms = {
      uMinLayer: { value: 0.0 },
      uMaxLayer: { value: Math.max(0, (hdr.layers?.length || 1) - 1) },
      uPatchTopInclusive: { value: 0.0 },
      uIsCut: { value: hdr.has_open_shell ? 1.0 : 0.0 },
      uPatchActive: { value: 0.0 },
      uPatchUseMask: { value: 0.0 },
      uPatchMaskTex: { value: patchMaskTex },
      uPatchCadOffset: { value: new THREE.Vector3(cx - adx, cy - ady, cz) },
      uPatchGridMin: { value: new THREE.Vector3(0, 0, 0) },
      uPatchGridInv: { value: new THREE.Vector3(1, 1, 1) },
      uTotalLayers: { value: Math.max(1, hdr.layers?.length || 1) },
      uPatchBox: { value: new THREE.Vector4(0, 0, 0, 0) },
      uPatchLayers: { value: new THREE.Vector2(0, 0) },
      uProjScaleY: { value: 900.0 },
      uCutNear: { value: (this.camera?.near || 3.0) + 0.65 },
    };

    const makeCompactBeadMat = (isInterior, isPatch = false) => {
      const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true });
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uMinLayer = sliceCutUniforms.uMinLayer;
        shader.uniforms.uMaxLayer = sliceCutUniforms.uMaxLayer;
        shader.uniforms.uPatchTopInclusive = sliceCutUniforms.uPatchTopInclusive;
        shader.uniforms.uIsCut = sliceCutUniforms.uIsCut;
        shader.uniforms.uInteriorBand = { value: isInterior ? 1.0 : 0.0 };
        shader.uniforms.uUsePatchMask = { value: isPatch ? 0.0 : 1.0 };
        shader.uniforms.uPatchActive = sliceCutUniforms.uPatchActive;
        shader.uniforms.uPatchUseMask = sliceCutUniforms.uPatchUseMask;
        shader.uniforms.uPatchMaskTex = sliceCutUniforms.uPatchMaskTex;
        shader.uniforms.uPatchCadOffset = sliceCutUniforms.uPatchCadOffset;
        shader.uniforms.uPatchGridMin = sliceCutUniforms.uPatchGridMin;
        shader.uniforms.uPatchGridInv = sliceCutUniforms.uPatchGridInv;
        shader.uniforms.uTotalLayers = sliceCutUniforms.uTotalLayers;
        shader.uniforms.uPatchBox = sliceCutUniforms.uPatchBox;
        shader.uniforms.uPatchLayers = sliceCutUniforms.uPatchLayers;
        shader.uniforms.uProjScaleY = sliceCutUniforms.uProjScaleY;
        shader.uniforms.uCutNear = sliceCutUniforms.uCutNear;
        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            `#include <common>
            attribute vec4 aSeg0;
            attribute vec4 aSeg1;
            attribute vec4 aCol;
            attribute vec2 aMiter;
            attribute float aCapX;
            uniform float uMinLayer;
            uniform float uMaxLayer;
            uniform float uPatchTopInclusive;
            uniform float uIsCut;
            uniform float uInteriorBand;
            uniform float uUsePatchMask;
            uniform float uPatchActive;
            uniform float uPatchUseMask;
            uniform sampler2D uPatchMaskTex;
            uniform vec3 uPatchCadOffset;
            uniform vec3 uPatchGridMin;
            uniform vec3 uPatchGridInv;
            uniform float uTotalLayers;
            uniform vec4 uPatchBox;
            uniform vec2 uPatchLayers;
            uniform float uProjScaleY;
            uniform float uCutNear;
            float _bamMaskAt(vec2 wxz, float bz) {
              vec2 cp = vec2(wxz.x + uPatchCadOffset.x, uPatchCadOffset.y - wxz.y);
              vec2 gxy = clamp(floor((cp - uPatchGridMin.xy) * uPatchGridInv.xy), vec2(0.0), vec2(15.0));
              float bid = bz * 256.0 + gxy.y * 16.0 + gxy.x;
              float tx = mod(bid, 64.0);
              float ty = floor(bid / 64.0);
              return texture2D(uPatchMaskTex, vec2((tx + 0.5) / 64.0, (ty + 0.5) / 64.0)).r;
            }`
          )
          .replace(
            '#include <color_vertex>',
            `#include <color_vertex>
            float _li = aSeg1.w;
            bool _bamCulled = (_li < uMinLayer) || (_li >= (uMaxLayer + uPatchTopInclusive));
            if (!_bamCulled && uInteriorBand > 0.5 && uIsCut < 0.5) {
              // Uncut full model: cull buried interior > 2 layers (keep bottom 0..2 for underside inspection).
              // Whenever sliced open or 0-shell (uIsCut > 0.5), ALL interior layers render cleanly!
              _bamCulled = (_li > 2.0);
            }
            float _seg0Scale = (uUsePatchMask < 0.5) ? 1.0 : 0.01;
            vec2 _p0 = aSeg0.xy * _seg0Scale;
            vec2 _p1 = aSeg0.zw * _seg0Scale;
            vec2 _midXZ = (_p0 + _p1) * 0.5;
            float _yMid = aSeg1.x * 0.01;
            float _segW = max(0.05, aSeg1.y * 0.005);
            float _segHy = max(0.01, aSeg1.z * 0.005);
            bool _open0 = (aMiter.x > 0.992);
            bool _open1 = (aMiter.y > 0.992);
            float _m0 = _open0 ? 0.0 : (aMiter.x * 3.048);
            float _m1 = _open1 ? 0.0 : (aMiter.y * 3.048);
            float _beadFade = 1.0;
            float _cutSide = 0.0;
            bool _isCutFace = false;
            float _d0 = 0.0;
            float _d1 = 0.0;
            bool _cut0 = false;
            bool _cut1 = false;
            if (!_bamCulled && uUsePatchMask > 0.5 && uPatchActive > 0.5 && _li >= uPatchLayers.x && _li <= uPatchLayers.y) {
              if (_midXZ.x >= uPatchBox.x && _midXZ.x <= uPatchBox.z && _midXZ.y >= uPatchBox.y && _midXZ.y <= uPatchBox.w) {
                if (uPatchUseMask > 0.5) {
                  // Evaluate 3D brick mask BEFORE cutaway trimming (matching server midpoint indexing):
                  //  - All 3 points patched -> cull completely.
                  //  - Midpoint unpatched -> hiResPatch does not own this segment -> keep intact (no floating top layers!).
                  //  - Midpoint patched, one endpoint in unpatched brick -> clip away the patched half right at
                  //    the brick boundary (5-step bisection) so coarse base chords NEVER poke through smooth
                  //    hiResPatch curves while unpatched boundary stubs stay 100% hole-free!
                  float _bz = min(15.0, floor((_li * 16.0 + 0.001) / max(1.0, uTotalLayers)));
                  float _thr = (uInteriorBand < 0.5) ? 0.25 : 0.75;
                  bool _mpMid = (_bamMaskAt(_midXZ, _bz) > _thr);
                  bool _mp0 = (_bamMaskAt(_p0, _bz) > _thr);
                  bool _mp1 = (_bamMaskAt(_p1, _bz) > _thr);
                  if (_mpMid) {
                    if (_mp0 && _mp1) {
                      _bamCulled = true;
                    } else if (_mp0 && !_mp1) {
                      float _lo = 0.5, _hi = 1.0;
                      for (int _bi = 0; _bi < 5; _bi++) {
                        float _tm = 0.5 * (_lo + _hi);
                        if (_bamMaskAt(mix(_p0, _p1, _tm), _bz) > _thr) _lo = _tm; else _hi = _tm;
                      }
                      _p0 = mix(_p0, _p1, _hi);
                      _midXZ = (_p0 + _p1) * 0.5;
                      _open0 = true; _m0 = 0.0;
                    } else if (!_mp0 && _mp1) {
                      float _lo = 0.0, _hi = 0.5;
                      for (int _bi = 0; _bi < 5; _bi++) {
                        float _tm = 0.5 * (_lo + _hi);
                        if (_bamMaskAt(mix(_p0, _p1, _tm), _bz) > _thr) _hi = _tm; else _lo = _tm;
                      }
                      _p1 = mix(_p0, _p1, _lo);
                      _midXZ = (_p0 + _p1) * 0.5;
                      _open1 = true; _m1 = 0.0;
                    }
                  } else if (uInteriorBand < 0.5) {
                    // For curved shell walls whose midpoint sits just outside a patched brick, also clip any
                    // endpoint poking into the patched brick so coarse chords never bleed through concave walls!
                    if (_mp0 && !_mp1) {
                      float _lo = 0.0, _hi = 0.5;
                      for (int _bi = 0; _bi < 5; _bi++) {
                        float _tm = 0.5 * (_lo + _hi);
                        if (_bamMaskAt(mix(_p0, _p1, _tm), _bz) > _thr) _lo = _tm; else _hi = _tm;
                      }
                      _p0 = mix(_p0, _p1, _hi);
                      _midXZ = (_p0 + _p1) * 0.5;
                      _open0 = true; _m0 = 0.0;
                    } else if (!_mp0 && _mp1) {
                      float _lo = 0.5, _hi = 1.0;
                      for (int _bi = 0; _bi < 5; _bi++) {
                        float _tm = 0.5 * (_lo + _hi);
                        if (_bamMaskAt(mix(_p0, _p1, _tm), _bz) > _thr) _hi = _tm; else _lo = _tm;
                      }
                      _p1 = mix(_p0, _p1, _lo);
                      _midXZ = (_p0 + _p1) * 0.5;
                      _open1 = true; _m1 = 0.0;
                    }
                  }
                } else {
                  _bamCulled = true;
                }
              }
            }
            if (!_bamCulled) {
              // 1. Exact synchronized shared-vertex cutaway handoff:
              //    Both neighbors sharing vertex V evaluate the EXACT SAME depth threshold
              //    T(V) = uCutNear + 0.5*|m_V|*w + 0.025 (zero angle mismatch -> zero seam cracks!).
              //    The front neighbor drops iff its far end V satisfies d(V) <= T(V), and the back
              //    neighbor reconstructs the front neighbor's exact direction from (u, perp, m_V)
              //    to flip to a crisp flat cut at the exact same float instant (while keeping crests welded!).
              _d0 = -(modelViewMatrix[0].z * _p0.x + modelViewMatrix[1].z * _yMid + modelViewMatrix[2].z * _p0.y + modelViewMatrix[3].z);
              _d1 = -(modelViewMatrix[0].z * _p1.x + modelViewMatrix[1].z * _yMid + modelViewMatrix[2].z * _p1.y + modelViewMatrix[3].z);
              float _t0 = uCutNear + (_open0 ? 0.020 : (0.50 * abs(_m0) * _segW + 0.025));
              float _t1 = uCutNear + (_open1 ? 0.020 : (0.50 * abs(_m1) * _segW + 0.025));
              if (_d0 <= _d1) {
                if (_d1 <= _t1) {
                  _bamCulled = true;
                } else if (_d0 < uCutNear) {
                  float _tCut = clamp((uCutNear - _d0) / max(1e-4, _d1 - _d0), 0.0, 0.995);
                  _p0 = mix(_p0, _p1, _tCut);
                  _d0 = uCutNear;
                  _midXZ = (_p0 + _p1) * 0.5;
                  _cut0 = true;
                } else if (_d0 <= _t0 && !_open0) {
                  vec2 _du = normalize(_p1 - _p0);
                  vec2 _dp = vec2(-_du.y, _du.x);
                  float _inv = 1.0 / (1.0 + _m0 * _m0);
                  vec2 _uPrev = ((1.0 - _m0 * _m0) * _inv) * _du - ((2.0 * _m0) * _inv) * _dp;
                  vec2 _camFwdXZ = vec2(-modelViewMatrix[0].z, -modelViewMatrix[2].z);
                  if (dot(-_uPrev, _camFwdXZ) <= 0.0) _cut0 = true;
                }
              } else {
                if (_d0 <= _t0) {
                  _bamCulled = true;
                } else if (_d1 < uCutNear) {
                  float _tCut = clamp((uCutNear - _d1) / max(1e-4, _d0 - _d1), 0.0, 0.995);
                  _p1 = mix(_p1, _p0, _tCut);
                  _d1 = uCutNear;
                  _midXZ = (_p0 + _p1) * 0.5;
                  _cut1 = true;
                } else if (_d1 <= _t1 && !_open1) {
                  vec2 _du = normalize(_p1 - _p0);
                  vec2 _dp = vec2(-_du.y, _du.x);
                  float _inv = 1.0 / (1.0 + _m1 * _m1);
                  vec2 _uNext = ((1.0 - _m1 * _m1) * _inv) * _du - ((2.0 * _m1) * _inv) * _dp;
                  vec2 _camFwdXZ = vec2(-modelViewMatrix[0].z, -modelViewMatrix[2].z);
                  if (dot(_uNext, _camFwdXZ) <= 0.0) _cut1 = true;
                }
              }
            }
            if (!_bamCulled) {
              if (_cut0) _m0 = 0.0;
              if (_cut1) _m1 = 0.0;
              // Hide internal end-cap triangles at intact welded joints so they never poke through concave seams!
              if ((aCapX < 0.0 && !_cut0 && !_open0) || (aCapX > 0.0 && !_cut1 && !_open1)) {
                _bamCulled = true;
              }
            }
            if (!_bamCulled) {
              _isCutFace = (_cut0 && aCapX < 0.0) || (_cut1 && aCapX > 0.0);
              _cutSide = (aCapX < 0.0) ? -1.0 : 1.0;
              float _viewDepth = (_d0 + _d1) * 0.5;
              float _pxPerBead = (_segHy / max(1.0, _viewDepth)) * uProjScaleY;
              // Distance-based bead mipmapping: keep full crisp groove AO close up (>=3.6 px/bead),
              // smoothly flatten sub-pixel dark weld valleys below Nyquist (<=1.2 px/bead) to suppress moire!
              _beadFade = smoothstep(1.2, 3.6, _pxPerBead);
              vColor.rgb = _isCutFace
                ? (aCol.rgb * 0.72)
                : (mix(vec3(0.74), vColor.rgb, _beadFade) * aCol.rgb);
            }`
          )
          .replace(
            '#include <beginnormal_vertex>',
            `vec2 _u = vec2(1.0, 0.0);
            vec2 _perp = vec2(0.0, 1.0);
            float _segLen = 0.001;
            vec3 objectNormal = vec3(0.0, 1.0, 0.0);
            if (!_bamCulled) {
              vec2 _d = _p1 - _p0;
              _segLen = max(0.001, length(_d));
              _u = _d / _segLen;
              _perp = vec2(-_u.y, _u.x);
              if (_isCutFace) {
                objectNormal = vec3(_u.x * _cutSide, 0.0, _u.y * _cutSide);
              } else {
                // Branchless high-frequency bead-groove normal softening below Nyquist (zero warp divergence!)
                vec3 _softN = normal;
                float _isTop = step(0.5, normal.y);
                float _isSide = (1.0 - _isTop) * step(-0.1, normal.y) * step(0.2, abs(normal.z));
                _softN.z = mix(_softN.z, mix(normal.z * 0.35, normal.z, _beadFade), _isTop);
                _softN.y = mix(_softN.y, mix(0.38, normal.y, _beadFade), _isSide);
                objectNormal = normalize(vec3(
                  _u.x * _softN.x + _perp.x * _softN.z,
                  _softN.y,
                  _u.y * _softN.x + _perp.y * _softN.z
                ));
              }
            }`
          )
          .replace(
            '#include <begin_vertex>',
            `vec3 transformed = vec3(0.0);
            if (!_bamCulled) {
              float _ly = position.y * _segHy;
              float _lz = position.z * _segW;
              float _weldOv = (uUsePatchMask < 0.5) ? 0.004 : 0.010;
              float _ov0 = (!_cut0 && !_open0) ? -_weldOv : 0.0;
              float _ov1 = (!_cut1 && !_open1) ?  _weldOv : 0.0;
              float _x0 = -0.5 * _segLen + _m0 * _lz;
              float _x1 =  0.5 * _segLen + _m1 * _lz;
              // Clamp ONLY the retracting concave inner side when short segments cross over —
              // keeps outer convex miter 100% vertex-welded (zero cracks!) while preventing bow-tie inversion!
              if (_x0 > _x1) {
                float _xm = 0.5 * (_x0 + _x1);
                _x0 = _xm - 0.0005;
                _x1 = _xm + 0.0005;
              }
              float _lx = (position.x < 0.0) ? (_x0 + _ov0) : (_x1 + _ov1);
              transformed = vec3(
                _midXZ.x + _u.x * _lx + _perp.x * _lz,
                _yMid + _ly,
                _midXZ.y + _u.y * _lx + _perp.y * _lz
              );
            }`
          )
          .replace(
            '#include <project_vertex>',
            `#include <project_vertex>
            if (_bamCulled) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }`
          );
      };
      mat.customProgramCacheKey = () => (isPatch ? 'compact-bead-patch-v29' : (isInterior ? 'compact-bead-int-v29' : 'compact-bead-shell-v29'));
      return mat;
    };

    // 3D spatial frustum chunking (4x4x4 bricks for tall heavy models): skips off-screen XY AND upper/lower Z slabs!
    const nLayers = hdr.layers.length;
    const gridXY = n >= 80000 ? 4 : 1;
    const gridZ = (gridXY > 1 && nLayers >= 160 && n >= 200000) ? 4 : ((gridXY > 1 && nLayers >= 80) ? 2 : 1);
    const nCellsXY = gridXY * gridXY;
    const nCells = nCellsXY * gridZ;
    const slabMinLi = new Int32Array(gridZ).fill(nLayers);
    const slabMaxLi = new Int32Array(gridZ).fill(-1);
    const liToSlab = new Uint8Array(Math.max(1, nLayers));
    for (let li = 0; li < nLayers; li++) {
      const gz = Math.min(gridZ - 1, Math.floor((li * gridZ) / Math.max(1, nLayers)));
      liToSlab[li] = gz;
      if (li < slabMinLi[gz]) slabMinLi[gz] = li;
      if (li > slabMaxLi[gz]) slabMaxLi[gz] = li;
    }
    const bb = hdr.bbox || [0, 0, 256, 256];
    const gridMinX = (bb[0] + adx) - cx;
    const gridMaxX = (bb[2] + adx) - cx;
    const gridMinZ = -((bb[3] + ady) - cy);
    const gridMaxZ = -((bb[1] + ady) - cy);
    const invSpanX = gridXY / Math.max(1.0, gridMaxX - gridMinX);
    const invSpanZ = gridXY / Math.max(1.0, gridMaxZ - gridMinZ);
    const cellOf = (mx, mz, gz) => {
      if (gridXY === 1) return 0;
      const gx = Math.max(0, Math.min(gridXY - 1, Math.floor((mx - gridMinX) * invSpanX)));
      const gy = Math.max(0, Math.min(gridXY - 1, Math.floor((mz - gridMinZ) * invSpanZ)));
      return (gz * nCellsXY) + (gy * gridXY) + gx;
    };

    // Pass 1: count segments per 3D brick (shell vs interior) + max active-layer segment count
    let maxLaySegs = 1;
    let maxLaySeams = 1;
    let shellCount = 0;
    let interiorCount = 0;
    const shellCellCounts = new Uint32Array(nCells);
    const intCellCounts = new Uint32Array(nCells);
    for (let li = 0; li < nLayers; li++) {
      const lay = hdr.layers[li];
      const cnt = Math.max(0, lay.count || 0);
      const rawCnt = Math.max(cnt, lay.raw_count || 0);
      if (rawCnt > maxLaySegs) maxLaySegs = rawCnt;
      if ((lay.seam_count || 0) > maxLaySeams) maxLaySeams = lay.seam_count;
      const gz = liToSlab[li];
      const start = lay.start;
      for (let si = 0; si < cnt; si++) {
        const i = start + si;
        const c4 = i * 4;
        const cx0 = coordScale ? (coordOx + coords[c4] * coordScale) : coords[c4];
        const cy0 = coordScale ? (coordOy + coords[c4 + 1] * coordScale) : coords[c4 + 1];
        const cx1 = coordScale ? (coordOx + coords[c4 + 2] * coordScale) : coords[c4 + 2];
        const cy1 = coordScale ? (coordOy + coords[c4 + 3] * coordScale) : coords[c4 + 3];
        const mx = (((cx0 + cx1) * 0.5) + adx) - cx;
        const mz = -((((cy0 + cy1) * 0.5) + ady) - cy);
        const cell = cellOf(mx, mz, gz);
        const fi = attrs[c4];
        if (interiorFeatSet.has(fi)) {
          intCellCounts[cell] += 1;
          interiorCount += 1;
        } else {
          shellCellCounts[cell] += 1;
          shellCount += 1;
        }
      }
    }

    const allocCells = (counts) => {
      const out = new Array(nCells);
      for (let c = 0; c < nCells; c++) {
        const cnt = counts[c];
        if (cnt <= 0) { out[c] = null; continue; }
        const gz = Math.floor(c / nCellsXY);
        const minLi = slabMinLi[gz];
        const maxLi = Math.max(minLi, slabMaxLi[gz]);
        out[c] = {
          count: cnt,
          cur: 0,
          minLi,
          maxLi,
          seg0: new Int16Array(cnt * 4),
          seg1: new Int16Array(cnt * 4),
          miter: new Int8Array(cnt * 2),
          col: new Uint8Array(cnt * 4),
          srcIdx: new Uint32Array(cnt),
          layerEnd: new Uint32Array(maxLi - minLi + 1),
          minX: Infinity, maxX: -Infinity,
          minY: Infinity, maxY: -Infinity,
          minZ: Infinity, maxZ: -Infinity,
        };
      }
      return out;
    };
    const shellCells = allocCells(shellCellCounts);
    const intCells = allocCells(intCellCounts);

    const clampI16 = (v) => (v < -32767 ? -32767 : (v > 32767 ? 32767 : (v | 0)));
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let tmpCap = Math.max(64, maxLaySegs);
    let lx0 = new Float32Array(tmpCap), lz0 = new Float32Array(tmpCap);
    let lx1 = new Float32Array(tmpCap), lz1 = new Float32Array(tmpCap);
    let lyM = new Float32Array(tmpCap), lMit = new Int8Array(tmpCap * 2);
    for (let li = 0; li < nLayers; li++) {
      const lay = hdr.layers[li];
      const cnt = Math.max(0, lay.count || 0);
      const layH = lay.height || 0.2;
      const gz = liToSlab[li];
      const start = lay.start;
      if (cnt > tmpCap) {
        tmpCap = cnt;
        lx0 = new Float32Array(tmpCap); lz0 = new Float32Array(tmpCap);
        lx1 = new Float32Array(tmpCap); lz1 = new Float32Array(tmpCap);
        lyM = new Float32Array(tmpCap); lMit = new Int8Array(tmpCap * 2);
      }
      for (let si = 0; si < cnt; si++) {
        const i = start + si;
        const c4 = i * 4;
        const rx0 = coordScale ? (coordOx + coords[c4] * coordScale) : coords[c4];
        const ry0 = coordScale ? (coordOy + coords[c4 + 1] * coordScale) : coords[c4 + 1];
        const rx1 = coordScale ? (coordOx + coords[c4 + 2] * coordScale) : coords[c4 + 2];
        const ry1 = coordScale ? (coordOy + coords[c4 + 3] * coordScale) : coords[c4 + 3];
        lx0[si] = (rx0 + adx) - cx;
        lz0[si] = -((ry0 + ady) - cy);
        lx1[si] = (rx1 + adx) - cx;
        lz1[si] = -((ry1 + ady) - cy);
        const d2 = i * 2;
        const isScarfFloor = (dims[d2] & 0x8000) !== 0;
        const hRaw = dims[d2 + 1] || 40;
        const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
        const zOff = ((hRaw >> 8) & 0xff) / 200.0;
        const segZTop = lay.z - zOff;
        lyM[si] = isScarfFloor ? ((segZTop - layH) + physH * 0.5) - cz : (segZTop - physH * 0.5) - cz;
      }
      computeLayerMitersFromCoords(lx0, lz0, lx1, lz1, lyM, cnt, lMit);
      for (let si = 0; si < cnt; si++) {
        const i = start + si;
        const c4 = i * 4;
        const x0 = lx0[si], z0 = lz0[si], x1 = lx1[si], z1 = lz1[si];
        const yMid = lyM[si];
        const d2 = i * 2;
        const isScarfFloor = (dims[d2] & 0x8000) !== 0;
        const isScarfTop = (dims[d2] & 0x4000) !== 0;
        const isScarfAny = isScarfFloor || isScarfTop;
        const w = Math.max(0.15, (dims[d2] & 0x3fff) / 100.0);
        const hRaw = dims[d2 + 1] || 40;
        const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
        const fi = attrs[c4];
        const hy = Math.max(0.01, (isScarfAny ? (physH * 0.96) : (physH * 1.02)) + _featHyBias(fi));
        const mx = (x0 + x1) * 0.5;
        const mz = (z0 + z1) * 0.5;
        if (mx < minX) minX = mx; if (mx > maxX) maxX = mx;
        if (yMid < minY) minY = yMid; if (yMid > maxY) maxY = yMid;
        if (mz < minZ) minZ = mz; if (mz > maxZ) maxZ = mz;

        const isInt = interiorFeatSet.has(fi);
        const cell = cellOf(mx, mz, gz);
        const bucket = isInt ? intCells[cell] : shellCells[cell];
        const k = bucket.cur;
        const o4 = k * 4;
        bucket.seg0[o4 + 0] = clampI16(Math.round(x0 * 100));
        bucket.seg0[o4 + 1] = clampI16(Math.round(z0 * 100));
        bucket.seg0[o4 + 2] = clampI16(Math.round(x1 * 100));
        bucket.seg0[o4 + 3] = clampI16(Math.round(z1 * 100));
        bucket.seg1[o4 + 0] = clampI16(Math.round(yMid * 100));
        bucket.seg1[o4 + 1] = clampI16(Math.round(w * 200));
        bucket.seg1[o4 + 2] = clampI16(Math.round(hy * 200));
        bucket.seg1[o4 + 3] = clampI16(li);
        bucket.miter[k * 2 + 0] = lMit[si * 2 + 0];
        bucket.miter[k * 2 + 1] = lMit[si * 2 + 1];
        bucket.srcIdx[k] = i;
        if (x0 < bucket.minX) bucket.minX = x0; if (x0 > bucket.maxX) bucket.maxX = x0;
        if (x1 < bucket.minX) bucket.minX = x1; if (x1 > bucket.maxX) bucket.maxX = x1;
        if (yMid < bucket.minY) bucket.minY = yMid; if (yMid > bucket.maxY) bucket.maxY = yMid;
        if (z0 < bucket.minZ) bucket.minZ = z0; if (z0 > bucket.maxZ) bucket.maxZ = z0;
        if (z1 < bucket.minZ) bucket.minZ = z1; if (z1 > bucket.maxZ) bucket.maxZ = z1;
        bucket.cur = k + 1;
      }
      const slabBase = gz * nCellsXY;
      const slabEnd = slabBase + nCellsXY;
      for (let c = slabBase; c < slabEnd; c++) {
        if (shellCells[c]) shellCells[c].layerEnd[li - shellCells[c].minLi] = shellCells[c].cur;
        if (intCells[c]) intCells[c].layerEnd[li - intCells[c].minLi] = intCells[c].cur;
      }
    }

    const shellMat = makeCompactBeadMat(false, false);
    const interiorMat = makeCompactBeadMat(true, false);
    const buildChunks = (cells, mat) => {
      const chunks = [];
      for (const b of cells) {
        if (!b || b.count <= 0) continue;
        const g = new THREE.InstancedBufferGeometry();
        g.index = baseBelowGeo.index;
        g.setAttribute('position', baseBelowGeo.attributes.position);
        g.setAttribute('normal', baseBelowGeo.attributes.normal);
        g.setAttribute('color', baseBelowGeo.attributes.color);
        g.setAttribute('aCapX', baseBelowGeo.attributes.aCapX);
        g.setAttribute('aSeg0', new THREE.InstancedBufferAttribute(b.seg0, 4));
        g.setAttribute('aSeg1', new THREE.InstancedBufferAttribute(b.seg1, 4));
        g.setAttribute('aMiter', new THREE.InstancedBufferAttribute(b.miter, 2, true));
        g.setAttribute('aCol', new THREE.InstancedBufferAttribute(b.col, 4, true));
        g.instanceCount = b.count;
        const pad = 1.6;
        g.boundingBox = new THREE.Box3(
          new THREE.Vector3(b.minX - pad, b.minY - pad, b.minZ - pad),
          new THREE.Vector3(b.maxX + pad, b.maxY + pad, b.maxZ + pad)
        );
        g.boundingSphere = new THREE.Sphere();
        g.boundingBox.getBoundingSphere(g.boundingSphere);
        const mesh = new THREE.Mesh(g, mat);
        mesh.frustumCulled = (gridXY > 1 || gridZ > 1);
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        this.slice3dGroup.add(mesh);
        chunks.push({ mesh, srcIdx: b.srcIdx, count: b.count, layerEnd: b.layerEnd, minLi: b.minLi, maxLi: b.maxLi });
      }
      return chunks;
    };

    const shellChunks = buildChunks(shellCells, shellMat);
    const interiorChunks = buildChunks(intCells, interiorMat);

    // Dedicated full-detail opaque InstancedMesh for ONLY the active top layer (mitered watertight curves!)
    const topMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.34, metalness: 0.04,
      clearcoat: 0.38, clearcoatRoughness: 0.22,
    });
    topMat.onBeforeCompile = (shader) => {
      shader.uniforms.uCutNear = sliceCutUniforms.uCutNear;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          attribute vec2 aMiter;
          uniform float uCutNear;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          bool _topCulled = false;
          #ifdef USE_INSTANCING
            vec3 _tc = instanceMatrix[3].xyz;
            vec3 _tvx = instanceMatrix[0].xyz;
            vec3 _thx = _tvx * 0.5;
            float _tLen = max(0.001, length(_tvx));
            float _tW = max(0.05, length(instanceMatrix[2].xyz));
            vec3 _tp0 = _tc - _thx;
            vec3 _tp1 = _tc + _thx;
            float _td0 = -(modelViewMatrix[0].z * _tp0.x + modelViewMatrix[1].z * _tp0.y + modelViewMatrix[2].z * _tp0.z + modelViewMatrix[3].z);
            float _td1 = -(modelViewMatrix[0].z * _tp1.x + modelViewMatrix[1].z * _tp1.y + modelViewMatrix[2].z * _tp1.z + modelViewMatrix[3].z);
            bool _tOpen0 = (aMiter.x > 0.992);
            bool _tOpen1 = (aMiter.y > 0.992);
            float _tm0 = _tOpen0 ? 0.0 : (aMiter.x * 3.048);
            float _tm1 = _tOpen1 ? 0.0 : (aMiter.y * 3.048);
            bool _tCut0 = false;
            bool _tCut1 = false;
            float _tu0 = 0.0;
            float _tu1 = 1.0;
            float _tt0 = uCutNear + (_tOpen0 ? 0.020 : (0.50 * abs(_tm0) * _tW + 0.025));
            float _tt1 = uCutNear + (_tOpen1 ? 0.020 : (0.50 * abs(_tm1) * _tW + 0.025));
            vec2 _tdu = _tvx.xz / _tLen;
            vec2 _tdp = vec2(-_tdu.y, _tdu.x);
            vec2 _tCamFwdXZ = vec2(-modelViewMatrix[0].z, -modelViewMatrix[2].z);
            if (_td0 <= _td1) {
              if (_td1 <= _tt1) {
                _topCulled = true;
              } else if (_td0 < uCutNear) {
                _tu0 = clamp((uCutNear - _td0) / max(1e-4, _td1 - _td0), 0.0, 0.995);
                _tCut0 = true;
              } else if (_td0 <= _tt0 && !_tOpen0) {
                float _inv = 1.0 / (1.0 + _tm0 * _tm0);
                vec2 _uPrev = ((1.0 - _tm0 * _tm0) * _inv) * _tdu - ((2.0 * _tm0) * _inv) * _tdp;
                if (dot(-_uPrev, _tCamFwdXZ) <= 0.0) _tCut0 = true;
              }
            } else {
              if (_td0 <= _tt0) {
                _topCulled = true;
              } else if (_td1 < uCutNear) {
                _tu1 = 1.0 - clamp((uCutNear - _td1) / max(1e-4, _td0 - _td1), 0.0, 0.995);
                _tCut1 = true;
              } else if (_td1 <= _tt1 && !_tOpen1) {
                float _inv = 1.0 / (1.0 + _tm1 * _tm1);
                vec2 _uNext = ((1.0 - _tm1 * _tm1) * _inv) * _tdu - ((2.0 * _tm1) * _inv) * _tdp;
                if (dot(_uNext, _tCamFwdXZ) <= 0.0) _tCut1 = true;
              }
            }
            if (!_topCulled) {
              if (_tCut0) _tm0 = 0.0;
              if (_tCut1) _tm1 = 0.0;
              // Hide internal end-cap triangles (normal.x = +-1) at intact welded joints on topMesh too!
              if ((normal.x < -0.5 && !_tCut0 && !_tOpen0) || (normal.x > 0.5 && !_tCut1 && !_tOpen1)) {
                _topCulled = true;
              }
            }
            if (!_topCulled) {
              float _tlz = position.z * _tW;
              float _tOv0 = (!_tCut0 && !_tOpen0) ? -0.004 : 0.0;
              float _tOv1 = (!_tCut1 && !_tOpen1) ?  0.004 : 0.0;
              float _tx0 = (_tu0 - 0.5) * _tLen + _tm0 * _tlz;
              float _tx1 = (_tu1 - 0.5) * _tLen + _tm1 * _tlz;
              // Clamp ONLY the retracting concave inner side so short corner bridge segments stay
              // 100% vertex-welded on their outer convex edge (zero miter cracks!) with zero bow-tie flip!
              if (_tx0 > _tx1) {
                float _txm = 0.5 * (_tx0 + _tx1);
                _tx0 = _txm - 0.0005;
                _tx1 = _txm + 0.0005;
              }
              float _tlx = (position.x < 0.0) ? (_tx0 + _tOv0) : (_tx1 + _tOv1);
              transformed.x = _tlx / _tLen;
            }
          #endif`
        )
        .replace(
          '#include <project_vertex>',
          `#include <project_vertex>
          if (_topCulled) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }`
        );
    };
    topMat.customProgramCacheKey = () => 'top-bead-miter-v3';
    const topMiterAttr = new THREE.InstancedBufferAttribute(new Int8Array(maxLaySegs * 2), 2, true);
    beadGeo.setAttribute('aMiter', topMiterAttr);
    const topMesh = new THREE.InstancedMesh(beadGeo, topMat, maxLaySegs);
    topMesh.frustumCulled = false;
    topMesh.castShadow = false;
    topMesh.receiveShadow = false;
    topMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(maxLaySegs * 3), 3);
    topMesh.count = 0;
    this.slice3dGroup.add(topMesh);

    const topJointMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.34, metalness: 0.04,
      clearcoat: 0.38, clearcoatRoughness: 0.22,
    });
    topJointMat.onBeforeCompile = (shader) => {
      shader.uniforms.uCutNear = sliceCutUniforms.uCutNear;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          attribute vec4 aJointAdj;
          uniform float uCutNear;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          bool _jointCulled = false;
          bool _jointNearCut = false;
          #ifdef USE_INSTANCING
            vec3 _jc = instanceMatrix[3].xyz;
            float _jw = max(0.05, length(instanceMatrix[0].xyz));
            float _jd = -(modelViewMatrix[0].z * _jc.x + modelViewMatrix[1].z * _jc.y + modelViewMatrix[2].z * _jc.z + modelViewMatrix[3].z);
            if (_jd <= uCutNear + 0.005) {
              _jointCulled = true;
            } else {
              float _dPrev = -(modelViewMatrix[0].z * aJointAdj.x + modelViewMatrix[1].z * _jc.y + modelViewMatrix[2].z * aJointAdj.y + modelViewMatrix[3].z);
              float _dNext = -(modelViewMatrix[0].z * aJointAdj.z + modelViewMatrix[1].z * _jc.y + modelViewMatrix[2].z * aJointAdj.w + modelViewMatrix[3].z);
              if (min(_dPrev, _dNext) < uCutNear) {
                float _minRem = 1e6;
                if (_dPrev < uCutNear) {
                  float _lP = length(_jc.xz - aJointAdj.xy);
                  float _tP = clamp((_jd - uCutNear) / max(1e-4, _jd - _dPrev), 0.0, 1.0);
                  _minRem = min(_minRem, _lP * _tP);
                }
                if (_dNext < uCutNear) {
                  float _lN = length(aJointAdj.zw - _jc.xz);
                  float _tN = clamp((_jd - uCutNear) / max(1e-4, _jd - _dNext), 0.0, 1.0);
                  _minRem = min(_minRem, _lN * _tN);
                }
                if (_minRem < _jw * 0.50) {
                  _jointCulled = true;
                } else {
                  _jointNearCut = true;
                  float _jScale = clamp(_minRem / max(0.05, _jw * 0.65), 0.0, 1.0);
                  transformed.xz *= _jScale;
                }
              }
            }
          #endif`
        )
        .replace(
          '#include <project_vertex>',
          `vec4 mvPosition = vec4( transformed, 1.0 );
          #ifdef USE_INSTANCING
            mvPosition = instanceMatrix * mvPosition;
          #endif
          mvPosition = modelViewMatrix * mvPosition;
          // Only clamp joint vertices onto uCutNear when an adjacent bead is actually cut; intact bends never retract!
          if (_jointNearCut && mvPosition.z > -uCutNear) {
            mvPosition.z = -uCutNear;
          }
          gl_Position = _jointCulled ? vec4(2.0, 2.0, 2.0, 1.0) : (projectionMatrix * mvPosition);`
        );
    };
    topJointMat.customProgramCacheKey = () => 'top-joint-cut-v6';
    const maxTopJoints = Math.max(1, Math.min(maxLaySegs * 2, isMob ? 75000 : 180000));
    const topJointAdjAttr = new THREE.InstancedBufferAttribute(new Float32Array(maxTopJoints * 4), 4);
    jointGeo.setAttribute('aJointAdj', topJointAdjAttr);
    const topJointMesh = new THREE.InstancedMesh(jointGeo, topJointMat, maxTopJoints);
    topJointMesh.frustumCulled = false;
    topJointMesh.castShadow = false;
    topJointMesh.receiveShadow = false;
    topJointMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(maxTopJoints * 3), 3);
    topJointMesh.count = 0;
    this.slice3dGroup.add(topJointMesh);
    const topSegJointCount = new Int32Array(maxLaySegs);

    // Compact 1-byte scarf progress per segment (0 = not scarf, 1..255 = normalized 0..1 gradient)
    const scarfU8 = new Uint8Array(n);
    const computeScarfRuns = (flagMask) => {
      for (const lay of hdr.layers) {
        const end = lay.start + lay.count;
        let i = lay.start;
        while (i < end) {
          if ((dims[i * 2] & flagMask) === 0) { i += 1; continue; }
          const run = [];
          let cumLen = 0;
          let prevX = null, prevY = null;
          while (i < end && (dims[i * 2] & flagMask) !== 0) {
            const c4 = i * 4;
            const x0 = coordScale ? (coordOx + coords[c4] * coordScale) : coords[c4];
            const y0 = coordScale ? (coordOy + coords[c4 + 1] * coordScale) : coords[c4 + 1];
            const x1 = coordScale ? (coordOx + coords[c4 + 2] * coordScale) : coords[c4 + 2];
            const y1 = coordScale ? (coordOy + coords[c4 + 3] * coordScale) : coords[c4 + 3];
            if (prevX !== null && Math.hypot(x0 - prevX, y0 - prevY) > 2.5) break;
            const segLen = Math.hypot(x1 - x0, y1 - y0);
            run.push({ idx: i, mid: cumLen + segLen * 0.5 });
            cumLen += segLen;
            prevX = x1; prevY = y1;
            i += 1;
          }
          const denom = cumLen > 1e-4 ? cumLen : 1;
          for (const item of run) {
            const t = run.length === 1 ? 0.5 : Math.max(0, Math.min(1, item.mid / denom));
            scarfU8[item.idx] = 1 + Math.round(t * 254);
          }
        }
      }
    };
    computeScarfRuns(0x8000);
    computeScarfRuns(0x4000);

    // Refined small 3D Z-seam dots for regular seams (pearl-ivory, 0.32mm) & true open gaps (red, 0.44mm).
    let seamMesh = null;
    let topSeamMesh = null;
    const seamScaleUniform = { value: 1.0 };
    const applySeamScaleShader = (mat, cacheKey, clipRange = false) => {
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uSeamScale = seamScaleUniform;
        if (clipRange) {
          shader.uniforms.uMinLayer = sliceCutUniforms.uMinLayer;
          shader.uniforms.uMaxLayer = sliceCutUniforms.uMaxLayer;
          shader.vertexShader = 'uniform float uSeamScale;\nuniform float uMinLayer;\nuniform float uMaxLayer;\nattribute float aSeamLay;\n' + shader.vertexShader;
          shader.vertexShader = shader.vertexShader
            .replace('#include <begin_vertex>', '#include <begin_vertex>\n  bool _seamCut = (aSeamLay < uMinLayer) || (aSeamLay >= uMaxLayer);\n  transformed *= (_seamCut ? 0.0 : uSeamScale);')
            .replace('#include <project_vertex>', '#include <project_vertex>\n  if (_seamCut) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }');
        } else {
          shader.vertexShader = 'uniform float uSeamScale;\n' + shader.vertexShader;
          shader.vertexShader = shader.vertexShader.replace(
            '#include <begin_vertex>',
            '#include <begin_vertex>\n  transformed *= uSeamScale;'
          );
        }
      };
      mat.customProgramCacheKey = () => cacheKey;
    };
    const seamSegs = seamN > 0 ? new Int32Array(seamN) : null;
    if (seamN > 0) {
      const sGeo = new THREE.SphereGeometry(0.32, 12, 12);
      const seamLayArr = new Float32Array(seamN);
      for (let li = 0; li < hdr.layers.length; li++) {
        const lay = hdr.layers[li];
        const ss = lay.seam_start || 0;
        const sc = lay.seam_count || 0;
        seamLayArr.fill(li, ss, ss + sc);
      }
      const sGeoBelow = sGeo.clone();
      sGeoBelow.setAttribute('aSeamLay', new THREE.InstancedBufferAttribute(seamLayArr, 1));
      const sMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.34, metalness: 0.05 });
      applySeamScaleShader(sMat, 'seam_zoom_clip_v1', true);
      seamMesh = new THREE.InstancedMesh(sGeoBelow, sMat, seamN);
      seamMesh.frustumCulled = false;
      const smArr = seamMesh.instanceMatrix.array;
      const scArr = new Float32Array(seamN * 3);
      const tmp = new THREE.Color();
      for (let i = 0; i < seamN; i++) {
        const s4 = i * 4;
        const sx = (seams[s4] + adx) - cx;
        const sz = -((seams[s4 + 1] + ady) - cy);
        const sy = seams[s4 + 2] - cz;
        const rawFlag = Math.round(seams[s4 + 3]);
        const flags = rawFlag & 7;
        seamSegs[i] = rawFlag >> 3;
        const isScarf = (flags & 1) !== 0 || (flags & 4) !== 0;
        const isOpen = !isScarf && (flags & 2) !== 0;
        const sc = isScarf ? 0.0 : (isOpen ? 1.35 : 1.0);
        const m16 = i * 16;
        if (sc <= 0) {
          smArr.fill(0, m16, m16 + 16);
          smArr[m16 + 15] = 1;
        } else {
          smArr[m16 + 0] = sc; smArr[m16 + 5] = sc; smArr[m16 + 10] = sc; smArr[m16 + 15] = 1;
          smArr[m16 + 12] = sx; smArr[m16 + 13] = sy; smArr[m16 + 14] = sz;
        }
        tmp.set(isOpen ? '#ff2434' : '#d6dce6');
        scArr[i * 3] = tmp.r; scArr[i * 3 + 1] = tmp.g; scArr[i * 3 + 2] = tmp.b;
      }
      seamMesh.instanceMatrix.needsUpdate = true;
      seamMesh.instanceColor = new THREE.InstancedBufferAttribute(scArr, 3);
      seamMesh.count = seamN;
      seamMesh.visible = false;
      this.slice3dGroup.add(seamMesh);

      const tsMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.32, metalness: 0.05 });
      applySeamScaleShader(tsMat, 'seam_zoom_scale_v1', false);
      topSeamMesh = new THREE.InstancedMesh(sGeo, tsMat, maxLaySeams);
      topSeamMesh.frustumCulled = false;
      topSeamMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(maxLaySeams * 3), 3);
      topSeamMesh.count = 0;
      topSeamMesh.visible = false;
      this.slice3dGroup.add(topSeamMesh);
    }

    const bboxBox = isFinite(minX)
      ? new THREE.Box3(new THREE.Vector3(minX, Math.max(0, minY - 0.5), minZ), new THREE.Vector3(maxX, maxY + 0.5, maxZ))
      : null;

    const topIdx = Math.max(0, hdr.layers.length - 1);
    this.slice3d = {
      hdr, coords, coordScale, coordOx, coordOy, attrs, dims, env, seams, scarfU8,
      belowGeo: fastBeadGeo,
      baseBelowGeo,
      makeCompactBeadMat,
      shellMat, interiorMat, patchMaskTex,
      shellChunks, shellCount,
      interiorChunks, interiorCount,
      hiResPatch: null, // Optional zoom-adaptive high-res surface-hugging patch
      sliceCutUniforms,
      topMesh, topMiterAttr, topJointMesh, topJointAdjAttr, topSegJointCount, maxTopJoints,
      seamMesh, topSeamMesh, seamSegs, seamScaleUniform, bboxBox,
      rawActiveLayer: null, // Optional 100% raw unsimplified active layer override when hdr.simplified is true
      colorMode: 'feature',
      showSeams: true,
      belowMode: 'solid', // 'solid' (range minLayerIdx..layerIdx) | 'single' (active layer only)
      minLayerIdx: 0,
      layerIdx: topIdx,
      segInLayer: hdr.layers[topIdx]?.count || 0,
      _copiedTopIdx: -1,
      _colorFn: null,
      _colorFnSrc: null,
    };
    this._updateSeamScale();
    this.setSlice3DColorMode('feature');
    this.setBelowLayerMode('solid');
    this.setSlice3DLayerIndex(topIdx);
    this.setView3DMode(this.view3dMode);
    this._syncSliceCutawayState();
    if (!skipFit && this.partMeshes.size === 0 && bboxBox) {
      this.fitCamera('iso', false);
    }

    reportTelemetry('slice_3d_loaded', {
      segs: n,
      raw_segs: hdr.raw_seg_total || n,
      simplified: Boolean(hdr.simplified),
      shell_segs: shellCount,
      interior_segs: interiorCount,
      layers: hdr.layers?.length || 0,
      payload_mb: Math.round((arrayBuffer.byteLength / (1024 * 1024)) * 10) / 10,
      est_vram_mb: estVramMb,
      build_ms: Math.round(performance.now() - _loadT0),
    });
    setTelemetryBreadcrumb({ phase: 'slice_3d_ready', active_layer: topIdx, min_layer: 0 });
    return hdr;
  },

  /** Resolve active segment arrays for a layer (returns 100% raw unsimplified layer when loaded for active layer). */
  _layerSource(layerIdx) {
    const s = this.slice3d;
    const lay = s?.hdr?.layers?.[layerIdx];
    if (!lay) return null;
    if (s.rawActiveLayer && s.rawActiveLayer.layer === lay.layer) {
      const r = s.rawActiveLayer;
      return {
        lay,
        count: r.count,
        start: 0,
        isRaw: true,
        coords: r.coords,
        coordScale: 0,
        coordOx: 0,
        coordOy: 0,
        attrs: r.attrs,
        dims: r.dims,
        env: r.env,
        scarfU8: r.scarfU8,
      };
    }
    return {
      lay,
      count: lay.count || 0,
      start: lay.start || 0,
      isRaw: false,
      coords: s.coords,
      coordScale: s.coordScale || 0,
      coordOx: s.coordOx || 0,
      coordOy: s.coordOy || 0,
      attrs: s.attrs,
      dims: s.dims,
      env: s.env,
      scarfU8: s.scarfU8,
    };
  },

  /** Apply 100% raw unsimplified G-code segments for the active inspection layer (when stack is simplified). */
  applyRawActiveLayer3D(layerNum, arrayBuffer) {
    if (!this.slice3d || !arrayBuffer) return null;
    const s = this.slice3d;
    const curLay = s.hdr.layers?.[s.layerIdx];
    if (!curLay || curLay.layer !== layerNum) return null;
    const dv = new DataView(arrayBuffer);
    const hdrLen = dv.getUint32(0, true);
    const lhdr = JSON.parse(new TextDecoder().decode(new Uint8Array(arrayBuffer, 4, hdrLen)));
    const cap = s.topMesh?.instanceMatrix?.count || 0;
    const cnt = Math.min(lhdr.count || 0, cap > 0 ? cap : (lhdr.count || 0));
    const offCoords = 4 + hdrLen;
    const offAttrs = offCoords + (lhdr.count || 0) * 16;
    const offDims = offAttrs + (lhdr.count || 0) * 4;
    const offEnv = offDims + (lhdr.count || 0) * 4;
    const coords = new Float32Array(arrayBuffer, offCoords, cnt * 4);
    const attrs = new Uint8Array(arrayBuffer, offAttrs, cnt * 4);
    const dims = new Uint16Array(arrayBuffer, offDims, cnt * 2);
    const env = new Uint16Array(arrayBuffer, offEnv, cnt * 2);
    const scarfU8 = new Uint8Array(cnt);
    const markRuns = (flagMask) => {
      let i = 0;
      while (i < cnt) {
        if ((dims[i * 2] & flagMask) === 0) { i += 1; continue; }
        const run = [];
        let cumLen = 0, prevX = null, prevY = null;
        while (i < cnt && (dims[i * 2] & flagMask) !== 0) {
          const c4 = i * 4;
          const x0 = coords[c4], y0 = coords[c4 + 1], x1 = coords[c4 + 2], y1 = coords[c4 + 3];
          if (prevX !== null && Math.hypot(x0 - prevX, y0 - prevY) > 2.5) break;
          const sl = Math.hypot(x1 - x0, y1 - y0);
          run.push({ idx: i, mid: cumLen + sl * 0.5 });
          cumLen += sl; prevX = x1; prevY = y1; i += 1;
        }
        const denom = cumLen > 1e-4 ? cumLen : 1;
        for (const it of run) {
          const t = run.length === 1 ? 0.5 : Math.max(0, Math.min(1, it.mid / denom));
          scarfU8[it.idx] = 1 + Math.round(t * 254);
        }
      }
    };
    markRuns(0x8000);
    markRuns(0x4000);
    const prevCount = s.rawActiveLayer?.layer === layerNum ? s.rawActiveLayer.count : (curLay.count || 0);
    const wasAtEnd = (s.segInLayer == null || s.segInLayer >= prevCount);
    const frac = prevCount > 0 ? Math.max(0, Math.min(1, (s.segInLayer ?? prevCount) / prevCount)) : 1;
    s.rawActiveLayer = { layer: layerNum, count: cnt, coords, attrs, dims, env, scarfU8 };
    this._syncTopLayerBuffers(true);
    const nextSeg = wasAtEnd ? cnt : Math.max(0, Math.min(cnt, Math.round(frac * cnt)));
    s.segInLayer = nextSeg;
    this._refreshBelowLayerVisibility();
    s.topMesh.count = nextSeg;
    if (s.topJointMesh && s.topSegJointCount) {
      s.topJointMesh.count = nextSeg > 0 ? (s.topSegJointCount[Math.min(cnt - 1, nextSeg - 1)] || 0) : 0;
    }
    this._updateNozzleMarker(curLay, nextSeg);
    this.markDirty(2);
    return { count: cnt, segInLayer: nextSeg };
  },

  _clearFindingOutline() {
    while (this.findingHighlightGroup.children.length) {
      const ch = this.findingHighlightGroup.children.pop();
      ch.geometry?.dispose();
      ch.material?.dispose();
    }
    this.findingHighlightGroup.visible = false;
  },

  _matchedFindingSegSet(lay, srcOverride = null) {
    const f = this.highlightedFinding;
    if (!f || !lay || !this.slice3d || f.layer !== lay.layer) return null;
    const src = srcOverride || {
      count: lay.count || 0, start: lay.start || 0, coords: this.slice3d.coords,
      coordScale: this.slice3d.coordScale || 0, coordOx: this.slice3d.coordOx || 0, coordOy: this.slice3d.coordOy || 0,
    };
    const matched = new Set();
    if (Array.isArray(f.seg_indices) && f.seg_indices.length > 0 && (!this.slice3d.hdr.simplified || src.isRaw)) {
      for (const ix of f.seg_indices) {
        if (ix >= 0 && ix < src.count) matched.add(ix);
      }
    } else if (Array.isArray(f.bbox) && f.bbox.length === 4) {
      const [bx0, by0, bx1, by1] = f.bbox;
      const pad = 0.5;
      const coords = src.coords;
      const cSc = src.coordScale || 0;
      const cOx = src.coordOx || 0;
      const cOy = src.coordOy || 0;
      const start = src.start;
      for (let si = 0; si < src.count; si++) {
        const c4 = (start + si) * 4;
        const x0 = cSc ? (cOx + coords[c4] * cSc) : coords[c4];
        const y0 = cSc ? (cOy + coords[c4 + 1] * cSc) : coords[c4 + 1];
        const x1 = cSc ? (cOx + coords[c4 + 2] * cSc) : coords[c4 + 2];
        const y1 = cSc ? (cOy + coords[c4 + 3] * cSc) : coords[c4 + 3];
        const mx = (x0 + x1) * 0.5;
        const my = (y0 + y1) * 0.5;
        if (mx >= bx0 - pad && mx <= bx1 + pad && my >= by0 - pad && my <= by1 + pad) {
          matched.add(si);
        }
      }
    }
    return matched;
  },

  _rebuildFindingOutline(lay) {
    this._clearFindingOutline();
    const f = this.highlightedFinding;
    if (!f || !lay || f.layer !== lay.layer || !Array.isArray(f.bbox) || f.bbox.length !== 4) return;
    if (this.view3dMode === 'model') return;
    const { cx, cy, cz } = this.originOffset;
    const adx = this.sliceAlign?.dx || 0;
    const ady = this.sliceAlign?.dy || 0;
    const pad = 0.65;
    const x0 = (f.bbox[0] - pad + adx) - cx;
    const x1 = (f.bbox[2] + pad + adx) - cx;
    const z0 = -((f.bbox[1] - pad + ady) - cy);
    const z1 = -((f.bbox[3] + pad + ady) - cy);
    const yTop = (lay.z - cz) + 0.14;
    const yBot = Math.max(-0.02, (lay.z - (lay.height || 0.2) - cz) - 0.04);

    // Crisp neon-magenta 3D callout frame around the offending extrusion region
    const verts = new Float32Array([
      // Top loop
      x0, yTop, z0,  x1, yTop, z0,
      x1, yTop, z0,  x1, yTop, z1,
      x1, yTop, z1,  x0, yTop, z1,
      x0, yTop, z1,  x0, yTop, z0,
      // Subtle vertical corner ticks
      x0, yBot, z0,  x0, yTop, z0,
      x1, yBot, z0,  x1, yTop, z0,
      x1, yBot, z1,  x1, yTop, z1,
      x0, yBot, z1,  x0, yTop, z1,
    ]);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    const mat = new THREE.LineBasicMaterial({
      color: 0xff2436, transparent: true, opacity: 0.95, depthTest: false,
    });
    const lines = new THREE.LineSegments(geo, mat);
    lines.renderOrder = 15;
    this.findingHighlightGroup.add(lines);
    this.findingHighlightGroup.visible = true;
  },

  setHighlightedFinding(finding) {
    this.highlightedFinding = finding || null;
    if (this.slice3d) {
      this._syncTopLayerBuffers(true);
    } else {
      this._clearFindingOutline();
    }
  },

  _syncTopLayerBuffers(force = false) {
    if (!this.slice3d || !this.slice3d.hdr.layers.length) return;
    const s = this.slice3d;
    const src = this._layerSource(s.layerIdx);
    if (!src) return;
    const lay = src.lay;
    if (force || s._copiedTopIdx !== s.layerIdx) {
      s._copiedTopIdx = s.layerIdx;
      const { cx, cy, cz } = this.originOffset;
      const adx = this.sliceAlign?.dx || 0;
      const ady = this.sliceAlign?.dy || 0;
      const coords = src.coords;
      const dims = src.dims;
      const colorFnSrc = s._colorFnSrc;
      const layH = lay.height || 0.2;
      const cnt = src.count;
      const start = src.start;

      if (cnt > 0 && colorFnSrc) {
        const topMat = s.topMesh.instanceMatrix.array;
        const topCol = s.topMesh.instanceColor.array;
        const topJMat = s.topJointMesh.instanceMatrix.array;
        const topJCol = s.topJointMesh.instanceColor.array;
        const topJAdj = s.topJointAdjAttr ? s.topJointAdjAttr.array : null;
        const topJCap = s.maxTopJoints || 1;
        const topSegJ = s.topSegJointCount;
        const matched = this._matchedFindingSegSet(lay, src);
        const hasMatch = !!(matched && matched.size > 0);
        const hiCol = hasMatch ? new THREE.Color('#ff1f2d') : null;

        let jCur = 0;
        let prevX0 = NaN, prevZ0 = NaN;
        let prevX1 = NaN, prevZ1 = NaN;
        let prevUx = 0, prevUz = 0;
        const pushTopJoint = (jx, jy, jz, jw, jhy, r, g, b, isHi, ax0, az0, ax1, az1) => {
          if (jCur >= topJCap) return;
          const sc = isHi ? 1.32 : 1.0;
          const jm = jCur * 16;
          topJMat[jm + 0] = jw * sc;  topJMat[jm + 1] = 0;        topJMat[jm + 2] = 0;        topJMat[jm + 3] = 0;
          topJMat[jm + 4] = 0;        topJMat[jm + 5] = jhy * sc; topJMat[jm + 6] = 0;        topJMat[jm + 7] = 0;
          topJMat[jm + 8] = 0;        topJMat[jm + 9] = 0;        topJMat[jm + 10] = jw * sc; topJMat[jm + 11] = 0;
          topJMat[jm + 12] = jx;      topJMat[jm + 13] = jy;      topJMat[jm + 14] = jz;      topJMat[jm + 15] = 1;
          const jc3 = jCur * 3;
          topJCol[jc3] = r; topJCol[jc3 + 1] = g; topJCol[jc3 + 2] = b;
          if (topJAdj) {
            const ja4 = jCur * 4;
            topJAdj[ja4] = ax0; topJAdj[ja4 + 1] = az0; topJAdj[ja4 + 2] = ax1; topJAdj[ja4 + 3] = az1;
          }
          jCur += 1;
        };

        const end = start + cnt;
        const cSc = src.coordScale || 0;
        const cOx = src.coordOx || 0;
        const cOy = src.coordOy || 0;
        const tx0 = new Float32Array(cnt), tz0 = new Float32Array(cnt);
        const tx1 = new Float32Array(cnt), tz1 = new Float32Array(cnt);
        const tyM = new Float32Array(cnt);
        const tMatchedS = new Uint8Array(cnt), tMatchedE = new Uint8Array(cnt);
        for (let si = 0; si < cnt; si++) {
          const i = start + si;
          const c4 = i * 4;
          const rx0 = cSc ? (cOx + coords[c4] * cSc) : coords[c4];
          const ry0 = cSc ? (cOy + coords[c4 + 1] * cSc) : coords[c4 + 1];
          const rx1 = cSc ? (cOx + coords[c4 + 2] * cSc) : coords[c4 + 2];
          const ry1 = cSc ? (cOy + coords[c4 + 3] * cSc) : coords[c4 + 3];
          tx0[si] = (rx0 + adx) - cx;
          tz0[si] = -((ry0 + ady) - cy);
          tx1[si] = (rx1 + adx) - cx;
          tz1[si] = -((ry1 + ady) - cy);
          const d2 = i * 2;
          const isScarfFloor = (dims[d2] & 0x8000) !== 0;
          const hRaw = dims[d2 + 1] || 40;
          const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
          const zOff = ((hRaw >> 8) & 0xff) / 200.0;
          const segZTop = lay.z - zOff;
          tyM[si] = isScarfFloor ? ((segZTop - layH) + physH * 0.5) - cz : (segZTop - physH * 0.5) - cz;
        }
        const topMiters = s.topMiterAttr ? s.topMiterAttr.array : new Int8Array(cnt * 2);
        computeLayerMitersFromCoords(tx0, tz0, tx1, tz1, tyM, cnt, topMiters, tMatchedS, tMatchedE);

        for (let si = 0; si < cnt; si++) {
          const i = start + si;
          const x0 = tx0[si], z0 = tz0[si], x1 = tx1[si], z1 = tz1[si];
          const dx = x1 - x0;
          const dz = z1 - z0;
          const len = Math.hypot(dx, dz);
          const m16 = si * 16;
          const c3 = si * 3;
          const rgb = colorFnSrc(src, i);
          let r = rgb[0], g = rgb[1], b = rgb[2];
          let isHi = false;
          if (hasMatch) {
            if (matched.has(si)) {
              r = hiCol.r; g = hiCol.g; b = hiCol.b; isHi = true;
            } else {
              const lum = 0.25 * r + 0.65 * g + 0.10 * b;
              const dim = lum * 0.28 + 0.035;
              r = r * 0.24 + dim * 0.76;
              g = g * 0.24 + dim * 0.76;
              b = b * 0.24 + dim * 0.76;
            }
          }
          topCol[c3] = r; topCol[c3 + 1] = g; topCol[c3 + 2] = b;

          if (len < 1e-4) {
            topMat.fill(0, m16, m16 + 16);
            topMat[m16 + 15] = 1;
            topSegJ[si] = jCur;
            continue;
          }
          const ux = dx / len, uz = dz / len;
          const px = -uz, pz = ux;
          const d2 = i * 2;
          const isScarfFloor = (dims[d2] & 0x8000) !== 0;
          const isScarfTop = (dims[d2] & 0x4000) !== 0;
          const isScarfAny = isScarfFloor || isScarfTop;
          const w = Math.max(0.15, (dims[d2] & 0x3fff) / 100.0);
          const hRaw = dims[d2 + 1] || 40;
          const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
          const yMid = tyM[si];
          const fiTop = src.attrs ? src.attrs[i * 4] : 0;
          const hy = Math.max(0.01, (isScarfAny ? (physH * 0.96) : (physH * 1.02)) + _featHyBias(fiTop));
          const puff = isHi ? 1.32 : 1.0;
          const mx = (x0 + x1) * 0.5;
          const mz = (z0 + z1) * 0.5;
          topMat[m16 + 0] = ux * len; topMat[m16 + 1] = 0;         topMat[m16 + 2] = uz * len; topMat[m16 + 3] = 0;
          topMat[m16 + 4] = 0;        topMat[m16 + 5] = hy * puff; topMat[m16 + 6] = 0;        topMat[m16 + 7] = 0;
          topMat[m16 + 8] = px * w * puff; topMat[m16 + 9] = 0;   topMat[m16 + 10] = pz * w * puff; topMat[m16 + 11] = 0;
          topMat[m16 + 12] = mx;      topMat[m16 + 13] = yMid;    topMat[m16 + 14] = mz;       topMat[m16 + 15] = 1;

          // Curves & sharp corners (<=143 deg) are seamlessly miter-welded by aMiter -> only emit rounded
          // joint pucks on true open non-scarf extrusion ends and extreme >143 deg foldback hairpins!
          // (Skipping scarf ramp endpoints stops buried white scarf floor pucks from poking through miter walls!)
          const disconnected = Number.isNaN(prevX1) || Math.hypot(x0 - prevX1, z0 - prevZ1) > 0.08;
          if (!isScarfAny) {
            if (!tMatchedS[si]) {
              pushTopJoint(x0, yMid, z0, w, hy, r, g, b, isHi, x0, z0, x1, z1);
            } else if (!disconnected) {
              const dot = prevUx * ux + prevUz * uz;
              if (dot <= _MITER_COS_LIMIT) {
                pushTopJoint(x0, yMid, z0, w, hy, r, g, b, isHi, prevX0, prevZ0, x1, z1);
              }
            }
            if (!tMatchedE[si]) {
              pushTopJoint(x1, yMid, z1, w, hy, r, g, b, isHi, x0, z0, x1, z1);
            }
          }
          prevX0 = x0; prevZ0 = z0; prevX1 = x1; prevZ1 = z1; prevUx = ux; prevUz = uz;
          topSegJ[si] = jCur;
        }
        s.topMesh.instanceMatrix.needsUpdate = true;
        s.topMesh.instanceColor.needsUpdate = true;
        if (s.topMiterAttr) s.topMiterAttr.needsUpdate = true;
        s.topJointMesh.instanceMatrix.needsUpdate = true;
        s.topJointMesh.instanceColor.needsUpdate = true;
        if (s.topJointAdjAttr) s.topJointAdjAttr.needsUpdate = true;
      }
      if (s.seamMesh && s.topSeamMesh && (lay.seam_count || 0) > 0) {
        const ss = lay.seam_start || 0;
        const sc = lay.seam_count || 0;
        s.topSeamMesh.instanceMatrix.array.set(
          s.seamMesh.instanceMatrix.array.subarray(ss * 16, (ss + sc) * 16)
        );
        s.topSeamMesh.instanceMatrix.needsUpdate = true;
        s.topSeamMesh.instanceColor.array.set(
          s.seamMesh.instanceColor.array.subarray(ss * 3, (ss + sc) * 3)
        );
        s.topSeamMesh.instanceColor.needsUpdate = true;
      }
      this._rebuildFindingOutline(lay);
    }
  },

  _refreshSeamVisibility() {
    if (!this.slice3d) return;
    const s = this.slice3d;
    const wantSeams = !!s.showSeams;
    if (s.seamMesh) {
      s.seamMesh.visible = wantSeams && s.belowMode !== 'single' && s.layerIdx > (s.minLayerIdx || 0);
    }
    if (s.topSeamMesh) {
      s.topSeamMesh.visible = wantSeams;
    }
  },

  /** Compute tight visible CAD frustum region for zoom-adaptive high-res streaming (null when zoomed out). */
  getVisibleSliceRegionQuery() {
    const s = this.slice3d;
    if (!s || !s.hdr?.simplified || this.view3dMode === 'model' || s.belowMode === 'single') return null;
    const layers = s.hdr.layers || [];
    if (!layers.length || s.layerIdx <= (s.minLayerIdx || 0)) return null;

    const minIdx = s.minLayerIdx || 0;
    const maxBelowIdx = Math.max(minIdx, s.layerIdx - 1);
    const zMin = layers[minIdx]?.z ?? 0;
    const zMax = layers[maxBelowIdx]?.z ?? (zMin + 1);
    const { cx, cy, cz } = this.originOffset;
    const adx = this.sliceAlign?.dx || 0;
    const ady = this.sliceAlign?.dy || 0;
    const bb = s.hdr.bbox || [0, 0, 256, 256];
    const wBox = new THREE.Box3(
      new THREE.Vector3((bb[0] + adx) - cx - 1, Math.max(-1, zMin - cz - 1), -((bb[3] + ady) - cy) - 1),
      new THREE.Vector3((bb[2] + adx) - cx + 1, (zMax - cz) + 1, -((bb[1] + ady) - cy) + 1)
    );

    const distTgt = this.camera.position.distanceTo(this.controls.target);
    const nearPt = wBox.clampPoint(this.camera.position, new THREE.Vector3());
    const effDist = Math.max(4, Math.min(distTgt, this.camera.position.distanceTo(nearPt) + 16));
    const visH = 2 * effDist * Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5));
    const visW = visH * (this.camera.aspect || 1);
    const visSpan = Math.min(visH, visW);
    // Trigger per-ray surface-hugging close-up detail when zoomed in <= ~115mm across narrow screen edge
    if (visSpan > 115) return null;

    this.camera.updateMatrixWorld();
    const isCut = Boolean(s.hdr.has_open_shell) || (s.layerIdx < layers.length - 1) || (minIdx > 0) || Boolean(this._camCutting);
    // Exact camera frustum basis in CAD coordinates for server-side 3D per-ray surface-hugging DDA!
    const wDir = new THREE.Vector3();
    this.camera.getWorldDirection(wDir);
    const wRight = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0).normalize();
    const wUp = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1).normalize();
    const camPos = [
      +(((this.camera.position.x + cx) - adx).toFixed(2)),
      +(((cy - this.camera.position.z) - ady).toFixed(2)),
      +((this.camera.position.y + cz).toFixed(2)),
    ];
    const camDir = [+(wDir.x.toFixed(4)), +((-wDir.z).toFixed(4)), +(wDir.y.toFixed(4))];
    const camRight = [+(wRight.x.toFixed(4)), +((-wRight.z).toFixed(4)), +(wRight.y.toFixed(4))];
    const camUp = [+(wUp.x.toFixed(4)), +((-wUp.z).toFixed(4)), +(wUp.y.toFixed(4))];
    return {
      x0: +(bb[0].toFixed(1)),
      y0: +(bb[1].toFixed(1)),
      x1: +(bb[2].toFixed(1)),
      y1: +(bb[3].toFixed(1)),
      lmin: minIdx,
      lmax: maxBelowIdx,
      includeInterior: isCut,
      camPos,
      camDir,
      camRight,
      camUp,
      fov: +(this.camera.fov.toFixed(2)),
      aspect: +((this.camera.aspect || 1).toFixed(4)),
      near: +((this.camera.near || 0).toFixed(2)),
      visSpan: +(visSpan.toFixed(1)),
    };
  },

  /** Returns true if an active high-res patch already covers the requested camera pose & layer range. */
  isRegionPatchCovering(q) {
    const p = this.slice3d?.hiResPatch;
    if (!p || !q || !p.hdr || p.hdr.truncated) return false;
    if (Boolean(p.hdr.include_interior) !== Boolean(q.includeInterior)) return false;
    // Allow scrubbing down up to 45 layers inside an already-loaded patch with ZERO re-fetch!
    if (q.lmin < p.hdr.lmin || q.lmax > p.hdr.lmax || (p.hdr.lmax - q.lmax) > 45) return false;
    if (p.camPos && q.camPos) {
      const moved = Math.hypot(q.camPos[0] - p.camPos[0], q.camPos[1] - p.camPos[1], q.camPos[2] - p.camPos[2]);
      const maxMove = Math.max(1.2, Math.min(8.0, (q.visSpan || 20) * 0.14));
      if (moved > maxMove) return false;
    }
    if (p.camDir && q.camDir) {
      const dot = p.camDir[0] * q.camDir[0] + p.camDir[1] * q.camDir[1] + p.camDir[2] * q.camDir[2];
      if (dot < 0.9985) return false;
    }
    if (p.near != null && q.near != null && Math.abs(q.near - p.near) > 0.6) return false;
    if (p.visSpan && q.visSpan) {
      const ratio = q.visSpan / Math.max(1e-3, p.visSpan);
      if (ratio < 0.91 || ratio > 1.10) return false;
    }
    return true;
  },

  clearRegionPatch() {
    const s = this.slice3d;
    if (!s) return;
    if (s.hiResPatch) {
      this.slice3dGroup.remove(s.hiResPatch.mesh);
      s.hiResPatch.mesh.geometry?.dispose();
      s.hiResPatch.mesh.material?.dispose();
      s.hiResPatch = null;
    }
    if (s.sliceCutUniforms && (s.sliceCutUniforms.uPatchActive.value !== 0.0 || s.sliceCutUniforms.uPatchUseMask.value !== 0.0)) {
      s.sliceCutUniforms.uPatchActive.value = 0.0;
      s.sliceCutUniforms.uPatchUseMask.value = 0.0;
      this.markDirty(2);
    }
  },

  /** Apply a zoom-adaptive per-ray surface-hugging patch and update the 3D brick blend mask. */
  applyRegionPatch3D(arrayBuffer, qMeta = null) {
    const s = this.slice3d;
    if (!s || !arrayBuffer) return false;
    const dv = new DataView(arrayBuffer);
    const hdrLen = dv.getUint32(0, true);
    const phdr = JSON.parse(new TextDecoder().decode(new Uint8Array(arrayBuffer, 4, hdrLen)));
    const cnt = phdr.count || 0;
    if (cnt <= 0 || phdr.truncated) {
      this.clearRegionPatch();
      return false;
    }
    const offCoords = 4 + hdrLen;
    const offAttrs = offCoords + cnt * 16;
    const offDims = offAttrs + cnt * 4;
    const offEnv = offDims + cnt * 4;
    const offLay = offEnv + cnt * 4;
    const coords = new Float32Array(arrayBuffer, offCoords, cnt * 4);
    const attrs = new Uint8Array(arrayBuffer, offAttrs, cnt * 4);
    const dims = new Uint16Array(arrayBuffer, offDims, cnt * 2);
    const env = new Uint16Array(arrayBuffer, offEnv, cnt * 2);
    const layIdx = new Uint16Array(arrayBuffer, offLay, cnt);

    const { cx, cy, cz } = this.originOffset;
    const adx = this.sliceAlign?.dx || 0;
    const ady = this.sliceAlign?.dy || 0;
    const layers = s.hdr.layers || [];
    const clampI16 = (v) => (v < -32767 ? -32767 : (v > 32767 ? 32767 : (v | 0)));

    const seg0 = new Float32Array(cnt * 4);
    const seg1 = new Int16Array(cnt * 4);
    const miter = new Int8Array(cnt * 2);
    const col = new Uint8Array(cnt * 4);
    const px0 = new Float32Array(cnt), pz0 = new Float32Array(cnt);
    const px1 = new Float32Array(cnt), pz1 = new Float32Array(cnt);
    const pyM = new Float32Array(cnt);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    const colorFnSrc = s._colorFnSrc;
    const patchSrc = { attrs, dims, env, scarfU8: null };

    for (let k = 0; k < cnt; k++) {
      const li = layIdx[k];
      const lay = layers[li];
      if (!lay) continue;
      const c4 = k * 4;
      const x0 = (coords[c4] + adx) - cx;
      const z0 = -((coords[c4 + 1] + ady) - cy);
      const x1 = (coords[c4 + 2] + adx) - cx;
      const z1 = -((coords[c4 + 3] + ady) - cy);
      const d2 = k * 2;
      const isScarfFloor = (dims[d2] & 0x8000) !== 0;
      const isScarfTop = (dims[d2] & 0x4000) !== 0;
      const w = Math.max(0.15, (dims[d2] & 0x3fff) / 100.0);
      const hRaw = dims[d2 + 1] || 40;
      const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
      const zOff = ((hRaw >> 8) & 0xff) / 200.0;
      const segZTop = lay.z - zOff;
      const layH = lay.height || 0.2;
      const yMid = isScarfFloor ? ((segZTop - layH) + physH * 0.5) - cz : (segZTop - physH * 0.5) - cz;
      const fiP = attrs[c4];
      const hy = Math.max(0.01, ((isScarfFloor || isScarfTop) ? (physH * 0.96) : (physH * 1.02)) + _featHyBias(fiP));
      px0[k] = x0; pz0[k] = z0; px1[k] = x1; pz1[k] = z1; pyM[k] = yMid;
      seg1[c4 + 0] = clampI16(Math.round(yMid * 100));
      seg1[c4 + 1] = clampI16(Math.round(w * 200));
      seg1[c4 + 2] = clampI16(Math.round(hy * 200));
      seg1[c4 + 3] = clampI16(li);
      if (colorFnSrc) {
        const rgb = colorFnSrc(patchSrc, k);
        col[c4 + 0] = Math.max(0, Math.min(255, Math.round(rgb[0] * 255)));
        col[c4 + 1] = Math.max(0, Math.min(255, Math.round(rgb[1] * 255)));
        col[c4 + 2] = Math.max(0, Math.min(255, Math.round(rgb[2] * 255)));
        col[c4 + 3] = 255;
      }
      if (x0 < minX) minX = x0; if (x0 > maxX) maxX = x0;
      if (x1 < minX) minX = x1; if (x1 > maxX) maxX = x1;
      if (yMid < minY) minY = yMid; if (yMid > maxY) maxY = yMid;
      if (z0 < minZ) minZ = z0; if (z0 > maxZ) maxZ = z0;
      if (z1 < minZ) minZ = z1; if (z1 > maxZ) maxZ = z1;
    }

    // Compute exact per-layer miters (and snap closed-loop Z-seams) BEFORE packing Float32 seg0
    let pStart = 0;
    while (pStart < cnt) {
      const li = layIdx[pStart];
      let pEnd = pStart + 1;
      while (pEnd < cnt && layIdx[pEnd] === li) pEnd += 1;
      const pLen = pEnd - pStart;
      if (pLen > 1) {
        computeLayerMitersFromCoords(
          px0.subarray(pStart, pEnd),
          pz0.subarray(pStart, pEnd),
          px1.subarray(pStart, pEnd),
          pz1.subarray(pStart, pEnd),
          pyM.subarray(pStart, pEnd),
          pLen,
          miter.subarray(pStart * 2, pEnd * 2)
        );
      } else {
        miter[pStart * 2] = _MITER_OPEN_I8;
        miter[pStart * 2 + 1] = _MITER_OPEN_I8;
      }
      pStart = pEnd;
    }
    for (let k = 0; k < cnt; k++) {
      const c4 = k * 4;
      seg0[c4 + 0] = px0[k];
      seg0[c4 + 1] = pz0[k];
      seg0[c4 + 2] = px1[k];
      seg0[c4 + 3] = pz1[k];
    }

    this.clearRegionPatch();
    const g = new THREE.InstancedBufferGeometry();
    g.index = s.belowGeo.index;
    g.setAttribute('position', s.belowGeo.attributes.position);
    g.setAttribute('normal', s.belowGeo.attributes.normal);
    g.setAttribute('color', s.belowGeo.attributes.color);
    g.setAttribute('aCapX', s.belowGeo.attributes.aCapX);
    g.setAttribute('aSeg0', new THREE.InstancedBufferAttribute(seg0, 4));
    g.setAttribute('aSeg1', new THREE.InstancedBufferAttribute(seg1, 4));
    g.setAttribute('aMiter', new THREE.InstancedBufferAttribute(miter, 2, true));
    g.setAttribute('aCol', new THREE.InstancedBufferAttribute(col, 4, true));
    g.instanceCount = cnt;
    const pad = 1.6;
    g.boundingBox = new THREE.Box3(
      new THREE.Vector3(minX - pad, minY - pad, minZ - pad),
      new THREE.Vector3(maxX + pad, maxY + pad, maxZ + pad)
    );
    g.boundingSphere = new THREE.Sphere();
    g.boundingBox.getBoundingSphere(g.boundingSphere);

    const mat = s.makeCompactBeadMat(false, true);
    const mesh = new THREE.Mesh(g, mat);
    mesh.frustumCulled = true;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.visible = (s.belowMode !== 'single' && s.layerIdx > (s.minLayerIdx || 0));
    this.slice3dGroup.add(mesh);
    const meta = (qMeta && typeof qMeta === 'object' && !Array.isArray(qMeta)) ? qMeta : { camPos: qMeta };
    s.hiResPatch = {
      mesh, hdr: phdr, attrs, dims, env, count: cnt,
      camPos: meta.camPos || null,
      camDir: meta.camDir || null,
      visSpan: meta.visSpan || null,
      near: meta.near ?? null,
    };

    const layPad = ((cnt * 2) & 3) ? 2 : 0;
    const offMask = offLay + cnt * 2 + layPad;
    if (phdr.has_mask && s.patchMaskTex && Array.isArray(phdr.grid_bounds) && phdr.grid_bounds.length === 6 && arrayBuffer.byteLength >= offMask + 4096) {
      const maskBytes = new Uint8Array(arrayBuffer, offMask, 4096);
      const texData = s.patchMaskTex.image.data;
      for (let i = 0; i < 4096; i++) {
        const o = i * 4;
        texData[o] = maskBytes[i];
        texData[o + 1] = 0;
        texData[o + 2] = 0;
        texData[o + 3] = 255;
      }
      s.patchMaskTex.needsUpdate = true;
      const gb = phdr.grid_bounds;
      const gn = (phdr.mask_grid && phdr.mask_grid[0]) || 16;
      s.sliceCutUniforms.uPatchCadOffset.value.set(cx - adx, cy - ady, cz);
      s.sliceCutUniforms.uPatchGridMin.value.set(gb[0], gb[1], gb[2]);
      s.sliceCutUniforms.uPatchGridInv.value.set(
        gn / Math.max(1e-3, gb[3] - gb[0]),
        gn / Math.max(1e-3, gb[4] - gb[1]),
        gn / Math.max(1e-3, gb[5] - gb[2])
      );
      // Tight world XZ bounding box of active patch segments so base chunks outside the patch skip all vertex texture2D fetches!
      s.sliceCutUniforms.uPatchBox.value.set(minX - 2.0, minZ - 2.0, maxX + 2.0, maxZ + 2.0);
      s.sliceCutUniforms.uPatchUseMask.value = 1.0;
    } else {
      const [bx0, by0, bx1, by1] = phdr.box;
      const wxA = (bx0 + adx) - cx, wxB = (bx1 + adx) - cx;
      const wzA = -((by0 + ady) - cy), wzB = -((by1 + ady) - cy);
      s.sliceCutUniforms.uPatchBox.value.set(
        Math.min(wxA, wxB), Math.min(wzA, wzB),
        Math.max(wxA, wxB), Math.max(wzA, wzB)
      );
      s.sliceCutUniforms.uPatchUseMask.value = 0.0;
    }
    s.sliceCutUniforms.uPatchLayers.value.set(phdr.lmin, phdr.lmax);
    s.sliceCutUniforms.uPatchActive.value = 1.0;
    this._refreshBelowLayerVisibility();
    this.markDirty(2);
    return true;
  },

  _refreshBelowLayerVisibility() {
    if (!this.slice3d) return;
    const s = this.slice3d;
    const curIdx = s.layerIdx;
    const minIdx = s.minLayerIdx || 0;
    const lastIdx = Math.max(0, (s.hdr.layers?.length || 1) - 1);
    const showBelow = s.belowMode !== 'single' && curIdx > minIdx;
    const isCut = Boolean(s.hdr.has_open_shell) || (curIdx < lastIdx) || (minIdx > 0) || Boolean(this._camCutting);
    const curLay = s.hdr.layers?.[curIdx];
    const hasRawTop = Boolean(curLay && s.rawActiveLayer && s.rawActiveLayer.layer === curLay.layer);
    const segTotal = curLay ? (hasRawTop ? s.rawActiveLayer.count : (curLay.count || 0)) : 0;
    const atFullLayer = (s.segInLayer == null || s.segInLayer >= segTotal);
    const pHdr = s.hiResPatch?.hdr;
    const hasFindingOnCur = Boolean(this.highlightedFinding && curLay && this.highlightedFinding.layer === curLay.layer);
    // When scrolling down into a layer ALREADY smoothed inside hiResPatch (before /api/slice/layer/<N>/3d arrives),
    // let hiResPatch + masked base draw curIdx smoothly at 60fps instead of flashing coarse base topMesh!
    const patchCoversTop = Boolean(
      showBelow && s.hdr.simplified && !hasRawTop && atFullLayer && !hasFindingOnCur
      && pHdr && !pHdr.truncated && curIdx >= pHdr.lmin && curIdx <= pHdr.lmax
    );
    if (s.sliceCutUniforms) {
      s.sliceCutUniforms.uMinLayer.value = minIdx;
      s.sliceCutUniforms.uMaxLayer.value = curIdx;
      s.sliceCutUniforms.uPatchTopInclusive.value = patchCoversTop ? 1.0 : 0.0;
      s.sliceCutUniforms.uIsCut.value = isCut ? 1.0 : 0.0;
    }
    if (s.topMesh) s.topMesh.visible = !patchCoversTop;
    if (s.topJointMesh) s.topJointMesh.visible = !patchCoversTop;
    const maxBelow = patchCoversTop ? curIdx : (curIdx - 1);
    const applyChunks = (chunks) => {
      for (const ch of (chunks || [])) {
        if (!showBelow || maxBelow < ch.minLi || minIdx > ch.maxLi) {
          ch.mesh.visible = false;
          ch.mesh.geometry.instanceCount = 0;
        } else {
          ch.mesh.visible = true;
          ch.mesh.geometry.instanceCount = (maxBelow >= ch.maxLi)
            ? ch.count
            : (ch.layerEnd[maxBelow - ch.minLi] || 0);
        }
      }
    };
    applyChunks(s.shellChunks);
    applyChunks(s.interiorChunks);
    if (s.hiResPatch?.mesh) {
      s.hiResPatch.mesh.visible = showBelow;
    }
    this.markDirty(2);
  },

  setBelowLayerMode(mode) {
    if (!this.slice3d) return;
    const next = (mode === 'single') ? 'single' : 'solid';
    this.slice3d.belowMode = next;
    this._refreshBelowLayerVisibility();
    this._refreshSeamVisibility();
    this._updatePinScales();
    this.markDirty(2);
  },

  setSlice3DMinLayerIndex(minIdx) {
    if (!this.slice3d || !this.slice3d.hdr.layers.length) return 0;
    const s = this.slice3d;
    const clamped = Math.max(0, Math.min(s.layerIdx, Math.round(minIdx || 0)));
    s.minLayerIdx = clamped;
    this._refreshBelowLayerVisibility();
    this._refreshSeamVisibility();
    this._updatePinScales();
    setTelemetryBreadcrumb({ min_layer: clamped });
    return clamped;
  },

  // Ultra-fast (<3ms) analytical ray-plane + 2D segment hit-test across visible sliced layers.
  // When opts.currentLayerOnly is true (e.g. timeline < 100%), intersects ONLY the active layer
  // across ALL segments 0..src.count so tapping positions the print head as closely as possible
  // without ever switching layers!
  pickSliceMoveAtClient(clientX, clientY, opts = {}) {
    if (!this.slice3d || !this.slice3d.hdr.layers.length) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
    this._raycaster.setFromCamera(this._ndcFromClient(clientX, clientY), this.camera);
    const { origin: O, direction: D } = this._raycaster.ray;
    const { hdr, belowMode, layerIdx, minLayerIdx, segInLayer } = this.slice3d;
    const { cx, cy, cz } = this.originOffset;
    const bbox = hdr.bbox || [0, 0, 256, 256];
    const onlyCur = !!opts.currentLayerOnly;
    const minIdx = (onlyCur || belowMode === 'single') ? layerIdx : Math.max(0, Math.min(layerIdx, minLayerIdx || 0));

    let bestT = Infinity;
    let bestHit = null;
    // Screen-space consistent pick tolerance (~18px touch / ~12px mouse) so tapping beads works at every zoom
    // while tapping clear empty air beside the model cleanly toggles the HUD!
    const distCam = this.camera.position.distanceTo(this.controls.target);
    const worldH = 2 * distCam * Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5));
    const mmPerPx = worldH / Math.max(1, rect.height);
    const pxTol = onlyCur ? 18 : 11;
    const tol = THREE.MathUtils.clamp(mmPerPx * pxTol, 0.55, onlyCur ? 4.5 : 2.2);
    const tolSq = tol * tol;

    if (Math.abs(D.y) > 1e-4) {
      for (let li = layerIdx; li >= minIdx; li--) {
        const src = this._layerSource(li);
        if (!src) continue;
        const lay = src.lay;
        const segLimit = (!onlyCur && li === layerIdx) ? Math.max(0, Math.min(src.count, segInLayer ?? src.count)) : src.count;
        if (segLimit <= 0) continue;
        const yPlane = (lay.z - (lay.height || 0.2) * 0.5) - cz;
        const t = (yPlane - O.y) / D.y;
        if (t < (this.camera.near || 0.2) || t >= bestT) continue;
        const cadX = ((O.x + D.x * t) + cx) - (this.sliceAlign?.dx || 0);
        const cadY = (cy - (O.z + D.z * t)) - (this.sliceAlign?.dy || 0);
        if (cadX < bbox[0] - tol - 1 || cadX > bbox[2] + tol + 1 || cadY < bbox[1] - tol - 1 || cadY > bbox[3] + tol + 1) continue;

        let layBestD2 = tolSq;
        let layBestSeg = -1;
        const start = src.start;
        const coords = src.coords;
        const cSc = src.coordScale || 0;
        const cOx = src.coordOx || 0;
        const cOy = src.coordOy || 0;
        for (let s = 0; s < segLimit; s++) {
          const c4 = (start + s) * 4;
          const x0 = cSc ? (cOx + coords[c4] * cSc) : coords[c4];
          const y0 = cSc ? (cOy + coords[c4 + 1] * cSc) : coords[c4 + 1];
          const x1 = cSc ? (cOx + coords[c4 + 2] * cSc) : coords[c4 + 2];
          const y1 = cSc ? (cOy + coords[c4 + 3] * cSc) : coords[c4 + 3];
          const minX = x0 < x1 ? x0 : x1, maxX = x0 > x1 ? x0 : x1;
          if (cadX < minX - tol - 0.1 || cadX > maxX + tol + 0.1) continue;
          const minY = y0 < y1 ? y0 : y1, maxY = y0 > y1 ? y0 : y1;
          if (cadY < minY - tol - 0.1 || cadY > maxY + tol + 0.1) continue;
          const d2 = pointToSegDistSq2D(cadX, cadY, x0, y0, x1, y1);
          if (d2 < layBestD2) {
            layBestD2 = d2;
            layBestSeg = s;
          }
        }
        if (layBestSeg >= 0) {
          bestT = t;
          bestHit = {
            layerIdx: li,
            layer: lay.layer,
            segInLayer: layBestSeg + 1,
            worldPt: new THREE.Vector3(O.x + D.x * t, yPlane, O.z + D.z * t),
          };
        }
      }
    }
    return bestHit;
  },

  // Paint an Ableton-style feature/debug color minimap strip of the active layer into a 2D <canvas>
  paintLayerMinimap(canvas, layerIdx) {
    if (!canvas || !this.slice3d) return;
    const src = this._layerSource(layerIdx);
    const w = Math.max(120, Math.round(canvas.clientWidth || 400));
    const h = Math.max(8, Math.round(canvas.clientHeight || 10));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    if (!src || !src.count) return;
    const lay = src.lay;
    const colorFnSrc = this.slice3d._colorFnSrc;
    const useTopCol = (layerIdx === this.slice3d.layerIdx) && this.slice3d.topMesh?.instanceColor;
    const topColArr = useTopCol ? this.slice3d.topMesh.instanceColor.array : null;
    const start = src.start;
    const count = src.count;
    const img = ctx.createImageData(w, 1);
    const data = img.data;
    const matched = this._matchedFindingSegSet(lay, src);
    for (let x = 0; x < w; x++) {
      const si = Math.min(count - 1, Math.floor((x / w) * count));
      const o = x * 4;
      if (matched && matched.has(si)) {
        data[o] = 255; data[o + 1] = 36; data[o + 2] = 54; data[o + 3] = 255;
      } else {
        let lr, lg, lb;
        if (topColArr) {
          const c3 = si * 3;
          lr = topColArr[c3]; lg = topColArr[c3 + 1]; lb = topColArr[c3 + 2];
        } else if (colorFnSrc) {
          const rgb = colorFnSrc(src, start + si);
          lr = rgb[0]; lg = rgb[1]; lb = rgb[2];
        } else {
          lr = 0.6; lg = 0.65; lb = 0.7;
        }
        // Convert linear RGB back to sRGB for crisp 2D canvas display
        const r = Math.min(255, Math.round(Math.pow(Math.max(0, lr), 1 / 2.2) * 255));
        const g = Math.min(255, Math.round(Math.pow(Math.max(0, lg), 1 / 2.2) * 255));
        const b = Math.min(255, Math.round(Math.pow(Math.max(0, lb), 1 / 2.2) * 255));
        data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 215;
      }
    }
    for (let y = 0; y < h; y++) ctx.putImageData(img, 0, y);
  },

  setShowSeams3D(show) {
    if (!this.slice3d) return;
    this.slice3d.showSeams = !!show;
    // Re-apply colors so scarf seam start->end gradient toggles cleanly together with Z-seam dots
    this.setSlice3DColorMode(this.slice3d.colorMode || 'feature');
  },

  setSlice3DLayerIndex(idx, segInLayer = null, opts = {}) {
    if (!this.slice3d || !this.slice3d.hdr.layers.length) return;
    const s = this.slice3d;
    const layers = s.hdr.layers;
    const prevIdx = s.layerIdx;
    const clamped = Math.max(0, Math.min(layers.length - 1, idx));
    const lay = layers[clamped];
    if (s.rawActiveLayer && s.rawActiveLayer.layer !== lay.layer) {
      s.rawActiveLayer = null;
    }
    if ((s.minLayerIdx || 0) > clamped) {
      s.minLayerIdx = clamped;
    }
    const src = this._layerSource(clamped);
    const totalCnt = src ? src.count : (lay.count || 0);
    const segN = segInLayer == null ? totalCnt : Math.max(0, Math.min(totalCnt, segInLayer));
    s.layerIdx = clamped;
    s.segInLayer = segN;
    this._syncTopLayerBuffers(false);
    // Below layers live in compact 2-draw-call GPU buffers clipped by [uMinLayer, uMaxLayer); active layer lives in topMesh + topJointMesh
    this._refreshBelowLayerVisibility();
    this._refreshSeamVisibility();
    s.topMesh.count = segN;
    if (s.topJointMesh && s.topSegJointCount) {
      const topJCount = (segN > 0 && totalCnt > 0) ? (s.topSegJointCount[Math.min(totalCnt - 1, segN - 1)] || 0) : 0;
      s.topJointMesh.count = topJCount;
    }
    if (s.seamMesh) {
      s.seamMesh.count = lay.seam_start || 0;
    }
    if (s.topSeamMesh) {
      const ss = lay.seam_start || 0;
      const sc = lay.seam_count || 0;
      const sSegs = s.seamSegs;
      let visSeams = 0;
      if (segN > 0 && sc > 0 && sSegs) {
        const scaleRatio = (lay.raw_count && totalCnt > 0 && !src?.isRaw) ? (lay.raw_count / totalCnt) : 1;
        const cmpSeg = segN * scaleRatio;
        for (let k = 0; k < sc; k++) {
          const triggerSeg = sSegs[ss + k];
          if (triggerSeg <= cmpSeg) visSeams = k + 1;
          else break;
        }
      }
      s.topSeamMesh.count = visSeams;
    }
    this._updateNozzleMarker(lay, segN);
    this._updatePinScales();
    this.markDirty(2);
    setTelemetryBreadcrumb({ active_layer: clamped, min_layer: s.minLayerIdx || 0 });
  },

  setNozzleKeepVisibleAtEnd(keep) {
    this._nozzleKeepVisibleAtEnd = !!keep;
    if (this.slice3d) {
      const lay = this.slice3d.hdr.layers?.[this.slice3d.layerIdx];
      const src = this._layerSource(this.slice3d.layerIdx);
      if (lay) this._updateNozzleMarker(lay, this.slice3d.segInLayer ?? src?.count ?? lay.count);
    }
  },

  setNozzlePose(pose = null) {
    this._nozzlePoseOverride = pose;
    if (this.slice3d) {
      const lay = this.slice3d.hdr.layers?.[this.slice3d.layerIdx];
      const src = this._layerSource(this.slice3d.layerIdx);
      if (lay) this._updateNozzleMarker(lay, this.slice3d.segInLayer ?? src?.count ?? lay.count);
    }
  },

  _updateNozzleMarker(lay, segN) {
    const pose = this._nozzlePoseOverride;
    const keepAtEnd = this._nozzleKeepVisibleAtEnd || !!(pose && pose.forceVisible);
    const src = this.slice3d ? this._layerSource(this.slice3d.layerIdx) : null;
    const totalCnt = src ? src.count : (lay?.count || 0);
    if (!this.slice3d || !lay || !src || this.view3dMode === 'model' || (segN >= totalCnt && !keepAtEnd)) {
      this.nozzleGroup.visible = false;
      if (this._transitionTrail) this._transitionTrail.visible = false;
      if (this._amsStations) this._amsStations.visible = false;
      return;
    }
    const segAbs = segN > 0 ? Math.min(src.start + totalCnt - 1, src.start + segN - 1) : src.start;
    if (!src.isRaw && segAbs >= (this.slice3d.hdr.seg_total || 0)) {
      this.nozzleGroup.visible = false;
      return;
    }
    const { cx, cy, cz } = this.originOffset;
    const adx = this.sliceAlign?.dx || 0;
    const ady = this.sliceAlign?.dy || 0;
    let x, y, z;
    if (pose && Array.isArray(pose.pos) && pose.pos.length >= 3) {
      x = (pose.pos[0] + adx) - cx;
      y = pose.pos[2] - cz;
      z = -((pose.pos[1] + ady) - cy);
    } else {
      const c4 = segAbs * 4;
      const cSc = src.coordScale || 0;
      const cOx = src.coordOx || 0;
      const cOy = src.coordOy || 0;
      const rx = segN > 0 ? src.coords[c4 + 2] : src.coords[c4];
      const ry = segN > 0 ? src.coords[c4 + 3] : src.coords[c4 + 1];
      x = ((cSc ? (cOx + rx * cSc) : rx) + adx) - cx;
      z = -(((cSc ? (cOy + ry * cSc) : ry) + ady) - cy);
      y = lay.z - cz;
    }
    this.nozzleGroup.position.set(x, y, z);
    const isRetracted = !!(pose && pose.retracted);
    // Match the molten filament puddle & stream color, width, and bead cross-section dynamically — hide when retracted!
    if (this._nozFilamentMat && this.slice3d.topMesh?.instanceColor) {
      const colArr = this.slice3d.topMesh.instanceColor.array;
      const localSi = Math.max(0, Math.min(totalCnt - 1, segAbs - src.start));
      const c3 = localSi * 3;
      const r = colArr[c3] ?? 0.9;
      const g = colArr[c3 + 1] ?? 0.6;
      const b = colArr[c3 + 2] ?? 0.2;
      this._nozFilamentMat.color.setRGB(r, g, b);
    }
    if (this._nozFilamentMesh) {
      this._nozFilamentMesh.visible = !isRetracted;
      if (!isRetracted && src.dims) {
        const d2 = segAbs * 2;
        const dim0 = src.dims[d2] || 0;
        const isScarfFloor = (dim0 & 0x8000) !== 0;
        const isScarfTop = (dim0 & 0x4000) !== 0;
        const wMm = Math.max(0.15, (dim0 & 0x3fff) / 100.0);
        const ws = THREE.MathUtils.clamp(wMm / 0.42, 0.72, 1.24);
        const layH = lay.height || 0.2;
        const hRaw = src.dims[d2 + 1] || 40;
        const physH = Math.max(0.015, (hRaw & 0xff) / 200.0);
        const zOff = ((hRaw >> 8) & 0xff) / 200.0;
        const hy = (isScarfFloor || isScarfTop) ? (physH * 0.96) : (physH * 1.02);
        const localYMid = (isScarfFloor ? (-layH + physH * 0.5) : (-physH * 0.5)) - zOff;
        if (this._nozPuddleMesh) {
          this._nozPuddleMesh.position.y = localYMid;
          this._nozPuddleMesh.scale.set(wMm * 1.003, hy, wMm * 1.003);
        }
        if (this._nozNeckMesh) {
          const neckBotY = (localYMid + 0.50 * hy) - 0.025;
          this._nozNeckMesh.position.y = neckBotY;
          this._nozNeckMesh.scale.set(ws, Math.max(0.05, 0.44 - neckBotY), ws);
        }
      }
    }
    this.nozzleGroup.visible = true;

    // Update optional active transition trail (wipe / Z-hop / travel / AMS) & perimeter AMS station indicators
    if (this._transitionTrail) {
      const trail = pose && Array.isArray(pose.trail) && pose.trail.length >= 2 ? pose.trail : null;
      if (trail) {
        const pts = trail.map((pt) => new THREE.Vector3((pt[0] + adx) - cx, pt[2] - cz + 0.04, -((pt[1] + ady) - cy)));
        this._transitionTrail.geometry?.dispose();
        this._transitionTrail.geometry = new THREE.BufferGeometry().setFromPoints(pts);
        this._transitionTrail.computeLineDistances();
        const tag = pose.tag || '';
        const col = tag === 'wipe' ? 0xf5b942 : (tag === 'ams' ? 0xda7eff : 0x5cc4ff);
        this._transitionTrailMat.color.setHex(col);
        this._transitionTrail.visible = true;
      } else {
        this._transitionTrail.visible = false;
      }
    }
    if (this._amsStations) {
      const showAms = !!(pose && pose.tag === 'ams' && this.buildPlateMode);
      this._amsStations.visible = showAms;
      if (showAms && pose.pos) {
        const [pxMm, pyMm] = pose.pos;
        const atCutter = pxMm <= 12 && pyMm <= 24;
        const atWiper = pyMm >= 245 && pxMm >= 78;
        const atChute = pyMm >= 245 && pxMm < 78;
        this._amsCutterMesh.material.opacity = atCutter ? 0.92 : 0.30;
        this._amsChuteMesh.material.opacity = atChute ? 0.92 : 0.30;
        this._amsWiperMesh.material.opacity = atWiper ? 0.92 : 0.30;
      }
    }
  },

  setSlice3DColorMode(colorMode) {
    if (!this.slice3d) return;
    const s = this.slice3d;
    s.colorMode = colorMode || 'feature';
    const { hdr, attrs, dims, env, scarfU8, shellChunks, interiorChunks, hiResPatch, showSeams } = s;
    const tmp = new THREE.Color();

    const featRgb = (hdr.feat_colors || []).map((hx) => { tmp.set(hx || '#bbbbbb'); return [tmp.r, tmp.g, tmp.b]; });
    const filRgb = (hdr.filament_colours || ['#DCDCDC']).map((hx) => {
      const c = (hx || '#DCDCDC').toLowerCase();
      tmp.set((c === '#000000' || c === '#161616') ? '#3a3f4a' : hx);
      return [tmp.r, tmp.g, tmp.b];
    });
    const fallbackRgb = [0.62, 0.65, 0.70];
    const seamOuterRgb = (() => { tmp.set('#6d788c'); return [tmp.r, tmp.g, tmp.b]; })();
    const dimRgb = (() => { tmp.set('#3b414d'); return [tmp.r, tmp.g, tmp.b]; })();
    // Harmonious scarf seam gradient (complements warm amber outer walls):
    // Start = Frost White (#eef2f6) -> Mid = Glacier Steel (#7baed6) -> End = Deep Slate-Indigo (#3f569c)
    const scStart = new THREE.Color('#eef2f6');
    const scMid = new THREE.Color('#7baed6');
    const scEnd = new THREE.Color('#3f569c');
    const scarfGrad = (t) => {
      const u = Math.max(0, Math.min(1, t));
      if (u <= 0.5) tmp.copy(scStart).lerp(scMid, u * 2);
      else tmp.copy(scMid).lerp(scEnd, (u - 0.5) * 2);
      return [tmp.r, tmp.g, tmp.b];
    };
    const paintScarfOverlay = colorMode === 'seam' || !!showSeams;

    const [tLo, tHi] = hdr.temp_range || [190, 230];
    const tSpan = tHi > tLo + 0.5 ? (tHi - tLo) : 40;
    const tBase = tHi > tLo + 0.5 ? tLo : (tLo - 20);
    const [hLo, hHi] = hdr.height_range || [0.08, 0.24];
    const hSpan = hHi > hLo + 0.005 ? (hHi - hLo) : 0.16;
    const [wLo, wHi] = hdr.width_range || [0.35, 0.55];
    const wSpan = wHi > wLo + 0.005 ? (wHi - wLo) : 0.20;

    const colorFnSrc = (src, i) => {
      const a4 = i * 4;
      const fi = src.attrs[a4];
      const fil = src.attrs[a4 + 1];
      const spU8 = src.attrs[a4 + 2];
      const flU8 = src.attrs[a4 + 3];
      const sv = src.scarfU8 ? src.scarfU8[i] : 0;
      if (paintScarfOverlay && sv > 0) return scarfGrad((sv - 1) / 254);
      if (colorMode === 'filament') return filRgb[fil] || filRgb[0] || fallbackRgb;
      if (colorMode === 'speed') {
        const [r, g, b] = heatRgb(spU8 / 255);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'flow') {
        const [r, g, b] = heatRgb(flU8 / 255);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'temp') {
        const tempC = (src.env[i * 2] || 2200) / 10.0;
        const [r, g, b] = heatRgb((tempC - tBase) / tSpan);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'fan') {
        const fanPct = (src.env[i * 2 + 1] || 0) / 10.0;
        const [r, g, b] = heatRgb(fanPct / 100.0);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'height') {
        const physH = ((src.dims[i * 2 + 1] || 40) & 0xff) / 200.0;
        const [r, g, b] = heatRgb((physH - hLo) / hSpan);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'width') {
        const wMm = (src.dims[i * 2] & 0x3fff) / 100.0;
        const [r, g, b] = heatRgb((wMm - wLo) / wSpan);
        tmp.setRGB(r, g, b, THREE.SRGBColorSpace);
        return [tmp.r, tmp.g, tmp.b];
      }
      if (colorMode === 'seam') return fi === 0 ? seamOuterRgb : dimRgb;
      return featRgb[fi] || fallbackRgb;
    };
    const baseSrc = { attrs, dims, env, scarfU8 };
    const colorFn = (i) => colorFnSrc(baseSrc, i);
    s._colorFnSrc = colorFnSrc;
    s._colorFn = colorFn;

    const paintPacked = (mesh, srcIdxArr, count) => {
      if (!mesh || count <= 0) return;
      const colAttr = mesh.geometry.attributes.aCol;
      const arr = colAttr.array;
      for (let k = 0; k < count; k++) {
        const rgb = colorFn(srcIdxArr[k]);
        const o4 = k * 4;
        arr[o4 + 0] = Math.max(0, Math.min(255, Math.round(rgb[0] * 255)));
        arr[o4 + 1] = Math.max(0, Math.min(255, Math.round(rgb[1] * 255)));
        arr[o4 + 2] = Math.max(0, Math.min(255, Math.round(rgb[2] * 255)));
        arr[o4 + 3] = 255;
      }
      colAttr.needsUpdate = true;
    };
    for (const ch of (shellChunks || [])) paintPacked(ch.mesh, ch.srcIdx, ch.count);
    for (const ch of (interiorChunks || [])) paintPacked(ch.mesh, ch.srcIdx, ch.count);
    if (hiResPatch && hiResPatch.count > 0) {
      const colAttr = hiResPatch.mesh.geometry.attributes.aCol;
      const arr = colAttr.array;
      const patchSrc = { attrs: hiResPatch.attrs, dims: hiResPatch.dims, env: hiResPatch.env, scarfU8: null };
      for (let k = 0; k < hiResPatch.count; k++) {
        const rgb = colorFnSrc(patchSrc, k);
        const o4 = k * 4;
        arr[o4 + 0] = Math.max(0, Math.min(255, Math.round(rgb[0] * 255)));
        arr[o4 + 1] = Math.max(0, Math.min(255, Math.round(rgb[1] * 255)));
        arr[o4 + 2] = Math.max(0, Math.min(255, Math.round(rgb[2] * 255)));
        arr[o4 + 3] = 255;
      }
      colAttr.needsUpdate = true;
    }

    this._syncTopLayerBuffers(true);
    this._refreshSeamVisibility();
    const curLay = hdr.layers?.[s.layerIdx];
    const curSrc = this._layerSource(s.layerIdx);
    if (curLay) this._updateNozzleMarker(curLay, s.segInLayer ?? curSrc?.count ?? curLay.count);
    this.markDirty(2);
  },

  getSliceMoveInfo(layerIdx, segInLayer) {
    if (!this.slice3d) return null;
    const src = this._layerSource(layerIdx);
    if (!src || !src.count) return null;
    const lay = src.lay;
    const idx = Math.max(0, Math.min(src.count - 1, Math.round(segInLayer) - 1));
    const fi = src.attrs?.[(src.start + idx) * 4];
    const featName = this.slice3d.hdr.feat_names?.[fi] || 'Extrusion';
    const featHex = this.slice3d.hdr.feat_colors?.[fi] || '#3da5ff';
    return { layer: lay.layer, z: lay.z, seg: idx + 1, total: src.count, feature: featName, hex: featHex };
  }
};
