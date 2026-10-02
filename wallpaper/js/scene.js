/*
 * Animated background that recreates the "Dark Girl" scene's look in WebGL:
 * gradient backdrop + portrait + earring layers, slow cloud-motion drift,
 * and audio-reactive chromatic aberration + pulse.
 *
 * Also owns the audio feed (HUD.audio) for anything else that wants to react.
 * Falls back to plain stacked <img> layers if WebGL / textures are unavailable.
 */
// lastAt: performance.now() of the newest sample from wallpaper engine (0 = none yet); lastLoudAt:
// the newest one that carried real sound (a band above 2%, before the automatic gain). the settings panel reads both to tell
// no feed at all (we's audio recording off) from a feed of silence (we recording a device nothing
// plays through) from music that is simply quiet
// helperAt: performance.now() of the newest frame from the companion's loopback feed (0 = none or
// gone quiet); while it is fresh that feed owns HUD.audio and the wallpaper engine listener stands down
HUD.audio = { bass: 0, bassAvg: 0, beat: 0, treble: 0, level: 0, bands: new Float32Array(64), lastAt: 0, lastLoudAt: 0, helperAt: 0 };

HUD.scene = (function () {
  const THEME = 'themes/darkgirl/';
  const VS = `
    attribute vec2 p; varying vec2 v;
    void main() { v = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5); gl_Position = vec4(p, 0.0, 1.0); }`;
  const FS = `
    precision highp float;
    varying vec2 v;
    uniform sampler2D uGirl, uEarring;
    uniform vec2 uScale, uShift;
    uniform vec3 uTop, uBottom;
    uniform float uTime, uMotion, uEarringOn, uCA, uPulse, uGrain;

    vec4 tex(sampler2D s, vec2 u) {
      if (u.x < 0.0 || u.x > 1.0 || u.y < 0.0 || u.y > 1.0) return vec4(0.0);
      return texture2D(s, u);
    }
    vec3 scene(vec2 u) {
      vec3 c = mix(uTop, uBottom, clamp(u.y + 0.26, 0.0, 1.0));      // the scene's gradient layer
      vec4 g = tex(uGirl, u);    c = mix(c, g.rgb, g.a);
      vec4 e = tex(uEarring, u); c = mix(c, e.rgb, e.a * uEarringOn);
      return c;
    }
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

    void main() {
      vec2 u = (v - 0.5) * uScale + 0.5 + uShift;                      // uShift: mouse parallax
      // cloud motion: slow, low-frequency UV drift
      float t = uTime * 0.35;
      u += uMotion * 0.0011 * vec2(sin(u.y * 7.0 + t) + 0.5 * sin(u.y * 13.0 - t * 1.3),
                                    cos(u.x * 5.0 + t * 0.8) + 0.5 * cos(u.x * 11.0 + t * 1.1));
      // chromatic aberration (scene offsets R +.0075, G -.0075, B -.015), scaled by audio
      vec2 d = vec2(uCA, 0.0);
      vec3 col = vec3(scene(u + d * 0.0075).r, scene(u - d * 0.0075).g, scene(u - d * 0.015).b);
      col *= 1.0 + uPulse;                                               // treble pulse
      float vig = smoothstep(1.25, 0.35, length((v - 0.5) * vec2(1.3, 1.0)));
      col *= mix(0.78, 1.0, vig);
      col += (hash(v * 1000.0 + fract(uTime)) - 0.5) * uGrain;          // film grain
      gl_FragColor = vec4(col, 1.0);
    }`;

  let gl, canvas, textures = {};
  const uni = {};
  let mode = 'none';
  const opts = { colored: false, earring: true, motion: 1, audio: true, brightness: 1, glitch: 0.25, audioGain: 1, mouse: 0 };
  // mouse response: the cursor as -0.5..0.5 of the screen (target) and the eased value the shader
  // gets (shift), so the parallax glides instead of snapping. leaving the page recentres it
  const pointer = { tx: 0, ty: 0, x: 0, y: 0 };
  document.addEventListener('mousemove', (e) => { pointer.tx = e.clientX / innerWidth - 0.5; pointer.ty = e.clientY / innerHeight - 0.5; });
  document.addEventListener('mouseleave', () => { pointer.tx = 0; pointer.ty = 0; });
  let lastFrame = 0;

  const load = (src) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });

  function initGL(images) {
    canvas = document.getElementById('bg-canvas');
    const attrs = { antialias: false, premultipliedAlpha: false };
    gl = canvas.getContext('webgl2', attrs) || canvas.getContext('webgl', attrs);
    if (!gl) throw new Error('no webgl');
    const shader = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, shader(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    for (const n of ['uGirl', 'uEarring', 'uScale', 'uShift', 'uTop', 'uBottom', 'uTime', 'uMotion', 'uEarringOn', 'uCA', 'uPulse', 'uGrain']) {
      uni[n] = gl.getUniformLocation(prog, n);
    }
    const isGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    for (const [name, img] of Object.entries(images)) {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img); // throws if file:// taints
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (isGL2) {
        gl.generateMipmap(gl.TEXTURE_2D); // 4K -> 1440p downscale stays crisp on fine hair lines
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      }
      textures[name] = t;
    }
    textures.w = images.bw.naturalWidth;
    textures.h = images.bw.naturalHeight;
    resize();
    window.addEventListener('resize', resize);
    mode = 'webgl';
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(innerWidth * dpr);
    canvas.height = Math.round(innerHeight * dpr);
    gl.viewport(0, 0, canvas.width, canvas.height);
  }

  function frame(now) {
    requestAnimationFrame(frame);
    if (now - lastFrame < 1000 / 40) return; // ~40fps is plenty for a background
    lastFrame = now;
    if (mode !== 'webgl' || !canvas.classList.contains('on')) return;

    const a = HUD.audio;
    // cover-fit the 16:9 art, with ~1% headroom so the drift never shows an edge
    const va = innerWidth / innerHeight, ta = textures.w / textures.h;
    // the extra zoom is headroom for the parallax, so a full shift never uncovers an edge
    const zoom = 1.01 + 0.012 * opts.mouse;
    pointer.x += (pointer.tx - pointer.x) * 0.08; pointer.y += (pointer.ty - pointer.y) * 0.08;
    // the scene leans away from the cursor (uv moves with it), at most ~0.6% of the art
    gl.uniform2f(uni.uShift, pointer.x * 0.012 * opts.mouse, pointer.y * 0.012 * opts.mouse);
    const b = opts.brightness;
    gl.uniform2f(uni.uScale, (va > ta ? 1 : va / ta) / zoom, (va > ta ? ta / va : 1) / zoom);
    gl.uniform3f(uni.uTop, 0.173 * b, 0.173 * b, 0.173 * b);
    gl.uniform3f(uni.uBottom, Math.min(1, 0.96 * b), Math.min(1, 0.96 * b), Math.min(1, 0.96 * b));
    gl.uniform1f(uni.uTime, (now / 1000) % 3600);
    gl.uniform1f(uni.uMotion, opts.motion);
    gl.uniform1f(uni.uEarringOn, opts.earring ? 1 : 0);
    // Glitch only flickers on beats (not loudness), scaled by the user's intensity.
    // At 25% a peak kick shifts channels ~1.5-3px on 1440p; 100% is the dramatic look.
    // sensitivity multiplies what the detector reports, capped at 1 so 200% makes soft kicks
    // land like hard ones rather than overdriving the effect past its designed peak
    const beat = Math.min(1, a.beat * opts.audioGain), treble = Math.min(1, a.treble * opts.audioGain);
    gl.uniform1f(uni.uCA, opts.audio ? Math.pow(beat, 1.5) * 0.32 * opts.glitch : 0);
    gl.uniform1f(uni.uPulse, opts.audio ? treble * 0.05 * Math.min(1, opts.glitch * 2) : 0);
    gl.uniform1f(uni.uGrain, 0.018);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, opts.colored ? textures.colored : textures.bw);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, textures.earring);
    gl.uniform1i(uni.uGirl, 0);
    gl.uniform1i(uni.uEarring, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  function fallbackCss() {
    const box = document.getElementById('bg-layers');
    box.innerHTML = `<img id="bg-girl" alt=""><img id="bg-earring" alt="" src="${THEME}earring.png">`;
    mode = 'css';
    applyOpts();
  }

  function applyOpts() {
    if (mode === 'css') {
      document.getElementById('bg-girl').src = THEME + (opts.colored ? 'colored' : 'bw') + '.png';
      document.getElementById('bg-earring').style.display = opts.earring ? '' : 'none';
    }
    const on = HUD.backgrounds.themeOn(HUD.props); // a background folder keeps the scene off
    document.body.classList.toggle('themed', on && mode !== 'none');
    document.getElementById('bg-canvas').classList.toggle('on', on && mode === 'webgl');
    document.getElementById('bg-layers').classList.toggle('on', on && mode === 'css');
  }

  // ---------------------------------------------------------------- audio
  function initAudio() {
    if (typeof window.wallpaperRegisterAudioListener !== 'function') return;
    const a = HUD.audio;
    const ease = (prev, next) => (next > prev ? prev + (next - prev) * 0.6 : prev * 0.88);
    // automatic gain: the feed is post-mix, so a player whose own volume sits low (speakers
    // with a hardware knob invite that) delivers peaks of a few percent, and a beat detector
    // tuned for full-scale music never fires. the bands are scaled by the loudest recent
    // level instead: `peak` follows the raw maximum and decays over ~15s, gain is capped at
    // 10x so silence and noise are not pumped up into fake kicks. seen 2026-09-22: spotify at
    // ~8% peak through pebble speakers, glitch dead until the test button
    let peak = 0;
    window.wallpaperRegisterAudioListener((arr) => {
      if (performance.now() - a.helperAt < HELPER_FRESH_MS) return; // the loopback feed is live
      a.lastAt = performance.now();
      // 128 values: 64 left + 64 right, low -> high frequency
      let bass = 0, treble = 0, sum = 0, rawMax = 0;
      for (let i = 0; i < 64; i++) rawMax = Math.max(rawMax, (arr[i] + arr[i + 64]) / 2);
      peak = Math.max(rawMax, peak * 0.998);
      const gain = 1 / Math.max(0.1, peak);
      for (let i = 0; i < 64; i++) {
        const raw = (arr[i] + arr[i + 64]) / 2;
        if (raw > 0.02) a.lastLoudAt = a.lastAt; // raw, not gained: the settings hint wants the true level
        const x = Math.min(1, raw * gain);
        a.bands[i] = a.bands[i] * 0.5 + x * 0.5;
        sum += x;
        if (i < 6) bass += x;
        if (i >= 36 && i < 56) treble += x;
      }
      const bassNow = Math.min(1, (bass / 6) * 1.4);
      a.bass = ease(a.bass, bassNow);
      a.treble = ease(a.treble, Math.min(1, (treble / 20) * 2.5));
      a.level = ease(a.level, Math.min(1, (sum / 64) * 2));
      // beat = bass jumping above its own ~1s average, measured relative to that average (a
      // kick lifts the bass 30-100% over the sustain around it whatever the absolute level),
      // from the unsmoothed bass so the transient is not blunted twice. loud sustained music
      // keeps a high average, so only real kicks register; decays quickly between hits.
      // a fixed margin on the absolute level (the old rule) never fired on moderate signals
      a.bassAvg += (bassNow - a.bassAvg) * 0.04;
      // the 0.08 floor keeps noise transients in near-silence from reading as full kicks
      const spike = Math.max(0, Math.min(1, (bassNow / Math.max(0.08, a.bassAvg) - 1.25) * 2));
      a.beat = Math.max(spike, a.beat * 0.75);
    });
  }

  // the companion's loopback feed (issue #3, config audio.loopback): the helper computes 16 bands
  // plus bass / treble / level / beat from the default output device at ~30 Hz, already smoothed
  // and gated on real sound, so the values go straight in. {active:false} = 2 s of silence
  const HELPER_FRESH_MS = 500;
  /**
   * Feeds HUD.audio from the companion's 'audio' messages.
   *
   * @returns {void}
   */
  function initHelperAudio() {
    const a = HUD.audio;
    const unit = (v) => Math.max(0, Math.min(1, Number(v) || 0));
    HUD.on('audio', (m) => {
      if (!m.active) {
        a.helperAt = 0;
        a.bass = a.treble = a.level = a.beat = 0;
        a.bands.fill(0);
        return;
      }
      const now = performance.now();
      a.helperAt = a.lastAt = a.lastLoudAt = now;
      const b = Array.isArray(m.b) && m.b.length ? m.b : [0];
      for (let i = 0; i < 64; i++) a.bands[i] = unit(b[Math.floor((i * b.length) / 64)]);
      a.bass = unit(m.bass);
      a.treble = unit(m.treble);
      a.level = unit(m.lvl);
      a.beat = unit(m.beat);
      a.bassAvg += (a.bass - a.bassAvg) * 0.04;
    });
  }

  async function start() {
    initAudio();
    initHelperAudio();
    requestAnimationFrame(frame);
    HUD.onProps((p) => {
      opts.colored = !!p.theme_colored;
      opts.earring = p.theme_earring !== false;
      opts.motion = p.theme_motion === false ? 0 : 1;
      opts.audio = p.theme_audio !== false;
      opts.brightness = Number(p.theme_brightness ?? 100) / 100;
      opts.glitch = Number(p.theme_glitch ?? 25) / 100;
      opts.audioGain = Number(p.theme_audio_gain ?? 100) / 100;
      opts.mouse = Number(p.theme_mouse ?? 0) / 100;
      if (mode !== 'none') applyOpts();
    });
    let images;
    try {
      const [bw, colored, earring] = await Promise.all(['bw', 'colored', 'earring'].map((n) => load(THEME + n + '.png')));
      images = { bw, colored, earring };
    } catch {
      return; // theme not extracted — keep the plain gradient background
    }
    try { initGL(images); } catch (e) { console.warn('scene: WebGL unavailable, using CSS layers', e); fallbackCss(); }
    applyOpts();
  }

  return { start, mode: () => mode };
})();
