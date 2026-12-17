# 冷启动实验室 EP.02 · tela + MiniMax-H3 INT4 全流程复现与 Web 面板

> 本仓库为 B站 / YouTube 频道 **「冷启动实验室 / ColdBoot Lab」** EP.02 配套开源资料，提供**从零安装、56GB INT4 权重下载校验、三条核心推理命令、10 秒长镜头参数、常驻服务与自搭 Tela Studio Web 面板**的完整可复现流程。

---

## 0. 适用平台说明（Linux 自实现 vs Windows 原仓库）

- **Linux 环境（本仓库自实现，推荐云卡 / 工作站）**：本仓库的 `scripts/download_models.sh`、完整命令流及自搭 `tela_web/` 面板（反代 `tela serve :8765`）均基于 **Linux** 实测编写；`tela` 引擎本体需从官方 [sfumato-ai/tela Releases](https://github.com/sfumato-ai/tela/releases) 下载对应 Linux 包。
- **Windows 环境（请前往原仓库下载）**：如果你使用 **Windows** 系统本地部署，请直接前往原 `tela` 仓库 [https://github.com/sfumato-ai/tela](https://github.com/sfumato-ai/tela) 下载 Windows 版引擎与对应依赖，或参考 Windows 客户端项目 [https://github.com/dsAI-Q/h3-tela-Studio](https://github.com/dsAI-Q/h3-tela-Studio)；本仓库不提供 Windows 引擎打包与适配。

---

## 1. 硬件与系统门槛（基于 RTX 5090 32GB 实测）

| 资源项 | 最低要求 | 实测依据与说明 |
|---|---|---|
| **GPU 显存** | `24GB+`（4090 / 5090） | RTX 5090 实测峰值 `14.9–17.6 GiB`（24GB 4090 理论上可全量常驻） |
| **系统内存** | `48GB+` | `14.7GB` Qwen3-VL 文本编码器锁页驻留主机内存（实测占约 `16.7GB`） |
| **可用磁盘** | `100GB+` | INT4 全套三模式 + VAE + LoRA 合计约 `56GB` |
| **系统依赖** | Linux x86_64 + CUDA + `ffmpeg` + `aria2c` | 需安装对应架构 NVIDIA 驱动与 `ffmpeg/ffprobe` |

---

## 2. 第一步：安装系统依赖与 `tela` 引擎体检

### 2.1 安装基础工具（Ubuntu / Debian）
```bash
apt-get update && apt-get install -y ffmpeg aria2 curl git
```

### 2.2 安装 `tela` 引擎二进制并执行环境体检
从官方发布页下载 Linux 预编译包：[https://github.com/sfumato-ai/tela/releases](https://github.com/sfumato-ai/tela/releases)

```bash
# 下载或解压出 tela 二进制后赋权并放入 PATH
chmod +x tela
sudo mv tela /usr/local/bin/tela

# 一键体检 GPU、CUDA 架构、锁页内存与 ffmpeg
tela doctor
```
确认输出中 `gpu`、`host (pin=on)`、`media (ffmpeg=ok)` 全部正常即可继续：
```text
  .:=#  sfumato - tela doctor  v0.5.22 (abi v5)
  .:=#  gpu         RTX 5090 (sm_120) | 30.9 GiB / 31.4 GiB free | supported
  .:=#  build       CUDA 13.4 | l2_hints=on | archs=86,89,120
  .:=#  host        88.7 GiB / 90.0 GiB free RAM | os=linux | pin=on
  .:=#  media       ffmpeg=ok | ffprobe=ok
```

---

## 3. 第二步：配置 `TELA_MODELS` 目录与下载 56GB 权重

### 3.1 设置环境变量与四级标准目录
```bash
export TELA_MODELS=/data/tela-models
# 建议写入 ~/.bashrc 持久化：
echo 'export TELA_MODELS=/data/tela-models' >> ~/.bashrc

mkdir -p $TELA_MODELS/{diffusion_models,text_encoders,vae,loras}
```

### 3.2 一键并发拉取全部模型（国内默认走 `hf-mirror.com`）
本仓库已内置完整脚本 [scripts/download_models.sh](scripts/download_models.sh)：
```bash
git clone https://github.com/rhvian/coldboot-lab-tela.git
cd coldboot-lab-tela
bash scripts/download_models.sh
```
<details>
<summary>展开查看 9 个模型文件的手动 aria2c 下载命令与对应体积</summary>

```bash
cd $TELA_MODELS

# DiT 主模型（各 ~11.8 GB）
aria2c -x16 -s16 -c -o diffusion_models/minimax-h3-fl2va-int4.safetensors https://hf-mirror.com/sfumato-ai/MiniMax-H3-INT4/resolve/main/dit/minimax-h3-fl2va-int4.safetensors
aria2c -x16 -s16 -c -o diffusion_models/minimax-h3-ref2va-int4.safetensors https://hf-mirror.com/sfumato-ai/MiniMax-H3-INT4/resolve/main/dit/minimax-h3-ref2va-int4.safetensors
aria2c -x16 -s16 -c -o diffusion_models/minimax-h3-image-int4.safetensors https://hf-mirror.com/sfumato-ai/MiniMax-H3-INT4/resolve/main/dit/minimax-h3-image-int4.safetensors

# 文本编码器（~14.7 GB，三模式共用）
aria2c -x16 -s16 -c -o text_encoders/qwen3vl_32b_minimax_h3_int4.safetensors https://hf-mirror.com/sfumato-ai/MiniMax-H3-INT4/resolve/main/text_encoders/qwen3vl_32b_minimax_h3_int4.safetensors

# 三模式共用 VAE（Video / Audio / 2D Image）
aria2c -x16 -s16 -c -o vae/minimax_h3_video_vae_int8_convrot.safetensors https://hf-mirror.com/Comfy-Org/MiniMax-H3/resolve/main/vae/minimax_h3_video_vae_int8_convrot.safetensors
aria2c -x16 -s16 -c -o vae/minimax_h3_audio_vae_fp32.safetensors https://hf-mirror.com/Comfy-Org/MiniMax-H3/resolve/main/vae/minimax_h3_audio_vae_fp32.safetensors
aria2c -x16 -s16 -c -o vae/ostris_h3_image_vae_fp16.safetensors https://hf-mirror.com/ostris/ostris_h3_image_vae/resolve/main/ostris_h3_image_vae_fp16.safetensors

# 加速 LoRA
aria2c -x16 -s16 -c -o loras/anyflow2_h3_ref2va_33b_4step_bf16.safetensors https://hf-mirror.com/sfumato-ai/AnyFlow2-H3-safetensors/resolve/main/anyflow2_h3_ref2va_33b_4step_bf16.safetensors
aria2c -x16 -s16 -c -o loras/minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors https://hf-mirror.com/lightx2v/Minimax-h3-Turbo/resolve/main/minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors
```

</details>

### 3.3 完整性校验（防残缺分片）
```bash
ls -lh $TELA_MODELS/*/*
# 确认无任何未完成的 .aria2 残留控制文件
find $TELA_MODELS -name "*.aria2"
```

---

## 4. 第三步：三条核心推理命令（含 10 秒长镜头参数）

### ① Image 生图（`1.8s` / 张，自动调用 `ostris` 2D 图像 VAE）
```bash
tela render \
  --checkpoint minimax-h3-image-int4.safetensors \
  --size 1280x704 --seed 99 \
  --prompt "extreme macro close-up photography of an open-heart mechanical tourbillon watch movement, intricate brass gears, ruby bearings, razor sharp detail" \
  -o macro.png
```

### ② FL2VA 首尾帧过渡（横屏 `27.3s` / 竖屏 `30.6s`，不挂 LoRA 默认 6 步）
```bash
# 横屏 1280x704 · 81 帧 (3.75s)
tela render \
  --checkpoint minimax-h3-fl2va-int4.safetensors \
  --first-frame cyber_first.png --last-frame cyber_last.png \
  --size 1280x704 --frames 81 --steps 6 --seed 42 \
  --prompt "smooth cinematic camera push-in toward AI server rack, red alert lights transitioning into cool cyan full-load glow" \
  -o fl2va_81f.mp4

# 竖屏 736x1312 · 241 帧 (10.1s 长镜头实测；若显存吃紧可加 --window-frames 81 --window-overlap 17)
tela render \
  --checkpoint minimax-h3-fl2va-int4.safetensors \
  --first-frame vert_first.png --last-frame vert_last.png \
  --size 736x1312 --frames 241 --steps 6 --seed 108 \
  --prompt "long smooth aerial glide forward down rain-slicked neon cyberpunk canyon street" \
  -o fl2va_vert_10s.mp4
```

### ③ Ref2VA 参考生视频 + 原生音轨（`19.7s`，必须走 `:1.0:branch` 模式）
```bash
tela render \
  --checkpoint minimax-h3-ref2va-int4.safetensors \
  --lora anyflow2_h3_ref2va_33b_4step_bf16.safetensors:1.0:branch \
  --ref rain_ref.png --size 1280x704 --frames 81 --steps 4 --seed 77 --audio generate \
  --prompt "heavy rain pouring onto futuristic rooftop turbine deck, fan spinning fast, flashing storm lightning, loud rain patter and distant thunder" \
  -o ref2va_audio.mp4
```

---

## 5. 第四步：启动 `tela serve` 常驻服务与自搭 Web 面板 (`tela_web/`)

### 5.1 仅启动 CLI 常驻 API 服务（端口 `8765`）
```bash
tela serve --models $TELA_MODELS --checkpoint minimax-h3-fl2va-int4.safetensors --port 8765
```

### 5.2 启动自搭 **Tela Studio Web** 可视化面板（端口 `6006`，自动管理并反代 `8765`）
```bash
pip install -r tela_web/requirements.txt
export TELA_MODELS=/data/tela-models
python tela_web/server.py
```
如果部署在远端 Linux GPU 实例上，在本机 PowerShell / 终端打 SSH 隧道即可浏览器打开 `http://127.0.0.1:6006`：
```bash
ssh -p <SSH_PORT> -L 6006:127.0.0.1:6006 root@<REMOTE_HOST>
```
面板内置功能：
- **Ref2VA 参考生视频**：多参考图拖拽上传、原生音轨开关、AnyFlow2 四步 LoRA 预设
- **FL2VA 首尾帧过渡**：首帧/尾帧双槽上传、6 步裸跑最优预设
- **H3-Image 生图与局部重绘**：内置 Canvas 画笔涂鸦蒙版 (`inpaint_mask`) 与羽化参数
- **Gallery & Engine 管理**：实时 GPU 显存监控、`tela doctor` 一键体检、显存释放 (`/free`) 与控制台日志

---

## 6. 实测数据汇总与避坑指南（RTX 5090 32GB）

| 链路 | 分辨率 | 帧数 | 步数 / LoRA | 耗时 | 峰值显存 |
|---|---|---|---|---|---|
| **Image 生图** | `1280×704` | 1 帧 | 默认（2D Image VAE） | `1.8s` | — |
| **FL2VA 首尾帧（推荐）** | `1280×704` | 81 帧 | 6 步（不挂 LoRA） | `27.3s` | `14.9 GiB` |
| **FL2VA 竖屏** | `736×1312` | 81 帧 | 6 步（不挂 LoRA） | `30.6s` | — |
| **FL2VA 挂 Turbo（负优化）** | `1280×704` | 81 帧 | 8 步 Turbo (`branch`) | `38.2s` | — |
| **Ref2VA 带声参考生** | `1280×704` | 81 帧 | 4 步 AnyFlow2 (`branch`) | `19.7s` | `17.6 GiB` |

### 必避的两大硬坑与量化选型
1. **输出宽高必须被 `32` 整除**：`720×1280` 会被引擎直接拒绝；竖屏请用 `736×1312`，横屏用 `1280×704`。
2. **FL2VA 首尾帧别挂 8 步 Turbo LoRA**：INT4 权重下 LoRA 无法 `fold` 合并进主权重，只能走 `branch` 分支模式，导致 6 步裸跑（`27.3s`）反而比挂 8 步 Turbo（`38.2s`）快出 `11` 秒。
3. **日常直接用 INT4**：INT8 单 DiT `21GB` + 编码器 `27GB` 接近 `50GB`，`32GB` 显存装不下全量常驻；仅在使用 ControlNet 时按引擎强制要求切到 INT8。
