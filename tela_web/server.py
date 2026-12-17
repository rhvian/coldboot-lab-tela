import asyncio
import base64
import json
import os
import re
import signal
import subprocess
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any

import httpx
import tornado.ioloop
import tornado.web

# Core paths on westd (or local override via env)
TELA_BIN = os.environ.get("TELA_BIN", "/root/.local/bin/tela")
MODELS_DIR = Path(os.environ.get("TELA_MODELS", "/root/autodl-tmp/tela-models"))
WEB_ROOT = Path(__file__).resolve().parent
WORK_DIR = Path(os.environ.get("TELA_WEB_WORK", "/root/autodl-tmp/tela-web"))
UPLOADS_DIR = WORK_DIR / "uploads"
OUTPUTS_DIR = WORK_DIR / "outputs"
SERVE_WORK_DIR = WORK_DIR / "serve_work"
for _d in (WORK_DIR, UPLOADS_DIR, OUTPUTS_DIR, SERVE_WORK_DIR):
    _d.mkdir(parents=True, exist_ok=True)

TELA_HOST = "127.0.0.1"
TELA_PORT = int(os.environ.get("TELA_PORT", "8765"))
TELA_BASE = f"http://{TELA_HOST}:{TELA_PORT}"
WEB_PORT = int(os.environ.get("TELA_WEB_PORT", "6006"))


class EngineManager:
    def __init__(self) -> None:
        self.proc: subprocess.Popen | None = None
        self.logs: deque[str] = deque(maxlen=600)
        self.active_config: dict[str, Any] = {}
        self.started_at: float | None = None
        self._reader_task: asyncio.Task | None = None

    def is_running(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    async def probe_health(self) -> dict[str, Any]:
        try:
            async with httpx.AsyncClient(timeout=2.5, trust_env=False) as c:
                r = await c.get(f"{TELA_BASE}/health")
                ready = r.status_code == 200
                data: Any = {}
                try:
                    data = r.json()
                except Exception:
                    data = {"raw": r.text.strip()}
                return {"reachable": True, "ready": ready, "status_code": r.status_code, "health": data}
        except Exception:
            return {"reachable": False, "ready": False, "status_code": 0, "health": {}}

    async def _pump_logs(self, proc: subprocess.Popen) -> None:
        loop = asyncio.get_running_loop()
        assert proc.stdout is not None
        while True:
            line = await loop.run_in_executor(None, proc.stdout.readline)
            if not line:
                break
            ts = time.strftime("%H:%M:%S")
            self.logs.append(f"[{ts}] {line.rstrip()}")
        rc = proc.poll()
        self.logs.append(f"[{time.strftime('%H:%M:%S')}] [engine] process exited (code={rc})")

    async def stop(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            self.logs.append(f"[{time.strftime('%H:%M:%S')}] [engine] stopping tela serve (pid={self.proc.pid})...")
            try:
                self.proc.terminate()
                for _ in range(25):
                    if self.proc.poll() is not None:
                        break
                    await asyncio.sleep(0.2)
                if self.proc.poll() is None:
                    self.proc.kill()
            except Exception as e:
                self.logs.append(f"[engine] stop error: {e}")
        # Also cleanly terminate any externally-started tela serve holding TELA_PORT
        try:
            subprocess.run(["pkill", "-f", "tela serve"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            await asyncio.sleep(0.6)
        except Exception:
            pass
        self.proc = None
        self.started_at = None

    async def start(self, cfg: dict[str, Any]) -> dict[str, Any]:
        await self.stop()
        ckpt = str(cfg.get("checkpoint") or "").strip()
        if not ckpt:
            raise ValueError("checkpoint is required")

        cmd = [
            TELA_BIN,
            "serve",
            "--models",
            str(MODELS_DIR),
            "--checkpoint",
            ckpt,
            "--listen",
            f"{TELA_HOST}:{TELA_PORT}",
            "--work-dir",
            str(SERVE_WORK_DIR),
            "--allow-local-paths",
            "--max-body-mb",
            "256",
            "--job-ttl-s",
            "7200",
        ]

        te = str(cfg.get("text_encoder") or "").strip()
        if te:
            cmd += ["--text-encoder", te]

        vvae = str(cfg.get("video_vae") or "").strip()
        if vvae:
            cmd += ["--video-vae", vvae]

        avae = str(cfg.get("audio_vae") or "").strip()
        if avae:
            cmd += ["--audio-vae", avae]

        plato = str(cfg.get("plato_key") or "").strip()
        if plato:
            cmd += ["--plato-key", plato]

        quant_dit = str(cfg.get("quant_dit") or "").strip()
        if quant_dit and quant_dit != "auto":
            cmd += ["--quant", f"dit={quant_dit}"]
        quant_text = str(cfg.get("quant_text") or "").strip()
        if quant_text and quant_text != "auto":
            cmd += ["--quant", f"text={quant_text}"]
        quant_vae = str(cfg.get("quant_vae") or "").strip()
        if quant_vae and quant_vae != "auto":
            cmd += ["--quant", f"vae-video-dec={quant_vae}"]

        lora = str(cfg.get("lora") or "").strip()
        if lora:
            cmd += ["--lora", lora]

        if cfg.get("spark", True):
            cmd += ["--spark", "on"]

        crf = cfg.get("crf")
        if crf is not None and str(crf).strip() != "":
            cmd += ["--crf", str(int(crf))]

        extra_args = str(cfg.get("extra_args") or "").strip()
        if extra_args:
            cmd += extra_args.split()

        env = os.environ.copy()
        env["TELA_MODELS"] = str(MODELS_DIR)
        env["TELA_OFFLINE"] = "1"  # Never compete with user's active downloads

        self.logs.clear()
        self.logs.append(f"[{time.strftime('%H:%M:%S')}] [engine] launching: {' '.join(cmd)}")
        self.proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
            env=env,
        )
        self.active_config = cfg
        self.started_at = time.time()
        self._reader_task = asyncio.create_task(self._pump_logs(self.proc))
        return {"ok": True, "pid": self.proc.pid, "cmd": " ".join(cmd)}


ENGINE = EngineManager()


def get_gpu_telemetry() -> dict[str, Any]:
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu,driver_version",
                "--format=csv,noheader,nounits",
            ],
            text=True,
            timeout=3,
        ).strip()
        parts = [p.strip() for p in out.splitlines()[0].split(",")]
        return {
            "name": parts[0],
            "vram_used_mib": int(parts[1]),
            "vram_total_mib": int(parts[2]),
            "util_pct": int(parts[3]),
            "temp_c": int(parts[4]),
            "driver": parts[5],
        }
    except Exception as e:
        return {"name": "GPU unavailable", "vram_used_mib": 0, "vram_total_mib": 1, "util_pct": 0, "temp_c": 0, "error": str(e)}


def scan_models() -> dict[str, list[dict[str, Any]]]:
    cats = ["diffusion_models", "text_encoders", "vae", "loras", "refmods", "plato_keys", "model_patches"]
    res: dict[str, list[dict[str, Any]]] = {k: [] for k in cats}
    for cat in cats:
        d = MODELS_DIR / cat
        if not d.exists():
            continue
        for f in sorted(d.rglob("*")):
            if not f.is_file() or f.name.endswith(".aria2") or f.name.endswith(".part"):
                continue
            rel = f.relative_to(d).as_posix()
            downloading = (f.parent / (f.name + ".aria2")).exists() or (f.parent / (f.name + ".part")).exists()
            res[cat].append(
                {
                    "name": rel,
                    "size_gb": round(f.stat().st_size / (1024**3), 2),
                    "size_mb": round(f.stat().st_size / (1024**2), 1),
                    "downloading": downloading,
                }
            )
    return res


def scan_downloads() -> list[dict[str, Any]]:
    active = []
    try:
        out = subprocess.check_output(["ps", "-eo", "pid,args"], text=True, timeout=2)
        for line in out.splitlines():
            if "aria2c" in line and "grep" not in line:
                m = re.search(r"-o\s+(\S+)", line)
                target = m.group(1) if m else "model file"
                active.append({"pid": line.strip().split()[0], "target": target})
    except Exception:
        pass
    return active


def scan_local_media() -> list[dict[str, Any]]:
    """List server-side sample/output media in /root/autodl-tmp and OUTPUTS_DIR."""
    items = []
    seen = set()
    for base, tag in [(OUTPUTS_DIR, "studio"), (UPLOADS_DIR, "upload"), (Path("/root/autodl-tmp"), "server")]:
        if not base.exists():
            continue
        for f in sorted(base.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
            if not f.is_file():
                continue
            ext = f.suffix.lower()
            if ext not in (".mp4", ".webm", ".png", ".jpg", ".jpeg", ".webp", ".wav", ".mp3", ".flac"):
                continue
            key = str(f.resolve())
            if key in seen:
                continue
            seen.add(key)
            kind = "video" if ext in (".mp4", ".webm") else ("audio" if ext in (".wav", ".mp3", ".flac") else "image")
            items.append(
                {
                    "name": f.name,
                    "path": str(f),
                    "tag": tag,
                    "kind": kind,
                    "size_mb": round(f.stat().st_size / (1024**2), 2),
                    "mtime": int(f.stat().st_mtime),
                    "url": f"/api/file?path={tornado.escape.url_escape(str(f))}",
                }
            )
    return items[:120]


class BaseApiHandler(tornado.web.RequestHandler):
    def set_default_headers(self) -> None:
        self.set_header("Cache-Control", "no-store")

    def write_json(self, obj: Any, status: int = 200) -> None:
        self.set_status(status)
        self.set_header("Content-Type", "application/json; charset=utf-8")
        self.finish(json.dumps(obj, ensure_ascii=False))

    def read_json(self) -> dict[str, Any]:
        if not self.request.body:
            return {}
        return json.loads(self.request.body.decode("utf-8"))


class StatusHandler(BaseApiHandler):
    async def get(self) -> None:
        health = await ENGINE.probe_health()
        self.write_json(
            {
                "gpu": get_gpu_telemetry(),
                "engine": {
                    "managed_running": ENGINE.is_running(),
                    "pid": ENGINE.proc.pid if ENGINE.is_running() and ENGINE.proc else None,
                    "uptime_s": int(time.time() - ENGINE.started_at) if ENGINE.started_at and ENGINE.is_running() else 0,
                    "config": ENGINE.active_config,
                    **health,
                },
                "models": scan_models(),
                "downloads": scan_downloads(),
                "tela_bin": TELA_BIN,
                "models_dir": str(MODELS_DIR),
            }
        )


class EngineStartHandler(BaseApiHandler):
    async def post(self) -> None:
        try:
            cfg = self.read_json()
            res = await ENGINE.start(cfg)
            self.write_json(res)
        except Exception as e:
            self.write_json({"ok": False, "error": str(e)}, status=400)


class EngineStopHandler(BaseApiHandler):
    async def post(self) -> None:
        await ENGINE.stop()
        self.write_json({"ok": True})


class EngineFreeHandler(BaseApiHandler):
    async def post(self) -> None:
        try:
            async with httpx.AsyncClient(timeout=15.0, trust_env=False) as c:
                r = await c.post(f"{TELA_BASE}/free")
                self.write_json({"ok": r.status_code < 400, "status": r.status_code, "body": r.text})
        except Exception as e:
            self.write_json({"ok": False, "error": str(e)}, status=502)


class EngineLogsHandler(BaseApiHandler):
    async def get(self) -> None:
        self.write_json({"lines": list(ENGINE.logs)})


class DoctorHandler(BaseApiHandler):
    async def get(self) -> None:
        try:
            env = os.environ.copy()
            env["TELA_MODELS"] = str(MODELS_DIR)
            out = subprocess.check_output([TELA_BIN, "doctor"], text=True, stderr=subprocess.STDOUT, timeout=15, env=env)
            self.write_json({"ok": True, "output": out})
        except Exception as e:
            self.write_json({"ok": False, "output": str(e)})


class UploadHandler(BaseApiHandler):
    async def post(self) -> None:
        files = self.request.files.get("file", [])
        if not files:
            self.write_json({"ok": False, "error": "no file provided"}, status=400)
            return
        finfo = files[0]
        orig = Path(finfo["filename"]).name
        ext = Path(orig).suffix.lower() or ".bin"
        stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", Path(orig).stem)[:40]
        saved_name = f"{time.strftime('%H%M%S')}_{uuid.uuid4().hex[:6]}_{stem}{ext}"
        dst = UPLOADS_DIR / saved_name
        dst.write_bytes(finfo["body"])
        kind = "video" if ext in (".mp4", ".webm", ".mov") else ("audio" if ext in (".wav", ".mp3", ".flac", ".m4a") else "image")
        self.write_json(
            {
                "ok": True,
                "name": saved_name,
                "orig_name": orig,
                "path": str(dst),
                "kind": kind,
                "size_mb": round(len(finfo["body"]) / (1024**2), 2),
                "url": f"/api/file?path={tornado.escape.url_escape(str(dst))}",
            }
        )


class MediaListHandler(BaseApiHandler):
    async def get(self) -> None:
        self.write_json({"items": scan_local_media()})


class FileServeHandler(tornado.web.RequestHandler):
    async def get(self) -> None:
        raw_path = self.get_argument("path", "")
        p = Path(raw_path).resolve()
        allowed_roots = [OUTPUTS_DIR.resolve(), UPLOADS_DIR.resolve(), SERVE_WORK_DIR.resolve(), Path("/root/autodl-tmp").resolve()]
        if not p.is_file() or not any(str(p).startswith(str(r)) for r in allowed_roots):
            self.set_status(404)
            self.finish("Not found")
            return
        ext = p.suffix.lower()
        mime = {
            ".mp4": "video/mp4",
            ".webm": "video/webm",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".wav": "audio/wav",
            ".mp3": "audio/mpeg",
            ".flac": "audio/flac",
        }.get(ext, "application/octet-stream")
        self.set_header("Content-Type", mime)
        if self.get_argument("download", "0") == "1":
            self.set_header("Content-Disposition", f'attachment; filename="{p.name}"')
        data = p.read_bytes()
        self.set_header("Content-Length", str(len(data)))
        self.finish(data)


class VideoCreateHandler(BaseApiHandler):
    async def post(self) -> None:
        body = self.read_json()
        try:
            async with httpx.AsyncClient(timeout=60.0, trust_env=False) as c:
                r = await c.post(f"{TELA_BASE}/v1/videos", json=body)
                self.set_status(r.status_code)
                self.set_header("Content-Type", r.headers.get("content-type", "application/json"))
                self.finish(r.content)
        except Exception as e:
            self.write_json({"error": {"message": f"tela serve unreachable: {e}"}}, status=502)


class VideoListHandler(BaseApiHandler):
    async def get(self) -> None:
        try:
            async with httpx.AsyncClient(timeout=10.0, trust_env=False) as c:
                r = await c.get(f"{TELA_BASE}/v1/videos?limit=50&order=desc")
                self.set_status(r.status_code)
                self.set_header("Content-Type", "application/json")
                self.finish(r.content)
        except Exception:
            self.write_json({"data": []})


class VideoDetailHandler(BaseApiHandler):
    async def get(self, vid_id: str) -> None:
        try:
            async with httpx.AsyncClient(timeout=10.0, trust_env=False) as c:
                r = await c.get(f"{TELA_BASE}/v1/videos/{vid_id}")
                self.set_status(r.status_code)
                self.set_header("Content-Type", "application/json")
                self.finish(r.content)
        except Exception as e:
            self.write_json({"error": {"message": str(e)}}, status=502)

    async def delete(self, vid_id: str) -> None:
        try:
            async with httpx.AsyncClient(timeout=10.0, trust_env=False) as c:
                r = await c.delete(f"{TELA_BASE}/v1/videos/{vid_id}")
                self.set_status(r.status_code)
                self.finish(r.content)
        except Exception as e:
            self.write_json({"error": {"message": str(e)}}, status=502)


class VideoSaveContentHandler(BaseApiHandler):
    async def get(self, vid_id: str) -> None:
        """Fetch completed video from tela serve, persist to OUTPUTS_DIR, and stream back."""
        saved = OUTPUTS_DIR / f"{vid_id}.mp4"
        if not saved.exists():
            try:
                async with httpx.AsyncClient(timeout=120.0, trust_env=False) as c:
                    r = await c.get(f"{TELA_BASE}/v1/videos/{vid_id}/content")
                    if r.status_code != 200:
                        self.set_status(r.status_code)
                        self.finish(r.content)
                        return
                    saved.write_bytes(r.content)
            except Exception as e:
                self.write_json({"error": {"message": str(e)}}, status=502)
                return
        self.set_header("Content-Type", "video/mp4")
        if self.get_argument("download", "0") == "1":
            self.set_header("Content-Disposition", f'attachment; filename="{saved.name}"')
        data = saved.read_bytes()
        self.set_header("Content-Length", str(len(data)))
        self.finish(data)


class VideoRemixHandler(BaseApiHandler):
    async def post(self, vid_id: str) -> None:
        body = self.read_json()
        try:
            async with httpx.AsyncClient(timeout=60.0, trust_env=False) as c:
                r = await c.post(f"{TELA_BASE}/v1/videos/{vid_id}/remix", json=body)
                self.set_status(r.status_code)
                self.set_header("Content-Type", "application/json")
                self.finish(r.content)
        except Exception as e:
            self.write_json({"error": {"message": str(e)}}, status=502)


class ImageGenHandler(BaseApiHandler):
    async def post(self) -> None:
        body = self.read_json()
        endpoint = "/v1/images/edits" if (body.get("image") or body.get("refs") or body.get("inpaint_mask")) else "/v1/images/generations"
        body["response_format"] = "b64_json"
        try:
            async with httpx.AsyncClient(timeout=300.0, trust_env=False) as c:
                r = await c.post(f"{TELA_BASE}{endpoint}", json=body)
                if r.status_code != 200:
                    self.set_status(r.status_code)
                    self.set_header("Content-Type", "application/json")
                    self.finish(r.content)
                    return
                res = r.json()
                saved_items = []
                ext = body.get("output_format", "png")
                for i, item in enumerate(res.get("data", [])):
                    b64 = item.get("b64_json")
                    if b64:
                        fname = f"img_{time.strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:5]}_{i}.{ext}"
                        out_p = OUTPUTS_DIR / fname
                        out_p.write_bytes(base64.b64decode(b64))
                        saved_items.append(
                            {
                                "name": fname,
                                "path": str(out_p),
                                "url": f"/api/file?path={tornado.escape.url_escape(str(out_p))}",
                            }
                        )
                self.write_json({"ok": True, "images": saved_items})
        except Exception as e:
            self.write_json({"ok": False, "error": str(e)}, status=502)


class IndexHandler(tornado.web.RequestHandler):
    def get(self) -> None:
        self.set_header("Content-Type", "text/html; charset=utf-8")
        self.finish((WEB_ROOT / "static" / "index.html").read_text(encoding="utf-8"))


def make_app() -> tornado.web.Application:
    return tornado.web.Application(
        [
            (r"/", IndexHandler),
            (r"/api/status", StatusHandler),
            (r"/api/engine/start", EngineStartHandler),
            (r"/api/engine/stop", EngineStopHandler),
            (r"/api/engine/free", EngineFreeHandler),
            (r"/api/engine/logs", EngineLogsHandler),
            (r"/api/doctor", DoctorHandler),
            (r"/api/upload", UploadHandler),
            (r"/api/media", MediaListHandler),
            (r"/api/file", FileServeHandler),
            (r"/api/videos", VideoCreateHandler),
            (r"/api/videos/list", VideoListHandler),
            (r"/api/videos/([^/]+)", VideoDetailHandler),
            (r"/api/videos/([^/]+)/content", VideoSaveContentHandler),
            (r"/api/videos/([^/]+)/remix", VideoRemixHandler),
            (r"/api/images", ImageGenHandler),
            (r"/static/(.*)", tornado.web.StaticFileHandler, {"path": str(WEB_ROOT / "static")}),
        ],
        max_buffer_size=300 * 1024 * 1024,
    )


def main() -> None:
    app = make_app()
    app.listen(WEB_PORT, address="0.0.0.0")
    print(f"[Tela Studio Web] listening on http://0.0.0.0:{WEB_PORT} -> proxying {TELA_BASE}", flush=True)

    def _sig(*_: Any) -> None:
        tornado.ioloop.IOLoop.current().add_callback_from_signal(lambda: asyncio.create_task(_shutdown()))

    async def _shutdown() -> None:
        await ENGINE.stop()
        tornado.ioloop.IOLoop.current().stop()

    signal.signal(signal.SIGINT, _sig)
    signal.signal(signal.SIGTERM, _sig)
    tornado.ioloop.IOLoop.current().start()


if __name__ == "__main__":
    main()
