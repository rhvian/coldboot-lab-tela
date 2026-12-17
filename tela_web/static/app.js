const state = {
  tab: "video",
  status: null,
  vRefs: [], // {name, path, kind, url}
  flStart: null,
  flEnd: null,
  imgRef: null, // {path, url, w, h}
  maskDirty: false,
  pickerTarget: null,
  activeJobId: null,
  activeVideoId: null,
  pollTimer: null,
  recentOutputs: [],
};

const $ = (id) => document.getElementById(id);

function toast(msg, type = "") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  const txt = await r.text();
  let data = {};
  try { data = JSON.parse(txt); } catch { data = { raw: txt }; }
  if (!r.ok) {
    const errMsg = data?.error?.message || data?.error || data?.raw || `HTTP ${r.status}`;
    throw new Error(errMsg);
  }
  return data;
}

// Navigation
document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const t = btn.dataset.tab;
    state.tab = t;
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${t}`));
    const wide = ["gallery", "engine", "console"].includes(t);
    $("app-shell").classList.toggle("wide-mode", wide);
    if (t === "gallery") loadGallery();
    if (t === "console") refreshLogs();
  });
});

$("btn-go-engine").onclick = () => document.querySelector('.nav-btn[data-tab="engine"]').click();

// Prompt tag insertion
document.querySelectorAll("[data-insert-target]").forEach((btn) => {
  btn.onclick = () => {
    const ta = $(btn.dataset.insertTarget);
    const tag = btn.dataset.insert;
    const pos = ta.selectionStart ?? ta.value.length;
    ta.value = ta.value.slice(0, pos) + tag + ta.value.slice(pos);
    ta.focus();
  };
});

// Resolution chips
document.querySelectorAll("[data-res-w]").forEach((chip) => {
  chip.onclick = () => {
    const p = chip.dataset.target;
    chip.parentElement.querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    $(`${p}-width`).value = chip.dataset.resW;
    $(`${p}-height`).value = chip.dataset.resH;
  };
});

// Frame -> seconds hints
function bindFrameHint(inputId, hintId) {
  const upd = () => {
    const f = parseInt($(inputId).value || "24", 10);
    $(hintId).textContent = `${(f / 24).toFixed(1)}s @24fps`;
  };
  $(inputId).addEventListener("input", upd);
  upd();
}
bindFrameHint("v-frames", "v-sec-hint");
bindFrameHint("fl-frames", "fl-sec-hint");

$("btn-v-rand").onclick = () => {
  $("v-seed").value = Math.floor(Math.random() * 2147483647);
};

// File upload helper
async function uploadFile(file) {
  const fd = new FormData();
  fd.append("file", file);
  return await api("/api/upload", { method: "POST", body: fd });
}

function wireDropzone(zoneId, inputId, onFiles) {
  const z = $(zoneId);
  const inp = $(inputId);
  z.onclick = () => inp.click();
  inp.onchange = () => { if (inp.files.length) onFiles(Array.from(inp.files)); inp.value = ""; };
  z.ondragover = (e) => { e.preventDefault(); z.classList.add("dragover"); };
  z.ondragleave = () => z.classList.remove("dragover");
  z.ondrop = (e) => {
    e.preventDefault(); z.classList.remove("dragover");
    if (e.dataTransfer.files.length) onFiles(Array.from(e.dataTransfer.files));
  };
}

// Ref2VA refs
function renderVRefs() {
  const box = $("v-ref-list");
  box.innerHTML = "";
  state.vRefs.forEach((r, i) => {
    const row = document.createElement("div");
    row.className = "ref-item";
    const thumb = r.kind === "image"
      ? `<img src="${r.url}" />`
      : `<div style="width:42px;height:42px;border-radius:6px;background:#1a2436;display:grid;place-items:center;font-family:var(--mono);font-size:11px;color:var(--cyan)">${r.kind.toUpperCase().slice(0,3)}</div>`;
    row.innerHTML = `${thumb}
      <div class="ref-meta">
        <div class="ref-name">${r.name}</div>
        <div class="ref-sub">${r.path}</div>
      </div>
      <button class="btn btn-sm btn-red">删</button>`;
    row.querySelector("button").onclick = () => { state.vRefs.splice(i, 1); renderVRefs(); };
    box.appendChild(row);
  });
}

wireDropzone("v-dropzone", "v-file-input", async (files) => {
  for (const f of files) {
    try {
      const up = await uploadFile(f);
      state.vRefs.push(up);
      renderVRefs();
      toast(`已上传参考素材: ${up.orig_name}`, "ok");
    } catch (e) { toast(e.message, "err"); }
  }
});

$("btn-v-clear").onclick = () => {
  $("v-prompt").value = "";
  state.vRefs = [];
  renderVRefs();
};

// FL2VA slots
function setFlSlot(slot, item) {
  if (slot === "fl-start") {
    state.flStart = item;
    $("fl-start-img").src = item.url;
    $("fl-start-img").style.display = "block";
    $("fl-start-label").textContent = item.name;
  } else {
    state.flEnd = item;
    $("fl-end-img").src = item.url;
    $("fl-end-img").style.display = "block";
    $("fl-end-label").textContent = item.name;
  }
}

wireDropzone("fl-start-zone", "fl-start-input", async (files) => {
  try { setFlSlot("fl-start", await uploadFile(files[0])); toast("首帧已就绪", "ok"); }
  catch (e) { toast(e.message, "err"); }
});
wireDropzone("fl-end-zone", "fl-end-input", async (files) => {
  try { setFlSlot("fl-end", await uploadFile(files[0])); toast("尾帧已就绪", "ok"); }
  catch (e) { toast(e.message, "err"); }
});

// Image Ref & Canvas Inpaint Mask
const maskCanvas = $("mask-canvas");
const maskCtx = maskCanvas.getContext("2d");
let maskBgImg = null;
let maskOverlayCanvas = document.createElement("canvas");
let maskOverlayCtx = maskOverlayCanvas.getContext("2d");
let drawing = false;

function loadImageIntoMaskEditor(item) {
  state.imgRef = item;
  state.maskDirty = false;
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    maskBgImg = img;
    const maxW = 540;
    const scale = Math.min(1, maxW / img.width);
    maskCanvas.width = Math.round(img.width * scale);
    maskCanvas.height = Math.round(img.height * scale);
    maskOverlayCanvas.width = img.width;
    maskOverlayCanvas.height = img.height;
    maskOverlayCtx.clearRect(0, 0, img.width, img.height);
    redrawMaskView();
    $("mask-editor").style.display = "block";
  };
  img.src = item.url;
}

function redrawMaskView() {
  if (!maskBgImg) return;
  maskCtx.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
  maskCtx.drawImage(maskBgImg, 0, 0, maskCanvas.width, maskCanvas.height);
  maskCtx.save();
  maskCtx.globalAlpha = 0.55;
  maskCtx.drawImage(maskOverlayCanvas, 0, 0, maskCanvas.width, maskCanvas.height);
  maskCtx.restore();
}

function paintMask(e) {
  if (!drawing || !maskBgImg) return;
  const rect = maskCanvas.getBoundingClientRect();
  const rx = (e.clientX - rect.left) * (maskOverlayCanvas.width / rect.width);
  const ry = (e.clientY - rect.top) * (maskOverlayCanvas.height / rect.height);
  const brush = parseInt($("mask-brush").value, 10) * (maskOverlayCanvas.width / rect.width);
  maskOverlayCtx.fillStyle = "#38bdf8";
  maskOverlayCtx.beginPath();
  maskOverlayCtx.arc(rx, ry, brush / 2, 0, Math.PI * 2);
  maskOverlayCtx.fill();
  state.maskDirty = true;
  redrawMaskView();
}

maskCanvas.onmousedown = (e) => { drawing = true; paintMask(e); };
window.addEventListener("mouseup", () => { drawing = false; });
maskCanvas.onmousemove = paintMask;

$("btn-mask-clear").onclick = () => {
  if (!maskBgImg) return;
  maskOverlayCtx.clearRect(0, 0, maskOverlayCanvas.width, maskOverlayCanvas.height);
  state.maskDirty = false;
  redrawMaskView();
};
$("btn-i-remove-ref").onclick = () => {
  state.imgRef = null;
  state.maskDirty = false;
  maskBgImg = null;
  $("mask-editor").style.display = "none";
};

wireDropzone("i-dropzone", "i-file-input", async (files) => {
  try { loadImageIntoMaskEditor(await uploadFile(files[0])); toast("参考图已载入重绘画布", "ok"); }
  catch (e) { toast(e.message, "err"); }
});

function exportMaskDataUri() {
  if (!state.maskDirty || !maskBgImg) return null;
  const tmp = document.createElement("canvas");
  tmp.width = maskOverlayCanvas.width;
  tmp.height = maskOverlayCanvas.height;
  const ctx = tmp.getContext("2d");
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, tmp.width, tmp.height);
  const src = maskOverlayCtx.getImageData(0, 0, tmp.width, tmp.height);
  const dst = ctx.getImageData(0, 0, tmp.width, tmp.height);
  for (let i = 0; i < src.data.length; i += 4) {
    if (src.data[i + 3] > 20) {
      dst.data[i] = 255; dst.data[i + 1] = 255; dst.data[i + 2] = 255; dst.data[i + 3] = 255;
    }
  }
  ctx.putImageData(dst, 0, 0);
  return tmp.toDataURL("image/png");
}

// Server Media Picker Modal
async function openPicker(target) {
  state.pickerTarget = target;
  $("picker-modal").classList.add("open");
  const grid = $("picker-grid");
  grid.innerHTML = `<div style="color:var(--muted)">加载服务器素材中...</div>`;
  try {
    const res = await api("/api/media");
    const items = (res.items || []).filter((it) => target === "v-ref" ? true : it.kind === "image");
    grid.innerHTML = "";
    if (!items.length) {
      grid.innerHTML = `<div style="color:var(--muted)">暂无可选素材</div>`;
      return;
    }
    items.forEach((it) => {
      const c = document.createElement("div");
      c.className = "media-card";
      const preview = it.kind === "image"
        ? `<img src="${it.url}" />`
        : it.kind === "video"
          ? `<video src="${it.url}" muted></video>`
          : `<div style="font-family:var(--mono);color:var(--cyan)">AUDIO</div>`;
      c.innerHTML = `<div class="media-thumb" style="height:110px">${preview}<span class="media-badge">${it.tag}</span></div>
        <div class="media-body"><div class="media-title">${it.name}</div><div class="media-meta">${it.size_mb} MB</div></div>`;
      c.onclick = () => {
        if (target === "v-ref") { state.vRefs.push(it); renderVRefs(); }
        else if (target === "fl-start" || target === "fl-end") setFlSlot(target, it);
        else if (target === "i-ref") loadImageIntoMaskEditor(it);
        $("picker-modal").classList.remove("open");
        toast(`已选用服务器文件: ${it.name}`, "ok");
      };
      grid.appendChild(c);
    });
  } catch (e) { toast(e.message, "err"); }
}

$("btn-v-pick-server").onclick = () => openPicker("v-ref");
$("btn-i-pick-server").onclick = () => openPicker("i-ref");
document.querySelectorAll("[data-pick-slot]").forEach((b) => {
  b.onclick = () => openPicker(b.dataset.pickSlot);
});
$("btn-picker-close").onclick = () => $("picker-modal").classList.remove("open");

// Stage Preview Helpers
function showVideoInStage(url, label, videoId = null) {
  state.activeVideoId = videoId;
  $("stage-label").textContent = label;
  $("stage-viewport").innerHTML = `<video src="${url}" controls autoplay loop playsinline></video>`;
  $("stage-actions").style.display = "flex";
  $("btn-stage-dl").href = url + (url.includes("?") ? "&download=1" : "?download=1");
  $("btn-stage-remix").style.display = videoId ? "inline-flex" : "none";
}

function showImageInStage(url, label) {
  state.activeVideoId = null;
  $("stage-label").textContent = label;
  $("stage-viewport").innerHTML = `<img src="${url}" />`;
  $("stage-actions").style.display = "flex";
  $("btn-stage-dl").href = url + (url.includes("?") ? "&download=1" : "?download=1");
  $("btn-stage-remix").style.display = "none";
}

function addRecent(label, url, kind, videoId = null) {
  state.recentOutputs.unshift({ label, url, kind, videoId, ts: new Date().toLocaleTimeString() });
  const box = $("recent-mini");
  box.innerHTML = "";
  state.recentOutputs.slice(0, 12).forEach((item) => {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;justify-content:space-between;align-items:center;padding:5px 8px;border-radius:6px;background:var(--bg-input);cursor:pointer";
    row.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:250px;color:var(--text)">${item.label}</span><span style="font-family:var(--mono);font-size:10.5px">${item.ts}</span>`;
    row.onclick = () => item.kind === "video" ? showVideoInStage(item.url, item.label, item.videoId) : showImageInStage(item.url, item.label);
    box.appendChild(row);
  });
}

// Poll async video job
function startJobPolling(jobId, label) {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.activeJobId = jobId;
  $("stage-progress-box").style.display = "block";
  $("stage-job-status").textContent = "已入队，等待 GPU 采样...";
  $("stage-job-pct").textContent = "0%";
  $("stage-progress-fill").style.width = "4%";
  $("stage-job-meta").textContent = `job_id: ${jobId}`;

  const tick = async () => {
    try {
      const j = await api(`/api/videos/${jobId}`);
      const pct = Math.max(0, Math.min(100, Number(j.progress || 0)));
      const elapsed = j.elapsed_s != null ? ` · ${Number(j.elapsed_s).toFixed(1)}s` : "";
      $("stage-job-pct").textContent = `${pct}%`;
      $("stage-progress-fill").style.width = `${Math.max(4, pct)}%`;
      $("stage-job-meta").textContent = `job_id: ${jobId}${elapsed}`;

      if (j.status === "completed") {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        $("stage-job-status").textContent = `渲染完成${elapsed}`;
        $("stage-progress-fill").style.width = "100%";
        const url = `/api/videos/${jobId}/content`;
        showVideoInStage(url, `${label} (${jobId.slice(0, 10)})`, jobId);
        addRecent(`${label} · ${jobId.slice(0, 10)}`, url, "video", jobId);
        toast("视频渲染完成！", "ok");
      } else if (j.status === "failed") {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        $("stage-job-status").textContent = `失败: ${j.error?.message || j.error || "unknown"}`;
        toast(`渲染失败: ${j.error?.message || j.error || "查看日志"}`, "err");
      } else {
        $("stage-job-status").textContent = j.status === "in_progress" ? "GPU 采样推理中..." : `状态: ${j.status}`;
      }
    } catch (e) {
      $("stage-job-status").textContent = `轮询异常: ${e.message}`;
    }
  };
  tick();
  state.pollTimer = setInterval(tick, 1200);
}

// Submit Ref2VA / T2V
$("btn-v-submit").onclick = async () => {
  const prompt = $("v-prompt").value.trim();
  if (!prompt) return toast("请输入提示词", "err");
  const suffix = $("v-ref-size").value;
  const payload = {
    prompt,
    size: `${$("v-width").value}x${$("v-height").value}`,
    frames: parseInt($("v-frames").value, 10),
    steps: parseInt($("v-steps").value, 10),
    cfg: parseFloat($("v-cfg").value),
    seed: parseInt($("v-seed").value, 10),
    crf: parseInt($("v-crf").value, 10),
  };
  if (state.vRefs.length) {
    payload.refs = state.vRefs.map((r) => (r.kind === "image" && suffix ? `${r.path}${suffix}` : r.path));
  }
  try {
    const res = await api("/api/videos", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    toast(`已提交任务 ${res.id}`, "ok");
    startJobPolling(res.id, "Ref2VA");
  } catch (e) { toast(e.message, "err"); }
};

// Submit FL2VA
$("btn-fl-submit").onclick = async () => {
  const prompt = $("fl-prompt").value.trim();
  if (!prompt) return toast("请输入首尾帧过渡描述", "err");
  if (!state.flStart || !state.flEnd) return toast("请先选择首帧和尾帧图片", "err");
  const frames = parseInt($("fl-frames").value, 10);
  const payload = {
    prompt,
    size: `${$("fl-width").value}x${$("fl-height").value}`,
    frames,
    steps: parseInt($("fl-steps").value, 10),
    cfg: parseFloat($("fl-cfg").value),
    seed: parseInt($("fl-seed").value, 10),
    crf: parseInt($("fl-crf").value, 10),
    refs: [state.flStart.path, state.flEnd.path],
    pins: [0, frames - 1],
  };
  try {
    const res = await api("/api/videos", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    toast(`已提交首尾帧任务 ${res.id}`, "ok");
    startJobPolling(res.id, "FL2VA");
  } catch (e) { toast(e.message, "err"); }
};

// Remix button
$("btn-stage-remix").onclick = async () => {
  if (!state.activeVideoId) return;
  const newPrompt = prompt("输入 Remix 修改提示词：");
  if (!newPrompt) return;
  try {
    const res = await api(`/api/videos/${state.activeVideoId}/remix`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: newPrompt }),
    });
    toast(`已提交 Remix 任务 ${res.id}`, "ok");
    startJobPolling(res.id, "Remix");
  } catch (e) { toast(e.message, "err"); }
};

// Submit Image Gen / Edit
$("btn-i-submit").onclick = async () => {
  const prompt = $("i-prompt").value.trim();
  if (!prompt) return toast("请输入生图描述", "err");
  const btn = $("btn-i-submit");
  btn.disabled = true; btn.textContent = "正在推理生图...";
  try {
    const payload = {
      prompt,
      size: $("i-size").value,
      n: parseInt($("i-n").value, 10),
      steps: parseInt($("i-steps").value, 10),
      seed: parseInt($("i-seed").value, 10),
      output_format: "png",
    };
    if (state.imgRef) {
      payload.image = state.imgRef.path;
      const mask = exportMaskDataUri();
      if (mask) {
        payload.inpaint_mask = mask;
        payload.mask_invert = $("mask-invert").checked;
        payload.mask_feather = parseInt($("mask-feather").value, 10);
      }
    }
    const res = await api("/api/images", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    if (res.images && res.images.length) {
      const first = res.images[0];
      showImageInStage(first.url, first.name);
      res.images.forEach((im) => addRecent(im.name, im.url, "image"));
      toast(`已生成 ${res.images.length} 张图像`, "ok");
    }
  } catch (e) { toast(e.message, "err"); }
  finally { btn.disabled = false; btn.textContent = "生成图像"; }
};

// Gallery
async function loadGallery() {
  try {
    const [mediaRes, jobsRes] = await Promise.all([api("/api/media"), api("/api/videos/list")]);
    const jobs = jobsRes.data || [];
    const jobCard = $("active-jobs-card");
    if (jobs.length) {
      jobCard.style.display = "block";
      $("active-jobs-list").innerHTML = jobs.slice(0, 8).map((j) => `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:7px 10px;border-radius:8px;background:var(--bg-input);margin-bottom:6px;font-size:12px">
          <span><strong>${j.id}</strong> · ${j.status} (${j.progress || 0}%)</span>
          <div style="display:flex;gap:6px">
            ${j.status === "completed" ? `<a class="btn btn-sm btn-primary" href="/api/videos/${j.id}/content?download=1">下载</a>` : ""}
          </div>
        </div>`).join("");
    } else {
      jobCard.style.display = "none";
    }

    const items = mediaRes.items || [];
    $("nav-gallery-cnt").textContent = items.length;
    const grid = $("gallery-grid");
    grid.innerHTML = "";
    items.forEach((it) => {
      const c = document.createElement("div");
      c.className = "media-card";
      const thumb = it.kind === "video"
        ? `<video src="${it.url}" controls muted preload="metadata"></video>`
        : it.kind === "image"
          ? `<img src="${it.url}" loading="lazy" />`
          : `<audio src="${it.url}" controls style="width:90%"></audio>`;
      c.innerHTML = `<div class="media-thumb">${thumb}<span class="media-badge">${it.tag} · ${it.kind}</span></div>
        <div class="media-body">
          <div class="media-title" title="${it.path}">${it.name}</div>
          <div class="media-meta">${it.size_mb} MB</div>
          <div style="display:flex;gap:6px">
            <a class="btn btn-sm btn-primary" style="flex:1" href="${it.url}&download=1">下载</a>
            ${it.kind === "image" ? `<button class="btn btn-sm" data-send-fl="1">送首帧</button>` : ""}
          </div>
        </div>`;
      const sf = c.querySelector("[data-send-fl]");
      if (sf) sf.onclick = () => {
        setFlSlot("fl-start", it);
        document.querySelector('.nav-btn[data-tab="fl2va"]').click();
        toast("已填入首尾帧首帧槽", "ok");
      };
      grid.appendChild(c);
    });
  } catch (e) { toast(e.message, "err"); }
}
$("btn-gallery-refresh").onclick = loadGallery;

// Engine Controls
function populateSelect(id, list, allowEmpty = false) {
  const sel = $(id);
  const prev = sel.value;
  sel.innerHTML = allowEmpty ? `<option value="">自动默认</option>` : "";
  (list || []).forEach((m) => {
    const opt = document.createElement("option");
    opt.value = m.name;
    opt.textContent = `${m.name} (${m.size_gb} GB${m.downloading ? " · 下载中" : ""})`;
    sel.appendChild(opt);
  });
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
}

$("btn-eng-start").onclick = async () => {
  const loraRaw = $("eng-lora").value.trim();
  const cfg = {
    checkpoint: $("eng-ckpt").value,
    text_encoder: $("eng-te").value,
    video_vae: $("eng-vvae").value,
    audio_vae: $("eng-avae").value,
    lora: loraRaw ? (loraRaw.includes(":") ? loraRaw : `${loraRaw}:1.0:branch`) : "",
    quant_dit: $("eng-q-dit").value,
    quant_text: $("eng-q-text").value,
    crf: $("eng-crf").value,
    spark: $("eng-spark").value === "on",
    extra_args: $("eng-extra").value.trim(),
  };
  try {
    await api("/api/engine/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cfg) });
    toast("正在启动 tela serve 常驻引擎，约 2-5 秒就绪...", "ok");
    pollStatus();
  } catch (e) { toast(e.message, "err"); }
};

async function stopEngine() {
  try { await api("/api/engine/stop", { method: "POST" }); toast("tela serve 已停止", "ok"); pollStatus(); }
  catch (e) { toast(e.message, "err"); }
}
async function freeVram() {
  try { await api("/api/engine/free", { method: "POST" }); toast("已发送显存释放指令 (/free)", "ok"); pollStatus(); }
  catch (e) { toast(e.message, "err"); }
}

$("btn-eng-stop").onclick = stopEngine;
$("btn-rail-stop").onclick = stopEngine;
$("btn-eng-free").onclick = freeVram;
$("btn-quick-free").onclick = freeVram;

$("btn-run-doctor").onclick = async () => {
  $("doctor-card").style.display = "block";
  $("doctor-out").textContent = "正在运行 tela doctor...";
  try {
    const res = await api("/api/doctor");
    $("doctor-out").textContent = res.output;
  } catch (e) { $("doctor-out").textContent = e.message; }
};

async function refreshLogs() {
  try {
    const res = await api("/api/engine/logs");
    const box = $("console-out");
    box.textContent = (res.lines && res.lines.length) ? res.lines.join("\n") : "暂无引擎输出日志。";
    box.scrollTop = box.scrollHeight;
  } catch {}
}
$("btn-log-refresh").onclick = refreshLogs;

// Live Status Poller
let modelsPopulatedOnce = false;
async function pollStatus() {
  try {
    const st = await api("/api/status");
    state.status = st;

    // GPU
    const g = st.gpu || {};
    const usedG = (g.vram_used_mib / 1024).toFixed(1);
    const totG = (g.vram_total_mib / 1024).toFixed(1);
    const pct = Math.min(100, Math.round((g.vram_used_mib / Math.max(1, g.vram_total_mib)) * 100));
    $("gpu-name").textContent = (g.name || "GPU").replace("NVIDIA GeForce ", "");
    $("vram-fill").style.width = `${pct}%`;
    $("vram-text").textContent = `${usedG}/${totG} GB`;
    $("gpu-temp").textContent = `${g.temp_c || 0}°C`;

    // Active background downloads
    const dls = st.downloads || [];
    if (dls.length) {
      $("dl-pill").style.display = "inline-flex";
      $("dl-text").textContent = `${dls.length} 个模型下载中`;
      $("dl-summary").textContent = `后台运行 ${dls.length} 个 aria2c 下载进程（互不干扰）`;
    } else {
      $("dl-pill").style.display = "none";
      $("dl-summary").textContent = "当前无进行中下载";
    }

    // Engine status
    const e = st.engine || {};
    const dot = $("engine-dot");
    if (e.ready) {
      dot.className = "dot green";
      $("engine-status").textContent = `引擎就绪 · ${e.config?.checkpoint?.split("/").pop() || "tela serve"}`;
      $("rail-ckpt").textContent = e.config?.checkpoint || "tela serve :8765";
      $("btn-rail-stop").style.display = e.managed_running ? "inline-flex" : "none";
    } else if (e.managed_running) {
      dot.className = "dot cyan";
      $("engine-status").textContent = "权重加载中...";
      $("btn-rail-stop").style.display = "inline-flex";
    } else {
      dot.className = "dot red";
      $("engine-status").textContent = "引擎未启动";
      $("rail-ckpt").textContent = "未加载 Checkpoint";
      $("btn-rail-stop").style.display = "none";
    }

    // Models table & dropdowns
    const models = st.models || {};
    const allRows = [];
    Object.entries(models).forEach(([cat, arr]) => {
      arr.forEach((m) => allRows.push({ cat, ...m }));
    });
    $("nav-model-cnt").textContent = allRows.length;
    $("models-tbody").innerHTML = allRows.map((m) => `
      <tr>
        <td style="font-family:var(--mono);color:var(--muted)">${m.cat}</td>
        <td style="font-family:var(--mono)">${m.name}</td>
        <td style="font-family:var(--mono)">${m.size_gb >= 1 ? m.size_gb + " GB" : m.size_mb + " MB"}</td>
        <td><span class="status-tag ${m.downloading ? "dl" : "ok"}">${m.downloading ? "下载中..." : "就绪"}</span></td>
      </tr>`).join("");

    if (!modelsPopulatedOnce || allRows.length) {
      populateSelect("eng-ckpt", models.diffusion_models, false);
      populateSelect("eng-te", models.text_encoders, true);
      populateSelect("eng-vvae", (models.vae || []).filter((v) => v.name.includes("video")), true);
      populateSelect("eng-avae", (models.vae || []).filter((v) => v.name.includes("audio")), true);
      populateSelect("eng-lora", models.loras, true);
      modelsPopulatedOnce = true;
    }

    if (state.tab === "console") refreshLogs();
  } catch {}
}

function applyPreset(ckptMatch, loraMatch, stepsVal, tabName) {
  const ck = [...$("eng-ckpt").options].find((o) => o.value.includes(ckptMatch));
  if (ck) $("eng-ckpt").value = ck.value;
  if (loraMatch) {
    const lr = [...$("eng-lora").options].find((o) => o.value.includes(loraMatch));
    $("eng-lora").value = lr ? lr.value : "";
  } else {
    $("eng-lora").value = "";
  }
  if (tabName === "v") $("v-steps").value = stepsVal;
  if (tabName === "fl") $("fl-steps").value = stepsVal;
  toast(`已填入预设（${ckptMatch}），点击「启动 / 切换引擎」即可生效`, "ok");
}
$("preset-ref2va").onclick = () => applyPreset("ref2va", "anyflow2", 4, "v");
$("preset-fl2va").onclick = () => applyPreset("fl2va", "", 6, "fl");
$("preset-image").onclick = () => applyPreset("image", "", 20, "i");

pollStatus();
setInterval(pollStatus, 3500);
